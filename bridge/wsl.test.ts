// Fleet in WSL (wsl.ts) without Windows: wsl.exe's output as it writes it
// (UTF-16LE, or UTF-8 with WSL_UTF8=1), .wslconfig edited around the user's
// own settings, and the setup's steps against a stand-in WSL that keeps
// its distros, the files in them and the units' states, run by a fake
// runner as wsl.exe and the distro's shell would answer.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_FILE, FLAKE_DIR, hostFlake } from "./fleet-host";
import {
  type Account,
  type Deps,
  type Held,
  JOINED_MARKER,
  PROFILE,
  type Ran,
  type Run,
  type SetupEvent,
  Setup,
  WslDecoder,
  decodeWsl,
  downloadProgress,
  environmentName,
  iniGet,
  iniSet,
  parseList,
  parseNames,
  parseSize,
  parseWslVersion,
  rebuildPhases,
  run,
} from "./wsl";

const utf16 = (s: string, bom = false) => {
  const b = Buffer.from(s, "utf16le");
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), b]) : b;
};

describe("wsl.exe's output", () => {
  const LIST = "  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  fleet     Stopped         2\r\n";

  test("is decoded from UTF-16LE, with a BOM or without", () => {
    expect(decodeWsl(utf16(LIST))).toBe(LIST.replaceAll("\r", ""));
    expect(decodeWsl(utf16(LIST, true))).toBe(LIST.replaceAll("\r", ""));
  });

  test("is UTF-8 with WSL_UTF8=1, and so is what runs inside the distro", () => {
    expect(decodeWsl(new TextEncoder().encode(LIST))).toBe(LIST.replaceAll("\r", ""));
    expect(decodeWsl(new TextEncoder().encode("größe ✓\n"))).toBe("größe ✓\n");
  });

  test("is decoded as it streams, a chunk ending mid-character", () => {
    const bytes = utf16("fleet ✓ läuft\n");
    for (const cut of [1, 2, 3, 7]) {
      const d = new WslDecoder();
      expect(d.write(bytes.subarray(0, cut)) + d.write(bytes.subarray(cut)) + d.end()).toBe("fleet ✓ läuft\n");
    }
    const one = new WslDecoder();
    expect(one.write(new Uint8Array([0x41])) + one.end()).toBe("A");
  });

  test("lists the distros, in any language, and their versions", () => {
    expect(parseNames(decodeWsl(utf16("Ubuntu\r\nfleet\r\n\r\n")))).toEqual(["Ubuntu", "fleet"]);
    expect(parseList(LIST)).toEqual([
      { name: "Ubuntu", version: 2, default: true },
      { name: "fleet", version: 2, default: false },
    ]);
    // German: the state is two words.
    expect(parseList("  NAME    STATUS            VERSION\n* fleet   Wird ausgeführt   1\n")).toEqual([{ name: "fleet", version: 1, default: true }]);
  });

  test("says WSL's version", () => {
    expect(parseWslVersion("WSL-Version: 2.3.26.0\nKernelversion: 5.15\n")).toEqual([2, 3, 26]);
    expect(parseWslVersion("Copyright (c) Microsoft Corporation.\n")).toBeUndefined();
  });

  test("is read so by the runner, line by line as it comes, with stdin given", async () => {
    const lines: string[] = [];
    const got = await run([process.execPath, "-e", "process.stdout.write(Buffer.from('fleet\\r\\nläuft\\r\\n', 'utf16le')); process.stderr.write('oops\\n')"], { line: (l) => lines.push(l) });
    expect(got).toEqual({ code: 0, out: "fleet\nläuft\n", err: "oops\n" });
    expect(lines.toSorted()).toEqual(["fleet", "läuft", "oops"]);
    expect((await run(["cat"], { input: "given\n" })).out).toBe("given\n");
    expect((await run(["false"])).code).toBe(1);
  });

  test("names this PC as NixOS would have it", () => {
    expect(environmentName("DESKTOP-7Q2 ABC")).toBe("desktop-7q2-abc");
    expect(environmentName("__")).toBe("fleet-pc");
  });
});

describe(".wslconfig", () => {
  const USER = "# mine\r\n[wsl2]\r\nmemory=16GB\r\nswap = 0\r\n\r\n[experimental]\r\nautoMemoryReclaim=gradual\r\n";

  test("gains a setting in its section, keeping the rest and its line endings", () => {
    expect(iniSet(USER, "wsl2", "nestedVirtualization", "true")).toBe("# mine\r\n[wsl2]\r\nmemory=16GB\r\nswap = 0\r\nnestedVirtualization=true\r\n\r\n[experimental]\r\nautoMemoryReclaim=gradual\r\n");
  });

  test("changes one that's there, whatever its case, and drops a second", () => {
    const text = "[WSL2]\nNetworkingMode = nat\nmemory=8GB\nnetworkingmode=bridged\n";
    expect(iniSet(text, "wsl2", "networkingMode", "mirrored")).toBe("[WSL2]\nnetworkingMode=mirrored\nmemory=8GB\n");
  });

  test("loses one, and only it", () => {
    expect(iniSet("[wsl2]\nvmIdleTimeout=-1\nmemory=8GB\n", "wsl2", "vmIdleTimeout", null)).toBe("[wsl2]\nmemory=8GB\n");
    expect(iniSet(USER, "wsl2", "vmIdleTimeout", null)).toBe(USER);
  });

  test("gets a section it hasn't, or is made", () => {
    expect(iniSet("[experimental]\nsparseVhd=true\n", "wsl2", "vmIdleTimeout", "-1")).toBe("[experimental]\nsparseVhd=true\n\n[wsl2]\nvmIdleTimeout=-1\n");
    expect(iniSet("", "wsl2", "vmIdleTimeout", "-1")).toBe("[wsl2]\nvmIdleTimeout=-1\n");
    expect(iniSet("[wsl2]", "wsl2", "a", "1")).toBe("[wsl2]\na=1\n");
  });

  test("is read as WSL reads it", () => {
    expect(iniGet(USER, "WSL2", "Memory")).toBe("16GB");
    expect(iniGet(USER, "wsl2", "autoMemoryReclaim")).toBeUndefined();
    expect(iniGet("; memory=1GB\n[wsl2]\n# memory=2GB\n", "wsl2", "memory")).toBeUndefined();
    expect(parseSize("16GB")).toBe(16384);
    expect(parseSize("8192MB")).toBe(8192);
    expect(parseSize("1.5G")).toBe(1536);
    expect(parseSize("lots")).toBeUndefined();
  });
});

// ---- a stand-in WSL --------------------------------------------------------------

const ENV = "omni-desktop";
const NODE_URL = "https://portal.corkboard.fyi/n/handle";
const ACCOUNT: Account = { nodeUrl: NODE_URL, defaultAccount: "personal", repos: ["me/*"] };
const TARBALL = new TextEncoder().encode("a NixOS-WSL tarball");
const RELEASE = { asset: "nixos.wsl", size: TARBALL.length, sha256: createHash("sha256").update(TARBALL).digest("hex") };

const BANNER = "\nWelcome to your new NixOS-WSL system!\n\nPlease run `sudo nix-channel --update` and `sudo nixos-rebuild switch` now.\n\n";

class FakeWsl {
  calls: string[] = [];
  installed = true; // wsl --status works
  version = "WSL version: 2.3.26.0\r\nKernel version: 6.6.36.6-1\r\n";
  distros = new Map<string, { running: boolean; version: number }>();
  files = new Map<string, string>();
  kvm = true;
  hostname = "nixos";
  groups = "nixos wheel";
  fleetd = false;
  reach = () => "200";
  failed: string[] = [];
  rebuild = 0;
  virt = "True True";
  // A fresh NixOS-WSL: a login shell greets before the script's output.
  banner = true;
  // What wsl.exe writes in: UTF-16LE, or UTF-8 as with WSL_UTF8=1.
  utf16 = true;

  // wsl.exe's own output, in its encoding, decoded as the bridge's runner would.
  private wsl(text: string, code = 0): Ran {
    const bytes = this.utf16 ? utf16(text) : new TextEncoder().encode(text);
    return { code, out: decodeWsl(bytes), err: "" };
  }

  run: Run = async (cmd, o = {}) => {
    const line = cmd.join(" ");
    this.calls.push(line);
    const said = (r: Ran) => {
      for (const l of r.out.split("\n")) if (l) o.line?.(l);
      return r;
    };
    if (cmd[0] === "powershell.exe") return { code: 0, out: this.virt + "\n", err: "" };
    if (cmd[0].endsWith("elevate.exe")) {
      this.installed = "later" as any;
      return { code: 0, out: "", err: "" };
    }
    if (cmd[0] !== "wsl.exe") throw new Error(`no ${line}`);
    const [, ...a] = cmd;
    if (a[0] === "--status") return this.installed === true ? this.wsl("Default Version: 2\r\n") : this.wsl("WSL isn't installed\r\n", 1);
    if (a[0] === "--version") return this.version ? this.wsl(this.version) : this.wsl("Usage: wsl.exe [Argument]\r\n", 1);
    if (a[0] === "--update") {
      this.version = "WSL version: 2.4.4.0\r\n";
      return said(this.wsl("Installing: Windows Subsystem for Linux\r\nWindows Subsystem for Linux has been installed.\r\n"));
    }
    if (a.join(" ") === "-l -q") return this.distros.size ? this.wsl([...this.distros.keys()].join("\r\n") + "\r\n") : this.wsl("Windows Subsystem for Linux has no installed distributions.\r\n", 1);
    if (a.join(" ") === "-l --running -q") {
      const up = [...this.distros].filter(([, d]) => d.running).map(([n]) => n);
      return up.length ? this.wsl(up.join("\r\n") + "\r\n") : this.wsl("There are no running distributions.\r\n", 1);
    }
    if (a.join(" ") === "-l -v") return this.wsl("  NAME     STATE      VERSION\r\n" + [...this.distros].map(([n, d]) => `  ${n}    ${d.running ? "Running" : "Stopped"}    ${d.version}`).join("\r\n") + "\r\n");
    if (a[0] === "--import") {
      expect(readFileSync(a[3])).toEqual(Buffer.from(TARBALL));
      this.distros.set(a[1], { running: false, version: Number(a[5]) });
      return said(this.wsl("Import in progress, this may take a few minutes.\r\nThe operation completed successfully.\r\n"));
    }
    if (a[0] === "--shutdown") {
      for (const d of this.distros.values()) d.running = false;
      return this.wsl("");
    }
    if (a[0] === "--terminate") {
      this.distros.get(a[1])!.running = false;
      return this.wsl("");
    }
    if (a[0] === "-d") {
      const d = this.distros.get(a[1]);
      if (!d) return this.wsl("There is no distribution with the supplied name.\r\n", 1);
      d.running = true;
      let script = a[a.length - 1];
      if (script.startsWith(PROFILE)) script = script.slice(PROFILE.length);
      const r = this.inside(script, a[3], o.input);
      if (a.includes("-lc") && this.banner) r.out = BANNER + r.out;
      return said(r);
    }
    throw new Error(`no ${line}`);
  };

  // The distro's bash, in UTF-8.
  private inside(script: string, user: string, input?: string): Ran {
    const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
    const no = (err = "", code = 1): Ran => ({ code, out: "", err });
    const written = script.match(/cat > (\S+)$/);
    if (written) {
      this.files.set(written[1].replace("$(dirname ", ""), input ?? "");
      return ok();
    }
    if (script === "true") return ok();
    if (script === "cat /proc/meminfo") return ok("MemTotal:       16777216 kB\nMemFree: 1 kB\n");
    if (script === "test -c /dev/kvm") return this.kvm ? ok() : no();
    if (script === `cat ${FLAKE_DIR}/flake.nix`) return this.files.has(`${FLAKE_DIR}/flake.nix`) ? ok(this.files.get(`${FLAKE_DIR}/flake.nix`)) : no("No such file");
    if (script === "hostname; id -nG") return ok(`${this.hostname}\n${this.groups}\n`);
    if (script === `grep -q '"cert"' ${DEVICE_FILE}`) return this.files.get(DEVICE_FILE)?.includes('"cert"') ? ok() : no();
    if (script.startsWith("curl ")) return ok(this.reach());
    if (script.includes("is-active")) return this.fleetd ? ok() : no("", 3);
    if (script.includes("systemctl --user start corkboard-fleetd")) {
      this.fleetd = true;
      return ok();
    }
    if (script.startsWith("nixos-rebuild switch")) {
      expect(user).toBe("root");
      expect(script).toContain(`${FLAKE_DIR}#${ENV}`);
      if (this.failed.length === 0) {
        this.banner = false;
        this.hostname = ENV;
        this.groups = "nixos wheel kvm";
      }
      return { code: this.rebuild, out: "building the system configuration...\nactivating the configuration...\n", err: "" };
    }
    if (script === "systemctl --failed --no-legend --plain") return ok(this.failed.map((u) => `${u} loaded failed failed Some unit`).join("\n"));
    if (script.includes("systemctl --user --failed")) return ok();
    if (script.startsWith("journalctl")) return ok("fleetd: no manifest\nexited 1\n");
    if (script === `corkboard-fleet device ${DEVICE_FILE}`) {
      this.files.set(DEVICE_FILE, "{}");
      return ok(`${DEVICE_FILE}: device DEV\n\non a machine with the account's root:\n  corkboard-bridge e2ee relay-device DEVID BOXKEY --name fleetd > cert.json\n`);
    }
    if (script === `corkboard-fleet device cert ${DEVICE_FILE}`) {
      this.files.set(DEVICE_FILE, JSON.stringify({ cert: JSON.parse(input!) }));
      return ok();
    }
    if (script === `cat ${JOINED_MARKER}`) return this.files.has(JOINED_MARKER) ? ok(this.files.get(JOINED_MARKER)) : no("No such file");
    throw new Error(`no script ${script}`);
  }
}

let dir: string;
let w: FakeWsl;
let clock: number;
let boot: number;
let seen: string | null;
let held: { cmd: string[]; exit: () => void; killed: boolean }[];
let signed: string[];

function deps(over: Partial<Deps> = {}): Deps {
  return {
    platform: "win32",
    arch: "x64",
    run: w.run,
    hold: (cmd): Held => {
      let exit!: () => void;
      const h = { cmd, exit: () => exit(), killed: false };
      held.push(h);
      return { exited: new Promise<void>((r) => (exit = r)), kill: () => ((h.killed = true), exit()) };
    },
    fetch: (async () => new Response(TARBALL)) as unknown as typeof fetch,
    stateFile: join(dir, "state", "fleet-setup.json"),
    wslconfig: join(dir, ".wslconfig"),
    installDir: join(dir, "wsl", "fleet"),
    downloadDir: join(dir, "wsl"),
    elevate: join(dir, "elevate.exe"),
    windowsBuild: () => 22631,
    bootTime: () => boot,
    totalMemory: () => 32 * 1024 ** 3,
    now: () => clock,
    version: () => "0.1.0-rc10",
    environment: ENV,
    account: async () => ACCOUNT,
    // fleetd checks in once joined (fleet/fleetd/queue.ts's step).
    seen: async () => (w.files.has(JOINED_MARKER) ? seen : null),
    sign: async (device, box, name) => (signed.push(`${device} ${box} ${name}`), { body: { device, box } }),
    checkIn: { wait: 0, every: 1 },
    release: RELEASE,
    releaseUrl: "https://example.test/nixos.wsl",
    ...over,
  };
}

// Each step's state, as "id:state".
const states = (s: { steps: { id: string; state: string }[] }) => s.steps.map((x) => `${x.id}:${x.state}`);
const step = (s: { steps: { id: string }[] }, id: string) => s.steps.find((x) => x.id === id) as any;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "corkboard-wsl-"));
  w = new FakeWsl();
  clock = Date.parse("2026-12-01T12:00:00Z");
  boot = clock - 3_600_000;
  seen = null;
  held = [];
  signed = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a step's progress", () => {
  test("is the download's MiB, its speed and the time left", () => {
    const MiB = 1024 * 1024;
    expect(downloadProgress(212 * MiB, 551 * MiB, 26_500)).toEqual({ label: "212 of 551 MiB · 8.4 MB/s · 0:42 left", frac: 212 / 551 });
    expect(downloadProgress(10 * MiB, 4000 * MiB, 10_000).label).toBe("10 of 4000 MiB · 1.0 MB/s · 1:06:30 left");
    // Done, or before any time has passed: how much, no more.
    expect(downloadProgress(551 * MiB, 551 * MiB, 60_000)).toEqual({ label: "551 of 551 MiB", frac: 1 });
    expect(downloadProgress(0, 551 * MiB, 0)).toEqual({ label: "0 of 551 MiB", frac: 0 });
  });

  test("is nixos-rebuild's paths downloaded and derivations built of those it said, then the activation", () => {
    const got: { label: string; frac?: number }[] = [];
    const line = rebuildPhases((p) => got.push(p));
    for (const l of [
      "building the system configuration...",
      "these 2 derivations will be built:",
      "  /nix/store/a.drv",
      "these 3 paths will be fetched (40.1 MiB download, 200 MiB unpacked):",
      "copying path '/nix/store/x' from 'https://cache.nixos.org'...",
      "copying path '/nix/store/y' from 'https://cache.nixos.org'...",
      "building '/nix/store/a.drv'...",
      "building '/nix/store/b.drv'...",
      "building '/nix/store/c.drv'...",
      "activating the configuration...",
      "setting up /etc...",
    ])
      line(l);
    expect(got).toEqual([
      { label: "building 0 of 2", frac: 0 },
      { label: "downloading 0 of 3 · building 0 of 2", frac: 0 },
      { label: "downloading 1 of 3 · building 0 of 2", frac: 0.2 },
      { label: "downloading 2 of 3 · building 0 of 2", frac: 0.4 },
      { label: "downloading 2 of 3 · building 1 of 2", frac: 0.6 },
      { label: "downloading 2 of 3 · building 2 of 2", frac: 0.8 },
      // A third build nix didn't count doesn't go past it.
      { label: "activating" },
      { label: "activating" },
    ]);
  });

  test("counts one of each when nix says there's only one", () => {
    const got: string[] = [];
    const line = rebuildPhases((p) => got.push(p.label));
    for (const l of ["this derivation will be built:", "this path will be fetched (1 MiB download):", "copying path '/nix/store/x'", "building '/nix/store/a.drv'"]) line(l);
    expect(got).toEqual(["building 0 of 1", "downloading 0 of 1 · building 0 of 1", "downloading 1 of 1 · building 0 of 1", "downloading 1 of 1 · building 1 of 1"]);
  });
});

// The distro up and every step through join run, fleetd not yet started.
async function joined(s: Setup) {
  w.distros.set("fleet", { running: true, version: 2 });
  await s.run("config", { memory: 4096, slots: 3 });
  await s.run("apply");
  await s.run("device");
  await s.run("join", { confirmed: true });
}

describe("the setup", () => {
  test("has no steps off Windows", async () => {
    expect(await new Setup(deps({ platform: "linux" })).status()).toEqual({ platform: "linux", steps: [], complete: false });
  });

  test("installs WSL elevated, then waits for Windows' restart, and goes on after it", async () => {
    w.installed = false;
    writeFileSync(join(dir, "elevate.exe"), "");
    const s = new Setup(deps());
    let got = await s.status();
    expect(states(got).slice(0, 3)).toEqual(["windows:todo", "update:blocked", "distro:blocked"]);
    expect(step(got, "windows").action).toEqual({ id: "fix", label: "install wsl" });
    got = await s.run("windows");
    expect(w.calls).toContain(`${join(dir, "elevate.exe")} -wait wsl.exe --install --no-distribution`);
    expect(step(got, "windows")).toMatchObject({ state: "todo", detail: "restart windows" });
    expect(step(got, "windows").action).toBeUndefined();
    // A new Setup, as after the bridge starts again: the same until the restart.
    expect(step(await new Setup(deps()).status(), "windows").detail).toBe("restart windows");
    boot = clock + 1_000;
    w.installed = true;
    expect(states(await new Setup(deps()).status()).slice(0, 3)).toEqual(["windows:ok", "update:ok", "distro:todo"]);
  });

  test("says when virtualization is off in the firmware", async () => {
    w.installed = false;
    w.virt = "False False";
    expect(step(await new Setup(deps()).status(), "windows")).toMatchObject({ state: "failed", detail: "virtualization is off in the firmware" });
  });

  test("updates WSL from Windows' own, with UTF-8 output too", async () => {
    w.version = "";
    w.utf16 = false;
    const s = new Setup(deps());
    expect(step(await s.status(), "update")).toMatchObject({ state: "todo", action: { id: "fix", label: "update wsl" } });
    const lines: string[] = [];
    s.on((e) => e.line && lines.push(e.line));
    expect(step(await s.run("update"), "update").state).toBe("ok");
    expect(lines).toContain("Windows Subsystem for Linux has been installed.");
  });

  test("downloads NixOS-WSL only once it's confirmed, checks its hash and imports it", async () => {
    const s = new Setup(deps());
    let got = await s.status();
    expect(step(got, "distro").action).toEqual({ id: "fix", label: "install fleet", confirm: "download nixos-wsl 2605.7.2, 0 MiB" });
    expect(() => s.run("distro")).not.toThrow();
    got = await s.status();
    // Without the yes, nothing's fetched, and the step says so.
    expect(step(got, "distro")).toMatchObject({ state: "failed", detail: "that needs a yes first" });
    expect(w.calls.some((c) => c.includes("--import"))).toBe(false);
    got = await s.run("distro", { action: "fix", confirmed: true });
    expect(w.calls).toContain(`wsl.exe --import fleet ${join(dir, "wsl", "fleet")} ${join(dir, "wsl", "nixos-wsl-2605.7.2-nixos.wsl")} --version 2`);
    expect(step(got, "distro").state).toBe("ok");
    // The tarball's gone once imported. The distro's held up from now on,
    // so WSL doesn't stop it mid-setup, and the step that waited on it to
    // start is checked again once it has.
    expect(readdirSync(join(dir, "wsl"))).toEqual(["fleet"]);
    expect(step(got, "kvm")).toMatchObject({ state: "todo", detail: "fleet is stopped", action: { id: "start", label: "start fleet" } });
    expect(held.map((h) => h.cmd.join(" "))).toEqual(["wsl.exe -d fleet -u root --exec /run/current-system/sw/bin/cat"]);
    const events: SetupEvent[] = [];
    s.on((e) => events.push(e));
    await Bun.sleep(5);
    expect(w.distros.get("fleet")!.running).toBe(true);
    expect(events).toEqual([{ type: "fleet_setup", step: "kvm", state: "todo" }]);
    expect(step(await s.status(), "kvm").state).toBe("ok");
    s.release();
  });

  test("tells the download's progress as it comes, and the running step has the latest", async () => {
    // The tarball in three chunks, 600 ms apart; the status asked mid-way.
    let s!: Setup;
    let mid: any;
    const chunks = [TARBALL.slice(0, 6), TARBALL.slice(6, 12), TARBALL.slice(12)];
    const fetch_ = async () =>
      new Response(
        new ReadableStream({
          async pull(c) {
            const chunk = chunks.shift();
            if (!chunk) return c.close();
            clock += 600;
            if (chunks.length === 1) mid = await s.status();
            c.enqueue(chunk);
          },
        }),
      );
    s = new Setup(deps({ fetch: fetch_ as unknown as typeof fetch }));
    const events: SetupEvent[] = [];
    s.on((e) => events.push(e));
    const got = await s.run("distro", { confirmed: true });
    expect(step(got, "distro").state).toBe("ok");
    const progress = events.filter((e) => e.progress).map((e) => e.progress!.frac);
    expect(progress).toEqual([6 / TARBALL.length, 12 / TARBALL.length, 1]);
    expect(step(mid, "distro")).toMatchObject({ state: "running", progress: { frac: 6 / TARBALL.length } });
    expect(events.filter((e) => e.line?.startsWith("downloading"))).toHaveLength(1);
  });

  test("lets go of the download when it's cancelled, and only that", async () => {
    let started!: () => void;
    const fetching = new Promise<void>((r) => (started = r));
    const fetch_ = async (_: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(TARBALL.slice(0, 4));
            init.signal!.addEventListener("abort", () => c.error(new Error("aborted")));
            started();
          },
        }),
      );
    const s = new Setup(deps({ fetch: fetch_ as unknown as typeof fetch }));
    expect(s.cancel()).toBe(false);
    const done = s.run("distro", { confirmed: true });
    await fetching;
    expect(s.cancel()).toBe(true);
    const got = await done;
    expect(step(got, "distro")).toMatchObject({ state: "failed", detail: "the download was cancelled" });
    expect(existsSync(join(dir, "wsl", "nixos-wsl-2605.7.2-nixos.wsl.part"))).toBe(false);
    expect(w.distros.size).toBe(0);
    // Another step's can't be.
    const update = s.run("update");
    expect(s.cancel()).toBe(false);
    await update;
  });

  test("throws away a download whose hash is wrong", async () => {
    const s = new Setup(deps({ fetch: (async () => new Response("something else")) as unknown as typeof fetch }));
    const got = await s.run("distro", { confirmed: true });
    expect(step(got, "distro")).toMatchObject({ state: "failed" });
    expect(step(got, "distro").detail).toContain("sha256");
    expect(existsSync(join(dir, "wsl", "nixos-wsl-2605.7.2-nixos.wsl.part"))).toBe(false);
    expect(w.distros.size).toBe(0);
  });

  test("never starts the distro to check it", async () => {
    w.distros.set("fleet", { running: false, version: 2 });
    await new Setup(deps()).status();
    expect(w.calls.filter((c) => c.startsWith("wsl.exe -d"))).toEqual([]);
  });

  test("turns on nested virtualization when there's no /dev/kvm, keeping .wslconfig's settings", async () => {
    w.distros.set("fleet", { running: true, version: 2 });
    w.kvm = false;
    writeFileSync(join(dir, ".wslconfig"), "[wsl2]\r\nmemory=16GB\r\n");
    const s = new Setup(deps());
    expect(step(await s.status(), "kvm").action).toEqual({ id: "fix", label: "turn on nested virtualization", confirm: "wsl restarts" });
    // It still has none after: this PC can't.
    const got = await s.run("kvm", { confirmed: true });
    expect(readFileSync(join(dir, ".wslconfig"), "utf8")).toBe("[wsl2]\r\nmemory=16GB\r\nnestedVirtualization=true\r\n");
    expect(w.calls).toContain("wsl.exe --shutdown");
    expect(step(got, "kvm")).toMatchObject({ state: "failed", detail: "no /dev/kvm with nested virtualization on" });
  });

  test("puts an account that's only on this machine on the relay, with a yes, before the config", async () => {
    w.distros.set("fleet", { running: true, version: 2 });
    let online = false;
    const logged: string[] = [];
    const publish = { host: "corkboard.fyi", online: () => online, run: async (log: (l: string) => void) => (log("putting it there"), (online = true), "restarting") };
    const s = new Setup(deps({ publish }));
    let got = await s.status();
    expect(step(got, "config")).toMatchObject({
      state: "todo",
      detail: "the account is only on this machine",
      action: { id: "publish", label: "put it on corkboard.fyi", confirm: "corkboard restarts" },
    });
    s.on((e) => e.line && logged.push(e.line));
    got = await s.run("config", { action: "publish" });
    expect(step(got, "config")).toMatchObject({ state: "failed", detail: "that needs a yes first" });
    expect(online).toBe(false);
    await s.run("config", { action: "publish", confirmed: true });
    expect(logged).toContain("putting it there");
    expect(online).toBe(true);
    got = await s.status();
    expect(step(got, "config")).toMatchObject({ state: "todo", detail: "not written" });
    expect(step(got, "config").action.id).toBe("fix");
  });

  test("goes from a new distro to joined, one step at a time, and holds it up after", async () => {
    w.distros.set("fleet", { running: false, version: 2 });
    const s = new Setup(deps());
    const events: SetupEvent[] = [];
    s.on((e) => events.push(e));

    // Started, then checked.
    let got = await s.run("kvm", { action: "start" });
    expect(step(got, "kvm").state).toBe("ok");
    const config = step(got, "config");
    expect(config).toMatchObject({ state: "todo", detail: "not written" });
    // 16 GiB in the distro: 6 GiB slots, two of them.
    expect(config.action.pick).toMatchObject({ memory: 6144, slots: 2 });

    got = await s.run("config", { memory: 4096, slots: 3 });
    expect(w.files.get(`${FLAKE_DIR}/flake.nix`)).toBe(hostFlake({ version: "0.1.0-rc10", environment: ENV, slots: 3, memory: 4096, system: "x86_64-linux", ...ACCOUNT }));
    expect(step(got, "config")).toMatchObject({ state: "ok", detail: "3 × 4 GiB" });

    // A switch with a failed unit fails, with that unit's journal, which
    // stays under the step.
    w.rebuild = 4;
    w.failed = ["corkboard-fleetd.service"];
    events.length = 0;
    got = await s.run("apply");
    expect(step(got, "apply")).toMatchObject({ state: "failed", detail: "corkboard-fleetd.service failed" });
    expect(events.filter((e) => e.line).map((e) => e.line)).toContain("fleetd: no manifest");
    expect(step(got, "apply").log).toContain("fleetd: no manifest");
    expect(w.calls.some((c) => c.includes("journalctl -u 'corkboard-fleetd.service'"))).toBe(true);
    // 4 with none failed (the owner's user units, without a session bus): passed, with a warning.
    w.failed = [];
    got = await s.run("apply");
    expect(step(got, "apply").state).toBe("ok");
    expect(events.filter((e) => e.line).map((e) => e.line)).toContain("warning: the switch exited 4 with no unit failed");
    expect(events.at(-1)).toEqual({ type: "fleet_setup", step: "apply", state: "ok" });

    got = await s.run("device");
    expect(signed).toEqual([`DEVID BOXKEY fleet on ${ENV}`]);
    expect(JSON.parse(w.files.get(DEVICE_FILE)!)).toEqual({ cert: { body: { device: "DEVID", box: "BOXKEY" } } });

    // Out of reach: mirrored networking, after a yes.
    const wslconfig = () => (existsSync(join(dir, ".wslconfig")) ? readFileSync(join(dir, ".wslconfig"), "utf8") : "");
    w.reach = () => (iniGet(wslconfig(), "wsl2", "networkingMode") === "mirrored" ? "200" : "000");
    got = await s.status();
    expect(step(got, "network").action).toMatchObject({ label: "use mirrored networking", confirm: "wsl restarts" });
    got = await s.run("network", { confirmed: true });
    expect(iniGet(readFileSync(join(dir, ".wslconfig"), "utf8"), "wsl2", "networkingMode")).toBe("mirrored");
    expect(step(got, "network").state).toBe("ok");

    // Joined, after a yes: fleetd checks in only then.
    seen = new Date(clock - 5_000).toISOString();
    const join_ = step(got, "join");
    expect(join_.action).toEqual({ id: "fix", label: "join with 3 agents, 13.5 GiB", confirm: "run 3 agents with 4 GiB each on this pc" });
    expect(() => s.run("join")).not.toThrow();
    await Bun.sleep(5);
    expect(w.files.has(JOINED_MARKER)).toBe(false);
    got = await s.run("join", { confirmed: true });
    expect(JSON.parse(w.files.get(JOINED_MARKER)!)).toEqual({ v: 1, slots: 3, memory: 4096, at: "2026-12-01T12:00:00.000Z" });

    // fleetd started, and the Worker hears from it.
    expect(step(got, "fleetd")).toMatchObject({ state: "todo", detail: "fleetd isn't running" });
    got = await s.run("fleetd");
    expect(w.fleetd).toBe(true);
    expect(step(got, "fleetd").state).toBe("ok");
    expect(got.complete).toBe(true);
    expect(got.health).toEqual({ running: true, fleetd: true, seen, reachable: true });

    // Held up since the distro was there, and again when it ends.
    expect(held.map((h) => h.cmd.join(" "))).toEqual(["wsl.exe -d fleet -u root --exec /run/current-system/sw/bin/cat"]);
    clock += 120_000;
    held[0].exit();
    await Bun.sleep(5_100);
    expect(held.length).toBe(2);

    // Paused: let go. Always on: vmIdleTimeout, off again without it.
    got = await s.set({ paused: true });
    expect(got.paused).toBe(true);
    expect(held[1].killed).toBe(true);
    await s.set({ alwaysOn: true });
    expect(iniGet(readFileSync(join(dir, ".wslconfig"), "utf8"), "wsl2", "vmIdleTimeout")).toBe("-1");
    await s.set({ alwaysOn: false, paused: false });
    expect(iniGet(readFileSync(join(dir, ".wslconfig"), "utf8"), "wsl2", "vmIdleTimeout")).toBeUndefined();
    expect(held.length).toBe(3);
    s.release();

    // Stopped, the steps inside it stand on when they last passed.
    for (const d of w.distros.values()) d.running = false;
    const calls = w.calls.length;
    got = await new Setup(deps()).status();
    expect(got.complete).toBe(true);
    expect(got.health).toMatchObject({ running: false });
    expect(w.calls.slice(calls).filter((c) => c.startsWith("wsl.exe -d"))).toEqual([]);
  }, 15_000);

  test("says what of the config and the switch doesn't match", async () => {
    w.distros.set("fleet", { running: true, version: 2 });
    const s = new Setup(deps());
    await s.run("config");
    w.files.set(`${FLAKE_DIR}/flake.nix`, "{ edited }");
    expect(step(await s.status(), "config")).toMatchObject({ state: "todo", detail: `${FLAKE_DIR}/flake.nix isn't the one written`, action: { label: "write config" } });
    await s.run("config");
    await s.run("apply");
    w.hostname = "nixos";
    expect(step(await s.status(), "apply")).toMatchObject({ state: "todo", detail: `the hostname is nixos, not ${ENV}`, action: { label: "apply config" } });
    w.hostname = ENV;
    w.groups = "nixos wheel";
    expect(step(await s.status(), "apply").detail).toBe("nixos isn't in the kvm group");
  });

  test("waits on fleetd running and not heard from, checking again in 30 s", async () => {
    const s = new Setup(deps());
    await joined(s);
    w.fleetd = true;
    let got = step(await s.status(), "fleetd");
    expect(got).toMatchObject({ state: "todo", detail: "fleetd is running, not checked in yet", retry: 30 });
    expect(got.action).toBeUndefined();
    // Since this PC was enrolled, and before it: an earlier install's.
    seen = new Date(clock - 7 * 3_600_000).toISOString();
    expect(step(await s.status(), "fleetd").detail).toBe("fleetd is running, not checked in yet; omni-desktop was last heard from 7h ago, an earlier install");
    clock += 20 * 60_000;
    seen = new Date(clock - 600_000).toISOString();
    expect(step(await s.status(), "fleetd").detail).toBe("fleetd is running, not checked in yet; last checked in 10m ago");
    seen = new Date(clock - 5_000).toISOString();
    got = step(await s.status(), "fleetd");
    expect(got.state).toBe("ok");
    expect(got.retry).toBeUndefined();
    s.release();
  });

  test("writes the config again for a new version of the app", async () => {
    w.distros.set("fleet", { running: true, version: 2 });
    const s = new Setup(deps());
    await s.run("config");
    expect(step(await s.status(), "config").state).toBe("ok");
    const got = await new Setup(deps({ version: () => "0.1.0" })).status();
    expect(step(got, "config")).toMatchObject({ state: "todo", detail: "written for 0.1.0-rc10" });
  });

  test("runs one step at a time, and only known ones", async () => {
    const s = new Setup(deps());
    expect(() => s.run("nope")).toThrow("no setup step nope");
    const first = s.run("update");
    expect(() => s.run("distro")).toThrow("setup is busy with wsl is up to date");
    await first;
  });
});
