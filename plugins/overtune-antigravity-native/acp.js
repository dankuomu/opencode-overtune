// https://antigravity.google/docs/cli/acp/ — one unmodified CLI per conversation.
// The ID space for server-initiated requests is independent of our request IDs.
module.exports = function create(command, write, emit) {
    let seq = 0;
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
        const config = result.configOptions?.find(c => c.category === "model" && c.type === "select");
        if (config) {
            const choices = [];
            for (const item of config.options || []) {
                for (const row of item.options || [item]) {
                    if (typeof row.value === "string" && typeof row.name === "string")
                        choices.push([row.value, row.name]);
                }
            }
            models = { config: config.id, current: config.currentValue, choices };
        } else if (result.models) {
            models = {
                current: result.models.currentModelId,
                choices: (result.models.availableModels || []).map(m => [m.modelId, m.name]),
            };
        }
    }
    function ready() {
        state = { kind: "ready" };
        emit({ type: "ready", session: sessionId, ...models });
    }
    function answer(id, option) {
        const outcome = option == null ? { outcome: "cancelled" } : { outcome: "selected", optionId: option };
        write({ id, result: { outcome } });
    }
    function send(cmd) {
        switch (cmd.type) {
            case "prompt":
                if (state.kind !== "ready") return fail("protocol");
                return request("running", "session/prompt", {
                    sessionId, prompt: [{ type: "text", text: cmd.text }],
                });
            case "model":
                if (state.kind !== "ready" || !models.choices.some(m => m[0] === cmd.model))
                    return fail("protocol");
                if (models.config) request("changing", "session/set_config_option",
                    { sessionId, configId: models.config, value: cmd.model });
                else request("changing", "session/set_model", { sessionId, modelId: cmd.model });
                state.model = cmd.model;
                return;
            case "answer":
                if (state.kind !== "permission" || cmd.id !== state.request) return;
                if (cmd.option != null && !state.options.includes(cmd.option)) return fail("protocol");
                answer(cmd.id, cmd.option);
                state = { kind: "running", id: state.id };
                return;
            case "cancel":
                if (state.kind === "permission") answer(state.request, null);
                if (state.kind !== "running" && state.kind !== "permission") return;
                state = { kind: "cancelling", id: state.id };
                write({ method: "session/cancel", params: { sessionId } });
        }
    }
    function update(u) {
        if (u.sessionUpdate === "config_option_update") {
            settings(u);
            emit({ type: "models", ...models });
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
                if (ours && (state.kind === "running" || state.kind === "permission")) update(params.update);
            } else if (method === "session/request_permission" && id != null) {
                if (!ours || state.kind !== "running") return answer(id, null);
                const options = params.options.map(o => ({ id: o.optionId, name: o.name }));
                state = { kind: "permission", id: state.id, request: id, options: options.map(o => o.id) };
                const tool = params.toolCall;
                emit({ type: "permission", id, options, title: tool.title, target: tool.rawInput ?? tool.locations });
            } else if (id != null) {
                write({ id, error: { code: -32601, message: "Unsupported method" } });
            }
            return;
        }
        if (id == null || id !== state.id) return;
        if (error?.code === -32000) return fail("login");
        if (error && state.kind !== "cancelling") return fail(state.kind === "loading" ? "readonly" : "connection");
        const result = packet.result || {};
        switch (state.kind) {
            case "initializing": {
                if (result.protocolVersion !== 1) return fail("unsupported");
                const args = { cwd: command.directory, mcpServers: [] };
                if (!sessionId) return request("opening", "session/new", args);
                if (!result.agentCapabilities?.loadSession) return fail("readonly");
                return request("loading", "session/load", { ...args, sessionId });
            }
            case "opening":
            case "loading":
                if (state.kind === "opening") sessionId = result.sessionId;
                if (!sessionId || typeof sessionId !== "string") return fail("protocol");
                settings(result);
                return ready();
            case "changing":
                models.current = state.model;
                settings(result);
                return ready();
            case "running":
            case "permission":
            case "cancelling": {
                const stopped = state.kind === "cancelling" || result.stopReason === "cancelled";
                state = { kind: "ready" };
                return emit({ type: "end", stopped });
            }
        }
    }
    return {
        initialize: () => request("initializing", "initialize", {
            protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "overtune", version: "1.0.0" },
        }),
        send, receive,
    };
};
