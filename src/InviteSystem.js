const Logger = require("./utils/Logger");
const Database = require("./utils/Database");
const LLMService = require("./services/LLMService");
const path = require("path");
const fs = require("fs").promises;
const { readTexto } = require("./utils/TextoFile");
const telemetry = require("./telemetry");

const MIN_REASON_LENGTH = 15;
const frasesNaoSabeLer = ["tenho permissão", "tenho permissao"];

/**
 * Verifica se a string contém caracteres "estranhos" (fontes personalizadas,
 * zalgo, marcas de combinação abusivas, alfabetos exóticos usados como fontes ornamentais).
 * Emojis normais e símbolos comuns (ex: ®, ©, ™) NÃO são considerados estranhos.
 * @param {string} str
 * @returns {boolean}
 */
function hasStrangeCharacters(str) {
	if (!str) return false;

	// Normaliza para NFC para evitar falsos positivos com acentuação latina padrão (ã, é, ç, etc.)
	const normalized = str.normalize("NFC");

	// 1. Math Alphanumeric Symbols (U+1D400 - U+1D7FF): Fontes matemáticas (negrito, itálico, script/cursiva, fraktur, double-struck, sans, mono)
	// Ex: 𝓡, 𝓑, 𝖲, 𝗔, 𝕝, 𝚐, 𝓗, 𝓚, 𝔄
	if (/[\u{1D400}-\u{1D7FF}]/u.test(normalized)) return true;

	// 2. Fullwidth Latin / dígitos (U+FF01 - U+FF5E) usados como fonte: Ａ Ｂ Ｃ
	if (/[\u{FF01}-\u{FF5E}]/u.test(normalized)) return true;

	// 3. Enclosed Alphanumerics (U+2460 - U+24FF) ex: ①, ⑵, ⒜, ⓐ, Ⓐ
	if (/[\u{2460}-\u{24FF}]/u.test(normalized)) return true;

	// 4. Enclosed Alphanumeric Supplement (U+1F100 - U+1F1FF) usados como fonte ornamental
	// Exclui bandeiras (1F1E6-1F1FF) e emojis quadrados padrão (🅰️, 🅱️, 🅾️, 🅿️, 🆎, 🆑, 🆒, 🆓, 🆔, 🆕, 🆖, 🆗, 🆘, 🆙, 🆚)
	if (/[\u{1F110}-\u{1F16F}\u{1F130}-\u{1F14F}\u{1F120}-\u{1F12F}]/u.test(normalized)) return true;

	// 5. Símbolos matemáticos em formato de letra usados como fonte (ℬ, ℰ, ℱ, ℋ, ℐ, ℒ, ℳ, ℛ, ℯ, ℊ, ℴ, ℭ, ℌ, ℑ, ℜ, ℨ, ℂ, ℍ, ℕ, ℙ, ℚ, ℝ, ℤ)
	// Não inclui símbolos comuns como ™ (U+2122), № (U+2116), ℃, ℉
	if (
		/[\u2102\u210A-\u2113\u2115\u2119-\u211D\u2124\u2128\u212C-\u212D\u2130-\u2139\u213C-\u2149]/u.test(
			normalized
		)
	)
		return true;

	// 6. Alfabetos/símbolos exóticos usados puramente como fontes decorativas em nicks/grupos:
	// - Tai Viet (U+AA80-U+AADF, ex: ꫀ, ꪮ)
	// - Tai Le (U+1950-U+197F, U+1980-U+19DF, ex: ᧉ, ᧓, ᥉)
	// - Tai Tham (U+1A20-U+1AAF, ex: ᩥ)
	// - Cherokee & Suplemento (U+13A0-U+13FF, U+AB70-U+ABBF, ex: ꭷ, ᎐)
	// - Ethiopic (U+1200-U+137F, ex: ፝)
	// - Coptic (U+2C80-U+2CFF, ex: ⲓ)
	// - Georgian (U+10A0-U+10FF, U+2D00-U+2D2F, ex: ა, ⴄ)
	// - Tifinagh (U+2D30-U+2D7F, ex: ⵿)
	// - Meetei Mayek (U+ABC0-U+ABFF, ex: ꯭)
	// - Vedic Extensions (U+1CD0-U+1CFF, ex: ᳟)
	// - IPA / Extensões Fonéticas usadas como small caps (U+0250-U+02AF, U+1D00-U+1D2F, ex: ɪ, ɢ, ʟ, ɴ)
	// - Glifos indic/orientais decorativos (Gujarati U+0A80-U+0AFF ex: ઇ, Odia U+0B00-U+0B7F ex: ଓ, Gurmukhi U+0A00-U+0A7F, Tibetan U+0F00-U+0FFF, Sinhala U+0D80-U+0DFF)
	// - Runas (U+16A0-U+16FF), Gótico (U+10330-U+1034F), Glagolítico (U+2C00-U+2C5F)
	// - Linear A/B (U+10000-U+100FF, U+10650-U+10660)
	// - Lao marks (U+0EBC)
	/* eslint-disable no-misleading-character-class */
	const exoticScripts =
		/[\u{0A00}-\u{0B7F}\u{0D80}-\u{0DFF}\u{0F00}-\u{0FFF}\u{10A0}-\u{10FF}\u{1200}-\u{137F}\u{13A0}-\u{13FF}\u{16A0}-\u{16FF}\u{1900}-\u{19DF}\u{1A20}-\u{1AAF}\u{1CD0}-\u{1CFF}\u{1D00}-\u{1D2F}\u{2C00}-\u{2C5F}\u{2C80}-\u{2CFF}\u{2D00}-\u{2D7F}\u{AA80}-\u{AADF}\u{AB70}-\u{ABFF}\u{10330}-\u{1034F}\u{10650}-\u{10660}\u{0250}-\u{02AF}\u{0EBC}]/u;
	if (exoticScripts.test(normalized)) return true;

	// 7. Marcas de combinação decorativas e Zalgo não-latino:
	// - Diacríticos hebraicos usados como enfeite (U+0591-U+05C7 ex: ׁ, ׅ, ׂ, ֟, ִ)
	// - Marcas árabes decorativas / Alcorânicas (U+0610-U+061A, U+064B-U+065F, U+06D6-U+06ED, U+08D4-U+08ED ex: ࣭, ࣪, ۫)
	// - Marcas de combinação para símbolos (U+20D0-U+20E2, U+20E4-U+20FF - excluindo U+20E3 keycap de emojis)
	// - Diacríticos estendidos / suplementares (U+1AB0-U+1AFF ex: ᪶, U+1DC0-U+1DFF)
	// - Half marks combinados (U+FE20-U+FE2F)
	const decorativeCombining =
		/[\u{0591}-\u{05C7}\u{0610}-\u{061A}\u{064B}-\u{065F}\u{06D6}-\u{06ED}\u{08D4}-\u{08ED}\u{1AB0}-\u{1AFF}\u{1DC0}-\u{1DFF}\u{20D0}-\u{20E2}\u{20E4}-\u{20FF}\u{FE20}-\u{FE2F}]/u;
	if (decorativeCombining.test(normalized)) return true;

	// 8. Diacríticos empilhados / Zalgo / tachados / sublinhados com marcas de combinação:
	// - Overlays, tachados, sublinhados, double diacritics (U+0332-U+0338, U+035C-U+0362)
	// - Múltiplos diacríticos combinados consecutivos empilhados
	if (/[\u0332-\u0338\u035C-\u0362]/.test(normalized)) return true;
	if (/[\u0300-\u036F]{2,}/.test(normalized)) return true;
	/* eslint-enable no-misleading-character-class */

	return false;
}

/**
 * Gerencia o sistema de convites para o bot
 * * Fluxo de trabalho:
 * 1. Usuário envia um link de convite para o bot em um chat privado
 * 2. Bot pergunta o motivo para adicionar o bot ao grupo
 * 3. Usuário responde com um motivo ou ocorre timeout
 * 4. Bot encaminha os detalhes do convite para um grupo designado para aprovação
 * 5. Admins podem usar um comando para entrar no grupo
 */
class InviteSystem {
	static frasesNaoSabeLer = frasesNaoSabeLer;

	/**
	 * Verifica se o motivo fornecido é fraco, genérico, incompleto ou não atende ao requisito
	 * de ser pelo menos uma frase concisa e completa justificando o uso do bot.
	 * Frases como "sou adm pode entrar", meras declarações de permissão/cargo ou frases vagas não são aceitas.
	 * @param {string} reason
	 * @returns {{ isWeak: boolean, reason?: string }}
	 */
	static isWeakOrGenericReason(reason) {
		if (!reason || typeof reason !== "string") {
			return { isWeak: true, reason: "Motivo não informado" };
		}

		const clean = reason.trim();
		const lower = clean.toLowerCase();
		const normalized = lower
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/[.,/#!$%^&*;:{}=\-_`~()?"'!]/g, " ")
			.replace(/\s+/g, " ")
			.trim();

		// 1. Termos e frases curtas conhecidas como fracas/ruins
		const exactWeakPhrases = new Set([
			"sou adm pode entrar",
			"sou adm pode entra",
			"sou admin pode entrar",
			"sou admin pode entra",
			"sou dono pode entrar",
			"sou o dono pode entrar",
			"sou dona pode entrar",
			"sou a dona pode entrar",
			"sou adm pode colocar",
			"sou adm pode botar",
			"sou adm pode por",
			"sou adm pode add",
			"sou adm",
			"sou admin",
			"sou o adm",
			"sou o admin",
			"sou dono",
			"sou o dono",
			"sou dona",
			"sou a dona",
			"sou adm do grupo",
			"sou admin do grupo",
			"eu sou adm",
			"eu sou o adm",
			"eu sou admin",
			"eu sou dono",
			"eu sou o dono",
			"sou administrador",
			"sou administradora",
			"sou mod",
			"sou moderador",
			"pode entrar sou adm",
			"pode entrar sou admin",
			"pode entrar sou dono",
			"pode entra sou adm",
			"pode entra sou admin",
			"sou adm entra ai",
			"sou adm entra",
			"adm deixou",
			"o adm deixou",
			"permissao do adm",
			"tenho permissao",
			"com permissao",
			"posso te colocar",
			"entra ai",
			"entra por favor",
			"entra pfv",
			"entra logo",
			"coloca ai",
			"bota ai",
			"pode entrar",
			"pode entra",
			"pode colocar",
			"pode botar",
			"pode add",
			"pode por",
			"mandaram colocar",
			"mandaram botar",
			"mandaram adicionar",
			"falaram pra colocar",
			"falaram pra botar",
			"quero testar",
			"para testar",
			"pra testar",
			"so teste",
			"apenas teste",
			"quero prosseguir",
			"quero que entre",
			"quero o bot",
			"quero a ravena",
			"o grupo e meu",
			"o grupo e meu pode entrar",
			"sim",
			"nao",
			"legal",
			"top",
			"bom",
			"show",
			"ok",
			"beleza",
			"bora",
			"vamos"
		]);

		if (exactWeakPhrases.has(normalized)) {
			return {
				isWeak: true,
				reason: `Motivo genérico/fraco ("${clean}")`
			};
		}

		// 2. Expressões regulares que apenas afirmam cargo, autoridade ou permissão sem justificar a utilidade do bot
		const adminOrPermissionOnlyRegex =
			/^(eu\s+)?(sou|e)\s+(o\s+|a\s+)?(adm|admin|administrador|administradora|dono|dona|mod|moderador)(\s+do\s+grupo)?(\s+(pode|pra)\s+(entrar|colocar|por|botar|add)(\s+(a[ií]|aqui|no\s+grupo))?|\s+entra\s+a[ií]|\s+pode\s+(vim|vir))?$/i;

		if (adminOrPermissionOnlyRegex.test(normalized)) {
			return {
				isWeak: true,
				reason: `Motivo apenas declara cargo/permissão ("${clean}")`
			};
		}

		// 3. Menção exclusiva a teste
		if (
			/\b(testar|teste|testes|testando)\b/i.test(normalized) ||
			normalized.includes("para testar") ||
			normalized.includes("pra testar") ||
			normalized.includes("so teste")
		) {
			return {
				isWeak: true,
				reason: `Motivo menciona teste ("${clean}")`
			};
		}

		// 4. Frase concisa e completa:
		// Deve ter pelo menos uma frase estruturada (mínimo de 4 palavras úteis e 20 caracteres)
		const words = normalized.split(/\s+/).filter(Boolean);
		if (words.length < 4 || clean.length < 20) {
			return {
				isWeak: true,
				reason: `Motivo não forma pelo menos 1 frase concisa e completa ("${clean}")`
			};
		}

		return { isWeak: false };
	}

	// Registro de entradas automáticas recentes por bot (botId -> [timestamp, ...]) para limite de 3/30m
	static recentBotJoins = new Map();

	// Fila de convites aprovados aguardando bot disponível
	static inviteQueue = [];

	// Timer de processamento da fila de convites
	static queueTimer = null;

	// Histórico dos últimos convites aceitos (tanto diretos quanto da fila)
	static recentlyAccepted = [];

	/**
	 * Adiciona um convite aprovado à fila de espera caso não haja bot disponível
	 * @param {Object} item - Dados do convite a enfileirar
	 * @returns {number} Posição na fila (1-indexed)
	 */
	static enqueueInvite(item) {
		const existingIndex = InviteSystem.inviteQueue.findIndex(
			(q) => q.inviteCode === item.inviteCode
		);
		if (existingIndex !== -1) {
			return existingIndex + 1;
		}
		InviteSystem.inviteQueue.push({
			...item,
			attempts: 0
		});
		InviteSystem.startQueueTimer();
		return InviteSystem.inviteQueue.length;
	}

	/**
	 * Remove um convite da fila caso tenha sido aceito manualmente
	 * @param {string} inviteCode
	 * @returns {boolean}
	 */
	static removeFromQueue(inviteCode) {
		const idx = InviteSystem.inviteQueue.findIndex((q) => q.inviteCode === inviteCode);
		if (idx !== -1) {
			InviteSystem.inviteQueue.splice(idx, 1);
			if (InviteSystem.inviteQueue.length === 0 && InviteSystem.queueTimer) {
				clearInterval(InviteSystem.queueTimer);
				InviteSystem.queueTimer = null;
			}
			return true;
		}
		return false;
	}

	/**
	 * Registra um convite aceito na lista dos últimos 10
	 * @param {Object} entry
	 */
	static _pushRecentlyAccepted(entry) {
		InviteSystem.recentlyAccepted.push({
			...entry,
			acceptedAt: Date.now()
		});
		if (InviteSystem.recentlyAccepted.length > 10) {
			InviteSystem.recentlyAccepted.shift();
		}
	}

	/**
	 * Calcula o tempo estimado e hora prevista de entrada para uma dada posição na fila
	 * @param {number} position - Posição na fila (1-indexed)
	 * @returns {{ totalMinutes: number, tempo: string, horaPrevista: string, formatted: string }}
	 */
	static getETA(position = InviteSystem.inviteQueue.length) {
		const pos = Math.max(1, position);
		const intervalMinutes = 15;
		const totalMinutes = pos * intervalMinutes;
		const futureMs = Date.now() + totalMinutes * 60 * 1000;
		const date = new Date(futureMs);
		const horaPrevista = date.toLocaleTimeString("pt-BR", {
			hour: "2-digit",
			minute: "2-digit",
			timeZone: "America/Sao_Paulo"
		});
		return {
			totalMinutes,
			tempo: `~${totalMinutes} minutos`,
			horaPrevista,
			formatted: `~${totalMinutes} min (às ${horaPrevista})`
		};
	}

	/**
	 * Inicia o timer da fila de convites (padrão a cada 15 minutos)
	 * @param {number} intervalMs
	 */
	static startQueueTimer(intervalMs = 15 * 60 * 1000) {
		if (InviteSystem.queueTimer) return;
		InviteSystem.queueTimer = setInterval(() => {
			InviteSystem.processQueueTick().catch((err) => {
				console.error("[InviteSystem Queue Error]", err);
			});
		}, intervalMs);
		if (typeof InviteSystem.queueTimer.unref === "function") {
			InviteSystem.queueTimer.unref();
		}
	}

	/**
	 * Limpa a fila e cancela o timer (útil em testes ou shutdown)
	 */
	static clearQueue() {
		if (InviteSystem.queueTimer) {
			clearInterval(InviteSystem.queueTimer);
			InviteSystem.queueTimer = null;
		}
		InviteSystem.inviteQueue = [];
	}

	/**
	 * Processa o próximo item da fila quando um bot se torna disponível
	 */
	static async processQueueTick() {
		if (InviteSystem.inviteQueue.length === 0) {
			if (InviteSystem.queueTimer) {
				clearInterval(InviteSystem.queueTimer);
				InviteSystem.queueTimer = null;
			}
			return;
		}

		const item = InviteSystem.inviteQueue[0];
		if (!item || !item.inviteSystem) {
			InviteSystem.inviteQueue.shift();
			return;
		}

		try {
			// Tenta selecionar um bot disponível
			const selectedBot = await item.inviteSystem.selectBestBotForAutoJoin();
			if (!selectedBot) {
				item.inviteSystem.logger.info(
					`[Fila] Tique da fila executado, mas nenhum bot elegível disponível ainda. Mantendo ${item.inviteCode} na posição 1.`
				);
				return;
			}

			// Remove da fila para tentar aceitar
			InviteSystem.inviteQueue.shift();

			item.inviteSystem.logger.info(
				`[Fila] Tentando aceitar convite ${item.inviteCode} com bot ${selectedBot.id}...`
			);
			const joinResult = await selectedBot.client.acceptInvite(item.inviteCode);

			if (joinResult && joinResult.accepted) {
				InviteSystem.recordBotJoin(selectedBot.id);
				InviteSystem._pushRecentlyAccepted({
					inviteCode: item.inviteCode,
					authorId: item.authorId,
					authorName: item.authorName,
					botId: selectedBot.id,
					groupName: item.groupName
				});

				await item.inviteSystem.database.savePendingJoin(item.inviteCode, {
					authorId: item.authorId,
					authorName: item.authorName,
					groupJid: item.groupJid || null
				});

				const successMsg =
					`✅ *[Fila de Convites]* Convite aceito automaticamente!\n` +
					`🤖 *Bot:* ${selectedBot.id}\n` +
					`👤 *Solicitante:* ${item.authorName} (${(item.authorId || "").split("@")[0]})\n` +
					`🏷️ *Grupo:* ${item.groupName || "Desconhecido"}\n` +
					`🔗 chat.whatsapp.com/${item.inviteCode}`;

				if (item.inviteSystem.bot?.grupoLogs) {
					await item.inviteSystem.bot.sendMessage(item.inviteSystem.bot.grupoLogs, successMsg);
				}
				const queueGrupoInvites = item.inviteSystem.bot?.grupoInvites || process.env.GRUPO_INVITES;
				if (queueGrupoInvites && queueGrupoInvites !== item.inviteSystem.bot?.grupoLogs) {
					await item.inviteSystem.bot.sendMessage(queueGrupoInvites, successMsg);
				}
			} else {
				item.attempts = (item.attempts || 0) + 1;
				item.inviteSystem.logger.warn(
					`[Fila] Falha ao aceitar convite ${item.inviteCode} na tentativa ${item.attempts}/3: ${joinResult?.error || "Erro"}`
				);
				if (item.attempts < 3) {
					// Volta para o final da fila
					InviteSystem.inviteQueue.push(item);
				} else {
					const failMsg =
						`❌ *[Fila de Convites]* Convite ${item.inviteCode} descartado após 3 tentativas sem sucesso.\n` +
						`👤 *Solicitante:* ${item.authorName} (${(item.authorId || "").split("@")[0]})\n` +
						`🏷️ *Grupo:* ${item.groupName || "Desconhecido"}`;
					if (item.inviteSystem.bot?.grupoLogs) {
						await item.inviteSystem.bot.sendMessage(item.inviteSystem.bot.grupoLogs, failMsg);
					}
					const failGrupoInvites = item.inviteSystem.bot?.grupoInvites || process.env.GRUPO_INVITES;
					if (failGrupoInvites && failGrupoInvites !== item.inviteSystem.bot?.grupoLogs) {
						await item.inviteSystem.bot.sendMessage(failGrupoInvites, failMsg);
					}
				}
			}
		} catch (err) {
			item.inviteSystem?.logger?.error("[Fila] Erro no processamento do tick:", err);
			item.attempts = (item.attempts || 0) + 1;
			if (item.attempts < 3) {
				InviteSystem.inviteQueue.push(item);
			}
		}

		if (InviteSystem.inviteQueue.length === 0 && InviteSystem.queueTimer) {
			clearInterval(InviteSystem.queueTimer);
			InviteSystem.queueTimer = null;
		}
	}

	/**
	 * Cria uma nova instância do InviteSystem
	 * @param {WhatsAppBot} bot - A instância do bot
	 */
	constructor(bot) {
		this.bot = bot;
		this.logger = new Logger(`invite-system-${bot.id}`);
		this.database = Database.getInstance();
		this.pendingRequests = new Map(); // Mapa de autor -> { inviteLink, timeout }
		this.inviteCooldown = 60; // Padrão 60 minutos (para o cooldown de convite por usuário)
		this.userCooldowns = new Map(); // Mapa de autor -> timestamp do último convite de usuário
		this.groupInviteCooldowns = new Map(); // Mapa de inviteCode -> timestamp do último convite do grupo
		this.blockedUserNotifyCache = new Map(); // Mapa de author -> timestamp da última notificação de bloqueio
		this.groupCooldownNotifyCache = new Map(); // Mapa de inviteCode -> timestamp da última notificação de cooldown
		this.frasesNaoSabeLer = frasesNaoSabeLer;
	}

	rndString() {
		return (Math.random() + 1).toString(36).substring(7);
	}

	isCommunity(data) {
		return (
			data?.IsParent === true ||
			data?.isParent === true ||
			data?.IsCommunity === true ||
			data?.isCommunity === true ||
			data?.IsCommunityAnnounce === true ||
			data?.isCommunityAnnounce === true
		);
	}

	getParticipantCount(data) {
		if (!data) return null;
		if (typeof data.ParticipantCount === "number") return data.ParticipantCount;
		if (typeof data.participantCount === "number") return data.participantCount;
		if (Array.isArray(data.Participants)) return data.Participants.length;
		if (Array.isArray(data.participants)) return data.participants.length;
		if (typeof data.Size === "number") return data.Size;
		if (typeof data.size === "number") return data.size;
		return null;
	}

	getCommunityLink() {
		return this.bot?.linkComunidade || process.env.LINK_COMUNIDADE || "";
	}

	getBotAlreadyInGroupMessage() {
		const communityLink = this.getCommunityLink();
		return (
			"Já tem um bot no grupo! Todos os bots rodam o mesmo código, no mesmo servidor e não adianta trocar um pelo outro, pois a instabilidade pode afetar qualquer um deles em períodos aleatórios.\n\n" +
			"⚠️ *Atenção:* Remover o bot do grupo pode ocasionar o bloqueio se ele foi adicionado recentemente, e seu grupo não terá prioridade para voltar a ter o bot.\nSe quiser remover o bot, envie *!g-sair* dentro do grupo!\nPor isso, se quiser continuar usando, é importante pedir ajuda em vez de remover!\n\n" +
			`Se precisar de ajuda, chame no !grupao / comunidade da ravena:\n${communityLink}`
		);
	}

	getMinMembersMessage(configuredMinMembros) {
		let contato = "no !grupao / comunidade da ravena";
		if (this.bot?.numeroResponsavel && String(this.bot.numeroResponsavel).trim()) {
			let respNum = String(this.bot.numeroResponsavel).split("@")[0].trim();
			if (!respNum.startsWith("+")) {
				respNum = `+${respNum.replace(/\D/g, "")}`;
			}
			contato = `administrador desta ravena comunitária em ${respNum}`;
		}
		return `Esta ravena não aceita convites de grupos com menos de ${configuredMinMembros} membros. Se tiver dúvidas, chame ${contato}`;
	}

	static canBotJoin(botId) {
		const now = Date.now();
		const windowMs = 30 * 60 * 1000;
		const joins = (InviteSystem.recentBotJoins.get(botId) || []).filter((t) => now - t < windowMs);
		InviteSystem.recentBotJoins.set(botId, joins);
		return joins.length < 3;
	}

	static recordBotJoin(botId) {
		const now = Date.now();
		const joins = InviteSystem.recentBotJoins.get(botId) || [];
		joins.push(now);
		InviteSystem.recentBotJoins.set(botId, joins);
	}

	/**
	 * Retorna todos os números de telefone conhecidos de bots (limpos apenas com dígitos)
	 * @returns {Set<string>}
	 */
	getKnownBotNumbers({ excludeBanned = true } = {}) {
		const numbers = new Set();

		// Número do próprio bot
		if (this.bot?.phoneNumber) {
			const clean = String(this.bot.phoneNumber)
				.split("@")[0]
				.split(":")[0]
				.replace(/[^0-9]/g, "");
			if (clean) numbers.add(clean);
		}
		if (this.bot?.numero) {
			const clean = String(this.bot.numero)
				.split("@")[0]
				.split(":")[0]
				.replace(/[^0-9]/g, "");
			if (clean) numbers.add(clean);
		}

		// Lista de outros bots configurados no bot atual
		if (Array.isArray(this.bot?.otherBots)) {
			for (const b of this.bot.otherBots) {
				if (b) {
					const clean = String(b)
						.split("@")[0]
						.split(":")[0]
						.replace(/[^0-9]/g, "");
					if (clean) numbers.add(clean);
				}
			}
		}

		// Todas as instâncias ativas no database
		const allBots = this.database?.botInstances || [];
		for (const b of allBots) {
			if (b?.phoneNumber) {
				const clean = String(b.phoneNumber)
					.split("@")[0]
					.split(":")[0]
					.replace(/[^0-9]/g, "");
				if (clean) numbers.add(clean);
			}
			if (b?.numero) {
				const clean = String(b.numero)
					.split("@")[0]
					.split(":")[0]
					.replace(/[^0-9]/g, "");
				if (clean) numbers.add(clean);
			}
		}

		if (excludeBanned) {
			const bannedNumbers = this.getBannedBotNumbers();
			for (const num of bannedNumbers) {
				numbers.delete(num);
			}
		}

		return numbers;
	}

	/**
	 * Retorna todos os bots que estão marcados como banidos
	 * @param {Object} [options]
	 * @param {boolean} [options.onlyEnabled=false]
	 * @returns {Array<Object>}
	 */
	getBannedBots({ onlyEnabled = false } = {}) {
		try {
			const botsPath = path.resolve(__dirname, "../bots.json");
			const raw = require("fs").readFileSync(botsPath, "utf8");
			const bots = JSON.parse(raw);
			if (Array.isArray(bots)) {
				return bots.filter((b) => b && b.banido === true && (!onlyEnabled || b.enabled === true));
			}
		} catch (e) {
			this.logger.warn("Erro ao ler bots.json para getBannedBots:", e.message);
		}
		const allBots = this.database?.botInstances || [];
		return allBots.filter((b) => b && b.banido === true && (!onlyEnabled || b.enabled === true));
	}

	/**
	 * Retorna o Set de números limpos dos bots que estão banidos e habilitados
	 * @returns {Set<string>}
	 */
	getBannedBotNumbers() {
		const numbers = new Set();
		const bannedBots = this.getBannedBots();
		for (const b of bannedBots) {
			if (b?.phoneNumber) {
				const clean = String(b.phoneNumber)
					.split("@")[0]
					.split(":")[0]
					.replace(/[^0-9]/g, "");
				if (clean) numbers.add(clean);
			}
			if (b?.numero) {
				const clean = String(b.numero)
					.split("@")[0]
					.split(":")[0]
					.replace(/[^0-9]/g, "");
				if (clean) numbers.add(clean);
			}
		}
		return numbers;
	}

	/**
	 * Retorna o Set de IDs/nomes em lowercase de bots que estão marcados como banido: true e enabled: false
	 * Usado para desconsiderar bots antigos banidos/desativados no histórico de estadias
	 * @returns {Set<string>}
	 */
	getBannedDisabledBotIds() {
		const ids = new Set();
		try {
			const botsPath = path.resolve(__dirname, "../bots.json");
			const raw = require("fs").readFileSync(botsPath, "utf8");
			const bots = JSON.parse(raw);
			if (Array.isArray(bots)) {
				for (const b of bots) {
					if (b && b.banido === true && b.enabled === false) {
						if (b.nome) ids.add(String(b.nome).toLowerCase());
						if (b.id) ids.add(String(b.id).toLowerCase());
					}
				}
			}
		} catch (e) {
			this.logger.warn("Erro ao ler bots.json em getBannedDisabledBotIds:", e.message);
		}
		return ids;
	}

	/**
	 * Verifica se algum bot banido habilitado está atualmente presente nos participantes do convite
	 * @param {Object} inviteInfoData
	 * @returns {boolean}
	 */
	hasBannedBotInGroup(inviteInfoData) {
		const participants = inviteInfoData?.Participants || inviteInfoData?.participants;
		if (!participants || !Array.isArray(participants)) {
			return false;
		}
		const bannedNumbers = this.getBannedBotNumbers();
		if (bannedNumbers.size === 0) return false;

		for (const p of participants) {
			const rawNum =
				typeof p === "string" ? p : p?.PhoneNumber || p?.JID || p?.phoneNumber || p?.jid || "";
			const cleanNum = String(rawNum)
				.split("@")[0]
				.split(":")[0]
				.replace(/[^0-9]/g, "");
			if (cleanNum && bannedNumbers.has(cleanNum)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Verifica se o grupo possui canal de stream configurado (Twitch, Kick ou YouTube)
	 * @param {string} groupJid
	 * @returns {Promise<boolean>}
	 */
	async groupHasStreamChannel(groupJid) {
		if (!groupJid) return false;
		try {
			const group = await this.database.getGroup(groupJid);
			if (!group) return false;
			const hasTwitch = Array.isArray(group.twitch) && group.twitch.length > 0;
			const hasKick = Array.isArray(group.kick) && group.kick.length > 0;
			const hasYoutube = Array.isArray(group.youtube) && group.youtube.length > 0;
			const hasTiktok = Array.isArray(group.tiktok) && group.tiktok.length > 0;
			return hasTwitch || hasKick || hasYoutube || hasTiktok;
		} catch (err) {
			this.logger.error(`Erro ao checar canais de stream do grupo ${groupJid}:`, err);
			return false;
		}
	}

	/**
	 * Seleciona bot VIP habilitado e disponível para aceitar convite (ex: doadores R$100+)
	 * @returns {WhatsAppBotGo|null}
	 */
	selectVipBot() {
		try {
			const allBots = this.database?.botInstances || [];
			const vipBots = allBots.filter((b) => {
				if (!b || b.banido || !b.vip) return false;
				if (b.enabled === false) return false;
				if (b.useTelegram || b.useDiscord) return false;
				if (b.ignoreInvites) return false;
				if (!b.client || typeof b.client.acceptInvite !== "function") return false;
				return true;
			});
			return vipBots[0] || null;
		} catch (err) {
			this.logger.error("Erro ao selecionar bot VIP:", err);
			return null;
		}
	}

	/**
	 * Identifica quais bots conhecidos estão atualmente presentes nos participantes do grupo
	 * @param {Object} inviteInfoData - Dados retornados por getInviteInfo
	 * @param {Object} [options]
	 * @param {boolean} [options.excludeBanned=true]
	 * @returns {string[]} Array de números dos bots presentes no grupo
	 */
	getBotsInGroupFromInvite(inviteInfoData, { excludeBanned = true } = {}) {
		const botsInGroup = [];
		const participants = inviteInfoData?.Participants || inviteInfoData?.participants;
		if (!participants || !Array.isArray(participants)) {
			return botsInGroup;
		}

		const knownBotNumbers = this.getKnownBotNumbers({ excludeBanned });
		for (const p of participants) {
			const rawNum =
				typeof p === "string" ? p : p?.PhoneNumber || p?.JID || p?.phoneNumber || p?.jid || "";
			const cleanNum = String(rawNum)
				.split("@")[0]
				.split(":")[0]
				.replace(/[^0-9]/g, "");
			if (cleanNum && knownBotNumbers.has(cleanNum)) {
				if (!botsInGroup.includes(cleanNum)) {
					botsInGroup.push(cleanNum);
				}
			}
		}

		return botsInGroup;
	}

	/**
	 * Avalia a solicitação de convite no modo RECENTLY_BANNED
	 * @param {Object} params
	 * @returns {Promise<{ shouldAutoAccept: boolean, reason: string, bannedModeReject?: string }>}
	 */
	async evaluateAutoAcceptRecentlyBanned({
		isDonator = false,
		donateValue = 0,
		wasInGroupBefore = false,
		hasBotInGroup = false,
		hasBannedBotInGroup = false,
		participantCount = 0,
		groupJid = null
	}) {
		if (
			process.env.DISABLE_INVITE_AUTO_ACCEPT === "true" ||
			process.env.DISABLE_AUTO_ACCEPT === "true"
		) {
			return {
				shouldAutoAccept: false,
				reason: "Auto-accept desativado via configuração (.env)"
			};
		}

		// Se já existe um bot ativo no grupo atualmente, nunca adicionar outro
		if (hasBotInGroup) {
			return {
				shouldAutoAccept: false,
				reason: "Já existe um bot no grupo atualmente"
			};
		}

		// 1. Donates: Continua aceitando normalmente
		if (isDonator) {
			return {
				shouldAutoAccept: true,
				reason: `Doador (R$${donateValue}) - Aceite em modo RECENTLY_BANNED`
			};
		}

		// Se a ravena que está no grupo está banida, só deve aceitar se for de donate
		if (hasBannedBotInGroup) {
			return {
				shouldAutoAccept: false,
				bannedModeReject: "banned_bot_requires_donation",
				reason: "Ravena no grupo está banida (auto-accept permitido apenas para doadores)"
			};
		}

		// 2. Grupos que nunca tiveram a ravena (novos): Não aceitar
		const hadBot = wasInGroupBefore;
		if (!hadBot) {
			return {
				shouldAutoAccept: false,
				bannedModeReject: "new_group",
				reason: "Grupo novo (modo RECENTLY_BANNED: aceitando apenas reposição de ravenas)"
			};
		}

		// 3. Grupos com histórico anterior comprovado:
		// Se >= 15 membros OU Grupo com canal twitch/kick/youtube configurado: aceitar automaticamente
		const hasStreamChannel = await this.groupHasStreamChannel(groupJid);
		const count = typeof participantCount === "number" ? participantCount : 0;

		if (count >= 15 || hasStreamChannel) {
			const justification = count >= 15 ? `${count} membros` : "canal de live configurado";
			return {
				shouldAutoAccept: true,
				reason: `Reposição de ravena (${justification})`
			};
		}

		// Caso contrário, negar e adicionar na mensagem "Grupo pequeno pendente"
		return {
			shouldAutoAccept: false,
			bannedModeReject: "small_group",
			reason: "Grupo pequeno pendente"
		};
	}

	/**
	 * Seleciona o melhor bot elegível para entrar no grupo automaticamente
	 * Critérios:
	 * - Bot normal (habilitado, não vip, não privado, não comunitário, não banido, não telegram/discord)
	 * - Menor quantidade de mensagens nos últimos 3 dias via load_reports
	 * - Máximo de 3 grupos a cada 30 minutos
	 * @returns {Promise<WhatsAppBotGo|null>}
	 */
	async selectBestBotForAutoJoin() {
		try {
			const allBots = this.database.botInstances || [];
			const eligibleBots = allBots.filter((b) => {
				if (!b || b.banido || b.vip || b.privado || b.comunitario) return false;
				if (b.useTelegram || b.useDiscord) return false;
				if (b.ignoreInvites) return false;
				if (!b.client || typeof b.client.acceptInvite !== "function") return false;
				return true;
			});

			if (eligibleBots.length === 0) {
				this.logger.warn("Nenhum bot normal elegível e disponível para auto-join");
				return null;
			}

			// Busca totais de mensagens nos últimos 3 dias
			const messageTotals = await this.database.getBotsMessageTotals();

			// Ordena por menor mensagens nos últimos 3 dias
			eligibleBots.sort((a, b) => {
				const countA = messageTotals.get(a.id) || 0;
				const countB = messageTotals.get(b.id) || 0;
				return countA - countB;
			});

			for (const candidate of eligibleBots) {
				if (InviteSystem.canBotJoin(candidate.id)) {
					return candidate;
				}
			}

			this.logger.warn("Todos os bots elegíveis atingiram o limite de 3 grupos em 30 minutos");
			return null;
		} catch (err) {
			this.logger.error("Erro ao selecionar bot para auto join:", err);
			return null;
		}
	}

	/**
	 * Formata o Dossiê do Solicitante para exibição nos logs do WhatsApp
	 * @param {Object|null} user360 - Dossiê 360 do usuário retornado pelo MemoryService
	 * @param {string} [authorId] - JID/LID do solicitante
	 * @returns {string} Texto formatado para o log
	 */
	formatUserDossierForLog(user360, authorId) {
		if (
			!user360 ||
			(!user360.facts?.length && !user360.active_groups?.length && !user360.games?.donation)
		) {
			return `\n📋 *Dossiê do Solicitante:* Sem histórico prévio memorizado.\n`;
		}

		let text = `\n📋 *Dossiê do Solicitante:*\n`;
		text += `• *ID Canônico:* ${user360.canonical_user_id || authorId}\n`;
		if (user360.display_name && user360.display_name !== user360.canonical_user_id) {
			text += `• *Nome Conhecido:* ${user360.display_name}\n`;
		}

		// Fatos memorizados
		if (Array.isArray(user360.facts) && user360.facts.length > 0) {
			text += `• *Fatos Memorizados (${user360.facts.length}):*\n`;
			const shownFacts = user360.facts.slice(0, 5);
			shownFacts.forEach((f) => {
				const cat = f.category && f.category !== "general" ? `[${f.category}] ` : "";
				text += `  - ${cat}${f.fact_text}\n`;
			});
			if (user360.facts.length > 5) {
				text += `  _(+${user360.facts.length - 5} outros fatos no dossiê)_\n`;
			}

			// Verificação heurística de alertas para os moderadores
			const factsBlob = user360.facts
				.map((f) => f.fact_text || "")
				.join(" ")
				.toLowerCase();
			const hasUnderageClues =
				/\b(menor de idade|crian[cç]a|anos de idade|estuda no \d|ensino fundamental|ensino m[eé]dio|escola|col[eé]gio)\b/i.test(
					factsBlob
				);
			const hasProblematicClues =
				/\b(banido|trava zap|travazap|ofens|racis|gore|spam|toxic|flood|xing|problem[aá]tic)\b/i.test(
					factsBlob
				);

			if (hasUnderageClues) {
				text += `  ⚠️ *Alerta:* Menção a possível menor de idade ou escola nos fatos!\n`;
			}
			if (hasProblematicClues) {
				text += `  🚨 *Alerta:* Menção a comportamento de risco nos fatos!\n`;
			}
		} else {
			text += `• *Fatos Memorizados:* Nenhum fato semântico extraído.\n`;
		}

		// Atividade / Jogos
		const extra = [];
		if (user360.games?.donation) {
			extra.push(`Doador R$${user360.games.donation.valor}`);
		}
		if (user360.games?.fishing?.level > 1) {
			extra.push(`Pesca Nv.${user360.games.fishing.level}`);
		}
		if (Array.isArray(user360.active_groups) && user360.active_groups.length > 0) {
			const totalMsgs = user360.active_groups.reduce((acc, g) => acc + (g.msgs_count || 0), 0);
			extra.push(`${user360.active_groups.length} grupos ativos (${totalMsgs} msgs)`);
		}
		if (extra.length > 0) {
			text += `• *Atividade:* ${extra.join(" | ")}\n`;
		}

		return text;
	}

	/**
	 * Formata o resumo do Dossiê do Solicitante para o prompt da LLM
	 * @param {Object|null} user360
	 * @returns {string}
	 */
	formatUserDossierForPrompt(user360) {
		if (
			!user360 ||
			(!user360.facts?.length && !user360.active_groups?.length && !user360.games?.donation)
		) {
			return "Nenhum histórico ou fato prévio memorizado sobre este usuário (usuário novo ou sem interações registradas).";
		}

		const lines = [];
		lines.push(`ID Canônico: ${user360.canonical_user_id}`);
		if (user360.display_name) {
			lines.push(`Nome(s) conhecido(s): ${user360.display_name}`);
		}

		if (Array.isArray(user360.facts) && user360.facts.length > 0) {
			lines.push("Fatos memorizados sobre o usuário:");
			user360.facts.slice(0, 8).forEach((f) => {
				lines.push(`- [${f.category || "geral"}] ${f.fact_text}`);
			});
		} else {
			lines.push("Fatos conhecidos: Nenhum fato memorizado.");
		}

		if (user360.games?.donation) {
			lines.push(`Histórico de doação: R$${user360.games.donation.valor}`);
		}
		if (Array.isArray(user360.active_groups) && user360.active_groups.length > 0) {
			lines.push(`Interações recentes: Presente em ${user360.active_groups.length} grupos.`);
		}

		return lines.join("\n");
	}

	/**
	 * Formata o Dossiê do Grupo para exibição nos logs do WhatsApp
	 * @param {Object|null} group360 - Dossiê do grupo retornado pelo MemoryService
	 * @param {string} [groupJid] - JID do grupo (@g.us)
	 * @returns {string} Texto formatado para o log
	 */
	formatGroupDossierForLog(group360, groupJid) {
		if (
			!group360 ||
			(!group360.profile && (!group360.dossiers || group360.dossiers.length === 0))
		) {
			return "";
		}

		let text = `\n🏛️ *Dossiê do Grupo (@g.us):*\n`;
		const p = group360.profile;
		if (p) {
			if (p.vibe_summary) {
				text += `• *Vibe:* ${p.vibe_summary}\n`;
			}
			if (typeof p.average_problematic_score === "number") {
				text += `• *Nota Média de Risco:* ${p.average_problematic_score.toFixed(1)}/10\n`;
			}
			if (p.frequent_topics) {
				try {
					const topics =
						typeof p.frequent_topics === "string"
							? JSON.parse(p.frequent_topics)
							: p.frequent_topics;
					if (Array.isArray(topics) && topics.length > 0) {
						text += `• *Tópicos Recorrentes:* ${topics.join(", ")}\n`;
					}
				} catch (e) {}
			}
			if (p.latest_summary) {
				text += `• *Último Resumo:* ${p.latest_summary}\n`;
			}
		}

		// Histórico de avaliações / dossiês de moderação
		if (Array.isArray(group360.dossiers) && group360.dossiers.length > 0) {
			text += `• *Dossiês de Moderação (${group360.dossiers.length}):*\n`;
			group360.dossiers.slice(0, 3).forEach((d, idx) => {
				try {
					const dj =
						typeof d.dossier_json === "string" ? JSON.parse(d.dossier_json) : d.dossier_json;
					const dateStr = d.created_at
						? ` (${new Date(d.created_at).toLocaleDateString("pt-BR")})`
						: "";
					const underageTag = d.is_underage || dj?.is_underage ? " 👶 [Menores]" : "";
					const score =
						typeof d.problematic_score === "number"
							? d.problematic_score
							: (dj?.problematic_score ?? 0);
					let evText = "";
					if (Array.isArray(dj?.classified_items) && dj.classified_items.length > 0) {
						evText =
							"\n" +
							dj.classified_items
								.map((it) => `    • *${it.category}:* "${it.evidence}"`)
								.join("\n");
					}
					text += `  ${idx + 1}. *[${dj?.type || "geral"}]* Nota: *${score}/10*${underageTag}${dateStr}\n  - Resumo: ${dj?.summary || "Sem resumo"}${evText}\n`;
				} catch (e) {}
			});
		}

		return text;
	}

	/**
	 * Formata o resumo do Dossiê do Grupo para o prompt da LLM
	 * @param {Object|null} group360
	 * @returns {string}
	 */
	formatGroupDossierForPrompt(group360) {
		if (
			!group360 ||
			(!group360.profile && (!group360.dossiers || group360.dossiers.length === 0))
		) {
			return "Nenhum dossiê prévio registrado para este grupo na memória.";
		}

		const lines = [];
		lines.push(`ID do Grupo: ${group360.group_id}`);
		const p = group360.profile;
		if (p) {
			if (p.vibe_summary) lines.push(`Vibe observada: ${p.vibe_summary}`);
			if (typeof p.average_problematic_score === "number") {
				lines.push(`Nota média de risco histórica: ${p.average_problematic_score.toFixed(1)}/10`);
			}
			if (p.latest_summary) lines.push(`Último resumo das atividades: ${p.latest_summary}`);
		}

		if (Array.isArray(group360.dossiers) && group360.dossiers.length > 0) {
			lines.push("Histórico de dossiês de moderação anteriores:");
			group360.dossiers.slice(0, 3).forEach((d) => {
				try {
					const dj =
						typeof d.dossier_json === "string" ? JSON.parse(d.dossier_json) : d.dossier_json;
					const underageInfo =
						d.is_underage || dj?.is_underage ? " [MENORES DE IDADE DETECTADOS]" : "";
					lines.push(
						`- Tipo: ${dj?.type || "geral"} | Risco: ${d.problematic_score ?? dj?.problematic_score ?? 0}/10${underageInfo}: ${dj?.summary || ""}`
					);
				} catch (e) {}
			});
		}

		return lines.join("\n");
	}

	/**
	 * Avalia a solicitação de convite com a LLM
	 * @param {Object} params
	 * @returns {Promise<{ shouldAutoAccept: boolean, reason: string, rawResponse?: string }>}
	 */
	async evaluateAutoAcceptWithLLM({
		userName,
		authorId,
		groupName,
		participantCount,
		description,
		reason,
		isDonator = false,
		donateValue = 0,
		wasInGroupBefore = false,
		hasBotInGroup = false,
		hasBannedBotInGroup = false,
		userDossier = null,
		groupDossier = null,
		groupJid = null
	}) {
		if (!userDossier && authorId) {
			try {
				const MemoryService = require("./services/MemoryService");
				userDossier = await MemoryService.getInstance().getUser360(authorId);
			} catch (dossierErr) {
				this.logger.warn(
					`Erro ao carregar dossiê de usuário no evaluateAutoAcceptWithLLM: ${dossierErr.message}`
				);
			}
		}

		if (!groupDossier && groupJid) {
			try {
				const MemoryService = require("./services/MemoryService");
				groupDossier = await MemoryService.getInstance().getGroup360(groupJid);
			} catch (groupDossierErr) {
				this.logger.warn(
					`Erro ao carregar dossiê de grupo no evaluateAutoAcceptWithLLM: ${groupDossierErr.message}`
				);
			}
		}
		if (
			process.env.DISABLE_INVITE_AUTO_ACCEPT === "true" ||
			process.env.DISABLE_AUTO_ACCEPT === "true"
		) {
			return {
				shouldAutoAccept: false,
				reason: "Auto-accept desativado via configuração (.env)"
			};
		}

		// Se já existe um bot no grupo atualmente, NUNCA adicionar outro, independente do convite (inclusive se for doador)
		if (hasBotInGroup) {
			return {
				shouldAutoAccept: false,
				reason: "Já existe um bot no grupo atualmente"
			};
		}

		// Se a ravena que está no grupo está banida, só deve aceitar se for de donate
		if (hasBannedBotInGroup && !isDonator) {
			return {
				shouldAutoAccept: false,
				reason: "Ravena presente no grupo está banida (auto-accept permitido apenas para doadores)"
			};
		}

		// Se o bot já esteve no grupo: é porque removeram e não deve ser aceito automaticamente (desconsiderar se for doador)
		if (wasInGroupBefore && !isDonator) {
			return {
				shouldAutoAccept: false,
				reason:
					"Bot já esteve neste grupo anteriormente (se saiu/removeram, não deve ser aceito automaticamente)"
			};
		}

		// Doador acima de R$49: Aceite automático direto
		if (isDonator && donateValue > 49) {
			return {
				shouldAutoAccept: true,
				reason: `Doador VIP (R$${donateValue}) - Aceite automático garantido`
			};
		}

		// 1. Pré-filtros determinísticos para economizar tokens
		// Se doador >= 10, aceita independente da quantidade de membros
		if (!isDonator || donateValue < 10) {
			if (typeof participantCount === "number" && participantCount < 3) {
				return {
					shouldAutoAccept: false,
					reason: `Grupo com poucos participantes (${participantCount} membros)`
				};
			}
		}

		// Se for doador, caracteres estranhos não são um problema
		if (!isDonator) {
			if (hasStrangeCharacters(userName)) {
				return {
					shouldAutoAccept: false,
					reason: "Caracteres estranhos/ornamentais no nome do usuário"
				};
			}

			if (hasStrangeCharacters(groupName)) {
				return {
					shouldAutoAccept: false,
					reason: "Caracteres estranhos/ornamentais no título do grupo"
				};
			}

			if (hasStrangeCharacters(description)) {
				return {
					shouldAutoAccept: false,
					reason: "Caracteres estranhos/ornamentais na descrição do grupo"
				};
			}
		}

		// Rejeição de grupos de teste pelo título
		const normGroupName = (groupName || "")
			.toLowerCase()
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "");
		if (/\b(teste|testes|test|tests|testar|testando)\b/i.test(normGroupName)) {
			return {
				shouldAutoAccept: false,
				reason: `Grupo de testes identificado no título ("${groupName}")`
			};
		}

		// Rejeição de motivos com menção a teste
		const normReason = (reason || "")
			.toLowerCase()
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "");
		if (
			/\b(testar|teste|testes|testando)\b/i.test(normReason) ||
			normReason.includes("para testar") ||
			normReason.includes("pra testar") ||
			normReason.includes("so teste")
		) {
			return {
				shouldAutoAccept: false,
				reason: `Motivo menciona teste ("${reason}")`
			};
		}

		// Se doador >= 30, aceita mesmo com motivo ruim
		if (!isDonator || donateValue < 30) {
			const weakCheck = InviteSystem.isWeakOrGenericReason(reason);
			if (weakCheck.isWeak) {
				return {
					shouldAutoAccept: false,
					reason: weakCheck.reason
				};
			}
		}

		// 2. Avaliação via LLM
		try {
			const llmService = LLMService.getInstance();
			const autoAcceptSchema = {
				type: "json_schema",
				json_schema: {
					name: "auto_accept_evaluation",
					schema: {
						type: "object",
						properties: {
							should_auto_accept: {
								type: "boolean",
								description:
									"True apenas se o grupo cumprir todos os critérios para ser aceito automaticamente."
							},
							reason: {
								type: "string",
								description:
									"Explicação concisa (em português) do motivo para aceitar ou recusar automaticamente."
							}
						},
						required: ["should_auto_accept", "reason"],
						additionalProperties: false
					}
				}
			};

			const systemPrompt = `Você é um avaliador criterioso de convites de grupos para bots de WhatsApp.
Seu objetivo é decidir se um grupo deve ser ACEITO AUTOMATICAMENTE ou se deve ser enviado para moderação manual humana.

REGRAS ESTRITAS DE REJEIÇÃO (NUNCA ACEITAR AUTOMATICAMENTE):
1. Caracteres estranhos/fontes ornamentais/zalgo no nome da pessoa, grupo ou descrição (desconsiderar se o usuário for doador — se for doador, caracteres estranhos NÃO são um problema). (OBS: emojis normais e símbolos comuns como ®, ©, ™, etc. NÃO são caracteres estranhos. Caracteres estranhos referem-se a fontes modificadas/personalizadas como 𝓡, 𝓑, 𝖲, 𝗔, 𝕝, 𝚐, alfabetos exóticos usados apenas para enfeitar letras, ou zalgo/combinações abusivas de acentos decorativos).
2. Grupos com menos de 3 pessoas (a menos que o usuário seja doador R$10+).
3. Grupos que pareçam ser de menor de idade (turmas de colégio, escola, 5° ano, 6° ano, 8° ano, série, vocabulário infantil/underage) ou cujo Dossiê Histórico do Grupo registre presença comprovada de menores de até 16 anos ('is_underage').
4. Solicitante identificado como CRIANÇA OU ADOLESCENTE (até 16 anos) no dossiê de memória (ex: menção a idade < 17 anos, séries escolares/ensino fundamental, comportamento declaradamente infantil). NUNCA aceitar convite enviado por menor de idade! (Atenção: 17 anos ou mais é considerado jovem adulto/adulto).
5. Solicitante identificado como PROBLEMÁTICO no dossiê de memória (histórico de toxicidade, banimentos de outros grupos, assédio, spam, travazap, racismo, gore, pornografia, ofensas graves ou invasão de grupos). NUNCA aceitar se o solicitante for problemático!
6. Grupo com histórico problemático no dossiê (nota média de risco > 6/10, histórico de 'is_problematic', ou evidências graves de crimes, racismo, gore, ódio, assédio). NUNCA aceitar grupo de risco!
7. Motivos ruins, preguiçosos, fracos ou incompletos: a frase do motivo DEVE ser pelo menos 1 frase concisa e completa explicando claramente a utilidade/finalidade do bot no grupo (ex: entretenimento dos membros, figurinhas, jogos, etc.). Frases como "sou adm pode entrar", "sou adm", "sou admin", "sou dono", "tenho permissão", "entra aí", "pode entrar", ou que apenas afirmem cargo/permissão SEM justificar o uso real do bot, NÃO são consideradas boas e NUNCA devem ser aceitas automaticamente (a menos que o usuário seja doador R$30+).
8. Título, descrição ou motivo com qualquer sinal de racismo, homofobia, xenofobia, assédio, pedofilia, drogas ilícitas, gore, extremismo ou ódio (NUNCA aceitar, mesmo se for doador).
9. Grupos de teste ou com finalidade de testes (palavra 'teste'/'testar' no nome do grupo, descrição ou motivo).
10. Já existe um bot no grupo atualmente (NUNCA aceitar outro, independente do convite).
11. O bot já esteve no grupo anteriormente (se saiu/removeram, não deve ser aceito, a menos que o solicitante seja doador).
12. Se a ravena que está no grupo estiver banida, NUNCA aceitar automaticamente a menos que o solicitante seja doador.

CRITÉRIOS POSITIVOS PARA ACEITAÇÃO AUTOMÁTICA:
1. Usuário Doador (grande peso):
   - Se for doador, caracteres estranhos ou fontes ornamentais NÃO são um problema.
   - R$1 a R$10: Aceitar mesmo com motivo intermediário/simples se a descrição for coerente.
   - R$10 a R$30: Aceitar independente da quantidade de membros.
   - R$30 a R$49: Aceitar mesmo com motivo ruim/fraco.
   - Acima de R$49: Sempre aceitar (desde que sem conteúdo ilegal/ódio/menores/usuário problemático).
2. Motivo conciso e completo: pelo menos uma frase completa, coerente e educada, explicando a finalidade ou função desejada no grupo (jogos, figurinhas, interação), sem se limitar a dizer que é adm ou tem permissão.
3. Grupo de streamer: possui nome ou link de canal (Twitch, YouTube, Kick) na descrição ou tags "[OFF]" ou "[ON]" no título.
4. Usuário ou grupo conhecido positivamente na comunidade (dossiê indica usuários ativos, respeitosos, jogos).

Seja exigente: em caso de dúvida, falta de clareza ou risco potencial, recuse (should_auto_accept: false).
Responda APENAS com um objeto JSON no formato especificado.`;

			const donorInfo = isDonator ? `Sim (💸 R$${donateValue} 💰)` : "Não";
			const userDossierPromptSummary = this.formatUserDossierForPrompt(userDossier);
			const groupDossierPromptSummary = this.formatGroupDossierForPrompt(groupDossier);

			const prompt = `Analise a solicitação de convite abaixo:

- Usuário solicitante: "${userName}" (${authorId.split("@")[0]})
- Doador: ${donorInfo}
- Dossiê do Solicitante na Memória:
${userDossierPromptSummary}
- Nome do Grupo: "${groupName || "Desconhecido"}"
- ID do Grupo: ${groupJid || "Desconhecido"}
- Membros: ${participantCount ?? "Desconhecido"}
- Já existe bot no grupo atualmente: ${hasBotInGroup ? "Sim" : "Não"}
- Ravena banida presente no grupo: ${hasBannedBotInGroup ? "Sim" : "Não"}
- Bot já esteve neste grupo antes: ${wasInGroupBefore ? "Sim" : "Não"}
- Descrição do Grupo: "${description || "Sem descrição"}"
- Dossiê Histórico do Grupo na Memória:
${groupDossierPromptSummary}
- Motivo enviado pelo usuário:
"${reason}"

Decida se este grupo deve ser aceito automaticamente.`;

			const response = await llmService.getCompletion({
				prompt,
				systemContext: systemPrompt,
				response_format: autoAcceptSchema,
				priority: 2,
				timeout: 30000
			});

			if (response) {
				const cleanResponse = response.replace(/```json|```/g, "").trim();
				const parsed = JSON.parse(cleanResponse);
				return {
					shouldAutoAccept: Boolean(parsed.should_auto_accept),
					reason: parsed.reason || "Avaliado pela IA",
					rawResponse: cleanResponse
				};
			} else {
				return {
					shouldAutoAccept: false,
					reason: "IA não retornou resposta"
				};
			}
		} catch (err) {
			this.logger.error("Erro ao avaliar convite com LLM:", err);
			return {
				shouldAutoAccept: false,
				reason: `Falha na avaliação IA: ${err.message}`
			};
		}
	}

	/**
	 * Processa uma mensagem privada que pode conter um link de convite
	 * @param {Object} message - O objeto da mensagem
	 * @returns {Promise<boolean>} - Se a mensagem foi tratada como um convite
	 */
	async processMessage(message) {
		try {
			// Processa apenas mensagens privadas
			if (message.group) return false;

			const text = message.type === "text" ? message.content : message.caption;
			if (!text) return false;

			// Ignora mensagens que são comandos (começam com !) - evita processar convites em comandos de super admin ou outros
			if (text.trimStart().startsWith("!")) return false;

			// Verifica se a mensagem contém um link de convite do WhatsApp
			const inviteMatch = text.match(/chat.whatsapp.com\/([a-zA-Z0-9]{10,50})/i);
			if (!inviteMatch) return false;

			const inviteLink = inviteMatch[0];
			const inviteCode = inviteMatch[1];
			const currentTime = Date.now();

			// Checa se o link é comunidade antes de iniciar cooldown ou pedir motivo
			let infoCheck = null;
			try {
				if (this.bot.client && typeof this.bot.client.getInviteInfo === "function") {
					infoCheck = await this.bot.client.getInviteInfo(inviteCode);
					// Checa se o link é comunidade antes de iniciar cooldown ou pedir motivo
					if (infoCheck && this.isCommunity(infoCheck)) {
						this.logger.info(
							`Ignorando convite de comunidade de ${message.author} (${inviteCode}) sem aplicar cooldown.`
						);
						if (message.origin && typeof message.origin.react === "function") {
							message.origin.react("👥");
						}
						await this.bot.sendMessage(
							message.author,
							"Este link parece ser de uma *comunidade*, e o bot não consegue entrar em comunidades inteiras. Por favor, tente novamente enviando o link do *grupo específico* dentro da comunidade que você deseja adicionar!"
						);
						return true;
					}

					if (infoCheck) {
						// Checa se já existe algum bot no grupo
						const botsInGroup = this.getBotsInGroupFromInvite(infoCheck);
						if (botsInGroup.length > 0) {
							this.logger.info(
								`Ignorando convite de ${message.author} (${inviteCode}): já existe bot no grupo (+${botsInGroup.join(", +")}). Sem cooldown.`
							);
							if (message.origin && typeof message.origin.react === "function") {
								message.origin.react("🤖");
							}
							await this.bot.sendMessage(message.author, this.getBotAlreadyInGroupMessage());
							return true;
						}

						// Checa se extras.invites.minMembros está configurado
						const configuredMinMembros = parseInt(this.bot?.extras?.invites?.minMembros, 10);
						const count = this.getParticipantCount(infoCheck);

						if (Number.isInteger(configuredMinMembros) && configuredMinMembros > 0) {
							if (count !== null && count < configuredMinMembros) {
								this.logger.info(
									`Ignorando convite de ${message.author} (${inviteCode}): grupo possui ${count} membros, mínimo exigido é ${configuredMinMembros}. Sem cooldown.`
								);
								if (message.origin && typeof message.origin.react === "function") {
									message.origin.react("👥");
								}
								await this.bot.sendMessage(
									message.author,
									this.getMinMembersMessage(configuredMinMembros)
								);
								return true;
							}
						}

						// Checa se o grupo tem apenas 1 membro (hard filter - não repassa o convite)
						if (count !== null && count <= 1) {
							this.logger.info(
								`Ignorando convite de grupo com apenas 1 membro de ${message.author} (${inviteCode}) sem repassar convite.`
							);
							if (message.origin && typeof message.origin.react === "function") {
								message.origin.react("👤");
							}
							const botName = this.bot.nomeExibir || "ravenabot";
							const communityLink = this.getCommunityLink();
							await this.bot.sendMessage(
								message.author,
								`Este grupo tem apenas 1 membro. Lembre-se que a ${botName} pode ser usada diretamente no PV, não tem necessidade de criar um grupo com ela! Se quiser testar os comandos, entre na comunidade da ravenabot:\n${communityLink}`
							);
							return true;
						}
					}
				}
			} catch (infoErr) {
				this.logger.debug(
					`Erro ao checar info prévia do convite ${inviteCode} em processMessage:`,
					infoErr?.message
				);
			}

			// Salva imediatamente o código de convite com o JID do grupo e autor no histórico
			try {
				const userName =
					message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pessoa";
				await this.database.addInviteHistory({
					code: inviteCode,
					groupJid: infoCheck?.JID || null,
					authorId: message.author,
					authorName: userName,
					timestamp: currentTime,
					reason: null
				});
				await this.database.savePendingJoin(inviteCode, {
					authorId: message.author,
					authorName: userName,
					groupJid: infoCheck?.JID || null
				});
			} catch (dbErr) {
				this.logger.error("Erro ao salvar histórico prévio de convite em processMessage:", dbErr);
			}

			const isBlocked = await this.database.isUserInviteBlocked(message.author.split("@")[0]);
			if (isBlocked) {
				this.logger.info(
					`Ignorando convite de usuário bloqueado: ${message.author} Link: ${inviteLink}`
				);
				message.origin.react("🛑");

				const lastNotify = this.blockedUserNotifyCache.get(message.author) || 0;
				// Notifica max 1x por semana (7 dias * 24h * 60m * 60s * 1000ms)
				if (currentTime - lastNotify > 7 * 24 * 60 * 60 * 1000) {
					await this.bot.sendMessage(
						message.author,
						`🛑 A ${this.bot.nomeExibir || "ravenabot"} não está mais recebendo convites de seu número, pois você foi bloqueado.`
					);
					// if (this.bot.grupoInvites) {
					// 	await this.bot.sendMessage(
					// 		this.bot.grupoInvites,
					// 		`🛑 Usuário bloqueado tentou enviar convite: ${message.author}\nLink: ${inviteLink}`
					// 	);
					// }
					this.blockedUserNotifyCache.set(message.author, currentTime);
				}

				return true;
			}

			// Verifica se o invite code está bloqueado
			const isInviteBlocked = await this.database.isInviteBlocked(inviteCode, null);
			if (isInviteBlocked) {
				this.logger.info(`Ignorando link de invite bloqueado: ${inviteLink}`);
				message.origin.react("🛑");
				await this.bot.sendMessage(
					message.author,
					`🛑 A ${this.bot.nomeExibir || "ravenabot"} não recebe mais convite deste grupo, pois ele foi bloqueado.`
				);

				// if (this.bot.grupoInvites) {
				// 	await this.bot.sendMessage(
				// 		this.bot.grupoInvites,
				// 		`🛑 Usuário ${message.author} tentou enviar convite de grupo bloqueado: ${inviteLink}`
				// 	);
				// }
				return true;
			}

			// Verifica o cooldown do usuário
			const lastUserInviteTime = this.userCooldowns.get(message.author);
			const userCooldownDurationMs = this.inviteCooldown * 60 * 1000; // Cooldown do usuário em milissegundos

			if (lastUserInviteTime && currentTime - lastUserInviteTime < userCooldownDurationMs) {
				this.logger.info(
					`Usuário ${message.author} está em cooldown para convites. Ignorando (invite? '${inviteMatch}').`
				);
				if (inviteMatch) {
					message.origin.react("⏰");
					return true;
				} else {
					return false;
				}
			}

			// Verifica o cooldown do grupo (inviteCode)
			const lastGroupInviteTime = this.groupInviteCooldowns.get(inviteCode);
			const groupCooldownDurationMs = this.inviteCooldown * 60 * 1000; // Cooldown do grupo em milissegundos

			if (lastGroupInviteTime && currentTime - lastGroupInviteTime < groupCooldownDurationMs) {
				this.logger.info(`Convite para o grupo ${inviteCode} está em cooldown. Ignorando.`);
				message.origin.react("⏱️");

				const lastGroupNotify = this.groupCooldownNotifyCache.get(inviteCode) || 0;
				// Notifica max 1x por hora
				if (currentTime - lastGroupNotify > 60 * 60 * 1000) {
					await this.bot.sendMessage(
						message.author,
						"⏱️ Você já enviou um convite recentemente, este link foi ignorado"
					);
					this.groupCooldownNotifyCache.set(inviteCode, currentTime);
				}
				return true; // Retorna true para parar o processamento aqui
			}

			this.logger.info(`Recebido convite de grupo de ${message.author}: ${inviteLink}`, {
				message
			});

			// Verifica se o usuário já tem uma solicitação pendente
			if (this.pendingRequests.has(message.author)) {
				// Limpa o timeout anterior
				clearTimeout(this.pendingRequests.get(message.author).timeout);
				this.pendingRequests.delete(message.author);
			}

			const preConvite = await readTexto(
				path.join(this.database.databasePath, "textos"),
				"invites_pre",
				"Informe o motivo para adicionar o bot ao grupo, enviando o código abaixo:"
			);

			// Gera código de verificação
			const verificationCode = this.rndString();

			// Pergunta o motivo para adicionar o bot
			await this.bot.sendMessage(message.author, `${preConvite}\n\`${verificationCode}\``);

			// Define um timeout para tratar o convite mesmo se o usuário não responder
			const timeoutId = setTimeout(
				() => {
					this.handleInviteRequest(
						message.author,
						inviteCode,
						inviteLink,
						"Nenhum motivo fornecido",
						message
					);
				},
				5 * 60 * 1000
			); // 5 minutos

			// Armazena a solicitação pendente
			this.pendingRequests.set(message.author, {
				inviteLink,
				inviteCode,
				timeout: timeoutId,
				verificationCode,
				preConviteContent: preConvite // Guarda o conteúdo para verificar preguiça depois
			});

			// Define o timestamp do último convite para o usuário (inicia o cooldown de usuário)
			this.userCooldowns.set(message.author, currentTime);
			// Define o timestamp do último convite para o grupo (inicia o cooldown de grupo)
			this.groupInviteCooldowns.set(inviteCode, currentTime);

			return true;
		} catch (error) {
			this.logger.error("Erro ao processar potencial convite:", error);
			return false;
		}
	}

	/**
	 * Processa uma mensagem de acompanhamento (motivo do convite)
	 * @param {Object} message - O objeto da mensagem
	 * @returns {Promise<boolean>} - Se a mensagem foi tratada como um motivo de convite
	 */
	async processFollowUpMessage(message) {
		try {
			// Processa apenas mensagens privadas
			if (message.group) return false;

			// Verifica se o usuário tem uma solicitação pendente
			if (!this.pendingRequests.has(message.author)) return false;

			// Somente mensagens de texto são consideradas como motivo
			if (message.type !== "text") return false;
			const text = message.content;
			if (!text) return false;

			const requestData = this.pendingRequests.get(message.author);
			const {
				inviteCode,
				inviteLink,
				timeout,
				verificationCode,
				preConviteContent,
				accumulatedMessages
			} = requestData;

			// 1. Verifica se enviou o código de verificação — ainda processado imediatamente
			if (verificationCode && text.trim().toLowerCase() === verificationCode.toLowerCase()) {
				clearTimeout(timeout);
				if (requestData.accumulationTimeout) clearTimeout(requestData.accumulationTimeout);
				this.pendingRequests.delete(message.author);
				await this.handleInviteRequest(
					message.author,
					inviteCode,
					inviteLink,
					text,
					message,
					verificationCode,
					preConviteContent
				);
				return true;
			}

			// Verifica se enviou frase de quem não sabe ler — também processado imediatamente
			if (
				(this.frasesNaoSabeLer || frasesNaoSabeLer).some((frase) =>
					text.toLowerCase().includes(frase.toLowerCase())
				)
			) {
				clearTimeout(timeout);
				if (requestData.accumulationTimeout) clearTimeout(requestData.accumulationTimeout);
				this.pendingRequests.delete(message.author);
				await this.handleInviteRequest(
					message.author,
					inviteCode,
					inviteLink,
					text,
					message,
					verificationCode,
					preConviteContent
				);
				return true;
			}

			// 2. Se já está acumulando mensagens, apenas adiciona ao buffer
			if (accumulatedMessages) {
				accumulatedMessages.push(text.trim());
				// Atualiza o requestData (array é mutável, mas mantemos a referência)
				this.pendingRequests.set(message.author, { ...requestData, accumulatedMessages });
				return true;
			}

			// 3. Primeira mensagem de motivo: cancela o timeout de 5 min e inicia acumulação de 30s
			clearTimeout(timeout);

			const newAccumulatedMessages = [text.trim()];

			const accumulationTimeoutId = setTimeout(() => {
				this._processAccumulatedReason(message.author, message).catch((err) =>
					this.logger.error("Erro ao processar motivo acumulado:", err)
				);
			}, 30 * 1000);

			this.pendingRequests.set(message.author, {
				...requestData,
				timeout: null,
				accumulatedMessages: newAccumulatedMessages,
				accumulationTimeout: accumulationTimeoutId
			});

			return true;
		} catch (error) {
			this.logger.error("Erro ao processar mensagem de acompanhamento de convite:", error);
			return false;
		}
	}

	/**
	 * Processa o motivo acumulado após o período de 30 segundos
	 * @param {string} authorId - ID do usuário
	 * @param {Object} originalMessage - Objeto da primeira mensagem de motivo
	 */
	async _processAccumulatedReason(authorId, originalMessage) {
		const requestData = this.pendingRequests.get(authorId);
		if (!requestData) return;

		const {
			inviteCode,
			inviteLink,
			verificationCode,
			preConviteContent,
			accumulatedMessages,
			secondChance
		} = requestData;

		const reason = (accumulatedMessages || []).join("\n").trim();

		// Sem motivo algum
		if (!reason) {
			this.pendingRequests.delete(authorId);
			await this.handleInviteRequest(
				authorId,
				inviteCode,
				inviteLink,
				"Nenhum motivo fornecido",
				originalMessage,
				verificationCode,
				preConviteContent
			);
			return;
		}

		// Verifica frases de quem não sabe ler antes de checar tamanho
		if (
			(this.frasesNaoSabeLer || frasesNaoSabeLer).some((frase) =>
				reason.toLowerCase().includes(frase.toLowerCase())
			)
		) {
			this.pendingRequests.delete(authorId);
			await this.handleInviteRequest(
				authorId,
				inviteCode,
				inviteLink,
				reason,
				originalMessage,
				verificationCode,
				preConviteContent
			);
			return;
		}

		// Verifica se o motivo é muito curto
		if (reason.length < MIN_REASON_LENGTH) {
			if (!secondChance) {
				// Primeira tentativa curta: dá segunda chance com nova janela de 30s
				const secondChanceMsg =
					`O motivo é apenas um filtro inicial pro criador analisar se seu grupo não vai fazer mau uso do bot. Não precisa ser nada absurdo, mas escreve pelo menos ${MIN_REASON_LENGTH} caracteres aí!\n\n` +
					"Vou te dar mais uma chance.";

				await this.bot.sendMessage(authorId, secondChanceMsg);

				// Nova janela de acumulação de 30s para a segunda chance
				const accumulationTimeoutId = setTimeout(() => {
					this._processAccumulatedReason(authorId, originalMessage).catch((err) =>
						this.logger.error("Erro ao processar motivo acumulado (2ª chance):", err)
					);
				}, 30 * 1000);

				this.pendingRequests.set(authorId, {
					...requestData,
					secondChance: true,
					accumulatedMessages: [],
					accumulationTimeout: accumulationTimeoutId,
					timeout: null
				});
				return;
			} else {
				// Segunda tentativa curta: aplica cooldown estendido e descarta
				this.pendingRequests.delete(authorId);

				try {
					const ignoredPath = path.join(
						this.database.databasePath,
						"textos",
						"invite_ignorado.txt"
					);
					const ignoredText = await fs
						.readFile(ignoredPath, "utf8")
						.catch(
							() =>
								"Parece que ler e escrever não é seu forte, né? Seu convite _não foi registrado_ e suas próximas requisições serão ignoradas durante algumas horas."
						);
					await this.bot.sendMessage(authorId, ignoredText);
				} catch (err) {
					await this.bot.sendMessage(
						authorId,
						"Parece que ler e escrever não é seu forte, né? Seu convite _não foi registrado_ e suas próximas requisições serão ignoradas durante algumas horas."
					);
				}

				const punishDuration = 10 * this.inviteCooldown * 60 * 1000;
				const normalDuration = this.inviteCooldown * 60 * 1000;
				const futureTime = Date.now() + punishDuration - normalDuration;
				this.userCooldowns.set(authorId, futureTime);
				return;
			}
		}

		// Motivo válido: processa o convite com todas as mensagens acumuladas
		this.pendingRequests.delete(authorId);
		await this.handleInviteRequest(
			authorId,
			inviteCode,
			inviteLink,
			reason,
			originalMessage,
			verificationCode,
			preConviteContent
		);
	}

	/**
	 * Trata uma solicitação de convite
	 * @param {string} authorId - ID do usuário que enviou o convite
	 * @param {string} inviteCode - O código de convite
	 * @param {string} inviteLink - O link de convite completo
	 * @param {string} reason - Motivo do convite
	 * @param {Object} message - Objeto da mensagem original
	 * @param {string} [verificationCode] - Código de verificação enviado ao usuário
	 * @param {string} [preConviteContent] - Conteúdo da mensagem pré-convite para verificação de preguiça
	 */
	async handleInviteRequest(
		authorId,
		inviteCode,
		inviteLink,
		reason,
		message,
		verificationCode,
		preConviteContent
	) {
		try {
			this.logger.info(
				`Processando solicitação de convite de ${authorId} para o código ${inviteCode}`
			);

			// Convite sem motivo (usuário não respondeu ao pedido): não descarta mais.
			// Segue o fluxo normal e é repassado ao grupo de convites marcado como
			// "sem motivo", para o admin decidir manualmente.
			const semMotivo = !reason || reason === "Nenhum motivo fornecido";
			if (semMotivo) {
				this.logger.info(
					`Convite ${inviteCode} de ${authorId} sem motivo informado: repassando ao grupo de convites como "sem motivo".`
				);
			}

			// Verifica preguiça (copiou parte do preConvite)
			if (!semMotivo && preConviteContent) {
				// Remove linhas comuns e compara
				const cleanReason = reason.trim().toLowerCase();
				// Pega trechos significantes do preConvite
				const phrases = [
					"recebi seu convite",
					"me envie uma mensagem pra me convencer",
					"se você copiar e colar algo aqui",
					"só vou encaminhar seu pedido depois",
					"infraestrutura do servidor e celulares é limitada"
				];

				if (phrases.some((p) => cleanReason.includes(p))) {
					await this.bot.sendMessage(
						authorId,
						"Você precisa informar um motivo, já vi que está com preguiça. _Convite Ignorado_"
					);
					// if (this.bot.grupoInvites) {
					// 	await this.bot.sendMessage(
					// 		this.bot.grupoInvites,
					// 		`⚠️ Usuário ${authorId} tentou copiar o texto do bot como motivo. Convite ignorado.`
					// 	);
					// }
					// Penalidade
					const punishDuration = 10 * this.inviteCooldown * 60 * 1000;
					const normalDuration = this.inviteCooldown * 60 * 1000;
					const futureTime = Date.now() + punishDuration - normalDuration;
					this.userCooldowns.set(authorId, futureTime);
					return;
				}
			}

			// Verifica se o usuário enviou o código de verificação como motivo
			if (
				verificationCode &&
				reason &&
				reason.trim().toLowerCase() === verificationCode.toLowerCase()
			) {
				this.logger.info(
					`Usuário ${authorId} enviou o código de verificação como motivo (${verificationCode}). Ignorando convite.`
				);

				// this.bot.sendMessage(
				// 	this.bot.grupoInvites,
				// 	`Usuário ${authorId} enviou o código de verificação como motivo (${verificationCode}). Ignorando convite.`
				// );

				try {
					const ignoredPath = path.join(
						this.database.databasePath,
						"textos",
						"invite_ignorado.txt"
					);
					const ignoredText = await fs
						.readFile(ignoredPath, "utf8")
						.catch(() => "Leitura não é o seu forte, né? _Convite ignorado._");
					await this.bot.sendMessage(authorId, ignoredText);
				} catch (err) {
					this.bot
						.sendMessage(authorId, "Leitura não é o seu forte, né? _Convite ignorado._")
						.catch((sendErr) =>
							this.logger.warn(
								`Falha ao avisar ${authorId} sobre convite ignorado:`,
								sendErr?.message || sendErr
							)
						);
				}

				const punishDuration = 10 * this.inviteCooldown * 60 * 1000;
				const normalDuration = this.inviteCooldown * 60 * 1000;

				const futureTime = Date.now() + punishDuration - normalDuration;
				this.userCooldowns.set(authorId, futureTime);

				return;
			}

			// Verifica se o motivo contém alguma frase de quem não sabe ler
			const matchedFraseNaoSabeLer =
				reason &&
				(this.frasesNaoSabeLer || frasesNaoSabeLer).find((frase) =>
					reason.toLowerCase().includes(frase.toLowerCase())
				);

			if (matchedFraseNaoSabeLer) {
				this.logger.info(
					`Usuário ${authorId} enviou frase que indica falta de leitura no motivo ("${matchedFraseNaoSabeLer}"). Ignorando convite.`
				);

				try {
					const ignoredPath = path.join(
						this.database.databasePath,
						"textos",
						"invite_ignorado.txt"
					);
					const ignoredText = await fs
						.readFile(ignoredPath, "utf8")
						.catch(() => "Leitura não é o seu forte, né? _Convite ignorado._");
					await this.bot.sendMessage(authorId, ignoredText);
				} catch (err) {
					this.bot
						.sendMessage(authorId, "Leitura não é o seu forte, né? _Convite ignorado._")
						.catch((sendErr) =>
							this.logger.warn(
								`Falha ao avisar ${authorId} sobre convite ignorado:`,
								sendErr?.message || sendErr
							)
						);
				}

				const punishDuration = 10 * this.inviteCooldown * 60 * 1000;
				const normalDuration = this.inviteCooldown * 60 * 1000;

				const futureTime = Date.now() + punishDuration - normalDuration;
				this.userCooldowns.set(authorId, futureTime);

				return;
			}

			let inviteInfoData = null;
			let otherBotsInGroup = [];
			let ownerMatch = false;

			try {
				const infoResponse = await this.bot.client.getInviteInfo(inviteCode);
				this.logger.debug("Invite info response:", infoResponse);

				if (infoResponse) {
					inviteInfoData = infoResponse;

					// 1. Check Community
					if (this.isCommunity(inviteInfoData)) {
						this.userCooldowns.delete(authorId);
						this.groupInviteCooldowns.delete(inviteCode);
						await this.bot.sendMessage(
							authorId,
							"Este link parece ser de uma *comunidade*, e o bot não consegue entrar em comunidades inteiras. Por favor, tente novamente enviando o link do *grupo específico* dentro da comunidade que você deseja adicionar!"
						);
						return;
					}

					// 2. Check bot already in group (fallback)
					otherBotsInGroup = this.getBotsInGroupFromInvite(inviteInfoData);
					if (otherBotsInGroup.length > 0) {
						this.logger.info(
							`Convite ignorado para ${inviteCode} em handleInviteRequest: já existe bot no grupo (${otherBotsInGroup.join(", ")}). Encerrando ciclo sem cooldown.`
						);
						this.userCooldowns.delete(authorId);
						this.groupInviteCooldowns.delete(inviteCode);
						if (message?.origin && typeof message.origin.react === "function") {
							message.origin.react("🤖");
						}
						await this.bot.sendMessage(authorId, this.getBotAlreadyInGroupMessage());
						return;
					}

					// 3. Check extras.invites.minMembros (fallback)
					const configuredMinMembros = parseInt(this.bot?.extras?.invites?.minMembros, 10);
					const count = this.getParticipantCount(inviteInfoData);
					if (
						Number.isInteger(configuredMinMembros) &&
						configuredMinMembros > 0 &&
						count !== null &&
						count < configuredMinMembros
					) {
						this.logger.info(
							`Convite ignorado para ${inviteCode} em handleInviteRequest: grupo possui ${count} membros, mínimo exigido é ${configuredMinMembros}. Encerrando ciclo sem cooldown.`
						);
						this.userCooldowns.delete(authorId);
						this.groupInviteCooldowns.delete(inviteCode);
						if (message?.origin && typeof message.origin.react === "function") {
							message.origin.react("👥");
						}
						await this.bot.sendMessage(authorId, this.getMinMembersMessage(configuredMinMembros));
						return;
					}

					// 4. Check 1 member (hard filter - não repassa o convite)
					if (count !== null && count <= 1) {
						this.logger.info(
							`Convite ignorado para ${inviteCode}: grupo tem apenas 1 membro (${inviteInfoData?.Name || "sem nome"}). Não repassando convite.`
						);
						this.userCooldowns.delete(authorId);
						this.groupInviteCooldowns.delete(inviteCode);
						if (message?.origin && typeof message.origin.react === "function") {
							message.origin.react("👤");
						}
						const botName = this.bot.nomeExibir || "ravenabot";
						const communityLink = this.getCommunityLink();
						await this.bot.sendMessage(
							authorId,
							`Este grupo tem apenas 1 membro. Lembre-se que a ${botName} pode ser usada diretamente no PV, não tem necessidade de criar um grupo com ela! Se quiser testar os comandos, entre na comunidade da ravenabot:\n${communityLink}`
						);
						return;
					}

					// 5. Check Owner PN
					if (inviteInfoData.OwnerPN) {
						// Normalize PNs
						const ownerNum = inviteInfoData.OwnerPN.split("@")[0];
						const authorNum = authorId.split("@")[0];
						if (ownerNum === authorNum) {
							ownerMatch = true;
						}
					}

					// Verifica se o JID do grupo está bloqueado (mesmo que o invite link tenha mudado)
					const isGroupBlocked = await this.database.isInviteBlocked(null, inviteInfoData.JID);
					if (isGroupBlocked) {
						this.logger.info(`Ignorando convite de JID bloqueado: ${inviteInfoData.JID}`);
						await this.bot.sendMessage(
							authorId,
							`🛑 A ${this.bot.nomeExibir || "ravenabot"} não recebe mais convite deste grupo, pois ele foi bloqueado.`
						);
						return;
					}
				}
			} catch (err) {
				this.logger.error(`Erro ao buscar invite info para ${inviteCode}:`, err);

				// Check for specific error (Example 3)
				if (
					err.message?.includes("not-authorized") ||
					err.message?.includes("401") ||
					err.response?.data?.error?.includes("not-authorized")
				) {
					await this.bot.sendMessage(
						authorId,
						"Este bot já foi removido do grupo e não consegue entrar mais, se tiver dúvidas, chame no !grupao"
					);
					return; // Stop processing
				}
				// Continue processing if other error (maybe API down), but warn
			}

			// Obtém informações do usuário
			const userName =
				message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Pessoa";

			// Salva o convite pendente no banco de dados
			const invite = {
				code: inviteCode,
				link: inviteLink,
				author: {
					id: authorId,
					name: userName
				},
				reason,
				timestamp: Date.now()
			};

			// Salva pending join com groupJid
			await this.database.savePendingJoin(inviteCode, {
				authorId,
				authorName: userName,
				groupJid: inviteInfoData?.JID || null
			});

			await this.database.addInviteHistory({
				code: inviteCode,
				groupJid: inviteInfoData?.JID || null,
				authorId,
				authorName: userName,
				timestamp: Date.now(),
				reason
			});

			if (inviteInfoData?.JID) {
				await this.database.updateInviteHistoryGroupJid(inviteCode, inviteInfoData.JID);
			}

			// Verifica se o bot já esteve no grupo anteriormente
			let wasInGroupBefore = false;
			let manualLeaveInfo = null;
			let groupPeriods = [];
			let groupDossier = null;
			let groupDossierText = "";

			if (inviteInfoData?.JID) {
				const bannedDisabledBotIds = this.getBannedDisabledBotIds();

				try {
					manualLeaveInfo = await this.database.getManualGroupLeave(inviteInfoData.JID);
					if (manualLeaveInfo) {
						const leaveBotId = String(manualLeaveInfo.bot_id || "").toLowerCase();
						// Se o bot que já esteve no grupo é um banido true e enabled false, não deve ser considerado
						if (!bannedDisabledBotIds.has(leaveBotId)) {
							wasInGroupBefore = true;
						}
					}
				} catch (leaveCheckErr) {
					this.logger.error("Erro ao verificar saída manual do grupo:", leaveCheckErr);
				}

				try {
					groupPeriods = await this.database.getGroupMembershipPeriods(inviteInfoData.JID);
					if (groupPeriods && groupPeriods.length > 0) {
						// Filtra apenas períodos de bots que NÃO sejam banido: true e enabled: false
						const validPeriods = groupPeriods.filter((p) => {
							const pBotId = String(p.bot_id || "").toLowerCase();
							return !pBotId || !bannedDisabledBotIds.has(pBotId);
						});
						if (validPeriods.length > 0) {
							wasInGroupBefore = true;
						}
					}
				} catch (periodsErr) {
					this.logger.error("Erro ao verificar períodos do grupo na base:", periodsErr);
				}

				try {
					const existingGroup = await this.database.getGroup(inviteInfoData.JID);
					if (existingGroup && !wasInGroupBefore) {
						// Se só achou pelo existingGroup (sem períodos válidos e sem manualLeave válido):
						// se todos os períodos registrados no grupo eram apenas de bots banidos/desativados, não marca wasInGroupBefore
						const hasOnlyBannedDisabledPeriods =
							groupPeriods &&
							groupPeriods.length > 0 &&
							groupPeriods.every((p) => {
								const pBotId = String(p.bot_id || "").toLowerCase();
								return pBotId && bannedDisabledBotIds.has(pBotId);
							});
						if (!hasOnlyBannedDisabledPeriods) {
							wasInGroupBefore = true;
						}
					}
				} catch (groupCheckErr) {
					this.logger.warn(`Erro ao verificar grupo na base: ${groupCheckErr.message}`);
				}

				// Carrega Dossiê do Grupo na memória se houver JID (@g.us)
				try {
					const MemoryService = require("./services/MemoryService");
					const memoryService = MemoryService.getInstance();
					groupDossier = await memoryService.getGroup360(inviteInfoData.JID);
					if (groupDossier) {
						groupDossierText = this.formatGroupDossierForLog(groupDossier, inviteInfoData.JID);
					}
				} catch (groupDossierErr) {
					this.logger.error("Erro ao carregar dossiê do grupo:", groupDossierErr);
				}
			}

			// Carrega Dossiê do Solicitante na memória
			let userDossier = null;
			let userDossierText = "";
			try {
				const MemoryService = require("./services/MemoryService");
				const memoryService = MemoryService.getInstance();
				userDossier = await memoryService.getUser360(authorId);
				userDossierText = this.formatUserDossierForLog(userDossier, authorId);
			} catch (userDossierErr) {
				this.logger.error("Erro ao carregar dossiê do solicitante:", userDossierErr);
			}

			// Verifica se o autor está na lista de doadores
			let isDonator = false;
			let donateValue = 0;

			try {
				const donations = await this.database.getDonations();

				if (donations && donations.length > 0) {
					const cleanAuthorId = authorId.replace(/[^0-9]/g, "");

					isDonator = donations.some((donation) => {
						if (donation.numero) {
							const cleanDonorNumber = donation.numero.replace(/[^0-9]/g, "");
							if (cleanDonorNumber.length > 10) {
								if (
									cleanDonorNumber.includes(cleanAuthorId) ||
									cleanAuthorId.includes(cleanDonorNumber)
								) {
									donateValue = Number(donation.valor) || 0;
									return true;
								}
							}
						}
						return false;
					});
				}
			} catch (donationError) {
				this.logger.error("Erro ao verificar se o autor é doador:", donationError);
			}

			// Doadores com valor menor que R$9,99 não são tratados como doadores para análise de auto-accept
			const MIN_DONATE_VALUE = 9.99;
			if (isDonator && donateValue < MIN_DONATE_VALUE) {
				this.logger.info(
					`[InviteSystem] Autor ${authorId} tem doacão de R$${donateValue} (< R$${MIN_DONATE_VALUE}), não será tratado como doador para auto-accept.`
				);
				isDonator = false;
			}

			// Avaliação para Auto-Accept (LLM normal ou RECENTLY_BANNED)
			let autoAccepted = false;
			let autoAcceptBot = null;
			let enqueuedAutoAccept = false;
			let queuePosition = 0;
			let llmReason = "";
			let evalResult = null;

			const isAutoAcceptDisabled =
				process.env.DISABLE_INVITE_AUTO_ACCEPT === "true" ||
				process.env.DISABLE_AUTO_ACCEPT === "true";
			const isRecentlyBanned = process.env.RECENTLY_BANNED === "true";

			if (isAutoAcceptDisabled) {
				llmReason = "Auto-accept desativado via configuração (.env)";
				this.logger.info(
					`[AutoAccept] Convite ${inviteCode} ignorando auto-accept (desativado via .env)`
				);
			} else if (semMotivo) {
				// Sem justificativa do usuário, não há base para auto-accept:
				// o convite segue para decisão manual no grupo de convites.
				llmReason = "Motivo não informado pelo usuário (sem justificativa para auto-accept)";
				this.logger.info(
					`[AutoAccept] Convite ${inviteCode} NÃO aceito automaticamente: ${llmReason}`
				);
			} else if (wasInGroupBefore && !isDonator && !isRecentlyBanned) {
				if (manualLeaveInfo) {
					llmReason = `Bot já foi removido manualmente deste grupo anteriormente (${manualLeaveInfo.group_name || "Desconhecido"})`;
				} else {
					llmReason = `Bot já esteve neste grupo anteriormente (se saiu/removeram, não deve ser aceito automaticamente)`;
				}
				this.logger.info(
					`[AutoAccept] Convite ${inviteCode} NÃO aceito automaticamente: ${llmReason}`
				);
			} else {
				try {
					// Sem inviteInfoData não temos o JID do grupo, impossibilitando análise segura
					if (!inviteInfoData) {
						llmReason =
							"Não foi possível obter informações do convite (link expirado, API indisponível ou grupo inexistente). Sem o JID, é impossível verificar se já existe bot no grupo ou histórico.";
						this.logger.warn(
							`[AutoAccept] Convite ${inviteCode} NÃO aceito automaticamente: ${llmReason}`
						);
					} else {
						const hasBannedBotInGroup = this.hasBannedBotInGroup(inviteInfoData);

						if (isRecentlyBanned) {
							evalResult = await this.evaluateAutoAcceptRecentlyBanned({
								isDonator,
								donateValue,
								wasInGroupBefore,
								hasBotInGroup: otherBotsInGroup.length > 0,
								hasBannedBotInGroup,
								participantCount: this.getParticipantCount(inviteInfoData) ?? 0,
								groupJid: inviteInfoData?.JID || null
							});
						} else {
							evalResult = await this.evaluateAutoAcceptWithLLM({
								userName,
								authorId,
								groupName: inviteInfoData?.Name,
								participantCount: inviteInfoData?.ParticipantCount,
								description:
									inviteInfoData?.Description ||
									inviteInfoData?.Desc ||
									inviteInfoData?.Topic ||
									"",
								reason,
								isDonator,
								donateValue,
								wasInGroupBefore,
								hasBotInGroup: otherBotsInGroup.length > 0,
								hasBannedBotInGroup,
								userDossier,
								groupDossier,
								groupJid: inviteInfoData?.JID || null
							});
						}

						llmReason = evalResult.reason;

						if (evalResult.shouldAutoAccept) {
							let selectedBot = null;

							if (this.bot?.comunitario) {
								// Bots comunitários: convites só devem ser aceitos automaticamente pelo próprio bot recebido, nunca por outros bots
								const isEligible =
									!this.bot.banido &&
									!this.bot.ignoreInvites &&
									!this.bot.useTelegram &&
									!this.bot.useDiscord &&
									this.bot.client &&
									typeof this.bot.client.acceptInvite === "function";

								if (isEligible) {
									if (InviteSystem.canBotJoin(this.bot.id)) {
										selectedBot = this.bot;
									} else {
										this.logger.warn(
											`[AutoAccept] Bot comunitário ${this.bot.id} atingiu o limite de 3 grupos em 30 minutos`
										);
										llmReason = `Aprovado pela IA (${evalResult.reason}), mas o bot comunitário ${this.bot.id} atingiu o limite de 3 grupos em 30 minutos`;
									}
								} else {
									this.logger.warn(
										`[AutoAccept] Bot comunitário ${this.bot.id} não está elegível/disponível para auto-join`
									);
									llmReason = `Aprovado pela IA (${evalResult.reason}), mas o bot comunitário ${this.bot.id} não está disponível para entrar`;
								}
							} else {
								// Se donate R$100 ou acima: Aceitar sempre no bot vip que está enabled
								if (isDonator && donateValue >= 100) {
									selectedBot = this.selectVipBot();
									if (selectedBot) {
										this.logger.info(
											`[AutoAccept] Convite ${inviteCode} direcionado para bot VIP (${selectedBot.id}) devido a donate R$${donateValue}`
										);
									} else {
										this.logger.warn(
											`[AutoAccept] Doador R$100+ (${donateValue}), mas nenhum bot VIP disponível. Tentando seleção normal.`
										);
									}
								}

								if (!selectedBot) {
									selectedBot = await this.selectBestBotForAutoJoin();
								}
							}

							if (selectedBot) {
								this.logger.info(
									`[AutoAccept] Convite ${inviteCode} aceito automaticamente pelo bot ${selectedBot.id}. Motivo: ${evalResult.reason}`
								);
								const joinResult = await selectedBot.client.acceptInvite(inviteCode);
								if (joinResult && joinResult.accepted) {
									autoAccepted = true;
									autoAcceptBot = selectedBot;
									InviteSystem.recordBotJoin(selectedBot.id);
									InviteSystem._pushRecentlyAccepted({
										inviteCode,
										authorId,
										authorName: userName,
										botId: selectedBot.id,
										groupName: inviteInfoData?.Name
									});
									await this.database.savePendingJoin(inviteCode, {
										authorId,
										authorName: userName,
										groupJid: inviteInfoData?.JID || null
									});
								} else {
									this.logger.warn(
										`[AutoAccept] Falha do bot ${selectedBot.id} ao aceitar convite: ${joinResult?.error || "Erro desconhecido"}`
									);
									llmReason = `Aprovado pela IA, mas bot ${selectedBot.id} falhou ao entrar (${joinResult?.error || "Erro"})`;
								}
							} else if (!this.bot?.comunitario) {
								// Nenhum bot disponível para entrar agora: criar fila com timer para ir aceitando aos poucos
								queuePosition = InviteSystem.enqueueInvite({
									inviteCode,
									authorId,
									authorName: userName,
									groupName: inviteInfoData?.Name,
									groupJid: inviteInfoData?.JID || null,
									reason,
									enqueuedAt: Date.now(),
									inviteSystem: this
								});
								enqueuedAutoAccept = true;
								const eta = InviteSystem.getETA(queuePosition);
								llmReason = `Aprovado para auto accept → Enfileirado na posição ${queuePosition} (Previsão: ${eta.tempo}, às ${eta.horaPrevista})`;
								this.logger.info(
									`[AutoAccept] Convite ${inviteCode} colocado na fila de espera na posição ${queuePosition}. ETA: ${eta.formatted}`
								);
							}
						}
					} // end else (inviteInfoData existe)
				} catch (evalErr) {
					this.logger.error("Erro no fluxo de auto-accept:", evalErr);
					llmReason = `Falha na avaliação: ${evalErr.message}`;
				}
			}

			// Envia notificação para o usuário
			let extraText = "";
			let addedAny = false;
			let headerText = "";

			if (evalResult?.bannedModeReject === "new_group" && !isDonator) {
				const bannedBots = this.getBannedBots({ onlyEnabled: true });
				const bannedBotName =
					bannedBots[0]?.nomeExibir || bannedBots[0]?.nome || this.bot.nomeExibir || "ravena";
				headerText = `🚨 A *${bannedBotName}* foi banida recentemente - neste momento, não estou aceitando nenhum convite novo, apenas repondo as ravenas no grupo\n\n`;
			} else if (evalResult?.bannedModeReject === "banned_bot_requires_donation" && !isDonator) {
				extraText += "\n- ⚠️ Ravena no grupo banida (reposição automática apenas para doadores)";
				addedAny = true;
			} else if (evalResult?.bannedModeReject === "small_group" && !isDonator) {
				extraText += "\n- ⚠️ Grupo pequeno pendente";
				addedAny = true;
			}

			if (inviteInfoData?.ParticipantCount !== undefined && inviteInfoData.ParticipantCount === 2) {
				const botName = this.bot.nomeExibir || "ravena";
				extraText += `\n- 😪 Este parece ser um grupo particular. Lembre-se que a ${botName} faz tudo no PV, não tem necessidade de criar um grupo com ela! Se quiser só brincar com os comandos, que tal entrar na nossa comunidade? Envie !grupao - temos grupos de downloads, jogos e bate papo.`;
				addedAny = true;
			}

			if (
				!isDonator &&
				((inviteInfoData?.Name && hasStrangeCharacters(inviteInfoData.Name)) ||
					(userName && hasStrangeCharacters(userName)))
			) {
				extraText +=
					"\n- ⛔️ *Evito* grupos e pessoas com esses caracteres estranhos, pois geralmente são crianças.";
				addedAny = true;
			}

			const hasBotInGroup = otherBotsInGroup.length > 0;
			if (hasBotInGroup) {
				extraText += "\n- 🚨 Já tem uma ravena no seu grupo!";
				addedAny = true;
			} else if (wasInGroupBefore) {
				extraText +=
					"\n- ⚠️ Alguma ravena já esteve no seu grupo e foi removida. É provável que seu convite não seja aceito";
				addedAny = true;
			}

			if (addedAny) {
				extraText += "\n- 🧾 *!convite* para saber mais.";
			}

			const posConvite = await readTexto(
				path.join(this.database.databasePath, "textos"),
				"invites_pos"
			);

			const finalUserMessage =
				headerText + "Seu convite foi recebido e será analisado." + extraText + posConvite;

			await this.bot.sendMessage(authorId, finalUserMessage);

			// Envia notificações para o grupoInvites do WhatsApp se configurado
			const targetGrupoInvites = this.bot.grupoInvites || process.env.GRUPO_INVITES;
			if (targetGrupoInvites) {
				try {
					let infoMessageHeader = `📩 *Nova Solicitação de Convite de Grupo*\n\n`;
					if (autoAccepted) {
						infoMessageHeader =
							`✨ *ACEITO AUTOMATICAMENTE:* ${llmReason}\n🤖 *Bot que entrou:* ${autoAcceptBot.id}\n\n` +
							infoMessageHeader;
					} else if (enqueuedAutoAccept) {
						const eta = InviteSystem.getETA(queuePosition);
						infoMessageHeader =
							`⏳ *AUTO ACCEPT (FILA DE ESPERA):* ${llmReason}\n⏰ *Previsão de entrada:* ${eta.tempo} (às *${eta.horaPrevista}*)\n📍 *Posição na fila:* ${queuePosition}\n\n` +
							infoMessageHeader;
					}
					if (isDonator) {
						infoMessageHeader = `💸💸 R$${donateValue} 💸💸\n` + infoMessageHeader;
					}
					// Avisa quando não há dados do convite (sem JID): jamais auto-aceitar
					if (!inviteInfoData) {
						infoMessageHeader =
							`⚠️ *SEM DADOS DO CONVITE* — Não foi possível obter informações do link. Auto-accept bloqueado por segurança.\n` +
							infoMessageHeader;
					}
					const ownerMark = ownerMatch ? " ✅" : "";

					let botWarning = "";
					if (otherBotsInGroup.length > 0) {
						const botsStr = otherBotsInGroup.map((b) => `+${b}`).join(", ");
						botWarning = `\n⚠️ *Bot ${botsStr} Já está neste grupo!*`;
					}

					let authorInvitesCount = 0;
					let groupInvitesCount = 0;
					let otherInvitersText = "";
					let membershipHistoryText = "";

					try {
						const authorInvites = await this.database.getInviteHistoryByAuthor(authorId);
						authorInvitesCount = authorInvites.length;
					} catch (err) {
						this.logger.error("Erro ao carregar histórico de convites do autor:", err);
					}

					try {
						const groupInvites = await this.database.getInviteHistoryByGroup(
							inviteInfoData?.JID || null,
							inviteCode
						);
						groupInvitesCount = groupInvites.length;

						const otherInvitersMap = new Map();
						const cleanCurrentAuthor = authorId.replace(/[^0-9]/g, "");
						for (const gi of groupInvites) {
							if (gi.author_id) {
								const cleanGiAuthor = gi.author_id.replace(/[^0-9]/g, "");
								if (cleanGiAuthor !== cleanCurrentAuthor) {
									otherInvitersMap.set(cleanGiAuthor, gi.author_name || "Pessoa");
								}
							}
						}
						if (otherInvitersMap.size > 0) {
							const list = Array.from(otherInvitersMap.entries()).map(
								([num, name]) => `${name} (${num})`
							);
							otherInvitersText = `- 👥 *Outros que já indicaram*: ${list.join(", ")}\n`;
						}
					} catch (err) {
						this.logger.error("Erro ao carregar histórico de convites do grupo:", err);
					}

					if (inviteInfoData?.JID) {
						try {
							const periods =
								groupPeriods && groupPeriods.length > 0
									? groupPeriods
									: await this.database.getGroupMembershipPeriods(inviteInfoData.JID);
							if (periods && periods.length > 0) {
								membershipHistoryText = `\n🚪 *Histórico de Estadia no Grupo:*\n`;
								periods.forEach((p, idx) => {
									const joinDate = p.join_timestamp
										? new Date(p.join_timestamp).toLocaleString("pt-BR")
										: "Desconhecido";
									const leaveDate = p.leave_timestamp
										? new Date(p.leave_timestamp).toLocaleString("pt-BR")
										: "Ainda no grupo";

									let durationText = "";
									if (p.duration) {
										const sec = Math.floor(p.duration / 1000);
										const days = Math.floor(sec / 86400);
										const hours = Math.floor((sec % 86400) / 3600);
										const minutes = Math.floor((sec % 3600) / 60);

										const parts = [];
										if (days > 0) parts.push(`${days}d`);
										if (hours > 0) parts.push(`${hours}h`);
										if (minutes > 0) parts.push(`${minutes}m`);
										if (parts.length === 0) parts.push("menos de 1m");
										durationText = ` (${parts.join(" ")})`;
									} else if (p.join_timestamp && p.leave_timestamp) {
										durationText = " (tempo desconhecido)";
									}

									const botTag = p.bot_id ? ` [🤖 ${p.bot_id}]` : "";
									membershipHistoryText += `${idx + 1}.${botTag} 🟢 ${joinDate} até 🔴 ${leaveDate}${durationText}\n`;
								});
							}
						} catch (err) {
							this.logger.error("Erro ao carregar histórico de estadias:", err);
						}
					}

					let manualLeaveWarning = "";
					if (manualLeaveInfo) {
						manualLeaveWarning = `\n⚠️ *Bot já foi removido manualmente deste grupo anteriormente (${manualLeaveInfo.group_name || "Desconhecido"})*\n`;
					}

					const infoMessage =
						infoMessageHeader +
						`🔗 *Link*: chat.whatsapp.com/${inviteCode}\n` +
						`👤 *De:* ${userName} (${authorId.split("@")[0]})${ownerMark}${isDonator ? " 💰" : ""}\n` +
						(inviteInfoData?.Name ? `🏷️ *Nome*: ${inviteInfoData.Name}\n` : "") +
						(inviteInfoData?.JID ? `🫆 *ID*: ${inviteInfoData.JID}\n` : "") +
						(inviteInfoData?.ParticipantCount
							? `👥 *Membros*: ${inviteInfoData.ParticipantCount}\n`
							: "") +
						(wasInGroupBefore ? `⚠️ Já esteve neste grupo (${inviteInfoData?.JID || ""})\n` : "") +
						manualLeaveWarning +
						`- 📈 *Convites deste usuário*: ${authorInvitesCount}\n` +
						`- 📊 *Vezes que este grupo foi indicado*: ${groupInvitesCount}\n` +
						otherInvitersText +
						membershipHistoryText +
						`\n💬 *Motivo:*\n${semMotivo ? "(sem motivo — usuário não respondeu ao pedido)" : reason}\n` +
						userDossierText +
						groupDossierText +
						botWarning +
						(!autoAccepted && !enqueuedAutoAccept && llmReason
							? `\n🤖 *Análise IA (Não aceito auto):* ${llmReason}\n`
							: "") +
						(isDonator ? `\n💸💸${this.rndString()}💸💸` : `\n${this.rndString()}`);

					// 1. Envio para o grupo de convites do WhatsApp (se configurado)
					if (targetGrupoInvites) {
						try {
							await this.bot.sendMessage(targetGrupoInvites, infoMessage);

							if (
								enqueuedAutoAccept &&
								this.bot.grupoLogs &&
								this.bot.grupoLogs !== targetGrupoInvites
							) {
								const eta = InviteSystem.getETA(queuePosition);
								const queueLogMsg =
									`⏳ *[Fila de Auto Accept]* Convite colocado na fila de espera!\n` +
									`🏷️ *Grupo:* ${inviteInfoData?.Name || "Desconhecido"}\n` +
									`👤 *Solicitante:* ${userName} (${authorId.split("@")[0]})\n` +
									`🔗 *Código:* ${inviteCode}\n` +
									`⏰ *Previsão de entrada:* ${eta.tempo} (às *${eta.horaPrevista}*)\n` +
									`📍 *Posição na fila:* ${queuePosition}`;
								await this.bot.sendMessage(this.bot.grupoLogs, queueLogMsg);
							}

							// Envia comando para aceitar se não foi aceito automaticamente (apenas se não houver bot no grupo)
							if (!autoAccepted && otherBotsInGroup.length === 0) {
								const commandMessage = `!sa-joinGrupo ${inviteCode} ${authorId} ${userName}`;
								await this.bot.sendMessage(targetGrupoInvites, commandMessage);
								// Se não há dados do convite, envia comando de inspeção para o super admin analisar manualmente
								if (!inviteInfoData) {
									const inspectCommand = `!sa-inviteInfo ${inviteCode}`;
									await this.bot.sendMessage(targetGrupoInvites, inspectCommand);
								}
							}

							// Envia comando para bloquear convites (apenas se não houver bot no grupo)
							if (otherBotsInGroup.length === 0) {
								const blockCommand = `!sa-blockInvites ${authorId.split("@")[0]} ${inviteCode}`;
								await this.bot.sendMessage(targetGrupoInvites, blockCommand);
							}
						} catch (whatsappErr) {
							this.logger.error(
								"Erro ao enviar notificação de convite para grupoInvites (WhatsApp):",
								whatsappErr
							);
							await this._alertTelegramFalhaNotificacaoConvite({
								inviteCode,
								inviteInfoData,
								userName,
								authorId,
								semMotivo,
								error: whatsappErr
							});
						}
					} else {
						this.logger.warn("Nenhum grupoInvites do WhatsApp configurado.");
					}
				} catch (error) {
					this.logger.error("Erro ao processar envio de notificações de convite:", error);
					await this._alertTelegramFalhaNotificacaoConvite({
						inviteCode,
						inviteInfoData,
						userName: message?.name ?? message?.pushName ?? message?.authorName ?? "Pessoa",
						authorId,
						semMotivo,
						error
					});
				}
			} else {
				this.logger.warn(
					"Nenhum grupoInvites (WhatsApp ou Telegram) configurado, o convite não será encaminhado."
				);
			}
		} catch (error) {
			this.logger.error("Erro ao tratar solicitação de convite:", error);
		}
	}

	/**
	 * Alerta o grupo de convites do Telegram (o mesmo que recebe os convites do site
	 * via BotAPI) quando a notificação de convite falha no WhatsApp — por exemplo,
	 * quando o bot não é membro do grupoInvites configurado. Evita que a falha fique
	 * silenciosa apenas no log.
	 * @param {Object} params
	 * @returns {Promise<void>}
	 */
	async _alertTelegramFalhaNotificacaoConvite({
		inviteCode,
		inviteInfoData = null,
		userName = "?",
		authorId = "?",
		semMotivo = false,
		error = null
	} = {}) {
		try {
			const TelegramNotificationService = require("./services/TelegramNotificationService");
			const { escapeHtml } = require("./utils/TelegramMarkupHelper");
			const tns = TelegramNotificationService.getInstance();
			const target = process.env.GRUPO_INVITES_TELEGRAM || tns.inviteChatId || tns.chatId;
			if (!target) {
				this.logger.warn(
					"[invite-telegram-alert] GRUPO_INVITES_TELEGRAM não configurado; alerta de falha de notificação não enviado."
				);
				return;
			}

			const errText = String(error?.message || error || "erro desconhecido").slice(0, 500);
			const botNome = this.bot?.nomeExibir || this.bot?.nome || this.bot?.id || "?";
			const text =
				"⚠️ <b>Falha ao notificar convite no grupo do WhatsApp</b>\n\n" +
				`🤖 <b>Bot:</b> ${escapeHtml(botNome)}\n` +
				(inviteCode
					? `🔗 <b>Link:</b> https://chat.whatsapp.com/${escapeHtml(inviteCode)}\n`
					: "") +
				(inviteInfoData?.Name ? `🏷️ <b>Grupo:</b> ${escapeHtml(inviteInfoData.Name)}\n` : "") +
				(inviteInfoData?.JID
					? `🫆 <b>ID:</b> <code>${escapeHtml(inviteInfoData.JID)}</code>\n`
					: "") +
				`👤 <b>De:</b> ${escapeHtml(userName || "?")} (${escapeHtml(String(authorId || "?").split("@")[0])})\n` +
				(semMotivo ? "💬 <b>Motivo:</b> <i>sem motivo (usuário não respondeu)</i>\n" : "") +
				`🚨 <b>Erro:</b> <code>${escapeHtml(errText)}</code>`;

			await telemetry.withSpan(
				"invite telegram.alert",
				{ attributes: { "ravena.invite.sem_motivo": semMotivo } },
				async () => {
					const res = await tns.sendNotification(target, text, { parse_mode: "HTML" });
					if (!res?.success) {
						this.logger.error(
							`[invite-telegram-alert] Falha ao enviar alerta para o Telegram: ${res?.error || "?"}`
						);
					}
				}
			);
		} catch (alertErr) {
			this.logger.error("[invite-telegram-alert] Erro ao enviar alerta de falha:", alertErr);
		}
	}

	/**
	 * Limpa recursos
	 */
	destroy() {
		// Limpa todos os timeouts pendentes
		for (const { timeout, accumulationTimeout } of this.pendingRequests.values()) {
			clearTimeout(timeout);
			if (accumulationTimeout) clearTimeout(accumulationTimeout);
		}
		this.pendingRequests.clear();
		this.userCooldowns.clear(); // Limpa também o mapa de cooldowns de usuário
		this.groupInviteCooldowns.clear(); // Limpa também o mapa de cooldowns de grupo
	}
}

module.exports = InviteSystem;
