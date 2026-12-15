const { project_id, day_key } = require("./history");

function escape(value) {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function total() {
    return { messages: 0, tokens: 0, cost: 0 };
}

function add(target, row) {
    target.messages += row.messages;
    target.tokens += row.tokens;
    target.cost += row.cost;
}

function bucket(map, key, label) {
    if (!map.has(key)) map.set(key, { ...total(), label, sessions: new Set() });
    return map.get(key);
}

function summarize(report) {
    const models = new Map(), providers = new Map(), projects = new Map(), days = new Map();
    const sum = total();
    const date = new Date(report.from);
    while (date.getTime() < report.to) {
        days.set(day_key(date.getTime()), total());
        date.setDate(date.getDate() + 1);
    }
    for (const session of report.sessions) {
        const name = session.directory.split(/[\\/]/).filter(Boolean).pop() || session.project || "—";
        const project = bucket(projects, project_id(session), name);
        const usage = total();
        for (const row of session.rows) {
            add(usage, row);
            add(days.get(row.day), row);
            if (!row.provider && !row.model) continue;
            const provider = bucket(providers, row.provider, row.provider || "—");
            const model = bucket(models, JSON.stringify([row.provider, row.model]), [row.provider, row.model].join(" · "));
            for (const group of [model, provider]) {
                add(group, row);
                group.sessions.add(session.id);
            }
        }
        project.sessions.add({ ...usage, session });
        add(project, usage);
        add(sum, usage);
    }
    return { sum, projects, models, providers, days };
}

const CSS = `
*{box-sizing:border-box}body{font:14px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums;margin:0 auto;max-width:860px;padding:18px clamp(12px,4vw,36px) 48px;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.3;margin:18px 0 8px}h1{font-size:25px;margin-top:0}h2{font-size:21px;border-top:1px solid #8885;padding-top:22px;margin-top:26px}h3{font-size:15px}
p{margin:6px 0 12px}small,th{font-size:12px;opacity:.76;font-weight:400}.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:18px 0}.stats b{font-size:18px;display:block}
article{border:1px solid #8885;background:#8881;border-radius:10px;padding:14px;margin:12px 0}article h3:first-child{margin-top:0}article p:last-child{margin-bottom:0}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:right;border-bottom:1px solid #8884;padding:8px 3px}th:first-child,td:first-child{text-align:left}
button{color:inherit;background:#8882;border:1px solid #8885;border-radius:7px;cursor:pointer;padding:6px 10px;margin-right:6px;font:inherit;font-size:12px}button:hover{background:#8884}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#8882;padding:10px;border-radius:6px;font:13px/1.5 monospace;user-select:all}
.chart{display:flex;align-items:end;gap:2px;height:110px;margin:12px 0 4px}.chart i{flex:1;background:#8099ee;border-radius:3px 3px 0 0}.dates{display:flex;justify-content:space-between}
@media(max-width:540px){.stats{grid-template-columns:repeat(2,1fr)}td,th{font-size:11px}}
@media print{body{color:black!important;background:white!important}button{display:none}}`;

const SCRIPT = `
document.addEventListener("click", async event => {
    const b = event.target.closest("button");
    if (!b) return;
    if (b.dataset.action === "copy") {
        const p = b.parentElement.querySelector("pre");
        try {
            await navigator.clipboard.writeText(p.textContent);
            b.textContent = document.documentElement.lang === "ru" ? "Скопировано" : "Copied";
        } catch {
            const range = document.createRange();
            range.selectNodeContents(p);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
            b.textContent = "Ctrl/⌘ + C";
        }
    } else {
        window.opencode?.postMessage({ action:b.dataset.action, index:Number(b.dataset.index) });
    }
});`;

module.exports = function render_report(report, I18n, Theme, embedded) {
    const ru = report.lang === "ru";
    const t = (a, b) => ru ? a : b;
    const n = value => escape(I18n.Number(value));
    const money = value => escape(I18n.Number(value, { style: "currency", currency: "USD", localePattern: true }));
    const date = ms => escape(I18n.Date(ms, "monthDayYear"));
    const { sum, projects, models, providers, days } = summarize(report);
    const metrics = [t("Сессии", "Sessions"), t("Сообщения", "Messages"), t("Токены", "Tokens"), "API ≈"];
    const cells = (tag, fields) => "<tr>" + fields.map(v => `<${tag}>${v}</${tag}>`).join("") + "</tr>";
    const table = (labels, rows) => "<table>" + cells("th", labels) + rows.map(row => cells("td", row)).join("") + "</table>";
    const values = row => [n(row.messages), n(row.tokens), money(row.cost)];
    const ranked = map => Array.from(map.values()).sort((a, b) => b.tokens - a.tokens);
    const action = (name, index, label) => `<button data-action="${name}" data-index="${index}">${escape(label)}</button>`;
    const output = [`<!doctype html><html lang="${ru ? "ru" : "en"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Insights · Overtune</title><style>${CSS}body{color:${Theme.Resolve("text-base")};background:${Theme.Resolve("bg-base")}}</style>
<body><h1>Insights</h1><small>${escape(report.scope)} · ${date(report.from)} – ${date(report.to - 1)}</small>`];
    if (report.missing) output.push(`<p>${t("Не загружены сессии", "Unavailable sessions")}: ${n(report.missing)}</p>`);
    if (!report.sessions.length) output.push(`<p>${t("За этот период нет активности", "No activity for this period")}</p>`);
    else {
        output.push('<div class="stats">' + [n(report.sessions.length), ...values(sum)].map((v, i) =>
            `<div><b>${v}</b><small>${metrics[i]}</small></div>`).join("") + "</div>");
        const analysis = report.analysis;
        if (analysis) {
            output.push(`<h2>${t("Разбор", "Insights")}</h2><small>${escape(analysis.model)} · ${t("Сессий в выборке", "Sessions sampled")}: ${analysis.count}/${report.sessions.length}</small>`);
            for (const [key, label] of [
                ["wins", t("Что сработало", "What worked")], ["friction", t("Что мешало", "Friction")],
                ["quick", t("Что попробовать сразу", "Quick wins")], ["future", t("Следующий эксперимент", "On the horizon")],
                ["style", t("Как вы работаете", "Interaction style")], ["moment", t("Что запомнилось", "Memorable moment")],
            ]) if (analysis[key]) output.push(`<h3>${label}</h3><p>${escape(analysis[key])}</p>`);
        }
        output.push(`<h2>${t("Модели", "Models")}</h2>`);
        if (analysis?.quality.length) {
            output.push(table([t("Задача · модель", "Task · model"), t("Всего", "Total"), t("Решено", "Solved"), t("С правками", "Corrected")],
                analysis.quality.map(q => [escape(q.label), q.count, q.solved, q.corrected])));
            output.push(`<small>${t("Оценка по выборке диалогов, не рейтинг. Задача может быть решена после правок.", "Sample-based estimates, not a ranking. A task may be solved after corrections.")}</small>`);
        }
        for (const [map, title] of [[models, t("Модель", "Model")], [providers, t("Провайдер", "Provider")]]) {
            output.push(table([title, metrics[0], ...metrics.slice(2)], ranked(map).map(r =>
                [escape(r.label), n(r.sessions.size), n(r.tokens), money(r.cost)])));
        }
        output.push(`<small>${t("Расходы API оценочные. В сессии может быть несколько моделей.", "Estimated API costs. A session can use multiple models.")}</small>`);
        output.push(`<h2>${t("Активность", "Activity")}</h2><h3>${t("Токены по дням", "Daily tokens")}</h3>`);
        const max = Math.max(1, ...Array.from(days.values()).map(d => d.tokens));
        output.push('<div class="chart">');
        for (const [day, value] of days) {
            const key = String(day);
            const hint = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)} · ${n(value.tokens)} · ${metrics[1]}: ${n(value.messages)}`;
            output.push(`<i title="${hint}" style="height:${value.tokens ? Math.max(1, 100 * value.tokens / max) : 0}%"></i>`);
        }
        output.push(`</div><small class="dates"><span>${date(report.from)}</span><span>${date(report.to - 1)}</span></small>`);
        const indices = new Map(report.sessions.map((session, i) => [session.id, i]));
        for (const project of ranked(projects)) {
            output.push(`<h3>${escape(project.label)} · ${n(project.sessions.size)}</h3>`);
            const rows = ranked(project.sessions).map(r => {
                const title = r.session.title || "—";
                return [embedded ? action("session", indices.get(r.session.id), title) : escape(title), ...values(r)];
            });
            rows.unshift([t("Всего", "Total"), ...values(project)]);
            output.push(table([t("Сессия", "Session"), ...metrics.slice(1)], rows));
        }
        if (analysis?.items.length) {
            output.push(`<h2>${t("Рекомендации", "Recommendations")}</h2>`);
            analysis.items.forEach((item, index) => {
                const target = item.target ? item.target.replace(/[\\/]+$/, "") + "/" : t("Проект не определён · ", "Unspecified project · ");
                const location = item.path ? target + item.path : item.kind;
                output.push(`<article><h3>${escape(item.title)}</h3><p>${escape(item.why)}</p><small>${escape(location)}</small><pre>${escape(item.text)}</pre>`,
                    action("copy", index, t("Копировать", "Copy")));
                if (embedded && item.path && item.target && item.target === report.workspace && report.server === "local") output.push(action("apply", index, t("Применить", "Apply")));
                output.push("</article>");
            });
        }
    }
    return output.join("") + `<script>${SCRIPT}</script></body></html>`;
};
