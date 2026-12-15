const ui = require("@opencode/ui");

const ROOT = "/api/experimental/artifacts";
const ID = /^art_[a-zA-Z0-9]+$/;
const PREVIEW = { kind: "preview" };

function artifact_id(tab) {
    if (tab.PreviewKind() !== "artifact") return null;
    const match = /^artifact:\/\/(art_[a-zA-Z0-9]+)\//.exec(tab.Url());
    return match ? match[1] : null;
}

function step(state, event) {
    switch (event.kind) {
        case "source":
            return state.kind === "source" ? PREVIEW : { kind: "source", file: event.file };
        case "file":
            return { kind: "source", file: event.file };
        case "history":
            return state.kind === "history" ? PREVIEW : { kind: "history" };
        case "preview":
            return PREVIEW;
        default:
            return state;
    }
}

function title(text) {
    return ui.text(text, { size: 13, weight: "medium", color: "text-base", truncate: true, grow: 1, minW: 0 });
}

function hint(text) {
    return ui.text(text, { size: 12, color: "text-muted", wrap: true });
}

function column(key, items) {
    return ui.col({ key, w: "full", grow: 1, minH: 0, scrollY: true, px: 12, py: 10, gap: 8 }, items);
}

function row(key, label, press, selected) {
    return ui.frame({
        key, role: "button", label, onPress: press, selected, h: 32, w: "full",
        direction: "row", align: "center", radius: 6, px: 8, hover: "surface-hover",
    }, [title(label)]);
}

module.exports.register = function (ctx, env) {
    const { Browser, Sessions, Server, Layout, I18n, Workspace, System, Toast, Store, refresh } = env;
    const t = key => I18n.T("artifacts." + key);
    const notes = Store.Value("artifactNotes", []);
    const review = require("./artifact_review.js").register(ctx, env, { t, key_for, owns, open, hint, column, slide_for });
    const cards = require("./artifact_gallery.js").create(ctx, env, { t });
    const search = ctx.CreateEditor("");
    const views = new Map();
    const strip = Store.Value("slideStrip", "hidden");
    const opening = new Set();
    let catalog;
    let gallery = { kind: "list" };

    function icon(key, name, onPress, pressed) {
        return ui.iconButton({
            key: "artifact-" + key, icon: name, help: t(key), label: t(key),
            variant: "ghost-muted", size: "large", pressed: !!pressed, onPress,
        });
    }

    function owner(sid) {
        const session = Sessions.Routed();
        return session && session.id === sid ? session : null;
    }

    function key_for(session, id) {
        return JSON.stringify([session.serverId, session.id, id]);
    }

    function resource(session, suffix) {
        const path = ROOT + suffix + "?location[directory]=" + Server.EncodeUri(session.directory);
        return Server.Resource(path, session.serverId, false, { server: session.serverId });
    }

    function owns(session, item) {
        return item && typeof item.entry === "string" && item.provider === "local" && item.sessionID === session.id && ID.test(item.id);
    }

    function open(session, item) {
        const key = key_for(session, item.id);
        if (!Browser.Available()) {
            gallery = { kind: "source", key, id: item.id };
            refresh();
            return;
        }
        const existing = Browser.Tabs(session.id).find(tab => artifact_id(tab) === item.id);
        if (existing) {
            existing.Show({ sessionId: session.id });
            return;
        }
        if (opening.has(key)) return;
        opening.add(key);
        task.spawn(async () => {
            try {
                const current = owner(session.id);
                if (!current || current.serverId !== session.serverId) return;
                const tab = await Browser.OpenAsync({ sessionId: session.id, url: address(item) });
                if (!tab) Toast.Error(t("failed"));
            } catch (error) {
                Toast.Error(t("failed"), String(error));
            } finally {
                opening.delete(key);
            }
        });
    }

    function source(session, id, state, change) {
        const res = resource(session, "/" + id);
        const data = res.json && res.json.data;
        if (!data || !owns(session, data.info) || data.info.id !== id || !data.files) {
            return column("artifact-source-error", [hint(t(res.status === "loading" ? "loading" : "error"))]);
        }
        const paths = Object.keys(data.files);
        const file = paths.includes(state.file) ? state.file : paths.includes(data.info.entry) ? data.info.entry : paths[0];
        const rows = [];
        if (Object.keys(data.omitted || {}).length) {
            rows.push(hint(t("partial")));
        } else if (paths.length > 1) {
            rows.push(icon("archive", "download", () => task.spawn(async () => {
                const bytes = Browser.ArtifactArchive(JSON.stringify(data.files));
                if (bytes == null) Toast.Error(t("archiveError"));
                else await Workspace.SaveFileAsAsync(id + ".zip", bytes);
            })));
        }
        for (const path of paths) {
            rows.push(row("file:" + path, path, () => change({ kind: "file", file: path }), file === path));
        }
        if (file != null) {
            const text = data.files[file];
            rows.push(ui.row({ w: "full", align: "center", gap: 4 }, [
                title(file),
                icon("copy", "copy", () => System.CopyText(text)),
                icon("save", "download", () => task.spawn(async () => {
                    const name = file.split("/").pop().replace(/[^a-zA-Z0-9._-]/g, "_");
                    await Workspace.SaveFileAsAsync(name.startsWith(".") ? "source.txt" : name, text);
                })),
            ]));
            rows.push(ui.text(text, { mono: true, size: 12, wrap: true, selectable: true, lineHeight: 18 }));
        }
        return column("artifact-source:" + id, rows);
    }

    function render_gallery(view, props) {
        const session = owner(props.sessionId);
        if (!session || !Browser.Overtune()) return null;
        if (gallery.kind === "source" && gallery.key === key_for(session, gallery.id)) {
            return ui.col({ w: "full", h: "full" }, [
                icon("back", "arrow-left", () => { gallery = { kind: "list" }; refresh(); }),
                source(session, gallery.id, gallery, event => { gallery = { ...gallery, file: event.file }; refresh(); }),
            ]);
        }
        return ui.col({ w: "full", h: "full", minH: 0 }, [
            ui.row({ w: "full", px: 12, py: 8, align: "center", gap: 6 }, [
                ui.field({ key: "artifact-search", editor: search, label: t("search"), placeholder: t("search"), clearable: true, grow: 1 }),
                icon("refresh", "outline-rotate-clockwise", () => { close_gallery(); Server.Invalidate(ROOT); refresh(); }),
            ]),
            library(view, session.serverId, session, props.width, props.height - 46),
        ]);
    }

    function slide_for(key) {
        for (const item of views.values()) if (item.key === key && item.deck) return item.deck.current();
    }

    function create_view(tab, key) {
        views.get(tab.Id)?.deck?.close();
        const comments = require("./artifact_comments.js").create(ctx, env, tab, key, { t, icon, notes, review });
        let parts = null;
        try { parts = JSON.parse(key); } catch {}
        const current = { key, parts, tab, state: PREVIEW, comments, change(event) {
            comments.dismiss();
            current.state = step(current.state, event);
            refresh();
        } };
        views.set(tab.Id, current);
        return current;
    }

    // An agent save (`overtune.artifact.updated` from the host, shaped
    // `{type, serverId, data:{id, sessionID}}`) refreshes only tabs showing that exact
    // server + session + artifact, in place: no new tab, no focus change, no reload of other
    // artifacts. The resource cache is dropped before reload so the new deck reads fresh files.
    function refresh_saved(event) {
        const data = event && event.data;
        const id = data && data.id;
        const sid = data && (data.sessionID || data.sessionId);
        const server = event && event.serverId;
        if (typeof id !== "string" || !ID.test(id) || typeof sid !== "string" || typeof server !== "string") return;
        const hits = [];
        for (const current of views.values()) {
            const parts = current.parts;
            if (!Array.isArray(parts) || parts[0] !== server || parts[1] !== sid || parts[2] !== id) continue;
            hits.push(current);
        }
        if (!hits.length) return;
        // Cache keys are per-server; the path prefix includes the query delimiter so `art_1`
        // cannot drop `art_10`, and it drops the read before any reload starts so a render
        // cannot repaint with the old resource.
        Server.Invalidate(ROOT + "/" + id + "?");
        for (const current of hits) {
            const slide = current.deck?.current?.();
            if (slide) current.resume = slide;
            current.deck?.close();
            delete current.deck;
            if (current.tab && current.tab.IsOpen()) current.tab.Reload();
        }
        refresh();
    }

    function preview(view, props, tab) {
        const session = owner(props.sessionId);
        const id = artifact_id(tab);
        if (!session || !id) return null;
        const key = key_for(session, id);
        let current = views.get(tab.Id);
        if (!current || current.key !== key) current = create_view(tab, key);
        const { state, change, comments } = current;
        if (tab.Loading()) {
            current.deck?.close();
            delete current.deck;
        } else if (current.deck === undefined) {
            const data = resource(session, "/" + id).json?.data;
            if (data?.files && owns(session, data.info) && data.info.id === id) {
                const initial = current.resume || review.initial_slide(key);
                delete current.resume;
                current.deck = require("./artifact_slides.js").create(ctx, env, tab, key, data, {
                    t, comments, icon, strip, initial,
                });
            }
        }
        const deck = state.kind === "preview" ? current.deck : null;
        const bar = ui.row({ key: "artifact-toolbar", w: "full", px: 8, h: 42, gap: 4, align: "center" }, [
            deck ? deck.toggle_button() : icon("title", "file-tree", () => Layout.OpenPanel("artifacts", { sessionId: session.id })),
            title(review.label(key, tab.Title() || t("title"))),
            icon(review.has_proposal(key) ? "proposalReady" : "history", "branch", () => change({ kind: "history" }), state.kind === "history" || review.has_proposal(key)),
            ...(!deck ? [icon("refresh", "outline-rotate-clockwise", () => { Server.Invalidate(ROOT); tab.Reload(); })] : []),
            icon("source", "code", () => change({ kind: "source" }), state.kind === "source"),
            ...(deck ? [deck.notes_button()] : []),
            icon("notes", "comment", () => {
                if (state.kind !== "preview") change(PREVIEW);
                comments.toggle();
            }, comments.active()),
            ...(deck ? [deck.export_button()] : []),
        ]);
        if (deck) return deck.render(view, props, bar);
        const body = [];
        if (state.kind === "history") {
            body.push(review.history(key, notes));
        } else if (state.kind === "source") {
            body.push(source(session, id, state, change));
        } else {
            body.push(ui.browserSurface({ key: "browser-page", tab, grow: 1 }));
            body.push(...comments.overlays(props.width, Math.max(1, props.height - 42), view.reducedMotion));
        }
        return ui.col({ key: "browser-pane", w: "full", h: "full", minW: 0, clip: true, fill: "bg-base" }, [
            bar, ui.row({ key: "artifact-canvas", w: "full", minH: 0, grow: 1, clip: true }, body),
        ]);
    }

    const Dialog = ctx.GetService("Dialog");
    const Servers = ctx.GetService("Servers");
    const Tabs = ctx.GetService("Tabs");
    function address(item) {
        return "artifact://" + item.id + "/" + item.entry.split("/").map(part => Server.EncodeUri(part)).join("/");
    }

    function close_gallery() {
        catalog = null;
        cards.reset();
    }

    function visit(session, item, home, show_source) {
        const server = session.serverId;
        if (Servers.Current() !== server) return;
        close_gallery();
        if (home) Dialog.Close();
        const show = () => {
            const active = owner(session.id);
            if (!active || active.serverId !== server || !Browser.Overtune()) return;
            if (show_source || !Browser.Available()) {
                gallery = { kind: "source", key: key_for(active, item.id), id: item.id };
                Layout.OpenPanel("artifacts", { sessionId: active.id });
                refresh();
            } else open(active, item);
        };
        if (owner(session.id)) return show();
        const route = Sessions.RoutedChanged.Once(show);
        if (!Tabs.Open({ sessionId: session.id, server })) {
            route.Disconnect();
            Toast.Error(t("failed"));
        }
    }

    function project_paths(server, current) {
        const version = Sessions.CatalogVersion();
        if (catalog && catalog.version === version && catalog.server === server && catalog.sid === current?.id) {
            return catalog.paths;
        }
        const projects = new Map();
        for (const session of [current, ...Sessions.List({ server })]) {
            if (!session || session.serverId !== server) continue;
            const project = session.projectId || session.directory;
            if (!projects.has(project)) projects.set(project, session.directory);
        }
        const paths = Array.from(projects.values(), directory =>
            ROOT + "?provider=local&location[directory]=" + Server.EncodeUri(directory));
        catalog = paths.reduce((size, path) => size + path.length, 0) <= 65536
            ? { version, server, sid: current?.id, paths } : null;
        return paths;
    }

    function library(view, server, current, width, height) {
        const sessions = new Map();
        if (current) sessions.set(current.id, current);
        const items = new Map();
        let loading = false;
        let failed = false;
        for (const path of project_paths(server, current)) {
            const res = Server.Resource(path, server, false, { server });
            const data = res.json && res.json.data;
            if (res.status === "loading") loading = true;
            if (!Array.isArray(data)) {
                if (res.status !== "loading") failed = true;
                continue;
            }
            for (const item of data) {
                if (!item?.sessionID) continue;
                if (!sessions.has(item.sessionID)) sessions.set(item.sessionID, Sessions.Get(item.sessionID, server));
                const session = sessions.get(item.sessionID);
                if (session && session.serverId === server && owns(session, item) && typeof item.title === "string") items.set(item.id, item);
            }
        }
        const query = search.Text().trim().toLowerCase();
        const rows = [];
        for (const item of review.group_items(server, Array.from(items.values()))) {
            const session = sessions.get(item.sessionID);
            const key = key_for(session, item.id);
            const label = review.label(key, item.title);
            if (query && !(label + " " + session.title).toLowerCase().includes(query)) continue;
            rows.push({
                key, label, server, sid: session.id, chat: session.title, url: address(item),
                updated: item.time.updated, current: session.id === current?.id,
                open: () => visit(session, item, !current, false),
                source: () => visit(session, item, !current, true),
            });
        }
        if (!rows.length) {
            cards.reset();
            return hint(t(loading ? "loading" : failed ? "error" : query ? "noMatch" : "empty"));
        }
        return cards.grid(view, width, height, rows, current?.id, query, failed);
    }

    ctx.AddDialog({
        id: "artifacts", title: t("title"), size: "large", onDismiss: close_gallery,
        render: view => {
            const server = Servers.Current();
            if (!server) return hint(t("error"));
            return ui.col({ w: "full", h: "full", minH: 0, gap: 8, px: 12, py: 12 }, [
                ui.field({ key: "all-artifacts-search", editor: search, label: t("search"), placeholder: t("search"), clearable: true, w: "full" }),
                library(view, server, null, 620, 510),
            ]);
        },
    });
    ctx.AddCommand({
        id: "artifacts", title: t("title"), group: I18n.T("command.category.view"),
        enabled: () => Browser.Overtune(),
        run: () => {
            const session = Sessions.Routed();
            search.SetText("");
            gallery = { kind: "list" };
            Server.Invalidate(ROOT);
            if (session) Layout.OpenPanel("artifacts", { sessionId: session.id });
            else Dialog.Open("artifacts");
        },
    });
    search.Changed.Connect(refresh);
    Server.OnEvent("overtune.artifact.updated", { server: "*" }).Connect(refresh_saved);
    ctx.AddPanel({
        id: "artifacts", title: t("title"), icon: "file-tree", order: 14, transient: true,
        enabled: sid => Browser.Overtune() && Sessions.Get(sid) != null,
        render: render_gallery, onClose: close_gallery,
    });
    return { preview, close(id) {
        const current = views.get(id);
        current?.deck?.close();
        if (current) current.comments.dismiss();
        views.delete(id);
    } };
};
