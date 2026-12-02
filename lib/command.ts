// A program by name, as it's run on Windows too. There spawn() finds only an
// .exe on its own, and runs a .cmd not at all without a shell, while npm's
// install of Claude Code is just claude.cmd and claude.ps1 (%APPDATA%\npm),
// and the native one is claude.exe in ~\.local\bin, which a GUI app's PATH
// may not have. So: an .exe or .com on the PATH or in ~\.local\bin first,
// then the rest of PATHEXT; an npm shim is read for what it runs (node and
// a script, or an .exe), and any other .cmd or .bat goes through cmd.exe,
// its arguments escaped as cmd and the C runtime read them.
//
// And an environment copied from process.env on Windows has Path, not
// PATH, so one with PATH set as well has both, and which the child sees is
// the block's order's choice: env() keeps the one.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

export type Command = { file: string; args: string[]; verbatim?: boolean };

export type Host = {
  platform: NodeJS.Platform;
  home: string;
  exists(path: string): boolean;
  read(path: string): string;
};

const HOST: Host = { platform: process.platform, home: homedir(), exists: existsSync, read: (p) => readFileSync(p, "utf8") };

// env's variable name (upper case), whatever its case on Windows.
export function variable(env: Record<string, string | undefined>, name: string, platform = process.platform): string | undefined {
  // keys: the environment's own, matched without case on Windows as it does
  return Object.entries(env).find(([k]) => (platform === "win32" ? k.toUpperCase() : k) === name)?.[1];
}

// env with path as its only PATH: on Windows, any Path or path dropped.
export function env(base: Record<string, string | undefined>, path: string, platform = process.platform): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  // keys: the environment's own, copied
  for (const [k, v] of Object.entries(base)) if (!(platform === "win32" ? k.toUpperCase() === "PATH" : k === "PATH")) out[k] = v;
  out.PATH = path;
  return out;
}

// name's file: on the PATH, else in ~/.local/bin; undefined if neither.
export function which(name: string, envs: Record<string, string | undefined>, host: Host = HOST): string | undefined {
  const win = host.platform === "win32";
  const p = win ? win32 : { join, delimiter: ":" };
  const dirs = [...(variable(envs, "PATH", host.platform) ?? "").split(p.delimiter), p.join(host.home, ".local", "bin")].filter(Boolean);
  if (!win) return dirs.map((d) => p.join(d, name)).find(host.exists);
  const exts = (variable(envs, "PATHEXT", host.platform) || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const [bin, rest] = [exts.filter((e) => /^\.(exe|com)$/i.test(e)), exts.filter((e) => !/^\.(exe|com)$/i.test(e))];
  for (const group of [bin, rest]) {
    for (const d of dirs) for (const e of group) if (host.exists(p.join(d, name + e.toLowerCase()))) return p.join(d, name + e.toLowerCase());
  }
}

// What to spawn for name with args, given the environment it'll run in.
// Throws, as spawn would, when there's no such program.
export function command(name: string, args: string[], envs: Record<string, string | undefined>, host: Host = HOST): Command {
  const file = which(name, envs, host);
  if (!file) throw new Error(`${name}: not found on the PATH or in ~/.local/bin`);
  return wrap(file, args, envs, host);
}

// What to spawn for a program already found at file (or any path): a .cmd
// or .bat on Windows through its shim's target or cmd.exe.
export function wrap(file: string, args: string[], envs: Record<string, string | undefined>, host: Host = HOST): Command {
  if (host.platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  const shim = npmShim(file, host);
  if (shim) return { file: shim[0], args: [...shim.slice(1), ...args] };
  return { file: variable(envs, "COMSPEC", host.platform) ?? "cmd.exe", args: ["/d", "/s", "/c", `"${[file, ...args].map((a, i) => (i ? cmdArg(a) : cmdEscape(a))).join(" ")}"`], verbatim: true };
}

// What an npm shim (cmd-shim's) runs: the target it names under %dp0%, an
// .exe on its own or a script with the node beside the shim, else the
// PATH's. Undefined for any other .cmd.
export function npmShim(file: string, host: Host = HOST): string[] | undefined {
  let text: string;
  try {
    text = host.read(file);
  } catch {
    return;
  }
  const dir = win32.dirname(file);
  const targets = [...text.matchAll(/"%dp0%\\([^"%]+)"/g)].map((m) => m[1]).filter((t) => !/^node(\.exe)?$/i.test(t));
  const target = targets.at(-1);
  if (!target) return;
  const path = win32.join(dir, target);
  if (/\.(exe|com)$/i.test(target)) return [path];
  if (!/\.[cm]?js$/i.test(target)) return;
  const node = win32.join(dir, "node.exe");
  return [host.exists(node) ? node : "node", path];
}

// cmd's metacharacters, each escaped with ^ (cross-spawn's set).
const META = /([()\][%!^"`<>&|;, *?])/g;
const cmdEscape = (s: string) => s.replace(META, "^$1");

// An argument as the C runtime splits a command line, quoted, then escaped
// twice for cmd: once for /c's line and once more for the batch file's,
// which sees its %* expanded and parses it again.
function cmdArg(a: string): string {
  const quoted = `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return cmdEscape(cmdEscape(quoted));
}

// argv as spawn takes it, its program found as command() does when it's a
// bare name, or wrapped when it's a path to a .cmd or .bat. Never a bare
// name left for the OS to look up: Windows would find only an .exe, or
// an extensionless script of npm's. Not found: argv as it is, for the
// spawn to fail with its own error.
export function launch(argv: string[], envs: Record<string, string | undefined>, host: Host = HOST): Command {
  const [exe, ...args] = argv;
  if (!/[\\/]/.test(exe)) {
    try {
      return command(exe, args, envs, host);
    } catch {
      return { file: exe, args };
    }
  }
  return wrap(exe, args, envs, host);
}
