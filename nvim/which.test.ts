// util.which: a program found as lib/command.ts's which does on Windows,
// whose npm install leaves an extensionless script beside claude.cmd.
import { afterAll, describe, expect, test } from "bun:test";
import { sandbox } from "./testing";

const box = sandbox();
afterAll(() => box.cleanup());

const which = (name: string, o: Record<string, unknown>) =>
  box.lua(`
    local files = {}
    for _, f in ipairs(input.files) do files[f:lower()] = true end
    local o = input.o
    o.exists = function(f) return files[f:lower()] == true end
    return require("corkboard.util").which(input.name, o) or vim.NIL`, { name, o, files: o.files });

describe("util.which", () => {
  const base = { win: true, path: "C:\\npm;C:\\bin", home: "C:\\Users\\m", pathext: ".COM;.EXE;.BAT;.CMD" };

  test("on Windows, not the bare name npm leaves, the .cmd beside it", () => {
    expect(which("claude", { ...base, files: ["C:\\npm\\claude", "C:\\npm\\claude.cmd"] })).toBe("C:\\npm\\claude.cmd");
    expect(which("claude", { ...base, files: ["C:\\npm\\claude"] })).toBeNull();
  });

  test("an .exe wins over a .cmd earlier on the PATH, and ~/.local/bin is looked in", () => {
    expect(which("claude", { ...base, files: ["C:\\npm\\claude.cmd", "C:\\bin\\claude.exe"] })).toBe("C:\\bin\\claude.exe");
    expect(which("claude", { ...base, files: ["C:\\Users\\m\\.local\\bin\\claude.exe"] })).toBe("C:\\Users\\m\\.local\\bin\\claude.exe");
  });

  test("elsewhere, the name as it is on the PATH", () => {
    expect(which("claude", { win: false, path: "/a:/b", home: "/h", files: ["/b/claude"] })).toBe("/b/claude");
  });
});
