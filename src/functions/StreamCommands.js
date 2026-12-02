const path = require("path");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const StreamSystem = require("../StreamSystem");
const GroupContextHelper = require("../utils/GroupContextHelper");
const telemetry = require("../telemetry");

const logger = new Logger("stream-commands");
const database = Database.getInstance();

//logger.info('Módulo StreamCommands carregado');

/**
 * Lista todos os canais configurados para monitoramento no grupo
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} - ReturnMessage com a lista de canais
 */
async function listMonitoredChannels(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroup(bot, message, group, {
			featureName: "listar streams"
		});
		if (errorResponse) return errorResponse;

		// Verifica se há canais configurados
		const twitchChannels = Array.isArray(targetGroup.twitch) ? targetGroup.twitch : [];
		const kickChannels = Array.isArray(targetGroup.kick) ? targetGroup.kick : [];
		const youtubeChannels = Array.isArray(targetGroup.youtube) ? targetGroup.youtube : [];
		const tiktokChannels = Array.isArray(targetGroup.tiktok) ? targetGroup.tiktok : [];

		const totalChannels =
			twitchChannels.length + kickChannels.length + youtubeChannels.length + tiktokChannels.length;

		if (totalChannels === 0) {
			return new ReturnMessage({
				chatId,
				content:
					"Nenhum canal configurado para monitoramento neste grupo.\n\nUse os comandos:\n!g-twitch-canal\n!g-kick-canal\n!g-youtube-canal\n!g-tiktok-canal"
			});
		}

		// Constrói mensagem
		let response = `*Canais Monitorados neste Grupo (${targetGroup.name || targetGroup.id})*\n\n`;

		// Lista canais Twitch
		if (twitchChannels.length > 0) {
			response += `*Twitch:*\n`;
			for (const channel of twitchChannels) {
				const titleChange = channel.changeTitleOnEvent ? "✅" : "❌";
				const useAI = channel.useAI ? "✅" : "❌";
				const closeGroup = channel.closeGroupOnLive
					? channel.closeGroupDuration
						? `✅ (${channel.closeGroupDuration}m)`
						: "✅"
					: "❌";

				response += `• ${channel.channel}\n`;
				response += `  - Notificação online: ${channel.onConfig?.media?.length || 0} item(s)\n`;
				response += `  - Notificação offline: ${channel.offConfig?.media?.length || 0} item(s)\n`;
				response += `  - Alterar título: ${titleChange}\n`;
				response += `  - Fechar grupo na live: ${closeGroup}\n`;
				response += `  - Usar IA: ${useAI}\n\n`;
			}
		}

		// Lista canais Kick
		if (kickChannels.length > 0) {
			response += `*Kick:*\n`;
			for (const channel of kickChannels) {
				const titleChange = channel.changeTitleOnEvent ? "✅" : "❌";
				const useAI = channel.useAI ? "✅" : "❌";
				const closeGroup = channel.closeGroupOnLive
					? channel.closeGroupDuration
						? `✅ (${channel.closeGroupDuration}m)`
						: "✅"
					: "❌";

				response += `• ${channel.channel}\n`;
				response += `  - Notificação online: ${channel.onConfig?.media?.length || 0} item(s)\n`;
				response += `  - Notificação offline: ${channel.offConfig?.media?.length || 0} item(s)\n`;
				response += `  - Alterar título: ${titleChange}\n`;
				response += `  - Fechar grupo na live: ${closeGroup}\n`;
				response += `  - Usar IA: ${useAI}\n\n`;
			}
		}

		// Lista canais YouTube
		if (youtubeChannels.length > 0) {
			response += `*YouTube:*\n`;
			for (const channel of youtubeChannels) {
				const titleChange = channel.changeTitleOnEvent ? "✅" : "❌";
				const useAI = channel.useAI ? "✅" : "❌";
				const closeGroup = channel.closeGroupOnLive
					? channel.closeGroupDuration
						? `✅ (${channel.closeGroupDuration}m)`
						: "✅"
					: "❌";

				response += `• ${channel.channel}\n`;
				response += `  - Notificação de vídeo: ${channel.onConfig?.media?.length || 0} item(s)\n`;
				response += `  - Alterar título: ${titleChange}\n`;
				response += `  - Fechar grupo na live: ${closeGroup}\n`;
				response += `  - Usar IA: ${useAI}\n\n`;
			}
		}

		// Lista perfis TikTok
		if (tiktokChannels.length > 0) {
			response += `*TikTok:*\n`;
			for (const channel of tiktokChannels) {
				const titleChange = channel.changeTitleOnEvent ? "✅" : "❌";
				const useAI = channel.useAI ? "✅" : "❌";
				const closeGroup = channel.closeGroupOnLive
					? channel.closeGroupDuration
						? `✅ (${channel.closeGroupDuration}m)`
						: "✅"
					: "❌";

				response += `• ${channel.channel}\n`;
				response += `  - Notificação de vídeo: ${channel.videoConfig?.media?.length || 0} item(s)\n`;
				response += `  - Notificação online: ${channel.onConfig?.media?.length || 0} item(s)\n`;
				response += `  - Notificação offline: ${channel.offConfig?.media?.length || 0} item(s)\n`;
				response += `  - Alterar título: ${titleChange}\n`;
				response += `  - Fechar grupo na live: ${closeGroup}\n`;
				response += `  - Usar IA: ${useAI}\n\n`;
			}
		}

		return new ReturnMessage({
			chatId,
			content: response
		});
	} catch (error) {
		logger.error("Erro ao listar canais monitorados:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Não consegui listar os canais monitorados agora. Tenta de novo daqui a pouco."
		});
	}
}

function avisoStreamSystem(bot, chatId) {
	try {
		const StreamSystem = require("../StreamSystem");
		const streamSystem = StreamSystem.getInstance();
		logger.warn(
			"[avisoStreamSystem] Comando de stream usado mas sistema não inicializado, forçando inicialização"
		);
		streamSystem.initialize(true); // É async mas aqui chamamos fire-and-forget
		bot.streamSystem = streamSystem;
		bot.streamMonitor = streamSystem.streamMonitor;

		return new ReturnMessage({
			chatId,
			content:
				"O monitoramento de streams ainda tá iniciando.\nTô subindo o serviço agora, tenta de novo em instantes!"
		});
	} catch (e) {
		logger.error("[avisoStreamSystem] Erro tentando inicializar sistema de streams", e);
		return new ReturnMessage({
			chatId,
			content: "O monitoramento de streams tá indisponível no momento."
		});
	}
}

/**
 * Mostra o status atual dos canais monitorados
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} - ReturnMessage com status dos canais
 */
async function showStreamStatus(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroup(bot, message, group, {
			featureName: "ver status das streams"
		});
		if (errorResponse) return errorResponse;

		// Cleanup bot status for this group
		await StreamSystem.getInstance().refreshGroup(targetGroup);

		// Verifica se o StreamMonitor está inicializado
		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Obtém canais configurados para este grupo
		const twitchChannels = Array.isArray(targetGroup.twitch)
			? targetGroup.twitch.map((c) => c.channel.toLowerCase())
			: [];
		const kickChannels = Array.isArray(targetGroup.kick)
			? targetGroup.kick.map((c) => c.channel.toLowerCase())
			: [];
		const youtubeChannels = Array.isArray(targetGroup.youtube)
			? targetGroup.youtube.map((c) => c.channel.toLowerCase())
			: [];
		const tiktokChannels = Array.isArray(targetGroup.tiktok)
			? targetGroup.tiktok.map((c) => c.channel.toLowerCase())
			: [];

		const totalChannels =
			twitchChannels.length + kickChannels.length + youtubeChannels.length + tiktokChannels.length;

		if (totalChannels === 0) {
			return new ReturnMessage({
				chatId,
				content: "Nenhum canal configurado para monitoramento neste grupo."
			});
		}

		// Obtém status atual dos streams
		const streamStatus = bot.streamMonitor.getStreamStatus();

		// Constrói mensagem
		let response = `*Status dos Canais Monitorados*\n\n`;

		// Status canais Twitch
		if (twitchChannels.length > 0) {
			response += `*Twitch:*\n`;
			for (const channelName of twitchChannels) {
				const channelKey = `twitch:${channelName}`;
				const status = streamStatus[channelKey];

				if (status && status.isLive) {
					response += `• ${channelName}: 🟢 *ONLINE*\n`;
					response += `  - Título: ${status.title || "N/A"}\n`;
					response += `  - Viewers: ${status.viewerCount || "N/A"}\n`;
					response += `  - Online desde: ${new Date(status.startedAt || Date.now()).toLocaleString("pt-BR")}\n\n`;
				} else {
					response += `• ${channelName}: 🔴 *OFFLINE*\n\n`;
				}
			}
		}

		// Status canais Kick
		if (kickChannels.length > 0) {
			response += `*Kick:*\n`;
			for (const channelName of kickChannels) {
				const channelKey = `kick:${channelName}`;
				const status = streamStatus[channelKey];

				if (status && status.isLive) {
					response += `• ${channelName}: 🟢 *ONLINE*\n`;
					response += `  - Título: ${status.title || "N/A"}\n`;
					response += `  - Viewers: ${status.viewerCount || "N/A"}\n`;
					response += `  - Online desde: ${new Date(status.startedAt || Date.now()).toLocaleString("pt-BR")}\n\n`;
				} else {
					response += `• ${channelName}: 🔴 *OFFLINE*\n\n`;
				}
			}
		}

		// Status canais YouTube
		if (youtubeChannels.length > 0) {
			response += `*YouTube:*\n`;
			for (const channelName of youtubeChannels) {
				const channelKey = `youtube:${channelName}`;
				const status = streamStatus[channelKey];

				if (status) {
					if (status.isLive) {
						response += `• ${channelName}: 🟢 *LIVE*\n`;
						if (status.lastVideo) {
							response += `  - Título: ${status.lastVideo.title || "N/A"}\n`;
							response += `  - Link: ${status.lastVideo.url || "N/A"}\n\n`;
						}
					} else if (status.lastVideo) {
						response += `• ${channelName}: 📹 *Último vídeo*\n`;
						response += `  - Título: ${status.lastVideo.title || "N/A"}\n`;
						response += `  - Publicado: ${new Date(status.lastVideo.publishedAt || Date.now()).toLocaleString("pt-BR")}\n`;
						response += `  - Link: ${status.lastVideo.url || "N/A"}\n\n`;
					} else {
						response += `• ${channelName}: ❓ *Status desconhecido*\n\n`;
					}
				} else {
					response += `• ${channelName}: ❓ *Status desconhecido*\n\n`;
				}
			}
		}

		// Status perfis TikTok
		if (tiktokChannels.length > 0) {
			response += `*TikTok:*\n`;
			for (const channelName of tiktokChannels) {
				const status = streamStatus[`tiktok:${channelName}`];

				if (status?.isLive) {
					response += `• ${channelName}: 🟢 *LIVE*\n`;
					response += `  - Título: ${status.title || "N/A"}\n`;
					response += `  - Viewers: ${status.viewerCount ?? "N/A"}\n`;
					response += `  - Link: https://www.tiktok.com/@${channelName}/live\n\n`;
				} else if (status?.lastChecked) {
					response += `• ${channelName}: 🔴 *OFFLINE*\n`;
					if (status.lastVideo) {
						response += `  - Último vídeo: ${status.lastVideo.url || "N/A"}\n`;
					}
					response += "\n";
				} else {
					response += `• ${channelName}: ❓ *Status desconhecido*\n\n`;
				}
			}
		}

		return new ReturnMessage({
			chatId,
			content: response
		});
	} catch (error) {
		logger.error("Erro ao mostrar status dos streams:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Não consegui ver o status das lives agora. Tenta de novo daqui a pouco."
		});
	}
}

/**
 * Lista todos os streamers online que usam o bot
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} - ReturnMessage com a lista de streamers online
 */
async function listOnlineStreamers(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;

		// Verifica se o StreamMonitor está inicializado
		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Obtém o status atual de todos os streams
		const streamStatus = bot.streamMonitor.getStreamStatus();

		// Filtra apenas os streams online
		const onlineStreams = Object.entries(streamStatus)
			.filter(([key, status]) => status && status.isLive)
			.map(([key, status]) => {
				// Extrai plataforma e nome do canal da chave (formato: "plataforma:nomeCanal")
				const [platform, ...channelParts] = key.split(":");
				const channelName = channelParts.join(":"); // Reconstitui o nome do canal caso tenha ':' no nome

				return {
					platform,
					channelName,
					title: status.title || "Sem título",
					game: status.game || status.category || "Jogo desconhecido",
					viewerCount: status.viewerCount || 0,
					startedAt: status.startedAt || null
				};
			});

		if (onlineStreams.length === 0) {
			return new ReturnMessage({
				chatId,
				content: "Nenhum streamer monitorado está online no momento."
			});
		}

		// Agrupa por plataforma
		const streamsByPlatform = onlineStreams.reduce((acc, stream) => {
			if (!acc[stream.platform]) {
				acc[stream.platform] = [];
			}
			acc[stream.platform].push(stream);
			return acc;
		}, {});

		// Constrói a mensagem de resposta
		let response = `🎮 *Streamers que usam a ravenabot*:\n\n`;

		// Adiciona streamers da Twitch
		if (streamsByPlatform.twitch && streamsByPlatform.twitch.length > 0) {
			response += `💜 *Twitch*:\n`;
			for (const stream of streamsByPlatform.twitch) {
				response += `   - *${stream.channelName}*: ${stream.game} _(${stream.viewerCount} viewers)_\n`;
			}
			response += "\n";
		}

		// Adiciona streamers do Kick
		if (streamsByPlatform.kick && streamsByPlatform.kick.length > 0) {
			response += `💚 *Kick*:\n`;
			for (const stream of streamsByPlatform.kick) {
				response += `   - *${stream.channelName}*: ${stream.game} _(${stream.viewerCount} viewers)_\n`;
			}
			response += "\n";
		}

		// Adiciona canais do YouTube em live
		if (streamsByPlatform.youtube && streamsByPlatform.youtube.length > 0) {
			response += `❤️ *YouTube*:\n`;
			for (const stream of streamsByPlatform.youtube) {
				response += `   - *${stream.channelName}*: ${stream.title} _(${stream.viewerCount} viewers)_\n`;
			}
			response += "\n";
		}

		// Adiciona perfis do TikTok em live
		if (streamsByPlatform.tiktok && streamsByPlatform.tiktok.length > 0) {
			response += `🎵 *TikTok*:\n`;
			for (const stream of streamsByPlatform.tiktok) {
				response += `   - *${stream.channelName}*: ${stream.title} _(${stream.viewerCount} viewers)_\n`;
			}
			response += "\n";
		}

		return new ReturnMessage({
			chatId,
			content: response
		});
	} catch (error) {
		logger.error("Erro ao listar streamers online:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Não consegui listar os streamers online agora. Tenta de novo daqui a pouco."
		});
	}
}

/**
 * Versão atualizada da função showLiveInfo para alterar o título do grupo
 * quando verificar um canal de stream, simulando o evento de stream online/offline
 *
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage com informações da stream
 */
async function showLiveInfo(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;

		// Cleanup bot status for this group (if in a group)
		if (group) {
			await StreamSystem.getInstance().refreshGroup(group);
		}

		// Verifica se o StreamMonitor está inicializado
		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Se não foram fornecidos argumentos, busca todas as streams configuradas no grupo
		if (args.length === 0 && group) {
			const twitchChannels = Array.isArray(group.twitch)
				? group.twitch.map((c) => c.channel.toLowerCase())
				: [];

			if (twitchChannels.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Nenhum canal Twitch configurado neste grupo. Use !g-twitch-canal [nomeCanal] para configurar, ou !live [nomeCanal] para verificar um canal específico."
				});
			}

			// Gera uma mensagem para cada canal configurado
			const returnMessages = [];
			for (const channelName of twitchChannels) {
				const streamInfo = await getStreamInformation(bot, chatId, "twitch", channelName);

				// Aciona a atualização de título do grupo com base no status
				if (group && bot.streamSystem) {
					try {
						// Busca a configuração do canal
						const channelConfig = group.twitch.find(
							(c) => c.channel.toLowerCase() === channelName.toLowerCase()
						);

						logger.debug(`[!live] Mudar titulo: ${channelConfig.changeTitleOnEvent}`);
						if (channelConfig && channelConfig.changeTitleOnEvent) {
							// Obtém status atualizado
							const status = await bot.streamMonitor.getTwitchLiveStatus(channelName);

							// Cria objeto de evento para passar ao sistema de streams
							const eventData = {
								platform: "twitch",
								channelName,
								title: status?.title || "Sem título",
								game: status?.game || "Jogo desconhecido",
								viewerCount: status?.viewerCount || 0,
								startedAt: status?.startedAt || new Date().toISOString()
							};

							logger.debug(`[!live] Mudar titulo, eventData: ${JSON.stringify(eventData)}`);

							// Simula o evento de mudança de título
							await bot.streamSystem.changeGroupTitleForStream(
								bot,
								group,
								channelConfig,
								eventData,
								status?.isLive ? "online" : "offline"
							);
						}
					} catch (titleError) {
						logger.error(`Erro ao atualizar título para ${channelName}:`, titleError);
					}
				}

				returnMessages.push(streamInfo);
			}

			return returnMessages;
		}

		// Se foi fornecido um nome de canal, busca informações apenas dele
		const channelName = args[0].toLowerCase();

		// Busca a configuração do canal caso esteja em um grupo
		if (group && group.twitch) {
			// Busca a configuração do canal
			const channelConfig = group.twitch.find(
				(c) => c.channel.toLowerCase() === channelName.toLowerCase()
			);

			if (channelConfig && channelConfig.changeTitleOnEvent && bot.streamSystem) {
				try {
					// Obtém status atualizado
					const status = await bot.streamMonitor.getTwitchLiveStatus(channelName);

					// Cria objeto de evento para passar ao sistema de streams
					const eventData = {
						platform: "twitch",
						channelName,
						title: status?.title || "Sem título",
						game: status?.game || "Jogo desconhecido",
						viewerCount: status?.viewerCount || 0,
						startedAt: status?.startedAt || new Date().toISOString()
					};

					// Simula o evento de mudança de título
					await bot.streamSystem.changeGroupTitleForStream(
						bot,
						group,
						channelConfig,
						eventData,
						status?.isLive ? "online" : "offline"
					);
				} catch (titleError) {
					console.error(`Erro ao atualizar título para ${channelName}:`, titleError);
				}
			}
		}

		return await getStreamInformation(bot, chatId, "twitch", channelName);
	} catch (error) {
		console.error("Erro ao exibir informações de stream Twitch:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "Erro ao obter informações da stream. Por favor, tente novamente."
		});
	}
}

/**
 * Versão atualizada de showLiveKick que também atualiza o título do grupo
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage com informações da stream
 */
async function showLiveKick(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;

		// Cleanup bot status for this group (if in a group)
		if (group) {
			await StreamSystem.getInstance().refreshGroup(group);
		}

		// Verifica se o StreamMonitor está inicializado
		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Se não foram fornecidos argumentos, busca todas as streams configuradas no grupo
		if (args.length === 0 && group) {
			const kickChannels = Array.isArray(group.kick)
				? group.kick.map((c) => c.channel.toLowerCase())
				: [];

			if (kickChannels.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Nenhum canal Kick configurado neste grupo. Use !g-kick-canal [nomeCanal] para configurar, ou !live-kick [nomeCanal] para verificar um canal específico."
				});
			}

			// Gera uma mensagem para cada canal configurado
			const returnMessages = [];
			for (const channelName of kickChannels) {
				const streamInfo = await getStreamInformation(bot, chatId, "kick", channelName);

				// Aciona a atualização de título do grupo com base no status
				if (group && bot.streamSystem) {
					try {
						// Busca a configuração do canal
						const channelConfig = group.kick.find(
							(c) => c.channel.toLowerCase() === channelName.toLowerCase()
						);

						if (channelConfig && channelConfig.changeTitleOnEvent) {
							// Obtém status atualizado
							const status = await bot.streamMonitor.getKickLiveStatus(channelName);

							// Cria objeto de evento para passar ao sistema de streams
							const eventData = {
								platform: "kick",
								channelName,
								title: status?.title || "Sem título",
								game: status?.game || "Jogo desconhecido",
								viewerCount: status?.viewerCount || 0,
								startedAt: status?.startedAt || new Date().toISOString()
							};

							// Simula o evento de mudança de título
							await bot.streamSystem.changeGroupTitleForStream(
								bot,
								group,
								channelConfig,
								eventData,
								status?.isLive ? "online" : "offline"
							);
						}
					} catch (titleError) {
						console.error(`Erro ao atualizar título para ${channelName}:`, titleError);
					}
				}

				returnMessages.push(streamInfo);
			}

			return returnMessages;
		}

		// Se foi fornecido um nome de canal, busca informações apenas dele
		const channelName = args[0].toLowerCase();

		// Busca a configuração do canal caso esteja em um grupo
		if (group && group.kick) {
			// Busca a configuração do canal
			const channelConfig = group.kick.find(
				(c) => c.channel.toLowerCase() === channelName.toLowerCase()
			);

			if (channelConfig && channelConfig.changeTitleOnEvent && bot.streamSystem) {
				try {
					// Obtém status atualizado
					const status = await bot.streamMonitor.getKickLiveStatus(channelName);

					// Cria objeto de evento para passar ao sistema de streams
					const eventData = {
						platform: "kick",
						channelName,
						title: status?.title || "Sem título",
						game: status?.game || "Jogo desconhecido",
						viewerCount: status?.viewerCount || 0,
						startedAt: status?.startedAt || new Date().toISOString()
					};

					// Simula o evento de mudança de título
					await bot.streamSystem.changeGroupTitleForStream(
						bot,
						group,
						channelConfig,
						eventData,
						status?.isLive ? "online" : "offline"
					);
				} catch (titleError) {
					console.error(`Erro ao atualizar título para ${channelName}:`, titleError);
				}
			}
		}

		return await getStreamInformation(bot, chatId, "kick", channelName);
	} catch (error) {
		console.error("Erro ao exibir informações de stream Kick:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "Erro ao obter informações da stream. Por favor, tente novamente."
		});
	}
}

const LIVE_PLATFORM_META = {
	youtube: {
		label: "YouTube",
		configCmd: "!g-youtube-canal",
		cmdName: "!live-youtube"
	},
	tiktok: {
		label: "TikTok",
		configCmd: "!g-tiktok-canal",
		cmdName: "!live-tiktok"
	}
};

/**
 * Busca o status de live na plataforma solicitada sem duplicar chamadas HTTP
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {string} platform - Plataforma (twitch, kick, youtube, tiktok)
 * @param {string} channelName - Nome/handle/ID do canal
 * @returns {Promise<Object|null>}
 */
async function fetchLiveStatus(bot, platform, channelName) {
	if (platform === "twitch") {
		return await bot.streamMonitor.getTwitchLiveStatus(channelName);
	}
	if (platform === "kick") {
		return await bot.streamMonitor.getKickLiveStatus(channelName);
	}
	if (platform === "youtube") {
		if (typeof bot.streamMonitor.getYoutubeLiveStatus === "function") {
			return await bot.streamMonitor.getYoutubeLiveStatus(channelName);
		}
		const streamStatus = bot.streamMonitor.getStreamStatus?.() || {};
		return streamStatus[`youtube:${channelName.toLowerCase()}`] || null;
	}
	if (platform === "tiktok") {
		if (typeof bot.streamMonitor.getTiktokLiveStatus === "function") {
			return await bot.streamMonitor.getTiktokLiveStatus(channelName);
		}
		const streamStatus = bot.streamMonitor.getStreamStatus?.() || {};
		return streamStatus[`tiktok:${channelName.toLowerCase()}`] || null;
	}
	return null;
}

/**
 * Atualiza o título do grupo se o canal estiver configurado com changeTitleOnEvent
 * @private
 */
async function syncGroupTitleIfConfigured(bot, group, platform, channelName, status) {
	if (!group || !bot.streamSystem || !Array.isArray(group[platform])) return;

	const channelConfig = group[platform].find(
		(c) => c.channel?.toLowerCase() === channelName.toLowerCase()
	);
	if (!channelConfig || !channelConfig.changeTitleOnEvent) return;

	try {
		const eventData = {
			platform,
			channelName,
			title: status?.title || "Sem título",
			game: status?.game || status?.category || "Jogo desconhecido",
			viewerCount: status?.viewerCount || 0,
			startedAt: status?.startedAt || new Date().toISOString()
		};

		await bot.streamSystem.changeGroupTitleForStream(
			bot,
			group,
			channelConfig,
			eventData,
			status?.isLive ? "online" : "offline"
		);
	} catch (titleError) {
		logger.error(`Erro ao atualizar título para ${platform}/${channelName}:`, titleError);
	}
}

/**
 * Handler compartilhado para consultar status de live por plataforma (YouTube / TikTok)
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @param {"youtube"|"tiktok"} platform - Plataforma alvo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
 */
async function showLiveForPlatform(bot, message, args, group, platform) {
	const meta = LIVE_PLATFORM_META[platform];
	const chatId = message.group ?? message.author;

	telemetry.setAttrs({
		"ravena.stream.platform": platform,
		"ravena.stream.mode": args.length === 0 ? "group" : "channel"
	});

	try {
		if (group) {
			await StreamSystem.getInstance().refreshGroup(group);
		}

		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Sem argumentos: consulta os canais da plataforma configurados no grupo
		if (args.length === 0) {
			if (!group) {
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "missing_channel"
				});
				return new ReturnMessage({
					chatId,
					content: `Informe o canal do ${meta.label} que deseja verificar. Exemplo: ${meta.cmdName} nome_do_canal`
				});
			}

			const configuredChannels = Array.isArray(group[platform])
				? group[platform].map((c) => c.channel).filter(Boolean)
				: [];

			if (configuredChannels.length === 0) {
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "no_channel_configured"
				});
				return new ReturnMessage({
					chatId,
					content: `Nenhum canal ${meta.label} configurado neste grupo. Use ${meta.configCmd} [nomeCanal] para configurar, ou ${meta.cmdName} [nomeCanal] para verificar um canal específico.`
				});
			}

			const returnMessages = [];
			for (const channelName of configuredChannels) {
				const status = await fetchLiveStatus(bot, platform, channelName);
				await syncGroupTitleIfConfigured(bot, group, platform, channelName, status);
				const streamInfo = await getStreamInformation(bot, chatId, platform, channelName, status);
				returnMessages.push(streamInfo);
			}

			return returnMessages;
		}

		// Com argumento: sanitiza preservando formato da plataforma (ex.: Channel ID UC... no YouTube)
		const rawArg = args[0];
		const channelName =
			typeof bot.streamMonitor.sanitizePlatformChannelName === "function"
				? bot.streamMonitor.sanitizePlatformChannelName(rawArg, platform) || rawArg.trim()
				: rawArg.trim();

		const status = await fetchLiveStatus(bot, platform, channelName);
		await syncGroupTitleIfConfigured(bot, group, platform, channelName, status);

		return await getStreamInformation(bot, chatId, platform, channelName, status);
	} catch (error) {
		logger.error(`Erro ao exibir informações de stream ${meta.label}:`, error);

		return new ReturnMessage({
			chatId,
			content: "Erro ao obter informações da stream. Por favor, tente novamente."
		});
	}
}

/**
 * Mostra informações de uma live do YouTube
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
 */
async function showLiveYoutube(bot, message, args, group) {
	return await showLiveForPlatform(bot, message, args, group, "youtube");
}

/**
 * Mostra informações de uma live do TikTok
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
 */
async function showLiveTiktok(bot, message, args, group) {
	return await showLiveForPlatform(bot, message, args, group, "tiktok");
}

/**
 * Função auxiliar para obter informações detalhadas de uma stream
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {string} chatId - ID do chat
 * @param {string} platform - Plataforma (twitch, kick, youtube, tiktok)
 * @param {string} channelName - Nome do canal
 * @param {Object|null} [preloadedStatus] - Status já consultado para evitar requisições duplicadas
 * @returns {Promise<ReturnMessage>} - ReturnMessage com informações da stream
 */
async function getStreamInformation(
	bot,
	chatId,
	platform,
	channelName,
	preloadedStatus = undefined
) {
	try {
		const status =
			preloadedStatus !== undefined
				? preloadedStatus
				: await fetchLiveStatus(bot, platform, channelName);

		// Se não conseguiu obter o status (para qualquer plataforma)
		if (!status) {
			return new ReturnMessage({
				chatId,
				content: `Não foi possível obter informações sobre o canal ${channelName} (${platform}). Verifique se o nome está correto.`
			});
		}

		// Prepara a mensagem com base no status
		if (status.isLive) {
			// Canal está online
			let streamDuration = "";
			if (status.startedAt) {
				const startTime = new Date(status.startedAt);
				const now = new Date();
				const durationMs = now - startTime;

				if (!isNaN(durationMs) && durationMs >= 0) {
					// Calcula a duração formatada
					const hours = Math.floor(durationMs / (1000 * 60 * 60));
					const minutes = Math.floor((durationMs % (1000 * 60 * 60)) / (1000 * 60));
					streamDuration = `${hours}h ${minutes}m`;
				}
			}

			// Prepara a mensagem textual
			let linkSite = `https://twitch.tv/${channelName}`;
			if (platform === "youtube") {
				linkSite =
					status.url ||
					(status.videoId
						? `https://youtube.com/watch?v=${status.videoId}`
						: status.lastVideo?.id
							? `https://youtube.com/watch?v=${status.lastVideo.id}`
							: `https://youtube.com/@${channelName}`);
			} else if (platform === "kick") {
				linkSite = `https://kick.com/${channelName}`;
			} else if (platform === "tiktok") {
				linkSite = status.url || `https://www.tiktok.com/@${channelName}/live`;
			}

			const lines = [
				`🟢 *LIVE: ${status.displayName || channelName}* (${platform})`,
				"",
				`📝 *Título:* ${status.title || "Sem título"}`
			];

			if (status.game || status.category || platform === "twitch" || platform === "kick") {
				lines.push(`🎮 *Jogo:* ${status.game || status.category || "Não informado"}`);
			}
			if (
				(status.viewerCount !== undefined && status.viewerCount !== null) ||
				platform === "twitch" ||
				platform === "kick"
			) {
				lines.push(`👁️ *Viewers:* ${status.viewerCount ?? "Não informado"}`);
			}
			if (streamDuration || platform === "twitch" || platform === "kick") {
				lines.push(`🕐 *Duração:* ${streamDuration || "Não informado"}`);
			}

			lines.push("", `🔗 *Link:* ${linkSite}`);
			const content = lines.join("\n");

			// Se o canal tem thumbnail, tenta baixá-la e enviar como imagem
			if (status.thumbnail) {
				try {
					const thumbMedia = await bot.createMediaFromURL(status.thumbnail);

					// Retorna uma mensagem com mídia
					return new ReturnMessage({
						chatId,
						content: thumbMedia,
						options: {
							caption: content
						}
					});
				} catch (mediaError) {
					console.error(`Erro ao obter thumbnail para ${channelName}:`, mediaError);
					// Fallback para mensagem de texto
					return new ReturnMessage({
						chatId,
						content
					});
				}
			} else {
				// Sem thumbnail, envia apenas a mensagem de texto
				return new ReturnMessage({
					chatId,
					content
				});
			}
		} else {
			// Canal está offline
			let lastVideoInfo = "";
			if (platform === "youtube" && status.lastVideo) {
				const lastVideoLink =
					status.lastVideo.url ||
					(status.lastVideo.id ? `https://youtube.com/watch?v=${status.lastVideo.id}` : "");
				lastVideoInfo =
					`\n\n📹 *Último vídeo:* ${status.lastVideo.title}\n` +
					`📅 *Publicado:* ${new Date(status.lastVideo.publishedAt).toLocaleString("pt-BR")}` +
					(lastVideoLink ? `\n🔗 *Link:* ${lastVideoLink}` : "");
			}

			return new ReturnMessage({
				chatId,
				content: `📴 O canal ${status.displayName || channelName} (${platform}) está offline no momento.${lastVideoInfo}`
			});
		}
	} catch (error) {
		console.error(`Erro ao obter informações para ${platform}/${channelName}:`, error);

		return new ReturnMessage({
			chatId,
			content: `Erro ao obter informações para ${channelName} (${platform}). Por favor, tente novamente.`
		});
	}
}

/**
 * Exibe streams populares do Twitch e Kick
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} - ReturnMessage com streams populares
 */
async function showPopularStreams(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;

		// Verifica se o StreamMonitor está inicializado
		if (!bot.streamMonitor) {
			return avisoStreamSystem(bot, chatId);
		}

		// Configura as opções de busca
		const options = {
			limit: 5, // Número padrão de streams por plataforma
			includeTwitch: true,
			includeKick: true
		};

		// Processa argumentos para personalizar a busca
		if (args.length > 0) {
			if (args.includes("twitch")) {
				options.includeKick = false;
			} else if (args.includes("kick")) {
				options.includeTwitch = false;
			}

			// Verifica se há um número para limitar os resultados
			const limitArg = args.find((arg) => !isNaN(parseInt(arg)));
			if (limitArg) {
				const limit = parseInt(limitArg);
				if (limit > 0 && limit <= 10) {
					options.limit = limit;
				}
			}
		}

		// Busca as streams populares
		const topStreams = await bot.streamMonitor.getTopStreams(options);

		let response = `🔥 *Streams Populares Agora* 🔥\n\n`;

		// Adiciona streams populares da Twitch
		if (options.includeTwitch && topStreams.twitch.length > 0) {
			response += `💜 *TWITCH TOP ${topStreams.twitch.length}*\n`;
			for (const stream of topStreams.twitch) {
				response += `• *${stream.channelName}*: ${stream.game} (${stream.viewerCount.toLocaleString("pt-BR")} viewers)\n`;
				response += `  ${stream.title.substring(0, 50)}${stream.title.length > 50 ? "..." : ""}\n\n`;
			}
		} else if (options.includeTwitch) {
			response += `💜 *TWITCH*: Não foi possível obter streams populares\n\n`;
		}

		// Adiciona streams populares do Kick
		if (options.includeKick && topStreams.kick.length > 0) {
			response += `💚 *KICK TOP ${topStreams.kick.length}*\n`;
			for (const stream of topStreams.kick) {
				response += `• *${stream.displayName || stream.channelName}*: ${stream.game} (${stream.viewerCount.toLocaleString("pt-BR")} viewers)\n`;
				response += `  ${stream.title.substring(0, 50)}${stream.title.length > 50 ? "..." : ""}\n\n`;
			}
		} else if (options.includeKick) {
			response += `💚 *KICK*: Não foi possível obter streams populares\n\n`;
		}

		// Adiciona uma nota de uso
		response += `\n📝 *Uso*: !populares [twitch|kick] [1-10]`;

		return new ReturnMessage({
			chatId,
			content: response
		});
	} catch (error) {
		console.error("Erro ao exibir streams populares:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "Erro ao obter streams populares. Por favor, tente novamente."
		});
	}
}

// Lista de comandos utilizando a classe Command
const commands = [
	new Command({
		name: "streams",
		cooldown: 20,
		description: "Lista todos os canais configurados para monitoramento",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "📺"
		},
		method: listMonitoredChannels
	}),

	new Command({
		name: "streamstatus",
		cooldown: 20,
		description: "Mostra status dos canais monitorados",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "📊"
		},
		method: showStreamStatus
	}),

	// Novos comandos para listar streamers online
	new Command({
		name: "streamers",
		cooldown: 20,
		description: "Lista todos os streamers atualmente online",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🎮"
		},
		method: listOnlineStreamers
	}),
	new Command({
		name: "live",
		cooldown: 20,
		description: "Mostra informações de uma stream da Twitch",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "💜"
		},
		method: showLiveInfo
	}),

	new Command({
		name: "live-kick",
		cooldown: 20,
		description: "Mostra informações de uma stream do Kick",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "💚"
		},
		method: showLiveKick
	}),

	new Command({
		name: "live-youtube",
		aliases: ["live-yt"],
		cooldown: 20,
		description: "Mostra informações de uma live do YouTube",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "❤️"
		},
		method: showLiveYoutube
	}),

	new Command({
		name: "live-tiktok",
		aliases: ["live-tk"],
		cooldown: 20,
		description: "Mostra informações de uma live do TikTok",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🎵"
		},
		method: showLiveTiktok
	}),

	new Command({
		name: "topstreams",
		cooldown: 20,
		aliases: ["popular", "top-streams", "top"],
		description: "Mostra as streams mais populares no momento",
		category: "streams",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔥"
		},
		method: showPopularStreams
	})
];

// Registra os comandos sendo exportados
//logger.debug(`Exportando ${commands.length} comandos:`, commands.map(cmd => cmd.name));

const helper = {
	about: "Monitoramento de lives e canais da Twitch, Kick, YouTube e TikTok",
	implementation:
		"Consulta status de canais em tempo real, monitora streamers favoritos e lista canais online no momento",
	tags: "stream,twitch,kick,youtube,tiktok,live,streamers,transmissao",
	cmds: [
		{
			cmd: "!streams",
			desc: "Lista todos os canais configurados para monitoramento no grupo",
			usage: ["!streams"],
			category: "streams"
		},
		{
			cmd: "!streamers",
			desc: "Lista os canais monitorados que estão ao vivo agora",
			usage: ["!streamers"],
			category: "streams"
		},
		{
			cmd: "!live",
			desc: "Consulta o status e informações de um canal da Twitch",
			usage: ["!live gaules", "!live alanzoka"],
			category: "streams"
		},
		{
			cmd: "!live-kick",
			desc: "Consulta o status e informações de um canal do Kick",
			usage: ["!live-kick nome_do_canal"],
			category: "streams"
		},
		{
			cmd: "!live-youtube",
			desc: "Consulta o status e informações de uma live do YouTube (alias: !live-yt)",
			usage: ["!live-youtube @canal", "!live-yt nome_do_canal"],
			category: "streams"
		},
		{
			cmd: "!live-tiktok",
			desc: "Consulta o status e informações de uma live do TikTok (alias: !live-tk)",
			usage: ["!live-tiktok @usuario", "!live-tk usuario"],
			category: "streams"
		},
		{
			cmd: "!topstreams",
			desc: "Exibe as transmissões com maior audiência no momento",
			usage: ["!topstreams"],
			category: "streams"
		}
	]
};

/**
 * Consulta o resumo em tempo real dos streamers monitorados e seus status (Twitch, Kick, YouTube)
 * @param {string} [filterPlatform] - Filtro opcional ('twitch', 'kick', 'youtube' ou 'all')
 * @returns {Promise<string>}
 */
async function getMonitoredStreamsSummary(filterPlatform = "all") {
	try {
		const StreamMonitor = require("../services/StreamMonitor");
		const streamMonitor = StreamMonitor.getInstance();
		const statuses = streamMonitor.getStreamStatus();
		const channels = streamMonitor.getSubscribedChannels();

		if (!channels || channels.length === 0) {
			return "Nenhum canal de stream está cadastrado no monitoramento global da Ravena no momento.";
		}

		const filter = (filterPlatform || "all").toLowerCase();
		const onlineStreams = [];
		const offlineStreams = [];

		for (const ch of channels) {
			if (filter !== "all" && ch.source.toLowerCase() !== filter) continue;

			const key = `${ch.source.toLowerCase()}:${ch.name.toLowerCase()}`;
			const st = statuses[key];

			if (st && st.isLive) {
				onlineStreams.push({
					platform: ch.source.toUpperCase(),
					name: ch.name,
					title: st.title || "Sem título",
					game: st.game || "Desconhecido",
					viewers: st.viewerCount || 0,
					startedAt: st.startedAt,
					lastVideoUrl:
						st.lastVideo?.url ||
						(st.lastVideo?.id ? `https://youtube.com/watch?v=${st.lastVideo.id}` : null)
				});
			} else {
				offlineStreams.push({
					platform: ch.source.toUpperCase(),
					name: ch.name
				});
			}
		}

		let resultado = `📺 **Status das Transmissões Monitoradas (Ravena):**\n\n`;

		if (onlineStreams.length > 0) {
			resultado += `🟢 **Ao Vivo Agora (${onlineStreams.length}):**\n\n`;
			for (const stream of onlineStreams) {
				let linkUrl = "";
				const pLower = stream.platform.toLowerCase();
				if (pLower === "twitch") {
					linkUrl = `https://twitch.tv/${stream.name}`;
				} else if (pLower === "kick") {
					linkUrl = `https://kick.com/${stream.name}`;
				} else if (pLower === "youtube") {
					linkUrl = stream.lastVideoUrl || `https://youtube.com/@${stream.name}`;
				} else if (pLower === "tiktok") {
					linkUrl = `https://www.tiktok.com/@${stream.name}/live`;
				}

				resultado += `  - **[${stream.platform}] ${stream.name}**: ${stream.title}\n`;
				resultado += `    🎮 Jogo: ${stream.game} | 👥 Espectadores: ${stream.viewers}\n`;
				if (linkUrl) {
					resultado += `    🔗 Assistir: ${linkUrl}\n`;
				}
				resultado += `\n`;
			}
		} else {
			resultado += `🔴 Nenhum dos canais monitorados está transmitindo ao vivo no momento.\n\n`;
		}

		if (offlineStreams.length > 0) {
			const names = offlineStreams.map((s) => `[${s.platform}] ${s.name}`).slice(0, 15);
			resultado += `💤 **Canais Offline (${offlineStreams.length}):** ${names.join(", ")}${offlineStreams.length > 15 ? "..." : ""}`;
		}

		return resultado.trim();
	} catch (err) {
		logger.error("Erro ao gerar resumo de streams:", err.message);
		return `Erro ao consultar status das transmissões: ${err.message}`;
	}
}

module.exports = {
	helper,
	commands,
	getMonitoredStreamsSummary
};
