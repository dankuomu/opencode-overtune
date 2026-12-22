function options(config) {
    const rows = [];
    for (const parent of config?.options || []) {
        for (const row of parent.options || [parent]) {
            if (typeof row.value === "string" && typeof row.name === "string") rows.push([row.value, row.name]);
        }
    }
    return rows;
}

function controls(result, caps) {
    function select(category) {
        const c = result.configOptions?.find(x => x.type === "select" && (x.category === category || x.id === category));
        if (c) return { id: c.id, value: c.currentValue, options: options(c) };
    }
    const mode = select("mode");
    if (mode) mode.options = mode.options.filter(([id]) => ["default", "accept-edits", "plan"].includes(id));
    const effort = select("thought_level");
    const prompt = caps.promptCapabilities || {};
    return { effort, mode, image: !!prompt.image, embedded: !!prompt.embeddedContext,
        restore: !!(caps.loadSession || caps.sessionCapabilities?.resume) };
}

function failure(error, phase) {
    const code = error.data?.status ?? error.data?.code ?? error.code;
    if ([403, "PERMISSION_DENIED"].includes(code)) return "forbidden";
    if ([429, "RESOURCE_EXHAUSTED"].includes(code)) return "quota";
    if ([401, "UNAUTHENTICATED"].includes(code)) return "login";
    if (phase === "loading" && [-32601, -32002, 404, "NOT_FOUND"].includes(code)) return "readonly";
    if (error.code === -32000) return "checkAuth";
    return phase === "changing" ? "model" : "connection";
}

// Elicitation is not a permission grant. Only accept a bounded form with known field types.
function form(params) {
    const schema = params.requestedSchema;
    if (params.mode !== "form" || schema?.type !== "object") return;
    const fields = [];
    for (const [key, field] of Object.entries(schema.properties || {})) {
        if (!key || ["__proto__", "constructor", "prototype"].includes(key) || fields.length >= 8) return;
        const multiple = field.type === "array";
        const entry = multiple ? field.items : field;
        if (entry?.type !== "string" || entry.format || entry.pattern) return;
        const values = entry.enum || entry.oneOf?.map(o => o.const) || entry.anyOf?.map(o => o.const) || [];
        if (values.length > 20 || values.some(v => typeof v !== "string") || (multiple && !values.length)) return;
        const choices = values.map((v, i) => ({ id: v, name: entry.oneOf?.[i]?.title || entry.anyOf?.[i]?.title || entry.enumNames?.[i] || v }));
        fields.push({ key, title: field.title || field.description || key, choices, multiple,
            required: !!schema.required?.includes(key), min: field.minItems ?? field.minLength ?? 0,
            max: field.maxItems ?? field.maxLength ?? 4096 });
    }
    if (fields.length) return fields;
}

module.exports = { options, controls, failure, form };