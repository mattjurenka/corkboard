// The bridge's half of cloud boards: Neovim asks it for cards, and it asks
// the Worker (cloud-session.ts). Neovim's requests come in on its RPC
// channel as the notification rpcnotify(chan, "corkboard.cloud", id, op,
// ...args); the bridge answers each with nvim_exec_lua of
// corkboard.cards.cloud.answer { id, error?, result? }, instead of passing
// them to the page (see server.ts's pump, and cards/cloud.lua for why not
// rpcrequest). Each event a board's socket brings goes to every subscribed
// Neovim as nvim_exec_lua of corkboard.cards.cloud_event, so a change made
// anywhere (another machine, an agent, the API) shows at once.
//
// Boards are the bridge's node's (node/app.ts's boards), their events from
// the node's replica, and so is the day plan (plan.lua's plan_*), its events
// from the node's day object as the Worker's user socket's would be.

import { hostname } from "node:os";
import { Cloud, Session as CloudSession, type Listener, USER } from "./cloud-session";
import { CLOUD, token } from "./cloud";
import { host } from "./host";
import { canonical } from "./forge-git";
import * as remote from "./remote";
import type { AppNode } from "./node/app";
import type { Peers } from "./peers";
import { RESOURCES, STATE_DIR } from "./dirs";
import { type Setup, machineSetup } from "./wsl";
import { restart } from "./restart";
import { ONLY_HERE, publishToRelay } from "./publish";

// cards/cloud.lua's board operations.
const BOARD_OPS = new Set(["resolve", "boards", "subscribe", "make", "create", "update", "log", "archive", "delete", "touch", "token", "revoke"]);

// The environment this machine is, as its fleetd names it (fleet/fleetd/queue.ts).
export const ENVIRONMENT = process.env.CORKBOARD_FLEET_ENVIRONMENT ?? hostname();

// A clone's remotes, origin first, as URLs another machine can clone from: no
// local paths, and no credentials in them.
async function remotes(root: string): Promise<string[]> {
  const proc = Bun.spawn(["git", "-C", root, "config", "--get-regexp", "^remote\\..*\\.url$"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return [];
  const urls = out
    .split("\n")
    .map((line) => line.match(/^remote\.(.+)\.url (\S+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .sort((a, b) => Number(b[1] === "origin") - Number(a[1] === "origin"))
    .map((m) => m[2].replace(/^(https?:\/\/)[^\/@]*@/, "$1"))
    // The forge's as every machine of the account writes it (forge-git.ts), not this bridge's port.
    .map((u) => canonical(u) ?? u)
    .filter((u) => /^(https?:\/\/|ssh:\/\/|git:\/\/|corkboard:\/\/|[\w.-]+@[\w.-]+:)\S{1,500}$/.test(u));
  return [...new Set(urls)].slice(0, 8);
}

export { USER, type Listener } from "./cloud-session";

const cloud = new Cloud({
  cloud: CLOUD,
  token,
  socket: (url, t) => new WebSocket(url, { headers: { Authorization: `Bearer ${t}` } } as any),
  environment: ENVIRONMENT,
  remotes,
  machine: () => ({ ...host(), environment: ENVIRONMENT }),
  self: remote.self,
  peers: () => peers,
});

// The bridge's node (node/app.ts), when it runs: the brains are its.
let node: AppNode | undefined;
export const useNode = (n: AppNode) => (node = n);
// The account's hubs, watched through the node (peers.ts).
let peers: Peers | undefined;
export const usePeers = (p: Peers) => (peers = p);

// The account put on the relay: e2ee.ts's, and the bridge restarted after.
async function relayDeps() {
  const e2ee = await import("./e2ee");
  return { publish: (invite: string | null, pass?: string) => e2ee.publishAccount(pass ?? (process.env.CORKBOARD_E2EE_PASSPHRASE || undefined), invite), restart };
}

// Fleet in WSL on a Windows PC (wsl.ts): one setup for the bridge, whichever
// Neovim asks, with the account's word from the node, the Worker's on when
// the distro's fleetd last checked in, and its device signed here.
let setup: Setup | undefined;
export function fleetSetup(): Setup {
  return (setup ??= machineSetup(STATE_DIR, RESOURCES, {
    account: async () => {
      if (!node) throw new Error("there's no node here");
      const nodes = (await node.nodes("nodes_list", [])) as { url?: string } | null;
      if (!nodes?.url) throw new Error(ONLY_HERE(new URL(CLOUD).host));
      const brains = ((await node.brains("brains_get", [])) ?? []) as { default?: boolean; account?: unknown }[];
      const brain = brains.find((b) => b.default);
      // The forge's user owns the account's repos: a spawn's grant is for those.
      const user = await node
        .forge("/api/v1/user", { headers: { accept: "application/json" } })
        .then((r) => (r.ok ? (r.json() as Promise<{ login?: unknown }>) : null))
        .catch(() => null);
      return {
        nodeUrl: nodes.url,
        defaultAccount: typeof brain?.account === "string" && brain.account ? brain.account : null,
        repos: typeof user?.login === "string" ? [`${user.login}/*`] : [],
      };
    },
    seen: async (environment) => {
      const res = await fetch(`${CLOUD}/api/fleet/environments`, { headers: { Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const envs = (await res.json()) as { name?: string; seen?: string }[];
      return envs.find((e) => e.name === environment)?.seen ?? null;
    },
    sign: async (device, box, name) => (await import("./e2ee")).fleetCert(device, box, name),
    publish: {
      host: new URL(CLOUD).host,
      online: async () => (await import("./e2ee")).accountOnline(),
      run: async (log) => {
        log(`putting the account on ${new URL(CLOUD).host}`);
        const got = await publishToRelay(await relayDeps());
        // The relay wants an invite, which only Settings' field takes.
        if ("invite" in got) throw new Error(`${new URL(CLOUD).host} wants an invite: ${ONLY_HERE(new URL(CLOUD).host)}`);
        // The node syncs with the relay from its start (Replicas.start).
        return got.restarting ? "restarting" : "restart corkboard to finish";
      },
    },
  }));
}

// A Neovim session's view of the cloud: what it follows, so closing the
// session stops its sockets once nobody else uses them. sessions: the fleet
// view's (away.ts's list, for this Neovim's page).
export class Session extends CloudSession {
  // The fleet setup's events this session follows.
  private unsetup?: () => void;
  // The node's boards this session follows, and the way to stop.
  private following = new Set<string>();
  private unfollow?: () => void;
  // The node's day events this session follows.
  private unfollowDay?: () => void;

  // c: the Worker, as cloud-session.ts reaches it; a test's own.
  constructor(listener: Listener, sessions?: () => unknown[], c: Cloud = cloud) {
    super(c, listener, sessions);
  }

  override async call(op: string, args: any[]): Promise<unknown> {
    if (op.startsWith("nodes_")) return node ? node.nodes(op, args) : null;
    // The Fleet tab's setup checklist: the checks; a step's action, its
    // output coming as events; the pause and always-on toggles; the
    // download let go of.
    if (op === "fleet_setup_status" || op === "fleet_setup_run" || op === "fleet_setup_set" || op === "fleet_setup_cancel") {
      const s = fleetSetup();
      this.unsetup ??= s.on((e) => this.listener(USER, e));
      if (op === "fleet_setup_status") return s.status();
      if (op === "fleet_setup_set") return s.set(args[0] ?? {});
      if (op === "fleet_setup_cancel") return s.cancel();
      s.run(String(args[0]), args[1] ?? {}).catch((e) => console.error(`fleet setup: ${(e as Error).message}`));
      return null;
    }
    // A new device let into the account (:AgentPair).
    if (op === "pair_status") return (await import("./e2ee")).pairStatus();
    if (op === "pair_approve") return (await import("./e2ee")).pairApprove(args[0], args[1]);
    if (op === "pair_confirm") return (await import("./e2ee")).pairConfirm(args[0], !!args[1]);
    // An account only on this machine put on the relay (Settings, and the
    // Fleet tab's banner): where it is, and the attempt, with the relay's
    // invite and the key's passphrase when they're wanted.
    if (op === "account_relay") return (await import("./e2ee")).relayState();
    if (op === "account_publish") return publishToRelay(await relayDeps(), args[0], args[1]);
    // Another of the account's devices revoked (Settings' devices).
    if (op === "device_revoke") return (await import("./e2ee")).deviceRevoke(args[0], args[1]).then(() => null);
    // A fleet host's fleetd let in as a relay-only device (Add a fleet host).
    if (op === "fleet_certify") return (await import("./e2ee")).fleetCertify(args[0], args[1]);
    // The calendar's Google consent (Connect calendar): its address, to open.
    if (op === "calendar_connect") {
      const res = await fetch(`${CLOUD}/api/calendar/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
        signal: AbortSignal.timeout(30_000),
      });
      const json = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !json.url) throw new Error(`the calendar: ${json.error ?? `HTTP ${res.status}`}`);
      return json.url;
    }
    // Git through the forge gate (Give git access).
    if (op === "forge_status") return (await import("./e2ee")).forgeStatus();
    if (op === "forge_grant") return (await import("./e2ee")).forgeGrant(args[0]);
    if (op === "forge_grants") return (await import("./e2ee")).forgeGrants();
    if (op === "forge_revoke") return (await import("./e2ee")).forgeRevoke(args[0]);
    // A card's pull request (prs.ts): merged from review.lua's approve, by
    // the user (args[2]) or by autopilot after its review, which it posts.
    if (op === "pr_merge" || op === "pr_review") {
      if (!node) throw new Error("there's no node here to reach the forge through");
      const { PR_TOOLS } = await import("./node/prs");
      if (op === "pr_review") return PR_TOOLS.review_pr.run({ repo: args[0], number: args[1], verdict: args[2], body: args[3] }, { forge: node.forge, me: "autopilot" });
      return PR_TOOLS.merge_pr.run({ repo: args[0], number: args[1] }, { forge: node.forge, me: args[2] ? "user" : "autopilot", user: !!args[2] });
    }
    // The Git tab's forge: its repositories, CI and open PRs.
    if (op === "git_forge") {
      if (!node) throw new Error("there's no node here to reach the forge through");
      return (await import("./node/prs")).overview({ forge: node.forge, me: "user" });
    }
    // A clone here put on the forge and made to follow it (forge-git.ts's
    // adopt; Put this project on the forge): the directory, the name there,
    // and whether the remote it came from keeps its main.
    if (op === "forge_adopt") {
      if (!node?.forge) throw new Error("there's no node here to reach the forge through");
      return (await import("./forge-git")).adopt(String(args[0]), node.forge, { name: args[1] ? String(args[1]) : undefined, follows: args[2] === true });
    }
    // A branch given to the remote the project's main is kept on (forge-git.ts's offer): the directory, the branch.
    if (op === "forge_offer") return (await import("./forge-git")).offer(String(args[0]), String(args[1]));
    // Its files: repo, ref, path.
    if (op === "git_files") {
      if (!node) throw new Error("there's no node here to reach the forge through");
      return (await import("./node/prs")).contents({ forge: node.forge, me: "user" }, args[0], args[1], args[2] ?? "");
    }
    // A session on a board: queued with node: true, its grant the node's;
    // and, once the fleet's sealed on the node, queued by the node.
    if (node && op === "fleet_session") {
      const asked = args[2] ? [...args.slice(0, 3), true, ...args.slice(4)] : args;
      return (await node.fleet(op, asked)) ?? super.call(op, asked);
    }
    // An environment that's gone, forgotten by the Worker and the node both.
    if (op === "fleet_forget") {
      // The node's goes even where the Worker's doesn't.
      const said = await super.call(op, args).then(() => undefined, (e: Error) => e);
      await node?.fleet(op, args);
      if (said) throw said;
      return null;
    }
    // The fleet view's, with what the node keeps sealed put back.
    if (node && op === "fleet_get") {
      const got = await super.call(op, args);
      return (await node.fleet("fleet_open", [got])) ?? got;
    }
    if (node && (op === "note_get" || op === "note_put" || op === "goals")) return node.notes(op, args);
    if (node && op.startsWith("plan_")) {
      if (op === "plan_subscribe") {
        this.unfollowDay ??= node.onDay((event) => this.listener(USER, event));
        return null;
      }
      if (op === "plan_boards") return this.board(node, "boards", []);
      return node.plans(op, args);
    }
    if (node && BOARD_OPS.has(op)) {
      const answer = await this.board(node, op, args);
      if (answer !== undefined) return answer;
    }
    const here = node && op.startsWith("brains_") ? await node.brains(op, args) : undefined;
    return here !== undefined ? here : super.call(op, args);
  }

  // A board operation, answered by the node.
  private async board(n: AppNode, op: string, args: any[]): Promise<unknown> {
    if (op === "resolve") return ((await n.boards("resolve", args)) as string | null) ?? args[0];
    const [key] = args;
    if (op !== "boards" && (typeof key !== "string" || !key)) return undefined;
    if (op === "subscribe" || op === "make") {
      const [, name, here, make, commit] = args;
      const found = here ? await remotes(here) : [];
      const place = { root: here ?? null, environment: ENVIRONMENT, ...(commit && { commit }), ...(found.length && { remotes: found }) };
      const answer = await n.boards(op, [key, name, place, op === "make" || !!make]);
      if (op === "subscribe" && answer !== null) {
        this.following.add(key);
        this.unfollow ??= n.onBoard((k, event) => this.following.has(k) && this.listener(k, event));
      }
      return answer;
    }
    return n.boards(op, args);
  }

  override close() {
    super.close();
    this.unsetup?.();
    this.unfollow?.();
    this.unfollowDay?.();
  }
}
