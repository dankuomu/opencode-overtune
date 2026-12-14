const ui = require("@opencode/ui");
const { encode_image } = require("./image");

const UNTAGGED = { id: "untagged", icon: "folder", color: "surface-3" };
const COLORS = [
    "avatar-blue", "avatar-green", "avatar-purple",
    "avatar-orange", "avatar-pink", "avatar-cyan",
    "avatar-yellow", "avatar-red", "avatar-gray",
];
const ICONS = ["terminal", "check", "globe", "code", "review", "file-tree"];
const MAX_ICON_BYTES = 65536;

module.exports = function tags(ctx, session_key, icons) {
    const { Store, System, Dialog, Menu, Workspace, Images, Tabs, Toast, I18n } = ctx.services;
    const mode = Store.Value("grouping", "projects");
    const folders = Store.Value("tagFolders", []);
    const assignments = Store.Value("sessionTags", {});
    const collapsed = Store.Value("collapsedTags", {});
    const drafts = new Map();

    function label(tag) {
        return tag.id === UNTAGGED.id ? I18n.T("tag.none") : tag.name;
    }

    function move(key, id) {
        const next = assignments.Get();
        if (id === UNTAGGED.id) delete next[key];
        else if (folders.Get().some(tag => tag.id === id)) next[key] = id;
        else return;
        assignments.Set(next);
    }

    async function choose(key) {
        const id = await Dialog.SelectAsync({
            title: I18n.T("tag.move"),
            options: [UNTAGGED, ...folders.Get()].map(tag => ({ value: tag.id, label: label(tag) })),
        });
        if (id) move(key, id);
    }

    function update(id, patch) {
        folders.Set(folders.Get().map(tag => tag.id === id ? { ...tag, ...patch } : tag));
    }

    async function name_folder(tag) {
        const name = (await Dialog.PromptAsync({
            title: tag ? I18n.T("tag.rename") : I18n.T("tag.new"), initial: tag ? tag.name : "", placeholder: I18n.T("tag.name"),
        }) || "").trim();
        if (!name) return;
        const list = folders.Get();
        if ([UNTAGGED, ...list].some(item => (!tag || item.id !== tag.id) && label(item).toLowerCase() === name.toLowerCase())) {
            Toast.Show({ title: I18n.T("tag.exists") });
            return;
        }
        if (tag) update(tag.id, { name });
        else {
            const id = System.RandomId();
            folders.Set([...list, { id, name, icon: ICONS[list.length % ICONS.length], color: COLORS[list.length % COLORS.length] }]);
        }
    }

    async function upload(id) {
        try {
            const paths = await Workspace.PickFileAsync({ title: I18n.T("icon.pick"), extensions: ["png", "svg"] });
            if (!paths || !paths.length) return;
            const path = paths[0];
            const stat = await Workspace.StatAsync(path);
            if (!stat.exists || stat.isDir || stat.size > MAX_ICON_BYTES || !/\.(svg|png)$/i.test(path)) {
                throw new Error(I18n.T("icon.invalid"));
            }
            const bytes = await Workspace.ReadBytesAsync(path);
            if (!bytes || !bytes.length || bytes.length > MAX_ICON_BYTES) throw new Error(I18n.T("icon.readFailed"));
            const src = encode_image(bytes, /\.png$/i.test(path) ? "png" : "svg+xml");
            const image = Images.Load(src, { maxSize: 64 });
            let status = Images.State(image).status;
            for (let attempt = 0; status === "loading" && attempt < 100; attempt++) {
                await task.wait(0.05);
                status = Images.State(image).status;
            }
            if (status !== "loaded") throw new Error(I18n.T("icon.loadFailed"));
            update(id, { image: src });
        } catch (error) {
            Toast.Show({ variant: "error", title: I18n.T("icon.changeFailed"), description: String(error) });
        }
    }

    async function menu(tag, anchor, event) {
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: [
            { id: "rename", title: I18n.T("session.rename") }, { id: "color", title: I18n.T("tag.colorMenu") },
            { id: "icon", title: I18n.T("tag.iconMenu") }, { id: "upload", title: I18n.T("tag.upload") },
            { id: "delete", title: I18n.T("tag.deleteMenu"), danger: true },
        ] });
        if (choice === "rename") return name_folder(tag);
        if (choice === "upload") return upload(tag.id);
        if (choice === "icon") return icons.edit_tag(tag, anchor, update, avatar);
        if (choice === "color") {
            const value = await Dialog.SelectAsync({
                title: I18n.T("tag.color"),
                options: COLORS.map(value => ({ value, label: I18n.T("choice." + value) })),
            });
            if (value) update(tag.id, { color: value });
        }
        if (choice !== "delete" || !await Dialog.ConfirmAsync({
            title: I18n.T("tag.confirm", { name: tag.name }), body: I18n.T("tag.keep"), confirmLabel: I18n.T("tag.delete"),
        })) return;
        const next = assignments.Get();
        for (const key of Object.keys(next)) if (next[key] === tag.id) delete next[key];
        assignments.Set(next);
        const hidden = collapsed.Get();
        delete hidden[tag.id];
        collapsed.Set(hidden);
        folders.Set(folders.Get().filter(item => item.id !== tag.id));
    }

    function avatar(tag, size = 21) {
        const custom = icons.tag_draft(tag);
        if (!tag.image && custom) return icons.badge(custom, size);
        const fallback = ui.icon(tag.icon || "folder", { size: size * 0.65, color: tag.id === UNTAGGED.id ? "icon-weak" : "avatar-text" });
        const image = tag.image && Images.Load(tag.image, { maxSize: 64 });
        return ui.col({ w: size, h: size, radius: size / 4, align: "center", justify: "center", fill: tag.color }, [
            image ? ui.image({ image, w: size * 0.8, h: size * 0.8, fit: "contain" }, fallback) : fallback,
        ]);
    }

    function open(tag) {
        const draft = Tabs.Open({});
        if (draft && tag.id !== UNTAGGED.id) drafts.set(draft, tag.id);
    }

    Tabs.Changed.Connect(() => {
        if (!drafts.size) return;
        const tabs = Tabs.List();
        for (const tab of tabs) {
            if (tab.sessionId && drafts.has(tab.originDraftId)) {
                move(session_key(tab), drafts.get(tab.originDraftId));
            }
        }
        for (const id of drafts.keys()) {
            if (!tabs.some(tab => tab.id === id)) drafts.delete(id);
        }
    });

    return { label, mode, folders, assignments, collapsed, untagged: UNTAGGED, move, choose, menu, avatar, open, create: () => name_folder(null) };
};
