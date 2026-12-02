-- resolve-free-mcp bridge
-- Runs inside DaVinci Resolve (free or Studio) from Workspace > Scripts > resolve_free_mcp.
-- It waits for requests from the MCP server, runs the Lua they carry against the live `resolve`
-- object and writes the answer back.
--
-- Two channels, chosen at start:
--   file  Lua has io.open: requests are req-<gen>-<n>.lua, answers resp-<gen>-<n>.json.
--   otio  Lua has no file access (Resolve 21.1.2+ free, measured on 21.2 Windows): a request is an
--         OTIO timeline file whose marker note holds the request; the bridge imports it with
--         MediaPool:ImportTimelineFromFile, reads the note and deletes the scratch timeline. The
--         answer goes out the same way: a scratch timeline, one marker whose note is the answer,
--         Timeline:Export(..., EXPORT_OTIO), then the scratch timeline is deleted.
--
-- Generations: each started bridge claims gen-<g> (one above the highest existing) and exits when
-- its own gen file disappears or gen-<g+1> appears, so a second click replaces the first loop.

local STATE_DIR = [==[@@STATE_DIR@@]==]
local VERSION = "0.1.0"
local TICK = 0.05            -- seconds between polls
local CHECK_EVERY = 20       -- ticks between generation checks (~1 s)
local MAX_RESULT = 200000    -- bytes of result JSON before it is truncated to a preview
local MAX_PRINTS = 200
local GEN_SCAN = 500

-- helpers ---------------------------------------------------------------------------------------

-- Reads a global without tripping a strict metatable on _G (menu scripts may have one).
local function gread(name)
  local ok, v = pcall(function() return _G[name] end)
  if ok then return v end
  return nil
end

local bmd = gread("bmd")
local resolve = nil   -- set by acquire() in main; every function below sees this upvalue
local fusion = nil

local function tos(v)
  local ok, s = pcall(tostring, v)
  return ok and s or ("<" .. type(v) .. ">")
end

local function bmdf(name, ...)
  if type(bmd) == "table" and type(bmd[name]) == "function" then
    local ok, v = pcall(bmd[name], ...)
    if ok then return v end
  end
  return nil
end

local function now()
  local t = bmdf("gettime")
  if type(t) == "number" then return t end
  local ok, c = pcall(function() return os.clock() end)
  return ok and c or 0
end
local function wait(s) bmdf("wait", s) end
local function exists(p) return bmdf("fileexists", p) == true end
local function wall() local ok, t = pcall(function() return os.time() end); return ok and t or 0 end

local function compile(src, name, env)
  local sfe, ls = gread("setfenv"), gread("loadstring")
  if type(sfe) == "function" and type(ls) == "function" then
    local f, e = ls(src, name)
    if f then sfe(f, env) end
    return f, e
  end
  return gread("load")(src, name, "t", env)
end

local function unhex(s) return (s:gsub("%x%x", function(h) return string.char(tonumber(h, 16)) end)) end
local function hex(s) return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end)) end

-- JSON encoder ----------------------------------------------------------------------------------

local function jstr(s)
  return '"' .. s:gsub('[%c"\\]', function(c)
    if c == '"' then return '\\"' elseif c == "\\" then return "\\\\"
    elseif c == "\n" then return "\\n" elseif c == "\r" then return "\\r" elseif c == "\t" then return "\\t" end
    return string.format("\\u%04x", c:byte())
  end) .. '"'
end

local function jnum(n)
  if n ~= n or n == math.huge or n == -math.huge then return "null" end
  if n == math.floor(n) and math.abs(n) < 2^53 then return string.format("%.0f", n) end
  return string.format("%.14g", n)
end

local encode
encode = function(v, depth, seen)
  local t = type(v)
  if v == nil then return "null"
  elseif t == "boolean" then return v and "true" or "false"
  elseif t == "number" then return jnum(v)
  elseif t == "string" then return jstr(v)
  elseif t ~= "table" then return jstr("<" .. t .. " " .. tos(v) .. ">") end
  if getmetatable(v) ~= nil then return jstr("<object " .. tos(v) .. ">") end
  if seen[v] then return jstr("<cycle>") end
  if depth > 20 then return jstr("<depth>") end
  seen[v] = true
  local n, isarr = 0, true
  for k in pairs(v) do
    if k ~= "__flags" then
      if type(k) == "number" and k >= 1 and k == math.floor(k) then n = math.max(n, k) else isarr = false end
    end
  end
  local parts = {}
  if isarr and n == 0 and next(v) == nil then seen[v] = nil; return "[]" end
  if isarr and n > 0 then
    for i = 1, n do parts[i] = encode(v[i], depth + 1, seen) end
    seen[v] = nil
    return "[" .. table.concat(parts, ",") .. "]"
  end
  local keys = {}
  for k in pairs(v) do if k ~= "__flags" then keys[#keys + 1] = k end end
  table.sort(keys, function(a, b) return tos(a) < tos(b) end)
  for i, k in ipairs(keys) do parts[i] = jstr(tos(k)) .. ":" .. encode(v[k], depth + 1, seen) end
  seen[v] = nil
  return "{" .. table.concat(parts, ",") .. "}"
end
local function json(v) return encode(v, 0, {}) end

-- channel -----------------------------------------------------------------------------------------

local B = { gen = 0, seq = 1, scratch = 0 }

local io = gread("io")
local function has_io()
  local ok, r = pcall(function() return type(io) == "table" and type(io.open) == "function" end)
  return ok and r
end

local function write_file(path, text)
  local f, err = io.open(path .. ".tmp", "wb")
  if not f then return false, err end
  f:write(text); f:close()
  local okr = pcall(function() return os.rename(path .. ".tmp", path) end)
  if not okr or not exists(path) then
    f = io.open(path, "wb"); if not f then return false, "write failed" end
    f:write(text); f:close()
  end
  return true
end

local function read_file(path)
  local f = io.open(path, "rb")
  if not f then return nil end
  local s = f:read("*a"); f:close()
  return s
end

-- Runs fn(project, mediapool, scratch_name) and restores the current timeline and folder after.
local function with_scratch(fn)
  local okp, project = pcall(function() return resolve:GetProjectManager():GetCurrentProject() end)
  if not okp or not project then return false, "no project is open in Resolve" end
  local mp = project:GetMediaPool()
  local before = project:GetCurrentTimeline()
  local folder = mp:GetCurrentFolder()
  B.scratch = B.scratch + 1
  local name = "_mcp_" .. B.gen .. "_" .. B.scratch
  local ok, res = pcall(fn, project, mp, name)
  if before then pcall(function() project:SetCurrentTimeline(before) end) end
  if folder then pcall(function() mp:SetCurrentFolder(folder) end) end
  if not ok then return false, tos(res) end
  return true, res
end

local function otio_emit(path, note)
  return with_scratch(function(project, mp, name)
    local root = mp:GetRootFolder()
    if root then mp:SetCurrentFolder(root) end
    local tl = mp:CreateEmptyTimeline(name)
    if not tl then error("CreateEmptyTimeline failed") end
    local okm = tl:AddMarker(0, "Blue", "MCP", note, 1)
    local oke = okm and tl:Export(path, resolve.EXPORT_OTIO, resolve.EXPORT_NONE)
    mp:DeleteTimelines({ tl })
    if not okm then error("AddMarker failed") end
    if not oke then error("Timeline Export failed") end
    return true
  end)
end

local function otio_read(path)
  local ok, note = with_scratch(function(project, mp, name)
    local root = mp:GetRootFolder()
    if root then mp:SetCurrentFolder(root) end
    local tl = mp:ImportTimelineFromFile(path, { timelineName = name, importSourceClips = false })
    if not tl then error("ImportTimelineFromFile failed") end
    local n
    for _, m in pairs(tl:GetMarkers() or {}) do if m.name == "MCPReq" then n = m.note end end
    mp:DeleteTimelines({ tl })
    return n
  end)
  if not ok then return nil, note end
  if type(note) ~= "string" then return nil, "request has no MCPReq marker" end
  return note
end

local function ext_req() return B.channel == "file" and ".lua" or ".otio" end
local function ext_out() return B.channel == "file" and ".json" or ".otio" end
local function gen_path(g, ext) return STATE_DIR .. "/gen-" .. g .. ext end
local function gen_exists(g) return exists(gen_path(g, ".json")) or exists(gen_path(g, ".otio")) end

-- Writes `payload` (a JSON string) to <name>.json or as the note of <name>.otio.
local function emit(name, payload)
  local path = STATE_DIR .. "/" .. name .. ext_out()
  if B.channel == "file" then return write_file(path, payload) end
  return otio_emit(path, "MCP1 " .. hex(payload))
end

-- requests ----------------------------------------------------------------------------------------

local function read_request(path)
  local src, err
  if B.channel == "file" then src = read_file(path) else src, err = otio_read(path) end
  if not src then return nil, err or "cannot read request" end
  local chunk, lerr = compile(src, "=request", {})
  if not chunk then return nil, "request parse: " .. tos(lerr) end
  local ok, req = pcall(chunk)
  if not ok or type(req) ~= "table" then return nil, "bad request: " .. tos(req) end
  return req
end

local function helpers(prints)
  local env = {}
  env.print = function(...)
    if #prints >= MAX_PRINTS then return end
    local parts = {}
    for i = 1, select("#", ...) do parts[i] = tos((select(i, ...))) end
    prints[#prints + 1] = table.concat(parts, "\t")
  end
  env.resolve = resolve
  env.fusion = fusion
  env.fu = fusion
  env.project = function() return resolve:GetProjectManager():GetCurrentProject() end
  env.mediapool = function() local p = env.project(); return p and p:GetMediaPool() end
  env.timeline = function() local p = env.project(); return p and p:GetCurrentTimeline() end
  return setmetatable(env, { __index = _G })
end

local function run(req)
  local prints = {}
  local res = { id = req.id, seq = B.seq, ok = false, prints = prints, v = 1 }
  local code = unhex(req.codehex or "")
  local fn, lerr = compile(code, "=chunk", helpers(prints))
  if not fn then res.error = "compile: " .. tos(lerr); return res end
  local dbg = gread("debug")
  local tb = type(dbg) == "table" and dbg.traceback or tos
  local t0 = now()
  local out = { xpcall(fn, function(e) return tb(tos(e)) end) }
  res.ms = math.floor((now() - t0) * 1000 + 0.5)
  if out[1] then res.ok = true; res.result = out[2] else res.error = tos(out[2]) end
  return res
end

local function answer(res)
  local ok, rj = pcall(json, res.result)
  if not ok then rj = jstr("<encode error " .. tos(rj) .. ">") end
  if #rj > MAX_RESULT then
    res.truncated = true
    res.result_bytes = #rj
    rj = jstr(rj:sub(1, MAX_RESULT))
  end
  res.result = nil
  local head = json(res)
  return head:sub(1, -2) .. ',"result":' .. rj .. "}"
end

local function hello(state)
  return json({
    v = 1, gen = B.gen, state = state, version = VERSION, channel = B.channel,
    product = tos(resolve:GetProductName()), resolve_version = tos(resolve:GetVersionString()),
    started = B.started, pid = bmdf("getpid"),
  })
end

-- Deletes scratch timelines (_mcp_<gen>_<n>) left behind by a crashed run. Runs once at start,
-- before any exchange of this run, so every match is a leftover. Never touches the current timeline.
local function cleanup_scratch()
  pcall(function()
    local project = resolve:GetProjectManager():GetCurrentProject()
    if not project then return end
    local cur = project:GetCurrentTimeline()
    local curname = cur and cur:GetName() or nil
    local old = {}
    for i = 1, project:GetTimelineCount() do
      local t = project:GetTimelineByIndex(i)
      local n = t and t:GetName()
      if n and n ~= curname and n:match("^_mcp_%d+_%d+$") then old[#old + 1] = t end
    end
    if #old > 0 then project:GetMediaPool():DeleteTimelines(old) end
  end)
end

-- main loop -------------------------------------------------------------------------------------

local function rendering()
  local ok, r = pcall(function()
    local p = resolve:GetProjectManager():GetCurrentProject()
    return p and p:IsRenderingInProgress()
  end)
  return ok and r == true
end

local function main()
  local function api(o)
    if type(o) ~= "table" and type(o) ~= "userdata" then return nil end
    local ok, n = pcall(function() return o:GetProductName() end)
    return (ok and type(n) == "string") and o or nil
  end
  resolve = api(gread("resolve"))
  if not resolve then
    local R = gread("Resolve")
    if type(R) == "function" then local ok, r = pcall(R); if ok then resolve = api(r) end end
  end
  if not resolve then resolve = api(bmdf("scriptapp", "Resolve")) end
  if not resolve then return end
  fusion = gread("fusion") or gread("fu")
  if not fusion then pcall(function() fusion = resolve:Fusion() end) end
  B.channel = has_io() and "file" or "otio"
  B.started = wall()
  local top = 0
  for g = 1, GEN_SCAN do if gen_exists(g) then top = g end end
  B.gen = top + 1
  local ok = emit("gen-" .. B.gen, hello("running"))
  if not ok then
    -- No project open yet (OTIO channel needs one). Retry until one is.
    while not ok do wait(1); ok = emit("gen-" .. B.gen, hello("running")) end
  end
  cleanup_scratch()
  local own = gen_path(B.gen, ext_out())
  local ticks, bad = 0, 0
  while true do
    wait(TICK)
    ticks = ticks + 1
    if ticks % CHECK_EVERY == 0 then
      if not exists(own) or gen_exists(B.gen + 1) then return end
    end
    local path = STATE_DIR .. "/req-" .. B.gen .. "-" .. B.seq .. ext_req()
    if exists(path) then
      local req, err = read_request(path)
      local res
      if not req then
        bad = bad + 1
        if bad >= 5 then res = { v = 1, seq = B.seq, ok = false, error = err } end
        wait(0.3)
      else
        bad = 0
        if req.op == "ping" then
          res = { v = 1, id = req.id, seq = B.seq, ok = true, result = {
            gen = B.gen, channel = B.channel, version = VERSION,
            product = tos(resolve:GetProductName()), resolve_version = tos(resolve:GetVersionString()),
            page = tos(resolve:GetCurrentPage()),
          } }
        elseif req.op == "stop" then
          res = { v = 1, id = req.id, seq = B.seq, ok = true, result = "stopped" }
        else
          res = run(req)
        end
      end
      if res then
        -- Resolve refuses Timeline:Export while a render runs (measured), and the OTIO channel
        -- answers through an export. So while rendering the answer is held without touching
        -- Resolve (no scratch timelines are created and deleted meanwhile) and sent once the render
        -- ends, however long that takes. Other failures are retried for up to 10 minutes. The server
        -- treats the silence as "rendering" and does not wait on it.
        local name, text = "resp-" .. B.gen .. "-" .. B.seq, answer(res)
        local t0, sent, held = now(), false, 0
        while not sent do
          if B.channel == "otio" and rendering() then
            held = held + 1
            wait(1)
            if held % 10 == 0 and (not exists(own) or gen_exists(B.gen + 1)) then return end
          else
            sent = emit(name, text)
            if not sent then
              if now() - t0 > 600 then break end
              wait(0.5)
            end
          end
        end
        B.seq = B.seq + 1
        bad = 0
        if req and req.op == "stop" then return end
      end
    end
  end
end

main()
