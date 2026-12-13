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
        case "closed":
            return { kind: "closed" };
        case "notes":
            return state.kind === "notes" ? PREVIEW : { kind: "notes" };
        case "edit":
            return { kind: "edit", note: event.note };
        case "saved":
            return { kind: "notes" };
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
    const search = ctx.CreateEditor("");
    const views = new Map();
    const opening = new Set();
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
        const path = ROOT + suffix + (suffix ? "?" : "?provider=local&sessionID=" + Server.EncodeUri(session.id) + "&")
            + "location[directory]=" + Server.EncodeUri(session.directory);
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
                const tab = await Browser.OpenAsync({ sessionId: session.id, url: "artifact://" + item.id + "/" + item.entry.split("/").map(part => Server.EncodeUri(part)).join("/") });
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
        const res = resource(session, "");
        const data = res.json && res.json.data;
        const query = search.Text().trim().toLowerCase();
        const rows = [];
        if (Array.isArray(data)) {
            for (const item of data) {
                if (!owns(session, item) || typeof item.title !== "string" || !item.title.toLowerCase().includes(query)) continue;
                rows.push(ui.row({ w: "full", gap: 4, align: "center" }, [
                    ui.col({ grow: 1, minW: 0 }, [row(item.id, item.title, () => open(session, item), false)]),
                    ui.iconButton({
                        key: "source:" + item.id, icon: "code", label: t("source"), help: t("source"),
                        variant: "ghost-muted", onPress: () => {
                            gallery = { kind: "source", key: key_for(session, item.id), id: item.id };
                            refresh();
                        },
                    }),
                ]));
            }
        }
        if (!rows.length) rows.push(hint(t(res.status === "loading" ? "loading" : Array.isArray(data) ? (query ? "noMatch" : "empty") : "error")));
        return ui.col({ w: "full", h: "full", minH: 0 }, [
            ui.row({ w: "full", px: 12, py: 8, align: "center", gap: 6 }, [
                ui.field({ key: "artifact-search", editor: search, label: t("search"), placeholder: t("search"), clearable: true, grow: 1 }),
                icon("refresh", "outline-rotate-clockwise", () => { Server.Invalidate(ROOT); refresh(); }),
            ]),
            column("artifacts:" + session.id, rows),
        ]);
    }

    function notes_panel(current, tab) {
        const { key, state, change } = current;
        const all = notes.Get().filter(note => note.owner === key);
        const closed = state.kind === "closed";
        const saved = all.filter(note => !!note.closed === closed);
        const rows = [
            ui.row({ w: "full", align: "center" }, [
                title(t(closed ? "resolved" : "notes") + " · " + saved.length),
                icon("note", "plus", () => change({ kind: "edit", note: { owner: key, id: System.RandomId(), target: "" } })),
                icon("pick", "select-element", () => { change(PREVIEW); tab.Inspect(true); }, tab.Inspecting()),
                icon("close", "close", () => change(PREVIEW)),
            ]),
            hint(t("local")),
        ];
        if (state.kind === "edit") {
            rows.push(hint(state.note.target || t("page")));
            rows.push(ui.field({ key: "artifact-note:" + state.note.id, editor: current.editor, keys: ["Escape"], label: t("note"), placeholder: t("note"), w: "full" }));
            rows.push(icon("done", "check", current.save));
        }
        if (all.some(note => note.closed)) {
            rows.push(row("note-filter", t(closed ? "notes" : "resolved"), () => change({ kind: closed ? "notes" : "closed" }), closed));
        }
        for (const note of saved) {
            if (state.kind === "edit" && state.note.id === note.id) continue;
            rows.push(ui.col({ w: "full", gap: 4, px: 8, py: 6, radius: 6, fill: "surface-1" }, [
                ui.row({ w: "full", align: "center" }, [
                    title(note.target || t("page")),
                    ...(!closed ? [
                        icon("edit", "edit", () => change({ kind: "edit", note })),
                        icon("discuss", "comment", () => {
                            const [server, sid, id] = JSON.parse(key);
                            if (!Browser.StageArtifactQuestion(sid, server, id, note.target, note.text)) Toast.Error(t("failedStage"));
                        }),
                    ] : []),
                    icon(closed ? "reopen" : "resolve", closed ? "outline-rotate-clockwise" : "check", () => {
                        notes.Set(notes.Get().map(item => item.id === note.id ? { ...item, closed: !closed } : item));
                        if (closed && saved.length === 1) change({ kind: "notes" });
                        refresh();
                    }),
                ]),
                ui.text(note.text, { wrap: true, selectable: true, size: 13 }),
            ]));
        }
        return column("artifact-notes:" + tab.Id, rows);
    }

    function create_view(tab, key) {
        const editor = ctx.CreateEditor("");
        const current = { key, state: PREVIEW, editor, change, save };
        function save() {
            if (current.state.kind !== "edit") return;
            const text = editor.Text().trim();
            if (!text) return;
            const note = current.state.note;
            const next = notes.Get().filter(item => item.id !== note.id);
            next.unshift({ ...note, text });
            if (JSON.stringify(next).length > 128 * 1024) {
                Toast.Error(t("limit"));
                return;
            }
            notes.Set(next);
            current.state = step(current.state, { kind: "saved" });
            refresh();
        }
        function change(event) {
            if (current.state.kind === "edit" && editor.Text().trim()) {
                save();
                if (current.state.kind === "edit") return;
            }
            current.state = step(current.state, event);
            if (current.state.kind === "preview" && tab.Inspecting()) tab.Inspect(false);
            if (current.state.kind === "edit") editor.SetText(current.state.note.text || "");
            refresh();
        }
        editor.Submitted.Connect(save);
        editor.KeyPressed.Connect(key => { if (key === "Escape") change({ kind: "notes" }); });
        views.set(tab.Id, current);
        return current;
    }

    function preview(view, props, tab) {
        const session = owner(props.sessionId);
        const id = artifact_id(tab);
        if (!session || !id) return null;
        const key = key_for(session, id);
        let current = views.get(tab.Id);
        if (!current || current.key !== key) current = create_view(tab, key);
        const { state, change } = current;
        const bar = ui.row({ key: "artifact-toolbar", w: "full", px: 8, h: 42, gap: 4, align: "center" }, [
            icon("title", "file-tree", () => Layout.OpenPanel("artifacts", { sessionId: session.id })),
            title(tab.Title() || t("title")),
            icon("refresh", "outline-rotate-clockwise", () => { Server.Invalidate(ROOT); tab.Reload(); }),
            icon("source", "code", () => change({ kind: "source" }), state.kind === "source"),
            icon("notes", "comment", () => change({ kind: "notes" }), state.kind === "notes" || state.kind === "closed" || state.kind === "edit"),
        ]);
        const body = [];
        if (state.kind === "source") {
            body.push(source(session, id, state, change));
        } else {
            const side = state.kind !== "preview";
            if (!side || props.width >= 480) body.push(ui.browserSurface({ key: "browser-page", tab, grow: 1 }));
            if (side) {
                body.push(ui.col({ w: props.width >= 480 ? 248 : "full", h: "full", minH: 0, fill: "bg-base" }, [notes_panel(current, tab)]));
            }
        }
        return ui.col({ key: "browser-pane", w: "full", h: "full", minW: 0, clip: true, fill: "bg-base" }, [
            bar, ui.row({ w: "full", minH: 0, grow: 1 }, body),
        ]);
    }

    const Dialog = ctx.GetService("Dialog");
    const Servers = ctx.GetService("Servers");
    const Tabs = ctx.GetService("Tabs");
    ctx.AddDialog({
        id: "artifacts", title: t("title"), size: "large",
        render: () => {
            const server = Servers.Current();
            if (!server) return hint(t("error"));
            const res = Server.Resource(ROOT + "?provider=local", server, false, { server });
            const items = res.json && res.json.data;
            const query = search.Text().trim().toLowerCase();
            const rows = [];
            if (Array.isArray(items)) {
                for (const item of items) {
                    if (!item.sessionID || typeof item.title !== "string" || !item.title.toLowerCase().includes(query)) continue;
                    const session = Sessions.Get(item.sessionID, server);
                    if (!session || session.serverId !== server || !owns(session, item)) continue;
                    rows.push(row("global:" + item.id, item.title + " · " + session.title, () => {
                        if (Servers.Current() !== server) return;
                        Dialog.Close();
                        const route = Sessions.RoutedChanged.Once(() => {
                            const active = owner(session.id);
                            if (!active || active.serverId !== server || !Browser.Overtune()) return;
                            if (!Browser.Available()) Layout.OpenPanel("artifacts", { sessionId: session.id });
                            open(active, item);
                        });
                        if (!Tabs.Open({ sessionId: session.id, server })) {
                            route.Disconnect();
                            Toast.Error(t("failed"));
                            return;
                        }
                    }, false));
                }
            }
            if (!rows.length) rows.push(hint(t(res.status === "loading" ? "loading" : Array.isArray(items) ? (query ? "noMatch" : "empty") : "error")));
            return ui.col({ w: "full", h: "full", minH: 0, gap: 8, px: 12, py: 12 }, [
                ui.field({ key: "all-artifacts-search", editor: search, label: t("search"), placeholder: t("search"), clearable: true, w: "full" }),
                column("all-artifacts", rows),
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
    Browser.Picked.Connect(pick => {
        const current = views.get(pick.tabId);
        const tab = current && Browser.Get(pick.tabId);
        const session = Sessions.Routed();
        if (!tab || !session || !Browser.Overtune() || current.key !== key_for(session, artifact_id(tab))) return;
        const note = { owner: current.key, id: System.RandomId(), target: pick.selector.slice(0, 256) };
        current.change({ kind: "edit", note });
        if (!/^node#[0-9]+$/.test(note.target)) return;
        const url = tab.Url();
        task.spawn(async () => {
            try {
                const reply = await Browser.ArtifactNodeAsync(tab.Id, Number(note.target.slice(5)));
                const node = reply && reply.result && reply.result.node;
                if (!node || !node.localName || current.state.note !== note || !tab.IsOpen() || tab.Url() !== url) return;
                const attrs = node.attributes || [];
                let target = node.localName;
                for (let i = 0; i < attrs.length; i += 2) {
                    if (attrs[i] === "id" && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(attrs[i + 1])) {
                        target += "#" + attrs[i + 1];
                        break;
                    }
                }
                current.state = step(current.state, { kind: "edit", note: { ...note, target: target.slice(0, 256) } });
                refresh();
            } catch (error) {
                if (current.state.note === note && tab.IsOpen()) Toast.Error(t("failed"), String(error));
            }
        });
    });
    ctx.AddPanel({
        id: "artifacts", title: t("title"), icon: "file-tree", order: 14, transient: true,
        enabled: sid => Browser.Overtune() && Sessions.Get(sid) != null,
        render: render_gallery,
    });
    return { preview, close(id) {
        const current = views.get(id);
        if (current) current.save();
        views.delete(id);
    } };
};
