// The forge in the fleet WSL distro (forge-host.ts), here on Linux: a pretend
// \\wsl.localhost\fleet that's a directory, and a wsl.exe that runs what it's
// given on this machine once its paths are put back into that directory.
// Every path a program gets has to be the distro's own.
//   bun test bridge/node/forge-host.test.ts
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { random } from "../../lib/e2ee/keys";
import { getIni, managed, setIni } from "./forgejo";
import { wslArgv, wslHost } from "./forge-host";
import { ForgeSnapshots, repoSnapshot } from "./snapshots";
import type { Replicas } from "./replicas";

const root = mkdtempSync(join(tmpdir(), "forge-host-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const unc = join(root, "unc");
const HOME = "/home/nixos";
// The distro's user, as Forgejo checks it against whoever runs it.
const USER = userInfo().username;

// What wsl.exe was given, and the same run here. mounted: in a mount
// namespace with the directory at /home/nixos (for what reads the distro's
// paths from a file, as Forgejo does app.ini's), else with them rewritten.
const seen: string[][] = [];
const pretend = (mounted: boolean) => (argv: string[], o: { stdin: "ignore" | "pipe"; stdout: "pipe" | "inherit"; stderr: "pipe" | "inherit" }) => {
  seen.push(argv);
  expect(argv.slice(0, 5)).toEqual(["wsl.exe", "-d", "fleet", "-u", USER]);
  let at = 5;
  let cwd: string | undefined;
  if (argv[at] === "--cd") (cwd = argv[at + 1]), (at += 2);
  expect(argv.slice(at, at + 3)).toEqual(["--exec", "/run/current-system/sw/bin/env", "-i"]);
  const rest = argv.slice(at + 3);
  for (const a of [cwd ?? "", ...rest]) expect(a).not.toContain(unc);
  const back = (a: string) => (mounted ? a : a.replaceAll(HOME, unc + HOME));
  const env: Record<string, string> = {};
  while (/^\w+=/.test(rest[0])) {
    const [k, ...v] = rest.shift()!.split("=");
    env[k] = k === "PATH" ? process.env.PATH! : back(v.join("="));
  }
  const ns = mounted ? ["bwrap", "--dev-bind", "/", "/", "--tmpfs", "/home", "--bind", process.env.HOME!, process.env.HOME!, "--bind", unc + HOME, HOME, ...(cwd ? ["--chdir", cwd] : [])] : [];
  return Bun.spawn([...ns, ...rest.map(back)], { cwd: mounted ? undefined : cwd && back(cwd), env, stdin: o.stdin, stdout: o.stdout, stderr: o.stderr }) as never;
};
const host = wslHost({ distro: "fleet", user: USER, root: unc, spawn: pretend(false) });

describe("wslHost", () => {
  it("gives the distro's own paths, and refuses one outside it", () => {
    expect(host.inner(unc + "\\home\\nixos\\forge")).toBe("/home/nixos/forge");
    expect(host.inner(unc + "/home/nixos/forge")).toBe("/home/nixos/forge");
    expect(() => host.inner("C:\\Users\\m\\forge")).toThrow("isn't in the fleet distro");
    expect(() => host.inner(unc + "2\\home\\nixos\\forge")).toThrow("isn't in the fleet distro");
    expect(host.inner(unc)).toBe("/");
  });

  it("runs as the distro's user, with only the environment given", () => {
    expect(wslArgv("fleet", "nixos", ["git", "status"], { cwd: "/home/nixos/r", env: { HOME: "/home/nixos" } })).toEqual([
      "wsl.exe", "-d", "fleet", "-u", "nixos", "--cd", "/home/nixos/r", "--exec", "/run/current-system/sw/bin/env", "-i",
      "PATH=/run/current-system/sw/bin", "HOME=/home/nixos", "git", "status",
    ]);
  });

  it("ends what it serves when its stdin ends, as it does when wsl.exe goes", async () => {
    const p = host.serve(["sleep", "30"]);
    let ended = false;
    void p.exited.then(() => (ended = true));
    await Bun.sleep(500);
    expect(ended).toBe(false);
    const began = Date.now();
    p.kill("SIGTERM");
    await p.exited;
    expect(Date.now() - began).toBeLessThan(5000);
  });
});

describe("Forgejo in the distro", () => {
  it("listens on 127.0.0.1's port, as the distro's user, its paths the distro's", () => {
    const dir = unc + "\\home\\nixos\\.local\\state\\corkboard\\forge";
    const ini = setIni("", managed({ bin: "forgejo", dir, port: 41234, host, userHeader: "X-U-secret" }));
    expect(getIni(ini, "", "RUN_USER")).toBe(USER);
    expect(getIni(ini, "", "WORK_PATH")).toBe("/home/nixos/.local/state/corkboard/forge");
    expect(getIni(ini, "server", "PROTOCOL")).toBe("http");
    expect(getIni(ini, "server", "HTTP_ADDR")).toBe("127.0.0.1");
    expect(getIni(ini, "server", "HTTP_PORT")).toBe("41234");
    expect(getIni(ini, "database", "PATH")).toBe("/home/nixos/.local/state/corkboard/forge/data/forgejo.db");
    expect(getIni(ini, "repository", "ROOT")).toBe("/home/nixos/.local/state/corkboard/forge/repos");
    expect(getIni(ini, "security", "REVERSE_PROXY_AUTHENTICATION_USER")).toBe("X-U-secret");
  });
});

// The relay and the fleet object, as snapshots.test.ts has them.
const blobs = new Map<string, Uint8Array>();
const relay = {
  putBlob: async (id: string, b: Uint8Array) => void blobs.set(id, b.slice()),
  getBlob: async (id: string) => blobs.get(id) ?? Promise.reject(new Error("no such blob")),
  deleteBlob: async (id: string) => void blobs.delete(id),
};
const key = random(32);
const cards = new Map<string, Record<string, unknown>>();
const replicas = {
  get: () => ({ currentEpoch: 0, key: async () => key, cards: () => [...cards.entries()].map(([id, c]) => ({ id, ...c })) }),
  change: async (_k: string, _n: string, ...cs: { card: string; set: Record<string, unknown> }[]) => {
    for (const c of cs) cards.set(c.card, { ...cards.get(c.card), ...c.set });
  },
} as unknown as Replicas;

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};

describe("the forge's snapshots in the distro", () => {
  it("bundles its repos and restores them, every program given the distro's paths", async () => {
    const dir = join(unc, "home", "nixos", "forge");
    const bare = join(dir, "repos", "matt", "corkboard.git");
    mkdirSync(join(dir, "repos", "matt"), { recursive: true });
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const work = mkdtempSync(join(root, "work-"));
    git(work, "init", "-q", "-b", "main");
    writeFileSync(join(work, "a"), "a");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "a");
    git(work, "push", "-q", bare, "main");

    const inDistro = new ForgeSnapshots({ dir, host, replicas, blobs: relay, dbEveryMs: 0 });
    seen.length = 0;
    await inDistro.step();
    expect(seen.length).toBeGreaterThan(0);
    expect(cards.has(repoSnapshot("matt/corkboard.git"))).toBe(true);

    // Back into the distro, as a node there would after another led.
    rmSync(join(dir, "repos"), { recursive: true });
    rmSync(join(dir, "snapshots.json"));
    expect(await inDistro.restore()).toBe(1);
    expect(git(bare, "log", "--format=%s", "main")).toBe("a");
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  });

  it.skipIf(!Bun.which("sqlite3"))("dumps the database with the distro's sqlite3", async () => {
    const data = join(unc, "home", "nixos", "db", "data");
    mkdirSync(data, { recursive: true });
    const db = new Database(join(data, "forgejo.db"));
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE repo (name TEXT)");
    db.run("INSERT INTO repo VALUES ('corkboard')");
    const out = join(root, "unc", "home", "nixos", "db", "dump.db");
    await host.vacuum(join(data, "forgejo.db"), out);
    db.close();
    expect(existsSync(out)).toBe(true);
    expect(new Database(out).query("SELECT name FROM repo").all()).toEqual([{ name: "corkboard" }]);
    expect(readFileSync(out).length).toBeGreaterThan(0);
  });
});

// Against a real Forgejo, when CORKBOARD_FORGEJO names one.
const bin = process.env.CORKBOARD_FORGEJO;
describe.skipIf(!bin || !Bun.which("bwrap"))("a real Forgejo in the distro", () => {
  it("starts on its port, lets the secret header in, and stops when told", async () => {
    const { Forgejo } = await import("./forgejo");
    mkdirSync(unc + HOME, { recursive: true });
    const host = wslHost({ distro: "fleet", user: USER, root: unc, spawn: pretend(true) });
    const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = s.port;
    s.stop(true);
    const dir = join(unc, "home", "nixos", "real-forge");
    const f = new Forgejo({ bin: bin!, static: process.env.CORKBOARD_FORGEJO_STATIC, dir, port, host, userHeader: "X-Test-User-Secret" });
    try {
      await f.start();
      let up: Response | undefined;
      for (let i = 0; i < 120 && !up; i++) up = await fetch(`http://127.0.0.1:${port}/api/v1/version`).catch(() => Bun.sleep(250).then(() => undefined));
      expect(up).toBeDefined();
      const ini = join(dir, "custom", "conf", "app.ini");
      const admin = await host.run([bin!, "admin", "user", "create", "--config", host.inner(ini), "--work-path", host.inner(dir), "--username", "matt", "--email", "matt@example.invalid", "--random-password", "--admin"], { env: { HOME: host.inner(dir) } });
      expect(admin.code).toBe(0);
      expect(await f.admins()).toEqual(["matt"]);
      const me = await fetch(`http://127.0.0.1:${port}/api/v1/user`, { headers: { "X-Test-User-Secret": "matt" } });
      expect(((await me.json()) as { login: string }).login).toBe("matt");
      expect((await fetch(`http://127.0.0.1:${port}/api/v1/user`, { headers: { "X-Corkboard-Forge-User": "matt" } })).status).not.toBe(200);
      await f.stop();
      expect(f.running).toBe(false);
      expect(await fetch(`http://127.0.0.1:${port}/api/v1/version`).then(() => "up", () => "down")).toBe("down");
    } finally {
      await f.stop();
    }
  }, 60_000);
});
