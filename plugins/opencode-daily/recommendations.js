async function snapshot(Workspace, item, current) {
    if (!current()) throw new Error("Сменился проект");
    const stat = await Workspace.StatAsync(item.path);
    if (!current() || stat.isDir || stat.size > 1048576) throw new Error("Файл недоступен");
    if (!stat.exists) {
        if (item.create || item.path === "AGENTS.md") return null;
        throw new Error("Скилл не найден");
    }
    if (item.create) throw new Error("Скилл уже существует");
    const file = await Workspace.ReadFileAsync(item.path);
    if (!current() || typeof file.text !== "string" || file.text.includes("\ufffd")) throw new Error("Невозможно прочитать файл");
    return file.text;
}

async function preview(Workspace, item, current) {
    const before = await snapshot(Workspace, item, current);
    if (before?.includes(item.text)) throw new Error("Фрагмент уже добавлен");
    const separator = !before ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const addition = separator + item.text + "\n";
    const diff = (before ? before.trimEnd().split("\n").slice(-2).map(line => "  " + line).join("\n") + "\n" : "") +
        addition.trimEnd().split("\n").map(line => "+ " + line).join("\n");
    return { before, addition, diff, item };
}

async function apply(Workspace, change, current) {
    const before = await snapshot(Workspace, change.item, current);
    if (!current() || before !== change.before) throw new Error("Файл изменился");
    const result = await Workspace.WriteFileAsync(change.item.path, (before || "") + change.addition, { createDirs: before === null });
    if (!result.ok) throw new Error(result.error || "Запись не удалась");
}

module.exports = { preview, apply };
