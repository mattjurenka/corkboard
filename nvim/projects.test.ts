// Opening a project that isn't on this machine (corkboard.picker's
// open_project): the clone runs beside Neovim and its card says how far it
// is; and paths compared as the places they are, whichever slashes and case
// a Windows path was written with.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sandbox } from "./testing";

setDefaultTimeout(30_000);

const box = sandbox();
afterAll(() => box.cleanup());

describe("path_id and same_path", () => {
  const same = (a: string, b: string, win: boolean) => box.lua(`return require("corkboard.util").same_path(input.a, input.b, input.win)`, { a, b, win });

  test("on Windows, \\ and /, a trailing slash and case don't tell paths apart", () => {
    expect(same("C:\\Users\\matth", "C:/Users/matth", true)).toBe(true);
    expect(same("C:\\Users\\matth\\", "c:/users/MATTH", true)).toBe(true);
    expect(same("C:\\Users\\matth\\corkboard", "C:/Users/matth", true)).toBe(false);
    // What git reports for a clone, and what Neovim's cwd is.
    expect(same("C:\\Users\\matth\\corkboard", "C:/Users/matth/corkboard", true)).toBe(true);
  });

  test("elsewhere, case counts and a trailing slash doesn't", () => {
    expect(same("/home/a/", "/home/a", false)).toBe(true);
    expect(same("/home/A", "/home/a", false)).toBe(false);
  });
});

describe("clone_percent", () => {
  const pct = (text: string) => box.lua(`return require("corkboard.picker").clone_percent(input) or vim.NIL`, text);

  test("reads git's progress, receiving as most of it", () => {
    expect(pct("Cloning into 'x'...\n")).toBeNull();
    expect(pct("remote: Counting objects: 100% (5/5), done.\rReceiving objects:  50% (10/20)\r")).toBe(45);
    expect(pct("Receiving objects: 100% (20/20), done.\rResolving deltas:  50% (1/2)\r")).toBe(95);
    expect(pct("Resolving deltas: 100% (2/2), done.\n")).toBe(100);
  });
});

// Clones input.remote as the project input.name, and says what happened.
const OPEN = String.raw`
local picker = require("corkboard.picker")
local p = { key = input.key, name = input.name, remote = input.remote, root = "/elsewhere/" .. input.name }
local dest = vim.fs.joinpath(vim.fn.expand("~"), input.name)
local finished
local first = picker.open_project(p, function(r) finished = r end)
local out = { first = first, early = finished == nil, during = picker.cloning(input.key) ~= nil }
out.again = picker.open_project(p)
vim.wait(20000, function() return finished ~= nil end, 10)
out.finished = finished
out.after = picker.cloning(input.key) == nil
out.pinned = require("corkboard.util").pinned_board(dest) or vim.NIL
out.cwd = vim.fn.getcwd(-1, -1)
out.dest = dest
return out
`;

describe("open_project", () => {
  test("clones beside Neovim, answers at once, and pins the board once it's done", () => {
    const got = box.lua(OPEN, { key: "k1", name: "origin", remote: box.origin });
    expect(got.first).toEqual({ cloning: true });
    expect(got.early).toBe(true);
    expect(got.during).toBe(true);
    // A second Enter on the card starts nothing.
    expect(got.again).toEqual({ cloning: true });
    expect(got.finished).toMatchObject({ cloned: got.dest, path: got.dest });
    expect(got.after).toBe(true);
    expect(got.pinned).toBe("k1");
  });

  test("with no project open, ends in it: the window's directory is the clone", () => {
    const got = box.lua(OPEN, { key: "k2", name: "origin2", remote: box.origin }, { cwd: box.home });
    expect(got.finished).toMatchObject({ cloned: got.dest, opened: true });
    expect(got.cwd).toBe(got.dest);
  });

  test("says why a clone failed, on the card's result", () => {
    const got = box.lua(
      String.raw`
      local picker = require("corkboard.picker")
      local finished
      picker.open_project({ key = "k3", name = "gone", remote = input.remote }, function(r) finished = r end)
      vim.wait(20000, function() return finished ~= nil end, 10)
      return { finished = finished, after = picker.cloning("k3") == nil }`,
      { remote: box.dir + "/nothing.git" },
    );
    // git's own reason, not the "git clone exited 128" fallback.
    expect(got.finished.error).toMatch(/^cloning nothing failed: /);
    expect(got.finished.error).not.toMatch(/git clone exited/);
    expect(got.finished.error).toMatch(/does not exist|not found|does not appear/i);
    expect(got.after).toBe(true);
  });

  test("a project with no key isn't cloned, rather than erroring on a nil table key", () => {
    const got = box.lua(
      String.raw`
      local picker = require("corkboard.picker")
      local ok, r = pcall(picker.open_project, { name = "nokey", remote = input.remote }, function() end)
      return { ok = ok, r = r }`,
      { remote: box.origin },
    );
    expect(got.ok).toBe(true);
    expect(got.r.error).toMatch(/no board key/);
  });
});
