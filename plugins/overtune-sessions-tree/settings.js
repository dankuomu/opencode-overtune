const ui = require("@opencode/ui");

module.exports = function (ctx, grouping, fork_markers, archive_children) {
    const { I18n, Store } = ctx.services;
    const t = key => I18n.T("settings." + key);
    const strip = Store.Value("slideStrip", "hidden");
    const rings = Store.Value("showQuotaRings", true);
    const reset_icon = Store.Value("quotaResetIcon", "none");
    const source = Store.Value("agentSource", "overtune");
    const options = [
        { key: "agents", store: source, choices: ["overtune", "user"], keywords: "OverTune TeamTune HyperTune PlanTune ChatTune" },
        { key: "grouping", store: grouping, choices: ["projects", "tags", "both"], keywords: "Projects Tags" },
        { key: "forkMarkers", store: fork_markers, on: true, off: false, keywords: "Forks Tree" },
        { key: "archiveChildren", store: archive_children, on: true, off: false, keywords: "Archive Tree" },
        { key: "focusButton", store: Store.Value("showFocusButton", true), on: true, off: false, keywords: "Focus Zoom" },
        { key: "slides", store: strip, on: "visible", off: "hidden", keywords: "Artifacts Slides" },
        { key: "quotas", store: rings, on: true, off: false, keywords: "Daily Usage" },
        // Named choices, as in upstream packages/desktop/features/settings/src/prefs.rs.
        { key: "quotaHeaderScope", store: Store.Value("quotaHeaderScope", "all"), choices: ["all", "active"], keywords: "Daily Usage" },
        { key: "resetIcon", store: reset_icon, choices: ["none", "reset", "clock"], keywords: "Daily Usage Timer" },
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
                if (option.choices) {
                    return ui.settingsRow(row, ui.select({
                        key: row.id + "-select",
                        label: row.title,
                        value: option.store.Get(),
                        options: option.choices.map(value => ({ value, label: t(value) })),
                        onChange: event => option.store.Set(event.value),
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
