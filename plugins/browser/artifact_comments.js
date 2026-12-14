const ui = require("@opencode/ui");

const FULL = { left: 0, top: 0, right: 0, bottom: 0 };
const IDLE = { kind: "idle" };

function step(state, event) {
    switch (event.kind) {
        case "toggle":
            return state.kind === "idle" ? { kind: "picking" } : IDLE;
        case "move": {
            if (state.kind !== "picking") return state;
            const from = state.motion?.frame || state.rect;
            if (from && event.rect && !event.reduced) {
                return { kind: "picking", rect: event.rect, motion: { kind: "moving", from, frame: from } };
            }
            return { kind: "picking", rect: event.rect };
        }
        case "frame": {
            if (state.motion !== event.motion) return state;
            if (event.progress >= 1) return { kind: "picking", rect: state.rect };
            const t = 1 - (1 - event.progress) ** 3;
            const frame = event.motion.from.slice(0, 4).map((v, i) => v + (state.rect[i] - v) * t);
            return { ...state, motion: { ...event.motion, frame } };
        }
        case "edit":
            return { kind: "editing", note: event.note, rect: event.rect };
        case "enter":
            if (state.kind === "editing") return state;
            return { kind: "hover", note: event.note, resume: state.kind === "picking" ? "picking" : state.resume || "idle" };
        case "leave":
            return state.kind === "hover" && state.note.id === event.id ? { kind: state.resume } : state;
        case "dismiss":
            return IDLE;
        default:
            return state;
    }
}

function position(note, width, height) {
    const x = Math.round(width * note.x);
    const y = Math.round(height * note.y);
    const w = Math.min(290, Math.max(1, width - 16));
    return {
        marker: { left: Math.max(0, Math.min(width - 23, x - 11)), top: Math.max(0, Math.min(height - 23, y - 11)) },
        card: {
            left: Math.max(8, Math.min(width - w - 8, x > width / 2 ? x - w + 12 : x - 12)),
            ...(y < height / 2 ? { top: y + 10 } : { bottom: height - y + 10 }),
        },
        w,
    };
}

function highlight(rect, width, height) {
    return ui.box({
        key: "artifact-spotlight", pin: { left: rect[0] * width, top: rect[1] * height },
        w: rect[2] * width, h: rect[3] * height, radius: 4,
        border: "text-interactive", borderWidth: 2,
    }, [ui.box({ pin: FULL, radius: 4, fill: "text-interactive", opacity: 0.15 })]);
}

module.exports.create = function (ctx, env, tab, key, helpers) {
    const { Browser, System, Toast, refresh } = env;
    const { t, icon, notes, review } = helpers;
    const editor = ctx.CreateEditor("");
    let state = IDLE;
    let pointer = { kind: "ready" };
    let hoverTimer = null;

    function change(event) {
        if (hoverTimer != null) {
            clearTimeout(hoverTimer);
            hoverTimer = null;
        }
        const next = step(state, event);
        if (state === next) return;
        state = next;
        if (event.kind !== "move" && event.kind !== "frame") pointer = { kind: "ready" };
        if (event.kind === "move" && next.motion) {
            task.spawn(async () => {
                let motion = next.motion;
                let elapsed = 0;
                await task.wait();
                while (motion && state.motion === motion) {
                    elapsed += await task.wait();
                    if (state.motion !== motion) return;
                    change({ kind: "frame", motion, progress: elapsed / 0.12 });
                    motion = state.motion;
                }
            });
        }
        if (event.kind === "edit") {
            editor.SetText(event.note.text || "");
            task.defer(() => {
                if (state === next) editor.Focus();
            });
        }
        refresh();
    }

    function dismiss() {
        change({ kind: "dismiss" });
    }

    function submit(intent, delivery = "draft") {
        if (state.kind !== "editing") return;
        const text = editor.Text().trim();
        if (!text) return;
        const note = { ...state.note, text };
        const items = notes.Get().filter(item => item.id !== note.id);
        items.push(note);
        if (JSON.stringify(items).length > 128 * 1024) {
            Toast.Error(t("limit"));
            return;
        }
        notes.Set(items);
        dismiss();
        review.stage(note, intent, delivery);
    }

    editor.Submitted.Connect(() => submit("edit"));
    editor.KeyPressed.Connect(k => { if (k === "Escape") dismiss(); });

    function inspect(point) {
        if (state.kind !== "picking") return;
        if (pointer.kind === "reading" && pointer.point.click) return;
        if (!point.click && pointer.kind === "reading") {
            pointer.next = point;
            return;
        }
        const job = { kind: "reading", point };
        pointer = job;
        task.spawn(async () => {
            let rect;
            try {
                const metrics = await Browser.ArtifactInspectAsync(tab.Id, "layout");
                const viewport = metrics.result && metrics.result.cssLayoutViewport;
                if (viewport && pointer === job) {
                    const w = viewport.clientWidth, h = viewport.clientHeight;
                    const hit = await Browser.ArtifactInspectAsync(tab.Id, "hit", Math.floor(point.x * w), Math.floor(point.y * h));
                    const backend = hit.result && hit.result.backendNodeId;
                    if (backend && pointer === job) {
                        const bounds = await Browser.ArtifactInspectAsync(tab.Id, "box", backend);
                        const box = bounds.result && bounds.result.model && bounds.result.model.border;
                        if (box && box.length === 8) {
                            const xs = [box[0], box[2], box[4], box[6]], ys = [box[1], box[3], box[5], box[7]];
                            const x = Math.min(...xs), y = Math.min(...ys);
                            rect = [x / w, y / h, (Math.max(...xs) - x) / w, (Math.max(...ys) - y) / h, ""];
                            if (point.click) {
                                const description = await Browser.ArtifactInspectAsync(tab.Id, "describe", backend);
                                const node = description.result && description.result.node;
                                if (node && node.localName) {
                                    const attrs = node.attributes || [];
                                    rect[4] = node.localName;
                                    for (let i = 0; i < attrs.length; i += 2) {
                                        if (attrs[i] === "id" && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(attrs[i + 1])) {
                                            rect[4] += "#" + attrs[i + 1];
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            } catch (error) {
                if (pointer === job && point.click) Toast.Error(t("failed"), String(error));
            }
            if (pointer !== job || state.kind !== "picking" || !tab.IsOpen()) return;
            pointer = { kind: "ready" };
            if (point.click) {
                const target = rect && rect[4] ? rect[4].slice(0, 256)
                    : "point(" + Math.round(point.x * 100) + "%, " + Math.round(point.y * 100) + "%)";
                const note = { owner: key, id: System.RandomId(), x: point.x, y: point.y,
                    slide: point.slide, target: point.slide ? 'section[data-slide="' + point.slide + '"] ' + target : target };
                change({ kind: "edit", note, rect });
            } else {
                const next = job.next;
                const relevant = !next || (rect && next.x >= rect[0] && next.x <= rect[0] + rect[2]
                    && next.y >= rect[1] && next.y <= rect[1] + rect[3]);
                if (relevant && JSON.stringify(state.rect) !== JSON.stringify(rect)) change({ kind: "move", rect, reduced: point.reduced });
                if (next) inspect(next);
            }
        });
    }

    function hover(note, event) {
        if (event.entered) {
            if (hoverTimer != null) clearTimeout(hoverTimer);
            hoverTimer = null;
            if (state.kind !== "hover" || state.note.id !== note.id) change({ kind: "enter", note });
        } else if (state.kind === "hover" && state.note.id === note.id) {
            if (hoverTimer != null) clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => change({ kind: "leave", id: note.id }), 120);
        }
    }

    function card(note, width, height, editing) {
        const pos = position(note, width, height);
        const body = [];
        if (editing) {
            body.push(ui.field({
                key: "artifact-comment-input", editor, keys: ["Escape"], variant: "bare",
                placeholder: t("note"), label: t("note"), w: "full",
            }));
        } else {
            body.push(ui.col({ key: "comment-body", maxH: Math.max(44, Math.min(150, height / 2 - 86)), scrollY: true, gap: 6 }, [
                ui.text(note.text, { wrap: true, size: 13, selectable: true }),
                ...review.replies(note),
            ]));
        }
        body.push(ui.row({ w: "full", h: 28, align: "center", gap: 3 }, [
            ...(editing ? [
                icon("close", "close", dismiss),
                icon("discuss", "comment", () => submit("discuss")),
                ui.box({ grow: 1 }),
                ui.button({ text: t("draft"), help: t("request") + " · Enter", variant: "ghost", onPress: () => submit("edit") }),
                ui.button({ text: t("send"), variant: "primary", onPress: () => submit("edit", "send") }),
            ] : [
                ui.box({ grow: 1 }),
                icon("edit", "edit", () => change({ kind: "edit", note })),
                icon("request", "arrow-up", () => review.stage(note, "edit")),
                icon("resolve", "check", () => {
                    notes.Set(notes.Get().map(item => item.id === note.id ? { ...item, closed: true } : item));
                    dismiss();
                }),
            ]),
        ]));
        return ui.col({
            key: "comment-card:" + note.id, pin: pos.card, w: pos.w, minH: 72, gap: 8, pad: 10,
            radius: 12, shadow: "floating", fill: "bg-base", border: "border-base", borderWidth: 1,
            onPress: () => {}, ...(!editing ? { onHover: event => hover(note, event) } : {}),
        }, body);
    }

    function overlays(width, height, reduced, slide) {
        const items = [];
        const editing = state.kind === "editing";
        if (state.rect) items.push(highlight(state.motion?.frame || state.rect, width, height));
        if (state.kind === "picking") {
            const point = (e, click) => {
                if (e.width > 0 && e.height > 0) inspect({ x: Math.max(0, Math.min(1, e.x / e.width)), y: Math.max(0, Math.min(1, e.y / e.height)), click, reduced, slide });
            };
            items.push(ui.surface({
                key: "artifact-picker", pin: FULL, cursor: "crosshair", label: t("notes"),
                onPointerMove: e => point(e, false),
                onPointerDown: e => { if (e.button === "left") point(e, true); },
                onKeyDown: e => { if (e.key === "Escape") dismiss(); },
            }));
        } else if (editing || state.kind === "hover") {
            items.push(ui.box({ key: "comment-dismiss", pin: FULL, onPress: dismiss }));
        }
        const pins = notes.Get().filter(item => item.owner === key && item.slide === slide && !item.closed && item.x != null && item.y != null);
        pins.forEach((note, i) => {
            if (editing && state.note.id === note.id) return;
            items.push(ui.frame({
                key: "comment-pin:" + note.id, role: "button", label: t("notes") + " " + (i + 1),
                pin: position(note, width, height).marker, w: 23, h: 23, radius: 12, center: true,
                fill: "text-interactive", border: "bg-base", borderWidth: 2, shadow: "raised",
                onHover: e => hover(note, e), onPress: dismiss,
            }, [ui.text(String(i + 1), { size: 11, weight: "medium", color: "bg-base" })]));
        });
        if (editing || state.kind === "hover") items.push(card(state.note, width, height, editing));
        return items;
    }

    return { overlays, dismiss, active: () => state.kind === "picking" || state.kind === "editing", toggle: () => change({ kind: "toggle" }) };
};
