-- Fleet on a Windows PC, as the Fleet tab shows it (corkboard.fleet): the
-- bridge's setup checklist (bridge/wsl.ts's fleet_setup_status) while it
-- isn't done, a step to a row with its mark, what it says and its button;
-- once it is, a line of the distro's health and its toggles. The bridge
-- makes every check; this only lays out what it said, for the page
-- (view) and for the buffer (lines).

local M = {}

local MARK = { ok = "✓", todo = "○", running = "◐", failed = "✗", blocked = "·" }
-- Lines of a running step's output shown under it; a failed one's last
-- lines (the bridge keeps 30) all show.
M.TAIL = 8

local function nil_if_null(v)
  if v == vim.NIL then return nil end
  return v
end

local function ago(iso)
  if type(iso) ~= "string" then return nil end
  local y, mo, d, h, mi, s = iso:match("^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
  if not y then return nil end
  local t = os.time({ year = y, month = mo, day = d, hour = h, min = mi, sec = s, isdst = false })
  local now = os.time()
  local secs = now - t - os.difftime(now, os.time(os.date("!*t", now)))
  if secs < 60 then return "now" end
  if secs < 3600 then return math.floor(secs / 60) .. "m ago" end
  if secs < 86400 then return math.floor(secs / 3600) .. "h ago" end
  return math.floor(secs / 86400) .. "d ago"
end

-- Whether the tab shows anything of it: on Windows, with steps.
function M.shown(status)
  return status ~= nil and status.platform == "win32" and #(status.steps or {}) > 0
end

-- What the page draws. logs: each running step's output as the events
-- brought it, by step id; asking: { step, question } while a yes is wanted.
function M.view(status, logs, asking)
  if not M.shown(status) then return nil end
  logs = logs or {}
  if status.complete then
    local h = nil_if_null(status.health) or {}
    local parts = {
      h.running and "fleet running" or "fleet stopped",
      h.fleetd and "fleetd active" or "fleetd not active",
      nil_if_null(h.seen) and ("checked in " .. ago(h.seen)) or "not checked in",
      h.reachable and "reachable" or "unreachable",
    }
    return {
      complete = true, environment = nil_if_null(status.environment), health = parts,
      healthy = h.running and h.fleetd and h.reachable or false,
      toggles = {
        { id = "setup:pause", label = status.paused and "resume" or "pause" },
        { id = "setup:always", label = status.alwaysOn and "stop when closed" or "keep running when closed" },
      },
    }
  end
  local steps = {}
  for _, s in ipairs(status.steps) do
    local a = nil_if_null(s.action)
    local log = logs[s.id] or nil_if_null(s.log) or {}
    table.insert(steps, {
      id = "setup:" .. s.id, step = s.id, title = s.title, state = s.state, mark = MARK[s.state] or "·",
      detail = nil_if_null(s.detail), button = a and a.label or nil,
      log = (s.state == "running" and vim.list_slice(log, math.max(1, #log - M.TAIL + 1))) or (s.state == "failed" and #log > 0 and log) or nil,
    })
  end
  return { complete = false, environment = nil_if_null(status.environment), steps = steps, asking = asking }
end

-- The same as the buffer's lines: { text, id? } each, id for a row the
-- cursor can select.
function M.lines(v)
  if not v then return {} end
  local out = {}
  local function add(text, id) table.insert(out, { text = text, id = id }) end
  if v.complete then
    local buttons = vim.tbl_map(function(t) return "[ " .. t.label .. " ]" end, v.toggles)
    add("THIS PC  · " .. table.concat(v.health, " · "))
    for i, t in ipairs(v.toggles) do add("  " .. buttons[i], t.id) end
    add("")
    return out
  end
  add("FLEET ON THIS PC")
  for _, s in ipairs(v.steps) do
    local text = string.format("  %s %-22s %s", s.mark, s.title, s.state == "running" and "running" or (s.detail or ""))
    if s.button then text = text .. "  [ " .. s.button .. " ]" end
    add((text:gsub("%s+$", "")), s.id)
    for _, l in ipairs(s.log or {}) do add("      " .. l) end
  end
  if v.asking then add("  " .. v.asking.question .. "?  y yes · n no") end
  add("")
  return out
end

return M
