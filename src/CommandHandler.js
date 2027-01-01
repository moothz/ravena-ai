const path = require("path");
const fs = require("fs/promises");
const Database = require("./utils/Database");
const telemetry = require("./telemetry");
const Logger = require("./utils/Logger");
const FixedCommands = require("./commands/FixedCommands");
const Management = require("./commands/Management");
const SuperAdmin = require("./commands/SuperAdmin");
const CustomVariableProcessor = require("./utils/CustomVariableProcessor");
const ReturnMessage = require("./models/ReturnMessage");
const AdminUtils = require("./utils/AdminUtils");
const CacheManager = require("./services/CacheManager");
const CmdUsage = require("./utils/CmdUsage");
const AdminAuditService = require("./services/AdminAuditService");
const ProfilePictureHelper = require("./utils/ProfilePictureHelper");
const PhoneUtils = require("./utils/PhoneUtils");
const storageService = require("./services/StorageService");
const ReceiptSticker = require("./utils/ReceiptSticker");
const { clampInteractCooldown } = require("./utils/interactCooldown");
const {
	CommandLimitTracker,
	COMMAND_LIMIT_SCOPES,
	findCommandLimit,
	describeCommandLimit
} = require("./utils/CommandLimits");

// Intervalo mínimo entre avisos repetidos (cooldown/limite) para a mesma chave
const NOTICE_THROTTLE_MS = 30000;

class CommandHandler {
	constructor() {
		this.logger = new Logger("command-handler");
		this.database = Database.getInstance();
		this.fixedCommands = new FixedCommands();
		this.management = new Management();
		this.superAdmin = new SuperAdmin();
		this.variableProcessor = new CustomVariableProcessor();
		this.adminUtils = AdminUtils.getInstance();
		this.cmdUsage = CmdUsage.getInstance();
		this.adminAudit = AdminAuditService.getInstance();
		this.commandLimitTracker = CommandLimitTracker.getInstance();
		this.customCommands = {}; // Agrupados por groupId
		this.cooldownCache = new Map(); // "botId_groupId|comando" -> timestamp do ultimo uso
		this.cooldownCanonicalMap = new WeakMap();
		this.privateManagement = {}; // Para gerenciar grupos a partir de chats privados
		this.cooldownMessages = {}; // Rastreia quando o último aviso (cooldown/limite) foi enviado

		// Inicializa banco de dados de cooldowns
		this.database.getSQLiteDb(
			"cooldowns",
			`
      CREATE TABLE IF NOT EXISTS cooldowns (
        context_key TEXT,
        command TEXT,
        timestamp INTEGER,
        PRIMARY KEY (context_key, command)
      );
    `
		);

		// Emojis de reação padrão
		this.defaultReactions = {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "✅",
			error: "❌"
		};

		// Prevenção de Spam (Debounce e Ban)
		this.spamLogger = new Logger("spam-prevention");
		this.cmdDebounceTime = parseInt(process.env.CMD_DEBOUNCE) || 3000;
		this.debounceBanLimit = parseInt(process.env.DEBOUNCE_BAN) || 10;
		this.debounceDecayTime = (parseInt(process.env.DEBOUNCE_DECAY) || 60) * 1000;
		this.userDebounceMap = new Map();

		// Timer para decaimento periódico das tentativas de bypass
		this.decayInterval = setInterval(() => {
			const now = Date.now();
			for (const [userId, record] of this.userDebounceMap.entries()) {
				if (record.bypassCount > 0) {
					record.bypassCount--;
				}
				// Limpa registros inativos para economizar memória
				if (record.bypassCount === 0 && (!record.bannedUntil || now >= record.bannedUntil)) {
					this.userDebounceMap.delete(userId);
				}
			}
		}, this.debounceDecayTime);

		// Limpeza periódica do cache de mensagens de cooldown para evitar vazamento de memória
		this.cooldownMsgCleanupInterval = setInterval(
			() => {
				const cutoff = Date.now() - 5 * 60 * 1000;
				for (const key of Object.keys(this.cooldownMessages)) {
					if (this.cooldownMessages[key] < cutoff) {
						delete this.cooldownMessages[key];
					}
				}
			},
			5 * 60 * 1000
		);

		// Inicializa cache de comandos
		this.loadAllCommands();
	}

	/**
	 * Carrega todos os comandos de arquivos e banco de dados
	 */
	async loadAllCommands() {
		try {
			// Carrega comandos fixos
			await this.fixedCommands.loadCommands();
			this.buildCooldownCanonicalMap();
			this.logger.debug(`Carregados ${this.fixedCommands.getAllCommands().length} comandos fixos`);

			// Imprime comandos fixos carregados
			this.logger.debug(
				"Comandos fixos:",
				this.fixedCommands
					.getAllCommands()
					.map((cmd) => cmd.name)
					.join(", ")
			);

			// Carrega comandos personalizados para todos os grupos
			const groups = await this.database.getGroups();
			if (groups && Array.isArray(groups)) {
				for (const group of groups) {
					await this.loadCustomCommandsForGroup(group.id);
				}

				//this.logger.debug(`Carregados comandos personalizados para ${groups.length} grupos`);

				// Imprime comandos personalizados por grupo
				// for (const groupId in this.customCommands) {
				//   this.logger.debug(`Comandos personalizados para o grupo ${groupId}:`,
				//     this.customCommands[groupId].map(cmd => cmd.startsWith));
				// }
			}

			this.logger.info("Todos os comandos carregados com sucesso");
		} catch (error) {
			this.logger.error("Erro ao carregar comandos:", error.message ?? "xxx");
		}
	}

	/**
	 * Carrega comandos personalizados para um grupo específico
	 * @param {string} groupId - O ID do grupo
	 */
	async loadCustomCommandsForGroup(groupId) {
		try {
			const customCommands = await this.database.getCustomCommands(groupId);
			if (customCommands && Array.isArray(customCommands)) {
				this.customCommands[groupId] = customCommands.filter((cmd) => cmd.active && !cmd.deleted);
				if (this.customCommands[groupId].length > 0) {
					//this.logger.info(`Carregados ${this.customCommands[groupId].length} comandos personalizados para o grupo ${groupId}`);
				}
			} else {
				this.customCommands[groupId] = [];
				//this.logger.debug(`Nenhum comando personalizado encontrado para o grupo ${groupId}`);
			}
		} catch (error) {
			this.logger.error(
				`Erro ao carregar comandos personalizados para o grupo ${groupId}:`,
				error.message ?? "xxx"
			);
			this.customCommands[groupId] = [];
		}
	}

	/**
	 * Constrói o mapa de nomes canônicos de cooldown para comandos e seus aliases
	 */
	buildCooldownCanonicalMap() {
		this.cooldownCanonicalMap = new WeakMap();
		if (!this.fixedCommands || typeof this.fixedCommands.getAllCommands !== "function") {
			return;
		}

		const methodGroups = new Map();
		for (const cmd of this.fixedCommands.getAllCommands()) {
			if (typeof cmd.method !== "function") continue;
			if (!methodGroups.has(cmd.method)) methodGroups.set(cmd.method, []);
			methodGroups.get(cmd.method).push(cmd);
		}

		for (const siblings of methodGroups.values()) {
			const primary =
				siblings.find((c) => Boolean(c.cooldownKey)) ||
				siblings.find((c) => {
					const desc = (c.description || "").toLowerCase();
					return !desc.includes("alias") && !c.hidden;
				}) ||
				siblings[0];

			const canonicalName = primary.cooldownKey || primary.name || primary.startsWith;
			for (const cmd of siblings) {
				this.cooldownCanonicalMap.set(cmd, canonicalName);
			}
		}
	}

	/**
	 * Obtém o identificador canônico de cooldown para um comando ou alias
	 * @param {Command|Object|string} command - Comando ou nome do comando
	 * @returns {string} - Nome canônico para o cooldown
	 */
	getCooldownCommandName(command) {
		if (!command) return "";

		if (typeof command === "string") {
			const cmdObj = this.fixedCommands?.getCommand?.(command);
			return cmdObj ? this.getCooldownCommandName(cmdObj) : command;
		}

		if (typeof command !== "object") return "";
		if (command.cooldownKey) return command.cooldownKey;

		if (
			!this.cooldownCanonicalMap.has(command) &&
			this.fixedCommands?.getAllCommands?.().includes(command)
		) {
			this.buildCooldownCanonicalMap();
		}

		return this.cooldownCanonicalMap.get(command) ?? command.name ?? command.startsWith ?? "";
	}

	/**
	 * Verifica se um comando está em cooldown
	 * @param {Command|string} command - Comando ou nome do comando
	 * @param {string} groupId - ID do grupo ou chat
	 * @param {Object|string} botOrBotId - Instância do bot ou ID do bot
	 * @param {string} userKey - Identificador do usuário
	 * @param {boolean} [isPrivate] - Indica se o contexto é PV (opcional, inferido por padrão)
	 * @returns {Promise<Object>} - Informações sobre o cooldown
	 */
	async checkCooldown(command, groupId, botOrBotId, userKey, isPrivate) {
		const commandName = this.getCooldownCommandName(command);
		const bot =
			typeof botOrBotId === "object" && botOrBotId !== null
				? botOrBotId
				: this.database.botInstances?.find(
						(b) => b.id === botOrBotId || b.nome === botOrBotId || b.name === botOrBotId
					);
		const botId = typeof botOrBotId === "string" ? botOrBotId : (bot?.id ?? "unknown_bot");

		let cooldownValue = 0;
		if (typeof command === "object") {
			const isPv = isPrivate !== undefined ? Boolean(isPrivate) : !groupId?.includes("@g.us");
			if (isPv && command.cooldownPV !== undefined) {
				cooldownValue = command.cooldownPV;
			} else {
				cooldownValue = command.cooldown ?? 0;
			}
		}

		if (cooldownValue > 0) {
			const rawMultiplier = bot?.extras?.cmds?.cdMultiplier;
			const multiplier =
				typeof rawMultiplier === "number" && !isNaN(rawMultiplier) && rawMultiplier >= 0
					? rawMultiplier
					: 1;
			cooldownValue = Math.round(cooldownValue * multiplier);
		}

		const cooldownMs = cooldownValue * 1000;
		if (cooldownMs === 0) {
			return { inCooldown: false, timeLeft: 0, formattedTime: "" };
		}

		// Chave por usuário (sempre ativa quando há cooldown)
		const effectiveUserKey = userKey || groupId;
		const userFinalId = `${botId}_${effectiveUserKey}`;
		const userMemKey = `${userFinalId}|${commandName}`;
		// Chave por grupo (apenas quando command.cooldownGrupo === true)
		const useGroupKey = typeof command === "object" && command.cooldownGrupo === true;
		const groupFinalId = `${botId}_${groupId}`;
		const groupMemKey = `${groupFinalId}|${commandName}`;

		try {
			const now = Date.now();

			// Verifica a chave por usuário
			let lastUsed = this.cooldownCache.get(userMemKey);
			if (lastUsed === undefined) {
				const row = await this.database.dbGet(
					"cooldowns",
					"SELECT timestamp FROM cooldowns WHERE context_key = ? AND command = ?",
					[userFinalId, commandName]
				);
				lastUsed = row ? row.timestamp : 0;
				this._setCooldownCache(userMemKey, lastUsed);
			}
			if (now - lastUsed < cooldownMs) {
				const timeLeft = Math.ceil((cooldownMs - (now - lastUsed)) / 1000);
				return { inCooldown: true, timeLeft, formattedTime: this.formatCooldownTime(timeLeft) };
			}

			// Verifica a chave por grupo (apenas se cooldownGrupo)
			if (useGroupKey) {
				let groupLastUsed = this.cooldownCache.get(groupMemKey);
				if (groupLastUsed === undefined) {
					const row = await this.database.dbGet(
						"cooldowns",
						"SELECT timestamp FROM cooldowns WHERE context_key = ? AND command = ?",
						[groupFinalId, commandName]
					);
					groupLastUsed = row ? row.timestamp : 0;
					this._setCooldownCache(groupMemKey, groupLastUsed);
				}
				if (now - groupLastUsed < cooldownMs) {
					const timeLeft = Math.ceil((cooldownMs - (now - groupLastUsed)) / 1000);
					return { inCooldown: true, timeLeft, formattedTime: this.formatCooldownTime(timeLeft) };
				}
			}
		} catch (error) {
			this.logger.error("Erro ao verificar cooldown:", error);
		}

		return { inCooldown: false, timeLeft: 0, formattedTime: "" };
	}

	/**
	 * Formata o tempo de cooldown para exibição
	 * @param {number} seconds - Tempo em segundos
	 * @returns {string} - Tempo formatado
	 */
	formatCooldownTime(seconds) {
		if (seconds < 60) {
			return `${seconds}s`;
		} else if (seconds < 3600) {
			const minutes = Math.floor(seconds / 60);
			const remainingSeconds = seconds % 60;
			return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
		} else {
			const hours = Math.floor(seconds / 3600);
			const minutes = Math.floor((seconds % 3600) / 60);
			if (minutes > 0) {
				return `${hours}h ${minutes}m`;
			} else {
				return `${hours}h`;
			}
		}
	}

	/**
	 * Atualiza o timestamp de cooldown após uso do comando
	 * @param {Command|string} command - Comando ou nome do comando
	 * @param {string} groupId - ID do grupo ou chat
	 */
	_setCooldownCache(key, timestamp) {
		this.cooldownCache.set(key, timestamp);
		if (this.cooldownCache.size > 5000) {
			// Map preserva ordem de insercao: descarta as entradas mais antigas
			for (const k of this.cooldownCache.keys()) {
				this.cooldownCache.delete(k);
				if (this.cooldownCache.size <= 4000) break;
			}
		}
	}

	async updateCooldown(command, groupId, botOrBotId, userKey, isPrivate) {
		const commandName = this.getCooldownCommandName(command);
		const bot =
			typeof botOrBotId === "object" && botOrBotId !== null
				? botOrBotId
				: this.database.botInstances?.find(
						(b) => b.id === botOrBotId || b.nome === botOrBotId || b.name === botOrBotId
					);
		const botId = typeof botOrBotId === "string" ? botOrBotId : (bot?.id ?? "unknown_bot");

		const isPv = isPrivate !== undefined ? Boolean(isPrivate) : !groupId?.includes("@g.us");
		let cooldownValue = 0;
		if (typeof command === "object") {
			if (isPv && command.cooldownPV !== undefined) {
				cooldownValue = command.cooldownPV;
			} else {
				cooldownValue = command.cooldown ?? 0;
			}
		}

		if (cooldownValue > 0) {
			const rawMultiplier = bot?.extras?.cmds?.cdMultiplier;
			const multiplier =
				typeof rawMultiplier === "number" && !isNaN(rawMultiplier) && rawMultiplier >= 0
					? rawMultiplier
					: 1;
			cooldownValue = Math.round(cooldownValue * multiplier);
		}

		if (cooldownValue <= 0) return;

		const now = Date.now();

		// Chave por usuário (sempre)
		const effectiveUserKey = userKey || groupId;
		const userFinalId = `${botId}_${effectiveUserKey}`;
		this._setCooldownCache(`${userFinalId}|${commandName}`, now);
		// Chave por grupo (apenas quando command.cooldownGrupo === true)
		const useGroupKey = typeof command === "object" && command.cooldownGrupo === true;
		const groupFinalId = `${botId}_${groupId}`;
		if (useGroupKey) {
			this._setCooldownCache(`${groupFinalId}|${commandName}`, now);
		}

		try {
			await this.database.dbRun(
				"cooldowns",
				`
        INSERT INTO cooldowns (context_key, command, timestamp) VALUES (?, ?, ?)
        ON CONFLICT(context_key, command) DO UPDATE SET timestamp = excluded.timestamp
      `,
				[userFinalId, commandName, now]
			);
			if (useGroupKey) {
				await this.database.dbRun(
					"cooldowns",
					`
        INSERT INTO cooldowns (context_key, command, timestamp) VALUES (?, ?, ?)
        ON CONFLICT(context_key, command) DO UPDATE SET timestamp = excluded.timestamp
      `,
					[groupFinalId, commandName, now]
				);
			}
		} catch (error) {
			this.logger.error("Erro ao atualizar cooldown:", error);
		}
	}

	/**
	 * Reage na mensagem e envia um aviso, no máximo uma vez por NOTICE_THROTTLE_MS para a mesma chave
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @param {Object} notice - { key, emoji, chatId, content, group }
	 */
	async sendThrottledNotice(bot, message, { key, emoji, chatId, content, group = null }) {
		await message.origin.react(emoji);

		const now = Date.now();
		if (now - (this.cooldownMessages[key] ?? 0) <= NOTICE_THROTTLE_MS) return;

		await bot.sendReturnMessages(new ReturnMessage({ chatId, content }), group);
		this.cooldownMessages[key] = now;
	}

	/**
	 * Envia mensagem de cooldown para o usuário
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @param {Command|string} command - Comando ou nome do comando
	 * @param {string} groupId - ID do grupo ou chat
	 * @param {Object} cooldownInfo - Informações sobre o cooldown
	 */
	async handleCooldownMessage(bot, message, command, groupId, cooldownInfo, group = null) {
		const commandName =
			typeof command === "object" && command !== null
				? (command.name ?? command.startsWith ?? "")
				: command;
		const canonicalName = this.getCooldownCommandName(command);
		try {
			const isReaction = Boolean(message?.originReaction?.reaction);
			const reactionEmoji = message?.originReaction?.reaction;
			const key = isReaction
				? `${groupId}:reaction:${reactionEmoji}`
				: `${groupId}:${canonicalName || commandName}`;
			const content = isReaction
				? `O comando via react ${reactionEmoji} está em cooldown, aguarde ${cooldownInfo.formattedTime} para usar novamente.`
				: `O comando '${commandName}' está em cooldown, aguarde ${cooldownInfo.formattedTime} para usar novamente.`;

			await this.sendThrottledNotice(bot, message, {
				key,
				emoji: "😴",
				chatId: groupId,
				content,
				group
			});
		} catch (error) {
			this.logger.error("Erro ao enviar mensagem de cooldown:", error.message ?? "xxx");
		}
	}

	/**
	 * Indica se o autor da mensagem é admin do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<boolean>}
	 */
	async isAuthorAdmin(bot, message, group) {
		const chat = await message.origin.getChat();
		return this.adminUtils.isAdmin(message.author, group, chat, bot);
	}

	/**
	 * Identificador do autor para limites por pessoa: resolve LID para PN (mesma pessoa,
	 * mesma chave, venha a mensagem como texto ou reação)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @returns {string}
	 */
	getLimitUserKey(bot, message) {
		const resolved =
			typeof bot.getPnFromLid === "function" ? bot.getPnFromLid(message.author) : message.author;
		return PhoneUtils.cleanPhone(resolved || message.author) || message.author;
	}

	/**
	 * Verifica o limite de frequência configurado no grupo (!g-painel > Comandos > Editar frequência)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @param {Object} params - { commandName, group, silent, silentReaction }
	 * @returns {Promise<{ limit: Object|null, blocked: boolean, userKey?: string }>}
	 */
	async checkCommandLimit(
		bot,
		message,
		{ commandName, group, silent = false, silentReaction = false }
	) {
		if (!message.group || !group) return { limit: null, blocked: false };

		const limit = findCommandLimit(group, commandName);
		if (!limit) return { limit: null, blocked: false };

		// Admins fora do limite: não bloqueia nem conta o uso
		if (limit.ignoreAdmins && (await this.isAuthorAdmin(bot, message, group))) {
			return { limit: null, blocked: false };
		}

		const userKey = this.getLimitUserKey(bot, message);
		const usage = await this.commandLimitTracker.check(limit, message.group, userKey);
		if (usage.blocked) {
			this.logger.debug(
				`Comando ${commandName} atingiu o limite (${describeCommandLimit(limit)}) em ${message.group}`
			);
			// Em reação, não reage nem avisa na mensagem de outra pessoa
			if (!silent && !silentReaction && !message.originReaction) {
				await this.handleCommandLimitMessage(bot, message, { limit, usage, userKey, group });
			}
		}
		return { limit, blocked: usage.blocked, userKey };
	}

	/**
	 * Registra o uso de um comando com limite de frequência
	 * @param {Object} commandLimit - Resultado de checkCommandLimit
	 * @param {Object} message - Mensagem original
	 */
	recordCommandLimitUsage(commandLimit, message) {
		if (!commandLimit.limit) return;
		this.commandLimitTracker.record(commandLimit.limit, message.group, commandLimit.userKey);
	}

	/**
	 * Avisa que o limite de frequência foi atingido
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original
	 * @param {Object} details - { limit, usage, userKey, group }
	 */
	async handleCommandLimitMessage(bot, message, { limit, usage, userKey, group }) {
		const isPerUser = limit.scope === COMMAND_LIMIT_SCOPES.USER;
		const rule = describeCommandLimit(limit);
		const retryIn = this.formatCooldownTime(usage.retryInSeconds);
		try {
			await this.sendThrottledNotice(bot, message, {
				key: `limit:${message.group}:${limit.command}:${isPerUser ? userKey : "*"}`,
				emoji: "🚫",
				chatId: message.group,
				content: isPerUser
					? `Você atingiu o limite do comando '${limit.command}' (${rule}). Tente novamente em ${retryIn}.`
					: `O comando '${limit.command}' atingiu o limite do grupo (${rule}). Tente novamente em ${retryIn}.`,
				group
			});
		} catch (error) {
			this.logger.error("Erro ao enviar mensagem de limite de comando:", error.message ?? "xxx");
		}
	}

	/**
	 * Verifica se um comando pode ser executado com base em horário e dias
	 * @param {Command|Object} command - Comando a verificar
	 * @returns {boolean} - True se pode ser executado, false caso contrário
	 */
	checkAllowedTimes(command) {
		// Se não tiver a propriedade allowedTimes, permite sempre
		if (!command.allowedTimes) {
			return true;
		}

		const allowedTimes = command.allowedTimes;
		const now = new Date();

		// Verifica dias da semana permitidos
		if (
			allowedTimes.daysOfWeek &&
			Array.isArray(allowedTimes.daysOfWeek) &&
			allowedTimes.daysOfWeek.length > 0
		) {
			// Mapeia dias da semana para seus equivalentes em português
			const dayMap = {
				dom: 0,
				seg: 1,
				ter: 2,
				qua: 3,
				qui: 4,
				sex: 5,
				sab: 6,
				domingo: 0,
				segunda: 1,
				terca: 2,
				quarta: 3,
				quinta: 4,
				sexta: 5,
				sabado: 6
			};

			// Obtém o dia atual da semana (0-6, onde 0 é domingo)
			const currentDay = now.getDay();

			// Verifica se o dia atual está na lista de dias permitidos
			const isDayAllowed = allowedTimes.daysOfWeek.some((day) => {
				const mappedDay = dayMap[day.toLowerCase()];
				return mappedDay === currentDay;
			});

			// Se não estiver no dia permitido, retorna falso
			if (!isDayAllowed) {
				return false;
			}
		}

		// Verifica horário permitido
		if (allowedTimes.start && allowedTimes.end) {
			const [startHour, startMinute] = allowedTimes.start.split(":").map(Number);
			const [endHour, endMinute] = allowedTimes.end.split(":").map(Number);

			// Cria objetos Date para comparação
			const startTime = new Date();
			startTime.setHours(startHour, startMinute, 0, 0);

			const endTime = new Date();
			endTime.setHours(endHour, endMinute, 0, 0);

			// Se o horário de término for antes do início, significa que atravessa a meia-noite
			if (endTime <= startTime) {
				// Verifica se o horário atual está entre o início e meia-noite OU entre meia-noite e o término
				return now >= startTime || now <= endTime;
			} else {
				// Verifica se o horário atual está entre início e término
				return now >= startTime && now <= endTime;
			}
		}

		// Se chegou aqui, é porque passou em todas as verificações ou não tinha restrições
		return true;
	}

	/**
	 * Formata os dias e horários permitidos para exibição
	 * @param {Command|Object} command - Comando a formatar
	 * @returns {string} - Texto formatado
	 */
	formatAllowedTimes(command) {
		if (!command.allowedTimes) {
			return "qualquer horário e dia";
		}

		const allowedTimes = command.allowedTimes;
		let result = "";

		// Formata horários
		if (allowedTimes.start && allowedTimes.end) {
			result += `das ${allowedTimes.start} até ${allowedTimes.end}`;
		}

		// Formata dias
		if (
			allowedTimes.daysOfWeek &&
			Array.isArray(allowedTimes.daysOfWeek) &&
			allowedTimes.daysOfWeek.length > 0
		) {
			// Mapeia abreviações para nomes completos
			const dayMap = {
				dom: "domingos",
				seg: "segundas",
				ter: "terças",
				qua: "quartas",
				qui: "quintas",
				sex: "sextas",
				sab: "sábados"
			};

			// Formata lista de dias
			const daysText = allowedTimes.daysOfWeek
				.map((day) => dayMap[day.toLowerCase()] ?? day)
				.join(", ");

			if (result) {
				result += ` nos dias: ${daysText}`;
			} else {
				result += `nos dias: ${daysText}`;
			}
		}

		return result ?? "qualquer horário e dia";
	}

	/**
	 * Agrega mensagens de retorno consecutivas que são apenas texto
	 * @param {Array|ReturnMessage} messages - Mensagens a serem agregadas
	 * @returns {Array} - Array de mensagens agregadas
	 */
	aggregateReturnMessages(messages) {
		if (!messages) return [];
		const flatMessages = Array.isArray(messages) ? messages.flat() : [messages];
		const result = [];
		let currentTextOnly = null;

		for (const msg of flatMessages) {
			if (!msg) continue;

			// Verifica se é uma ReturnMessage e se é apenas texto (sem mídia/opções especiais)
			const isTextOnly =
				msg instanceof ReturnMessage &&
				typeof msg.content === "string" &&
				(!msg.options ||
					(!msg.options.caption &&
						!msg.options.sticker &&
						!msg.options.sendMediaAsSticker &&
						!msg.options.mediaUrl));

			if (isTextOnly) {
				if (currentTextOnly) {
					currentTextOnly.content += "\n-----------\n" + msg.content;
				} else {
					currentTextOnly = msg;
					result.push(currentTextOnly);
				}
			} else {
				currentTextOnly = null;
				result.push(msg);
			}
		}

		// Aplica delay incremental de 500ms para cada ReturnMessage no array final
		result.forEach((msg, index) => {
			if (msg instanceof ReturnMessage) {
				msg.delay = (msg.delay || 0) + index * 500;
			}
		});

		return result;
	}

	delayedReaction(msg, emoji, delay) {
		setTimeout(
			(m, e) => {
				m.react(e);
			},
			delay + 1000,
			msg,
			emoji
		);
	}

	/**
	 * Manipula uma mensagem de comando
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {string} commandText - O texto do comando (sem prefixo)
	 * @param {Group} group - O objeto do grupo (se em grupo)
	 */
	async handleCommand(bot, message, commandText, group) {
		try {
			// Ignora comandos se a mensagem vier do grupo de dossiês
			if (
				message.group &&
				bot &&
				typeof bot.isDossieGroup === "function" &&
				bot.isDossieGroup(message.group)
			) {
				this.logger.debug(`[${bot.id}] Ignorando comando em grupo de dossiês: ${message.group}`);
				return null;
			}

			const userId = message.author || message.authorAlt || message.from;
			if (userId) {
				// Ignorar prevenção de spam para super admins/dono do bot
				const isSuperAdmin =
					this.superAdmin.isSuperAdmin(userId) ||
					(this.adminUtils &&
						typeof this.adminUtils.isComuAdmin === "function" &&
						this.adminUtils.isComuAdmin(userId, bot));

				if (!isSuperAdmin) {
					const now = Date.now();
					let record = this.userDebounceMap.get(userId);

					if (!record) {
						record = {
							lastCommandTime: 0,
							bypassCount: 0,
							bannedUntil: 0
						};
						this.userDebounceMap.set(userId, record);
					}

					// Verifica se o usuário está atualmente banido
					if (record.bannedUntil && now < record.bannedUntil) {
						this.spamLogger.warn(
							`[SpamPrevention] Usuário ${userId} tentou executar '${commandText.trim()}' mas está banido por spam até ${new Date(record.bannedUntil).toISOString()}`
						);
						telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "spam_ban" });
						return null;
					}

					// Verifica se passou do tempo mínimo do debounce
					const elapsed = now - record.lastCommandTime;
					if (elapsed < this.cmdDebounceTime) {
						record.bypassCount++;
						record.lastCommandTime = now; // Reinicia o cronômetro do debounce

						this.spamLogger.warn(
							`[SpamPrevention] Usuário ${userId} violou o debounce com '${commandText.trim()}' (${elapsed}ms < ${this.cmdDebounceTime}ms). Tentativas de bypass: ${record.bypassCount}/${this.debounceBanLimit}`
						);

						if (record.bypassCount >= this.debounceBanLimit) {
							record.bannedUntil = now + 3600000; // Banido por 1 hora
							this.spamLogger.error(
								`[SpamPrevention] Usuário ${userId} foi banido de usar comandos por 1 hora (excedeu o limite de bypass: ${record.bypassCount}/${this.debounceBanLimit})`
							);

							// Reage com o emoji 📵
							try {
								if (message.origin && typeof message.origin.react === "function") {
									await message.origin.react("📵").catch((err) => {
										this.logger.error("Erro ao reagir com emoji 📵:", err.message ?? "xxx");
									});
								}
							} catch (reactError) {
								this.logger.error(
									"Erro ao aplicar reação de banimento:",
									reactError.message ?? "xxx"
								);
							}

							// Notifica no chat apropriado
							const replyToChat = message.group ?? message.author;
							const returnMessage = new ReturnMessage({
								chatId: replyToChat,
								content: `⚠️ *Prevenção de Spam:* Você foi banido de usar comandos por 1 hora por exceder o limite de spam.`
							});
							await bot.sendReturnMessages(returnMessage, group).catch((err) => {
								this.logger.error(
									"Erro ao enviar mensagem de banimento por spam:",
									err.message ?? "xxx"
								);
							});
						}
						telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "debounce" });
						return null; // Interrompe a execução
					}

					// Se passou no debounce, atualiza o timestamp do último comando executado com sucesso/tentativa
					record.lastCommandTime = now;
				}
			}

			// Suporte a mensagens multilinha com comandos sa- (ex: lista encaminhada de bloqueios)
			const lines = commandText
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean);
			if (lines.length > 1) {
				const botPrefix = (group && group.prefix !== undefined ? group.prefix : bot.prefix) || "!";
				const isMultiSa = lines.every((line) => {
					let l = line;
					if (botPrefix && l.startsWith(botPrefix)) {
						l = l.substring(botPrefix.length).trimStart();
					} else if (l.startsWith("!")) {
						l = l.substring(1).trimStart();
					} else if (l.startsWith("/")) {
						l = l.substring(1).trimStart();
					}
					return l.startsWith("sa-");
				});

				if (isMultiSa) {
					this.logger.info(`[CommandHandler] Executando ${lines.length} comandos sa- multilinhas`);
					for (const line of lines) {
						let cleanCmd = line;
						if (botPrefix && cleanCmd.startsWith(botPrefix)) {
							cleanCmd = cleanCmd.substring(botPrefix.length).trimStart();
						} else if (cleanCmd.startsWith("!")) {
							cleanCmd = cleanCmd.substring(1).trimStart();
						} else if (cleanCmd.startsWith("/")) {
							cleanCmd = cleanCmd.substring(1).trimStart();
						}
						await this.handleCommand(bot, message, cleanCmd, group);
					}
					return;
				}
			}

			// Obtém a primeira palavra como nome do comando
			const [command, ...args] = commandText.trim().split(/\s+/);

			//this.logger.debug(`Processando comando: ${command}, args: ${args.join(', ')}`);

			// Verifica se é um comando de super admin (começa com 'sa-')
			if (command.startsWith("sa-")) {
				// Verifica se o usuário é um super admin
				if (
					this.superAdmin.isSuperAdmin(message.author) ||
					this.adminUtils.isComuAdmin(message.author, bot)
				) {
					const saCommand = command.substring(3); // Remove o prefixo 'sa-'
					const methodName = this.superAdmin.getCommandMethod(saCommand);

					if (methodName && typeof this.superAdmin[methodName] === "function") {
						this.logger.debug(`Executando método de super admin: ${methodName}`);
						const result = await this.superAdmin[methodName](bot, message, args, group);

						// Log usage
						this.cmdUsage.logCommand({
							timestamp: Date.now(),
							type: "superadmin",
							command: saCommand,
							user: message.author,
							groupId: message.group ?? "private",
							args: args.join(" "),
							returnData: result
								? result.content || (Array.isArray(result) ? "Array" : "Object")
								: "void"
						});

						// Auditoria de comandos de admin (fire-and-forget)
						this.adminAudit.logAdminCommand({
							botId: bot?.id,
							groupId: message.group ?? null,
							command: saCommand,
							args: args.join(" "),
							userId: message.author,
							outcome: "allowed",
							origin: message.group ? "group" : "pv"
						});

						if (result) {
							await bot.sendReturnMessages(result, group);
						}
					} else {
						const chatId = message.group ?? message.author;
						const returnMessage = new ReturnMessage({
							chatId,
							content: `Comando de super admin desconhecido: ${saCommand}`
						});
						await bot.sendReturnMessages(returnMessage, group);
					}
					return;
				} else {
					// Usuário não é super admin
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_superadmin" });
					this.adminAudit.logAdminCommand({
						botId: bot?.id,
						groupId: message.group ?? null,
						command: command.substring(3),
						args: args.join(" "),
						userId: message.author,
						outcome: "rejected",
						rejectReason: "not_superadmin",
						origin: message.group ? "group" : "pv"
					});
					const chatId = message.group ?? message.author;
					const returnMessage = new ReturnMessage({
						chatId,
						content: "⛔ Apenas super administradores podem usar estes comandos."
					});
					await bot.sendReturnMessages(returnMessage, group);
					return;
				}
			}

			// Processa comando normalmente
			telemetry.addPending(
				message,
				this.processCommand(bot, message, command, args, group).catch((error) => {
					this.logger.error("Erro em processCommand:", error.message ?? "xxx");
				})
			);

			// Nota: Não esperamos processCommand para evitar bloquear a thread de eventos
		} catch (error) {
			this.logger.error("Erro ao manipular comando:", error.message ?? "xxx");
		}
	}

	/**
	 * Processa um comando após determinar seu tipo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {string} command - O nome do comando
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - O objeto do grupo (se em grupo)
	 * @param {Object} options - Opções de processamento (silent, skipCustom)
	 */
	async processCommand(bot, message, command, args, group, options = {}) {
		const skipCustom = options.skipCustom ?? options.embeddingDepth > 1;
		const silent = options.silent ?? false;

		//this.logger.debug(`Processando comando: ${command}, determinação de tipo`);

		// Definir o chatId de resposta - por padrão é o chatId original
		let replyToChat = message.group ?? message.author;
		let isManagingFromPrivate = false;
		const gidDebug = group?.name ?? "pv";

		// Verifica se é um comando de gerenciamento
		if (command.startsWith("g-")) {
			this.logger.debug(
				`[${gidDebug}][${message.author}/${message.name}] Comando de gerenciamento: '${command}' '${args.join(" ")}'`
			);

			// Verifica se é gerenciamento de grupo via PV
			if (!message.group) {
				const cleanAuthor = PhoneUtils.cleanPhone(message.author);

				const findTargetGroup = (allGroups, query) => {
					if (!query || !Array.isArray(allGroups)) return null;
					const q = query.trim().toLowerCase();
					// 1. Match exato por JID/ID
					const byId = allGroups.find((g) => (g.id || "").toLowerCase() === q);
					if (byId) return byId;
					// 2. Match exato por nome
					const byName = allGroups.find((g) => (g.name || "").trim().toLowerCase() === q);
					if (byName) return byName;
					// 3. Match parcial por nome
					if (q.length >= 3) {
						const byPartial = allGroups.find((g) => (g.name || "").toLowerCase().includes(q));
						if (byPartial) return byPartial;
					}
					return null;
				};

				// Se veio no PV, primeiro vê se não é g-manage
				if (command === "g-manage") {
					const groupSearchQuery = args.join(" ").trim();
					if (groupSearchQuery.length > 0) {
						// Tem argumento, está tentando definir um grupo no PV
						const groups = await this.database.getGroups();
						const targetGroup = findTargetGroup(groups, groupSearchQuery);

						if (targetGroup) {
							const isUserAdminInTarget = await this.adminUtils.isAdmin(
								message.author,
								targetGroup,
								false,
								bot
							);
							if (isUserAdminInTarget) {
								this.privateManagement[message.author] = targetGroup.id;
								if (cleanAuthor) this.privateManagement[cleanAuthor] = targetGroup.id;
								require("./utils/WebManagement")
									.getInstance()
									.recordUserGroup(message.author, targetGroup.id, targetGroup.name)
									.catch(() => {});
								this.logger.info(
									`Usuário ${message.author} agora está gerenciando o grupo: ${targetGroup.name} (${targetGroup.id})`
								);

								const returnMessage = new ReturnMessage({
									chatId: message.author,
									content: `Você agora está gerenciando o grupo: *${targetGroup.name}*${this.management.buildPausedNotice(targetGroup)}`,
									reaction: this.defaultReactions.after
								});
								if (!silent) await bot.sendReturnMessages(returnMessage, group);

								return returnMessage;
							} else {
								const returnMessage = new ReturnMessage({
									chatId: message.author,
									content: `Você *NÃO É* administrador do grupo '${targetGroup.name}'.`,
									reaction: "🙅‍♂️"
								});
								if (!silent) await bot.sendReturnMessages(returnMessage, group);
								return returnMessage;
							}
						} else {
							this.logger.warn(`Grupo não encontrado: ${groupSearchQuery}`);

							const returnMessage = new ReturnMessage({
								chatId: message.author,
								content: `Grupo não encontrado: ${groupSearchQuery}`,
								reaction: this.defaultReactions.after
							});
							if (!silent) await bot.sendReturnMessages(returnMessage, group);

							return returnMessage;
						}
					} else {
						// No PV e sem argumentos = quer voltar ao normal se estiver gerenciando
						const activeId =
							this.privateManagement[message.author] ||
							(cleanAuthor && this.privateManagement[cleanAuthor]);

						if (activeId) {
							this.privateManagement[message.author] = undefined;
							if (cleanAuthor) this.privateManagement[cleanAuthor] = undefined;
							const returnMessage = new ReturnMessage({
								chatId: message.author,
								content: `Você agora não está mais gerenciando o grupo pelo pv.`,
								reaction: this.defaultReactions.after
							});
							if (!silent) await bot.sendReturnMessages(returnMessage, group);
							return returnMessage;
						} else {
							const returnMessage = new ReturnMessage({
								chatId: message.author,
								content: `Para gerenciar um grupo a partir do chat privado, envie:\n\`!g-manage [nomeDoGrupo]\`\n\n(Ou use o comando diretamente dentro do seu grupo).`,
								reaction: this.defaultReactions.after
							});
							if (!silent) await bot.sendReturnMessages(returnMessage, group);
							return returnMessage;
						}
					}
				} else if (command === "g-painel") {
					const groupSearchQuery = args.join(" ").trim();
					let activeId =
						this.privateManagement[message.author] ||
						(cleanAuthor && this.privateManagement[cleanAuthor]);

					if (groupSearchQuery.length > 0) {
						// Permite !g-painel nomegrupo chamando g-manage automaticamente
						const manageResult = await this.processCommand(bot, message, "g-manage", args, null, {
							silent
						});

						const isSuccess =
							manageResult &&
							typeof manageResult.content === "string" &&
							manageResult.content.startsWith("Você agora está gerenciando o grupo:");

						activeId =
							this.privateManagement[message.author] ||
							(cleanAuthor && this.privateManagement[cleanAuthor]);

						if (!isSuccess || !activeId) {
							return manageResult;
						}

						const managedGroup = await this.database.getGroup(activeId);
						if (managedGroup) {
							group = managedGroup;
							replyToChat = message.author;
							isManagingFromPrivate = true;
						} else {
							return manageResult;
						}
					} else if (activeId) {
						// Já está gerenciando um grupo no PV
						const managedGroup = await this.database.getGroup(activeId);
						if (managedGroup) {
							group = managedGroup;
							replyToChat = message.author;
							isManagingFromPrivate = true;
						} else {
							this.privateManagement[message.author] = undefined;
							if (cleanAuthor) this.privateManagement[cleanAuthor] = undefined;
							activeId = null;
						}
					}

					if (!group && !activeId) {
						// Sem argumentos no PV e sem grupo ativo: verifica se há grupo administrado pelo autor
						const groups = await this.database.getGroups();
						const userGroups = groups.filter((g) => {
							if (
								g.addedBy &&
								(g.addedBy === message.author || PhoneUtils.isSamePhone(g.addedBy, message.author))
							)
								return true;
							if (
								Array.isArray(g.additionalAdmins) &&
								g.additionalAdmins.some(
									(a) => a === message.author || PhoneUtils.isSamePhone(a, message.author)
								)
							)
								return true;
							return false;
						});

						if (userGroups.length === 1) {
							// Exatamente 1 grupo: ativa g-manage automaticamente para ele
							const targetGroup = userGroups[0];
							await this.processCommand(
								bot,
								message,
								"g-manage",
								[targetGroup.name || targetGroup.id],
								null,
								{ silent }
							);
							this.privateManagement[message.author] = targetGroup.id;
							if (cleanAuthor) this.privateManagement[cleanAuthor] = targetGroup.id;
							group = targetGroup;
							replyToChat = message.author;
							isManagingFromPrivate = true;
						} else if (userGroups.length > 1) {
							const lista = userGroups
								.slice(0, 15)
								.map((g, i) => `${i + 1}. *${g.name}*`)
								.join("\n");
							const returnMessage = new ReturnMessage({
								chatId: message.author,
								content: `📋 Você administra os seguintes grupos:\n\n${lista}\n\nPara acessar o painel de um grupo, envie:\n\`!g-painel [nome do grupo]\``,
								reaction: this.defaultReactions.after
							});
							if (!silent) await bot.sendReturnMessages(returnMessage, group);
							return returnMessage;
						} else {
							const returnMessage = new ReturnMessage({
								chatId: message.author,
								content: `Para acessar o painel web a partir do chat privado, envie o comando com o nome do grupo:\n👉 Exemplo: \`!g-painel [nome do grupo]\`\n\n(Ou envie \`!g-painel\` diretamente dentro do seu grupo).`,
								reaction: this.defaultReactions.after
							});
							if (!silent) await bot.sendReturnMessages(returnMessage, group);
							return returnMessage;
						}
					}
				} else {
					// Não é g-manage ou g-painel, então verifica se o autor já está gerenciando um pelo PV
					const managedGroupId =
						this.privateManagement[message.author] ||
						(cleanAuthor && this.privateManagement[cleanAuthor]);

					if (managedGroupId) {
						const managedGroup = await this.database.getGroup(managedGroupId);

						if (managedGroup) {
							// Processa como se a mensagem fosse enviada no grupo gerenciado
							this.logger.info(
								`Processando comando de gerenciamento para o grupo ${managedGroupId} de chat privado por ${message.author}`
							);
							//return this.processCommand(bot, { ...message, group: managedGroupId }, command, args, managedGroup);
							group = managedGroup;
						} else {
							this.logger.warn(
								`Falha ao encontrar grupo gerenciado ${managedGroupId} para o usuário ${message.author}`
							);
						}

						// Se estamos gerenciando um grupo a partir do PV, vamos responder no PV
						replyToChat = message.author;
						isManagingFromPrivate = true;

						// Registra que estamos respondendo no PV para um comando de gerenciamento de grupo
						this.logger.info(
							`Comando ${command} enviado por ${message.author} no PV para gerenciar o grupo ${group.id} - responderemos no PV`
						);
					}
				}
				// Fim PV
			}

			// Verifica se o grupo está pausado e se o comando NÃO é g-pausar
			// No privado não existe !pausar
			if (group && group.paused && command !== "g-pausar" && !isManagingFromPrivate) {
				this.logger.info(`Ignorando comando de gerenciamento em grupo pausado: ${command}`);
				return null;
			}

			// Modifica a mensagem para forçar o envio da resposta para o chatId correto
			const originalMessage = { ...message };
			if (isManagingFromPrivate) {
				// Cria um objeto temporário para usar no processamento
				message.managementResponseChatId = replyToChat;
			}

			const result = await this.processManagementCommand(
				bot,
				message,
				command,
				args,
				group,
				silent
			);

			// Restaura a mensagem original se necessário
			if (isManagingFromPrivate) {
				message = originalMessage;
			}

			return result;
		}

		// Verifica se o grupo está pausado (para outros tipos de comandos)
		if (group && group.paused) {
			this.logger.info(
				`[${gidDebug}][${message.author}/${message.authorName}] Ignorando comando em grupo pausado (${command})`
			);
			return null;
		}

		// Verifica se é um comando fixo
		const fixedCommand = this.fixedCommands.getCommand(command);
		if (fixedCommand) {
			const isCommandMuted = Boolean(this.getCommandMuteReason(fixedCommand, group));

			// Se o comando fixo estiver silenciado no grupo, verifica se há um comando customizado para substituí-lo
			if (isCommandMuted && group && this.customCommands[group.id] && !skipCustom) {
				const matchResult = this.findCustomCommand(command, this.customCommands[group.id], args);
				if (matchResult) {
					const { customCommand, newArgs } = matchResult;
					this.logger.debug(
						`[${gidDebug}][${message.author}/${message.authorName}] Comando fixo '${command}' silenciado, executando comando custom (${customCommand.startsWith})`
					);
					return await this.executeCustomCommand(
						bot,
						message,
						customCommand,
						newArgs,
						group,
						silent,
						false,
						false,
						options
					);
				}
			}

			this.logger.debug(
				`[${gidDebug}][${message.author}/${message.authorName}] Comando fixo '${command}' '${args.join(" ")}'`
			);
			return await this.executeFixedCommand(
				bot,
				message,
				fixedCommand,
				args,
				group,
				silent,
				false,
				false,
				options
			);
		}

		// Verifica se é um comando personalizado (apenas para mensagens de grupo)
		if (group && this.customCommands[group.id] && !skipCustom) {
			const matchResult = this.findCustomCommand(command, this.customCommands[group.id], args);
			if (matchResult) {
				const { customCommand, newArgs } = matchResult;
				this.logger.debug(
					`[${gidDebug}][${message.author}/${message.authorName}] Comando custom (${customCommand.startsWith}) '${command}' '${newArgs.join(" ")}'`
				);
				return await this.executeCustomCommand(
					bot,
					message,
					customCommand,
					newArgs,
					group,
					silent,
					false,
					false,
					options
				);
			} else {
				if (group.prefix && group.prefix !== "" && !silent) {
					message.origin.react("🆖");
				}
			}
		}

		// Nenhum comando encontrado
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "unknown_command" });
		// Se o grupo não tem prefixo (vazio), qualquer conversa normal chegaria aqui, então não polui o debug
		const hasPrefix = group ? group.prefix && group.prefix !== "" : true;
		if (hasPrefix) {
			this.logger.debug(
				`[${gidDebug}][${message.author}/${message.authorName}] Comando desconhecido: '${command}' '${args.join(" ")}'`
			);
		}

		// Se em um grupo, podemos querer notificar sobre comando desconhecido (opcional)
		if (
			group &&
			group.prefix &&
			group.prefix !== "" &&
			process.env.NOTIFY_UNKNOWN_COMMANDS === "true" &&
			!silent
		) {
			const returnMessage = new ReturnMessage({
				chatId: replyToChat, // Usa o chatId de resposta correto
				content: `Comando desconhecido: ${command}`
			});
			await bot.sendReturnMessages(returnMessage, group);
			return returnMessage;
		}

		return null;
	}

	/**
	 * Processa um comando de gerenciamento
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {string} command - O nome do comando
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - O objeto do grupo (se em grupo)
	 * @param {boolean} silent - Se true, não envia mensagens nem reage
	 */
	async processManagementCommand(bot, message, command, args, group, silent = false) {
		try {
			const gidDebug = group?.name ?? "pv";

			// Determina o chatId correto para a resposta
			// Se estamos gerenciando via PV, a resposta deve ir para o PV
			const responseChatId = message.managementResponseChatId ?? message.group ?? message.author;

			// Reage com o emoji "antes"
			try {
				// Usa emoji de reação padrão
				if (!silent) await message.origin.react(this.defaultReactions.before);
			} catch (reactError) {
				this.logger.error('Erro ao aplicar reação "antes":', reactError.message ?? "xxx");
			}

			// Comandos de gerenciamento regulares requerem um grupo
			if (!group) {
				this.logger.warn(`Comando de gerenciamento ${command} tentado em chat privado`);

				const returnMessage = new ReturnMessage({
					chatId: responseChatId,
					content:
						"Comandos de gerenciamento só podem ser usados em grupos. Use !g-manage [nomeDoGrupo] para gerenciar um grupo a partir do chat privado."
				});
				if (!silent) await bot.sendReturnMessages(returnMessage, group);

				return returnMessage;
			}

			const chat = message.groupChat ?? (await message.origin.getChat()); // groupChat é o objeto do grupo quando vem do pv
			// Não passa o chat se for pv
			const isUserAdmin = await this.adminUtils.isAdmin(
				message.author,
				group,
				chat.isGroup ? chat : null,
				bot
			);

			if (!isUserAdmin) {
				this.logger.warn(
					`Usuário ${message.author} tentou usar comando de gerenciamento sem ser admin: ${command}`
				);

				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_admin" });
				this.adminAudit.logAdminCommand({
					botId: bot?.id,
					groupId: group?.id,
					command,
					args: args.join(" "),
					userId: message.author,
					outcome: "rejected",
					rejectReason: "not_admin",
					origin: message.managementResponseChatId ? "pv" : "group"
				});

				const returnMessage = new ReturnMessage({
					chatId: responseChatId,
					content: "⛔ Apenas administradores podem usar comandos de gerenciamento.",
					reaction: this.defaultReactions.error
				});
				if (!silent) await bot.sendReturnMessages(returnMessage, group);

				return returnMessage;
			}

			// Remove o prefixo 'g-'
			const managementCommand = command.substring(2);

			// Encontra o método de gerenciamento apropriado
			const methodName = this.management.getCommandMethod(managementCommand);
			if (methodName && typeof this.management[methodName] === "function") {
				this.logger.debug(`Executando método de gerenciamento: ${methodName}`);

				// Importante: Criar uma cópia da mensagem para não afetar a original
				const messageClone = JSON.parse(JSON.stringify(message));

				// Força o grupo para o comando
				if (message.managementResponseChatId) {
					messageClone.group = group.id; // Importante: garante que o grupo correto seja usado
					messageClone.isManagingFromPrivate = true;
				}

				messageClone.origin = message.origin; // Aqui precisa, obrigatoriamente, ser a referência, não cópia
				messageClone.origin.body = messageClone.origin.body.replace(
					`${group.prefix} `,
					group.prefix
				); // "! " vira "!"

				const managementResponse = await this.management[methodName](
					bot,
					messageClone,
					args,
					group,
					this.privateManagement
				);

				// Log usage
				this.cmdUsage.logCommand({
					timestamp: Date.now(),
					type: "management",
					command: managementCommand,
					user: message.author,
					groupId: group.id,
					args: args.join(" "),
					returnData: managementResponse
						? managementResponse.content || (Array.isArray(managementResponse) ? "Array" : "Object")
						: "void"
				});

				// Auditoria de comandos de admin (fire-and-forget)
				this.adminAudit.logAdminCommand({
					botId: bot?.id,
					groupId: group.id,
					command,
					args: args.join(" "),
					userId: message.author,
					outcome: "allowed",
					origin: message.managementResponseChatId ? "pv" : "group"
				});

				// Se a resposta for ReturnMessage ou array de ReturnMessage, modifica chatId se necessário
				if (managementResponse) {
					if (Array.isArray(managementResponse)) {
						// Modifica o chatId de todas as mensagens para o chatId correto
						managementResponse.forEach((msg) => {
							if (msg instanceof ReturnMessage && msg.chatId === group.id) {
								msg.chatId = responseChatId;
							}
						});
					} else if (
						managementResponse instanceof ReturnMessage &&
						managementResponse.chatId === group.id
					) {
						managementResponse.chatId = responseChatId;
					}
				}

				if (!silent) await bot.sendReturnMessages(managementResponse, group);

				// Reage com o emoji "depois"
				try {
					if (!silent) await message.origin.react(this.defaultReactions.after);
				} catch (reactError) {
					this.logger.error('Erro ao aplicar reação "depois":', reactError.message ?? "xxx");
				}

				return managementResponse;
			} else {
				this.logger.warn(`Comando de gerenciamento desconhecido: ${managementCommand}`);

				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "unknown_command" });
				this.adminAudit.logAdminCommand({
					botId: bot?.id,
					groupId: group?.id,
					command,
					args: args.join(" "),
					userId: message.author,
					outcome: "rejected",
					rejectReason: "unknown_command",
					origin: message.managementResponseChatId ? "pv" : "group"
				});

				const returnMessage = new ReturnMessage({
					chatId: responseChatId,
					content: `Comando de gerenciamento desconhecido: ${managementCommand}`,
					reaction: this.defaultReactions.after
				});
				if (!silent) await bot.sendReturnMessages(returnMessage, group);

				return returnMessage;
			}
		} catch (error) {
			this.logger.error("Erro ao processar comando de gerenciamento:", error.message ?? "xxx");

			const responseChatId = message.managementResponseChatId ?? message.group ?? message.author;
			const returnMessage = new ReturnMessage({
				chatId: responseChatId,
				content: "Erro ao processar comando de gerenciamento",
				reaction: this.defaultReactions.after
			});
			if (!silent) await bot.sendReturnMessages(returnMessage, group);
			return returnMessage;
		}
	}

	/**
	 * Indica se um comando fixo está silenciado no grupo (por categoria ou por nome).
	 * Comparação sem diferenciar maiúsculas/minúsculas.
	 * @param {Object} command - O objeto de comando
	 * @param {Group|null} group - O objeto do grupo
	 * @returns {"category"|"command"|null}
	 */
	getCommandMuteReason(command, group) {
		if (!command || !group) return null;
		const sameText = (value, target) =>
			typeof value === "string" && typeof target === "string"
				? value.toLowerCase() === target.toLowerCase()
				: false;

		if (Array.isArray(group.mutedCategories) && command.category) {
			if (group.mutedCategories.some((cat) => sameText(cat, command.category))) {
				return "category";
			}
		}
		if (Array.isArray(group.mutedCommands) && command.name) {
			if (group.mutedCommands.some((muted) => sameText(muted, command.name))) {
				return "command";
			}
		}
		return null;
	}

	/**
	 * Executa um comando fixo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {Object} command - O objeto de comando
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo (se em grupo)
	 * @param {boolean} silent - Se true, não envia mensagens nem reage
	 */
	/**
	 * Executa um comando fixo dentro de um span de negócio (no-op se o OpenTelemetry estiver
	 * desligado). O nome do span é de baixa cardinalidade; args/texto nunca entram.
	 */
	executeFixedCommand(
		bot,
		message,
		command,
		args,
		group,
		silent = false,
		silentReaction = false,
		isAuto = false,
		options = {}
	) {
		return telemetry.withCommandSpan(
			`command ${command?.name ?? "unknown"}`,
			{
				attributes: {
					"app.command.name": command?.name,
					"app.command.category": command?.category || "none",
					"app.command.type": isAuto ? "auto" : "fixed",
					"ravena.bot.platform": message?.platform || "whatsapp",
					"ravena.user.id": telemetry.userIdAttr(message?.author || message?.authorAlt)
				}
			},
			(span) =>
				this._executeFixedCommandImpl(
					bot,
					message,
					command,
					args,
					group,
					silent,
					silentReaction,
					isAuto,
					options
				)
		);
	}

	/**
	 * Envia as ReturnMessages e, quando o envio falha, executa o estorno
	 * automático de rolls de Waifu (e o aviso de sticker) a partir do
	 * waifuRollMeta que acompanha a mensagem.
	 *
	 * Usada pelos dois caminhos de envio (comando fixo e comando
	 * customizado) para que nenhum dos dois perca o estorno quando o
	 * WhatsApp falhar.
	 *
	 * @param {Object} bot
	 * @param {ReturnMessage|ReturnMessage[]} result
	 * @param {Object} group
	 * @param {{ silent?: boolean, command?: Object, message?: Object }} opts
	 * @returns {Promise<{ sendFailed: boolean, sendError: Error|null }>}
	 */
	async _sendReturnMessagesWithRefund(
		bot,
		result,
		group,
		{ silent = false, command, message } = {}
	) {
		let sendFailed = false;
		let sendError = null;
		let resultsList = null;
		if (!silent && bot && typeof bot.sendReturnMessages === "function") {
			try {
				const sendResults = await bot.sendReturnMessages(result, group);
				resultsList = Array.isArray(sendResults) ? sendResults : [sendResults];
				const failedItem = resultsList.find((r) => r && r.error);
				if (failedItem) {
					sendFailed = true;
					sendError = failedItem.error;
				}
			} catch (sendErr) {
				sendFailed = true;
				sendError = sendErr;
			}
		}

		if (sendFailed) {
			const msgList = Array.isArray(result) ? result : [result];
			const sameLength = Array.isArray(resultsList) && resultsList.length === msgList.length;
			const failedRollEntries = [];
			for (let i = 0; i < msgList.length; i++) {
				const m = msgList[i];
				if (!(m instanceof ReturnMessage) || !m.options?.waifuRollMeta) continue;
				if (sameLength && !resultsList[i]?.error) continue;
				failedRollEntries.push({
					msg: m,
					error: sameLength ? resultsList[i].error : sendError
				});
			}

			if (failedRollEntries.length > 0) {
				const WaifuCommands = require("./functions/WaifuCommands");
				for (const { msg: failedRollMsg, error: itemError } of failedRollEntries) {
					const meta = failedRollMsg.options.waifuRollMeta;
					try {
						if (typeof WaifuCommands.refundFailedRoll === "function") {
							await WaifuCommands.refundFailedRoll(meta, itemError?.message || "media_send_failed");
						}
					} catch (refErr) {
						this.logger.error("Erro ao chamar refundFailedRoll no CommandHandler:", refErr);
					}

					// Envia aviso humanizado no chat para tranquilizar o usuário
					try {
						const targetChat = failedRollMsg.chatId || message?.group || message?.author;
						const count = meta.rollCount || 1;
						const aviso =
							count > 1
								? `Tivemos uma falha ao enviar as imagens dos seus rolls no WhatsApp. Os ${count} rolls já foram devolvidos para a sua conta, pode tentar de novo!`
								: `Tivemos uma falha ao enviar a imagem do seu roll no WhatsApp. O seu roll já foi devolvido para a sua conta, pode tentar de novo!`;
						if (bot && typeof bot.sendMessage === "function" && targetChat) {
							await bot.sendMessage(targetChat, aviso);
						}
					} catch (notifyErr) {
						this.logger.warn("Erro ao enviar aviso de estorno de roll:", notifyErr.message);
					}
				}
			} else if (command?.category === "stickers") {
				try {
					const failedStickerMsg = msgList.find((m) => m instanceof ReturnMessage);
					const targetChat = failedStickerMsg?.chatId || message?.group || message?.author;
					const rawReason = String(
						sendError?.data?.error || sendError?.message || ""
					).toLowerCase();
					let aviso =
						"❌ Não consegui enviar a figurinha para o WhatsApp agora. Tente novamente em instantes!";
					if (rawReason.includes("audio") || rawReason.includes("opus")) {
						aviso =
							"❌ Não consegui finalizar a figurinha com som porque o áudio falhou no envio. Tente enviar outro áudio ou gravar novamente!";
					}
					if (bot && typeof bot.sendMessage === "function" && targetChat) {
						await bot.sendMessage(targetChat, aviso);
					}
				} catch (notifyErr) {
					this.logger.warn("Erro ao enviar aviso de falha de sticker:", notifyErr.message);
				}
			}
		}

		return { sendFailed, sendError };
	}

	async _executeFixedCommandImpl(
		bot,
		message,
		command,
		args,
		group,
		silent = false,
		silentReaction = false,
		isAuto = false,
		options = {}
	) {
		try {
			// this.logger.info(
			// 	`[${bot.id}][${message.author ?? message.authorAlt}@${group?.name ?? "PV"}] Executando comando fixo '${command.name}'`,
			// 	{ args }
			// );

			// Verifica se a categoria ou o comando estão silenciados no grupo (também vale para
			// comandos acionados por reação: o ReactionsHandler depende desta checagem)
			const muteReason = this.getCommandMuteReason(command, group);
			if (muteReason === "category") {
				this.logger.debug(
					`Ignorando comando '${command.name}' da categoria silenciada '${command.category}'`
				);
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "muted" });
				return null;
			}
			if (muteReason === "command") {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "muted" });
				this.logger.debug(`Ignorando comando '${command.name}' pois está silenciado no grupo.`);
				// Em reação, não reage na mensagem de outra pessoa: apenas ignora em silêncio
				if (!silent && !silentReaction && !message.originReaction) message.origin.react("⛔️");
				return null;
			}

			// Verifica se o comando requer mensagem citada
			if (command.needsQuotedMsg) {
				const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
				if (!quotedMsg) {
					this.logger.debug(
						`Comando ${command.name} requer mensagem citada, mas nenhuma foi fornecida`
					);
					return null; // Ignora o comando silenciosamente
				}
			}

			// Apenas para adminsitradores
			if (command.adminOnly) {
				const isUserAdmin = await this.isAuthorAdmin(bot, message, group);
				if (!isUserAdmin) {
					if (!silent && !silentReaction) message.origin.react("📵");
					this.logger.debug(`Comando ${command.name} requer administrador, mas o usuário não é`, {
						author: message.author,
						group
					});
					return null;
				}
			}

			// Verifica se o comando requer mídia
			if (command.needsMedia) {
				const hasDirectMedia = message.type !== "text";

				// Verifica a mensagem citada para mídia se a mensagem direta não tiver
				let hasQuotedMedia = false;
				let actualQuotedHasMedia = false;
				if (!hasDirectMedia) {
					// Se há referência a uma mensagem citada (mesmo que o cache tenha expirado),
					// passa o comando adiante para que ele possa retornar a mensagem de erro adequada
					if (message.hasQuotedMsg) {
						hasQuotedMedia = true; // deixa o comando tratar o caso de cache expirado
						const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
						actualQuotedHasMedia = !!(
							quotedMsg &&
							(quotedMsg.hasMedia ||
								(quotedMsg.type && quotedMsg.type !== "text" && quotedMsg.type !== "chat"))
						);
					} else {
						const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
						hasQuotedMedia = !!(quotedMsg && quotedMsg.hasMedia);
						actualQuotedHasMedia = hasQuotedMedia;
					}
				}

				// Se não há mídia direta nem mídia na mensagem citada, tenta usar foto de perfil de menção
				if (!hasDirectMedia && !actualQuotedHasMedia) {
					const isAudioOnly = ["stt", "transcrever"].includes(command.name);
					const isMediaCategory = command.category === "midia";

					if (isMediaCategory && !isAudioOnly) {
						const botJids = [bot.id, bot.phoneNumber, bot.client?.info?.wid?._serialized].filter(
							Boolean
						);

						const mentions = ProfilePictureHelper.extractMentions(message, botJids);

						if (mentions.length > 0) {
							const profileMedia = await ProfilePictureHelper.fetchFirstValidProfilePicture(
								bot,
								mentions
							);

							if (profileMedia && profileMedia.data) {
								this.logger.debug(
									`[CommandHandler] Usando foto de perfil de usuário mencionado como entrada para ${command.name}`
								);
								message.type = "image";
								message.content = profileMedia;
								message.downloadMedia = async () => profileMedia;
								if (message.origin) {
									message.origin.type = "image";
									message.origin.hasMedia = true;
									message.origin.downloadMedia = async () => profileMedia;
								}
							} else {
								// Tinha menção, mas não conseguiu pegar foto (privada/inexistente).
								// Permite que o comando responda com a mensagem de feedback/dica
								hasQuotedMedia = true;
							}
						}
					}
				}

				if (!hasDirectMedia && !hasQuotedMedia && message.type === "text") {
					this.logger.debug(`Comando ${command.name} requer mídia, mas nenhuma foi fornecida`);
					return null; // Ignora o comando silenciosamente
				}
			}

			// Comando exclusivo para alguns grupos, como APIs pagas
			if (command.exclusive) {
				if (!command.exclusive.includes(group?.name ?? "----")) {
					this.logger.debug(
						`Comando ${command.name} não está habilitado para este grupo ('${group?.name ?? "PV"}').`
					);
					return null;
				}
			}

			// Verifica horários permitidos
			if (!this.checkAllowedTimes(command)) {
				this.logger.debug(`Comando ${command.name} não está disponível neste horário/dia`);
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "time_window" });

				// Reage com emoji de relógio
				if (!silent && !silentReaction) {
					try {
						message.origin.react("🕒");
					} catch (reactError) {
						this.logger.error(
							'Erro ao aplicar reação "indisponível":',
							reactError.message ?? "xxx"
						);
					}
				}

				const chatId = message.group ?? message.author;
				const returnMessage = new ReturnMessage({
					chatId,
					content: `O comando ${command.name} só está disponível ${this.formatAllowedTimes(command)}.`
				});

				if (!silent) await bot.sendReturnMessages(returnMessage, group);
				return returnMessage;
			}

			// Verifica cooldown
			// Comandos embutidos ({cmd-...}) são orquestração interna: várias execuções do
			// mesmo comando na mesma mensagem, com respostas concatenadas, então não devem
			// consumir nem ser bloqueadas pelo cooldown do usuário.
			const isEmbeddedRun = options.isEmbedded === true;
			const isPrivate = !message.group;
			const groupId = message.group ?? message.author;
			const userKey = this.getLimitUserKey(bot, message);
			const cooldownInfo = isEmbeddedRun
				? { inCooldown: false }
				: await this.checkCooldown(command, groupId, bot, userKey, isPrivate);

			if (cooldownInfo.inCooldown) {
				this.logger.debug(`Comando ${command.name} em cooldown por mais ${cooldownInfo.timeLeft}s`);
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "cooldown" });
				if (!silent) await this.handleCooldownMessage(bot, message, command, groupId, cooldownInfo);
				return null;
			}

			// Verifica limite de frequência do grupo
			const commandLimit = await this.checkCommandLimit(bot, message, {
				commandName: command.name,
				group,
				silent,
				silentReaction
			});
			if (commandLimit.blocked) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "rate_limit" });
				return null;
			}

			// Reage com emoji "antes" (específico do comando ou padrão)
			if (!silent && !silentReaction && command.reactions?.before) {
				try {
					message.origin.react(command.reactions?.before);
				} catch (reactError) {
					this.logger.error('Erro ao aplicar reação "antes":', reactError.message ?? "xxx");
				}
			}

			// Executa método do comando
			if (typeof command.method === "function") {
				if (!isEmbeddedRun) {
					this.updateCooldown(command, groupId, bot, userKey, isPrivate);
				}
				this.recordCommandLimitUsage(commandLimit, message);
				//this.logger.debug(`Comando ${command.name} tem method, executando`);
				telemetry.addEvent("command.checks_passed");
				let result = await command.method(bot, message, args, group);
				telemetry.addEvent("command.method_done");

				// Log usage
				this.cmdUsage.logCommand({
					timestamp: Date.now(),
					type: isAuto ? "auto" : "fixed",
					command: command.name,
					user: message.author,
					groupId: groupId || "private",
					args: isAuto ? "auto" : args.join(" "),
					returnData: result
						? result.content || (Array.isArray(result) ? "Array" : "Object")
						: "void"
				});

				//this.logger.debug(`Comando ${command.name} resposta do method: `, { ReMsg: (result instanceof ReturnMessage), result });

				// Verifica se o resultado é um ReturnMessage ou array de ReturnMessages
				let sendFailed = false;
				if (result) {
					if (typeof result === "string") {
						result = new ReturnMessage({
							chatId: groupId,
							content: result,
							options: { quotedMessageId: message.origin.id._serialized }
						});
					}
					if (
						result instanceof ReturnMessage ||
						(Array.isArray(result) && result.length > 0 && result[0] instanceof ReturnMessage)
					) {
						// Adiciona reação "depois" nas mensagens se não estiver definida

						const messages = Array.isArray(result) ? result : [result];
						const requesterId =
							message.originReaction?.senderId || message.authorAlt || message.author;

						messages.forEach((msg) => {
							if (!msg.reactions && command.reactions?.after) {
								msg.reaction = command.reactions?.after;
							}

							if (command.reply === false && msg.options) {
								delete msg.options.quotedMessageId;
								delete msg.options.goReply;
							}

							// Auto-mention do usuário que pediu o comando (apenas em grupos e no mesmo grupo da mensagem de origem)
							if (
								requesterId &&
								msg instanceof ReturnMessage &&
								message.group &&
								msg.chatId === message.group
							) {
								if (!msg.options) msg.options = {};
								if (!msg.options.mentions) msg.options.mentions = [];
								if (!msg.options.mentions.includes(requesterId)) {
									msg.options.mentions.push(requesterId);
								}
							}
						});

						// Envia as ReturnMessages e, se o envio falhar, estorna rolls de Waifu
						const sendOutcome = await this._sendReturnMessagesWithRefund(bot, result, group, {
							silent,
							command,
							message
						});
						sendFailed = sendOutcome.sendFailed;
					}
				}

				//this.logger.debug(`Comando ${command.name} executado com sucesso, enviando after reaction`);

				// Reage com emoji "depois" (específico do comando ou padrão)
				if (!silent && !silentReaction && command.reactions?.after && result !== false) {
					if (sendFailed) {
						const errorEmoji = command.reactions?.error ?? this.defaultReactions.error ?? "❌";
						this.delayedReaction(message.origin, errorEmoji, 1000);
					} else {
						this.delayedReaction(message.origin, command.reactions.after, 1000);
					}
				}

				return result;
			} else {
				this.logger.error(`Método de comando inválido para ${command.name}`);

				// Reage com emoji "depois" mesmo para erro
				const afterEmoji = command.reactions?.after ?? this.defaultReactions.after;
				if (!silent && !silentReaction) {
					try {
						message.origin.react(afterEmoji);
					} catch (reactError) {
						this.logger.error('Erro ao aplicar reação "depois":', reactError.message ?? "xxx");
					}
				}
				return null;
			}
		} catch (error) {
			this.logger.error(`Erro ao executar comando fixo ${command.name}:`, error.message ?? "xxx");
			telemetry.recordError(telemetry.activeSpan(), error);
			telemetry.setAttrs({ "app.outcome": "error" });

			const chatId = message.group ?? message.author;
			const errorEmoji = command.reactions?.error ?? this.defaultReactions.error;

			const returnMessage = new ReturnMessage({
				chatId,
				content: `Erro ao executar comando: ${command.name}`,
				reaction: !silent && !silentReaction ? errorEmoji : undefined
			});
			if (!silent) await bot.sendReturnMessages(returnMessage, group);
			return returnMessage;
		}
	}

	/**
	 * Encontra um comando personalizado pelo nome na lista
	 * @param {string} firstWord - O nome do comando ou primeira palavra
	 * @param {Array} commands - Lista de comandos personalizados
	 * @param {Array} args - Argumentos do comando
	 * @returns {Object|null} - Objeto contendo { customCommand, newArgs } ou null
	 */
	findCustomCommand(firstWord, commands, args = []) {
		// Construct all possible prefixes from input
		const inputs = [];
		let current = firstWord;
		inputs.push({ text: current, consumed: 0 });

		const limit = Math.min(args.length, 10);
		for (let i = 0; i < limit; i++) {
			current += " " + args[i];
			inputs.push({ text: current, consumed: i + 1 });
		}

		// 1. Exact matches (Longest first)
		for (let i = inputs.length - 1; i >= 0; i--) {
			const check = inputs[i];
			const commandName = check.text;

			const exactMatch = commands.find(
				(cmd) =>
					cmd.startsWith &&
					(cmd.caseSensitive
						? cmd.startsWith === commandName
						: cmd.startsWith.toLowerCase() === commandName.toLowerCase())
			);

			if (exactMatch) {
				this.logger.debug(`Encontrada correspondência exata para comando '${commandName}'`);
				return { customCommand: exactMatch, newArgs: args.slice(check.consumed) };
			}
		}

		// 2. Partial matches (Longest first)
		for (let i = inputs.length - 1; i >= 0; i--) {
			const check = inputs[i];
			const commandName = check.text;

			const partialMatch = commands.find((cmd) => {
				if (cmd.startsWith && commandName.toLowerCase().startsWith(cmd.startsWith.toLowerCase())) {
					return true;
				}
				return false;
			});

			if (partialMatch) {
				return { customCommand: partialMatch, newArgs: args.slice(check.consumed) };
			}
		}

		return null;
	}

	pickCustomCommandResponse(command, args = []) {
		if (!command?.argPick || !/^\d+$/.test(args[0] ?? "")) return null;
		const position = Number(args[0]);
		const total = command.responses?.length ?? 0;
		if (position < 1 || position > total) return null;
		return { index: position - 1, args: args.slice(1) };
	}

	/**
	 * Executa um comando personalizado
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {Object} command - O objeto de comando personalizado
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo
	 * @param {boolean} silent - Se true, não envia mensagens nem reage
	 */
	/**
	 * Executa um comando personalizado (nome livre, definido pelo grupo → span fixo "command custom") dentro de um span de negócio (no-op se o OpenTelemetry estiver
	 * desligado). O nome do span é de baixa cardinalidade; args/texto nunca entram.
	 */
	executeCustomCommand(
		bot,
		message,
		command,
		args,
		group,
		silent = false,
		silentReaction = false,
		isAuto = false,
		options = {}
	) {
		return telemetry.withCommandSpan(
			"command custom",
			{
				attributes: {
					"app.command.name": "custom",
					"app.command.category": "custom",
					"app.command.type": isAuto ? "auto" : "custom",
					"ravena.bot.platform": message?.platform || "whatsapp",
					"ravena.user.id": telemetry.userIdAttr(message?.author || message?.authorAlt)
				}
			},
			(span) =>
				this._executeCustomCommandImpl(
					bot,
					message,
					command,
					args,
					group,
					silent,
					silentReaction,
					isAuto,
					options
				)
		);
	}

	async _executeCustomCommandImpl(
		bot,
		message,
		command,
		args,
		group,
		silent = false,
		silentReaction = false,
		isAuto = false,
		options = {}
	) {
		try {
			//this.logger.info(`Executando comando personalizado: ${command.startsWith}`);

			// Obtém as respostas
			const responses = command.responses ?? [];
			if (responses.length === 0) {
				this.logger.warn(`Comando ${command.startsWith} não tem respostas`);
				return null;
			}

			// Apenas para adminsitradores
			if (command.adminOnly) {
				const isUserAdmin = await this.isAuthorAdmin(bot, message, group);
				if (!isUserAdmin) {
					this.logger.debug(`Comando ${command.name} requer administrador, mas o usuário não é`);

					if (!silent && !silentReaction) {
						try {
							message.origin.react("⛔️");
						} catch (reactError) {
							this.logger.error(
								'Erro ao aplicar reação "indisponível":',
								reactError.message ?? "xxx"
							);
						}
					}

					const returnMessage = new ReturnMessage({
						chatId: message.group,
						content: `o comando *${command.startsWith}* só pode ser usado por _administradores_.`
					});

					return returnMessage;
				}
			}

			if (command.allowedTimes && !this.checkAllowedTimes(command)) {
				this.logger.debug(`Comando ${command.startsWith} não está disponível neste horário/dia`);

				// Reage com emoji de relógio
				if (!silent && !silentReaction) {
					try {
						message.origin.react("🕒");
					} catch (reactError) {
						this.logger.error(
							'Erro ao aplicar reação "indisponível":',
							reactError.message ?? "xxx"
						);
					}
				}

				const returnMessage = new ReturnMessage({
					chatId: message.group,
					content: `o comando *${command.startsWith}* só está disponível ${this.formatAllowedTimes(command)}.`
				});

				if (!silent) await bot.sendReturnMessages(returnMessage, group);
				return returnMessage;
			}

			// Verifica cooldown (passa objeto inteiro para que o cooldown personalizado do comando seja respeitado)
			const isPrivate = !message.group;
			const userKey = this.getLimitUserKey(bot, message);
			const cooldownCheckCmd = {
				name: command.startsWith,
				startsWith: command.startsWith,
				cooldown: command.cooldown ?? 0,
				cooldownPV: command.cooldownPV,
				cooldownGrupo: command.cooldownGrupo ?? false
			};
			const cooldownInfo = await this.checkCooldown(
				cooldownCheckCmd,
				message.group ?? message.author,
				bot,
				userKey,
				isPrivate
			);

			if (cooldownInfo.inCooldown) {
				this.logger.debug(
					`Comando ${command.startsWith} em cooldown por mais ${cooldownInfo.timeLeft}s`
				);
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "cooldown" });
				if (!silent)
					await this.handleCooldownMessage(
						bot,
						message,
						command.startsWith,
						message.group ?? message.author,
						cooldownInfo
					);
				return null;
			}

			// Verifica limite de frequência do grupo
			const commandLimit = await this.checkCommandLimit(bot, message, {
				commandName: command.startsWith,
				group,
				silent,
				silentReaction
			});
			if (commandLimit.blocked) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "rate_limit" });
				return null;
			}

			// Reage com emoji antes (do comando ou padrão)
			if (!silent && !silentReaction && command.reactions?.before) {
				try {
					await message.origin.react(command.reactions?.before);
				} catch (reactError) {
					this.logger.error('Erro ao aplicar reação "antes":', reactError.message ?? "xxx");
				}
			}

			// Atualiza estatísticas de uso do comando
			command.count = (command.count ?? 0) + 1;
			command.lastUsed = Date.now();
			await this.database.updateCustomCommand(group.id, command);
			this.logger.debug(
				`Atualizadas estatísticas de uso para o comando *${command.startsWith}*, contagem: ${command.count}`
			);

			// Log usage
			this.cmdUsage.logCommand({
				timestamp: Date.now(),
				type: isAuto ? "auto" : "custom",
				command: command.startsWith,
				user: message.author,
				groupId: group.id,
				args: isAuto ? "auto" : args.join(" "),
				returnData: `Responses: ${responses.length}`
			});

			// Reage à mensagem se especificado (esta é a reação específica do comando)
			if (!silent && !silentReaction && command.react) {
				try {
					this.logger.debug(`Reagindo à mensagem com: ${command.react}`);
					await message.origin.react(command.react);
				} catch (error) {
					this.logger.error("Erro ao reagir à mensagem:", error.message ?? "xxx");
				}
			}

			this.updateCooldown(
				cooldownCheckCmd,
				message.group ?? message.author,
				bot,
				userKey,
				isPrivate
			);
			this.recordCommandLimitUsage(commandLimit, message);

			let finalResult = null;

			const pick = this.pickCustomCommandResponse(command, args);
			if (pick) {
				args = pick.args;
				telemetry.setAttrs({
					"ravena.custom.arg_pick": true,
					"ravena.custom.response_index": pick.index + 1,
					"ravena.custom.response_count": responses.length
				});
			}

			// Envia todas as respostas ou seleciona uma (escolhida pelo número ou aleatória)
			if (command.sendAllResponses && !pick) {
				this.logger.debug(
					`Enviando todas as ${responses.length} respostas para o comando *${command.startsWith}*`
				);
				const returnMessages = [];

				const applyOptionsToMessage = (msg) => {
					if (!msg || !(msg instanceof ReturnMessage)) return msg;
					if (command.replyInPvivate) {
						msg.chatId = message.author;
					}
					if (!msg.options) msg.options = {};
					const mentionsSet = new Set(msg.options.mentions || []);
					if (command.mentions && command.mentions.length > 0) {
						command.mentions.forEach((m) => mentionsSet.add(m));
					}
					if (message.group && !command.replyInPvivate) {
						const requesterId = message.authorAlt || message.author;
						if (requesterId) mentionsSet.add(requesterId);
					}
					msg.options.mentions = Array.from(mentionsSet);
					return msg;
				};

				for (const response of responses) {
					const processedMessage = await this.processCustomCommandResponse(
						bot,
						message,
						response,
						command,
						group,
						args,
						options
					);
					if (processedMessage) {
						if (Array.isArray(processedMessage)) {
							for (const m of processedMessage) {
								returnMessages.push(applyOptionsToMessage(m));
							}
						} else {
							returnMessages.push(applyOptionsToMessage(processedMessage));
						}
					}
				}

				// Envia todas as mensagens de retorno
				if (returnMessages.length > 0) {
					// Enviar mensagem no grupo ou pv?
					await this._sendReturnMessagesWithRefund(bot, returnMessages, group, {
						silent,
						command,
						message
					});
				}
				finalResult = returnMessages;
			} else {
				const responseIndex = pick?.index ?? Math.floor(Math.random() * responses.length);
				this.logger.debug(
					`Enviando resposta ${pick ? "escolhida" : "aleatória"} (${responseIndex + 1}/${responses.length}) para o comando *${command.startsWith}*`
				);

				const rawReturn = await this.processCustomCommandResponse(
					bot,
					message,
					responses[responseIndex],
					command,
					group,
					args,
					options
				);
				let returnMessage = null;
				if (rawReturn) {
					const applyOptionsToMessage = (msg) => {
						if (!msg || !(msg instanceof ReturnMessage)) return msg;
						if (command.replyInPvivate) {
							msg.chatId = message.author;
						}
						if (!msg.options) msg.options = {};
						const mentionsSet = new Set(msg.options.mentions || []);
						if (command.mentions && command.mentions.length > 0) {
							command.mentions.forEach((m) => mentionsSet.add(m));
						}
						if (message.group && !command.replyInPvivate) {
							const requesterId = message.authorAlt || message.author;
							if (requesterId) mentionsSet.add(requesterId);
						}
						msg.options.mentions = Array.from(mentionsSet);
						return msg;
					};

					if (Array.isArray(rawReturn)) {
						returnMessage = rawReturn.map((m) => applyOptionsToMessage(m));
						if (returnMessage.length > 0)
							await this._sendReturnMessagesWithRefund(bot, returnMessage, group, {
								silent,
								command,
								message
							});
					} else {
						returnMessage = applyOptionsToMessage(rawReturn);
						await this._sendReturnMessagesWithRefund(bot, returnMessage, group, {
							silent,
							command,
							message
						});
					}
				}
				finalResult = returnMessage;
			}

			// Reage com emoji depois (do comando ou padrão)
			const afterEmoji = command.reactions?.after ?? null;
			if (!silent && !silentReaction) {
				try {
					if (afterEmoji && command.react !== false) {
						message.origin.react(afterEmoji);
					}
				} catch (reactError) {
					this.logger.error('Erro ao aplicar reação "depois":', reactError.message ?? "xxx");
				}
			}

			return finalResult;
		} catch (error) {
			this.logger.error(
				`Erro ao executar comando personalizado ${command.startsWith}:`,
				error.message ?? "xxx"
			);
			telemetry.recordError(telemetry.activeSpan(), error);
			telemetry.setAttrs({ "app.outcome": "error" });

			const errorEmoji = command.reactions?.error ?? "❌";
			const returnMessage = new ReturnMessage({
				chatId: message.group,
				content: `Erro ao executar comando personalizado: ${command.startsWith}`,
				reaction: !silent && !silentReaction && command.react !== false ? errorEmoji : null
			});
			if (!silent) await bot.sendReturnMessages(returnMessage, group);
			return returnMessage;
		}
	}

	processCustomIgnoresPrefix(textContent, bot, message, group) {
		const [command, ...args] = `${textContent}`.trim().split(/\s+/);

		//this.logger.debug(`[processCustomIgnoresPrefix][${group.name}] Buscando comando '${command}'`);
		const matchResult = this.findCustomCommand(command, this.customCommands[group.id], args);

		if (matchResult) {
			const { customCommand, newArgs } = matchResult;
			// this.logger.debug(`[processCustomIgnoresPrefix] `, customCommand);
			return this.executeCustomCommand(bot, message, customCommand, newArgs, group);
		}
	}

	/**
	 * Processa uma resposta para um comando personalizado
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem original
	 * @param {string} responseText - O texto da resposta
	 * @param {Object} command - O objeto de comando personalizado
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<ReturnMessage|null>} - A mensagem de retorno processada
	 */
	async processCustomCommandResponse(
		bot,
		message,
		responseText,
		command,
		group,
		args,
		cmdOptions = {}
	) {
		try {
			this.logger.debug(
				`Processando resposta para comando ${command.startsWith} (${responseText.length} caracteres)`
			);

			// Processa variáveis na resposta
			const options = {};
			const context = {
				message,
				group,
				command: { ...command, args: args ?? [] },
				options,
				bot, // Incluindo o bot no contexto para processar variáveis de arquivo
				commandHandler: this,
				isEmbedded: cmdOptions.isEmbedded ?? false,
				embeddingDepth: cmdOptions.embeddingDepth ?? 0
			};
			const processedResponse = await this.variableProcessor.process(responseText, context);
			if (ReceiptSticker.isResult(processedResponse)) {
				if (processedResponse.suppress) return null;
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content: processedResponse.content,
					options: {
						quotedMessageId: command.reply ? message.origin?.id?._serialized : undefined,
						goReply: message.origin,
						...processedResponse.options
					}
				});
			}

			this.logger.debug(
				`Processando resposta: '${processedResponse}', options ${JSON.stringify(options)}`
			);

			if (
				processedResponse &&
				typeof processedResponse === "object" &&
				processedResponse.type === "embedded-commands"
			) {
				this.logger.info(`Executando comandos embutidos (múltiplos)`);

				try {
					const allResults = [];
					for (let cmdText of processedResponse.commands) {
						const prefix = group.prefix ?? "!";

						// Se o comando já tem um prefixo, usamos ele; senão, usamos o prefixo do grupo
						if (cmdText.startsWith(prefix)) {
							cmdText = cmdText.substring(prefix.length);
						} else if (cmdText.startsWith("!")) {
							// Trata caso especial onde o comando está com prefixo padrão
							cmdText = cmdText.substring(1);
						} else if (cmdText.startsWith("/")) {
							cmdText = cmdText.substring(1);
						}

						// Divide o comando em nome e argumentos
						const [embeddedCmd, ...embeddedArgs] = cmdText.trim().split(/\s+/);

						// Executamos o comando silenciosamente
						const result = await this.processCommand(
							bot,
							message,
							embeddedCmd,
							embeddedArgs.concat(args),
							group,
							{
								silent: true,
								isEmbedded: true,
								embeddingDepth: (cmdOptions.embeddingDepth || 0) + 1,
								skipCustom: (cmdOptions.embeddingDepth || 0) >= 1
							}
						);
						if (result) allResults.push(result);
					}

					const aggregated = this.aggregateReturnMessages(allResults);
					return aggregated.length === 1
						? aggregated[0]
						: aggregated.length > 0
							? aggregated
							: null;
				} catch (embeddedError) {
					this.logger.error(`Erro ao executar comandos embutidos`, embeddedError);
					return null;
				}
			}

			if (
				processedResponse &&
				typeof processedResponse === "object" &&
				processedResponse.type === "embedded-command"
			) {
				this.logger.info(`Executando comando embutido: ${processedResponse.command}`);

				try {
					// Extrai o comando (pode incluir prefixo ou não)
					let cmdText = processedResponse.command;
					const prefix = group.prefix ?? "!";

					// Se o comando já tem um prefixo, usamos ele; senão, usamos o prefixo do grupo
					if (cmdText.startsWith(prefix)) {
						cmdText = cmdText.substring(prefix.length);
					} else if (cmdText.startsWith("!")) {
						// Trata caso especial onde o comando está com prefixo padrão
						cmdText = cmdText.substring(1);
					} else if (cmdText.startsWith("/")) {
						cmdText = cmdText.substring(1);
					}

					// Divide o comando em nome e argumentos
					const [embeddedCmd, ...embeddedArgs] = cmdText.trim().split(/\s+/);

					// Executamos o comando
					return await this.processCommand(
						bot,
						message,
						embeddedCmd,
						embeddedArgs.concat(args),
						group,
						{
							isEmbedded: true,
							embeddingDepth: (cmdOptions.embeddingDepth || 0) + 1,
							skipCustom: (cmdOptions.embeddingDepth || 0) >= 1
						}
					);
				} catch (embeddedError) {
					this.logger.error(
						`Erro ao executar comando embutido: ${processedResponse.command}`,
						embeddedError
					);

					return new ReturnMessage({
						chatId: message.group,
						content: `Erro ao executar comando embutido: ${processedResponse.command}`,
						options: {
							quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
							goReply: message.origin,
							...options
						}
					});
				}
			}

			// Verifica se a resposta é um array de objetos MessageMedia (caso de variável {file-pasta/})
			if (processedResponse && Array.isArray(processedResponse)) {
				this.logger.debug(
					`Enviando múltiplas respostas de mídia para comando ${command.startsWith} (via variável file para pasta)`
				);

				// Cria array de ReturnMessages, máximo de 5
				const returnMessages = [];
				for (let i = 0; i < Math.min(processedResponse.length, 5); i++) {
					const mediaItem = processedResponse[i];
					returnMessages.push(
						new ReturnMessage({
							chatId: message.group,
							content: mediaItem.media,
							options: {
								caption: mediaItem.caption,
								quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
								goReply: message.origin,
								...options
							},
							delay: i * 1000 // Adiciona delay de 1 segundo entre mensagens
						})
					);
				}

				return returnMessages;
			}

			// Verifica se a resposta é um objeto Poll (caso de variável {poll-...})
			if (
				processedResponse &&
				typeof processedResponse === "object" &&
				(processedResponse.isPoll || processedResponse.poll || processedResponse.type === "poll")
			) {
				const pollData = processedResponse.poll || processedResponse;
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					poll: pollData,
					options: {
						quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
						goReply: message.origin,
						...options
					}
				});
			}

			// Verifica se a resposta é um objeto MessageMedia (caso de variável {file-...}, api de arquivo como {reddit-})
			this.logger.debug("Processed response for command:", processedResponse);
			if (
				processedResponse &&
				typeof processedResponse === "object" &&
				processedResponse.mimetype
			) {
				this.logger.debug(
					`Enviando resposta de mídia para comando ${command.startsWith} (via variável file)`
				);

				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content: processedResponse,
					options: {
						quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
						goReply: message.origin,
						...options
					}
				});
			}

			// Verifica se é uma resposta de mídia (formato: "{img-filename.png} Legenda\nlegenda 2...")
			const mediaMatch =
				!context.hasQuotedText &&
				processedResponse.match(
					/^\{(stickeraudio|audio|voice|image|video|gif|document|sticker|stickerGif)-([^}]+)\}\s*(.*)/s
				);

			if (mediaMatch) {
				const [, mediaType, fileName, caption] = mediaMatch;

				this.logger.debug(`Enviando resposta de mídia (${mediaType}): ${fileName}`);

				try {
					if (mediaType === "stickeraudio") {
						const [stickerFile, audioFile] = fileName.split(":");
						if (!stickerFile || !audioFile) {
							this.logger.warn(`[stickeraudio] Variável inválida: ${fileName}`);
							return new ReturnMessage({
								chatId: message.group,
								content: `Erro: variável de sticker com som inválida (${fileName})`
							});
						}
						const [stickerItem, audioItem] = await Promise.all([
							storageService.get(stickerFile, {
								groupId: group?.id || message.group,
								category: "custom-commands"
							}),
							storageService.get(audioFile, {
								groupId: group?.id || message.group,
								category: "custom-commands"
							})
						]);
						const stickerMedia =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										stickerItem.buffer.toString("base64"),
										stickerItem.mimetype,
										stickerFile
									)
								: {
										mimetype: stickerItem.mimetype,
										data: stickerItem.buffer.toString("base64"),
										filename: stickerFile,
										isMessageMedia: true
									};

						return new ReturnMessage({
							chatId: message.group,
							content: stickerMedia,
							options: {
								caption: caption ?? undefined,
								sendMediaAsSticker: true,
								stickerAudio: {
									data: audioItem.buffer.toString("base64"),
									mimetype: "audio/ogg; codecs=opus",
									filename: audioFile
								},
								quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
								goReply: message.origin,
								...options
							}
						});
					} else if (mediaType === "stickerGif") {
						this.logger.debug(`[stickerGif] URL? ${fileName}`);

						return new ReturnMessage({
							chatId: message.group,
							content: fileName,
							options: {
								sendMediaAsSticker: true,
								quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
								goReply: message.origin,
								...options
							}
						});
					} else {
						// Audio 'mpeg' ela acha que é video, enviar customMime
						let customMime = false;
						if (mediaType === "audio") {
							customMime = "audio/mpeg";
						}

						// Busca do storage (S3 particionado por grupo, cache ou fallback)
						const storageItem = await storageService.get(fileName, {
							groupId: group?.id || message.group,
							category: "custom-commands"
						});

						const effectiveMime = customMime || storageItem.mimetype;
						const media =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										storageItem.buffer.toString("base64"),
										effectiveMime,
										fileName
									)
								: {
										mimetype: effectiveMime,
										data: storageItem.buffer.toString("base64"),
										filename: fileName,
										isMessageMedia: true
									};

						return new ReturnMessage({
							chatId: message.group,
							content: media,
							options: {
								caption: caption ?? undefined,
								sendMediaAsSticker: mediaType === "sticker",
								sendVideoAsGif: mediaType === "gif",
								quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
								goReply: message.origin,
								...options
							}
						});
					}
				} catch (error) {
					this.logger.error(
						`Erro ao enviar resposta de mídia (${fileName}):`,
						error.message ?? "xxx"
					);

					return new ReturnMessage({
						chatId: message.group,
						content: `Erro: Não foi possível enviar o arquivo de mídia ${fileName}`
					});
				}
			} else {
				// Resposta de texto
				this.logger.debug(`Enviando resposta de texto para o comando *${command.startsWith}*`);

				return new ReturnMessage({
					chatId: message.group,
					content: processedResponse,
					options: {
						quotedMessageId: command.reply ? message.origin.id._serialized : undefined,
						goReply: message.origin,
						...options
					}
				});
			}
		} catch (error) {
			this.logger.error(
				"Erro ao processar resposta de comando personalizado:",
				error.message ?? "xxx"
			);
			return null;
		}
	}

	/**
	 * Verifica comandos acionados automaticamente (aqueles que não requerem prefixo)
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {string} text - O texto da mensagem
	 * @param {Group} group - O objeto do grupo
	 */
	async checkAutoTriggeredCommands(bot, message, text, group) {
		try {
			// Pula se não houver comandos personalizados para este grupo
			const customCommandsProcessar = this.customCommands[group.id] ?? [];

			// Verifica se o grupo está pausado
			if (group.paused) {
				//this.logger.info(`Ignorando comandos auto-acionados em grupo pausado: ${group.id}`);
				return;
			}

			//this.logger.debug(`Verificando comandos auto-acionados para o texto: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`);

			// Verifica se interações automáticas estão habilitadas para este grupo
			if (group.interact && group.interact.enabled) {
				// Verifica o último tempo de interação para cooldown
				const now = Date.now();
				const lastInteraction = group.interact.lastInteraction ?? 0;
				// Limites: mínimo 20 minutos, máximo 12 horas (720 minutos)
				const cdMinutos = clampInteractCooldown(group.interact.cooldown ?? 60);
				const cooldown = cdMinutos * 60 * 1000; // Converte minutos para milissegundos

				if (now - lastInteraction >= cooldown) {
					// Gera número aleatório entre 1 e 10000
					const randomValue = Math.floor(Math.random() * 10000) + 1;
					let interactionChance = group.interact.chance ?? 100; // Padrão 1% de chance (100/10000)
					if (interactionChance < 100 && interactionChance > 0) {
						interactionChance = interactionChance * 100; // Suporte caso salvo como porcentagem direta (ex: 5 -> 500)
					}
					if (interactionChance > 10000) {
						interactionChance = 10000; // Limite 100%
					}

					//this.logger.debug(`Verificação de interação automática: ${randomValue} <= ${interactionChance}`);

					if (randomValue <= interactionChance) {
						// Atualiza último tempo de interação (em memória e no banco)
						group.interact.lastInteraction = now;
						this.database.updateGroupInteract(group.id, group.interact);

						const autoCommands = group.interact.useCmds
							? customCommandsProcessar.filter(
									(cmd) => cmd.active && !cmd.deleted && !cmd.ignoreInteract
								)
							: [];

						// 2 tipos de interação: Um usa o !interagir e outro pega comando custom do grupo
						// Se não tiver custom, sempre usar LLM
						const proporcaoVal =
							group.interact.proporcao !== undefined ? group.interact.proporcao : 50;
						const interagirLLM = autoCommands.length == 0 || Math.random() * 100 < proporcaoVal;
						if (interagirLLM) {
							const interactCommand = this.fixedCommands.getCommand("interagir");
							this.logger.info(`[interagir] Acionando LLM-Interagir`);

							this.executeFixedCommand(
								bot,
								message,
								interactCommand,
								[false],
								group,
								false,
								true,
								true
							);
							return;
						} else {
							const randomCommand = autoCommands[Math.floor(Math.random() * autoCommands.length)];
							this.logger.info(
								`[interagir] Acionando comando automaticamente: ${randomCommand.startsWith}`
							);

							// Executa o comando
							this.executeCustomCommand(bot, message, randomCommand, [], group, false, true, true);
							return;
						}
					}
				}
			}

			// Verifica cada comando personalizado
			for (const command of customCommandsProcessar) {
				// Processa apenas comandos com startsWith que não precisam de prefixo
				if (
					command.startsWith &&
					command.ignorePrefix &&
					text.toLowerCase().includes(command.startsWith.toLowerCase())
				) {
					this.logger.debug(`Encontrado comando auto-acionado: ${command.startsWith}`);
					const triggerIndex = text.toLowerCase().indexOf(command.startsWith.toLowerCase());
					const argumentText = text.slice(triggerIndex + command.startsWith.length).trim();
					const args = argumentText ? argumentText.split(/\s+/) : [];
					// Executa o comando, mas não espera para evitar bloqueio
					this.executeCustomCommand(bot, message, command, args, group, false, true).catch(
						(error) => {
							this.logger.error(
								`Erro no comando auto-acionado ${command.startsWith}:`,
								error.message ?? "xxx"
							);
						}
					);
					break; // Executa apenas o primeiro comando correspondente
				}
			}

			//this.logger.debug(`Verificação de comando auto-acionado concluída para o grupo ${group.id}`);
		} catch (error) {
			this.logger.error("Erro ao verificar comandos auto-acionados:", error.message ?? "xxx");
		}
	}

	/**
	 * Recarrega comandos de arquivos e banco de dados
	 */
	async reloadCommands() {
		this.logger.info("Recarregando todos os comandos...");

		// Limpa cache de comandos
		this.customCommands = {};
		this.database.clearCache("commands");

		// Recarrega comandos
		await this.loadAllCommands();

		this.logger.info("Todos os comandos recarregados");
	}
}

module.exports = CommandHandler;
