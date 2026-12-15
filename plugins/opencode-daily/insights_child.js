module.exports = async function run_child(Server, server, parent, model, prompt, current) {
    async function request(method, path, body, timeout = 30) {
        const res = await Server.RequestAsync(method, path, body, { server, timeout });
        if (!res.ok) throw new Error("Insights HTTP " + res.status);
        return res.json?.data;
    }

    const child = await request("POST", "/api/session", {
        parentID: parent, title: "Insights", model,
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
        metadata: { overtuneInsights: true },
    });
    if (!current()) return;
    if (!child?.id || child.parentID !== parent || child.fork ||
        child.model?.providerID !== model.providerID || child.model?.id !== model.id) {
        throw new Error("Неверная сессия или модель Insights");
    }
    const id = Server.EncodeUri(child.id);
    const path = "/api/session/" + id;
    await request("POST", path + "/prompt", { text: prompt });
    if (!current()) return;
    await request("POST", "/api/experimental/session/" + id + "/wait", null, 300);
    if (!current()) return;
    const replies = await request("GET", path + "/message?type=assistant&limit=1", null);
    const reply = replies?.[0];
    if (reply?.model?.providerID !== model.providerID || reply?.model?.id !== model.id) {
        throw new Error("Нет ответа выбранной модели Insights");
    }
    return reply.content.filter(part => part.type === "text").map(part => part.text).join("\n");
};
