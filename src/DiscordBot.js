/*
  90% VIBE CODED!!! Apenas pela zuera, tem muita coisa que não faz sentido algum
*/
const {
	AttachmentBuilder,
	PermissionsBitField,
	MessageFlags,
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	Events,
	GatewayDispatchEvents
} = require("discord.js");
const axios = require("axios");
const mime = require("mime-types");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { randomBytes } = require("crypto");
const { promisify } = require("util");

const DiscordApiClient = require("./services/DiscordApiClient");
const CacheManager = require("./services/CacheManager");
const ReturnMessage = require("./models/ReturnMessage");
const ReactionsHandler = require("./ReactionsHandler");
const LLMService = require("./services/LLMService");
const MentionHandler = require("./MentionHandler");
const AdminUtils = require("./utils/AdminUtils");
const InviteSystem = require("./InviteSystem");
const StreamSystem = require("./StreamSystem");
const Database = require("./utils/Database");
const LoadReport = require("./LoadReport");
const Logger = require("./utils/Logger");
const SkipGroups = require("./utils/SkipGroups");
const ProfileStatusScheduler = require("./services/ProfileStatusScheduler");
const storageService = require("./services/StorageService");
const AccountLinkService = require("./services/AccountLinkService");
const {
	generateAutomaticButtons,
	normalizeButtonRows,
	rewriteCommandPrefix
} = require("./utils/InteractiveButtonsHelper");
const {
	DISCORD_LIMITS,
	buildDiscordButtonSpecs,
	decodeCustomId,
	paginateText
} = require("./utils/DiscordButtonsHelper");

// Utils
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const writeFileAsync = promisify(fs.writeFile);
const readFileAsync = promisify(fs.readFile);
const unlinkAsync = promisify(fs.unlink);

// Tamanho de cada página quando um menu interativo excede o limite de 2000 caracteres do Discord
const DISCORD_MENU_PAGE_LENGTH = 1800;

class DiscordBot {
	constructor(options) {
		if (!options.discordToken) {
			throw new Error("DiscordBot: 'discordToken' is required.");
		}

		this.id = options.id;
		this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
		this.eventHandler = options.eventHandler;
		this.prefix = options.prefix || process.env.DEFAULT_PREFIX || "!";
		this.logger = new Logger(`bot-discord-${this.id}`);
		this.accountLinkService = AccountLinkService.getInstance();
		this.debugEvents = options.debugEvents ?? process.env.DISCORD_DEBUG_EVENTS === "true";

		// Opções específicas do Discord
		this.useDiscord = true;
		this.discordToken = options.discordToken;
		this.apiClient = new DiscordApiClient(this.discordToken);
		this.discordClient = this.apiClient.getClient();

		// Opções existentes adaptadas
		this.nomeExibir = options.nomeExibir;
		this.sendJoinInfo = options.sendJoinInfo !== undefined ? Boolean(options.sendJoinInfo) : true;
		this.phoneNumber = null; // Will be set when ready
		this.pvAI = options.pvAI !== undefined ? options.pvAI : true;
		this.ignorePV = options.ignorePV || false;
		this.updateStatus = options.updateStatus ?? true;
		this.aiPersonality = options.aiPersonality ?? "";
		this.extras = options.extras || {};
		this.grupoLogs = options.grupoLogs; // Espera-se um Channel ID
		this.dossieGroups =
			options.dossieGroups ??
			this.grupoLogs ??
			process.env.GRUPO_DOSSIES_DISCORD ??
			process.env.GRUPO_LOGS_DISCORD;
		this.grupoAvisos = options.grupoAvisos; // Espera-se um Channel ID
		this.linkAvisos = options.linkAvisos ?? process.env.LINK_GRUPO_AVISOS;
		this.linkGrupao = options.linkGrupao ?? process.env.LINK_GRUPO_INTERACAO;
		this.linkComunidade = options.linkComunidade ?? process.env.LINK_COMUNIDADE;

		this.version = "Discord";
		this.wwebversion = require("discord.js").version;

		// --- Caches e Handlers (mantidos para compatibilidade) ---
		this.redisURL = options.redisURL;
		this.redisDB = options.redisDB ?? 1; // Usar um DB diferente do Whatsgo para evitar conflitos
		this.redisTTL = options.redisTTL ?? 604800;
		this.maxCacheSize = 1000;

		this.skipGroupInfo = [];
		this.streamIgnoreGroups = [];

		this.messageCache = [];
		this.contactCache = [];
		this.sentMessagesCache = [];
		this.cacheManager = CacheManager.getInstance(
			this.redisURL,
			this.redisDB,
			this.redisTTL,
			this.maxCacheSize
		);

		this.database = Database.getInstance();
		this.isConnected = false;
		this.safeMode =
			options.safeMode !== undefined ? options.safeMode : process.env.SAFE_MODE === "true";

		this.whitelist = options.whitelistPV || [];

		this.mentionHandler = new MentionHandler();
		this.lastMessageReceived = Date.now();
		this.startupTime = Date.now();

		this.loadReport = new LoadReport(this);
		this.reactionHandler = new ReactionsHandler();
		this.llmService = LLMService.getInstance();
		this.adminUtils = AdminUtils.getInstance();

		// --- Placeholders para sistemas não aplicáveis ---
		this.inviteSystem = new InviteSystem(this); // Pode ser adaptado no futuro

		if (process.env.DISABLE_ACTIVITY !== "true") {
			this.streamSystem = StreamSystem.getInstance();
			this.streamSystem.registerBot(this);
			this.streamSystem.initialize();
		} else {
			this.streamSystem = null;
		}

		// --- Client Fake para manter a compatibilidade ---
		this.client = {
			getChatById: (arg) => this.getChatDetails(arg),
			getContactById: (arg) => this.getContactDetails(arg),
			getInviteInfo: (arg) => this.inviteInfo(arg),
			getMessageById: async (messageId) => this.recoverMsgFromCache(messageId),
			setStatus: (arg) => this.updateProfileStatus(arg),
			getProfilePictureUrl: (arg) => this.getProfilePictureUrl(arg),
			// Funções não aplicáveis
			leaveGroup: (arg) => this.leaveGroup(arg),
			setProfilePicture: (arg) => this.updateProfilePicture(arg),
			setPrivacySettings: (arg) => this.updatePrivacySettings(arg),
			acceptInvite: (arg) => this.acceptInviteCode(arg),
			sendPresenceUpdate: async () => true,
			info: {
				wid: {
					_serialized: this.discordClient.user ? this.discordClient.user.id : "discord-bot",
					user: this.discordClient.user ? this.discordClient.user.id : "discord-bot"
				}
			}
		};
	}

	async initialize() {
		this.logger.info(`[${this.id}] Initializing Discord bot...`);
		this.database.registerBotInstance(this);
		ProfileStatusScheduler.getInstance().registerBot(this);
		this.startupTime = Date.now();
		this.lastMessageReceived = Date.now();

		await this._loadSkipGroupInfo();

		this.logger.info("Registering Discord event listeners...");

		this.discordClient.on("ready", async () => {
			this.discordBotId = this.discordClient.user.id;
			this.phoneNumber = this.discordBotId;
			// Update fake client info now that we have the real user id
			this.client.info.wid._serialized = this.discordBotId;
			this.client.info.wid.user = this.discordBotId;
			this.logger.info(
				`>>> SUCESSO! Bot ${this.id} (${this.discordClient.user.tag}) está conectado ao Discord! (ID: ${this.discordBotId}) <<<`
			);

			// Sincroniza membros de todas as guildas para popular o cache
			try {
				for (const guild of this.discordClient.guilds.cache.values()) {
					await guild.members.fetch().catch((e) => {
						this.logger.warn(
							`[${this.id}] Não foi possível buscar membros de ${guild.name} (${guild.id}): ${e.message}`
						);
					});
				}
				this.logger.info(`[${this.id}] Cache de membros das guildas sincronizado.`);
			} catch (err) {
				this.logger.warn(`[${this.id}] Erro ao sincronizar membros das guildas:`, err);
			}

			this._onInstanceConnected();
			this._sendStartupNotifications();
		});

		this.discordClient.on("messageCreate", this._handleMessage.bind(this));
		// Cliques em botões (Message Components): equivalente aos callback_query do Telegram
		this.discordClient.on(Events.InteractionCreate, this._handleInteraction.bind(this));
		this.discordClient.on("guildCreate", this._handleGroupJoin.bind(this));
		this.discordClient.on("guildDelete", this._handleGroupLeave.bind(this));
		this.discordClient.on(Events.Raw, this._forgetChannelsOfLeftGuild.bind(this));
		this.discordClient.on("guildMemberAdd", this._handleParticipantUpdate.bind(this));
		// Reações a mensagens (💍 e números dos rolls de waifu): espelha o fluxo de
		// reação do WhatsAppBotGo → ReactionsHandler.processReaction. Bug #82: no
		// Discord as reações nunca chegavam ao handler porque faltava este listener.
		this.discordClient.on("messageReactionAdd", this._handleReactionAdd.bind(this));

		this.discordClient.on("error", (error) => {
			this.logger.error("!!! ERRO DO CLIENTE DISCORD !!!", error);
			this._onInstanceDisconnected("CLIENT_ERROR");
		});
		this.discordClient.on("warn", (warning) => {
			this.logger.warn("!!! AVISO DO CLIENTE DISCORD !!!", warning);
		});

		try {
			await this.apiClient.connect();
		} catch (error) {
			this.logger.error(`Error during Discord login for instance ${this.id}:`, error);
			this._onInstanceDisconnected("LOGIN_FAILED");
		}

		return this;
	}

	_onInstanceConnected() {
		if (this.isConnected) return;
		this.isConnected = true;
		this.logger.info(`[${this.id}] Successfully connected to Discord.`);
		if (this.eventHandler && typeof this.eventHandler.onConnected === "function") {
			this.eventHandler.onConnected(this);
		}
	}

	_onInstanceDisconnected(reason = "Unknown") {
		if (!this.isConnected) return;
		this.isConnected = false;
		this.logger.info(`[${this.id}] Disconnected from Discord. Reason: ${reason}`);
		if (this.eventHandler && typeof this.eventHandler.onDisconnected === "function") {
			this.eventHandler.onDisconnected(this, reason);
		}
	}

	async _handleMessage(message) {
		if (message.author.bot) return; // Ignorar mensagens de outros bots (e de si mesmo)

		if (this.debugEvents) {
			this.logger.debug(`_handleMessage`, message);
		}
		this.lastMessageReceived = Date.now();

		// Filtro de grupos do sistema (se configurado)
		if (this.isSystemGroup(message.channel.id)) {
			if (this.debugEvents) {
				this.logger.debug(
					`[${this.id}] Ignoring message from system channel: ${message.channel.id}`
				);
			}
			return;
		}

		try {
			const formattedMessage = await this.formatMessageFromDiscord(message);
			if (
				formattedMessage &&
				this.eventHandler &&
				typeof this.eventHandler.onMessage === "function"
			) {
				this.eventHandler.onMessage(this, formattedMessage);
			}
		} catch (e) {
			this.logger.error(`[messageCreate] Erro formatando mensagem do Discord`, message.id, e);
		}
	}

	async _handleReactionAdd(reaction, user) {
		try {
			if (!reaction || !reaction.message || !user) return;
			if (user.partial && typeof user.fetch === "function") {
				user = await user.fetch().catch(() => user);
			}
			if (user.bot) return; // ignora reações de bots
			const botUserId = this.discordClient.user?.id ?? this.discordBotId;
			if (user.id === botUserId) return; // ignora a própria reação do bot

			let message = reaction.message;
			if (message.partial) {
				message = await message.fetch().catch(() => null);
				if (!message) return;
			}
			if (!message.channel?.id || this.isSystemGroup(message.channel.id)) return;

			// Emoji da reação: nome unicode (💍, 1️⃣…) ou id de emoji custom
			const emojiName = reaction.emoji?.name || reaction.emoji?.id || "";
			if (!emojiName) return;

			// Só processa se o emoji mapeia para algum comando de reação (💍, números…)
			const reactionCommands = this.reactionHandler?.reactionCommands;
			if (reactionCommands && !reactionCommands[emojiName]) return;

			// Garante que a mensagem alvo esteja formatada e no cache para o
			// ReactionsHandler (getMessageById → recoverMsgFromCache → formatMessage).
			if (!(await this.recoverMsgFromCache(message.id))) {
				await this.formatMessageFromDiscord(message);
			}

			const targetAuthorId = message.author?.id || null;
			const targetFromMe = targetAuthorId === botUserId;
			const reactionPayload = {
				reaction: emojiName,
				senderId: user.id,
				senderIdAlt: null,
				userName: user.globalName || user.username || user.tag || user.id,
				msgId: { _serialized: message.id },
				chatId: message.channel.id,
				targetAuthor: targetAuthorId,
				targetFromMe,
				key: {
					id: message.id,
					remoteJid: message.channel.id,
					fromMe: targetFromMe
				}
			};

			await this.reactionHandler.processReaction(this, reactionPayload);

			if (this.eventHandler && typeof this.eventHandler.onReaction === "function") {
				this.eventHandler.onReaction(this, reactionPayload);
			}
		} catch (error) {
			this.logger.error(`[messageReactionAdd] Erro ao processar reação:`, error);
		}
	}

	async _handleGroupJoin(guild) {
		if (this.debugEvents) {
			this.logger.debug(`_handleGroupJoin`, guild);
		}
		this.logger.info(`Bot foi adicionado a um novo servidor: ${guild.name} (${guild.id})`);
		try {
			await guild.members.fetch().catch(() => {});
		} catch (_) {}
		// Simula o evento de entrada em grupo
		if (this.eventHandler && typeof this.eventHandler.onGroupJoin === "function") {
			const mockGroupNotification = {
				group: {
					id: guild.id,
					name: guild.name,
					isBotJoining: true
				},
				user: {
					id: this.discordClient.user.id,
					name: this.discordClient.user.username
				},
				responsavel: {
					id: guild.ownerId,
					name: "Guild Owner"
				},
				origin: {
					getChat: async () => ({
						id: guild.id,
						name: guild.name,
						isGroup: true,
						participants: [],
						groupMetadata: { desc: guild.description || "" }
					})
				}
			};
			this.eventHandler.onGroupJoin(this, mockGroupNotification);
		}
	}

	async _handleGroupLeave(guild) {
		if (this.debugEvents) {
			this.logger.debug(`_handleGroupLeave`, guild);
		}
		this.logger.info(`Bot saiu ou foi removido do servidor: ${guild.name} (${guild.id})`);
		// Simula o evento de saída do grupo
		if (this.eventHandler && typeof this.eventHandler.onGroupLeave === "function") {
			const mockGroupNotification = {
				isBotLeaving: true,
				group: {
					id: guild.id,
					name: guild.name,
					notInGroup: true
				},
				user: {
					id: this.discordClient.user.id,
					name: this.discordClient.user.username
				},
				responsavel: {
					id: "unknown",
					name: "Unknown"
				}
			};
			this.eventHandler.onGroupLeave(this, mockGroupNotification);
		}
	}

	_forgetChannelsOfLeftGuild({ t: event, d: data }) {
		if (event !== GatewayDispatchEvents.GuildDelete || data.unavailable) return;
		const guild = this.discordClient.guilds.cache.get(data.id);
		for (const channelId of guild?.channels.cache.keys() ?? []) {
			this.database.setBotInGroup(channelId, this.id, false);
		}
	}

	async _handleParticipantUpdate(member) {
		if (this.debugEvents) {
			this.logger.debug(`_handleParticipantUpdate`, member);
		}
		this.logger.info(`Novo membro '${member.user.tag}' entrou no servidor '${member.guild.name}'`);
		// Simula a atualização de participantes
		if (this.eventHandler && typeof this.eventHandler.onParticipantsUpdate === "function") {
			const mockParticipantUpdate = {
				id: {
					server: "g.us",
					user: member.id,
					_serialized: `${member.guild.id}@g.us`
				},
				body: ``,
				type: "add",
				author: member.id, // O próprio usuário que entrou
				chatId: member.guild.id,
				recipientIds: [member.id]
			};
			this.eventHandler.onParticipantsUpdate(this, mockParticipantUpdate);
		}
	}

	async formatMessageFromDiscord(message, skipCache = false) {
		try {
			if (!message || !message.id) {
				this.logger.warn(`[formatMessageFromDiscord] Objeto de mensagem inválido recebido.`);
				return null;
			}

			const isGroup = message.inGuild();
			const authorId = message.author.id;
			const channelId = message.channel.id;
			const guildId = isGroup ? message.guild.id : null; // null in DMs
			const timestamp = Math.floor(message.createdTimestamp / 1000);
			const responseTime = Math.max(0, this.getCurrentTimestamp() - timestamp);

			this.loadReport.trackReceivedMessage(isGroup, responseTime, channelId);

			let type = "text";
			let content = message.content;
			let caption = null;
			let mediaInfo = null;

			if (message.attachments.size > 0) {
				const attachment = message.attachments.first();
				const mimeType = attachment.contentType || "application/octet-stream";

				if (mimeType.startsWith("image/")) type = "image";
				else if (mimeType.startsWith("video/")) type = "video";
				else if (mimeType.startsWith("audio/")) type = "audio";
				else type = "document";

				mediaInfo = {
					isMessageMedia: true,
					mimetype: mimeType,
					url: attachment.url,
					filename: attachment.name,
					size: attachment.size
				};
				content = mediaInfo;
				caption = message.content; // No Discord, o texto acompanha o anexo
			}

			let mentionsList = [];
			if (message.mentions?.users) {
				if (typeof message.mentions.users.map === "function") {
					mentionsList = message.mentions.users.map((u) => u.id);
				} else if (typeof message.mentions.users.values === "function") {
					mentionsList = Array.from(message.mentions.users.values()).map((u) => u.id);
				} else if (Array.isArray(message.mentions.users)) {
					mentionsList = message.mentions.users.map((u) => u.id);
				}
			}
			const hasQuotedMsg = !!(message.reference && message.reference.messageId);

			const getQuotedMsgFn = async () => {
				if (message.reference && message.reference.messageId) {
					try {
						const referencedMessage = await message.channel.messages.fetch(
							message.reference.messageId
						);
						return await this.formatMessageFromDiscord(referencedMessage);
					} catch (quotedErr) {
						this.logger.debug(
							`[getQuotedMessage] Não foi possível buscar mensagem referenciada: ${quotedErr.message}`
						);
						return null;
					}
				}
				return null;
			};

			const botUserId = this.discordClient.user?.id ?? this.discordBotId;
			const linkedWaId = this.accountLinkService.getLinkedWhatsApp("discord", authorId);
			const finalAuthor = linkedWaId || authorId;

			const formattedMessage = {
				discordMessage: message,
				id: message.id,
				fromMe: message.author.id === botUserId,
				group: isGroup ? channelId : null,
				from: channelId, // No Discord, 'from' é o canal
				guildId, // Necessário pro discord
				author: finalAuthor,
				platformAuthor: authorId,
				platform: "discord",
				isLinkedAccount: Boolean(linkedWaId),
				name: message.member ? message.member.displayName : message.author.username,
				authorName: message.member ? message.member.displayName : message.author.username,
				pushname: message.author.username,
				type,
				content,
				body: message.content, // O corpo do texto, sempre
				mentions: mentionsList,
				mentionedIds: mentionsList,
				caption,
				origin: {},
				responseTime,
				timestamp,
				key: {
					id: message.id,
					remoteJid: channelId,
					fromMe: message.author.id === botUserId
				},
				hasMedia: !!mediaInfo,
				hasQuotedMsg,

				getContact: async () => this.getContactDetails(authorId),
				getChat: async () => this.getChatDetails(channelId),
				getQuotedMessage: getQuotedMsgFn,
				delete: async () => message.delete(),
				downloadMedia: async () => {
					if (mediaInfo && mediaInfo.url) {
						const response = await axios.get(mediaInfo.url, { responseType: "arraybuffer" });
						const base64Data = Buffer.from(response.data).toString("base64");
						return {
							mimetype: mediaInfo.mimetype,
							data: base64Data,
							filename: mediaInfo.filename,
							source: "file",
							isMessageMedia: true
						};
					}
					return null;
				}
			};

			formattedMessage.origin = {
				id: { _serialized: message.id },
				author: finalAuthor,
				platformAuthor: authorId,
				from: channelId,
				react: async (emoji) => {
					try {
						for (const r of message.reactions.cache.values()) {
							if (r.me && botUserId) {
								await r.users.remove(botUserId).catch(() => {});
							}
						}
					} catch (_) {}
					return message.react(emoji);
				},
				getContact: formattedMessage.getContact,
				getChat: formattedMessage.getChat,
				getQuotedMessage: getQuotedMsgFn,
				delete: async () => message.delete(),
				body: content,
				mentionedIds: mentionsList
			};

			if (!skipCache) {
				this.cacheManager.putMessageInCache(formattedMessage);
			}

			return formattedMessage;
		} catch (error) {
			this.logger.error(`[formatMessageFromDiscord] Erro ao formatar mensagem:`, error, message);
			return null;
		}
	}

	// Passthrough de formatação — mesmo contrato do WhatsAppBotGo.formatMessage.
	// Retorna cópia rasa para evitar que mutações do ReactionsHandler (author, fromMe,
	// originReaction) corrompam a mensagem armazenada em memória no CacheManager.
	async formatMessage(message) {
		return message && typeof message === "object" ? { ...message } : message;
	}

	async _storePublicAttachment(buffer, filename) {
		try {
			const dlFolder = process.env.DL_FOLDER || path.join(__dirname, "..", "downloads");
			const outputDir = path.join(dlFolder, "attachments");
			if (!fs.existsSync(outputDir)) {
				fs.mkdirSync(outputDir, { recursive: true });
			}

			const tempId = randomBytes(4).toString("hex");
			const ext = path.extname(filename) || ".bin";
			const baseName = path.basename(filename, ext);
			const outputFileName = `att_${baseName}_${tempId}${ext}`;
			const outputFilePath = path.join(outputDir, outputFileName);

			fs.writeFileSync(outputFilePath, buffer);

			// Agenda a remoção do arquivo após 30 minutos
			setTimeout(
				(ofp) => {
					if (fs.existsSync(ofp)) {
						fs.unlinkSync(ofp);
					}
				},
				30 * 60 * 1000,
				outputFilePath
			);

			try {
				const s3Key = `attachments/${outputFileName}`;
				const detectedMime = mime.lookup(outputFileName) || "application/octet-stream";
				await storageService.upload(buffer, s3Key, {
					bucket: storageService.bucketDownloads,
					mimetype: detectedMime
				});
				const presigned = await storageService.getPresignedUrl(s3Key, {
					bucket: storageService.bucketDownloads
				});
				if (presigned) return presigned;
			} catch (s3Err) {
				this.logger.warn(`[_storePublicAttachment] Falha ao subir para S3: ${s3Err.message}`);
			}

			const domain = process.env.BOT_DOMAIN || "http://localhost:5000";
			return `${domain}/attachments/${outputFileName}`;
		} catch (error) {
			this.logger.error("[_storePublicAttachment] Erro ao salvar anexo público:", error);
			return null;
		}
	}

	async sendMessage(chatId, content, options = {}) {
		if (chatId) {
			const cleanChatId = String(chatId).split("@")[0].replace(/\D/g, "");
			const linkedDcId = this.accountLinkService.getLinkedPlatformUser("discord", cleanChatId);
			if (linkedDcId) {
				chatId = linkedDcId;
			}
		}

		this.logger.debug(`[sendMessage] to ${chatId} (Type: ${typeof content})`, options);
		try {
			if (!this.isConnected) {
				throw new Error("Not connected to Discord");
			}

			let channel;
			try {
				channel = await this.discordClient.channels.fetch(chatId);
			} catch (fetchError) {
				// Se falhar ao buscar canal, tenta como User ID para abrir DM
				try {
					const user = await this.discordClient.users.fetch(chatId);
					if (user) {
						channel = await user.createDM();
					} else {
						throw fetchError;
					}
				} catch (userError) {
					this.logger.error(
						`[sendMessage] Não foi possível encontrar canal ou usuário para ${chatId}`
					);
					throw fetchError;
				}
			}

			if (!channel || !channel.isTextBased()) {
				throw new Error(`Channel ${chatId} not found or is not a text channel.`);
			}

			const isGroup = !!channel.guild;
			this.loadReport.trackSentMessage(isGroup);

			// Verificar permissões se for em um servidor (Guild)
			if (isGroup) {
				const permissions = channel.permissionsFor(this.discordClient.user);
				if (permissions) {
					const canSend = channel.isThread()
						? permissions.has(PermissionsBitField.Flags.SendMessagesInThreads) ||
							permissions.has(PermissionsBitField.Flags.SendMessages)
						: permissions.has(PermissionsBitField.Flags.SendMessages);
					if (!canSend) {
						throw new Error(
							`Bot sem permissão para enviar mensagens no canal ${channel.name} (${chatId})`
						);
					}
					// Se for enviar mídia, checar ATTACH_FILES
					const isMedia =
						content.isMessageMedia || (content.mimetype && (content.data || content.url));
					if (isMedia && !permissions.has(PermissionsBitField.Flags.AttachFiles)) {
						throw new Error(`Bot sem permissão ATTACH_FILES no canal ${channel.name} (${chatId})`);
					}
					// Se for uma resposta (quotedMsgId), precisa de READ_MESSAGE_HISTORY
					if (
						options.quotedMsgId &&
						!permissions.has(PermissionsBitField.Flags.ReadMessageHistory)
					) {
						this.logger.warn(
							`Bot sem permissão READ_MESSAGE_HISTORY no canal ${channel.name} (${chatId}). A resposta pode falhar ou ser enviada sem citação.`
						);
						// Não vou dar throw aqui para tentar enviar mesmo assim,
						// mas o Discord pode rejeitar se o payload tiver 'reply'
					}
				}
			}

			if (this.safeMode) {
				this.logger.info(
					`[SAFE MODE] Would send to ${chatId}: ${typeof content === "string" ? content.substring(0, 70) + "..." : "[Media/Object]"}`
				);
				return {
					id: { _serialized: `safe-mode-msg-${randomBytes(8).toString("hex")}` },
					ack: 0,
					body: content
				};
			}

			const discordPayload = {
				flags: [MessageFlags.SuppressEmbeds]
			};

			// --- Tratamento de Conteúdo ---
			if (typeof content === "string") {
				discordPayload.content = content;
			} else if (content.isMessageMedia || (content.mimetype && (content.data || content.url))) {
				let fileBuffer;
				if (content.data) {
					fileBuffer = Buffer.from(content.data, "base64");
				} else if (content.url) {
					const response = await axios.get(content.url, { responseType: "arraybuffer" });
					fileBuffer = Buffer.from(response.data);
				} else {
					throw new Error("Media content must have 'data' (base64) or 'url'.");
				}

				const filename = content.filename || "file.dat";
				const fileSizeMB = fileBuffer.length / (1024 * 1024);

				// Discord limit for bots is usually 25MB. Using 24MB as safe threshold.
				if (fileSizeMB > 24) {
					this.logger.warn(
						`[sendMessage] Arquivo muito grande (${fileSizeMB.toFixed(2)}MB). Gerando link de fallback.`
					);
					const publicUrl = await this._storePublicAttachment(fileBuffer, filename);

					if (publicUrl) {
						let fallbackText = `⚠️ **O arquivo é muito grande para o Discord (${fileSizeMB.toFixed(2)}MB)**\n`;
						if (options.caption) fallbackText += `\n${options.caption}\n`;
						fallbackText += `\n🔗 **Link para baixar:** ${publicUrl}\n_(O link expira em 30 minutos)_`;

						discordPayload.content = fallbackText;
					} else {
						discordPayload.content = `❌ Erro ao processar arquivo grande (${fileSizeMB.toFixed(2)}MB).`;
					}
				} else {
					const attachment = new AttachmentBuilder(fileBuffer, { name: filename });
					discordPayload.files = [attachment];
					if (options.caption) {
						discordPayload.content = options.caption;
					}
				}
			} else if (content.isLocation) {
				discordPayload.content = `📍 **Localização**: ${content.description || ""}
https://www.google.com/maps/search/?api=1&query=${content.latitude},${content.longitude}`;
			} else {
				this.logger.error(`[sendMessage] Unhandled content type for Discord.`, content);
				return;
			}

			// --- Tratamento de Opções ---
			// Suppress all pings — Discord mentions are noisy; we show names inline instead.
			discordPayload.allowed_mentions = { parse: [] };

			if (
				options.mentions &&
				options.mentions.length > 0 &&
				typeof discordPayload.content === "string"
			) {
				// Replace @userId occurrences in text with plain "@name" (no ping)
				for (const id of options.mentions) {
					const cleanId = String(id)
						.split("@")[0]
						.replace(/[<@!>]/g, "");
					const targetDiscordId =
						this.accountLinkService.getLinkedPlatformUser("discord", cleanId) || cleanId;
					// Try to resolve a display name from the Discord client cache or fetch from API
					let displayName = cleanId;
					try {
						let user = this.discordClient.users.cache.get(targetDiscordId);
						if (!user) {
							user = await this.discordClient.users.fetch(targetDiscordId).catch(() => null);
						}
						if (user) displayName = user.globalName || user.username || targetDiscordId;
					} catch (_) {
						/* ignore */
					}
					// Replace any @id or <@id> patterns in the content
					discordPayload.content = discordPayload.content
						.replace(new RegExp(`<@!?${cleanId}>`, "g"), `@${displayName}`)
						.replace(new RegExp(`@${cleanId}\\b`, "g"), `@${displayName}`)
						.replace(new RegExp(`<@!?${targetDiscordId}>`, "g"), `@${displayName}`)
						.replace(new RegExp(`@${targetDiscordId}\\b`, "g"), `@${displayName}`);
				}
			}

			// --- Botões interativos (equivalente às reações do WhatsApp / inline keyboard do Telegram) ---
			const buttons = this._resolveButtons(options);
			if (Array.isArray(buttons) && buttons.length > 0) {
				const components = this._buildMessageComponents(buttons);
				if (components.length > 0) {
					discordPayload.components = components;
				}
			} else if (Array.isArray(options.discord?.components)) {
				discordPayload.components = options.discord.components;
			}

			// --- Edição in-place de uma mensagem existente (ex: atualizar conteúdo/botões) ---
			const editMessageId = options.discord?.editMessageId || options.editMessageId;
			if (editMessageId) {
				try {
					const editedMessage = await this._editExistingMessage(
						channel,
						editMessageId,
						discordPayload
					);
					return {
						id: { _serialized: editedMessage.id },
						messageId: editedMessage.id,
						ack: 3,
						body: content,
						_data: editedMessage,
						isEdited: true
					};
				} catch (editError) {
					this.logger.warn(
						`[sendMessage] Falha ao editar mensagem ${editMessageId} em ${chatId}: ${editError.message}. Enviando como nova mensagem.`
					);
					// Fallback: envia como nova mensagem abaixo
				}
			}

			if (options.quotedMsgId) {
				const quoteId =
					typeof options.quotedMsgId === "string"
						? options.quotedMsgId.split("_").pop()
						: options.quotedMsgId;
				discordPayload.reply = { messageReference: quoteId, failIfNotExists: false };
			}

			const sentMessage = await channel.send(discordPayload);

			return {
				id: { _serialized: sentMessage.id },
				messageId: sentMessage.id,
				ack: 3, // No Discord, se não deu erro, foi entregue e lida (visível no canal)
				body: content,
				_data: sentMessage
			};
		} catch (error) {
			this.logger.error(`[sendMessage] Error sending message to ${chatId}:`, error);
			throw error;
		}
	}

	splitContent(text, maxLength = 2000) {
		const chunks = [];
		if (!(typeof text === "string" || text instanceof String)) return;
		let remainingText = text?.trim() ?? ""; // Start with trimmed text

		while (remainingText.length > 0) {
			// If the remainder fits, add it as the last chunk and stop
			if (remainingText.length <= maxLength) {
				chunks.push(remainingText);
				break;
			}

			let splitIndex = -1;
			let charsToSkip = 0;

			// Get the part of the string we're allowed to search in
			const searchChunk = remainingText.substring(0, maxLength);

			// 1. Try to split by double line break
			let idx = searchChunk.lastIndexOf("\n\n");
			if (idx > -1) {
				splitIndex = idx;
				charsToSkip = 2; // Length of '\n\n'
			}

			// 2. Try to split by single line break (if no double found)
			if (splitIndex === -1) {
				idx = searchChunk.lastIndexOf("\n");
				if (idx > -1) {
					splitIndex = idx;
					charsToSkip = 1; // Length of '\n'
				}
			}

			// 3. Try to split by space (if no newlines found)
			if (splitIndex === -1) {
				idx = searchChunk.lastIndexOf(" ");
				if (idx > -1) {
					splitIndex = idx;
					charsToSkip = 1; // Length of ' '
				}
			}

			// 4. Handle the split
			if (splitIndex !== -1) {
				// Found a preferred delimiter. Split before it.
				const chunk = remainingText.substring(0, splitIndex);
				if (chunk.length > 0) {
					chunks.push(chunk);
				}
				// The new "remaining" text starts AFTER the delimiter
				remainingText = remainingText.substring(splitIndex + charsToSkip).trimStart();
			} else {
				// Priority 4: No delimiters found. Hard cut at maxLength.
				chunks.push(remainingText.substring(0, maxLength));
				remainingText = remainingText.substring(maxLength).trimStart();
			}
		}

		// Final filter to ensure no empty strings (e.g., from consecutive delimiters)
		return chunks.filter((chunk) => chunk.length > 0);
	}

	async sendReturnMessages(returnMessages) {
		if (!Array.isArray(returnMessages)) {
			returnMessages = [returnMessages];
		}
		const okMessages = returnMessages.filter((msg) => msg && msg.isValid && msg.isValid());
		if (okMessages.length === 0) return [];

		// Use flatMap to process the array
		const MAX_LENGTH = 2000;

		const validMessages = okMessages.flatMap((msg) => {
			// Only split string content
			if (typeof msg.content !== "string" || msg.content.length <= MAX_LENGTH) {
				return [msg];
			}

			// If content is long, split it
			const contentChunks = this.splitContent(msg.content, MAX_LENGTH);
			const lastIndex = contentChunks.length - 1;

			// Map each string chunk back into a new message object
			return contentChunks.map((chunk, index) => {
				const chunkMsg = {
					...msg, // Copy all original message properties
					content: chunk // Overwrite the content with the new chunk
				};
				const discordOpts = { ...(msg.discord || msg.options?.discord || {}) };
				// Botões apenas no último pedaço (logo abaixo do texto completo)
				if (index !== lastIndex) {
					discordOpts.buttons = null;
				}
				// Edição in-place apenas no primeiro pedaço; os demais são enviados como novas mensagens
				if (index > 0) {
					delete discordOpts.editMessageId;
					chunkMsg.options = { ...(msg.options || {}) };
					delete chunkMsg.options.editMessageId;
				}
				chunkMsg.discord = discordOpts;
				return chunkMsg;
			});
		});

		const results = [];
		for (const message of validMessages) {
			if (message.delay > 0) await sleep(message.delay);

			try {
				const messageOptions = {
					...message.options,
					discord: message.discord || message.options?.discord,
					buttons: message.buttons || message.options?.buttons
				};
				const result = await this.sendMessage(message.chatId, message.content, messageOptions);
				results.push(result);
				this._registerSentRollMessage(message.chatId, messageOptions, result);

				// O bot está reagindo à PRÓPRIA mensagem enviada, isto não é interessante. Deve ser commented out no código.
				/*
				if (message.reaction && result && result.id?._serialized) {
					try {
						const channel = await this.discordClient.channels.fetch(message.chatId);
						const sentMessage = await channel.messages.fetch(result.id._serialized);
						await sentMessage.react(message.reaction);
					} catch (reactError) {
						this.logger.error(
							`[sendReturnMessages] Erro enviando reaction "${message.reaction}" para ${result.id._serialized}:`,
							reactError
						);
					}
				}
				*/
			} catch (sendError) {
				this.logger.error(
					`[sendReturnMessages] Falha enviando ReturnMessages para ${message.chatId}:`,
					sendError
				);
				results.push({ error: sendError, messageContent: message.content });
			}
		}
		return results;
	}

	// --- Botões interativos (Message Components) ---

	/**
	 * Registra mensagens de roll de waifu enviadas (igual ao WhatsApp), permitindo casar
	 * respondendo à mensagem do roll (ex: `!mu-c 2` citando o multi-roll).
	 * @param {string} chatId
	 * @param {Object} options
	 * @param {Object} result - Retorno do sendMessage
	 */
	_registerSentRollMessage(chatId, options = {}, result = null) {
		if (!(options.waifuCharacterId || options.waifuRolls) || !result?.id) return;
		const sentMsgId = result.id._serialized || result.id;
		try {
			const WaifuCommands = require("./functions/WaifuCommands");
			if (typeof WaifuCommands.recordRollMessage === "function") {
				WaifuCommands.recordRollMessage(
					sentMsgId,
					options.waifuRolls || options.waifuCharacterId,
					chatId,
					options.waifuExpiresAt,
					options.waifuRollerUserId,
					options.waifuExclusiveUntil,
					options.waifuRollerUserName,
					null,
					options.waifuGridBase64,
					options.waifuAvailable,
					options.waifuOwner
				);
			}
		} catch (regErr) {
			this.logger.warn(
				`[sendReturnMessages] Erro ao registrar waifu roll message: ${regErr.message}`
			);
		}
	}

	/**
	 * Resolve os botões de uma mensagem, na mesma ordem do Telegram:
	 * discord.buttons (específico, aceita null para suprimir) > buttons (genérico, inclui os do Telegram)
	 * > botões automáticos (ex: 💍 dos rolls de waifu).
	 * @param {Object} options
	 * @returns {Array|null}
	 */
	_resolveButtons(options = {}) {
		if (options.discord && Object.prototype.hasOwnProperty.call(options.discord, "buttons")) {
			return options.discord.buttons || null;
		}
		return options.buttons || this._generateAutomaticButtons(options);
	}

	/**
	 * Gera botões automáticos para mensagens conhecidas (como rolls de waifus).
	 * @param {Object} options - Opções do ReturnMessage.
	 * @returns {Array<Array<Object>>|null}
	 */
	_generateAutomaticButtons(options) {
		return generateAutomaticButtons(options);
	}

	/**
	 * Constrói as Action Rows do Discord a partir de botões 1D/2D ({ text, action | url, emoji?, style? }).
	 * Botões inválidos são descartados individualmente para não derrubar o envio da mensagem.
	 * @param {Array} buttons
	 * @returns {ActionRowBuilder[]}
	 */
	_buildMessageComponents(buttons) {
		const { rows, dropped } = buildDiscordButtonSpecs(buttons);
		if (dropped > 0) {
			this.logger.warn(
				`[buttons] ${dropped} botão(ões) descartado(s) pelo limite do Discord (5 linhas x 5 botões).`
			);
		}

		const components = [];
		for (const row of rows) {
			const builders = row.map((spec) => this._buildButtonComponent(spec)).filter(Boolean);
			if (builders.length > 0) {
				components.push(new ActionRowBuilder().addComponents(builders));
			}
		}
		return components;
	}

	/**
	 * Converte a especificação de um botão em ButtonBuilder (validado).
	 * @param {Object} spec
	 * @returns {ButtonBuilder|null}
	 */
	_buildButtonComponent(spec) {
		try {
			const button = new ButtonBuilder();
			if (spec.label) button.setLabel(spec.label);
			if (spec.emoji) button.setEmoji(spec.emoji);
			if (spec.disabled) button.setDisabled(true);
			if (spec.url) {
				button.setStyle(ButtonStyle.Link).setURL(spec.url);
			} else {
				button
					.setStyle(ButtonStyle[spec.style] ?? ButtonStyle.Secondary)
					.setCustomId(spec.customId);
			}
			button.toJSON(); // Valida agora (label/emoji/custom_id) em vez de falhar no envio
			return button;
		} catch (error) {
			this.logger.warn(`[buttons] Botão inválido descartado (${spec?.label}): ${error.message}`);
			return null;
		}
	}

	/**
	 * Edita uma mensagem existente do bot com o conteúdo/anexos/botões de um payload de envio.
	 * Assim como no Telegram, a ausência de botões remove os componentes atuais.
	 * @param {import("discord.js").TextBasedChannel} channel
	 * @param {string} messageId
	 * @param {Object} payload - Payload montado pelo sendMessage
	 * @returns {Promise<import("discord.js").Message>}
	 */
	async _editExistingMessage(channel, messageId, payload) {
		const editPayload = {
			content: payload.content ?? "",
			components: payload.components ?? []
		};
		if (payload.flags) editPayload.flags = payload.flags;
		if (payload.files) {
			editPayload.files = payload.files;
			editPayload.attachments = []; // Substitui os anexos anteriores
		}
		return channel.messages.edit(String(messageId), editPayload);
	}

	/**
	 * Edita in-place uma mensagem de menu interativo (usado pelos handlers de menu via
	 * InteractiveButtonsHelper.editInteractiveMenuMessage). Textos maiores que o limite do Discord
	 * são paginados com botões ◀️/▶️ quando o contexto do menu é conhecido.
	 * @param {string} chatId - ID do canal
	 * @param {string} messageId - ID da mensagem com os botões
	 * @param {string} text - Texto (formato WhatsApp)
	 * @param {Array} buttons - Botões 1D/2D
	 * @param {Object} [context]
	 * @param {import("discord.js").ButtonInteraction} [context.interaction] - Interação já reconhecida
	 * @param {{type: string, category: string, page: number}} [context.menu] - Callback que originou a edição
	 * @returns {Promise<any>}
	 */
	async editInteractiveMessage(chatId, messageId, text, buttons, context = {}) {
		const { interaction = null, menu = null } = context;
		let content = typeof text === "string" ? text : String(text ?? "");
		let finalButtons = normalizeButtonRows(buttons);

		if (content.length > DISCORD_LIMITS.maxContentLength) {
			const pages = paginateText(content, DISCORD_MENU_PAGE_LENGTH);
			if (menu?.type && pages.length > 1) {
				const total = pages.length;
				const page = Math.min(Math.max(parseInt(menu.page, 10) || 0, 0), total - 1);
				content = `${pages[page]}\n\n📄 Página ${page + 1}/${total}`;
				const navRow = [];
				if (page > 0) {
					navRow.push({
						text: "◀️ Anterior",
						action: { type: menu.type, category: menu.category, page: page - 1 }
					});
				}
				if (page < total - 1) {
					navRow.push({
						text: "Próxima ▶️",
						action: { type: menu.type, category: menu.category, page: page + 1 }
					});
				}
				finalButtons = [navRow, ...finalButtons];
			} else {
				content = `${content.substring(0, DISCORD_LIMITS.maxContentLength - 1)}…`;
			}
		}

		if (this.safeMode) {
			this.logger.info(
				`[SAFE MODE] Would edit ${messageId} in ${chatId}: ${content.substring(0, 70)}...`
			);
			return null;
		}

		const payload = { content, components: this._buildMessageComponents(finalButtons) };

		const canUseInteraction =
			interaction &&
			(interaction.deferred || interaction.replied) &&
			typeof interaction.editReply === "function" &&
			String(interaction.message?.id) === String(messageId);
		if (canUseInteraction) {
			try {
				return await interaction.editReply(payload);
			} catch (interactionError) {
				this.logger.warn(
					`[editInteractiveMessage] Falha ao editar via interação (${interactionError.message}). Tentando pelo canal.`
				);
			}
		}

		const channel = await this.discordClient.channels.fetch(chatId);
		if (!channel?.messages) {
			throw new Error(`Canal ${chatId} não encontrado para editar a mensagem ${messageId}.`);
		}
		return channel.messages.edit(String(messageId), payload);
	}

	/**
	 * Trata cliques em botões (Events.InteractionCreate). Equivalente ao _handleCallbackQuery do Telegram:
	 * decodifica o custom_id e despacha para menus interativos ou executa o comando como se o usuário
	 * que clicou o tivesse enviado. A interação é sempre reconhecida (deferUpdate) dentro de 3 segundos.
	 * @param {import("discord.js").Interaction} interaction
	 */
	async _handleInteraction(interaction) {
		if (!interaction || typeof interaction.isButton !== "function" || !interaction.isButton()) {
			return;
		}

		try {
			this.lastMessageReceived = Date.now();
			if (this.debugEvents) {
				this.logger.debug(`_handleInteraction`, {
					customId: interaction.customId,
					user: interaction.user?.id,
					channel: interaction.channelId
				});
			}

			const decoded = decodeCustomId(interaction.customId);
			if (!decoded) {
				await this._replyInteractionEphemeral(interaction, "⚠️ Ação não reconhecida ou expirada.");
				return;
			}

			await this._deferInteractionUpdate(interaction);

			if (["menu", "waifu_menu", "fazenda_menu"].includes(decoded.type)) {
				await this._handleMenuInteraction(interaction, decoded);
				return;
			}

			if (decoded.type === "command") {
				await this._handleCommandInteraction(interaction, decoded.value);
			}
		} catch (error) {
			this.logger.error(
				`[interactionCreate] Erro ao tratar clique em botão: ${error.message}`,
				error
			);
		}
	}

	/**
	 * Reconhece a interação sem enviar nova mensagem (mantém a mensagem original e evita "Esta interação falhou").
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @returns {Promise<boolean>}
	 */
	async _deferInteractionUpdate(interaction) {
		if (interaction.deferred || interaction.replied) return true;
		try {
			await interaction.deferUpdate();
			return true;
		} catch (error) {
			this.logger.warn(
				`[interactionCreate] Falha ao reconhecer a interação ${interaction.id}: ${error.message}`
			);
			return false;
		}
	}

	/**
	 * Responde a interação com uma mensagem visível apenas para quem clicou.
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @param {string} content
	 */
	async _replyInteractionEphemeral(interaction, content) {
		try {
			const payload = { content, flags: MessageFlags.Ephemeral };
			if (interaction.deferred || interaction.replied) {
				await interaction.followUp(payload);
			} else {
				await interaction.reply(payload);
			}
		} catch (error) {
			this.logger.warn(
				`[interactionCreate] Falha ao responder a interação ${interaction.id}: ${error.message}`
			);
		}
	}

	/**
	 * Despacha callbacks de menus interativos para os mesmos handlers usados pelo Telegram.
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @param {{type: string, category: string, page: number}} decoded
	 */
	async _handleMenuInteraction(interaction, decoded) {
		const callbackQuery = await this._buildCallbackQueryAdapter(interaction, decoded);

		if (decoded.type === "menu") {
			const Menu = require("./functions/Menu");
			if (typeof Menu.handleMenuCallback === "function") {
				await Menu.handleMenuCallback(this, callbackQuery, decoded.category, decoded.page);
			}
		} else if (decoded.type === "waifu_menu") {
			const WaifuCommands = require("./functions/WaifuCommands");
			if (typeof WaifuCommands.handleWaifuMenuCallback === "function") {
				await WaifuCommands.handleWaifuMenuCallback(
					this,
					callbackQuery,
					decoded.category,
					decoded.page
				);
			}
		} else if (decoded.type === "fazenda_menu") {
			const FazendaCommands = require("./functions/FazendaCommands");
			if (typeof FazendaCommands.handleFazendaMenuCallback === "function") {
				await FazendaCommands.handleFazendaMenuCallback(
					this,
					callbackQuery,
					decoded.category,
					decoded.page
				);
			}
		}
	}

	/**
	 * Executa o comando de um botão como se tivesse sido enviado por quem clicou.
	 * O prefixo "/" (estilo Telegram) é trocado pelo prefixo do grupo no Discord.
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @param {string} rawValue - Ex: "/mu-casar abc123"
	 */
	async _handleCommandInteraction(interaction, rawValue) {
		const channelId = interaction.channelId;
		if (this.isSystemGroup(channelId)) {
			if (this.debugEvents) {
				this.logger.debug(
					`[${this.id}] Ignorando clique em botão no canal de sistema: ${channelId}`
				);
			}
			return;
		}

		const isGroup = this._isGuildInteraction(interaction);
		const prefix = await this._resolveCommandPrefix(isGroup ? channelId : null);
		const commandText = rewriteCommandPrefix(rawValue, prefix);
		const syntheticMessage = this._buildInteractionMessage(interaction, commandText);

		if (this.eventHandler && typeof this.eventHandler.onMessage === "function") {
			this.eventHandler.onMessage(this, syntheticMessage);
		}
	}

	/**
	 * Monta um objeto no formato de callback_query do Telegram para reaproveitar os handlers de menu.
	 * Campos extras: commandPrefix (prefixo do grupo), discordInteraction e discordMenu (paginação).
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @param {{type: string, category: string, page: number}} decoded
	 * @returns {Promise<Object>}
	 */
	async _buildCallbackQueryAdapter(interaction, decoded) {
		const channelId = interaction.channelId;
		const isGroup = this._isGuildInteraction(interaction);
		const groupId = isGroup ? channelId : null;
		const commandPrefix = await this._resolveCommandPrefix(groupId);
		const displayName = this._getInteractionUserName(interaction);
		const title =
			(groupId && this.eventHandler?.groups?.[groupId]?.name) ||
			interaction.channel?.name ||
			interaction.guild?.name ||
			"";

		return {
			id: interaction.id,
			data: interaction.customId,
			from: {
				id: interaction.user?.id,
				first_name: displayName,
				username: interaction.user?.username
			},
			message: {
				message_id: interaction.message?.id,
				chat: { id: channelId, type: isGroup ? "group" : "private", title }
			},
			platform: "discord",
			commandPrefix,
			discordInteraction: interaction,
			discordMenu: {
				type: decoded.type,
				category: decoded.category,
				page: decoded.page || 0
			}
		};
	}

	/**
	 * Constrói a mensagem sintética de um clique em botão, no mesmo formato de formatMessageFromDiscord.
	 * O autor é o usuário que clicou (não o bot) e a mensagem do bot com os botões é tratada como citada.
	 * @param {import("discord.js").ButtonInteraction} interaction
	 * @param {string} commandText
	 * @returns {Object}
	 */
	_buildInteractionMessage(interaction, commandText) {
		const user = interaction.user;
		const authorId = user.id;
		const channelId = interaction.channelId;
		const isGroup = this._isGuildInteraction(interaction);
		const guildId = isGroup ? interaction.guildId : null;
		const botMessage = interaction.message || null;
		const botMessageId = botMessage?.id || interaction.id;
		const displayName = this._getInteractionUserName(interaction);

		const linkedWaId = this.accountLinkService.getLinkedWhatsApp("discord", authorId);
		const finalAuthor = linkedWaId || authorId;

		const getContact = async () => this.getContactDetails(authorId);
		const getChat = async () => this.getChatDetails(channelId);
		const getQuotedMessage = async () =>
			botMessage ? this.formatMessageFromDiscord(botMessage, true) : null;
		// A mensagem "clicada" é do bot: apagar/reagir não deve afetá-la (igual ao Telegram)
		const noop = async () => true;

		const syntheticMessage = {
			discordMessage: botMessage,
			discordInteraction: interaction,
			id: botMessageId,
			fromMe: false,
			group: isGroup ? channelId : null,
			from: channelId,
			guildId,
			author: finalAuthor,
			platformAuthor: authorId,
			platform: "discord",
			isLinkedAccount: Boolean(linkedWaId),
			name: displayName,
			authorName: displayName,
			pushname: user.username,
			type: "text",
			content: commandText,
			body: commandText,
			mentions: [],
			mentionedIds: [],
			caption: null,
			origin: {},
			responseTime: 0,
			timestamp: this.getCurrentTimestamp(),
			key: {
				id: botMessageId,
				remoteJid: channelId,
				fromMe: false
			},
			hasMedia: false,
			hasQuotedMsg: Boolean(botMessage),
			quotedMsgId: botMessageId,
			isCallbackQuery: true,
			isButtonInteraction: true,
			callbackQueryId: interaction.id,
			react: noop,
			getContact,
			getChat,
			getQuotedMessage,
			delete: noop,
			downloadMedia: async () => null
		};

		syntheticMessage.origin = {
			id: { _serialized: botMessageId },
			author: finalAuthor,
			platformAuthor: authorId,
			from: channelId,
			react: noop,
			getContact,
			getChat,
			getQuotedMessage,
			delete: noop,
			body: commandText,
			mentionedIds: []
		};

		return syntheticMessage;
	}

	/**
	 * Prefixo de comandos usado no canal (mesma regra do EventHandler.getCommandPrefixes).
	 * @param {string|null} groupId
	 * @returns {Promise<string>}
	 */
	async _resolveCommandPrefix(groupId) {
		const fallback = typeof this.prefix === "string" ? this.prefix : "!";
		if (!groupId) return fallback;

		let group = this.eventHandler?.groups?.[groupId] || null;
		if (!group && typeof this.database?.getGroup === "function") {
			try {
				group = await this.database.getGroup(groupId);
			} catch (_) {
				group = null;
			}
		}
		return typeof group?.prefix === "string" ? group.prefix : fallback;
	}

	_isGuildInteraction(interaction) {
		return Boolean(interaction?.guildId);
	}

	_getInteractionUserName(interaction) {
		const member = interaction?.member;
		return (
			member?.displayName ||
			member?.nick ||
			interaction?.user?.globalName ||
			interaction?.user?.username ||
			"Unknown User"
		);
	}

	async destroy() {
		this.logger.info(`[destroy] Desligando o bot do Discord ${this.id}...`);
		ProfileStatusScheduler.getInstance().unregisterBot(this);
		if (this.discordClient) {
			await this.discordClient.destroy();
		}
		this._onInstanceDisconnected("DESTROYED");
		if (this.cacheManager && typeof this.cacheManager.stop === "function") {
			this.cacheManager.stop();
		}
		this.logger.info(`[destroy] Bot do Discord ${this.id} foi desligado.`);
	}

	// --- Funções de Detalhes (Simuladas) ---

	async getContactDetails(userId) {
		try {
			const cleanId = String(userId)
				.split("@")[0]
				.replace(/[<@!>]/g, "");
			const user = await this.discordClient.users.fetch(cleanId);
			const displayName = user.globalName || user.username;
			return {
				id: { _serialized: user.id },
				name: displayName,
				pushname: displayName,
				number: user.id,
				isUser: !user.bot,
				isBot: user.bot,
				picture: user.displayAvatarURL()
			};
		} catch (error) {
			this.logger.warn(`[getContactDetails] Não foi possível encontrar o usuário ${userId}.`);
			return {
				id: {
					_serialized: String(userId)
						.split("@")[0]
						.replace(/[<@!>]/g, "")
				},
				name: "Usuário Desconhecido",
				isUser: true,
				_isPartial: true
			};
		}
	}

	/**
	 * Obtém a URL do avatar de um usuário no Discord
	 * @param {string|number} userId
	 * @returns {Promise<string|null>}
	 */
	async getProfilePictureUrl(userId) {
		try {
			if (!userId) return null;
			const cleanId = String(userId)
				.split("@")[0]
				.replace(/[<@!>]/g, "")
				.trim();
			if (!cleanId) return null;
			const user = await this.discordClient.users.fetch(cleanId).catch(() => null);
			if (!user) return null;
			return (
				user.displayAvatarURL({
					extension: "png",
					size: 512,
					forceStatic: false
				}) || null
			);
		} catch (error) {
			this.logger.debug(
				`[getProfilePictureUrl] Erro ao obter avatar do Discord para ${userId}: ${error.message}`
			);
			return null;
		}
	}

	async getChatDetails(channelId) {
		try {
			let channel = null;
			let guild = null;

			try {
				channel = await this.discordClient.channels.fetch(channelId);
			} catch (chanErr) {
				// Se não encontrar como canal, tenta como Guild ID
				guild = await this.discordClient.guilds.fetch(channelId).catch(() => null);
				if (!guild) throw chanErr;
			}

			const toMembersArray = (collection) => {
				if (!collection) return [];
				if (Array.isArray(collection)) return collection;
				if (typeof collection.values === "function") return Array.from(collection.values());
				return Array.from(collection);
			};

			// Caso seja uma guilda direta
			if (guild && !channel) {
				if (guild.memberCount > guild.members.cache.size) {
					await guild.members.fetch().catch((e) => {
						this.logger.warn(
							`[getChatDetails] Falha ao buscar membros da guilda ${guild.id}: ${e.message}`
						);
					});
				}

				const guildMembers = toMembersArray(guild.members.cache);
				return {
					id: { _serialized: guild.id },
					name: guild.name,
					isGroup: true,
					participants: guildMembers.map((m) => {
						const hasAdminPerm = m.permissions.has(PermissionsBitField.Flags.Administrator);
						const hasSpecificRole = m.roles.cache.some((role) => role.name === "ravenadmin");
						return {
							id: { _serialized: m.id },
							name: m.displayName || m.user.globalName || m.user.username,
							pushname: m.user.username,
							number: m.id,
							isAdmin: hasAdminPerm || hasSpecificRole,
							isBot: m.user.bot
						};
					}),
					groupMetadata: {
						desc: guild.description || ""
					}
				};
			}

			if (channel.isDMBased()) {
				return {
					id: { _serialized: channel.id },
					name: channel.recipient
						? channel.recipient.globalName || channel.recipient.username
						: "DM",
					isGroup: false
				};
			}

			if (channel.guild) {
				if (channel.guild.memberCount > channel.guild.members.cache.size) {
					await channel.guild.members.fetch().catch((e) => {
						this.logger.warn(
							`[getChatDetails] Falha ao buscar membros da guilda ${channel.guild.id}: ${e.message}`
						);
					});
				}
			}

			const membersCollection = channel.members || channel.guild?.members.cache;
			const membersArray = toMembersArray(membersCollection);
			const participants = membersArray.map((m) => {
				const hasAdminPerm = m.permissions.has(PermissionsBitField.Flags.Administrator);
				const hasSpecificRole = m.roles?.cache?.some((role) => role.name === "ravenadmin");
				return {
					id: { _serialized: m.id },
					name: m.displayName || m.user.globalName || m.user.username,
					pushname: m.user.username,
					number: m.id,
					isAdmin: hasAdminPerm || hasSpecificRole,
					isBot: m.user.bot
				};
			});

			return {
				id: { _serialized: channel.id },
				name: channel.name,
				isGroup: true,
				participants,
				groupMetadata: {
					desc: channel.topic || channel.guild?.description || ""
				}
			};
		} catch (error) {
			this.logger.warn(
				`[getChatDetails] Não foi possível encontrar o canal ou guilda ${channelId}:`,
				error
			);
			return { id: { _serialized: channelId }, name: "Canal Desconhecido", _isPartial: true };
		}
	}

	// --- Funções de Mídia (Simuladas) ---

	async createMedia(filePath, customMime = false) {
		const data = await readFileAsync(filePath, { encoding: "base64" });
		const filename = path.basename(filePath);
		const mimetype = customMime || mime.lookup(filePath) || "application/octet-stream";
		return { mimetype, data, filename, isMessageMedia: true };
	}

	async createMediaFromURL(url, options = {}) {
		const filename = path.basename(new URL(url).pathname) || "media_from_url";
		const mimetype = mime.lookup(url.split("?")[0]) || "application/octet-stream";
		return { url, mimetype, filename, isMessageMedia: true };
	}

	async createMediaFromBase64(base64Data, mimetype, filename) {
		const extension = mime.extension(mimetype) ?? "bin";
		return {
			mimetype,
			data: base64Data,
			filename: filename ?? `file.${extension}`,
			source: "base64",
			isMessageMedia: true
		};
	}

	// --- Funções de Cache (Mantidas) ---

	recoverMsgFromCache(messageId) {
		return this.cacheManager.getMessageFromCache(messageId);
	}

	// --- SkipGroups (compatibilidade) ---

	async _loadSkipGroupInfo() {
		try {
			const skipped = await SkipGroups.getInstance().getSkippedGroups(this.id);
			const cleaned = [];
			for (const gid of skipped) {
				if (this.isSystemGroup(gid)) {
					this.logger.warn(
						`[SkipGroups] Removendo grupo de sistema (${gid}) da skip list do bot ${this.id}.`
					);
					await SkipGroups.getInstance().removeSkippedGroup(this.id, gid);
				} else {
					cleaned.push(gid);
				}
			}
			this.skipGroupInfo = cleaned;
			this.logger.info(
				`[SkipGroups] Loaded ${this.skipGroupInfo.length} skipped groups for bot ${this.id}.`
			);
		} catch (error) {
			this.logger.error(`[SkipGroups] Error loading skip groups:`, error);
			this.skipGroupInfo = [];
		}
	}

	async _saveSkipGroupInfo() {
		// Deprecated: saved incrementally
	}

	async addSkipGroup(groupId) {
		if (!this.skipGroupInfo.includes(groupId)) {
			this.skipGroupInfo.push(groupId);
			await SkipGroups.getInstance().addSkippedGroup(this.id, groupId);
			this.logger.info(`[SkipGroups] Added ${groupId} to skip list.`);
		}
	}

	async removeSkipGroup(groupId) {
		const initialLength = this.skipGroupInfo.length;
		this.skipGroupInfo = this.skipGroupInfo.filter((id) => id !== groupId);
		if (this.skipGroupInfo.length < initialLength) {
			await SkipGroups.getInstance().removeSkippedGroup(this.id, groupId);
			this.logger.info(`[SkipGroups] Removed ${groupId} from skip list.`);
		}
	}

	isParticipating(groupId) {
		if (!groupId) return false;
		if (this.isSystemGroup(groupId)) {
			return true;
		}
		if (this.skipGroupInfo && this.skipGroupInfo.includes(groupId)) {
			return false;
		}
		return true;
	}

	isInGroup(groupId) {
		return this.isParticipating(groupId);
	}

	async markNotInGroup(groupId) {
		if (!groupId) return;
		if (this.isSystemGroup(groupId)) {
			this.logger.warn(`[${this.id}] Ignorando markNotInGroup para grupo de sistema: ${groupId}`);
			return;
		}
		await this.addSkipGroup(groupId);
		try {
			if (this.eventHandler?.groups?.[groupId]) {
				const grp = this.eventHandler.groups[groupId];
				if (!grp.botNotInGroup) grp.botNotInGroup = [];
				if (!grp.botNotInGroup.includes(this.id)) {
					grp.botNotInGroup.push(this.id);
				}
			}
			if (this.database?.getGroup && this.database?.saveGroup) {
				const group = await this.database.getGroup(groupId);
				if (group) {
					if (!group.botNotInGroup) group.botNotInGroup = [];
					if (!group.botNotInGroup.includes(this.id)) {
						group.botNotInGroup.push(this.id);
						await this.database.saveGroup(group);
					}
				}
			}
		} catch (error) {
			this.logger.error(`[DiscordBot] Erro ao marcar botNotInGroup:`, error);
		}
	}

	async markInGroup(groupId) {
		if (!groupId) return;
		await this.removeSkipGroup(groupId);
		try {
			if (this.eventHandler?.groups?.[groupId]) {
				const grp = this.eventHandler.groups[groupId];
				if (grp.botNotInGroup && grp.botNotInGroup.includes(this.id)) {
					grp.botNotInGroup = grp.botNotInGroup.filter((b) => b !== this.id);
				}
			}
			if (this.database?.getGroup && this.database?.saveGroup) {
				const group = await this.database.getGroup(groupId);
				if (group && group.botNotInGroup && group.botNotInGroup.includes(this.id)) {
					group.botNotInGroup = group.botNotInGroup.filter((b) => b !== this.id);
					await this.database.saveGroup(group);
				}
			}
		} catch (error) {
			this.logger.error(`[DiscordBot] Erro ao remover botNotInGroup:`, error);
		}
	}

	// --- Funções de Notificação (Adaptadas) ---

	_sendStartupNotifications() {
		if (this.grupoAvisos) {
			const msg = new ReturnMessage(
				this.grupoAvisos,
				`✅ Bot Discord '${this.id}' conectado e operando!`
			);
			this.sendReturnMessages(msg);
		}
	}

	logMsgToGrupo(msg, extra = false) {
		if (this.grupoLogs && msg) {
			this.logger.info(`[logMsgToGrupo] ${msg}`, extra);
			this.sendMessage(this.grupoLogs, msg);
		}
	}

	// --- Funções NÃO IMPLEMENTADAS / PLACEHOLDERS ---

	_unimplemented(methodName) {
		this.logger.warn(
			`[${this.id}] Método '${methodName}' não é aplicável ou implementado para Discord.`
		);
		return Promise.resolve(true);
	}

	logout() {
		return this._unimplemented("logout");
	}
	deleteInstance() {
		return this._unimplemented("deleteInstance");
	}
	createInstance() {
		return this._unimplemented("createInstance");
	}
	recreateInstance() {
		return this._unimplemented("recreateInstance");
	}
	updateVersions() {
		return this._unimplemented("updateVersions");
	}

	async sendReaction(chatId, messageId, emoji) {
		try {
			const channel = await this.discordClient.channels.fetch(chatId);
			const msg = await channel.messages.fetch(messageId);

			for (const r of msg.reactions.cache.values()) {
				if (r.me) {
					await r.users.remove(this.discordClient.user.id).catch(() => {});
				}
			}

			await msg.react(emoji);

			return true;
		} catch (e) {
			this.logger.error(`[sendReaction] Falha ao reagir à mensagem ${messageId} em ${chatId}`, e);
			return false;
		}
	}
	async removeReaction(chatId, messageId, emojiString) {
		try {
			// 1. Parse the emoji string to get its 'identifier'
			// For '👍', identifier is '👍'
			// For '<:myemoji:12345>', identifier is '12345'
			const customEmojiMatch = emojiString.match(/<a?:.*?:(\d+)>/);
			const emojiIdentifier = customEmojiMatch ? customEmojiMatch[1] : emojiString;

			// 2. Fetch the message
			const channel = await this.discordClient.channels.fetch(chatId);
			const msg = await channel.messages.fetch(messageId);

			// 3. Find the specific reaction from the cache
			const reaction = msg.reactions.cache.get(emojiIdentifier);

			// 4. If the reaction exists AND the bot is one of the users ('me'), remove it.
			if (reaction && reaction.me) {
				await reaction.users.remove(this.discordClient.user.id);
			}

			// Return true because the operation succeeded (even if no removal was needed)
			return true;
		} catch (e) {
			// This will catch permissions errors, or if the channel/message is deleted
			this.logger.error(
				`[removeReaction] Falha ao tentar remover reação ${emojiString} de ${messageId}`,
				e
			);
			return false;
		}
	}

	async updateProfileStatus(status) {
		if (process.env.DISABLE_ACTIVITY === "true") return true;
		try {
			this.discordClient.user.setActivity(status);
			return true;
		} catch (e) {
			this.logger.error(`[updateProfileStatus] Falha ao definir status:`, e);
			return false;
		}
	}

	// --- Métodos de Grupo/Instância (Não aplicáveis) ---
	async getBase64FromMediaMessage(msg) {
		return this._unimplemented("getBase64FromMediaMessage");
	}
	async sendContact(chatId, contact) {
		return this._unimplemented("sendContact");
	}
	async sendPoll(chatId, poll) {
		return this._unimplemented("sendPoll");
	}
	async updateGroupSubject(chatId, title) {
		return this._unimplemented("updateGroupSubject");
	}
	async leaveGroup(groupId) {
		return this._unimplemented("leaveGroup");
	}
	async acceptInviteCode(code) {
		return this._unimplemented("acceptInviteCode");
	}
	async inviteInfo(code) {
		return this._unimplemented("inviteInfo");
	}
	async updatePrivacySettings(settings) {
		return this._unimplemented("updatePrivacySettings");
	}
	async updateProfilePicture(pic) {
		return this._unimplemented("updateProfilePicture");
	}

	/**
	 * Altera o apelido (nickname) do bot dentro de uma guilda específica.
	 * @param {string} guildId - ID da guilda (servidor)
	 * @param {string|null} newNick - Novo apelido ou null/vazio para resetar
	 * @returns {Promise<boolean>}
	 */
	async setGuildNickname(guildId, newNick) {
		try {
			if (!this.discordClient) throw new Error("Cliente Discord não inicializado.");
			const guild =
				this.discordClient.guilds.cache.get(guildId) ||
				(await this.discordClient.guilds.fetch(guildId).catch(() => null));
			if (!guild) throw new Error("Servidor Discord não encontrado.");

			const cleanNick = typeof newNick === "string" ? newNick.trim() : null;
			await guild.members.editMe({ nick: cleanNick || null });
			this.logger.info(
				`[${this.id}] Apelido alterado na guilda ${guildId} para: ${cleanNick || "padrão"}`
			);
			return true;
		} catch (err) {
			this.logger.error(`[${this.id}] Erro ao alterar apelido na guilda ${guildId}:`, err);
			throw err;
		}
	}

	/**
	 * Altera o avatar (foto de perfil) do bot dentro de uma guilda específica.
	 * @param {string} guildId - ID da guilda (servidor)
	 * @param {Buffer|string|null} avatarData - Buffer, Data URI, URL ou null para resetar
	 * @returns {Promise<boolean>}
	 */
	async setGuildAvatar(guildId, avatarData) {
		try {
			if (!this.discordClient) throw new Error("Cliente Discord não inicializado.");
			const guild =
				this.discordClient.guilds.cache.get(guildId) ||
				(await this.discordClient.guilds.fetch(guildId).catch(() => null));
			if (!guild) throw new Error("Servidor Discord não encontrado.");

			await guild.members.editMe({ avatar: avatarData || null });
			this.logger.info(`[${this.id}] Avatar do servidor alterado com sucesso na guilda ${guildId}`);
			return true;
		} catch (err) {
			this.logger.error(`[${this.id}] Erro ao alterar avatar na guilda ${guildId}:`, err);
			throw err;
		}
	}
	deleteMessageByKey(key) {
		return this._unimplemented("deleteMessageByKey");
	}

	// --- Compatibilidade com WhatsAppBotGo ---

	_normalizeId(id) {
		if (typeof id !== "string" || !id) return "";
		return id.split("@")[0].split(":")[0];
	}

	async isUserAdminInGroup(userId, groupId) {
		return this.adminUtils.isAdmin(userId, { id: groupId }, null, this);
	}

	notInWhitelist(author) {
		const cleanAuthor = String(author).replace(/\D/g, "");
		return !this.whitelist.includes(cleanAuthor);
	}

	validURL(str) {
		try {
			new URL(str);
			return true;
		} catch {
			return false;
		}
	}

	getLidFromPn(PN, chat) {
		const participants = chat?.participants || [];
		const found = participants.find((p) => {
			const number = p.id?._serialized || "";
			return number.startsWith(PN);
		});
		return found ? found.id._serialized : PN;
	}

	/**
	 * Verifica se um chat/grupo é um grupo de sistema do bot (logs, invites, avisos, anúncios, dossiês, estabilidade).
	 * Grupos de sistema nunca devem ser adicionados à skip list nem bloqueados em isParticipating.
	 * @param {string} groupId - ID do grupo a verificar
	 * @returns {boolean}
	 */
	isSystemGroup(groupId) {
		if (!groupId) return false;
		const clean = (id) => String(id).split("@")[0].trim();
		const targetClean = clean(groupId);
		const targetRaw = String(groupId).trim();

		const matches = (sysConfig) => {
			if (!sysConfig) return false;
			const list = Array.isArray(sysConfig)
				? sysConfig
				: typeof sysConfig === "string" && sysConfig.includes(",")
					? sysConfig.split(",").map((g) => g.trim())
					: [sysConfig];
			return list.some((g) => clean(g) === targetClean || String(g).trim() === targetRaw);
		};

		return (
			matches(this.grupoLogs) ||
			matches(this.grupoInvites) ||
			matches(this.grupoAvisos) ||
			this.isDossieGroup(groupId)
		);
	}

	/**
	 * Verifica se um chat/grupo é o grupo de dossiês do bot
	 * @param {string} groupId - ID do canal/grupo a verificar
	 * @returns {boolean}
	 */
	isDossieGroup(groupId) {
		if (!this.dossieGroups || !groupId) return false;
		const clean = (id) => String(id).split("@")[0].trim();
		const targetClean = clean(groupId);
		const groups = Array.isArray(this.dossieGroups)
			? this.dossieGroups
			: typeof this.dossieGroups === "string" && this.dossieGroups.includes(",")
				? this.dossieGroups.split(",").map((g) => g.trim())
				: [this.dossieGroups];
		return groups.some(
			(g) => clean(g) === targetClean || String(g).trim() === String(groupId).trim()
		);
	}

	getPnFromLid(lid, chat) {
		const participants = chat?.participants || [];
		const found = participants.find((p) => p.id?._serialized?.startsWith(lid));
		return found ? found.id._serialized : lid;
	}

	async fetchPushNameFromCache(id) {
		return await this.cacheManager.getPushnameFromCache(id);
	}

	shouldDiscardMessage() {
		return false;
	}
	rndString() {
		return (Math.random() + 1).toString(36).substring(7);
	}

	// --- Funções Utilitárias ---
	getCurrentTimestamp() {
		return Math.floor(Date.now() / 1000);
	}
}

module.exports = DiscordBot;
