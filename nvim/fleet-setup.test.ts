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

const render = (status: unknown, logs?: unknown, asking?: unknown, progress?: unknown, chosen?: unknown) =>
  box.lua(
    `local s = require("corkboard.fleet_setup")
    local v = s.view(input.status, input.logs, input.asking, input.progress, input.chosen)
    return { view = v or vim.NIL, lines = vim.tbl_map(function(l) return { l.text, l.id or vim.NIL } end, s.lines(v)) }`,
    { status, logs, asking, progress, chosen },
  );
const texts = (got: { lines: string[][] }) => got.lines.map((l) => l[0]);
const running = (id: string) => STATUS.steps.map((s) => (s.id === id ? { ...s, state: "running", detail: undefined } : s));

// The config step as the bridge has it: 12 GiB wsl may use of the PC's 32.
const PICK = {
  choices: [
    { memory: 4096, most: 2 },
    { memory: 6144, most: 1 },
  ],
  memory: 4096,
  slots: 2,
  limit: 12288,
  total: 32768,
  reserve: 2048,
  overhead: 512,
};
const CONFIG = {
  ...STATUS,
  steps: [
    { id: "distro", title: "fleet distro", state: "ok" },
    { id: "config", title: "fleet config", state: "todo", detail: "not written", action: { id: "fix", label: "write config", pick: PICK } },
  ],
};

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

  test("asks on the step itself before one that wants a yes", () => {
    const got = render(STATUS, {}, { step: "distro", question: "download nixos-wsl 2605.7.2, 551 MiB" });
    expect(got.lines[3]).toEqual(["  ? fleet distro           download nixos-wsl 2605.7.2, 551 MiB?  [ yes ] [ no ]", "setup:distro"]);
    expect(got.view.steps[2]).toMatchObject({ mark: "?", asking: "download nixos-wsl 2605.7.2, 551 MiB" });
    expect(got.view.steps[2].button).toBeUndefined();
    expect(got.lines.at(-2)).toEqual(["  · kvm in fleet", "setup:kvm"]);
  });

  test("shows a running step's progress as a bar, and the download's cancel for its button", () => {
    const got = render({ ...STATUS, steps: running("distro") }, {}, undefined, { distro: { label: "212 of 551 MiB · 8.4 MB/s · 0:43 left", frac: 0.385 } });
    expect(texts(got)).toContain("  ◐ fleet distro           [████░░░░░░] 212 of 551 MiB · 8.4 MB/s · 0:43 left  [ cancel ]");
    expect(got.view.steps[2]).toMatchObject({ button: "cancel", progress: { bar: "████░░░░░░" } });
  });

  test("shows a phase without a bar when it can't tell how far, and no button while running", () => {
    const steps = STATUS.steps.map((s) => (s.id === "kvm" ? { ...s, state: "running", action: { id: "fix", label: "turn on" } } : s));
    const got = render({ ...STATUS, steps }, {}, undefined, { kvm: { label: "activating" } });
    expect(texts(got)).toContain("  ◐ kvm in fleet           activating");
    // The bridge's own, when no event has come yet.
    const own = render({ ...STATUS, steps: steps.map((s) => (s.id === "kvm" ? { ...s, progress: { label: "building 2 of 5", frac: 0.4 } } : s)) });
    expect(texts(own)).toContain("  ◐ kvm in fleet           [████░░░░░░] building 2 of 5");
  });

  test("shows a running step's output as it comes, its last lines", () => {
    const log = Array.from({ length: 12 }, (_, i) => `downloading ${i * 5}%`);
    const got = texts(render({ ...STATUS, steps: running("distro") }, { distro: log }));
    expect(got).toContain("  ◐ fleet distro           running  [ cancel ]");
    expect(got.filter((t: string) => t.startsWith("      downloading"))).toEqual(log.slice(4).map((l) => `      ${l}`));
  });

  test("keeps a failed step's last lines under it, all the bridge kept", () => {
    const log = Array.from({ length: 12 }, (_, i) => `building ${i}`);
    const steps = STATUS.steps.map((s) => (s.id === "distro" ? { ...s, state: "failed", detail: "a unit failed", log } : s));
    expect(texts(render({ ...STATUS, steps })).filter((t: string) => t.startsWith("      building"))).toEqual(log.map((l) => `      ${l}`));
  });

  test("sizes the config in a form under its step, the bridge's pick first", () => {
    const got = render(CONFIG);
    expect(got.lines.slice(2)).toEqual([
      ["  ○ fleet config           not written", "setup:config"],
      ["      memory per agent  [4.0 GiB]  6.0 GiB", "setup:form:mem"],
      ["      agents             1  [2]", "setup:form:slots"],
      ["      uses 11.0 GiB of 12.0 GiB wsl may use · your pc keeps 20.0 GiB", null],
      ["      [ write config ]", "setup:form:write"],
      ["", null],
    ]);
  });

  test("holds the agents to what fits the memory chosen", () => {
    const got = render(CONFIG, {}, undefined, {}, { memory: 6144, slots: 2 });
    expect(got.view.steps[1].form).toMatchObject({ memory: 6144, slots: 1 });
    expect(texts(got)).toContain("      uses 8.5 GiB of 12.0 GiB wsl may use · your pc keeps 20.0 GiB");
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

// The Fleet view's side (corkboard.fleet), on Windows as far as it asks,
// with a stand-in bridge: each op answered from input.answers, what it was
// asked kept, and the timers it set.
const drive = (answers: Record<string, unknown[]>, run: string) =>
  box.lua(
    `local has = vim.fn.has
    vim.fn.has = function(f) if f == "win32" then return 1 end return has(f) end
    local asked, waits = {}, {}
    package.loaded["corkboard.cards.cloud"] = {
      enabled = function() return true end,
      call_async = function(op, cb, ...)
        table.insert(asked, { op, ... })
        local a = table.remove(input.answers[op] or {}, 1) or {}
        cb(a.err, a.result)
      end,
    }
    vim.defer_fn = function(_, ms) table.insert(waits, ms) end
    local f = require("corkboard.fleet")
    local seen = {}
    local function see() table.insert(seen, f.state().setup or vim.NIL) end
    assert(loadstring(input.run))()(f, see)
    return { asked = asked, waits = waits, seen = seen }`,
    { answers, run },
  );

describe("the Fleet view's checklist", () => {
  test("asks on the step, and runs it with the yes", () => {
    const got = drive(
      { fleet_setup_status: [{ result: STATUS }] },
      `return function(f, see) f.load_setup() f.setup_act("distro") see() f.setup_answer(true) see() end`,
    );
    expect(got.seen[0].steps[2]).toMatchObject({ mark: "?", asking: "download nixos-wsl 2605.7.2, 551 MiB" });
    expect(got.seen[1].steps[2]).toMatchObject({ state: "running", button: "cancel" });
    expect(got.asked.at(-1)).toEqual(["fleet_setup_run", "distro", { action: "fix", confirmed: true }]);
  });

  test("shows the download's progress as it comes, cancels it, and checks again at its end", () => {
    const got = drive(
      { fleet_setup_status: [{ result: STATUS }, { result: STATUS }] },
      `return function(f, see)
        f.load_setup() f.setup_act("distro") f.setup_answer(true)
        f.cloud_event({ type = "fleet_setup", step = "distro", progress = { label = "1 of 2 MiB", frac = 0.5 } })
        see()
        f.setup_act("distro")
        f.cloud_event({ type = "fleet_setup", step = "distro", state = "failed", detail = "the download was cancelled" })
        see()
      end`,
    );
    expect(got.seen[0].steps[2].progress).toEqual({ label: "1 of 2 MiB", bar: "█████░░░░░" });
    expect(got.asked.map((a: unknown[]) => a[0])).toEqual(["fleet_setup_status", "fleet_setup_run", "fleet_setup_cancel", "fleet_setup_status"]);
    expect(got.seen[1].steps[2].progress).toBeUndefined();
  });

  test("writes the config with the sizes chosen in its form", () => {
    const got = drive(
      { fleet_setup_status: [{ result: CONFIG }] },
      `return function(f, see)
        f.load_setup()
        f.setup_act("form:mem") see()
        f.setup_act("form:mem:4096") f.setup_act("form:slots") see()
        f.setup_act("form:slots:2") f.setup_act("form:write")
      end`,
    );
    expect(got.seen[0].steps[1].form).toMatchObject({ memory: 6144, slots: 1 });
    expect(got.seen[1].steps[1].form).toMatchObject({ memory: 4096, slots: 2 });
    expect(got.asked.at(-1)).toEqual(["fleet_setup_run", "config", { action: "fix", memory: 4096, slots: 2 }]);
  });

  test("checks a waiting step again when it says, a timer at a time", () => {
    const steps = [{ id: "fleetd", title: "fleetd checked in", state: "todo", detail: "fleetd is running, not checked in yet", retry: 30 }];
    const got = drive(
      { fleet_setup_status: [{ result: { ...STATUS, steps } }, { result: { ...STATUS, steps } }] },
      `return function(f) f.load_setup() f.load_setup() end`,
    );
    expect(got.waits).toEqual([30000]);
  });
});
