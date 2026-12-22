const ui = require("@opencode/ui");

module.exports = ctx => {
    const { Server, Servers, Composer, Layout, I18n, Store } = ctx.services;
    const enabled = Store.Value("showQuotaRings", true);
    const reset_icon = Store.Value("quotaResetIcon", "none");
    const changed = ctx.CreateSignal();
    let state = { kind: "idle" };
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
        const snapshot = external?.Snapshot?.(nativeId, force);
        if (snapshot && !wake) wake = task.delay(60, () => {
            wake = null;
            changed.Fire();
        });
        return snapshot;
    }
    ctx.Disposing.Connect(() => { if (wake) task.cancel(wake); });

    function clear() {
        if (state.kind === "ready") task.cancel(state.timer);
        state = { kind: "idle" };
    }

    function invalidate() {
        clear();
        version++;
        changed.Fire();
    }

    for (const event of ["integration.updated", "credential.", "config.updated", "plugin.updated"]) {
        Server.OnEvent(event).Connect(invalidate);
    }

    ctx.Disposing.Connect(clear);
    Server.OnEvent("session.execution.succeeded").Connect(event => {
        if (state.kind !== "ready") return;
        const id = event.data?.sessionID || event.data?.data?.sessionID;
        if (id && id === ctx.services.Sessions.Routed()?.id) {
            task.cancel(state.timer);
            expire();
        }
    });

    function expire() {
        state = { kind: "stale", server: state.server, key: state.key, data: state.data };
        changed.Fire();
    }

    function schedule(snapshot) {
        const now = Date.now();
        let sync = snapshot.sync;
        let wake = sync;
        for (const groups of Object.values(snapshot.data)) {
            for (const group of groups) {
                for (const w of group.windows) {
                    if (w.reset <= now) continue;
                    sync = Math.min(sync, w.reset);
                    wake = Math.min(wake, sync);
                    if (w.minutes === 300) wake = Math.min(wake, now + ((w.reset - now) % 60000 || 60000));
                }
            }
        }
        state = { ...snapshot, kind: "ready", timer: task.delay(Math.max(0.1, (wake - now) / 1000), () => {
            if (state.kind !== "ready" || state.data !== snapshot.data) return;
            if (Date.now() >= sync) return expire();
            schedule(snapshot);
            changed.Fire();
        }) };
    }

    async function load(request, sources) {
        const data = {};
        for (const source of sources) {
            try {
                let res = await Server.RpcAsync("overtune-quotas", "quotas", { source }, { server: request.server });
                // A server started by an older Desktop may still own the previous RPC.
                if (res.json?.type === "rpc.unavailable" && state === request) {
                    res = await Server.RpcAsync("opencode-daily", "quotas", { source }, { server: request.server });
                }
                if (state !== request) return;
                if (res.ok) data[source] = res.json?.output?.groups || [];
            } catch (err) {
                if (state !== request) return;
                console.warn("Не удалось обновить лимиты " + source + ": " + String(err));
            }
        }
        schedule({ server: request.server, key: request.key, data, sync: Date.now() + 300000 });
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
        if (provider === "anthropic" || provider === "claude-agent") return "claude";
        if (provider === "antigravity" || (provider === "google" && model.startsWith("antigravity-"))) return "antigravity";
        return null;
    }

    function subscriptions(server, directory, active) {
        const query = directory ? "?location%5Bdirectory%5D=" + Server.EncodeUri(directory) : "";
        function connected(id, method) {
            const info = Server.Resource("/api/integration/" + id + query, version, false, { server }).json?.data;
            const account = info?.connections?.find(c => c.type === "credential");
            return account?.method === method && !account.status;
        }
        const sources = [];
        if (connected("openai", "oauth")) sources.push("codex");
        if (connected("anthropic", "oauth") || connected("claude-agent", "external")) sources.push("claude");
        if (active === "antigravity") sources.push(active);
        return sources;
    }

    function available(w) {
        return Number.isFinite(w.left) && (!w.reset || w.reset > Date.now());
    }

    function nativeBadge(view, snapshot, active) {
        const items = [ui.icon("overtune-models-setup:antigravity", { size: 15, color: "icon-base" })];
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
                    ui.text("Antigravity · " + group.name, { size: 13, weight: "medium" }),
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

    function trigger(view, source, windows, model, active, header, compact) {
        const name = source === "codex" ? "OpenAI" : source === "claude" ? "Claude" : "Antigravity";
        const ru = I18n.Locale().id === "ru";
        const title = active && model ? name + " · " + model : name;
        const items = [];
        if (header) {
            const color = active ? "icon-base" : "icon-weak";
            items.push(ui.icon("overtune-models-setup:" + name.toLowerCase(), { size: 16, color, opacity: active ? 1 : 0.65 }));
        }
        for (const w of windows) {
            items.push(ring(w, active, windows.length > 1));
            if (header && active && !compact && w.minutes === 300) {
                const icon = reset_icon.Get();
                if (icon !== "clock" && icon !== "reset") continue;
                const minutes = Math.max(0, Math.ceil((w.reset - Date.now()) / 60000));
                items.push(ui.icon("opencode-daily:" + icon, { size: 12, color: "icon-weak" }));
                items.push(ui.text(Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0"),
                    { size: 11, w: 26, tabular: true, color: "text-weak" }));
            }
        }
        const hint = ru ? "Открыть все лимиты" : "View all limits";
        const selected = header && active;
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
                ...windows.map(meter),
                ui.text(hint, { size: 11, color: "text-weak" }),
            ]),
        ]);
    }

    function render(view, props) {
        const header = !!props.sessionId;
        if (header ? !props.overtune : props.overtuneHeader) return null;
        changed.Version();
        const server = Servers.Current();
        if (!server || !Server.IsLive()) {
            clear();
            return null;
        }
        const snapshot = native();
        if (!enabled.Get()) return null;
        const picked = header ? Composer.Model() : null;
        const model = picked?.modelId || props.model || "";
        const active = source_of(picked?.providerId || props.provider, model);
        const directory = props.directory || Composer.Directory();
        const sources = subscriptions(server, directory, active);
        const data = read(server, directory, sources);
        const buttons = [];
        for (const source of sources) {
            if (!header && source !== active) continue;
            const windows = model_windows(data?.[source] || [], model);
            if (!windows.length || (!header && props.width < 54 && windows.length > 1)) continue;
            buttons.push(trigger(view, source, windows, model, source === active, header, props.compact));
        }
        if (snapshot && (header || props.width >= 160)) buttons.push(nativeBadge(view, snapshot, picked?.providerId === nativeId));
        if (!buttons.length) return null;
        return ui.row({ key: "quota-rings", gap: 4, align: "center" }, buttons);
    }

    ctx.AddSlot({ id: "limits", at: "composer.toolbar", render });
    ctx.AddSlot({ id: "session-limits", at: "session.header", order: 5, render });

    function spent(window) {
        return Math.round((100 - window.left) * 100) / 100;
    }

    function meter(window, showMissingReset = false) {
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
                showMissingReset === true ? ui.text(ru ? "Время сброса не указано" : "Reset time unavailable", { size: 10, color: "text-weak" }) : null,
        ]);
    }

    function read(server, directory, sources) {
        const key = JSON.stringify([directory, sources]);
        if (state.server !== server || state.key !== key) clear();
        if (!sources.length) return null;
        if (state.kind === "idle" || state.kind === "stale") {
            state = { kind: "loading", server, key, data: state.data };
            void load(state, sources);
        }
        return state.data;
    }

    function panel(props) {
        changed.Version();
        const server = Servers.Current();
        if (!server || !Server.IsLive()) return null;
        const picked = Composer.Model();
        const active = source_of(picked?.providerId, picked?.modelId || "");
        const sources = subscriptions(server, props.directory, active);
        const data = read(server, props.directory, sources);
        const ru = I18n.Locale().id === "ru";
        const cards = [];
        for (const source of sources) {
            for (const group of data?.[source] || []) {
                const windows = group.windows.filter(w => w.reset > Date.now() && Number.isFinite(w.left));
                if (!windows.length) continue;
                const name = source === "codex" ? "OpenAI" : source === "claude" ? "Claude" : "Antigravity";
                const meters = windows.map(meter);
                cards.push(ui.col({ w: "full", pad: 10, gap: 7, fill: "surface-1", radius: 10 }, [
                    ui.text(group.name ? name + " · " + group.name : name, { size: 13, weight: "medium" }),
                    props.width < 380 || windows.length > 2
                        ? ui.col({ w: "full", gap: 8 }, meters)
                        : ui.row({ w: "full", gap: 16 }, meters),
                ]));
            }
        }
        const snapshot = native();
        if (snapshot) {
            const content = [ui.row({ gap: 7, align: "center" }, [
                ui.icon("overtune-models-setup:antigravity", { size: 17, color: "icon-base" }),
                ui.text("Antigravity", { size: 15, weight: "semibold" }),
            ])];
            for (const group of snapshot.groups || []) {
                if (content.length > 1) content.push(ui.box({ w: "full", h: 1, fill: "border-base" }));
                const gemini = group.id === "gemini";
                content.push(ui.row({ gap: 6, align: "center" }, [
                    ui.icon("overtune-models-setup:" + (gemini ? "gemini" : "claude"),
                        { size: 14, color: gemini ? "#85baff" : "#ec936e" }),
                    ui.text(group.name, { size: 13, weight: "medium" }),
                ]));
                content.push(...group.windows.map(window => meter(window, true)));
            }
            cards.push(ui.col({ w: "full", pad: 14, gap: 10, fill: "surface-1", radius: 10,
                border: "border-base", borderWidth: 1 }, content));
        }
        const empty = state.kind === "loading" ? (ru ? "Загрузка…" : "Loading…") :
            (ru ? "Нет данных о лимитах" : "No quota data");
        return ui.col({ w: "full", gap: 8 }, [
            ui.text(ru ? "Лимиты подписок" : "Subscription limits", { size: 13, weight: "semibold" }),
            ...cards,
            cards.length ? null : ui.text(empty, { size: 11, color: "text-weak" }),
        ]);
    }

    return { panel, invalidate: () => { native(true); invalidate(); } };
};
