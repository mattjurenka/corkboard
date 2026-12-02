-- Which of corkboard's parts are on (Settings > Features), both off unless
-- turned on, so a new install is the board and brains; fleet is on by
-- default on Windows, whose Fleet tab is where this PC is set up for it:
--
--   fleet       agents spawned onto other machines: the Fleet tab (last of
--               the pinned ones), holds, and a brain's account and credentials
--   assistant   the day plan, meetings, and Pepper's advice on usage
--
-- Each is vim.g.corkboard_<name>. changed() puts the pinned tabs right and
-- tells the page, which hides what's off (corkboard.features).

local M = {}

-- What a part is with nothing set.
function M.default(name) return name == "fleet" and vim.fn.has("win32") == 1 end

function M.on(name)
  local v = vim.g["corkboard_" .. name]
  if v == nil then return M.default(name) end
  return v == true
end

function M.push()
  require("corkboard").notify("corkboard.features", { fleet = M.on("fleet"), assistant = M.on("assistant") })
end

-- After a setting changed: the fleet's tab made or closed, and the page told.
function M.changed()
  vim.schedule(function()
    local ui = require("corkboard")
    if ui.window ~= "plan" and vim.v.vim_did_enter == 1 then
      if M.on("fleet") then
        require("corkboard.fleet").ensure()
      else
        require("corkboard.pinned").drop("corkboard_fleet")
      end
    end
    M.push()
  end)
end

return M
