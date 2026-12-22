const plugin = require("@opencode/plugin");
const create = require("./acp");

module.exports = plugin.defineWindow(ctx => {
    const host = ctx.GetService("ExternalAgent");
    const Process = ctx.GetService("Process");
    const runs = new Map();
    const env = { OPENCODE_PROCESS_MINIMAL_ENV: "1" };
    const catalog = ctx.services.Store.Value("catalog", { choices: [] });
    const groups = require("./usage");

    // `agy models` lists effort variants, whereas ACP selects the base model and effort separately.
    // Collapse a suffix only if both the identifier and display name agree.
    async function refreshCatalog(program, saved) {
        const info = await Process.RunAsync({ env, program, args: ["--version"], timeout: 3 });
        const version = info.ok && info.stdout.trim();
        if (!version || version.length > 80 || saved.version === version) return;
        const result = await Process.RunAsync({ env, program, args: ["models"], timeout: 8 });
        if (!result.ok) return;
        const models = new Map();
        for (const line of result.stdout.trim().split("\n")) {
            const parts = line.trim().split("\t");
            if (parts.length !== 2 || !parts[0] || !parts[1]) return;
            let [id, name] = parts;
            for (const level of ["Low", "Medium", "High", "XHigh"]) {
                const suffix = " (" + level + ")";
                if (id.endsWith("-" + level.toLowerCase()) && name.endsWith(suffix)) {
                    id = id.slice(0, -level.length - 1);
                    name = name.slice(0, -suffix.length);
                    break;
                }
            }
            if (!id || !name || models.size >= 128) return;
            models.set(id, name);
        }
        if (!models.size) return;
        const current = models.has(saved.current) ? saved.current : Array.from(models.keys())[0];
        return { version, current, choices: Array.from(models.entries()), controls: saved.controls };
    }
    async function status(token, program) {
        const saved = catalog.Get();
        const send = event => host.Emit(token, JSON.stringify(event));
        if (!saved.choices?.length) return send({ type: "disconnected" });
        let usage;
        try {
            const auth = await Process.RunAsync({ env, program, args: ["login", "--status"], timeout: 8 });
            if (auth.code === 1) {
                if (send({ type: "disconnected" })) catalog.Set({ choices: [] });
                return;
            }
            if (auth.ok) {
                if (!send({ type: "catalog", current: saved.current, choices: saved.choices, controls: saved.controls })) return;
                try {
                    const fresh = await refreshCatalog(program, saved);
                    if (fresh && send({ type: "catalog", refreshed: true, ...fresh })) catalog.Set(fresh);
                } catch { /* Keep the last known catalog; quota refresh is independent. */ }
                const result = await Process.RunAsync({ env, program, args: ["usage", "--json"], timeout: 20 });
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
            if (event.reason === "checkAuth") {
                close(token);
                Process.RunAsync({ env, program: command.program, args: ["login", "--status"], timeout: 8 })
                    .then(result => host.Emit(token, JSON.stringify({ type: "error", reason: result.code === 1 ? "login" : "connection" })))
                    .catch(() => host.Emit(token, JSON.stringify({ type: "error", reason: "connection" })));
                return;
            }
            if (!host.Emit(token, JSON.stringify(event))) return close(token);
            if (event.type === "ready" && event.choices.length) {
                // Keep model names only, never the ACP session or sign-in data.
                catalog.Set({ version: catalog.Get().version, current: event.current, choices: event.choices.slice(0, 128), controls: event.controls });
            }
            if (event.type === "error") {
                if (event.reason === "login" || event.reason === "forbidden") catalog.Set({ choices: [] });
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
            env,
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
                    if (line.length > 4 * 1024 * 1024) return emit({ type: "error", reason: "protocol" });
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
                const probe = Process.Spawn({ env, program: command.program, args: ["acp", "--help"], timeout: 5 });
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
