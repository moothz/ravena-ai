/**
 * FeedbackCommands — comandos de feedback da comunidade para a equipe da Ravena.
 *
 * - !bug <mensagem>: reporta um bug (mínimo 30 caracteres).
 * - !sugestao <mensagem>: envia uma sugestão (mínimo 15 caracteres).
 *   Alias escondido: !sugestão.
 * - !duvida <mensagem>: tira uma dúvida sobre o grupo ou o bot (mínimo 15
 *   caracteres). Alias escondido: !dúvida.
 * - !sugestoes: lista os feedbacks (bugs, sugestões e dúvidas) que o usuário
 *   enviou, com o status de cada um (aguardando / em análise / atendida / recusada) e o
 *   link do PR quando houver.
 *
 * Todo feedback é gravado no SQLite dedicado (FeedbackStore — feedback.db) e
 * encaminhado para o grupo de sugestões do Telegram (TELEGRAM_GRUPO_SUGESTOES).
 * Sem o grupo configurado, cai no chat administrativo atual sem botões.
 * No grupo de sugestões a mensagem leva os botões "Atendido" e "Recusado"
 * (tratados em TelegramNotificationService.handleCallbackQuery).
 * Quando enviado de um grupo, a mensagem inclui contexto extra para ajudar a
 * achar o bug: status do admin do usuário, grupos em comum e toggles do g-info.
 * A seção de configurações do grupo só entra no report de bug.
 */

const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const TelegramNotificationService = require("../services/TelegramNotificationService");
const FeedbackStore = require("../services/FeedbackStore");
const FeedbackTriageService = require("../services/FeedbackTriageService");
const { MAX_MEDIA_BYTES, classifyMediaMime } = FeedbackStore;
const AdminUtils = require("../utils/AdminUtils");
const telemetry = require("../telemetry");
const { escapeHtml } = require("../utils/TelegramMarkupHelper");

const logger = new Logger("feedback-commands");
const database = Database.getInstance();
const adminUtils = AdminUtils.getInstance();

const MIN_BUG_CHARS = 30;
const MIN_SUGGESTION_CHARS = 15;
const MIN_DUVIDA_CHARS = 15;
const TIMEZONE = "America/Sao_Paulo";
const MAX_COMMON_GROUPS = 20;
const MAX_MUTED_ITEMS = 15;
const MAX_LISTED_FEEDBACKS = 10;
const TELEGRAM_MAX_CAPTION = 1024;
const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MB (limite do sendPhoto no Telegram)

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
 * Prioriza a API do bot que recebeu a mensagem (via bot.client.getContactById)
 * e usa os snapshots de membros do banco de dados como fallback.
 * Quando a mensagem veio de um grupo, o grupo de origem sempre entra na lista.
 * @param {Object} bot
 * @param {Object} message
 * @returns {Promise<string[]>} lista de JIDs de grupos
 */
async function findCommonGroups(bot, message) {
	const keys = new Set([message.author, message.authorAlt].map(normalizeIdPart).filter(Boolean));
	const origem = message.group || null;
	const finalizar = (groups) => {
		const clean = (Array.isArray(groups) ? groups : []).filter(Boolean);
		if (origem && !clean.includes(origem)) clean.unshift(origem);
		return clean.slice(0, MAX_COMMON_GROUPS);
	};

	// 1. API do bot receptor (contato → grupos em comum). O wrapper expõe o método
	// em bot.client.getContactById (WhatsAppBotGo) e em bot.getContactById em stubs.
	try {
		const contactFn = bot?.client?.getContactById || bot?.getContactById;
		if (typeof contactFn === "function") {
			const contact = await contactFn.call(bot.client || bot, message.author);
			const groups = await contact?.getCommonGroups?.();
			if (Array.isArray(groups) && groups.length > 0) {
				return finalizar(
					groups
						.map((g) => (typeof g === "string" ? g : g?.JID || g?.id || g?._serialized || ""))
						.filter(Boolean)
				);
			}
		}
	} catch (err) {
		logger.warn(`[findCommonGroups] Falha na API de grupos em comum: ${err.message}`);
	}

	// 2. Fallback: snapshots de membros/admins salvos no banco de grupos
	if (keys.size === 0) return finalizar([]);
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
		return finalizar(matches);
	} catch (err) {
		logger.warn(`[findCommonGroups] Falha no fallback do banco: ${err.message}`);
	}

	return finalizar([]);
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
 * Monta o corpo HTML do feedback para o Telegram (sem o botão, que vai no reply_markup).
 * @param {Object} bot bot que recebeu a mensagem
 * @param {Object} message mensagem original
 * @param {Object} params
 * @param {"bug"|"sugestao"|"duvida"} params.tipo
 * @param {string} params.texto texto do usuário
 * @param {Object} [params.group] grupo já carregado pelo CommandHandler
 * @param {number} [params.feedbackId] id no feedback.db (vira "#id" no cabeçalho)
 * @returns {Promise<string>}
 */
async function buildFeedbackTelegramText(
	bot,
	message,
	{ tipo, texto, group: groupPassado = null, feedbackId = null }
) {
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
			logger.warn(`[buildFeedbackTelegramText] Falha ao carregar grupo: ${err.message}`);
		}
	}

	const commonGroups = await telemetry.withSpan(
		"feedback common_groups",
		{ attributes: { "ravena.feedback.tipo": tipo } },
		() => findCommonGroups(bot, message)
	);

	// Cabeçalho
	const idTag = feedbackId ? ` #${feedbackId}` : "";
	const headerMeta = feedbackHeaderMeta(tipo);
	let header = "";
	if (isGroup) {
		const groupLabel = group?.titulo || group?.name || "";
		header =
			`${headerMeta.emoji} <b>${headerMeta.label}</b>${idTag} ` +
			`de '${escapeHtml(userNumber)}' (${escapeHtml(userName)})` +
			(groupLabel
				? `, grupo '${escapeHtml(groupLabel)}' (<code>${escapeHtml(message.group)}</code>)`
				: `, grupo (<code>${escapeHtml(message.group)}</code>)`);
	} else {
		header =
			`${headerMeta.emoji} <b>${headerMeta.label}</b>${idTag} ` +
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
				logger.warn(`[buildFeedbackTelegramText] Falha ao verificar admin: ${err.message}`);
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

	return lines.join("\n\n");
}

/**
 * Baixa o objeto de mídia de uma mensagem (própria ou citada), se disponível.
 * @param {Object} msg
 * @returns {Promise<Object|null>}
 */
async function downloadMediaObject(msg) {
	if (!msg) return null;
	if (msg.content && typeof msg.content === "object" && msg.content.data) {
		return msg.content;
	}
	try {
		if (typeof msg.downloadMedia === "function") {
			return await msg.downloadMedia();
		}
		if (typeof msg.origin?.downloadMedia === "function") {
			return await msg.origin.downloadMedia();
		}
	} catch (err) {
		logger.warn(`[extractFeedbackMedia] Falha ao baixar mídia: ${err.message}`);
	}
	return null;
}

/**
 * Extrai imagem ou vídeo anexado na própria mensagem (legenda) ou na mensagem citada (reply).
 * Ignora silenciosamente outros tipos de mídia (áudio, documento, etc.).
 * @param {Object} message
 * @returns {Promise<{media: {buffer: Buffer, mimetype: string, kind: "image"|"video", size: number, source: "caption"|"quote"}|null, rejectedReason: string|null}>}
 */
async function extractFeedbackMedia(message) {
	if (!message) return { media: null, rejectedReason: null };

	let rawMedia = null;
	let sourceType = null;
	let source = null;

	// 1. Mídia na própria mensagem (comando na legenda de imagem/vídeo)
	if (message.hasMedia || message.type === "image" || message.type === "video") {
		rawMedia = await downloadMediaObject(message);
		if (rawMedia) {
			sourceType = message.type;
			source = "caption";
		}
	}

	// 2. Fallback: mídia na mensagem citada (comando em resposta a imagem/vídeo)
	if (!rawMedia && typeof message.origin?.getQuotedMessage === "function") {
		try {
			const quoted = await message.origin.getQuotedMessage();
			if (quoted && (quoted.hasMedia || quoted.type === "image" || quoted.type === "video")) {
				rawMedia = await downloadMediaObject(quoted);
				if (rawMedia) {
					sourceType = quoted.type;
					source = "quote";
				}
			}
		} catch (err) {
			logger.warn(`[extractFeedbackMedia] Falha ao ler mensagem citada: ${err.message}`);
		}
	}

	if (!rawMedia) return { media: null, rejectedReason: null };

	const mimetype = String(
		rawMedia.mimetype ||
			(sourceType === "video" ? "video/mp4" : sourceType === "image" ? "image/jpeg" : "")
	)
		.split(";")[0]
		.trim()
		.toLowerCase();
	const kind = classifyMediaMime(mimetype);
	if (!kind) return { media: null, rejectedReason: null };

	let buffer = null;
	if (Buffer.isBuffer(rawMedia.data)) {
		buffer = rawMedia.data;
	} else if (typeof rawMedia.data === "string" && rawMedia.data.length > 0) {
		const cleanB64 = rawMedia.data.replace(/^data:[^;]+;base64,/i, "");
		buffer = Buffer.from(cleanB64, "base64");
	}

	if (!buffer || buffer.length === 0) return { media: null, rejectedReason: null };

	if (buffer.length > MAX_MEDIA_BYTES) {
		return { media: null, rejectedReason: "midia_muito_grande" };
	}

	return {
		media: {
			buffer,
			mimetype: mimetype || (kind === "video" ? "video/mp4" : "image/jpeg"),
			kind,
			size: buffer.length,
			source
		},
		rejectedReason: null
	};
}

/**
 * Envia o feedback formatado para o Telegram.
 * Com TELEGRAM_GRUPO_SUGESTOES definido, vai para o grupo de sugestões com os
 * botões "Atendido"/"Recusado"; sem ele, cai no chat administrativo atual sem botões.
 * Quando há anexo (imagem/vídeo):
 * - Se o texto cabe em 1024 caracteres, envia mídia com o texto na legenda e os botões.
 * - Se o texto passa de 1024 caracteres, envia o texto com botões e a mídia em reply.
 * @param {Object} bot bot que recebeu a mensagem
 * @param {Object} message mensagem original
 * @param {Object} params
 * @param {"bug"|"sugestao"|"duvida"} params.tipo
 * @param {string} params.texto texto do usuário
 * @param {Object} [params.group] grupo já carregado pelo CommandHandler
 * @param {number} [params.feedbackId] id no feedback.db
 * @param {Object} [params.media] anexo salvo ({ buffer, file, mimetype, kind, size })
 * @returns {Promise<{enviado: boolean, chatId: string|null, messageId: number|null, comBotoes: boolean}>}
 */
async function sendFeedbackToTelegram(
	bot,
	message,
	{ tipo, texto, group: groupPassado = null, feedbackId = null, media = null }
) {
	const text = await buildFeedbackTelegramText(bot, message, {
		tipo,
		texto,
		group: groupPassado,
		feedbackId
	});

	const sugestoesChat = (process.env.TELEGRAM_GRUPO_SUGESTOES || "").trim() || null;
	const options = { parse_mode: "HTML" };
	if (sugestoesChat && feedbackId) {
		options.reply_markup = {
			inline_keyboard: [
				[
					{ text: "✅ Atendido", callback_data: `fb_atender:${feedbackId}` },
					{ text: "❌ Recusado", callback_data: `fb_rejeitar:${feedbackId}` }
				]
			]
		};
	}

	const result = await telemetry.withSpan(
		"feedback telegram.send",
		{
			attributes: {
				"ravena.feedback.tipo": tipo,
				"ravena.feedback.alvo": sugestoesChat ? "grupo" : "admin",
				"ravena.feedback.has_media": media ? 1 : 0,
				"ravena.feedback.media_kind": media?.kind || "none"
			}
		},
		async () => {
			const notifier = TelegramNotificationService.getInstance();
			const sendText = (msgText, opts) =>
				sugestoesChat
					? notifier.sendNotification(sugestoesChat, msgText, opts)
					: notifier.sendAlert(msgText, opts);

			if (!media || !Buffer.isBuffer(media.buffer)) {
				return sendText(text, options);
			}

			const targetChat =
				sugestoesChat || notifier.chatId || process.env.HEALTH_CHECK_TELEGRAM_CHAT_ID;
			const mediaPayload = {
				buffer: media.buffer,
				filename: media.file || (media.kind === "video" ? "anexo.mp4" : "anexo.jpg"),
				mimetype: media.mimetype
			};
			const sendMediaFn = (caption, opts) => {
				if (media.kind === "video") {
					return notifier.sendVideo(targetChat, mediaPayload, caption, opts);
				}
				if (media.size > TELEGRAM_MAX_PHOTO_BYTES) {
					return notifier.sendDocument(targetChat, mediaPayload, caption, opts);
				}
				return notifier.sendPhoto(targetChat, mediaPayload, caption, opts);
			};

			// Se o texto cabe no limite de caption do Telegram (1024 chars), envia tudo junto
			if (text.length <= TELEGRAM_MAX_CAPTION) {
				const mediaRes = await sendMediaFn(text, options);
				if (mediaRes?.success) return mediaRes;
				logger.warn(
					`[sendFeedbackToTelegram] Falha ao enviar mídia com caption (${mediaRes?.error || "erro"}); fazendo fallback para texto.`
				);
				return sendText(
					`${text}\n\n📎 <i>Anexo salvo no painel /admin (falha ao enviar mídia ao Telegram).</i>`,
					options
				);
			}

			// Texto longo (> 1024 chars): envia texto com botões e a mídia como reply
			const textRes = await sendText(text, options);
			if (textRes?.success) {
				const idTag = feedbackId ? ` #${feedbackId}` : "";
				const kindLabel = media.kind === "video" ? "vídeo" : "imagem";
				const mediaRes = await sendMediaFn(`📎 Anexo do feedback${idTag} (${kindLabel})`, {
					parse_mode: "HTML",
					reply_to_message_id: textRes.messageId || undefined
				});
				if (!mediaRes?.success) {
					logger.warn(
						`[sendFeedbackToTelegram] Falha ao enviar mídia em reply: ${mediaRes?.error || "erro"}`
					);
				}
			}
			return textRes;
		}
	);

	if (!result?.success) {
		logger.error(
			`[sendFeedbackToTelegram] Falha ao enviar ${tipo} para o Telegram: ${result?.error || "desconhecido"}`
		);
	}

	return {
		enviado: Boolean(result?.success),
		chatId: result?.success ? sugestoesChat || null : null,
		messageId: result?.messageId || null,
		texto: text,
		comBotoes: Boolean(sugestoesChat && feedbackId && result?.success)
	};
}

/**
 * Processa um comando de feedback (!bug, !sugestao ou !duvida).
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

	const extracted = await extractFeedbackMedia(message);
	if (extracted.rejectedReason === "midia_muito_grande") {
		telemetry.setAttrs({
			"app.outcome": "rejected",
			"app.reject.reason": "midia_muito_grande"
		});
		const maxMb = Math.round(MAX_MEDIA_BYTES / (1024 * 1024));
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: `❌ O arquivo anexado é muito grande. Envie uma imagem ou vídeo de até ${maxMb} MB.`
		});
	}

	const isGroup = Boolean(message.group);
	let groupData = null;
	if (isGroup) {
		try {
			groupData = group ?? message.groupInfo ?? (await database.getGroup(message.group));
		} catch {}
	}

	const store = FeedbackStore.getInstance(database);

	// 1. Grava no feedback.db (o id vira a referência "#N" usada pela equipe)
	const registro = await store.create({
		tipo: config.tipo,
		userKey: message.author || message.authorAlt,
		userAlt: message.authorAlt || null,
		userJid: message.author || null,
		userName: message.authorName || message.name || message.pushName || null,
		platform: bot.useTelegram ? "telegram" : bot.useDiscord ? "discord" : "whatsapp",
		botId: bot.id || bot.nome || null,
		grupoJid: isGroup ? message.group : null,
		grupoTitulo: groupData?.titulo || groupData?.name || null,
		contexto: isGroup ? "grupo" : "pv",
		texto
	});
	const feedbackId = registro?.id || null;
	telemetry.setAttrs({ "ravena.feedback.id": feedbackId || 0 });

	// 1.5. Se houver imagem/vídeo (legenda ou reply), persiste no disco e vincula ao registro
	let savedMedia = null;
	if (extracted.media && feedbackId) {
		savedMedia = await store.saveMedia(feedbackId, extracted.media);
	}
	telemetry.setAttrs({
		"ravena.feedback.has_media": savedMedia ? 1 : 0,
		"ravena.feedback.media_kind": savedMedia?.kind || "none"
	});

	// 1.8. Triagem em background (fire-and-forget): dispara a análise da colocação
	// do usuário (LLMService ou Hermes, via FEEDBACK_TRIAGEM_MOTOR) que preenche o
	// campo "triagem" do registro. NÃO é aguardada: o fluxo do comando segue (e
	// responde ao usuário) sem travar nem ser interrompido pela triagem; erros
	// viram apenas log/telemetria dentro do serviço.
	FeedbackTriageService.getInstance().triagizar(
		savedMedia
			? { ...registro, media_file: savedMedia.file, media_kind: savedMedia.kind }
			: registro,
		{ parentSpan: telemetry.activeSpan() }
	);

	// 2. Encaminha para o Telegram (grupo de sugestões com botões, ou chat admin)
	const {
		enviado,
		chatId,
		messageId,
		texto: textoTelegram
	} = await sendFeedbackToTelegram(bot, message, {
		tipo: config.tipo,
		texto,
		group: groupData,
		feedbackId,
		media: savedMedia ? { ...savedMedia, buffer: extracted.media.buffer } : null
	});

	if (feedbackId && chatId && messageId) {
		await store.setTelegramMessage(feedbackId, chatId, messageId, textoTelegram || null);
	}

	telemetry.setAttrs({ "ravena.feedback.telegram_sent": enviado ? 1 : 0 });

	// O feedback #70 pediu o ID na confirmação: "💡 Sugestão #12 enviada…".
	// {id} vira " #12" quando o store gravou o registro, ou "" em fallback.
	const idTag = feedbackId ? ` #${feedbackId}` : "";
	const baseConfirm =
		savedMedia && config.confirmacaoComAnexo ? config.confirmacaoComAnexo : config.confirmacao;

	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content: baseConfirm.replaceAll("{id}", idTag)
	});
}

/**
 * Rótulo e emoji do cabeçalho do feedback no Telegram, por tipo.
 * @param {"bug"|"sugestao"|"duvida"} tipo
 * @returns {{emoji: string, label: string}}
 */
function feedbackHeaderMeta(tipo) {
	if (tipo === "bug") return { emoji: "🐞", label: "Bug report" };
	if (tipo === "duvida") return { emoji: "❓", label: "Dúvida" };
	return { emoji: "💡", label: "Sugestão" };
}

/**
 * Rótulo de status para listagem ao usuário.
 * @param {Object} row linha do feedback.db
 * @returns {string}
 */
function statusLabel(row) {
	if (row.status === "atendida") return "✅ Atendida";
	if (row.status === "recusada") return "❌ Recusada";
	if (row.status === "cancelada") return "🚫 Cancelada";
	if (row.status === "em_analise") return "⏳ Em análise";
	return "🕐 Aguardando";
}

/**
 * Processa o !sugestoes: lista os feedbacks do usuário com status e PR.
 * @param {Object} bot
 * @param {Object} message
 * @returns {Promise<ReturnMessage>}
 */
async function handleListarFeedbacks(bot, message) {
	telemetry.setAttrs({
		"ravena.feedback.contexto": message.group ? "grupo" : "pv"
	});

	const keys = [message.author, message.authorAlt].filter(Boolean);
	const rows = await FeedbackStore.getInstance(database).listByUserKeys(keys, MAX_LISTED_FEEDBACKS);

	if (!rows || rows.length === 0) {
		telemetry.setAttrs({
			"app.outcome": "rejected",
			"app.reject.reason": "sem_feedbacks"
		});
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content:
				"📭 Você ainda não enviou sugestões, bugs nem dúvidas.\n" +
				"Use `!sugestao <sua ideia>`, `!bug <descrição>` ou `!duvida <sua dúvida>` e eles aparecem aqui."
		});
	}

	const lines = rows.map((row) => {
		const icone = row.tipo === "bug" ? "🐞" : row.tipo === "duvida" ? "❓" : "💡";
		const mediaTag = row.media_file ? (row.media_kind === "video" ? " 🎬" : " 🖼️") : "";
		const resumo = row.texto.length > 60 ? `${row.texto.slice(0, 60).trim()}…` : row.texto;
		let linha = `#${row.id} ${icone}${mediaTag} "${resumo}" — ${statusLabel(row)}`;
		if (row.comentario) linha += `\n   💬 ${row.comentario}`;
		if (row.status === "atendida" && row.pr_url) linha += `\n   🔗 PR: ${row.pr_url}`;
		return linha;
	});

	telemetry.setAttrs({ "app.outcome": "ok", "ravena.feedback.listados": rows.length });

	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content:
			`📋 <b>Suas sugestões, bugs e dúvidas</b> (últimos ${rows.length}):\n\n` +
			lines.join("\n") +
			`\n\nAcompanhe tudo no hub: mande !hub no privado.`
	});
}

/**
 * Monta o texto que a Ravena envia ao usuário quando um feedback é resolvido
 * (usado pelo TelegramNotificationService nos botões e no modo manual).
 * @param {Object} row linha do feedback.db
 * @param {Object} [info] desfecho opcional (prUrl, prTitulo, prDescricao, resolvidaPor)
 * @returns {string}
 */
function buildResolutionUserText(row, info = {}) {
	const icone = row.tipo === "bug" ? "🐞" : row.tipo === "duvida" ? "❓" : "💡";
	const tipoLabel = row.tipo === "bug" ? "Bug" : row.tipo === "duvida" ? "Dúvida" : "Sugestão";
	const resumo = row.texto.length > 300 ? `${row.texto.slice(0, 300).trim()}…` : row.texto;

	let texto =
		`${icone} <b>${tipoLabel} #${row.id} — ${
			row.status === "atendida"
				? "Atendida! ✅"
				: row.status === "cancelada"
					? "Cancelada 🚫"
					: "Recusada ❌"
		}</b>\n\n` + `Sua mensagem:\n"${resumo}"\n\n`;

	const comentario = info.comentario || row.comentario;
	const ehDuvida = row.tipo === "duvida";

	if (row.status === "atendida") {
		const prUrl = info.prUrl || row.pr_url;
		const prTitulo = info.prTitulo || row.pr_titulo;
		const prDescricao = info.prDescricao || row.pr_descricao;
		if (prUrl) {
			texto += ehDuvida
				? "A equipe respondeu sua dúvida. Dá uma olhada no PR:\n"
				: "A equipe atendeu sua sugestão. Dá uma olhada no PR:\n";
			texto += `${prUrl}\n`;
			if (prTitulo) texto += `\n<b>${prTitulo}</b>\n`;
			if (prDescricao) {
				const desc =
					prDescricao.length > 600 ? `${prDescricao.slice(0, 600).trim()}…` : prDescricao;
				texto += `\n${desc}\n`;
			}
			texto += "\nToque no link para ver os detalhes completos.";
		} else {
			texto += ehDuvida
				? "A equipe respondeu sua dúvida. O link do PR aparece aqui e no hub quando a equipe postar."
				: "A equipe atendeu sua sugestão. O link do PR aparece aqui e no hub quando a equipe postar.";
		}
		if (comentario) texto += `\n\n💬 <b>Comentário da equipe:</b> ${comentario}`;
	} else if (row.status === "cancelada") {
		texto +=
			"Este feedback foi cancelado por você — ele fica registrado como cancelado, sem punição.";
		if (comentario) texto += `\n\n💬 <b>Observação:</b> ${comentario}`;
	} else {
		texto += ehDuvida
			? "Dessa vez a equipe não vai responder. Obrigado por perguntar — toda dúvida ajuda!"
			: "Dessa vez a equipe não vai atender. Obrigado por mandar — toda ideia ajuda!";
		if (comentario) texto += `\n\n💬 <b>Motivo:</b> ${comentario}`;
	}

	texto += "\n\nAcompanhe seus feedbacks em !sugestoes ou no hub (!hub).";
	return texto;
}

const commands = [
	new Command({
		name: "bug",
		aliases: ["reportar-bug", "bug-report"],
		cooldown: 30,
		description: "Reporta um bug da Ravena para a equipe (aceita imagem/vídeo na legenda ou reply)",
		usage:
			"!bug <descrição do bug (mín. 30 caracteres)> (opcional: legenda/reply de imagem ou vídeo)",
		category: "geral",
		needsArgs: true,
		minArgs: 1,
		method: async (bot, message, args, group) =>
			handleFeedback(bot, message, args, group, {
				tipo: "bug",
				minChars: MIN_BUG_CHARS,
				mensagemCurta:
					`❌ Descreva o bug com pelo menos ${MIN_BUG_CHARS} caracteres para ajudar a equipe a reproduzir.\n` +
					"Uso: `!bug <descrição do bug>` (também pode mandar na legenda ou respondendo a uma imagem/vídeo)",
				confirmacao: "🐛 Bug{id} reportado com sucesso! Obrigado por ajudar a melhorar a Ravena.",
				confirmacaoComAnexo:
					"🐛 Bug{id} reportado com anexo com sucesso! Obrigado por ajudar a melhorar a Ravena."
			})
	}),
	new Command({
		name: "sugestao",
		aliases: ["suggest", "sugestão"],
		hiddenAliases: ["sugestão"],
		cooldown: 30,
		description:
			"Envia uma sugestão de melhoria para a Ravena (aceita imagem/vídeo na legenda ou reply)",
		usage:
			"!sugestao <sua sugestão (mín. 15 caracteres)> (opcional: legenda/reply de imagem ou vídeo)",
		category: "geral",
		needsArgs: true,
		minArgs: 1,
		method: async (bot, message, args, group) =>
			handleFeedback(bot, message, args, group, {
				tipo: "sugestao",
				minChars: MIN_SUGGESTION_CHARS,
				mensagemCurta:
					`❌ Escreva sua sugestão com pelo menos ${MIN_SUGGESTION_CHARS} caracteres.\n` +
					"Uso: `!sugestao <sua sugestão>` (também pode mandar na legenda ou respondendo a uma imagem/vídeo)",
				confirmacao: "💡 Sugestão{id} enviada para a equipe! Obrigado pela ideia.",
				confirmacaoComAnexo: "💡 Sugestão{id} enviada com anexo para a equipe! Obrigado pela ideia."
			})
	}),
	new Command({
		name: "duvida",
		aliases: ["pergunta", "dúvida"],
		hiddenAliases: ["dúvida"],
		cooldown: 30,
		description:
			"Tira uma dúvida sobre o grupo ou o bot — a equipe responde (aceita imagem/vídeo na legenda ou reply)",
		usage: "!duvida <sua dúvida (mín. 15 caracteres)> (opcional: legenda/reply de imagem ou vídeo)",
		category: "geral",
		needsArgs: true,
		minArgs: 1,
		method: async (bot, message, args, group) =>
			handleFeedback(bot, message, args, group, {
				tipo: "duvida",
				minChars: MIN_DUVIDA_CHARS,
				mensagemCurta:
					`❌ Escreva sua dúvida com pelo menos ${MIN_DUVIDA_CHARS} caracteres.\n` +
					"Uso: `!duvida <sua dúvida>` (também pode mandar na legenda ou respondendo a uma imagem/vídeo)",
				confirmacao: "❓ Dúvida{id} enviada para a equipe! Alguém te responde em breve.",
				confirmacaoComAnexo:
					"❓ Dúvida{id} enviada com anexo para a equipe! Alguém te responde em breve."
			})
	}),
	new Command({
		name: "sugestoes",
		aliases: ["minhas-sugestoes", "meus-bugs", "minhas-duvidas"],
		cooldown: 20,
		description: "Lista suas sugestões, bugs e dúvidas com o status de cada um",
		usage: "!sugestoes",
		category: "geral",
		method: handleListarFeedbacks
	})
];

module.exports = {
	commands,
	feedbackHeaderMeta,
	findCommonGroups,
	buildFeedbackTelegramText,
	buildResolutionUserText,
	extractFeedbackMedia,
	statusLabel
};
