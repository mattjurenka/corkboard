// The Settings tab's two pages (corkboard.settings, corkboard.brains) in one
// window, and the session pick (corkboard.session) as the page is sent it.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sandbox } from "./testing";

setDefaultTimeout(20_000);

const box = sandbox();
afterAll(() => box.cleanup());
box.stub("claude", "exec cat");

// No bridge: what the pages would load fails as it does signed out.
const OFFLINE = `require("corkboard.cards.cloud").call_async = function(_, cb) cb("offline") end\n`;

describe("the Settings tab", () => {
  test("the brains and the settings swap in its one window, and what the brains opened beside them closes", () => {
    const got = box.lua(`${OFFLINE}
      local settings = require("corkboard.settings")
      local shown = {}
      local function note()
        table.insert(shown, { tabs = #vim.api.nvim_list_tabpages(), wins = #vim.api.nvim_tabpage_list_wins(0), name = vim.api.nvim_buf_get_name(0) })
      end
      local tabs = #vim.api.nvim_list_tabpages()
      settings.open("brains")
      note()
      local win = vim.api.nvim_get_current_win()
      -- As a brain's memory is, beside the brains.
      vim.cmd("botright vsplit")
      local memory = vim.api.nvim_create_buf(false, true)
      vim.api.nvim_buf_set_name(memory, "agent://brains/work")
      vim.api.nvim_win_set_buf(0, memory)
      settings.open()
      note()
      local same = vim.api.nvim_get_current_win() == win
      require("corkboard.brains").show()
      note()
      vim.cmd("tabfirst")
      settings.open()
      note()
      return { before = tabs, shown = shown, same = same and vim.api.nvim_get_current_win() == win }`);
    const tabs = got.before + 1;
    expect(got.shown).toEqual([
      { tabs, wins: 1, name: "agent://brains" },
      { tabs, wins: 1, name: "agent://settings" },
      { tabs, wins: 1, name: "agent://brains" },
      { tabs, wins: 1, name: "agent://settings" },
    ]);
    expect(got.same).toBe(true);
  });

  test("<Tab> on either goes to the other; brains isn't a pinned tab", () => {
    const got = box.lua(`${OFFLINE}
      require("corkboard.settings").open()
      local names = {}
      for _ = 1, 2 do
        vim.api.nvim_feedkeys(vim.keycode("<Tab>"), "x", false)
        table.insert(names, vim.api.nvim_buf_get_name(0))
      end
      return { names = names, index = require("corkboard.pinned").index("corkboard_brains") or vim.NIL }`);
    expect(got).toEqual({ names: ["agent://brains", "agent://settings"], index: null });
  });

  test("devices by name and id, the stale said; D revokes another's after a yes, not this machine's", () => {
    const got = box.lua(`
      local calls = {}
      local list = { url = "https://relay.test/n/h", leader = vim.NIL, forge = false, devices = {
        { device = "d1aaaaaaaaaa", name = "desktop", seen = 0, me = true, connected = true, leader = false, stale = false },
        { device = "d2bbbbbbbbbb", name = "desktop", seen = 0, me = false, connected = false, leader = false, stale = true },
      } }
      require("corkboard.cards.cloud").call_async = function(op, cb, ...)
        table.insert(calls, { op, ... })
        if op == "nodes_list" then return cb(nil, list) end
        if op == "pair_status" then return cb(nil, { account = true, passphrase = false }) end
        if op == "device_revoke" then return cb(nil, vim.NIL) end
        cb("offline")
      end
      local answers = {}
      vim.ui.select = function(items, opts, on_choice) table.insert(answers, opts.prompt); on_choice(items[1]) end
      local settings = require("corkboard.settings")
      settings.open()
      vim.wait(200, function() return #vim.tbl_filter(function(l) return l:find("d2bbbbbb") end, vim.api.nvim_buf_get_lines(0, 0, -1, false)) > 0 end)
      local lines = vim.tbl_filter(function(l) return l:find("desktop") end, vim.api.nvim_buf_get_lines(0, 0, -1, false))
      calls = {}
      settings.revoke("devices.d1aaaaaaaaaa")
      settings.revoke("devices.d2bbbbbbbbbb")
      vim.wait(200, function() return #calls >= 3 end)
      return { lines = lines, answers = answers, calls = calls }`);
    expect(got.lines).toEqual([
      "  desktop (this machine)                 d1aaaaaa  connected",
      "  desktop                                d2bbbbbb  stale, away",
    ]);
    expect(got.answers).toEqual(["Revoke desktop (d2bbbbbb) for good? "]);
    expect(got.calls).toEqual([["pair_status"], ["device_revoke", "d2bbbbbbbbbb", null], ["nodes_list"]]);
  });
});

describe("the session pick", () => {
  const PICK = `${OFFLINE}
    local corkboard = require("corkboard")
    local sent, started = {}, {}
    corkboard.attached = function() return true end
    corkboard.notify = function(method, pick) if method == "corkboard.session" then table.insert(sent, pick) end end
    require("corkboard.brains").live = function() return { { name = "work" }, { name = "home" } } end
    require("corkboard.board").set = function(id, fields) table.insert(started, { "set", id, fields.agent }) end
    require("corkboard.agents").start = function(id, opts) table.insert(started, { "start", id, opts.brain or vim.NIL }) end
    local session = require("corkboard.session")
    local last = vim.fs.joinpath(vim.fn.stdpath("state"), "corkboard", "picked.json")
  `;

  test("the page is sent the columns, each leaf by an id; the one it chooses runs, and the next pick opens on it", () => {
    const got = box.lua(`${PICK}
      session.open_card("TASK-1")
      local first = sent[1]
      local leaf = first.items[2].items[1].items[1]
      session.run(leaf.id)
      -- Once: the pick is over.
      session.run(leaf.id)
      vim.wait(200, function() return #started == 2 end)
      session.open_card("TASK-1")
      return { first = first, leaf = leaf, started = started, again = sent[2].last, floats = #vim.tbl_filter(function(w) return vim.api.nvim_win_get_config(w).relative ~= "" end, vim.api.nvim_list_wins()) }`);
    expect(got.first.title).toBe("TASK-1");
    expect(got.first.last).toBeUndefined();
    expect(got.first.items.map((it: any) => it.text)).toEqual(["work", "home", "no brain"]);
    const agent = got.first.items[1].items[0];
    expect(got.leaf).toMatchObject({ text: "here", id: expect.any(Number) });
    expect(got.started).toEqual([
      ["set", "TASK-1", expect.any(String)],
      ["start", "TASK-1", "home"],
    ]);
    expect(got.again).toEqual(["home", agent.text, "here"]);
    expect(got.floats).toBe(0);
  });

  test("with no agent on this machine, the fleet's places and a way to install one that opens the Agents screen", () => {
    const got = box.lua(`${PICK}
      local agent = require("corkboard.agent")
      agent.runs_here = function() return false end
      local installed = 0
      agent.install = function() installed = installed + 1 end
      require("corkboard.cards.cloud").call = function(op)
        if op == "fleet_get" then return { environments = { { name = "dev", templates = { t = {} } } }, vms = {}, spawns = {} } end
      end
      require("corkboard.fleet").vms = function() return {} end
      session.open()
      local middle = sent[1].items[1].items
      local leaf = middle[#middle]
      session.run(leaf.id)
      vim.wait(200, function() return installed > 0 end)
      return { texts = vim.tbl_map(function(it) return it.text end, middle), installed = installed }`);
    expect(got.texts.at(-1)).toBe("install an agent to run here");
    expect(got.texts).not.toContain("here");
    expect(got.installed).toBe(1);
  });

  test("in a bare Neovim, a vim.ui.select for each column", () => {
    const got = box.lua(`${PICK}
      corkboard.attached = function() return false end
      local asked = {}
      vim.ui.select = function(list, opts, cb)
        table.insert(asked, { opts.prompt, vim.tbl_map(opts.format_item, list) })
        cb(list[1])
      end
      session.open_card("TASK-2")
      vim.wait(200, function() return #started == 2 end)
      return { asked = asked, started = started, sent = #sent }`);
    expect(got.sent).toBe(0);
    expect(got.asked.map((a: any) => a[0])).toEqual(["TASK-2", "work", expect.any(String)]);
    expect(got.asked[0][1]).toEqual(["work", "home", "no brain"]);
    expect(got.asked[2][1][0]).toStartWith("here  ");
    expect(got.started.at(-1)).toEqual(["start", "TASK-2", "work"]);
  });
});
