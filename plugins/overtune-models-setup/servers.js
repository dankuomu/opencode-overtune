const ui = require("@opencode/ui");

const PRESETS = {
    Ollama: "http://localhost:11434/v1",
    "LM Studio": "http://localhost:1234/v1",
    vLLM: "",
    "OpenAI-compatible": "",
};

module.exports = function (ctx, changed, t) {
    const { Server, Servers } = ctx.services;
    const address = ctx.CreateEditor("");
    const secret = ctx.CreateEditor("");
    const model = ctx.CreateEditor("");
    let preset = "OpenAI-compatible";
    let state = { kind: "idle" };

    function reset() {
        secret.SetText("");
        model.SetText("");
        state = { kind: "idle" };
        changed.Fire();
    }

    address.Changed.Connect(reset);
    secret.Changed.Connect(() => {
        if (state.kind === "ready" || state.kind === "finding") {
            state = { kind: "idle" };
            model.SetText("");
            changed.Fire();
        }
    });

    async function submit(save) {
        const base = address.Text().trim();
        const id = save ? model.Text().trim() : "";
        if (!base || (save && !id)) {
            state = { kind: "error", message: !base ? "badUrl" : "badModel" };
            changed.Fire();
            return;
        }
        if (save && !await ctx.services.Dialog.ConfirmAsync({
            title: t("confirm"), body: base + "\n" + id, confirmLabel: t("add"),
        })) return;
        if (address.Text().trim() !== base || (save && model.Text().trim() !== id)) return;
        const request = { kind: save ? "saving" : "finding", server: Servers.Current(), base };
        state = request;
        changed.Fire();
        try {
            const result = await Server.SetupModelAsync(base, secret.Text().trim(), id);
            if (state !== request || request.server !== Servers.Current() || address.Text().trim() !== base) return;
            if (result.error) {
                state = { kind: "error", message: result.error };
            } else if (save) {
                secret.SetText("");
                model.SetText("");
                state = { kind: "saved", id };
            } else {
                model.SetText(result.models[0]);
                state = { kind: "ready", models: result.models };
            }
        } catch {
            if (state === request) state = { kind: "error", message: "unreachable" };
        }
        changed.Fire();
    }

    function render(view) {
        if (!Server.SetupModelAsync || !Server.IsLocal()) return ui.text(t("localOnly"), { color: "text-weak" });
        const busy = state.kind === "saving" || state.kind === "finding";
        const disabled = busy || !Server.CanWrite();
        const options = Object.keys(PRESETS).map(value => ({ value, label: value }));
        const rows = [
            ui.row({ gap: 6, w: "full", align: "center" }, [
                ui.select({ key: "engine", label: t("type"), value: preset, options, disabled: busy,
                    onChange: view.Handler(event => {
                        preset = event.value;
                        address.SetText(PRESETS[preset]);
                        reset();
                    }) }),
                ui.field({ key: "base", editor: address, grow: 1, minW: 0, label: t("base"), placeholder: t("base"), disabled: busy }),
            ]),
            ui.row({ gap: 6, w: "full", align: "center" }, [
                ui.field({ key: "token", editor: secret, grow: 1, minW: 0, secure: true, label: t("optional"), placeholder: t("optional"), disabled: busy }),
                ui.button({ text: t(state.kind === "finding" ? "working" : "find"), size: "small", disabled,
                    onPress: view.Handler(() => submit(false)) }),
            ]),
            ui.row({ gap: 6, w: "full", align: "center" }, [
                ...(state.kind === "ready" ? [ui.select({ key: "choices", label: t("models"), value: model.Text(),
                    options: state.models.map(value => ({ value, label: value })),
                    onChange: view.Handler(event => { model.SetText(event.value); changed.Fire(); }) })] : []),
                ui.field({ key: "model", editor: model, grow: 1, minW: 0, label: t("model"), placeholder: t("model"), disabled: busy }),
                ui.button({ text: t(state.kind === "saving" ? "working" : "add"), size: "small", disabled,
                    onPress: view.Handler(() => submit(true)) }),
            ]),
        ];
        if (state.kind === "error") rows.push(ui.text(t(state.message), { color: "status-danger", size: 12, wrap: true }));
        if (state.kind === "saved") rows.push(ui.text(t("added") + state.id, { color: "status-success", size: 12, fadeOut: true }));
        return ui.col({ w: "full", pad: 9, gap: 6, fill: "surface-1", radius: 8 }, rows);
    }

    return { render, reset };
};
