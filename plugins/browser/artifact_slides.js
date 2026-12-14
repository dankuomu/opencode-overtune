const ui = require("@opencode/ui");

function manifest(data) {
    const raw = data.files["deck.json"];
    if (!raw || raw.length > 262144) return null;
    let deck;
    try { deck = JSON.parse(raw); } catch { return null; }
    const ids = deck?.order;
    if (!Array.isArray(ids) || !ids.length || ids.length > 512 || new Set(ids).size !== ids.length) return null;
    const html = data.files[data.info.entry];
    if (!html) return null;
    const sections = new Set();
    const pattern = /<section\b[^>]*\sdata-slide=["']([a-zA-Z0-9_-]{1,96})["']/gi;
    let match;
    while ((match = pattern.exec(html))) {
        if (sections.has(match[1])) return null;
        sections.add(match[1]);
    }
    if (sections.size !== ids.length || !ids.every(id => sections.has(id))) return null;
    return ids;
}

const FULL = { left: 0, top: 0, right: 0, bottom: 0 };

function step(state, event) {
    if (event.kind === "close") return {kind:"closed"};
    if (state.kind === "closed") return state;
    if (event.kind === "begin") return {kind:"working", index:state.index, previous:state, action:event.action};
    if (event.kind === "progress") return {...state, page:event.page};
    if (event.kind === "failed") return state.previous || state;
    if (event.kind === "ready") return {kind:event.mode,index:event.index,notes:event.notes};
    return state;
}

module.exports.create = function (ctx, env, tab, key, data, helpers) {
    const { Browser, Workspace, Toast, refresh } = env;
    const { t, comments, icon, strip, initial } = helpers;
    const Menu = ctx.GetService("Menu");
    const order = manifest(data);
    if (!order) return null;
    const Images = ctx.GetService("Images");
    const [server, sid, artifact] = JSON.parse(key);
    const entry = data.info.entry;
    const interactive = /<section\b[^>]*data-slide[^>]*>(?:(?!<\/section>)[\s\S])*?<(?:input|textarea|button|a|select|video|canvas|iframe)\b/i.test(data.files[entry]);
    const paths = new Set(Object.keys(data.files));
    const pictures = new Map();
    let state = {kind:"opening",index:Math.max(0, order.indexOf(initial))};
    let first = 0;
    let worker = "idle";

    function pending() {
        for (let i=first; i<Math.min(order.length,first+12); i++) {
            const id = order[i];
            if (paths.has(id+".html") && !pictures.has(id)) return id;
        }
    }

    function load() {
        if (worker !== "idle" || strip.Get() === "hidden" || state.kind === "closed" || !pending()) return;
        worker = "loading";
        task.spawn(async () => {
            try {
                while (state.kind !== "closed" && strip.Get() === "visible") {
                    const id = pending();
                    if (!id) break;
                    const jpeg = await Browser.ArtifactCoverAsync(server,sid,"artifact://"+artifact+"/"+id+".html",true);
                    if (state.kind === "closed") break;
                    if (jpeg == null) {
                        await task.wait(0.25);
                        continue;
                    }
                    if (pictures.size >= 24) {
                        const oldest = pictures.keys().next().value;
                        const image = pictures.get(oldest);
                        if (image) Images.Release(image);
                        pictures.delete(oldest);
                    }
                    pictures.set(id, jpeg ? Images.Load("data:image/jpeg;base64,"+jpeg,{maxSize:240}) : null);
                    refresh();
                }
            } catch (error) {
                console.warn("Не удалось загрузить миниатюры слайдов: " + String(error));
            } finally { worker = "idle"; }
        });
    }

    let object;
    async function command(action, index, extra) {
        if (!object && action !== "capture") {
            const doc = await Browser.ArtifactInspectAsync(tab.Id,"document");
            const node = doc.result?.root?.backendNodeId;
            if (!node) throw Error(doc.error || t("failed"));
            const handle = await Browser.ArtifactInspectAsync(tab.Id,"resolve",node);
            object = handle.result?.object?.objectId;
            if (!object) throw Error(handle.error || t("failed"));
        }
        const response = await Browser.ArtifactInspectAsync(tab.Id,"slide",JSON.stringify({
            action, object, id:order[index], order, ...extra,
        }));
        const result = response?.result;
        const value = action === "capture" ? result?.data : result?.result?.value;
        if (state.kind === "closed" || !value) throw Error(response?.error || result?.exceptionDetails?.exception?.description || t("failed"));
        return value;
    }

    async function download(format, index, mode) {
        const pages = [], images = [];
        let size = 0;
        try {
            for (let i=0;i<order.length;i++) {
                state = step(state,{kind:"progress",page:i+1});
                refresh();
                const {text,notes,...clip} = await command(format,i);
                const jpeg = await command("capture",i,clip);
                size += jpeg.length;
                if (size > 24*1024*1024) throw Error(t("limit"));
                images.push(jpeg);
                pages.push({text,notes});
            }
        } finally {
            if (state.kind !== "closed") await command(mode,index);
        }
        const parts = format === "pptx" ? require("./artifact_pptx.js").parts(pages) : null;
        const bytes = Browser.SlideExport(JSON.stringify({images,parts}));
        if (!bytes) throw Error(t("failed"));
        task.spawn(async () => {
            try {
                await Workspace.SaveFileAsAsync("slides."+format, bytes);
            } catch (error) {
                Toast.Error(t("slides"),String(error));
            }
        });
    }

    function run(action, index = state.index) {
        if (state.kind === "working" || state.kind === "closed" || !order[index]) return;
        const mode = state.kind === "notes" ? "notes" : "view";
        const previous = state;
        state = step(state,{kind:"begin",action});
        comments.dismiss();
        refresh();
        task.spawn(async () => {
            try {
                let next = mode;
                let notes = previous.notes;
                if (action === "pdf" || action === "pptx") {
                    await download(action, index, mode);
                } else if (action === "notes") {
                    next = previous.kind === "notes" ? "view" : "notes";
                } else {
                    const value = await command("view", index);
                    notes = value.notes;
                }
                state = step(state,{kind:"ready",mode:next,index,notes});
            } catch (error) {
                if (state.kind !== "closed") {
                    state = step(state,{kind:"failed"});
                    Toast.Error(t("slides"),String(error));
                }
            } finally {
                if (object && tab.IsOpen()) {
                    const handle = object;
                    object = null;
                    try {
                        await Browser.ArtifactInspectAsync(tab.Id,"slide",JSON.stringify({action:"release",object:handle}));
                    } catch (error) {
                        console.warn("Не удалось освободить документ: " + String(error));
                    }
                }
                refresh();
            }
        });
    }

    function release() {
        for (const image of pictures.values()) if (image) Images.Release(image);
        pictures.clear();
    }

    function toggle() {
        strip.Set(strip.Get() === "visible" ? "hidden" : "visible");
        refresh();
    }

    function export_button() {
        const label = t("export");
        const anchorKey = "slides-export:" + tab.Id;
        return ui.frame({
            key: anchorKey, role: "button", label, h: 28, px: 9, gap: 5, radius: 7,
            direction: "row", align: "center", fill: "surface-2", hover: "surface-hover",
            onPress: async () => {
                const picked = await Menu.OpenAsync({
                    anchorKey, label, align: "end", width: 168,
                    items: ["pdf", "pptx"].map(id => ({ id, title: t(id) })),
                });
                if (picked === "pdf" || picked === "pptx") run(picked);
            },
        }, [
            ui.text(label, { size: 12, color: "text-strong" }),
            ui.icon("chevron-down", { size: 14, color: "icon-base" }),
        ]);
    }

    function rail(index) {
        load();
        return ui.col({
            key: "slide-strip", w: 132, h: "full", scrollY: true, px: 7, py: 10, gap: 9,
            onScroll: e => {
                first = Math.max(0, Math.floor(e.y / 73));
                load();
            },
        }, order.map((id, i) => {
            const image = pictures.get(id);
            const selected = i === index;
            const fallback = ui.text(id, { size: 10, truncate: true, color: "text-muted" });
            return ui.frame({
                key: "slide:" + id, role: "button", label: `${i + 1}. ${id}`, w: "full", h: 64,
                direction: "row", align: "center", gap: 4, radius: 6, selected,
                hover: "surface-hover", onPress: () => run("go", i),
            }, [
                ui.text(String(i + 1), { w: 14, size: 10, color: selected ? "text-strong" : "text-muted" }),
                ui.box({
                    w: 100, h: 60, radius: 6, center: true, clip: true, fill: "surface-1",
                    border: selected ? "icon-base" : "border-weak", borderWidth: selected ? 2 : 1,
                }, [image ? ui.image({ image, w: 94, h: 53, fit: "contain" }, [fallback]) : fallback]),
            ]);
        }));
    }

    function pager(index) {
        return ui.row({ w: "full", h: 54, center: true }, [
            ui.row({
                key: "slide-pager", h: 34, px: 3, gap: 6, align: "center", radius: 11,
                border: "border-base", borderWidth: 1, fill: "surface-1",
            }, [
                icon("previous", "chevron-left", () => run("go", index - 1)),
                ui.text(`${index + 1} / ${order.length}`, { size: 12, mono: true, color: "text-strong" }),
                icon("next", "chevron-right", () => run("go", index + 1)),
            ]),
        ]);
    }

    function render(view, props, bar) {
        const { index, kind } = state;
        const visible = strip.Get() === "visible";
        const notes = kind === "notes";
        const pad = props.width < 460 ? 8 : 16;
        const available = props.width - (visible ? 132 : 0) - 2 * pad;
        const space = props.height - 42 - 54 - pad - (notes ? 76 : 0);
        const width = Math.max(1, Math.floor(Math.min(available, space * 16 / 9)));
        const height = Math.max(1, Math.floor(width * 9 / 16));
        const canvas = [ui.browserSurface({ key: "browser-page", tab, grow: 1 })];
        if (kind === "working" && state.page) {
            canvas.push(ui.box({
                key: "slide-wait", pin: FULL, fill: "bg-base", center: true,
            }, [ui.text(`${state.action.toUpperCase()} · ${state.page} / ${order.length}`)]));
        } else {
            if (!interactive && !comments.active()) canvas.push(ui.surface({
                key: "slide-keys", label: t("slides"), pin: FULL,
                onKeyDown: e => {
                    if (e.key === "ArrowLeft" || e.key === "PageUp") run("go", index - 1);
                    if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") run("go", index + 1);
                    if (e.key === "Home") run("go", 0);
                    if (e.key === "End") run("go", order.length - 1);
                },
            }));
            canvas.push(...comments.overlays(width, height, view.reducedMotion, order[index]));
        }
        const content = [
            ui.box({ grow: 1, minH: 0, w: "full", center: true, clip: true }, [
                ui.row({ key: "artifact-canvas", w: width, h: height, clip: true }, canvas),
            ]),
            pager(index),
        ];
        if (notes) content.push(ui.col({ w: "full", h: 76, scrollY: true, pad: 8 }, [
            ui.text(state.notes || "—", { size: 13, wrap: true }),
        ]));
        const body = visible ? [rail(index)] : [];
        body.push(ui.col({ grow: 1, minW: 0, h: "full", px: pad, pt: pad }, content));
        return ui.col({ key: "browser-pane", w: "full", h: "full", minW: 0, clip: true, fill: "bg-base" }, [
            bar, ui.row({ w: "full", grow: 1, minH: 0, clip: true }, body),
        ]);
    }

    task.defer(() => run("open"));
    return {
        render, export_button, current: () => order[state.index],
        toggle_button: () => icon("slides", "layout-left", toggle, strip.Get() === "visible"),
        notes_button: () => icon("speaker", "file-document", () => run("notes"), state.kind === "notes"),
        close() {
            state = step(state, { kind: "close" });
            release();
        },
    };
};
