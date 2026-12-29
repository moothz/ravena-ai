const CommandHandler = require("./CommandHandler");
const { botUrl } = require("./utils/botDomain");
const telemetry = require("./telemetry");

/** Atributos do span de mensagem recebida — sem texto/nome; usuário e chat só como ID. */
function messageSpanAttributes(bot, message) {
	if (!telemetry.isEnabled()) return undefined;
	const platform = message?.platform || "whatsapp";
	const ts = Number(message?.timestamp);
	const lagMs =
		Number.isFinite(ts) && ts > 1e9 ? Date.now() - (ts < 1e12 ? ts * 1000 : ts) : undefined;
	const userId = telemetry.userIdAttr(message?.author || message?.authorAlt);
	const altId = telemetry.userIdAttr(message?.authorAlt);
	return {
		"messaging.system": platform,
		"messaging.operation.type": "process",
		"messaging.operation.name": "process",
		"ravena.bot.platform": platform,
		"ravena.bot.id": bot?.id,
		"ravena.chat.type": message?.group ? "group" : "private",
		"ravena.message.type": message?.type,
		"ravena.message.has_media": Boolean(message?.hasMedia),
		"ravena.message.lag_ms": lagMs !== undefined && lagMs >= 0 && lagMs < 864e5 ? lagMs : undefined,
		"ravena.chat.id": telemetry.chatIdAttr(message?.group || message?.from),
		"ravena.user.id": userId,
		// LID (ou telefone) alternativo quando a plataforma manda os dois: liga as duas identidades
		"ravena.user.alt_id": altId && altId !== userId ? altId : undefined
	};
}
const Database = require("./utils/Database");
const Group = require("./models/Group");
const Logger = require("./utils/Logger");
const AdminUtils = require("./utils/AdminUtils");
const { removalPunishment } = require("./utils/removalPunishment");
const CustomVariableProcessor = require("./utils/CustomVariableProcessor");
const LLMService = require("./services/LLMService");
const SpeechCommands = require("./functions/SpeechCommands");
const { aiCommand } = require("./functions/AICommands");
const SummaryCommands = require("./functions/SummaryCommands");
const { PermissionsBitField } = require("discord.js");
const NSFWPredict = require("./utils/NSFWPredict");
const MuNewsCommands = require("./functions/MuNewsCommands");
const HoroscopoCommands = require("./functions/HoroscopoCommands");
const CanaisCommands = require("./functions/CanaisCommands");
const RoletaRussaCommands = require("./functions/RoletaRussaCommands");
const BandeiraGame = require("./functions/BandeiraGame");
// const Copa2026 = require("./functions/Copa2026");
const RankingMessages = require("./functions/RankingMessages");
const fs = require("fs").promises;
const path = require("path");
const Stickers = require("./functions/Stickers");
const LembretesCommands = require("./functions/LembretesCommands");
const AFKCommands = require("./functions/AFKCommands");
const CorreiosCommands = require("./functions/CorreiosCommands");
const GrupoAgendamentos = require("./commands/modules/GrupoAgendamentos");
const RaffleMonitor = require("./services/RaffleMonitor");
const ReturnMessage = require("./models/ReturnMessage");
const SillyInteractionHandler = require("./SillyInteractionHandler");
const BotBanManager = require("./utils/BotBanManager");
const EventEmitter = require("events");
const { buildRegex } = require("./utils/RegexFilterValidator");
const storageService = require("./services/StorageService");
const GroupMonitoringService = require("./services/GroupMonitoringService");
const {
	downloadHandler,
	detectPlatform,
	extractURLFromString
} = require("./functions/SocialMediaDownloader");
const ReportAnalyzerService = require("./services/ReportAnalyzerService");
const AccountLinkService = require("./services/AccountLinkService");
const PollVoteService = require("./services/PollVoteService");
const PvSafetyService = require("./services/PvSafetyService");
const PhoneUtils = require("./utils/PhoneUtils");

// Comandos que precisam funcionar no PV mesmo com ignorePV (painéis, vínculo, anônimo, superadmin)
const DEFAULT_CMD_WHITELIST = [
	"sa-",
	"anoni",
	"anônimo",
	"adminanon",
	"mu-adm",
	"muadm",
	"mu-admin",
	"muadmin",
	"waifinder",
	"mu-waifinder",
	"mu-tinder",
	"faz-adm",
	"faz-admin",
	"banco-adm",
	"bancoadm",
	"banco-web",
	"vincular",
	"desvincular",
	"g-painel",
	"g-manage"
];

class EventHandler extends EventEmitter {
	static instance = null;

	/**
	 * Monta a whitelist de comandos do PV: padrões somados aos itens de CMD_WHITELIST.
	 * @param {string} [envValue] - Lista separada por vírgula
	 * @returns {string[]}
	 */
	static buildCommandWhitelist(envValue = "") {
		const fromEnv = String(envValue || "").split(",");
		return Array.from(
			new Set(
				[...DEFAULT_CMD_WHITELIST, ...fromEnv].map((c) => c.trim().toLowerCase()).filter(Boolean)
			)
		);
	}

	constructor() {
		super();
		if (EventHandler.instance) {
			return EventHandler.instance;
		}
		EventHandler.instance = this;
		this.logger = new Logger("event-handler");
		this.database = Database.getInstance();
		this.commandHandler = new CommandHandler();
		this.llmService = LLMService.getInstance();
		this.variableProcessor = new CustomVariableProcessor();
		this.nsfwPredict = NSFWPredict.getInstance();
		this.adminUtils = AdminUtils.getInstance();
		this.rankingMessages = RankingMessages;
		this.userGreetingManager = require("./utils/UserGreetingManager").getInstance();
		this.reportAnalyzerService = ReportAnalyzerService.getInstance();
		this.accountLinkService = AccountLinkService.getInstance();
		this.pvSafetyService = PvSafetyService.getInstance();
		this.groups = {};
		// Comandos aceitos no PV mesmo com ignorePV: padrões + CMD_WHITELIST (somados, não substituídos)
		this.comandosWhitelist = EventHandler.buildCommandWhitelist(process.env.CMD_WHITELIST);

		this.PV_AI_DEBOUNCE_MS = 8000;
		this.pvDebounce = {};
		this.activeSpammers = new Set();
		this.spammerPhoneMap = new Map();
		this.knownSpammers = new Set();
		this.spammerActiveWindowUntil = 0;
		this.sentStickersByOriginalMsg = new Map();
		this.recentSpammerLeaveNotices = new Map();
		this.greetingTimers = new Map();
		this.greetingDelayMin = 10000;
		this.greetingDelayMax = 45000;

		this.logger.info(`[EventHandler] CmdWhitelist:`, this.comandosWhitelist);
		this.loadGroups();
		this.loadKnownSpammers();
	}

	/**
	 * Carrega todos os grupos do banco de dados
	 */
	async loadGroups() {
		try {
			const groups = await this.database.getGroups();
			if (groups && Array.isArray(groups)) {
				for (const groupData of groups) {
					this.groups[groupData.id] = new Group(groupData);
				}
			}
			this.logger.info(`Carregados ${Object.keys(this.groups).length} grupos`);
		} catch (error) {
			this.logger.error("Erro ao carregar grupos:", error);
		}
	}

	/**
	 * Atualiza ou adiciona um grupo no cache em memória
	 * @param {Group|Object} group - Objeto do grupo
	 */
	updateGroupCache(group) {
		if (!group || !group.id) return;
		if (group instanceof Group) {
			this.groups[group.id] = group;
		} else {
			this.groups[group.id] = new Group(group);
		}
	}

	/**
	 * Verifica se um chat/grupo é o grupo de dossiês do bot
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {string} groupId - ID do grupo
	 * @returns {boolean}
	 */
	isDossieGroup(bot, groupId) {
		if (!bot || !groupId) return false;
		if (typeof bot.isDossieGroup === "function") {
			return bot.isDossieGroup(groupId);
		}
		if (!bot.dossieGroups) return false;
		const clean = (id) => String(id).split("@")[0].trim();
		const targetClean = clean(groupId);
		const groups = Array.isArray(bot.dossieGroups)
			? bot.dossieGroups
			: typeof bot.dossieGroups === "string" && bot.dossieGroups.includes(",")
				? bot.dossieGroups.split(",").map((g) => g.trim())
				: [bot.dossieGroups];
		return groups.some(
			(g) => clean(g) === targetClean || String(g).trim() === String(groupId).trim()
		);
	}

	/**
	 * Retorna a lista de prefixos aceitos para um bot e grupo.
	 * No Telegram, aceita tanto o prefixo nativo da plataforma ('/') quanto o prefixo tradicional da Ravena ('!'),
	 * além de qualquer prefixo customizado configurado no grupo.
	 *
	 * @param {WhatsAppBot} bot
	 * @param {Group|null} group
	 * @returns {string[]}
	 */
	getCommandPrefixes(bot, group) {
		const primaryPrefix = group && group.prefix !== undefined ? group.prefix : (bot?.prefix ?? "!");
		if (primaryPrefix === "") {
			return [""];
		}
		const prefixes = [primaryPrefix];
		if (bot?.useTelegram) {
			if (!prefixes.includes("/")) prefixes.push("/");
			if (!prefixes.includes("!")) prefixes.push("!");
		}
		return prefixes.sort((a, b) => b.length - a.length);
	}

	/**
	 * Obtém grupo por ID, cria se não existir
	 * @param {string} groupId - O ID do grupo
	 * @param {string} name - O nome do grupo (opcional)
	 * @param {string} prefix - O prefixo padrão (opcional)
	 * @param {string} addedBy - Quem adicionou o bot (opcional)
	 * @param {Object} bot - Instância do bot (opcional)
	 * @param {Object} message - Mensagem que disparou a criação (opcional)
	 * @returns {Promise<Group>} - O objeto do grupo
	 */
	async getOrCreateGroup(
		groupId,
		name = null,
		prefix = "?",
		addedBy = null,
		bot = null,
		message = null
	) {
		try {
			let newGroup = false;
			if (!this.groups[groupId]) {
				this.logger.info(`Criando novo grupo: ${groupId} com nome: ${name ?? "desconhecido"}`);
				newGroup = true;

				// Obtém grupos do banco de dados para garantir que temos o mais recente
				const groups = await this.database.getGroups();
				const existingGroup = Array.isArray(groups) ? groups.find((g) => g.id === groupId) : null;

				if (existingGroup) {
					this.logger.info(`Grupo existente encontrado no banco de dados: ${groupId}`);
					this.groups[groupId] = new Group(existingGroup);
				} else {
					// Cria novo grupo
					let displayName = name || groupId.split("@")[0];

					// Verifica se é Discord para formatar o nome como solicitado: nome-guild-nome-do-canal
					if (bot && bot.useDiscord && message && message.guildId) {
						try {
							const guild = await bot.discordClient.guilds.fetch(message.guildId);
							const channel = await bot.discordClient.channels.fetch(message.group);
							if (guild && channel) {
								const cleanGuild = guild.name.replace(/[^a-zA-Z0-9]/g, "").substring(0, 14);
								const cleanChannel = channel.name.replace(/[^a-zA-Z0-9]/g, "").substring(0, 14);
								displayName = `${cleanGuild}-${cleanChannel}`;
							}
						} catch (discordErr) {
							this.logger.error("Erro ao buscar nomes no Discord para displayName:", discordErr);
						}
					}

					const normalizedTitle = String(displayName)
						.normalize("NFD")
						.replace(/[\u0300-\u036f]/g, "")
						.toLowerCase()
						.replace(/[^a-z0-9]/g, "");
					const letterCount = (normalizedTitle.match(/[a-z]/g) || []).length;
					const nameBase = letterCount >= 5 ? normalizedTitle.substring(0, 30) : "gp_estranho_";
					let sequence = 1;
					let candidate =
						letterCount >= 5 ? nameBase : `${nameBase}${String(sequence++).padStart(3, "0")}`;
					while (await this.database.getGroupByName(candidate)) {
						const suffix = String(sequence++).padStart(3, "0");
						candidate = `${nameBase.slice(0, 30 - suffix.length)}${suffix}`;
					}
					displayName = candidate;

					const group = new Group({
						id: groupId,
						name: displayName,
						prefix,
						addedBy: addedBy ?? "desconhecido"
					});

					this.groups[groupId] = group;

					// Salva no banco de dados
					const saveResult = await this.database.saveGroup(group);
					this.logger.debug(
						`Resultado de salvamento do grupo: ${saveResult ? "sucesso" : "falha"}`
					);
				}
			}
			return { newGroup, group: this.groups[groupId] };
		} catch (error) {
			this.logger.error("Erro em getOrCreateGroup:", error);
			// Cria um objeto de grupo básico se tudo falhar
			return {
				newGroup: false,
				group: new Group({ id: groupId, name: name ?? "grupo-desconhecido" })
			};
		}
	}

	/**
	 * Manipula evento de conexão
	 * @param {WhatsAppBot} bot - A instância do bot
	 */
	onConnected(bot) {
		this.logger.info(`Bot ${bot.id} conectado`);

		// Inicializa temporizadores de lembretes
		LembretesCommands.inicializarLembretes(bot).catch((error) => {
			this.logger.error("Erro ao inicializar lembretes:", error);
		});

		// Inicializa sistema de rastreio de encomendas
		CorreiosCommands.inicializarRastreio(bot).catch((error) => {
			this.logger.error("Erro ao inicializar rastreio correios:", error);
		});

		// Inicializa agendamentos de abrir/fechar grupos
		GrupoAgendamentos.inicializarAgendamentos(bot).catch((error) => {
			this.logger.error("Erro ao inicializar agendamentos de grupo:", error);
		});

		// Inicializa monitoramento de rifas
		RaffleMonitor.getInstance()
			.init(bot)
			.catch((error) => {
				this.logger.error("Erro ao inicializar monitoramento de rifas:", error);
			});

		// Inicializa temporizadores pendentes de acúmulo de saudações
		this.initGreetingAccumulationTimers(bot).catch((error) => {
			this.logger.error("Erro ao inicializar timers de acúmulo de saudações:", error);
		});
	}

	/**
	 * Manipula evento de desconexão
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {string} reason - Motivo da desconexão
	 */
	onDisconnected(bot, reason) {
		this.logger.info(`Bot ${bot.id} desconectado: ${reason}`);
	}

	/**
	 * Manipula evento de mensagem
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 */
	onMessage(bot, message) {
		if (bot && bot.banido) {
			bot.banido = false;
			BotBanManager.unmarkBotBanned(bot).catch((err) => {
				this.logger.error(`[${bot.id}] Erro ao desmarcar status de banido em onMessage:`, err);
			});
		}
		this.emit("activity", { type: "message", botId: bot.id });
		// Processa mensagem sem aguardar para evitar bloquear a thread de eventos.
		// Span raiz de negócio (no-op se o OpenTelemetry estiver desligado). Comandos disparados
		// a partir daqui viram spans filhos. Sem texto nem nome: chat/usuário só como ID.
		telemetry
			.withSpan(
				"chat.message process",
				{ kind: telemetry.SpanKind.CONSUMER, attributes: messageSpanAttributes(bot, message) },
				async () => {
					// Comandos/respostas disparados sem await registram sua promise aqui, para o span da
					// mensagem cobrir o processamento inteiro (só com OTel ligado; teto de 120 s).
					if (telemetry.isEnabled()) telemetry.trackPending(message);
					await this.processMessage(bot, message);
					await telemetry.awaitPending(message, 120000);
				}
			)
			.catch((error) => {
				this.logger.error("Erro em processMessage:", error);
			});
	}

	/**
	 * Manipula evento de reação
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} reaction - A reação formatada
	 */
	onReaction(bot, reaction) {
		if (bot && bot.banido) {
			bot.banido = false;
			BotBanManager.unmarkBotBanned(bot).catch((err) => {
				this.logger.error(`[${bot.id}] Erro ao desmarcar status de banido em onReaction:`, err);
			});
		}
		this.emit("activity", { type: "reaction", botId: bot.id });
		// Processa reação sem aguardar
		this.rankingMessages.processReaction(reaction).catch((error) => {
			this.logger.error("Erro em processReaction (ranking):", error);
		});
	}

	/**
	 * Processa uma mensagem recebida
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 */
	/**
	 * Indica se o comando (texto após o prefixo) está na whitelist do PV.
	 * Compara só o nome do comando (início), nunca os argumentos: "!tts vou vincular" não passa.
	 * Itens como "sa-" ou "anoni" funcionam como prefixo do nome do comando.
	 * @param {string} commandText
	 * @returns {boolean}
	 */
	isWhitelistedPvCommand(commandText) {
		const commandName =
			String(commandText || "")
				.trim()
				.split(/\s+/)[0]
				?.toLowerCase() || "";
		if (!commandName) return false;
		return this.comandosWhitelist.some((entry) => commandName.startsWith(entry));
	}

	async processMessage(bot, message) {
		try {
			// Se o bot estiver explicitamente desativado, descarta processamento
			if (bot && bot.enabled === false) {
				return;
			}

			// Ignorar: Mensagens do bot e mensagens de broadcast ('status@broadcast')
			if (
				message.fromMe ||
				message.from?.includes("broadcast") ||
				message.group?.includes("broadcast")
			)
				return;

			// --- Prevenção de Spam Ativo ---
			if (await this.checkSpammerMessage(bot, message)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "spam" });
				return;
			}
			// -------------------------------

			// --- Filtro de Bloqueio Local ---
			let isLocalBlocked = false;

			// Verifica autor (geralmente PN)
			if (message.author) {
				const pn = message.author.split("@")[0];
				if (await bot.database.isLocalBlocked(pn)) {
					isLocalBlocked = true;
				}
			}

			// Verifica authorAlt (geralmente LID)
			if (!isLocalBlocked && message.authorAlt) {
				const lid = message.authorAlt.split("@")[0];
				if (await bot.database.isLocalBlocked(lid)) {
					isLocalBlocked = true;
				}
			}

			if (isLocalBlocked) {
				// this.logger.debug(`[EventHandler] Ignorando mensagem de usuário bloqueado: ${message.author} (${message.authorAlt})`);
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "blocked_user" });
				return;
			}
			// --------------------------------

			// --- Resolução Transparente de Contas Vinculadas (Telegram/Discord -> WhatsApp) ---
			const platform = bot?.useTelegram ? "telegram" : bot?.useDiscord ? "discord" : null;
			if (platform && message.author && !message.isLinkedAccount) {
				const cleanPlatformAuthor = String(message.author).split("@")[0];
				const linkedWaId = this.accountLinkService.getLinkedWhatsApp(platform, cleanPlatformAuthor);
				if (linkedWaId) {
					message.platformAuthor = message.author;
					message.platform = platform;
					message.isLinkedAccount = true;
					message.author = linkedWaId;
					if (message.origin) {
						message.origin.platformAuthor = message.platformAuthor;
						message.origin.author = linkedWaId;
					}
				}
			}
			// ----------------------------------------------------------------------------------

			// Newsletter/Canais: Apenas pra detectar jrmunews, horóscopos, etc.
			if (message.isNewsletter) {
				// this.logger.debug(`[processMessage] Recebido newsletter`, { message });
				try {
					const isNewsDetected = await MuNewsCommands.detectNews(message.content, message.from);
					if (isNewsDetected) {
						// Opcionalmente, envia uma confirmação de que a MuNews foi detectada e salva
						bot
							.sendMessage(process.env.GRUPO_LOGS, "📰 *MuNews detectada e salva!*")
							.catch((error) => {
								this.logger.error("Erro ao enviar confirmação de MuNews:", error);
							});
					}

					const isHoroscopoDetected = await HoroscopoCommands.detectHoroscopo(
						message.content,
						message.from
					);
					if (isHoroscopoDetected) {
						// Opcionalmente, envia uma confirmação de que um Horoscopo foi detectado e salvo
						// bot.sendMessage(process.env.GRUPO_LOGS, "🔮 *Horoscopo detectado e salvo!*").catch(error => {
						//   this.logger.error('Erro ao enviar confirmação de Horoscopo:', error);
						// });
					}

					// Canais genéricos cadastrados por grupos
					await CanaisCommands.detectPost(bot, message);

					//await Copa2026.detectCopaGif(message, bot);
				} catch (error) {
					this.logger.error("Erro ao verificar Newsletter:", error);
				}

				return;
			}

			// Registra qualquer mensagem recebida no PV antes de aplicar ignorePV.
			// Fire-and-forget: a liberação em memória é síncrona e falhas no SQLite não podem
			// derrubar o processamento da mensagem.
			if (!message.group && !message.isNewsletter && !message.fromMe) {
				try {
					this.pvSafetyService.recordPvInteraction(bot, message).catch((err) => {
						this.logger.warn(
							`[PV-SAFETY] Falha ao registrar interação em PV de ${message.author}:`,
							err?.message || err
						);
					});
				} catch (err) {
					this.logger.warn(
						`[PV-SAFETY] Falha ao registrar interação em PV de ${message.author}:`,
						err?.message || err
					);
				}
			}

			const ignorePV = bot.ignorePV && bot.notInWhitelist(message.author) && message.group === null;

			// Verifica links de convite em chats privados (permitido mesmo com ignorePV se ignoreInvites=false)
			if (!message.group && !bot.ignoreInvites && bot.inviteSystem) {
				// Verifica se é uma mensagem de link de convite
				const isInviteHandled = await bot.inviteSystem.processMessage(message);
				if (isInviteHandled) return;

				// Verifica se é uma mensagem de acompanhamento para um convite
				const isFollowUpHandled = await bot.inviteSystem.processFollowUpMessage(message);
				if (isFollowUpHandled) return;
			}

			// Processa saudação para novos usuários no PV
			//this.userGreetingManager.processGreeting(bot, message);

			// Obtém conteúdo de texto da mensagem (corpo ou legenda)
			let textContent = message.type === "text" ? message.content : message.caption;

			// Limpa espaços e markup de monospace do WhatsApp (backticks)
			if (textContent && typeof textContent === "string") {
				textContent = textContent.trim();
				// Remove backticks se estiverem no início e fim (ex: `!ping`)
				if (textContent.startsWith("`") && textContent.endsWith("`")) {
					textContent = textContent.slice(1, -1).trim();
				}
			}

			// Se mensagem de grupo, obtém ou cria o grupo
			let group = null;

			if (message.group) {
				// Armazena mensagem para histórico de conversação
				SummaryCommands.storeMessage(message, message.group, bot);

				const groupData = await this.getOrCreateGroup(
					message.group ?? message.guildId,
					null,
					bot.prefix,
					message.author,
					bot,
					message
				);
				group = groupData.group;
				this.database.setBotInGroup(group.id, bot.id, true);

				if (bot.markInGroup) {
					await bot.markInGroup(message.group);
				} else {
					if (!group.botNotInGroup) {
						group.botNotInGroup = [];
					} else {
						// Verifica se o bot está marcado como fora do grupo - se ele recebeu msg aqui, é pq tá dentro!
						if (group.botNotInGroup.includes(bot.id)) {
							this.logger.info(
								`[processMessage] O bot '${bot.id}' estava como fora do grupo '${group.name}', mas recebeu mensagem - atualizando`
							);
							group.botNotInGroup = group.botNotInGroup.filter((b) => b !== bot.id);
							await this.database.saveGroup(group);
						}
					}

					// Como o bot recebeu mensagem do grupo, ele está nele. Remove do skip list.
					if (bot.removeSkipGroup) {
						await bot.removeSkipGroup(message.group);
					}
				}

				// Verifica apelido do usuário e atualiza o nome se necessário
				if (group.nicks && Array.isArray(group.nicks)) {
					const nickData = group.nicks.find((nick) => nick.numero === message.author);
					if (nickData && nickData.apelido) {
						try {
							// Atualiza também o nome no objeto message para uso em comandos
							// ATENÇÃO: TRIPA DE CÓDIGO ADIANTE
							message.name =
								message.pushname =
								message.pushName =
								message.authorName =
								message.origin.name =
								message.origin.pushname =
								message.origin.pushName =
								message.origin.authorName =
									nickData.apelido;
						} catch (error) {
							this.logger.error("Erro ao aplicar apelido:", error);
						}
					}
				}

				// Ajuda com recuperação de grupo
				const botNameRecovery = (bot.nomeExibir || "ravena").toLowerCase();
				if (
					!this.isDossieGroup(bot, message.group) &&
					textContent &&
					typeof textContent === "string" &&
					textContent.trim().toLowerCase() === `ravena, ajude a recuperar meu grupo!`
				) {
					try {
						const chat = await message.origin.getChat();
						const isAdmin = await this.adminUtils.isAdmin(message.author, group, chat, bot);

						if (isAdmin) {
							const wasPaused = group.paused;
							const oldPrefix = group.prefix;

							group.paused = false;
							group.prefix = "!";
							await this.database.saveGroup(group);

							let responseText = "🛡️ *Recuperação de Grupo Ativada!*\n\n";

							if (wasPaused) {
								responseText += "⏸️ O grupo estava pausado e foi *despausado* com sucesso.\n";
							} else {
								responseText += "▶️ O status do grupo já estava ativo (não estava pausado).\n";
							}

							if (oldPrefix !== "!") {
								responseText += `🔄 O prefixo do grupo foi trocado de "${oldPrefix}" para "!"\n`;
							} else {
								responseText += '🔑 O prefixo do grupo já era "!"\n';
							}

							responseText += `\n🏷️ *Nome de cadastro do grupo:* ${group.name}\n`;
							responseText += `\n💡 *Dica:* Para gerenciar o grupo ou ver suas configurações de forma fácil na interface web, você pode utilizar:\n`;
							responseText += `• \`!g-manage ${group.name}\` (em seu chat privado com o bot)\n`;
							responseText += `• \`!g-painel\` (para acessar o painel web)`;

							const returnMsg = new ReturnMessage({
								chatId: message.group ?? message.author,
								content: responseText
							});

							await bot.sendReturnMessages(returnMsg, group);

							const grupoLogs = bot.grupoLogs || process.env.GRUPO_LOGS;
							if (grupoLogs) {
								const logMsg = `🛡️ *Recuperação de Grupo Solicitada*\n- 👤 *Usuário:* ${message.name || "Desconhecido"} (${message.author})\n- 👥 *Grupo:* ${group.titulo || group.name} (${group.id})\n- 🤖 *Bot:* ${bot.id}`;
								bot
									.sendMessage(grupoLogs, logMsg)
									.catch((err) =>
										this.logger.error("Erro ao notificar grupo de logs sobre recuperação:", err)
									);
							}

							return;
						}
					} catch (error) {
						this.logger.error("Erro na ajuda de recuperação de grupo:", error);
					}
				}

				// Verifica se o grupo está pausado
				if (group.paused) {
					// Verifica se é o comando g-pausar antes de ignorar completamente
					const prefixes = this.getCommandPrefixes(bot, group);
					const isPauseCommand =
						textContent &&
						prefixes.some((p) => {
							if (p === "") return textContent.trimStart().startsWith("g-pausar");
							return (
								textContent.startsWith(p) &&
								textContent.substring(p.length).trimStart().startsWith("g-pausar")
							);
						});

					// Só continua o processamento se for o comando g-pausar
					if (!isPauseCommand) {
						this.logger.debug(
							`[processMessage] Mensagem de ${message.author} ignorada: grupo ${message.group} está pausado.`
						);
						telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "group_paused" });
						return;
					}
				}

				// Processa mensagem para ranking
				try {
					await this.rankingMessages.processMessage(message);
				} catch (error) {
					this.logger.error("Erro ao processar mensagem para ranking:", error);
				}

				// Processa rotinas de AFK (remoção automática ao falar e resposta a menções)
				try {
					await AFKCommands.checkReturnFromAFK(bot, message, group);
					await AFKCommands.detectAFKMentions(bot, message, group);
				} catch (error) {
					this.logger.error("Erro ao processar verificações de AFK:", error);
				}

				// Verifica se o usuário está ignorado
				if (group && group.ignoredNumbers && Array.isArray(group.ignoredNumbers)) {
					// Check if any part of the author's number matches an ignored number
					const isIgnored = group.ignoredNumbers.some(
						(number) => message.author.includes(number) && number.length >= 8
					);

					if (isIgnored) {
						this.logger.debug(`Ignorando mensagem de ${message.author} (ignorado no grupo)`);
						return; // Skip processing this message
					}
				}

				// Monitoramento de palavras e regexes do grupo
				try {
					GroupMonitoringService.getInstance()
						.processMessage(bot, message, group)
						.catch((mErr) => {
							this.logger.error("Erro no processamento de monitoramento:", mErr);
						});
				} catch (mErr) {
					this.logger.error("Erro ao chamar serviço de monitoramento:", mErr);
				}

				// Aplica filtros
				if (group && (await RoletaRussaCommands.isUserSilenced(group.id, message.author))) {
					this.logger.info(
						`Mensagem de jogador morto na roleta removida no grupo ${group.id}: ${message.author}`
					);
					message.origin.delete(true).catch((error) => {
						this.logger.error("Erro ao deletar mensagem de jogador morto na roleta:", error);
					});
					return;
				}

				if (await this.applyFilters(bot, message, group)) {
					return; // Mensagem foi filtrada
				}

				// Se NUDENET_DETECT_ALL estiver ativo e a mídia não foi verificada pelo filtro do grupo (ex: grupo sem filtro nsfw ativo)
				if (this.isNudenetDetectAll() && !group?.filters?.nsfw) {
					this.checkNSFW(bot, message, group, true).catch((err) => {
						this.logger.error("Erro em background checkNSFW (detectAll grupo):", err);
					});
				}
			} else {
				// Armazena mensagem para histórico de conversação no pv
				SummaryCommands.storeMessage(message, message.group, bot);

				// Se NUDENET_DETECT_ALL estiver ativo, verifica mídias no PV em background (sem bloquear autoSticker/comandos)
				if (this.isNudenetDetectAll()) {
					this.checkNSFW(bot, message, null, true).catch((err) => {
						this.logger.error("Erro em background checkNSFW (detectAll PV):", err);
					});
				}
			}

			// Intercepta mensagens no PV se o SuperAdmin estiver em uma sessão ativa de report
			if (!message.group && this.reportAnalyzerService.hasActiveSession(bot.id, message)) {
				const isReportCmd = this.reportAnalyzerService.isReportCommand(textContent, bot.prefix);
				if (!isReportCmd) {
					await this.reportAnalyzerService.recordMessage(bot, message);
					return;
				}
			}

			// Ignora todos os comandos se a mensagem for do grupo de dossiês
			if (message.group && this.isDossieGroup(bot, message.group)) {
				this.logger.debug(
					`[${bot.id}] Mensagem recebida no grupo de dossiês (${message.group}). Comandos ignorados.`
				);
				return;
			}

			// Intercepta enquetes recebidas para votação automática (se habilitada)
			if (message.type === "poll_creation" || message.isPoll || message.poll) {
				PollVoteService.handleIncomingPoll(bot, message, group).catch((err) => {
					this.logger.error("[EventHandler] Erro ao processar voto automático na enquete:", err);
				});
			}

			// Se não houver conteúdo de texto, não pode ser um comando ou menção
			if (!textContent) {
				return this.processNonCommandMessage(bot, message, group, textContent);
			}

			// Verifica menções ao bot
			const isMentionHandled = await bot.mentionHandler.processMention(
				bot,
				message,
				group,
				textContent
			);
			if (isMentionHandled) return;

			// Obtém prefixos aceitos (no Telegram, suporta tanto '/' quanto '!')
			const prefixes = this.getCommandPrefixes(bot, group);
			let matchedPrefix = null;
			let isCommand = false;

			if (prefixes.includes("")) {
				isCommand = true;
				matchedPrefix = "";
			} else {
				for (const p of prefixes) {
					if (textContent.startsWith(p)) {
						isCommand = true;
						matchedPrefix = p;
						break;
					}
				}
			}

			if (isCommand) {
				// Se o prefixo for vazio, usa o texto completo como comando
				// Se não, remove o prefixo correspondente do início
				let commandText = matchedPrefix ? textContent.substring(matchedPrefix.length) : textContent;

				// Remove espaços extras após o prefixo (ex: "! ping" -> "ping")
				commandText = commandText.trimStart();

				// IMPORTANTE: Verificação especial para comandos de gerenciamento mesmo com prefixo vazio
				if (commandText.startsWith("g-")) {
					this.logger.debug(`Comando de gerenciamento detectado: ${commandText}`);

					// Processa comando sem aguardar para evitar bloqueio
					await this.commandHandler
						.handleCommand(bot, message, commandText, group)
						.catch((error) => {
							this.logger.error("Erro em handleCommand:", error);
						});

					return; // Evita processamento adicional
				}

				// Processa comando normal
				if (!ignorePV || message.group || this.isWhitelistedPvCommand(commandText)) {
					telemetry.setAttrs({ "ravena.message.is_command": true });
					await this.commandHandler
						.handleCommand(bot, message, commandText, group)
						.catch((error) => {
							this.logger.error("Erro em handleCommand:", error);
						});
				}
			} else {
				// Processa mensagem não-comando
				// Aqui também vai cair quando o grupo tiver a opção customIgnoresPrefix, que os comandos personalizados não precisam de prefixo
				telemetry.addPending(
					message,
					this.processNonCommandMessage(bot, message, group, textContent).catch((error) => {
						this.logger.error("Erro em processNonCommandMessage:", error);
					})
				);
			}
		} catch (error) {
			this.logger.error("Erro ao processar mensagem:", error);
		}
	}

	/**
	 * Processa mensagens que não são comandos
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {Group} group - O objeto do grupo (se em grupo)
	 * @param {string} textContent - O texto da mensagem (opcional, já limpo)
	 */
	async processNonCommandMessage(bot, message, group, textContent = null) {
		// Palpite livre de Bandeira: só reage ✅ se acertar; sem jogo ativo ou
		// texto que não é o país, não faz nada e o fluxo segue normal.
		try {
			BandeiraGame.checkPlainGuess(bot, message, textContent ?? message.content);
		} catch (error) {
			this.logger.debug("[processNonCommandMessage] checkPlainGuess falhou:", error);
		}

		// Verifica se é uma mensagem de voz para processamento automático de STT
		const processed = await SpeechCommands.processAutoSTT(bot, message, group, {
			returnResult: true
		});
		if (processed) {
			message.content = `Audio[${processed}]`;
			message.caption = `Audio[${processed}]`;

			// Armazena também áudios no histórico!
			SummaryCommands.storeMessage(message, message.author, bot);

			if (bot.comandosAudioPV && bot.pvAI && processed.length > 0) {
				// Desabilitado por enquanto
				this.logger.debug(
					`[processNonCommandMessage] Recebido áudio no PV e transcrito, chamando LLM com '${processed}'`
				);
				// Usa texto extraído do áudio como entrada pro LLM
				const msgsLLM = await aiCommand(bot, message, [], group);
				bot.sendReturnMessages(msgsLLM);
			}
			return;
		}

		const ignorePV = bot.ignorePV && bot.notInWhitelist(message.author) && message.group === null;

		// Auto-download de links de mídias sociais no PV
		if (!group && !ignorePV && message.type === "text" && bot.autoDownloadPV) {
			const url = extractURLFromString(message.content);
			if (url) {
				const platform = detectPlatform(url);
				const supportedPlatforms = ["YouTube", "Instagram", "Facebook", "TikTok", "Twitter"];
				if (supportedPlatforms.includes(platform)) {
					this.logger.info(
						`[processNonCommandMessage] Auto-download PV detectado: ${platform} - ${url}`
					);
					downloadHandler(bot, message, [url], group);
					return;
				}
			}
		}

		if (!group && !ignorePV) {
			const stickerProcessed = await Stickers.processAutoSticker(bot, message, group);
			if (stickerProcessed) return;
		}

		// Trigger para jogos
		// if (group && message.type === "location") {
		// 	const respGeo = await GeoGuesser.processLocationMessage(bot, message);
		// 	if (respGeo) {
		// 		bot.sendReturnMessages(respGeo, group);
		// 	}
		// }

		if (!group && !ignorePV && message.type === "text" && bot.pvAI) {
			const userId = `${bot.id}_${message.author || message.from}`;
			if (!this.pvDebounce[userId]) {
				this.pvDebounce[userId] = {
					messages: [],
					timer: null,
					lastMessage: null
				};
			}

			const debounce = this.pvDebounce[userId];
			if (debounce.timer) {
				clearTimeout(debounce.timer);
				debounce.timer = null;
			}

			debounce.messages.push(message.content);
			debounce.lastMessage = message;

			this.logger.debug(
				`[processNonCommandMessage] PV sem comando, acumulando mensagem (${debounce.messages.length}) de ${userId}. Aguardando ${this.PV_AI_DEBOUNCE_MS / 1000}s...`
			);

			debounce.timer = setTimeout(async () => {
				try {
					const combinedContent = debounce.messages.join("\n");
					const msgToProcess = debounce.lastMessage;

					// Atualiza o conteúdo da última mensagem para processar no LLM
					msgToProcess.content = combinedContent;
					msgToProcess.caption = combinedContent;

					this.logger.debug(
						`[processNonCommandMessage] Debounce finalizado para ${userId}, chamando LLM com ${debounce.messages.length} mensagens combinadas.`
					);

					// Limpa o cache antes de chamar para evitar processar duplicado se novas msgs chegarem durante o processamento (opcional, mas seguro)
					delete this.pvDebounce[userId];

					const msgsLLM = await aiCommand(bot, msgToProcess, [], group);
					bot.sendReturnMessages(msgsLLM, group);
				} catch (error) {
					this.logger.error(`Erro ao processar debounce do LLM para ${userId}:`, error);
					delete this.pvDebounce[userId];
				}
			}, this.PV_AI_DEBOUNCE_MS);
		}

		if (group) {
			// SillyInteractionHandler entry point
			const sillyHandled = await SillyInteractionHandler.handle(bot, message, group);
			if (sillyHandled) return;

			try {
				// Se o grupo escolheu a opção 'customIgnoresPrefix', pode ser que um comando personalizado esteja sendo executado
				// Gera um comando e manda pro handleCommand, mas com a flag de ser apenas custom
				if (!textContent) {
					textContent = message.type === "text" ? message.content : message.caption;
				}

				if (group.customIgnoresPrefix) {
					this.commandHandler.processCustomIgnoresPrefix(textContent, bot, message, group);
				}

				if (textContent) {
					// Manipula comandos personalizados acionados automaticamente (aqueles que não requerem prefixo)
					this.commandHandler.checkAutoTriggeredCommands(bot, message, textContent, group);
				}
			} catch (error) {
				this.logger.error("Erro ao verificar comandos acionados automaticamente:", error);
			}
		}
	}

	/**
	 * Aplica filtros de mensagem
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<boolean>} - True se a mensagem foi filtrada (deve ser ignorada)
	 */
	async applyFilters(bot, message, group) {
		if (!group || !group.filters) return false;

		const textContent = (message.type === "text" ? message.content : message.caption) ?? "";

		if (textContent?.includes("g-filtro")) {
			return false; // Não filtrar comandos de filtro
		}

		const filters = group.filters;

		// Se o grupo permitir que administradores ignorem os filtros
		if (filters.allowAdmins || filters.permitirAdm) {
			const chatRaw = message.origin?.getChat
				? await message.origin.getChat().catch(() => null)
				: null;
			const chat = chatRaw?.participants?.length ? chatRaw : null;
			let isSenderAdmin = await this.adminUtils.isAdmin(message.author, group, chat, bot);
			if (!isSenderAdmin && message.authorAlt) {
				isSenderAdmin = await this.adminUtils.isAdmin(message.authorAlt, group, chat, bot);
			}
			if (isSenderAdmin) {
				this.logger.debug(
					`[applyFilters] Mensagem de ${message.author} ignorada pelos filtros pois o autor é admin no grupo ${group.id}.`
				);
				return false;
			}
		}

		// Verifica filtro de palavras
		if (filters.words && Array.isArray(filters.words) && filters.words.length > 0) {
			if (textContent) {
				const lowerText = textContent.toLowerCase();
				for (const word of filters.words) {
					if (lowerText.includes(word.toLowerCase())) {
						telemetry.setAttrs({
							"app.outcome": "rejected",
							"app.reject.reason": "filtered_words"
						});
						this.logger.info(
							`Mensagem filtrada no grupo ${group.id} - contém palavra proibida: ${word}`
						);

						// Deleta a mensagem se possível - não bloqueia
						message.origin.delete(true).catch((error) => {
							this.logger.error("Erro ao deletar mensagem filtrada:", error);
						});

						return true;
					}
				}
			}
		}

		// Verifica filtro de regex
		const regexList = Array.isArray(filters.regexes)
			? filters.regexes
			: Array.isArray(filters.regex)
				? filters.regex
				: [];
		if (regexList.length > 0 && textContent) {
			for (const pattern of regexList) {
				try {
					const regex = buildRegex(pattern);
					if (regex && regex.test(textContent)) {
						telemetry.setAttrs({
							"app.outcome": "rejected",
							"app.reject.reason": "filtered_regex"
						});
						this.logger.info(
							`Mensagem filtrada no grupo ${group.id} - corresponde ao regex proibido: ${pattern}`
						);

						// Deleta a mensagem se possível - não bloqueia
						message.origin.delete(true).catch((error) => {
							this.logger.error("Erro ao deletar mensagem filtrada por regex:", error);
						});

						return true;
					}
				} catch (regexErr) {
					this.logger.error(`Erro ao aplicar regex "${pattern}" no grupo ${group.id}:`, regexErr);
				}
			}
		}

		// Verifica filtro de links
		if (filters.links && textContent) {
			const foundLinks = textContent.match(/(?:https?:\/\/|www\.)[^\s]+/gi);
			if (foundLinks && foundLinks.length > 0) {
				const allowedLinks = Array.isArray(filters.allowedLinks) ? filters.allowedLinks : [];
				// Se todos os links encontrados estiverem na lista de permitidos, a mensagem é autorizada
				const hasForbiddenLink = foundLinks.some((link) => !this.isLinkAllowed(link, allowedLinks));

				if (hasForbiddenLink) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "filtered_links" });
					this.logger.info(`Mensagem filtrada no grupo ${group.id} - contém link não permitido`);

					// Deleta a mensagem se possível - não bloqueia
					message.origin.delete(true).catch((error) => {
						this.logger.error("Erro ao deletar mensagem filtrada:", error);
					});

					return true;
				}
			}
		}

		// Verifica filtro de pessoas
		if (filters.people && Array.isArray(filters.people) && filters.people.length > 0) {
			//this.logger.debug(`[filters][person] Filtrar? ${message.author}|${message.authorAlt} vs ${filters.people.join(", ")}`);

			const numerosTestar = [message.author, message.authorAlt];

			if (typeof bot.getLidFromPn === "function" && typeof bot.getPnFromLid === "function") {
				numerosTestar.push(bot.getLidFromPn(message.author));
				numerosTestar.push(bot.getLidFromPn(message.authorAlt));
				numerosTestar.push(bot.getPnFromLid(message.author));
				numerosTestar.push(bot.getPnFromLid(message.authorAlt));
			}

			const extrairFinalNumerico = (str) => {
				if (!str) return null;
				const apenasNumeros = String(str).split(/[@:]/)[0].replace(/\D/g, "");
				return apenasNumeros.slice(-10);
			};

			// Criamos um conjunto (Set) com os finais dos números para testar (mais rápido para busca)
			const finaisParaTestar = new Set(
				numerosTestar.map(extrairFinalNumerico).filter((n) => n && n.length >= 10) // Garante que tem pelo menos 10 dígitos
			);

			// Verifica se algum elemento do filters.people (também limpo) coincide
			const match = filters.people.some((person) => {
				const finalPerson = extrairFinalNumerico(person);
				return finalPerson && finaisParaTestar.has(finalPerson);
			});

			if (match) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "filtered_person" });
				this.logger.info(
					`Mensagem filtrada no grupo ${group.id} - de usuário banido: ${message.author}`
				);

				// Deleta a mensagem se possível - não bloqueia
				message.origin.delete(true).catch((error) => {
					this.logger.error("Erro ao deletar mensagem filtrada:", error);
				});

				return true;
			}
		}

		// Verifica filtro NSFW para imagens, vídeos, gifs e stickers
		if (
			filters.nsfw &&
			(message.type === "image" ||
				message.type === "sticker" ||
				message.type === "video" ||
				message.type === "video_note" ||
				message.type === "gif" ||
				message.content?.mimetype === "image/gif")
		) {
			// Se for mensagem de sticker, ignora o check NSFW inicial e processa/envia o sticker imediatamente.
			// Agenda verificação assíncrona pós-envio: se for NSFW, apaga a mensagem original e também o sticker enviado.
			if (this.isStickerMessage(message, group, bot)) {
				this.logger.info(
					`[${group.name || group.id}] Mensagem de sticker detectada em grupo com filtro NSFW. Ignorando checagem inicial e agendando verificação pós-envio...`
				);
				this.schedulePostStickerNSFWCheck(bot, message, group);
				return false;
			}

			const isDetectAll = this.isNudenetDetectAll();
			if (await this.checkNSFW(bot, message, group, isDetectAll)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "filtered_nsfw" });
				return true;
			}
		}

		return false;
	}

	/**
	 * Extrai e normaliza informações de um link para verificação contra filtros permitidos
	 * @param {string} urlStr
	 * @returns {{ hostname: string, pathname: string, full: string }}
	 */
	parseUrlInfo(urlStr) {
		const clean = (urlStr || "").replace(/[.,;!?)]+$/, "");
		try {
			const formatted = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(clean) ? clean : `http://${clean}`;
			const parsed = new URL(formatted);
			const hostname = parsed.hostname.toLowerCase();
			const pathname = parsed.pathname.toLowerCase();
			return {
				hostname,
				pathname,
				full: `${hostname}${pathname}`
			};
		} catch {
			const fallbackHost = clean
				.replace(/^https?:\/\//i, "")
				.split(/[/?#]/)[0]
				.toLowerCase();
			return {
				hostname: fallbackHost,
				pathname: "",
				full: fallbackHost
			};
		}
	}

	/**
	 * Verifica se uma URL é permitida de acordo com a lista de links/padrões permitidos
	 * @param {string} urlStr - URL encontrada na mensagem
	 * @param {Array<string>} allowedList - Lista de domínios ou padrões permitidos
	 * @returns {boolean} - True se for permitida
	 */
	isLinkAllowed(urlStr, allowedList) {
		if (!Array.isArray(allowedList) || allowedList.length === 0) {
			return false;
		}

		const urlInfo = this.parseUrlInfo(urlStr);
		if (!urlInfo.hostname) return false;

		return allowedList.some((rawPattern) => {
			if (!rawPattern || typeof rawPattern !== "string") return false;
			const pattern = rawPattern.trim().toLowerCase();
			if (!pattern) return false;

			// Suporte a wildcard (*)
			if (pattern.includes("*")) {
				const target = pattern.includes("/") ? urlInfo.full : urlInfo.hostname;
				const regexStr =
					"^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
				try {
					return new RegExp(regexStr, "i").test(target);
				} catch {
					return false;
				}
			}

			// Se o padrão especifica um caminho (ex: domain.com/path)
			if (pattern.includes("/")) {
				return (
					urlInfo.full === pattern ||
					urlInfo.full.startsWith(pattern.endsWith("/") ? pattern : `${pattern}/`)
				);
			}

			// Correspondência exata ou subdomínio (ex: 'terra.com.br' casa com 'terra.com.br' e 'sub.terra.com.br')
			return urlInfo.hostname === pattern || urlInfo.hostname.endsWith(`.${pattern}`);
		});
	}

	/**
	 * Verifica se a detecção de NSFW em todas as mídias está ativada via provedor NudeNet
	 * @returns {boolean}
	 */
	isNudenetDetectAll() {
		return this.nsfwPredict.isDetectAll();
	}

	/**
	 * Realiza verificação NSFW em imagem, vídeo ou GIF recebido
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem recebida
	 * @param {Group|null} group - Grupo (se houver)
	 * @param {boolean} [isDetectAll=false] - Se foi disparado via NUDENET_DETECT_ALL
	 * @returns {Promise<boolean>} - True se a mensagem foi filtrada (deletada)
	 */
	async checkNSFW(bot, message, group, isDetectAll = false) {
		const isGroupFilter = Boolean(group?.filters?.nsfw);

		// Stickers só são verificados se o filtro do grupo estiver ativo (NUDENET_DETECT_ALL não verifica stickers)
		if (message.type === "sticker" && !isGroupFilter) {
			return false;
		}

		const isGif =
			message.type === "gif" ||
			message.content?.mimetype === "image/gif" ||
			message.content?._mediaDetails?.gifPlayback === true;
		const isVideo = message.type === "video" || message.type === "video_note";
		const isImage = message.type === "image";
		const isSticker = message.type === "sticker";

		if (!isImage && !isVideo && !isGif && !isSticker) {
			return false;
		}

		if (!this.nsfwPredict.isAvailable()) {
			return false;
		}

		return telemetry.withSpan(
			"nsfw detect",
			{
				attributes: {
					"ravena.chat.id": telemetry.chatIdAttr(group?.id || message.group),
					"ravena.user.id": telemetry.userIdAttr(message.author),
					"ravena.nsfw.media_type": message.type,
					"ravena.nsfw.is_group_filter": isGroupFilter,
					"ravena.nsfw.detect_all": Boolean(isDetectAll)
				}
			},
			async (span) => {
				try {
					const tempDir = path.join(__dirname, "../temp");
					try {
						await fs.access(tempDir);
					} catch (error) {
						await fs.mkdir(tempDir, { recursive: true });
					}

					// Obtém dados da mídia (suporta tanto base64 quanto data)
					let mediaData = message.content?.data || message.content?.base64;

					// Se não tiver dados (comum em vídeos e mensagens WhatsGo), tenta baixar
					if (!mediaData && typeof message.downloadMedia === "function") {
						try {
							const media = await message.downloadMedia();
							mediaData = media?.data || media?.base64;
						} catch (dlErr) {
							this.logger.error("Erro ao baixar mídia para verificação NSFW:", dlErr);
						}
					}

					if (!mediaData) {
						const groupTag = group?.name ? `[${group.name}] ` : "";
						this.logger.warn(
							`${groupTag}Não foi possível obter dados da mídia para verificação NSFW, ignorando.`
						);
						span.setAttributes({
							"ravena.nsfw.skipped": true,
							"ravena.nsfw.skip_reason": "no_media_data"
						});
						return false;
					}

					// Stickers não devem ser marcados como detectAll
					const isDetectAllForMedia = isDetectAll && !isSticker;
					const isStickerCmd = this.isStickerMessage(message, group, bot);

					const nsfwContext = {
						groupName: group?.name || group?.id || (message.group ? message.group : "PV"),
						groupTitle: group?.titulo || null,
						bot,
						botId: bot?.id || bot?.nome,
						author: message.author || message.authorAlt || "desconhecido",
						authorName:
							message.name ||
							message.pushName ||
							message.authorName ||
							message.author ||
							"desconhecido",
						threshold: group?.filters?.nsfwThreshold,
						group,
						detectAll: isDetectAllForMedia,
						isDetectAll: isDetectAllForMedia,
						isSticker: isSticker || isStickerCmd,
						type: message.type
					};

					let result = { isNSFW: false, reason: "" };

					if (isVideo || isGif) {
						const isGifMime = isGif && message.content?.mimetype === "image/gif";
						const fileExt = isGifMime ? "gif" : "mp4";
						const tempFilePath = path.join(
							tempDir,
							`nsfw-check-${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`
						);

						const mediaBuffer = Buffer.from(mediaData, "base64");
						await fs.writeFile(tempFilePath, mediaBuffer);

						try {
							result = await this.nsfwPredict.detectNSFWVideo(tempFilePath, nsfwContext);
						} finally {
							fs.unlink(tempFilePath).catch((error) => {
								this.logger.error(`Erro ao excluir arquivo temporário ${tempFilePath}:`, error);
							});
						}
					} else {
						// Imagem ou Sticker
						result = await this.nsfwPredict.detectNSFW(mediaData, nsfwContext);
					}

					span.setAttributes({
						"ravena.nsfw.is_nsfw": Boolean(result?.isNSFW),
						"ravena.nsfw.reason": result?.reason ? String(result.reason).slice(0, 100) : undefined,
						"ravena.nsfw.category": result?.category || undefined
					});

					if (result.isNSFW) {
						if (isGroupFilter) {
							span.setAttributes({
								"app.outcome": "rejected",
								"app.reject.reason": "filtered_nsfw"
							});
							this.logger.info(
								`[${nsfwContext.groupName}] Mensagem NSFW filtrada - motivo: ${result.reason} [enviado por ${nsfwContext.authorName}/${nsfwContext.author}]`
							);

							// Deleta a mensagem se o filtro do grupo estiver ativo
							message.origin.delete(true).catch((error) => {
								this.logger.error("Erro ao deletar mensagem NSFW:", error);
							});

							return true;
						} else {
							this.logger.info(
								`[${nsfwContext.groupName}] Mensagem NSFW detectada (detectAll) - motivo: ${result.reason} [enviado por ${nsfwContext.authorName}/${nsfwContext.author}]`
							);
							return false;
						}
					}
				} catch (nsfwError) {
					this.logger.error("Erro ao verificar conteúdo NSFW:", nsfwError);
					telemetry.recordError(span, nsfwError);
				}

				return false;
			}
		);
	}

	/**
	 * Registra um sticker enviado pelo bot associado ao ID da mensagem original
	 * @param {string} originalMsgId - ID da mensagem original
	 * @param {Object} stickerInfo - { chatId, id }
	 */
	registerSentSticker(originalMsgId, stickerInfo) {
		if (!originalMsgId || !stickerInfo) return;
		const idsToRegister = [String(originalMsgId)];
		if (typeof originalMsgId === "string" && originalMsgId.includes("_")) {
			const parts = originalMsgId.split("_");
			idsToRegister.push(parts[parts.length - 1]);
		}

		for (const id of idsToRegister) {
			if (!this.sentStickersByOriginalMsg.has(id)) {
				this.sentStickersByOriginalMsg.set(id, []);
			}
			this.sentStickersByOriginalMsg.get(id).push(stickerInfo);
		}

		// Expira após 15 minutos para evitar acúmulo de memória
		setTimeout(
			() => {
				for (const id of idsToRegister) {
					this.sentStickersByOriginalMsg.delete(id);
				}
			},
			15 * 60 * 1000
		);
	}

	/**
	 * Obtém a lista de stickers enviados associados a uma mensagem original
	 * @param {string} originalMsgId - ID da mensagem original
	 * @returns {Array<Object>}
	 */
	getSentStickersForMessage(originalMsgId) {
		if (!originalMsgId) return [];
		const strId = String(originalMsgId);
		let list = this.sentStickersByOriginalMsg.get(strId);
		if (!list && strId.includes("_")) {
			const parts = strId.split("_");
			list = this.sentStickersByOriginalMsg.get(parts[parts.length - 1]);
		}
		return list || [];
	}

	/**
	 * Limpa o registro de stickers enviados para uma mensagem
	 * @param {string} originalMsgId
	 */
	clearSentStickersForMessage(originalMsgId) {
		if (!originalMsgId) return;
		const strId = String(originalMsgId);
		this.sentStickersByOriginalMsg.delete(strId);
		if (strId.includes("_")) {
			const parts = strId.split("_");
			this.sentStickersByOriginalMsg.delete(parts[parts.length - 1]);
		}
	}

	/**
	 * Verifica se uma mensagem é um comando de criação de sticker
	 * @param {Object} message - Objeto da mensagem
	 * @param {Object} group - Objeto do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @returns {boolean}
	 */
	isStickerMessage(message, group, bot) {
		const textContent = (message.type === "text" ? message.content : message.caption) ?? "";
		if (!textContent || typeof textContent !== "string") return false;

		const prefixes = this.getCommandPrefixes(bot, group).filter(Boolean);

		const stickerCommands = new Set([
			"s",
			"fig",
			"sticker",
			"figurinha",
			"sq",
			"stickerq",
			"sqc",
			"stickerqc",
			"sqb",
			"stickerqb",
			"sqe",
			"stickerqe",
			"sqi",
			"stickerqi",
			"sbg",
			"stickerbg"
		]);

		const trimmed = textContent.trim();
		for (const p of prefixes) {
			if (trimmed.startsWith(p)) {
				const afterPrefix = trimmed.substring(p.length).trim();
				const cmd = afterPrefix.split(/\s+/)[0].toLowerCase();
				if (stickerCommands.has(cmd)) {
					return true;
				}
			}
		}

		return false;
	}

	/**
	 * Executa verificação NSFW assíncrona pós-envio para comandos de sticker em grupos com filtro.
	 * Se for detectado conteúdo NSFW, apaga a mensagem original do usuário e também o sticker enviado pelo bot.
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Mensagem original do usuário
	 * @param {Object} group - Grupo onde o comando foi enviado
	 */
	schedulePostStickerNSFWCheck(bot, message, group) {
		const originalMsgId =
			message.origin?.id?._serialized || message.origin?.id?.id || message.id || message.key?.id;
		const chatId = group?.id || message.group;

		(async () => {
			try {
				const isDetectAll = this.isNudenetDetectAll();
				// Executa a checagem NSFW
				const isNSFW = await this.checkNSFW(bot, message, group, isDetectAll);

				if (isNSFW) {
					this.logger.warn(
						`[NSFW-Sticker-Purge] Conteúdo NSFW detectado no comando de sticker em [${group?.name || chatId}]. Deletando mensagem original e sticker enviado...`
					);

					// 1. Deleta a mensagem original do usuário (se ainda não deletada pelo checkNSFW)
					try {
						await message.origin.delete(true);
						this.logger.info(`[NSFW-Sticker-Purge] Mensagem original ${originalMsgId} deletada.`);
					} catch (delOrigErr) {
						this.logger.error("Erro ao deletar mensagem original NSFW:", delOrigErr);
					}

					// 2. Aguarda até 15 segundos caso o sticker ainda esteja sendo gerado/enviado
					const maxWaitMs = 15000;
					const pollIntervalMs = 500;
					const start = Date.now();
					let stickersPurged = false;

					while (Date.now() - start < maxWaitMs) {
						const sentStickers = this.getSentStickersForMessage(originalMsgId);
						if (sentStickers && sentStickers.length > 0) {
							for (const stickerInfo of sentStickers) {
								const stickerMsgId = stickerInfo.id;
								this.logger.warn(
									`[NSFW-Sticker-Purge] Deletando sticker enviado ${stickerMsgId} em ${chatId}...`
								);
								try {
									if (typeof bot.deleteMessageByKey === "function") {
										await bot.deleteMessageByKey({
											remoteJid: chatId,
											id: stickerMsgId,
											fromMe: true
										});
										this.logger.info(
											`[NSFW-Sticker-Purge] ✓ Sticker enviado ${stickerMsgId} deletado com sucesso!`
										);
									}
								} catch (delStickerErr) {
									this.logger.error("Erro ao deletar sticker enviado:", delStickerErr);
								}
							}
							this.clearSentStickersForMessage(originalMsgId);
							stickersPurged = true;
							break;
						}
						await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
					}

					if (!stickersPurged) {
						this.logger.debug(
							`[NSFW-Sticker-Purge] Nenhum sticker registrado para ${originalMsgId} após timeout de espera.`
						);
					}
				}
			} catch (err) {
				this.logger.error("Erro na checagem assíncrona de NSFW para sticker:", err);
			}
		})();
	}

	/**
	 * Retorna delay aleatório (em ms) entre 10 e 45 segundos para saudações e despedidas.
	 * Se bot estiver em testMode (sem flag enableGreetingDelay), retorna 0 para não travar suítes de teste.
	 * @param {WhatsAppBot|null} bot
	 * @returns {number} Delay em milissegundos
	 */
	getGreetingDelay(bot = null) {
		if (bot?.testMode && !bot?.enableGreetingDelay) {
			return 0;
		}
		const min = this.greetingDelayMin ?? 10000;
		const max = this.greetingDelayMax ?? 45000;
		return Math.floor(Math.random() * (max - min + 1)) + min;
	}

	/**
	 * Aguarda o tempo restante para atingir o targetDelay desde o eventStartTime.
	 * @param {number} eventStartTime - Timestamp Date.now() de quando o evento foi disparado
	 * @param {number} targetDelay - Tempo total desejado em ms
	 * @param {WhatsAppBot|null} bot - Instância do bot
	 * @returns {Promise<void>}
	 */
	async waitRemainingGreetingDelay(eventStartTime, targetDelay, bot = null) {
		if (targetDelay <= 0) return;
		if (bot?.testMode && !bot?.enableGreetingDelay) return;

		const elapsed = Date.now() - (eventStartTime || Date.now());
		const remaining = Math.max(0, targetDelay - elapsed);
		if (remaining > 0) {
			await new Promise((resolve) => setTimeout(resolve, remaining));
		}
	}

	/**
	 * Manipula evento de entrada no grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} data - Dados do evento
	 *
	 */
	onGroupJoin(bot, data) {
		if (data) data._eventTimestamp = data._eventTimestamp || Date.now();
		// Processa entrada sem aguardar para evitar bloquear a thread de eventos
		this.processGroupJoin(bot, data).catch((error) => {
			this.logger.error("Erro em processGroupJoin:", error);
		});
	}

	/**
	 * Manipula evento de saída no grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} data - Dados do evento
	 *
	 */
	onGroupLeave(bot, data) {
		if (data) data._eventTimestamp = data._eventTimestamp || Date.now();
		// Processa entrada sem aguardar para evitar bloquear a thread de eventos
		this.processGroupLeave(bot, data).catch((error) => {
			this.logger.error("Erro em processGroupLeave:", error);
		});
	}

	/**
	 * Processa entrada no grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} data - Dados do evento
	 */
	async processGroupJoin(bot, data) {
		const eventStartTime = data?._eventTimestamp || Date.now();
		const groupId = data.group.id;
		const isBotJoining =
			Boolean(data?.isBotJoining) ||
			Boolean(data?.group?.isBotJoining) ||
			Boolean(
				data?.user?.id &&
				((bot.phoneNumber && data.user.id.startsWith(bot.phoneNumber)) ||
					(bot.id && data.user.id.startsWith(bot.id)) ||
					(bot.myLid && (data.user.id.startsWith(bot.myLid) || data.user.id.includes(bot.myLid))) ||
					(bot.client?.info?.wid?._serialized && data.user.id === bot.client.info.wid._serialized))
			);
		if (bot.markInGroup) {
			await bot.markInGroup(groupId);
		} else if (bot.removeSkipGroup) {
			await bot.removeSkipGroup(groupId);
		}

		if (data.isCommunity || data.group?.isCommunity) {
			this.logger.debug(`[processGroupJoin] IGNORANDO evento de join em comunidade (${groupId}).`);
			return;
		}

		// Motivo da alteração: Grupos configurados como "Apenas administradores enviam mensagens" (isAnnounce / modo avisos)
		// anteriormente tinham todos os eventos de entrada ignorados. Agora, se o grupo possuir mensagem de boas-vindas
		// ou despedida definida, o evento NÃO é ignorado e a mensagem é enviada normalmente.
		const initialGroupCheck = this.groups[groupId] ?? (await this.database.getGroup(groupId));
		const initialHasGreetings =
			initialGroupCheck?.greetings &&
			Object.keys(initialGroupCheck.greetings).some((k) => initialGroupCheck.greetings[k]);
		const initialHasFarewells =
			initialGroupCheck?.farewells &&
			Object.keys(initialGroupCheck.farewells).some((k) => initialGroupCheck.farewells[k]);
		if (
			(data.isAnnounce || data.group?.isAnnounce) &&
			!initialHasGreetings &&
			!initialHasFarewells
		) {
			this.logger.debug(
				`[processGroupJoin] IGNORANDO evento de join em Announce Channel (${groupId}) (sem boas-vindas/despedida configuradas).`
			);
			return;
		}

		//this.logger.info(`[processGroupJoin] `, { data });

		// Verificação de banidos no grupo (bannedUsers - apenas bots privados)
		try {
			const group =
				this.groups[groupId] || (await this.database?.getGroup(groupId).catch(() => null));

			if (
				!isBotJoining &&
				group &&
				Array.isArray(group.bannedUsers) &&
				group.bannedUsers.length > 0 &&
				bot.privado
			) {
				const userId = data.user?.id;
				if (userId) {
					let userPn = userId.split("@")[0].replace(/\D/g, "");
					let userLid = userId.endsWith("@lid") ? userId.split("@")[0] : null;

					try {
						const contact = await bot.client?.getContactById?.(userId);
						if (contact) {
							if (contact.id?._serialized) {
								userPn = contact.id._serialized.split("@")[0].replace(/\D/g, "");
							}
							if (contact.lid) {
								userLid = contact.lid.split("@")[0];
							}
						}
					} catch (contactErr) {
						// Ignora erro ao buscar contato
					}

					const isBanned = group.bannedUsers.some((ban) => {
						if (!ban) return false;
						if (typeof ban === "string") {
							const cleanBan = ban.split("@")[0].replace(/\D/g, "");
							return (
								(cleanBan && cleanBan === userPn) || (userLid && ban.split("@")[0] === userLid)
							);
						}
						const banPhone = ban.phone ? String(ban.phone).split("@")[0].replace(/\D/g, "") : null;
						const banLid = ban.lid ? String(ban.lid).split("@")[0] : null;
						const banId = ban.id ? String(ban.id).split("@")[0].replace(/\D/g, "") : null;
						return (
							(banPhone && banPhone === userPn) ||
							(banLid && userLid && banLid === userLid) ||
							(banId && banId === userPn)
						);
					});

					if (isBanned) {
						this.logger.warn(
							`[processGroupJoin] Usuário banido detectado ao entrar no grupo: ${userId} (Telefone: ${userPn}, LID: ${userLid}) no grupo ${groupId}. Removendo imediatamente.`
						);
						try {
							await bot.removeFromGroup(groupId, [userId]);
						} catch (remErr) {
							this.logger.error(
								`[processGroupJoin] Erro ao remover usuário banido ${userId} do grupo ${groupId}:`,
								remErr
							);
						}

						try {
							const chat = await data.origin?.getChat?.();
							if (chat?.linkedParentJid) {
								await bot.removeFromCommunity(chat.linkedParentJid, [userId]).catch(() => {});
							}
						} catch (chatErr) {
							// Ignora erro de comunidade
						}

						const idParaDesbanir = userPn || userLid || userId.split("@")[0];
						const banNotice = `🚫 @${userPn || userLid || userId.split("@")[0]} está banido deste grupo e foi removido.\nPara desbanir: \`!g-desbanir ${idParaDesbanir}\``;
						try {
							await bot.sendMessage(groupId, banNotice, {
								mentions: [userId]
							});
						} catch (sendErr) {
							this.logger.error(
								`[processGroupJoin] Erro ao enviar aviso de ban no grupo ${groupId}:`,
								sendErr
							);
						}
						return;
					}
				}
			}
		} catch (dbErr) {
			this.logger.error(
				`[processGroupJoin] Erro ao verificar filtros/ban do grupo ${groupId}:`,
				dbErr
			);
		}

		// Carrega o grupo para validações
		let group = this.groups[groupId] || (await this.database?.getGroup(groupId).catch(() => null));
		let chat = null;

		// Verificação de spammers em grupos monitorados (3 steps: instant query, 1s, 5s)
		if (!isBotJoining && data.user && this.isSpamMonitoredGroup(groupId, group)) {
			const steps = [
				{ name: "instant", delay: 0, forceRefresh: false },
				{ name: "1s", delay: 1000, forceRefresh: true },
				{ name: "5s", delay: 4000, forceRefresh: true }
			];

			const userId =
				data.user?.id?._serialized ||
				data.user?.id ||
				(typeof data.user === "string" ? data.user : "");
			const isLid = Boolean(userId && (userId.endsWith("@lid") || userId.includes("@lid")));

			for (let i = 0; i < steps.length; i++) {
				const currentStep = steps[i];
				if (currentStep.delay > 0) {
					await new Promise((resolve) => setTimeout(resolve, currentStep.delay));
				}

				// Busca dados do chat atualizados
				if (currentStep.forceRefresh && bot.getChatDetails) {
					chat = await bot.getChatDetails(groupId, { forceRefresh: true }).catch(() => null);
				}
				if (!chat) {
					chat = await data.origin?.getChat?.().catch(() => null);
				}

				const isSpammer = await this.isSpammerUser(bot, data.user, groupId, chat, group);
				if (isSpammer) {
					const userPhone =
						(await this.resolveSpammerPhone(bot, data.user, chat)) ||
						this.extractPhoneNumber(data.user) ||
						(isLid ? null : this.extractPhoneNumber(userId));
					const userLid = isLid ? userId : null;
					const userName =
						this.extractUserName(data.user) ||
						(chat
							? this.extractUserName(
									(chat.Participants || chat.participants || []).find(
										(p) => p.id === userId || p.lid === userId
									)
								)
							: "");
					const reason = this.getSpammerReason(data.user, userPhone, userName);

					this.logSpammerBan({
						groupId,
						groupName: group?.name || chat?.name,
						userId,
						phone: userPhone,
						name: userName,
						reason,
						step: currentStep.name,
						action: "Removido & Boas-Vindas Suprimidas"
					});

					this.registerSpammer(userId, userPhone, userLid);

					try {
						await bot.removeFromGroup(groupId, [userId]);
					} catch (remErr) {
						this.logger.error(
							`[processGroupJoin] Erro ao remover spammer ${userId} do grupo ${groupId}:`,
							remErr
						);
					}

					try {
						if (chat?.linkedParentJid) {
							await bot.removeFromCommunity(chat.linkedParentJid, [userId]).catch(() => {});
						}
						if (chat) {
							await this.checkAutoBanSpammers(bot, chat);
						}
					} catch (chatErr) {
						// Ignora erro
					}

					return;
				}

				// Se não é spammer, verifica se precisamos continuar para o próximo step:
				// Se já é um número normal conhecido (não é LID, ou é LID cujo telefone já foi resolvido para outro DDI),
				// não há necessidade de esperar 1s ou 5s.
				const knownPhone =
					(await this.resolveSpammerPhone(bot, data.user, chat)) ||
					this.extractPhoneNumber(data.user) ||
					(!isLid ? this.extractPhoneNumber(userId) : null);

				if (!isLid || knownPhone) {
					// Usuário já tem identidade/telefone confirmada e não é spammer
					break;
				}
			}
		}

		//this.logger.info(`Usuário ${data.user.name} (${data.user.id}) entrou no grupo ${data.group.name} (${data.group.id}). Quem adicionou: ${data.responsavel.name}/${data.responsavel.id}`);

		try {
			// Obtém os dados completos do chat se ainda não foram obtidos
			if (!chat) {
				chat = await data.origin?.getChat?.().catch(() => null);
			}

			// Carrega o grupo para validações posteriores se ainda não foi carregado
			if (!group) {
				group = this.groups[groupId] || (await this.database?.getGroup(groupId).catch(() => null));
			}

			// Verifica se há spammers para banir (62/63/380 ou padrão MI###) nos grupos monitorados
			let bannedInScan = [];
			if (chat) {
				bannedInScan = await this.checkAutoBanSpammers(bot, chat);
			}

			if (!isBotJoining && data.user) {
				const uId =
					data.user?.id?._serialized ||
					data.user?.id ||
					(typeof data.user === "string" ? data.user : "");
				const uPhone = this.extractPhoneNumber(data.user);
				const wasBannedInScan = bannedInScan.some((bannedJid) => {
					if (!bannedJid) return false;
					if (uId && (bannedJid === uId || bannedJid.startsWith(uId))) return true;
					if (uPhone && (bannedJid === uPhone || bannedJid.startsWith(uPhone))) return true;
					return false;
				});

				if (wasBannedInScan || (await this.isSpammerUser(bot, data.user, groupId, chat, group))) {
					const userPhone =
						(await this.resolveSpammerPhone(bot, data.user, chat)) ||
						this.extractPhoneNumber(data.user) ||
						this.extractPhoneNumber(uId);
					const userLid = uId && uId.endsWith("@lid") ? uId : null;
					const userName = this.extractUserName(data.user);
					const reason = this.getSpammerReason(data.user, userPhone, userName);

					this.logSpammerBan({
						groupId,
						groupName: group?.name || chat?.name,
						userId: uId,
						phone: userPhone,
						name: userName,
						reason,
						step: "scan",
						action: "Removido via Scan & Boas-Vindas Suprimidas"
					});

					this.registerSpammer(uId, userPhone, userLid);
					if (uId) {
						await bot.removeFromGroup(groupId, [uId]).catch(() => {});
					}
					return;
				}
			}

			if (chat?.isCommunity) {
				this.logger.debug(
					`[processGroupJoin][viaChat] IGNORANDO evento de join em comunidade '${chat.name}' (${data.group?.id || chat.id})`,
					{ chat }
				);
				return;
			}

			// Obtém ou cria grupo
			const nomeGrupo = data.group?.name?.replace(/[^a-zA-Z0-9_\-.]/g, "").substring(0, 30) ?? null;
			const groupData = await this.getOrCreateGroup(
				data.group.id,
				nomeGrupo,
				bot.prefix,
				data.responsavel?.id || (typeof data.responsavel === "string" ? data.responsavel : null),
				bot
			);
			group = groupData.group;
			if (isBotJoining && !bot.useDiscord) this.database.setBotInGroup(group.id, bot.id, true);

			// Motivo da alteração: Não ignorar mais o evento de join em grupos em modo Announce (apenas admins enviam mensagens)
			// caso o grupo possua mensagem de boas-vindas ou despedida configurada.
			const hasGreetings =
				group?.greetings && Object.keys(group.greetings).some((k) => group.greetings[k]);
			const hasFarewells =
				group?.farewells && Object.keys(group.farewells).some((k) => group.farewells[k]);
			if (chat?.isAnnounce && !hasGreetings && !hasFarewells) {
				this.logger.debug(
					`[processGroupJoin][viaChat] IGNORANDO evento de join em Announce Channel '${chat.name}' (${data.group?.id || chat.id}) sem boas-vindas/despedida configuradas`,
					{ chat }
				);
				return;
			}

			// Verifica se o próprio bot é quem está entrando
			this.logger.debug(
				`[processGroupJoin] isBotJoining (${data.isBotJoining} / ${isBotJoining}}) = data.user.id (${data.user.id}) -startsWith- bot.phoneNumber ${bot.phoneNumber}`
			);

			// Popula titulo e descricao
			group.titulo = chat?.name || null;
			group.descricao = chat?.groupMetadata?.desc || null;

			//this.logger.debug(`Informações do grupo: ${JSON.stringify(group)}`);

			if (isBotJoining) {
				// Adiciona o responsável do bot comunitário como admin adicional
				/* por enquanto desabilitado
				if (bot.comunitario && bot.numeroResponsavel) {
					const respNum = bot.numeroResponsavel.replace(/\D/g, "");
					if (!group.additionalAdmins) {
						group.additionalAdmins = [];
					}

					// Verifica se já existe na lista (independente de formatação)
					const exists = group.additionalAdmins.some(
						(admin) => admin.replace(/\D/g, "") === respNum
					);

					if (!exists) {
						group.additionalAdmins.push(respNum);
						await this.database.saveGroup(group);
						this.logger.info(
							`[EventHandler] Bot comunitário '${bot.id}' adicionado, administrador ${respNum} foi adicionado aos additionalAdmins do grupo ${group.name}`
						);
					}
				}
				*/

				const joinSilenciosoGlobal = bot.joinSilencioso ?? false;
				const joinSilenciosoGrupo =
					bot.silentJoinGroups instanceof Set && bot.silentJoinGroups.has(groupId);
				const joinSilencioso = joinSilenciosoGlobal || joinSilenciosoGrupo;

				// Se foi um join silencioso por grupo, remove do set e loga no terminal
				if (joinSilenciosoGrupo) {
					bot.silentJoinGroups.delete(groupId);
					this.logger.info(
						`[processGroupJoin] 🔇 JOIN SILENCIOSO para grupo ${groupId} (${group.name}) - nenhuma mensagem de boas-vindas será enviada.`
					);
				}

				if (bot.grupoLogs) {
					try {
						const msgJoin = `🚪🟢 *${bot.id}* entrou no grupo:
- 🆔 *ID:* ${group.id}
- 📃 *Nome:* ${group.name} _(${groupData.newGroup ? "novo" : "antigo"})_
- 👷‍♂️ *Responsável:*
\`\`\`${JSON.stringify(data.responsavel, null, "\t")}\`\`\`
- 👨‍💻 *Raw Data*:
\`\`\`${JSON.stringify(data.group)}\`\`\`${joinSilencioso ? "\n\n🔇 _Join Silencioso_" : ""}`;

						this.logger.info(`[processGroupJoin] ${msgJoin}`);
						bot.sendMessage(bot.grupoLogs, msgJoin);
					} catch (error) {
						this.logger.error(
							"Erro ao enviar notificação de entrada no grupo para o grupo de logs:",
							error
						);
					}
				}

				// Caso 1: Bot entrou no grupo
				this.logger.info(
					`Bot entrou no grupo ${data.group.name} (${nomeGrupo}/${data.group.id}, ${groupData.newGroup ? "novo" : "antigo"})`
				);
				group.paused = false; // Sempre que o bot entra no grupo, tira o pause (para grupos em que saiu/foi removido)
				group.removidoAmigavel = false;
				delete group.saidaAmigavel;
				await this.database.recordGroupJoin(
					group.id,
					group.name,
					Date.now(),
					data.responsavel,
					bot?.id || null
				);
				await this.database.saveGroup(group);

				// Busca pendingJoins para ver se esse grupo corresponde a um convite pendente
				const pendingJoins = await this.database.getPendingJoins();
				let foundInviter = null;

				// Obtém todos os membros do grupo para verificação e snapshot
				let chatParticipants = chat?.participants || [];
				if ((!chatParticipants || chatParticipants.length === 0) && bot.client?.getChatById) {
					try {
						const fullChat = await bot.client.getChatById(group.id);
						if (fullChat?.participants && fullChat.participants.length > 0) {
							chatParticipants = fullChat.participants;
						}
					} catch (chatFetchErr) {
						this.logger.debug(
							`[processGroupJoin] Erro ao buscar participantes via getChatById para snapshot: ${chatFetchErr.message}`
						);
					}
				}

				const snapshotMembers = [];
				const snapshotAdmins = [];

				for (const p of chatParticipants) {
					if (!p) continue;
					const jid = p.phoneNumber
						? `${String(p.phoneNumber).replace(/\D/g, "")}@s.whatsapp.net`
						: p.id?._serialized ||
							(typeof p.id === "string" ? p.id : typeof p === "string" ? p : null);
					if (!jid) continue;

					snapshotMembers.push(jid);
					if (p.isAdmin || p.isSuperAdmin) {
						snapshotAdmins.push(jid);
					}
				}

				if (snapshotMembers.length > 0) {
					group.members = snapshotMembers;
					group.admins = snapshotAdmins;
				}

				const members = (chatParticipants || [])
					.filter((p) => p && p.id)
					.map((p) => p.id._serialized || p.id);
				const stringifiedData = JSON.stringify(data);

				for (const pendingJoin of pendingJoins) {
					// Verifica se corresponde ao grupo (groupJid) ou se o autor está no grupo
					if (
						(pendingJoin.groupJid && pendingJoin.groupJid === group.id) ||
						members.includes(pendingJoin.authorId) ||
						stringifiedData.includes(pendingJoin.authorId)
					) {
						foundInviter = pendingJoin;
						break;
					}
				}

				if (foundInviter) {
					group.inviteCode = foundInviter.code;
					group.addedBy = foundInviter.authorId;
					await this.database.updateInviteHistoryGroupJid(foundInviter.code, group.id);
					await this.database.removePendingJoin(foundInviter.code);
				} else if (!group.inviteCode) {
					try {
						const history = await this.database.getInviteHistoryByGroup(group.id);
						if (history && history.length > 0 && history[0].invite_code) {
							group.inviteCode = history[0].invite_code;
							if (!group.addedBy && history[0].author_id) {
								group.addedBy = history[0].author_id;
							}
						}
					} catch (e) {}
				}
				await this.database.saveGroup(group);

				// Envia uma mensagem de boas-vindas padrão sobre o bot
				let botInfoMessage = "";
				const botJoinDelay = this.getGreetingDelay(bot);

				// Se é grupo novo, a mensagem de boas vindas é enviada

				if (groupData.newGroup) {
					if (joinSilencioso) {
						this.logger.info(
							`[groupJoin] 🔇 Join silencioso - Novo grupo (${group.name} / ${groupId}), boas-vindas suprimidas.`
						);
					} else {
						this.logger.debug(`[groupJoin] Novo grupo, enviando toda mensagem de boas vindas`);
						const botDisplayName = bot.nomeExibir || "ravenabot";
						botInfoMessage = `🦇 Olá, grupo! Eu sou a *${botDisplayName}*, um bot de WhatsApp. Use "${group.prefix}cmd" para ver os comandos disponíveis.\n\n❓ Dúvidas ou suporte? Envie ${group.prefix}ajuda ou entre no !grupao.\n👋 Para uma saída amigável sem precisar me remover, administradores podem usar ${group.prefix}g-sair.`;
						try {
							const groupJoinPath = path.join(
								this.database.databasePath,
								"textos",
								"groupJoin.txt"
							);

							// Verifica se o arquivo existe
							const fileExists = await fs
								.access(groupJoinPath)
								.then(() => true)
								.catch(() => false);

							if (fileExists) {
								const fileContent = await fs.readFile(groupJoinPath, "utf8");
								if (fileContent && fileContent.trim() !== "") {
									botInfoMessage = fileContent.trim();
									const botDisplayName = bot.nomeExibir || bot.id || "ravenabot";
									// Substitui variáveis {prefix}, {botName}, {nomeExibir} e fallback *ravenabot*
									botInfoMessage = botInfoMessage
										.replace(/{prefix}/g, group.prefix ?? "!")
										.replace(/{botName}/gi, botDisplayName)
										.replace(/{nomeExibir}/gi, botDisplayName)
										.replace(/\*ravenabot\*/gi, `*${botDisplayName}*`);
								}
							}
						} catch (readError) {
							this.logger.error("Erro ao ler groupJoin.txt, usando mensagem padrão:", readError);
						}

						let llm_inviterInfo = "";

						// Adiciona informações do convidador se disponíveis
						if (foundInviter && foundInviter.authorName) {
							botInfoMessage += `\n_(Adicionado por: ${foundInviter.authorName})_`;
							llm_inviterInfo = ` '${foundInviter.authorName}'`;
						}

						botInfoMessage += `\n\nO nome do seu grupo foi definido como *${group.name}*.

Para fazer a configuração do grupo sem poluir aqui, envie \`!g-painel\`, ou me envie no PV:
- ${group.prefix}g-manage ${group.name}`;

						// Se encontramos o autor do convite, adiciona-o como admin adicional
						if (foundInviter) {
							// Inicializa additionalAdmins se não existir
							if (!group.additionalAdmins) {
								group.additionalAdmins = [];
							}

							// Adiciona o autor como admin adicional se ainda não estiver na lista
							if (!group.additionalAdmins.includes(foundInviter.authorId)) {
								group.additionalAdmins.push(foundInviter.authorId);
								await this.database.saveGroup(group);
							}
						}

						if (bot.comunitario) {
							if (bot.supportMsg && bot.supportMsg.length > 0) {
								botInfoMessage += `\n---☭---☭---☭---☭---☭---☭---☭---☭---\n${bot.supportMsg}`;
							} else {
								const genericName = bot.nomeExibir || "ravena";
								botInfoMessage += `\n\n⭕ Este é um número da ☭ *${genericName} comunitária* ☭, um chip e celular fornecido por um membro da comunidade da ${genericName}, não o criador oficial. O código, base de dados e servidor é exatamente o mesmo das outras ${genericName}s! ⭕\n_Saiba mais enviando !comunitaria, acessando o site oficial ou no !grupao_`;
							}
						}

						// Gera mensagem de boas-vindas e personalidade do bot usando LLM com json_schema
						try {
							// Extrai informações do grupo para o LLM
							const groupInfo = {
								name: chat?.name ?? data.group?.name ?? "",
								description: chat?.groupMetadata?.desc ?? "",
								memberCount: chat?.participants?.length ?? 0
							};

							const groupWelcomeSchema = {
								type: "json_schema",
								json_schema: {
									name: "group_welcome",
									schema: {
										type: "object",
										properties: {
											welcomeMessage: {
												type: "string",
												description:
													"Mensagem de boas-vindas pronta para enviar no grupo, sem placeholders, sucinta, engraçada e interativa"
											},
											botPersonality: {
												type: "string",
												description:
													"Personalidade do bot para este grupo com no máximo 1500 caracteres: deve soar como UM MEMBRO do grupo, usando a mesma linguagem, gírias e tom da galera. Se não conseguir definir, retorne string vazia."
											}
										},
										required: ["welcomeMessage", "botPersonality"],
										additionalProperties: false
									}
								}
							};

							const botDisplayName = bot.nomeExibir || "ravenabot";
							const llmPrompt = `Você é um bot de WhatsApp chamado ${botDisplayName} e foi adicionado em um grupo chamado '${groupInfo.name}'${llm_inviterInfo}. Descrição do grupo: '${groupInfo.description}'. Membros: ${groupInfo.memberCount}.

Retorne um JSON com dois campos:
1. "welcomeMessage": Uma mensagem de boas-vindas PRONTA para ser enviada diretamente no grupo, sem nenhum placeholder como "[foto aqui]" ou "[link]". Deve ser sucinta, engraçada, interativa e direta ao ponto. Use a linguagem e o tom típico desse tipo de grupo.
2. "botPersonality": Uma personalidade curta (máx 1500 caracteres) para o bot neste grupo. O bot deve soar como um MEMBRO do grupo — da mesma tribo, falando a mesma língua, usando as mesmas gírias e referências culturais. Ex para grupo de funk: "Tô no baile, parceiro! Manja de todas as novidades do funk, fala gíria à vontade e tá sempre no clima". Se não conseguir definir, retorne string vazia.`;

							// Obtém conclusão do LLM sem bloquear
							this.llmService
								.getCompletion({
									prompt: llmPrompt,
									response_format: groupWelcomeSchema,
									priority: 5
								})
								.then(async (llmResponse) => {
									if (!llmResponse) return;

									let parsed;
									try {
										const cleanResponse = llmResponse.replace(/```json|```/g, "").trim();
										parsed = JSON.parse(cleanResponse);
									} catch (parseErr) {
										this.logger.warn(
											`[groupJoin] Resposta do LLM não é JSON válido, usando como mensagem direta: ${llmResponse}`
										);
										// Fallback: usa resposta crua como mensagem de boas-vindas
										if (bot.sendJoinInfo !== false && !joinSilencioso) {
											await this.waitRemainingGreetingDelay(
												eventStartTime,
												botJoinDelay + 3000,
												bot
											);
											bot
												.sendMessage(group.id, llmResponse, {
													maxChars: 3000
												})
												.catch((error) => {
													this.logger.error(
														"Erro ao enviar mensagem de boas-vindas do grupo:",
														error
													);
												});
										}
										return;
									}

									const { welcomeMessage, botPersonality } = parsed;

									// Envia a mensagem de boas-vindas gerada
									if (welcomeMessage && bot.sendJoinInfo !== false && !joinSilencioso) {
										this.logger.debug(`[groupJoin] LLM Welcome: ${welcomeMessage}`);
										await this.waitRemainingGreetingDelay(eventStartTime, botJoinDelay + 3000, bot);
										bot
											.sendMessage(group.id, welcomeMessage, {
												maxChars: 3000
											})
											.catch((error) => {
												this.logger.error(
													"Erro ao enviar mensagem de boas-vindas do grupo:",
													error
												);
											});
									}

									// Salva personalidade no grupo se for válida
									if (botPersonality && botPersonality.trim().length > 0) {
										let personality = botPersonality.trim().slice(0, 1500);
										if (
											typeof personality.isWellFormed === "function" &&
											!personality.isWellFormed()
										) {
											personality = personality
												.replace(
													/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
													""
												)
												.toWellFormed();
										}
										group.customAIPrompt = personality;
										group.dinamicPersonality = true;
										await this.database.saveGroup(group);
										this.logger.info(
											`[groupJoin] Personalidade definida para '${group.name}': ${group.customAIPrompt}`
										);
									}

									// Notifica o grupo de logs com os dados gerados
									if (bot.grupoLogs) {
										const logMsg = `🤖✨ *Boas-vindas LLM geradas para novo grupo:*
- 🆔 *ID:* ${group.id}
- 📃 *Nome:* ${group.name}
- 💬 *Mensagem de boas-vindas:*
\`\`\`${welcomeMessage ?? "(nenhuma)"}\`\`\`
- 🧠 *Personalidade definida:*
\`\`\`${botPersonality && botPersonality.trim().length > 0 ? botPersonality.trim() : "(nenhuma)"}\`\`\``;
										bot.sendMessage(bot.grupoLogs, logMsg).catch((error) => {
											this.logger.error("Erro ao enviar log de boas-vindas:", error);
										});
									}
								})
								.catch((error) => {
									this.logger.error("Erro ao gerar mensagem de boas-vindas do grupo:", error);
								});
						} catch (llmError) {
							this.logger.error("Erro ao gerar mensagem de boas-vindas do grupo:", llmError);
						}
					}
				} else {
					if (joinSilencioso) {
						this.logger.info(
							`[groupJoin] 🔇 Join silencioso - Grupo já existente (${group.name} / ${groupId}), boas-vindas suprimidas.`
						);
					} else {
						this.logger.debug(
							`[groupJoin] Grupo já existente! Enviando toda mensagem de boas vindas`
						);
						try {
							const groupJoinExistentePath = path.join(
								this.database.databasePath,
								"textos",
								"groupJoinExistente.txt"
							);

							// Verifica se o arquivo existe
							const fileExists = await fs
								.access(groupJoinExistentePath)
								.then(() => true)
								.catch(() => false);

							if (fileExists) {
								const fileContent = await fs.readFile(groupJoinExistentePath, "utf8");
								if (fileContent && fileContent.trim() !== "") {
									botInfoMessage = fileContent.trim();
									const botDisplayName = bot.nomeExibir || bot.id || "ravenabot";
									// Substitui variáveis {prefix}, {botName}, {nomeExibir} e fallback *ravenabot*
									botInfoMessage = botInfoMessage
										.replace(/{prefix}/g, group.prefix ?? "!")
										.replace(/{botName}/gi, botDisplayName)
										.replace(/{nomeExibir}/gi, botDisplayName)
										.replace(/\*ravenabot\*/gi, `*${botDisplayName}*`);
								}

								botInfoMessage += `\n\nO nome do seu grupo está definido como *${group.name}*.

Para fazer a configuração do grupo sem poluir aqui, envie \`!g-painel\`, ou me envie no PV:
- ${group.prefix}g-manage ${group.name}`;
							}
						} catch (readError) {
							this.logger.error(
								"Erro ao ler groupJoinExistente.txt, usando mensagem padrão:",
								readError
							);
							const botDisplayName = bot.nomeExibir || "ravenabot";
							botInfoMessage = `🦇 Olá novamente, grupo! Eu sou a *${botDisplayName}*. Já estive aqui neste grupo antes!\n\n• Comandos: *${group.prefix}cmd*\n• Suporte/Dúvidas: *${group.prefix}ajuda* ou *!grupao*\n• Saída amigável: *${group.prefix}g-sair*\n\nFique por dentro das novidades:\n- ${botUrl()}`;
						}
					}
				}

				this.logger.debug(`[groupJoin] botInfoMessage: ${botInfoMessage}`);

				let targetId = group.id;
				// Se for Discord, tenta encontrar um canal adequado se o ID do grupo (Guild ID) não for um canal válido
				if (bot.useDiscord && data.origin) {
					try {
						// Append discord.txt if it exists
						try {
							const discordTxtPath = path.join(this.database.databasePath, "textos", "discord.txt");
							const discordTxtContent = await fs.readFile(discordTxtPath, "utf8");
							if (discordTxtContent && discordTxtContent.trim() !== "") {
								botInfoMessage += `\n\n${discordTxtContent.trim()}`;
							}
						} catch (e) {
							// Ignora se arquivo não existir
						}

						const guild = await bot.discordClient.guilds.fetch(data.group.id);
						const systemChannel = guild.systemChannelId;
						if (systemChannel) {
							targetId = systemChannel;
						} else {
							// Busca o primeiro canal de texto onde o bot pode falar
							const channels = await guild.channels.fetch();
							const firstChannel = channels.find(
								(c) =>
									c.isTextBased() &&
									c
										.permissionsFor(bot.discordClient.user)
										.has(PermissionsBitField.Flags.SendMessages)
							);
							if (firstChannel) targetId = firstChannel.id;
						}
					} catch (e) {
						this.logger.error("Erro ao definir canal de boas-vindas no Discord:", e);
					}
				}

				if ((bot.useTelegram || bot.useDiscord) && botInfoMessage) {
					botInfoMessage += `\n\n> Ps.: Você pode vincular sua conta do whatsapp da ravena com as outras plataformas enviando !vincular`;
				}

				if (!joinSilencioso && botInfoMessage && bot.sendJoinInfo !== false) {
					if (botJoinDelay > 0) {
						this.logger.info(
							`[processGroupJoin] Aguardando delay orgânico de ${Math.round(botJoinDelay / 1000)}s para envio de boas-vindas do bot no grupo ${groupId}...`
						);
					}
					await this.waitRemainingGreetingDelay(eventStartTime, botJoinDelay, bot);
					const currentGroup = this.groups[groupId] || (await this.database.getGroup(groupId));
					if (currentGroup && !currentGroup.notInGroup && !bot.isSkipGroup?.(groupId)) {
						bot.sendMessage(targetId, botInfoMessage).catch((error) => {
							this.logger.error("Erro ao enviar mensagem de boas-vindas do grupo:", error);
						});
					}
				} else if (joinSilencioso || bot.sendJoinInfo === false) {
					this.logger.info(
						`[groupJoin] 🔇 Join silencioso ou sendJoinInfo desativado - mensagem de boas-vindas suprimida para ${groupId} (${group.name})`
					);
				}
			} else {
				// Caso 2: Outra pessoa entrou no grupo
				const candidateId =
					data.user?.id?._serialized ||
					data.user?.id ||
					(typeof data.user === "string" ? data.user : "");
				const candidatePhone =
					(await this.resolveSpammerPhone(bot, data.user, chat)) ||
					this.extractPhoneNumber(data.user) ||
					(candidateId && !candidateId.includes("@lid")
						? this.extractPhoneNumber(candidateId)
						: null);

				const isWhitelisted = this.isSpammerWhitelisted(group, candidateId, candidatePhone);
				const isSpammer =
					!isWhitelisted &&
					((candidateId && this.activeSpammers.has(candidateId)) ||
						(candidatePhone && this.activeSpammers.has(candidatePhone)) ||
						(await this.isSpammerUser(bot, data.user, groupId, chat, group)));

				if (isSpammer) {
					this.logger.info(
						`[processGroupJoin] Usuário ${candidateId || "desconhecido"} é spammer no grupo ${groupId}. Boas-vindas suprimidas com sucesso.`
					);
					return;
				}

				// Gera e envia mensagem de boas-vindas para o novo membro
				// this.logger.debug(`[groupJoin] Outra pessoa entrou, greetings?`, {
				// 	greetings: group.greetings
				// });
				if (group.greetings) {
					try {
						const greetingUsers = await this.getAccumulatedGreetingUsers(
							bot,
							group,
							"welcome",
							data.user,
							chat
						);
						if (!greetingUsers) return;
						const welcomes = await this.generateGreetingMessage(bot, group, greetingUsers, chat);
						if (welcomes && Array.isArray(welcomes) && welcomes.length > 0) {
							const memberJoinDelay = this.getGreetingDelay(bot);
							if (memberJoinDelay > 0) {
								this.logger.info(
									`[processGroupJoin] Aguardando delay orgânico de ${Math.round(memberJoinDelay / 1000)}s para boas-vindas de membro no grupo ${group.id}...`
								);
							}
							await this.waitRemainingGreetingDelay(eventStartTime, memberJoinDelay, bot);

							// Verifica se o grupo ainda possui boas-vindas ativas e não está pausado
							const currentGroup =
								this.groups[group.id] || (await this.database.getGroup(group.id));
							if (!currentGroup?.greetings || currentGroup.paused) return;

							for (const welcome of welcomes) {
								const options = welcome.options ?? {};
								if (welcome.mentions) options.mentions = welcome.mentions;

								try {
									await bot.sendMessage(group.id, welcome.message, options);
								} catch (error) {
									this.logger.error("Erro ao enviar mensagem de boas-vindas:", error);
								}
							}
						}
					} catch (error) {
						this.logger.error("Erro ao gerar mensagem de saudação:", error);
					}
				}
			}
		} catch (error) {
			this.logger.error("Erro ao processar entrada no grupo:", error);
		}
	}

	/**
	 * Decide se o evento de saída pertence ao próprio bot sem confundir cache de skip list ou outro usuário.
	 * @param {Object} bot
	 * @param {Object} data
	 * @param {Object|null} chatInfo
	 * @returns {{ isBotLeaving: boolean, reason: string }}
	 */
	_resolveBotLeaveDecision(bot, data, chatInfo) {
		if (data?.isBotLeaving) {
			return { isBotLeaving: true, reason: "explicit" };
		}

		const userId = data?.user?.id ? String(data.user.id) : "";
		const cleanUserId = PhoneUtils.cleanPhone(userId);
		const cleanUserPhone = PhoneUtils.cleanPhone(data?.user?.phoneNumber);
		const cleanBotPn = PhoneUtils.cleanPhone(bot?.phoneNumber);
		const cleanBotLid = PhoneUtils.cleanPhone(bot?.myLid);

		const discordBotId = bot?.discordClient?.user?.id ? String(bot.discordClient.user.id) : null;
		const telegramBotId = bot?.telegramBotId || bot?.botInfo?.id;
		const clientWid = bot?.client?.info?.wid?._serialized
			? String(bot.client.info.wid._serialized)
			: null;

		const botNumber =
			bot?.getLidFromPn && chatInfo ? bot.getLidFromPn(bot.phoneNumber, chatInfo) : cleanBotPn;
		const cleanBotNumber = PhoneUtils.cleanPhone(botNumber);

		if (
			(discordBotId && userId === discordBotId) ||
			(telegramBotId && userId === String(telegramBotId)) ||
			(clientWid && userId === clientWid) ||
			(cleanBotPn && cleanUserId && PhoneUtils.isSamePhone(cleanUserId, cleanBotPn)) ||
			(cleanBotPn && cleanUserPhone && PhoneUtils.isSamePhone(cleanUserPhone, cleanBotPn)) ||
			(cleanBotLid && cleanUserId && cleanUserId === cleanBotLid) ||
			(cleanBotNumber &&
				cleanUserId &&
				(userId.startsWith(botNumber) || cleanUserId === cleanBotNumber))
		) {
			return { isBotLeaving: true, reason: "bot_id_match" };
		}

		if (cleanBotPn && cleanUserPhone && !PhoneUtils.isSamePhone(cleanUserPhone, cleanBotPn)) {
			return { isBotLeaving: false, reason: "other_user_phone" };
		}

		if (
			cleanBotPn &&
			userId &&
			!userId.includes("@lid") &&
			cleanUserId &&
			!PhoneUtils.isSamePhone(cleanUserId, cleanBotPn)
		) {
			return { isBotLeaving: false, reason: "other_user_pn_jid" };
		}

		if (userId.includes("@lid")) {
			if (cleanBotLid && cleanUserId && cleanUserId !== cleanBotLid) {
				return { isBotLeaving: false, reason: "other_user_lid" };
			}
			const resolvedPn =
				typeof bot?.getPnFromLid === "function" ? bot.getPnFromLid(userId, chatInfo) : null;
			const cleanResolvedPn = PhoneUtils.cleanPhone(resolvedPn);
			if (
				resolvedPn &&
				!String(resolvedPn).includes("@lid") &&
				cleanResolvedPn &&
				cleanResolvedPn !== cleanUserId &&
				cleanBotPn &&
				!PhoneUtils.isSamePhone(cleanResolvedPn, cleanBotPn)
			) {
				return { isBotLeaving: false, reason: "other_user_resolved_pn" };
			}
		}

		const liveGroupNotInGroup = Boolean(data?.group?.notInGroup && !data?.group?.fromSkipList);
		const liveChatNotInGroup = Boolean(chatInfo?.notInGroup && !chatInfo?.fromSkipList);
		if (liveGroupNotInGroup || liveChatNotInGroup) {
			return { isBotLeaving: true, reason: "live_not_in_group" };
		}

		return { isBotLeaving: false, reason: "not_bot" };
	}

	/**
	 * Processa saída do grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} data - Dados do evento
	 */
	async processGroupLeave(bot, data) {
		return telemetry.withSpan(
			"group leave.process",
			{
				attributes: {
					"ravena.chat.id": telemetry.chatIdAttr(data?.group?.id),
					"ravena.user.id": telemetry.userIdAttr(data?.user?.id),
					"ravena.bot.id": bot?.id
				}
			},
			async (span) => {
				const eventStartTime = data?._eventTimestamp || Date.now();
				//this.logger.info(`[processGroupLeave] `, { data });

				this.logger.info(
					`Usuário ${JSON.stringify(data.user.name)} (${data.user.id}) saiu do grupo ${data.group.name} (${data.group.id}). Quem removeu: ${data.responsavel.name}/${data.responsavel.id}`,
					{ quemRemoveu: data.responsavel.name }
				);

				try {
					// Obtém grupo
					const group =
						this.groups[data.group.id] ||
						(await this.database?.getGroup(data.group.id).catch(() => null));

					// Por enquanto, a única maneira é pegar a info do grupo pra descobrir o LID do bot nele
					const chatInfo = await bot.getChatDetails(data.group.id);
					const leaveDecision = this._resolveBotLeaveDecision(bot, data, chatInfo);
					const isBotLeaving = leaveDecision.isBotLeaving;

					telemetry.setAttrs({
						"ravena.group.is_bot_leaving": isBotLeaving,
						"ravena.group.leave_decision": leaveDecision.reason
					});

					//this.logger.debug(`[processGroupLeave] isBotLeaving (${isBotLeaving} / ${leaveDecision.reason})`, { data, chatInfo });

					if (isBotLeaving) this.database.setBotInGroup(data.group.id, bot.id, false);

					// Envia notificação para o grupo de logs
					if (bot.grupoLogs) {
						try {
							if (isBotLeaving) {
								const groupId = data.group.id;
								const dbGroup = await this.database?.getGroup(groupId).catch(() => null);
								const groupData = await this.getOrCreateGroup(groupId, null, bot.prefix, null, bot);
								const group = dbGroup || groupData.group;
								this.groups[groupId] = group;

								if (bot.markNotInGroup) {
									await bot.markNotInGroup(groupId);
								} else if (bot.addSkipGroup) {
									await bot.addSkipGroup(groupId);
								}

								await this.database.recordGroupLeave(
									groupId,
									Date.now(),
									data.responsavel,
									bot?.id || null
								);

								// Limpeza das configurações de monitoramento de streams do grupo (Twitch, Kick, YouTube, TikTok)
								let streamsRemovedText = "";
								const oldTwitch = Array.isArray(group.twitch) ? [...group.twitch] : [];
								const oldKick = Array.isArray(group.kick) ? [...group.kick] : [];
								const oldYoutube = Array.isArray(group.youtube) ? [...group.youtube] : [];
								const oldTiktok = Array.isArray(group.tiktok) ? [...group.tiktok] : [];
								const totalStreams =
									oldTwitch.length + oldKick.length + oldYoutube.length + oldTiktok.length;

								if (totalStreams > 0) {
									group.twitch = [];
									group.kick = [];
									group.youtube = [];
									group.tiktok = [];

									const parts = [];
									if (oldTwitch.length > 0) {
										parts.push(
											`${oldTwitch.length} Twitch (${oldTwitch.map((c) => c.channel).join(", ")})`
										);
									}
									if (oldKick.length > 0) {
										parts.push(
											`${oldKick.length} Kick (${oldKick.map((c) => c.channel).join(", ")})`
										);
									}
									if (oldYoutube.length > 0) {
										parts.push(
											`${oldYoutube.length} YouTube (${oldYoutube.map((c) => c.channel).join(", ")})`
										);
									}
									if (oldTiktok.length > 0) {
										parts.push(
											`${oldTiktok.length} TikTok (${oldTiktok.map((c) => c.channel).join(", ")})`
										);
									}
									streamsRemovedText = `\n📺 *Streams Removidas (${totalStreams}):* ${parts.join(" | ")}`;

									this.logger.info(
										`[processGroupLeave] Bot '${bot.id}' saiu do grupo '${group.name}' (${groupId}). Removidas configurações de streams: ${parts.join(" | ")}`
									);

									try {
										const StreamMonitor = require("./services/StreamMonitor");
										const streamMonitor = StreamMonitor.getInstance();
										const allGroups = await this.database.getGroups();

										for (const ch of oldKick) {
											const chName = ch.channel;
											const stillUsed = allGroups.some(
												(g) =>
													g.id !== groupId &&
													Array.isArray(g.kick) &&
													g.kick.some((c) => c.channel?.toLowerCase() === chName?.toLowerCase())
											);
											if (!stillUsed) {
												streamMonitor.unsubscribe(chName, "kick");
												this.logger.debug(
													`[processGroupLeave] Desinscrito canal Kick sem grupos restantes: ${chName}`
												);
											}
										}

										for (const ch of oldYoutube) {
											const chName = ch.channel;
											const stillUsed = allGroups.some(
												(g) =>
													g.id !== groupId &&
													Array.isArray(g.youtube) &&
													g.youtube.some((c) => c.channel?.toLowerCase() === chName?.toLowerCase())
											);
											if (!stillUsed) {
												streamMonitor.unsubscribe(chName, "youtube");
												this.logger.debug(
													`[processGroupLeave] Desinscrito canal YouTube sem grupos restantes: ${chName}`
												);
											}
										}

										for (const ch of oldTiktok) {
											const chName = ch.channel;
											const stillUsed = allGroups.some(
												(g) =>
													g.id !== groupId &&
													Array.isArray(g.tiktok) &&
													g.tiktok.some((c) => c.channel?.toLowerCase() === chName?.toLowerCase())
											);
											if (!stillUsed) {
												streamMonitor.unsubscribe(chName, "tiktok");
												this.logger.debug(
													`[processGroupLeave] Desinscrito perfil TikTok sem grupos restantes: ${chName}`
												);
											}
										}
									} catch (streamErr) {
										this.logger.error(
											`[processGroupLeave] Erro ao desinscrever canais de streams do grupo ${groupId}:`,
											streamErr
										);
									}
								}

								await this.database.saveGroup(group);

								let membershipHistoryText = "";
								let periods = [];
								try {
									periods = await this.database.getGroupMembershipPeriods(groupId);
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
								} catch (historyErr) {
									this.logger.error(
										"Erro ao carregar histórico de estadias para log de saída:",
										historyErr
									);
								}

								let recentMessagesText = "";
								try {
									const recentMessages = await telemetry.withSpan(
										"group leave.recent_messages",
										{ attributes: { "ravena.chat.id": telemetry.chatIdAttr(groupId) } },
										async (span) => {
											const msgs = await SummaryCommands.getRecentMessages(groupId, 15);
											const count = Array.isArray(msgs) ? msgs.length : 0;
											if (span) span.setAttribute("ravena.group.recent_messages_count", count);
											return Array.isArray(msgs) ? msgs : [];
										}
									);
									recentMessagesText = formatLeaveRecentMessages(recentMessages);
								} catch (recentErr) {
									this.logger.error(
										"Erro ao carregar últimas mensagens para log de saída:",
										recentErr
									);
								}

								// Auto-bloqueio se removido em menos de 7 dias e quem removeu não é doador
								// blockRemovedores decide o tamanho da punição (src/utils/removalPunishment.js):
								// "full" bloqueia quem removeu e os admins, "invites" só bloqueia convites,
								// "none" não bloqueia nada.
								let blockLogsText = "";
								const msgSubsequentCommands = "";
								const removalPunishmentKind = removalPunishment(bot);
								const shouldPunishRemoval = removalPunishmentKind !== "none";
								telemetry.setAttrs({
									"ravena.group.removal_punishment": removalPunishmentKind
								});

								const currentPeriod =
									periods && periods.length > 0 ? periods[periods.length - 1] : null;
								const durationMs =
									currentPeriod?.duration ??
									(currentPeriod?.join_timestamp
										? Date.now() - currentPeriod.join_timestamp
										: null);
								const isLessThan24Hours =
									durationMs !== null
										? durationMs < 24 * 60 * 60 * 1000
										: group.date
											? Date.now() - group.date < 24 * 60 * 60 * 1000
											: false;
								const isLessThan7Days =
									durationMs !== null
										? durationMs < 7 * 24 * 60 * 60 * 1000
										: group.date
											? Date.now() - group.date < 7 * 24 * 60 * 60 * 1000
											: false;

								const removerId = data.responsavel?.id || null;
								const cleanRemoverPhone = removerId
									? removerId.replace(/\D/g, "").split("@")[0]
									: null;
								const botCleanPhone = bot.phoneNumber ? bot.phoneNumber.replace(/\D/g, "") : null;
								const botNumbers = [
									botCleanPhone,
									bot.id ? String(bot.id).replace(/\D/g, "") : null,
									bot.phoneNumber ? String(bot.phoneNumber).replace(/\D/g, "") : null,
									bot.myLid ? String(bot.myLid).replace(/\D/g, "") : null
								].filter(Boolean);

								const isRemovedBySelf = Boolean(
									cleanRemoverPhone &&
									(botNumbers.includes(cleanRemoverPhone) ||
										(botCleanPhone && cleanRemoverPhone === botCleanPhone))
								);

								const cleanRespPhone = bot.numeroResponsavel
									? String(bot.numeroResponsavel).replace(/\D/g, "").split("@")[0]
									: null;
								const isRemovedByResponsavel = Boolean(
									(bot.comunitario || bot.privado) &&
									cleanRespPhone &&
									cleanRemoverPhone &&
									(cleanRemoverPhone === cleanRespPhone ||
										cleanRemoverPhone.endsWith(cleanRespPhone) ||
										cleanRespPhone.endsWith(cleanRemoverPhone))
								);

								const isRemoverSuperAdmin = removerId
									? this.adminUtils.isSuperAdmin(removerId)
									: false;
								const isAmigavel = !!(group.removidoAmigavel || group.saidaAmigavel);

								let isRemoverDonator = false;
								let donations = [];
								if (
									isLessThan7Days &&
									cleanRemoverPhone &&
									!isRemovedBySelf &&
									!isRemovedByResponsavel &&
									!isRemoverSuperAdmin &&
									!isAmigavel
								) {
									try {
										donations = (await this.database.getDonations()) || [];
										if (donations && donations.length > 0) {
											isRemoverDonator = donations.some((donation) => {
												if (donation.numero) {
													const cleanDonorNumber = donation.numero.replace(/[^0-9]/g, "");
													if (cleanDonorNumber.length > 10) {
														return (
															cleanDonorNumber.includes(cleanRemoverPhone) ||
															cleanRemoverPhone.includes(cleanDonorNumber)
														);
													}
												}
												return false;
											});
										}
									} catch (donErr) {
										this.logger.error("Erro ao verificar doador para quem removeu o bot:", donErr);
									}
								}

								const isDonorNumber = (phone) => {
									if (!phone || !donations || donations.length === 0) return false;
									const clean = String(phone).replace(/\D/g, "");
									return donations.some((donation) => {
										if (donation.numero) {
											const cleanDonor = donation.numero.replace(/\D/g, "");
											if (cleanDonor.length > 10) {
												return cleanDonor.includes(clean) || clean.includes(cleanDonor);
											}
										}
										return false;
									});
								};

								if (
									shouldPunishRemoval &&
									isLessThan7Days &&
									cleanRemoverPhone &&
									!isRemovedBySelf &&
									!isRemovedByResponsavel &&
									!isRemoverSuperAdmin &&
									!isRemoverDonator &&
									!isAmigavel
								) {
									this.logger.info(
										`[processGroupLeave] Bot '${bot.id}' (comunitário: ${Boolean(bot.comunitario)}) removido em <7d (${durationMs}ms, <24h: ${isLessThan24Hours}) por não-doador (${cleanRemoverPhone}) do grupo ${groupId}. Executando bloqueios...`
									);

									// 1. Busca código de convite e autor do convite
									let inviteCode = group.inviteCode || null;
									let inviterId = group.addedBy || null;

									try {
										const inviteHistory = await this.database.getInviteHistoryByGroup(groupId);
										if (inviteHistory && inviteHistory.length > 0) {
											const latestInvite =
												inviteHistory.find((r) => r.invite_code) || inviteHistory[0];
											if (latestInvite) {
												if (!inviteCode && latestInvite.invite_code) {
													inviteCode = latestInvite.invite_code;
												}
												if (!inviterId && latestInvite.author_id) {
													inviterId = latestInvite.author_id;
												}
											}
										}
									} catch (invErr) {
										this.logger.error(
											"Erro ao buscar histórico de convites para auto-block:",
											invErr
										);
									}

									const cleanInviterPhone = inviterId
										? inviterId.replace(/\D/g, "").split("@")[0]
										: null;

									const blockLogParts = [];

									if (isLessThan24Hours) {
										// Block geral (sa-block) em quem convidou, quem removeu e todos os admins do grupo:
										// só com blockRemovedores ligado; sem ela ficam apenas os bloqueios de convite.
										if (removalPunishmentKind === "full") {
											const targetNumbersSet = new Set();
											if (cleanRemoverPhone) targetNumbersSet.add(cleanRemoverPhone);
											if (cleanInviterPhone) targetNumbersSet.add(cleanInviterPhone);

											let adminEntries = [];
											if (Array.isArray(group.admins)) {
												adminEntries = group.admins;
											} else if (typeof group.admins === "string") {
												try {
													adminEntries = JSON.parse(group.admins);
												} catch (e) {
													adminEntries = [];
												}
											}

											for (const adminEntry of adminEntries) {
												if (!adminEntry) continue;
												const adminClean = String(adminEntry).replace(/\D/g, "").split("@")[0];
												if (adminClean && adminClean.length >= 8) {
													targetNumbersSet.add(adminClean);
												}
											}

											const filteredTargets = Array.from(targetNumbersSet).filter((num) => {
												if (!num) return false;
												if (botNumbers.includes(num)) return false;
												if (this.adminUtils.isSuperAdmin(num)) return false;
												if (isDonorNumber(num)) return false;
												return true;
											});

											if (filteredTargets.length > 0) {
												const blockCmd = `!sa-blockList ${filteredTargets.join(", ")}`;
												try {
													const blockRes = await this.commandHandler.superAdmin.blockList(
														bot,
														{
															group: groupId,
															author: cleanRemoverPhone || "system",
															isSystem: true
														},
														[filteredTargets.join(", ")]
													);
													if (blockRes && blockRes.content) {
														blockLogParts.push(`> *${blockCmd}*\n${blockRes.content}`);
													}
												} catch (cmdErr) {
													this.logger.error("Erro ao rodar blockList (<24h):", cmdErr);
												}
											}
										}

										// Invalida convites do grupo e do convidador
										if (cleanInviterPhone || inviteCode) {
											const inviteArgs = [];
											if (cleanInviterPhone) inviteArgs.push(cleanInviterPhone);
											if (inviteCode) inviteArgs.push(inviteCode);

											const inviteCmd = `!sa-blockInvites ${inviteArgs.join(" ")}`.trim();
											try {
												const inviteBlockRes = await this.commandHandler.superAdmin.blockInvites(
													bot,
													{ group: groupId, author: cleanInviterPhone, isSystem: true },
													inviteArgs
												);
												if (inviteBlockRes && inviteBlockRes.content) {
													blockLogParts.push(`> *${inviteCmd}*\n${inviteBlockRes.content}`);
												}
											} catch (cmdErr) {
												this.logger.error("Erro ao rodar blockInvites no convite:", cmdErr);
											}
										}

										if (blockLogParts.length > 0) {
											const titulo =
												removalPunishmentKind === "full"
													? "Bloqueio GERAL (< 24h & não doador - Admins + Remover + Inviter)"
													: "Bloqueio de convites (< 24h & não doador - blockRemovedores desligado)";
											blockLogsText = `\n\n🛡️ *${titulo}:*\n${blockLogParts.join("\n\n")}`;
										}
									} else {
										// Punição padrão (24h a 7 dias): Apenas bloqueio de invites
										// 2. Executa block no convite
										if (cleanInviterPhone || inviteCode) {
											const inviteArgs = [];
											if (cleanInviterPhone) inviteArgs.push(cleanInviterPhone);
											if (inviteCode) inviteArgs.push(inviteCode);

											const inviteCmd = `!sa-blockInvites ${inviteArgs.join(" ")}`.trim();
											try {
												const inviteBlockRes = await this.commandHandler.superAdmin.blockInvites(
													bot,
													{ group: groupId, author: cleanInviterPhone, isSystem: true },
													inviteArgs
												);
												if (inviteBlockRes && inviteBlockRes.content) {
													blockLogParts.push(`> *${inviteCmd}*\n${inviteBlockRes.content}`);
												}
											} catch (cmdErr) {
												this.logger.error("Erro ao rodar blockInvites no convite:", cmdErr);
											}
										}

										// 3. Executa block em quem removeu
										if (cleanRemoverPhone && cleanRemoverPhone !== cleanInviterPhone) {
											const removerCmd = `!sa-blockInvites ${cleanRemoverPhone}`;
											try {
												const removerBlockRes = await this.commandHandler.superAdmin.blockInvites(
													bot,
													{ group: groupId, author: cleanRemoverPhone, isSystem: true },
													[cleanRemoverPhone]
												);
												if (removerBlockRes && removerBlockRes.content) {
													blockLogParts.push(`> *${removerCmd}*\n${removerBlockRes.content}`);
												}
											} catch (cmdErr) {
												this.logger.error("Erro ao rodar blockInvites em quem removeu:", cmdErr);
											}
										}

										if (blockLogParts.length > 0) {
											blockLogsText = `\n\n🛡️ *Bloqueio de convites (< 7 dias & não doador):*\n${blockLogParts.join("\n\n")}`;
										}
									}
								}

								const saidaAmigavelText =
									group.removidoAmigavel || group.saidaAmigavel
										? `\n- 🕊️ *Tipo:* Saída amigável (!g-sair${group.saidaAmigavel?.author ? ` por ${group.saidaAmigavel.author.replace(/\D/g, "").split("@")[0]}` : ""})`
										: "";

								const msgLeave = `🚪🔴 *${bot.id}* saiu do grupo:
- 🆔 *ID:* \`${group.id}\`
- 📃 *Nome:* \`${group.name}\`
- 👷‍♂️ *Responsável:*
\`\`\`${JSON.stringify(data.responsavel, null, "\t")}\`\`\`${saidaAmigavelText}
- 👨‍💻 *Raw Data*:
\`\`\`${JSON.stringify(data.group)}\`\`\`${membershipHistoryText}${recentMessagesText}${streamsRemovedText}${blockLogsText}`;

								// Remove o responsável do bot comunitário dos admins adicionais
								/* por enquanto desabilitado
						if (bot.comunitario && bot.numeroResponsavel) {
							const respNum = bot.numeroResponsavel.replace(/\D/g, "");
							if (group.additionalAdmins && Array.isArray(group.additionalAdmins)) {
								const originalLength = group.additionalAdmins.length;
								group.additionalAdmins = group.additionalAdmins.filter(
									(admin) => admin.replace(/\D/g, "") !== respNum
								);

								if (group.additionalAdmins.length !== originalLength) {
									await this.database.saveGroup(group);
									this.logger.info(
										`[EventHandler] Bot comunitário '${bot.id}' saiu do grupo, administrador ${respNum} foi removido dos additionalAdmins do grupo ${group.name}`
									);
								}
							}
						}
						*/

								bot
									.sendMessage(bot.grupoLogs, msgLeave)
									.then(() => {
										if (msgSubsequentCommands) {
											return bot.sendMessage(bot.grupoLogs, msgSubsequentCommands);
										}
									})
									.catch((error) => {
										this.logger.error(
											"Erro ao enviar notificação de saída do grupo para o grupo de logs:",
											error
										);
									});
							}
						} catch (error) {
							this.logger.error(
								"Erro ao enviar notificação de saída do grupo para o grupo de logs:",
								error
							);
						}
					}

					if (!isBotLeaving) {
						const isSpammer = await this.isSpammerUser(bot, data.user, data.group.id, null, group);
						if (isSpammer) {
							// 1. Tenta resolver o telefone real do spammer (inclusive se data.user for LID)
							let cleanPhone = await this.resolveSpammerPhone(bot, data.user);
							if (!cleanPhone && data.origin?.getChat) {
								try {
									const chat = await data.origin.getChat();
									cleanPhone = await this.resolveSpammerPhone(bot, data.user, chat);
								} catch (chatErr) {
									// Ignora erro ao buscar chat
								}
							}
							if (!cleanPhone) {
								cleanPhone =
									this.extractPhoneNumber(data.user) ||
									this.extractPhoneNumber(data.user?.id) ||
									"";
							}

							this.logger.info(
								`[processGroupLeave] Usuário ${data.user?.id} identificado como spammer no grupo monitorado ${data.group.id} (telefone: ${cleanPhone || "não identificado"}). Enviando aviso de spammer e suprimindo despedida padrão.`
							);

							const userName = this.extractUserName(data.user);
							const reason = this.getSpammerReason(data.user, cleanPhone, userName);
							this.logSpammerBan({
								groupId: data.group.id,
								groupName: data.group.name || group?.name,
								userId: data.user?.id,
								phone: cleanPhone,
								name: userName,
								reason,
								step: "leave",
								action: "Aviso de Spammer Enviado (Despedida Suprimida)"
							});

							const noticeKey = `${data.group.id}:${cleanPhone || data.user?.id}`;
							const now = Date.now();
							const lastSent = this.recentSpammerLeaveNotices.get(noticeKey) || 0;

							if (now - lastSent >= 30000) {
								this.recentSpammerLeaveNotices.set(noticeKey, now);
								if (this.recentSpammerLeaveNotices.size > 200) {
									for (const [k, ts] of this.recentSpammerLeaveNotices.entries()) {
										if (now - ts > 60000) this.recentSpammerLeaveNotices.delete(k);
									}
								}

								const prefix = group?.prefix || bot.prefix || "!";
								const displayTarget =
									cleanPhone ||
									(data.user?.name && !data.user.name.includes("@") ? data.user.name : "") ||
									(data.user?.id ? data.user.id.split("@")[0] : "");
								const cmdArg = cleanPhone || (data.user?.id ? data.user.id.split("@")[0] : "");

								const mentionJid = cleanPhone
									? `${cleanPhone}@s.whatsapp.net`
									: data.user?.id && data.user.id.includes("@")
										? data.user.id
										: `${displayTarget}@s.whatsapp.net`;

								const mentions = [mentionJid];
								if (data.user?.id && data.user.id.includes("@") && data.user.id !== mentionJid) {
									mentions.push(data.user.id);
								}

								const spammerMsg = `🚫 Spammer @${displayTarget} detectado removido do grupo.\n> Se deseja permitir que este numero entre no grupo, envie ${prefix}g-permitirSpammer ${cmdArg}`;

								await bot
									.sendMessage(data.group.id, spammerMsg, {
										mentions
									})
									.catch((err) => {
										this.logger.error(
											"Erro ao enviar mensagem de despedida personalizada de spammer:",
											err
										);
									});
							}

							return;
						}
					}

					// this.logger.debug(`[groupLeave] Outra pessoa saiu, farewell? `, {
					// 	farewells: group?.farewells
					// });
					if (group && group.farewells && !isBotLeaving) {
						try {
							const farewellUsers = await this.getAccumulatedGreetingUsers(
								bot,
								group,
								"farewell",
								data.user
							);
							if (!farewellUsers) return;
							const farewells = await this.processFarewellMessage(group, farewellUsers, bot);
							if (farewells && Array.isArray(farewells) && farewells.length > 0) {
								const memberLeaveDelay = this.getGreetingDelay(bot);
								if (memberLeaveDelay > 0) {
									this.logger.info(
										`[processGroupLeave] Aguardando delay orgânico de ${Math.round(memberLeaveDelay / 1000)}s para despedida de membro no grupo ${data.group.id}...`
									);
								}
								await this.waitRemainingGreetingDelay(eventStartTime, memberLeaveDelay, bot);

								// Verifica se o grupo ainda possui despedidas ativas e não está pausado
								const currentGroup =
									this.groups[data.group.id] || (await this.database.getGroup(data.group.id));
								if (!currentGroup?.farewells || currentGroup.paused) return;

								for (const farewell of farewells) {
									const options = farewell.options ?? {};
									if (farewell.mentions) options.mentions = farewell.mentions;

									try {
										await bot.sendMessage(data.group.id, farewell.message, options);
									} catch (error) {
										this.logger.error("Erro ao enviar mensagem de despedida:", error);
									}
								}
							}
						} catch (error) {
							this.logger.error("Erro ao gerar mensagem de despedida:", error);
						}
					}
				} catch (error) {
					telemetry.recordError(span, error);
					this.logger.error("Erro ao processar saída do grupo:", error);
				}
			}
		);
	}
	/**
	 * Localiza a melhor instância de bot conectada para envio em um grupo.
	 * @param {string} groupId - ID do grupo
	 * @param {string|null} preferredBotId - ID preferencial do bot
	 * @returns {WhatsAppBot|null}
	 */
	getBotForGroup(groupId, preferredBotId = null) {
		const allBots = Database.getInstance().botInstances || [];
		if (preferredBotId) {
			const b = allBots.find(
				(item) => (item.id === preferredBotId || item.name === preferredBotId) && item.isConnected
			);
			if (b) return b;
		}
		const isWhatsApp = groupId && groupId.includes("@g.us");
		if (isWhatsApp) {
			return (
				allBots.find((b) => !b.useTelegram && !b.useDiscord && b.isConnected) ||
				allBots.find((b) => b.isConnected) ||
				null
			);
		}
		return allBots.find((b) => b.isConnected) || null;
	}

	/**
	 * Acumula entradas/saídas e agenda envio em lote, ou retorna usuário imediatamente se desativado.
	 * Suporta assinaturas:
	 *   (bot, group, type, user, chatData)
	 *   (group, type, user)
	 * Retorna array de usuários se o envio deve acontecer de imediato (quando accumulation está desligado).
	 * Retorna null se foi acumulado na fila para envio posterior via timer.
	 */
	async getAccumulatedGreetingUsers(
		botOrGroup,
		groupOrType,
		typeOrUser,
		userOrChat = null,
		chatData = null
	) {
		let bot = null;
		let group = null;
		let type = null;
		let user = null;
		let chat = null;

		if (botOrGroup && typeof botOrGroup.id === "string" && typeof groupOrType === "string") {
			group = botOrGroup;
			type = groupOrType;
			user = typeOrUser;
		} else {
			bot = botOrGroup;
			group = groupOrType;
			type = typeOrUser;
			user = userOrChat;
			chat = chatData;
		}

		const config = group?.greetingAccumulation;
		if (!config?.enabled) return [user];

		const now = Date.now();
		const intervalMinutes = Math.max(1, Number(config.intervalMinutes) || 30);
		const intervalMs = intervalMinutes * 60 * 1000;
		const state = group.greetingAccumulationState ?? {};
		const queue = Array.isArray(state[type]) ? state[type] : [];
		const userId = user?.id;

		if (userId && !queue.some((queuedUser) => queuedUser.id === userId)) {
			queue.push(user);
		}

		state[type] = queue;

		const timerKey = `${group.id}_${type}`;
		this.greetingTimers = this.greetingTimers || new Map();

		let scheduledFor = Number(state[`${type}ScheduledFor`] || 0);
		const hasActiveTimer = this.greetingTimers.has(timerKey);

		if (!hasActiveTimer || !scheduledFor || scheduledFor <= now) {
			scheduledFor = now + intervalMs;
			state[`${type}ScheduledFor`] = scheduledFor;
			state[`${type}BotId`] = bot?.id || null;

			if (this.greetingTimers.has(timerKey)) {
				clearTimeout(this.greetingTimers.get(timerKey));
			}

			const timer = setTimeout(async () => {
				try {
					await this.flushAccumulatedGreetings(bot, group.id, type, chat);
				} catch (err) {
					this.logger.error(
						`[greetingAccumulation] Erro no timeout de ${type} em ${group.id}:`,
						err
					);
				}
			}, intervalMs);

			this.greetingTimers.set(timerKey, timer);
		}

		group.greetingAccumulationState = state;
		await this.database.saveGroup(group);

		this.logger.info(
			`[greetingAccumulation] Usuário ${userId} enfileirado para ${type} no grupo ${group.id} (${group.name || "sem nome"}). Total na fila: ${queue.length}. Disparo previsto para: ${new Date(scheduledFor).toLocaleTimeString()}`
		);

		return null;
	}

	/**
	 * Descarrega e envia as saudações acumuladas para um grupo e tipo (welcome/farewell).
	 * @param {WhatsAppBot|null} bot - Instância do bot
	 * @param {string} groupId - ID do grupo
	 * @param {"welcome"|"farewell"} type - Tipo de saudação
	 * @param {Object|null} chatData - Dados do chat
	 */
	async flushAccumulatedGreetings(bot, groupId, type, chatData = null) {
		const timerKey = `${groupId}_${type}`;
		if (this.greetingTimers?.has(timerKey)) {
			clearTimeout(this.greetingTimers.get(timerKey));
			this.greetingTimers.delete(timerKey);
		}

		const group = await this.database.getGroup(groupId);
		if (!group) return;

		const state = group.greetingAccumulationState ?? {};
		const queue = Array.isArray(state[type]) ? state[type] : [];

		state[type] = [];
		state[`${type}ScheduledFor`] = null;
		state[`${type}LastSentAt`] = Date.now();
		group.greetingAccumulationState = state;
		await this.database.saveGroup(group);

		const cleanQueue = queue.filter((u) => {
			const uId = u?.id?._serialized || u?.id || (typeof u === "string" ? u : "");
			const uPhone = this.extractPhoneNumber(u);
			if (this.isSpammerWhitelisted(group, uId, uPhone)) return true;
			if (uId && this.activeSpammers.has(uId)) return false;
			if (uPhone && this.activeSpammers.has(uPhone)) return false;
			return true;
		});

		if (cleanQueue.length === 0) return;

		// Localiza bot apropriado se não fornecido ou desconectado
		let botToUse = bot;
		if (!botToUse || !botToUse.isConnected) {
			botToUse = this.getBotForGroup(groupId, state[`${type}BotId`]);
		}

		if (!botToUse) {
			this.logger.warn(
				`[greetingAccumulation] Nenhum bot conectado encontrado para enviar ${type} acumulado no grupo ${groupId}.`
			);
			return;
		}

		this.logger.info(
			`[greetingAccumulation] Enviando ${type} acumulado para ${cleanQueue.length} membro(s) no grupo ${groupId} (${group.name || "sem nome"}).`
		);

		if (type === "welcome" && group.greetings) {
			try {
				const welcomes = await this.generateGreetingMessage(botToUse, group, cleanQueue, chatData);
				if (welcomes && Array.isArray(welcomes)) {
					for (const welcome of welcomes) {
						const options = welcome.options ?? {};
						if (welcome.mentions) options.mentions = welcome.mentions;
						await botToUse.sendMessage(groupId, welcome.message, options);
					}
				}
			} catch (err) {
				this.logger.error(
					`[greetingAccumulation] Erro ao enviar boas-vindas acumuladas em ${groupId}:`,
					err
				);
			}
		} else if (type === "farewell" && group.farewells) {
			try {
				const farewells = await this.processFarewellMessage(group, cleanQueue, botToUse);
				if (farewells && Array.isArray(farewells)) {
					for (const farewell of farewells) {
						const options = farewell.options ?? {};
						if (farewell.mentions) options.mentions = farewell.mentions;
						await botToUse.sendMessage(groupId, farewell.message, options);
					}
				}
			} catch (err) {
				this.logger.error(
					`[greetingAccumulation] Erro ao enviar despedida acumulada em ${groupId}:`,
					err
				);
			}
		}
	}

	/**
	 * Restaura e agenda timers pendentes de acúmulo de saudações após reinicialização.
	 * @param {WhatsAppBot|null} bot - Instância do bot
	 */
	async initGreetingAccumulationTimers(bot = null) {
		try {
			this.greetingTimers = this.greetingTimers || new Map();
			const groups = await this.database.getGroups();
			if (!groups || !Array.isArray(groups)) return;

			const now = Date.now();
			for (const group of groups) {
				if (!group.greetingAccumulation?.enabled) continue;
				const state = group.greetingAccumulationState;
				if (!state) continue;

				for (const type of ["welcome", "farewell"]) {
					const queue = Array.isArray(state[type]) ? state[type] : [];
					if (queue.length === 0) continue;

					const timerKey = `${group.id}_${type}`;
					if (this.greetingTimers.has(timerKey)) continue;

					const scheduledFor = Number(state[`${type}ScheduledFor`] || 0);
					const remainingMs = scheduledFor - now;

					if (remainingMs <= 0) {
						this.logger.info(
							`[greetingAccumulation] Intervalo expirado em offline para ${type} no grupo ${group.id}. Agendando flush.`
						);
						setTimeout(() => {
							this.flushAccumulatedGreetings(bot, group.id, type).catch((err) =>
								this.logger.error(
									`[initGreetingAccumulationTimers] Erro ao descarregar ${type}:`,
									err
								)
							);
						}, 3000);
					} else {
						this.logger.info(
							`[greetingAccumulation] Restaurando timer de ${type} para grupo ${group.id} com restante de ${Math.round(remainingMs / 1000)}s.`
						);
						const timer = setTimeout(() => {
							this.flushAccumulatedGreetings(bot, group.id, type).catch((err) =>
								this.logger.error(
									`[initGreetingAccumulationTimers] Erro ao descarregar ${type}:`,
									err
								)
							);
						}, remainingMs);
						this.greetingTimers.set(timerKey, timer);
					}
				}
			}
		} catch (err) {
			this.logger.error("Erro ao inicializar timers de acúmulo de saudações:", err);
		}
	}

	/**
	 * Manipula alteração na configuração de acúmulo de saudações (chamado por comando ou painel).
	 * @param {Group|Object} group - Dados do grupo
	 */
	handleGreetingAccumulationConfigChange(group) {
		if (!group?.id) return;
		this.greetingTimers = this.greetingTimers || new Map();
		if (!group.greetingAccumulation?.enabled) {
			for (const type of ["welcome", "farewell"]) {
				const timerKey = `${group.id}_${type}`;
				if (this.greetingTimers.has(timerKey)) {
					clearTimeout(this.greetingTimers.get(timerKey));
					this.greetingTimers.delete(timerKey);
				}
			}
		}
		if (this.groups[group.id]) {
			this.groups[group.id].greetingAccumulation = group.greetingAccumulation;
		}
	}

	/**
	 * Gera mensagem de saudação para novos membros do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Group} group - O objeto do grupo
	 * @param {Object} user - O usuário que entrou
	 * @param {Object} chatData - Dados adicionais do chat (opcional)
	 * @returns {Promise<Array<{message: string|MessageMedia, options: Object, mentions: Array}>>} - Array de mensagens de saudação
	 */
	async generateGreetingMessage(bot, group, user, chatData = null) {
		try {
			if (!group.greetings) return [];

			// Obtém os dados completos do chat, se não fornecidos
			if (!chatData) {
				try {
					// Tenta obter o chat para mais informações
					chatData = await bot.client.getChatById(group.id);
				} catch (error) {
					this.logger.error("Erro ao obter dados do chat para saudação:", error);
				}
			}

			// Se houver múltiplos usuários, prepara os nomes
			let numeroPessoas = "";
			let pessoasEnter = "";
			let pessoasVirgula = "";
			let quantidadePessoas = 1;
			let isPlural = false;
			let baseMentions = [];

			if (Array.isArray(user)) {
				const names = user.map((u) => `@${u.id.split("@")[0]}`);
				numeroPessoas = names.join(" ");
				pessoasEnter = names.map((name) => `- ${name}`).join("\n");
				pessoasVirgula = names.join(", ");
				quantidadePessoas = user.length;
				isPlural = quantidadePessoas > 1;
				baseMentions = user.map((u) => u.id);
			} else {
				numeroPessoas = `@${user.id.split("@")[0]}` ?? "@123456780";
				pessoasEnter = `- ${numeroPessoas}`;
				pessoasVirgula = numeroPessoas;
				baseMentions = [user.id];
			}

			// Filtra tipos de greeting disponíveis
			const availableTypes = Object.keys(group.greetings).filter((type) => group.greetings[type]);

			if (availableTypes.length === 0) return [];

			// Garante que o texto seja processado primeiro, seguido das mídias
			const typePriority = ["text", "image", "video", "gif", "sticker", "audio"];
			availableTypes.sort((a, b) => {
				const ia = typePriority.indexOf(a);
				const ib = typePriority.indexOf(b);
				return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
			});

			const messagesToSend = [];

			// Função auxiliar para processar texto com variáveis
			const processText = async (text, mentionsList) => {
				if (!text) return { text: "", mentions: [] };
				let message = typeof text === "string" ? text : "";

				// Se text for objeto (legado/erro), tenta extrair texto ou ignora
				if (typeof text === "object") {
					this.logger.warn("processText recebeu um objeto, ignorando ou convertendo:", text);
					// Se tiver propriedade 'text' ou 'caption', usa
					message = text.text || text.caption || "";
					if (typeof message !== "string") message = "";
				}

				// Variáveis básicas
				message = message.replace(/{pessoa}/g, numeroPessoas);
				message = message.replace(/{pessoaEnter}/g, pessoasEnter);
				message = message.replace(/{pessoasVirgula}/g, pessoasVirgula);

				// Variáveis de grupo
				message = message.replace(/{tituloGrupo}/g, chatData?.name ?? "Grupo");
				message = message.replace(/{nomeGrupo}/g, group?.name ?? "Grupo");
				message = message.replace(/{nomePessoas}/g, numeroPessoas);
				message = message.replace(/{numeroPessoas}/g, numeroPessoas);

				// Variáveis de pluralidade
				if (isPlural) {
					message = message.replace(/{plural_S}/g, "s");
					message = message.replace(/{plural_M}/g, "m");
					message = message.replace(/{plural_s}/g, "s");
					message = message.replace(/{plural_m}/g, "m");
					message = message.replace(/{plural_esao}/g, "são");
				} else {
					message = message.replace(/{plural_S}/g, "");
					message = message.replace(/{plural_M}/g, "");
					message = message.replace(/{plural_s}/g, "");
					message = message.replace(/{plural_m}/g, "");
					message = message.replace(/{plural_esao}/g, "é");
				}

				// Processa variáveis
				const options = { mentions: [...mentionsList] };
				message = await this.variableProcessor.process(message, {
					message: false,
					group,
					options,
					bot
				});

				return { text: message, mentions: options.mentions || [] };
			};

			for (const type of availableTypes) {
				const greetingData = group.greetings[type];
				let currentMentions = [...baseMentions];

				// Se saudação de texto
				if (type === "text") {
					if (typeof greetingData === "string" && !greetingData.trim()) {
						continue;
					}
					const processed = await processText(greetingData, baseMentions); // greetingData is the string itself for text type
					if (!processed.text || !processed.text.trim()) {
						continue;
					}
					currentMentions = [...new Set([...currentMentions, ...processed.mentions])];

					messagesToSend.push({
						message: processed.text,
						options: { mentions: currentMentions },
						mentions: currentMentions
					});
				}
				// Se for mídia (image, video, audio, sticker)
				else if (greetingData && greetingData.file) {
					try {
						const storageItem = await storageService.get(greetingData.file, {
							groupId: group?.id,
							category: "greetings"
						});

						const media =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										storageItem.buffer.toString("base64"),
										storageItem.mimetype,
										require("path").basename(greetingData.file)
									)
								: {
										mimetype: storageItem.mimetype,
										data: storageItem.buffer.toString("base64"),
										filename: require("path").basename(greetingData.file),
										isMessageMedia: true
									};

						// Processa caption se houver (audio e sticker ignoram caption no envio, mas a gente processa igual)
						let caption = "";
						if (type !== "audio" && type !== "sticker") {
							const rawCaption =
								typeof greetingData.caption === "string" ? greetingData.caption : "";
							const processedCaption = await processText(rawCaption, baseMentions);
							caption = processedCaption.text;
							currentMentions = [...new Set([...currentMentions, ...processedCaption.mentions])];
						}

						// Retorna objeto pronto para sendMessage
						messagesToSend.push({
							message: media,
							options: {
								caption,
								mentions: currentMentions,
								sendAudioAsVoice: type === "audio",
								sendMediaAsSticker: type === "sticker",
								sendVideoAsGif:
									type === "gif" ||
									storageItem.mimetype === "image/gif" ||
									Boolean(greetingData.file && greetingData.file.toLowerCase().endsWith(".gif"))
							},
							mentions: currentMentions
						});
					} catch (err) {
						this.logger.error(`Erro ao carregar mídia de greeting (${greetingData.file}):`, err);
					}
				}
			}

			return messagesToSend;
		} catch (error) {
			this.logger.error("Erro ao gerar mensagem de saudação:", error);
			return [];
		}
	}

	/**
	 * Processa mensagem de despedida para membros que saem do grupo
	 * @param {Group} group - O objeto do grupo
	 * @param {Object} user - O usuário que saiu
	 * @returns {Promise<Array<{message: string|MessageMedia, options: Object, mentions: Array}>>} - Array de mensagens de despedida
	 */
	async processFarewellMessage(group, user, bot, chatData) {
		try {
			if (!group.farewells) return [];

			// Obtém os dados completos do chat, se não fornecidos
			if (!chatData) {
				try {
					// Tenta obter o chat para mais informações
					chatData = await bot.client.getChatById(group.id);
				} catch (error) {
					this.logger.error("Erro ao obter dados do chat para despedidas:", error);
				}
			}

			const availableTypes = Object.keys(group.farewells).filter((type) => group.farewells[type]);
			if (availableTypes.length === 0) return [];

			// Garante que o texto seja processado primeiro, seguido das mídias
			const typePriority = ["text", "image", "video", "gif", "sticker", "audio"];
			availableTypes.sort((a, b) => {
				const ia = typePriority.indexOf(a);
				const ib = typePriority.indexOf(b);
				return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
			});

			const messagesToSend = [];
			const users = Array.isArray(user) ? user : [user];
			const names = users.map((currentUser) => `@${currentUser.id.split("@")[0]}`);
			const pessoa = names.join(" ");
			const pessoaEnter = names.map((name) => `- ${name}`).join("\n");
			const pessoasVirgula = names.join(", ");
			const baseMentions = users.map((currentUser) => currentUser.id);

			const processText = async (text, mentionsList) => {
				if (!text) return { text: "", mentions: [] };
				let message = typeof text === "string" ? text : "";

				if (typeof text === "object") {
					message = text.text || text.caption || "";
					if (typeof message !== "string") message = "";
				}

				message = message.replace(/{pessoa}/g, pessoa);
				message = message.replace(/{pessoaEnter}/g, pessoaEnter);
				message = message.replace(/{pessoasVirgula}/g, pessoasVirgula);
				message = message.replace(/{tituloGrupo}/g, chatData?.name ?? "Grupo");

				// Processa variáveis
				const options = { mentions: [...mentionsList] };
				message = await this.variableProcessor.process(message, {
					message: false,
					group,
					options,
					bot
				});

				return { text: message, mentions: options.mentions || [] };
			};

			for (const type of availableTypes) {
				const farewellData = group.farewells[type];
				let currentMentions = [...baseMentions];

				// Se despedida de texto
				if (type === "text") {
					const processed = await processText(farewellData, baseMentions);
					currentMentions = [...new Set([...currentMentions, ...processed.mentions])];

					messagesToSend.push({
						message: processed.text,
						options: { mentions: currentMentions },
						mentions: currentMentions
					});
				}
				// Se for mídia
				else if (farewellData && farewellData.file) {
					try {
						const storageItem = await storageService.get(farewellData.file, {
							groupId: group?.id,
							category: "farewells"
						});

						const media =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										storageItem.buffer.toString("base64"),
										storageItem.mimetype,
										require("path").basename(farewellData.file)
									)
								: {
										mimetype: storageItem.mimetype,
										data: storageItem.buffer.toString("base64"),
										filename: require("path").basename(farewellData.file),
										isMessageMedia: true
									};

						let caption = "";
						if (type !== "audio" && type !== "sticker") {
							const rawCaption =
								typeof farewellData.caption === "string" ? farewellData.caption : "";
							const processedCaption = await processText(rawCaption, baseMentions);
							caption = processedCaption.text;
							currentMentions = [...new Set([...currentMentions, ...processedCaption.mentions])];
						}

						messagesToSend.push({
							message: media,
							options: {
								caption,
								mentions: currentMentions,
								sendAudioAsVoice: type === "audio",
								sendMediaAsSticker: type === "sticker",
								sendVideoAsGif:
									type === "gif" ||
									storageItem.mimetype === "image/gif" ||
									Boolean(farewellData.file && farewellData.file.toLowerCase().endsWith(".gif"))
							},
							mentions: currentMentions
						});
					} catch (err) {
						this.logger.error(`Erro ao carregar mídia de farewell (${farewellData.file}):`, err);
					}
				}
			}

			return messagesToSend;
		} catch (error) {
			this.logger.error("Erro ao processar mensagem de despedida:", error);
			return [];
		}
	}

	/**
	 * Manipula notificações gerais
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} notification - A notificação
	 */
	onNotification(bot, notification) {
		// Implementação opcional para tratar outros tipos de notificações
	}

	/**
	 * Exemplo de método que verifica permissões administrativas
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem formatada
	 * @param {string} action - A ação a ser realizada
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<boolean>} - True se a ação for permitida
	 */
	async checkPermission(bot, message, action, group) {
		try {
			// Obtém o chat diretamente da mensagem original
			const chat = await message.origin.getChat();

			// Usa o AdminUtils para verificar permissões
			const isAdmin = await this.adminUtils.isAdmin(message.author, group, chat, bot);

			if (!isAdmin) {
				this.logger.warn(
					`Usuário ${message.author} tentou realizar a ação "${action}" sem permissão`
				);

				// Notifica o usuário (opcional)
				const returnMessage = new ReturnMessage({
					chatId: message.group ?? message.author,
					content: `⛔ Você não tem permissão para realizar esta ação: ${action}`
				});
				await bot.sendReturnMessages(returnMessage, group);

				return false;
			}

			return true;
		} catch (error) {
			this.logger.error(`Erro ao verificar permissões para ação "${action}":`, error);
			return false;
		}
	}
	/**
	 * Retorna a lista de grupos fixos monitorados contra spammers
	 * @returns {string[]}
	 */
	getFixedSpamGroups() {
		return [
			process.env.GRUPO_INTERACAO,
			process.env.GRUPO_PESCA,
			process.env.GRUPO_DOWNLOADS,
			process.env.GRUPO_STICKERS
		].filter(Boolean);
	}

	/**
	 * Verifica se o grupo é um dos grupos fixos protegidos contra spammers
	 * @param {string} groupId - ID do grupo
	 * @returns {boolean}
	 */
	isFixedSpamGroup(groupId) {
		if (!groupId) return false;
		const fixedGroups = this.getFixedSpamGroups();
		return fixedGroups.includes(groupId);
	}

	/**
	 * Verifica se o grupo é monitorado contra spammers (grupos fixos ou com banirSpammers ativado)
	 * @param {string} groupId - ID do grupo
	 * @param {Group} [group] - Objeto do grupo (opcional)
	 * @returns {boolean}
	 */
	isSpamMonitoredGroup(groupId, group = null) {
		if (!groupId) return false;
		if (this.isFixedSpamGroup(groupId)) return true;
		const grp = group || this.groups[groupId];
		return !!grp?.banirSpammers;
	}

	/**
	 * Verifica se o usuário está na whitelist de spammers permitidos do grupo
	 * @param {Group} group - Objeto do grupo
	 * @param {string} userId - ID ou JID do usuário
	 * @param {string} [phone] - Telefone do usuário
	 * @returns {boolean}
	 */
	isSpammerWhitelisted(group, userId, phone = "") {
		if (!group || !Array.isArray(group.spammerWhitelist) || group.spammerWhitelist.length === 0) {
			return false;
		}
		const cleanPhone = phone ? String(phone).replace(/\D/g, "") : "";
		const cleanUserId = userId ? String(userId).split("@")[0].replace(/\D/g, "") : "";

		return group.spammerWhitelist.some((allowed) => {
			const cleanAllowed = String(allowed).replace(/\D/g, "");
			if (!cleanAllowed) return false;
			return cleanAllowed === cleanPhone || cleanAllowed === cleanUserId;
		});
	}

	/**
	 * Extrai o número de telefone celular real de um usuário, participante ou JID.
	 * Retorna null se for um LID (@lid) ou se o número real não puder ser determinado.
	 * O banimento por DDI NUNCA deve ocorrer usando um LID.
	 * @param {Object|string} userOrJid
	 * @returns {string|null}
	 */
	extractPhoneNumber(userOrJid) {
		if (!userOrJid) return null;

		if (typeof userOrJid === "string") {
			const str = userOrJid.trim();
			if (str.endsWith("@lid") || str.includes("@lid") || str.endsWith("@g.us")) {
				return null;
			}
			if (str.endsWith("@s.whatsapp.net") || str.endsWith("@c.us")) {
				const num = str.split("@")[0].replace(/\D/g, "");
				return num || null;
			}
			// Se for apenas dígitos ou formato internacional (+55...) sem @lid
			const num = str.replace(/\D/g, "");
			return num || null;
		}

		if (typeof userOrJid === "object") {
			// Prioriza phoneNumber explícito se não for LID
			if (userOrJid.phoneNumber && typeof userOrJid.phoneNumber === "string") {
				const pn = userOrJid.phoneNumber.trim();
				if (!pn.includes("@lid")) {
					const clean = pn.split("@")[0].replace(/\D/g, "");
					if (clean) return clean;
				}
			}

			// Verifica se o ID principal é de telefone (@s.whatsapp.net ou @c.us)
			const idStr = userOrJid.id?._serialized || userOrJid.id || "";
			if (typeof idStr === "string" && !idStr.includes("@lid") && !idStr.includes("@g.us")) {
				if (idStr.endsWith("@s.whatsapp.net") || idStr.endsWith("@c.us")) {
					const clean = idStr.split("@")[0].replace(/\D/g, "");
					if (clean) return clean;
				}
			}

			// Se tiver campo .number, só confia se idStr NÃO for @lid
			if (userOrJid.number && typeof userOrJid.number === "string") {
				const numStr = userOrJid.number.trim();
				if (!numStr.includes("@lid") && (!idStr || !idStr.includes("@lid"))) {
					const clean = numStr.split("@")[0].replace(/\D/g, "");
					if (clean) return clean;
				}
			}
		}

		return null;
	}

	/**
	 * Log estruturado simples de banimento ou detecção de spammer
	 * @param {Object} params
	 * @param {string} params.groupId - ID do grupo
	 * @param {string} [params.groupName] - Nome do grupo
	 * @param {string} params.userId - JID ou LID do usuário
	 * @param {string} [params.phone] - Telefone celular resolvido
	 * @param {string} [params.name] - Pushname / Nome do usuário
	 * @param {string} params.reason - Motivo do ban (DDI_62, DDI_63, DDI_380, Nome_MI, Spammer_Ativo_Cache)
	 * @param {string} [params.step] - Step em que foi detectado (instant, 1s, 5s, scan, leave)
	 * @param {string} [params.action] - Ação executada (Removido & Boas-Vindas Suprimidas, Removido, etc.)
	 */
	logSpammerBan({
		groupId,
		groupName,
		userId,
		phone,
		name,
		reason,
		step = null,
		action = "Removido"
	}) {
		const groupDesc = `"${groupName || "sem nome"}" (${groupId || "desconhecido"})`;
		const userDesc = userId || "desconhecido";
		const telDesc = phone || "LID-sem-PN";
		const nameDesc = `"${name || "sem nome"}"`;
		const stepDesc = step ? ` | Step: ${step}` : "";
		this.logger.warn(
			`[SPAMMER_BAN] 🚫 Grupo: ${groupDesc} | User: ${userDesc} | Tel: ${telDesc} | Nome: ${nameDesc} | Motivo: ${reason}${stepDesc} | Ação: ${action}`
		);
	}

	/**
	 * Determina a descrição textual do motivo pelo qual o usuário é considerado spammer
	 * @param {Object|string} user
	 * @param {string} [phone]
	 * @param {string} [name]
	 * @returns {string}
	 */
	getSpammerReason(user, phone = null, name = null) {
		const userName = name || this.extractUserName(user);
		if (userName && this.isSpammerName(userName)) {
			return `Nome_MI (${userName.trim()})`;
		}

		const cleanPhone = phone || this.extractPhoneNumber(user);
		if (cleanPhone) {
			if (cleanPhone.startsWith("62")) return "DDI_62";
			if (cleanPhone.startsWith("63")) return "DDI_63";
			if (cleanPhone.startsWith("380")) return "DDI_380";
		}

		const userId = typeof user === "string" ? user : user?.id?._serialized || user?.id || "";
		if (this.isKnownSpammer(cleanPhone) || this.isKnownSpammer(userId)) {
			return "Known_Spammer";
		}

		if (
			(userId && this.activeSpammers.has(userId)) ||
			(cleanPhone && this.activeSpammers.has(cleanPhone))
		) {
			return "Spammer_Ativo_Cache";
		}

		return "Prefixo_Spammer";
	}

	/**
	 * Extrai o nome de exibição / pushname de um usuário ou participante
	 * @param {Object|string} userOrParticipant
	 * @returns {string}
	 */
	extractUserName(userOrParticipant) {
		if (!userOrParticipant || typeof userOrParticipant === "string") return "";
		return (
			userOrParticipant.name ||
			userOrParticipant.pushname ||
			userOrParticipant.pushName ||
			userOrParticipant.displayName ||
			userOrParticipant.verifiedName ||
			userOrParticipant.authorName ||
			""
		);
	}

	/**
	 * Verifica se o nome do usuário segue o padrão de spammer: MI seguido de 3 a 8 dígitos
	 * Exemplos: MI523508, MI123456
	 * @param {string} name
	 * @returns {boolean}
	 */
	isSpammerName(name) {
		if (!name || typeof name !== "string") return false;
		const clean = name.trim();
		return /^MI\s*\d{3,8}$/i.test(clean);
	}

	/**
	 * Verifica se o telefone possui prefixo de spammer (62, 63 ou 380).
	 * NUNCA deve retornar true para LIDs (@lid) ou IDs que não sejam números de celular.
	 * @param {string} phone
	 * @returns {boolean}
	 */
	isSpammerPrefix(phone) {
		if (!phone) return false;
		const str = String(phone).trim();
		if (str.endsWith("@lid") || str.includes("@lid") || str.endsWith("@g.us")) {
			return false;
		}
		const clean = str.split("@")[0].replace(/\D/g, "");
		if (!clean) return false;
		return clean.startsWith("63") || clean.startsWith("62") || clean.startsWith("380");
	}

	/**
	 * Verifica se o telefone ou JID/LID está cadastrado na lista persistente de known spammers
	 * @param {string} phoneOrId
	 * @returns {boolean}
	 */
	isKnownSpammer(phoneOrId) {
		if (!phoneOrId || !this.knownSpammers) return false;
		const str = String(phoneOrId).trim();
		const pure = str.split("@")[0].replace(/\D/g, "");
		if (pure && this.knownSpammers.has(pure)) return true;
		if (this.knownSpammers.has(str)) return true;
		return false;
	}

	/**
	 * Carrega a lista persistente de known spammers do banco de dados
	 */
	async loadKnownSpammers() {
		try {
			if (!this.database || typeof this.database.getKnownSpammers !== "function") return;
			const list = await this.database.getKnownSpammers();
			if (Array.isArray(list)) {
				this.knownSpammers = new Set(list.map((r) => r.number));
				this.logger.info(
					`[EventHandler] ${this.knownSpammers.size} known spammers carregados do banco.`
				);
			}
		} catch (err) {
			this.logger.error("Erro ao carregar known spammers:", err);
		}
	}

	/**
	 * Adiciona um número aos known spammers em memória e banco de dados
	 */
	async addKnownSpammer(phoneNumber, reason = "Manual", addedBy = null) {
		const clean = String(phoneNumber).replace(/\D/g, "");
		if (!clean) return false;
		if (!this.knownSpammers) this.knownSpammers = new Set();
		this.knownSpammers.add(clean);
		return this.database.addKnownSpammer(clean, reason, addedBy);
	}

	/**
	 * Remove um número dos known spammers em memória e banco de dados
	 */
	async removeKnownSpammer(phoneNumber) {
		const clean = String(phoneNumber).replace(/\D/g, "");
		if (!clean) return false;
		if (this.knownSpammers) this.knownSpammers.delete(clean);
		return this.database.removeKnownSpammer(clean);
	}

	/**
	 * Tenta resolver o número de telefone real de um usuário/spammer,
	 * consultando sucessivamente:
	 * 1. extractPhoneNumber (caso já seja telefone ou objeto com telefone real)
	 * 2. Propriedade phoneNumber / phone / number no objeto user
	 * 3. Mapa interno de spammers conhecidos (spammerPhoneMap)
	 * 4. bot.getPnFromLid (inclusive cache de LID <-> PN do bot)
	 * 5. chat.participants (se o objeto chat for fornecido)
	 * 6. bot.getContactDetails / getContactById (se disponível)
	 *
	 * @param {Object} bot - Instância do bot
	 * @param {Object|string} user - Objeto de usuário ou JID/LID
	 * @param {Object} [chat] - Dados do chat/grupo
	 * @returns {Promise<string|null>} - Número de telefone limpo (apenas dígitos) ou null
	 */
	async resolveSpammerPhone(bot, user, chat = null) {
		if (!user) return null;

		// 1. Telefone direto (se não for LID)
		const directPhone = this.extractPhoneNumber(user);
		if (directPhone) return directPhone;

		// 2. Propriedades explícitas no objeto user
		if (typeof user === "object") {
			const cand = user.phoneNumber || user.phone || user.number;
			if (cand) {
				const candPhone = this.extractPhoneNumber(cand);
				if (candPhone) return candPhone;
			}
		}

		const userId = typeof user === "string" ? user : user.id?._serialized || user.id || "";
		if (!userId) return null;

		const strId = String(userId).trim();
		const pure = strId.split(/[@:]/)[0].replace(/\D/g, "");

		// 3. Consulta mapa interno de spammers registrados
		if (this.spammerPhoneMap.has(strId)) return this.spammerPhoneMap.get(strId);
		if (pure && this.spammerPhoneMap.has(pure)) return this.spammerPhoneMap.get(pure);
		if (pure && this.spammerPhoneMap.has(`${pure}@lid`))
			return this.spammerPhoneMap.get(`${pure}@lid`);

		// 4. Tenta obter pelo bot.getPnFromLid
		if (bot && typeof bot.getPnFromLid === "function") {
			try {
				const resPn = bot.getPnFromLid(strId, chat);
				if (resPn && typeof resPn === "string" && !resPn.includes("@lid")) {
					const clean = resPn.split("@")[0].replace(/\D/g, "");
					if (clean) {
						this.spammerPhoneMap.set(strId, clean);
						if (pure) this.spammerPhoneMap.set(pure, clean);
						return clean;
					}
				}
			} catch (e) {
				// Ignora erro
			}
		}

		// 5. Procura no chat.participants se fornecido
		if (chat) {
			const participants = chat.Participants || chat.participants || [];
			const p = participants.find(
				(part) =>
					part.lid === strId ||
					part.id?._serialized === strId ||
					part.id === strId ||
					part.LID === strId ||
					(pure &&
						((part.lid && String(part.lid).startsWith(pure)) ||
							(part.LID && String(part.LID).startsWith(pure)) ||
							(part.id?._serialized && String(part.id._serialized).startsWith(pure))))
			);
			if (p) {
				const pPhone =
					this.extractPhoneNumber(p) ||
					this.extractPhoneNumber(p.phoneNumber) ||
					this.extractPhoneNumber(p.PhoneNumber);
				if (pPhone) {
					this.spammerPhoneMap.set(strId, pPhone);
					if (pure) this.spammerPhoneMap.set(pure, pPhone);
					return pPhone;
				}
			}
		}

		// 6. Consulta bot.getContactDetails / getContactById
		if (bot && (bot.getContactDetails || bot.client?.getContactById)) {
			try {
				const contact = bot.getContactDetails
					? await bot.getContactDetails(strId)
					: await bot.client.getContactById(strId);
				if (contact) {
					const cPhone =
						this.extractPhoneNumber(contact) ||
						this.extractPhoneNumber(contact.phoneNumber) ||
						this.extractPhoneNumber(contact.number);
					if (cPhone) {
						this.spammerPhoneMap.set(strId, cPhone);
						if (pure) this.spammerPhoneMap.set(pure, cPhone);
						return cPhone;
					}
				}
			} catch (e) {
				// Ignora erro
			}
		}

		return null;
	}

	/**
	 * Registra um spammer no Set de spammers ativos e estende a janela de monitoramento
	 * @param {string} userId - ID ou JID do spammer
	 * @param {string} [phone] - Telefone do spammer
	 * @param {string} [lid] - LID do spammer
	 */
	registerSpammer(userId, phone, lid) {
		const items = [userId, phone, lid].filter(Boolean);
		for (const item of items) {
			const str = String(item);
			this.activeSpammers.add(str);
			// Não adiciona os dígitos puros de um LID para não colidir com números de celular
			if (!str.endsWith("@lid") && !str.includes("@lid")) {
				const clean = str.split("@")[0].replace(/\D/g, "");
				if (clean) this.activeSpammers.add(clean);
			}
		}

		// Mapeia identificadores (inclusive LID) para o telefone celular real
		const cleanPhone =
			(phone && this.extractPhoneNumber(phone)) ||
			(userId && !String(userId).includes("@lid") && this.extractPhoneNumber(userId)) ||
			null;

		if (cleanPhone) {
			for (const item of items) {
				const str = String(item);
				this.spammerPhoneMap.set(str, cleanPhone);
				const pure = str.split("@")[0].replace(/\D/g, "");
				if (pure) {
					this.spammerPhoneMap.set(pure, cleanPhone);
					if (str.endsWith("@lid") || str.includes("@lid")) {
						this.spammerPhoneMap.set(`${pure}@lid`, cleanPhone);
					}
				}
			}
		}

		this.spammerActiveWindowUntil = Date.now() + 5 * 60 * 1000;

		setTimeout(
			() => {
				for (const item of items) {
					const str = String(item);
					this.activeSpammers.delete(str);
					if (!str.endsWith("@lid") && !str.includes("@lid")) {
						const clean = str.split("@")[0].replace(/\D/g, "");
						if (clean) this.activeSpammers.delete(clean);
					}
					this.spammerPhoneMap.delete(str);
					const pure = str.split("@")[0].replace(/\D/g, "");
					if (pure) {
						this.spammerPhoneMap.delete(pure);
						this.spammerPhoneMap.delete(`${pure}@lid`);
					}
				}
			},
			5 * 60 * 1000
		);
	}

	/**
	 * Verifica se o usuário (ou algum na lista) é considerado spammer
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object|Array|string} user - Usuário ou lista de usuários
	 * @param {string} groupId - ID do grupo
	 * @param {Object} [chat] - Dados do chat (opcional)
	 * @param {Group} [group] - Objeto do grupo (opcional)
	 * @returns {Promise<boolean>}
	 */
	async isSpammerUser(bot, user, groupId, chat = null, group = null) {
		if (!user) return false;
		const grp =
			group || this.groups[groupId] || (await this.database?.getGroup(groupId).catch(() => null));
		const isMonitored = this.isSpamMonitoredGroup(groupId, grp);
		if (!isMonitored) return false;

		const users = Array.isArray(user) ? user : [user];

		for (const u of users) {
			const userId = u?.id?._serialized || u?.id || (typeof u === "string" ? u : "");
			const isLid = Boolean(userId && (userId.endsWith("@lid") || userId.includes("@lid")));

			// Extrai telefone real com segurança (retorna null se for LID)
			const cleanPhone =
				this.extractPhoneNumber(u) || (isLid ? null : this.extractPhoneNumber(userId));

			// Extrai nome do usuário
			const userName = this.extractUserName(u);

			// Se estiver na whitelist do grupo, ignora
			if (this.isSpammerWhitelisted(grp, userId, cleanPhone)) {
				continue;
			}

			// 1. Está no Set de spammers ativos?
			if (
				(userId && this.activeSpammers.has(userId)) ||
				(cleanPhone && this.activeSpammers.has(cleanPhone))
			) {
				return true;
			}

			// 1.5. Está no banco de spammers conhecidos (known_spammers)?
			if (
				(cleanPhone && this.isKnownSpammer(cleanPhone)) ||
				(userId && this.isKnownSpammer(userId))
			) {
				return true;
			}

			// 2. Checa se o nome do usuário segue o padrão MI### (3 a 8 números)
			if (this.isSpammerName(userName)) {
				return true;
			}

			// 3. Checa prefixo de spammer no telefone celular real (62, 63, 380)
			// JAMAIS testa se cleanPhone for nulo ou proveniente de LID
			if (cleanPhone && this.isSpammerPrefix(cleanPhone)) {
				return true;
			}

			// 4. Se for LID ou o telefone/nome não tiver sido obtido, tenta buscar via chat.participants ou bot
			if (isLid || !cleanPhone || !userName) {
				let participantPhone = null;
				let participantName = null;

				if (chat) {
					const participants = chat.Participants || chat.participants || [];
					const p = participants.find(
						(part) =>
							part.lid === userId ||
							part.id?._serialized === userId ||
							part.id === userId ||
							(cleanPhone &&
								(part.phoneNumber === cleanPhone ||
									(part.id?._serialized || part.id || "").startsWith(cleanPhone)))
					);
					if (p) {
						participantPhone = this.extractPhoneNumber(p);
						participantName = this.extractUserName(p);
					}
				}

				if (participantName && this.isSpammerName(participantName)) {
					this.registerSpammer(userId, participantPhone, isLid ? userId : null);
					return true;
				}

				if (participantPhone) {
					if (this.isSpammerWhitelisted(grp, userId, participantPhone)) {
						continue;
					}
					if (this.isSpammerPrefix(participantPhone) || this.isKnownSpammer(participantPhone)) {
						this.registerSpammer(userId, participantPhone, isLid ? userId : null);
						return true;
					}
				}

				// Se ainda não achou nem nome nem telefone do LID, tenta contato via bot
				if (
					(!participantPhone || !participantName) &&
					(bot?.getContactDetails || bot?.client?.getContactById)
				) {
					try {
						const contact = bot.getContactDetails
							? await bot.getContactDetails(userId)
							: await bot.client.getContactById(userId);

						if (contact) {
							const cName = this.extractUserName(contact);
							const cPhone = this.extractPhoneNumber(contact);
							if (this.isSpammerName(cName)) {
								this.registerSpammer(userId, cPhone || participantPhone, isLid ? userId : null);
								return true;
							}
							if (cPhone) {
								if (this.isSpammerWhitelisted(grp, userId, cPhone)) {
									continue;
								}
								if (this.isSpammerPrefix(cPhone) || this.isKnownSpammer(cPhone)) {
									this.registerSpammer(userId, cPhone, isLid ? userId : null);
									return true;
								}
							}
						}
					} catch (e) {
						// Ignora erro
					}
				}
			}
		}

		return false;
	}

	async checkAutoBanSpammers(bot, chat) {
		if (!chat || !chat.id) return [];
		const chatId = chat.id?._serialized || chat.id;
		if (!chatId) return [];
		//this.logger.debug(`[checkAutoBanSpammers][${chatId}]`, { fixedGroups });
		const group = this.groups[chatId] || (await this.database?.getGroup(chatId).catch(() => null));
		if (!this.isSpamMonitoredGroup(chatId, group)) return [];

		const participants = chat.Participants || chat.participants || [];

		const spammers = participants.filter((p) => {
			const pId = p.id?._serialized || p.id || "";
			const phone = this.extractPhoneNumber(p);
			const name = this.extractUserName(p);

			if (this.isSpammerWhitelisted(group, pId, phone)) {
				return false;
			}

			// 1. Está no Set de spammers ativos?
			if ((pId && this.activeSpammers.has(pId)) || (phone && this.activeSpammers.has(phone))) {
				return true;
			}

			// 1.5. Está no banco de spammers conhecidos (known_spammers)?
			if ((phone && this.isKnownSpammer(phone)) || (pId && this.isKnownSpammer(pId))) {
				return true;
			}

			// 2. Nome de spammer MI### (3 a 8 dígitos)
			if (this.isSpammerName(name)) {
				return true;
			}

			// 3. Prefixo de spammer (62, 63, 380) no telefone celular REAL
			// NUNCA valida se for LID ou se phone for nulo
			if (phone && this.isSpammerPrefix(phone)) {
				return true;
			}

			return false;
		});

		//this.logger.debug(`[checkAutoBanSpammers][${chatId}]`, { participants, spammers });

		if (spammers.length > 0) {
			const spammersJids = spammers.map((s) => {
				// Prioritize the phone number JID (@s.whatsapp.net) over LID
				const cleanPhone = this.extractPhoneNumber(s);
				if (cleanPhone) {
					return `${cleanPhone}@s.whatsapp.net`;
				}
				const sId = s.id?._serialized || s.id || "";
				if (sId.includes("@")) return sId;
				return `${sId}@s.whatsapp.net`;
			});
			this.logger.info(
				`[checkAutoBanSpammers] Detectados ${spammers.length} spammers no grupo ${chatId}`,
				{
					spammersJids
				}
			);

			// Ativa a janela de monitoramento intenso por 5 minutos e registra no Set
			for (const spammer of spammers) {
				const sId = spammer.id?._serialized || spammer.id || "";
				const sPhone =
					this.extractPhoneNumber(spammer) ||
					this.extractPhoneNumber(spammer.phoneNumber) ||
					this.extractPhoneNumber(spammer.PhoneNumber);
				const sLid = spammer.lid || spammer.LID || (sId.endsWith("@lid") ? sId : null);
				const sName = this.extractUserName(spammer);
				const reason = this.getSpammerReason(spammer, sPhone, sName);

				this.registerSpammer(sId, sPhone, sLid);

				this.logSpammerBan({
					groupId: chatId,
					groupName: chat.name || group?.name,
					userId: sId,
					phone: sPhone,
					name: sName,
					reason,
					step: "scan",
					action: "Removido via Scan do Grupo"
				});
			}

			// Remove do grupo
			await bot.removeFromGroup(chatId, spammersJids);

			// Se for comunidade, remove da comunidade também
			const communityJid = chat.linkedParentJid;
			if (communityJid) {
				this.logger.info(`[checkAutoBanSpammers] Removendo spammers da comunidade ${communityJid}`);
				await bot.removeFromCommunity(communityJid, spammersJids);
			}

			return spammersJids;
		}

		return [];
	}

	/**
	 * Verifica se a mensagem recebida é de um spammer durante a janela ativa de prevenção
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem recebida
	 * @returns {Promise<boolean>} - True se a mensagem for de spammer e foi apagada
	 */
	async checkSpammerMessage(bot, message) {
		if (!message.group) {
			return false;
		}

		const group =
			this.groups[message.group] ||
			(await this.database?.getGroup(message.group).catch(() => null));
		if (!this.isSpamMonitoredGroup(message.group, group)) {
			return false;
		}

		if (
			this.isSpammerWhitelisted(group, message.author) ||
			(message.authorAlt && this.isSpammerWhitelisted(group, message.authorAlt))
		) {
			return false;
		}

		const now = Date.now();
		const isWindowActive = now < this.spammerActiveWindowUntil;

		// Se a janela ativa estiver desativada e não houver spammers específicos na lista, não faz nada
		if (!isWindowActive && this.activeSpammers.size === 0) {
			return false;
		}

		const authorPhone = this.extractPhoneNumber(message.author);
		const authorAltPhone = this.extractPhoneNumber(message.authorAlt);
		const authorName = this.extractUserName(message);

		// Verifica se o autor ou authorAlt é spammer
		const isSpammer =
			this.activeSpammers.has(message.author) ||
			(message.authorAlt && this.activeSpammers.has(message.authorAlt)) ||
			(authorPhone && this.activeSpammers.has(authorPhone)) ||
			(authorAltPhone && this.activeSpammers.has(authorAltPhone)) ||
			this.isSpammerName(authorName) ||
			(isWindowActive &&
				((authorPhone && this.isSpammerPrefix(authorPhone)) ||
					(authorAltPhone && this.isSpammerPrefix(authorAltPhone))));

		if (isSpammer) {
			this.logger.warn(
				`[SpamPrevention] Janela ativa: ${isWindowActive ? "SIM" : "NÃO"}. Deletando mensagem de spammer ${message.author} no grupo ${message.group}`
			);
			if (message.key) {
				await bot.deleteMessageByKey(message.key).catch((err) => {
					this.logger.error("Erro ao deletar mensagem de spammer:", err);
				});
			}
			return true;
		}

		return false;
	}

	/**
	 * Manipula evento de alteração de configuração do grupo (como fechar/abrir)
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} data - Dados do evento
	 */
	onGroupSettingsUpdate(bot, data) {
		this.processGroupSettingsUpdate(bot, data).catch((error) => {
			this.logger.error("Erro em processGroupSettingsUpdate:", error);
		});
	}

	async processGroupSettingsUpdate(bot, data) {
		const { groupId, announce, sender } = data;
		const senderPhone = sender ? sender.split("@")[0] : "desconhecido";

		this.logger.info(
			`[processGroupSettingsUpdate] Grupo ${groupId} atualizado. announce=${announce}, alterado por ${senderPhone}`
		);

		// Carrega ou obtém o grupo
		const groupData = await this.getOrCreateGroup(groupId, null, bot.prefix, null, bot);
		const group = groupData.group;

		// Se a alteração foi feita pelo próprio bot (enquanto executa os comandos abir/fechar), não precisamos reenviar notificação
		const isMe = senderPhone === bot.phoneNumber;
		if (isMe) {
			this.logger.debug(
				`[processGroupSettingsUpdate] Alteração feita pelo próprio bot. Ignorando notificação de repetição.`
			);
			return;
		}

		// Verifica se a notificação está ativada para o estado correspondente
		if (announce && !group.notificaGrupoFechado) {
			this.logger.debug(
				`[processGroupSettingsUpdate] Notificação de grupo fechado desativada para o grupo ${groupId}.`
			);
			return;
		}
		if (!announce && !group.notificaGrupoAberto) {
			this.logger.debug(
				`[processGroupSettingsUpdate] Notificação de grupo aberto desativada para o grupo ${groupId}.`
			);
			return;
		}

		// Notifica no grupo sobre a alteração (sem expor quem alterou, usando bold no status)
		const statusMsg = announce
			? "🔒 *Grupo fechado.* Apenas administradores podem enviar mensagens agora."
			: "🔓 *Grupo aberto.* Todos os participantes podem enviar mensagens agora.";

		const returnMsg = new ReturnMessage({
			chatId: groupId,
			content: statusMsg
		});

		await bot.sendReturnMessages(returnMsg, group);
	}

	/**
	 * Obtém a instância única do EventHandler
	 * @returns {EventHandler}
	 */
	static getInstance() {
		if (!EventHandler.instance) {
			EventHandler.instance = new EventHandler();
		}
		return EventHandler.instance;
	}
}

function formatLeaveRecentMessages(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return "";
	const lines = [];
	for (const msg of messages.slice(-15)) {
		if (!msg || typeof msg.text !== "string") continue;
		const cleanText = msg.text.replace(/\s+/g, " ").trim();
		if (!cleanText) continue;
		const truncated = cleanText.length > 100 ? `${cleanText.slice(0, 97)}...` : cleanText;
		const author = msg.author || "Desconhecido";
		let dateStr = "??/??/???? ??:??";
		if (msg.timestamp) {
			const d = new Date(msg.timestamp);
			if (!Number.isNaN(d.getTime())) {
				const pad = (n) => String(n).padStart(2, "0");
				dateStr = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
			}
		}
		lines.push(`[${dateStr}] ${author}: ${truncated}`);
	}
	if (lines.length === 0) return "";
	return `\n💬 *Últimas mensagens antes da remoção:*\n${lines.join("\n")}`;
}

module.exports = EventHandler;
