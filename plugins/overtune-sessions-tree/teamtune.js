const ui = require("@opencode/ui");
const TEAM = "overtune-mode-teamtune";

const valid = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f]/.test(value);
const bounded = n => Number.isInteger(n) && n >= 1 && n <= 4;
const key = model => JSON.stringify([model.providerID, model.id]);
const label = model => model.providerID + "/" + model.id + (model.variant ? "#" + model.variant : "");
const same = (a, b) => a && b && key(a) === key(b) && (a.variant || "default") === (b.variant || "default");

function status(response) {
    const data = response.json?.output;
    if (!response.ok || data?.version !== 1 || !bounded(data.limit) || typeof data.enabled !== "boolean" ||
        (data.allowed !== undefined && typeof data.allowed !== "boolean") ||
        !Number.isSafeInteger(data.active) || data.active < 0) return;
    const w = data.worker;
    if ((data.enabled && data.allowed !== false) || w != null) {
        if (!valid(w?.providerID) || !valid(w.id) || (w.variant != null && !valid(w.variant))) return;
    }
    return { enabled: data.enabled, allowed: data.allowed, active: data.active, limit: data.limit,
        worker: w && { providerID: w.providerID, id: w.id, ...(w.variant ? { variant: w.variant } : {}) } };
}

// Same live catalog and variant IDs as packages/desktop/crates/session-view/src/pickers/mod.rs.
// Keep only selectable fields for the routed chat, never the raw catalog or a provider secret.
function catalog(response) {
    const models = response.json?.data || response.json;
    if (!response.ok || !Array.isArray(models)) return [];
    const result = [];
    for (const m of models) {
        if (!valid(m?.providerID) || !valid(m.id) || m.status === "deprecated" || m.enabled === false ||
            (m.type && m.type !== "chat")) continue;
        const variants = ["default"];
        if (Array.isArray(m.variants)) for (const v of m.variants) {
            const id = typeof v === "string" ? v : v?.id;
            if (valid(id) && !variants.includes(id)) variants.push(id);
        }
        result.push({ providerID: m.providerID, id: m.id, variants, name: valid(m.name) ? m.name : m.id });
    }
    return result;
}

function available(models, worker) {
    return worker && models.find(m => key(m) === key(worker) && m.variants.includes(worker.variant || "default"));
}

function step(state, event) {
    const target = state.target;
    switch (event.type) {
        case "offline": return { phase: "offline", target: event.target };
        case "route": {
            const next = event.target;
            if (!next) return { phase: "hidden" };
            if (next.mode === "leaving") return { phase: "disable", target: next };
            if (next.mode === "missing" || next.mode === "child") return { phase: next.mode, target: next };
            return { phase: "get", target: next };
        }
        case "reply": {
            if (state !== event.request) return state;
            if (!event.data) return { phase: event.error, target, draft: state.draft };
            if (target.mode === "leaving") return { phase: "hidden" };
            if (event.data.allowed === false) return { phase: "denied", target, data: event.data };
            if (target.mode === "pending") return { phase: "pending", target };
            return { phase: "ready", target, data: event.data, models: event.models,
                worker: state.draft?.worker ?? event.data.worker, limit: state.draft?.limit ?? event.data.limit };
        }
        case "catalog": {
            if (state.phase !== "ready") return state;
            const edited = state.worker && (!same(state.worker, state.data.worker) || state.limit !== state.data.limit);
            return { phase: "get", target, draft: edited ? { worker: state.worker, limit: state.limit } : undefined };
        }
        case "edit":
            if (state.phase === "ready" && bounded(event.limit) && available(state.models, event.worker))
                return { ...state, worker: event.worker, limit: event.limit };
            break;
        case "switch":
            if (state.phase === "pending" || (state.phase === "denied" && target.mode === "pending"))
                return { phase: "switch", target };
            break;
        case "configure":
            if (state.phase === "ready" && bounded(state.limit) && available(state.models, state.worker))
                return { phase: "configure", target, worker: state.worker, limit: state.limit, models: state.models };
            break;
        case "disable":
            if ((["ready", "denied"].includes(state.phase) && state.data.enabled) ||
                (state.phase === "failed" && target.mode === "leaving"))
                return { phase: "disable", target, models: state.models };
            break;
        case "refresh": return { phase: "get", target, draft: state.draft };
    }
    return state;
}

module.exports = function (ctx) {
    const { Sessions, Servers, Server, Composer, I18n, Models, Store } = ctx.services;
    if (!Sessions.TeamTuneMode) return;
    const changed = ctx.CreateSignal();
    const filter = ctx.CreateEditor("");
    filter.Changed.Connect(() => changed.Fire());
    const t = (name, params) => I18n.T("team." + name, params || {});
    let state = { phase: "hidden" };

    function current() {
        const mode = Sessions.TeamTuneMode();
        if (!mode) return;
        const session = Sessions.Routed();
        if (!session?.id || session.draft || session.archived || session.serverId !== Servers.Current()) return;
        const { id, serverId, directory } = session;
        return { key: JSON.stringify([serverId, directory, id]), serverId, directory, id,
            mode: session.parentId ? "child" : mode };
    }
    function matches(target) {
        const now = current();
        return now && now.key === target.key && now.mode === target.mode;
    }
    // Order writes, including a revocation while configure is still in flight. Reads on
    // re-entry wait for those writes, and a stale reply can never activate a new route.
    let writing = Promise.resolve();
    // Only addresses survive a route change or hot reload. Never queue grants.
    const revocations = Store.Memory("teamRevocations", []);
    function retryRevocation(key) {
        writing = writing.then(() => {
            if (!revocations.Get().includes(key)) return;
            const [serverId, directory, id] = JSON.parse(key);
            return request({ phase: "disable", target: { key, serverId, directory, id } });
        });
    }
    async function request(req) {
        const target = req.target;
        const opts = { server: target.serverId, directory: target.directory };
        const sessionID = target.id;
        const fail = error => dispatch({ type: "reply", request: req, error });
        try {
            if (!opts.directory || !Server.RpcAsync) return fail("unsupported");
            if (req.phase !== "disable" && (state !== req || !matches(target))) return;
            if (req.phase === "configure" && revocations.Get().includes(target.key)) return fail("failed");
            if (req.phase === "switch") {
                Sessions.TrackTeamTuneSwitch(sessionID, target.serverId);
                const result = await Server.RequestAsync("POST", "/api/session/" + Server.EncodeUri(sessionID) + "/agent",
                    { agent: TEAM }, opts);
                // The route watcher follows the confirmed session.agent.selected, not this HTTP response.
                return fail(result.ok ? "waiting" : "failed");
            }
            const input = req.phase === "configure" ? { sessionID, worker: req.worker, limit: req.limit } : { sessionID };
            const response = await Server.RpcAsync("overtune.team", req.phase, input, opts);
            const data = status(response);
            if (!data || (req.phase === "configure" && data.allowed !== false &&
                (!data.enabled || !same(data.worker, req.worker) || data.limit !== req.limit)) ||
                (req.phase === "disable" && data.enabled))
                return fail(req.phase === "get" ? "unsupported" : "failed");
            // Acknowledge even after navigation. Only a confirmed disable clears the address.
            if (req.phase === "disable") revocations.Set(revocations.Get().filter(key => key !== target.key));
            if (state !== req || !matches(target)) return;
            let models = req.models || [];
            if (req.phase === "get" && target.mode === "confirmed" && data.allowed !== false) {
                try { models = catalog(await Server.RequestAsync("GET", "/api/model", null, opts)); }
                catch { /* Revocation must stay available even if the catalog fails. */ }
            }
            dispatch({ type: "reply", request: req, data, models });
        } catch { fail(req.phase === "get" ? "unsupported" : "failed"); }
    }

    function dispatch(event) {
        const next = step(state, event);
        if (state === next) return;
        state = next;
        if (event.type === "route" && filter.Text()) filter.SetText("");
        changed.Fire();
        if (next.phase === "disable") {
            const keys = revocations.Get();
            if (!keys.includes(next.target.key)) revocations.Set([...keys, next.target.key]);
        }
        if (next.phase === "get") {
            if (event.type !== "catalog" && revocations.Get().includes(next.target.key)) retryRevocation(next.target.key);
            writing.then(() => request(next));
        }
        if (["switch", "disable", "configure"].includes(next.phase)) writing = writing.then(() => request(next));
    }

    const route = () => dispatch({ type: "route", target: current() });
    Sessions.RoutedChanged.Connect(route);
    function reconnect() {
        const target = current();
        // The active route already queues its own revoke before reading settings.
        for (const key of revocations.Get()) {
            if (key !== target?.key || target.mode === "missing" || target.mode === "child") retryRevocation(key);
        }
        dispatch({ type: "route", target });
    }
    Server.Connected.Connect(up => up ? reconnect() : dispatch({ type: "offline", target: current() }));
    function readyServers(previous) {
        return new Set(Servers.List().filter(s => {
            if (s.state !== "ready") return false;
            const health = Servers.Health(s.key);
            // A routine probe reports checking with healthy=false, not a disconnect.
            return health?.checking ? previous?.has(s.key) : health?.healthy !== false;
        }).map(s => s.key));
    }
    let ready = readyServers();
    Servers.Changed.Connect(() => {
        const now = readyServers(ready);
        for (const key of revocations.Get()) {
            const [serverId] = JSON.parse(key);
            if (now.has(serverId) && !ready.has(serverId)) retryRevocation(key);
        }
        ready = now;
    });
    Models.Changed.Connect(() => {
        if (state.phase === "ready" && matches(state.target)) dispatch({ type: "catalog" });
    });
    reconnect();

    function visible(props) {
        const target = state.target;
        return target && props.sessionId === target.id && props.directory === target.directory &&
            target.serverId === Servers.Current() && (target.mode === "child" || target.mode === Sessions.TeamTuneMode());
    }
    function summary(s) {
        if (s.phase !== "ready") return t(s.phase);
        if (!s.models.length) return t("noModels");
        if ((s.data.worker && !available(s.models, s.data.worker)) ||
            (s.worker && !available(s.models, s.worker))) return t("missingWorker");
        return s.data.enabled ? t("enabled", { limit: s.data.limit }) : t("solo");
    }
    function menu(view, s, lead) {
        const text = value => ui.text(value, { size: 13, lineHeight: 19, color: "text-chrome", wrap: true, dir: "auto" });
        const send = event => {
            if (s === state && matches(s.target) && (event.type === "refresh" || Server.CanWrite())) dispatch(event);
        };
        const button = (type, title, disabled) => ui.button({ key: type, size: "small", text: t(title),
            disabled: !!disabled || (type !== "refresh" && !Server.CanWrite()), onPress: view.Handler(() => send({ type })) });
        const rows = [text(t("lead", { model: lead })), text(summary(s))];
        if (s.phase !== "denied") rows.unshift(text(t("purpose")));
        if (s.phase === "denied" && s.data.enabled) rows.push(button("disable", "revoke"));
        if (!Server.CanWrite()) rows.push(text(t("readOnly")));
        if (s.phase === "pending" || (s.phase === "denied" && s.target.mode === "pending"))
            rows.push(button("switch", "select"));
        if (s.phase === "ready") {
            const data = s.data;
            if (data.enabled) rows.push(text(t("current", { model: label(data.worker), limit: data.limit })),
                button("disable", "revoke"));
            if (!data.enabled && data.worker && !available(s.models, data.worker)) rows.push(text(label(data.worker)));
            if (s.worker && !same(s.worker, data.worker) && !available(s.models, s.worker)) rows.push(text(label(s.worker)));
            if (s.models.length) {
                const q = filter.Text().trim().toLowerCase();
                const model = available(s.models, s.worker);
                const choices = s.models.filter(m => !q || (m.name + " " + label(m)).toLowerCase().includes(q)).slice(0, 40);
                const noMatch = !choices.length;
                if (model && !choices.includes(model)) choices.unshift(model);
                rows.push(text(t("worker")), ui.field({ key: "filter", editor: filter, label: t("filter"),
                    placeholder: t("filter"), w: "full" }));
                if (noMatch) rows.push(text(t("empty")));
                rows.push(ui.select({ key: "worker", label: t("worker"), value: model ? key(model) : "",
                    options: [{ value: "", label: t("choose") }, ...choices.map(m => ({ value: key(m), label: label(m) }))],
                    onChange: view.Handler(event => {
                        const m = choices.find(item => key(item) === event.value);
                        if (m && m !== model) send({ type: "edit", worker: { providerID: m.providerID, id: m.id }, limit: s.limit });
                    }) }));
                if (model) {
                    const select = (id, values, value, apply) => ui.select({ key: id, label: t(id), value: String(value),
                        options: values.map(v => ({ value: String(v), label: v === "default" ? t("default") : String(v) })),
                        onChange: view.Handler(event => apply(event.value)) });
                    rows.push(text(label(s.worker)), ui.row({ gap: 8, align: "center" }, [
                        text(t("variant")), select("variant", model.variants, s.worker.variant || "default", variant =>
                            send({ type: "edit", worker: { providerID: model.providerID, id: model.id,
                                ...(variant === "default" ? {} : { variant }) }, limit: s.limit })),
                    ]), ui.row({ gap: 8, align: "center" }, [
                        text(t("limit")), select("limit", [1, 2, 3, 4], s.limit, n =>
                            send({ type: "edit", worker: s.worker, limit: Number(n) })),
                    ]), button("configure", data.enabled ? "apply" : "allow",
                        data.enabled && same(data.worker, s.worker) && data.limit === s.limit));
                }
            }
        }
        if (s.phase === "failed" && s.target.mode === "leaving") rows.push(button("disable", "revoke"));
        else if (["ready", "failed", "unsupported", "waiting", "denied"].includes(s.phase)) rows.push(button("refresh", "refresh"));
        return ui.col({ key: "team", w: "full", maxH: 380, scrollY: true, gap: 7, px: 8, pb: 8 }, rows);
    }

    ctx.AddComposerPill({
        id: "teamtune",
        show(props) {
            changed.Version();
            if (!visible(props)) return null;
            const label = "TeamTune · " + summary(state);
            return { label, title: state.phase === "denied" ? label : label + " · " + t("purpose"), tone: state.phase === "ready" &&
                state.data.enabled && available(state.models, state.data.worker) ? "accent" : "warning" };
        },
        renderMenu(view, props) {
            if (!visible(props)) return null;
            const model = Composer.Model();
            const lead = model ? label({ providerID: model.providerId, id: model.modelId, variant: model.variant }) : t("chat");
            const version = JSON.stringify([state.target.key, changed.Version(), I18n.Locale().id, lead, Server.CanWrite()]);
            return view.Memo("team-menu", version, () => menu(view, state, lead));
        },
    });
};
