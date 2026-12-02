// The node's consolidator: what turns a brain's episodes into its log, and
// its log into its long-term memory, on the machine that recorded them
// (.agent/plans/local-memory.md). The Worker's (corkboard-cloud's
// memory.ts), over Episodes and Data; the prompts and the checks on what
// comes back are lib/memory/consolidate.ts's.
//
// Every minute or so it looks at each brain on the node: once the episodes
// waiting have been quiet for QUIET, it reads them, a few at a time; with
// none waiting and a day turned over on a log not yet rolled up, it rewrites
// the memory from it. The thinking is `think` (lib/think.ts), with the
// brain's own model and key: `claude -p` on the user's account where it
// names none. After a run that failed, the next waits an hour, then two, up
// to a day.

import { type Model, parseModel, sessionEnv, think } from "../../lib/think";
import { ATTEMPTS, DAY_CHARS, PAGES_MAX, QUIET, ROLLUP_DAYS, flushInput, flushPrompt, pageInput, pagePrompt, parseFlush, parsePage, parseRollup, render, rollupInput, rollupPrompt, shorterInput } from "../../lib/memory/consolidate";
import type { Data } from "./data";
import type { Episode, Episodes } from "./episodes";
import type { Handoff } from "./handoff";
import { before, logText, pageId } from "./search";

// A system prompt and an input, to the text that comes back, for a brain.
export type Think = (prompt: string, input: string, brain: string) => Promise<string>;

// What a brain thinks with: its settings' model, and the secret of the hold
// its model_key names, which stays on this machine.
export type BrainModel = Record<string, unknown> & { model?: unknown; model_key?: unknown };

export function brainModel(b: BrainModel | undefined, secret: (hold: string) => string | undefined): { model: Model; key?: string } {
  const hold = typeof b?.model_key === "string" ? b.model_key : undefined;
  const key = hold && secret(hold);
  if (hold && !key) throw new Error(`its model_key, ${hold}, has no secret on this machine`);
  return { model: parseModel(typeof b?.model === "string" ? b.model : null), key: key || undefined };
}

// What a Claude Code session on the brain's model is started with (lib/think.ts's
// sessionEnv), and its model's name: for a session here (app.ts's
// brains_session) or in a VM (server.ts's /api/node/brains/<name>/session,
// fleetd's). Throws when it can't run.
export function brainSession(b: BrainModel | undefined, secret: (hold: string) => string | undefined): { env: Record<string, string>; model: string | null } {
  const m = brainModel(b, secret);
  return { env: sessionEnv(m.model, m.key), model: m.model.model ?? null };
}

export function brainThink(settings: (brain: string) => BrainModel | undefined, secret: (hold: string) => string | undefined): Think {
  return async (prompt, input, brain) => (await think({ system: prompt, input, ...brainModel(settings(brain), secret) })).text;
}

// after: once a brain's run has finished (serve.ts embeds what it wrote).
// leads: whether this node is the one to roll up, the account's others
// having the same log (serve.ts: the node the tunnel goes to); always,
// without it. handoff: where a node that doesn't lead gives its episodes,
// and the one that does takes them (handoff.ts); without it, each node
// reads its own. quiet: in place of QUIET (a test's).
export type ConsolidatorOptions = {
  data: Data;
  episodes: Episodes;
  think?: Think;
  now?: () => number;
  every?: number;
  quiet?: number;
  after?: (brain: string) => Promise<void>;
  leads?: () => Promise<boolean>;
  handoff?: Pick<Handoff, "give" | "take">;
};

export class Consolidator {
  private readonly data: Data;
  private readonly episodes: Episodes;
  private readonly think: Think;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(private o: ConsolidatorOptions) {
    this.data = o.data;
    this.episodes = o.episodes;
    this.think = o.think ?? brainThink((brain) => o.data.brains().find((b) => b.name === brain), () => undefined);
    this.now = o.now ?? Date.now;
    // Read once it's quiet.
    o.episodes.onAdded = (brain) => o.episodes.setMeta(brain, "consolidate_at", String(this.now() + (o.quiet ?? QUIET)));
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.o.every ?? 60_000);
    this.timer.unref?.();
    void this.tick();
  }

  async stop() {
    clearInterval(this.timer);
    await this.running;
  }

  // Each brain in turn, one run at a time.
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      for (const b of this.data.brains()) await this.tend(b.name);
    })().finally(() => (this.running = undefined));
    return this.running;
  }

  private async tend(brain: string) {
    try {
      if (this.o.handoff && (await this.leads())) await this.o.handoff.take(brain);
      if (!(await this.due(brain))) return;
      if (Number(this.episodes.meta(brain, "consolidate_after") ?? 0) > this.now()) return;
    } catch (e) {
      return console.error(`consolidate: ${brain}: ${e instanceof Error ? e.message : e}`);
    }
    try {
      await this.consolidate(brain);
      this.episodes.setMeta(brain, "consolidate_failures", "0");
      await this.o.after?.(brain).catch((e) => console.error(`consolidate: ${brain}: after: ${e instanceof Error ? e.message : e}`));
    } catch (e) {
      const failures = Number(this.episodes.meta(brain, "consolidate_failures") ?? 0) + 1;
      this.episodes.setMeta(brain, "consolidate_failures", String(failures));
      this.episodes.setMeta(brain, "consolidate_after", String(this.now() + Math.min(3600_000 * 2 ** (failures - 1), 86_400_000)));
      console.error(`consolidate: ${brain}: ${e instanceof Error ? e.message : e}`);
    }
  }

  // Everything waiting: the episodes, then a rollup if one is due; or,
  // another node leading, the episodes handed to it.
  async consolidate(brain: string) {
    if (this.o.handoff && !(await this.leads())) return this.handOver(brain);
    for (;;) {
      const c = await this.consolidation(brain);
      for (const e of c.episodes) await this.consolidated(brain, e.episode, await this.think(e.prompt, e.input, brain));
      if (c.episodes.length) continue;
      if (!c.rollup) return;
      // A page that fails is let be till the next rollup; the memory isn't.
      for (const p of c.rollup.pages)
        try {
          await this.compiled(brain, p.project, p.version, p.ids, await this.think(p.prompt, p.input, brain));
        } catch (e) {
          console.error(`consolidate: ${brain}: page ${p.project}: ${e instanceof Error ? e.message : e}`);
        }
      // A memory over the ceiling is asked for again, once, shorter: the
      // same answer an hour on would most likely be too long again.
      const input = c.rollup.input();
      let answer = await this.think(c.rollup.prompt, input, brain);
      const first = parseRollup(answer, this.data.note(brain, "memory")?.body ?? "");
      if ("over" in first && first.over) answer = await this.think(c.rollup.prompt, shorterInput(input, answer, first.over), brain);
      await this.rolledUp(brain, c.rollup.through, c.rollup.version, answer);
      return;
    }
  }

  private async leads() {
    return (await this.o.leads?.().catch(() => true)) ?? true;
  }

  private today() {
    return this.data.dayOf(new Date(this.now()).toISOString());
  }

  // The days the next rollup reads: those since the last one's (by any
  // machine of the account), up to yesterday, and never more than
  // ROLLUP_DAYS of them.
  private rollupDays(brain: string): { from: string; through: string } | null {
    const through = before(this.today(), 1);
    const last = this.data.rolled(brain);
    const earliest = before(through, ROLLUP_DAYS - 1);
    const from = last && last >= earliest ? before(last, -1) : earliest;
    return from <= through ? { from, through } : null;
  }

  // Whether the consolidator is worth running: the episodes waiting are
  // quiet, or a rollup is due. Days turned over with no log are rolled past.
  private async due(brain: string): Promise<boolean> {
    if (this.episodes.list(brain, 1, true).length) return Number(this.episodes.meta(brain, "consolidate_at") ?? 0) <= this.now();
    const days = this.rollupDays(brain);
    if (!days) return false;
    if (this.data.entries(brain, days.from, days.through).length) return this.leads();
    if (this.data.entries(brain).length) await this.data.setRolled(brain, days.through);
    return false;
  }

  // What to do next: a few of the episodes waiting, each the part of its
  // session not yet read; with none waiting, the log of the days since the
  // last rollup and the long-term memory to rewrite from it. An episode with
  // nothing to read is done with here; one tried ATTEMPTS times without an
  // answer, let go of.
  async consolidation(brain: string) {
    const b = this.data.brain(brain);
    const who = { name: brain, title: b.title, description: b.description, timezone: this.data.timeZone };
    const memory = this.data.note(brain, "memory");
    const episodes: { episode: Episode; prompt: string; input: string }[] = [];
    for (const e of this.episodes.list(brain, 200, true, true)) {
      if (episodes.length >= 3) break;
      const { text, through } = render(this.episodes.transcript(brain, e.id) ?? "", this.episodes.through(brain, e.session));
      // Older than the rollup reaches, kept as it is.
      const old = e.at < before(this.today(), ROLLUP_DAYS) + "T00:00:00Z";
      if (!text.trim() || e.attempts >= ATTEMPTS || old) {
        if (text.trim() && !old) console.error(`consolidate: ${brain}: let go of episode ${e.id} after ${e.attempts} tries`);
        this.episodes.finish(brain, e.id, e.session, through);
        continue;
      }
      this.episodes.tried(brain, e.id);
      episodes.push({ episode: e, prompt: flushPrompt(who), input: flushInput(memory?.body ?? "", text, this.data.items(brain, e.project ?? null, true)) });
    }
    if (episodes.length) return { episodes, rollup: null };

    const days = this.rollupDays(brain);
    const log = days ? this.data.entries(brain, days.from, days.through) : [];
    if (!days || !log.length || !(await this.leads())) return { episodes, rollup: null };
    // The projects the days' log names, those with the most entries first.
    const counts = new Map<string, number>();
    for (const e of log) if (e.project) counts.set(e.project, (counts.get(e.project) ?? 0) + 1);
    const pages = [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, PAGES_MAX)
      .map(([project]) => {
        const page = this.data.note(brain, pageId(project));
        const theirs = log.filter((e) => e.project === project);
        const text = theirs.map((e) => `- [e:${e.id}] ${e.day} ${e.who}: ${e.text.replace(/\n/g, "\n  ")}`).join("\n").slice(-DAY_CHARS);
        return { project, version: page?.version ?? 0, ids: theirs.map((e) => e.id), prompt: pagePrompt(who, project), input: pageInput(page?.body ?? "", text) };
      });
    return {
      episodes,
      rollup: {
        through: days.through,
        version: memory?.version ?? 0,
        pages,
        prompt: rollupPrompt(who),
        // After the pages, so it knows which there are.
        input: () =>
          rollupInput(
            memory?.body ?? "",
            logText(log, this.data.timeZone, false, DAY_CHARS, true),
            this.data.notes(brain).filter((n) => n.id.startsWith("project-") && n.kind === "project").map((n) => n.id.slice("project-".length)),
          ),
      },
    };
  }

  // An episode's answer: its bullets in the log, on the day its part of the
  // session ended, each kept once however often it's written, and the items
  // it opened and closed (only its project's open ones close). An episode a
  // newer upload of its session replaced meanwhile is let be.
  async consolidated(brain: string, e: Episode, text: string): Promise<number> {
    const transcript = this.episodes.transcript(brain, e.id);
    if (transcript === undefined) return 0;
    const { through } = render(transcript, this.episodes.through(brain, e.session));
    const at = through ?? e.at;
    const flush = parseFlush(text);
    const open = new Set(this.data.items(brain, e.project ?? null, true).map((i) => i.id));
    const added = await this.data.addEntries(
      brain,
      flush.bullets.map((b, n) => ({ at, who: e.agent, text: b, key: `episode:${e.id}:${n}`, project: e.project })),
    );
    await this.data.openItems(
      brain,
      flush.opened.map((i, n) => ({ at, by: e.agent, owner: i.owner, text: i.text, key: `episode:${e.id}:item:${n}`, project: e.project })),
    );
    for (const c of flush.closed) if (open.has(c.id)) await this.data.closeItem(brain, c.id, e.agent, c.how, at);
    this.episodes.finish(brain, e.id, e.session, through);
    return added;
  }

  // The episodes waiting, given to the node that leads, each marked read
  // here as far as it goes, so what this node reads later of the same
  // session starts after it.
  private async handOver(brain: string) {
    for (const e of this.episodes.list(brain, 200, true, true)) {
      const transcript = this.episodes.transcript(brain, e.id) ?? "";
      const was = this.episodes.through(brain, e.session);
      const { text, through } = render(transcript, was);
      if (text.trim()) await this.o.handoff!.give(brain, e, transcript, was);
      this.episodes.finish(brain, e.id, e.session, through);
    }
  }

  // A page's answer: the project's page rewritten, over the version it was
  // given; nothing, when the log added nothing to it.
  async compiled(brain: string, project: string, version: number, ids: string[], text: string) {
    const id = pageId(project);
    const was = this.data.note(brain, id);
    const r = parsePage(text, was?.body ?? "", new Set(ids));
    if (!r) return was;
    if ("error" in r) throw new Error(r.error);
    return this.data.putNote(brain, id, { kind: "project", title: was?.title ?? project, body: r.page }, version, true);
  }

  // A rollup's answer: the long-term memory rewritten, over the version it
  // was given; suggestions for the soul go in the log for the user to take
  // up by hand, since the soul is never the consolidator's to write.
  async rolledUp(brain: string, through: string, version: number, text: string) {
    const days = this.rollupDays(brain);
    if (!days || through < days.from || through > days.through) throw new Error(`nothing to roll up through ${through}`);
    const was = this.data.note(brain, "memory");
    const r = parseRollup(text, was?.body ?? "");
    if ("error" in r) throw new Error(r.error);
    const put = await this.data.putNote(brain, "memory", { kind: "memory", title: was?.title ?? "Long-term memory", body: r.memory }, version, true);
    const at = new Date(this.now()).toISOString();
    await this.data.addEntries(
      brain,
      r.suggestions.map((s, n) => ({ at, who: "consolidator", text: `Suggested for the soul: ${s}`, key: `rollup:${through}:${n}` })),
    );
    await this.data.setRolled(brain, through);
    return put;
  }
}
