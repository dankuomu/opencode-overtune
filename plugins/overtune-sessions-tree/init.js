const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const COLORS = ["#86b4ed", "#c19bee", "#76b59e"];

function session_key(session) {
    return JSON.stringify([session.serverId || session.server, session.sessionId || session.id]);
}

function status_of(session) {
    if (session.status === "waiting-permission" || session.status === "waiting-question") return "Waiting";
    if (session.status === "error") return "Error";
    if (session.status === "busy" || session.busy) return "Working";
    return "";
}

module.exports = plugin.defineWindow((ctx) => {
    const { Sessions, Tabs, Menu, Dialog, Server, Timeline, Store, Toast, Layout, Servers, Commands } = ctx.services;
    const state = Store.Value("tree", { entries: {} });
    const collapsed = Store.Value("collapsedProjects", {});
    const revision = ctx.CreateSignal();
    const fork_state = Store.Memory("fork", "idle");

    Sessions.Changed.Connect(() => revision.Fire());
    Sessions.RoutedChanged.Connect(() => revision.Fire());
    Tabs.Changed.Connect(() => revision.Fire());

    function select(session) {
        Tabs.Open({ sessionId: session.id, server: session.serverId });
    }

    function entry(tree, key) {
        return tree.entries[key] || {};
    }

    function request(session, method, suffix, body) {
        return Server.RequestAsync(method, "/api/session/" + Server.EncodeUri(session.id) + suffix, body, {
            server: session.serverId, directory: session.directory,
        });
    }

    async function fork_session(session, before) {
        if (fork_state.Get() !== "idle") return;
        fork_state.Set("running");
        try {
            const response = await request(session, "POST", "/fork", { before });
            const result = response.json && (response.json.data || response.json);
            if (!response.ok || !result || !result.id) throw new Error("Сервер не вернул идентификатор форка");
            const tree = state.Get();
            tree.entries[session_key({ id: result.id, serverId: session.serverId })] = { fork_of: session_key(session) };
            state.Set(tree);
            select({ id: result.id, serverId: session.serverId });
        } catch (error) {
            Toast.Show({ variant: "error", title: "Не удалось создать форк", description: String(error) });
        } finally {
            fork_state.Set("idle");
        }
    }

    async function session_menu(session, anchor, event) {
        const key = session_key(session);
        const open = Tabs.List().find((tab) => session.draft ? tab.id === session.id : session_key(tab) === key);
        const options = [{ id: "open", title: "Открыть" }];
        if (!session.draft) {
            options.push(
                { id: "rename", title: "Переименовать…" },
                { id: "fork", title: "Форк от сообщения…" },
            );
        }
        if (open) options.push({ id: "close", title: "Закрыть вкладку", danger: true });
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: options });
        if (choice === "open") select(session);
        else if (choice === "close") Tabs.Close(open.id);
        else if (choice === "rename") {
            const title = (await Dialog.PromptAsync({ title: "Переименовать сессию", initial: session.title }) || "").trim();
            if (!title) return;
            try {
                const response = await request(session, "PATCH", "", { title });
                if (!response.ok) throw new Error("Сервер не сохранил название");
                revision.Fire();
            } catch (error) {
                Toast.Show({ variant: "error", title: "Не удалось переименовать сессию", description: String(error) });
            }
        } else if (choice === "fork") {
            const turns = Timeline.Turns(session.id).filter((turn) => turn.role === "user");
            if (!turns.length) {
                select(session);
                Toast.Show({ title: "Откройте сессию и повторите после загрузки сообщений" });
                return;
            }
            const before = await Dialog.SelectAsync({
                title: "Форк до сообщения", placeholder: "Найти сообщение",
                options: turns.map((turn) => ({ value: turn.messageId, label: (turn.text || turn.messageId).slice(0, 100) })),
            });
            if (before) await fork_session(session, before);
        }
    }

    function render(view) {
        revision.Version();
        const tree = state.Get();
        const routed = Sessions.Routed();
        const selected = routed && session_key(routed);
        const hidden = collapsed.Get();
        const sessions = new Map();
        for (const session of Sessions.List({ server: "*" })) {
            if (!session.archived) sessions.set(session_key(session), session);
        }
        const groups = new Map();
        const children = new Map();
        for (const [key, session] of sessions) {
            const parent = session.parentId
                ? session_key({ serverId: session.serverId, id: session.parentId })
                : entry(tree, key).fork_of;
            if (parent && sessions.has(parent)) {
                if (!children.has(parent)) children.set(parent, []);
                children.get(parent).push(session);
                continue;
            }
            if (session.parentId || !session.projectId) continue;
            const id = JSON.stringify([session.serverId, session.projectId]);
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(session);
        }
        const rows = [];
        function add_row(session, depth) {
            const key = session_key(session);
            const anchor = "session:" + key;
            const title = session.title || "Новая сессия";
            const status = status_of(session);
            const menu = view.Handler((event) => session_menu(session, anchor, event));
            rows.push({ key: anchor, render: () =>
                ui.row({ h: 29, align: "center", gap: 5, pl: 6 + Math.min(depth, 6) * 10, pr: 6 }, [
                    ui.box({ w: 1, h: 29, fill: "border-weak" }),
                    ui.frame({
                        key: anchor, direction: "row", align: "center", h: 29, px: 7, gap: 6, grow: 1, minW: 0,
                        radius: 6, hover: "surface-hover", selected: key === selected,
                        label: status ? title + " · " + status : title,
                        onPress: view.Handler(() => select(session)), onContextMenu: menu,
                        keys: ["shift+F10"], onKey: view.Handler(() => session_menu(session, anchor)),
                    }, [
                        ui.text((depth ? "↳ " : "") + title, { size: 12, grow: 1, shrink: true, minW: 0, fadeOut: true }),
                        ...(status ? [ui.box({ w: 6, h: 6, radius: 3, shrink: false,
                            fill: status === "Error" ? "status-danger" : status === "Waiting" ? "status-warning" : "text-interactive" })] : []),
                    ]),
                ])
            });
            for (const child of children.get(key) || []) add_row(child, depth + 1);
        }

        let project_index = 0;
        for (const [id, items] of groups) {
            const first = items[0];
            const name = first.directory.split("/").filter(Boolean).pop() || first.projectId;
            const color = ui.hex(COLORS[project_index++ % COLORS.length]);
            rows.push({ key: "project:" + id, render: () => ui.row({ h: 29, align: "center", gap: 4 }, [
                ui.frame({
                    key: "heading:" + id, direction: "row", grow: 1, minW: 0, h: 29, px: 6, align: "center",
                    gap: 6, radius: 6, hover: "surface-hover", label: name + " · " + first.serverId,
                    onPress: view.Handler(() => collapsed.Set({ ...collapsed.Get(), [id]: !hidden[id] })),
                }, [
                    ui.icon(hidden[id] ? "chevron-right" : "chevron-down", { size: 12, color: "text-muted" }),
                    ui.icon("folder", { size: 15, color }),
                    ui.text(name, { size: 13, weight: "medium", grow: 1, minW: 0, shrink: true, fadeOut: true }),
                ]),
                ui.iconButton({ key: "new:" + id, icon: "edit", size: "small", label: "Новая сессия в " + name,
                    onPress: view.Handler(() => Layout.OpenDraft({ serverKey: first.serverId, directory: first.directory })) }),
            ]) });
            if (!hidden[id]) for (const session of items) add_row(session, 0);
        }

        return ui.col({ key: "tree", w: "full", grow: 1, minH: 0, gap: 4 }, [
            ui.row({ key: "tools", h: 26, align: "center", justify: "end", gap: 4 }, [
                ui.iconButton({ key: "archive", icon: "archive", size: "small", label: "Архив",
                    onPress: view.Handler(() => Commands.Run("sessions.archived")) }),
                ui.iconButton({ key: "project", icon: "folder-add-left", size: "small", label: "Открыть проект",
                    onPress: view.Handler(() => Layout.OpenProject(Servers.Current() || "local")) }),
            ]),
            ui.virtualList({
                key: "sessions", w: "full", grow: 1, minH: 0, count: rows.length, estimatedRowHeight: 29,
                version: JSON.stringify([revision.Version(), state.Version(), collapsed.Version(), selected]),
                rowKey: (index) => rows[index].key, renderRow: (index) => rows[index].render(),
            }),
        ]);
    }

    ctx.AddSlot({ id: "tree", at: "sidebar.replace", order: 90, render });
    ctx.AddSlot({ id: "fork-origin", at: "session.header", render: (view) => {
        const session = Sessions.Routed();
        const parent = session && entry(state.Get(), session_key(session)).fork_of;
        if (!parent) return null;
        const [server, id] = JSON.parse(parent);
        const original = Sessions.Get(id, server);
        return ui.button({ text: "Форк от " + (original ? original.title : "сессии"), size: "small", variant: "ghost",
            onPress: view.Handler(() => select({ id, serverId: server })) });
    } });
});
