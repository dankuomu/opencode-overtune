const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CARD = { grow: 1, w: 0, minW: 0, pad: 9, gap: 6, radius: 8, fill: "surface-1", align: "center" };
const KEYS = [["openrouter", "OpenRouter"], ["deepseek", "DeepSeek"]];

module.exports = plugin.defineWindow(ctx => {
    const { Server, Servers, Dialog, Commands, Composer, I18n } = ctx.services;
    const changed = ctx.CreateSignal();
    const t = key => I18n.T(key);
    const custom = require("./servers")(ctx, changed, t);
    const editors = { openrouter: ctx.CreateEditor(""), deepseek: ctx.CreateEditor("") };
    let scope;
    let saving = { kind: "idle" };
    let quotas = { kind: "idle" };
    let version = 0;

    function invalidate() {
        if (quotas.kind === "ready") task.cancel(quotas.timer);
        quotas = { kind: "idle" };
        version++;
        changed.Fire();
    }

    async function refresh(server, sources) {
        const request = { kind: "loading", server, sources };
        quotas = request;
        const windows = {};
        for (const source of sources) {
            try {
                const res = await Server.RpcAsync("opencode-daily", "quotas", { source }, { server });
                if (quotas !== request) return;
                windows[source] = res.json?.output?.groups?.[0]?.windows || [];
            } catch {
                windows[source] = [];
            }
        }
        if (quotas !== request) return;
        quotas = { kind: "ready", server, sources, windows, timer: task.delay(60, invalidate) };
        changed.Fire();
    }

    function rings(source, inline = false) {
        const data = quotas.kind === "ready" ? quotas.windows[source] : null;
        const now = Date.now();
        const windows = [300, 10080].map(minutes => data?.find(item =>
            item.minutes === minutes && item.reset > now && Number.isFinite(item.left)
        )).filter(Boolean);
        if (!windows.length) return ui.text(t("connected"), { size: 12, color: "text-weak" });
        return ui.row({ gap: 8, align: "center" }, windows.map(({ minutes, left }) => {
            const label = t(minutes === 300 ? "hours" : "week");
            const color = left <= 10 ? "status-danger" : minutes === 300 ? "avatar-cyan" : "avatar-purple";
            const values = [ui.text(label, { size: 11, color: "text-weak" }),
                ui.text(Math.round(left) + "%", { size: 12 })];
            return ui.row({ gap: 4, align: "center" }, [
                ui.progressCircle({ size: 18, strokeWidth: 3, percentage: left, track: "surface-4", progress: color }),
                ...(inline ? values : [ui.col({ gap: 1 }, values)]),
            ]);
        }));
    }

    function brand(name) {
        return ui.row({ gap: 6, align: "center" }, [
            ui.icon("overtune-models-setup:" + name.toLowerCase(), { size: 16, color: name === "Claude" ? "#d98461" : name === "DeepSeek" ? "status-info" : "icon-base" }),
            ui.text(name, { size: 13, weight: "medium" }),
        ]);
    }

    function subscription(view, name, integration, source) {
        const content = [brand(name)];
        if (!source) content.push(ui.text(t("soon"), { size: 12, color: "text-weak" }));
        else if (integration.connected) content.push(rings(source));
        else content.push(ui.button({ text: t("login"), size: "small", disabled: !integration.available || !Server.CanWrite(),
            onPress: view.Handler(() => {
                Dialog.Close();
                Commands.Run("provider.connect", integration.id);
            }) }));
        return ui.col({ ...CARD, key: name, justify: "center" }, content);
    }

    async function save_key(id, server, directory) {
        const key = editors[id].Text().trim();
        if (saving.kind === "saving" || Servers.Current() !== server || !Server.CanWrite()) return;
        if (!key) {
            editors[id].Focus();
            return;
        }
        const request = { kind: "saving", id };
        saving = request;
        changed.Fire();
        try {
            const res = await Server.RequestAsync("POST", "/api/integration/" + id + "/connect/key", { key }, { server, directory });
            if (saving !== request) return;
            if (res.ok) {
                editors[id].SetText("");
                saving = { kind: "idle" };
                invalidate();
            } else saving = { kind: "error", id };
        } catch {
            if (saving === request) saving = { kind: "error", id };
        }
        changed.Fire();
    }

    function render(view, props) {
        changed.Version();
        const server = Servers.Current();
        const directory = props.directory || Composer.Directory();
        if (server !== scope) {
            scope = server;
            for (const [id] of KEYS) editors[id].SetText("");
            custom.reset();
            saving = { kind: "idle" };
            invalidate();
        }
        function info(id) {
            if (!server || !Server.IsLive()) return {};
            const query = directory ? "?location%5Bdirectory%5D=" + Server.EncodeUri(directory) : "";
            return Server.Resource("/api/integration/" + id + query, version, false, { server }).json?.data || {};
        }
        function plan(id, method) {
            const item = info(id);
            const active = item.connections?.find(c => c.type === "credential");
            return { id, available: item.methods?.some(m => m.type === method),
                connected: !active?.status && active?.method === method };
        }
        const openai = plan("openai", "oauth");
        const anthropic = plan("anthropic", "oauth");
        const agent = plan("claude-agent", "external");
        const claude = anthropic.connected || (!agent.connected && anthropic.available) ? anthropic : agent;
        const sources = [];
        if (openai.connected) sources.push("codex");
        if (claude.connected) sources.push("claude");
        if (quotas.kind !== "idle" && quotas.sources.join() !== sources.join()) {
            if (quotas.kind === "ready") task.cancel(quotas.timer);
            quotas = { kind: "idle" };
        }
        if (sources.length && quotas.kind === "idle") void refresh(server, sources);
        if (props.quota) return rings(props.quota === "openai" ? "codex" : "claude", true);
        const heading = key => ui.text(t(key), { size: 12, color: "text-weak" });
        const rows = [heading("subscriptions"), ui.row({ gap: 7, w: "full" }, [
            subscription(view, "OpenAI", openai, "codex"),
            subscription(view, "Claude", claude, "claude"),
            subscription(view, "Antigravity"),
        ]), heading("keys")];
        const connected = [];
        for (const [id, name] of KEYS) {
            const item = info(id);
            if (item.connections?.some(c => !c.status)) {
                connected.push(ui.row({ ...CARD, key: id }, [brand(name), ui.box({ grow: 1 }),
                    ui.text(t("connected"), { size: 12, color: "status-success" })]));
                continue;
            }
            const save = view.Handler(() => save_key(id, server, directory));
            const busy = saving.kind === "saving";
            rows.push(ui.row({ ...CARD, grow: 0, w: "full", key: id }, [
                ui.box({ w: 111 }, [brand(name)]),
                ui.field({ key: id + "-key", editor: editors[id], secure: true, label: name + " API key",
                    placeholder: t("apiKey"), minW: 0, grow: 1, disabled: busy, onSubmit: save }),
                ui.button({ text: t(busy && saving.id === id ? "working" : "connect"), size: "small",
                    disabled: busy || !item.methods?.some(m => m.type === "key") || !Server.CanWrite(), onPress: save }),
            ]));
        }
        if (connected.length) rows.push(ui.row({ gap: 7, w: "full" }, connected));
        if (saving.kind === "error") rows.push(ui.text(t("failed"), { size: 12, color: "status-danger" }));
        rows.push(heading("servers"), custom.render(view));
        return ui.col({ w: "full", gap: 7 }, rows);
    }

    ctx.AddSlot({ id: "home", at: "home.main", render });
    ctx.AddSlot({ id: "draft", at: "new-session.composer.after", render });
    ctx.AddDialog({ id: "setup", title: t("title"), size: "large",
        onDismiss: () => {
            for (const [id] of KEYS) editors[id].SetText("");
            custom.reset();
        },
        render: (view, props) =>
        ui.col({ w: "full", pad: 16, gap: 12 }, [ui.text(t("title"), { weight: "medium" }), render(view, props),
            ui.button({ text: t("other"), variant: "ghost", onPress: view.Handler(() => {
                Dialog.Close();
                Commands.Run("provider.connect");
            }) })]) });
    ctx.AddCommand({ id: "open", title: t("title"), run: () => Dialog.Open("setup") });
    for (const event of ["integration.updated", "credential.", "config.updated"]) Server.OnEvent(event).Connect(invalidate);
    Server.Connected.Connect(invalidate);
});
