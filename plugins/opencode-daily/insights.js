const ui = require("@opencode/ui");
const history = require("./history");
const analysis = require("./analysis");
const recommendations = require("./recommendations");
const render_report = require("./report");

const run_child = require("./insights_child");

function controller(ctx, parent, owner) {
    const { Server, Servers, Layout, I18n, Theme, Workspace, Composer, Sessions, Models, Dialog, Tabs } = ctx.services;
    const signal = ctx.CreateSignal();
    const t = (ru, en) => I18n.Locale().id === "ru" ? ru : en;
    const row = { w: "full", gap: 8, align: "center", wrap: true };
    const muted = { size: 12, color: "text-weak", wrap: true };
    let state = { kind: "setup" };
    let period = "14";
    let scope = "project";
    let model = "";

    function update(next) {
        const old = state;
        state = next;
        if (old.embed && old.embed !== next.embed) ctx.services.Embeds.Close(old.embed);
        signal.Fire();
        return next;
    }

    function routed() {
        return Sessions.Routed()?.id === parent && Servers.Current() === owner;
    }

    function valid(job) {
        if (state !== job) return false;
        if (["collect", "analyze", "sample", "local"].includes(job.kind)) return true;
        return routed() && Composer.Directory() === job.directory;
    }

    function setup() {
        update({ kind: "setup" });
    }

    function fail(job, error, message) {
        if (state !== job) return;
        console.warn("Insights: " + String(error));
        if (job.previous) update({ ...job.previous, note: message });
        else update({ kind: "setup", note: message });
    }

    async function publish(job, report) {
        if (!valid(job)) return;
        const html = render_report(report, I18n, Theme, false);
        const filename = "overtune-insights-" + history.day_key(Date.now()) + "-" + Date.now() + ".html";
        let saved;
        try {
            saved = await Workspace.SaveDownloadAsync(filename, html);
        } catch (error) {
            console.warn("Ошибка сохранения Insights: " + String(error));
        }
        if (!valid(job)) return;
        const ready = { kind: "ready", report, server: job.server, directory: job.directory, filename,
            note: [job.notice, saved?.path || t("Не удалось сохранить в Загрузки", "Could not save to Downloads")].filter(Boolean).join(" · ") };
        try {
            const embeds = ctx.services.Embeds;
            if (embeds.Available()) {
                ready.embed = await embeds.CreateAsync({ html: render_report(report, I18n, Theme, true), title: "Insights" });
                if (!valid(job)) {
                    if (ready.embed) embeds.Close(ready.embed);
                    return;
                }
            }
        } catch (error) {
            console.warn("Не удалось открыть HTML: " + String(error));
        }
        if (job.kind === "analyze" || !routed()) {
            if (!routed()) Layout.OpenPanel("insights", { sessionId: parent, pane: "side", background: true });
            update({ ...ready, kind: "pending" });
            reveal();
        } else update(ready);
    }

    async function generate(automatic = false) {
        if (!routed()) return;
        const directory = Composer.Directory();
        const server = Servers.Current();
        if (scope === "project" && !directory) return update({ kind: "setup", note: t("Выберите проект", "Choose a project") });
        if (!server || !Server.IsLive()) return update({ kind: "setup", note: t("Нет подключения", "Server offline") });
        const session = Sessions.Routed();
        const project = scope === "project" && session?.projectId ? history.project_id({ project: session.projectId, directory }) : "";
        const now = new Date();
        const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(period) + 1).getTime();
        const report = { workspace: directory, from, to: now.getTime() + 1, project, server, lang: I18n.Locale().id,
            directory: scope === "project" && !project ? directory : "",
            scope: scope === "project" ? directory.split(/[\\/]/).filter(Boolean).pop() || project : t("Все проекты", "All projects") };
        const job = update({ kind: "collect", directory, server, automatic });
        try {
            const data = await history.collect(Server, server, () => valid(job), null, (done, total) => {
                if (!valid(job)) return;
                job.progress = done + "/" + total;
                signal.Fire();
            }, report);
            if (!valid(job)) return;
            report.missing = data.missing;
            report.sessions = Array.from(data.sessions.values()).filter(s => s.rows?.length);
            if (job.automatic && routed() && report.sessions.length) {
                model = JSON.stringify({ providerID: "deepseek", id: "deepseek-flash" });
                await analyze(job, report);
            } else await publish(job, report);
        } catch (error) {
            fail(job, error, t("Не удалось собрать отчёт", "Could not generate report"));
        }
    }

    async function analyze(source, report) {
        if (state !== source || !model || !routed() || Composer.Directory() !== source.directory) return;
        const { server, directory } = source;
        const chosen = JSON.parse(model);
        const previous = source.previous;
        const job = update({ kind: "sample", server, directory, previous, embed: source.embed });
        async function local(note) {
            if (previous) return update({ ...previous, note: note || previous.note });
            job.kind = "local";
            job.notice = note;
            await publish(job, report);
        }
        try {
            const excerpts = await analysis.sample(Server, report, () => valid(job));
            if (!valid(job)) return;
            if (!routed()) return await local();
            if (!excerpts.length) return await local(t("Нет диалогов для анализа", "No conversations to analyze"));
            const prompt = analysis.prepare(excerpts, report.lang);
            const label = chosen.providerID + " · " + chosen.id;
            const yes = await Dialog.ConfirmAsync({
                title: t("Отправить фрагменты переписок?", "Send conversation excerpts?"),
                body: label + "\n" + report.scope + " · " + I18n.Date(report.from, "monthDayYear") + " – " + I18n.Date(report.to - 1, "monthDayYear") +
                    "\n" + t("Сессий: ", "Sessions: ") + excerpts.length + t(". Символов: ", ". Characters: ") + I18n.Number(prompt.length) +
                    t(". Субагент Insights сохранит фрагменты в дочерней сессии и вернёт результат родителю. Возможны личные данные и код. Запрос расходует токены.", ". Insights stores excerpts in a child session and returns results to the parent. Text may contain code and private data. This request uses tokens."),
                confirmLabel: t("Отправить", "Send"),
            });
            if (!valid(job)) return;
            if (!yes || !routed() || Composer.Directory() !== directory) return await local();
            job.kind = "analyze";
            signal.Fire();
            const text = await run_child(Server, server, parent, chosen, prompt, () => valid(job));
            if (!valid(job)) return;
            const result = analysis.parse(text, excerpts, label, t);
            await publish(job, { ...report, analysis: result });
        } catch (error) {
            if (!valid(job)) return;
            if (job.kind === "local") return fail(job, error, t("Не удалось сохранить отчёт", "Could not save report"));
            console.warn("Insights: " + String(error));
            await local(t("Разбор не получен. Показана локальная статистика.", "Analysis failed. Showing local statistics."));
        }
    }

    async function review(previous, item) {
        const job = update({ kind: "reading", server: previous.server, directory: previous.directory, embed: previous.embed, previous });
        try {
            const change = await recommendations.preview(Workspace, item, () => valid(job));
            if (valid(job)) update({ ...job, kind: "review", change });
        } catch (error) {
            fail(job, error, t("Проверьте путь, наличие файла и дубликаты.", "Check the path, file and duplicate text."));
        }
    }

    async function write(review) {
        if (state !== review || !valid(review)) return;
        const job = update({ ...review, kind: "writing" });
        try {
            await recommendations.apply(Workspace, job.change, () => valid(job));
            if (valid(job)) update({ ...job.previous, note: t("Изменения записаны: ", "Updated: ") + job.change.item.path });
        } catch (error) {
            fail(job, error, t("Файл изменился или запись недоступна", "File changed or write unavailable"));
        }
    }

    function message(id, payload) {
        if (state.kind !== "ready" || state.embed !== id || !valid(state) || !Number.isInteger(payload?.index)) return;
        const { report } = state;
        if (payload.action === "session") {
            const session = report.sessions[payload.index];
            if (session) Tabs.Open({ server: report.server, sessionId: session.id });
        }
        const item = report.analysis?.items[payload.index];
        if (payload.action === "apply" && item?.path && state.directory && item.target === state.directory && report.server === "local") void review(state, item);
    }

    const button = (key, text, press) => ui.button({ key, text, size: "small", onPress: press });
    const select = (key, label, value, options, set) => ui.select({ key, label, value, options,
        onChange: event => { set(event.value); signal.Fire(); } });

    function settings() {
        return [
            ui.text(t("Локальная статистика", "Local statistics"), { size: 16, weight: "semibold" }),
            ui.row(row, [
                select("insights-scope", t("Область", "Scope"), scope, [
                    { value: "project", label: t("Текущий проект", "Current project") },
                    { value: "all", label: t("Все проекты", "All projects") },
                ], v => { scope = v; }),
                select("insights-period", t("Период", "Period"), period, ["7", "14", "30", "90"].map(value =>
                    ({ value, label: value + t(" дней", " days") })), v => { period = v; }),
            ]),
            ui.text(t("HTML сохранится в Загрузки. Разбор переписок запускается отдельно.", "HTML saves to Downloads. Conversation analysis is optional."), muted),
            button("insights-generate", t("Сформировать отчёт", "Generate report"), () => { void generate(); }),
        ];
    }

    function ready(snapshot) {
        const { report, embed } = snapshot;
        const controls = [button("insights-new", t("Период и проект", "Period and project"), setup),
            button("insights-save", t("Сохранить как…", "Save as…"), () => {
                void Workspace.SaveFileAsAsync(snapshot.filename, render_report(report, I18n, Theme, false));
            })];
        if (report.sessions.length) controls.push(button("insights-analyze", t("Настроить анализ", "Configure analysis"), () => {
            model = "";
            update({ ...snapshot, kind: "pick", previous: snapshot });
        }));
        const surface = embed ? ctx.services.Embeds.State(embed) : null;
        return [ui.row(row, controls), surface && !["error", "closed", "unavailable"].includes(surface.status)
            ? ui.embed({ key: "insights-report", embed, w: "full", grow: 1, minH: 0 })
            : ui.text(t("Предпросмотр недоступен. Откройте сохранённый HTML.", "Preview unavailable. Open the saved HTML."), muted)];
    }

    function content(snapshot) {
        const cancel = button("insights-cancel", t("Отмена", "Cancel"), () => snapshot.previous ? update(snapshot.previous) : setup());
        switch (snapshot.kind) {
            case "setup": return settings();
            case "ready": return ready(snapshot);
            case "pick": {
                const options = Models.List().map(m => ({ label: (m.providerName || m.providerId) + " · " + m.name,
                    value: JSON.stringify({ providerID: m.providerId, id: m.modelId }) }));
                options.unshift({ label: t("Выбрать модель", "Select model"), value: "" });
                return [ui.text(t("До 24 последних сессий, до 6000 символов из каждой. Только текст пользователя и ответов. Перед отправкой потребуется подтверждение.",
                    "Up to 24 recent sessions, 6,000 characters each. User and assistant text only. Sending requires confirmation."), muted),
                    select("insights-model", t("Модель", "Model"), model, options, v => { model = v; }),
                    ui.row(row, [cancel, model ? button("insights-review", t("Проверить отправку", "Review request"), () => { void analyze(snapshot, snapshot.report); }) : null])];
            }
            case "review": return [
                ui.text(snapshot.directory + "/" + snapshot.change.item.path, { wrap: true, weight: "medium" }),
                ui.text(t("Проверьте инструкции: они могут повлиять на будущие сессии.", "Review these instructions. They may affect future sessions."), muted),
                ui.col({ grow: 1, w: "full", scrollY: true }, [ui.text(snapshot.change.diff, { wrap: true, size: 13 })]),
                ui.row(row, [cancel, button("insights-confirm", t("Записать изменения", "Confirm changes"), () => { void write(snapshot); })]),
            ];
            case "local": return [ui.text(t("Сохранение HTML…", "Saving HTML…"), muted)];
            case "analyze": return [ui.text(t("Субагент Insights выполняет разбор…", "Insights subagent is analyzing…"), muted)];
            case "writing": return [ui.text(t("Сохранение…", "Saving…"), muted)];
            default: return [ui.text(t("Сбор данных…", "Collecting…") +
                " " + (snapshot.progress || ""), muted), cancel];
        }
    }

    function show() {
        Layout.OpenPanel("insights", { sessionId: parent, pane: "side" });
    }

    function reveal() {
        if (state.kind !== "pending" || !routed()) return;
        update({ ...state, kind: "ready" });
        show();
    }

    return {
        message, reveal,
        start() {
            show();
            if (state.kind === "setup" && parent && Server.IsLive()) void generate(true);
            else reveal();
        },
        busy() {
            return ["collect", "sample", "analyze", "pending", "local", "writing"].includes(state.kind);
        },
        dispose: setup,
        render() {
            signal.Version();
            const snapshot = state.kind === "pending" ? { ...state, kind: "ready" } : state;
            return ui.col({ w: "full", h: "full", pad: 12, gap: 10, fill: "bg-base" }, [
                snapshot.note ? ui.text(snapshot.note, { ...muted, key: "insights-note" }) : null,
                ui.col({ key: snapshot.kind, w: "full", grow: 1, minH: 0, gap: 10 }, content(snapshot)),
            ]);
        },
    };
}

module.exports = function insights(ctx) {
    const { I18n, Sessions, Servers, Layout, Embeds } = ctx.services;
    const panels = new Map();

    function panel(id) {
        if (!panels.has(id)) panels.set(id, controller(ctx, id, Servers.Current()));
        return panels.get(id);
    }

    ctx.AddCommand({ id: "insights", title: "Insights",
        description: I18n.Locale().id === "ru" ? "Статистика и разбор переписок" : "Usage and conversation insights",
        keywords: "insights анализ статистика", slash: { name: "insights" },
        run: () => {
            const parent = Sessions.Routed()?.id;
            if (!parent) return Layout.OpenPanel("insights", { pane: "side" });
            panel(parent).start();
        } });
    ctx.AddPanel({ id: "insights", title: "Insights", width: 580,
        onClose: props => {
            const current = panels.get(props.sessionId);
            if (!current || current.busy()) return;
            panels.delete(props.sessionId);
            current.dispose();
        },
        render: (view, props) => panel(props.sessionId).render(),
    });
    Sessions.RoutedChanged.Connect(session => panels.get(session?.id)?.reveal());
    Embeds.Message.Connect((id, payload) => {
        for (const current of panels.values()) current.message(id, payload);
    });
    ctx.Disposing.Connect(() => {
        for (const current of panels.values()) current.dispose();
        panels.clear();
    });
};
