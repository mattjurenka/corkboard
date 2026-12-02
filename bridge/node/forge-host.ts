// Where the node's Forgejo (forgejo.ts) and its snapshots' programs
// (snapshots.ts) run: on this machine, or, on Windows, in the fleet WSL
// distro (bridge/wsl.ts), whose NixOS has forgejo, git and sqlite
// (fleet-host.ts). Windows has no Forgejo of its own.
//
// In the distro, the node reads and writes the forge's files through
// \\wsl.localhost\<distro>\ and runs its programs with wsl.exe as the
// distro's user, giving them its own paths (inner). Forgejo listens on
// 127.0.0.1 there, which mirrored networking (the "network" step) makes
// this machine's too: a unix socket in WSL 2 can't be reached from Windows.

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { HOME, OWNER } from "../fleet-host";
import { DISTRO, wslDir } from "../wsl";

export type Ran = { code: number; out: string; err: string };
export type Served = { pid: number; exited: Promise<number>; kill(signal?: NodeJS.Signals): void };
type Opts = { cwd?: string; env?: Record<string, string> };

export type ForgeHost = {
  // Who the programs run as (Forgejo's RUN_USER).
  user: string;
  // A path of the node's as the programs see it.
  inner(p: string): string;
  // A program to its end. env: what's set besides the host's own.
  run(argv: string[], o?: Opts): Promise<Ran>;
  // One that runs until killed (Forgejo's web), its output the node's.
  serve(argv: string[], o?: Opts): Served;
  // SQLite's VACUUM INTO, the database still in use.
  vacuum(db: string, out: string): Promise<void>;
};

type Spawn = (argv: string[], o: { cwd?: string; env?: Record<string, string | undefined>; stdin: "ignore" | "pipe"; stdout: "pipe" | "inherit"; stderr: "pipe" | "inherit" }) => {
  pid: number;
  exited: Promise<number>;
  stdin?: unknown;
  stdout: unknown;
  stderr: unknown;
  kill(signal?: NodeJS.Signals): void;
};
const bunSpawn: Spawn = (argv, o) => Bun.spawn(argv, { ...o, windowsHide: true } as Parameters<typeof Bun.spawn>[1]) as unknown as ReturnType<Spawn>;

async function ran(p: ReturnType<Spawn>): Promise<Ran> {
  const [out, err] = await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text()]);
  return { code: await p.exited, out, err };
}

export function localHost(spawn: Spawn = bunSpawn): ForgeHost {
  return {
    user: userInfo().username,
    inner: (p) => p,
    run: (argv, o = {}) => ran(spawn(argv, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })),
    serve: (argv, o = {}) => spawn(argv, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdin: "ignore", stdout: "inherit", stderr: "inherit" }),
    async vacuum(db, out) {
      const conn = new Database(db);
      try {
        conn.run("PRAGMA busy_timeout = 10000");
        conn.run("VACUUM INTO ?", [out]);
      } finally {
        conn.close();
      }
    },
  };
}

// The distro's system profile: forgejo finds git there, and git sqlite.
const BIN = "/run/current-system/sw/bin";

export const wslRoot = (distro: string) => `\\\\wsl.localhost\\${distro}`;

// wsl.exe's command for argv in the distro, the environment only what's
// given (and PATH).
export function wslArgv(distro: string, user: string, argv: string[], o: { cwd?: string; env?: Record<string, string> } = {}): string[] {
  const env = Object.entries({ PATH: BIN, ...o.env }).map(([k, v]) => `${k}=${v}`);
  return ["wsl.exe", "-d", distro, "-u", user, ...(o.cwd ? ["--cd", o.cwd] : []), "--exec", `${BIN}/env`, "-i", ...env, ...argv];
}

// Forgejo's web, ended when its stdin is: wsl.exe killed (TerminateProcess,
// which is how the app ends the bridge too) leaves what it ran going, but
// its input ends then. (bash gives what it runs in the background
// /dev/null for its stdin unless it's given another.)
const UNTIL_STDIN_ENDS = `exec 3<&0; "$@" & p=$!; (cat <&3 >/dev/null; kill $p 2>/dev/null) & wait $p`;

export function wslHost(o: { distro: string; user: string; root?: string; spawn?: Spawn }): ForgeHost {
  const root = o.root ?? wslRoot(o.distro);
  const spawn = o.spawn ?? bunSpawn;
  const inner = (p: string) => {
    // root itself, or under it: \\wsl.localhost\fleet2 isn't in fleet.
    if (p !== root && !(p.startsWith(root) && "\\/".includes(p[root.length]))) throw new Error(`${p} isn't in the ${o.distro} distro`);
    return p.slice(root.length).replaceAll("\\", "/") || "/";
  };
  const argv = (a: string[], x: Opts = {}) => wslArgv(o.distro, o.user, a, { cwd: x.cwd && inner(x.cwd), env: x.env });
  const host: ForgeHost = {
    user: o.user,
    inner,
    run: (a, x) => ran(spawn(argv(a, x), { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })),
    // Stopped by ending its stdin, so it gets a SIGTERM to shut down on;
    // wsl.exe killed only for a SIGKILL. That leaves forgejo running in the
    // distro, on the port, until it ends, so the next start's bind fails and
    // is tried again; likewise a bridge restarted (exit 75) before it's gone.
    serve(a, x) {
      const p = spawn(argv(["bash", "-c", UNTIL_STDIN_ENDS, "forgejo", ...a], x), { env: process.env, stdin: "pipe", stdout: "inherit", stderr: "inherit" });
      return { pid: p.pid, exited: p.exited, kill: (signal) => (signal === "SIGKILL" ? p.kill(signal) : (p.stdin as { end(): void }).end()) };
    },
    async vacuum(db, out) {
      const r = await host.run(["sqlite3", "-cmd", ".timeout 10000", inner(db), `VACUUM INTO '${inner(out).replaceAll("'", "''")}'`]);
      if (r.code !== 0) throw new Error(`sqlite3: ${r.err.trim().split("\n").pop()}`);
    },
  };
  return host;
}

// On Windows, the node's forge in the fleet distro, once it's imported
// (whether its NixOS has forgejo yet is for the start to find). Its port
// and the user header's name are picked once and kept in nodeDir.
export function wslForge(nodeDir: string): { host: ForgeHost; dir: string; port: number; userHeader: string } | undefined {
  if (process.platform !== "win32" || !existsSync(join(wslDir(), DISTRO, "ext4.vhdx"))) return;
  const file = join(nodeDir, "forge-wsl.json");
  let kept: { port?: unknown; userHeader?: unknown } = {};
  try {
    kept = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  let { port, userHeader } = kept;
  if (typeof port !== "number" || typeof userHeader !== "string") {
    port = freePort();
    userHeader = `X-Corkboard-Forge-User-${randomBytes(16).toString("hex")}`;
    writeFileSync(file, JSON.stringify({ port, userHeader }) + "\n", { mode: 0o600 });
  }
  const root = wslRoot(DISTRO);
  return { host: wslHost({ distro: DISTRO, user: OWNER, root }), dir: root + `${HOME}/.local/state/corkboard/forge`.replaceAll("/", "\\"), port: port as number, userHeader: userHeader as string };
}

// A port nothing listens on now, from the system.
function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}
