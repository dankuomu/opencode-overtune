const ui = require("@opencode/ui");

const UNTAGGED = { id: "untagged", name: "Без тега", icon: "folder", color: "surface-3" };
const COLORS = [
    ["avatar-blue", "Синий"], ["avatar-green", "Зелёный"], ["avatar-purple", "Фиолетовый"],
    ["avatar-orange", "Оранжевый"], ["avatar-pink", "Розовый"], ["avatar-cyan", "Голубой"],
    ["avatar-yellow", "Жёлтый"], ["avatar-red", "Красный"],
];
const ICONS = [
    ["folder", "Папка"], ["terminal", "Терминал"], ["check", "Готово"], ["globe", "Глобус"],
    ["code", "Код"], ["review", "Ревью"], ["file-tree", "Дерево"], ["archive", "Архив"],
    ["clock", "Часы"], ["magnifying-glass", "Поиск"], ["settings-gear", "Настройки"],
];
const MAX_ICON_BYTES = 65536;

function encode_image(bytes, mime) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const parts = [];
    for (let i = 0; i < bytes.length; i += 3) {
        const bits = bytes[i] << 16 | bytes[i + 1] << 8 | bytes[i + 2];
        parts.push(alphabet[bits >>> 18] + alphabet[bits >>> 12 & 63]
            + (i + 1 < bytes.length ? alphabet[bits >>> 6 & 63] : "=")
            + (i + 2 < bytes.length ? alphabet[bits & 63] : "="));
    }
    return "data:image/" + mime + ";base64," + parts.join("");
}

module.exports = function tags(ctx, session_key) {
    const { Store, System, Dialog, Menu, Workspace, Images, Tabs, Toast } = ctx.services;
    const mode = Store.Value("grouping", "projects");
    const folders = Store.Value("tagFolders", []);
    const assignments = Store.Value("sessionTags", {});
    const collapsed = Store.Value("collapsedTags", {});
    const drafts = new Map();

    function move(key, id) {
        const next = assignments.Get();
        if (id === UNTAGGED.id) delete next[key];
        else if (folders.Get().some(tag => tag.id === id)) next[key] = id;
        else return;
        assignments.Set(next);
    }

    async function choose(key) {
        const id = await Dialog.SelectAsync({
            title: "Переместить в тег",
            options: [UNTAGGED, ...folders.Get()].map(tag => ({ value: tag.id, label: tag.name })),
        });
        if (id) move(key, id);
    }

    function update(id, patch) {
        folders.Set(folders.Get().map(tag => tag.id === id ? { ...tag, ...patch } : tag));
    }

    async function name_folder(tag) {
        const name = (await Dialog.PromptAsync({
            title: tag ? "Переименовать тег" : "Новый тег", initial: tag ? tag.name : "", placeholder: "Название тега",
        }) || "").trim();
        if (!name) return;
        const list = folders.Get();
        if ([UNTAGGED, ...list].some(item => (!tag || item.id !== tag.id) && item.name.toLowerCase() === name.toLowerCase())) {
            Toast.Show({ title: "Такой тег уже есть" });
            return;
        }
        if (tag) update(tag.id, { name });
        else {
            const id = System.RandomId();
            folders.Set([...list, { id, name, icon: ICONS[1 + list.length % 6][0], color: COLORS[list.length % COLORS.length][0] }]);
        }
    }

    async function upload(id) {
        try {
            const paths = await Workspace.PickFileAsync({ title: "Иконка из рабочей папки", extensions: ["png", "svg"] });
            if (!paths || !paths.length) return;
            const path = paths[0];
            const stat = await Workspace.StatAsync(path);
            if (!stat.exists || stat.isDir || stat.size > MAX_ICON_BYTES || !/\.(svg|png)$/i.test(path)) {
                throw new Error("Выберите PNG или SVG до 64 КБ внутри текущей рабочей папки");
            }
            const bytes = await Workspace.ReadBytesAsync(path);
            if (!bytes || !bytes.length || bytes.length > MAX_ICON_BYTES) throw new Error("Не удалось прочитать файл");
            const src = encode_image(bytes, /\.png$/i.test(path) ? "png" : "svg+xml");
            const image = Images.Load(src, { maxSize: 64 });
            let status = Images.State(image).status;
            for (let attempt = 0; status === "loading" && attempt < 100; attempt++) {
                await task.wait(0.05);
                status = Images.State(image).status;
            }
            if (status !== "loaded") throw new Error("Не удалось открыть изображение");
            update(id, { image: src });
        } catch (error) {
            Toast.Show({ variant: "error", title: "Не удалось изменить иконку", description: String(error) });
        }
    }

    async function menu(tag, anchor, event) {
        const position = event && event.x != null ? { x: event.x, y: event.y } : { anchorKey: anchor };
        const choice = await Menu.OpenAsync({ ...position, items: [
            { id: "rename", title: "Переименовать…" }, { id: "color", title: "Цвет…" },
            { id: "icon", title: "Иконка…" }, { id: "upload", title: "Загрузить PNG или SVG…" },
            { id: "delete", title: "Удалить тег…", danger: true },
        ] });
        if (choice === "rename") return name_folder(tag);
        if (choice === "upload") return upload(tag.id);
        if (choice === "icon" || choice === "color") {
            const value = await Dialog.SelectAsync({
                title: choice === "icon" ? "Иконка тега" : "Цвет тега",
                options: (choice === "icon" ? ICONS : COLORS).map(([value, label]) => ({ value, label })),
            });
            if (value) update(tag.id, choice === "icon" ? { icon: value, image: null } : { color: value });
        }
        if (choice !== "delete" || !await Dialog.ConfirmAsync({
            title: "Удалить тег «" + tag.name + "»?", body: "Чаты останутся в разделе «Без тега».", confirmLabel: "Удалить",
        })) return;
        const next = assignments.Get();
        for (const key of Object.keys(next)) if (next[key] === tag.id) delete next[key];
        assignments.Set(next);
        const hidden = collapsed.Get();
        delete hidden[tag.id];
        collapsed.Set(hidden);
        folders.Set(folders.Get().filter(item => item.id !== tag.id));
    }

    function avatar(tag) {
        const icon = ui.icon(tag.icon, { size: 13, color: tag.id === UNTAGGED.id ? "icon-weak" : "avatar-text" });
        return tag.image ? ui.image({ image: Images.Load(tag.image, { maxSize: 64 }), w: 17, h: 17, fit: "contain" }, icon) : icon;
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

    return { mode, folders, assignments, collapsed, untagged: UNTAGGED, move, choose, menu, avatar, open, create: () => name_folder(null) };
};
