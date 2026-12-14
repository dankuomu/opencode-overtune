const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const ACCENT = "accent";
const COLORS = ["status-info", "status-success", "status-warning", "status-danger", "avatar-purple", "avatar-cyan", "avatar-pink", "avatar-orange"];
const TOKEN_COLORS = {
    input: "status-info",
    output: "status-success",
    reasoning: "avatar-purple",
    cacheRead: "text-weak",
    cacheWrite: "status-warning",
};
const CARD = { fill: "surface-1", radius: 12, pad: 12, gap: 8, border: "border-weak", borderWidth: 1 };

function num(value) {
    return Number(value) || 0;
}

function money(value) {
    const n = num(value);
    if (n === 0) {
        return "$0.00";
    }
    if (n >= 100) {
        return "$" + n.toFixed(0);
    }
    if (n >= 1) {
        return "$" + n.toFixed(2);
    }
    return "$" + n.toFixed(3);
}

function compact(value) {
    const n = num(value);
    if (n >= 1e9) {
        return (n / 1e9).toFixed(1) + "B";
    }
    if (n >= 1e6) {
        return (n / 1e6).toFixed(1) + "M";
    }
    if (n >= 1e3) {
        return (n / 1e3).toFixed(1) + "k";
    }
    return String(Math.round(n));
}

function shortDate(date) {
    const parts = String(date || "").split("-");
    if (parts.length !== 3) {
        return String(date || "");
    }
    return parts[2] + "." + parts[1];
}

function clock(ms) {
    if (!ms) {
        return "";
    }
    const d = new Date(ms);
    return d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
}

function pct(part, total) {
    if (!total) {
        return 0;
    }
    return Math.round((part / total) * 1000) / 10;
}

function sectionTitle(text, note) {
    return ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
        ui.text(text.toUpperCase(), { size: 10, weight: "medium", color: "text-weak" }),
        note ? ui.text(note, { size: 10, color: "text-weaker", noWrap: true }) : null,
    ]);
}

function dot(color, size) {
    return ui.box({ w: size || 8, h: size || 8, radius: (size || 8) / 2, fill: color });
}

function stacked(parts, total, height) {
    const visible = parts.filter((p) => p.value > 0);
    if (total <= 0 || visible.length === 0) {
        return ui.box({ w: "full", h: height, radius: height / 2, fill: "surface-3" });
    }
    return ui.row({ w: "full", h: height, radius: height / 2, gap: 1, clip: true }, visible.map((p) =>
        ui.box({ w: Math.max(pct(p.value, total), 0.6) + "%", h: height, fill: p.color }),
    ));
}

function miniRow(label, value, sub) {
    return ui.row({ w: "full", justify: "between", align: "end", gap: 4 }, [
        ui.text(label, { size: 9, color: "text-weaker", truncate: true, grow: 1 }),
        ui.row({ align: "center", gap: 2, shrink: true }, [
            ui.text(value, { size: 10, tabular: true, noWrap: true }),
            sub ? ui.text(sub, { size: 9, color: "text-weaker", tabular: true, noWrap: true }) : null,
        ]),
    ]);
}

function kpiCard(title, day, selected, onSelect) {
    const tokens = (day && day.tokens) || {};
    return ui.col({
        ...CARD,
        grow: 1,
        pad: 10,
        gap: 2,
        border: selected ? ACCENT : "border-weak",
        borderWidth: selected ? 1.5 : 1,
        cursor: "pointer",
        hover: "surface-hover",
        onPress: onSelect,
    }, [
        ui.row({ w: "full", gap: 4, align: "center" }, [
            ui.box({ w: 3, h: 8, radius: 2, fill: selected ? ACCENT : "surface-3" }),
            ui.text(title.toUpperCase(), { size: 9, color: selected ? "text-base" : "text-weak", truncate: true }),
        ]),
        ui.metric({ value: num(tokens.total), text: compact(tokens.total), size: 17, weight: "semibold", tabular: true }),
        ui.col({ w: "full", gap: 2, mt: 3 }, [
            miniRow("API", money(day && day.cost)),
            miniRow("Хит кеша", compact(tokens.cacheRead)),
            miniRow("Активность", String((day && day.messages) || 0), "·" + ((day && day.sessions) || 0) + "с."),
        ]),
    ]);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Theme = ctx.GetService("Theme");
    const Images = ctx.GetService("Images");

    const changed = ctx.CreateSignal();

    let data = null;
    let error = "";
    let loading = false;
    let loadedAt = 0;
    let range = 7;
    let period = "today";
    let metric = "tokens";
    let groupIndex = 0;
    const charts = {};
    const hoverText = {};
    const benchPages = { value: 0, fast: 0, top: 0, free: 0 };

    function paint(key) {
        const chart = charts[key];
        const radius = chart.donut ? 47 : 58;
        const point = (angle) => (60 + radius * Math.sin(angle)) + " " + (60 - radius * Math.cos(angle));
        const shapes = chart.segments.map((seg, i) => {
            const color = Theme.Resolve(seg.row.color).slice(0, 7);
            const style = chart.donut ? `fill="none" stroke="${color}" stroke-width="22"` : `fill="${color}"`;
            const opacity = chart.hovered < 0 || chart.hovered === i ? 1 : 0.55;
            if (chart.segments.length === 1) {
                return `<circle cx="60" cy="60" r="${radius}" ${style}/>`;
            }
            const large = seg.end - seg.start > Math.PI ? 1 : 0;
            const arc = `M${point(seg.start)} A${radius} ${radius} 0 ${large} 1 ${point(seg.end)}`;
            return `<path d="${arc}${chart.donut ? "" : " L60 60 Z"}" ${style} opacity="${opacity}"/>`;
        });
        const image = Images.FromSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 120 120">${shapes.join("")}</svg>`);
        if (image != null) {
            if (chart.surface != null) Images.Release(chart.surface);
            chart.surface = image;
        }
    }

    function buildPie(key, rows, donut) {
        const previous = charts[key];
        if (previous && previous.surface != null) Images.Release(previous.surface);
        hoverText[key] = "";
        if (!rows.length) {
            charts[key] = null;
            return;
        }
        const total = rows.reduce((sum, row) => sum + row.value, 0);
        let cursor = 0;
        const segments = rows.map((row) => {
            const span = (row.value / total) * Math.PI * 2;
            const gap = rows.length > 1 ? Math.min(0.016, span * 0.15) : 0;
            const start = cursor + gap;
            cursor += span;
            return { row, start, end: cursor - gap };
        });
        charts[key] = { segments, total, donut, hovered: -1 };
        paint(key);
    }

    Theme.Changed.Connect(() => {
        for (const key of ["models", "projects"]) {
            if (charts[key]) paint(key);
        }
        changed.Fire();
    });

    function pieHover(key) {
        return (event) => {
            const chart = charts[key];
            if (!chart) return;
            const dx = (num(event.nx) - 0.5) * 120;
            const dy = (num(event.ny) - 0.5) * 120;
            const radius = Math.hypot(dx, dy);
            const angle = (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2);
            const index = radius > 58 || (chart.donut && radius < 36)
                ? -1 : chart.segments.findIndex((s) => angle >= s.start && angle < s.end);
            if (index === chart.hovered) return;
            chart.hovered = index;
            paint(key);
            const row = index >= 0 ? chart.segments[index].row : null;
            hoverText[key] = row ? row.name + " · " + chartValue(row) + " · " + pct(row.value, chart.total) + "%" : "";
            changed.Fire();
        };
    }

    async function refresh() {
        if (loading) {
            return;
        }
        loading = true;
        changed.Fire();
        try {
            const res = await Server.RpcAsync("opencode-daily", "summary", { refresh: true });
            if (res.ok && res.json && res.json.output) {
                data = res.json.output;
                error = "";
                loadedAt = Date.now();
                buildPeriodPies();
            } else {
                error = res.error || "HTTP " + res.status;
            }
        } catch (err) {
            error = String((err && err.message) || err);
        }
        loading = false;
        changed.Fire();
    }

    function periodDay() {
        if (!data) {
            return null;
        }
        return period === "yesterday" ? data.yesterday : period === "month" ? data.month : data.today;
    }

    function quotaColor(left) {
        return left <= 10 ? "status-danger" : ACCENT;
    }

    function quotaSource(provider, model) {
        if (provider === "openai") return "codex";
        if (provider === "antigravity" || (provider === "google" && model.startsWith("antigravity-"))) return "antigravity";
        if (provider === "anthropic") return "claude";
        return null;
    }

    function modelWindows(groups, model) {
        const name = model.toLowerCase().replace(/^antigravity-/, "");
        const group = groups.find(g => !g.name || name === g.name.toLowerCase())
            || groups.filter(g => name.startsWith(g.name.toLowerCase().replace(/\s+/g, "-") + "-"))
                .sort((a, b) => b.name.length - a.name.length)[0];
        if (!group) return [];
        return [300, 10080].map(minutes => group.windows.find(w => w.minutes === minutes && w.reset > Date.now()))
            .filter(Boolean);
    }

    const show_quota_rings = ctx.GetService("Store").Value("showQuotaRings", true);
    const quotasChanged = ctx.CreateSignal();
    let quotaState = { kind: "idle" };

    async function readQuotas(server, source) {
        const request = { kind: "loading", server, source };
        quotaState = request;
        let groups = [];
        try {
            const res = await Server.RpcAsync("opencode-daily", "quotas", { source }, { server });
            if (res.ok && res.json && res.json.output) groups = res.json.output.groups || [];
        } catch (err) {
            console.warn("Не удалось обновить лимиты: " + String(err));
        }
        if (quotaState !== request) return;
        const timer = task.delay(60, () => {
            quotaState = { kind: "idle" };
            quotasChanged.Fire();
        });
        quotaState = { kind: "ready", server, source, groups, timer };
        quotasChanged.Fire();
    }

    function renderQuotas(view, props) {
        if (!show_quota_rings.Get()) {
            if (quotaState.kind === "ready") task.cancel(quotaState.timer);
            quotaState = { kind: "idle" };
            return null;
        }
        quotasChanged.Version();
        const { server, provider, model, width } = props;
        const source = model && quotaSource(provider, model);
        if (!server || !source) return null;
        if (quotaState.server !== server || quotaState.source !== source) {
            if (quotaState.kind === "ready") task.cancel(quotaState.timer);
            void readQuotas(server, source);
        }
        if (quotaState.kind !== "ready") return null;
        const windows = modelWindows(quotaState.groups, model);
        const weekly = windows.length === 1 && windows[0].minutes === 10080;
        if (!windows.length || (!weekly && width < 112)) return null;
        const items = [];
        for (const w of windows) {
            items.push(ui.progressCircle({ size: 16, strokeWidth: 2, percentage: quotaUsed(w),
                progress: quotaColor(w.left), track: "surface-4" }));
            if (!weekly) items.push(ui.text(w.minutes === 300 ? "5h" : "7d", { size: 11, color: "text-weak" }));
        }
        const trigger = ui.row({ key: "quota-rings", h: 26, px: 6, gap: 5, align: "center", radius: 6,
            hover: "surface-hover", role: "button", label: model + " · Click to view all limits",
            onPress: view.Handler(() => {
                Layout.OpenPanel("summary", { pane: "side" });
                void refresh();
            }),
        }, items);
        return ui.tooltip({ key: "limits", side: "top" }, [trigger,
            ui.col({ w: 256, gap: 9 }, [
                ui.text(model, { size: 13, weight: "semibold", fadeOut: true }),
                ...windows.map(w => quotaMeter(w, true)),
                ui.text("Click to view all limits", { size: 11, color: "text-weak" }),
            ]),
        ]);
    }

    ctx.AddSlot({ id: "limits", at: "composer.toolbar", render: renderQuotas });
    function quotaUsed(window) {
        return Math.round((100 - window.left) * 10) / 10;
    }

    function quotaMeter(window, compact = false) {
        const amount = quotaUsed(window);
        const minutes = Math.max(0, Math.ceil((window.reset - Date.now()) / 60000));
        const hours = Math.floor(minutes / 60);
        const time = hours >= 24
            ? Math.floor(hours / 24) + " д " + (hours % 24) + " ч"
            : (hours ? hours + " ч " : "") + (minutes % 60) + " мин";
        const title = window.minutes === 10080 ? "Неделя" : window.minutes === 300 ? "5 часов" : window.minutes + " мин";
        return ui.col({ grow: 1, gap: 4 }, [
            ui.row({ w: "full", justify: "between", align: "center" }, [
                ui.text(title, { size: 11, color: "text-weak" }),
                ui.text(minutes ? (compact ? "Использовано " + amount : "Осталось " + window.left) + "%" : "—", { size: 12, weight: "semibold", tabular: true, noWrap: true }),
            ]),
            ui.row({ w: "full", h: 6, radius: 3, fill: "surface-3", clip: true }, [
                minutes && amount > 0 ? ui.box({ w: amount + "%", h: 6, fill: compact ? quotaColor(window.left) : ACCENT }) : null,
            ]),
            ui.text(minutes ? "Сброс через " + time : "Обновите сводку", { size: 10, color: "text-weak" }),
        ]);
    }

    function subscription(name, source) {
        const groups = (source && source.groups) || [];
        if (!groups.length) {
            return ui.row({ ...CARD, pad: 9, w: "full", justify: "between", align: "center" }, [
                ui.text(name, { size: 12, color: "text-weak" }),
                ui.text((source && source.status) || "Не подключено", { size: 11, color: "text-weaker" }),
            ]);
        }
        const group = groups[groupIndex % groups.length];
        return ui.col({ ...CARD, w: "full" }, [
            ui.row({ w: "full", justify: "between", align: "center" }, [
                ui.text(name, { size: 13, weight: "semibold" }),
                groups.length > 1
                    ? ui.button({ text: group.name + " ›", size: "small", variant: "ghost", onPress: () => {
                          groupIndex = (groupIndex + 1) % groups.length;
                          changed.Fire();
                      } })
                    : ui.text(group.name || clock(source.at), { size: 10, color: "text-weak" }),
            ]),
            ui.row({ w: "full", gap: 16 }, group.windows.map(w => quotaMeter(w))),
        ]);
    }

    function chartValue(row) {
        return metric === "cost" ? money(row.value) : compact(row.value);
    }

    function setMetric(next) {
        if (metric === next) return;
        metric = next;
        buildPeriodPies();
        changed.Fire();
    }

    function periodRows() {
        const d = periodDay();
        if (!d) {
            return { models: [], projects: [] };
        }
        const models = ((metric === "cost" ? d.models : d.tokenModels) || []).map((m, i) => ({
            name: m.name || m.id,
            sub: m.provider || "",
            value: m[metric],
            color: COLORS[i % COLORS.length],
        }));
        const projects = ((metric === "cost" ? d.projects : d.tokenProjects) || []).map((p, i) => ({
            name: p.name,
            sub: p.sessions ? p.sessions + " сес." : "",
            value: p[metric],
            color: COLORS[i % COLORS.length],
        }));
        return { models, projects };
    }

    function buildPeriodPies() {
        const rows = periodRows();
        buildPie("models", rows.models, true);
        buildPie("projects", rows.projects, false);
    }

    function setBenchPage(key, delta) {
        const next = (benchPages[key] || 0) + delta;
        if (next < 0) {
            return;
        }
        benchPages[key] = next;
        changed.Fire();
    }

    function setPeriod(key) {
        if (period === key) {
            return;
        }
        period = key;
        buildPeriodPies();
        changed.Fire();
    }

    function setRange(next) {
        if (next === range) {
            return;
        }
        range = next;
        changed.Fire();
    }

    function openPanel() {
        Layout.TogglePanel("summary");
        void refresh();
    }

    ctx.AddCommand({
        id: "open",
        title: "Daily Usage · Сводка за день",
        description: "Деньги, токены, кеш и модели OpenRouter за сегодня и вчера",
        keywords: "daily usage cost tokens cache openrouter деньги токены кеш тренд",
        group: "Сводка",
        bind: "mod+shift+d",
        slash: { name: "daily" },
        run: openPanel,
    });

    function legendRow(row, total, meta) {
        const share = pct(num(row.value), total);
        return ui.row({ w: "full", justify: "between", align: "center", gap: 8, py: 3 }, [
            ui.row({ align: "center", gap: 7, grow: 1 }, [
                dot(row.color),
                ui.col({ gap: 1, grow: 1 }, [
                    ui.text(row.name, { size: 11, truncate: true }),
                    row.sub ? ui.text(row.sub, { size: 9, color: "text-weaker", truncate: true }) : null,
                ]),
            ]),
            ui.col({ align: "end", gap: 1 }, [
                ui.text(meta(row), { size: 11, tabular: true, noWrap: true }),
                ui.text(share + "%", { size: 9, color: "text-weaker", tabular: true, noWrap: true }),
            ]),
        ]);
    }

    function chartBlock(title, note, rows, emptyText, meta, donut, key) {
        const total = rows.reduce((sum, r) => sum + num(r.value), 0);
        const surface = charts[key] && charts[key].surface;
        const caption = hoverText[key] || (donut ? "наведите на сегмент" : "");
        return ui.col({ ...CARD, gap: 8, grow: 1 }, [
            sectionTitle(title, note),
            rows.length === 0
                ? ui.text(emptyText, { size: 11, color: "text-weaker" })
                : ui.box({ w: 120, h: 120, align: "center", justify: "center" }, [
                      surface
                          ? ui.surface({ image: surface, w: 120, h: 120, onPointerMove: pieHover(key) })
                          : ui.box({ w: 120, h: 120, radius: 60, fill: "surface-3" }),
                  ]),
            ui.text(caption, { size: 9, color: "text-weaker", truncate: true, noWrap: true }),
            ...rows.map((r) => legendRow(r, total, meta)),
        ]);
    }

    function tokenBlock(tokens) {
        const total =
            num(tokens.input) + num(tokens.output) + num(tokens.reasoning) + num(tokens.cacheRead) + num(tokens.cacheWrite);
        const parts = [
            { label: "вход", value: num(tokens.input), color: TOKEN_COLORS.input },
            { label: "выход", value: num(tokens.output), color: TOKEN_COLORS.output },
            { label: "рассужд.", value: num(tokens.reasoning), color: TOKEN_COLORS.reasoning },
            { label: "кеш чтение", value: num(tokens.cacheRead), color: TOKEN_COLORS.cacheRead },
            { label: "кеш запись", value: num(tokens.cacheWrite), color: TOKEN_COLORS.cacheWrite },
        ];
        return ui.col({ ...CARD, gap: 7 }, [
            sectionTitle("Состав токенов", compact(total) + " с кешем"),
            stacked(parts, total, 10),
            ui.row({ w: "full", gap: 12, wrap: true }, parts.map((p) =>
                p.value > 0
                    ? ui.row({ align: "center", gap: 5 }, [
                          dot(p.color),
                          ui.text(p.label, { size: 10, color: "text-weak", noWrap: true }),
                          ui.text(compact(p.value), { size: 10, color: "text-base", tabular: true, noWrap: true }),
                      ])
                    : null,
            )),
        ]);
    }

    function cacheBlock(cache) {
        const read = num(cache.cacheRead);
        const write = num(cache.cacheWrite);
        const total = read + write;
        const share = pct(read, total);
        return ui.col({ ...CARD, gap: 7 }, [
            ui.row({ w: "full", justify: "between", align: "end" }, [
                ui.text("ПОПАДАНИЕ В КЕШ", { size: 10, weight: "medium", color: "text-weak" }),
                ui.text(share + "%", { size: 13, weight: "semibold", tabular: true }),
            ]),
            stacked(
                [
                    { label: "чтение", value: read, color: ACCENT },
                    { label: "запись", value: write, color: TOKEN_COLORS.cacheWrite },
                ],
                total,
                10,
            ),
            miniRow("чтение из кеша", compact(read), share + "% кеша"),
            miniRow("запись в кеш", compact(write), pct(write, total) + "% кеша"),
        ]);
    }

    function trendBlock(trend) {
        const days = (trend || []).slice(-range);
        const max = Math.max(...days.map((d) => num(d.cost)), 0.0001);
        const total = days.reduce((sum, d) => sum + num(d.cost), 0);
        return ui.col({ ...CARD, gap: 8 }, [
            ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
                ui.row({ align: "center", gap: 8 }, [
                    ui.text("ТРЕНД РАСХОДОВ", { size: 10, weight: "medium", color: "text-weak" }),
                    ui.text(money(total), { size: 10, color: "text-weaker", tabular: true }),
                ]),
                ui.row({ align: "center", gap: 4 }, [
                    ui.button({ text: "7д", size: "small", variant: range === 7 ? "neutral" : "ghost", onPress: () => setRange(7) }),
                    ui.button({ text: "30д", size: "small", variant: range === 30 ? "neutral" : "ghost", onPress: () => setRange(30) }),
                ]),
            ]),
            ui.row({ w: "full", h: 60, gap: 3, align: "end" }, days.map((d) => {
                const value = num(d.cost);
                const height = Math.max(value > 0 ? 2 : 1, Math.round((value / max) * 60));
                const isToday = d.date === (data && data.today ? data.today.date : "");
                return ui.col({ grow: 1, h: 60, justify: "end" }, [
                    ui.box({
                        w: "full",
                        h: height,
                        radius: 2,
                        fill: isToday ? ACCENT : "text-weaker",
                        opacity: isToday ? 1 : value > 0 ? 0.5 : 0.25,
                    }),
                ]);
            })),
            ui.row({ w: "full", justify: "between" }, [
                ui.text(shortDate(days[0] && days[0].date), { size: 9, color: "text-weaker", tabular: true }),
                ui.text(shortDate(days[days.length - 1] && days[days.length - 1].date), {
                    size: 9,
                    color: "text-weaker",
                    tabular: true,
                }),
            ]),
        ]);
    }

    function stripProvider(name) {
        return String(name || "")
            .replace(/^[^:]+:\s*/, "")
            .replace(/\s*\(free\)\s*$/i, "");
    }

    function benchCol(title, rows, valueOf, key) {
        const size = 5;
        const pages = Math.max(1, Math.ceil(rows.length / size));
        const page = Math.min(benchPages[key] || 0, pages - 1);
        const slice = rows.slice(page * size, page * size + size);
        return ui.col({ gap: 4, grow: 1 }, [
            ui.text(title.toUpperCase(), { size: 9, color: "text-weak", noWrap: true }),
            ...slice.map((r) =>
                ui.row({ w: "full", justify: "between", align: "center", gap: 6 }, [
                    ui.text(stripProvider(r.name || r.id), { size: 10, truncate: true, grow: 1 }),
                    ui.text(valueOf(r), { size: 10, color: "text-weak", tabular: true, noWrap: true }),
                ]),
            ),
            pages > 1
                ? ui.row({ w: "full", justify: "between", align: "center", gap: 4, mt: 2 }, [
                      ui.button({
                          text: "‹",
                          size: "small",
                          variant: "ghost",
                          disabled: page === 0,
                          onPress: () => setBenchPage(key, -1),
                      }),
                      ui.text(page + 1 + " / " + pages, { size: 9, color: "text-weaker", tabular: true }),
                      ui.button({
                          text: "›",
                          size: "small",
                          variant: "ghost",
                          disabled: page >= pages - 1,
                          onPress: () => setBenchPage(key, 1),
                      }),
                  ])
                : null,
        ]);
    }

    function price(v) {
        const n = num(v);
        if (n === 0) {
            return "0";
        }
        return n >= 10 ? "$" + n.toFixed(0) : n >= 1 ? "$" + n.toFixed(2) : "$" + n.toFixed(3);
    }

    function modelPrice(r) {
        return price(r.pin) + " | " + price(r.pout) + " | " + (r.q == null ? "—" : r.q);
    }

    function openrouterBlock(openrouter) {
        if (!openrouter) {
            return null;
        }
        const bench = openrouter.bench;
        const free = bench ? bench.free || [] : openrouter.free || [];
        const cols = [];
        if (bench) {
            cols.push(benchCol("Лучший баланс", bench.value || [], (r) => modelPrice(r), "value"));
            cols.push(benchCol("Быстрые · дешёвые", bench.fast || [], (r) => modelPrice(r), "fast"));
            cols.push(benchCol("Наилучшие по AA", bench.top || [], (r) => modelPrice(r), "top"));
            cols.push(benchCol("Бесплатные", free, (r) => modelPrice(r), "free"));
        } else if (free.length > 0) {
            cols.push(benchCol("Бесплатные модели", free, (r) => modelPrice(r), "free"));
        }
        if (cols.length === 0) {
            return null;
        }
        return ui.col({ ...CARD, gap: 10 }, [
            sectionTitle("OpenRouter", bench ? bench.count + " моделей" : ""),
            ui.row({ w: "full", gap: 14, align: "start" }, [cols[0], cols[1] || null]),
            cols.length > 2 ? ui.row({ w: "full", gap: 14, align: "start" }, cols.slice(2)) : null,
            ui.text("$ за 1M: вход | выход | AA.", { size: 9, color: "text-weaker" }),
        ]);
    }

    ctx.AddPanel({
        id: "summary",
        title: "Daily Usage",
        description: "Деньги, токены и модели",
        width: 400,
        render: (view, props) =>
            view.Memo("summary", changed.Version() + "|" + props.width, () => {
                const body = [];
                if (error) {
                    body.push(ui.text("Не удалось получить сводку: " + error, { size: 11, color: "status-danger" }));
                }
                if (data) {
                    body.push(
                        ui.row({ w: "full", gap: 8, align: "stretch" }, [
                            kpiCard("Сегодня · " + shortDate(data.today && data.today.date), data.today, period === "today", () => setPeriod("today")),
                            kpiCard("Вчера · " + shortDate(data.yesterday && data.yesterday.date), data.yesterday, period === "yesterday", () => setPeriod("yesterday")),
                            kpiCard("Месяц · с " + shortDate(data.month && data.month.date), data.month, period === "month", () => setPeriod("month")),
                        ]),
                    );
                    const day = periodDay();
                    const tokens = day.tokens || {};
                    const subs = data.subscriptions || {};
                    body.push(ui.col({ w: "full", gap: 8 }, [
                        sectionTitle("Лимиты подписок", "Шкала — расход"),
                        subscription("Codex", subs.codex),
                        subscription("Claude Code", subs.claude),
                        subscription("Antigravity", subs.antigravity),
                    ]));
                    body.push(ui.row({ w: "full", align: "center", gap: 6 }, [
                        ui.button({ text: "Токены", size: "small", variant: metric === "tokens" ? "neutral" : "ghost", onPress: () => setMetric("tokens") }),
                        ui.button({ text: "Расходы API", size: "small", variant: metric === "cost" ? "neutral" : "ghost", onPress: () => setMetric("cost") }),
                        ui.text(metric === "cost" ? money(day.cost) : compact(tokens.total), { size: 12, weight: "semibold", tabular: true }),
                    ]));
                    const pr = periodRows();
                    body.push(ui.row({ w: "full", gap: 8, align: "stretch" }, [
                        chartBlock("По моделям", pr.models.length + " мод.", pr.models, "Пусто", chartValue, true, "models"),
                        chartBlock("По проектам", pr.projects.length + " пр.", pr.projects, "Пусто", chartValue, false, "projects"),
                    ]));
                    body.push(tokenBlock(tokens));
                    body.push(cacheBlock(tokens));
                    body.push(trendBlock(data.trend));
                    const or = openrouterBlock(data.openrouter);
                    if (or) {
                        body.push(or);
                    }
                } else if (!error) {
                    body.push(ui.text(loading ? "Считаю…" : "Данных пока нет", { size: 11, color: "text-weaker" }));
                }
                return ui.col({ w: "full", h: "full", pad: 14, gap: 16, fill: "bg-base", scrollY: true }, [
                    ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
                        ui.col({ gap: 1 }, [
                            ui.text("Сводка за день", { size: 14, weight: "semibold" }),
                            ui.text(loadedAt ? "обновлено " + clock(loadedAt) : "не загружено", {
                                size: 10,
                                color: "text-weaker",
                            }),
                        ]),
                        ui.button({
                            text: loading ? "Обновляю…" : "Обновить",
                            size: "small",
                            variant: "ghost",
                            disabled: loading,
                            onPress: () => refresh(),
                        }),
                    ]),
                    ...body,
                ]);
            }),
    });

    task.spawn(refresh);
});
