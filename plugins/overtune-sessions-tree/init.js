const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DISCLOSURE_SECONDS = { opening: 0.25, closing: 0.13 };
const PAGE_SIZE = 5;
const MAX_SAVED_KEYS = 4096;
const ROW_H = 29;
const ROW_HIGHLIGHT = 26;
const LABEL_FADE = "fade spring:0.25";
const TITLE_ENTER = "fade blur spring:0.35";
const TITLE_EXIT = "fade blur spring:0.28";
const COLORS = ["avatar-blue", "avatar-purple", "avatar-green", "avatar-cyan", "avatar-orange", "avatar-pink"];

function project_color(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
    return COLORS[hash % COLORS.length];
}

function session_key(session) {
    return JSON.stringify([session.serverId || session.server, session.sessionId || session.id]);
}

function event_data(event) {
    return event.data?.sessionID ? event.data : event.data?.data;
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
    const fork_markers = Store.Value("forkMarkers", false);
    const nesting = require("./nesting")(ctx, tags, session_key, effective_updated);
    require("./settings")(ctx, grouping, fork_markers, nesting.archive_children);
    const revision = ctx.CreateSignal();
    const disclosure = ctx.CreateSignal();
    const recent_bumps = new Map();
    const prompt_receipts = new Set();

    // HyperTune has its own task lifecycle. Native activity, permissions and branch counts stay independent.
    const hyper = new Map();
    const hyper_revision = ctx.CreateSignal();
    const phases = ["running", "waiting", "reviewing", "continuing", "verified", "blocked",
        "stopped", "needs_input", "budget_reached", "failed"];
    const reasons = ["working", "jobs", "review", "gap", "once", "confirmed", "answered", "denied",
        "unclear", "unsafe", "blocked", "incomplete", "repeat", "input", "restart", "cancelled", "changed",
        "attempts", "rounds", "stalls", "review_invalid", "review_error", "job_error", "job_identity", "execution", "send_error"];

    function hyper_step(previous, event) {
        if (event.type === "clear") return { phase: "empty" };
        if (event.type === "read") return { phase: "loading", directory: event.directory };
        if (previous !== event.request) return previous;
        const data = event.data;
        if (!phases.includes(data?.phase) || !reasons.includes(data.reason)) return { phase: "empty" };
        const counts = {};
        for (const key of ["rounds", "roundLimit", "jobs", "used", "limit"]) {
            const value = data[key];
            if (Number.isSafeInteger(value) && value >= 0 && value <= 1000000) counts[key] = value;
        }
        const details = {};
        for (const key of ["goal", "question", "next"]) {
            const value = data[key];
            if (typeof value === "string" && value.length <= 120 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value))
                details[key] = value;
        }
        if (["<", "<=", ">", ">="].includes(data.operator) && Number.isFinite(data.target)) {
            details.target = data.operator + " " + data.target;
            if (Number.isFinite(data.best)) details.best = data.best;
        }
        return { phase: "ready", directory: previous.directory, status: data.phase, reason: data.reason, ...counts, ...details };
    }

    function hyper_change(key, event) {
        const previous = hyper.get(key);
        const next = hyper_step(previous, event);
        if (next === previous || (!previous && next.phase === "empty")) return;
        if (next.phase === "empty") hyper.delete(key);
        else hyper.set(key, next);
        if (previous?.phase === "ready" || next.phase === "ready") {
            const item = catalog?.sessions.get(key);
            if (item) update_item(item, item.session);
            hyper_revision.Fire();
            revision.Fire();
        }
        return next;
    }

    function hyper_read(session) {
        if (!session?.id || !session.serverId) return;
        const key = session_key(session);
        const directory = session.directory;
        if (!directory || session.agent !== "overtune-mode-hypertune" || session.archived || session.draft ||
            (session.parentId && !entry(state.Get(), key).fork_of) || !Server.RpcAsync) {
            hyper_change(key, { type: "clear" });
            return;
        }
        if (!hyper.has(key) && hyper.size >= 128) hyper_change(hyper.keys().next().value, { type: "clear" });
        const request = hyper_change(key, { type: "read", directory });
        const finish = data => hyper_change(key, { type: "reply", request, data });
        try {
            Server.RpcAsync("overtune.hypertune", "status", { sessionID: session.id }, {
                server: session.serverId, directory,
            }).then(response => finish(response.json?.output), () => finish(null));
        } catch { finish(null); }
    }

    function hyper_event(event) {
        const id = event_data(event)?.sessionID;
        if (!event.serverId || !id || (event.type === "session.inbox.enqueued" &&
            event_data(event).item?.type !== "user")) return;
        const key = session_key({ serverId: event.serverId, id });
        if (event.type === "rpc.overtune.hypertune.changed") {
            const session = Sessions.Get(id, event.serverId);
            if (session && (!event.directory || event.directory === session.directory)) hyper_read(session);
        } else hyper_change(key, { type: "clear" });
    }

    function hyper_details(task) {
        const text = [task.question || I18n.T("hyper." + task.reason)];
        if (task.target || task.goal) text.push(I18n.T("hyper.target", { value: task.target || task.goal }));
        if (task.best != null) text.push(I18n.T("hyper.best", { value: task.best }));
        if (task.next) text.push(I18n.T("hyper.next", { value: task.next }));
        if (task.limit != null) text.push(I18n.T("hyper.trials", { count: task.used, limit: task.limit }));
        if (task.roundLimit != null) text.push(I18n.T("hyper.continuations", { count: task.rounds, limit: task.roundLimit }));
        if (task.jobs) text.push(I18n.T("hyper.outstanding", { count: task.jobs }));
        return text;
    }

    function hyper_hint(task) {
        return ["HyperTune", ...hyper_details(task)].join(" · ");
    }

    function composer_task({ sessionId, directory }) {
        const serverId = Servers.Current();
        if (!serverId || !sessionId || !directory || Sessions.TeamTuneMode?.() === "pending") return;
        const key = session_key({ id: sessionId, serverId });
        const task = hyper.get(key);
        if (task?.phase !== "ready" || task.directory !== directory) return;
        const session = Sessions.Get(sessionId, serverId);
        if (session?.directory !== directory || session.agent !== "overtune-mode-hypertune" || session.archived ||
            (session.parentId && !entry(state.Get(), key).fork_of)) return;
        return task;
    }

    // Same slot as plugins/goal/init.js. The native activity and permission indicators remain separate.
    ctx.AddComposerPill({
        id: "hypertune",
        show(props) {
            hyper_revision.Version();
            const task = composer_task(props);
            if (!task) return null;
            const tone = task.status === "verified" ? "success" :
                ["running", "reviewing", "continuing", "waiting"].includes(task.status) ? "accent" : "warning";
            return { label: "HyperTune · " + I18n.T("hyper.phase." + task.status), title: hyper_hint(task), tone };
        },
        renderMenu(view, props) {
            const task = composer_task(props);
            if (!task) return null;
            const version = JSON.stringify([Servers.Current(), props.directory, I18n.Locale().id, hyper_revision.Version()]);
            return view.Memo("hyper-menu-" + props.sessionId, version, () =>
                ui.col({ key: "hyper-detail", w: "full", maxH: 240, scrollY: true, gap: 6, px: 8, pb: 8 },
                    hyper_details(task).map((text, i) => ui.text(text, {
                        key: "detail-" + i, size: 13, lineHeight: 20, wrap: true, dir: "auto", color: "text-chrome",
                    }))));
        },
    });

    for (const name of ["rpc.overtune.hypertune.changed", "session.prompted", "session.user.message", "session.inbox.enqueued",
        "session.archived", "session.deleted", "session.revert.staged", "session.agent.selected",
        "session.model.selected", "session.moved"]) Server.OnEvent(name, { server: "*" }).Connect(hyper_event);
    Sessions.RoutedChanged.Connect(() => hyper_read(Sessions.Routed()));
    require("./teamtune")(ctx);
    if (Server.Connected) Server.Connected.Connect(up => {
        for (const key of Array.from(hyper.keys())) hyper_change(key, { type: "clear" });
        if (up) hyper_read(Sessions.Routed());
    });

    function effective_updated(session) {
        const key = session_key(session);
        return Math.max(session.updated ?? session.created ?? 0, recent_bumps.get(key) ?? 0);
    }

    function recent_first(a, b) {
        return (b.rank ?? effective_updated(b.session)) - (a.rank ?? effective_updated(a.session));
    }
    const transitions = new Map();
    const project_limits = new Map();
    const tag_limits = new Map();
    const folded = new Set();
    const unread_keys = new Set();
    const manual_unread = new Set();
    const pinned_keys = new Set();
    const branches = saved_keys("foldedBranches", folded);
    const replies = saved_keys("unreadReplies", unread_keys);
    const manual = saved_keys("manualUnread", manual_unread);
    const pins = saved_keys("projectPins", pinned_keys);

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
        const changed = replies.load();
        const pins_changed = pins.load();
        if (manual.load() || changed || pins_changed) catalog = null;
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
    const invalid_drop = Store.Memory("invalidDrop", "");
    let visible_start = 0;
    let visible_end = 0;

    const stopped = new Set();
    let catalog;
    let key_generation = 0;
    let reorder = { phase: "idle" };
    let last_positions = new Map();

    function reorder_offset(motion, key) {
        return motion ? Math.round((motion.offsets.get(key) || 0) * motion.remaining * 10) / 10 : 0;
    }

    function reorder_rows(rows, by_tag, reduced) {
        if (by_tag || reduced || transitions.size) {
            reorder = { phase: "idle" };
            last_positions.clear();
            return null;
        }
        const first = Math.max(0, visible_start - 6);
        const end = Math.min(rows.length, Math.max(first + 32, Math.min(visible_end + 6, first + 96)));
        const positions = new Map();
        for (let i = first; i < end; i++) {
            if (rows[i]?.session) positions.set(rows[i].anchor, i);
        }
        if (reorder.phase === "queued") {
            const offsets = new Map();
            for (const [key, index] of positions) {
                const old = last_positions.get(key);
                if (old == null) continue;
                const offset = (old - index) * ROW_H + reorder_offset(reorder.previous, key);
                if (offset) offsets.set(key, offset);
            }
            if (offsets.size) {
                // Virtual rows are positioned before Rune's layout animation can see the move.
                // Keep the new order and translate only the rows already in the viewport.
                const motion = { phase: "moving", offsets, remaining: 1 };
                reorder = motion;
                task.spawn(async () => {
                    await task.wait();
                    let elapsed = 0;
                    while (reorder === motion) {
                        elapsed += await task.wait();
                        if (reorder !== motion) return;
                        const t = Math.min(1, elapsed / 0.18);
                        motion.remaining = 1 - t * t * (3 - 2 * t);
                        if (t === 1) reorder = { phase: "idle" };
                        disclosure.Fire();
                    }
                });
            } else {
                reorder = { phase: "idle" };
            }
        }
        last_positions = positions;
        if (reorder.phase !== "moving") return null;
        const offsets = new Map();
        for (const [key, index] of positions) {
            const y = reorder_offset(reorder, key);
            if (y) offsets.set(key, { index, y });
        }
        return offsets;
    }

    function bump_recent(key) {
        if (!key) return;
        let top = 0;
        for (const session of Sessions.List({ server: "*" })) {
            const value = effective_updated(session);
            if (value > top) top = value;
        }
        const next = Math.max(top, recent_bumps.get(key) ?? 0) + 1;
        recent_bumps.set(key, next);
        catalog = null;
        return true;
    }

    function drop_recent(key) {
        if (recent_bumps.delete(key)) catalog = null;
    }

    function prompt_sent(event) {
        const data = event_data(event);
        if (!data || !data.sessionID) return;
        const key = session_key({ serverId: event.serverId, id: data.sessionID });
        if (data.messageID) {
            const receipt = JSON.stringify([key, data.messageID]);
            if (prompt_receipts.has(receipt)) return;
            prompt_receipts.add(receipt);
            if (prompt_receipts.size > 512) prompt_receipts.delete(prompt_receipts.values().next().value);
        }
        if (bump_recent(key)) {
            if (reorder.phase !== "queued") {
                reorder = { phase: "queued", previous: reorder.phase === "moving" ? reorder : null };
            }
            revision.Fire();
        }
    }

    function clear_open_marks(key) {
        load_keys();
        const manual_changed = set_manual_unread(key, false);
        const had_reply = unread_keys.has(key);
        if (had_reply) set_unread(key, false);
        const had_stopped = stopped.delete(key);
        if (manual_changed || had_reply || had_stopped) {
            const item = catalog?.sessions.get(key);
            if (item) update_item(item, item.session);
            return true;
        }
        return false;
    }

    function clear_archived_marks(key) {
        load_keys();
        branches.load();
        let changed = false;
        if (folded.delete(key)) {
            branches.save();
            changed = true;
        }
        if (set_manual_unread(key, false)) changed = true;
        if (unread_keys.has(key)) {
            set_unread(key, false);
            changed = true;
        }
        if (stopped.delete(key)) changed = true;
        drop_recent(key);
        if (changed) {
            const item = catalog?.sessions.get(key);
            if (item) update_item(item, item.session);
        }
        return changed;
    }

    function set_unread(key, value) {
        if (unread_keys.has(key) === value) return;
        if (value) unread_keys.add(key);
        else unread_keys.delete(key);
        replies.save();
    }

    function set_manual_unread(key, value) {
        manual.load();
        if (manual_unread.has(key) === value) return false;
        if (value) manual_unread.add(key);
        else manual_unread.delete(key);
        manual.save();
        return true;
    }

    function update_outcome(event) {
        const data = event_data(event);
        if (!data || !data.sessionID) return;
        const key = session_key({ serverId: event.serverId, id: data.sessionID });
        load_keys();
        let manual_changed = false;
        if (event.type === "session.archived" || event.type === "session.deleted") {
            if (event.type === "session.deleted") {
                nesting.forget(key);
                if (pinned_keys.delete(key)) pins.save();
            }
            if (folded.delete(key)) branches.save();
            manual_changed = set_manual_unread(key, false);
            drop_recent(key);
        }
        if (event.type === "session.viewed") {
            const had_reply = unread_keys.has(key);
            const had_manual = set_manual_unread(key, false);
            if (!had_reply && !had_manual) return;
            set_unread(key, false);
            stopped.delete(key);
            const item = catalog?.sessions.get(key);
            if (item) update_item(item, item.session);
            revision.Fire();
            return;
        }
        const succeeded = event.type === "session.execution.succeeded";
        const interrupted = event.type === "session.execution.interrupted" && data.reason === "user";
        if (!succeeded && !interrupted && !unread_keys.has(key) && !stopped.has(key)) {
            if (manual_changed) revision.Fire();
            return;
        }
        if (interrupted) stopped.add(key);
        else stopped.delete(key);
        const item = catalog?.sessions.get(key);
        const agent = item?.session.parentId && !entry(catalog.tree, key).fork_of;
        set_unread(key, succeeded && !agent);
        if (item) update_item(item, item.session);
        if (succeeded) bump_recent(key);
        revision.Fire();
    }

    hyper_read(Sessions.Routed());
    Server.OnEvent("session.execution.", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.viewed", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.archived", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.deleted", { server: "*" }).Connect(update_outcome);
    Server.OnEvent("session.prompted", { server: "*" }).Connect(prompt_sent);
    Server.OnEvent("session.user.message", { server: "*" }).Connect(prompt_sent);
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
        if (nesting.layout.Get()[key]?.parent != null) return;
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
        if (clear_open_marks(session_key({
            serverId: session.serverId ?? session.server,
            id: session.sessionId ?? session.id,
        }))) revision.Fire();
        Tabs.Open({ sessionId: session.id, server: session.serverId });
    }

    const recent = [];
    let last_selected;

    function archive_successor(session, key) {
        const tree = state.Get();
        const parent = catalog?.sessions.get(key)?.parent_key ?? nesting.layout.Get()[key]?.parent ?? entry(tree, key).fork_of;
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

    async function archive_session(session) {
        // Stop without resume=true so queued steers cannot restart the run.
        const stopped = await request(session, "POST", "/interrupt");
        if (!stopped.ok) throw new Error(stopped.error || I18n.T("session.saveFailed"));
        return request(session, "PATCH", "", { archived: true });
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
        if (!depth && catalog?.sessions.get(key)?.pin_rank !== undefined) {
            options.push({ id: "pin", title: I18n.T(pinned_keys.has(key) ? "session.unpin" : "session.pin") });
        }
        if (!session.draft) {
            options.push(
                { id: "unread", title: I18n.T("session.markUnread") },
                { id: "fork", title: I18n.T("fork.menu") },
                { id: "archive", title: I18n.T("session.archive"), danger: true },
            );
        }
        if (!options.length) return;
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: options });
        if (choice === "tag") await tags.choose(key);
        else if (choice === "pin") {
            if (catalog?.sessions.get(key)?.pin_rank === undefined) return;
            pins.load();
            if (!pinned_keys.delete(key)) pinned_keys.add(key);
            pins.save();
            catalog = null;
            revision.Fire();
        } else if (choice === "unread") {
            if (set_manual_unread(key, true)) {
                const item = catalog?.sessions.get(key);
                if (item) update_item(item, item.session);
                revision.Fire();
            }
        } else if (choice === "rename" || choice === "archive") {
            const archive = choice === "archive";
            const title = archive ? "" : (await Dialog.PromptAsync({ title: I18n.T("session.renameTitle"), initial: session.title }) || "").trim();
            if (!archive && !title) return;
            try {
                if (archive) {
                    const nested = await nesting.archive_list(catalog?.sessions.get(key));
                    if (!nested) return;
                    for (const child of nested) {
                        const saved = await archive_session(child);
                        if (!saved.ok) throw new Error(saved.error || I18n.T("session.saveFailed"));
                        const child_key = session_key(child);
                        clear_archived_marks(child_key);
                        close_archived(child, child_key);
                    }
                }
                const response = archive ? await archive_session(session) : await request(session, "PATCH", "", { title });
                if (!response.ok) throw new Error(response.error || I18n.T("session.saveFailed"));
                if (archive) {
                    clear_archived_marks(key);
                    close_archived(session, key);
                }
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
            : manual_unread.has(item.key) || unread_keys.has(item.key) ? "unread"
            : stopped.has(item.key) ? "stopped" : null;
        const status = activity === "busy" && session.waitingForSubagents ? null : activity;
        const task = hyper.get(item.key);
        const badge = task?.phase === "ready" && session.agent === "overtune-mode-hypertune" &&
            task.directory === session.directory ? task : null;
        const base = status ? session.version + ":" + status : session.version;
        const version = badge ? JSON.stringify([base, badge]) : base;
        if (item.group_id) {
            // Only mutate the group through the catalog that still owns this item.
            const group = catalog?.sessions.get(item.key) === item ? catalog.groups.get(item.group_id) : null;
            if (group) {
                if (item.session.updated !== session.updated) {
                    delete item.rank;
                    group.rows = null;
                }
                if (group.rows) {
                    group.versions[item.index] = version;
                    if (status !== item.status) group.counts = null;
                }
            }
        }
        item.session = session;
        item.status = status;
        item.hyper = badge;
        item.version = version;
    }

    function visible(session, tree, key) {
        return !session.archived && (!session.parentId || entry(tree, key).fork_of || session.busy
            || ["busy", "waiting-question", "waiting-permission"].includes(session.status));
    }

    Sessions.Changed.Connect(event => {
        if (!catalog) return;
        const session = Sessions.Get(event.id, event.serverId);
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
        const present = new Set();
        for (const session of Sessions.List({ server: "*" })) {
            const key = session_key(session);
            present.add(key);
            if (!visible(session, tree, key)) continue;
            const item = { key, anchor: "session:" + key };
            update_item(item, session);
            sessions.set(key, item);
        }
        for (const key of stopped) if (!sessions.has(key)) stopped.delete(key);
        for (const key of recent_bumps.keys()) if (!present.has(key)) recent_bumps.delete(key);
        const groups = new Map();
        const pin_order = new Map();
        const positions = nesting.layout.Get();
        if (!by_tag) for (const key of pinned_keys) pin_order.set(key, pin_order.size + 1);
        const assigned = by_tag ? tags.assignments.Get() : {};
        if (by_tag) {
            for (const tag of [tags.untagged, ...tags.folders.Get()]) groups.set(tag.id, { tag, items: [] });
        }
        nesting.link(sessions, tree, by_tag);
        if (!by_tag) {
            for (const [key, rank] of recent_bumps) {
                let root = sessions.get(key);
                if (!root?.parent_key || root.agent) continue;
                for (let depth = 0; root?.parent_key && depth < sessions.size; depth++) {
                    root = sessions.get(root.parent_key);
                }
                if (root && !root.parent_key) root.branch_rank = Math.max(root.branch_rank ?? 0, rank);
            }
        }
        for (const item of sessions.values()) {
            const { session, key } = item;
            if (item.parent_key || item.agent) continue;
            if (by_tag) {
                (groups.get(assigned[key]) || groups.get(tags.untagged.id)).items.push(item);
            } else if (session.projectId) {
                if (!session.draft && !session.parentId && !entry(tree, key).fork_of && !positions[key]?.parent) {
                    item.pin_rank = pin_order.get(key) || 0;
                }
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
        return { stamp, tree, by_tag, tree_version: state.Version(), groups, sessions, limits };
    }

    function group_rows(id, group) {
        if (group.rows) return group.rows;
        group.branches = [];
        const rows = [];
        const versions = [];
        let reordered = false;
        function append(item, depth, stems, last) {
            if (item.index !== undefined && item.index !== rows.length) reordered = true;
            item.group_id = id;
            item.depth = depth;
            item.stems = stems;
            item.last = last;
            item.index = rows.length;
            rows.push(item);
            versions.push(item.version);
            if (item.children) {
                group.branches.push(item);
                const children = item.children.sort(recent_first);
                const next = depth && depth <= 6 && !last ? stems | (1 << (depth - 1)) : stems;
                for (let i = 0; i < children.length; i++) append(children[i], depth + 1, next, i === children.length - 1);
                item.end = rows.length;
            }
        }
        const rank = item => Math.max(item.rank ?? effective_updated(item.session), item.branch_rank ?? 0);
        for (const item of group.items.sort((a, b) => (b.pin_rank || 0) - (a.pin_rank || 0) || rank(b) - rank(a))) {
            append(item, 0, 0, true);
            item.end = rows.length;
        }
        group.rows = rows;
        group.versions = versions;
        group.counts = null;
        if (reordered) key_generation++;
        return rows;
    }

    function branch_summary(members, item, tree) {
        const summary = { agents: 0, forks: 0, chats: 0, names: [] };
        for (let i = item.index + 1; i < item.end; i++) {
            const child = members[i];
            const status = child.status;
            if (status === "busy") {
                if (entry(tree, child.key).fork_of) summary.forks++;
                else if (child.agent) summary.agents++;
                else summary.chats++;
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
        if (last_selected === undefined) {
            last_selected = selected;
        } else if (selected !== last_selected) {
            if (selected && set_manual_unread(selected, false)) {
                const item = catalog?.sessions.get(selected);
                if (item) update_item(item, item.session);
            }
            last_selected = selected;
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
        const mark_forks = fork_markers.Get();
        const compact = !!props.width && props.width < 100;
        const stamp = JSON.stringify([Sessions.CatalogVersion(), by_tag, nesting.layout.Version(),
            tags.folders.Version(), tags.assignments.Version()]);
        if (catalog?.stamp !== stamp || catalog.tree_version !== state.Version()) catalog = collect(state.Get(), by_tag, stamp);
        const { groups, sessions, tree, limits } = catalog;
        const rows = [];
        const versions = [];
        const active = sessions.get(selected);
        const headers = [];
        const waiting = [];
        const unread = [];
        const drag_group = "overtune-session-tag";
        const invalid_key = invalid_drop.Get();
        function drag_over(event, key) {
            const invalid = nesting.invalid_project(catalog, event.data, catalog?.sessions.get(key)) ? key : "";
            if (invalid !== invalid_drop.Get()) invalid_drop.Set(invalid);
        }
        function drop(event, target, group_id) {
            if (!catalog || catalog.by_tag !== by_tag) return;
            const parent = nesting.place(catalog, event, target, group_id);
            if (parent === undefined) return;
            if (parent && folded.has(parent)) toggle_branch(parent, view.reducedMotion);
            catalog = null;
            revision.Fire();
        }
        function session_row({ session, key, anchor, status, hyper, depth, children, summary, stems, last, pin_rank }) {
            const title = session.title || I18n.T("session.new");
            const origin = entry(tree, key);
            const working_agent = session.parentId && !origin.fork_of && status === "busy";
            const details = summary ? [
                ...(summary.agents ? [I18n.T("branch.agents", { count: summary.agents })] : []),
                ...(summary.chats ? [I18n.T("branch.chats", { count: summary.chats })] : []),
                ...(summary.forks ? [I18n.T("branch.forks", { count: summary.forks })] : []),
                ...(summary.waiting ? [I18n.T(STATUS[summary.waiting])] : []),
                ...(summary.unread ? [I18n.T(STATUS.unread)] : []),
            ] : [];
            const task = hyper && (!session.parentId || origin.fork_of) ? hyper : null;
            const label = [title, ...(task ? [hyper_hint(task)] : []), ...(pin_rank ? [I18n.T("session.pinned")] : []), ...(status ? [I18n.T(STATUS[status])] : []), ...details].join(" · ");
            const original = origin.fork_of && sessions.get(origin.fork_of);
            const parent_hint = original ? "\n" + I18n.T("nest.source", { name: original.session.title || original.session.id }) : "";
            const source = origin.preview ? "\n" + I18n.T(origin.message ? "fork.after" : "fork.preview", { text: origin.preview }) : "";
            const menu = view.Handler(event => session_menu(session, anchor, event, depth));
            const title_enter = view.reducedMotion ? "none" : TITLE_ENTER;
            const title_exit = view.reducedMotion ? "none" : TITLE_EXIT;
            const button = ui.frame({
                key: anchor, layout: true, direction: "row", align: "center", h: ROW_HIGHLIGHT, px: compact ? 2 : 7, gap: compact ? 2 : 6, grow: 1, minW: 0,
                radius: 6, hover: "surface-hover", selected: key === selected,
                ...(key === invalid_key ? { fill: "status-danger-bg", border: "status-danger", borderWidth: 1.5 } : {}),
                label,
                onPress: view.Handler(() => select(session)), onContextMenu: menu,
                keys: ["shift+F10"], onKey: view.Handler(() => session_menu(session, anchor, null, depth)),
                help: label + parent_hint + source + (summary?.names.length ? "\n" + summary.names.join("\n") : "")
                    + (compact ? "" : "\n" + session.directory + " · " + session.serverId),
                helpSide: "right",
                ...(compact ? { justify: "center", helpDelay: 1 } : {}),
            }, [
                ...(mark_forks && origin.fork_of && !depth ? [ui.box({
                    key: "fork-mark", w: 7, h: 7, shrink: false, radius: 3.5, border: "icon-base", borderWidth: 1.25,
                    ...(compact ? { pin: { left: 0, top: 0 }, fill: "bg-base" } : {}),
                })] : []),
                ...(pin_rank ? [ui.icon("overtune-sessions-tree:pin", { size: compact ? 9 : 12, color: "icon-weak", shrink: false })] : []),
                ...(!compact ? [ui.row({ key: "title", grow: 1, minW: 0, shrink: true, enter: LABEL_FADE, exit: LABEL_FADE }, [
                    ui.row({ key: "title:" + title, grow: 1, minW: 0, shrink: true, enter: title_enter, exit: title_exit }, [
                        ui.text(title, { size: 12, grow: 1, shrink: true, minW: 0, fadeOut: true }),
                    ]),
                ])] : []),
                ...(details.length && !compact ? [ui.row({ key: "summary", gap: 3, align: "center", shrink: false }, [
                    ...["agents", "forks"].flatMap(type => summary[type] ? [
                        ui.icon("overtune-sessions-tree:" + (type === "agents" ? "agent" : "branch"), { size: 15, color: "icon-weak" }),
                        ui.text(String(summary[type]), { size: 11, tabular: true, color: "text-muted" }),
                    ] : []),
                    ...(summary.agents || summary.forks || summary.chats ? [indicator("busy")] : []),
                    ...(summary.waiting ? [indicator(summary.waiting)] : []),
                    ...(summary.unread ? [indicator("unread")] : []),
                ])] : []),
                ...(task && !compact ? [ui.text(I18n.T("hyper.phase." + task.status), {
                    size: 10, color: "text-muted", shrink: true, minW: 0, fadeOut: true,
                })] : []),
                ...(compact && details.length && !status ? [indicator(summary.waiting || (summary.unread ? "unread" : "busy"))] : []),
                ...(status ? [ui.row({ key: "status", layout: true, align: "center" }, [
                    working_agent ? ui.box({ key: "working-agent", w: 16, h: 16, loop: view.reducedMotion ? undefined : "blink:1.6:0.75" }, [
                        ui.icon("overtune-sessions-tree:agent", { size: 16, color: "icon-base" }),
                    ]) : indicator(status),
                ])] : []),
                ...(compact && !status && !details.length ? [ui.row({ key: "initial", enter: LABEL_FADE, exit: "none" }, [
                    ui.row({ key: "initial:" + title, enter: title_enter, exit: title_exit }, [
                        ui.text(Array.from(title)[0], { size: 12, color: "text-muted" }),
                    ]),
                ])] : []),
            ]);
            const step = compact ? 6 : 14;
            const level = Math.min(depth, compact ? 2 : 6);
            const indent = level * step;
            const links = [];
            if (level) {
                const x = compact ? 4 : 6;
                for (let i = 0; i < level - 1; i++) {
                    if (stems & (1 << i)) links.push(ui.box({
                        pin: { left: x + i * step, top: 0 }, w: 1, h: ROW_H, fill: "icon-weak", opacity: 0.55,
                    }));
                }
                const left = x + indent - step;
                const mark = mark_forks && origin.fork_of;
                const width = children ? step - x : step + (compact ? 5 : 6);
                const size = compact ? 6 : 7;
                const tip = mark ? Math.max(1, width - size / 2) : width;
                links.push(ui.box({ pin: { left, top: 0 }, w: tip, h: ROW_H, clip: true, opacity: 0.55 }, [
                    ui.icon("overtune-sessions-tree:" + (last ? "tree-elbow" : "tree-tee"),
                        { size: ROW_H, color: "icon-weak", shrink: false }),
                ]));
                if (mark) links.push(ui.box({
                    pin: { left: left + tip - 1, top: (ROW_H - size) / 2 }, w: size, h: size,
                    radius: size / 2, border: "icon-base", borderWidth: 1.25, fill: "bg-base",
                }));
            }
            const toggle = I18n.T(summary ? "branch.open" : "branch.close");
            const row = ui.row({ h: ROW_H, w: "full", align: "center",
                pl: (children ? 0 : 12) + indent, pr: compact ? (level ? 8 : 12) : 6 }, [
                ...(children ? [ui.frame({ key: "toggle:" + key, w: 12, h: ROW_HIGHLIGHT, shrink: false,
                    align: "center", justify: "center", radius: 6, hover: "surface-hover", label: toggle, help: toggle,
                    onPress: view.Handler(() => toggle_branch(key, view.reducedMotion)) }, [
                    ui.icon(summary ? "chevron-right" : "chevron-down", { size: 12, color: "icon-weak" }),
                ])] : []),
                ...links,
                button,
            ]);
            if (session.draft || (session.parentId && !origin.fork_of)) return row;
            return ui.dropZone({ key: "nest:" + key, group: drag_group, w: "full", h: ROW_H,
                onDragOver: view.Handler(event => drag_over(event, key)),
                onDrop: view.Handler(event => drop(event, key)) }, [
                ui.dragItem({ key: "drag:" + key, verticalDrag: true, w: "full", h: ROW_H, group: drag_group, data: key, label: title,
                    onDragEnd: view.Handler(() => invalid_drop.Set("")) }, [row]),
            ]);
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
                const row = ui.row({ h: ROW_H, w: "full", align: "center", gap: 4 }, [
                    ui.frame({
                        key: heading, direction: "row", grow: 1, minW: 0, h: ROW_HIGHLIGHT, px: 6, align: "center",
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
                const target = ui.dropZone({ key: "drop:" + slot, w: "full", h: ROW_H, group: drag_group,
                    onDragOver: view.Handler(() => invalid_drop.Set("")),
                    onDrop: view.Handler(event => drop(event, null, id)) }, [row]);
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
            function collect_status(indices, entries) {
                for (const i of indices) {
                    const item = members[i];
                    if (i < count && position(i) != null) entries.push({ row: position(i), item });
                    else if (!hidden[id] && (i >= end || i < count)) {
                        let parent = item;
                        while (parent.parent_key && position(parent.index) == null) parent = sessions.get(parent.parent_key);
                        const row = i >= end ? rows.length : position(parent.index);
                        entries.push({ row, item, hidden: true });
                    }
                }
            }
            collect_status(group.counts.waiting, waiting);
            collect_status(group.counts.unread, unread);
            if (active?.group_id === id && active.index < count && position(active.index) != null) versions[position(active.index)] += ":selected";
            if (height > body) {
                const footer = height - body;
                versions.push(JSON.stringify([page_key, limit, items.length, footer]));
                rows.push({ key: page_key, height: footer, render: () => {
                    function button(more) {
                        const label = I18n.T(more ? "page.more" : "page.less");
                        return ui.frame({ key: more ? "more" : "less", direction: "row", h: ROW_HIGHLIGHT, grow: 1, minW: 0,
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
                    return ui.row({ w: "full", h: ROW_H, align: "center" }, [
                        ...(limit < items.length ? [button(true)] : []),
                        ...(limit > PAGE_SIZE ? [button(false)] : []),
                    ]);
                } });
            }
        }

        const offsets = reorder_rows(rows, by_tag, view.reducedMotion);
        if (offsets) {
            for (const { index, y } of offsets.values()) versions[index] = [versions[index], y];
        }
        viewport.Version();
        const fade_rows = 2;
        function notifications(first, last) {
            const above = { waiting: 0, unread: 0 };
            const below = { waiting: 0, unread: 0 };
            if (last <= first) return { above, below };
            function collect(entries, kind) {
                for (const entry of entries) {
                    if (entry.row < first) {
                        above[kind]++;
                        if (!above.waiting || kind === "waiting") above.target = entry;
                    } else if (entry.row >= last) {
                        below[kind]++;
                        if (!below.target) below.target = entry;
                    }
                }
            }
            collect(waiting, "waiting");
            collect(unread, "unread");
            return { above, below };
        }
        const { above, below } = notifications(visible_start, visible_end);
        async function jump({ item: target, hidden }) {
            if (hidden) {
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
        const counter = (count, fill) => ui.row({ align: "center", gap: 5 }, [
            ui.box({ w: 7, h: 7, radius: 4, fill }),
            ui.text(String(count), { size: 12, color: "text-base", tabular: true }),
        ]);
        function notification({ waiting: questions, unread: replies, target }, up) {
            const hint = I18n.T(up ? "status.above" : "status.below", { waiting: questions, unread: replies });
            const key = up ? "next-session-top" : "next-session";
            return ui.frame({ key, direction: "row", h: 28, gap: 9, px: compact ? 6 : 11,
                align: "center", radius: 14, border: "border-weak", fill: "surface-2", hover: "surface-hover",
                label: hint, help: hint, helpSide: "right", onPress: view.Handler(() => jump(target)) }, [
                ui.icon(up ? "arrow-up" : "arrow-down-to-line", { size: 16, color: "icon-base" }),
                ...(!compact && questions ? [counter(questions, "status-warning")] : []),
                ...(!compact && replies ? [counter(replies, "status-info")] : []),
                ...(compact ? [ui.box({ w: 6, h: 6, radius: 3, fill: questions ? "status-warning" : "status-info" })] : []),
            ]);
        }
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
                key: "rows", w: "full", scrollY: false, count: rows.length + 4, estimatedRowHeight: ROW_H,
                onVisibleRows: view.Handler(event => {
                    visible_start = event.first;
                    visible_end = event.last;
                    const next = notifications(visible_start, visible_end);
                    if (next.above.waiting !== above.waiting || next.above.unread !== above.unread ||
                        next.below.waiting !== below.waiting || next.below.unread !== below.unread) viewport.Fire();
                }),
                version: JSON.stringify([key_generation, I18n.Locale().id, compact, mark_forks, invalid_key, project_order.Version(),
                    transitions.size > 1 ? headers : null]),
                rowVersions: versions,
                rowKey: index => index === 0 ? "top" : index < rows.length ? (rows[index].anchor || rows[index].key) : "tail:" + (index - rows.length),
                renderRow: index => {
                    const row = rows[index];
                    if (!row) return ui.box({ h: ROW_H });
                    const y = offsets?.get(row.anchor)?.y;
                    return ui.col({ ...(row.header ? { fill: "bg-base" } : {}), ...(y ? { offset: { x: 0, y } } : {}), h: row.height || ROW_H, clip: !!row.height, w: "full", exit: "none" }, [
                        ui.col({ key: row.anchor || row.key, h: ROW_H, shrink: false, w: "full", enter: LABEL_FADE, exit: "none" }, [row.render ? row.render() : session_row(row)]),
                    ]);
                },
            })]),
            ui.box({ pin: { left: 0, right: 0, bottom: 0 }, h: fade_rows * ROW_H,
                gradient: [base + "00", base + "aa", base], angle: 180 }),
            ...(above.target ? [
                ui.box({ pin: { left: 0, right: 0, top: 40 }, h: fade_rows * ROW_H,
                    gradient: [base, base + "aa", base + "00"], angle: 180 }),
                ui.row({ pin: { left: 0, right: 0, top: 46 }, justify: "center" }, [
                    notification(above, true),
                ]),
            ] : []),
            ...(!below.target ? [] : [ui.row({ pin: { left: 0, right: 0, bottom: 6 }, justify: "center" }, [
                notification(below, false),
            ])]),
        ]);
    }

    ctx.AddSlot({ id: "tree", at: "sidebar.replace", order: 90, render });
});
