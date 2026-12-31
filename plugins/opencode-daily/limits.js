const ui = require("@opencode/ui");

module.exports = ctx => {
    const { Server, Servers, Composer, Layout, I18n, Store } = ctx.services;
    const enabled = Store.Value("showQuotaRings", true);
    const headerScope = Store.Value("quotaHeaderScope", "all");
    const reset_icon = Store.Value("quotaResetIcon", "none");
    const changed = ctx.CreateSignal();
    const entries = new Map();
    const planner = require("./planner")(ctx, changed);
    const planKey = (server, account) => JSON.stringify([server, "codex", account, 10080]);
    const isCli = result => result.groups.some(group => group.origin === "codex-cli");
    const names = { codex: "OpenAI", claude: "Claude", antigravity: "Antigravity", kimi: "Kimi" };
    let version = 0;
    const nativeId = "overtune-antigravity-native";
    let external;
    try { external = ctx.GetService("ExternalAgent"); } catch { /* Web or older desktop */ }
    Server.OnEvent("external-agent.changed").Connect(() => changed.Fire());
    let wake;
    let afterTurn;
    let nextTurnRefresh = 0;
    Server.OnEvent("external-agent.finished").Connect(() => {
        if (afterTurn) return;
        afterTurn = task.delay(Math.max(1, (nextTurnRefresh - Date.now()) / 1000), () => {
            afterTurn = null;
            nextTurnRefresh = Date.now() + 60000;
            native(true);
            changed.Fire();
        });
    });
    ctx.Disposing.Connect(() => { if (afterTurn) task.cancel(afterTurn); });
    function native(force = false) {
        if (!external?.Snapshot) return;
        const snapshot = external.Snapshot(nativeId, force);
        if (!snapshot && !wake && !force) external.Snapshot(nativeId, true);
        if (!wake) wake = task.delay(60, () => {
            wake = null;
            changed.Fire();
        });
        return snapshot;
    }
    ctx.Disposing.Connect(() => { if (wake) task.cancel(wake); });

    function refresh() {
        for (const [key, entry] of entries) {
            if (entry.kind !== "scheduled") continue;
            task.cancel(entry.timer);
            entries.set(key, { kind: "due", result: entry.result });
        }
        changed.Fire();
    }

    function clear() {
        for (const entry of entries.values()) {
            if (entry.kind === "scheduled") task.cancel(entry.timer);
        }
        entries.clear();
    }

    function invalidate() {
        clear();
        version++;
        changed.Fire();
    }

    for (const event of ["integration.updated", "credential.", "config.updated", "plugin.updated"]) {
        Server.OnEvent(event).Connect(invalidate);
    }

    // The sidecar can answer before integrations and RPC handlers are registered.
    let startup;
    function recheck() {
        startup = null;
        version++;
        for (const [key, entry] of entries) {
            if (entry.kind !== "scheduled" || entry.result.groups.length) continue;
            task.cancel(entry.timer);
            entries.set(key, { kind: "due", result: entry.result });
        }
        changed.Fire();
    }
    function connected() {
        invalidate();
        if (startup) task.cancel(startup);
        startup = task.delay(3, recheck);
    }
    Server.Connected.Connect(connected);
    startup = task.delay(3, recheck);
    ctx.Disposing.Connect(() => { if (startup) task.cancel(startup); });
    ctx.Disposing.Connect(clear);
    Server.OnEvent("session.execution.succeeded").Connect(event => {
        const id = event.data?.sessionID || event.data?.data?.sessionID;
        if (id && id === ctx.services.Sessions.Routed()?.id) refresh();
    });

    function schedule(key, result, sync) {
        const now = Date.now();
        let next = sync;
        for (const group of result.groups) {
            for (const w of group.windows) {
                if (w.reset <= now) continue;
                sync = Math.min(sync, w.reset);
                next = Math.min(next, sync);
                if (w.minutes === 300) next = Math.min(next, now + ((w.reset - now) % 60000 || 60000));
            }
        }
        const timer = task.delay(Math.max(0.1, (next - now) / 1000), () => {
            if (entries.get(key) !== entry) return;
            if (Date.now() >= sync) entries.set(key, { kind: "due", result });
            else schedule(key, result, sync);
            changed.Fire();
        });
        const entry = { kind: "scheduled", result, timer };
        entries.set(key, entry);
    }

    async function load(key, request, server, directory, source, account) {
        const options = { server, directory, timeout: 15 };
        let output;
        try {
            let res = await Server.RpcAsync("overtune-quotas", "quotas", { source }, options);
            if (entries.get(key) !== request) return;
            if (source !== "kimi" && res.json?.type === "rpc.unavailable") {
                res = await Server.RpcAsync("opencode-daily", "quotas", { source }, options);
            }
            if (res.ok) output = res.json?.output;
        } catch {
            // Transport failures must not erase another subscription's measurements.
        }
        if (entries.get(key) !== request) return;
        const mismatch = output?.account && output.account !== account;
        const groups = !mismatch && Array.isArray(output?.groups)
            ? output.groups.filter(g => Array.isArray(g?.windows) && (!g.name || typeof g.name === "string"))
            : [];
        const retry = !output || output.state === "unavailable";
        const result = groups.length ? { kind: output.state === "stale" ? "stale" : "fresh", groups,
            at: output.account === account ? output.at : null }
            : retry && !mismatch && account && request.result.groups.length
                ? { kind: "stale", groups: request.result.groups }
                : { kind: "empty", groups: [] };
        const fresh = result.kind === "fresh";
        const sync = fresh && Number.isFinite(result.at) ? Math.max(Date.now() + 60000, result.at + 300000)
            : Date.now() + (fresh ? 300000 : 60000);
        schedule(key, result, sync);
        if (source === "codex" && fresh && result.at) {
            const weekly = model_windows(groups, "").find(w => w.minutes === 10080);
            if (weekly) planner.observe(planKey(server, account), weekly, result.at, isCli(result));
        }
        changed.Fire();
    }

    function model_windows(groups, model) {
        const name = model.toLowerCase().replace(/^antigravity-/, "");
        const group = groups.find(g => !g.name || name === g.name.toLowerCase())
            || groups.filter(g => name.startsWith(g.name.toLowerCase().replace(/\s+/g, "-") + "-"))
                .sort((a, b) => b.name.length - a.name.length)[0];
        if (!group) return [];
        const now = Date.now();
        return group.windows.filter(w => Number.isFinite(w.left) && w.reset > now)
            .sort((a, b) => a.minutes - b.minutes);
    }

    function source_of(provider, model) {
        if (provider === "openai") return "codex";
        if (provider === "kimi-code-plan-global") return "kimi";
        if (provider === "anthropic" || provider === "claude-agent") return "claude";
        if (provider === "antigravity" || (provider === "google" && model.startsWith("antigravity-"))) return "antigravity";
        return null;
    }

    function subscriptions(server, directory, active, snapshot) {
        const query = directory ? "?location%5Bdirectory%5D=" + Server.EncodeUri(directory) : "";
        function connected(id, method) {
            const info = Server.Resource("/api/integration/" + id + query, version, false, { server }).json?.data;
            const account = info?.connections?.find(c => c.type === "credential");
            return account?.method === method && !account.status ? account : null;
        }
        const sources = [];
        const codex = connected("openai", "oauth");
        const claude = connected("anthropic", "oauth") || connected("claude-agent", "external");
        const kimi = connected("kimi-code-plan-global", "key");
        if (codex?.id) sources.push(["codex", codex.id]);
        if (claude) sources.push(["claude", claude.id]);
        if (kimi?.id) sources.push(["kimi", kimi.id]);
        if (!snapshot && active === "antigravity") sources.push([active, null]);
        return sources;
    }

    function staleLabel() {
        return I18n.Locale().id === "ru" ? " · Устарело" : " · Stale";
    }

    function available(w) {
        return Number.isFinite(w.left) && (!w.reset || w.reset > Date.now());
    }

    function nativeBadge(view, snapshot, active) {
        const items = [ui.icon("overtune-models-setup:antigravity", { size: 15, color: "icon-base" })];
        if (snapshot.stale) items.push(ui.text("~", { size: 12, color: "text-weak" }));
        if (!snapshot.groups?.length) items.push(ui.text("—", { size: 11, color: "text-weak" }));
        for (const group of snapshot.groups || []) {
            const gemini = group.id === "gemini";
            if (!gemini) items.push(ui.box({ w: 1, h: 14, fill: "border-base" }));
            const pair = ui.row({ gap: 4, align: "center", label: group.name }, [
                ui.icon("overtune-models-setup:" + (gemini ? "gemini" : "claude"),
                    { size: 14, color: gemini ? "#85baff" : "#ec936e" }),
                ...group.windows.map(w => available(w) ? ring(w, active, true) :
                    ui.text("—", { size: 11, color: "text-weak" })),
            ]);
            items.push(ui.tooltip({ key: "native-" + group.id, side: "bottom" }, [pair,
                ui.col({ w: 244, gap: 8 }, [
                    ui.text("Antigravity · " + group.name + (snapshot.stale ? staleLabel() : ""), { size: 13, weight: "medium" }),
                    ...group.windows.map(meter),
                ]),
            ]));
        }
        return ui.row({ key: "quota-native", h: 26, px: 6, gap: 6, radius: 6, align: "center",
            fill: active ? "surface-hover" : "surface-1", hover: "surface-press",
            border: "border-base", borderWidth: 0.5, role: "button", label: "Antigravity · Gemini · Claude / GPT",
            onPress: view.Handler(() => Layout.OpenPanel("summary", { pane: "side" })),
        }, items);
    }

    function ring(w, active, labeled) {
        const circle = ui.progressCircle({ size: 16, percentage: spent(w), progress: "text-strong" });
        if (!labeled) return circle;
        const weekly = w.minutes === 10080;
        return ui.box({ w: 16, h: 16, center: true }, [
            circle,
            ui.box({ pin: { top: weekly ? 0 : 1.5, bottom: weekly ? 1 : 0, left: 0, right: 0 }, center: true }, [
                ui.text(weekly ? "w" : w.minutes >= 40320 ? "m" : "h", { size: 10.5, color: active ? "text-weak" : "text-weaker" }),
            ]),
        ]);
    }

    function trigger(view, source, windows, model, active, header, compact, result, plan) {
        const stale = result.kind === "stale";
        const name = names[source];
        const ru = I18n.Locale().id === "ru";
        const title = (isCli(result) ? "OpenAI · Codex CLI" : active && model ? name + " · " + model : name) + (stale ? staleLabel() : "");
        const items = [];
        if (header || !compact) {
            const color = active ? "icon-base" : "icon-weak";
            const icon = source === "kimi" ? "opencode-daily:kimi" : "overtune-models-setup:" + name.toLowerCase();
            items.push(ui.icon(icon, { size: 16, color, opacity: active ? 1 : 0.65 }));
        }
        if (!windows.length || stale) items.push(ui.text(windows.length ? "~" : "—", { size: 12, color: "text-weak" }));
        for (const w of windows) {
            items.push(ring(w, active, source === "kimi" || windows.length > 1));
            if (header && active && !compact && w.minutes === 300) {
                const icon = reset_icon.Get();
                if (icon !== "clock" && icon !== "reset") continue;
                const minutes = Math.max(0, Math.ceil((w.reset - Date.now()) / 60000));
                items.push(ui.icon("opencode-daily:" + icon, { size: 12, color: "icon-weak" }));
                items.push(ui.text(Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0"),
                    { size: 11, w: 26, tabular: true, color: "text-weak" }));
            }
        }
        const hint = source === "codex" ? "Open Quota Planner" : ru ? "Открыть все лимиты" : "View all limits";
        const selected = active;
        const button = ui.row({ key: "quota-" + source, h: 26, px: 6, gap: 5, align: "center", radius: 6,
            fill: selected ? "surface-hover" : undefined,
            border: selected ? "border-base" : undefined, borderWidth: 0.5,
            hover: selected ? "surface-press" : "surface-hover", role: "button",
            label: title + (selected ? (ru ? " · Активная подписка" : " · Active subscription") : "") + " · " + hint,
            onPress: view.Handler(() => {
                Layout.OpenPanel("summary", { pane: "side" });
            }),
        }, items);
        return ui.tooltip({ key: "limits-" + source, side: header ? "bottom" : "top" }, [button,
            ui.col({ w: 256, gap: 9 }, [
                ui.text(title, { size: 13, weight: "semibold", fadeOut: true }),
                ...windows.map(w => meter(w, source)),
                isCli(result) ? ui.text("Workspace not verified", { size: 11, color: "text-weak" }) : null,
                plan,
                ui.text(hint, { size: 11, color: "text-weak" }),
            ]),
        ]);
    }

    function render(view, props) {
        const header = !!props.sessionId;
        if (header && !props.overtune) return null;
        const toolbar = props.width != null && !header;
        if (toolbar && (props.overtuneHeader || !ctx.services.Sessions.Routed())) return null;
        changed.Version();
        const server = Servers.Current();
        if (!server || !Server.IsLive()) {
            clear();
            return null;
        }
        if (!enabled.Get()) return null;
        const picked = Composer.Model();
        const model = picked?.modelId || props.model || "";
        const provider = picked?.providerId || props.provider;
        const active = provider === nativeId ? "antigravity" : source_of(provider, model);
        const activeOnly = toolbar || (header && headerScope.Get() === "active");
        const snapshot = !header || !activeOnly || active === "antigravity" ? native() : null;
        const directory = props.directory || Composer.Directory();
        const sources = subscriptions(server, directory, active, snapshot);
        const buttons = [];
        for (const [source, account] of sources) {
            if (activeOnly && source !== active) continue;
            const result = read(server, directory, source, account);
            const windows = model_windows(result.groups, model);
            if (toolbar && props.width < 54 && windows.length > 1) continue;
            const plan = source === "codex" ? planner.summary(planKey(server, account), result) : null;
            buttons.push(trigger(view, source, windows, model, source === active, header, toolbar || props.compact, result, plan));
        }
        if (snapshot && !toolbar) buttons.push(nativeBadge(view, snapshot, active === "antigravity"));
        if (!buttons.length) return null;
        return ui.row({ key: "quota-rings", gap: 4, align: "center", wrap: !header }, buttons);
    }

    ctx.AddSlot({ id: "limits", at: "composer.toolbar", render });
    ctx.AddSlot({ id: "home-limits", at: "home.main", order: -5, render });
    ctx.AddSlot({ id: "draft-limits", at: "new-session.composer.after", render });
    ctx.AddSlot({ id: "session-limits", at: "session.header", order: 5, render });

    function spent(window) {
        return Math.round((100 - window.left) * 100) / 100;
    }

    function meter(window, source) {
        const ru = I18n.Locale().id === "ru";
        const amount = available(window) ? spent(window) : null;
        const minutes = Math.ceil((window.reset - Date.now()) / 60000);
        const hours = Math.floor(minutes / 60);
        const time = hours >= 24
            ? Math.floor(hours / 24) + (ru ? " д " : "d ") + (hours % 24) + (ru ? " ч" : "h")
            : (hours ? hours + (ru ? " ч " : "h ") : "") + (minutes % 60) + (ru ? " мин" : "m");
        const title = window.minutes === 10080 ? (ru ? "Неделя" : "Week") :
            window.minutes === 300 ? (ru ? "5 часов" : "5 hours") :
            window.minutes >= 40320 ? (ru ? "Месяц" : "Month") : window.minutes + (ru ? " мин" : " min");
        return ui.col({ grow: 1, gap: 4 }, [
            ui.row({ justify: "between", align: "center", w: "full" }, [
                ui.text(title, { size: 11, color: "text-weak" }),
                ui.text(amount == null ? "—" : (ru ? "Израсходовано " : "Used ") + I18n.Number(amount) + "%", { size: 12, weight: "semibold", tabular: true, noWrap: true }),
            ]),
            ui.box({ w: "full", h: 5, radius: 3, fill: "surface-4" }, [
                amount > 0 ? ui.box({ w: amount + "%", h: 5, radius: 3, fill: "text-strong" }) : null,
            ]),
            window.reset && amount != null ? ui.text((ru ? "Сброс через " : "Resets in ") + time, { size: 10, color: "text-weak" }) :
                source === "native" ? ui.text(ru ? "Время сброса не указано" : "Reset time unavailable", { size: 10, color: "text-weak" }) : null,
            source === "kimi" && amount != null ? ui.text((ru ? "Осталось " : "Remaining ") + I18n.Number(window.left) + "% · " + I18n.Date(window.reset, "monthDayTime"),
                { size: 10, color: "text-weak" }) : null,
        ]);
    }

    function read(server, directory, source, account) {
        const key = JSON.stringify([server, directory, source, account]);
        const entry = entries.get(key);
        if (entry && entry.kind !== "due") return entry.result;
        // Separate the two visible surfaces, but never accumulate a project's history.
        if (!entry && entries.size >= 9) {
            const oldest = entries.keys().next().value;
            const evicted = entries.get(oldest);
            if (evicted.kind === "scheduled") task.cancel(evicted.timer);
            entries.delete(oldest);
        }
        const request = { kind: "loading", result: entry?.result || { kind: "loading", groups: [] } };
        entries.set(key, request);
        void load(key, request, server, directory, source, account);
        return request.result;
    }

    function panel(props) {
        changed.Version();
        const server = Servers.Current();
        if (!server || !Server.IsLive()) return null;
        const picked = Composer.Model();
        const active = source_of(picked?.providerId, picked?.modelId || "");
        const directory = props.directory || Composer.Directory();
        const snapshot = native();
        const sources = subscriptions(server, directory, active, snapshot);
        const ru = I18n.Locale().id === "ru";
        const cards = [];
        let plan;
        for (const [source, account] of sources) {
            const result = read(server, directory, source, account);
            if (source === "codex") plan = planner.panel(planKey(server, account), result, isCli(result));
            const name = isCli(result) ? "OpenAI · Codex CLI" : names[source];
            const before = cards.length;
            for (const group of result.groups) {
                const windows = group.windows.filter(w => w.reset > Date.now() && Number.isFinite(w.left));
                if (!windows.length) continue;
                const meters = windows.map(w => meter(w, source));
                cards.push(ui.col({ w: "full", pad: 10, gap: 7, fill: "surface-1", radius: 10 }, [
                    ui.text((group.name ? name + " · " + group.name : name) + (result.kind === "stale" ? staleLabel() : ""), { size: 13, weight: "medium" }),
                    props.width < 380 || windows.length > 2
                        ? ui.col({ w: "full", gap: 8 }, meters)
                        : ui.row({ w: "full", gap: 16 }, meters),
                ]));
            }
            if (cards.length === before) {
                const label = result.kind === "loading" ? (ru ? "Загрузка…" : "Loading…") : (ru ? "Нет данных" : "No data");
                cards.push(ui.text(name + " · " + label, { size: 12, color: "text-weak" }));
            }
        }
        if (snapshot) {
            const content = [ui.row({ gap: 7, align: "center" }, [
                ui.icon("overtune-models-setup:antigravity", { size: 17, color: "icon-base" }),
                ui.text("Antigravity" + (snapshot.stale ? staleLabel() : snapshot.groups?.length ? "" : " · —"), { size: 15, weight: "semibold" }),
            ])];
            for (const group of snapshot.groups || []) {
                if (content.length > 1) content.push(ui.box({ w: "full", h: 1, fill: "border-base" }));
                const gemini = group.id === "gemini";
                content.push(ui.row({ gap: 6, align: "center" }, [
                    ui.icon("overtune-models-setup:" + (gemini ? "gemini" : "claude"),
                        { size: 14, color: gemini ? "#85baff" : "#ec936e" }),
                    ui.text(group.name, { size: 13, weight: "medium" }),
                ]));
                content.push(...group.windows.map(window => meter(window, "native")));
            }
            cards.push(ui.col({ w: "full", pad: 14, gap: 10, fill: "surface-1", radius: 10,
                border: "border-base", borderWidth: 1 }, content));
        }
        const empty = ru ? "Нет данных о лимитах" : "No quota data";
        return ui.col({ w: "full", gap: 8 }, [
            ui.text(ru ? "Лимиты подписок" : "Subscription limits", { size: 13, weight: "semibold" }),
            ...cards,
            cards.length ? null : ui.text(empty, { size: 11, color: "text-weak" }),
            plan,
        ]);
    }

    return { panel, invalidate: () => { native(true); refresh(); } };
};
