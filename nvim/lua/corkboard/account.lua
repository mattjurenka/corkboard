-- An account made on this machine only (Make a new account, on this machine
-- only; corkboard-bridge e2ee init --local), put on the relay: Settings' row
-- and the Fleet tab's banner call M.publish. Fleet and the other devices
-- need it there; the bridge restarts to sync once it is (bridge/publish.ts).

local M = {}

local function cloud() return require("corkboard.cards.cloud") end

local function say(msg, level) vim.notify("corkboard: " .. msg, level or vim.log.levels.INFO) end

-- What the bridge last said (account_relay): { account, online, host,
-- passphrase }; nil until asked.
M.state = nil

-- The relay's host when the account is only here, which is when the page
-- offers to put it there; nil otherwise, or not asked yet.
function M.only_here(s)
  s = s == nil and M.state or s
  if type(s) ~= "table" or not s.account or s.online then return nil end
  return s.host
end

-- Ask the bridge, then done(). Not again once the account is online.
function M.load(done)
  if M.state and M.state.online then return done and done() end
  if not cloud().enabled() then return done and done() end
  cloud().call_async("account_relay", function(err, s)
    vim.schedule(function()
      if not err and type(s) == "table" then M.state = s end
      if done then done() end
    end)
  end)
end

local function attempt(invite, pass, changed)
  cloud().call_async("account_publish", function(err, res)
    vim.schedule(function()
      if err then return say("put on " .. M.state.host .. ": " .. tostring(err), vim.log.levels.ERROR) end
      if res.invite then
        return vim.ui.input({ prompt = M.state.host .. " wants an invite: " }, function(code)
          if code and vim.trim(code) ~= "" then attempt(vim.trim(code), pass, changed) end
        end)
      end
      M.state = vim.tbl_extend("force", M.state, { online = true })
      say(res.restarting and "the account is on " .. M.state.host .. "; corkboard restarts" or "the account is on " .. M.state.host .. "; restart corkboard to finish")
      if changed then changed() end
    end)
  end, invite or vim.NIL, pass or vim.NIL)
end

-- After a yes (the bridge restarts), the key's passphrase if it has one,
-- then the relay, and the invite it asks for if it does. changed: called
-- once it's done.
function M.publish(changed)
  M.load(function()
    local host = M.only_here()
    if not host then return say(M.state and M.state.account and "the account is on " .. M.state.host .. " already" or "this machine isn't in an account yet", vim.log.levels.WARN) end
    vim.ui.select({ "Put it on " .. host .. " (corkboard restarts)", "Not now" }, { prompt = "Put this account on " .. host .. "? " }, function(choice)
      if not choice or choice == "Not now" then return end
      if not M.state.passphrase then return attempt(nil, nil, changed) end
      vim.ui.input({ prompt = "Passphrase: ", secret = true }, function(p)
        if p and p ~= "" then attempt(nil, p, changed) end
      end)
    end)
  end)
end

return M
