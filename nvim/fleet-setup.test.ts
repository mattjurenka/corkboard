// The Fleet tab's checklist for fleet on a Windows PC (corkboard.fleet_setup):
// what the bridge's fleet_setup_status says, laid out for the page and the
// buffer, in a real Neovim.
import { afterAll, describe, expect, test } from "bun:test";
import { sandbox } from "./testing";

const box = sandbox({ repo: false });
afterAll(() => box.cleanup());

const STATUS = {
  platform: "win32",
  environment: "omni-desktop",
  complete: false,
  steps: [
    { id: "windows", title: "windows supports wsl 2", state: "ok" },
    { id: "update", title: "wsl is up to date", state: "ok", detail: "2.3.26" },
    { id: "distro", title: "fleet distro", state: "todo", detail: "not installed", action: { id: "fix", label: "install fleet", confirm: "download nixos-wsl 2605.7.2, 551 MiB" } },
    { id: "kvm", title: "kvm in fleet", state: "blocked" },
  ],
};

const render = (status: unknown, logs?: unknown, asking?: unknown) =>
  box.lua(
    `local s = require("corkboard.fleet_setup")
    local v = s.view(input.status, input.logs, input.asking)
    return { view = v or vim.NIL, lines = vim.tbl_map(function(l) return { l.text, l.id or vim.NIL } end, s.lines(v)) }`,
    { status, logs, asking },
  );

describe("the checklist", () => {
  test("is a row a step, with its mark, what it says and its button", () => {
    const got = render(STATUS);
    expect(got.lines).toEqual([
      ["FLEET ON THIS PC", null],
      ["  ✓ windows supports wsl 2", "setup:windows"],
      ["  ✓ wsl is up to date      2.3.26", "setup:update"],
      ["  ○ fleet distro           not installed  [ install fleet ]", "setup:distro"],
      ["  · kvm in fleet", "setup:kvm"],
      ["", null],
    ]);
    expect(got.view.steps[2]).toMatchObject({ id: "setup:distro", step: "distro", state: "todo", button: "install fleet" });
  });

  test("asks before a step that wants a yes", () => {
    const got = render(STATUS, {}, { step: "distro", question: "download nixos-wsl 2605.7.2, 551 MiB" });
    expect(got.lines.at(-2)).toEqual(["  download nixos-wsl 2605.7.2, 551 MiB?  y yes · n no", null]);
  });

  test("shows a running step's output as it comes, its last lines", () => {
    const steps = STATUS.steps.map((s) => (s.id === "distro" ? { ...s, state: "running", action: undefined, detail: undefined } : s));
    const log = Array.from({ length: 12 }, (_, i) => `downloading ${i * 5}%`);
    const got = render({ ...STATUS, steps }, { distro: log });
    const texts = got.lines.map((l: string[]) => l[0]);
    expect(texts).toContain("  ◐ fleet distro           running");
    expect(texts.filter((t: string) => t.startsWith("      downloading"))).toEqual(log.slice(4).map((l) => `      ${l}`));
  });

  test("keeps a failed step's last lines under it, all the bridge kept", () => {
    const log = Array.from({ length: 12 }, (_, i) => `building ${i}`);
    const steps = STATUS.steps.map((s) => (s.id === "distro" ? { ...s, state: "failed", detail: "a unit failed", log } : s));
    const texts = render({ ...STATUS, steps }).lines.map((l: string[]) => l[0]);
    expect(texts.filter((t: string) => t.startsWith("      building"))).toEqual(log.map((l) => `      ${l}`));
  });

  test("once done, is a line of health and the toggles", () => {
    const got = render({ ...STATUS, complete: true, paused: false, alwaysOn: true, health: { running: true, fleetd: true, seen: null, reachable: true } });
    expect(got.lines).toEqual([
      ["THIS PC  · fleet running · fleetd active · not checked in · reachable", null],
      ["  [ pause ]", "setup:pause"],
      ["  [ stop when closed ]", "setup:always"],
      ["", null],
    ]);
    expect(got.view.healthy).toBe(true);
  });

  test("is nothing off Windows", () => {
    expect(render({ platform: "linux", steps: [], complete: false })).toEqual({ view: null, lines: [] });
  });

  test("goes in the fleet view's state", () => {
    const got = box.lua(`local f = require("corkboard.fleet") return f.state().setup == nil`);
    expect(got).toBe(true);
  });
});
