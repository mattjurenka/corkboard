// Fleet on a Windows PC, in WSL 2: the Fleet tab's setup checklist
// (fleet.lua), and the distro kept running once it's done.
//
// The fleet runs in a distro of its own, `fleet`: NixOS-WSL with
// corkboard's fleet host module (fleet-host.ts writes its flake), whose
// fleetd starts agents in KVM VMs inside it. Getting there is ten steps,
// each a read-only check and an action that makes it so:
//
//   windows   WSL 2 can run here (build, virtualization, `wsl --status`);
//             wsl --install --no-distribution, elevated, then a restart
//   update    WSL itself is recent; wsl --update
//   distro    `fleet` exists; NixOS-WSL's release downloaded, checked and imported
//   kvm       /dev/kvm inside it; nestedVirtualization in .wslconfig
//   config    ~/fleet-host/flake.nix is this app's; written from the account
//   apply     it's switched to; nixos-rebuild switch
//   device    fleetd's relay-only device has its cert; made there, signed here
//   network   the node's URL answers from inside; networkingMode=mirrored
//   fleetd    it runs and the Worker heard from it lately; started
//   join      the user said how much this PC gives; the joined marker
//
// fleet_setup_status checks them in order up to the first that isn't done,
// which has the action; the rest are blocked behind it. A check never boots
// the distro: whether it runs is `wsl -l --running`, and a check inside it
// is made only while it does, else the last time it passed stands.
// fleet_setup_run(step) does that step's action, its output streamed to
// the tab as { type: "fleet_setup" } events. What setup has done is kept in
// state/fleet-setup.json, so it goes on after the restart step 1 asks for.
//
// Once every step is done, the bridge holds a `wsl -d fleet` child open
// while it runs (cat of a pipe it holds), which keeps WSL from stopping the distro
// when nothing else is in it; paused, it doesn't. With alwaysOn, .wslconfig's
// vmIdleTimeout=-1 keeps the VM up with the app closed too.
//
// Everything outside (commands, the download, the account, the Worker, the
// clock) comes in through Deps, so wsl.test.ts runs it all without Windows.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, release, totalmem, uptime } from "node:os";
import { dirname, join } from "node:path";
import { type Dict, dict, hasKey, own } from "../lib/dict";
import { DEVICE_FILE, DISTRO_RESERVE, FLAKE_DIR, HOME, NIXOS_WSL_TAG, OWNER, SLOT_OVERHEAD, hostFlake, memoryBudget, sizing } from "./fleet-host";

export const DISTRO = "fleet";

// NixOS-WSL's release, as GitHub lists it: the asset for each of Windows'
// architectures, its size and its sha256 (the release's own .sha256 file
// and GitHub's digest agree, 2026-12-01). A download that doesn't hash to
// this is thrown away.
export const NIXOS_WSL: { readonly [arch: string]: { asset: string; size: number; sha256: string } } = {
  x64: { asset: "nixos.wsl", size: 577813513, sha256: "e7180ad555fdcb8e1e057e2ef056de467603a5e502ff8531053738371be3f6b9" },
  arm64: { asset: "nixos.aarch64.wsl", size: 577212482, sha256: "5453e74110f8b0ae4ee4fd2b2bb7a1a0e01f0682cca655715081438bdf8d91e7" },
};
export const nixosWslUrl = (asset: string) => `https://github.com/nix-community/NixOS-WSL/releases/download/${NIXOS_WSL_TAG}/${asset}`;

// What fleetd waits for before it claims anything: the user's yes to how
// much this PC gives, written by the join step. fleetd (fleet.ts's JOINED)
// asks only that it is there; the contents are the join step's own check.
export const JOINED_MARKER = `${HOME}/.local/state/corkboard/fleet/joined.json`;
export type Joined = { v: 1; slots: number; memory: number; at: string };

// The oldest Windows `wsl --install` works on, and the oldest WSL whose
// --version, mirrored networking and nested virtualization setup expects.
const MIN_BUILD = 19041;
const MIN_WSL = [2, 0, 0];
// A fleetd heard from longer ago than this is gone (fleet.lua's stale()).
const SEEN_WITHIN = 180_000;
// The distro's own tools, whatever PATH wsl.exe hands it.
const BIN = "/run/current-system/sw/bin";
// /etc/profile, quietly, before each script inside the distro (inside).
export const PROFILE = ". /etc/profile >/dev/null 2>&1 </dev/null; ";

// ---- wsl.exe's output ------------------------------------------------------

// wsl.exe writes UTF-16LE (unless WSL_UTF8=1), while what runs inside the
// distro writes UTF-8. Told apart by the first bytes: a BOM, or ASCII's
// zero high byte. Streamed, so a chunk may end mid-character.
export class WslDecoder {
  private dec?: TextDecoder;
  private head = new Uint8Array(0);

  write(chunk: Uint8Array): string {
    if (!this.dec) {
      const all = new Uint8Array(this.head.length + chunk.length);
      all.set(this.head);
      all.set(chunk, this.head.length);
      if (all.length < 2) {
        this.head = all;
        return "";
      }
      const utf16 = (all[0] === 0xff && all[1] === 0xfe) || (all[1] === 0 && all[0] !== 0);
      this.dec = new TextDecoder(utf16 ? "utf-16le" : "utf-8");
      chunk = all;
    }
    return this.dec.decode(chunk, { stream: true });
  }

  end(): string {
    if (!this.dec) return this.head.length ? new TextDecoder().decode(this.head) : "";
    return this.dec.decode();
  }
}

// Text with no BOM, NULs or carriage returns.
export const clean = (s: string) => s.replace(/[﻿\0\r]/g, "");

export function decodeWsl(bytes: Uint8Array): string {
  const d = new WslDecoder();
  return clean(d.write(bytes) + d.end());
}

// `wsl -l -q`'s names (and `-l --running -q`'s).
export const parseNames = (out: string) =>
  clean(out)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

// `wsl -l -v`'s rows: the default marked *, the state in the user's
// language, the WSL version last. The header is the first line.
export function parseList(out: string): { name: string; version: number; default: boolean }[] {
  return clean(out)
    .split("\n")
    .slice(1)
    .map((l) => l.match(/^\s*(\*)?\s*(\S+)\s+.*?\s(\d)\s*$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ name: m[2], version: Number(m[3]), default: !!m[1] }));
}

// `wsl --version`'s first line's version: "WSL version: 2.3.26.0" (its
// label is in the user's language, the number isn't).
export function parseWslVersion(out: string): number[] | undefined {
  const m = clean(out).split("\n")[0]?.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

const atLeast = (v: number[], min: number[]) => {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i];
  return true;
};

// ---- .wslconfig --------------------------------------------------------------

// An INI file's value: key in [section], case aside, as WSL reads it.
export function iniGet(text: string, section: string, key: string): string | undefined {
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^\s*\[([^\]]*)\]\s*$/);
    if (head) inside = head[1].trim().toLowerCase() === section.toLowerCase();
    else if (inside) {
      const kv = line.match(/^\s*([^=;#\s][^=]*?)\s*=\s*(.*?)\s*$/);
      if (kv && kv[1].toLowerCase() === key.toLowerCase()) return kv[2];
    }
  }
}

// text with key in [section] set to value, or gone (null), and every other
// line as it was: the user's settings, comments and line endings.
export function iniSet(text: string, section: string, key: string, value: string | null): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  // A final newline's empty last line, kept last.
  const trailing = lines.length > 0 && lines[lines.length - 1] === "";
  if (trailing) lines.pop();
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^\s*\[([^\]]*)\]\s*$/);
    if (!head) continue;
    if (start >= 0) {
      end = i;
      break;
    }
    if (head[1].trim().toLowerCase() === section.toLowerCase()) start = i;
  }
  const entry = `${key}=${value}`;
  if (start < 0) {
    if (value === null) return text;
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(`[${section}]`, entry);
  } else {
    // The first in its place; another of the same key, gone.
    const at = [];
    for (let i = start + 1; i < end; i++) {
      const kv = lines[i].match(/^\s*([^=;#\s][^=]*?)\s*=/);
      if (kv && kv[1].toLowerCase() === key.toLowerCase()) at.push(i);
    }
    const found = at.length > 0;
    if (found && value !== null) lines[at.shift()!] = entry;
    for (const i of at.reverse()) lines.splice(i, 1);
    if (!found && value !== null) {
      // After the section's last setting, before the blank lines that part it from the next.
      let at = end;
      while (at - 1 > start && lines[at - 1].trim() === "") at--;
      lines.splice(at, 0, entry);
    }
  }
  return lines.join(eol) + (trailing || lines.length > 0 ? eol : "");
}

// "16GB", "8192MB", as .wslconfig's memory takes them, in MiB.
export function parseSize(s: string | undefined): number | undefined {
  const m = s?.trim().match(/^(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|T|G|M|K|B)?$/i);
  if (!m) return;
  const unit = (m[2] ?? "B").toUpperCase()[0];
  const mib = Number(m[1]) * { T: 1024 * 1024, G: 1024, M: 1, K: 1 / 1024, B: 1 / (1024 * 1024) }[unit as "T"];
  return Math.floor(mib);
}

// ---- the steps -----------------------------------------------------------------

// Joined before fleetd's check-in: a WSL host's fleetd waits to be joined
// (fleet/host/host.nix's waitToJoin) and only then tells the Worker it's there.
export const STEPS = ["windows", "update", "distro", "kvm", "config", "apply", "device", "network", "join", "fleetd"] as const;
export type StepId = (typeof STEPS)[number];

export const TITLES: { readonly [K in StepId]: string } = {
  windows: "windows supports wsl 2",
  update: "wsl is up to date",
  distro: "fleet distro",
  kvm: "kvm in fleet",
  config: "host config written",
  apply: "host config applied",
  device: "device enrolled",
  network: "node reachable",
  join: "joined the queue",
  fleetd: "fleetd checked in",
};

export type StepState = "ok" | "todo" | "running" | "failed" | "blocked";
// id: what fleet_setup_run is asked to do: "fix" (the step's own action),
// "start" (boot the distro and check) or "publish" (the account, made on this
// machine only, put on the relay). confirm: what the user says yes to
// first. pick: the config step's choices of slot size and count, with what
// they're out of: the MiB WSL may use (limit) and the PC has (total), and
// what the distro and each slot take beside the slots' own (reserve,
// overhead).
export type Sizing = ReturnType<typeof sizing> & { limit: number; total: number; reserve: number; overhead: number };
export type Action = { id: "fix" | "start" | "publish"; label: string; confirm?: string; pick?: Sizing };
// progress: a running step's, where it can tell (the download, the apply).
// retry: seconds until it's worth checking again, for a step that's waiting
// on something that comes by itself (fleetd's check-in).
export type Progress = { label: string; frac?: number };
export type StepView = { id: StepId; title: string; state: StepState; detail?: string; action?: Action; log?: string[]; progress?: Progress; retry?: number };
export type Health = { running: boolean; fleetd: boolean; seen: string | null; reachable: boolean };
export type Status = {
  platform: string;
  steps: StepView[];
  complete: boolean;
  environment?: string;
  health?: Health;
  paused?: boolean;
  alwaysOn?: boolean;
};
export type RunInput = { action?: "fix" | "start" | "publish"; confirmed?: boolean; slots?: number; memory?: number };
export type SetupEvent = { type: "fleet_setup"; step: StepId; line?: string; state?: StepState; detail?: string; progress?: Progress };

// What setup has done, in state/fleet-setup.json.
type Saved = {
  v: 1;
  // The boot `wsl --install` ran in, which a restart ends.
  installBoot?: number;
  // When each step last passed, by step id.
  ok: Dict<string>;
  // What the config step wrote, and the hash of the flake it wrote.
  config?: { slots: number; memory: number; version: string; environment: string; nodeUrl: string; hash: string };
  // The flake hash the apply step switched to.
  applied?: string;
  // When the device step enrolled this PC: a check-in before it was another install's.
  enrolled?: string;
  // A step's last failure, and the end of what it said.
  failed?: { step: StepId; detail: string; log?: string[] };
  paused?: boolean;
  alwaysOn?: boolean;
};

export type Ran = { code: number; out: string; err: string };
// A command, its output decoded (WslDecoder), each line to line as it comes.
export type Run = (cmd: string[], o?: { input?: string; timeout?: number; line?: (s: string) => void }) => Promise<Ran>;
// A long-lived child: the keep-alive's.
export type Held = { exited: Promise<unknown>; kill(): void };

export type Account = { nodeUrl: string; defaultAccount: string | null; repos: string[] };

export type Deps = {
  platform: string;
  arch: string;
  run: Run;
  hold: (cmd: string[]) => Held;
  fetch: typeof fetch;
  stateFile: string;
  wslconfig: string;
  // Where the distro's disk goes (%LOCALAPPDATA%\corkboard\wsl\fleet), and the download meanwhile.
  installDir: string;
  downloadDir: string;
  // elevate.exe, beside the app's resources.
  elevate: string;
  windowsBuild: () => number;
  bootTime: () => number;
  totalMemory: () => number;
  now: () => number;
  version: () => string;
  environment: string;
  account: () => Promise<Account>;
  // When the Worker last heard from environment's fleetd, as ISO, or null.
  seen: (environment: string) => Promise<string | null>;
  // A relay-only device's cert, for the device step.
  sign: (device: string, box: string, name: string) => Promise<unknown>;
  // The relay (its host), whether the account is on it, and putting it
  // there, after which the bridge starts again to sync with it: run says
  // what then.
  publish?: { host: string; online: () => boolean | Promise<boolean>; run: (log: (line: string) => void) => Promise<string> };
  // How long the fleetd step waits for a check-in, and how often it looks.
  checkIn?: { wait: number; every: number };
  // NIXOS_WSL's entry for arch, unless a test's.
  release?: { asset: string; size: number; sha256: string };
  // Where it comes from, unless a test's.
  releaseUrl?: string;
};

type Ctx = { running: boolean; exists: boolean; saved: Saved };
type Check = { ok: true; detail?: string } | { ok: false; state?: StepState; detail?: string; action?: Action; retry?: number };
type Log = ((line: string) => void) & { progress?: (p: Progress) => void; signal?: AbortSignal };
type Busy = { step: StepId; log: string[]; progress?: Progress; abort: AbortController };

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const gib = (mib: number) => `${Math.round((mib / 1024) * 10) / 10} GiB`;
const mib = (bytes: number) => Math.round(bytes / (1024 * 1024));

export class Setup {
  private listeners = new Set<(e: SetupEvent) => void>();
  private busy?: Busy;
  private held?: Held;
  private holding = false;
  private backoff = 5_000;

  constructor(private d: Deps) {}

  on(fn: (e: SetupEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: SetupEvent) {
    for (const l of this.listeners) l(e);
  }

  // ---- state file

  private load(): Saved {
    try {
      const raw = JSON.parse(readFileSync(this.d.stateFile, "utf8"));
      if (raw?.v === 1) return { ...raw, ok: dict<string>(raw.ok ?? {}) };
    } catch {}
    return { v: 1, ok: dict<string>() };
  }

  private save(s: Saved) {
    mkdirSync(dirname(this.d.stateFile), { recursive: true });
    writeFileSync(this.d.stateFile + ".tmp", JSON.stringify(s, null, 2) + "\n");
    renameSync(this.d.stateFile + ".tmp", this.d.stateFile);
  }

  private wslconfig(): string {
    try {
      return readFileSync(this.d.wslconfig, "utf8");
    } catch {
      return "";
    }
  }

  private setWslconfig(section: string, key: string, value: string | null) {
    const was = this.wslconfig();
    const next = iniSet(was, section, key, value);
    if (next !== was) writeFileSync(this.d.wslconfig, next);
  }

  // ---- commands

  private wsl(args: string[], log?: Log, timeout = 30_000) {
    return this.d.run(["wsl.exe", ...args], { timeout, line: log });
  }

  // A bash script inside the distro, as user, with a login's environment
  // but not what a login prints: NixOS-WSL's welcome, until the first
  // rebuild, would be read as the script's output.
  private inside(script: string, o: { user?: string; input?: string; log?: Log; timeout?: number } = {}) {
    return this.d.run(["wsl.exe", "-d", DISTRO, "-u", o.user ?? OWNER, "--exec", `${BIN}/bash`, "-c", PROFILE + script], { input: o.input, timeout: o.timeout ?? 60_000, line: o.log });
  }

  private async look(saved: Saved): Promise<Ctx> {
    const all = await this.wsl(["-l", "-q"]);
    const exists = all.code === 0 && parseNames(all.out).includes(DISTRO);
    const up = exists ? await this.wsl(["-l", "--running", "-q"]) : undefined;
    return { exists, running: !!up && up.code === 0 && parseNames(up.out).includes(DISTRO), saved };
  }

  private async boot(log?: Log) {
    log?.("starting fleet");
    const r = await this.inside("true", { user: "root", timeout: 180_000 });
    if (r.code !== 0) throw new Error(`fleet didn't start: ${last(r)}`);
  }

  // `wsl --shutdown`, then the distro again: what a .wslconfig change takes.
  private async restartWsl(log: Log) {
    log("stopping wsl");
    await this.wsl(["--shutdown"], log, 120_000);
    await this.boot(log);
  }

  // The memory WSL's VM has, MiB: the distro's own word while it runs, else
  // .wslconfig's, else WSL's default of half the machine's.
  private async limit(ctx: Ctx): Promise<number> {
    if (ctx.running) {
      const r = await this.inside("cat /proc/meminfo");
      const kb = r.out.match(/^MemTotal:\s+(\d+)\s*kB/m);
      if (r.code === 0 && kb) return Math.floor(Number(kb[1]) / 1024);
    }
    return parseSize(iniGet(this.wslconfig(), "wsl2", "memory")) ?? Math.floor(this.d.totalMemory() / 2 / (1024 * 1024));
  }

  // A check that needs the distro running: made while it is, else the last
  // time it passed stands, else it's started first.
  private async within(ctx: Ctx, id: StepId, check: () => Promise<Check>): Promise<Check> {
    if (ctx.running) return check();
    if (own(ctx.saved.ok, id)) return { ok: true };
    return { ok: false, detail: "fleet is stopped", action: { id: "start", label: "start fleet" } };
  }

  private checks: { readonly [K in StepId]: (ctx: Ctx) => Promise<Check> } = {
    windows: async (ctx) => {
      const build = this.d.windowsBuild();
      if (build < MIN_BUILD) return { ok: false, state: "failed", detail: `windows build ${build}; wsl 2 needs ${MIN_BUILD}` };
      if (ctx.saved.installBoot && Math.abs(this.d.bootTime() - ctx.saved.installBoot) < 120_000) return { ok: false, detail: "restart windows" };
      const status = await this.wsl(["--status"]);
      if (status.code === 0) return { ok: true };
      const virt = await this.d.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", VIRT], { timeout: 30_000 });
      const [hyper, firmware] = virt.out.trim().split(/\s+/);
      if (virt.code === 0 && hyper === "False" && firmware === "False") return { ok: false, state: "failed", detail: "virtualization is off in the firmware" };
      return { ok: false, detail: "wsl isn't installed", action: { id: "fix", label: "install wsl" } };
    },
    update: async () => {
      const r = await this.wsl(["--version"]);
      const v = r.code === 0 ? parseWslVersion(r.out) : undefined;
      if (v && atLeast(v, MIN_WSL)) return { ok: true, detail: v.join(".") };
      return { ok: false, detail: v ? `wsl ${v.join(".")}` : "wsl from windows itself", action: { id: "fix", label: "update wsl" } };
    },
    distro: async (ctx) => {
      if (ctx.exists) {
        const list = parseList((await this.wsl(["-l", "-v"])).out);
        const v = list.find((l) => l.name === DISTRO)?.version;
        if (v === 1) return { ok: false, state: "failed", detail: "fleet is a wsl 1 distro" };
        return { ok: true };
      }
      const a = this.d.release ?? own(NIXOS_WSL, this.d.arch);
      if (!a) return { ok: false, state: "failed", detail: `no nixos-wsl for ${this.d.arch}` };
      return { ok: false, detail: "not installed", action: { id: "fix", label: "install fleet", confirm: `download nixos-wsl ${NIXOS_WSL_TAG}, ${mib(a.size)} MiB` } };
    },
    kvm: (ctx) =>
      this.within(ctx, "kvm", async () => {
        if ((await this.inside("test -c /dev/kvm", { user: "root" })).code === 0) return { ok: true };
        const on = /^true$/i.test(iniGet(this.wslconfig(), "wsl2", "nestedVirtualization") ?? "");
        if (on) return { ok: false, state: "failed", detail: "no /dev/kvm with nested virtualization on" };
        return { ok: false, detail: "no /dev/kvm", action: { id: "fix", label: "turn on nested virtualization", confirm: "wsl restarts" } };
      }),
    config: async (ctx) => {
      const p = this.d.publish;
      if (p && !(await p.online()))
        return { ok: false, detail: "the account is only on this machine", action: { id: "publish", label: `put it on ${p.host}`, confirm: "corkboard restarts" } };
      const c = ctx.saved.config;
      const fix = async (detail: string): Promise<Check> => {
        const limit = await this.limit(ctx);
        const pick = { ...sizing(limit), limit, total: mib(this.d.totalMemory()), reserve: DISTRO_RESERVE, overhead: SLOT_OVERHEAD };
        return { ok: false, detail, action: { id: "fix", label: "write config", pick } };
      };
      if (!c) return fix("not written");
      if (c.version !== this.d.version()) return fix(`written for ${c.version}`);
      return this.within(ctx, "config", async () => {
        const r = await this.inside(`cat ${FLAKE_DIR}/flake.nix`);
        if (r.code !== 0) return fix(`can't read ${FLAKE_DIR}/flake.nix: ${last(r)}`);
        if (sha256(r.out) !== c.hash) return fix(`${FLAKE_DIR}/flake.nix isn't the one written`);
        return { ok: true, detail: `${c.slots} × ${gib(c.memory)}` };
      });
    },
    apply: async (ctx) => {
      const c = ctx.saved.config;
      if (!c || ctx.saved.applied !== c.hash) return { ok: false, detail: "not applied", action: { id: "fix", label: "apply config" } };
      return this.within(ctx, "apply", async () => {
        const r = await this.inside("hostname; id -nG");
        const [name, groups = ""] = r.out.trim().split("\n");
        if (r.code === 0 && name === c.environment && groups.split(/\s+/).includes("kvm")) return { ok: true };
        const why = r.code !== 0 ? last(r) : name !== c.environment ? `the hostname is ${name || "unset"}, not ${c.environment}` : `${OWNER} isn't in the kvm group`;
        return { ok: false, detail: why, action: { id: "fix", label: "apply config" } };
      });
    },
    device: (ctx) =>
      this.within(ctx, "device", async () => {
        const r = await this.inside(`grep -q '"cert"' ${DEVICE_FILE}`);
        return r.code === 0 ? { ok: true } : { ok: false, detail: "not enrolled", action: { id: "fix", label: "enroll this pc" } };
      }),
    network: (ctx) =>
      this.within(ctx, "network", async () => {
        const url = ctx.saved.config?.nodeUrl;
        if (!url) return { ok: false, state: "blocked", detail: "no node url" };
        if (await this.reaches(url)) return { ok: true };
        if (iniGet(this.wslconfig(), "wsl2", "networkingMode")?.toLowerCase() === "mirrored") return { ok: false, state: "failed", detail: `can't reach ${url}` };
        return { ok: false, detail: `can't reach ${url}`, action: { id: "fix", label: "use mirrored networking", confirm: "wsl restarts" } };
      }),
    fleetd: (ctx) =>
      this.within(ctx, "fleetd", async () => {
        if (!(await this.fleetdActive())) return { ok: false, detail: "fleetd isn't running", action: { id: "fix", label: "start fleetd" } };
        const seen = await this.d.seen(this.d.environment).catch(() => null);
        const at = seen ? Date.parse(seen) : NaN;
        if (this.d.now() - at <= SEEN_WITHIN) return { ok: true };
        // Running and not heard from: starting it again can't help, it
        // tries the cloud again itself. A check-in from before this PC's
        // device was enrolled is an earlier install's, of the same name.
        const enrolled = Date.parse(ctx.saved.enrolled ?? "");
        const before = !Number.isNaN(at) && at < enrolled ? `; ${this.d.environment} was last heard from ${ago(this.d.now() - at)}, an earlier install` : !Number.isNaN(at) ? `; last checked in ${ago(this.d.now() - at)}` : "";
        return { ok: false, detail: `fleetd is running, not checked in yet${before}`, retry: 30 };
      }),
    join: async (ctx) => {
      const c = ctx.saved.config;
      const label = c ? `join with ${c.slots} agents, ${gib(memoryBudget(c.slots, c.memory))}` : "join";
      const ask: Check = { ok: false, detail: "not joined", action: { id: "fix", label, confirm: c ? `run ${c.slots} agents with ${gib(c.memory)} each on this pc` : "join" } };
      // Joined with what the config has: a config written since asks again.
      return this.within(ctx, "join", async () => {
        const r = await this.inside(`cat ${JOINED_MARKER}`);
        let j: Partial<Joined> | undefined;
        try {
          j = JSON.parse(r.out);
        } catch {}
        return r.code === 0 && c && j?.slots === c.slots && j?.memory === c.memory ? { ok: true } : ask;
      });
    },
  };

  private async reaches(url: string) {
    const r = await this.inside(`curl -sS -o /dev/null -w '%{http_code}' --max-time 10 ${shq(url)}`, { timeout: 30_000 });
    return /^[1-5]\d\d$/.test(r.out.trim());
  }

  // fleetd as the owner's user unit (fleet/host/host.nix), or a system one.
  private async fleetdActive() {
    const r = await this.inside(`export XDG_RUNTIME_DIR=/run/user/$(id -u); systemctl --user is-active --quiet corkboard-fleetd || systemctl is-active --quiet corkboard-fleetd`);
    return r.code === 0;
  }

  // The system's and the owner's units that failed, system's first.
  private async failedUnits(): Promise<{ unit: string; user: boolean }[]> {
    const units = (r: Ran, user: boolean) =>
      r.code !== 0
        ? []
        : r.out
            .split("\n")
            .map((l) => l.trim().split(/\s+/)[0])
            .filter((u) => u && /^[\w@.:-]+$/.test(u))
            .map((unit) => ({ unit, user }));
    const system = await this.inside("systemctl --failed --no-legend --plain", { user: "root" });
    const user = await this.inside("export XDG_RUNTIME_DIR=/run/user/$(id -u); systemctl --user --failed --no-legend --plain");
    return [...units(system, false), ...units(user, true)];
  }

  // ---- the actions

  private fixes: { readonly [K in StepId]: (ctx: Ctx, input: RunInput, log: Log) => Promise<void> } = {
    windows: async (ctx, _, log) => {
      // A window of its own, so nothing to stream; what it did shows in the check after.
      log("installing wsl");
      const r = this.d.platform === "win32" && existsSync(this.d.elevate)
        ? await this.d.run([this.d.elevate, "-wait", "wsl.exe", "--install", "--no-distribution"], { timeout: 1_800_000, line: log })
        : await this.d.run(["powershell.exe", "-NoProfile", "-Command", "Start-Process -Wait -Verb RunAs wsl.exe -ArgumentList '--install','--no-distribution'"], { timeout: 1_800_000, line: log });
      if (r.code !== 0) throw new Error(`wsl --install: ${last(r)}`);
      // Windows' optional features take a restart; WSL from the Store alone doesn't.
      if ((await this.wsl(["--status"])).code !== 0) ctx.saved.installBoot = this.d.bootTime();
    },
    update: async (_, __, log) => {
      const r = await this.wsl(["--update"], log, 900_000);
      if (r.code !== 0) throw new Error(`wsl --update: ${last(r)}`);
    },
    distro: async (_, input, log) => {
      const a = this.d.release ?? own(NIXOS_WSL, this.d.arch);
      if (!a) throw new Error(`no nixos-wsl for ${this.d.arch}`);
      if (!input.confirmed) throw new Error("the download wasn't confirmed");
      const file = join(this.d.downloadDir, `nixos-wsl-${NIXOS_WSL_TAG}-${a.asset}`);
      await this.download(this.d.releaseUrl ?? nixosWslUrl(a.asset), file, a, log);
      mkdirSync(this.d.installDir, { recursive: true });
      log("importing fleet");
      const r = await this.wsl(["--import", DISTRO, this.d.installDir, file, "--version", "2"], log, 900_000);
      if (r.code !== 0) throw new Error(`wsl --import: ${last(r)}`);
      rmSync(file, { force: true });
    },
    kvm: async (_, input, log) => {
      if (!input.confirmed) throw new Error("the restart wasn't confirmed");
      this.setWslconfig("wsl2", "nestedVirtualization", "true");
      await this.restartWsl(log);
    },
    config: async (ctx, input, log) => {
      const pick = sizing(await this.limit(ctx));
      const memory = input.memory ?? pick.memory;
      const most = pick.choices.find((c) => c.memory === memory)?.most ?? 0;
      const slots = input.slots ?? (memory === pick.memory ? pick.slots : most);
      if (slots < 1 || slots > most) throw new Error(`${slots} slots of ${gib(memory)} don't fit in wsl's ${gib(await this.limit(ctx))}`);
      log("asking the account");
      const account = await this.d.account();
      const version = this.d.version();
      const text = hostFlake({ version, environment: this.d.environment, slots, memory, system: this.d.arch === "arm64" ? "aarch64-linux" : "x86_64-linux", ...account });
      log(`writing ${FLAKE_DIR}/flake.nix`);
      const r = await this.inside(`mkdir -p ${FLAKE_DIR} && cat > ${FLAKE_DIR}/flake.nix`, { input: text });
      if (r.code !== 0) throw new Error(`writing the config: ${last(r)}`);
      ctx.saved.config = { slots, memory, version, environment: this.d.environment, nodeUrl: account.nodeUrl, hash: sha256(text) };
      ctx.saved.ok.config = new Date(this.d.now()).toISOString();
    },
    apply: async (ctx, _, log) => {
      const c = ctx.saved.config;
      if (!c) throw new Error("there's no config to apply");
      const phases = rebuildPhases((p) => log.progress?.(p));
      const r = await this.inside(`nixos-rebuild switch --flake ${FLAKE_DIR}#${c.environment} --option experimental-features 'nix-command flakes' 2>&1`, {
        user: "root",
        log: (l) => (phases(l), log(l)),
        timeout: 3_600_000,
      });
      const failed = await this.failedUnits();
      if (failed.length > 0) {
        const f = failed[0];
        const journal = (await this.inside(`journalctl ${f.user ? "--user-unit" : "-u"} ${shq(f.unit)} -n 30 --no-pager -o cat`, { user: "root" })).out.trim();
        if (journal) for (const l of journal.split("\n")) log(l);
        throw new Error(`${f.unit} failed`);
      }
      // 4 with no unit failed: what's left is the owner's user units, which
      // under WSL can't be reloaded without a session bus.
      if (r.code === 4) log("warning: the switch exited 4 with no unit failed");
      else if (r.code !== 0) throw new Error(`nixos-rebuild: ${last(r)}`);
      ctx.saved.applied = c.hash;
      // A user's new groups come with its next login: the distro's next start.
      await this.wsl(["--terminate", DISTRO], log);
      await this.boot(log);
    },
    device: async (ctx, __, log) => {
      log("making fleetd's device");
      const made = await this.inside(`corkboard-fleet device ${DEVICE_FILE}`);
      const m = made.out.match(/relay-device (\S+) (\S+)/);
      if (made.code !== 0 || !m) throw new Error(`corkboard-fleet device: ${last(made)}`);
      log("signing it");
      const cert = await this.d.sign(m[1], m[2], `fleet on ${this.d.environment}`);
      const kept = await this.inside(`corkboard-fleet device cert ${DEVICE_FILE}`, { input: JSON.stringify(cert) });
      if (kept.code !== 0) throw new Error(`corkboard-fleet device cert: ${last(kept)}`);
      ctx.saved.enrolled = new Date(this.d.now()).toISOString();
    },
    network: async (_, input, log) => {
      if (!input.confirmed) throw new Error("the restart wasn't confirmed");
      this.setWslconfig("wsl2", "networkingMode", "mirrored");
      await this.restartWsl(log);
    },
    fleetd: async (_, __, log) => {
      if (!(await this.fleetdActive())) {
        log("starting fleetd");
        const user = await this.inside(`export XDG_RUNTIME_DIR=/run/user/$(id -u); systemctl --user start corkboard-fleetd`);
        if (user.code !== 0) {
          const system = await this.inside("systemctl start corkboard-fleetd", { user: "root" });
          if (system.code !== 0) throw new Error(`fleetd didn't start: ${last(user)}`);
        }
      }
      const { wait, every } = this.d.checkIn ?? { wait: 120_000, every: 10_000 };
      log("waiting for it to check in");
      for (let t = 0; ; t += every) {
        const seen = await this.d.seen(this.d.environment).catch(() => null);
        if (seen && this.d.now() - Date.parse(seen) <= SEEN_WITHIN) return;
        if (t >= wait) throw new Error("fleetd hasn't checked in");
        await Bun.sleep(every);
      }
    },
    join: async (ctx, input, log) => {
      const c = ctx.saved.config;
      if (!c) throw new Error("there's no config");
      if (!input.confirmed) throw new Error("joining wasn't confirmed");
      const joined: Joined = { v: 1, slots: c.slots, memory: c.memory, at: new Date(this.d.now()).toISOString() };
      log(`joining with ${c.slots} agents`);
      const r = await this.inside(`mkdir -p $(dirname ${JOINED_MARKER}) && cat > ${JOINED_MARKER}`, { input: JSON.stringify(joined) + "\n" });
      if (r.code !== 0) throw new Error(`writing ${JOINED_MARKER}: ${last(r)}`);
    },
  };

  // The release, to file, checked against its sha256 as it comes; one
  // there already that hashes right is kept.
  private async download(url: string, file: string, a: { size: number; sha256: string }, log: Log) {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const had = createHash("sha256");
      for await (const chunk of Bun.file(file).stream() as unknown as AsyncIterable<Uint8Array>) had.update(chunk);
      if (had.digest("hex") === a.sha256) return log("downloaded already");
    }
    log(`downloading ${url}`);
    const res = await this.d.fetch(url, { redirect: "follow", signal: log.signal });
    if (!res.ok || !res.body) throw new Error(`downloading ${url}: HTTP ${res.status}`);
    const hash = createHash("sha256");
    const part = file + ".part";
    const out = Bun.file(part).writer();
    const began = this.d.now();
    let got = 0;
    let shown = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        out.write(chunk);
        got += chunk.length;
        // Twice a second at most: each is an event to the page.
        const now = this.d.now();
        if (now - shown >= 500 || got >= a.size) {
          shown = now;
          log.progress?.(downloadProgress(got, a.size, now - began));
        }
      }
    } catch (e) {
      rmSync(part, { force: true });
      throw log.signal?.aborted ? new Error("the download was cancelled") : e;
    } finally {
      await out.end();
    }
    const sum = hash.digest("hex");
    if (sum !== a.sha256) {
      rmSync(part, { force: true });
      throw new Error(`the download's sha256 is ${sum}, not ${a.sha256}`);
    }
    renameSync(part, file);
  }

  // ---- the checklist

  async status(): Promise<Status> {
    if (this.d.platform !== "win32") return { platform: this.d.platform, steps: [], complete: false };
    const saved = this.load();
    const ctx = await this.look(saved).catch(() => ({ exists: false, running: false, saved }));
    const steps: StepView[] = [];
    let stop = false;
    for (const id of STEPS) {
      const title = TITLES[id];
      if (stop) {
        steps.push({ id, title, state: "blocked" });
        continue;
      }
      if (this.busy?.step === id) {
        steps.push({ id, title, state: "running", log: this.busy.log.slice(-12), ...(this.busy.progress && { progress: this.busy.progress }) });
        stop = true;
        continue;
      }
      let c: Check;
      try {
        c = await this.checks[id](ctx);
      } catch (e) {
        c = { ok: false, state: "failed", detail: (e as Error).message };
      }
      if (c.ok) {
        saved.ok[id] = saved.ok[id] && !ctx.running ? saved.ok[id] : new Date(this.d.now()).toISOString();
        steps.push({ id, title, state: "ok", ...(c.detail && { detail: c.detail }) });
        continue;
      }
      // A step that just failed says why, with its action to try again.
      const failed = saved.failed?.step === id ? saved.failed : undefined;
      steps.push({ id, title, state: failed ? "failed" : (c.state ?? "todo"), detail: failed?.detail ?? c.detail, ...(c.action && { action: c.action }), ...(failed?.log?.length && { log: failed.log }), ...(!failed && c.retry && { retry: c.retry }) });
      stop = true;
    }
    // What passed, onto the file as it is now (a step may have finished
    // meanwhile); a step done again forgets that it failed.
    const now = this.load();
    for (const s of steps) if (s.state === "ok") now.ok[s.id] = saved.ok[s.id];
    if (now.failed && steps.find((s) => s.id === now.failed!.step)?.state === "ok") delete now.failed;
    this.save(now);
    const complete = steps.every((s) => s.state === "ok");
    const status: Status = { platform: this.d.platform, steps, complete, environment: this.d.environment, paused: !!saved.paused, alwaysOn: !!saved.alwaysOn };
    // Every check passed just now: with the distro up, fleetd's and the
    // network's were made, not remembered.
    if (complete) status.health = { running: ctx.running, fleetd: ctx.running, seen: await this.d.seen(this.d.environment).catch(() => null), reachable: ctx.running };
    return status;
  }

  // A step's action, as last shown. What can't be run throws at once; the
  // rest comes as events, and the status after it as the answer.
  run(id: string, input: RunInput = {}): Promise<Status> {
    if (this.d.platform !== "win32") throw new Error("fleet setup is for windows");
    if (!hasKey(TITLES, id)) throw new Error(`no setup step ${id}`);
    if (this.busy) throw new Error(`setup is busy with ${TITLES[this.busy.step]}`);
    const busy = (this.busy = { step: id, log: [], abort: new AbortController() });
    return this.work(id, input, busy);
  }

  // The running step's work let go of, where it can be: the download.
  cancel(): boolean {
    if (!this.busy || this.busy.step !== "distro") return false;
    this.busy.abort.abort();
    return true;
  }

  private async work(id: StepId, input: RunInput, busy: Busy): Promise<Status> {
    const log: Log = (line) => {
      const l = clean(line).trimEnd();
      if (!l) return;
      busy.log.push(l);
      if (busy.log.length > 200) busy.log.shift();
      this.emit({ type: "fleet_setup", step: id, line: l });
    };
    log.progress = (p) => {
      busy.progress = p;
      this.emit({ type: "fleet_setup", step: id, progress: p });
    };
    log.signal = busy.abort.signal;
    this.emit({ type: "fleet_setup", step: id, state: "running" });
    const saved = this.load();
    let state: StepState = "ok";
    let detail: string | undefined;
    try {
      const ctx = await this.look(saved);
      // A check inside it, with the distro stopped: started, and checked.
      if (!ctx.running && ctx.exists && STEPS.indexOf(id) >= STEPS.indexOf("kvm")) {
        await this.boot(log);
        ctx.running = true;
      }
      const before = await this.checks[id](ctx);
      if (!before.ok && input.action === "start") {
        state = before.state === "failed" ? "failed" : "todo";
        detail = before.detail;
      } else if (!before.ok && before.action?.id === "publish") {
        if (!input.confirmed) throw new Error("that needs a yes first");
        detail = await this.d.publish!.run(log);
        state = "todo";
      } else if (!before.ok) {
        if (before.action?.id !== "fix") throw new Error(before.detail ?? "there's nothing to do");
        if (before.action.confirm && !input.confirmed) throw new Error("that needs a yes first");
        await this.fixes[id](ctx, input, log);
        const after = await this.checks[id](await this.look(saved));
        // A step that waits on the user (a restart) isn't a failure.
        if (!after.ok && (after.state === "failed" || after.action)) throw new Error(after.detail ?? "it still isn't done");
        if (!after.ok) state = "todo";
        detail = after.detail;
      }
      if (saved.failed?.step === id) delete saved.failed;
      if (state === "ok") saved.ok[id] = new Date(this.d.now()).toISOString();
    } catch (e) {
      state = "failed";
      detail = (e as Error).message;
      log(detail);
      saved.failed = { step: id, detail, log: busy.log.slice(-30) };
    } finally {
      this.busy = undefined;
      this.save(saved);
    }
    this.emit({ type: "fleet_setup", step: id, state, ...(detail && { detail }) });
    const status = await this.status();
    this.keepAlive(status);
    return status;
  }

  // The pause toggle, and the opt-in to fleet staying up with the app closed.
  async set(o: { paused?: boolean; alwaysOn?: boolean }): Promise<Status> {
    const saved = this.load();
    if (typeof o.paused === "boolean") saved.paused = o.paused;
    if (typeof o.alwaysOn === "boolean") {
      saved.alwaysOn = o.alwaysOn;
      this.setWslconfig("wsl2", "vmIdleTimeout", o.alwaysOn ? "-1" : null);
    }
    this.save(saved);
    if (saved.paused) this.release();
    const status = await this.status();
    this.keepAlive(status);
    return status;
  }

  // ---- keep-alive

  // Held from the distro's import on, setup done or not, unless paused;
  // given the status, or it looks. Left idle, WSL stops the distro within
  // a minute, mid-step. A step waiting on it to start is checked again
  // once it has.
  async keepAlive(known?: Status) {
    if (this.d.platform !== "win32") return;
    const s = known ?? (await this.status().catch(() => undefined));
    const imported = s?.steps.find((x) => x.id === "distro")?.state === "ok";
    if (!s || !imported || s.paused) return this.release();
    if (this.holding) return;
    this.holding = true;
    this.hold();
    const waiting = s.steps.find((x) => x.action?.id === "start");
    if (!waiting || this.busy) return;
    await this.boot().catch(() => {});
    this.emit({ type: "fleet_setup", step: waiting.id, state: "todo" });
  }

  private hold() {
    if (!this.holding) return;
    // cat of a pipe rather than `sleep infinity`, which would outlive a
    // bridge killed outright (hold, below).
    const h = this.d.hold(["wsl.exe", "-d", DISTRO, "-u", "root", "--exec", `${BIN}/cat`]);
    this.held = h;
    const began = this.d.now();
    h.exited.then(() => {
      if (this.held !== h) return;
      this.held = undefined;
      if (!this.holding) return;
      // Again at once after a long hold; backing off while it keeps exiting.
      this.backoff = this.d.now() - began > 60_000 ? 5_000 : Math.min(this.backoff * 2, 60_000);
      setTimeout(() => this.hold(), this.backoff).unref?.();
    });
  }

  release() {
    this.holding = false;
    const h = this.held;
    this.held = undefined;
    h?.kill();
  }
}

// PowerShell's word on virtualization: "HypervisorPresent VirtualizationFirmwareEnabled".
const VIRT = "$c=Get-CimInstance Win32_ComputerSystem; $p=Get-CimInstance Win32_Processor | Select-Object -First 1; Write-Output \"$($c.HypervisorPresent) $($p.VirtualizationFirmwareEnabled)\"";

// "42s", "7m", "3h", "2d": how long ago, for a person.
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// m:ss, or h:mm:ss.
const clock = (secs: number) => {
  const s = Math.max(0, Math.round(secs));
  const mm = String(Math.floor((s % 3600) / 60)).padStart(s >= 3600 ? 2 : 1, "0");
  return `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
};

// The download so far: how much, how fast, how long left.
export function downloadProgress(got: number, size: number, ms: number): Progress {
  const rate = ms > 0 ? got / (ms / 1000) : 0;
  const parts = [`${mib(got)} of ${mib(size)} MiB`];
  if (rate > 0 && got < size) parts.push(`${(rate / 1e6).toFixed(1)} MB/s`, `${clock((size - got) / rate)} left`);
  return { label: parts.join(" · "), frac: Math.min(1, got / size) };
}

// nixos-rebuild's output, a line at a time, as phases: how many paths
// downloaded and derivations built of those nix said it would, then the
// activation. Each line that moves it on calls progress.
export function rebuildPhases(progress: (p: Progress) => void): (line: string) => void {
  let fetch = 0;
  let build = 0;
  let fetched = 0;
  let built = 0;
  const show = () => {
    const parts = [];
    if (fetch) parts.push(`downloading ${fetched} of ${fetch}`);
    if (build) parts.push(`building ${built} of ${build}`);
    if (parts.length) progress({ label: parts.join(" · "), frac: (fetched + built) / (fetch + build) });
  };
  return (line) => {
    const will = line.match(/^these (\d+) (derivations will be built|paths will be fetched)/);
    if (will) {
      if (will[2].startsWith("derivations")) build = Number(will[1]);
      else fetch = Number(will[1]);
      return show();
    }
    if (/^this derivation will be built/.test(line)) return (build = 1), show();
    if (/^this path will be fetched/.test(line)) return (fetch = 1), show();
    if (/^copying path '/.test(line) && fetched < fetch) return fetched++, show();
    if (/^building '/.test(line) && built < build) return built++, show();
    if (/^(activating the configuration|setting up \/etc|reloading user units|restarting sysinit-reactivation)/.test(line)) return progress({ label: "activating" });
  };
}

// A shell word.
const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// A failed command's last line, which says why.
const last = (r: Ran) =>
  (r.err.trim() || r.out.trim())
    .split("\n")
    .filter((l) => l.trim())
    .pop() ?? `exit ${r.code}`;

// ---- this machine's -----------------------------------------------------------

// Commands as Bun runs them, their output decoded as it comes, line by line.
export const run: Run = async (cmd, o = {}) => {
  const proc = Bun.spawn(cmd, { stdin: o.input !== undefined ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true } as any);
  if (o.input !== undefined) {
    const sink = proc.stdin as unknown as { write(s: string): void; end(): void };
    sink.write(o.input);
    sink.end();
  }
  const timer = o.timeout ? setTimeout(() => proc.kill(), o.timeout) : undefined;
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const dec = new WslDecoder();
    let text = "";
    let partial = "";
    const lines = (s: string) => {
      const parts = (partial + clean(s)).split("\n");
      partial = parts.pop()!;
      for (const l of parts) o.line?.(l);
    };
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
      const s = dec.write(chunk);
      text += s;
      lines(s);
    }
    const s = dec.end();
    text += s;
    lines(s);
    // A last line with no newline after it.
    if (partial) o.line?.(partial);
    return clean(text);
  };
  const [out, err, code] = await Promise.all([read(proc.stdout as unknown as ReadableStream<Uint8Array>), read(proc.stderr as unknown as ReadableStream<Uint8Array>), proc.exited]);
  clearTimeout(timer);
  return { code, out, err };
};

// Its stdin a pipe that only closes when this process goes, however it
// goes: the app ends the bridge with TerminateProcess, which runs no exit
// handler, and the hold's cat sees the end of its input then.
export const hold = (cmd: string[]): Held => {
  const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "ignore", stderr: "ignore", windowsHide: true } as any);
  return { exited: proc.exited, kill: () => proc.kill() };
};

// The fleet's name for this PC: its host name, as a NixOS one.
export function environmentName(name = hostname()): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 63)
      .replace(/-+$/, "") || "fleet-pc"
  );
}

// The app's version: the compiled bridge's resources/rev says it first
// ("0.1.0-rc10 abc1234"), the source tree's app/package.json otherwise.
export function appVersion(resources: string): string {
  try {
    const v = readFileSync(join(resources, "rev"), "utf8").trim().split(/\s+/)[0];
    if (/^\d+\.\d+\.\d+/.test(v)) return v;
  } catch {}
  try {
    return JSON.parse(readFileSync(join(resources, "app", "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

export type MachineDeps = Pick<Deps, "account" | "seen" | "sign" | "publish">;

// Where the distro and its download are, under %LOCALAPPDATA%.
export const wslDir = () => join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "corkboard", "wsl");

// The setup on this machine, with what only the bridge knows given.
export function machineSetup(state: string, resources: string, m: MachineDeps): Setup {
  return new Setup({
    platform: process.platform,
    arch: process.arch,
    run,
    hold,
    fetch,
    stateFile: join(state, "fleet-setup.json"),
    wslconfig: join(process.env.USERPROFILE || homedir(), ".wslconfig"),
    installDir: join(wslDir(), DISTRO),
    downloadDir: wslDir(),
    // electron-builder's NSIS install puts it in resources/, beside the bridge's directory.
    elevate: process.env.CORKBOARD_ELEVATE || join(dirname(process.execPath), "..", "elevate.exe"),
    windowsBuild: () => Number(release().split(".")[2] ?? 0),
    bootTime: () => Date.now() - uptime() * 1000,
    totalMemory: totalmem,
    now: Date.now,
    version: () => appVersion(resources),
    environment: environmentName(),
    ...m,
  });
}
