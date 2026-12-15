module.exports = function nesting(ctx, tags, session_key, effective_updated) {
    const { Store, I18n, Toast, Dialog } = ctx.services;
    const layout = Store.Value("sessionLayout", {});
    const archive_children = Store.Value("archiveChildren", false);

    function project(session) {
        const id = session.projectId;
        return JSON.stringify([session.serverId, id && id !== "global" ? id : session.directory]);
    }

    function parent_of(tree, positions, key) {
        return positions[key]?.parent ?? tree.entries[key]?.fork_of;
    }

    function link(sessions, tree, by_tag) {
        const positions = layout.Get();
        for (const item of sessions.values()) {
            const { session, key } = item;
            item.agent = !!session.parentId && !tree.entries[key]?.fork_of;
            const parent = item.agent ? session_key({ serverId: session.serverId, id: session.parentId })
                : parent_of(tree, positions, key);
            const target = parent && sessions.get(parent);
            if (target && (item.agent || by_tag || project(session) === project(target.session))) {
                item.parent_key = parent;
                if (!target.children) target.children = [];
                target.children.push(item);
            }
            const position = positions[key];
            if (position?.rank != null && position.updated === session.updated &&
                effective_updated(session) <= position.at) item.rank = position.rank;
        }
    }

    function reject(reason) {
        Toast.Show({ variant: "error", title: I18n.T("nest." + reason) });
    }

    function invalid_project(catalog, source, target) {
        const moving = catalog?.sessions.get(source);
        return !catalog?.by_tag && moving && target && project(moving.session) !== project(target.session);
    }

    function place(catalog, event, target_key, group_id) {
        if (!catalog) return;
        const { sessions, groups, tree, by_tag } = catalog;
        const moving = sessions.get(event.data);
        const target = sessions.get(target_key);
        if (!moving || moving.agent || moving.session.draft || moving === target) return;
        if (target_key && (!target || target.agent || target.session.draft)) return;
        const group = groups.get(target ? target.group_id : group_id);
        if (!group) return;
        const destination = target || group.items[0];
        if (!by_tag && (!destination || invalid_project(catalog, event.data, destination))) {
            return reject("project");
        }
        const positions = layout.Get();
        const inside = target && event.placement === "inside";
        const parent = inside ? target.key : target?.parent_key || "";
        const seen = new Set([moving.key]);
        for (let key = parent; key; key = parent_of(tree, positions, key)) {
            if (seen.has(key)) return reject("cycle");
            seen.add(key);
        }
        const siblings = (parent ? sessions.get(parent).children || [] : group.items).filter(item => item !== moving);
        const index = target && !inside ? siblings.indexOf(target) + (event.placement === "after" ? 1 : 0) : 0;
        siblings.splice(index, 0, moving);
        positions[moving.key] = { parent };
        const top = siblings.reduce((max, item) => Math.max(max, effective_updated(item.session)), 0);
        siblings.forEach((item, i) => {
            if (item.agent) return;
            positions[item.key] = { ...positions[item.key], rank: top - i, updated: item.session.updated, at: effective_updated(item.session) };
        });
        if (by_tag && moving.group_id !== (target ? target.group_id : group_id)) tags.move(moving.key, target ? target.group_id : group_id);
        layout.Set(positions);
        return parent;
    }

    function forget(key) {
        const positions = layout.Get();
        let changed = false;
        for (const id of Object.keys(positions)) {
            if (id === key) delete positions[id];
            else if (positions[id].parent === key) positions[id] = { parent: "" };
            else continue;
            changed = true;
        }
        if (changed) layout.Set(positions);
    }

    async function archive_list(item) {
        if (!archive_children.Get() || !item?.children) return [];
        const children = [];
        function visit(node) {
            for (const child of node.children || []) {
                if (child.agent || child.session.draft) continue;
                visit(child);
                children.push(child.session);
            }
        }
        visit(item);
        if (!children.length) return [];
        const version = layout.Version();
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("nest.confirm", { count: children.length }),
            body: item.session.title + "\n" + children.slice(0, 5).map(s => s.title || s.id).join("\n"),
            confirmLabel: I18n.T("session.archive"),
        });
        if (confirmed && version !== layout.Version()) throw new Error(I18n.T("nest.changed"));
        return confirmed ? children : null;
    }

    return { layout, archive_children, link, place, forget, archive_list, invalid_project };
};
