const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const COLORS = ["avatar-blue", "avatar-purple", "avatar-green", "avatar-cyan", "avatar-orange", "avatar-pink"];

function project_color(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return COLORS[hash % COLORS.length];
}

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
    const tags = require("./tags")(ctx, session_key);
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

    async function session_menu(session, anchor, event, depth) {
        const key = session_key(session);
        const open = Tabs.List().find((tab) => session.draft ? tab.id === session.id : session_key(tab) === key);
        const options = [{ id: "open", title: "Открыть" }];
        if (!session.draft) {
            options.push(
                { id: "rename", title: "Переименовать…" },
                { id: "fork", title: "Форк от сообщения…" },
            );
        }
        if (!depth) options.push({ id: "tag", title: "Переместить в тег…" });
        if (open) options.push({ id: "close", title: "Закрыть вкладку", danger: true });
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: options });
        if (choice === "open") select(session);
        else if (choice === "tag") await tags.choose(key);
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

    function render(view, props) {
        revision.Version();
        const tree = state.Get();
        const routed = Sessions.Routed();
        const selected = routed && session_key(routed);
        const by_tag = tags.mode.Get() === "tags";
        const visibility = by_tag ? tags.collapsed : collapsed;
        const hidden = visibility.Get();
        const sessions = new Map();
        for (const session of Sessions.List({ server: "*" })) {
            if (!session.archived) sessions.set(session_key(session), session);
        }
        const groups = new Map();
        const children = new Map();
        const assigned = by_tag ? tags.assignments.Get() : {};
        if (by_tag) {
            for (const tag of [tags.untagged, ...tags.folders.Get()]) groups.set(tag.id, { tag, items: [] });
        }
        for (const [key, session] of sessions) {
            const parent = session.parentId
                ? session_key({ serverId: session.serverId, id: session.parentId })
                : entry(tree, key).fork_of;
            if (parent && sessions.has(parent)) {
                if (!children.has(parent)) children.set(parent, []);
                children.get(parent).push(session);
                continue;
            }
            if (session.parentId) continue;
            if (by_tag) {
                (groups.get(assigned[key]) || groups.get(tags.untagged.id)).items.push(session);
            } else if (session.projectId) {
                const id = JSON.stringify([session.serverId, session.projectId]);
                if (!groups.has(id)) groups.set(id, { items: [] });
                groups.get(id).items.push(session);
            }
        }
        const compact = !!props.width && props.width < 100;
        const rows = [];
        const drag_group = "overtune-session-tag";
        function add_row(session, depth) {
            const key = session_key(session);
            const anchor = "session:" + key;
            const title = session.title || "Новая сессия";
            const status = status_of(session);
            const menu = view.Handler(event => session_menu(session, anchor, event, depth));
            const fill = status === "Error" ? "status-danger" : status === "Waiting" ? "status-warning"
                : status === "Working" ? "text-interactive" : "text-muted";
            rows.push({ key: anchor, render: () => {
                const button = ui.frame({
                    key: anchor, direction: "row", align: "center", h: 29, px: 7, gap: 6, grow: 1, minW: 0,
                    radius: 6, hover: "surface-hover", selected: key === selected,
                    label: status ? title + " · " + status : title,
                    onPress: view.Handler(() => select(session)), onContextMenu: menu,
                    keys: ["shift+F10"], onKey: view.Handler(() => session_menu(session, anchor, null, depth)),
                    help: compact ? title : title + "\n" + session.directory + " · " + session.serverId,
                    helpSide: "right",
                    ...(compact ? { justify: "center", helpDelay: 1 } : {}),
                }, [
                    ...(!compact ? [ui.text((depth ? "↳ " : "") + title, { size: 12, grow: 1, shrink: true, minW: 0, fadeOut: true })] : []),
                    ...(compact || status ? [ui.box({ w: 6, h: 6, radius: 3, shrink: false, fill })] : []),
                ]);
                const row = compact ? ui.row({ h: 29, w: "full", px: 4 }, [button])
                    : ui.row({ h: 29, w: "full", align: "center", gap: 5, pl: 6 + Math.min(depth, 6) * 10, pr: 6 }, [
                        ui.box({ w: 1, h: 29, fill: "border-weak" }), button,
                    ]);
                if (!by_tag || depth) return row;
                return ui.dragItem({ key: "drag:" + key, verticalDrag: true, w: "full", h: 29, group: drag_group, data: key, label: title }, [row]);
            } });
            for (const child of children.get(key) || []) add_row(child, depth + 1);
        }

        const action = { variant: "ghost-muted", color: "icon-weak", size: "small" };
        for (const [id, { tag, items }] of groups) {
            const first = items[0];
            const name = tag ? tag.name : first.directory.split("/").filter(Boolean).pop() || first.projectId;
            const heading = "heading:" + id;
            const create = () => tag ? tags.open(tag) : Layout.OpenDraft({ serverKey: first.serverId, directory: first.directory });
            rows.push({ key: "group:" + id, render: () => {
                const row = ui.row({ h: 29, w: "full", align: "center", gap: 4 }, [
                    ui.frame({
                        key: heading, direction: "row", grow: 1, minW: 0, h: 29, px: 6, align: "center",
                        gap: 6, radius: 6, ...(compact ? { justify: "center" } : {}), hover: "surface-hover",
                        label: tag ? name : name + " · " + first.serverId,
                        help: tag ? name : name + " · " + first.serverId + "\n" + first.directory, helpSide: "right",
                        onPress: view.Handler(() => visibility.Set({ ...visibility.Get(), [id]: !hidden[id] })),
                        ...(tag && id !== tags.untagged.id ? {
                            onContextMenu: view.Handler(event => tags.menu(tag, heading, event)),
                            keys: ["shift+F10"], onKey: view.Handler(() => tags.menu(tag, heading)),
                        } : {}),
                    }, [
                        ...(!compact ? [ui.icon(hidden[id] ? "chevron-right" : "chevron-down", { size: 12, color: "icon-weak" })] : []),
                        ui.col({ w: 23, h: 21, shrink: false, radius: 5, align: "center", justify: "center", opacity: 0.79,
                            fill: tag ? tag.color : project_color(id) }, [
                            tag ? tags.avatar(tag) : ui.text(Array.from(name).slice(0, 2).join("").toUpperCase(),
                                { size: 10, weight: "medium", color: "avatar-text" }),
                        ]),
                        ...(!compact ? [ui.text(name, { size: 13, weight: "medium", grow: 1, minW: 0, shrink: true, fadeOut: true })] : []),
                    ]),
                    ...(!compact ? [ui.iconButton({ ...action, key: "new:" + id, icon: "plus", label: "Новая сессия: " + name,
                        onPress: view.Handler(create) })] : []),
                ]);
                if (!tag) return row;
                return ui.dropZone({ key: "drop:" + id, w: "full", h: 29, group: drag_group,
                    onDrop: view.Handler(event => {
                        if (sessions.has(event.data)) tags.move(event.data, id);
                    }) }, [row]);
            } });
            if (!hidden[id]) for (const session of items) add_row(session, 0);
        }

        const modes = ["projects", "tags"];
        return ui.col({ key: "tree", w: "full", grow: 1, minH: 0, gap: 4 }, [
            ui.frame({ key: "tools", direction: compact ? "col" : "row", w: "full", h: compact ? 84 : 36,
                align: "center", justify: compact ? "center" : "end", gap: 4 }, [
                compact ? ui.iconButton({ ...action, key: "grouping", icon: by_tag ? "file-tree" : "folder",
                    label: by_tag ? "Показать проекты" : "Показать теги",
                    onPress: view.Handler(() => tags.mode.Set(by_tag ? "projects" : "tags")) })
                    : ui.row({ grow: 1, minW: 0, h: 28, radius: 7, pad: 2, gap: 2, fill: "surface-1" }, modes.map(mode => {
                        const active = by_tag === (mode === "tags");
                        const label = mode === "tags" ? "Tags" : "Projects";
                        return ui.frame({ key: mode, direction: "row", grow: 1, minW: 0, h: 24, radius: 5,
                            align: "center", justify: "center", fill: active ? "surface-3" : "surface-1",
                            hover: "surface-hover", label, onPress: view.Handler(() => tags.mode.Set(mode)) }, [
                            ui.text(label, { size: 12, weight: "medium", color: active ? "text-base" : "text-muted", shrink: true, fadeOut: true }),
                        ]);
                    })),
                ui.iconButton({ ...action, key: "archive", icon: "archive", label: "Архив",
                    onPress: view.Handler(() => Commands.Run("sessions.archived")) }),
                ui.iconButton({ ...action, key: "project", icon: "folder-add-left", label: by_tag ? "Новый тег" : "Открыть проект",
                    onPress: view.Handler(() => by_tag ? tags.create() : Layout.OpenProject(Servers.Current() || "local")) }),
            ]),
            ui.virtualList({
                key: compact ? "rail" : "sessions", w: "full", grow: 1, minH: 0, count: rows.length, estimatedRowHeight: 29,
                version: JSON.stringify([revision.Version(), state.Version(), visibility.Version(), by_tag, tags.folders.Version(), tags.assignments.Version(), selected]),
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
