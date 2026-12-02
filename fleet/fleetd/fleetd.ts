// fleetd: starts queued spawns in free slots, within the memory budget, and
// collects what each agent hands back when its slot stops. The owner's
// service (fleet/host: a user unit, or on WSL a system one run as the
// owner), polling every two seconds; the slots are system units it may
// start and stop by a polkit rule. A slot runs only while a spawn is in it.
//
// Starting one: the guest goes in the slot's state dir (its launcher reads
// it), with the VM's size if the spawn asked for one; the task, its
// account's Claude Code token, the repo bundle and the shell the guest
// builds in its share, then `systemctl start`. The guest runs the task and
// powers off, which ends the unit. A spawn from the Worker's queue
// (queue.ts) also gets corkboard's MCP server with its spawn token (the
// node's /mcp, for a board the node keeps), and is told which card is its
// own; a brain's, the brain's token, which the guest's memory hooks send
// (fleet/memory-hooks.nix), and the node's address when it's the node's;
// with an ACP agent, the brain's model and key from the node, as model.json,
// which fleet-acp gives the kind as the bridge does.
//
// A resident that is an assistant gets its token and the phone's chat
// (assistant.ts).

import "../../lib/harden";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coresOf, credentialFor, guestOf, kindOf, manifest, memoryOf, newId, schedule, SPAWNS, spawns, write, type Manifest, type Spawn } from "./fleet";
import { Actions, forgejo } from "./actions";
import { assist } from "./assistant";
import { GitGrants, SlotForges, forgeOrigin, gitNote, slotForge } from "./forge";
import { nodeFetch, readDevice, useDevice } from "./node";
import { ENVIRONMENT, Queue, nodeApi } from "./queue";
import { end, message, post, serveSessions } from "./sessions";

const now = () => new Date().toISOString();
// A spawn's next grant is the node's, as its first was (queue.ts's claim).
const git = new GitGrants(
  async (s, holder) => (await nodeApi(manifest(), "GET", `/fleet/spawns/${s.id}?${new URLSearchParams({ git: holder, environment: ENVIRONMENT })}`)).git,
  write,
);
// The forge for each slot's guest, on fleetd's channel to the node (forge.ts).
const forges = new SlotForges(
  slotForge({
    manifest,
    spawns,
    device: () => readDevice(manifest().node!.device!).device.id,
    send: (path, init) => nodeFetch(manifest().node!, path, init),
  }),
);
// Forgejo Actions jobs, each a spawn (actions.ts).
const actions = new Actions(forgejo, write, newId);

// What it runs (systemctl, git): a test stands in for systemctl here.
export const sh = {
  async run(cmd: string[]): Promise<{ ok: boolean; out: string }> {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { ok: (await p.exited) === 0, out: (out + err).trim() };
  },
};
const run = (cmd: string[]) => sh.run(cmd);

// The units that are up, or on their way up: `is-active` prints one state
// per unit, in order.
async function activeUnits(m: Manifest): Promise<Set<string>> {
  const units = [...Object.values(m.slots).map((s) => s.unit), ...Object.values(m.residents).map((r) => r.unit)];
  const { out } = await run(["systemctl", "is-active", ...units]);
  const states = out.split("\n");
  return new Set(units.filter((_, i) => states[i] === "active" || states[i] === "activating" || states[i] === "reloading"));
}

function empty(dir: string) {
  for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
}

export async function start(m: Manifest, s: Spawn, slot: string) {
  const sl = m.slots[slot];
  // An Actions job runs no agent, so has no account.
  const cred = credentialFor(m, s);
  if (cred && !existsSync(cred.file)) throw new Error(`no ${cred.share} for the ${s.account} account at ${cred.file} (${cred.how})`);
  empty(sl.shareDir);
  empty(sl.outboxDir);
  if (s.repo && s.remote?.git) {
    const o = await run(["git", "-C", s.repo, "remote", "get-url", "origin"]);
    s.forge = o.ok ? forgeOrigin(s, o.out) : undefined;
    if (s.forge) writeFileSync(join(sl.shareDir, "forge.json"), JSON.stringify(s.forge) + "\n");
  }
  writeFileSync(join(sl.shareDir, "task.md"), s.remote ? s.task + (s.remote.card ? cardNote(s) : s.interactive ? sessionNote(s) : taskNote(s)) : s.task);
  if (s.interactive) {
    writeFileSync(join(sl.shareDir, "session"), "");
    if (s.task) post(sl.shareDir, message(s.task + (s.remote ? sessionNote(s) : "")));
  }
  if (cred) copyFileSync(cred.file, join(sl.shareDir, cred.share));
  if (s.actions) {
    const a = m.actions;
    if (!a || !s.actions.token) throw new Error("an Actions job, and no Actions here (or its runner's gone)");
    writeFileSync(join(sl.shareDir, "actions.json"), JSON.stringify({ url: a.url, uuid: s.actions.uuid, handle: s.actions.handle, labels: a.labels }) + "\n");
    writeFileSync(join(sl.shareDir, "runner-token"), s.actions.token + "\n", { mode: 0o600 });
  }
  // The node's grant, at the node's /mcp.
  if (s.remote?.token && s.remote.mcp) {
    const mcp = { mcpServers: { corkboard: { type: "http", url: s.remote.mcp, headers: { Authorization: `Bearer ${s.remote.token}` } } } };
    writeFileSync(join(sl.shareDir, "mcp.json"), JSON.stringify(mcp, null, 2) + "\n", { mode: 0o600 });
  }
  if (s.remote?.brainToken) writeFileSync(join(sl.shareDir, "brain-token"), s.remote.brainToken + "\n", { mode: 0o600 });
  // One that can't be had fails the start: on its account's model instead,
  // it would run on what the brain doesn't.
  if (s.brain && m.node && kindOf(m, s) !== "claude" && !s.job) {
    const model = await nodeApi(m, "GET", `/brains/${encodeURIComponent(s.brain)}/model`);
    writeFileSync(join(sl.shareDir, "model.json"), JSON.stringify(model) + "\n", { mode: 0o600 });
  }
  if (s.remote?.memory) writeFileSync(join(sl.shareDir, "memory-url"), s.remote.memory + "\n");
  if (s.remote?.secrets) {
    mkdirSync(join(sl.shareDir, "secrets"), { mode: 0o700 });
    for (const [name, v] of Object.entries(s.remote.secrets)) writeFileSync(join(sl.shareDir, "secrets", name), v, { mode: 0o600 });
  }
  if (s.repo) {
    const b = await run(["git", "-C", s.repo, "bundle", "create", join(sl.shareDir, "repo.bundle"), "HEAD", "--branches"]);
    if (!b.ok) throw new Error(`couldn't bundle ${s.repo}: ${b.out}`);
  }
  if (s.shell) writeFileSync(join(sl.shareDir, "shell.json"), JSON.stringify(s.shell) + "\n");
  if (s.job) writeFileSync(join(sl.shareDir, "job"), s.job + "\n");
  writeFileSync(join(sl.stateDir, "template"), guestOf(m, s) + "\n");
  // "<MiB> <cores>", which the launcher passes to QEMU over the guest's own.
  const size = join(sl.stateDir, "size");
  if (s.memory || s.cores) writeFileSync(size, `${memoryOf(m, s)} ${coresOf(m, s) ?? 1}\n`);
  else rmSync(size, { force: true });
  const r = await run(["systemctl", "start", "--no-block", sl.unit]);
  if (!r.ok) throw new Error(`couldn't start ${sl.unit}: ${r.out}`);
}

// What's said after the task, under a rule, or nothing when there's
// nothing to say (a spawn on no board, holding no secrets).
const note = (said: string, s: Spawn) => {
  const all = (said + secretsNote(s) + gitNote(s)).trim();
  return all ? `\n\n---\n${all}\n` : "";
};

const sessionNote = (s: Spawn) =>
  note(
    s.remote!.card
      ? `This session is corkboard card ${s.remote!.card} on the ${s.remote!.board} board, and you are its agent, ${s.remote!.agent}. The corkboard MCP server is connected for it.`
      : s.remote!.board
        ? `This session is on the corkboard ${s.remote!.board} board, as ${s.remote!.agent}, with no card of its own. The corkboard MCP server is connected for it: list_cards and read_card show the board, and when your work becomes something worth tracking, make a card for it with create_card.`
        : "",
    s,
  );

// A task with no card: its final answer is the spawn's result.
const taskNote = (s: Spawn) =>
  note(
    s.remote!.board
      ? `This task is on the corkboard ${s.remote!.board} board, as ${s.remote!.agent}, with no card of its own; your final answer is its result. The corkboard MCP server is connected for it: list_cards and read_card show the board, and if the work turns up something else worth doing, make a card for it with create_card.`
      : "",
    s,
  );

const cardNote = (s: Spawn) => `

---
This task is corkboard card ${s.remote!.card} on the ${s.remote!.board} board, and you are its agent, ${s.remote!.agent}. The corkboard MCP server is connected for it: claim_card it first, log progress there as you go, use block or request_user_action if you need the user, and submit_for_review when you're done. Your final answer is posted to the card too.${secretsNote(s)}${gitNote(s)}
`;

const secretsNote = (s: Spawn) => {
  const names = Object.keys(s.remote?.secrets ?? {});
  return names.length ? `\n\nWhat you hold is in /mnt/share/secrets/, a file each: ${names.join(", ")}.` : "";
};

// Its outbox, into the spawn's own directory, before the slot is reused.
function collect(m: Manifest, s: Spawn) {
  const sl = m.slots[s.slot!];
  const dir = join(SPAWNS, s.id);
  mkdirSync(dir, { recursive: true });
  if (existsSync(sl.outboxDir)) cpSync(sl.outboxDir, dir, { recursive: true });
  const exit = existsSync(join(dir, "exit")) ? Number(readFileSync(join(dir, "exit"), "utf8").trim()) : undefined;
  return exit;
}

export async function tick() {
  const m = manifest();
  const all = spawns();
  const active = await activeUnits(m);

  for (const s of all) {
    if (s.state === "queued" && s.stopRequested) write({ ...s, state: "stopped", ended: now() });
    if (s.state !== "running") continue;
    const unit = m.slots[s.slot!]?.unit;
    if (unit && active.has(unit)) {
      // A session is asked to finish first, so its work comes back; one
      // that hasn't in a couple of minutes is stopped as a task is.
      if (s.stopRequested && s.interactive && !s.ending) {
        end(m, s);
        write({ ...s, ending: now() });
      } else if (s.stopRequested && (!s.interactive || Date.now() - Date.parse(s.ending!) > 120_000)) await run(["systemctl", "stop", "--no-block", unit]);
      continue;
    }
    const exit = collect(m, s);
    // A session asked to finish that did is done, not stopped.
    const state = s.stopRequested && !(s.interactive && exit === 0) ? "stopped" : exit === 0 ? "done" : "failed";
    write({ ...s, state, exit, ended: now(), error: exit === undefined && !s.stopRequested ? "the slot stopped without finishing the task (journalctl -u " + unit + ")" : s.error });
    s.state = state;
  }

  if (m.node?.device) forges.keep(m);
  await git.step(m, spawns());
  await actions.step(m, spawns());

  // Again, with what the steps wrote (an Actions job's new spawn).
  const queued = spawns();
  const plan = schedule(m, queued, await activeUnits(m));
  for (const f of plan.fail) {
    const s = queued.find((x) => x.id === f.id)!;
    write({ ...s, state: "failed", error: f.error, ended: now() });
  }
  for (const { id, slot } of plan.start) {
    const s = queued.find((x) => x.id === id)!;
    try {
      await start(m, s, slot);
      write({ ...s, state: "running", slot, started: now() });
      console.log(`${id}: ${s.template} in ${slot}`);
    } catch (e: any) {
      write({ ...s, state: "failed", error: String(e?.message ?? e), ended: now() });
      console.error(`${id}: ${e?.message ?? e}`);
    }
  }
}

// fleetd stopping. What it claimed from the queue and hasn't started goes
// back there, for whichever fleetd looks next. With the machine going down
// (a shutdown, or WSL ending the distro as one), its running spawns' slots
// go too, and nothing would be left to say how they went: they're stopped here,
// what they handed back collected, and the Worker told each failed (done,
// one that had finished), rather than left running there for good. Only
// fleetd restarting (a switch), they run on, and the next one finds them.
export async function shutdown(queue?: Pick<Queue, "release" | "report">) {
  const m = manifest();
  if ((await run(["systemctl", "is-system-running"])).out === "stopping") {
    const running = spawns().filter((s) => s.state === "running" && m.slots[s.slot!]);
    // Each one's whole stop, the guest's ACPI power-off and all; one the
    // machine stopped first is already down.
    if (running.length) await run(["systemctl", "stop", ...running.map((s) => m.slots[s.slot!].unit)]);
    for (const s of running) {
      const exit = collect(m, s);
      const state = exit === 0 ? "done" : s.stopRequested ? "stopped" : "failed";
      write({ ...s, state, exit, ended: now(), ...(state === "failed" && { error: `its host (${ENVIRONMENT}) shut down while it ran` }) });
    }
  }
  if (!queue) return;
  await queue.release();
  await queue.report();
}

// Not enrolled until the setup's device step writes file: one line, then
// quiet until it's there (the Worker's tokens come from it, so every
// look before would only fail with ENOENT).
export async function waitForDevice(file: string, every = 2000, log: (s: string) => void = console.log) {
  if (existsSync(file)) return;
  log(`fleetd: not enrolled yet (no ${file}); waiting for it`);
  while (!existsSync(file)) await new Promise((done) => setTimeout(done, every));
  log("fleetd: enrolled");
}

// Run, not imported by a test.
if (import.meta.main) {
  console.log("fleetd: watching", SPAWNS);
  if (manifest().node?.device) await waitForDevice(manifest().node!.device!);
  // The Worker knows fleetd by its relay-only device.
  if (manifest().node?.device) useDevice(manifest().node!.device!);
  // The manifest's assistants as it is now: one added later waits for a restart.
  for (const [name, r] of Object.entries(manifest().residents)) {
    if (!r.assistant) continue;
    if (!r.brain) console.error(`${name}: an assistant with no brain, so no token to give it`);
    else assist(name, r.brain, r.assistant, manifest().node);
  }
  const queue = new Queue();
  queue.start();
  serveSessions();
  // A signal ends the loop between steps, never in one (a slot half
  // started), then shutdown runs.
  let stopping = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopping) {
      await tick().catch((e) => console.error("fleetd:", e));
      await queue.step(await activeUnits(manifest()).catch(() => undefined));
      if (!stopping) await new Promise<void>((done) => ((wake = done), setTimeout(done, 2000)));
    }
  })();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      wake();
      await loop;
      await shutdown(queue).catch((e) => console.error("fleetd: stopping:", e));
      process.exit(0);
    });
}
