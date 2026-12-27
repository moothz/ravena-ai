// Carrega variáveis de ambiente do arquivo .env
require("dotenv").config();
process.env.TZ = process.env.TZ || "America/Sao_Paulo";

// Axios nao tem timeout por padrao: uma API externa travada deixaria o comando pendurado para sempre.
// O timeout do axios (Node) e de inatividade do socket, entao downloads grandes que fluem nao sao afetados.
require("axios").defaults.timeout = parseInt(process.env.HTTP_DEFAULT_TIMEOUT_MS, 10) || 60000;

const TelegramBot = require("./src/TelegramBot");
const WhatsAppBotGo = require("./src/WhatsAppBotGo");
const DiscordBot = require("./src/DiscordBot");

const EventHandler = require("./src/EventHandler");
const Logger = require("./src/utils/Logger");
const logCleaner = require("./src/utils/LogsCleaner");
const ytdlUpdater = require("./src/utils/YtdlUpdater");

const BotAPI = require("./src/BotAPI");
const Database = require("./src/utils/Database");
const s3Setup = require("./src/utils/S3Setup");
const StabilityMonitor = require("./src/services/StabilityMonitor");
const ProfileStatusScheduler = require("./src/services/ProfileStatusScheduler");
const LLMDailyReportService = require("./src/services/LLMDailyReportService");
const ChatCleanerScheduler = require("./src/services/ChatCleanerScheduler");
const GroupMonitoringService = require("./src/services/GroupMonitoringService");
const GroupMediaRetentionService = require("./src/services/GroupMediaRetentionService");
const fs = require("fs");
const crypto = require("crypto");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CurrencyConverter = require("./src/utils/CurrencyConverter");
const PhoneUtils = require("./src/utils/PhoneUtils");

/**
 * Exemplo de criação de múltiplas instâncias de bot
 */
async function main() {
	logCleaner.start();
	ytdlUpdater.start();

	// Configura políticas de retenção do storage S3 (Background)
	s3Setup.init().catch((err) => console.error("[S3Setup Error]", err));

	// Atualiza cotação do dólar na inicialização
	await CurrencyConverter.updateRate();

	const logger = new Logger("main");
	const botInstances = [];
	let botAPI;
	let statusScheduler;
	let llmDailyReportService;
	let telegramNotificationService;
	let chatCleanerScheduler;
	let groupMediaRetentionService;
	let groupMonitoringService;

	try {
		const disableActivity = process.env.DISABLE_ACTIVITY === "true";
		if (disableActivity) {
			logger.warn(
				"!!! ATENÇÃO: DISABLE_ACTIVITY=true. Atividade do bot suspensa. Apenas API ativa."
			);
		}

		// Cria manipulador de eventos compartilhado com SingleTon do StabilityMonitor
		const eventHandler = disableActivity ? null : EventHandler.getInstance();

		// Monitor de estabilidade também é compartilhado
		//const stabilityMonitor = new StabilityMonitor({instances: botInstances})

		// bots.json tem prioridade; sem ele (ex: deploy em container/PaaS), usa a variável BOTS_JSON
		let botsSource = "bots.json";
		let botsRaw;
		if (fs.existsSync("bots.json")) {
			botsRaw = fs.readFileSync("bots.json", "utf8");
		} else if (process.env.BOTS_JSON) {
			botsSource = "BOTS_JSON";
			botsRaw = process.env.BOTS_JSON;
		} else {
			throw new Error(
				"Nenhuma configuração de bots: crie o bots.json ou defina a variável BOTS_JSON."
			);
		}
		logger.info(`Carregando configuração de bots de ${botsSource}`);
		const rBots = JSON.parse(botsRaw) || [];

		if (rBots.length == 0) {
			logger.info(`Nenhum bot definido no bots.json.`);
			return;
		} else {
			logger.info(`Inicializando ${rBots.length} bots...`);
		}

		// Carrega whitelist (Doadores + SuperAdmins)
		const database = Database.getInstance({ disableBackup: disableActivity });

		// Registro de PV (pv_users): migra chaves antigas (id -> número do bot) e faz o backfill
		// a partir de dados que provam conversa prévia no PV. Roda uma única vez (marcadores em
		// pv_meta) e ANTES de criar os bots, para nenhum envio legítimo ser bloqueado no deploy.
		try {
			const PvSafetyService = require("./src/services/PvSafetyService");
			await PvSafetyService.getInstance().runStartupMaintenance(
				rBots.map((rBot) => ({
					id: rBot.nome,
					phoneNumber: rBot.numero,
					useTelegram: rBot.useTelegram,
					useDiscord: rBot.useDiscord
				}))
			);
		} catch (pvErr) {
			logger.error("[PV-SAFETY] Falha na manutenção inicial de pv_users:", pvErr);
		}
		const donations = await database.getDonations();
		const superAdmins = (process.env.SUPER_ADMINS || "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);

		const whitelistSet = new Set();

		// Add super admins
		superAdmins.forEach((admin) => {
			const clean = PhoneUtils.cleanPhone(admin);
			if (clean) {
				PhoneUtils.getPhoneVariants(clean).forEach((v) => whitelistSet.add(v));
			}
		});

		// Add donors
		donations.forEach((donor) => {
			if (donor.numero) {
				const clean = PhoneUtils.cleanPhone(donor.numero);
				if (clean) {
					PhoneUtils.getPhoneVariants(clean).forEach((v) => whitelistSet.add(v));
				}
			}
		});

		const whitelistArray = Array.from(whitelistSet);
		logger.info(`Whitelist global carregada com ${whitelistArray.length} números.`);

		let redisDbAtual = 0;
		for (const rBot of rBots) {
			if (!rBot.enabled) continue;

			// Fallback de dossieGroups para grupoLogs caso não informado no bots.json
			if (!rBot.dossieGroups) {
				rBot.dossieGroups = rBot.dossieGroup ?? rBot.grupoLogs;
			}

			let newRBot;
			if (rBot.useTelegram) {
				logger.info(`Inicializando '${rBot.nome}' como Telegram Bot`);
				newRBot = new TelegramBot({
					id: rBot.nome,
					telegramBotName: rBot.telegramBotName,
					telegramBotToken: rBot.telegramBotToken,
					telegramBotId: rBot.telegramBotId,
					eventHandler,
					prefix: rBot.customPrefix || process.env.DEFAULT_PREFIX || "/",
					ignorePV: rBot.ignorePV ?? false,
					pvAI: rBot.pvAI ?? false,
					managementUser: rBot.managementUser,
					managementPW: rBot.managementPW,

					webhookHost: rBot.webhookHost ?? false,
					webhookPort: process.env.TELEGRAM_WEBHOOK_PORT ?? 9005,

					// IDs dos canais para notificações - do .env
					grupoLogs: process.env.TELEGRAM_GRUPO_LOGS,
					dossieGroups:
						rBot.dossieGroups ??
						rBot.grupoLogs ??
						process.env.TELEGRAM_GRUPO_DOSSIES ??
						process.env.TELEGRAM_GRUPO_LOGS,
					grupoAvisos: process.env.TELEGRAM_GRUPO_AVISOS,

					// Configs de cache
					redisURL: process.env.CACHE_REDIS_URI,
					redisTTL: process.env.CACHE_REDIS_TTL,
					redisDB: redisDbAtual,

					// Novas propriedades
					updateStatus: rBot.updateStatus ?? true,
					aiPersonality: rBot.aiPersonality ?? "",
					nomeExibir: rBot.nomeExibir,
					sendJoinInfo: rBot.sendJoinInfo,
					extras: rBot.extras ?? {}
				});

				redisDbAtual++;
				newRBot.initialize();
				await sleep(500);
			} else if (rBot.useDiscord) {
				logger.info(`Inicializando '${rBot.nome}' como Discord Bot`);
				newRBot = new DiscordBot({
					id: rBot.nome,
					useDiscord: true,
					discordToken: rBot.discordToken,
					eventHandler,
					prefix: rBot.customPrefix || process.env.DEFAULT_PREFIX || "!",
					ignorePV: rBot.ignorePV ?? false,
					pvAI: rBot.pvAI ?? false,
					managementUser: rBot.managementUser,
					managementPW: rBot.managementPW,

					// IDs dos canais para notificações - do .env
					grupoLogs: process.env.GRUPO_LOGS_DISCORD,
					dossieGroups:
						rBot.dossieGroups ??
						rBot.grupoLogs ??
						process.env.GRUPO_DOSSIES_DISCORD ??
						process.env.GRUPO_LOGS_DISCORD,
					grupoAvisos: process.env.GRUPO_AVISOS_DISCORD,

					// Configs de cache
					redisURL: process.env.CACHE_REDIS_URI,
					redisTTL: process.env.CACHE_REDIS_TTL,
					redisDB: redisDbAtual,

					// Novas propriedades
					updateStatus: rBot.updateStatus ?? true,
					aiPersonality: rBot.aiPersonality ?? "",
					nomeExibir: rBot.nomeExibir,
					sendJoinInfo: rBot.sendJoinInfo,
					extras: rBot.extras ?? {}
				});

				redisDbAtual++;
				newRBot.initialize();
				await sleep(500);
			} else {
				if (!rBot.nome) {
					logger.debug(`Problema em bot GO`, { rBot });
					continue;
				}
				logger.info(`Inicializando '${rBot.nome}' como GO`);
				newRBot = new WhatsAppBotGo({
					id: rBot.nome,
					banido: rBot.banido ?? false,
					vip: rBot.vip ?? false,
					comunitario: rBot.comunitario ?? false,
					numeroResponsavel: rBot.numeroResponsavel ?? false,
					phoneNumber: rBot.numero, // Número de telefone para solicitar código de pareamento
					supportMsg: rBot.msgSuporte ?? false,
					sobre: rBot.sobre ?? null,
					privado: rBot.privado, // Número de telefone para solicitar código de pareamento
					blockRemovedores: rBot.blockRemovedores,
					eventHandler,
					//stabilityMonitor: stabilityMonitor,
					prefix: rBot.customPrefix || process.env.DEFAULT_PREFIX || "!",
					otherBots: rBots.map((rB) => rB.numero),
					userAgent:
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:138.0) Gecko/20100101 Firefox/138.0",
					ignorePV: rBot.ignorePV ?? false,
					autoDownloadPV: rBot.autoDownloadPV ?? false,
					whitelistPV: whitelistArray,
					pvAI: rBot.pvAI ?? false,
					ignoreInvites: rBot.ignoreInvites ?? false,
					rateLimit: rBot.ratelimit ?? 0,
					delayMin: rBot.delayMin ?? 0,
					delayMax: rBot.delayMax ?? (rBot.privado ? 0 : 2),
					managementUser: rBot.managementUser,
					managementPW: rBot.managementPW,

					// IDs dos grupos para notificações da comunidade
					grupoLogs: rBot.grupoLogs ?? process.env.GRUPO_LOGS,
					dossieGroups:
						rBot.dossieGroups ??
						rBot.grupoLogs ??
						process.env.GRUPO_DOSSIES ??
						process.env.GRUPO_LOGS,
					grupoInvites: rBot.grupoInvites ?? process.env.GRUPO_INVITES,
					grupoAvisos: rBot.grupoAvisos ?? process.env.GRUPO_AVISOS,
					grupoAnuncios: rBot.grupoAnuncios ?? process.env.GRUPO_ANUNCIOS,
					grupoInteracao: rBot.grupoInteracao ?? process.env.GRUPO_INTERACAO,
					linkGrupao: rBot.linkGrupao ?? process.env.LINK_GRUPO_INTERACAO,
					linkAvisos: rBot.linkAvisos ?? process.env.LINK_GRUPO_AVISOS,

					// WhatsgoAPI
					goInstanceName: rBot.goID ?? rBot.nome,
					whatsgoApiUrl: process.env.WHATS_GO_API_URL,
					whatsgoApiKey: process.env.WHATS_GO_API_KEY,
					redisURL: process.env.CACHE_REDIS_URI,
					redisTTL: process.env.CACHE_REDIS_TTL,
					redisDB: redisDbAtual,
					webhookHost: process.env.WHATSGO_WEBHOOK_HOST,
					webhookPort: rBot.webhookPort ?? process.env.WHATSGO_WEBHOOK_PORT,

					// Novas propriedades
					updateStatus: rBot.updateStatus ?? true,
					aiPersonality: rBot.aiPersonality ?? "",
					nomeExibir: rBot.nomeExibir,
					deleteMessagesInterval: rBot.deleteMessagesInterval ?? false,
					sendJoinInfo: rBot.sendJoinInfo,
					extras: rBot.extras ?? {}
				});

				redisDbAtual++;

				newRBot.initialize();
				await sleep(500);
			}

			botInstances.push(newRBot);
		}

		database.botInstances = botInstances;
		logger.info("Todos os bots inicializados e rodando");

		// Inicializa scheduler para escalonar (stagger) atualização de status dos bots a cada 5 minutos
		statusScheduler = ProfileStatusScheduler.getInstance({
			bots: botInstances
		});
		if (!disableActivity) {
			statusScheduler.start();
		}

		// Inicializa serviço de relatório diário de LLM (22:00 BRT)
		llmDailyReportService = LLMDailyReportService.getInstance();
		if (!disableActivity) {
			llmDailyReportService.start();
		}

		// Inicializa serviço centralizado de notificações e moderação via Telegram
		const TelegramNotificationService = require("./src/services/TelegramNotificationService");
		telegramNotificationService = TelegramNotificationService.getInstance({
			bots: botInstances,
			database
		});
		if (!disableActivity) {
			telegramNotificationService.startPolling();
		}

		// Inicializa serviço de resumo semanal dos jogos (Domingo 22:00 BRT)
		const WeeklyGameDigestService = require("./src/services/WeeklyGameDigestService");
		const weeklyDigestService = WeeklyGameDigestService.getInstance();
		botInstances.forEach((b) => weeklyDigestService.registerBot(b));
		if (!disableActivity) {
			weeklyDigestService.start();
		}

		// Inicializa o acumulador de casamentos Lendários (resumo consolidado às 20:00 BRT)
		const LegendaryMarriageDigestService = require("./src/services/LegendaryMarriageDigestService");
		const legendaryDigestService = LegendaryMarriageDigestService.getInstance();
		botInstances.forEach((b) => legendaryDigestService.registerBot(b));
		if (!disableActivity) {
			legendaryDigestService.start();
		}

		// Inicializa fila persistente de notificações de soulmate (retry com backoff)
		const SoulmateNotificationQueueService = require("./src/services/SoulmateNotificationQueueService");
		const soulmateQueue = SoulmateNotificationQueueService.getInstance();
		botInstances.forEach((b) => soulmateQueue.registerBot(b));
		if (!disableActivity) {
			soulmateQueue.start((bot, entry) =>
				require("./src/functions/WaifuCommands").sendSoulmateAchievement(
					bot,
					entry.character,
					entry.userName,
					entry.dateStr
				)
			);
		}

		// Inicializa serviço de Eventos Programados
		const ScheduledEventService = require("./src/services/ScheduledEventService");
		const scheduledEventService = ScheduledEventService.getInstance();
		botInstances.forEach((b) => scheduledEventService.registerBot(b));
		if (!disableActivity) {
			scheduledEventService.start();
		} else {
			await scheduledEventService.init().catch(() => {});
		}

		// Inicializa scheduler de limpeza automática de mensagens (ClearChat - 03:30 BRT)
		chatCleanerScheduler = ChatCleanerScheduler.getInstance({
			bots: botInstances
		});
		if (!disableActivity) {
			chatCleanerScheduler.start();
		}

		// Inicializa serviço de monitoramento de grupos e cleaner
		groupMonitoringService = GroupMonitoringService.getInstance();
		if (!disableActivity) {
			groupMonitoringService.startCleaner();
		}

		// Inicializa scheduler de retenção de mídias de grupos órfãos (domingo 04:00 BRT)
		groupMediaRetentionService = GroupMediaRetentionService.getInstance({
			bots: botInstances
		});
		if (!disableActivity) {
			groupMediaRetentionService.start();
		}

		// Pedidos do hub: apagar tudo (depois de 7 dias) e troca da conta principal que parou no meio
		if (!disableActivity) {
			require("./src/services/AccountJobService").getInstance().start();
		}

		// Carga horária do painel da economia (analytics.db, minuto 5), num worker_threads próprio para
		// não pesar na thread do bot. Ver OBSERVABILITY.md
		// ECONOMY_ANALYTICS_RUN_WITH_DISABLE_ACTIVITY=true liga mesmo com DISABLE_ACTIVITY=true: só para
		// instância de demonstração/teste com bancos próprios (a carga só lê os SQLites do bot)
		const economyWithoutActivity =
			process.env.ECONOMY_ANALYTICS_RUN_WITH_DISABLE_ACTIVITY === "true";
		if (
			(!disableActivity || economyWithoutActivity) &&
			process.env.ECONOMY_ANALYTICS_ENABLED === "true"
		) {
			require("./src/services/EconomyAnalyticsWorkerHost").getInstance().start();
		}

		// Inicializa servidor da API
		botAPI = new BotAPI({
			port: process.env.API_PORT || 5000,
			bots: botInstances,
			eventHandler
		});

		// Inicia servidor da API
		await botAPI.start();
		logger.info("Servidor API iniciado");
	} catch (error) {
		logger.error("Erro no processo principal:", error);
		process.exit(1);
	}

	// Manipula encerramento do programa sequencialmente para evitar corrupção de arquivos
	let shuttingDown = false;
	const shutdown = async (signal) => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info(`Desligando bots e servidor API (${signal})...`);

		// Garante que o processo termina mesmo se algum passo travar (evita processo zumbi segurando os bancos SQLite)
		setTimeout(() => {
			logger.error("Encerramento excedeu o tempo limite, forcando saida.");
			process.exit(1);
		}, 25000).unref();

		// Para o scheduler de status
		if (statusScheduler) {
			statusScheduler.stop();
		}

		// Para o scheduler de relatório diário de LLM
		if (llmDailyReportService) {
			llmDailyReportService.stop();
		}

		// Para o cleaner de monitoramento
		if (groupMonitoringService) {
			groupMonitoringService.stop();
		}

		// Para o scheduler de eventos programados
		try {
			require("./src/services/ScheduledEventService").getInstance().stop();
		} catch (_e) {}

		// Para o agendador do resumo de casamentos lendários
		try {
			require("./src/services/LegendaryMarriageDigestService").getInstance().stop();
		} catch (_e) {}

		// Para a fila de notificações de soulmate
		try {
			require("./src/services/SoulmateNotificationQueueService").getInstance().stop();
		} catch (_e) {}

		// Para a carga do painel da economia
		if (process.env.ECONOMY_ANALYTICS_ENABLED === "true") {
			try {
				// pede parada ao worker (aborta a rodada) e espera no máximo 3 s; depois, terminate()
				await require("./src/services/EconomyAnalyticsWorkerHost").getInstance().stop();
			} catch (_e) {}
		}

		// 1. Para o servidor API primeiro para não aceitar novas conexões
		if (telegramNotificationService) {
			try {
				telegramNotificationService.stopPolling();
			} catch (e) {
				logger.error("Erro ao parar polling do TelegramNotificationService:", e);
			}
		}

		if (botAPI) {
			try {
				await botAPI.stop();
			} catch (e) {
				logger.error("Erro ao parar servidor API:", e);
			}
		}

		// 2. Destrói todas as instâncias de bot com timeout
		const promises = [];
		for (const bot of botInstances) {
			promises.push(
				Promise.race([
					bot.destroy(),
					new Promise((resolve) =>
						setTimeout(() => {
							logger.warn(`Timeout ao destruir bot ${bot.id}`);
							resolve();
						}, 5000)
					)
				])
			);
		}

		await Promise.all(promises);
		logger.info("Todos os bots destruídos com sucesso.");

		// 3. Força a persistência e fecha todas as conexões SQLite de forma síncrona
		logger.info("Fechando conexões de banco de dados e gravando alterações pendentes...");
		try {
			await Database.getInstance().flushAllToDisk();
		} catch (e) {
			logger.error("Erro ao salvar bancos de dados:", e);
		}

		try {
			Database.getInstance().closeAll();
		} catch (e) {
			logger.error("Erro ao fechar conexões de bancos de dados:", e);
		}

		// Esvazia a fila de telemetria (no-op se o OpenTelemetry estiver desligado; teto de 3 s)
		if (globalThis.__RAVENA_OTEL_SHUTDOWN) await globalThis.__RAVENA_OTEL_SHUTDOWN();

		logger.info("Encerramento limpo concluído. Encerrando processo.");
		process.exit(0);
	};

	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));

	process.on("unhandledRejection", (reason) => {
		logger.warn("---- Rejection não tratada ");
		logger.warn(reason instanceof Error ? reason.stack : String(reason));
		logger.warn("---- Fim ");
	});

	process.on("uncaughtException", (err) => {
		logger.error("---- Erro Não tratado ");
		logger.error(err instanceof Error ? err.stack : String(err));
		logger.error("---- Fim ");
	});
}

// Executa a função principal
main().catch(console.error);
