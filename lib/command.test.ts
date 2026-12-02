// command.ts against a pretend Windows: which file is found, and what's
// spawned for an .exe, an npm shim and any other .cmd.

import { describe, expect, test } from "bun:test";
import { type Host, command, env, which } from "./command";

const windows = (files: Record<string, string>): Host => ({
  platform: "win32",
  home: "C:\\Users\\m",
  exists: (p) => Object.hasOwn(files, p.toLowerCase()),
  read: (p) => {
    if (!Object.hasOwn(files, p.toLowerCase())) throw new Error("ENOENT");
    return files[p.toLowerCase()];
  },
});

// npm's cmd-shim for a script, as it writes it.
const SCRIPT_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*
`;

const EXE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;

const NPM = "C:\\Users\\m\\AppData\\Roaming\\npm";
const PATH = `C:\\Windows\\system32;${NPM}`;

describe("command on Windows", () => {
  test("Path, as process.env has it, is the PATH", () => {
    const host = windows({ [`${NPM}\\claude.cmd`.toLowerCase()]: SCRIPT_SHIM });
    expect(which("claude", { Path: PATH }, host)).toBe(`${NPM}\\claude.cmd`);
  });

  test("the native claude.exe in ~\\.local\\bin before npm's claude.cmd", () => {
    const host = windows({ [`${NPM}\\claude.cmd`.toLowerCase()]: SCRIPT_SHIM, "c:\\users\\m\\.local\\bin\\claude.exe": "" });
    expect(command("claude", ["-p"], { Path: PATH }, host)).toEqual({ file: "C:\\Users\\m\\.local\\bin\\claude.exe", args: ["-p"] });
  });

  test("an npm shim for a script runs node on it, the node beside it if there is one", () => {
    const files = { [`${NPM}\\claude.cmd`.toLowerCase()]: SCRIPT_SHIM };
    const cli = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    expect(command("claude", ["-p", '{"a": "b c"}'], { Path: PATH }, windows(files))).toEqual({ file: "node", args: [cli, "-p", '{"a": "b c"}'] });
    const beside = windows({ ...files, [`${NPM}\\node.exe`.toLowerCase()]: "" });
    expect(command("claude", [], { Path: PATH }, beside).file).toBe(`${NPM}\\node.exe`);
  });

  test("an npm shim for an .exe runs it", () => {
    const host = windows({ [`${NPM}\\claude.cmd`.toLowerCase()]: EXE_SHIM });
    expect(command("claude", ["-p"], { Path: PATH }, host)).toEqual({ file: `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`, args: ["-p"] });
  });

  test("any other .cmd through cmd.exe, its arguments escaped", () => {
    const host = windows({ [`${NPM}\\claude.cmd`.toLowerCase()]: "@echo off\r\nsomething %*\r\n" });
    const got = command("claude", ["a b", 'say "hi" & exit'], { Path: PATH, ComSpec: "C:\\Windows\\system32\\cmd.exe" }, host);
    expect(got.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(got.verbatim).toBe(true);
    expect(got.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    // No & that cmd would act on, at either parse: each is ^^^&.
    expect(got.args[3].replace(/\^./g, "")).not.toContain("&");
    expect(got.args[3]).toContain("^^^&");
  });

  test("nowhere, an error", () => {
    expect(() => command("claude", [], { Path: PATH }, windows({}))).toThrow("not found");
  });

  test("env() leaves one PATH", () => {
    const got = env({ Path: "old", PATHEXT: ".EXE", other: "x" }, "new", "win32");
    expect(got).toEqual({ PATHEXT: ".EXE", other: "x", PATH: "new" });
  });
});

describe("command elsewhere", () => {
  test("the PATH's, then ~/.local/bin", () => {
    const host: Host = { platform: "linux", home: "/home/m", exists: (p) => p === "/home/m/.local/bin/claude", read: () => "" };
    expect(command("claude", ["-p"], { PATH: "/usr/bin" }, host)).toEqual({ file: "/home/m/.local/bin/claude", args: ["-p"] });
  });
});

describe("launch", () => {
  const files = { "c:\\npm\\claude": "#!/bin/sh", "c:\\npm\\claude.cmd": "@echo off\r\nclaude.cmd stuff" };

  test("a bare name is found as which does, never as npm's extensionless script", async () => {
    const { launch } = await import("./command");
    const got = launch(["claude", "-p"], { Path: "C:\\npm" }, windows(files));
    expect(got.file).not.toBe("claude");
    expect(got.file).not.toBe("C:\\npm\\claude");
    expect(which("claude", { Path: "C:\\npm" }, windows(files))).toBe("C:\\npm\\claude.cmd");
    expect(which("claude", { Path: "C:\\npm" }, windows({ ...files, "c:\\users\\m\\.local\\bin\\claude.exe": "" }))).toBe("C:\\Users\\m\\.local\\bin\\claude.exe");
  });

  test("a program that isn't found is left for spawn to fail on; a path to a .cmd is wrapped", async () => {
    const { launch } = await import("./command");
    expect(launch(["nope", "x"], { Path: "C:\\npm" }, windows(files))).toEqual({ file: "nope", args: ["x"] });
    const got = launch(["C:\\npm\\claude.cmd", "-p"], { Path: "C:\\npm" }, windows(files));
    expect(got.file.toLowerCase()).toContain("cmd");
  });
});
