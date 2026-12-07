// Pastas de comandos personalizados (espelho do src/utils/cmdFolders.js para o painel)

export const FOLDER_NAME_MAX = 30;

export function normalizeCmdFolderName(raw) {
	if (typeof raw !== "string") return null;
	const name = raw.trim().toLowerCase();
	if (!name || name.length > FOLDER_NAME_MAX) return null;
	if (!/^[\p{L}\p{N}_-]+$/u.test(name)) return null;
	return name;
}

export function cmdFolderName(folder) {
	if (!folder) return null;
	const name = typeof folder === "string" ? folder : folder.name;
	return typeof name === "string" && name.trim() ? name.trim().toLowerCase() : null;
}

export function cmdFolderOf(cmd) {
	return cmd ? cmdFolderName(cmd.folder) : null;
}

export function groupCustomCommandsByFolder(commands, folders) {
	const known = [];
	const seen = new Set();
	for (const folder of folders ?? []) {
		const name = cmdFolderName(folder);
		if (name && !seen.has(name)) {
			seen.add(name);
			known.push(name);
		}
	}

	const groups = new Map(known.map((name) => [name, []]));
	const root = [];

	for (const cmd of commands ?? []) {
		const folder = cmdFolderOf(cmd);
		if (folder && groups.has(folder)) groups.get(folder).push(cmd);
		else root.push(cmd);
	}

	return { groups, root };
}
