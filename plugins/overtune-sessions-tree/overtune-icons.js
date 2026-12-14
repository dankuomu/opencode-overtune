const ui = require("@opencode/ui");
const { encode_image, ALPHABET } = require("./image");

// Для экспорта в OpenCode нужна геометрия из icons/project-*.svg, а не имя значка Rune.
const SYMBOLS = {
    work: '<path d="M9 6V4q0-1 1-1h4q1 0 1 1v2M4 6h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V8q0-2 2-2ZM2 11q10 5 20 0M12 12v3"/>',
    leaf: '<path d="M4 13c0-7 7-9 16-10 0 9-2 17-10 17a6 6 0 0 1-6-7M3 22 15 9"/>',
    basket: '<path d="M3 9h18l-2 11H5zM8 9a4 4 0 0 1 8 0"/>',
    folder: '<path d="M4 6h6l2 3h9v11H3V6z"/>',
    code: '<path d="M8 7l-5 5 5 5m8-10 5 5-5 5M14 4l-4 16"/>',
    tiles: '<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>',
    star: '<path d="M12 2l3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1z"/>',
    book: '<path d="M3 5q5-2 9 1 4-3 9-1v14q-5-2-9 1-4-3-9-1zM12 6v14"/>',
    terminal: '<path d="M3 5h18v14H3zM6 9l3 3-3 3m6 0h5"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 10-13h-8z"/>',
    shield: '<path d="M12 2 3 6v6q0 6 9 10 9-4 9-10V6zM8 12l3 3 5-6"/>',
    cube: '<path d="M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10"/>',
    chart: '<path d="M3 18V9h4v9zm7 0V4h4v14zm7 0v-6h4v6z"/>',
    study: '<path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z" /><path d="M22 10v6" /><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5" />',
    game: '<line x1="6" x2="10" y1="11" y2="11" /><line x1="8" x2="8" y1="9" y2="13" /><line x1="15" x2="15.01" y1="12" y2="12" /><line x1="18" x2="18.01" y1="10" y2="10" /><path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59l-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258q-.01-.075-.017-.151A4 4 0 0 0 17.32 5" />',
    rocket: '<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" /><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09" /><path d="M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z" /><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05" />',
    home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" /><path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" />',
    git: '<path d="M15 6a9 9 0 0 0-9 9V3" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" />',
    cpu: '<path d="M12 20v2" /><path d="M12 2v2" /><path d="M17 20v2" /><path d="M17 2v2" /><path d="M2 12h2" /><path d="M2 17h2" /><path d="M2 7h2" /><path d="M20 12h2" /><path d="M20 17h2" /><path d="M20 7h2" /><path d="M7 20v2" /><path d="M7 2v2" /><rect x="4" y="4" width="16" height="16" rx="2" /><rect x="8" y="8" width="8" height="8" rx="1" />',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9" />',
    globe: '<circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" />',
    bot: '<path d="M12 8V4H8" /><rect width="16" height="12" x="4" y="8" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" />',
    idea: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" /><path d="M9 18h6" /><path d="M10 22h4" />',
};

const MODES = ["auto", "letters", "icons"];
const PREFIX = "data:image/svg+xml;base64,";

function valid_letters(text) {
    return /^[A-ZА-ЯЁ0-9]{1,3}$/.test(text);
}

function svg(body, ink, background) {
    const tile = '<rect width="24" height="24" rx="5" fill="' + background + '"/>';
    return '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 24 24">' + tile
        + '<g fill="none" stroke="' + ink + '" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">' + body + '</g></svg>';
}

function artwork(draft, palette) {
    const { mode, text, symbol, color } = draft;
    const ink = palette.text;
    if (mode === "letters" && !valid_letters(text)) return "";
    const body = mode === "letters" ? require("./monogram")(text, ink) : '<g transform="translate(3 3) scale(.75)">' + SYMBOLS[symbol] + '</g>';
    const codes = Array.from(valid_letters(text) ? text : "A").map(c => c.charCodeAt(0)).join(".");
    return '<!--overtune:' + [mode, symbol, color, "solid", codes].join(":") + '-->' + svg(body, ink, palette.fills[color]);
}

function image_url(content) {
    return encode_image(Array.from(content).map(c => c.charCodeAt(0)), "svg+xml");
}

function decode(source) {
    if (!source.startsWith(PREFIX + "PCEtLW92ZXJ0dW5l")) return null;
    let header = "";
    let bits = 0;
    let count = 0;
    for (const char of source.slice(PREFIX.length, PREFIX.length + 96)) {
        const value = ALPHABET.indexOf(char);
        if (value < 0) break;
        bits = bits << 6 | value;
        count += 6;
        if (count >= 8) {
            count -= 8;
            header += String.fromCharCode(bits >> count & 255);
        }
    }
    const match = /^<!--overtune:(letters|icons):([a-z]+):([0-8]):(?:none|soft|solid):([0-9.]+)-->/.exec(header);
    if (!match || !Object.keys(SYMBOLS).includes(match[2])) return null;
    const text = match[4].split(".").map(code => String.fromCharCode(Number(code))).join("");
    return valid_letters(text) ? { mode: match[1], symbol: match[2], color: Number(match[3]), text } : null;
}

// packages/ui/src/assets/favicon/favicon.svg и ProjectIcon::source в opencode-kit.
const OPENCODE_PROJECTS = [
    "012780c4098d08caa4ea8c479ed0a4690489f38d",
    "476fbfe6befa9e63ddd7f9ae71655999a0104256",
    "4b0ea68d7af9a6031a7ffda7ad66e0cb83315750",
];
const OPENCODE_ICON = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="64" height="64">'
    + '<rect width="16" height="16" fill="#131010"/><path fill="#5a5858" d="M6 7h4v4H6z"/>'
    + '<path fill="white" fill-rule="evenodd" d="M4 3h8v10H4zM6 5h4v6H6z"/></svg>';

const PANEL = "overtune-icons";
const COLORS = ["orange", "yellow", "cyan", "green", "red", "pink", "blue", "purple", "gray"];

module.exports = function project_icons(ctx, project_color) {
    const { Server, Servers, System, Menu, Dialog, Tabs, Popover, Images, I18n, Theme, Toast } = ctx.services;
    const editor = ctx.CreateEditor("");
    const changes = ctx.CreateSignal();
    const projects = ctx.CreateSignal();
    const t = key => I18n.T("project." + key);
    let state = { phase: "closed" };

    let resolved;
    function palette() {
        if (resolved) return resolved;
        const rgb = token => Theme.Resolve(token).slice(0, 7);
        resolved = {
            fills: COLORS.map(name => rgb("avatar-" + name)),
            outlines: COLORS.map(name => rgb("avatar-border-" + name)),
            text: rgb("avatar-text"),
        };
        return resolved;
    }

    const theme = ctx.CreateSignal();
    Theme.Changed.Connect(() => {
        resolved = null;
        theme.Fire();
    });

    Server.OnEvent("project.updated", { server: "*" }).Connect(() => projects.Fire());
    Tabs.Changed.Connect(() => {
        if (Popover.IsOpen(PANEL) && state.tab !== Tabs.List().find(tab => tab.active)?.id) close();
    });

    let previous = new Map();

    function catalog() {
        const last = previous;
        const servers = new Map();
        previous = servers;
        const version = projects.Version();
        const scheme = theme.Version();
        return session => {
            const server = session.serverId;
            if (!servers.has(server)) {
                const resource = Server.Resource("/api/project", version, false, { server });
                const generation = resource.generation + ":" + scheme;
                const prior = last.get(server);
                if (prior?.generation === generation) {
                    servers.set(server, prior);
                } else {
                    const list = resource.json?.data || resource.json || [];
                    const items = new Map();
                    if (Array.isArray(list)) for (const project of list) items.set(project.id, project);
                    servers.set(server, { items, generation, avatars: new Map() });
                }
            }
            const { items, generation, avatars } = servers.get(server);
            const id = session.projectId;
            const project = items.get(id);
            const name = project?.name || session.directory.split(/[\\/]/).filter(Boolean).pop() || id;
            let item = avatars.get(id);
            if (!item) {
                const icon = OPENCODE_PROJECTS.includes(id) ? { ...project?.icon, url: OPENCODE_ICON } : project?.icon || {};
                const draft = decode(icon.override || "");
                const image = draft ? null : load(icon);
                item = { icon, draft, image };
                if (project) avatars.set(id, item);
            }
            const status = item.image ? Images.State(item.image).status : "absent";
            if (status === "failed") avatars.delete(id);
            return { server, id, directory: session.directory, name, ...item, status, generation };
        };
    }

    // packages/app/src/pages/layout/helpers.ts: getProjectAvatarSource.
    function load(icon) {
        const source = icon.override || (!icon.color && icon.url);
        return source && /^data:image\//i.test(source) ? Images.Load(source, { maxSize: 64 }) : null;
    }

    function initial_of(name) {
        return Array.from(name)[0].toUpperCase();
    }

    function tile(text, size, fill, ink) {
        const width = Array.from(text).reduce((sum, c) => sum + ("WMЖШЩЮЫ".includes(c) ? 1 : 0.73), 0);
        const font = size * Math.min(0.5, 0.9 / width);
        return ui.col({ w: size, h: size, radius: size / 4, align: "center", justify: "center", fill }, [
            ui.text(text, { size: font, weight: "medium", color: ink, noWrap: true }),
        ]);
    }

    function badge(draft, size) {
        const colors = palette();
        const { color, text } = draft;
        const ink = colors.text;
        const fill = colors.fills[color];
        if (draft.mode === "letters") return tile(text, size, fill, ink);
        return ui.col({ w: size, h: size, radius: size / 4, align: "center", justify: "center",
            fill }, [
            ui.icon("project-" + draft.symbol, { size: size * 0.75, color: ink }),
        ]);
    }

    function avatar(project, size) {
        if (project.draft) return badge(project.draft, size);
        const { icon, name, id, image } = project;
        const fill = COLORS.includes(icon.color) ? "avatar-" + icon.color : project_color(id);
        const fallback = tile(initial_of(name), size, fill, "avatar-text");
        if (!image || project.status === "loading") return fallback;
        return ui.image({ image, w: size, h: size, fit: "contain" }, fallback);
    }

    function close() {
        state = { phase: "closed" };
        Popover.Close();
    }

    function tag_draft(tag) {
        const color = COLORS.indexOf(tag.color?.slice(7));
        const text = tag.letters || initial_of(tag.name || "A");
        const symbol = tag.symbol || tag.icon;
        if (color < 0 || tag.image) return null;
        if (tag.letters) return { mode: "letters", text, color, symbol: "folder" };
        if (tag.symbol && SYMBOLS[symbol]) return { mode: "icons", text, color, symbol };
        return null;
    }

    function edit_tag(tag, anchorKey, update, avatar) {
        const target = {
            id: tag.id, name: tag.name, icon: {}, draft: tag_draft(tag),
            preview: size => avatar(tag, size),
            save: draft => update(tag.id, {
                color: "avatar-" + COLORS[draft.color], image: null,
                symbol: draft.mode === "icons" ? draft.symbol : null,
                letters: draft.mode === "letters" ? draft.text : null,
                icon: "folder",
            }),
        };
        edit(target, anchorKey, { mode: "auto", symbol: "folder", color: Math.max(0, COLORS.indexOf(tag.color.slice(7))), text: initial_of(tag.name) });
    }

    function edit(project, anchorKey, defaults) {
        const text = initial_of(project.name);
        const color = COLORS.indexOf(project.icon.color);
        const initial = defaults || { mode: "auto", symbol: "work",
            color: COLORS.indexOf(project_color(project.id).slice(7)), text };
        const draft = project.draft || (color >= 0 && !project.icon.override
            ? { ...initial, mode: "letters", color } : { ...initial, mode: "current" });
        state = { phase: "editing", project, draft, initial, tab: Tabs.List().find(tab => tab.active)?.id };
        editor.SetText(draft.text);
        Popover.Open({ id: PANEL, anchorKey, triggerKey: anchorKey, side: "right", align: "start", gap: 8 });
    }

    function change(patch) {
        if (state.phase !== "editing") return;
        state.draft = { ...state.draft, ...patch };
        changes.Fire();
    }

    editor.Changed.Connect(value => change({ text: value.trim().slice(0, 4).toUpperCase() }));

    async function patch_project(project, body) {
        try {
            const response = await Server.RequestAsync("PATCH", "/api/project/" + Server.EncodeUri(project.id), body,
                { server: project.server, directory: project.directory });
            if (!response.ok) throw new Error(response.error || String(response.status));
            projects.Fire();
            return true;
        } catch (error) {
            Toast.Show({ variant: "error", title: t("failed"), description: String(error) });
            return false;
        }
    }

    async function apply() {
        if (state.phase !== "editing") return;
        const { project, draft } = state;
        if (draft.mode === "current") return close();
        if (project.save) {
            project.save(draft);
            return close();
        }
        let override = "";
        const native = draft.mode === "letters" && draft.text === initial_of(project.name);
        if (draft.mode !== "auto" && !native) {
            const content = artwork(draft, palette());
            if (!content) return;
            override = image_url(content);
        }
        const saving = { ...state, phase: "saving" };
        state = saving;
        changes.Fire();
        const saved = await patch_project(project, { icon: { color: native ? COLORS[draft.color] : "", override } });
        if (state !== saving) return;
        if (saved) close();
        else {
            state = { ...saving, phase: "editing" };
            changes.Fire();
        }
    }

    async function menu(project, anchor, event) {
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const local = Servers.List().some(server => server.key === project.server && server.isLocal);
        const choice = await Menu.OpenAsync({ ...position, items: [
            { id: "icon", title: t("edit") },
            { id: "rename", title: I18n.T("session.rename") },
            ...(local ? [{ id: "reveal", title: t("reveal") }] : []),
            { id: "copy", title: t("copy") },
        ] });
        if (choice === "icon") edit(project, anchor);
        if (choice === "copy") System.CopyText(project.directory);
        if (choice === "reveal" && local) System.Reveal(project.directory);
        if (choice === "rename") {
            const name = (await Dialog.PromptAsync({ title: t("rename"), initial: project.name }) || "").trim();
            if (name && name !== project.name) await patch_project(project, { name });
        }
    }

    function render(view) {
        changes.Version();
        theme.Version();
        const colors = palette();
        if (state.phase === "closed") return null;
        const { project, draft, initial } = state;
        const saving = state.phase === "saving";
        const current = draft.mode === "current";
        const mode = current ? "auto" : draft.mode;
        const valid = mode !== "letters" || valid_letters(draft.text) || draft.text === initial_of(project.name);
        let sample;
        if (mode !== "auto" && valid) sample = badge(draft, 42);
        else if (project.preview) sample = current ? project.preview(42) : badge({ ...initial, mode: "icons" }, 42);
        else sample = avatar(current ? project : { id: project.id, name: project.name, icon: {}, image: load({ url: project.icon.url }) }, 42);
        const modes = ui.row({ w: "full", gap: 2, px: 3, py: 3, fill: "surface-1", radius: 8 },
            MODES.map(value => ui.frame({ key: value, grow: 1, h: 28, radius: 6, align: "center", justify: "center",
                label: t(value), hover: "surface-hover", ...(mode === value ? { fill: "surface-3" } : {}),
                onPress: view.Handler(() => change({ mode: value })) }, [
                ui.text(t(value), { size: 12, color: mode === value ? "text-base" : "text-muted" }),
            ])));
        const rows = [
            ui.row({ w: "full", align: "center", gap: 10 }, [
                ui.col({ key: "preview", enter: "none", exit: "none", w: 42, h: 42 }, [sample]),
                ui.col({ grow: 1, minW: 0, gap: 3 }, [
                    ui.text(project.save ? I18n.T("tag.icon") : t("title"), { size: 14, weight: "medium" }),
                    ui.text(project.name, { size: 12, color: "text-muted", fadeOut: true }),
                ]),
                ui.iconButton({ icon: "close", variant: "ghost-muted", size: "small", label: t("close"), onPress: view.Handler(close) }),
            ]),
            modes,
        ];
        if (mode === "auto") {
            rows.push(ui.text(project.save ? I18n.T("tag.iconHint") : t("hint"), { w: "full", wrap: true, size: 12, color: "text-muted" }));
        } else if (mode === "letters") {
            rows.push(ui.field({ key: "initials", editor, w: "full", label: t("letters"), disabled: saving }),
                ui.text(t("limit"), { size: 12, color: valid ? "text-muted" : "status-danger" }));
        } else {
            const keys = Object.keys(SYMBOLS);
            const grid = [];
            for (let i = 0; i < keys.length; i += 6) {
                grid.push(ui.row({ w: "full", gap: 4 }, keys.slice(i, i + 6).map(key => {
                    const active = draft.symbol === key;
                    return ui.frame({ key: "symbol:" + key, grow: 1, h: 34, radius: 6, align: "center", justify: "center",
                        label: t(key), help: t(key), hover: "surface-hover",
                        ...(active ? { fill: colors.fills[draft.color], border: colors.outlines[draft.color] } : {}),
                        onPress: view.Handler(() => change({ symbol: key })) }, [ui.icon("project-" + key, { size: 18, color: active ? colors.text : "text-base" })]);
                })));
            }
            rows.push(ui.col({ w: "full", gap: 4 }, grid));
        }
        if (mode !== "auto") {
            rows.push(ui.text(t("color"), { size: 12, color: "text-muted" }),
                ui.row({ w: "full", justify: "between" }, colors.fills.map((fill, i) => ui.frame({
                    key: "color:" + i, w: 26, h: 26, align: "center", justify: "center", radius: 13,
                    ...(i === draft.color ? { border: "text-base" } : {}), label: I18n.T("choice.avatar-" + COLORS[i]),
                    onPress: view.Handler(() => change({ color: i })),
                }, [ui.box({ w: 20, h: 20, radius: 10, fill, border: colors.outlines[i] })]))));
        }
        rows.push(ui.box({ w: "full", h: 1, fill: "border-weak" }),
            ui.row({ w: "full", gap: 4, align: "center" }, [
                ui.button({ text: t("reset"), variant: "ghost", size: "small", disabled: saving,
                    onPress: view.Handler(() => { editor.SetText(initial.text); change(initial); }) }),
                ui.box({ grow: 1 }),
                ui.button({ text: t("cancel"), variant: "ghost", size: "small", onPress: view.Handler(close) }),
                ui.button({ text: t("apply"), variant: "primary", size: "small", disabled: saving || !valid,
                    onPress: view.Handler(apply) }),
            ]));
        return ui.col({ w: 324, px: 12, py: 12, gap: 10, fill: "surface-2", radius: 12, border: "border-weak" }, rows);
    }

    ctx.AddPopover({ id: PANEL, width: 332, render });
    return { catalog, menu, avatar, badge, tag_draft, edit_tag };
};
/*
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
