const plugin = require("@opencode/plugin");
const create = require("./acp");

module.exports = plugin.defineWindow(ctx => {
    const host = ctx.GetService("ExternalAgent");
    const Process = ctx.GetService("Process");
    const runs = new Map();
    const catalog = ctx.services.Store.Value("catalog", { choices: [] });
    const groups = require("./usage");

    async function status(token, program) {
        const saved = catalog.Get();
        const send = event => host.Emit(token, JSON.stringify(event));
        if (!saved.choices?.length) return send({ type: "disconnected" });
        let usage;
        try {
            const auth = await Process.RunAsync({ program, args: ["login", "--status"], timeout: 8 });
            if (auth.code === 1) {
                if (send({ type: "disconnected" })) catalog.Set({ choices: [] });
                return;
            }
            if (auth.ok) {
                if (!send({ type: "catalog", current: saved.current, choices: saved.choices })) return;
                const result = await Process.RunAsync({ program, args: ["usage", "--json"], timeout: 20 });
                if (result.ok) usage = JSON.parse(result.stdout).command?.data;
            }
        } catch { /* Never log CLI output or derive usage from a failed request. */ }
        send({ type: "status", groups: groups(usage) });
    }

    function close(token) {
        const run = runs.get(token);
        if (!run) return;
        runs.delete(token);
        run.child.Kill();
    }

    function start(token, command) {
        const login = command.type === "login";
        const run = { child: null, session: null };
        function emit(event) {
            if (runs.get(token) !== run) return;
            if (!host.Emit(token, JSON.stringify(event))) return close(token);
            if (event.type === "ready" && event.choices.length) {
                // Keep model names only, never the ACP session or sign-in data.
                catalog.Set({ current: event.current, choices: event.choices.slice(0, 128) });
            }
            if (event.type === "error") {
                if (event.reason === "login") catalog.Set({ choices: [] });
                close(token);
            }
        }
        // Spawn queues the process. Write is only safe after the first ACP response.
        let stdin = "";
        if (!login) {
            run.session = create(command, packet => {
                const line = JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n";
                if (!run.child) stdin += line;
                else if (!run.child.Write(line)) emit({ type: "error", reason: "connection" });
            }, emit);
            run.session.initialize();
        }
        const child = Process.Spawn({
            program: command.program,
            args: login ? ["acp", "--login"] : ["acp"],
            cwd: command.directory,
            stdin,
            keepStdin: !login,
            ...(login ? { timeout: 180 } : {}),
        });
        run.child = child;
        runs.set(token, run);
        child.Exited.Connect(exit => {
            if (runs.get(token) !== run) return;
            runs.delete(token);
            host.Emit(token, JSON.stringify(login && exit.code === 0
                ? { type: "signedIn" } : { type: "error", reason: "connection" }));
        });
        if (login) return;

        // Process.Output is chunked; JSON-RPC is newline delimited.
        let buffer = "";
        child.Output.Connect((stream, text) => {
            if (stream !== "stdout" || runs.get(token) !== run) return;
            try {
                const lines = (buffer + text).split("\n");
                buffer = lines.pop();
                if (buffer.length > 4 * 1024 * 1024) return emit({ type: "error", reason: "protocol" });
                for (const line of lines) {
                    if (line.trim()) run.session.receive(JSON.parse(line));
                }
            } catch {
                emit({ type: "error", reason: "protocol" });
            }
        });
    }

    host.Register("Antigravity", "agy", "https://antigravity.google/docs/cli/", "Google", (token, input) => {
        try {
            const command = JSON.parse(input);
            if (command.type === "status") return void status(token, command.program);
            if (command.type === "close") return close(token);
            if (command.type === "open" || command.type === "login") {
                const probe = Process.Spawn({ program: command.program, args: ["acp", "--help"], timeout: 5 });
                const run = { child: probe };
                runs.set(token, run);
                probe.Exited.Connect(exit => {
                    if (runs.get(token) !== run) return;
                    runs.delete(token);
                    if (exit.code !== 0) return host.Emit(token, JSON.stringify({ type: "error", reason: "unsupported" }));
                    try { start(token, command); } catch {
                        host.Emit(token, JSON.stringify({ type: "error", reason: "connection" }));
                    }
                });
                return;
            }
            const session = runs.get(token)?.session;
            if (!session) throw new Error("No running agent");
            session.send(command);
        } catch {
            close(token);
            host.Emit(token, JSON.stringify({ type: "error", reason: "connection" }));
        }
    });
    ctx.Disposing.Connect(() => {
        for (const token of Array.from(runs.keys())) close(token);
    });
    ctx.AddCommand({ id: "connect", title: "Antigravity", run: () => host.Connect() });
});
