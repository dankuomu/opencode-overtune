const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CARD = { grow: 1, w: 0, minW: 0, pad: 9, gap: 6, radius: 8, fill: "surface-1", align: "center" };
const KEYS = [["openrouter", "OpenRouter"], ["deepseek", "DeepSeek"]];

module.exports = plugin.defineWindow(ctx => {
    const { Server, Servers, Dialog, Commands, Composer, I18n } = ctx.services;
    let external;
    try { external = ctx.GetService("ExternalAgent"); } catch { /* Older Desktop or web. */ }
    const changed = ctx.CreateSignal();
    Server.OnEvent("external-agent.changed").Connect(() => changed.Fire());
    const t = key => I18n.T(key);
    const custom = require("./servers")(ctx, changed, t);
    const editors = { openrouter: ctx.CreateEditor(""), deepseek: ctx.CreateEditor("") };
    let server_form = "closed";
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
        const groups = {};
        for (const source of sources) {
            try {
                let res = await Server.RpcAsync("overtune-quotas", "quotas", { source }, { server });
                // A server started by an older Desktop may still own the previous RPC.
                if (res.json?.type === "rpc.unavailable" && quotas === request) {
                    res = await Server.RpcAsync("opencode-daily", "quotas", { source }, { server });
                }
                if (quotas !== request) return;
                const output = res.json?.output;
                groups[source] = output?.state === "stale" ? null : output?.groups?.[0];
            } catch {
                groups[source] = null;
            }
        }
        if (quotas !== request) return;
        quotas = { kind: "ready", server, sources, groups, timer: task.delay(60, invalidate) };
        changed.Fire();
    }

    function rings(source) {
        const data = quotas.kind === "ready" ? quotas.groups[source] : null;
        const now = Date.now();
        const windows = (data?.windows || []).filter(item => item.reset > now && Number.isFinite(item.left))
            .sort((a, b) => a.minutes - b.minutes);
        if (!windows.length) return ui.text(t("connected"), { size: 12, color: "text-weak" });
        return ui.row({ gap: 5, align: "center", wrap: true }, [
            ui.text(data.origin === "codex-cli" ? "Codex CLI" : t("used"), { size: 11, color: "text-weak" }),
            ...windows.map(({ minutes, left }) => {
                const used = Math.round((100 - left) * 10) / 10;
                const period = minutes === 300 ? t("hours") : minutes === 10080 ? t("week") :
                    minutes >= 40320 ? t("month") : I18n.Number(minutes) + " min";
                const hint = period + " · " + t("used") + " " + I18n.Number(used) + "%"
                    + (data.origin === "codex-cli" ? " · Workspace not verified" : "");
                return ui.row({ gap: 3, align: "center", label: hint, help: hint }, [
                    ui.progressCircle({ size: 16, percentage: used, progress: "text-strong" }),
                    ui.text(period, { size: 11 }),
                ]);
            }),
        ]);
    }

    function brand(name) {
        return ui.row({ gap: 6, align: "center" }, [
            ui.icon("overtune-models-setup:" + name.toLowerCase(), { size: 16, color: name === "Claude" ? "#d98461" : name === "DeepSeek" ? "status-info" : "icon-base" }),
            ui.text(name, { size: 13, weight: "medium" }),
        ]);
    }

    function nativeSubscription(groups) {
        const content = [brand("Antigravity"), ui.box({ grow: 1 })];
        if (!groups?.length) content.push(ui.text(t("connected"), { size: 12, color: "status-success" }));
        else {
            content.push(ui.text(t("used"), { size: 11, color: "text-weak" }));
            for (const group of groups) {
                const gemini = group.id === "gemini";
                if (!gemini) content.push(ui.box({ w: 1, h: 14, fill: "border-base" }));
                content.push(ui.icon("overtune-models-setup:" + (gemini ? "gemini" : "claude"),
                    { size: 14, color: gemini ? "#85baff" : "#ec936e" }));
                for (const w of group.windows) {
                    const period = w.minutes === 300 ? t("hours") : t("week");
                    const valid = Number.isFinite(w.left) && (!w.reset || w.reset > Date.now());
                    const used = valid ? Math.round((100 - w.left) * 100) / 100 : null;
                    const hint = group.name + " · " + period + " · " + t("used") + " " +
                        (valid ? I18n.Number(used) + "%" : "—");
                    content.push(ui.row({ gap: 3, align: "center", label: hint, help: hint }, [
                        valid ? ui.progressCircle({ size: 16, percentage: used, progress: "text-strong" })
                            : ui.text("—", { size: 11, color: "text-weak" }),
                        ui.text(period, { size: 11 }),
                    ]));
                }
            }
        }
        return ui.row({ ...CARD, key: "Antigravity", w: "full", minH: 40, wrap: true, py: 6 }, content);
    }

    function subscription(view, name, integration, source) {
        const native = !source && external?.Snapshot?.("overtune-antigravity-native");
        if (native) return nativeSubscription(native.groups);
        const content = [brand(name)];
        if (!source) content.push(ui.button({ text: t("login"), size: "small", disabled: !Server.IsLocal() || !Server.CanWrite() || !external?.Available("overtune-antigravity-native"),
            onPress: view.Handler(() => {
                Dialog.Close();
                Commands.Run("overtune-antigravity-native.connect");
            }) }));
        else if (integration.connected) content.push(rings(source));
        else content.push(ui.button({ text: t("login"), size: "small", disabled: !integration.available || !Server.CanWrite(),
            onPress: view.Handler(() => {
                Dialog.Close();
                Commands.Run("provider.connect", integration.id);
            }) }));
        return ui.row({ ...CARD, key: name, ...(source ? {} : { w: "full" }), minW: integration?.connected ? 235 : 192, minH: 40,
            py: 6, justify: "between" }, content);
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
            server_form = "closed";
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
        if (props.quota) return rings(props.quota === "openai" ? "codex" : "claude");
        const heading = key => ui.text(t(key), { size: 12, color: "text-weak", wrap: true });
        const rows = [
            ui.text(t("title"), { size: 14, weight: "medium" }),
            ui.text(t("description"), { size: 12, color: "text-weak", wrap: true }),
            heading("subscriptions"),
            ui.row({ gap: 7, w: "full", wrap: true }, [
                subscription(view, "OpenAI", openai, "codex"),
                subscription(view, "Claude", claude, "claude"),
            ]),
            subscription(view, "Antigravity"),
            heading("keys"),
        ];
        const connected = [];
        for (const [id, name] of KEYS) {
            const item = info(id);
            if (item.connections?.some(c => !c.status)) {
                connected.push(ui.row({ ...CARD, key: id, minW: 208 }, [brand(name), ui.box({ grow: 1 }),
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
        if (connected.length) rows.push(ui.row({ gap: 7, w: "full", wrap: true }, connected));
        if (saving.kind === "error") rows.push(ui.text(t("failed"), { size: 12, color: "status-danger" }));
        const expanded = server_form === "open";
        rows.push(ui.row({ key: "server-disclosure", role: "button", label: t("servers"), w: "full",
            align: "center", pad: 10, gap: 7, radius: 8, fill: "surface-1", hover: "surface-hover",
            onPress: view.Handler(() => {
                server_form = expanded ? "closed" : "open";
                changed.Fire();
            }),
        }, [
            ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
            ui.text(t("servers"), { size: 13, grow: 1, minW: 0, wrap: true }),
        ]));
        if (expanded) rows.push(heading("serverHint"), custom.render(view));
        return ui.col({ w: "full", gap: 7 }, rows);
    }

    ctx.AddSlot({ id: "home", at: "home.main", render });
    ctx.AddSlot({ id: "draft", at: "new-session.composer.after", render });
    ctx.AddDialog({ id: "setup", title: t("title"), size: "large",
        onDismiss: () => {
            server_form = "closed";
            for (const [id] of KEYS) editors[id].SetText("");
            custom.reset();
        },
        render: (view, props) =>
        ui.col({ w: "full", pad: 16, gap: 12, scrollY: true }, [render(view, props),
            ui.button({ text: t("other"), variant: "ghost", onPress: view.Handler(() => {
                Dialog.Close();
                Commands.Run("provider.connect");
            }) })]) });
    ctx.AddCommand({ id: "open", title: t("title"), run: () => Dialog.Open("setup") });
    for (const event of ["integration.updated", "credential.", "config.updated", "plugin.updated"]) Server.OnEvent(event).Connect(invalidate);
    Server.Connected.Connect(invalidate);
});
