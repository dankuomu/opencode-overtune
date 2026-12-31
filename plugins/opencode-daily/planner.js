const ui = require("@opencode/ui");

const hour = 3600000;
const day = 24 * hour;
const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const defaults = { enabled: true, mode: "custom", days: [10, 10, 10, 10, 10, 15, 15], reserve: 20,
    alerts: { 50: true, 80: true, 100: true, reserve: true, risk: true } };
const pct = n => n == null ? "—" : Math.round(n * 10) / 10 + "%";
const sum = values => values.reduce((a, b) => a + b, 0);
const duration = ms => {
    const h = Math.floor(ms / hour);
    return h < 1 ? "<1h" : (h >= 24 ? Math.floor(h / 24) + "d " : "") + h % 24 + "h";
};
const muted = { size: 11, color: "text-weak" };
const row = { w: "full", gap: 6, align: "center", justify: "between", wrap: true };
const note = text => ui.text(text, muted);
const title = text => ui.text(text, { size: 13, weight: "semibold" });
const divider = () => ui.box({ w: "full", h: 1, fill: "border-base" });
const button = (key, text, onPress, disabled = false) =>
    ui.button({ key: "plan-" + key, text, size: "small", variant: "ghost", disabled, onPress });

// Seven 24h slots ending at the provider's actual reset, not a Monday-midnight reset.
function schedule(reset, plan, slots, index) {
    const start = reset - 7 * day;
    const first = (new Date(start).getDay() + 6) % 7;
    const budget = 100 - plan.reserve;
    const days = names.map((_, i) => {
        const weekday = (first + i) % 7;
        const slot = slots[i];
        const used = slot && slot.at > slot.from ? slot.total - slot.base : null;
        return { name: names[weekday], used, partial: slot?.partial,
            target: plan.mode === "custom" ? plan.days[weekday] : budget / 7 };
    });
    if (plan.mode === "adaptive") {
        let share = budget / 7;
        for (let i = 0; i < 7; i++) {
            if (slots[i]) share = Math.max(0, budget - slots[i].base) / (7 - i);
            days[i].target = share;
        }
    }
    const slot = slots[index];
    if (!slot) return { days };
    const allocation = plan.mode === "adaptive" ? days[index].target :
        Math.max(0, sum(days.slice(0, index + 1).map(d => d.target)) - slot.base);
    return { days, target: days[index].target, allowance: allocation, used: days[index].used,
        left: Math.round((allocation - (slot.total - slot.base)) * 100) / 100 };
}

function metrics(window, plan) {
    const { reset, index, slots, samples } = window;
    const slot = slots[index];
    const result = schedule(reset, plan, slots, index);
    const remaining = 100 - slot.total;
    const until = reset - slot.at;
    const first = samples[0];
    const elapsed = slot.at - first.at;
    const rate = elapsed >= hour ? (slot.total - first.total) * day / elapsed : null;
    const projected = rate == null ? null : remaining - rate * until / day;
    return { ...result, rate, elapsed, projected, remaining, sustainable: remaining * day / until,
        exhaustion: rate > 0 ? remaining * day / rate : null, risk: projected != null && projected < 0 };
}

function alert(window, plan, toast) {
    if (!plan.enabled) return;
    const m = metrics(window, plan);
    const events = [];
    if (m.used != null && m.used > 0) {
        for (const level of [50, 80, 100]) {
            if (m.allowance > 0 && m.used * 100 >= m.allowance * level && plan.alerts[level]) {
                events.push([window.index + ":" + level, "Reached " + level + "% of your daily target"]);
            }
        }
    }
    if (plan.reserve && m.remaining <= plan.reserve && plan.alerts.reserve) events.push(["reserve", "Using your reserve"]);
    if (m.risk && plan.alerts.risk) events.push(["risk", "Quota may run out before reset"]);
    const fresh = events.filter(([key]) => !window.sent.includes(key));
    if (!fresh.length) return;
    window.sent.push(...fresh.map(([key]) => key));
    const highest = fresh.filter(([key]) => key.includes(":")).pop();
    toast.Info("Quota Planner", fresh.filter(e => !e[0].includes(":") || e === highest).map(e => e[1]).join(" · "));
}

module.exports = (ctx, changed) => {
    const { Store, I18n, Toast } = ctx.services;
    const history = Store.Value("quotaHistoryV1", []);
    const plans = Store.Value("quotaPlansV1", []);
    const config = key => plans.Get().find(p => p.key === key) || defaults;
    let draft, selected, collapsed = false;

    function observe(key, reading, at, cli) {
        const { reset, left } = reading;
        const now = Date.now();
        if (!Number.isFinite(at) || at > now + 60000 || now - at > 300000 || !Number.isFinite(reset) ||
            reset <= now || reset - at > 7 * day + 60000 || !Number.isFinite(left) || left < 0 || left > 100) return;
        const total = Math.round((100 - left) * 100) / 100;
        const all = history.Get();
        const last = all.find(w => w.key === key);
        if (last && at <= last.at) return;
        // Ignore a few seconds of relative reset-time jitter. A drop starts a new series.
        const same = last && last.cli === cli && Math.abs(last.reset - reset) < 60000 && last.reset > now && total >= last.total;
        const w = same ? { ...last, slots: last.slots.slice(), sent: last.sent.slice() }
            : { key, cli, reset, slots: Array(7).fill(null), samples: [], sent: [] };
        const index = Math.min(6, Math.max(0, 7 - Math.ceil((w.reset - at) / day)));
        const start = w.reset - (7 - index) * day;
        const previous = w.slots[index - 1];
        const near = previous && start - previous.at <= 15 * 60000;
        const slot = w.slots[index] || { from: near ? start : at, base: near ? previous.total : total, partial: !near };
        w.slots[index] = { ...slot, at, total };
        w.index = index;
        w.at = at;
        w.total = total;
        // At most one baseline per quarter-hour, plus the current reading in slots.
        w.samples = w.samples.filter(s => s.at >= at - day);
        if (!w.samples.length || at - w.samples[w.samples.length - 1].at >= 900000) w.samples.push({ at, total });
        alert(w, config(key), Toast);
        const rest = same ? all.filter(x => x !== last) : all.filter(x => x.key !== key || x === last);
        history.Set([w, ...rest].slice(0, 12));
    }

    function current(key, result) {
        if (result.kind !== "fresh" || !result.at || Date.now() - result.at > 300000) return;
        const w = history.Get().find(item => item.key === key);
        if (w && w.reset > Date.now() && w.at === result.at &&
            Date.now() < w.reset - (6 - w.index) * day) return w;
    }

    function summary(key, result) {
        const plan = config(key);
        const w = current(key, result);
        if (!plan.enabled) return null;
        if (!w) return note("Quota Planner · Waiting for weekly usage");
        const m = metrics(w, plan);
        return ui.col({ gap: 3 }, [
            title("Your plan today"),
            note("Target " + pct(m.target) + " · Used " + pct(m.used)),
            note(m.used == null && m.allowance > 0 ? "Waiting for another reading" :
                (m.left < 0 ? "Over target " : "Left in plan ") + pct(Math.abs(m.left))),
        ]);
    }

    function editor(key) {
        const p = draft;
        function edit(update) {
            draft = { ...p, ...update };
            changed.Fire();
        }
        const total = sum(p.days) + p.reserve;
        const valid = !p.enabled || p.mode !== "custom" || total === 100;
        const option = (id, label) => ui.checkbox({ key: "notify-" + id, text: label, checked: p.alerts[id],
            onChange: e => edit({ alerts: { ...p.alerts, [id]: e.checked } }) });
        function adjust(id, label, value, set, max) {
            return ui.row(row, [
                note(label),
                ui.row({ align: "center", gap: 4 }, [
                    button(id + "-dec", "−", () => set(value - 1), value <= 0),
                    ui.text(pct(value), { size: 12, w: 38, tabular: true }),
                    button(id + "-inc", "+", () => set(value + 1), value >= max),
                ]),
            ]);
        }
        return ui.col({ w: "full", gap: 8 }, [
            ui.checkbox({ key: "plan-enabled", text: "Enable personal plan", checked: p.enabled,
                onChange: e => edit({ enabled: e.checked }) }),
            p.enabled ? ui.col({ w: "full", gap: 8 }, [
                ui.select({ key: "plan-mode", label: "Allocation", value: p.mode,
                    options: [{ value: "custom", label: "Custom schedule" }, { value: "equal", label: "Even split" },
                        { value: "adaptive", label: "Adaptive" }], onChange: e => edit({ mode: e.value }) }),
                adjust("reserve", "Weekly reserve", p.reserve, reserve => edit({ reserve }), 50),
                p.mode === "custom" ? ui.col({ w: "full", gap: 3 }, [
                    note("Daily targets · % of weekly quota"),
                    ...names.map((name, i) => adjust(name, name, p.days[i], value => {
                        const days = p.days.slice();
                        days[i] = value;
                        edit({ days });
                    }, 100)),
                    ui.text("Total including reserve: " + pct(total) + (valid ? "" : " · must equal 100%"),
                        { size: 12, color: valid ? "text-weak" : "status-warning" }),
                    note("Unused amounts roll over. Overspending reduces future targets."),
                ]) : note(p.mode === "equal" ? "Split the quota evenly after setting aside your reserve." :
                    "Redistribute the remaining quota at the start of each day, excluding your reserve."),
                divider(), title("Notify me at"),
                ui.row({ w: "full", gap: 10, wrap: true }, [50, 80, 100].map(n => option(n, n + "%"))),
                option("risk", "Likely to run out before reset"), option("reserve", "Using my reserve"),
                note("Alerts only. Your agents keep running."),
            ]) : null,
            ui.row(row, [
                button("defaults", "Reset", () => edit(defaults)),
                button("cancel", "Cancel", () => { draft = null; changed.Fire(); }),
                ui.button({ key: "plan-save", text: "Save plan", size: "small", disabled: !valid,
                    onPress: () => {
                        if (!valid) return;
                        plans.Set([p, ...plans.Get().filter(item => item.key !== key)].slice(0, 24));
                        draft = null;
                        changed.Fire();
                    } }),
            ]),
        ]);
    }

    function chart(w, m) {
        const days = m.days;
        const scale = 34 / Math.max(1, ...days.map(d => Math.max(d.target, d.used || 0)));
        const index = selected?.at === w.reset ? selected.index : null;
        const details = (d, i) => d.name + " · Target " + pct(d.target) + (i > w.index ? " · Upcoming" :
            " · Used " + pct(d.used) + (d.partial ? " (partial)" : ""));
        return ui.col({ w: "full", gap: 4 }, [
            ui.row(row, [
                ui.row({ key: "plan-collapse", role: "button", hover: "surface-hover", radius: 4, gap: 5,
                    label: collapsed ? "Show weekly plan" : "Hide weekly plan",
                    onPress: () => { collapsed = !collapsed; changed.Fire(); } },
                    [title("Your week"), note(collapsed ? "▸" : "▾")]),
                collapsed ? null : ui.row({ gap: 5, align: "center" }, [
                    ui.box({ w: 8, h: 8, radius: 2, fill: "text-interactive" }), note("Used"),
                    ui.box({ w: 12, h: 2, ml: 5, fill: "text-strong" }), note("Target"),
                ]),
            ]),
            collapsed ? null : ui.row({ w: "full", gap: 2 }, days.map((d, i) => {
                const label = details(d, i);
                return ui.col({ key: "plan-day-" + i, grow: 1, w: 0, minW: 0, gap: 3, py: 3, align: "center",
                    fill: i === (index ?? w.index) ? "surface-3" : undefined, radius: 5, hover: "surface-hover",
                    role: "button", label, help: label,
                    onPress: () => { selected = i === index ? null : { at: w.reset, index: i }; changed.Fire(); } }, [
                    ui.box({ w: 18, h: 36 }, [
                        ui.box({ pin: { left: 1, bottom: 0 }, w: 16, h: d.target * scale, fill: "surface-4", radius: 2 }),
                        d.used > 0 ? ui.box({ pin: { left: 1, bottom: 0 }, w: 16, h: d.used * scale, fill: "text-interactive", radius: 2 }) : null,
                        ui.box({ pin: { left: 0, bottom: d.target * scale }, w: 18, h: 2, fill: "text-strong" }),
                        i <= w.index && d.used == null ? ui.text("—", { size: 10, pin: { bottom: 1, left: 4 }, color: "text-weak" }) : null,
                    ]),
                    ui.text(d.name, { size: 11, color: i === w.index ? "text-interactive" : "text-weak" }),
                ]);
            })),
            !collapsed && index != null ? note(details(days[index], index)) : null,
        ]);
    }

    function overview(w, plan) {
        const m = metrics(w, plan);
        const slot = w.slots[w.index];
        const warning = plan.reserve > 0 && m.remaining <= plan.reserve ? "Using reserve" :
            m.risk ? "At risk" : m.left < 0 ? "Over target" : null;
        const metric = (label, value, help, color) => ui.col({ gap: 1, grow: 1, help }, [
            note(label), ui.text(pct(value), { size: 19, weight: "semibold", color, tabular: true }),
        ]);
        const rollover = "Unused quota rolls over; overspending reduces it. Available: " + pct(m.allowance) + " at the start of tracking.";
        const tracking = slot.partial ? "Partial day · tracking since " + I18n.Date(slot.from, "time") : "Usage since the start of this quota day.";
        const forecast = m.rate == null ? "Forecast needs at least one hour of readings." :
            "Pace over " + duration(m.elapsed) + ": " + pct(m.rate) + " / day. Sustainable until reset: " + pct(m.sustainable) + " / day.";
        return ui.col({ w: "full", gap: 6 }, [
            warning ? ui.row({ gap: 5, align: "center", help: "Your agents keep running. Defer background tasks or choose a lighter model to slow down." }, [
                ui.box({ w: 6, h: 6, radius: 3, fill: "status-warning" }),
                ui.text(warning, { size: 11, color: "status-warning" }),
            ]) : null,
            ui.row(row, [
                metric("Your target", m.target, "Your daily target as a share of weekly quota."),
                metric("Used today" + (slot.partial ? "*" : ""), m.used, tracking + (m.used == null ? " Waiting for another reading." : "")),
                metric(m.left < 0 ? "Over by" : "Left in plan", m.used == null && m.allowance > 0 ? null : Math.abs(m.left),
                    rollover, warning ? "status-warning" : "text-interactive"),
            ]),
            ui.row({ ...row, help: "Part of your weekly quota set aside for unexpected use." },
                [note("Weekly reserve"), title(pct(plan.reserve))]),
            ui.row({ ...row, help: forecast }, [
                note(m.risk || m.rate == null ? "Estimated exhaustion" : "Estimated left at reset"),
                title(m.rate == null ? "—" : m.risk ? duration(m.exhaustion) : pct(m.projected)),
            ]),
            divider(), chart(w, m),
        ]);
    }

    function panel(key, result, cli) {
        const plan = config(key);
        const w = current(key, result);
        const editing = draft?.key === key;
        const heading = ui.tooltip({ key: "plan-info", side: "bottom" }, [
            ui.text("Quota Planner ⓘ", { size: 15, weight: "semibold", color: "text-interactive" }),
            ui.col({ w: 240, gap: 5 }, [
                title("Your personal plan"),
                note("Your daily target isn’t an OpenAI limit."),
                w ? note("Quota days start at " + I18n.Date(w.reset - (7 - w.index) * day, "time") + " local time.") : null,
                cli ? note("Codex CLI · Email matched") : null,
                cli ? note("Workspace not verified.") : null,
            ]),
        ]);
        return ui.col({ w: "full", pad: 10, gap: 5, radius: 10, fill: "surface-1", border: "border-base", borderWidth: 1 }, [
            ui.row(row, [heading,
                editing ? null : button("edit", "Edit plan", () => { draft = { ...plan, key }; changed.Fire(); })]),
            editing ? editor(key) : !plan.enabled ? note("Personal plan is off.") : !w ?
                note("Waiting for fresh weekly usage.") : overview(w, plan),
        ]);
    }
    return { observe, summary, panel };
};
