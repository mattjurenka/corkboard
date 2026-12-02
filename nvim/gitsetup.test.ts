// The Git tab on a PC with no forge (Windows ships none): the forge's 503,
// said plainly, with a line that opens the Settings.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { sandbox } from "./testing";

setDefaultTimeout(30_000);
const box = sandbox();
afterAll(() => box.cleanup());

test("the 503 is one plain line and an action that opens the Settings", () => {
  const got = box.lua(`
    local cloud = require("corkboard.cards.cloud")
    cloud.call_async = function(op, cb)
      if op == "git_forge" then return cb("Git isn't set up on this PC yet") end
      cb("no " .. op)
    end
    local opened = 0
    require("corkboard.settings").open = function() opened = opened + 1 end
    local git = require("corkboard.git")
    git.open()
    vim.wait(2000, function() return not vim.tbl_isempty(vim.fn.getbufinfo({ buflisted = 1 })) and #vim.api.nvim_buf_get_lines(0, 0, -1, false) > 2 end)
    vim.wait(300)
    local lines = vim.api.nvim_buf_get_lines(vim.fn.bufnr("agent://git"), 0, -1, false)
    git.action("go", "forge.setup")
    return { lines = lines, opened = opened }`);
  expect(got.lines.join("\n")).toContain("Git isn't set up on this PC yet");
  expect(got.lines.join("\n")).toContain("[ open Settings: devices ]");
  expect(got.opened).toBe(1);
});
