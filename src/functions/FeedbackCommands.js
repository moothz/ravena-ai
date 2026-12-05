/**
 * FeedbackCommands — comandos de feedback da comunidade para a equipe da Ravena.
 *
 * - !bug <mensagem>: reporta um bug (mínimo 30 caracteres).
 * - !sugestao <mensagem>: envia uma sugestão (mínimo 15 caracteres).
 *
 * O feedback é encaminhado para o chat administrativo do Telegram
 * (TelegramNotificationService — mesmo canal dos avisos de "Canal Temporariamente Pausado").
 * Quando enviado de um grupo, a mensagem inclui contexto extra para ajudar a achar o bug:
 * status do admin do usuário, grupos em comum e configurações do grupo (toggles do g-info).
 */

const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const TelegramNotificationService = require("../services/TelegramNotificationService");
const AdminUtils = require("../utils/AdminUtils");
const telemetry = require("../telemetry");
const { escapeHtml } = require("../utils/TelegramMarkupHelper");

const logger = new Logger("feedback-commands");
const database = Database.getInstance();
const adminUtils = AdminUtils.getInstance();

const MIN_BUG_CHARS = 30;
const MIN_SUGGESTION_CHARS = 15;
const TIMEZONE = "America/Sao_Paulo";
const MAX_COMMON_GROUPS = 20;
const MAX_MUTED_ITEMS = 15;

/**
 * Extrai a parte numérica/identificador de um JID (sem sufixo de domínio).
 * @param {string} id
 * @returns {string}
 */
function normalizeIdPart(id) {
	if (!id) return "";
	return String(id).split("@")[0].split(":")[0].trim();
}

/**
 * Formata o timestamp atual no fuso de São Paulo como "14:15 04/12/2026".
 * @param {Date} [date]
 * @returns {string}
 */
function formatFeedbackTimestamp(date = new Date()) {
	const hora = date.toLocaleTimeString("pt-BR", {
		timeZone: TIMEZONE,
		hour: "2-digit",
		minute: "2-digit",
		hour12: false
	});
	const data = date.toLocaleDateString("pt-BR", { timeZone: TIMEZONE });
	return `${hora} ${data}`;
}

/**
 * Trunca uma lista longa em texto com indicador de resto.
 * @param {Array} items
 * @param {number} max
 * @returns {string}
 */
function formatList(items, max = MAX_MUTED_ITEMS) {
	if (!Array.isArray(items) || items.length === 0) return "nenhum";
	const shown = items.slice(0, max).map((i) => escapeHtml(String(i)));
	const resto = items.length - shown.length;
	return resto > 0 ? `${shown.join(", ")} … (+${resto})` : shown.join(", ");
}

/**
 * Resolve o nome de exibição do bot que recebeu a mensagem.
 * @param {Object} bot
 * @returns {string}
 */
function getBotDisplayName(bot) {
	return bot?.nomeExibir || bot?.nome || bot?.instanceName || bot?.id || "bot";
}

/**
 * Busca os grupos em comum entre o usuário e os bots.
 * Prioriza a API do bot que recebeu a mensagem e usa os snapshots de membros
 * do banco de dados como fallback.
 * @param {Object} bot
 * @param {Object} message
 * @returns {Promise<string[]>} lista de JIDs de grupos
 */
async function findCommonGroups(bot, message) {
	const keys = new Set([message.author, message.authorAlt].map(normalizeIdPart).filter(Boolean));
	if (keys.size === 0) return [];

	// 1. API do bot receptor (contato → grupos em comum)
	try {
		if (typeof bot?.getContactById === "function") {
			const contact = await bot.getContactById(message.author);
			const groups = await contact?.getCommonGroups?.();
			if (Array.isArray(groups) && groups.length > 0) {
				return groups
					.map((g) => (typeof g === "string" ? g : g?.JID || g?.id || g?._serialized || ""))
					.filter(Boolean)
					.slice(0, MAX_COMMON_GROUPS);
			}
		}
	} catch (err) {
		logger.warn(`[findCommonGroups] Falha na API de grupos em comum: ${err.message}`);
	}

	// 2. Fallback: snapshots de membros/admins salvos no banco de grupos
	try {
		const rows = await database.dbAll("core", "SELECT id, members, admins FROM groups", []);
		const matches = [];
		for (const row of rows || []) {
			let pool = [];
			try {
				const members = row.members ? JSON.parse(row.members) : [];
				const admins = row.admins ? JSON.parse(row.admins) : [];
				pool = [
					...(Array.isArray(members) ? members : []),
					...(Array.isArray(admins) ? admins : [])
				];
			} catch {
				continue;
			}
			if (pool.some((m) => keys.has(normalizeIdPart(m)))) {
				matches.push(row.id);
				if (matches.length >= MAX_COMMON_GROUPS) break;
			}
		}
		return matches;
	} catch (err) {
		logger.warn(`[findCommonGroups] Falha no fallback do banco: ${err.message}`);
	}

	return [];
}

/**
 * Monta a seção "Configurações do grupo" (toggles úteis para debug de bugs).
 * Inclui o essencial do g-info: bot habilitado, prefixo, mutes e filtros principais.
 * @param {Object} group
 * @returns {string}
 */
function buildGroupSettingsSection(group) {
	if (!group) return "";
	const filters = group.filters || {};
	const lines = [
		`• Bot habilitado: ${group.paused ? "Não (pausado neste grupo)" : "Sim"}`,
		`• Prefixo: "${escapeHtml(String(group.prefix ?? "!"))}"`,
		`• Comandos sem prefixo: ${group.customIgnoresPrefix ? "Sim" : "Não"}`,
		`• Comandos mutados: ${formatList(group.mutedCommands)}`,
		`• Categorias mutadas: ${formatList(group.mutedCategories)}`,
		`• Banir spammers: ${group.banirSpammers ? "Sim" : "Não"}`,
		`• Filtro de links: ${filters.links ? "Sim" : "Não"}`,
		`• Filtro NSFW: ${filters.nsfw ? "Sim" : "Não"}`,
		`• Filtro de palavras: ${Array.isArray(filters.words) ? filters.words.length : 0}`,
		`• Interações automáticas: ${group.interact?.enabled ? "Sim" : "Não"}`
	];
	return `<b>Configurações do grupo:</b>\n${lines.join("\n")}`;
}

/**
 * Envia o feedback formatado para o chat administrativo do Telegram.
 * @param {Object} bot bot que recebeu a mensagem
 * @param {Object} message mensagem original
 * @param {Object} params
 * @param {"bug"|"sugestao"} params.tipo
 * @param {string} params.texto texto do usuário
 * @param {Object} [params.group] grupo já carregado pelo CommandHandler
 * @returns {Promise<{enviado: boolean, gruposComuns: string[]}>}
 */
async function sendFeedbackToTelegram(bot, message, { tipo, texto, group: groupPassado = null }) {
	const isGroup = Boolean(message.group);
	const userId = message.author || message.authorAlt || "desconhecido";
	const userName = message.authorName || message.name || message.pushName || "sem nome";
	const userNumber = String(userId).endsWith("@lid")
		? String(userId).split("@")[0]
		: normalizeIdPart(userId);

	let group = null;
	if (isGroup) {
		try {
			group = groupPassado ?? message.groupInfo ?? (await database.getGroup(message.group));
		} catch (err) {
			logger.warn(`[sendFeedbackToTelegram] Falha ao carregar grupo: ${err.message}`);
		}
	}

	const commonGroups = await telemetry.withSpan(
		"feedback common_groups",
		{ "ravena.feedback.tipo": tipo },
		() => findCommonGroups(bot, message)
	);

	// Cabeçalho
	let header = "";
	if (isGroup) {
		const groupLabel = group?.titulo || group?.name || "";
		header =
			`${tipo === "bug" ? "🐞 <b>Bug report</b>" : "💡 <b>Sugestão</b>"} ` +
			`de '${escapeHtml(userNumber)}' (${escapeHtml(userName)})` +
			(groupLabel
				? `, grupo '${escapeHtml(groupLabel)}' (<code>${escapeHtml(message.group)}</code>)`
				: `, grupo (<code>${escapeHtml(message.group)}</code>)`);
	} else {
		header =
			`${tipo === "bug" ? "🐞 <b>Bug report</b>" : "💡 <b>Sugestão</b>"} ` +
			`de '${escapeHtml(userNumber)}' (${escapeHtml(userName)}), no PV`;
	}

	const lines = [
		header,
		`🤖 Recebido pela '${escapeHtml(getBotDisplayName(bot))}' às ${formatFeedbackTimestamp()}`
	];

	// Contexto extra apenas em grupos
	if (isGroup) {
		let isAdmin = false;
		if (group) {
			try {
				isAdmin = await adminUtils.isAdmin(userId, group, null, bot);
			} catch (err) {
				logger.warn(`[sendFeedbackToTelegram] Falha ao verificar admin: ${err.message}`);
			}
		}
		lines.push(isAdmin ? "👑 Usuário é admin do grupo" : "Usuário não é admin do grupo");

		lines.push(
			`👥 Grupos em comum com o usuário: ${
				commonGroups.length > 0
					? commonGroups.map((g) => `<code>${escapeHtml(g)}</code>`).join(", ")
					: "nenhum encontrado"
			}`
		);

		// Configurações do grupo só entram no report de bug
		if (tipo === "bug" && group) {
			const settings = buildGroupSettingsSection(group);
			if (settings) lines.push(settings);
		}
	}

	lines.push(`<b>Mensagem do usuário:</b>\n"${escapeHtml(texto)}"`);

	const text = lines.join("\n\n");

	const result = await telemetry.withSpan(
		"feedback telegram.send",
		{ "ravena.feedback.tipo": tipo },
		async () => {
			const notifier = TelegramNotificationService.getInstance();
			return notifier.sendAlert(text, { parse_mode: "HTML" });
		}
	);

	if (!result?.success) {
		logger.error(
			`[sendFeedbackToTelegram] Falha ao enviar ${tipo} para o Telegram: ${result?.error || "desconhecido"}`
		);
	}

	return { enviado: Boolean(result?.success), gruposComuns: commonGroups };
}

/**
 * Processa um comando de feedback (!bug ou !sugestao).
 * @param {Object} bot
 * @param {Object} message
 * @param {Array} args
 * @param {Object} group
 * @param {Object} config
 * @returns {Promise<ReturnMessage>}
 */
async function handleFeedback(bot, message, args, group, config) {
	const texto = (args || []).join(" ").trim();

	telemetry.setAttrs({
		"ravena.feedback.tipo": config.tipo,
		"ravena.feedback.contexto": message.group ? "grupo" : "pv"
	});

	if (texto.length < config.minChars) {
		telemetry.setAttrs({
			"app.outcome": "rejected",
			"app.reject.reason": "mensagem_curta"
		});
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: config.mensagemCurta
		});
	}

	const { enviado } = await sendFeedbackToTelegram(bot, message, {
		tipo: config.tipo,
		texto,
		group
	});

	telemetry.setAttrs({ "ravena.feedback.telegram_sent": enviado ? 1 : 0 });

	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content: config.confirmacao
	});
}

const commands = [
	new Command({
		name: "bug",
		aliases: ["reportar-bug", "bug-report"],
		cooldown: 30,
		description: "Reporta um bug da Ravena para a equipe",
		usage: "!bug <descrição do bug (mín. 30 caracteres)>",
		category: "geral",
		needsArgs: true,
		minArgs: 1,
		method: async (bot, message, args, group) =>
			handleFeedback(bot, message, args, group, {
				tipo: "bug",
				minChars: MIN_BUG_CHARS,
				mensagemCurta:
					`❌ Descreva o bug com pelo menos ${MIN_BUG_CHARS} caracteres para ajudar a equipe a reproduzir.\n` +
					"Uso: `!bug <descrição do bug>`",
				confirmacao: "🐛 Bug reportado com sucesso! Obrigado por ajudar a melhorar a Ravena."
			})
	}),
	new Command({
		name: "sugestao",
		aliases: ["suggest"],
		cooldown: 30,
		description: "Envia uma sugestão de melhoria para a Ravena",
		usage: "!sugestao <sua sugestão (mín. 15 caracteres)>",
		category: "geral",
		needsArgs: true,
		minArgs: 1,
		method: async (bot, message, args, group) =>
			handleFeedback(bot, message, args, group, {
				tipo: "sugestao",
				minChars: MIN_SUGGESTION_CHARS,
				mensagemCurta:
					`❌ Escreva sua sugestão com pelo menos ${MIN_SUGGESTION_CHARS} caracteres.\n` +
					"Uso: `!sugestao <sua sugestão>`",
				confirmacao: "💡 Sugestão enviada para a equipe! Obrigado pela ideia."
			})
	})
];

module.exports = { commands };
