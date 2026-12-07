/**
 * cmdFolders.js
 * Helpers compartilhados para "pastas" de comandos personalizados do grupo.
 *
 * Uma pasta é apenas um agrupador de exibição: o comando personalizado continua
 * sendo disparado pelo mesmo gatilho, só aparece agrupado no !cmd-grupo e no
 * painel web (!g-painel). O vínculo vive no campo `folder` do próprio comando
 * (persistido no json_data de custom_commands) e a lista de pastas do grupo em
 * custom_command_folders.
 */

const FOLDER_NAME_MAX = 30;
// Sem espaços: nomes simples casam direto com `!cmd-grupo <pasta>`
const FOLDER_NAME_RE = /^[\p{L}\p{N}_-]+$/u;

/**
 * Normaliza um nome de pasta (minúsculas, sem espaços nas pontas).
 * @param {*} raw valor digitado pelo usuário
 * @returns {string|null} nome normalizado ou null se inválido
 */
function normalizeCmdFolderName(raw) {
	if (typeof raw !== "string") return null;
	const name = raw.trim().toLowerCase();
	if (!name) return null;
	if (name.length > FOLDER_NAME_MAX) return null;
	if (!FOLDER_NAME_RE.test(name)) return null;
	return name;
}

/**
 * Extrai o nome de uma pasta de uma linha vinda do banco (ou de string avulsa).
 * @param {Object|string} folder
 * @returns {string|null}
 */
function cmdFolderName(folder) {
	if (!folder) return null;
	const name = typeof folder === "string" ? folder : folder.name;
	return typeof name === "string" && name.trim() ? name.trim().toLowerCase() : null;
}

/**
 * Pega o nome da pasta de um comando personalizado (ou null).
 * @param {Object} cmd
 * @returns {string|null}
 */
function cmdFolderOf(cmd) {
	return cmd ? cmdFolderName(cmd.folder) : null;
}

/**
 * Agrupa comandos personalizados por pasta.
 * Comandos sem pasta, ou com pasta que não existe mais na lista, vão para "root".
 * @param {Array<Object>} commands
 * @param {Array<Object|string>} folders ordem de exibição das pastas
 * @returns {{ groups: Map<string, Array<Object>>, root: Array<Object> }}
 */
function groupCustomCommandsByFolder(commands, folders) {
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

module.exports = {
	FOLDER_NAME_MAX,
	normalizeCmdFolderName,
	cmdFolderName,
	cmdFolderOf,
	groupCustomCommandsByFolder
};
