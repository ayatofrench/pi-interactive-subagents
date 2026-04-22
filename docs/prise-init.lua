-- Prise companion integration for pi-interactive-subagents.
--
-- Usage:
--   1. Start from your normal Prise config, for example:
--        local ui = require("prise").tiling()
--        -- ui.setup({ ... })
--   2. Paste this companion block after your setup.
--   3. Return `ui` at the end.
--
-- Environment:
--   export PI_SUBAGENT_MUX=prise
--   export PI_PRISE_CONTROL_DIR=/tmp/pi-prise-control   -- optional override
--
-- Notes:
-- - This companion currently opens subagents in new Prise tabs.
-- - New subagent tabs are created in the background and the current tab focus is restored.
-- - If you run multiple Prise clients at once, set PI_PRISE_CONTROL_DIR per client.

local prise = require("prise")
local ui = ui or prise.tiling()

local CONTROL_DIR = os.getenv("PI_PRISE_CONTROL_DIR") or "/tmp/pi-prise-control"
local POLL_MS = 200
local pending_spawns = {}
local poll_timer = nil

local function shell_quote(s)
    return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function ensure_dir()
    os.execute("mkdir -p " .. shell_quote(CONTROL_DIR))
end

local function read_file(path)
    local file = io.open(path, "r")
    if not file then
        return nil
    end
    local content = file:read("*a")
    file:close()
    return content
end

local function write_file(path, content)
    local file = assert(io.open(path, "w"))
    file:write(content)
    file:close()
end

local function split_lines(text)
    local lines = {}
    text = text or ""
    if text == "" then
        return lines
    end
    for line in (text .. "\n"):gmatch("(.-)\n") do
        table.insert(lines, line)
    end
    return lines
end

local function request_files()
    local proc = io.popen("find " .. shell_quote(CONTROL_DIR) .. " -type f -name 'req-*.txt' | sort 2>/dev/null")
    if not proc then
        return {}
    end

    local files = {}
    for line in proc:lines() do
        if line ~= "" then
            table.insert(files, line)
        end
    end
    proc:close()
    return files
end

local function response_path_for(request_path)
    return request_path:gsub("/req%-", "/res-")
end

local function write_response(request_path, ok, payload)
    local status = ok and "ok" or "error"
    local content = status
    if payload and payload ~= "" then
        content = content .. "\n" .. payload
    end
    write_file(response_path_for(request_path), content)
end

local function find_upvalue(fn, target)
    if not debug or not debug.getupvalue then
        return nil
    end

    local index = 1
    while true do
        local name, value = debug.getupvalue(fn, index)
        if not name then
            return nil
        end
        if name == target then
            return value
        end
        index = index + 1
    end
end

local state = find_upvalue(ui.update, "state") or find_upvalue(ui.view, "state")
local action_handlers = find_upvalue(ui.update, "action_handlers") or find_upvalue(ui.view, "action_handlers")
local set_active_tab_index = find_upvalue(ui.update, "set_active_tab_index") or find_upvalue(ui.view, "set_active_tab_index")

local function active_tab()
    if not state or not state.tabs then
        return nil
    end
    return state.tabs[state.active_tab]
end

local function set_current_tab_title(title)
    local tab = active_tab()
    if not tab then
        return
    end
    tab.title = title ~= "" and title or nil
    prise.save()
    prise.request_frame()
end

local function restore_tab_focus(index)
    if not index or not state or not state.tabs then
        return
    end
    if index < 1 or index > #state.tabs then
        return
    end

    if type(set_active_tab_index) == "function" then
        set_active_tab_index(index)
        return
    end

    state.active_tab = index
    prise.request_frame()
end

local original_update = ui.update
ui.update = function(event)
    original_update(event)

    if event.type == "pty_attach" and #pending_spawns > 0 then
        local pending = table.remove(pending_spawns, 1)
        if pending.title then
            set_current_tab_title(pending.title)
        end
        local pty_id = tostring(event.data.pty:id())
        write_response(pending.request_path, true, pty_id)
        restore_tab_focus(pending.previous_active_tab)
    end
end

local function handle_request(path)
    local raw = read_file(path)
    if not raw then
        return
    end

    os.remove(path)

    local lines = split_lines(raw)
    local action = lines[1] or ""
    local arg = lines[2] or ""

    if action == "ping" then
        write_response(path, true, "pong")
        return
    end

    if action == "rename_tab" then
        set_current_tab_title(arg)
        write_response(path, true, "")
        return
    end

    if action == "rename_workspace" then
        -- Prise session names are restricted, while pi titles often contain spaces
        -- and punctuation. Treat workspace renames as best-effort no-ops.
        write_response(path, true, "")
        return
    end

    if action == "spawn_tab" then
        if not action_handlers or not action_handlers.new_tab then
            write_response(path, false, "Prise tiling action_handlers.new_tab is unavailable")
            return
        end
        table.insert(pending_spawns, {
            request_path = path,
            title = arg,
            previous_active_tab = state and state.active_tab or nil,
        })
        action_handlers.new_tab()
        return
    end

    write_response(path, false, "Unknown action: " .. action)
end

local function poll_requests()
    ensure_dir()
    for _, path in ipairs(request_files()) do
        local ok, err = pcall(handle_request, path)
        if not ok then
            write_response(path, false, tostring(err))
        end
    end
end

local function schedule_poll_timer()
    if poll_timer then
        return
    end
    poll_timer = prise.set_timeout(POLL_MS, function()
        poll_timer = nil
        poll_requests()
        schedule_poll_timer()
    end)
end

local original_view = ui.view
ui.view = function()
    ensure_dir()
    schedule_poll_timer()
    return original_view()
end

return ui
