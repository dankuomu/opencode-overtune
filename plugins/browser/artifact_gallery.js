const ui = require("@opencode/ui");

const MAX_IMAGES = 32;

module.exports.create = function (ctx, env, helpers) {
    const { Browser, Store, refresh } = env;
    const { t } = helpers;
    const Images = ctx.GetService("Images");
    const index = Store.Value("artifactCoverIndex", []);
    const slots = Array.from({ length: MAX_IMAGES }, (_, id) => Store.Value("artifactCover" + id, null));
    let worker = { kind: "idle" };
    let order = "newest";
    let viewport = { key: "", y: 0 };
    let scheduled = "";

    const handles = new Map();

    function image(entry) {
        if (!entry) return null;
        const slot = slots[entry.id];
        const version = slot.Version();
        const cached = handles.get(entry.id);
        if (cached && cached.version === version) {
            const status = Images.State(cached.id).status;
            if (status !== "failed") return { id: cached.id, status };
        }
        const value = slot.Get();
        if (!value || value.key !== entry.key) return null;
        const id = Images.Load("data:image/jpeg;base64," + value.jpeg, { maxSize: 240 });
        if (id) handles.set(entry.id, { version, id });
        return id ? { id, status: Images.State(id).status } : null;
    }

    function save(item, jpeg) {
        const entries = index.Get().filter(entry => entry.artifact !== item.key);
        const id = entries.length >= MAX_IMAGES ? entries.pop().id
            : slots.findIndex((_, i) => !entries.some(entry => entry.id === i));
        slots[id].Set({ key: item.cover, jpeg });
        index.Set([{ key: item.cover, artifact: item.key, id }, ...entries]);
        refresh();
    }

    function reset() {
        scheduled = "";
        for (const id of new Set(Array.from(handles.values(), entry => entry.id))) Images.Release(id);
        handles.clear();
        if (worker.kind === "running") worker.queue = [];
    }

    function schedule(queue) {
        if (!Browser.Available() || !Browser.Overtune()) return;
        if (worker.kind === "running") {
            worker.queue = queue.filter(item => item.cover !== worker.key);
            return;
        }
        if (!queue.length) return;
        const job = { kind: "running", queue };
        worker = job;
        task.spawn(async () => {
            try {
                while (job.queue.length && Browser.Overtune()) {
                    const item = job.queue.shift();
                    job.key = item.cover;
                    if (index.Get().some(entry => entry.key === item.cover)) continue;
                    const jpeg = await Browser.ArtifactCoverAsync(item.server, item.sid, item.url);
                    if (jpeg == null) {
                        job.queue.unshift(item);
                        await task.wait(0.25);
                        continue;
                    }
                    if (jpeg) save(item, jpeg);
                }
            } catch (error) {
                console.warn("Не удалось загрузить превью: " + String(error));
            } finally {
                worker = { kind: "idle" };
            }
        });
    }

    function card(item, h, id) {
        const { key, label, open, source } = item;
        const fallback = ui.box({ w: "full", h, center: true, fill: "surface-2" }, [
            ui.text(label.trim().slice(0, 2).toUpperCase(), { size: 30, weight: "medium", color: "text-muted" }),
        ]);
        const cover = id ? ui.image({
            image: id,
            w: "full", h, fit: "cover",
        }, [fallback]) : fallback;
        const date = new Date(item.updated);
        const pad = n => String(n).padStart(2, "0");
        const stamp = pad(date.getDate()) + "." + pad(date.getMonth() + 1) + "." + date.getFullYear();
        return ui.col({
            key: "card:" + key, grow: 1, w: 0, minW: 0, radius: 10, border: "border-weak",
            borderWidth: 1, fill: "surface-1", hover: "surface-hover", clip: true,
        }, [
            ui.frame({ key: "cover:" + key, w: "full", h, role: "button", label, onPress: open, clip: true, radius: 9 }, [cover]),
            ui.row({ w: "full", align: "center", h: 52, px: 8, gap: 4 }, [
                ui.frame({ role: "button", label, onPress: open, grow: 1, minW: 0, h: 44, direction: "col", justify: "center", gap: 3 }, [
                    ui.text(label, { color: "text-base", size: 13, weight: "medium", truncate: true, w: "full", noWrap: true }),
                    ui.text(item.current ? stamp : item.chat + " · " + stamp, { color: "text-muted", size: 11, truncate: true, w: "full", noWrap: true }),
                ]),
                ui.iconButton({ key: "source:" + key, icon: "code", label: t("source"), help: t("source"), variant: "ghost-muted", onPress: source }),
            ]),
        ]);
    }

    function grid(view, width, height, items, sid, query, failed) {
        const count = Math.max(1, Math.min(3, Math.floor((width - 14) / 223)));
        const h = Math.max(98, Math.min(180, Math.round((width - 24 - (count - 1) * 10) / count * 0.59)));
        const rows = [];
        for (const item of items) item.cover = JSON.stringify([item.key, item.updated]);
        items.sort((a, b) => order === "newest" ? b.updated - a.updated : a.updated - b.updated);
        for (const current of [true, false]) {
            const group = items.filter(item => item.current === current);
            if (!group.length) continue;
            const key = current ? "currentChat" : sid ? "otherChats" : "allChats";
            rows.push({ key, total: group.length, sort: !rows.length });
            for (let i = 0; i < group.length; i += count) {
                rows.push({ key: key + i, items: group.slice(i, i + count) });
            }
        }
        if (failed) rows.push({ key: "partialList" });
        const key = JSON.stringify([items[0].server, sid, query, count, order]);
        if (viewport.key !== key) viewport = { key, y: 0 };
        const entries = new Map(index.Get().map(entry => [entry.key, entry]));
        const visible = [];
        let top = 0;
        for (const row of rows) {
            row.top = top;
            top += row.items ? h + 62 : 42;
        }
        const start = rows.findIndex(row => row.top + (row.items ? h + 62 : 42) > viewport.y);
        const first = Math.max(0, start - 1);
        const ahead = rows.findIndex(row => row.items && row.top >= viewport.y + height);
        const last = ahead < 0 ? rows.length - 1 : ahead;
        const content = rows.slice(first, last + 1).map(row => {
            if (row.items && row.top + h + 62 > viewport.y) {
                for (const item of row.items) visible.push(item);
            }
            if (!row.items) return ui.row({ key: row.key, w: "full", h: 32, align: "center", gap: 8 }, [
                ui.text(t(row.key), { size: 14, weight: "medium", color: "text-base" }),
                ...(row.total ? [ui.box({ radius: 10, px: 7, h: 20, center: true, fill: "surface-2" }, [
                    ui.text(String(row.total), { size: 11, color: "text-muted" }),
                ])] : []),
                ui.box({ grow: 1 }),
                ...(row.sort ? [ui.button({ text: t(order), variant: "ghost-muted", size: "small", onPress: () => {
                    order = order === "newest" ? "oldest" : "newest";
                    refresh();
                } })] : []),
            ]);
            const pictures = row.items.map(item => image(entries.get(item.cover)));
            const version = JSON.stringify([count, h, t("source"), pictures,
                row.items.map(item => [item.cover, item.label, item.chat, item.current, item.url])]);
            return view.Memo("gallery-row:" + row.key, version, () => {
                const cells = row.items.map((item, i) => card(item, h, pictures[i]?.id));
                while (cells.length < count) cells.push(ui.box({ grow: 1, w: 0, minW: 0 }));
                return ui.row({ w: "full", h: h + 52, gap: 10 }, cells);
            });
        });
        if (first) content.unshift(ui.box({ key: "before", h: rows[first].top - 10 }));
        if (last + 1 < rows.length) content.push(ui.box({ key: "after", h: top - rows[last + 1].top - 10 }));
        const minY = rows[Math.max(0, start)].top;
        const maxY = last + 1 < rows.length ? rows[last].top - height : Infinity;
        const wanted = JSON.stringify(visible.map(item => item.cover));
        if (scheduled !== wanted) {
            scheduled = wanted;
            task.defer(() => {
                if (scheduled === wanted) schedule(visible.filter(item => !entries.has(item.cover)));
            });
        }
        return ui.col({
            key: "gallery:" + key, w: "full", grow: 1, minH: 0, scrollY: true, gap: 10, px: 12,
            onScroll: event => {
                if (viewport.key !== key || typeof event.y !== "number" || event.y === viewport.y) return;
                viewport.y = event.y;
                if (event.y < minY || event.y > maxY) {
                    refresh();
                }
            },
        }, content);
    }

    return { grid, reset };
};
