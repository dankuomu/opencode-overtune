const ui = require("@opencode/ui");

module.exports = function (ctx, grouping) {
    const { I18n, Store } = ctx.services;
    const t = key => I18n.T("settings." + key);
    const strip = Store.Value("slideStrip", "hidden");
    const rings = Store.Value("showQuotaRings", true);
    const options = [
        { key: "grouping", keywords: "Projects Tags" },
        { key: "slides", store: strip, on: "visible", off: "hidden", keywords: "Artifacts Slides" },
        { key: "quotas", store: rings, on: true, off: false, keywords: "Daily Usage" },
    ];

    function entry({ key }) {
        return { id: "overtune-" + key, title: t(key), description: t(key + "Hint") };
    }

    ctx.AddSettingsPage({
        id: "overtune",
        title: "Overtune",
        description: t("about"),
        icon: "overtune",
        entries: options.map(option => ({ ...entry(option), keywords: option.keywords })),
        render() {
            return ui.settingsList({ key: "overtune-plugins", title: t("plugins") }, options.map(option => {
                const row = entry(option);
                if (option.key === "grouping") {
                    return ui.settingsRow(row, ui.select({
                        key: "overtune-grouping-select",
                        label: row.title,
                        value: grouping.Get(),
                        options: ["projects", "tags", "both"].map(value => ({ value, label: t(value) })),
                        onChange: event => grouping.Set(event.value),
                    }));
                }
                return ui.settingsRow(row, ui.switch({
                    key: row.id + "-switch",
                    label: row.title,
                    checked: option.store.Get() === option.on,
                    onChange: event => option.store.Set(event.checked ? option.on : option.off),
                }));
            }));
        },
    });
};
