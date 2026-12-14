const ui = require("@opencode/ui");

const ROOT = "/api/experimental/artifacts";
const LIMIT = 1024 * 1024;
const OUTCOMES = ["changed", "answered", "needs_input", "unchanged", "failed"];

function safe_path(path) {
    return path.length > 0 && path.length <= 1024 && !/[\\:\x00-\x1f]/.test(path)
        && path.split("/").every(part => part && !part.startsWith(".") && !/[. ]$/.test(part)
            && !["__proto__", "constructor", "prototype"].includes(part))
        && path !== "artifact.json";
}

function checked_results(items, args) {
    if (!Array.isArray(args.results) || !items.length || items.length !== args.results.length) throw Error("invalid_batch");
    const results = items.map(item => {
        const result = args.results.find(r => r.requestId === item.requestId);
        if (!result || !OUTCOMES.includes(result.outcome) || typeof result.text !== "string"
            || !result.text.trim() || result.text.length > 4096
            || (result.outcome === "changed" && item.intent !== "edit")) throw Error("invalid_result");
        return { requestId: item.requestId, outcome: result.outcome, text: result.text };
    });
    const files = args.replace || {};
    const paths = Object.keys(files);
    if (typeof files !== "object" || Array.isArray(files) || paths.length > 128
        || paths.some(path => !safe_path(path) || typeof files[path] !== "string")
        || results.some(r => r.outcome === "changed") !== (paths.length > 0)) throw Error("invalid_candidate");
    return results;
}

function toolbar_button(label, action) {
    return ui.frame({
        role: "button", label, onPress: action, direction: "row", align: "center",
        radius: 6, px: 8, py: 6, fill: "surface-2", hover: "surface-hover",
    }, [ui.text(label, { size: 12, wrap: true })]);
}

module.exports.register = function (ctx, env, helpers) {
    const { Browser, Sessions, Server, System, Toast, Store, refresh } = env;
    const { t, key_for, owns, open, hint, column } = helpers;
    const Dialog = ctx.GetService("Dialog");
    const versions = Store.Value("artifactVersions", []);
    const requests = Store.Value("artifactRequests", []);
    const proposals = Store.Value("artifactProposals", []);
    const pending = new Set();

    function session_for(key) {
        const session = Sessions.Routed();
        if (!session || !Browser.Overtune() || key_for(session, JSON.parse(key)[2]) !== key) throw Error(t("failedStage"));
        return session;
    }

    function digest(entry, files) {
        return Browser.ArtifactDigest(JSON.stringify([entry, Object.keys(files).sort().map(path => [path, files[path]])]));
    }

    async function read(key) {
        const session = session_for(key);
        const id = JSON.parse(key)[2];
        const response = await Server.RequestAsync("GET", ROOT + "/" + id, null,
            { server: session.serverId, directory: session.directory });
        session_for(key);
        const data = response.json && response.json.data;
        if (!response.ok || !data || !owns(session, data.info) || data.info.id !== id || !data.files) throw Error(t("error"));
        if (!data.omitted || Object.keys(data.omitted).length || typeof data.files[data.info.entry] !== "string"
            || Object.keys(data.files).some(path => !safe_path(path) || typeof data.files[path] !== "string")) {
            throw Error(t("partialReview"));
        }
        return { info: data.info, files: data.files, digest: digest(data.info.entry, data.files) };
    }

    function write(store, value) {
        if (JSON.stringify(value).length > LIMIT) throw Error(t("limit"));
        store.Set(value);
        refresh();
    }

    function perform(key, work) {
        if (pending.has(key)) return;
        pending.add(key);
        task.spawn(async () => {
            try {
                await work();
            } catch (error) {
                Toast.Error(t("title"), String(error));
            } finally {
                pending.delete(key);
            }
        });
    }

    function stage(note, intent, delivery = "draft") {
        perform(note.id, async () => {
            const key = note.owner;
            const data = await read(key);
            const group = family(key);
            if (group && intent === "edit" && group.entries[group.entries.length - 1].key !== key) throw Error(t("versionConflict"));
            const stored = group && group.entries.find(entry => entry.key === key);
            if (stored && stored.digest !== data.digest) throw Error(t("conflict"));
            const [server, sid, id] = JSON.parse(key);
            const requestId = System.RandomId();
            const request = { requestId, thread: note.id, key, intent, baseRevision: data.digest };
            const list = requests.Get();
            write(requests, [...list, request]);
            if (!Browser.StageArtifactReview(sid, server, id, note.target, note.text, requestId, data.digest, intent, delivery)) {
                write(requests, list);
                throw Error(t("failedStage"));
            }
        });
    }

    function finish(args, context) {
        const request = args.results?.[0]?.requestId;
        if (typeof request !== "string" || !request) throw Error("invalid_batch");
        const turn = Browser.ArtifactReviewTurn(request);
        if (!turn || turn.session !== context.sessionId || !turn.items.length) throw Error("missing_review_turn");
        const key = JSON.stringify([turn.server, turn.session, args.artifactId]);
        const staged = requests.Get();
        const items = turn.items;
        for (const item of items) {
            if (item.artifactId !== args.artifactId || item.baseRevision !== args.baseRevision
                || !staged.some(r => r.key === key && r.requestId === item.requestId
                    && r.intent === item.intent && r.baseRevision === item.baseRevision)) throw Error("invalid_binding");
        }
        if (new Set(items.map(item => item.requestId)).size !== items.length) throw Error("duplicate_request");
        const results = checked_results(items, args);
        const id = items[0].requestId;
        const hash = Browser.ArtifactDigest(JSON.stringify([results, digest("", args.replace || {})]));
        const current = proposals.Get();
        const existing = current.find(p => p.id === id && p.key === key);
        if (existing) {
            if (existing.hash !== hash || existing.message !== turn.message) throw Error("conflict");
            return { status: existing.status, proposalId: id };
        }
        const status = results.some(r => r.outcome === "changed") ? "proposed" : "answered";
        write(proposals, [...current, {
            id, key, message: turn.message, hash, status, base: args.baseRevision, results, replace: args.replace || {},
        }]);
        return { status, proposalId: id };
    }

    ctx.AddMcpTool({
        name: "overtune_artifact_finish",
        description: "Return one result per Overtune review request from one submitted message, even after follow-ups. Never mix messages. Propose complete changed text files in replace, not a patch. Only the user may save a new local copy. Never call artifact_update for a review.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["artifactId", "baseRevision", "results"],
            properties: {
                artifactId: { type: "string" }, baseRevision: { type: "string" },
                replace: { type: "object", additionalProperties: { type: "string" } },
                results: { type: "array", items: {
                    type: "object", additionalProperties: false, required: ["requestId", "outcome", "text"],
                    properties: { requestId: { type: "string" }, outcome: { type: "string", enum: OUTCOMES }, text: { type: "string" } },
                } },
            },
        },
        call: finish,
    });

    function family(key) {
        return versions.Get().find(group => group.entries.some(entry => entry.key === key));
    }

    function group_items(server, items) {
        const item_key = item => JSON.stringify([server, item.sessionID, item.id]);
        const hidden = new Set();
        const available = new Set(items.map(item => item_key(item)));
        for (const group of versions.Get()) {
            const visible = group.entries.filter(entry => available.has(entry.key));
            for (const old of visible.slice(0, -1)) hidden.add(old.key);
        }
        return items.filter(item => !hidden.has(item_key(item)));
    }

    function status(id, value) {
        write(proposals, proposals.Get().map(p => p.id === id
            ? { ...p, status: value, replace: value === "saved" || value === "declined" ? {} : p.replace } : p));
    }

    function save_copy(key, proposal) {
        const before = family(key);
        const head = group => group ? group.entries[group.entries.length - 1].key : key;
        const operation = head(before);
        perform(operation, async () => {
            if (!await Dialog.ConfirmAsync({ title: t("saveVersion"), body: t("copyInfo"), confirmLabel: t("saveVersion") })) return;
            const base = await read(key);
            const session = session_for(key);
            const group = family(key);
            const stored = group && group.entries.find(e => e.key === key);
            if (operation !== head(group) || (stored && base.digest !== stored.digest)
                || (proposal && (proposal.base !== base.digest || operation !== key
                    || !proposals.Get().some(p => p.id === proposal.id && p.status === "proposed")))) throw Error(t("conflict"));
            const files = { ...base.files, ...(proposal ? proposal.replace : {}) };
            const hash = digest(base.info.entry, files);
            if (proposal && hash === base.digest) throw Error(t("unchanged"));
            const paths = Object.keys(files);
            if (new Set(paths.map(p => p.toLowerCase())).size !== paths.length || paths.length > 512
                || JSON.stringify(files).length > LIMIT) throw Error(t("limit"));
            const first = { key, digest: base.digest, info: base.info };
            const entries = group ? group.entries : [first];
            const title = entries[0].info.title;
            if (JSON.stringify(versions.Get()).length + JSON.stringify(first).length * 2 > LIMIT - 4096) throw Error(t("limit"));
            if (proposal) status(proposal.id, "pending");
            const response = await Server.RequestAsync("POST", ROOT, {
                title, entry: base.info.entry, files, sessionID: session.id, provider: "local", visibility: "local",
            }, { server: session.serverId, directory: session.directory });
            const info = response.json && response.json.data;
            if (!response.ok || !owns(session, info) || info.id === base.info.id) {
                if (proposal && response.status >= 400 && response.status < 500) status(proposal.id, "proposed");
                throw Error(t("unknown"));
            }
            Server.Invalidate(ROOT);
            if (operation !== head(family(key))) throw Error(t("separate"));
            const next = { key: key_for(session, info.id), info, digest: hash, parent: key, slide: helpers.slide_for(key) };
            const groups = versions.Get().filter(g => !g.entries.some(e => e.key === key));
            write(versions, [...groups, { entries: [...entries, next] }]);
            if (proposal) status(proposal.id, "saved");
            const active = Sessions.Routed();
            if (active && active.id === session.id && active.serverId === session.serverId) open(active, info);
        });
    }

    function history(key, notes) {
        const group = family(key);
        const rows = [hint(t("copyInfo"))];
        if (group) {
            group.entries.forEach((entry, index) => {
                const label = "v" + (index + 1) + " · " + entry.info.title;
                if (entry.key === key) rows.push(hint(label + " · " + t("current")));
                else rows.push(toolbar_button(label, () => open(session_for(key), entry.info)));
            });
        }
        const latest = !group || group.entries[group.entries.length - 1].key === key;
        rows.push(toolbar_button(t(latest ? "saveVersion" : "restored"), () => save_copy(key, null)));
        for (const p of proposals.Get().filter(p => p.key === key).reverse()) {
            rows.push(hint(t(p.status)));
            for (const result of p.results) rows.push(ui.text(result.text, { wrap: true, selectable: true, size: 13 }));
            if (p.status !== "proposed") continue;
            for (const path of Object.keys(p.replace)) {
                rows.push(hint(path));
                rows.push(ui.text(p.replace[path], { wrap: true, mono: true, selectable: true, size: 12 }));
            }
            rows.push(ui.row({ w: "full", gap: 6 }, [
                toolbar_button(t("saveVersion"), () => save_copy(key, p)),
                toolbar_button(t("decline"), () => status(p.id, "declined")),
            ]));
        }
        const earlier = notes.Get().filter(note => note.owner === key && (note.closed || note.x == null));
        if (earlier.length) rows.push(hint(t("legacy")));
        for (const note of earlier) {
            rows.push(ui.text(note.text, { wrap: true, selectable: true, size: 13 }));
            if (note.closed && note.x != null) rows.push(toolbar_button(t("reopen"), () => {
                notes.Set(notes.Get().map(item => item.id === note.id ? { ...item, closed: false } : item));
                refresh();
            }));
        }
        return column("artifact-history:" + key, rows);
    }

    function replies(note) {
        const ids = new Set(requests.Get().filter(r => r.key === note.owner && r.thread === note.id).map(r => r.requestId));
        const rows = [];
        for (const p of proposals.Get()) {
            if (p.key !== note.owner) continue;
            for (const result of p.results) {
                if (ids.has(result.requestId)) rows.push(hint(t(result.outcome === "failed" ? "notCompleted" : result.outcome) + " · " + result.text));
            }
        }
        return rows;
    }

    function label(key, title) {
        const group = family(key);
        if (!group) return title;
        return title + " · v" + (group.entries.findIndex(entry => entry.key === key) + 1);
    }

    function has_proposal(key) {
        return proposals.Get().some(item => item.key === key && item.status === "proposed");
    }

    function initial_slide(key) {
        return family(key)?.entries.find(item => item.key === key)?.slide;
    }

    return { stage, group_items, history, replies, label, has_proposal, initial_slide };
};
