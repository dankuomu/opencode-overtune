const PAGE_SIZE = 40;

function day_key(ms) {
    const date = new Date(ms);
    return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

function add_message(rows, session, message, subscriptions, report) {
    const created = message.time?.created;
    if (!created || (session.fork && created < session.time.created)) return;
    if (report && (created < report.from || created >= report.to || !["user", "assistant"].includes(message.type))) return;
    const tokens = message.tokens || {};
    const count = (tokens.input || 0) + (tokens.output || 0) + (tokens.reasoning || 0);
    const cost = subscriptions?.has(message.credentialID) ? 0 : message.cost || 0;
    if (!report && !count && !cost) return;
    const day = day_key(created);
    const provider = message.type === "user" ? "" : message.model?.providerID || "";
    const model = message.type === "user" ? "" : message.model?.id || "";
    const key = JSON.stringify([day, provider, model]);
    let row = rows.get(key);
    if (!row) {
        row = { day, provider, model, tokens: 0, cost: 0 };
        rows.set(key, row);
    }
    if (report) row.messages = (row.messages || 0) + 1;
    row.tokens += count;
    row.cost += cost;
}

async function collect(Server, server, current, previous, progress, report) {
    async function pages(path, consume) {
        let cursor = "";
        do {
            if (!current()) return;
            const url = cursor ? path + "&cursor=" + Server.EncodeUri(cursor) : path;
            const res = await Server.RequestAsync("GET", url, null, { server, timeout: 30 });
            if (!current()) return;
            const page = res.json;
            if (!res.ok || !Array.isArray(page?.data)) throw new Error("Не удалось получить историю: " + res.status);
            for (const item of page.data) if (consume(item) === false) return;
            const next = page.cursor?.next;
            if (!next || !page.data.length) break;
            if (next === cursor) throw new Error("Повторилась страница истории");
            cursor = next;
        } while (cursor);
    }

    const subscriptions = new Set();
    for (const id of ["openai", "anthropic", "claude-agent", "antigravity"]) {
        if (!current()) return;
        let res;
        try {
            res = await Server.RequestAsync("GET", "/api/integration/" + id, null, { server });
        } catch (error) {
            console.warn("Не удалось уточнить тип подключения: " + String(error));
            continue;
        }
        for (const connection of res.json?.data?.connections || []) {
            if (connection.type === "credential" && connection.id &&
                (connection.method === "oauth" || (id === "claude-agent" && connection.method === "external"))) {
                subscriptions.add(connection.id);
            }
        }
    }
    const sessions = new Map();
    await pages("/api/session?limit=200", session => {
        if (report && (session.time.created >= report.to || session.time.updated < report.from ||
            (report.directory && report.directory !== session.location?.directory) ||
            (report.project && project_id({ project: session.projectID, directory: session.location?.directory }) !== report.project))) return;
        if (report && session.metadata?.overtuneInsights === true) return;
        sessions.set(session.id, {
            id: session.id, title: session.title, directory: session.location?.directory || "",
            project: session.projectID, time: session.time, fork: session.fork,
        });
    });
    let missing = 0;
    let done = 0;
    for (const session of sessions.values()) {
        if (!current()) return;
        const old = previous?.get(session.id);
        if (old?.rows && session.time?.updated && old.time.updated === session.time.updated && !session.time.busy) {
            session.rows = old.rows;
        } else {
            const rows = new Map();
            try {
                await pages("/api/session/" + Server.EncodeUri(session.id) + "/message?" + (report ? "" : "type=assistant&") + "limit=" + PAGE_SIZE,
                    message => {
                        if (report && message.time?.created < report.from) return false;
                        add_message(rows, session, message, subscriptions, report);
                    });
                session.rows = Array.from(rows.values());
            } catch (error) {
                if (!current()) return;
                missing++;
                console.warn("Не удалось прочитать статистику сессии: " + String(error));
            }
        }
        done++;
        if (done % 10 === 0) progress(done, sessions.size);
    }
    return { sessions, missing };
}

function total() {
    return { tokens: 0, cost: 0, sessions: 0 };
}

function add(row, value) {
    row.tokens += value.tokens;
    row.cost += value.cost;
}

function aggregate(sessions, project, period, date, now) {
    const local = new Date(now);
    const today = day_key(now);
    const yesterday = day_key(new Date(local.getFullYear(), local.getMonth(), local.getDate() - 1).getTime());
    const totals = { today: total(), yesterday: total(), month: total(), all: total(), date: total() };
    const rows = [];
    for (const session of sessions.values()) {
        if (!session.rows || (project && project !== project_id(session))) continue;
        const counted = new Set();
        for (const row of session.rows) {
            const periods = ["all"];
            if (row.day === today) periods.push("today");
            if (row.day === yesterday) periods.push("yesterday");
            if (Math.floor(row.day / 100) === Math.floor(today / 100)) periods.push("month");
            if (row.day === date) periods.push("date");
            for (const key of periods) {
                add(totals[key], row);
                if (!counted.has(key)) totals[key].sessions++;
                counted.add(key);
            }
            if (periods.includes(period)) rows.push({ session, row });
        }
    }
    return { totals, rows };
}

function project_id(s) {
    return s.project && s.project !== "global" ? s.project : s.directory || "global";
}

function breakdown(rows, by_session) {
    const groups = new Map();
    function entry(map, key, label) {
        if (!map.has(key)) map.set(key, { key, label, tokens: 0, cost: 0 });
        return map.get(key);
    }
    for (const { session, row } of rows) {
        const label = [row.provider, row.model].filter(Boolean).join(" · ") || "—";
        const model = JSON.stringify([row.provider, row.model]);
        const title = session.title || session.id;
        const parent = by_session ? entry(groups, session.id, title) : entry(groups, model, label);
        if (!parent.children) parent.children = new Map();
        const child = by_session ? entry(parent.children, model, label) : entry(parent.children, session.id, title);
        add(parent, row);
        add(child, row);
    }
    return Array.from(groups.values()).sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
}

module.exports = { collect, aggregate, breakdown, project_id, day_key };
