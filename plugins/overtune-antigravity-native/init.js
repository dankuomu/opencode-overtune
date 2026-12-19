const plugin = require("@opencode/plugin");
const create = require("./acp");

module.exports = plugin.defineWindow(ctx => {
    const host = ctx.GetService("ExternalAgent");
    const { Process } = ctx.services;
    const runs = new Map();

    function close(token) {
        const run = runs.get(token);
        if (!run) return;
        runs.delete(token);
        run.child.Kill();
    }

    function start(token, command) {
        // Process.Output is chunked; JSON-RPC is newline delimited.
        const login = command.type === "login";
        const child = Process.Spawn({
            program: command.program,
            args: login ? ["acp", "--login"] : ["acp"],
            cwd: command.directory,
            keepStdin: !login,
            ...(login ? { timeout: 180 } : {}),
        });
        const run = { child, session: null };
        runs.set(token, run);
        function emit(event) {
            if (runs.get(token) !== run) return;
            if (!host.Emit(token, JSON.stringify(event)) || event.type === "error") close(token);
        }
        child.Exited.Connect(exit => {
            if (runs.get(token) !== run) return;
            runs.delete(token);
            host.Emit(token, JSON.stringify(login && exit.code === 0
                ? { type: "signedIn" } : { type: "error", reason: "connection" }));
        });
        if (login) return;

        const write = packet => {
            if (!child.Write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n"))
                emit({ type: "error", reason: "connection" });
        };
        run.session = create(command, write, emit);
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
        run.session.initialize();
    }

    host.Register("Antigravity", "agy", "https://antigravity.google/docs/cli/", "Google", (token, input) => {
        try {
            const command = JSON.parse(input);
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
