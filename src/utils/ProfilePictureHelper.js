const axios = require("axios");
const Logger = require("./Logger");

const logger = new Logger("profile-picture-helper");

/**
 * Obtém a mídia da foto de perfil de um usuário como objeto MessageMedia/base64
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {string|Object} targetJid - JID ou identificador do usuário
 * @returns {Promise<Object|null>} Objeto de mídia formatado ou null
 */
async function fetchUserProfilePictureMedia(bot, targetJid) {
	try {
		if (!targetJid || !bot) return null;

		let jid = targetJid;
		if (typeof jid === "object" && jid !== null) {
			jid = jid._serialized || jid.id?._serialized || jid.id || jid.user || "";
		}
		if (typeof jid !== "string") {
			jid = String(jid || "");
		}
		jid = jid.trim();
		if (!jid) return null;

		// Normaliza sufixo de device (ex: 551199999999:2@s.whatsapp.net -> 551199999999@s.whatsapp.net)
		if (jid.includes(":") && jid.includes("@")) {
			const [userPart, domain] = jid.split("@");
			const cleanUser = userPart.split(":")[0];
			jid = `${cleanUser}@${domain}`;
		}

		const fetchPhoto =
			typeof bot.getProfilePictureUrl === "function"
				? bot.getProfilePictureUrl.bind(bot)
				: typeof bot.client?.getProfilePictureUrl === "function"
					? bot.client.getProfilePictureUrl.bind(bot.client)
					: null;

		if (!fetchPhoto) return null;

		let profileUrl = null;
		try {
			profileUrl = await fetchPhoto(jid);
		} catch (err) {
			logger.debug(`[fetchUserProfilePictureMedia] Erro ao obter URL para ${jid}: ${err.message}`);
		}

		// Se falhou e for WhatsApp e o JID for LID, tenta converter para PN se o bot tiver o mapeamento
		if (!profileUrl && !bot.useTelegram && !bot.useDiscord) {
			const isLid = jid.endsWith("@lid") || (jid.startsWith("3") && jid.length >= 14);
			if (isLid) {
				let pn = null;
				if (typeof bot.getPnFromLid === "function") {
					pn = bot.getPnFromLid(jid);
				}
				if (!pn && bot.lidToPnCache) {
					const cleanLid = jid.split("@")[0].replace(/\D/g, "");
					pn = bot.lidToPnCache.get(cleanLid) || bot.lidToPnCache.get(`${cleanLid}@lid`);
				}
				if (pn) {
					try {
						const pnJid = pn.includes("@") ? pn : `${pn}@s.whatsapp.net`;
						profileUrl = await fetchPhoto(pnJid);
					} catch (errPn) {
						logger.debug(
							`[fetchUserProfilePictureMedia] Erro no fallback de PN para ${pn}: ${errPn.message}`
						);
					}
				}
			}
		}

		if (!profileUrl || typeof profileUrl !== "string") {
			return null;
		}

		let base64Data = null;
		try {
			const response = await axios.get(profileUrl, {
				responseType: "arraybuffer",
				timeout: 10000
			});
			const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
			base64Data = buffer.toString("base64");
		} catch (downloadErr) {
			logger.warn(
				`[fetchUserProfilePictureMedia] Falha ao baixar buffer da imagem (${profileUrl}): ${downloadErr.message}`
			);
			return null;
		}

		return {
			url: profileUrl,
			mimetype: "image/jpeg",
			data: base64Data,
			filename: "profile.jpg",
			isMessageMedia: true
		};
	} catch (error) {
		logger.error(
			`[fetchUserProfilePictureMedia] Erro geral ao buscar foto de perfil para ${targetJid}:`,
			error
		);
		return null;
	}
}

/**
 * Extrai menções de usuários de uma mensagem, filtrando JIDs ignorados (ex: bot)
 * @param {Object} message - Mensagem recebida
 * @param {Array<string>} [excludeJids=[]] - JIDs a serem excluídos (ex: o próprio bot)
 * @returns {Array<string>} Lista de JIDs mencionados
 */
function extractMentions(message, excludeJids = []) {
	if (!message) return [];

	const rawMentions =
		message.origin?.mentionedIds ?? message.mentionedIds ?? message.mentions ?? [];

	const mentions = [];
	const normalizedExclude = (Array.isArray(excludeJids) ? excludeJids : [excludeJids])
		.filter(Boolean)
		.map((j) => {
			const s =
				typeof j === "object" ? j._serialized || j.id?._serialized || j.id || "" : String(j);
			return s.split("@")[0].replace(/\D/g, "");
		})
		.filter(Boolean);

	const addMention = (raw) => {
		if (!raw) return;
		let jid =
			typeof raw === "object"
				? raw._serialized || raw.id?._serialized || raw.id || raw.user || ""
				: String(raw);
		jid = jid.trim();
		if (!jid) return;

		const num = jid.split("@")[0].replace(/\D/g, "");
		if (normalizedExclude.includes(num)) return;

		if (!mentions.some((m) => m.split("@")[0].replace(/\D/g, "") === num)) {
			mentions.push(jid);
		}
	};

	if (Array.isArray(rawMentions)) {
		for (const m of rawMentions) {
			addMention(m);
		}
	}

	// Fallback: verifica se há números com @ no texto
	const text =
		typeof message.body === "string"
			? message.body
			: typeof message.content === "string"
				? message.content
				: "";

	if (text) {
		const matches = text.matchAll(/@(\d{10,25})/g);
		for (const match of matches) {
			addMention(`${match[1]}@s.whatsapp.net`);
		}
	}

	return mentions;
}

const MAX_PROFILE_PICTURE_ATTEMPTS = 3;
const MAX_MENTIONS_TO_RESOLVE = 15;

/**
 * Tenta buscar a foto de perfil da primeira menção válida
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Array<string>} mentions - Lista de menções
 * @param {number} [maxAttempts=MAX_PROFILE_PICTURE_ATTEMPTS] - Limite de tentativas de /user/avatar
 * @returns {Promise<Object|null>} Objeto de mídia ou null
 */
async function fetchFirstValidProfilePicture(
	bot,
	mentions,
	maxAttempts = MAX_PROFILE_PICTURE_ATTEMPTS
) {
	if (!Array.isArray(mentions) || mentions.length === 0 || !bot) {
		return null;
	}

	const limit = Math.max(0, maxAttempts);
	const targets = mentions.slice(0, limit);

	for (const targetJid of targets) {
		try {
			const media = await fetchUserProfilePictureMedia(bot, targetJid);
			if (media && media.data) {
				return media;
			}
		} catch (e) {
			logger.debug(`[fetchFirstValidProfilePicture] Falha para ${targetJid}: ${e.message}`);
		}
	}

	return null;
}

/**
 * Busca o nome de um participante na lista já carregada de participantes do grupo
 * @param {Array<Object>} participants
 * @param {string} normalizedJid
 * @param {string} num
 * @param {string} numDigits
 * @returns {string|null}
 */
function findNameInParticipants(participants, normalizedJid, num, numDigits) {
	if (!Array.isArray(participants) || participants.length === 0) return null;
	const participant = participants.find((p) => {
		const pJid = p.id?._serialized || p.id || "";
		const pLid = p.lid || "";
		const pJidDigits = pJid.split("@")[0].replace(/\D/g, "");
		const pLidDigits = pLid.split("@")[0].replace(/\D/g, "");
		return (
			pJid === normalizedJid ||
			pLid === normalizedJid ||
			(numDigits && (pJidDigits === numDigits || pLidDigits === numDigits))
		);
	});
	const pName = participant?.name || participant?.pushName || participant?.notify;
	if (pName && pName.trim() && pName !== num && pName !== numDigits) {
		return pName.trim();
	}
	return null;
}

/**
 * Resolve o nome ou apelido de um usuário mencionado (fontes locais/cache antes de rede)
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {string|Object} jid - JID ou identificador do usuário
 * @param {Object} [group] - Objeto do grupo (com group.nicks)
 * @param {Object} [options] - Opções auxiliares ({ participants, skipNetwork })
 * @returns {Promise<string|null>} Nome/Apelido encontrado ou null
 */
async function resolveMentionName(bot, jid, group, options = {}) {
	if (!jid) return null;

	let normalizedJid =
		typeof jid === "object"
			? jid._serialized || jid.id?._serialized || jid.id || jid.user || ""
			: String(jid);
	normalizedJid = normalizedJid.trim();
	const num = normalizedJid.split("@")[0];
	const numDigits = num.replace(/\D/g, "");

	// 1. Apelido configurado no grupo (group.nicks — 0 chamadas de rede)
	if (group?.nicks && Array.isArray(group.nicks)) {
		const nickData = group.nicks.find((n) => {
			if (!n?.numero) return false;
			const nStr = String(n.numero);
			const nDigits = nStr.split("@")[0].replace(/\D/g, "");
			return nStr === normalizedJid || nStr === num || (numDigits && nDigits === numDigits);
		});
		if (nickData?.apelido && nickData.apelido.trim()) {
			return nickData.apelido.trim();
		}
	}

	// 2. Participantes do grupo (já em cache após /group/info — antes de bater em /user/info)
	try {
		let participants = options.participants;
		if (!participants) {
			const groupId = group?.id || (typeof group === "string" ? group : null);
			if (groupId && typeof bot?.getChatDetails === "function") {
				const chat = await bot.getChatDetails(groupId);
				participants = chat?.participants;
			}
		}
		const participantName = findNameInParticipants(participants, normalizedJid, num, numDigits);
		if (participantName) {
			return participantName;
		}
	} catch (e) {
		// Ignora erro
	}

	// 3. Fallback de rede: getContactDetails do bot
	if (!options.skipNetwork) {
		try {
			if (typeof bot?.getContactDetails === "function") {
				const contact = await bot.getContactDetails(normalizedJid);
				const contactName = contact?.name || contact?.pushName || contact?.pushname;
				if (contactName && contactName.trim() && contactName !== num && contactName !== numDigits) {
					return contactName.trim();
				}
			}
		} catch (e) {
			// Ignora erro
		}
	}

	return null;
}

function escapeRegExp(str) {
	return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionAppearsInText(text, jid) {
	const cleanJid = String(jid || "").trim();
	if (!cleanJid) return false;
	const num = cleanJid.split("@")[0];
	if (num && new RegExp(`@${escapeRegExp(num)}\\b`).test(text)) {
		return true;
	}
	if (cleanJid !== num && new RegExp(`@${escapeRegExp(cleanJid)}\\b`).test(text)) {
		return true;
	}
	return false;
}

/**
 * Substitui IDs numéricos/LIDs de menção no texto pelo nome real ou apelido da pessoa
 * @param {string} text - Texto original com menções (@123123...)
 * @param {Object} message - Mensagem recebida
 * @param {Object} group - Dados do grupo
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Array<string>} [excludeJids=[]] - JIDs a desconsiderar (ex: o próprio bot)
 * @returns {Promise<string>} Texto com os nomes substituídos
 */
async function replaceMentionIdsWithNames(text, message, group, bot, excludeJids = []) {
	if (!text || typeof text !== "string" || !text.includes("@")) return text;

	const mentions = extractMentions(message, excludeJids);
	if (!mentions || mentions.length === 0) return text;

	// Resolve apenas menções que realmente aparecem no texto (ignora menções ocultas / "marcar todos")
	const visibleMentions = [];
	const seen = new Set();
	for (const jid of mentions) {
		const cleanJid = String(jid || "").trim();
		if (!cleanJid || seen.has(cleanJid)) continue;
		if (!mentionAppearsInText(text, cleanJid)) continue;
		seen.add(cleanJid);
		visibleMentions.push(cleanJid);
		if (visibleMentions.length >= MAX_MENTIONS_TO_RESOLVE) break;
	}

	if (visibleMentions.length === 0) return text;

	// Carrega participantes do grupo uma única vez para todas as menções visíveis
	let participants = null;
	try {
		const groupId = group?.id || (typeof group === "string" ? group : null);
		if (groupId && typeof bot?.getChatDetails === "function") {
			const chat = await bot.getChatDetails(groupId);
			participants = Array.isArray(chat?.participants) ? chat.participants : [];
		}
	} catch (e) {
		participants = [];
	}

	// Primeira passagem: resolve localmente (nicks do grupo e participantes em cache)
	const resolvedNames = new Map();
	const unresolvedJids = [];
	for (const jid of visibleMentions) {
		try {
			const localName = await resolveMentionName(bot, jid, group, {
				participants,
				skipNetwork: true
			});
			if (localName) {
				resolvedNames.set(jid, localName);
			} else {
				unresolvedJids.push(jid);
			}
		} catch (e) {
			unresolvedJids.push(jid);
		}
	}

	// Pré-aquece os contatos ainda sem nome em uma única chamada em lote (/user/info)
	if (unresolvedJids.length > 0 && typeof bot?.prefetchContactsDetails === "function") {
		try {
			await bot.prefetchContactsDetails(unresolvedJids);
		} catch (e) {
			logger.debug(`[replaceMentionIdsWithNames] Falha no prefetch em lote: ${e.message}`);
		}
	}

	// Segunda passagem: resolve os pendentes (agora em cache após lote ou fallback individual)
	for (const jid of unresolvedJids) {
		try {
			const name = await resolveMentionName(bot, jid, group, { participants });
			if (name) {
				resolvedNames.set(jid, name);
			}
		} catch (e) {
			logger.debug(`[replaceMentionIdsWithNames] Erro ao resolver menção ${jid}: ${e.message}`);
		}
	}

	let result = text;
	for (const [jid, name] of resolvedNames.entries()) {
		const num = jid.split("@")[0];
		const regexNum = new RegExp(`@${escapeRegExp(num)}\\b`, "g");
		result = result.replace(regexNum, `@${name}`);

		if (jid !== num) {
			const regexJid = new RegExp(`@${escapeRegExp(jid)}\\b`, "g");
			result = result.replace(regexJid, `@${name}`);
		}
	}

	return result;
}

/**
 * Verifica se um JID pertence ao próprio bot
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {string|Object} targetJid - JID a ser testado
 * @returns {boolean} True se o JID for do bot
 */
function isBotJid(bot, targetJid) {
	if (!bot || !targetJid) return false;

	const normalizeDigits = (val) => {
		if (!val) return "";
		const s =
			typeof val === "object"
				? val._serialized || val.id?._serialized || val.id || val.user || ""
				: String(val);
		return s.split("@")[0].split(":")[0].replace(/\D/g, "");
	};

	const targetDigits = normalizeDigits(targetJid);
	if (!targetDigits) return false;

	const botIdentifiers = [
		bot.phoneNumber,
		bot.id,
		bot.client?.info?.wid?._serialized,
		bot.client?.info?.wid?.user,
		bot.wid
	].filter(Boolean);

	for (const id of botIdentifiers) {
		const botDigits = normalizeDigits(id);
		if (botDigits && botDigits === targetDigits) {
			return true;
		}
	}

	return false;
}

module.exports = {
	MAX_PROFILE_PICTURE_ATTEMPTS,
	MAX_MENTIONS_TO_RESOLVE,
	fetchUserProfilePictureMedia,
	extractMentions,
	fetchFirstValidProfilePicture,
	resolveMentionName,
	replaceMentionIdsWithNames,
	isBotJid
};
