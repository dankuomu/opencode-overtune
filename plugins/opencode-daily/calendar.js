const ui = require("@opencode/ui");
const { day_key } = require("./history");

module.exports = function calendar(I18n, month, selected, move, pick) {
    const ru = I18n.Locale().id === "ru";
    const year = month.getFullYear();
    const index = month.getMonth();
    const date = day => new Date(year, index, day, 12);
    const first = (date(1).getDay() + 6) % 7;
    const days = new Date(year, index + 1, 0, 12).getDate();
    const today = day_key(Date.now());
    const month_label = (ru
        ? ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"]
        : ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"])[index];
    const weekdays = ru ? ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"] : ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
    const cell = { w: 0, grow: 1, h: 26, center: true };
    const rows = [
        ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.button({ key: "previous-month", text: "‹", variant: "ghost", size: "small", onPress: () => move(new Date(year, index - 1, 1, 12)) }),
            ui.text(month_label + " " + year, { weight: "medium", size: 12 }),
            ui.button({ key: "next-month", text: "›", variant: "ghost", size: "small", disabled: day_key(date(days + 1)) > today,
                onPress: () => move(date(days + 1)) }),
        ]),
        ui.row({ w: "full" }, weekdays.map(day => ui.box(cell, [ui.text(day, { color: "text-weak", size: 11 })]))),
    ];
    for (let start = 1 - first; start <= days; start += 7) {
        const cells = [];
        for (let day = start; day < start + 7; day++) {
            if (day < 1 || day > days) {
                cells.push(ui.box(cell));
                continue;
            }
            const value = date(day).getTime();
            const key = day_key(value);
            cells.push(ui.box({ ...cell, key: "date-" + key, radius: 5, role: "button", label: I18n.Date(value, "monthDayYear"),
                ...(key === selected ? { fill: "surface-4" } : {}),
                ...(key <= today ? { hover: "surface-hover", onPress: () => pick(value) } : { opacity: 0.35 }),
            }, [ui.text(String(day), { size: 12, tabular: true })]));
        }
        rows.push(ui.row({ w: "full" }, cells));
    }
    return ui.col({ w: "full", gap: 2, pad: 6, radius: 8, fill: "surface-1" }, rows);
};
