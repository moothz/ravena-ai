const Database = require("./Database");
const Logger = require("./Logger");
const axios = require("axios").default;
const { processFileVariable } = require("../functions/FileManager");
const ProfilePictureHelper = require("./ProfilePictureHelper");
const telemetry = require("../telemetry");
const ReceiptSticker = require("./ReceiptSticker");
const {
	DEFAULT_TIMEOUT_MS,
	MAX_API_BODY_BYTES,
	MAX_IMAGE_BYTES,
	SafeHttpError,
	safeAxiosRequest,
	fetchSafeMedia
} = require("./SafeHttpClient");

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IMG_UNAVAILABLE_TEXT = "[imagem indisponível]";
const MEDIA_UNAVAILABLE_TEXTS = {
	image: "[imagem indisponível]",
	video: "[vídeo indisponível]",
	audio: "[áudio indisponível]"
};
const API_MEDIA_KIND = { IMAGE: "image", VIDEO: "video", AUDIO: "audio" };

/**
 * Resolve um caminho pontilhado em um objeto JSON sem percorrer o prototype chain.
 * @param {*} data
 * @param {string} dottedPath
 * @returns {*}
 */
function resolveJsonPath(data, dottedPath) {
	if (data === null || data === undefined || typeof dottedPath !== "string") {
		return undefined;
	}
	const trimmed = dottedPath.trim();
	if (!trimmed) return undefined;

	const parts = trimmed.split(".");
	let current = data;
	for (const part of parts) {
		if (current === null || current === undefined || typeof current !== "object") {
			return undefined;
		}
		if (FORBIDDEN_JSON_KEYS.has(part)) {
			return undefined;
		}
		if (!Object.prototype.hasOwnProperty.call(current, part)) {
			return undefined;
		}
		current = current[part];
	}
	return current;
}

/**
 * Remove um token de placeholder preservando quebras de linha limpas ao redor.
 * @param {string} sourceText
 * @param {string} token
 * @returns {string}
 */
function stripPlaceholderToken(sourceText, token) {
	const idx = sourceText.indexOf(token);
	if (idx === -1) return sourceText;
	const before = sourceText.slice(0, idx);
	const after = sourceText.slice(idx + token.length);
	const beforeEndsLine = before.length === 0 || before.endsWith("\n");
	const afterStartsLine = after.length === 0 || after.startsWith("\n");
	if (beforeEndsLine && afterStartsLine) {
		if (before.endsWith("\n") && after.startsWith("\n")) {
			return before + after.slice(1);
		}
		if (before.endsWith("\n") && after.length === 0) {
			return before.slice(0, -1);
		}
		if (before.length === 0 && after.startsWith("\n")) {
			return after.slice(1);
		}
	}
	return before + after;
}

/**
 * Processa variáveis personalizadas em respostas de comandos
 */
class CustomVariableProcessor {
	constructor() {
		this.logger = new Logger("variable-processor");
		this.database = Database.getInstance();
		this.cache = {
			variables: null,
			lastFetch: 0
		};

		this.redditCache = {};
	}

	/**
	 * Processa variáveis em uma string
	 * @param {string} text - Texto contendo variáveis
	 * @param {Object} context - Dados de contexto (mensagem, grupo, etc.)
	 * @returns {Promise<string|Object>} - Texto processado ou objeto MessageMedia para variáveis de arquivo
	 */
	async process(text, context) {
		if (!text) return "";

		this.logger.debug(`[CustomVariableProcessor][process] Contexto: ${Object.keys(context)}`);

		try {
			// Mascara blocos de código e inline code (ex: `!g-addCmd {mention}`) para não substituir variáveis explicativas
			const codePlaceholders = [];
			let processedText = text.replace(/(`{1,3})([\s\S]*?)\1/g, (match) => {
				const placeholder = `__CV_CODE_BLOCK_${codePlaceholders.length}__`;
				codePlaceholders.push(match);
				return placeholder;
			});
			const messageVariables = await this.getMessageVariables(processedText, context);
			if (processedText.trim() === "{midiaCitada}") {
				return messageVariables.media ?? "";
			}

			const hasFotoPerfil = /\{fotoPerfil\}/.test(processedText);
			const hasFotoPerfilMention = /\{fotoPerfilMention\}/.test(processedText);
			let targetJid = null;
			let targetExtraCandidates = [];

			if ((hasFotoPerfil || hasFotoPerfilMention) && context && context.message) {
				if (hasFotoPerfilMention) {
					const mentions =
						context.message.origin?.mentionedIds ??
						context.message.mentionedIds ??
						context.message.mentions ??
						[];
					if (mentions.length > 0) {
						const rawMention = mentions[0];
						targetJid =
							typeof rawMention === "string"
								? rawMention
								: rawMention?.id?._serialized ||
									rawMention?._serialized ||
									rawMention?.id ||
									rawMention?.user ||
									rawMention;
					} else if (context.message.quotedParticipant) {
						targetJid = context.message.quotedParticipant;
					} else if (typeof context.message.origin?.getQuotedMessage === "function") {
						try {
							const quoted = await context.message.origin.getQuotedMessage().catch(() => null);
							if (quoted) {
								targetJid =
									quoted.authorAlt ||
									quoted.author ||
									quoted.platformAuthor ||
									quoted.sender ||
									quoted.from;
								targetExtraCandidates = [
									quoted.authorAlt,
									quoted.author,
									quoted.platformAuthor,
									quoted.sender,
									quoted.from
								];
							}
						} catch (e) {}
					}

					// Se não achou por menção ou quote, tenta achar número mencionado no texto da mensagem
					if (!targetJid && (context.message.body || context.message.content)) {
						const msgText =
							typeof context.message.body === "string"
								? context.message.body
								: typeof context.message.content === "string"
									? context.message.content
									: "";
						const numMatch = msgText.match(/@?(\d{10,25})/);
						if (numMatch) {
							targetJid = numMatch[1];
						}
					}

					// Fallback: se não achou alvo, usa o autor da mensagem
					if (!targetJid) {
						targetJid =
							context.message.author ||
							context.message.authorAlt ||
							context.message.sender ||
							context.message.from;
					}
				} else {
					targetJid =
						context.message.author ||
						context.message.authorAlt ||
						context.message.sender ||
						context.message.from;
				}

				if (targetJid && typeof targetJid === "object") {
					targetJid =
						targetJid._serialized ||
						targetJid.id?._serialized ||
						targetJid.id ||
						targetJid.user ||
						String(targetJid);
				}
			}

			if (hasFotoPerfil || hasFotoPerfilMention) {
				processedText = processedText
					.replace(/\{fotoPerfil\}/g, "")
					.replace(/\{fotoPerfilMention\}/g, "");
			}

			// Verifica se é uma variável de arquivo
			const fileMatch = processedText.match(/^\{file-(.*?)\}$/);
			if (fileMatch && context && context.message) {
				const chatId = context.message.group ?? context.message.author;
				const bot = context.bot;

				if (bot) {
					// Processa variável de arquivo e retorna o MessageMedia
					const media = await processFileVariable(processedText, bot, chatId);
					if (media) {
						return media;
					}
				}
			}

			// Verifica se é variável de reddit
			const redditResult = await this.processRedditVariable(processedText, context);

			if (redditResult) {
				if (redditResult.type === "media") {
					// Se retornou mídia, envia o payload diretamente
					return redditResult.payload;
				} else {
					processedText = redditResult.text;
				}
			}

			// Verifica se é uma variável de enquete {poll-...}
			if (typeof processedText === "string" && processedText.includes("{poll-")) {
				const pollResult = await this.processPollVariable(processedText, context);
				if (pollResult) {
					return pollResult;
				}
			}

			// Carrega variáveis personalizadas se não estiverem em cache ou o cache estiver obsoleto
			if (!this.cache.variables || Date.now() - this.cache.lastFetch > 300000) {
				// 5 minutos
				await this.loadCustomVariables();
			}

			// Processa variáveis de API e imagem por URL ({API#...}, ${IMG#...}, {img-...})
			const apiMediaSlot = { media: null };
			const preApiText = processedText;
			processedText = await this.processAPIRequest(
				processedText,
				context,
				messageVariables,
				apiMediaSlot
			);
			if (ReceiptSticker.isResult(processedText)) return processedText;
			if (typeof processedText === "string" && processedText.includes("{img-")) {
				processedText = await this.processImageUrlVariable(
					processedText,
					context,
					messageVariables,
					apiMediaSlot,
					preApiText
				);
			}
			if (typeof processedText === "string" && processedText.includes("{vid-")) {
				processedText = await this.processMediaUrlVariable(
					processedText,
					context,
					messageVariables,
					apiMediaSlot,
					preApiText,
					"vid",
					"video"
				);
			}
			if (typeof processedText === "string" && processedText.includes("{aud-")) {
				processedText = await this.processMediaUrlVariable(
					processedText,
					context,
					messageVariables,
					apiMediaSlot,
					preApiText,
					"aud",
					"audio"
				);
			}

			// Processa variáveis de tempo e data
			processedText = this.processSystemVariables(processedText);

			// Processa variáveis estáticas personalizadas
			if (this.cache.variables) {
				processedText = this.processCustomStaticVariables(processedText);
			}

			// Processa variáveis específicas de contexto
			if (context) {
				processedText = await this.processContextVariables(processedText, context);
			}

			// Processa variáveis dinâmicas de API
			processedText = await this.processDynamicVariables(processedText);

			// Processa variáveis de comando embutido
			processedText = await this.processEmbeddedCommands(processedText, context);

			// Processa menções implícitas na mensagem final (ex: @5511999999999 ou @33543761703009)
			if (context && typeof processedText === "string") {
				const implicitMentions = processedText.matchAll(/@(\d{8,25})/g);
				const jidsToMention = [];
				for (const match of Array.from(implicitMentions)) {
					const num = match[1];
					const resolved = await this.resolveJids(num, context);
					for (const r of resolved) {
						jidsToMention.push(r);
					}
				}

				if (jidsToMention.length > 0) {
					if (!context.options) {
						context.options = {};
					}
					if (!context.options.mentions) {
						context.options.mentions = [];
					}
					for (const jid of jidsToMention) {
						if (!context.options.mentions.includes(jid)) {
							context.options.mentions.push(jid);
						}
					}
				}
			}

			// Insere conteúdo de mensagens por último, sem executá-lo como comandos/variáveis.
			if (typeof processedText === "string") {
				if (processedText.includes("{mensagemCitada}")) context.hasQuotedText = true;
				processedText = processedText.replace(
					/\{(mensagemCitada|autor|autorCitado|midiaCitada)\}/g,
					(match, name) => messageVariables[name] ?? ""
				);
			}

			// Restaura blocos de código e inline code mascarados
			if (typeof processedText === "string" && codePlaceholders.length > 0) {
				for (let i = 0; i < codePlaceholders.length; i++) {
					processedText = processedText.replace(`__CV_CODE_BLOCK_${i}__`, codePlaceholders[i]);
				}
			}

			if (
				(hasFotoPerfil || hasFotoPerfilMention) &&
				context &&
				context.message &&
				context.bot &&
				targetJid
			) {
				const mediaResult = await this.handleProfilePictureResponse(
					processedText,
					targetJid,
					context,
					targetExtraCandidates
				);
				return mediaResult;
			}

			if (apiMediaSlot.media) {
				return await this.finalizeApiImageResponse(processedText, apiMediaSlot.media, context);
			}

			return processedText;
		} catch (error) {
			this.logger.error("Erro ao processar variáveis:", error);
			return text; // Retorna o texto original em caso de erro
		}
	}

	/**
	 * Resolve a numeric ID to the correct JID format (LID or PN)
	 */
	async resolveJids(num, context) {
		if (!context) {
			if (num.startsWith("3") && num.length >= 14) {
				return [`${num}@lid`];
			}
			return [`${num}@s.whatsapp.net`];
		}

		// 1. Check if the JID already exists in context.options.mentions
		if (context.options && context.options.mentions && Array.isArray(context.options.mentions)) {
			const existing = context.options.mentions.find(
				(jid) => typeof jid === "string" && jid.split("@")[0] === num
			);
			if (existing) {
				return [existing];
			}
		}

		// 2. Check if it matches the message author or authorAlt
		if (context.message) {
			if (context.message.author === num) {
				return [`${num}@s.whatsapp.net`];
			}
			if (context.message.authorAlt && context.message.authorAlt.split("@")[0] === num) {
				return [context.message.authorAlt];
			}
		}

		// 3. Check if we can find the JID in group participants
		const groupId = context.message?.group ?? context.group?.id;
		if (groupId && context.bot && context.bot.client) {
			try {
				const chat = await context.bot.client.getChatById(groupId);
				if (chat && chat.participants) {
					const found = chat.participants.find((p) => {
						const pLid = p.lid?.split("@")[0];
						const pJid = p.id?._serialized?.split("@")[0];
						return pLid === num || pJid === num;
					});

					if (found) {
						if (found.lid && found.lid.split("@")[0] === num) {
							return [found.lid];
						}
						if (found.id?._serialized && found.id._serialized.split("@")[0] === num) {
							return [found.id._serialized];
						}
					}
				}
			} catch (e) {
				this.logger.error("Erro ao obter chat para resolver JID no grupo:", e);
			}
		}

		// 4. Fallback: check prefix/length
		if (num.startsWith("3") && num.length >= 14) {
			return [`${num}@lid`];
		}
		return [`${num}@s.whatsapp.net`];
	}

	/**
	 * Carrega variáveis personalizadas do banco de dados
	 */
	async loadCustomVariables() {
		try {
			this.cache.variables = await this.database.getCustomVariables();
			this.cache.lastFetch = Date.now();
		} catch (error) {
			this.logger.error("Erro ao carregar variáveis personalizadas:", error);
		}
	}

	/**
	 * Processa variáveis do sistema (data, hora, etc.)
	 * @param {string} text - Texto contendo variáveis
	 * @returns {string} - Texto processado
	 */
	processSystemVariables(text) {
		const now = new Date();
		const timeZone = process.env.TZ || "America/Sao_Paulo";

		const dtf = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23"
		});
		const parts = dtf.formatToParts(now);
		const map = {};
		for (const p of parts) {
			map[p.type] = p.value;
		}

		// Substitui {day} pelo nome do dia atual
		const days = [
			"Domingo",
			"Segunda-feira",
			"Terça-feira",
			"Quarta-feira",
			"Quinta-feira",
			"Sexta-feira",
			"Sábado"
		];
		const dayIndex = new Date(now.toLocaleString("en-US", { timeZone })).getDay();
		text = text.replace(/{day}/g, days[dayIndex]);

		// Substitui {date} e {data} pela data atual
		const dateStr = `${map.day}/${map.month}/${map.year}`;
		text = text.replace(/{(?:date|data)}/g, dateStr);

		// Substitui {time} e {hora} pela hora atual
		const timeStr = `${map.hour}:${map.minute}:${map.second}`;
		text = text.replace(/{(?:time|hora)}/g, timeStr);

		// NOVAS VARIÁVEIS DE DATA E HORA DETALHADAS
		// Substitui {data-hora} pela hora atual
		text = text.replace(/{data-hora}/g, map.hour);

		// Substitui {data-minuto} pelo minuto atual
		text = text.replace(/{data-minuto}/g, map.minute);

		// Substitui {data-segundo} pelo segundo atual
		text = text.replace(/{data-segundo}/g, map.second);

		// Substitui {data-dia} pelo dia atual
		text = text.replace(/{data-dia}/g, map.day);

		// Substitui {data-mes} pelo mês atual
		text = text.replace(/{data-mes}/g, map.month);

		// Substitui {data-ano} pelo ano atual
		text = text.replace(/{data-ano}/g, map.year);

		// VARIÁVEIS DE NÚMEROS ALEATÓRIOS
		// Substitui {randomPequeno} por um número aleatório de 1 a 10
		text = text.replace(/{randomPequeno}/g, () => Math.floor(Math.random() * 10) + 1);

		// Substitui {randomMedio} por um número aleatório de 1 a 100
		text = text.replace(/{randomMedio}/g, () => Math.floor(Math.random() * 100) + 1);

		// Substitui {randomGrande} por um número aleatório de 1 a 1000
		text = text.replace(/{randomGrande}/g, () => Math.floor(Math.random() * 1000) + 1);

		// Substitui {randomMuitoGrande} por um número aleatório de 1 a 10000
		text = text.replace(/{randomMuitoGrande}/g, () => Math.floor(Math.random() * 10000) + 1);

		// Processar variáveis {rndDado-X} para valores de dado
		const dadoMatches = text.matchAll(/{rndDado-(\d+)}/g);
		for (const match of Array.from(dadoMatches)) {
			const lados = parseInt(match[1]);
			if (!isNaN(lados) && lados > 0) {
				const valor = Math.floor(Math.random() * lados) + 1;
				text = text.replace(match[0], valor);
			}
		}

		// Processar variáveis {rndDadoRange-X-Y} para valores de dado em um intervalo
		const rangeMatches = text.matchAll(/{rndDadoRange-(\d+)-(\d+)}/g);
		for (const match of Array.from(rangeMatches)) {
			const min = parseInt(match[1]);
			const max = parseInt(match[2]);
			if (!isNaN(min) && !isNaN(max) && min <= max) {
				const valor = Math.floor(Math.random() * (max - min + 1)) + min;
				text = text.replace(match[0], valor);
			}
		}

		// Variável {somaRandoms} - calcula a soma das variáveis random já processadas
		const sumMatches = text.match(/{somaRandoms}/g);
		if (sumMatches) {
			// Procura por números anteriores no texto que foram gerados por variáveis random
			const numbersInText = text
				.split(/\s+/)
				.filter((word) => /^\d+$/.test(word))
				.map((num) => parseInt(num, 10));
			const sum = numbersInText.reduce((acc, curr) => acc + curr, 0);

			// Substitui {somaRandoms} pela soma
			text = text.replace(/{somaRandoms}/g, sum);
		}

		return text;
	}

	/**
	 * Verifica se um participante corresponde ao próprio bot
	 * @param {Object} bot
	 * @param {Object} participant
	 * @returns {boolean}
	 */
	isBotSelf(bot, participant) {
		if (!bot || !participant) return false;
		const botIdentifiers = [];

		if (bot.phoneNumber) {
			botIdentifiers.push(String(bot.phoneNumber).split("@")[0]);
		}
		if (bot.client?.info?.wid?._serialized) {
			botIdentifiers.push(String(bot.client.info.wid._serialized).split("@")[0]);
		}
		if (bot.client?.info?.wid?.user) {
			botIdentifiers.push(String(bot.client.info.wid.user));
		}
		if (bot.client?.info?.me?._serialized) {
			botIdentifiers.push(String(bot.client.info.me._serialized).split("@")[0]);
		}

		const pNum =
			participant.id?.user ||
			String(participant.id?._serialized || participant.id || "").split("@")[0];
		const pLid = participant.lid ? String(participant.lid).split("@")[0] : null;

		return botIdentifiers.some((id) => id && (id === pNum || id === pLid));
	}

	/**
	 * Obter um membro aleatório do grupo
	 * @param {Object} bot - Instância do bot
	 * @param {string} groupId - ID do grupo
	 * @returns {Promise<Object|null>} - Membro aleatório ou null
	 */
	async getRandomGroupMember(bot, groupId) {
		try {
			if (!bot || !bot.client || !groupId) {
				return null;
			}

			// Obtém o chat do grupo
			const chat = await bot.client.getChatById(groupId);
			if (!chat || !chat.isGroup) {
				return null;
			}

			// Obtém todos os participantes
			const participants = chat.participants;
			if (!participants || participants.length === 0) {
				return null;
			}

			// Filtra para excluir o próprio bot e contas de robôs (se identificadas)
			let filteredParticipants = participants.filter((p) => !this.isBotSelf(bot, p) && !p.isBot);

			if (filteredParticipants.length === 0) {
				// Fallback se todos forem robôs ou não houver humanos identificados
				filteredParticipants = participants.filter((p) => !this.isBotSelf(bot, p));
			}

			if (filteredParticipants.length === 0) {
				return null;
			}

			// Seleciona um participante aleatório
			const randomIndex = Math.floor(Math.random() * filteredParticipants.length);
			const randomParticipant = filteredParticipants[randomIndex];

			// Obtém o objeto de contato
			const contact = await bot.client.getContactById(randomParticipant.id._serialized);
			return contact;
		} catch (error) {
			this.logger.error("Erro ao obter membro aleatório do grupo:", error);
			return null;
		}
	}

	/**
	 * Processa variáveis específicas de contexto (mensagem, grupo, etc.)
	 * @param {string} text - Texto contendo variáveis
	 * @param {Object} context - Dados de contexto
	 * @returns {string} - Texto processado
	 */
	async processContextVariables(text, context) {
		// Substitui {pessoa} pelo nome do remetente
		if (context.message && context.message.author) {
			// Tenta obter o nome real ou o apelido do remetente
			const fromMe =
				context.message.goMessageData?.key?.fromMe ??
				context.message.key?.fromMe ??
				context.message.fromMe ??
				context.message.origin?.fromMe ??
				false;
			const authorName = fromMe
				? "ravena"
				: (context.message.goMessageData?.pushName ??
					context.message.origin?.pushName ??
					context.message.name ??
					context.message.authorName ??
					context.message.pushname ??
					"Pessoa");
			text = text.replace(/{pessoa}/g, authorName);

			// Nova variável {nomeAutor} - mesmo comportamento que {pessoa}
			text = text.replace(/{nomeAutor}/g, authorName);
		}

		// Substitui {group} pelo nome do grupo
		if (context.group && context.group.name) {
			text = text.replace(/{group}/g, context.group.name);

			// Novas variáveis {nomeCanal}, {nomeGrupo} e {tituloGrupo} - mesmo comportamento que {group}
			text = text.replace(/{nomeCanal}/g, context.group.name);
			text = text.replace(/{nomeGrupo}/g, context.group.name);
			text = text.replace(/{tituloGrupo}/g, context.group.name);
		}

		// Variável {contador} - número de vezes que o comando foi executado
		if (context.command && context.command.count !== undefined) {
			text = text.replace(/{contador}/g, context.command.count);
		}

		// Variável {membroRandom} - nome de um membro aleatório do grupo
		const membroRandomMatches = text.match(/{membroRandom}/g);
		if (membroRandomMatches && context.bot && context.message && context.message.group) {
			try {
				for (let i = 0; i < membroRandomMatches.length; i++) {
					const randomMember = await this.getRandomGroupMember(context.bot, context.message.group);
					const memberName = randomMember
						? (randomMember.pushname ?? randomMember.name ?? "Alguém")
						: "Alguém";
					text = text.replace(/{membroRandom}/, memberName);
				}
			} catch (error) {
				this.logger.error("Erro ao processar variável {membroRandom}:", error);
				text = text.replace(/{membroRandom}/g, "Alguém");
			}
		}

		// Variável {mentionAll} - menção silenciosa de todos os membros do grupo.
		// O filtro de ignorados (!ignorar) é feito no envio pelo WhatsAppBotGo (options.mentionAll)
		if (text.includes("{mentionAll}")) {
			text = text.replace(/{mentionAll}/g, "");
			if (context.options && context.message?.group) {
				context.options.mentionAll = true;
			}
		}

		// Variável {mention} - nome da pessoa mencionada ou um membro aleatório se não houver menção
		if (context.message && context.message.origin) {
			try {
				// Quando for um mention, usar @1234567 ao invés do nome
				/* Ordem de pegar mention:
        1. Pessoa marcada na mensagem (mentionedIds)
        2. Mensagem em quote
        3. Membro random do grupo
        */

				// Rastreia menções já usadas para não repetir a mesma pessoa
				const usedMentions = [];

				// Função para substituir cada ocorrência de {mention} com uma pessoa diferente
				const replaceMention = async (fallbackNumber = false) => {
					let mentionId = null;
					let mentionName = null;

					// 1. Primeiro, verifica se há pessoas mencionadas na mensagem original
					const msgMentions =
						context.message.origin?.mentionedIds ??
						context.message.mentionedIds ??
						context.message.mentions ??
						[];

					if (Array.isArray(msgMentions) && msgMentions.length > 0) {
						// Filtra para usar apenas menções que ainda não foram usadas
						const availableMentions = msgMentions.filter((id) => !usedMentions.includes(id));
						this.logger.debug(`[processContextVariables][availableMentions] `, availableMentions);
						if (availableMentions.length > 0) {
							// Seleciona uma menção aleatória das disponíveis, sem pegar contato
							const randomIndex = Math.floor(Math.random() * availableMentions.length);
							mentionId = availableMentions[randomIndex];

							let mentionContact = undefined;
							try {
								// Obtém informações do contato mencionado
								mentionContact = await context.bot.client.getContactById(mentionId);
								mentionName = `@${mentionContact?.number?.split("@")[0] ?? mentionContact?.id?.user?.split("@")[0] ?? String(mentionId).split("@")[0]}`;
							} catch (err) {
								this.logger.error("Erro ao obter contato mencionado:", err);
								mentionName = `@${String(mentionId).split("@")[0]}`;
							}

							// Marca esta menção como usada
							usedMentions.push(mentionId);
							return { mentionId, mentionName, mentionContact };
						}
					}

					// 2. Se não há menções ou todas já foram usadas, tenta usar a mensagem citada
					const quotedMsg =
						typeof context.message.origin?.getQuotedMessage === "function"
							? await context.message.origin.getQuotedMessage().catch(() => null)
							: null;

					if (quotedMsg && !usedMentions.includes(quotedMsg.author)) {
						// Usa o contato da mensagem citada
						try {
							const mentionContact = await quotedMsg.getContact();
							if (mentionContact) {
								mentionId = mentionContact.id._serialized;
								mentionName = `@${mentionContact?.number?.split("@")[0] ?? mentionContact?.id?.user?.split("@")[0] ?? String(mentionId).split("@")[0]}`;

								// Marca esta menção como usada
								usedMentions.push(mentionId);
								return { mentionId, mentionName, mentionContact };
							}
						} catch (err) {
							this.logger.error("Erro ao obter contato da mensagem citada:", err);
						}
					}

					// 3. Se não há mensagem citada ou já foi usada, seleciona um membro aleatório - a não ser que tenha um fallback especificado
					if (fallbackNumber) {
						const mentionContact = await context.bot.client.getContactById(fallbackNumber);
						mentionName = `@${mentionContact?.number?.split("@")[0] ?? mentionContact?.id?.user?.split("@")[0] ?? String(fallbackNumber).split("@")[0]}`;

						return { mentionId: fallbackNumber, mentionName, mentionContact };
					} else {
						if (context.bot && context.message.group) {
							try {
								// Obtém membros que ainda não foram usados
								const chat = await context.bot.client.getChatById(context.message.group);
								if (chat && chat.isGroup && Array.isArray(chat.participants)) {
									// Filtra participantes para excluir o próprio bot, robôs e menções já usadas
									let filteredParticipants = chat.participants.filter(
										(p) =>
											!this.isBotSelf(context.bot, p) &&
											!p.isBot &&
											!usedMentions.includes(p.id._serialized)
									);

									if (filteredParticipants.length === 0) {
										// Fallback se todos forem robôs
										filteredParticipants = chat.participants.filter(
											(p) =>
												!this.isBotSelf(context.bot, p) && !usedMentions.includes(p.id._serialized)
										);
									}

									if (filteredParticipants.length > 0) {
										// Seleciona um participante aleatório
										const randomIndex = Math.floor(Math.random() * filteredParticipants.length);
										const randomParticipant = filteredParticipants[randomIndex];

										mentionId = randomParticipant.id._serialized;

										// Obtém o objeto de contato
										const mentionContact = await context.bot.client.getContactById(mentionId);
										mentionName = `@${mentionContact?.number?.split("@")[0] ?? mentionContact?.id?.user?.split("@")[0] ?? String(mentionId).split("@")[0]}`;

										// Marca esta menção como usada
										usedMentions.push(mentionId);
										return { mentionId, mentionName, mentionContact };
									} else if (chat.participants.length > 1) {
										// Se todos já foram usados, reseta e usa qualquer um exceto o bot
										let nonBotParticipants = chat.participants.filter(
											(p) => !this.isBotSelf(context.bot, p) && !p.isBot
										);

										if (nonBotParticipants.length === 0) {
											nonBotParticipants = chat.participants.filter(
												(p) => !this.isBotSelf(context.bot, p)
											);
										}

										if (nonBotParticipants.length > 0) {
											const randomIndex = Math.floor(Math.random() * nonBotParticipants.length);
											const randomParticipant = nonBotParticipants[randomIndex];

											mentionId = randomParticipant.id._serialized;

											// Obtém o objeto de contato
											const mentionContact = await context.bot.client.getContactById(mentionId);
											mentionName = `@${mentionContact?.number?.split("@")[0] ?? mentionContact?.id?.user?.split("@")[0] ?? String(mentionId).split("@")[0]}`;

											return { mentionId, mentionName, mentionContact };
										}
									}
								}
							} catch (err) {
								this.logger.error("Erro ao obter membro aleatório do grupo:", err);
							}
						}
					}

					// Fallback se nada funcionar
					return { mentionId: null, mentionName: "Usuário", mentionContact: null };
				};

				// Conta quantas ocorrências de {mention} existem no texto
				const mentionMatches = text.match(/{mention}/g);
				if (mentionMatches) {
					// Para cada ocorrência, substitui por uma menção diferente
					for (let i = 0; i < mentionMatches.length; i++) {
						const { mentionId, mentionName, mentionContact } = await replaceMention();

						// Substitui apenas a primeira ocorrência restante
						text = text.replace(/{mention}/, mentionName);

						// Adiciona à lista de menções para notificação
						if (mentionId) {
							this.logger.debug(`[processContextVariables] Mention: ${mentionId}, ${mentionName}`);
							if (context.options && context.options.mentions) {
								if (!context.options.mentions.includes(mentionId)) {
									context.options.mentions.push(mentionId);
								}
							} else if (context.options) {
								context.options.mentions = [mentionId];
							}
						}
					}
				}

				const singleMentionMatches = text.match(/{singleMention}/g);
				if (singleMentionMatches) {
					// Todos pela mesma
					const { mentionId, mentionName, mentionContact } = await replaceMention();
					for (let i = 0; i < singleMentionMatches.length; i++) {
						// Substitui apenas a primeira ocorrência restante
						text = text.replace(/{singleMention}/, mentionName);
					}
					// Adiciona à lista de menções para notificação
					if (mentionId) {
						this.logger.debug(
							`[processContextVariables] SingleMention: ${mentionId}, ${mentionName}`
						);
						if (context.options && context.options.mentions) {
							if (!context.options.mentions.includes(mentionId)) {
								context.options.mentions.push(mentionId);
							}
						} else if (context.options) {
							context.options.mentions = [mentionId];
						}
					}
				}

				const selfMentionMatches = text.match(/{mentionOuEu}/g);
				if (selfMentionMatches) {
					// Todos pela mesma
					const { mentionId, mentionName, mentionContact } = await replaceMention(
						context.message.authorAlt ?? context.message.author
					);
					for (let i = 0; i < selfMentionMatches.length; i++) {
						// Substitui apenas a primeira ocorrência restante
						text = text.replace(/{mentionOuEu}/, mentionName);
					}

					// Adiciona à lista de menções para notificação
					if (mentionId) {
						this.logger.debug(
							`[processContextVariables] mentionOuEu: ${mentionId}, ${mentionName}`
						);
						if (context.options && context.options.mentions) {
							if (!context.options.mentions.includes(mentionId)) {
								context.options.mentions.push(mentionId);
							}
						} else if (context.options) {
							context.options.mentions = [mentionId];
						}
					}
				}

				const mentionPickMatches = text.match(/{mentionPick}/g);
				if (mentionPickMatches) {
					const rawMentions =
						context.message.origin?.mentionedIds ??
						context.message.mentionedIds ??
						context.message.mentions ??
						[];
					const mentionIds = Array.isArray(rawMentions)
						? rawMentions
								.map((mention) =>
									typeof mention === "string"
										? mention
										: mention?.id?._serialized ||
											mention?._serialized ||
											mention?.id ||
											mention?.user
								)
								.filter(Boolean)
						: [];
					const fallbackId = context.message.authorAlt || context.message.author;

					for (let i = 0; i < mentionPickMatches.length; i++) {
						const mentionId =
							mentionIds.length > 0
								? mentionIds[Math.floor(Math.random() * mentionIds.length)]
								: fallbackId;
						let mentionName = `@${String(mentionId || "Usuário").split("@")[0]}`;

						try {
							const contact = await context.bot?.client?.getContactById?.(mentionId);
							mentionName = `@${contact?.number?.split("@")[0] ?? contact?.id?.user?.split("@")[0] ?? String(mentionId || "Usuário").split("@")[0]}`;
						} catch (error) {
							this.logger.debug(
								`Não foi possível obter contato de {mentionPick}: ${error.message}`
							);
						}

						text = text.replace(/{mentionPick}/, mentionName);
						if (mentionId) {
							if (context.options?.mentions) {
								if (!context.options.mentions.includes(mentionId)) {
									context.options.mentions.push(mentionId);
								}
							} else if (context.options) {
								context.options.mentions = [mentionId];
							}
						}
					}
				}
			} catch (error) {
				this.logger.error("Erro ao processar variável {mention}:", error);
			}
		}

		// Processa variáveis de menções específicas {mention-NUMERO}
		const mentionMatches = text.matchAll(/\{mention-([^}]+)\}/g);
		for (const match of Array.from(mentionMatches)) {
			const userIdToMention = match[1];
			const userPart = userIdToMention.split("@")[0];

			// Verifica se o ID/número é válido
			if (userPart && userPart.length >= 8 && userPart.length <= 25) {
				let jidsToAdd = [];
				if (userIdToMention.includes("@")) {
					if (userIdToMention.endsWith("@c.us")) {
						jidsToAdd.push(`${userPart}@s.whatsapp.net`);
					} else {
						jidsToAdd.push(userIdToMention);
					}
				} else {
					// Sem domínio: resolve de forma inteligente
					jidsToAdd = await this.resolveJids(userPart, context);
				}

				text = text.replace(match[0], `@${userPart}`);

				if (!context.options) {
					context.options = {};
				}
				if (!context.options.mentions) {
					context.options.mentions = [];
				}

				for (const jid of jidsToAdd) {
					if (!context.options.mentions.includes(jid)) {
						context.options.mentions.push(jid);
					}
				}
			} else {
				// Remove a variável inválida
				text = text.replace(match[0], "");
			}
		}

		return text;
	}

	/**
	 * Processa variáveis estáticas personalizadas do banco de dados
	 * @param {string} text - Texto contendo variáveis
	 * @returns {string} - Texto processado
	 */
	processCustomStaticVariables(text) {
		// Nenhuma substituição se nenhuma variável carregada
		if (!this.cache.variables) return text;

		// Verifica por variáveis personalizadas
		const customVars = this.cache.variables;

		// Rastreia quais índices já foram usados para cada variável de array
		const usedIndices = {};

		for (const [key, value] of Object.entries(customVars)) {
			// Cria regex para a variável
			const regex = new RegExp(`{${key}}`, "g");

			// Se o valor é um array, seleciona elementos aleatórios para cada ocorrência
			if (Array.isArray(value)) {
				// Conta ocorrências desta variável
				const matches = text.match(regex);
				if (!matches) continue;

				// Inicializa índices usados para esta variável
				usedIndices[key] = [];

				// Substitui cada ocorrência por um elemento aleatório
				for (let i = 0; i < matches.length; i++) {
					// Obtém índices disponíveis (ainda não usados)
					let availableIndices = Array.from({ length: value.length }, (_, i) => i).filter(
						(idx) => !usedIndices[key].includes(idx)
					);

					// Se todos os índices já foram usados, reseta se precisarmos de mais
					if (availableIndices.length === 0) {
						usedIndices[key] = [];
						availableIndices = Array.from({ length: value.length }, (_, i) => i);
					}

					// Seleciona um índice disponível aleatório
					const randomIndex = Math.floor(Math.random() * availableIndices.length);
					const selectedIndex = availableIndices[randomIndex];

					// Marca este índice como usado
					usedIndices[key].push(selectedIndex);

					// Substitui a primeira ocorrência restante da variável pelo valor selecionado
					text = text.replace(`{${key}}`, value[selectedIndex]);
				}
			} else if (typeof value === "string") {
				// Para valores de string, substitui normalmente
				text = text.replace(regex, value);
			}
		}

		return text;
	}

	/**
	 * Obtém autores, texto e mídia citada somente quando solicitados na resposta.
	 */
	async getMessageVariables(text, context) {
		const message = context?.message;
		const values = { autor: message?.authorAlt || message?.author || "" };
		if (!/\{(mensagemCitada|autorCitado|midiaCitada)\}/.test(text)) return values;

		let quoted = null;
		try {
			const source = message?.getQuotedMessage ? message : message?.origin;
			quoted = await source?.getQuotedMessage?.();
		} catch (error) {
			this.logger.debug("Mensagem citada indisponível");
		}
		quoted ??= message?.quotedMsg;
		values.mensagemCitada =
			[quoted?.caption, quoted?.body, quoted?.content].find(
				(value) => typeof value === "string" && value.length > 0
			) ?? "";
		values.autorCitado = quoted?.authorAlt || quoted?.author || "";
		if (text.includes("{midiaCitada}") && quoted) {
			try {
				const source = quoted.downloadMedia ? quoted : quoted.origin;
				const media = (await source?.downloadMedia?.()) ?? quoted.content;
				if (media?.data && /^(image|video)\//.test(media.mimetype)) {
					values.media = media;
					values.midiaCitada = `data:${media.mimetype};base64,${media.data}`;
				}
			} catch (error) {
				this.logger.debug("Mídia citada indisponível");
			}
		}
		return values;
	}

	/**
	 * Constrói o objeto MessageMedia a partir de um payload de mídia validado.
	 */
	async buildMediaFromPayload(payload, context) {
		if (typeof context?.bot?.createMediaFromBase64 === "function") {
			return await context.bot.createMediaFromBase64(
				payload.base64,
				payload.mimetype,
				payload.filename
			);
		}
		return {
			mimetype: payload.mimetype,
			data: payload.base64,
			filename: payload.filename,
			source: "base64",
			isMessageMedia: true,
			size: payload.size
		};
	}

	/**
	 * Baixa uma mídia com guards de segurança e telemetria OpenTelemetry.
	 * Em caso de recusa de segurança, timeout, content-type inválido ou erro, retorna null sem quebrar o comando.
	 */
	async fetchMediaWithTelemetry(
		{
			source,
			kind = "image",
			method = "GET",
			httpMethod,
			url,
			data,
			headers = {},
			allowPlainTextUrlRedirect = false,
			timeout = DEFAULT_TIMEOUT_MS,
			maxBytes = MAX_IMAGE_BYTES
		},
		context
	) {
		const transportMethod = httpMethod || (method === "FORM" ? "POST" : method);
		return await telemetry.withSpan(
			`custom_var api.${kind}_fetch`,
			{
				attributes: {
					"ravena.custom_var.source": source,
					"ravena.custom_var.method": method
				}
			},
			async (span) => {
				try {
					const payload = await fetchSafeMedia({
						method: transportMethod,
						url,
						data,
						headers,
						timeout,
						maxBytes,
						allowPlainTextUrlRedirect,
						kind
					});
					const media = await this.buildMediaFromPayload(payload, context);
					telemetry.setAttrs(
						{
							"ravena.custom_var.image_mime": payload.mimetype,
							"ravena.custom_var.image_bytes": payload.size,
							"app.outcome": "ok"
						},
						span
					);
					return media;
				} catch (err) {
					if (err instanceof SafeHttpError) {
						telemetry.setAttrs(
							{
								"app.outcome": "rejected",
								"app.reject.reason": err.code.toLowerCase()
							},
							span
						);
						this.logger.warn(
							`[CustomVariableProcessor] Mídia recusada (${source}/${method}): ${err.code}`
						);
						return null;
					}
					telemetry.recordError(span, err);
					telemetry.setAttrs({ "app.outcome": "error" }, span);
					this.logger.error(`[CustomVariableProcessor] Falha ao baixar mídia (${source})`);
					return null;
				}
			}
		);
	}

	async fetchImageMediaWithTelemetry(options, context) {
		return this.fetchMediaWithTelemetry({ ...options, kind: "image" }, context);
	}

	/**
	 * Finaliza o envio de mídia obtida por variável de imagem, anexando texto restante como legenda.
	 */
	async finalizeApiImageResponse(processedText, media, context) {
		const captionText = typeof processedText === "string" ? processedText.trim() : "";

		if (captionText.length <= 1000) {
			if (captionText.length > 0 && context) {
				if (!context.options) {
					context.options = {};
				}
				context.options.caption = captionText;
			}
			return media;
		}

		if (context?.bot?.sendMessage && context?.message) {
			const chatId = context.message.group ?? context.message.author;
			await context.bot.sendMessage(chatId, media, {
				goReply: context.message.origin
			});
			return captionText;
		}

		if (context) {
			if (!context.options) {
				context.options = {};
			}
			context.options.caption = captionText.slice(0, 1000);
		}
		return media;
	}

	/**
	 * Resolve wrappers ${IMG#caminho.pontilhado} e placeholders [caminho.pontilhado] em um template JSON.
	 */
	async processJsonTemplate(template, jsonData, context, mediaSlot) {
		let result = template;
		const fallbackSentinels = [];
		const fallbackUnavailable = new Map();

		const imgRegex = /\$\{(IMG|VID|AUD)#([^{}\r\n]+)\}/g;
		const WRAPPER_KIND = { IMG: "image", VID: "video", AUD: "audio" };
		const imgMatches = Array.from(result.matchAll(imgRegex));
		for (const imgMatch of imgMatches) {
			const [imgToken, wrapper, rawPath] = imgMatch;
			const kind = WRAPPER_KIND[wrapper] || "image";
			const unavailableText = MEDIA_UNAVAILABLE_TEXTS[kind] || IMG_UNAVAILABLE_TEXT;
			const resolved = resolveJsonPath(jsonData, rawPath);

			if (typeof resolved !== "string" || !resolved.trim()) {
				await telemetry.withSpan(
					`custom_var api.${kind}_fetch`,
					{
						attributes: {
							"ravena.custom_var.source": "json_media_wrapper",
							"ravena.custom_var.method": "GET"
						}
					},
					async (span) => {
						telemetry.setAttrs(
							{
								"app.outcome": "rejected",
								"app.reject.reason": "path_not_found"
							},
							span
						);
					}
				);
				const sentinel = `__CV_IMG_FALLBACK_${fallbackSentinels.length}__`;
				fallbackSentinels.push(sentinel);
				fallbackUnavailable.set(sentinel, unavailableText);
				result = result.replace(imgToken, sentinel);
				continue;
			}

			if (!mediaSlot.media) {
				const media = await this.fetchMediaWithTelemetry(
					{
						source: "json_media_wrapper",
						kind,
						method: "GET",
						url: resolved.trim()
					},
					context
				);
				if (media) {
					mediaSlot.media = media;
					result = stripPlaceholderToken(result, imgToken);
				} else {
					const sentinel = `__CV_IMG_FALLBACK_${fallbackSentinels.length}__`;
					fallbackSentinels.push(sentinel);
					fallbackUnavailable.set(sentinel, unavailableText);
					result = result.replace(imgToken, sentinel);
				}
			} else {
				result = stripPlaceholderToken(result, imgToken);
			}
		}

		// Substitui [variavel.caminho] no template por valores da resposta JSON
		result = result.replace(/\[([^\]]+)\]/g, (match, jsonPath) => {
			const value = resolveJsonPath(jsonData, jsonPath);
			return value !== undefined ? value : "[indefinido]";
		});

		for (const sentinel of fallbackSentinels) {
			// Há apenas um anexo por resposta. Se uma alternativa funcionou, sua legenda
			// não deve anunciar falha das demais. Mantém os avisos quando nenhuma funciona.
			result =
				mediaSlot.media && imgMatches.length > 1
					? stripPlaceholderToken(result, sentinel)
					: result.replace(sentinel, fallbackUnavailable.get(sentinel) || IMG_UNAVAILABLE_TEXT);
		}

		return result;
	}

	/**
	 * Monta a configuração da requisição (método HTTP, URL, corpo e headers) para GET, POST e FORM.
	 */
	buildApiRequestParams(method, url, headers) {
		if (method === "GET") {
			return {
				requestMethod: "GET",
				requestUrl: url,
				requestData: undefined,
				requestHeaders: headers
			};
		}

		const qIdx = url.indexOf("?");
		const baseUrl = qIdx !== -1 ? url.slice(0, qIdx) : url;
		const queryParams = qIdx !== -1 ? url.slice(qIdx + 1) : "";

		if (method === "POST") {
			const data = {};
			if (queryParams) {
				queryParams.split("&").forEach((param) => {
					const eqIdx = param.indexOf("=");
					const key = eqIdx !== -1 ? param.slice(0, eqIdx) : param;
					const value = eqIdx !== -1 ? param.slice(eqIdx + 1) : "";
					if (key && value) {
						data[decodeURIComponent(key)] = decodeURIComponent(value);
					}
				});
			}
			return {
				requestMethod: "POST",
				requestUrl: baseUrl,
				requestData: data,
				requestHeaders: headers
			};
		}

		// FORM
		const formData = new URLSearchParams();
		if (queryParams) {
			queryParams.split("&").forEach((param) => {
				const eqIdx = param.indexOf("=");
				const key = eqIdx !== -1 ? param.slice(0, eqIdx) : param;
				const value = eqIdx !== -1 ? param.slice(eqIdx + 1) : "";
				if (key && value) {
					formData.append(decodeURIComponent(key), decodeURIComponent(value));
				}
			});
		}
		return {
			requestMethod: "POST",
			requestUrl: baseUrl,
			requestData: formData,
			requestHeaders: {
				"content-type": "application/x-www-form-urlencoded",
				...headers
			}
		};
	}

	/** Processa {API#MÉTODO#TIPO_RESPOSTA#URL}, com headers opcionais, IMAGE e ${IMG#caminho}. */
	async processAPIRequest(text, context, messageVariables, mediaSlot = { media: null }) {
		try {
			// Expressão regular para encontrar variáveis de solicitação de API
			const apiRegex =
				/\{API#(GET|POST|FORM)#(TEXT|JSON|IMAGE|VIDEO|AUDIO)#((?:\$\{(?:IMG|VID|AUD)#[^{}\r\n]+\}|\{(?:mensagemCitada|autor|autorCitado|midiaCitada)\}|[^{}])+)\}/gs;

			// Encontra todas as variáveis de solicitação de API
			const matches = Array.from(text.matchAll(apiRegex));
			if (matches.length === 0) return text;
			const receiptMode = matches.some(
				(m) => m[3].split("\n").slice(1).join("\n").trim() === ReceiptSticker.SELECTOR
			);
			if (
				receiptMode &&
				(matches.length !== 1 ||
					matches[0][0] !== text.trim() ||
					matches[0][1] !== "POST" ||
					matches[0][2] !== "JSON")
			)
				return ReceiptSticker.unavailable();
			messageVariables ??= await this.getMessageVariables(text, context);

			this.logger.debug(`Encontradas ${matches.length} variáveis de API para processar`);

			const substitute = (value) =>
				value.replace(
					/arg(\d+)|\{(mensagemCitada|autor|autorCitado|midiaCitada)\}/g,
					(match, index, name) => {
						if (name) return encodeURIComponent(messageVariables[name] ?? "");
						if (!Array.isArray(context?.command?.args)) return match;
						return encodeURIComponent(context.command.args[Number(index) - 1] ?? "");
					}
				);

			// Processa cada correspondência
			for (const match of matches) {
				const [fullMatch, method, responseType, urlAndTemplate] = match;

				try {
					// Divide URL e template (para JSON ou IMAGE com template/caminho na linha seguinte)
					let url;
					let template = "";
					if (responseType === "JSON" || API_MEDIA_KIND[responseType]) {
						const firstLineBreak = urlAndTemplate.indexOf("\n");
						if (firstLineBreak !== -1) {
							url = urlAndTemplate.substring(0, firstLineBreak).trim();
							template = urlAndTemplate.substring(firstLineBreak + 1).trim();
						} else {
							url = urlAndTemplate.trim();
						}
					} else {
						url = urlAndTemplate.trim();
					}

					// Headers: #HEADER#Nome=valor (valor percent-encoded, como na query).
					const [requestUrlRaw, ...headerParts] = url.split("#HEADER#");
					url = substitute(requestUrlRaw);
					const headers = Object.create(null);
					for (const part of headerParts) {
						const separator = part.indexOf("=");
						if (separator < 1) throw new Error("Header deve usar Nome=valor");
						const name = part.slice(0, separator).trim();
						const value = decodeURIComponent(substitute(part.slice(separator + 1)));
						if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value)) {
							throw new Error("Header inválido");
						}
						if (value) headers[name.toLowerCase()] = value;
					}

					this.logger.debug(`Processando solicitação de API: ${method} (${responseType})`);

					const { requestMethod, requestUrl, requestData, requestHeaders } =
						this.buildApiRequestParams(method, url, headers);

					if (receiptMode) {
						return await ReceiptSticker.run({
							context,
							params: { requestMethod, requestUrl, requestData, requestHeaders },
							configJson: process.env.RAVENA_RECEIPT_STICKER_RULES,
							safeRequest: safeAxiosRequest,
							storage: require("../services/StorageService")
						});
					}
					if (API_MEDIA_KIND[responseType] && !template) {
						// Endpoint retorna bytes de mídia diretamente (ou URL em text/plain)
						if (!mediaSlot.media) {
							const media = await this.fetchMediaWithTelemetry(
								{
									source: `api_${API_MEDIA_KIND[responseType]}`,
									kind: API_MEDIA_KIND[responseType],
									method,
									httpMethod: requestMethod,
									url: requestUrl,
									data: requestData,
									headers: requestHeaders,
									allowPlainTextUrlRedirect: true
								},
								context
							);
							if (media) {
								mediaSlot.media = media;
								text = stripPlaceholderToken(text, fullMatch);
							} else {
								text = text.replace(
									fullMatch,
									MEDIA_UNAVAILABLE_TEXTS[API_MEDIA_KIND[responseType]] || IMG_UNAVAILABLE_TEXT
								);
							}
						} else {
							text = stripPlaceholderToken(text, fullMatch);
						}
						continue;
					}

					// Faz a solicitação de API real com proteção SSRF e limite de tamanho
					const { response } = await safeAxiosRequest({
						method: requestMethod,
						url: requestUrl,
						data: requestData,
						headers: requestHeaders,
						timeout: DEFAULT_TIMEOUT_MS,
						maxContentLength: MAX_API_BODY_BYTES
					});

					// Processa a resposta com base no tipo de resposta
					let result;
					if (responseType === "TEXT") {
						result =
							typeof response.data === "string" ? response.data : JSON.stringify(response.data);
					} else if (responseType === "JSON") {
						let jsonData = response.data;
						if (typeof jsonData === "string") {
							try {
								jsonData = JSON.parse(jsonData);
							} catch {
								// Mantém string se não for JSON válido
							}
						}
						result = await this.processJsonTemplate(template, jsonData, context, mediaSlot);
					} else if (API_MEDIA_KIND[responseType]) {
						// {API#MÉTODO#IMAGE|VIDEO|AUDIO#url\n<template ou caminho>} -> resolve URL do JSON e baixa a mídia
						const mediaKind = API_MEDIA_KIND[responseType];
						const mediaUnavailable = MEDIA_UNAVAILABLE_TEXTS[mediaKind] || IMG_UNAVAILABLE_TEXT;
						let jsonData = response.data;
						if (typeof jsonData === "string") {
							try {
								jsonData = JSON.parse(jsonData);
							} catch {
								jsonData = null;
							}
						}
						if (/\$\{(?:IMG|VID|AUD)#[^{}\r\n]+\}/.test(template)) {
							result = await this.processJsonTemplate(template, jsonData, context, mediaSlot);
						} else {
							let imageUrl = "";
							let remainingCaption = "";
							if (/\[[^\]]+\]/.test(template)) {
								const expanded = template.replace(/\[([^\]]+)\]/g, (m, jsonPath) => {
									const val = resolveJsonPath(jsonData, jsonPath);
									return val !== undefined && val !== null ? String(val) : "";
								});
								const lines = expanded.split("\n");
								const urlLineIdx = lines.findIndex((line) => /^https?:\/\/\S+$/i.test(line.trim()));
								if (urlLineIdx !== -1) {
									imageUrl = lines[urlLineIdx].trim();
									lines.splice(urlLineIdx, 1);
									remainingCaption = lines.join("\n").trim();
								} else {
									imageUrl = expanded.trim();
								}
							} else {
								const val = resolveJsonPath(jsonData, template);
								imageUrl = typeof val === "string" ? val.trim() : "";
							}

							if (!imageUrl) {
								await telemetry.withSpan(
									`custom_var api.${mediaKind}_fetch`,
									{
										attributes: {
											"ravena.custom_var.source": `api_${mediaKind}`,
											"ravena.custom_var.method": method
										}
									},
									async (span) => {
										telemetry.setAttrs(
											{
												"app.outcome": "rejected",
												"app.reject.reason": "path_not_found"
											},
											span
										);
									}
								);
								result = remainingCaption
									? `${remainingCaption}\n${mediaUnavailable}`
									: mediaUnavailable;
							} else if (!mediaSlot.media) {
								const media = await this.fetchMediaWithTelemetry(
									{
										source: `api_${mediaKind}`,
										kind: mediaKind,
										method: "GET",
										url: imageUrl
									},
									context
								);
								if (media) {
									mediaSlot.media = media;
									result = remainingCaption;
								} else {
									result = remainingCaption
										? `${remainingCaption}\n${mediaUnavailable}`
										: mediaUnavailable;
								}
							} else {
								result = remainingCaption;
							}
						}
					}

					// Substitui a variável de API pelo resultado
					if (typeof result === "string" && result.trim() === "") {
						text = stripPlaceholderToken(text, fullMatch);
					} else {
						text = text.replace(fullMatch, () => result);
					}
				} catch (apiError) {
					// Erros do axios podem conter a configuração completa, incluindo credenciais.
					this.logger.error("Erro na requisição API");
					text = text.replace(fullMatch, "Erro na requisição API");
				}
			}

			return text;
		} catch (error) {
			this.logger.error("Erro ao processar solicitações de API:", error);
			return text;
		}
	}

	/**
	 * Processa variáveis de mídia direta por URL no formato {img-https://...}, {vid-...} ou {aud-...}
	 */
	async processImageUrlVariable(
		text,
		context,
		messageVariables,
		mediaSlot = { media: null },
		preApiText = ""
	) {
		return this.processMediaUrlVariable(
			text,
			context,
			messageVariables,
			mediaSlot,
			preApiText,
			"img",
			"image"
		);
	}

	async processMediaUrlVariable(
		text,
		context,
		messageVariables,
		mediaSlot = { media: null },
		preApiText = "",
		prefix = "img",
		kind = "image"
	) {
		try {
			const mediaUrlRegex = new RegExp(
				`\\{${prefix}-((?:[^{}\\r\\n]|\\{(?:mensagemCitada|autor|autorCitado|midiaCitada)\\})+)\\}`,
				"g"
			);
			const matches = Array.from(text.matchAll(mediaUrlRegex));
			if (matches.length === 0) return text;
			messageVariables ??= await this.getMessageVariables(text, context);

			const substitute = (value) =>
				value.replace(
					/arg(\d+)|\{(mensagemCitada|autor|autorCitado|midiaCitada)\}/g,
					(match, index, name) => {
						if (name) return encodeURIComponent(messageVariables[name] ?? "");
						if (!Array.isArray(context?.command?.args)) return match;
						return encodeURIComponent(context.command.args[Number(index) - 1] ?? "");
					}
				);

			for (const match of matches) {
				const [fullMatch, rawTarget] = match;
				const existedBeforeApi = typeof preApiText === "string" && preApiText.includes(fullMatch);
				const resolvedUrl = (existedBeforeApi ? substitute(rawTarget) : rawTarget).trim();

				if (!mediaSlot.media) {
					const media = await this.fetchMediaWithTelemetry(
						{
							source: `${prefix}_url`,
							kind,
							method: "GET",
							url: resolvedUrl
						},
						context
					);
					if (media) {
						mediaSlot.media = media;
						text = stripPlaceholderToken(text, fullMatch);
					} else {
						text = text.replace(fullMatch, MEDIA_UNAVAILABLE_TEXTS[kind] || IMG_UNAVAILABLE_TEXT);
					}
				} else {
					text = stripPlaceholderToken(text, fullMatch);
				}
			}

			return text;
		} catch (error) {
			this.logger.error(`Erro ao processar variável {${prefix}-url}:`, error);
			return text;
		}
	}

	/**
	 * Processa variáveis dinâmicas que requerem chamadas de API ou computação
	 * @param {string} text - Texto contendo variáveis
	 * @returns {Promise<string>} - Texto processado
	 */
	async processDynamicVariables(text) {
		try {
			// Variável de clima: {weather:location}
			const weatherMatches = text.match(/{weather:([^}]+)}/g);
			if (weatherMatches) {
				for (const match of weatherMatches) {
					const location = match.substring(9, match.length - 1);
					const weather = await this.getWeather(location);
					text = text.replace(match, weather);
				}
			}

			// Espaço reservado para mais variáveis dinâmicas

			return text;
		} catch (error) {
			this.logger.error("Erro ao processar variáveis dinâmicas:", error);
			return text;
		}
	}

	/**
	 * Processa variáveis de comando embutido
	 * @param {string} text - Texto contendo variáveis
	 * @param {Object} context - Dados de contexto
	 * @returns {Promise<string|Object>} - Texto processado ou objeto com comandos a serem executados
	 */
	async processEmbeddedCommands(text, context) {
		try {
			if (!context || !context.bot) {
				return text;
			}

			const cmdRegex = /\{cmd-(.*?)\}/g;
			const cmdMatches = text.match(cmdRegex);

			if (!cmdMatches) {
				return text;
			}

			// Se já estamos dentro de um comando embutido, impede recursão e exibe o limite
			if (context.isEmbedded || (context.embeddingDepth && context.embeddingDepth >= 1)) {
				for (const match of cmdMatches) {
					const matchContent = match.match(/\{cmd-(.*?)\}/);
					const commandText = matchContent ? matchContent[1].trim() : "";
					text = text.replace(match, `[Limite Comandos embutidos: '${commandText}']`);
				}
				return text;
			}

			if (context && context.message && context.bot) {
				// Verifica se o texto consiste apenas de comandos e espaços/quebras de linha
				const pureCommandsText = text.replace(cmdRegex, "").trim();

				if (pureCommandsText === "") {
					// Extrai os comandos, limitando a 10
					const commands = cmdMatches
						.slice(0, 10)
						.map((m) => {
							const match = m.match(/\{cmd-(.*?)\}/);
							return match ? match[1].trim() : null;
						})
						.filter((cmd) => cmd !== null);

					this.logger.debug(`Detectadas ${commands.length} variáveis de comando embutido`);

					return {
						type: "embedded-commands",
						commands
					};
				}
			}

			// Processa cada ocorrência que esteja misturada com texto
			const commandHandler = context.commandHandler || context.bot?.eventHandler?.commandHandler;

			for (const match of cmdMatches) {
				try {
					const matchContent = match.match(/\{cmd-(.*?)\}/);
					const commandText = matchContent ? matchContent[1].trim() : "";

					this.logger.debug(`Processando comando embutido misturado: ${commandText}`);

					if (!commandText) {
						continue;
					}

					let replacement = "";
					let resolved = false;

					// Normaliza nome do comando
					let cmdStr = commandText;
					const prefix = context.group?.prefix ?? "!";
					if (cmdStr.startsWith(prefix)) {
						cmdStr = cmdStr.substring(prefix.length);
					} else if (cmdStr.startsWith("!") || cmdStr.startsWith("/")) {
						cmdStr = cmdStr.substring(1);
					}
					const [embeddedCmd, ...embeddedArgs] = cmdStr.trim().split(/\s+/);

					// 1. Tenta encontrar como comando personalizado do grupo
					if (context.group && commandHandler?.customCommands?.[context.group.id]) {
						const matchResult = commandHandler.findCustomCommand(
							embeddedCmd,
							commandHandler.customCommands[context.group.id],
							embeddedArgs
						);
						if (matchResult) {
							const { customCommand, newArgs } = matchResult;
							const responses = customCommand.responses ?? [];
							if (responses.length > 0) {
								const pick = commandHandler.pickCustomCommandResponse(customCommand, newArgs);
								let rawResponse;
								if (pick) rawResponse = responses[pick.index];
								else if (customCommand.sendAllResponses) rawResponse = responses.join("\n");
								else rawResponse = responses[Math.floor(Math.random() * responses.length)];

								const childContext = {
									...context,
									isEmbedded: true,
									embeddingDepth: (context.embeddingDepth || 0) + 1,
									command: { ...customCommand, args: pick?.args ?? newArgs }
								};
								const processedChild = await this.process(rawResponse, childContext);
								replacement =
									typeof processedChild === "string"
										? processedChild
										: (processedChild?.content ?? "");
								resolved = true;
							}
						}
					}

					// 2. Se não foi resolvido como custom, tenta como comando fixo via processCommand silencioso
					if (!resolved && commandHandler?.processCommand) {
						const result = await commandHandler.processCommand(
							context.bot,
							context.message,
							embeddedCmd,
							embeddedArgs.concat(context.command?.args || []),
							context.group,
							{
								silent: true,
								isEmbedded: true,
								embeddingDepth: (context.embeddingDepth || 0) + 1,
								skipCustom: true
							}
						);
						if (result) {
							if (typeof result.content === "string") {
								replacement = result.content;
							} else if (Array.isArray(result) && result[0]?.content) {
								replacement = result
									.map((r) => r.content)
									.filter(Boolean)
									.join("\n");
							}
							resolved = true;
						}
					}

					if (resolved) {
						text = text.replace(match, replacement);
					} else {
						text = text.replace(match, `[Comando embutido: ${commandText}]`);
					}
				} catch (cmdError) {
					this.logger.error(`Erro ao processar comando embutido ${match}:`, cmdError);
					text = text.replace(match, "[Erro no comando embutido]");
				}
			}

			return text;
		} catch (error) {
			this.logger.error("Erro ao processar variáveis de comando:", error);
			return text;
		}
	}

	/**
	 * Obtém informações de clima via WeatherMeteo
	 * @param {string} location - Nome da localização
	 * @returns {Promise<string>} - Informações de clima
	 */
	async getWeather(location) {
		try {
			if (!location || typeof location !== "string" || location.trim().length === 0) {
				return "Localização não especificada";
			}

			const {
				getCityCoordinates,
				getWeatherData,
				WMO_MAPPING
			} = require("../functions/WeatherMeteo");

			const loc = await getCityCoordinates(location.trim());
			const weather = await getWeatherData(loc.lat, loc.lon);
			const current = weather?.current;

			if (!current) {
				return `Dados de clima não disponíveis para ${location}`;
			}

			const temp = Math.round(current.temperature_2m);
			const feelsLike = Math.round(current.apparent_temperature);
			const humidity = current.relative_humidity_2m;
			const code = current.weather_code;
			const wmo = WMO_MAPPING?.[code] || { desc: "Tempo estável", emoji: "🌡️" };

			const stateSuffix = loc.admin1 ? `, ${loc.admin1}` : "";
			return `${wmo.emoji} ${wmo.desc}, ${temp}°C (sensação ${feelsLike}°C), umidade ${humidity}% em ${loc.name}${stateSuffix}`;
		} catch (error) {
			this.logger.error(`Erro ao obter clima para ${location}:`, error.message);
			return `Dados de clima não disponíveis para ${location}`;
		}
	}

	/**
	 * Detecta se a URL corresponde a uma imagem, GIF ou vídeo
	 * @param {string} url
	 * @returns {string|null} 'image' | 'gif' | 'video' | null
	 */
	detectMediaType(url) {
		if (!url || typeof url !== "string") return null;
		const cleanUrl = url.split("?")[0].toLowerCase();
		if (cleanUrl.endsWith(".mp4") || cleanUrl.endsWith(".webm") || url.includes("v.redd.it")) {
			return "video";
		}
		if (cleanUrl.endsWith(".gif") || cleanUrl.endsWith(".gifv")) {
			return "gif";
		}
		if (
			cleanUrl.endsWith(".jpg") ||
			cleanUrl.endsWith(".jpeg") ||
			cleanUrl.endsWith(".png") ||
			cleanUrl.endsWith(".webp") ||
			url.includes("i.redd.it") ||
			url.includes("i.imgur.com")
		) {
			return "image";
		}
		return null;
	}

	/**
	 * Normaliza a lista de posts vinda da API do Reddit / espelhos
	 * @param {Array} children
	 * @returns {Array<Object>}
	 */
	normalizeRedditChildren(children) {
		return children
			.map((p) => {
				const data = p?.data || {};
				const rawUrl = data.url_overridden_by_dest || data.url || "";
				const videoUrl =
					data.media?.reddit_video?.fallback_url ||
					data.preview?.reddit_video_preview?.fallback_url ||
					null;
				const type = videoUrl ? "video" : this.detectMediaType(rawUrl);

				return {
					id: data.id || String(Math.random()),
					title: data.title || "",
					author: data.author || "",
					subreddit: data.subreddit_name_prefixed || `r/${data.subreddit || ""}`,
					ups: data.ups || 0,
					downs: data.downs || 0,
					permalink: data.permalink
						? data.permalink.startsWith("http")
							? data.permalink
							: `https://reddit.com${data.permalink.startsWith("/") ? "" : "/"}${data.permalink}`
						: rawUrl,
					url: rawUrl,
					videoUrl,
					isNsfw: Boolean(data.over_18),
					stickied: Boolean(data.stickied),
					type
				};
			})
			.filter((p) => Boolean(p.url || p.videoUrl));
	}

	/**
	 * Busca posts de um subreddit utilizando múltiplos provedores públicos em cascata
	 * @param {string} subreddit
	 * @returns {Promise<Array<Object>>}
	 */
	async fetchRedditPosts(subreddit) {
		const cleanSubreddit = subreddit.replace(/^r\//i, "").trim();

		// 1. Provedor meme-api.com (serviço dedicado para mídia do Reddit, imune a bloqueios de IP de datacenter)
		try {
			const memeResponse = await axios.get(
				`https://meme-api.com/gimme/${encodeURIComponent(cleanSubreddit)}/50`,
				{
					timeout: 8000,
					headers: {
						"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) RavenaBot/1.0"
					}
				}
			);
			const memes = memeResponse?.data?.memes;
			if (Array.isArray(memes) && memes.length > 0) {
				return memes
					.map((m) => {
						const id = m.postLink ? m.postLink.split("/").pop() : String(Math.random());
						const mediaType = this.detectMediaType(m.url) || "image";
						return {
							id,
							title: m.title || "",
							author: m.author || "",
							subreddit: m.subreddit ? `r/${m.subreddit}` : `r/${cleanSubreddit}`,
							ups: m.ups || 0,
							downs: 0,
							permalink: m.postLink || `https://reddit.com/r/${cleanSubreddit}`,
							url: m.url,
							videoUrl: null,
							isNsfw: Boolean(m.nsfw),
							stickied: false,
							type: mediaType
						};
					})
					.filter((m) => Boolean(m.url));
			}
		} catch (err) {
			this.logger.debug(
				`[Reddit] meme-api não retornou posts para r/${cleanSubreddit}: ${err.message}`
			);
		}

		// 2. Provedor Reddit JSON público direto (funciona caso o IP não esteja bloqueado)
		try {
			const directResponse = await axios.get(
				`https://www.reddit.com/r/${encodeURIComponent(cleanSubreddit)}/hot.json?limit=100`,
				{
					headers: {
						"User-Agent":
							"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
						Accept: "application/json, text/plain, */*"
					},
					timeout: 8000
				}
			);
			const children = directResponse?.data?.data?.children;
			if (Array.isArray(children) && children.length > 0) {
				const normalized = this.normalizeRedditChildren(children);
				if (normalized.length > 0) return normalized;
			}
		} catch (err) {
			this.logger.debug(
				`[Reddit] Requisição pública direta falhou para r/${cleanSubreddit}: ${err.message}`
			);
		}

		// 3. Provedor PullPush API (busca pública de submissões como contingência)
		try {
			const pullpushResponse = await axios.get(
				`https://api.pullpush.io/reddit/search/submission/?subreddit=${encodeURIComponent(cleanSubreddit)}&size=50`,
				{
					headers: {
						"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) RavenaBot/1.0"
					},
					timeout: 8000
				}
			);
			const submissions = pullpushResponse?.data?.data;
			if (Array.isArray(submissions) && submissions.length > 0) {
				return submissions
					.map((data) => {
						const rawUrl = data.url_overridden_by_dest || data.url || "";
						const videoUrl =
							data.media?.reddit_video?.fallback_url ||
							data.preview?.reddit_video_preview?.fallback_url ||
							null;
						const type = videoUrl ? "video" : this.detectMediaType(rawUrl);

						return {
							id: data.id || String(Math.random()),
							title: data.title || "",
							author: data.author || "",
							subreddit: data.subreddit ? `r/${data.subreddit}` : `r/${cleanSubreddit}`,
							ups: data.ups || data.score || 0,
							downs: 0,
							permalink: data.permalink
								? data.permalink.startsWith("http")
									? data.permalink
									: `https://reddit.com${data.permalink.startsWith("/") ? "" : "/"}${data.permalink}`
								: rawUrl,
							url: rawUrl,
							videoUrl,
							isNsfw: Boolean(data.over_18),
							stickied: Boolean(data.stickied),
							type
						};
					})
					.filter((p) => Boolean((p.url || p.videoUrl) && p.type));
			}
		} catch (err) {
			this.logger.debug(`[Reddit] PullPush falhou para r/${cleanSubreddit}: ${err.message}`);
		}

		return [];
	}

	/**
	 * Processa variáveis do Reddit no formato {reddit-subreddit1-subreddit2...}
	 * @param {string} text
	 * @param {Object} context
	 * @returns {Promise<{type: string, text?: string, payload?: Object}>}
	 */
	async processRedditVariable(text, context) {
		const regex = /\{reddit-(.+?)\}/;
		const match = text.match(regex);

		if (!match) {
			return { type: "text", text };
		}

		const fullVariable = match[0];
		const subredditOptions = match[1]
			.split("-")
			.map((s) => s.trim().replace(/^r\//i, ""))
			.filter(Boolean);

		if (subredditOptions.length === 0) {
			const errorText = "Subreddit não especificado.";
			return { type: "text", text: text.replace(fullVariable, errorText) };
		}

		// Embaralha as opções para permitir alternância quando múltiplos subreddits são fornecidos
		const shuffledOptions = [...subredditOptions].sort(() => Math.random() - 0.5);

		const groupId =
			context?.group?.id ||
			(typeof context?.group === "string" ? context.group : null) ||
			context?.message?.group ||
			context?.message?.author ||
			"global";

		if (!this.redditCache[groupId]) this.redditCache[groupId] = {};

		const filterNsfw = Boolean(context?.group?.filters?.nsfw);

		for (const subreddit of shuffledOptions) {
			if (!this.redditCache[groupId][subreddit]) this.redditCache[groupId][subreddit] = [];

			try {
				const posts = await this.fetchRedditPosts(subreddit);
				if (!posts || posts.length === 0) {
					continue;
				}

				// Filtra posts fixados, NSFW (se filtro ativo) e já vistos no grupo
				let availablePosts = posts
					.filter((p) => !p.stickied)
					.filter((p) => !filterNsfw || !p.isNsfw)
					.filter((p) => !this.redditCache[groupId][subreddit].includes(p.id));

				// Se todos os posts disponíveis já foram vistos, reseta o cache para este subreddit
				if (
					availablePosts.length === 0 &&
					posts.filter((p) => !p.stickied && (!filterNsfw || !p.isNsfw)).length > 0
				) {
					this.redditCache[groupId][subreddit] = [];
					availablePosts = posts.filter((p) => !p.stickied).filter((p) => !filterNsfw || !p.isNsfw);
				}

				if (availablePosts.length === 0) {
					continue;
				}

				// Separa por prioridade: Imagem > GIF > Vídeo
				const images = [];
				const gifs = [];
				const videos = [];

				for (const post of availablePosts) {
					if (post.type === "video" || post.videoUrl) {
						videos.push(post);
					} else if (post.type === "gif") {
						gifs.push(post);
					} else if (post.type === "image") {
						images.push(post);
					}
				}

				const selectRandom = (arr) =>
					arr.length > 0 ? arr[Math.floor(Math.random() * arr.length)] : null;

				// Tenta até 3 candidatos caso algum link de mídia falhe ao ser baixado
				const candidatesPool = [
					selectRandom(images),
					selectRandom(gifs),
					selectRandom(videos)
				].filter(Boolean);

				for (const selectedPost of candidatesPool) {
					let mediaUrl = selectedPost.url;
					let mediaType = selectedPost.type;
					let customMime = "image/jpeg";

					if (selectedPost.videoUrl) {
						mediaUrl = selectedPost.videoUrl;
						mediaType = "video";
						customMime = "video/mp4";
					} else if (mediaType === "gif") {
						if (mediaUrl.toLowerCase().endsWith(".gifv")) {
							mediaUrl = mediaUrl.replace(/\.gifv$/i, ".mp4");
							mediaType = "video";
							customMime = "video/mp4";
						} else {
							customMime = "image/gif";
						}
					} else if (mediaType === "video") {
						customMime = "video/mp4";
					}

					if (context?.bot?.createMediaFromURL && mediaUrl) {
						try {
							const opts = { unsafeMime: true, customMime };
							const media = await context.bot.createMediaFromURL(mediaUrl, opts);

							if (media) {
								if (!context.options) {
									context.options = {};
								}

								const subDisplay = selectedPost.subreddit.startsWith("r/")
									? selectedPost.subreddit
									: `r/${selectedPost.subreddit}`;

								const link = selectedPost.permalink.startsWith("http")
									? selectedPost.permalink
									: `https://reddit.com${selectedPost.permalink.startsWith("/") ? "" : "/"}${selectedPost.permalink}`;

								const cleanLink = link.replace(/^https?:\/\//i, "");

								context.options.caption = `📷 [${subDisplay}] _${selectedPost.title}_\n> ${selectedPost.ups} 👍 ${selectedPost.downs} 👎\n> ${cleanLink}`;

								this.redditCache[groupId][subreddit].push(selectedPost.id);
								return { type: "media", payload: media };
							}
						} catch (mediaError) {
							this.logger.warn(
								`[RedditVariable] Falha ao baixar mídia de ${mediaUrl}: ${mediaError.message}`
							);
						}
					}
				}
			} catch (subError) {
				this.logger.error(`[RedditVariable] Erro ao processar r/${subreddit}:`, subError.message);
			}
		}

		// Se nenhuma mídia foi encontrada ou todos os subreddits falharam
		const subList = subredditOptions.map((s) => `r/${s}`).join(", ");
		const errorText = `Subreddit ${subList} não foi encontrado ou não possui posts com mídia recente.`;
		return { type: "text", text: text.replace(fullVariable, errorText) };
	}

	/**
	 * Busca a foto de perfil do usuário alvo, e retorna como mídia (legenda <= 1000) ou
	 * envia a imagem diretamente e retorna o restante do texto (legenda > 1000).
	 * Em caso de erro, anexa uma mensagem informativa ao final.
	 */
	async handleProfilePictureResponse(processedText, targetJid, context, extraCandidates = []) {
		try {
			// Lista de identificadores candidatos para a mesma pessoa.
			// Em Telegram/Discord com conta vinculada (!vincular), message.author passa a ser o
			// JID/número do WhatsApp, o que quebra a API da plataforma (ex: getUserProfilePhotos
			// retorna "user not found"). O ID nativo da plataforma fica em message.platformAuthor.
			const candidates = [];
			const toCleanId = (value) => {
				if (value === null || value === undefined) return "";
				const raw =
					typeof value === "object"
						? value._serialized || value.id?._serialized || value.id || value.user || String(value)
						: String(value);
				return raw.trim();
			};
			const pushCandidate = (value) => {
				const clean = toCleanId(value);
				if (!clean) return;
				if (!candidates.includes(clean)) candidates.push(clean);
			};

			pushCandidate(targetJid);
			if (Array.isArray(extraCandidates)) {
				for (const extra of extraCandidates) {
					pushCandidate(extra);
				}
			}

			if (context.message) {
				const cleanTarget = toCleanId(targetJid);
				const senderIds = [
					context.message.author,
					context.message.authorAlt,
					context.message.platformAuthor,
					context.message.sender,
					context.message.from
				]
					.map(toCleanId)
					.filter(Boolean);

				// Só inclui IDs alternativos do autor da mensagem se o alvo for o próprio autor
				if (cleanTarget && senderIds.includes(cleanTarget)) {
					pushCandidate(context.message.authorAlt);
					pushCandidate(context.message.author);
					pushCandidate(context.message.platformAuthor);
				}
			}

			let media = null;
			for (const candidate of candidates) {
				try {
					media = await ProfilePictureHelper.fetchUserProfilePictureMedia(context.bot, candidate);
				} catch (candidateErr) {
					this.logger.debug(
						`[handleProfilePictureResponse] Falha ao tentar ${candidate}: ${candidateErr.message}`
					);
				}
				if (media?.data) break;
			}

			if (!media?.data) {
				throw new Error("Nenhuma URL de imagem de perfil encontrada");
			}

			const captionText = typeof processedText === "string" ? processedText.trim() : "";

			if (captionText.length <= 1000) {
				if (!context.options) {
					context.options = {};
				}
				context.options.caption = captionText;
				return media;
			} else {
				const chatId = context.message.group ?? context.message.author;
				await context.bot.sendMessage(chatId, media, {
					goReply: context.message.origin
				});
				return captionText;
			}
		} catch (error) {
			this.logger.error(`Erro ao obter foto de perfil para ${targetJid}:`, error.message || error);
			return (
				(processedText ? processedText.trim() + "\n" : "") +
				"> não foi possível baixar a foto de perfil deste usuário"
			);
		}
	}

	/**
	 * Processa variável de enquete {poll-Nome da enquete|Opcao 1#Opcao 2|$mult,$anon}
	 * @param {string} text - Texto contendo a variável {poll-...}
	 * @param {Object} context - Contexto de execução
	 * @returns {Promise<Object|null>} - Objeto de enquete ou null se inválido
	 */
	async processPollVariable(text, context) {
		if (typeof text !== "string" || !text.includes("{poll-")) {
			return null;
		}

		const startIdx = text.indexOf("{poll-");
		let depth = 0;
		let endIdx = -1;
		for (let i = startIdx; i < text.length; i++) {
			if (text[i] === "{") depth++;
			else if (text[i] === "}") {
				depth--;
				if (depth === 0) {
					endIdx = i;
					break;
				}
			}
		}

		if (endIdx === -1) {
			return null;
		}

		const rawTag = text.substring(startIdx, endIdx + 1);
		const inner = rawTag.substring(6, rawTag.length - 1); // remove "{poll-" e "}"

		// Divide inner por '|' respeitando chaves aninhadas {...}
		const parts = [];
		let currentPart = "";
		let braceDepth = 0;
		for (let i = 0; i < inner.length; i++) {
			const char = inner[i];
			if (char === "{") {
				braceDepth++;
				currentPart += char;
			} else if (char === "}") {
				if (braceDepth > 0) braceDepth--;
				currentPart += char;
			} else if (char === "|" && braceDepth === 0) {
				parts.push(currentPart);
				currentPart = "";
			} else {
				currentPart += char;
			}
		}
		parts.push(currentPart);

		if (parts.length < 2) {
			return null;
		}

		const rawQuestion = parts[0].trim();
		const rawOptionsStr = parts[1].trim();
		const rawConfigsStr = (parts[2] || "").trim();

		// Divide rawOptionsStr por '#' respeitando chaves aninhadas {...}
		const rawOptions = [];
		let currentOpt = "";
		let optBraceDepth = 0;
		for (let i = 0; i < rawOptionsStr.length; i++) {
			const char = rawOptionsStr[i];
			if (char === "{") {
				optBraceDepth++;
				currentOpt += char;
			} else if (char === "}") {
				if (optBraceDepth > 0) optBraceDepth--;
				currentOpt += char;
			} else if (char === "#" && optBraceDepth === 0) {
				if (currentOpt.trim()) {
					rawOptions.push(currentOpt.trim());
				}
				currentOpt = "";
			} else {
				currentOpt += char;
			}
		}
		if (currentOpt.trim()) {
			rawOptions.push(currentOpt.trim());
		}

		if (rawOptions.length < 2) {
			this.logger.warn("[processPollVariable] Enquete precisa de no mínimo 2 opções");
			return null;
		}

		// Importa helpers de configs
		const { parsePollConfigs } = require("../functions/PollCommands");
		const configs = parsePollConfigs(rawConfigsStr);

		// Processa variáveis na pergunta e nas opções
		const processedQuestion = await this.process(rawQuestion, context);
		const question =
			typeof processedQuestion === "string"
				? processedQuestion.trim()
				: String(processedQuestion || "");

		const processedOptions = [];
		for (const opt of rawOptions) {
			const res = await this.process(opt, context);
			const textOpt = typeof res === "string" ? res.trim() : String(res || "");
			if (textOpt) {
				processedOptions.push(textOpt);
			}
		}

		// Desduplicação de opções para o WhatsApp
		const seen = new Map();
		const uniqueOptions = [];
		for (const opt of processedOptions) {
			const count = (seen.get(opt) || 0) + 1;
			seen.set(opt, count);
			if (count === 1) {
				uniqueOptions.push(opt);
			} else {
				uniqueOptions.push(`${opt} (${count})`);
			}
		}

		return {
			type: "poll",
			isPoll: true,
			poll: {
				question,
				options: uniqueOptions,
				allowMultipleAnswers: configs.allowMultipleAnswers,
				hideVoters: configs.hideVoters,
				endTime: configs.endTime
			}
		};
	}
}

module.exports = CustomVariableProcessor;
