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

-- A running step's progress as a bar of BAR cells, when it can tell how far.
M.BAR = 10

local function gib(mib) return string.format("%.1f GiB", mib / 1024) end

local function bar(frac)
  if type(frac) ~= "number" then return nil end
  local n = math.floor(math.max(0, math.min(1, frac)) * M.BAR + 0.5)
  return string.rep("█", n) .. string.rep("░", M.BAR - n)
end

-- The config step's sizes as a form: pick is its action's, chosen what's
-- been chosen of it so far ({ memory, slots }, either nil for pick's own).
-- Slots are held to what fits the memory chosen.
function M.form(pick, chosen)
  chosen = chosen or {}
  local choices = pick.choices or {}
  local memory, most = nil, 0
  for _, c in ipairs(choices) do
    if c.memory == (chosen.memory or pick.memory) then memory, most = c.memory, c.most end
  end
  if not memory then return nil end
  local slots = math.max(1, math.min(chosen.slots or (memory == pick.memory and pick.slots) or most, most))
  local uses = pick.reserve + slots * (memory + pick.overhead)
  local counts = {}
  for n = 1, most do table.insert(counts, { n = n, on = n == slots }) end
  return {
    memory = memory, slots = slots,
    choices = vim.tbl_map(function(c) return { memory = c.memory, label = gib(c.memory), on = c.memory == memory } end, choices),
    counts = counts,
    uses = string.format("uses %s of %s wsl may use · your pc keeps %s", gib(uses), gib(pick.limit), gib(pick.total - pick.limit)),
  }
end

-- What the page draws. logs: each running step's output as the events
-- brought it, by step id; asking: { step, question } while a yes is wanted;
-- progress: each running step's latest, by step id; chosen: the config
-- form's choices so far.
function M.view(status, logs, asking, progress, chosen)
  if not M.shown(status) then return nil end
  logs, progress = logs or {}, progress or {}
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
    local running = s.state == "running"
    local row = {
      id = "setup:" .. s.id, step = s.id, title = s.title, state = s.state, mark = MARK[s.state] or "·",
      detail = nil_if_null(s.detail), button = not running and a and a.label or nil,
      log = (running and vim.list_slice(log, math.max(1, #log - M.TAIL + 1))) or (s.state == "failed" and #log > 0 and log) or nil,
    }
    if running then
      local p = progress[s.id] or nil_if_null(s.progress)
      if p then row.progress = { label = p.label, bar = bar(nil_if_null(p.frac)) } end
      -- The download is what the bridge can let go of (wsl.ts's cancel).
      if s.id == "distro" then row.button = "cancel" end
    elseif asking and asking.step == s.id then
      row.mark, row.asking, row.button = "?", asking.question, nil
    elseif a and nil_if_null(a.pick) then
      row.form = M.form(a.pick, chosen)
      if row.form then row.button = nil end
    end
    table.insert(steps, row)
  end
  return { complete = false, environment = nil_if_null(status.environment), steps = steps }
end

-- The same as the buffer's lines: { text, id? } each, id for a row the
-- cursor can select.
function M.lines(v)
  if not v then return {} end
  local out = {}
  local function add(text, id) table.insert(out, { text = (text:gsub("%s+$", "")), id = id }) end
  if v.complete then
    local buttons = vim.tbl_map(function(t) return "[ " .. t.label .. " ]" end, v.toggles)
    add("THIS PC  · " .. table.concat(v.health, " · "))
    for i, t in ipairs(v.toggles) do add("  " .. buttons[i], t.id) end
    add("")
    return out
  end
  add("FLEET ON THIS PC")
  for _, s in ipairs(v.steps) do
    local says = s.detail or ""
    if s.asking then
      says = s.asking .. "?  [ yes ] [ no ]"
    elseif s.state == "running" then
      says = s.progress and ((s.progress.bar and "[" .. s.progress.bar .. "] " or "") .. s.progress.label) or "running"
    end
    local text = string.format("  %s %-22s %s", s.mark, s.title, says)
    if s.button then text = text .. "  [ " .. s.button .. " ]" end
    add(text, s.id)
    if s.form then
      local function pick(c, label) return c.on and "[" .. label .. "]" or " " .. label .. " " end
      add("      memory per agent  " .. table.concat(vim.tbl_map(function(c) return pick(c, c.label) end, s.form.choices), " "), "setup:form:mem")
      add("      agents            " .. table.concat(vim.tbl_map(function(c) return pick(c, tostring(c.n)) end, s.form.counts), " "), "setup:form:slots")
      add("      " .. s.form.uses)
      add("      [ write config ]", "setup:form:write")
    end
    for _, l in ipairs(s.log or {}) do add("      " .. l) end
  end
  add("")
  return out
end

return M
