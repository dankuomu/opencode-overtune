const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DISCLOSURE_SECONDS = { opening: 0.25, closing: 0.13 };
const PAGE_SIZE = 5;
const MAX_SAVED_KEYS = 4096;
const LABEL_FADE = "fade spring:0.25";
const COLORS = ["avatar-blue", "avatar-purple", "avatar-green", "avatar-cyan", "avatar-orange", "avatar-pink"];

function project_color(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return COLORS[hash % COLORS.length];
}

function session_key(session) {
    return JSON.stringify([session.serverId || session.server, session.sessionId || session.id]);
}

function recent_first({ session: a }, { session: b }) {
    return (b.updated ?? b.created ?? 0) - (a.updated ?? a.created ?? 0);
}

const STATUS = {
    "waiting-permission": "status.permission",
    "waiting-question": "status.question",
    busy: "status.busy",
    unread: "status.unread",
    stopped: "status.stopped",
    error: "status.error",
};

function indicator(status) {
    if (status === "busy") return ui.icon("overtune-sessions-tree:working", { size: 18, color: "text-muted" });
    if (status === "stopped") return ui.box({ w: 9, h: 9, radius: 2, fill: "text-muted" });
    if (status === "error") return ui.text("!", { size: 14, weight: "medium", color: "status-danger" });
    if (status === "unread") return ui.box({ w: 7, h: 7, radius: 4, fill: "status-info" });
    return ui.box({ w: 7, h: 7, radius: 4, fill: "status-warning", loop: "blink:2.2:0.45" });
}

module.exports = plugin.defineWindow((ctx) => {
    const { Sessions, Tabs, Menu, Dialog, Server, Timeline, Store, Toast, Layout, Servers, Theme, I18n } = ctx.services;
    const state = Store.Value("tree", { entries: {} });
    const collapsed = Store.Value("collapsedProjects", {});
    const project_order = Store.Value("projectOrder", []);
    const icons = require("./overtune-icons")(ctx, project_color);
    const tags = require("./tags")(ctx, session_key, icons);
    const grouping = Store.Value("groupingOptions", "both");
    require("./settings")(ctx, grouping);
    const revision = ctx.CreateSignal();
    const disclosure = ctx.CreateSignal();
    const transitions = new Map();
    const project_limits = new Map();
    const tag_limits = new Map();
    const folded = new Set();
    const unread_keys = new Set();
    const branches = saved_keys("foldedBranches", folded);
    const replies = saved_keys("unreadReplies", unread_keys);

    function saved_keys(name, keys) {
        const store = Store.Value(name, []);
        let version;
        return {
            load() {
                if (version === store.Version()) return false;
                keys.clear();
                for (const key of store.Get()) keys.add(key);
                version = store.Version();
                return true;
            },
            save() {
                store.Set(Array.from(keys).slice(-MAX_SAVED_KEYS));
                version = keys.size > MAX_SAVED_KEYS ? undefined : store.Version();
            },
        };
    }

    function load_keys() {
        branches.load();
        if (replies.load()) catalog = null;
    }

    function toggle_branch(key, reduced) {
        branches.load();
        const opening = folded.has(key);
        const from = transitions.get(key)?.progress ?? (opening ? 0 : 1);
        if (opening) folded.delete(key);
        else folded.add(key);
        branches.save();
        animate(key, from, opening ? 1 : 0, reduced);
        disclosure.Fire();
    }

    function toggle_group(visibility, id, reduced) {
        const hidden = visibility.Get();
        const opening = !!hidden[id];
        const from = transitions.get(id)?.progress ?? (opening ? 0 : 1);
        visibility.Set({ ...hidden, [id]: !opening });
        animate(id, from, opening ? 1 : 0, reduced);
    }

    function animate(id, from, target, reduced) {
        if (reduced) {
            transitions.delete(id);
            return;
        }
        const motion = { phase: target > from ? "opening" : "closing", progress: from };
        transitions.set(id, motion);
        task.spawn(async () => {
            const duration = DISCLOSURE_SECONDS[motion.phase];
            // Первый отсчёт Rune включает простой до клика.
            await task.wait();
            let elapsed = 0;
            while (elapsed < duration) {
                elapsed += await task.wait();
                if (transitions.get(id) !== motion) return;
                const t = Math.min(1, elapsed / duration);
                motion.progress = from + (target - from) * t * t * (3 - 2 * t);
                if (t === 1) transitions.delete(id);
                disclosure.Fire();
            }
        });
    }

    const fork_state = Store.Memory("fork", "idle");
    const viewport = ctx.CreateSignal();
    let visible_end = 0;

    const stopped = new Set();
    let catalog;
    let key_generation = 0;

    function set_unread(key, value) {
        if (unread_keys.has(key) === value) return;
        if (value) unread_keys.add(key);
        else unread_keys.delete(key);
        replies.save();
    }

    function update_outcome(event) {
        const data = event.data.sessionID ? event.data : event.data.data;
        if (!data || !data.sessionID) return;
        const key = session_key({ serverId: event.serverId, id: data.sessionID });
        load_keys();
        if ((event.type === "session.archived" || event.type === "session.deleted") && folded.delete(key)) branches.save();
        if (event.type === "session.viewed" && !unread_keys.has(key)) return;
        const succeeded = event.type === "session.execution.succeeded";
        const interrupted = event.type === "session.execution.interrupted" && data.reason === "user";
        if (!succeeded && !interrupted && !unread_keys.has(key) && !stopped.has(key)) return;
        if (interrupted) stopped.add(key);
        else stopped.delete(key);
        const item = catalog?.sessions.get(key);
        const agent = item?.session.parentId && !entry(catalog.tree, key).fork_of;
        set_unread(key, succeeded && !agent);
        if (item) update_item(item, item.session);
        revision.Fire();
    }

    Server.OnEvent("session.execution.", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.viewed", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.archived", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.deleted", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.forked", { server: "*" }).Connect(event => {
        const data = event.data.sessionID ? event.data : event.data.data;
        if (!data || !data.sessionID || !data.parentID) return;
        const tree = state.Get();
        const key = session_key({ serverId: event.serverId, id: data.sessionID });
        if (tree.entries[key]) return;
        const origin = { fork_of: session_key({ serverId: event.serverId, id: data.parentID }) };
        if (data.boundary && data.boundary.type === "before") {
            origin.before = data.boundary.messageID;
        } else if (Servers.Current() === event.serverId) {
            const turns = Timeline.Turns(data.parentID);
            const last = turns[turns.length - 1];
            if (last && last.role === "assistant" && last.completed) {
                origin.message = last.messageId;
                origin.preview = last.text.slice(0, 100);
            }
        }
        tree.entries[key] = origin;
        const previous = state.Version();
        state.Set(tree);
        const item = catalog?.sessions.get(key);
        const parent = catalog?.sessions.get(origin.fork_of);
        if (catalog?.tree_version !== previous || !item?.group_id || item.group_id !== parent?.group_id
            || item.parent_key || (parent.index >= item.index && parent.index < item.end)) return;
        const group = catalog.groups.get(item.group_id);
        if (!group.rows || (catalog.limits.get(item.group_id) || 0) > group.items.length - 1) return;
        const index = group.items.indexOf(item);
        if (index < 0) return;
        group.items.splice(index, 1);
        item.parent_key = parent.key;
        if (!parent.children) parent.children = [];
        parent.children.push(item);
        group.rows = null;
        catalog.tree = tree;
        catalog.tree_version = state.Version();
        key_generation++;
    });

    function select(session) {
        Tabs.Open({ sessionId: session.id, server: session.serverId });
    }

    const recent = [];

    function archive_successor(session, key) {
        const tree = state.Get();
        const parent = entry(tree, key).fork_of;
        const candidates = new Map();
        let latest;
        for (const other of Sessions.List({ server: session.serverId })) {
            if (other.archived || other.id === session.id || other.draft) continue;
            const id = session_key(other);
            if (id === parent) return other;
            if (other.parentId && !entry(tree, id).fork_of) continue;
            if (session.projectId ? other.projectId !== session.projectId : other.directory !== session.directory) continue;
            candidates.set(id, other);
            if (!latest || (other.updated ?? other.created) > (latest.updated ?? latest.created)) latest = other;
        }
        return candidates.get(recent.find(id => candidates.has(id))) || latest;
    }

    function close_archived(session, key) {
        const tab = Tabs.List().find(t => t.sessionId === session.id && t.server === session.serverId);
        const routed = Sessions.Routed();
        if (tab?.active || (routed && session_key(routed) === key)) {
            const next = archive_successor(session, key);
            if (next) select(next);
            else Tabs.Open({ server: session.serverId, directory: session.directory });
        }
        if (tab) Tabs.Close(tab.id);
    }

    function entry(tree, key) {
        return tree.entries[key] || {};
    }

    function request(session, method, suffix, body) {
        return Server.RequestAsync(method, "/api/session/" + Server.EncodeUri(session.id) + suffix, body, {
            server: session.serverId, directory: session.directory,
        });
    }

    async function fork_session(session, before, preview) {
        if (fork_state.Get() !== "idle") return;
        fork_state.Set("running");
        try {
            const response = await request(session, "POST", "/fork", { before });
            const result = response.json && (response.json.data || response.json);
            if (!response.ok || !result || !result.id) throw new Error(I18n.T("fork.invalid"));
            const tree = state.Get();
            tree.entries[session_key({ id: result.id, serverId: session.serverId })] = { fork_of: session_key(session), before, preview };
            state.Set(tree);
            select({ id: result.id, serverId: session.serverId });
        } catch (error) {
            Toast.Show({ variant: "error", title: I18n.T("fork.failed"), description: String(error) });
        } finally {
            fork_state.Set("idle");
        }
    }

    async function session_menu(session, anchor, event, depth) {
        const key = session_key(session);
        const options = [];
        if (!session.draft) options.push({ id: "rename", title: I18n.T("session.rename") });
        if (!depth) options.push({ id: "tag", title: I18n.T("tag.moveMenu") });
        if (!session.draft) {
            options.push(
                { id: "fork", title: I18n.T("fork.menu") },
                { id: "archive", title: I18n.T("session.archive"), danger: true },
            );
        }
        if (!options.length) return;
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: options });
        if (choice === "tag") await tags.choose(key);
        else if (choice === "rename" || choice === "archive") {
            const archive = choice === "archive";
            const title = archive ? "" : (await Dialog.PromptAsync({ title: I18n.T("session.renameTitle"), initial: session.title }) || "").trim();
            if (!archive && !title) return;
            try {
                const response = await request(session, "PATCH", "", archive ? { archived: true } : { title });
                if (!response.ok) throw new Error(response.error || I18n.T("session.saveFailed"));
                if (archive) close_archived(session, key);
                revision.Fire();
            } catch (error) {
                Toast.Show({ variant: "error", title: archive ? I18n.T("session.archiveFailed") : I18n.T("session.renameFailed"), description: String(error) });
            }
        } else if (choice === "fork") {
            const turns = Timeline.Turns(session.id).filter((turn) => turn.role === "user");
            if (!turns.length) {
                select(session);
                Toast.Show({ title: I18n.T("fork.load") });
                return;
            }
            const before = await Dialog.SelectAsync({
                title: I18n.T("fork.before"), placeholder: I18n.T("fork.search"),
                options: turns.map((turn) => ({ value: turn.messageId, label: (turn.text || turn.messageId).slice(0, 100) })),
            });
            const turn = turns.find(turn => turn.messageId === before);
            if (turn) await fork_session(session, before, (turn.text || "").slice(0, 100));
        }
    }

    function update_item(item, session) {
        const activity = STATUS[session.status] ? session.status : session.busy ? "busy"
            : unread_keys.has(item.key) ? "unread" : stopped.has(item.key) ? "stopped" : null;
        const status = activity === "busy" && session.waitingForSubagents ? null : activity;
        const version = status ? session.version + ":" + status : session.version;
        if (item.group_id) {
            const group = catalog.groups.get(item.group_id);
            if (item.session.updated !== session.updated) group.rows = null;
            if (group.rows) {
                group.versions[item.index] = version;
                if (status !== item.status) group.counts = null;
            }
        }
        item.session = session;
        item.status = status;
        item.version = version;
    }

    function visible(session, tree, key) {
        return !session.archived && (!session.parentId || entry(tree, key).fork_of || session.busy
            || ["busy", "waiting-question", "waiting-permission"].includes(session.status));
    }

    Sessions.Changed.Connect(event => {
        if (!catalog) return;
        const session = Sessions.Get(event.id);
        if (!session) return;
        const key = session_key(session);
        const item = catalog.sessions.get(key);
        if (!visible(session, catalog.tree, key)) {
            if (!item) return;
            catalog = null;
        } else if (!item || item.session.projectId !== session.projectId || item.session.parentId !== session.parentId) {
            catalog = null;
        } else {
            update_item(item, session);
        }
        revision.Fire();
    });

    function collect(tree, by_tag, stamp) {
        const sessions = new Map();
        for (const session of Sessions.List({ server: "*" })) {
            const key = session_key(session);
            if (!visible(session, tree, key)) continue;
            const item = { key, anchor: "session:" + key };
            update_item(item, session);
            sessions.set(key, item);
        }
        for (const key of stopped) if (!sessions.has(key)) stopped.delete(key);
        const groups = new Map();
        const assigned = by_tag ? tags.assignments.Get() : {};
        if (by_tag) {
            for (const tag of [tags.untagged, ...tags.folders.Get()]) groups.set(tag.id, { tag, items: [] });
        }
        for (const item of sessions.values()) {
            const { session, key } = item;
            const fork = entry(tree, key).fork_of;
            const agent = session.parentId && !fork;
            const parent = agent ? session_key({ serverId: session.serverId, id: session.parentId }) : fork;
            if (parent && sessions.has(parent)) {
                const root = sessions.get(parent);
                item.parent_key = parent;
                if (!root.children) root.children = [];
                root.children.push(item);
                continue;
            }
            if (agent) continue;
            if (by_tag) {
                (groups.get(assigned[key]) || groups.get(tags.untagged.id)).items.push(item);
            } else if (session.projectId) {
                const id = JSON.stringify([session.serverId, session.projectId]);
                if (!groups.has(id)) groups.set(id, { items: [] });
                groups.get(id).items.push(item);
            }
        }
        const limits = by_tag ? tag_limits : project_limits;
        for (const [id, limit] of limits) {
            const last = Math.ceil((groups.get(id)?.items.length || 0) / PAGE_SIZE) * PAGE_SIZE;
            if (last <= PAGE_SIZE) limits.delete(id);
            else if (limit > last) limits.set(id, last);
        }
        key_generation++;
        return { stamp, tree, tree_version: state.Version(), groups, sessions, limits };
    }

    function group_rows(id, group) {
        if (group.rows) return group.rows;
        group.branches = [];
        const rows = [];
        const versions = [];
        let reordered = false;
        function append(item, depth) {
            if (item.index !== undefined && item.index !== rows.length) reordered = true;
            item.group_id = id;
            item.depth = depth;
            item.index = rows.length;
            rows.push(item);
            versions.push(item.version);
            if (item.children) {
                group.branches.push(item);
                for (const child of item.children.sort(recent_first)) append(child, depth + 1);
                item.end = rows.length;
            }
        }
        for (const item of group.items.sort(recent_first)) {
            append(item, 0);
            item.end = rows.length;
        }
        group.rows = rows;
        group.versions = versions;
        group.counts = null;
        if (reordered) key_generation++;
        return rows;
    }

    function branch_summary(members, item, tree) {
        const summary = { agents: 0, forks: 0, names: [] };
        for (let i = item.index + 1; i < item.end; i++) {
            const child = members[i];
            const status = child.status;
            if (status === "busy") {
                if (entry(tree, child.key).fork_of) summary.forks++;
                else summary.agents++;
            } else if (status === "waiting-permission" || status === "waiting-question") summary.waiting = status;
            else if (status === "unread") summary.unread = true;
            else continue;
            if (summary.names.length < 6) summary.names.push(child.session.title);
        }
        return summary;
    }

    function render(view, props) {
        revision.Version();
        load_keys();
        const routed = Sessions.Routed();
        const selected = routed && session_key(routed);
        if (selected && recent[0] !== selected) {
            const index = recent.indexOf(selected);
            if (index >= 0) recent.splice(index, 1);
            recent.unshift(selected);
            if (recent.length > 128) recent.pop();
        }
        if (unread_keys.has(selected)) {
            set_unread(selected, false);
            const item = catalog?.sessions.get(selected);
            if (item) update_item(item, item.session);
        }
        const available = grouping.Get();
        const by_tag = (available === "both" ? tags.mode.Get() : available) === "tags";
        const project_for = icons.catalog();
        const visibility = by_tag ? tags.collapsed : collapsed;
        const hidden = visibility.Get();
        disclosure.Version();
        const compact = !!props.width && props.width < 100;
        const stamp = JSON.stringify([Sessions.CatalogVersion(), by_tag,
            tags.folders.Version(), tags.assignments.Version()]);
        if (catalog?.stamp !== stamp || catalog.tree_version !== state.Version()) catalog = collect(state.Get(), by_tag, stamp);
        const { groups, sessions, tree, limits } = catalog;
        const rows = [];
        const versions = [];
        const active = sessions.get(selected);
        const headers = [];
        const waiting = [];
        const unread = [];
        const pending = { waiting: [], unread: [] };
        const drag_group = "overtune-session-tag";
        function session_row({ session, key, anchor, status, depth, children, summary }) {
            const title = session.title || I18n.T("session.new");
            const origin = entry(tree, key);
            const kind = origin.fork_of ? "branch" : session.parentId ? "agent" : "";
            const compact_agent = compact && kind === "agent" && status === "busy";
            const details = summary ? [
                ...(summary.agents ? [I18n.T("branch.agents", { count: summary.agents })] : []),
                ...(summary.forks ? [I18n.T("branch.forks", { count: summary.forks })] : []),
                ...(summary.waiting ? [I18n.T(STATUS[summary.waiting])] : []),
                ...(summary.unread ? [I18n.T(STATUS.unread)] : []),
            ] : [];
            const label = [title, ...(status ? [I18n.T(STATUS[status])] : []), ...details].join(" · ");
            const source = origin.preview ? "\n" + I18n.T(origin.message ? "fork.after" : "fork.preview", { text: origin.preview }) : "";
            const menu = view.Handler(event => session_menu(session, anchor, event, depth));
            const button = ui.frame({
                key: anchor, layout: true, direction: "row", align: "center", h: 29, px: compact ? 2 : 7, gap: compact ? 2 : 6, grow: 1, minW: 0,
                radius: 6, hover: "surface-hover", selected: key === selected,
                label,
                onPress: view.Handler(() => select(session)), onContextMenu: menu,
                keys: ["shift+F10"], onKey: view.Handler(() => session_menu(session, anchor, null, depth)),
                help: label + source + (summary?.names.length ? "\n" + summary.names.join("\n") : "")
                    + (compact ? "" : "\n" + session.directory + " · " + session.serverId),
                helpSide: "right",
                ...(compact ? { justify: "center", helpDelay: 1 } : {}),
            }, [
                ...(kind && (!compact || compact_agent || (!status && !details.length)) ? [ui.row({ key: "kind", exit: "none" }, [
                    ui.icon("overtune-sessions-tree:" + kind, { size: 16, color: "icon-weak" }),
                ])] : []),
                ...(!compact ? [ui.row({ key: "title", grow: 1, minW: 0, shrink: true, enter: LABEL_FADE, exit: LABEL_FADE }, [
                    ui.text(title, { size: 12, grow: 1, shrink: true, minW: 0, fadeOut: true }),
                ])] : []),
                ...(details.length && !compact ? [ui.row({ key: "summary", gap: 3, align: "center", shrink: false }, [
                    ...["agents", "forks"].flatMap(type => summary[type] ? [
                        ui.icon("overtune-sessions-tree:" + (type === "agents" ? "agent" : "branch"), { size: 15, color: "icon-weak" }),
                        ui.text(String(summary[type]), { size: 11, tabular: true, color: "text-muted" }),
                    ] : []),
                    ...(summary.agents || summary.forks ? [indicator("busy")] : []),
                    ...(summary.waiting ? [indicator(summary.waiting)] : []),
                    ...(summary.unread ? [indicator("unread")] : []),
                ])] : []),
                ...(compact && details.length && !status ? [indicator(summary.waiting || (summary.unread ? "unread" : "busy"))] : []),
                ...(status && !compact_agent ? [ui.row({ key: "status", layout: true, align: "center" }, [indicator(status)])] : []),
                ...(compact && !kind && !status && !details.length ? [ui.row({ key: "initial", enter: LABEL_FADE, exit: "none" }, [
                    ui.text(Array.from(title)[0], { size: 12, color: "text-muted" }),
                ])] : []),
            ]);
            const toggle = I18n.T(summary ? "branch.open" : "branch.close");
            const row = ui.row({ h: 29, w: "full", align: "center",
                pl: compact ? 4 : (children ? 0 : 12) + Math.min(depth, 6) * 10, pr: compact ? 4 : 6 }, [
                ...(children ? [ui.frame({ key: "toggle:" + key, w: compact ? 17 : 22, h: 29, shrink: false,
                    align: "center", justify: "center", radius: 6, hover: "surface-hover", label: toggle, help: toggle,
                    onPress: view.Handler(() => toggle_branch(key, view.reducedMotion)) }, [
                    ui.icon(summary ? "chevron-right" : "chevron-down", { size: 12, color: "icon-weak" }),
                ])] : []),
                button,
            ]);
            if (!by_tag || depth) return row;
            return ui.dragItem({ key: "drag:" + key, verticalDrag: true, w: "full", h: 29, group: drag_group, data: key, label: title }, [row]);
        }

        const action = { variant: "ghost-muted", color: "icon-weak", size: "small" };
        const group_drag = by_tag ? "overtune-tag-order" : "overtune-project-order";
        const order = by_tag ? Array.from(groups.keys()) : Array.from(new Set([
            ...project_order.Get().filter(id => groups.has(id)), ...groups.keys(),
        ]));

        function reorder(event, target) {
            const from = order.indexOf(event.data);
            const to = order.indexOf(target);
            if (from < 0 || from === to || event.data === tags.untagged.id) return;
            const next = order.slice();
            next.splice(from, 1);
            const after = event.placement === "after" || (event.placement === "inside" && from < to);
            next.splice(next.indexOf(target) + (after ? 1 : 0), 0, event.data);
            if (by_tag) tags.folders.Set(next.slice(1).map(id => groups.get(id).tag));
            else project_order.Set(next);
        }

        for (const id of order) {
            const group = groups.get(id);
            const { tag, items } = group;
            const motion = transitions.get(id);
            const members = hidden[id] && !motion ? [] : group_rows(id, group);
            const first = items[0]?.session;
            const project = tag ? null : project_for(first);
            const name = tag ? tags.label(tag) : project.name;
            const heading = "heading:" + id;
            const create = () => tag ? tags.open(tag) : Layout.OpenDraft({ serverKey: first.serverId, directory: first.directory });
            const menu = event => tag ? tags.menu(tag, heading, event) : icons.menu(project, heading, event);
            const slot = rows.length;
            headers.push(slot);
            versions.push(JSON.stringify([id, hidden[id], slot, name, first?.directory, first?.serverId, project?.generation, project?.status, tag && tags.folders.Version()]));
            rows.push({ key: heading, header: true, render: () => {
                const row = ui.row({ h: 29, w: "full", align: "center", gap: 4 }, [
                    ui.frame({
                        key: heading, direction: "row", grow: 1, minW: 0, h: 29, px: 6, align: "center",
                        gap: 6, radius: 6, ...(compact ? { justify: "center" } : {}), hover: "surface-hover",
                        label: tag ? name : name + " · " + first.serverId,
                        help: tag ? name : name + " · " + first.serverId + "\n" + first.directory, helpSide: "right",
                        onPress: view.Handler(() => toggle_group(visibility, id, view.reducedMotion)),
                        ...(id !== tags.untagged.id ? {
                            onContextMenu: view.Handler(menu),
                            keys: ["shift+F10"], onKey: view.Handler(() => menu()),
                        } : {}),
                    }, [
                        ...(!compact ? [ui.row({ key: "toggle", exit: "none" }, [
                            ui.icon(hidden[id] ? "chevron-right" : "chevron-down", { size: 12, color: "icon-weak" }),
                        ])] : []),
                        tag ? tags.avatar(tag) : icons.avatar(project, 21),
                        ...(!compact ? [ui.row({ key: "name", grow: 1, minW: 0, shrink: true, enter: LABEL_FADE, exit: LABEL_FADE }, [
                            ui.text(name, { size: 13, weight: "medium", grow: 1, minW: 0, shrink: true, fadeOut: true }),
                        ])] : []),
                    ]),
                    ...(!compact && id !== tags.untagged.id ? [ui.iconButton({ ...action, key: "options:" + id, icon: "outline-dots",
                        label: I18n.T(tag ? "tag.icon" : "project.edit"), onPress: view.Handler(() => menu()) })] : []),
                    ...(!compact ? [ui.iconButton({ ...action, key: "new:" + id, icon: "plus", label: I18n.T("session.newIn", { name }),
                        onPress: view.Handler(create) })] : []),
                ]);
                const target = tag ? ui.dropZone({ key: "drop:" + slot, w: "full", h: 29, group: drag_group,
                    onDrop: view.Handler(event => {
                        if (sessions.has(event.data)) tags.move(event.data, id);
                    }) }, [row]) : row;
                if (id === tags.untagged.id) return target;
                return ui.dropZone({ key: group_drag + ":" + slot, group: group_drag, w: "full", h: 29,
                    onDrop: view.Handler(event => reorder(event, id)) }, [
                    ui.dragItem({ key: "move:" + id, group: group_drag, data: id, label: name,
                        verticalDrag: true, w: "full", h: 29 }, [target]),
                ]);
            } });
            if (!members.length) continue;
            // packages/app/src/shell/titlebar/sidebar-customized.tsx: лимит группы относится к корневым чатам.
            const page_key = "page:" + id;
            const limit = limits.get(id) || PAGE_SIZE;
            const end = items[limit - 1]?.end ?? members.length;
            const shown = Math.min(members.length, transitions.get(page_key)?.progress ?? end);
            const paged = items.length > PAGE_SIZE;
            const height = Math.round((shown + (paged ? 1 : 0)) * 29 * (motion?.progress ?? 1));
            const body = Math.min(height, Math.round(shown * 29));
            const count = Math.ceil(body / 29);
            if (!height) continue;
            const start = rows.length;
            if (!group.counts) {
                const counts = { waiting: [], unread: [] };
                for (const item of members) {
                    if (item.status === "waiting-permission" || item.status === "waiting-question") counts.waiting.push(item.index);
                    if (item.status === "unread") counts.unread.push(item.index);
                }
                group.counts = counts;
            }
            const branching = group.branches.some(item => item.index < count && (folded.has(item.key) || transitions.has(item.key)));
            const positions = branching ? [] : null;
            if (branching) {
                function append(index, scale) {
                    const item = members[index];
                    const closed = folded.has(item.key);
                    const height = Math.round((index === count - 1 && body % 29 || 29) * scale);
                    const summary = closed ? branch_summary(members, item, tree) : null;
                    if (height) {
                        positions[index] = rows.length;
                        if (!summary && height === 29) {
                            rows.push(item);
                            versions.push(item.version);
                        } else {
                            rows.push({ ...item, summary, height });
                            versions.push(JSON.stringify([item.version, summary, height]));
                        }
                    }
                    if (!item.children) return index + 1;
                    const progress = transitions.get(item.key)?.progress ?? (closed ? 0 : 1);
                    if (height && progress) {
                        let child = index + 1;
                        while (child < item.end && child < count) child = append(child, scale * progress);
                    }
                    return item.end;
                }
                let index = 0;
                while (index < count) index = append(index, 1);
            } else {
                rows.push(...(count === members.length ? members : members.slice(0, count)));
                versions.push(...(count === members.length ? group.versions : group.versions.slice(0, count)));
                if (body % 29) {
                    rows[rows.length - 1] = { ...rows[rows.length - 1], height: body % 29 };
                    versions[versions.length - 1] += ":" + body % 29;
                }
            }
            const position = index => branching ? positions[index] : start + index;
            function collect_status(indices, visible, rest) {
                for (const i of indices) {
                    if (i < count && position(i) != null) visible.push(position(i));
                    else if (!hidden[id] && (i >= end || i < count)) rest.push(members[i]);
                }
            }
            collect_status(group.counts.waiting, waiting, pending.waiting);
            collect_status(group.counts.unread, unread, pending.unread);
            if (active?.group_id === id && active.index < count && position(active.index) != null) versions[position(active.index)] += ":selected";
            if (height > body) {
                const footer = height - body;
                versions.push(JSON.stringify([page_key, limit, items.length, footer]));
                rows.push({ key: page_key, height: footer, render: () => {
                    function button(more) {
                        const label = I18n.T(more ? "page.more" : "page.less");
                        return ui.frame({ key: more ? "more" : "less", direction: "row", h: 29, grow: 1, minW: 0,
                            align: "center", justify: "center", radius: 6, hover: "surface-hover", label, help: label,
                            onPress: view.Handler(() => {
                                const next = limit + (more ? PAGE_SIZE : -PAGE_SIZE);
                                if (next === PAGE_SIZE) limits.delete(id);
                                else limits.set(id, next);
                                animate(page_key, transitions.get(page_key)?.progress ?? end,
                                    items[next - 1]?.end ?? members.length, view.reducedMotion);
                                disclosure.Fire();
                            }) }, [
                            compact ? ui.icon(more ? "chevron-down" : "chevron-up", { size: 13, color: "icon-weak" })
                                : ui.text(label, { size: 12, color: "text-muted", shrink: true, fadeOut: true }),
                        ]);
                    }
                    return ui.row({ w: "full", h: 29 }, [
                        ...(limit < items.length ? [button(true)] : []),
                        ...(limit > PAGE_SIZE ? [button(false)] : []),
                    ]);
                } });
            }
        }

        viewport.Version();
        const fade_rows = 2;
        const below = (indices, end) => {
            const first = indices.findIndex(index => index >= end - fade_rows);
            return first < 0 ? 0 : indices.length - first;
        };
        const waiting_below = below(waiting, visible_end);
        const unread_below = below(unread, visible_end);
        const questions = waiting_below + pending.waiting.length;
        const replies = unread_below + pending.unread.length;
        const target = rows[waiting[waiting.length - waiting_below]] ?? pending.waiting[0]
            ?? rows[unread[unread.length - unread_below]] ?? pending.unread[0];
        async function jump() {
            if (target === pending.waiting[0] || target === pending.unread[0]) {
                const id = target.group_id;
                const index = groups.get(id).items.findIndex(item => item.end > target.index);
                if (index >= (limits.get(id) || PAGE_SIZE)) limits.set(id, (Math.floor(index / PAGE_SIZE) + 1) * PAGE_SIZE);
                branches.load();
                const previous = folded.size;
                for (let key = target.parent_key; key; key = sessions.get(key).parent_key) {
                    folded.delete(key);
                    transitions.delete(key);
                }
                if (previous !== folded.size) branches.save();
                transitions.delete("page:" + id);
                disclosure.Fire();
                await task.wait();
            }
            Layout.ScrollToRow("sessions", target.anchor);
        }
        const hint = I18n.T("status.below", { waiting: questions, unread: replies });
        const counter = (count, fill) => ui.row({ align: "center", gap: 5 }, [
            ui.box({ w: 7, h: 7, radius: 4, fill }),
            ui.text(String(count), { size: 12, color: "text-base", tabular: true }),
        ]);
        const base = Theme.Resolve("bg-base").slice(0, 7);
        const modes = ["projects", "tags"];
        return ui.col({ key: "tree", w: "full", grow: 1, minH: 0, gap: 4 }, [
            ui.frame({ key: "tools", direction: "row", w: "full", h: 36,
                align: "center", justify: compact ? "center" : "end", gap: 4 }, [
                ...(!compact && available !== "both" ? [ui.text(I18n.T("mode." + available), { grow: 1, size: 12, color: "text-muted" })] : []),
                ...(!compact && available === "both" ? [ui.row({ key: "modes", enter: LABEL_FADE, exit: LABEL_FADE,
                    grow: 1, minW: 0, h: 28, radius: 7, pad: 2, gap: 2, fill: "surface-1" }, modes.map(mode => {
                        const active = by_tag === (mode === "tags");
                        const label = I18n.T("mode." + mode);
                        return ui.frame({ key: mode, direction: "row", grow: 1, minW: 0, h: 24, radius: 5,
                            align: "center", justify: "center", fill: active ? "surface-3" : "surface-1",
                            hover: "surface-hover", label, onPress: view.Handler(() => tags.mode.Set(mode)) }, [
                            ui.text(label, { size: 12, weight: "medium", color: active ? "text-base" : "text-muted", shrink: true, fadeOut: true }),
                        ]);
                    }))] : []),
                ui.iconButton({ ...action, key: "project", icon: "folder-add-left", label: by_tag ? I18n.T("tag.new") : I18n.T("project.open"),
                    onPress: view.Handler(() => by_tag ? tags.create() : Layout.OpenProject(Servers.Current() || "local")) }),
            ]),
            ui.frame({
                key: "overtune-sessions-tree:sessions", w: "full", grow: 1, minH: 0, scrollY: true, stickyHeaders: headers,
            }, [ui.virtualList({
                key: "rows", w: "full", scrollY: false, count: rows.length + 4, estimatedRowHeight: 29,
                onVisibleRows: !waiting.length && !unread.length ? undefined : view.Handler(event => {
                    visible_end = event.last;
                    if (below(waiting, visible_end) !== waiting_below || below(unread, visible_end) !== unread_below) viewport.Fire();
                }),
                version: JSON.stringify([key_generation, I18n.Locale().id, compact, project_order.Version(),
                    transitions.size > 1 ? headers : null]),
                rowVersions: versions,
                rowKey: index => index === 0 ? "top" : index < rows.length ? (rows[index].anchor || rows[index].key) : "tail:" + (index - rows.length),
                renderRow: index => {
                    const row = rows[index];
                    if (!row) return ui.box({ h: 29 });
                    return ui.col({ ...(row.header ? { fill: "bg-base" } : {}), h: row.height || 29, clip: !!row.height, w: "full", exit: "none" }, [
                        ui.col({ key: row.anchor || row.key, h: 29, shrink: false, w: "full", enter: LABEL_FADE, exit: "none" }, [row.render ? row.render() : session_row(row)]),
                    ]);
                },
            })]),
            ui.box({ pin: { left: 0, right: 0, bottom: 0 }, h: fade_rows * 29,
                gradient: [base + "00", base + "aa", base], angle: 180 }),
            ...(target == null ? [] : [ui.row({ pin: { left: 0, right: 0, bottom: 6 }, justify: "center" }, [
                ui.frame({ key: "next-session", direction: "row", h: 28, gap: 9, px: compact ? 6 : 11,
                    align: "center", radius: 14, border: "border-weak", fill: "surface-2", hover: "surface-hover",
                    label: hint, help: hint, helpSide: "right", onPress: view.Handler(jump) }, [
                    ui.icon("arrow-down-to-line", { size: 16, color: "icon-base" }),
                    ...(!compact && questions ? [counter(questions, "status-warning")] : []),
                    ...(!compact && replies ? [counter(replies, "status-info")] : []),
                    ...(compact ? [ui.box({ w: 6, h: 6, radius: 3, fill: questions ? "status-warning" : "status-info" })] : []),
                ]),
            ])]),
        ]);
    }

    ctx.AddSlot({ id: "tree", at: "sidebar.replace", order: 90, render });
    ctx.AddSlot({ id: "fork-origin", at: "session.header", render: (view) => {
        const session = Sessions.Routed();
        const origin = session && entry(state.Get(), session_key(session));
        const parent = origin && origin.fork_of;
        if (!parent) return null;
        const [server, id] = JSON.parse(parent);
        const original = Sessions.Get(id, server);
        const message = origin.message || origin.before;
        return ui.button({ text: I18n.T("fork.origin", { name: original ? original.title : I18n.T("fork.session") }), size: "small", variant: "ghost",
            onPress: view.Handler(() => {
                if (!message || !Timeline.ScrollToMessage(id, message, { highlight: true })) select({ id, serverId: server });
            }) });
    } });
});
