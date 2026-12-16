const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const history = require("./history");
const calendar = require("./calendar");

const CARD = { w: "full", pad: 10, gap: 6, radius: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 };
const ROW = { w: "full", gap: 6, align: "center" };
const MUTED = { size: 11, color: "text-weak" };
const PAGE = 15;

module.exports = plugin.defineWindow(ctx => {
    const { Server, Servers, Layout, I18n } = ctx.services;
    const changed = ctx.CreateSignal();
    const progress_changed = ctx.CreateSignal();
    const t = (ru, en) => I18n.Locale().id === "ru" ? ru : en;
    const title = () => t("Статистика", "Daily Usage");
    const description = t("Лимиты подписок, токены и расходы API", "Subscription limits, tokens and API costs");
    const number = value => I18n.Number(value);
    function compact(value) {
        if (value < 1000) return number(value);
        const unit = value >= 1e9 ? 1e9 : value >= 1e6 ? 1e6 : 1000;
        const suffix = unit === 1e9 ? t(" млрд", "B") : unit === 1e6 ? t(" млн", "M") : t(" тыс.", "K");
        return I18n.Number(value / unit, { maxFraction: value < unit * 10 ? 2 : 1 }) + suffix;
    }
    const money = value => I18n.Number(value, { style: "currency", currency: "USD", localePattern: true });
    const limits = require("./limits")(ctx);
    let state = { kind: "idle" };
    let project = "";
    let period = "today";
    let selected = Date.now();
    let picker = { kind: "closed" };
    let mode = "models";
    let detail = { kind: "closed" };
    let count = PAGE;

    function reset_rows() {
        detail = { kind: "closed" };
        count = PAGE;
        changed.Fire();
    }

    function close() {
        const report = state.report;
        const server = state.server;
        state = { kind: "idle" };
        if (report) {
            const cached = { kind: "cached", server, report };
            state = cached;
            task.delay(120, () => {
                if (state === cached) state = { kind: "idle" };
            });
        }
        picker = { kind: "closed" };
        detail = { kind: "closed" };
    }

    async function refresh() {
        const server = Servers.Current();
        if (state.server === server && state.kind === "loading") return;
        if (state.server !== server) {
            project = "";
            picker = { kind: "closed" };
            state = { kind: "idle" };
        }
        const previous = state.report;
        const request = { kind: "loading", server, report: previous, progress: "" };
        state = request;
        changed.Fire();
        if (!server || !Server.IsLive()) {
            state = { kind: "offline", server, report: previous };
            changed.Fire();
            return;
        }
        const current = () => state === request && Servers.Current() === server;
        try {
            const report = await history.collect(Server, server, current, previous?.sessions, (done, total) => {
                request.progress = " " + number(done) + "/" + number(total);
                progress_changed.Fire();
            });
            if (!current()) return;
            state = { kind: "ready", server, report, at: Date.now() };
        } catch (error) {
            if (!current()) return;
            console.warn("Не удалось собрать статистику: " + String(error));
            state = { kind: "error", server, report: previous };
        }
        reset_rows();
    }

    function project_picker(sessions) {
        const projects = new Map();
        for (const session of sessions.values()) {
            const id = history.project_id(session);
            if (!projects.has(id)) projects.set(id, session.directory || id);
        }
        const options = [{ value: "", label: t("Все проекты", "All projects") }];
        const names = new Set();
        for (const [value, dir] of projects) {
            const name = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
            options.push({ value, label: names.has(name) ? dir : name });
            names.add(name);
        }
        if (!projects.has(project)) project = "";
        return ui.select({ key: "daily-project", label: t("Проект", "Project"), value: project, options,
            onChange: event => { project = event.value; reset_rows(); } });
    }

    function periods(totals, width) {
        const options = [
            ["today", t("Сегодня", "Today")], ["yesterday", t("Вчера", "Yesterday")],
            ["month", t("Месяц", "Month")], ["all", t("Всё время", "All time")],
        ];
        const cards = options.map(([key, label]) => {
            const value = totals[key];
            return ui.col({ ...CARD, key: "period-" + key, w: 0, grow: 1, minW: 0, pad: 8, gap: 3,
                border: key === period ? "accent" : "border-weak", role: "button", label,
                hover: "surface-hover", onPress: () => { period = key; picker = { kind: "closed" }; reset_rows(); },
            }, [
                ui.text(label, MUTED),
                ui.text(compact(value.tokens), { size: 15, weight: "semibold", tabular: true, help: number(value.tokens) }),
                ui.text(money(value.cost), { ...MUTED, tabular: true }),
            ]);
        });
        return width < 410 ? ui.col({ w: "full", gap: 6 }, [
            ui.row(ROW, cards.slice(0, 2)), ui.row(ROW, cards.slice(2)),
        ]) : ui.row(ROW, cards);
    }

    function date_controls(now) {
        const d = new Date(now);
        const date = period === "date" ? selected : period === "yesterday"
            ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12).getTime() : now;
        const label = period === "all" ? t("Вся история", "Full history") : period === "month"
            ? I18n.Date(new Date(d.getFullYear(), d.getMonth(), 1, 12).getTime(), "monthDay") + " – " + I18n.Date(now, "monthDay")
            : I18n.Date(date, "monthDayYear");
        const move = month => { picker = { kind: "open", month }; changed.Fire(); };
        return ui.col({ w: "full", gap: 4 }, [
            ui.row({ ...ROW, justify: "between" }, [
                ui.text(label, MUTED),
                ui.button({ key: "daily-calendar", text: t("Выбрать день", "Select day"), size: "small", variant: "ghost",
                    onPress: () => {
                        if (picker.kind === "closed") return move(new Date(date));
                        picker = { kind: "closed" };
                        changed.Fire();
                    } }),
            ]),
            picker.kind === "open" ? calendar(I18n, picker.month, history.day_key(date), move, value => {
                selected = value;
                period = "date";
                picker = { kind: "closed" };
                reset_rows();
            }) : null,
        ]);
    }

    function column(width, text, props) {
        return ui.row({ w: width, justify: "end", shrink: false }, [ui.text(text, props)]);
    }

    function figures(row) {
        return [
            column(76, compact(row.tokens), { size: 12, tabular: true, help: number(row.tokens) }),
            column(68, row.cost ? money(row.cost) : "—", { ...MUTED, tabular: true }),
        ];
    }

    function breakdown(rows) {
        const groups = history.breakdown(rows, mode === "sessions");
        const result = [ui.row(ROW, [
            ...[["models", t("По моделям", "By model")], ["sessions", t("По сессиям", "By session")]].map(([key, label]) =>
                ui.button({ key: "daily-" + key, text: label, size: "small", variant: mode === key ? "neutral" : "ghost",
                    onPress: () => { mode = key; reset_rows(); } })),
        ]), ui.row(ROW, [
            ui.text(mode === "models" ? t("Провайдер и модель", "Provider and model") : t("Сессия", "Session"), { ...MUTED, grow: 1 }),
            column(76, t("Токены", "Tokens"), MUTED),
            column(68, "API ≈", MUTED),
        ])];
        for (const [index, group] of groups.slice(0, count).entries()) {
            const open = detail.kind === "open" && detail.key === group.key;
            result.push(ui.row({ ...ROW, key: "daily-row-" + index, py: 7, radius: 6, hover: "surface-hover",
                role: "button", label: group.label, onPress: () => {
                    detail = open ? { kind: "closed" } : { kind: "open", key: group.key, count: PAGE };
                    changed.Fire();
                },
            }, [
                ui.icon(open ? "chevron-down" : "chevron-right", { size: 13, color: "icon-weak" }),
                ui.text(group.label, { grow: 1, minW: 0, truncate: true, help: group.label, size: 12 }),
                ...figures(group),
            ]));
            if (!open) continue;
            const children = Array.from(group.children.values()).sort((a, b) => b.tokens - a.tokens);
            for (const child of children.slice(0, detail.count)) {
                result.push(ui.row({ ...ROW, pl: 20 }, [
                    ui.text(child.label, { ...MUTED, grow: 1, minW: 0, truncate: true, help: child.label }),
                    ...figures(child),
                ]));
            }
            if (children.length > detail.count) result.push(more(() => { detail.count += PAGE; }));
        }
        if (groups.length > count) result.push(more(() => { count += PAGE; }));
        return ui.col({ w: "full", gap: 6 }, result);
    }

    function more(action) {
        return ui.button({ text: t("Показать ещё", "Show more"), size: "small", variant: "ghost",
            onPress: () => { action(); changed.Fire(); } });
    }

    function summary(report, width) {
        const now = Date.now();
        const selector = project_picker(report.sessions);
        const { totals, rows } = history.aggregate(report.sessions, project, period, history.day_key(selected), now);
        const value = totals[period];
        return ui.col({ w: "full", gap: 10 }, [
            ui.row({ ...ROW, justify: "between", wrap: true }, [ui.text(t("Сводка", "Summary"), { weight: "semibold" }), selector]),
            report.missing ? ui.text(t("Не загружены сессии: ", "Sessions not loaded: ") + number(report.missing), { ...MUTED, color: "status-warning" }) : null,
            periods(totals, width),
            date_controls(now),
            rows.length ? ui.col(CARD, [
                ui.row({ ...ROW, justify: "between", wrap: true }, [
                    ui.text(number(value.tokens) + t(" токенов", " tokens"), { size: 14, weight: "semibold" }),
                    ui.text(money(value.cost), { size: 14, weight: "semibold" }),
                ]),
                ui.row({ ...ROW, justify: "between", wrap: true }, [
                    ui.text(t("Сессии: ", "Sessions: ") + number(value.sessions), MUTED),
                    ui.text(t("Оценка расходов API", "Estimated API costs"), MUTED),
                ]),
            ]) : ui.text(t("За этот период нет активности", "No activity for this period"), MUTED),
            rows.length ? breakdown(rows) : null,
        ]);
    }

    function render(view, props) {
        const server = Servers.Current();
        if (props.active && (state.kind === "idle" || state.kind === "cached" || state.server !== server)) void refresh();
        const loading = state.kind === "loading";
        const report = state.server === server ? state.report : null;
        progress_changed.Version();
        const status = loading ? t("Считаю…", "Calculating…") + state.progress :
            state.kind === "offline" ? t("Нет подключения к серверу", "Server offline") :
            state.kind === "error" ? t("Не удалось загрузить историю", "Could not load history") :
            state.kind === "ready" ? t("Обновлено ", "Updated ") + I18n.Date(state.at, "time") : "";
        return ui.col({ w: "full", h: "full", pad: 14, gap: 14, fill: "bg-base", scrollY: true }, [
            ui.row({ ...ROW, justify: "between" }, [
                ui.text(status, MUTED),
                ui.button({ key: "daily-refresh", text: t("Обновить", "Refresh"), size: "small", variant: "ghost",
                    disabled: loading, onPress: () => { limits.invalidate(); void refresh(); } }),
            ]),
            limits.panel(props),
            report
                ? view.Memo("summary", [changed.Version(), props.width, I18n.Locale().id, history.day_key(Date.now())].join("|"), () => summary(report, props.width))
                : null,
        ]);
    }

    require("./insights")(ctx);
    ctx.AddCommand({
        id: "open", title: title(), description, keywords: "daily usage tokens cost расходы токены",
        bind: "mod+shift+d", slash: { name: "daily" }, run: () => Layout.TogglePanel("summary"),
    });
    ctx.AddPanel({
        id: "summary", title: title(), tabTitle: title, description, width: 400,
        render: (view, props) => { changed.Version(); return render(view, props); },
        onClose: close,
    });
    ctx.Disposing.Connect(() => { state = { kind: "idle" }; });
});
