const StreamMonitor = require("./services/StreamMonitor");
const Logger = require("./utils/Logger");
const LLMService = require("./services/LLMService");
const ReturnMessage = require("./models/ReturnMessage");
const path = require("path");
const fs = require("fs").promises;
const fsSync = require("fs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const Database = require("./utils/Database");
const AdminUtils = require("./utils/AdminUtils");
const storageService = require("./services/StorageService");
const TelegramNotificationService = require("./services/TelegramNotificationService");
const { escapeHtml } = require("./utils/TelegramMarkupHelper");
const telemetry = require("./telemetry");

const PLATFORM_LABELS = {
	twitch: "Twitch",
	kick: "Kick",
	youtube: "YouTube",
	tiktok: "TikTok"
};

// Plataformas com vídeos gravados além de lives (canal tem notifyVideos/notifyLives e videoConfig)
const VIDEO_PLATFORMS = new Set(["youtube", "tiktok"]);

/**
 * Sistema para gerenciamento de monitoramento de streams (Singleton)
 */
class StreamSystem {
	static instance = null;

	/**
	 * Obtém a instância do StreamSystem
	 * @returns {StreamSystem}
	 */
	static getInstance() {
		if (!StreamSystem.instance) {
			StreamSystem.instance = new StreamSystem();
		}
		return StreamSystem.instance;
	}

	constructor() {
		if (StreamSystem.instance) return StreamSystem.instance;

		this.bots = [];
		this.logger = new Logger("stream-system");
		this.llmService = LLMService.getInstance();
		this.streamMonitor = null;
		this.database = Database.getInstance();
		// Assume que o path do banco é o mesmo pra todos (global)
		this.dataPath = this.database.databasePath;
		this.mediaPath = path.join(this.dataPath, "media");
		this.cachedGroupPhotos = new Map();
		this.closeGroupTimers = new Map();
		this.adminUtils = AdminUtils.getInstance();
		this.initialized = false;
		this.initializing = false;
		this.initTimeout = null;
		this.debugNotificacoes = false;

		StreamSystem.instance = this;
	}

	/**
	 * Registra um bot no sistema
	 * @param {Object} bot
	 */
	registerBot(bot) {
		if (!this.bots.some((b) => b.id === bot.id)) {
			this.bots.push(bot);
			// Disponibiliza o streamMonitor para o bot (se já existir)
			if (this.streamMonitor) {
				bot.streamMonitor = this.streamMonitor;
			}
			//this.logger.info(`Bot registrado no sistema de streams: ${bot.id}`);
		}
	}

	/**
	 * Inicializa o sistema de monitoramento
	 */
	async initialize(force = false) {
		if (this.initialized) return true;

		if (this.initializing && !force) return;

		if (!force) {
			if (this.initTimeout) return; // already scheduled

			this.initializing = true;
			this.logger.info(
				"Agendando inicialização do sistema de monitoramento de streams para 3 minutos após o bot iniciar totalmente..."
			);
			this.initTimeout = setTimeout(() => {
				this.initTimeout = null;
				this.initialize(true);
			}, 180000); // 3 minutes
			return;
		}

		if (this.initTimeout) {
			clearTimeout(this.initTimeout);
			this.initTimeout = null;
		}

		try {
			this.initializing = true;
			// Obtém a instância compartilhada do StreamMonitor
			// Usa o número de bots registrados ou padrão 50 para max listeners
			this.streamMonitor = StreamMonitor.getInstance(
				[],
				this.bots.length > 0 ? this.bots.length * 10 : 50
			);

			// Registra manipuladores de eventos
			this.registerEventHandlers();

			// Carrega canais para monitorar
			await this.loadChannelsToMonitor(false);

			// Inicia o monitoramento
			if (!this.streamMonitor.isMonitoring) {
				this.streamMonitor.startMonitoring();
			}

			// Atualiza referência do monitor nos bots
			this.bots.forEach((bot) => {
				bot.streamMonitor = this.streamMonitor;
			});

			this.initialized = true;
			this.initializing = false;
			this.logger.info("Sistema de monitoramento de streams inicializado (Singleton)");
			return true;
		} catch (error) {
			this.initializing = false;
			this.logger.error("Erro ao inicializar sistema de monitoramento de streams:", error);
			return false;
		}
	}

	/**
	 * Registra manipuladores de eventos
	 */
	registerEventHandlers() {
		// Evento de stream online
		this.streamMonitor.on("streamOnline", async (data) => {
			try {
				this.logger.info(`Evento de stream online: ${data.platform}/${data.channelName}`);
				await this.handleStreamOnline(data);
			} catch (error) {
				this.logger.error(`Erro ao processar evento de stream online:`, error);
			}
		});

		// Evento de stream offline
		this.streamMonitor.on("streamOffline", async (data) => {
			try {
				this.logger.info(`Evento de stream offline: ${data.platform}/${data.channelName}`);
				await this.handleStreamOffline(data);
			} catch (error) {
				this.logger.error(`Erro ao processar evento de stream offline:`, error);
			}
		});

		// Evento de novo vídeo
		this.streamMonitor.on("newVideo", async (data) => {
			try {
				this.logger.info(`Evento de novo vídeo: ${data.platform}/${data.channelName}`);
				await this.handleNewVideo(data);
			} catch (error) {
				this.logger.error(`Erro ao processar evento de novo vídeo:`, error);
			}
		});

		// Evento de canal não encontrado
		this.streamMonitor.on("channelNotFound", async (data) => {
			await telemetry.withSpan(
				"streams channel_not_found.notify",
				{
					root: true,
					attributes: {
						"ravena.stream.platform": data.platform || "unknown",
						"ravena.stream.status": data.channelStatus ?? "unknown",
						...(data.groupId ? telemetry.chatIdAttr(data.groupId) : {})
					}
				},
				async (span) => {
					try {
						this.logger.info(
							`Evento de canal não encontrado: ${data.platform}/${data.channelName} (status: ${data.channelStatus ?? "unknown"})`
						);

						if (!data.groupId) {
							return;
						}

						const platformName = PLATFORM_LABELS[data.platform] ?? data.platform;

						// Monta o link público do canal
						let channelLink = "";
						if (data.platform === "twitch") {
							channelLink = `https://www.twitch.tv/${data.channelName}`;
						} else if (data.platform === "kick") {
							channelLink = `https://kick.com/${data.channelName}`;
						} else if (data.platform === "youtube") {
							channelLink = `https://www.youtube.com/@${data.channelName}`;
						} else if (data.platform === "tiktok") {
							channelLink = `https://www.tiktok.com/@${data.channelName}`;
						}

						// Personaliza a mensagem com base no status detectado
						let motivoTexto;
						if (data.channelStatus === "banned") {
							motivoTexto = `⛔ O canal parece estar <b>suspenso/banido</b> pela plataforma por violação dos Termos de Serviço ou Diretrizes da Comunidade.`;
						} else if (data.channelStatus === "deleted") {
							motivoTexto = `❌ O canal parece ter sido <b>deletado ou trocou de nome</b>.`;
						} else {
							motivoTexto = `⚠️ O canal apresentou erros consecutivos de "não encontrado". <b>Verifique se o nome está correto.</b>`;
						}

						const linkTexto = channelLink ? `\n🔗 ${escapeHtml(channelLink)}` : "";
						const groupLabel = data.groupName
							? `${escapeHtml(data.groupName)} (<code>${escapeHtml(data.groupId)}</code>)`
							: `<code>${escapeHtml(data.groupId)}</code>`;

						const msgAviso =
							`⚠️ <b>Canal Temporariamente Pausado</b>\n\n` +
							`O canal <b>${escapeHtml(data.channelName)}</b> (${escapeHtml(platformName)}) foi pausado temporariamente.${linkTexto}\n\n` +
							`${motivoTexto}\n\n` +
							`<i>O monitoramento será reativado automaticamente após esse período.</i>\n\n` +
							`👥 ${groupLabel}`;

						const notifier = TelegramNotificationService.getInstance();
						const result = await notifier.sendAlert(msgAviso, { parse_mode: "HTML" });
						if (!result?.success) {
							this.logger.warn(
								`[channelNotFound] Falha ao enviar aviso para o Telegram: ${result?.error || "desconhecido"}`
							);
						}
					} catch (error) {
						telemetry.recordError(span, error);
						this.logger.error(`Erro ao processar evento de canal não encontrado:`, error);
					}
				}
			);
		});
	}

	/**
	 * Verifica se o resultado ou erro indica que o bot não participa do grupo
	 * @param {any} res
	 * @returns {boolean}
	 * @private
	 */
	_isNotInGroupResult(res) {
		if (!res) return false;
		if (res.notInGroup) return true;
		if (res.error?.notInGroup) return true;
		const err = res.error || res;
		const errorDetails = [
			err.message,
			err.data?.error,
			err.data?.message,
			err.response?.data?.error,
			err.response?.data?.message,
			typeof err === "string" ? err : null
		]
			.filter((s) => typeof s === "string")
			.join(" ")
			.toLowerCase();

		return (
			errorDetails.includes("not participating") ||
			errorDetails.includes("not_participating") ||
			errorDetails.includes("no longer a participant") ||
			errorDetails.includes("not in group") ||
			errorDetails.includes("that group does not exist") ||
			errorDetails.includes("não participa") ||
			errorDetails.includes("fora do grupo")
		);
	}

	/**
	 * Encontra o primeiro bot adequado para enviar mensagem em um grupo
	 * @param {string} groupId
	 * @returns {Promise<Object|null>}
	 */
	async findBotForGroup(groupId, group = null) {
		const bots = await this.findBotsForGroup(groupId, group);
		return bots.length > 0 ? bots[0] : null;
	}

	/**
	 * Encontra bots adequados para enviar mensagem em um grupo
	 * @param {string} groupId
	 * @param {Object} [group=null]
	 * @returns {Promise<Array<Object>>}
	 */
	async findBotsForGroup(groupId, group = null) {
		const candidates = [];
		const gidStr = groupId.toString();

		const isWhatsAppGroup = gidStr.includes("@");
		const isTelegramGroup = gidStr.startsWith("-");
		// IDs do Discord são numéricos e longos (geralmente 18+ caracteres)
		const isDiscordGroup = !isWhatsAppGroup && !isTelegramGroup && gidStr.length >= 17;

		let groupObj = group;
		if (!groupObj && this.database && typeof this.database.getGroup === "function") {
			try {
				groupObj = await this.database.getGroup(groupId);
			} catch (e) {
				// Ignora erro
			}
		}

		const excludedBotNames = new Set(
			Array.isArray(groupObj?.botNotInGroup) ? groupObj.botNotInGroup : []
		);

		// Itera sobre os bots registrados para encontrar os que podem participar do grupo
		for (const bot of this.bots) {
			try {
				// Verifica compatibilidade de plataforma
				if (bot.useTelegram) {
					// Bot Telegram não pode enviar para grupo WhatsApp ou Discord
					if (isWhatsAppGroup || isDiscordGroup) continue;
				} else if (bot.useDiscord) {
					// Bot Discord não pode enviar para WhatsApp ou Telegram
					if (isWhatsAppGroup || isTelegramGroup) continue;
				} else {
					// Bot WhatsApp não pode enviar para Telegram ou Discord (que não tem @)
					if (!isWhatsAppGroup) continue;
				}

				// Deve estar conectado (ou se não tiver a propriedade, assume pronto)
				if (bot.isConnected === false) continue;

				// Verifica se o bot foi marcado no grupo como não participante
				if (excludedBotNames.has(bot.id) || excludedBotNames.has(bot.name)) continue;

				// Verifica método isInGroup / isParticipating se existir
				if (typeof bot.isParticipating === "function" && !bot.isParticipating(groupId)) {
					continue;
				}

				// Verifica flag se o bot já foi marcado como não estando no grupo
				if (bot.skipGroupInfo?.includes(groupId)) continue;

				candidates.push(bot);
			} catch (e) {
				// Ignora erro
			}
		}

		// Prioriza bots conhecidos que já estão participando do grupo (group.botsInGroup)
		const knownBotsInGroup = new Set(
			Array.isArray(groupObj?.botsInGroup) ? groupObj.botsInGroup : []
		);

		if (knownBotsInGroup.size > 0 && candidates.length > 1) {
			candidates.sort((a, b) => {
				const aIn =
					knownBotsInGroup.has(a.id) || knownBotsInGroup.has(a.name) || knownBotsInGroup.has(a.nome)
						? 1
						: 0;
				const bIn =
					knownBotsInGroup.has(b.id) || knownBotsInGroup.has(b.name) || knownBotsInGroup.has(b.nome)
						? 1
						: 0;
				return bIn - aIn;
			});
		}

		return candidates;
	}

	/**
	 * Carrega canais para monitorar a partir dos grupos cadastrados
	 * @param {boolean} cleanup - Se deve verificar e remover canais inexistentes (default: false)
	 */
	async loadChannelsToMonitor(cleanup = false) {
		try {
			// Obtém todos os grupos do banco global
			const groups = await this.database.getGroups();

			const subscribedChannels = {
				twitch: [],
				kick: [],
				youtube: [],
				tiktok: []
			};

			const now = new Date();

			// Processa cada grupo
			for (const group of groups) {
				let groupModified = false;
				const platforms = ["twitch", "kick", "youtube", "tiktok"];

				for (const platform of platforms) {
					if (group[platform] && Array.isArray(group[platform])) {
						const channelsToRemove = [];

						for (const channelConfig of group[platform]) {
							// Verifica se o canal está pausado
							if (channelConfig.pausedUntil) {
								if (new Date(channelConfig.pausedUntil) > now) {
									// Pausado, pula o monitoramento
									continue;
								} else {
									// Pausa expirada, reativa
									this.logger.info(
										`Reativando canal ${platform}/${channelConfig.channel} no grupo ${group.id} (pausa expirada no carregamento)`
									);
									delete channelConfig.pausedUntil;
									delete channelConfig.pausedReason;
									groupModified = true;
								}
							}

							// Caso específico de limpeza da Twitch
							if (platform === "twitch") {
								if (
									(!channelConfig.channel.startsWith("xxx_") &&
										!channelConfig.channel.includes("twitchtv")) ||
									!channelConfig.channel.includes("twitch.tv")
								) {
									if (cleanup && this.streamMonitor) {
										const channelExists = await this.streamMonitor.twitchChannelExists(
											channelConfig.channel
										);
										if (!channelExists) {
											channelsToRemove.push(channelConfig.channel.toLowerCase());
											continue;
										}
										await sleep(500);
									}

									if (!subscribedChannels.twitch.includes(channelConfig.channel)) {
										this.streamMonitor.subscribe(channelConfig.channel, "twitch");
										subscribedChannels.twitch.push(channelConfig.channel);
									}
								}
							} else {
								// Kick, YouTube e TikTok
								if (!subscribedChannels[platform].includes(channelConfig.channel)) {
									this.streamMonitor.subscribe(channelConfig.channel, platform);
									subscribedChannels[platform].push(channelConfig.channel);
								}
							}
						}

						if (cleanup && platform === "twitch" && channelsToRemove.length > 0) {
							group.twitch = group.twitch.filter(
								(c) => !channelsToRemove.includes(c.channel.toLowerCase())
							);
							groupModified = true;
						}
					}
				}

				if (groupModified) {
					await this.database.saveGroup(group);
				}
			}

			this.logger.info(
				`Carregados para monitoramento: ${subscribedChannels.twitch.length} canais Twitch, ${subscribedChannels.kick.length} canais Kick, ${subscribedChannels.youtube.length} canais YouTube e ${subscribedChannels.tiktok.length} canais TikTok`
			);
		} catch (error) {
			this.logger.error("Erro ao carregar canais para monitorar:", error);
		}
	}

	/**
	 * Manipula evento de stream online
	 * @param {Object} data - Dados do evento
	 */
	async handleStreamOnline(data) {
		try {
			const groups = await this.database.getGroups();

			for (const groupData of groups) {
				if (!groupData[data.platform]) continue;

				const channelConfig = groupData[data.platform].find(
					(c) => c.channel.toLowerCase() === data.channelName.toLowerCase()
				);

				if (!channelConfig) continue;

				// Para plataformas com vídeos (YouTube/TikTok), verifica se lives estão ativadas para este canal
				if (VIDEO_PLATFORMS.has(data.platform) && channelConfig.notifyLives === false) continue;

				await this.processStreamEvent(groupData, channelConfig, data, "online");
			}
		} catch (error) {
			this.logger.error("Erro ao manipular evento de stream online:", error);
		}
	}

	/**
	 * Manipula evento de stream offline
	 * @param {Object} data - Dados do evento
	 */
	async handleStreamOffline(data) {
		try {
			const groups = await this.database.getGroups();

			for (const groupData of groups) {
				if (!groupData[data.platform]) continue;

				const channelConfig = groupData[data.platform].find(
					(c) => c.channel.toLowerCase() === data.channelName.toLowerCase()
				);

				if (!channelConfig) continue;

				// Para plataformas com vídeos (YouTube/TikTok), verifica se lives estão ativadas para este canal
				if (VIDEO_PLATFORMS.has(data.platform) && channelConfig.notifyLives === false) continue;

				await this.processStreamEvent(groupData, channelConfig, data, "offline");
			}
		} catch (error) {
			this.logger.error("Erro ao manipular evento de stream offline:", error);
		}
	}

	/**
	 * Manipula evento de novo vídeo
	 * @param {Object} data - Dados do evento
	 */
	async handleNewVideo(data) {
		try {
			const groups = await this.database.getGroups();

			for (const groupData of groups) {
				const platformChannels = groupData[data.platform ?? "youtube"];
				if (!Array.isArray(platformChannels)) continue;

				const channelConfig = platformChannels.find(
					(c) => c.channel.toLowerCase() === data.channelName.toLowerCase()
				);

				if (!channelConfig) continue;

				// Verifica se a notificação de vídeos está habilitada
				if (channelConfig.notifyVideos === false) continue;

				await this.processStreamEvent(groupData, channelConfig, data, "video");
			}
		} catch (error) {
			this.logger.error("Erro ao manipular evento de novo vídeo:", error);
		}
	}

	/**
	 * Processa notificação de evento de stream para um grupo
	 * @param {Object} group - Dados do grupo
	 * @param {Object} channelConfig - Configuração do canal
	 * @param {Object} eventData - Dados do evento
	 * @param {string} eventType - Tipo de evento ('online', 'offline' ou 'video')
	 */
	async processStreamEvent(group, channelConfig, eventData, eventType) {
		try {
			if (group.paused) return;

			// Encontra bots candidatos
			const bots = await this.findBotsForGroup(group.id, group);

			if (bots.length === 0) {
				// Nenhum bot disponível para este grupo (todos ignoraram ou nenhum registrado)
				this.logger.warn(
					`[processStreamEvent] Sem bots disponíveis para ${group.name} (${group.id}) - evento ${eventType}/${eventData.platform}/${eventData.channelName} não enviado`
				);
				return;
			}

			// Obtém a configuração apropriada (para vídeos, prioriza videoConfig com fallback para onConfig)
			let config;
			if (eventType === "video") {
				config =
					channelConfig.videoConfig?.media && channelConfig.videoConfig.media.length > 0
						? channelConfig.videoConfig
						: channelConfig.onConfig;
			} else if (eventType === "online") {
				config = channelConfig.onConfig;
			} else {
				config = channelConfig.offConfig;
			}

			// Verifica se há algo para notificar
			const hasMedia = config && config.media && config.media.length > 0;
			const hasTitleChange = channelConfig.changeTitleOnEvent;
			const hasPhotoChange = channelConfig.changePhotoOnEvent === true;
			const hasMentions =
				channelConfig.mentionAllMembers && (eventType === "online" || eventType === "video");
			const hasAI = channelConfig.useAI && (eventType === "online" || eventType === "video");
			const hasCloseGroup = eventType !== "video" && channelConfig.closeGroupOnLive === true;

			// Log detalhado para diagnosticar eventos que não geram notificações
			if (!hasMedia && !hasTitleChange && !hasPhotoChange && !hasAI && !hasCloseGroup) {
				this.logger.warn(
					`[processStreamEvent] Sem mídia, title change, photo change, IA nem fecharGrupo configurado para ${group.name}/${eventData.channelName} (${eventType}) — evento ignorado`
				);
				return;
			}

			// Tenta enviar com cada bot candidato até conseguir
			let sentSuccess = false;
			let titleChanged = false;
			let photoChanged = false;
			const notInGroupErrors = [];

			for (const bot of bots) {
				try {
					const returnMessages = [];

					// Processa alteração de título (se habilitada e apenas para lives online/offline, nunca para novos vídeos gravados)
					if (eventType !== "video" && channelConfig.changeTitleOnEvent && !titleChanged) {
						this.logger.debug(`[processStreamEvent] ${group.name} -> changeTitleOnEvent 'true'`);
						titleChanged = await this.changeGroupTitleForStream(
							bot,
							group,
							channelConfig,
							eventData,
							eventType
						);
					}

					// Processa alteração de foto do grupo (se habilitada e apenas para lives online/offline, nunca para vídeos gravados)
					if (eventType !== "video" && channelConfig.changePhotoOnEvent && !photoChanged) {
						this.logger.debug(`[processStreamEvent] ${group.name} -> changePhotoOnEvent 'true'`);
						photoChanged = await this.changeGroupPhotoForStream(
							bot,
							group,
							channelConfig,
							eventData,
							eventType
						);
					}

					// Obter menções
					let mentions = [];
					if (
						channelConfig.mentionAllMembers &&
						(eventType === "online" || eventType === "video")
					) {
						mentions = await this.getAllMembersMentions(bot, group.id);
					}

					// Gera mensagens de mídia
					if (config && config.media) {
						for (const mediaItem of config.media) {
							const returnMessage = await this.createEventNotification(
								bot,
								group,
								mediaItem,
								eventData,
								channelConfig,
								mentions
							);
							if (returnMessage) {
								returnMessages.push(returnMessage);
							}
						}
					}

					// Gera mensagem de IA
					if (channelConfig.useAI && (eventType === "online" || eventType === "video")) {
						const aiMessage = await this.createAINotification(bot, group, eventData, channelConfig);
						if (aiMessage) {
							returnMessages.push(aiMessage);
						}
					}

					// Tenta enviar
					if (returnMessages.length > 0) {
						const resultados = await bot.sendReturnMessages(returnMessages);

						// Verifica se houve erro de envio específico de "não está no grupo"
						let botNotInGroupError = false;

						for (const res of resultados) {
							if (this._isNotInGroupResult(res)) {
								botNotInGroupError = true;
								break;
							}
						}

						if (
							!botNotInGroupError &&
							typeof bot.isParticipating === "function" &&
							!bot.isParticipating(group.id)
						) {
							botNotInGroupError = true;
						}

						if (botNotInGroupError) {
							this.logger.warn(`Bot ${bot.id} não está no grupo ${group.id}, marcando para pular.`);
							if (bot.markNotInGroup) {
								await bot.markNotInGroup(group.id);
							} else if (bot.addSkipGroup) {
								await bot.addSkipGroup(group.id);
							}
							notInGroupErrors.push(bot.id);
							continue; // Tenta próximo bot
						}

						const sentAny =
							Array.isArray(resultados) &&
							resultados.some((res) => res && !res.error && !res.skipped);

						if (!sentAny) {
							this.logger.warn(
								`Bot ${bot.id} não conseguiu entregar mensagens para ${group.name} (${group.id}), tentando próximo bot.`
							);
							continue; // Tenta próximo bot
						}

						// Sucesso no envio das mensagens!
						sentSuccess = true;
						this.logger.info(
							`Notificação de ${eventData.platform}/${eventData.channelName} enviada para ${group.name} (${group.id}) via ${bot.id}`
						);

						// Encaminha as mensagens para os canais do WhatsApp configurados
						const forwardTargets = Array.isArray(channelConfig.forwardToChannels)
							? channelConfig.forwardToChannels
							: Array.isArray(channelConfig.encaminharCanais)
								? channelConfig.encaminharCanais
								: [];

						if (forwardTargets.length > 0) {
							for (const channelJid of forwardTargets) {
								try {
									const channelMessages = returnMessages.map(
										(msg) =>
											new ReturnMessage({
												chatId: channelJid,
												content: msg.content,
												options: {
													...(msg.options || {}),
													mentions: [] // remove menções do grupo para newsletter
												}
											})
									);
									await bot.sendReturnMessages(channelMessages);
									this.logger.info(
										`Notificação de stream encaminhada para canal do WhatsApp ${channelJid} via ${bot.id}`
									);
								} catch (fwdErr) {
									this.logger.warn(
										`Falha ao encaminhar notificação de stream para o canal ${channelJid}:`,
										fwdErr
									);
								}
							}
						}

						if (this.debugNotificacoes && bot.grupoLogs) {
							await bot.sendMessage(
								bot.grupoLogs,
								`✅ [DEBUG][StreamSystem] Notificação enviada para ${group.name} via ${bot.id}`
							);
						}
						break; // Sai do loop de bots
					} else {
						// Nenhuma mensagem gerada.
						// Se era pra mudar o título ou fechar grupo e conseguimos (ou não era pra mudar), consideramos sucesso.
						if (
							!channelConfig.changeTitleOnEvent ||
							titleChanged ||
							channelConfig.closeGroupOnLive
						) {
							sentSuccess = true;
							break;
						}
						// Se falhou em mudar o título e não tinha mensagens, continua tentando com o próximo bot
					}
				} catch (err) {
					this.logger.error(`Erro ao tentar enviar com bot ${bot.id} para grupo ${group.id}:`, err);
					if (this._isNotInGroupResult(err)) {
						if (bot.markNotInGroup) await bot.markNotInGroup(group.id);
						else if (bot.addSkipGroup) await bot.addSkipGroup(group.id);
						notInGroupErrors.push(bot.id);
					}
					// Continua para o próximo bot
				}
			}

			// Garante que a alteração de título seja realizada mesmo que o bot que enviou as mensagens não tenha conseguido alterar o título
			if (eventType !== "video" && channelConfig.changeTitleOnEvent && !titleChanged) {
				for (const bot of bots) {
					try {
						titleChanged = await this.changeGroupTitleForStream(
							bot,
							group,
							channelConfig,
							eventData,
							eventType
						);
						if (titleChanged) {
							this.logger.info(
								`Título do grupo ${group.name} (${group.id}) alterado com sucesso via bot ${bot.id}`
							);
							break;
						}
					} catch (e) {
						// Ignora e tenta o próximo bot
					}
				}
			}

			// Garante que a alteração de foto seja realizada mesmo que o bot que enviou as mensagens não tenha conseguido alterar a foto
			if (eventType !== "video" && channelConfig.changePhotoOnEvent === true && !photoChanged) {
				for (const bot of bots) {
					try {
						photoChanged = await this.changeGroupPhotoForStream(
							bot,
							group,
							channelConfig,
							eventData,
							eventType
						);
						if (photoChanged) break;
					} catch (e) {
						// Ignora e tenta o próximo bot
					}
				}
			}

			// Processa fechamento / reabertura do grupo para transmissões ao vivo
			if (eventType !== "video" && channelConfig.closeGroupOnLive) {
				if (eventType === "online") {
					await this.closeGroupForStream(
						group.id,
						eventData.platform,
						eventData.channelName,
						channelConfig.closeGroupDuration
					);
				} else if (eventType === "offline") {
					await this.openGroupForStream(group.id, eventData.platform, eventData.channelName);
				}
			}

			// Se todos os bots falharam por não estarem no grupo
			if (!sentSuccess && notInGroupErrors.length === bots.length) {
				this.logger.warn(
					`[processStreamEvent] Nenhum bot conseguiu enviar notificação para ${group.name} (${group.id}) — todos removidos/sem permissão`
				);
				// Opcional: Pausar o grupo ou marcar algo no DB global
			} else if (!sentSuccess) {
				// Bots tentaram enviar mas falharam por outros motivos
				this.logger.warn(
					`[processStreamEvent] Nenhuma notificação enviada para ${group.name} (${group.id}) — todos os bots falharam (erros: ${notInGroupErrors.join(", ")}). Config: media=${hasMedia}, titleChange=${hasTitleChange}, photoChange=${hasPhotoChange}, mentions=${hasMentions}, AI=${hasAI}`
				);
			}
		} catch (error) {
			this.logger.error(`Erro ao processar evento de stream para ${group.id}:`, error);
		}
	}

	/**
	 * Obtém as menções para todos os membros do grupo
	 */
	async getAllMembersMentions(bot, groupId) {
		try {
			const group = await this.database.getGroup(groupId);
			if (!group) return [];

			const chat = await bot.client.getChatById(groupId);
			if (!chat || !chat.isGroup) return [];

			const ignoredUsers = group.ignoredUsers ?? [];

			const participants = chat.participants.filter((participant) => {
				const userIdentifiers = [
					participant.id?._serialized,
					participant.lid,
					participant.phoneNumber
				];
				const isIgnored = userIdentifiers.some(
					(id) =>
						(id && ignoredUsers.some((iU) => id.startsWith(iU))) ||
						(id && (this.database?.isGlobalIgnored?.(id) || bot?.database?.isGlobalIgnored?.(id)))
				);
				return !isIgnored;
			});

			return participants.map((p) => p.id._serialized);
		} catch (error) {
			return [];
		}
	}

	substituirEmojis(str, mode) {
		const mapToGreen = {
			"🔴": "🟢",
			"❤️": "💚",
			"🌹": "🍏",
			"🟥": "🟩",
			"🟢": "🟢",
			"💚": "💚",
			"🍏": "🍏",
			"🟩": "🟩"
		};

		const mapToRed = {
			"🟢": "🔴",
			"💚": "❤️",
			"🍏": "🌹",
			"🟩": "🟥",
			"🔴": "🔴",
			"❤️": "❤️",
			"🌹": "🌹",
			"🟥": "🟥"
		};

		const targetMap = mode === "online" ? mapToGreen : mapToRed;

		let resultado = "";
		const caracteres = Array.from(str);

		for (let i = 0; i < caracteres.length; i++) {
			let emoji = caracteres[i];
			if (i + 1 < caracteres.length && caracteres[i + 1] === "️") {
				emoji = emoji + caracteres[i + 1];
				i++;
			}
			if (targetMap[emoji]) {
				resultado += targetMap[emoji];
			} else {
				resultado += emoji;
			}
		}
		return resultado;
	}

	/**
	 * Altera o título e a foto do grupo
	 */
	async changeGroupTitleForStream(bot, group, channelConfig, eventData, eventType) {
		try {
			let chat = null;
			try {
				chat = await bot.client.getChatById(group.id);
			} catch (chatErr) {
				this.logger.debug(
					`Bot ${bot.id} erro ao buscar chat para ${group.id}: ${chatErr?.message || chatErr}`
				);
			}

			if (!chat || !chat.isGroup) {
				// Se chat falhou em hidratar mas o bot tem setGroupName e temos título base/configurado, tenta fallback direto
				if (
					typeof bot.setGroupName === "function" ||
					typeof bot.client?.setGroupSubject === "function"
				) {
					chat = {
						id: { _serialized: group.id },
						name: group.titulo,
						isGroup: true,
						setSubject: async (title) => {
							if (typeof bot.setGroupName === "function") {
								return await bot.setGroupName(group.id, title);
							}
							return await bot.client.setGroupSubject(group.id, title);
						}
					};
				} else {
					return false;
				}
			}

			if (chat.notInGroup) {
				this.logger.debug(
					`Bot ${bot.id} não está no grupo ${group.id}, ignorando mudança de título.`
				);
				return false;
			}

			let success = true;

			if (channelConfig.changeTitleOnEvent) {
				let newTitle;
				if (eventType === "online" && channelConfig.onlineTitle) {
					newTitle = channelConfig.onlineTitle;
				} else if (eventType === "offline" && channelConfig.offlineTitle) {
					newTitle = channelConfig.offlineTitle;
				} else {
					// `chat.name` pode chegar indefinido quando o chat ainda não está hidratado
					// no cache do bot (acontece em grupos recém-carregados ou logo após restart).
					// Usamos então o título salvo no banco como base; sem nenhuma das duas
					// informações, avisamos e retornamos false — lançar erro aqui cancelava
					// também o envio da notificação do evento.
					const baseTitle =
						typeof chat.name === "string" && chat.name.trim() ? chat.name : group.titulo;

					if (typeof baseTitle !== "string" || !baseTitle.trim()) {
						this.logger.warn(
							`[changeGroupTitleForStream] Sem título base para ${group.name} (${group.id}) via ${bot.id} ` +
								`(chat.name=${JSON.stringify(chat.name)}, group.titulo=${JSON.stringify(group.titulo)}) — mudança de título ignorada`
						);
						return false;
					}

					newTitle = baseTitle;

					const matchCase = (text, pattern) => {
						if (pattern === pattern.toUpperCase()) return text.toUpperCase();
						if (pattern === pattern.toLowerCase()) return text.toLowerCase();
						if (pattern[0] === pattern[0].toUpperCase())
							return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
						return text;
					};

					if (eventType === "online") {
						newTitle = newTitle.replace(/\b(offline|off)\b/gi, (match) => {
							const replacement = match.toLowerCase() === "offline" ? "online" : "on";
							return matchCase(replacement, match);
						});
					} else {
						newTitle = newTitle.replace(/\b(online|on)\b/gi, (match) => {
							const replacement = match.toLowerCase() === "online" ? "offline" : "off";
							return matchCase(replacement, match);
						});
					}
					newTitle = this.substituirEmojis(newTitle, eventType);
				}

				try {
					if (chat.name === newTitle) {
						this.logger.debug(`[changeGroupTitleForStream] Título já está correto: ${newTitle}`);
					} else if (typeof chat.setSubject === "function") {
						this.logger.debug(`[changeGroupTitleForStream] Result ${group.name} -> '${newTitle}'`);
						await chat.setSubject(newTitle);
					} else if (typeof bot.setGroupName === "function") {
						this.logger.debug(
							`[changeGroupTitleForStream] Result via bot.setGroupName ${group.name} -> '${newTitle}'`
						);
						await bot.setGroupName(group.id, newTitle);
					} else if (typeof bot.client?.setGroupSubject === "function") {
						this.logger.debug(
							`[changeGroupTitleForStream] Result via client.setGroupSubject ${group.name} -> '${newTitle}'`
						);
						await bot.client.setGroupSubject(group.id, newTitle);
					} else {
						this.logger.warn(`Bot ${bot.id} não possui método setSubject para o grupo ${group.id}`);
						success = false;
					}

					if (success) {
						if (group.titulo !== newTitle) {
							group.titulo = newTitle;
							if (this.database && typeof this.database.saveGroup === "function") {
								try {
									await this.database.saveGroup(group);
								} catch (dbErr) {
									this.logger.warn(
										`[changeGroupTitleForStream] Erro ao salvar novo título no banco:`,
										dbErr
									);
								}
							}
						}
					}
				} catch (titleError) {
					this.logger.error(`Erro ao alterar título do grupo ${group.id}:`, titleError);
					success = false;
				}
			}

			return success;
		} catch (error) {
			this.logger.error(`Erro ao alterar título do grupo ${group.id} via bot ${bot.id}:`, error);
			return false;
		}
	}

	/**
	 * Altera a foto do grupo durante eventos de live (online/offline)
	 */
	async changeGroupPhotoForStream(bot, group, channelConfig, eventData, eventType) {
		try {
			if (!channelConfig || channelConfig.changePhotoOnEvent !== true) {
				return false;
			}

			const chat = await bot.client.getChatById(group.id);
			if (!chat || !chat.isGroup) {
				return false;
			}
			if (chat.notInGroup) {
				this.logger.debug(
					`Bot ${bot.id} não está no grupo ${group.id}, ignorando mudança de foto.`
				);
				return false;
			}

			// Verifica se bot tem permissão de administrador no grupo
			let isAdmin = false;
			if (typeof chat.isBotAdmin === "function") {
				isAdmin = await chat.isBotAdmin();
			} else if (this.adminUtils) {
				isAdmin = await this.adminUtils.isAdmin(bot.phoneNumber || bot.id, group, chat, bot, false);
			} else {
				// Fallback permissivo
				isAdmin = true;
			}

			if (!isAdmin) {
				this.logger.warn(
					`[changeGroupPhotoForStream] Bot ${bot.id} não é admin no grupo ${group.id}, alteração de foto ignorada.`
				);
				return false;
			}

			if (eventType === "online") {
				// 1. Salva foto atual do grupo para posterior restauração (se ainda não em cache)
				if (!this.cachedGroupPhotos.has(group.id)) {
					try {
						if (typeof bot.getProfilePictureUrl === "function") {
							const currentUrl = await bot.getProfilePictureUrl(group.id);
							if (currentUrl) {
								this.cachedGroupPhotos.set(group.id, currentUrl);
								this.logger.debug(
									`[changeGroupPhotoForStream] Foto anterior do grupo ${group.id} armazenada em cache para restauração`
								);
							}
						}
					} catch (cacheErr) {
						this.logger.debug(
							`[changeGroupPhotoForStream] Não foi possível obter foto anterior do grupo:`,
							cacheErr
						);
					}
				}

				// 2. Aplica foto online customizada se houver, ou thumbnail da stream
				if (channelConfig.groupPhotoOnline) {
					return await this.changeGroupPhoto(bot, chat, channelConfig.groupPhotoOnline);
				} else if (eventData && eventData.thumbnail) {
					return await this.changeGroupPhoto(bot, chat, eventData.thumbnail);
				}
			} else if (eventType === "offline") {
				// 1. Se houver foto offline customizada, aplica
				if (channelConfig.groupPhotoOffline) {
					return await this.changeGroupPhoto(bot, chat, channelConfig.groupPhotoOffline);
				}

				// 2. Senão, restaura a foto que o grupo tinha antes da live
				const previousPhotoUrl = this.cachedGroupPhotos.get(group.id);
				if (previousPhotoUrl) {
					this.cachedGroupPhotos.delete(group.id);
					return await this.changeGroupPhoto(bot, chat, previousPhotoUrl);
				}
			}

			return true;
		} catch (error) {
			this.logger.error(`Erro ao alterar foto do grupo ${group.id} via bot ${bot.id}:`, error);
			return false;
		}
	}

	async changeGroupPhoto(bot, chat, photoData) {
		try {
			if (!photoData) return false;

			if (typeof photoData === "string") {
				if (
					photoData.startsWith("http://") ||
					photoData.startsWith("https://") ||
					photoData.startsWith("data:")
				) {
					if (typeof chat.setPicture === "function") {
						await chat.setPicture(photoData);
						return true;
					}
				} else {
					// Busca via storageService (com fallback para disco local)
					let media = null;
					const chatId = chat?.id?._serialized || chat?.id;
					try {
						const storageItem = await storageService.get(photoData, {
							groupId: chatId,
							category: "group-photos"
						});
						media =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										storageItem.buffer.toString("base64"),
										storageItem.mimetype || "image/jpeg",
										"fotoGrupo.jpg"
									)
								: null;
					} catch (storageErr) {
						const mediaPath = path.join(this.mediaPath, photoData);
						if (fsSync.existsSync(mediaPath)) {
							media = await bot.createMedia(mediaPath);
						} else {
							this.logger.warn(
								`[changeGroupPhoto] Foto não encontrada no storage nem no disco: ${photoData}`
							);
						}
					}

					if (media && typeof chat.setPicture === "function") {
						await chat.setPicture(media);
						return true;
					}
				}
			} else if (photoData && photoData.data && photoData.mimetype) {
				const media = await bot.createMediaFromBase64(
					photoData.data,
					photoData.mimetype,
					`fotoGrupo.jpg`
				);
				if (typeof chat.setPicture === "function") {
					await chat.setPicture(media);
					return true;
				}
			}
			return false;
		} catch (e) {
			this.logger.error(`Erro ao alterar foto do grupo ${chat.id?._serialized || chat.id}:`, e);
			return false;
		}
	}

	/**
	 * Verifica se algum outro canal no grupo está ao vivo e com a opção de fechar grupo ativada
	 * @param {string} groupId
	 * @param {string} currentPlatform
	 * @param {string} currentChannelName
	 * @returns {Promise<boolean>}
	 */
	async isAnyOtherStreamLiveWithCloseGroup(groupId, currentPlatform, currentChannelName) {
		try {
			const group = await this.database.getGroup(groupId);
			if (!group) return false;
			const platforms = ["twitch", "kick", "youtube", "tiktok"];
			const statuses = this.streamMonitor ? this.streamMonitor.getStreamStatus() : {};

			for (const plat of platforms) {
				const channels = group[plat];
				if (!Array.isArray(channels)) continue;
				for (const ch of channels) {
					if (
						plat === currentPlatform &&
						ch.channel.toLowerCase() === currentChannelName.toLowerCase()
					) {
						continue;
					}
					if (ch.closeGroupOnLive) {
						const statusKey = `${plat.toLowerCase()}:${ch.channel.toLowerCase()}`;
						if (statuses[statusKey]?.isLive) {
							return true;
						}
					}
				}
			}
		} catch (e) {
			this.logger.error(
				`[isAnyOtherStreamLiveWithCloseGroup] Erro ao verificar outros canais ao vivo para ${groupId}:`,
				e
			);
		}
		return false;
	}

	/**
	 * Altera configuração do grupo para apenas admins enviarem mensagens (fechar/abrir)
	 * @param {string} groupId
	 * @param {boolean} setAdminsOnly
	 * @returns {Promise<boolean>}
	 */
	async setGroupMessagesAdminsOnly(groupId, setAdminsOnly) {
		const bots = await this.findBotsForGroup(groupId);
		for (const bot of bots) {
			try {
				if (!bot.client) continue;
				const chat = await bot.client.getChatById(groupId);
				if (!chat || chat.notInGroup) continue;
				if (typeof chat.setMessagesAdminsOnly === "function") {
					await chat.setMessagesAdminsOnly(setAdminsOnly);
					this.logger.info(
						`[setGroupMessagesAdminsOnly] Grupo ${groupId} ${setAdminsOnly ? "fechado" : "aberto"} com sucesso via bot ${bot.id}`
					);
					return true;
				}
			} catch (err) {
				this.logger.error(
					`[setGroupMessagesAdminsOnly] Erro ao ${setAdminsOnly ? "fechar" : "abrir"} grupo ${groupId} via bot ${bot.id}:`,
					err?.message || err
				);
			}
		}
		this.logger.warn(
			`[setGroupMessagesAdminsOnly] Nenhum bot conseguiu ${setAdminsOnly ? "fechar" : "abrir"} o grupo ${groupId}`
		);
		return false;
	}

	/**
	 * Fecha o grupo para o evento de stream online e agenda reabertura se houver duração configurada
	 * @param {string} groupId
	 * @param {string} platform
	 * @param {string} channelName
	 * @param {number|null} [durationMinutes=null]
	 */
	async closeGroupForStream(groupId, platform, channelName, durationMinutes = null) {
		const key = `${groupId}:${platform}:${channelName.toLowerCase()}`;
		if (this.closeGroupTimers.has(key)) {
			clearTimeout(this.closeGroupTimers.get(key));
			this.closeGroupTimers.delete(key);
		}

		await this.setGroupMessagesAdminsOnly(groupId, true);

		const dur = parseInt(durationMinutes, 10);
		if (!isNaN(dur) && dur > 0) {
			const ms = dur * 60 * 1000;
			this.logger.info(
				`[closeGroupForStream] Agendando reabertura do grupo ${groupId} após ${dur} minutos (canal ${platform}/${channelName})`
			);
			const timer = setTimeout(async () => {
				this.closeGroupTimers.delete(key);
				this.logger.info(
					`[closeGroupForStream] Timer de ${dur}m expirou para ${platform}/${channelName}. Verificando se pode reabrir grupo ${groupId}...`
				);
				const otherLive = await this.isAnyOtherStreamLiveWithCloseGroup(
					groupId,
					platform,
					channelName
				);
				if (!otherLive) {
					await this.setGroupMessagesAdminsOnly(groupId, false);
				} else {
					this.logger.info(
						`[closeGroupForStream] Outra stream ainda ao vivo com fecharGrupo no grupo ${groupId}. Grupo permanece fechado.`
					);
				}
			}, ms);
			if (typeof timer.unref === "function") {
				timer.unref();
			}
			this.closeGroupTimers.set(key, timer);
		}
	}

	/**
	 * Reabre o grupo para o evento de stream offline se não houver outra stream fechando o grupo
	 * @param {string} groupId
	 * @param {string} platform
	 * @param {string} channelName
	 */
	async openGroupForStream(groupId, platform, channelName) {
		const key = `${groupId}:${platform}:${channelName.toLowerCase()}`;
		if (this.closeGroupTimers.has(key)) {
			clearTimeout(this.closeGroupTimers.get(key));
			this.closeGroupTimers.delete(key);
		}

		const otherLive = await this.isAnyOtherStreamLiveWithCloseGroup(groupId, platform, channelName);
		if (otherLive) {
			this.logger.info(
				`[openGroupForStream] Outra stream com fecharGrupo continua ao vivo no grupo ${groupId}. Grupo não será reaberto agora.`
			);
			return;
		}

		await this.setGroupMessagesAdminsOnly(groupId, false);
	}

	/**
	 * Cria notificação de evento
	 */
	async createEventNotification(bot, group, mediaItem, eventData, channelConfig, mentions = []) {
		try {
			// Lógica de substituição de variáveis
			const replaceVars = (text) => {
				if (!text) return "";
				const content = text
					.replace(/{canal}/g, eventData.channelName ?? "")
					.replace(/{nomeCanal}/g, eventData.channelName ?? "")
					.replace(/{author}/g, eventData.author ?? eventData.channelName ?? "")
					.replace(/{title}/g, eventData.title ?? "")
					.replace(/{titulo}/g, eventData.title ?? "")
					.replace(/{jogo}/g, eventData.game ?? "Unknown")
					.replace(/{link}/g, eventData.url ?? "");
				return content;
			};

			if (mediaItem.type === "text") {
				const content = replaceVars(mediaItem.content);

				if (
					channelConfig.useThumbnail &&
					eventData.thumbnail &&
					eventData.thumbnail?.includes("https")
				) {
					const media = await bot.createMediaFromURL(eventData.thumbnail);
					return new ReturnMessage({
						chatId: group.id,
						content: media,
						options: {
							caption: content,
							mentions: mentions.length > 0 ? mentions : undefined
						}
					});
				} else {
					return new ReturnMessage({
						chatId: group.id,
						content,
						options: {
							mentions: mentions.length > 0 ? mentions : undefined
						}
					});
				}
			} else if (["image", "video", "gif", "audio", "sticker"].includes(mediaItem.type)) {
				try {
					let media;
					if (mediaItem.content.startsWith("http")) {
						media = mediaItem.content;
					} else {
						const storageItem = await storageService.get(mediaItem.content, {
							groupId: group.id,
							category: "livestream"
						});
						media =
							typeof bot.createMediaFromBase64 === "function"
								? await bot.createMediaFromBase64(
										storageItem.buffer.toString("base64"),
										storageItem.mimetype,
										mediaItem.content
									)
								: {
										mimetype: storageItem.mimetype,
										data: storageItem.buffer.toString("base64"),
										filename: mediaItem.content,
										isMessageMedia: true
									};
					}

					const caption = replaceVars(mediaItem.caption ?? "");

					return new ReturnMessage({
						chatId: group.id,
						content: media,
						options: {
							caption: caption ?? undefined,
							sendMediaAsSticker: mediaItem.type === "sticker",
							sendVideoAsGif: mediaItem.type === "gif",
							mentions: mentions.length > 0 ? mentions : undefined
						}
					});
				} catch (error) {
					this.logger.error(`Erro ao enviar notificação de mídia (${mediaItem.content}):`, error);
					return null;
				}
			}
			return null;
		} catch (error) {
			this.logger.error(`Erro ao criar notificação de evento para ${group.id}:`, error);
			return null;
		}
	}

	/**
	 * Cria notificação IA
	 */
	async createAINotification(bot, group, eventData, channelConfig) {
		try {
			const customPersonalidade =
				group?.customAIPrompt && group?.customAIPrompt?.length > 0
					? `\n\n((Sua personalidade: '${group.customAIPrompt}'))\n\n`
					: "";

			let prompt = "";
			const streamLink =
				eventData.platform === "twitch"
					? `https://twitch.tv/${eventData.channelName}`
					: `https://kick.com/${eventData.channelName}`;
			if (eventData.platform === "twitch" || eventData.platform === "kick") {
				prompt = `O canal ${eventData.channelName} ficou online e está jogando ${eventData.game ?? "um jogo"} com o título "${eventData.title ?? ""}". Gere uma mensagem animada para convidar a galera do grupo a participar da stream. Você deve incluir o link da stream: ${streamLink}${customPersonalidade}`;
			} else if (eventData.platform === "youtube") {
				prompt = `O canal ${eventData.channelName} lançou vídeo novo: "${eventData.title ?? ""}". Gere convite animado. Você deve incluir o link do canal: https://youtube.com/${eventData.channelName}${customPersonalidade}`;
			} else if (eventData.platform === "tiktok") {
				const isVideo = Boolean(eventData.videoId);
				const tiktokLink = eventData.url ?? `https://www.tiktok.com/@${eventData.channelName}`;
				prompt = isVideo
					? `O perfil ${eventData.channelName} postou vídeo novo no TikTok: "${eventData.title ?? ""}". Gere convite animado para a galera do grupo assistir. Você deve incluir o link do vídeo: ${tiktokLink}${customPersonalidade}`
					: `O perfil ${eventData.channelName} entrou ao vivo no TikTok com o título "${eventData.title ?? ""}". Gere uma mensagem animada para convidar a galera do grupo a participar da live. Você deve incluir o link da live: ${tiktokLink}${customPersonalidade}`;
			}

			const aiResponse = await this.llmService.getCompletion({ prompt, priority: 3 });
			if (aiResponse) {
				return new ReturnMessage({
					chatId: group.id,
					content: aiResponse,
					delay: 500
				});
			}
			return null;
		} catch (error) {
			this.logger.error(`Erro ao criar notificação IA para ${group.id}:`, error);
			return null;
		}
	}

	/**
	 * Adiciona canal (wrappers para o Monitor)
	 */
	subscribe(channel, platform) {
		if (!this.streamMonitor) return false;
		return this.streamMonitor.subscribe(channel, platform);
	}

	unsubscribe(channel, platform) {
		if (!this.streamMonitor) return false;
		return this.streamMonitor.unsubscribe(channel, platform);
	}

	/**
	 * Reseta o status de bots para um grupo específico
	 * @param {Object|string} groupOrId - Objeto de grupo ou ID do grupo
	 */
	async refreshGroup(groupOrId) {
		const groupId = typeof groupOrId === "string" ? groupOrId : groupOrId.id;
		const group = typeof groupOrId === "object" ? groupOrId : await this.database.getGroup(groupId);

		if (!group) return;

		// Limpa blacklist local do grupo
		group.botNotInGroup = [];
		await this.database.saveGroup(group);

		// Remove de todos os bots registrados
		for (const bot of this.bots) {
			if (bot.markInGroup) {
				await bot.markInGroup(groupId);
			} else if (bot.removeSkipGroup) {
				await bot.removeSkipGroup(groupId);
			}
		}
	}

	/**
	 * Reseta o status de bots para TODOS os grupos cadastrados
	 * Útil para manutenções globais ou migrações de bots
	 */
	async refreshAllGroups() {
		try {
			const groups = await this.database.getGroups();
			this.logger.info(`Iniciando refresh global de streams para ${groups.length} grupos.`);

			for (const group of groups) {
				// Limpa blacklist local do grupo
				group.botNotInGroup = [];
				await this.database.saveGroup(group);

				// Remove o ID deste grupo de todos os bots registrados
				for (const bot of this.bots) {
					if (bot.markInGroup) {
						await bot.markInGroup(group.id);
					} else if (bot.removeSkipGroup) {
						await bot.removeSkipGroup(group.id);
					}
				}
			}

			this.logger.info("Refresh global de streams concluído com sucesso.");
		} catch (error) {
			this.logger.error("Erro no refresh global de grupos:", error);
			throw error;
		}
	}

	destroy() {
		this.streamMonitor = null;
		this.bots = [];
	}
}

module.exports = StreamSystem;
