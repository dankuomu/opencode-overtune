// https://antigravity.google/docs/cli/acp/ — one unmodified CLI per conversation.
// The ID space for server-initiated requests is independent of our request IDs.
const { options, controls, failure, form } = require("./capabilities");
module.exports = function create(command, write, emit) {
    let seq = 0;
    let caps = {};
    let settingsView = {};
    let compact = false;
    let allowedMode = "default";
    let state = { kind: "new" };
    let sessionId = command.session;
    let models = { current: "", choices: [] };

    function request(kind, method, params) {
        state = { kind, id: ++seq };
        write({ id: seq, method, params });
    }
    function fail(reason) {
        state = { kind: "closed" };
        emit({ type: "error", reason });
    }
    function settings(result) {
        if (result.configOptions) settingsView = controls(result, caps);
        const config = result.configOptions?.find(c => c.category === "model" && c.type === "select");
        if (config) {
            models = { config: config.id, current: config.currentValue, choices: options(config) };
        } else if (result.models) {
            models = {
                current: result.models.currentModelId,
                choices: (result.models.availableModels || []).map(m => [m.modelId, m.name]),
            };
        }
    }
    function ready() {
        state = { kind: "ready" };
        emit({ type: "ready", session: sessionId, ...models, controls: { ...settingsView, compact } });
    }
    function answer(id, option) {
        const outcome = option == null ? { outcome: "cancelled" } : { outcome: "selected", optionId: option };
        write({ id, result: { outcome } });
    }
    function send(cmd) {
        switch (cmd.type) {
            case "configure": {
                const option = settingsView[cmd.key];
                if (state.kind !== "ready" || !option?.options.some(([id]) => id === cmd.value)) return fail("model");
                request("changing", "session/set_config_option", { sessionId, configId: option.id, value: cmd.value });
                state.setting = { key: cmd.key, value: cmd.value };
                return;
            }
            case "prompt":
                if (state.kind !== "ready") return fail("protocol");
                const mode = settingsView.mode?.value;
                if (mode && mode !== "default" && mode !== "plan" && mode !== allowedMode) return fail("model");
                return request("running", "session/prompt", {
                    sessionId, prompt: cmd.blocks || [{ type: "text", text: cmd.text }],
                });
            case "model":
                if (state.kind !== "ready" || !models.choices.some(m => m[0] === cmd.model))
                    return fail("protocol");
                if (models.config) request("changing", "session/set_config_option",
                    { sessionId, configId: models.config, value: cmd.model });
                else request("changing", "session/set_model", { sessionId, modelId: cmd.model });
                state.model = cmd.model;
                return;
            case "reply":
                if (state.kind !== "question" || cmd.id !== state.request) return;
                write({ id: state.request, result: cmd.content == null ? { action: "cancel" }
                    : { action: "accept", content: cmd.content } });
                state = { kind: "running", id: state.id };
                return;
            case "answer":
                if (state.kind !== "permission" || cmd.id !== state.request) return;
                if (cmd.option != null && !state.options.includes(cmd.option)) return fail("protocol");
                answer(cmd.id, cmd.option);
                state = { kind: "running", id: state.id };
                return;
            case "cancel":
                if (state.kind === "permission") answer(state.request, null);
                if (state.kind === "question") write({ id: state.request, result: { action: "cancel" } });
                if (!["running", "permission", "question"].includes(state.kind)) return;
                state = { kind: "cancelling", id: state.id };
                write({ method: "session/cancel", params: { sessionId } });
        }
    }
    function update(u) {
        if (u.sessionUpdate === "config_option_update") {
            settings(u);
            emit({ type: "models", ...models, controls: { ...settingsView, compact } });
        } else if (u.sessionUpdate === "available_commands_update") {
            compact = u.availableCommands?.some(c => c.name === "compact") || false;
            emit({ type: "controls", controls: { ...settingsView, compact } });
        } else if (u.sessionUpdate === "usage_update") {
            if (Number.isSafeInteger(u.used) && Number.isSafeInteger(u.size) && u.size > 0 && u.used >= 0)
                emit({ type: "context", used: u.used, size: u.size });
        } else if (u.sessionUpdate === "agent_thought_chunk" && u.content?.type === "text") {
            emit({ type: "reasoning", text: u.content.text });
        } else if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
            emit({ type: "text", text: u.content.text });
        } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
            const output = [];
            for (const c of u.content || []) {
                if (c.type === "content" && c.content?.type === "text") output.push(c.content.text);
                if (c.type === "diff") output.push(`${c.path}:\n- ${c.oldText || ""}\n+ ${c.newText || ""}`);
            }
            emit({ type: "tool", key: u.toolCallId, title: u.title, status: u.status, output: output.join("\n") });
        }
    }
    function receive(packet) {
        if (state.kind === "closed") return;
        if (packet.jsonrpc !== "2.0") return fail("protocol");
        const { method, id, params, error } = packet;
        if (method) {
            const ours = sessionId && params?.sessionId === sessionId;
            if (method === "session/update") {
                // session/load replays old turns. Desktop already has its local transcript.
                const event = params.update?.sessionUpdate;
                if (ours && (["running", "permission", "question"].includes(state.kind) ||
                    ["available_commands_update", "usage_update", "config_option_update"].includes(event))) update(params.update);
            } else if (method === "elicitation/create" && id != null) {
                const fields = ours && state.kind === "running" && form(params);
                if (!fields) return write({ id, result: { action: "cancel" } });
                state = { kind: "question", id: state.id, request: id };
                emit({ type: "question", title: params.message, fields, id });
            } else if (method === "session/request_permission" && id != null) {
                if (!ours || state.kind !== "running") return answer(id, null);
                const options = params.options.filter(o => o.kind === "allow_once" || o.kind === "reject_once")
                    .map(o => ({ id: o.optionId, name: o.name }));
                if (!options.length) return answer(id, null);
                state = { kind: "permission", id: state.id, request: id, options: options.map(o => o.id) };
                const tool = params.toolCall;
                const raw = tool.rawInput || {};
                const target = raw.Path ?? raw.path ?? raw.Command ?? raw.command ?? tool.locations ?? "";
                emit({ type: "permission", id, options, title: tool.title, target });
            } else if (id != null) {
                write({ id, error: { code: -32601, message: "Unsupported method" } });
            }
            return;
        }
        if (id == null || id !== state.id) return;
        if (error && state.kind !== "cancelling") return fail(failure(error, state.kind));
        const result = packet.result || {};
        switch (state.kind) {
            case "initializing": {
                if (result.protocolVersion !== 1) return fail("unsupported");
                caps = result.agentCapabilities || {};
                settingsView = controls({}, caps);
                const args = { cwd: command.directory, mcpServers: [] };
                if (!sessionId) return request("opening", "session/new", args);
                if (caps.sessionCapabilities?.resume)
                    return request("loading", "session/resume", { ...args, sessionId });
                if (!caps.loadSession) return fail("readonly");
                return request("loading", "session/load", { ...args, sessionId });
            }
            case "opening":
            case "loading":
                if (state.kind === "opening") sessionId = result.sessionId;
                if (result.sessionId && result.sessionId !== sessionId) return fail("readonly");
                if (!sessionId || typeof sessionId !== "string") return fail("protocol");
                settings(result);
                return ready();
            case "changing":
                if (state.model && !models.config) models.current = state.model;
                settings(result);
                if (state.setting && settingsView[state.setting.key]?.value !== state.setting.value) return fail("model");
                if (state.setting?.key === "mode") allowedMode = state.setting.value;
                if (state.model && models.current !== state.model) return fail("model");
                return ready();
            case "running":
            case "permission":
            case "question":
            case "cancelling": {
                const stopped = state.kind === "cancelling" || result.stopReason === "cancelled";
                state = { kind: "ready" };
                return emit({ type: "end", stopped });
            }
        }
    }
    return {
        initialize: () => request("initializing", "initialize", {
            protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } }, clientInfo: { name: "overtune", version: "1.0.0" },
        }),
        send, receive,
    };
};
