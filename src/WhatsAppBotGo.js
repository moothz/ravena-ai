const { randomBytes, createHash } = require("crypto");
const { botHost } = require("./utils/botDomain");
const imagemagick = require("imagemagick");
const ffmpeg = require("fluent-ffmpeg");
const { promisify } = require("util");
const express = require("express");
const mime = require("mime-types");
const axios = require("axios");
const sharp = require("sharp");
const path = require("path");
const fs = require("fs");
const os = require("os");

const telemetry = require("./telemetry");
const WhatsgoClient = require("./services/WhatsgoClient");
const CacheManager = require("./services/CacheManager");
const ReturnMessage = require("./models/ReturnMessage");
const GameReceiptDelivery = require("./utils/GameReceiptDelivery");
const ReactionsHandler = require("./ReactionsHandler");
const LLMService = require("./services/LLMService");
const MentionHandler = require("./MentionHandler");
const AdminUtils = require("./utils/AdminUtils");
const InviteSystem = require("./InviteSystem");
const StreamSystem = require("./StreamSystem");
const Database = require("./utils/Database");
const PhoneUtils = require("./utils/PhoneUtils");
const LoadReport = require("./LoadReport");
const Logger = require("./utils/Logger");
const SkipGroups = require("./utils/SkipGroups");
const { toOpus, toMp3 } = require("./utils/Conversions");
const { llmTranslateMany } = require("./utils/LLMTranslate");
const ProfileStatusScheduler = require("./services/ProfileStatusScheduler");
const GrupoAgendamentos = require("./commands/modules/GrupoAgendamentos");
const MemoryCache = require("./utils/MemoryCache");
const storageService = require("./services/StorageService");
const SenderDropMonitor = require("./services/SenderDropMonitor");
const PvSafetyService = require("./services/PvSafetyService");
const MessageThrottler = require("./services/MessageThrottler");
const BotBanManager = require("./utils/BotBanManager");
const { pairingCode, sanitizePairing } = require("./utils/pairingCode");
const { withWebhookToken, webhookTokenOk } = require("./utils/webhookToken");

// Utils
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Cache em RAM de mídias view-once (só usado com VIEW_ONCE_CAPTURE_ENABLED=true)
const VIEW_ONCE_CACHE_MAX_ENTRIES = 100;
const VIEW_ONCE_CACHE_MAX_BYTES = 50 * 1024 * 1024;
const VIEW_ONCE_CACHE_MAX_ITEM_BYTES = 16 * 1024 * 1024;
const VIEW_ONCE_CACHE_TTL_MS = 10 * 60 * 1000;
const writeFileAsync = promisify(fs.writeFile);
const readFileAsync = promisify(fs.readFile);
const unlinkAsync = promisify(fs.unlink);
const statAsync = promisify(fs.stat);
const renameAsync = promisify(fs.rename);
const convertAsync = promisify(imagemagick.convert);

// Eventos da whatsgoapi estritamente necessários para o funcionamento da Ravena
const WHATSGO_SUBSCRIBED_EVENTS = [
	"MESSAGE",
	"SEND_MESSAGE",
	"GROUP",
	"CONTACT",
	"CONNECTION",
	"CALL",
	"QRCODE"
];

const TRANSIENT_SEND_ERROR_CODES = new Set([
	"ECONNABORTED",
	"ETIMEDOUT",
	"ECONNRESET",
	"EAI_AGAIN",
	"EPIPE"
]);

/**
 * Verifica se um erro de envio é transitório e merece retry antes de tratar como falha
 * (ex.: stall momentâneo no serviço de mídia da whatsgoapi, que estornava rolls sem o
 * usuário ver nada). Timeout de cliente, reset de conexão e 5xx do Go.
 * @param {any} err
 * @returns {boolean}
 */
function isTransientSendError(err) {
	if (!err || err.notInGroup || isNotInGroupError(err)) return false;
	const status = Number(err.status ?? err.response?.status);
	if (Number.isFinite(status) && status >= 500) return true;
	const code = String(err.code || "");
	if (TRANSIENT_SEND_ERROR_CODES.has(code)) return true;
	return /timeout|socket hang up|network error/i.test(String(err.message || ""));
}

/**
 * Verifica se um erro indica que o bot não participa do grupo ou o grupo não existe
 * @param {any} err
 * @returns {boolean}
 */
function isNotInGroupError(err) {
	if (!err) return false;
	if (err.notInGroup) return true;
	const errorDetails = [
		err.message,
		err.data?.error,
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
		errorDetails.includes("that group does not exist")
	);
}

/**
 * Acrescenta a assinatura do site ao nome (pack) da figurinha, sem duplicar.
 * @param {string} name
 * @returns {string}
 */
function withStickerSignature(name) {
	const base = String(name ?? "").trimEnd();
	const host = botHost();
	return base.endsWith(host) ? base : `${base}\n\n${host}`;
}

/**
 * Detecta WebP animado (chunk ANIM) a partir de base64 (com ou sem prefixo data:).
 * WebP animado enviado como imagem fica parado no celular; precisa virar MP4 gifPlayback.
 * @param {string} base64Data
 * @returns {boolean}
 */
function isAnimatedWebpBase64(base64Data) {
	if (typeof base64Data !== "string" || !base64Data) return false;
	try {
		const clean = base64Data.replace(/^data:[^;]+;base64,/i, "");
		const head = Buffer.from(clean.slice(0, 87380), "base64");
		if (head.length < 12 || head.subarray(0, 4).toString("ascii") !== "RIFF") return false;
		if (head.subarray(8, 12).toString("ascii") !== "WEBP") return false;
		return head.indexOf(Buffer.from("ANIM")) !== -1;
	} catch {
		return false;
	}
}

class WhatsAppBotGo {
	constructor(options) {
		this.id = options.id;
		this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
		this.nomeExibir = options.nomeExibir;
		this.sendJoinInfo = options.sendJoinInfo !== undefined ? Boolean(options.sendJoinInfo) : true;
		this.vip = options.vip;
		this.comunitario = options.comunitario;
		this.numeroResponsavel = options.numeroResponsavel;
		this.supportMsg = options.supportMsg;
		this.sobre = options.sobre;
		this.phoneNumber = options.phoneNumber;
		this.eventHandler = options.eventHandler;
		this.prefix = options.prefix ?? process.env.DEFAULT_PREFIX ?? "!";
		this.logger = new Logger(`bot-whatsgo-${this.id}`);
		this.whatsgoApiUrl = options.whatsgoApiUrl;
		this.whatsgoApiKey = options.whatsgoApiKey; // Global Key
		this.instanceName = options.goInstanceName ?? options.id;
		let wh = options.webhookHost;
		if (wh && !wh.startsWith("http://") && !wh.startsWith("https://")) {
			wh = "http://" + wh;
		}
		this.webhookHost = wh;
		this.webhookPort = options.webhookPort ?? process.env.WEBHOOK_PORT_WHATSGO ?? 3000;
		this.webhookToken = process.env.WHATSGO_WEBHOOK_TOKEN || "";
		this._syncedWebhookUrl = null;
		this.pvAI = options.pvAI;
		this.version = "WhatsgoGO";
		this.wwebversion = "0";
		this.banido = options.banido;
		this.comandosAudioPV = false; // Futuro talvez? Considerar áudios no PV um comando

		// Acesso pelo painel por terceiros
		this.privado = options.privado ?? false;
		this.blockRemovedores = options.blockRemovedores;
		this.extras = options.extras || {};
		// Sem usuário e senha próprios, só o admin geral gerencia a instância.
		this.managementUser = options.managementUser || null;
		this.managementPW = options.managementPW || null;

		this.redisURL = options.redisURL;
		this.redisDB = options.redisDB ?? 0;
		this.redisTTL = options.redisTTL ?? 604800;
		this.maxCacheSize = 1000;

		this.streamIgnoreGroups = [];
		this.skipGroupInfo = [];
		this.messageCache = [];
		this.contactCache = [];
		this.sentMessagesCache = [];
		this.lidToPnCache = new Map();
		this.viewOnceMediaCache = new Map();
		// Captura/cache de mídia de visualização única (desligado por padrão: transformar view-once
		// em conteúdo permanente sem o autor pedir é justamente o que a mídia não deveria permitir)
		this.viewOnceCaptureEnabled =
			options.viewOnceCaptureEnabled ?? process.env.VIEW_ONCE_CAPTURE_ENABLED === "true";
		this.cacheManager = CacheManager.getInstance(
			this.redisURL,
			this.redisDB,
			this.redisTTL,
			this.maxCacheSize
		);

		// Cache em memória de alta performance para metadados de grupos e usuários (mitigação de 429)
		const groupCacheTtlSec = parseInt(process.env.GROUP_CACHE_TTL_SEC, 10) || 60;
		const userCacheTtlSec = parseInt(process.env.USER_CACHE_TTL_SEC, 10) || 60;
		this.groupCache = new MemoryCache(groupCacheTtlSec * 1000, 500);
		this.userCache = new MemoryCache(userCacheTtlSec * 1000, 5000);
		// Disjuntor de /user/info por instância: após 429 rate-overlimit, pula rede por X ms
		this.userInfoCircuitOpenUntil = 0;
		this.userInfoCircuitCooldownMs =
			parseInt(process.env.USER_INFO_RATE_LIMIT_COOLDOWN_MS, 10) || 60000;
		this.userInfoNegativeCacheTtlMs = 60000;
		// Cache de fallback de longa duração (12 horas) para metadados de grupos, usado APENAS quando a API falhar
		this.groupFallbackCache = new MemoryCache(12 * 60 * 60 * 1000, 500);
		// Failsafe de deduplicação de mensagens recebidas (webhook retries) e enviadas (checksum de saída)
		const outboundDedupTtlSec = parseInt(process.env.OUTBOUND_DEDUP_TTL_SEC, 10) || 45;
		this.outboundDedupCache = new MemoryCache(outboundDedupTtlSec * 1000, 2000);
		this.inboundDedupCache = new MemoryCache(5 * 60 * 1000, 5000);

		if (!this.whatsgoApiUrl || !this.whatsgoApiKey || !this.instanceName || !this.webhookHost) {
			const errMsg =
				"WhatsAppBotGo: whatsgoApiUrl, whatsgoApiKey, instanceName, and webhookHost are required!";
			this.logger.error(errMsg, {
				whatsgoApiUrl: !!this.whatsgoApiUrl,
				whatsgoApiKey: !!this.whatsgoApiKey,
				instanceName: !!this.instanceName,
				webhookHost: !!this.webhookHost
			});
			throw new Error(errMsg);
		}

		this.apiClient = new WhatsgoClient(
			this.whatsgoApiUrl,
			this.whatsgoApiKey,
			this.instanceName,
			this.logger
		);

		this.database = Database.getInstance();
		this.pvSafetyService = PvSafetyService.getInstance();
		// vCard/lembrete de contato vai depois do lote de mensagens (debounce por chat)
		this.pvVcardDebounceMs = options.pvVcardDebounceMs ?? 2000;
		this._pvVcardTimers = new Map();
		this._pvStickerQueues = new Map();
		this._pvLastStickerSent = new Map();
		this.isConnected = false;
		this.safeMode =
			options.safeMode !== undefined ? options.safeMode : process.env.SAFE_MODE === "true";
		this.otherBots = options.otherBots ?? [];

		this.ignorePV = options.ignorePV ?? false;
		this.deleteMessagesInterval = options.deleteMessagesInterval ?? false;
		this.updateStatus = options.updateStatus ?? true;
		this.aiPersonality = options.aiPersonality ?? "";
		this.autoDownloadPV = options.autoDownloadPV ?? false;
		this.whitelist = options.whitelistPV ?? [];
		this.ignoreInvites = options.ignoreInvites ?? false;
		// Rate limiting / throttling de saída e delay orgânico
		this.rateLimit = options.rateLimit ?? 0; // 0 = desabilitado
		this.delayMin = options.delayMin ?? 0;
		this.delayMax = options.delayMax ?? (this.privado ? 0 : 2);
		this.throttler = new MessageThrottler(this.id, this.rateLimit, this.delayMin, this.delayMax);
		this.grupoLogs = options.grupoLogs ?? process.env.GRUPO_LOGS;
		this.dossieGroups =
			options.dossieGroups ??
			options.grupoLogs ??
			process.env.GRUPO_DOSSIES ??
			process.env.GRUPO_LOGS;
		this.grupoInvites = options.grupoInvites ?? process.env.GRUPO_INVITES;
		this.grupoAvisos = options.grupoAvisos ?? process.env.GRUPO_AVISOS;
		this.grupoAnuncios = options.grupoAnuncios || process.env.GRUPO_ANUNCIOS;
		this.linkAvisos = options.linkAvisos ?? process.env.LINK_GRUPO_AVISOS;
		this.linkGrupao = options.linkGrupao ?? process.env.LINK_GRUPO_INTERACAO;
		this.linkComunidade = options.linkComunidade ?? process.env.LINK_COMUNIDADE;

		this.joinSilencioso = false;

		this.userAgent = options.userAgent ?? process.env.USER_AGENT;

		this.mentionHandler = new MentionHandler();

		this.lastMessageReceived = 0;
		this.startupTime = 0;

		// Controle de desconexão
		this._disconnectTimer = null;
		this._hasDisconnected = false;

		// SSE clients para streaming de QR code/pairing code na página /qrcode/:botId
		this.qrSseClients = [];

		this.loadReport = new LoadReport(this);
		this.inviteSystem = new InviteSystem(this);
		this.reactionHandler = new ReactionsHandler();

		this.streamSystem = null;
		this.streamMonitor = null;
		this.stabilityMonitor = options.stabilityMonitor ?? false;

		this.llmService = LLMService.getInstance();
		this.adminUtils = AdminUtils.getInstance();

		this.webhookApp = null;
		this.webhookServer = null;

		this.blockedContacts = [];

		if (process.env.DISABLE_ACTIVITY !== "true" && !this.streamSystem) {
			this.streamSystem = StreamSystem.getInstance();
			this.streamSystem.registerBot(this);
		}

		// Client Fake
		this.client = {
			getChatById: (arg) => this.getChatDetails(arg),
			getContactById: (arg) => this.getContactDetails(arg),
			getInviteInfo: (arg) => this.inviteInfo(arg),
			getMessageById: async (messageId) => await this.recoverMsgFromCache(messageId),
			setStatus: async (arg) => {
				await this.updateProfileStatus(arg);
			},
			leaveGroup: (arg) => {
				this.leaveGroup(arg);
			},
			setProfilePicture: async (arg) => {
				await this.updateProfilePicture(arg);
			},
			getProfilePictureUrl: async (arg, preview = false) =>
				await this.getProfilePictureUrl(arg, preview),
			setPrivacySettings: (arg) => {
				this.updatePrivacySettings(arg);
			},
			acceptInvite: async (arg) => await this.acceptInviteCode(arg),
			acceptNewsletterAdminInvite: async (arg) => await this.acceptNewsletterAdminInvite(arg),
			setSubject: async (groupId, title) => await this.setGroupName(groupId, title),
			setGroupSubject: async (groupId, title) => await this.setGroupName(groupId, title),
			sendPresenceUpdate: async (xxx) => true,
			info: {
				wid: {
					_serialized: `${options.phoneNumber}`
				}
			}
		};

		this.updateVersions();
		this.versionUpdateInterval = setInterval(this.updateVersions.bind(this), 3600000);

		this.scheduleGroupInfoUpdate();
	}

	scheduleGroupInfoUpdate() {
		if (process.env.DISABLE_ACTIVITY === "true") return;
		const agora = new Date();
		const proximaExecucao = new Date(agora);
		proximaExecucao.setHours(4, 30, 0, 0); // 04:30 AM

		// Se já passou das 04:30 AM hoje, agenda para amanhã
		if (agora > proximaExecucao) {
			proximaExecucao.setDate(proximaExecucao.getDate() + 1);
		}

		let tempoAteExecucao = proximaExecucao.getTime() - agora.getTime();

		// Adiciona delay aleatório entre 0 e 10 minutos (0 a 600000 ms)
		const delayAleatorio = Math.floor(Math.random() * 600000);
		tempoAteExecucao += delayAleatorio;

		this.logger.info(
			`[scheduleGroupInfoUpdate] Atualização de info de grupos agendada para daqui a ${Math.floor(tempoAteExecucao / 60000)} minutos (com delay aleatório de ${Math.floor(delayAleatorio / 60000)} mins)`
		);

		setTimeout(async () => {
			try {
				await this.updateGroupsInfo();
			} catch (error) {
				this.logger.error("[scheduleGroupInfoUpdate] Erro ao executar updateGroupsInfo:", error);
			} finally {
				// Reagenda para o próximo dia
				this.scheduleGroupInfoUpdate();
			}
		}, tempoAteExecucao);
	}

	async updateGroupsInfo() {
		this.logger.info(
			"[updateGroupsInfo] Iniciando atualização programada das informações dos grupos..."
		);
		try {
			const groupsData = await this.listGroups();
			if (!groupsData || !Array.isArray(groupsData)) {
				this.logger.warn(
					"[updateGroupsInfo] Não foi possível obter a lista de grupos para atualizar."
				);
				return;
			}

			let updatedCount = 0;
			for (const entry of groupsData) {
				const id = entry.JID || entry.id;
				const name = entry.Name || entry.name || entry.subject || "";
				const topic = entry.Topic || entry.topic || entry.desc || "";

				if (!id) continue;

				const group = await this.database.getGroup(id);
				if (group) {
					let changed = false;
					if (group.titulo !== name) {
						group.titulo = name || null;
						changed = true;
					}
					if (group.descricao !== topic) {
						group.descricao = topic || null;
						changed = true;
					}

					if (changed) {
						await this.database.saveGroup(group);
						updatedCount++;
					}
				}
			}
			this.logger.info(
				`[updateGroupsInfo] Finalizado. ${updatedCount} grupos atualizados (titulo/descricao).`
			);
		} catch (e) {
			this.logger.error("[updateGroupsInfo] Erro na rotina de atualização de grupos:", e);
		}
	}

	async getGoInstance(name) {
		const allInstances = await this.apiClient.get(`/instance/all`, {}, true);
		return allInstances.data?.find((aI) => aI.name === name);
	}

	async logout() {
		this.logger.info(`[logout] Logging out instance ${this.instanceName}`);
		this._onInstanceDisconnected("Logout");
		return await this.apiClient.delete("/instance/logout", {}, false);
	}

	async deleteInstance() {
		this._onInstanceDisconnected("DeleteInstance");
		// Precisa pegar O ID da instancia, que só vem no /all
		const instanceToDelete = await this.getGoInstance(this.instanceName);
		this.logger.info(`[deleteInstance] Deleting instance ${this.instanceName}`, {
			instanceToDelete
		});

		if (instanceToDelete) {
			return await this.apiClient.delete(`/instance/delete/${instanceToDelete.id}`, {}, true);
		} else {
			return {
				erro: "não encontrei a instancia",
				name: this.instanceName
			};
		}
	}

	/**
	 * URL do webhook sem o token, para logs
	 */
	get webhookUrlForLog() {
		return `${this.webhookHost}:${this.webhookPort}/webhook/${this.instanceName}`;
	}

	/**
	 * URL completa do webhook configurado para esta instância (com o token, se houver)
	 */
	get webhookUrl() {
		return withWebhookToken(this.webhookUrlForLog, this.webhookToken);
	}

	/**
	 * Garante que a URL do webhook esteja devidamente sincronizada na WhatsGoAPI
	 * independente da instância estar conectada ou não.
	 * @param {boolean} [force=false] - Força a sincronização mesmo se já estiver em cache
	 */
	async syncWebhookUrl(force = false) {
		const targetUrl = this.webhookUrl;
		if (!force && this._syncedWebhookUrl === targetUrl) {
			return;
		}

		try {
			this.logger.info(
				`[${this.id}] Sincronizando webhook URL no WhatsGoAPI para: ${this.webhookUrlForLog}`
			);
			const connectResponse = await this.apiClient.post(
				`/instance/connect`,
				{
					webhookUrl: targetUrl,
					phone: this.phoneNumber || undefined,
					subscribe: WHATSGO_SUBSCRIBED_EVENTS
				},
				false
			);

			if (connectResponse && connectResponse.message === "success") {
				this._syncedWebhookUrl = targetUrl;
				this.logger.info(
					`[${this.id}] Webhook URL sincronizado com sucesso no WhatsGoAPI: ${this.webhookUrlForLog}`
				);
				return connectResponse;
			} else {
				this.logger.warn(
					`[${this.id}] Retorno inesperado ao sincronizar webhook no WhatsGoAPI:`,
					connectResponse?.message // a resposta inteira traz a URL com o token
				);
			}
		} catch (err) {
			if (err?.status === 401) {
				this.logger.debug(
					`[${this.id}] Instância ainda não registrada no WhatsGoAPI ao tentar sincronizar webhook.`
				);
			} else {
				this.logger.warn(
					`[${this.id}] Falha ao sincronizar webhook (${this.webhookUrlForLog}) no WhatsGoAPI:`,
					err?.message || err
				);
			}
		}
	}

	async createInstance() {
		this.logger.info(`[createInstance] Creating instance ${this.instanceName}`);
		const payload = {
			name: this.instanceName,
			webhookUrl: this.webhookUrl,
			webhookEvents: WHATSGO_SUBSCRIBED_EVENTS
		};

		this.logger.info(`[createInstance] Creating instance ${this.instanceName}`, {
			...payload,
			webhookUrl: this.webhookUrlForLog
		});
		const res = await this.apiClient.post("/instance/create", payload, true);
		this._syncedWebhookUrl = this.webhookUrl;
		return res;
	}

	_normalizeId(id, logger) {
		if (typeof id !== "string" || !id) {
			return "";
		}
		const cleanId = id.split("@")[0].split(":")[0];
		if (cleanId && !/^\d+$/.test(cleanId)) {
			if (logger && typeof logger.error === "function") {
				logger.error(
					`[isAdmin] ID inválido detectado: "${id}" resultou em "${cleanId}", que contém caracteres não numéricos.`
				);
			}
		}
		return cleanId;
	}

	async isUserAdminInGroup(userId, groupId) {
		return this.adminUtils.isAdmin(userId, { id: groupId }, null, this);
	}

	async recreateInstance() {
		const results = [];
		this.logger.info(`[recreateInstance] Starting recreation for ${this.instanceName}`);
		try {
			const deleteResult = await this.deleteInstance();
			results.push({ action: "delete", status: "success", result: deleteResult });
			this.logger.info(`[recreateInstance] Instance deleted. Waiting 5 seconds before creation...`);
		} catch (error) {
			this.logger.error(`[recreateInstance] Failed to delete instance:`, error);
			results.push({ action: "delete", status: "error", error: error.message });
		}

		await sleep(5000);

		for (let i = 0; i < 3; i++) {
			try {
				this.logger.info(`[recreateInstance] Attempting to create instance (try ${i + 1}/3)...`);
				const createResult = await this.createInstance();
				results.push({ action: "create", status: "success", result: createResult });
				this.logger.info(`[recreateInstance] Instance creation successful, defining settings`);

				try {
					const settingsResult = await this.instanceAdvSettings(); // Default ok
					results.push({ action: "advSettings", status: "success", result: settingsResult });
					this.logger.info(`[recreateInstance] Instance advanced settings successful.`);
				} catch (error) {
					this.logger.error(
						`[recreateInstance] Failed to define instance advanced settings:`,
						error
					);
					results.push({
						action: "advSettings",
						status: "error",
						attempt: i + 1,
						error: error.message
					});
				}

				return results;
			} catch (error) {
				this.logger.error(`[recreateInstance] Attempt ${i + 1} failed:`, error);
				results.push({ action: "create", status: "error", attempt: i + 1, error: error.message });
				if (i < 2) {
					this.logger.info(`[recreateInstance] Waiting 5 seconds before retry...`);
					await sleep(5000);
				}
			}
		}

		this.logger.error(`[recreateInstance] Failed to create instance after 3 attempts.`);
		return results;
	}

	async tryReconnect() {
		this.logger.info(`[tryReconnect] Starting reconnect process for ${this.instanceName}`);
		if (this._disconnectTimer) {
			clearTimeout(this._disconnectTimer);
			this._disconnectTimer = null;
		}
		this._hasEmittedConnected = false;

		const results = [];
		let instance = await this.getGoInstance(this.instanceName);

		// 1. Criar a instância via API WhatsGo se não existir
		if (!instance) {
			this.logger.info(
				`[tryReconnect] Instância ${this.instanceName} não encontrada. Criando nova instância...`
			);
			try {
				const createResult = await this.createInstance();
				results.push({ action: "create", status: "success", result: createResult });
				await sleep(2000);
				instance = await this.getGoInstance(this.instanceName);
			} catch (err) {
				this.logger.error(`[tryReconnect] Falha ao criar instância:`, err);
				results.push({ action: "create", status: "error", error: err.message });
			}
		}

		// 2. Definir Advanced Settings e restaurar JID caso esteja ausente
		if (instance) {
			try {
				const settingsResult = await this.instanceAdvSettings(true, true, false, false, true);
				results.push({ action: "advSettings", status: "success", result: settingsResult });
			} catch (err) {
				this.logger.warn(`[tryReconnect] Falha ao definir advSettings:`, err);
				results.push({ action: "advSettings", status: "error", error: err.message });
			}

			// Se a instância estiver sem JID e tivermos phoneNumber, recuperar do banco whatsmeow
			if (!instance.jid && this.phoneNumber) {
				try {
					this.logger.info(
						`[tryReconnect] Instância sem JID. Chamando forcereconnect com ${this.phoneNumber}...`
					);
					const forceResult = await this.apiClient.post(
						`/instance/forcereconnect/${instance.id}`,
						{ number: this.phoneNumber },
						true
					);
					results.push({ action: "forceReconnectJid", status: "success", result: forceResult });
				} catch (err) {
					this.logger.warn(`[tryReconnect] Falha no forcereconnect:`, err);
					results.push({ action: "forceReconnectJid", status: "error", error: err.message });
				}
			}
		}

		// 3. Chamar /instance/connect com webhookUrl e subscribe ALL
		const webhookUrl = this.webhookUrl;
		try {
			this.logger.info(
				`[tryReconnect] Chamando /instance/connect para ${this.instanceName} com webhook ${this.webhookUrlForLog}...`
			);
			const connectResult = await this.apiClient.post(
				`/instance/connect`,
				{
					webhookUrl,
					subscribe: WHATSGO_SUBSCRIBED_EVENTS
				},
				false
			);
			this._syncedWebhookUrl = webhookUrl;
			results.push({ action: "connect", status: "success", result: connectResult });
		} catch (err) {
			this.logger.error(`[tryReconnect] Erro ao conectar instância:`, err);
			results.push({ action: "connect", status: "error", error: err.message });
		}

		await sleep(1500);

		// 4. Se ainda não estiver conectado no WhatsGoAPI, forçar /instance/reconnect
		try {
			const preStatus = await this.apiClient.get(`/instance/status`);
			if (!preStatus?.data?.Connected) {
				this.logger.info(
					`[tryReconnect] WS ainda desconectado após connect. Chamando /instance/reconnect para ${this.instanceName}...`
				);
				const reconnectResult = await this.apiClient.post(`/instance/reconnect`, {}, false);
				results.push({ action: "reconnect", status: "success", result: reconnectResult });
				await sleep(2500);
			}
		} catch (err) {
			this.logger.warn(`[tryReconnect] Aviso ao chamar /instance/reconnect:`, err.message);
			results.push({ action: "reconnect", status: "error", error: err.message });
		}

		const status = await this._checkInstanceStatusAndConnect(true, false);
		return { results, status, isConnected: this.isConnected };
	}

	async instanceAdvSettings(
		alwaysOnline = true,
		rejectCall = true,
		readMessages = false,
		ignoreGroups = false,
		ignoreStatus = true
	) {
		// Precisa pegar O ID da instancia, que só vem no /all
		const instanceToEdit = await this.getGoInstance(this.instanceName);
		this.logger.info(`[instanceAdvSettings] Instance Settings ${this.instanceName}`, {
			instanceToEdit,
			alwaysOnline,
			rejectCall,
			readMessages,
			ignoreGroups,
			ignoreStatus
		});

		if (instanceToEdit) {
			return await this.apiClient.put(`/instance/${instanceToEdit.id}/advanced-settings`, {
				alwaysOnline,
				rejectCall,
				readMessages,
				ignoreGroups,
				ignoreStatus
			});
		} else {
			throw new Error(
				JSON.stringify({
					erro: "não encontrei a instancia",
					name: this.instanceName
				})
			);
		}
	}

	async updateVersions() {
		// TODO: Implementar busca de versão na V3 se disponível
		this.version = "WhatsgoGO";
	}

	async convertToSquareWebPImage(base64ImageContent) {
		// Copiado do V2
		let inputPath = "";
		let isTempInputFile = false;
		const tempId = randomBytes(16).toString("hex");
		const tempDirectory = os.tmpdir();
		const tempInputPath = path.join(tempDirectory, `${tempId}_input.tmp`);
		const tempOutputPath = path.join(tempDirectory, `${tempId}_output.webp`);
		const fnStart = Date.now();

		try {
			if (!base64ImageContent || typeof base64ImageContent !== "string") {
				throw new Error("Invalid base64ImageContent: Must be a non-empty string.");
			}
			const base64Data = base64ImageContent.includes(",")
				? base64ImageContent.split(",")[1]
				: base64ImageContent;
			if (!base64Data)
				throw new Error("Invalid base64ImageContent: Empty data after stripping prefix.");

			const buffer = Buffer.from(base64Data, "base64");
			// this.logger.info(
			// 	`[convertToSquareWebPImage] Iniciando FFmpeg para imagem estática (${(buffer.length / 1024).toFixed(1)} KB)...`
			// );
			await writeFileAsync(tempInputPath, buffer);
			inputPath = tempInputPath;
			isTempInputFile = true;

			const targetSize = 512;
			const videoFilter = `scale=${targetSize}:${targetSize}:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=yuva420p,pad=${targetSize}:${targetSize}:(ow-iw)/2:(oh-ih)/2:color=black@0.0`;

			const ffmpegStart = Date.now();
			await new Promise((resolve, reject) => {
				ffmpeg(inputPath)
					.outputOptions([
						"-threads",
						"2",
						"-vf",
						videoFilter,
						"-c:v",
						"libwebp",
						"-lossless",
						"0",
						"-q:v",
						"80",
						"-compression_level",
						"4"
					])
					.toFormat("webp")
					.on("end", () => resolve())
					.on("error", (err) => reject(err))
					.save(tempOutputPath);
			});
			// this.logger.info(
			// 	`[convertToSquareWebPImage] ✓ FFmpeg concluído em ${Date.now() - ffmpegStart}ms (total: ${Date.now() - fnStart}ms)`
			// );

			const webpBuffer = await readFileAsync(tempOutputPath);
			return webpBuffer.toString("base64");
		} catch (error) {
			this.logger.error("[toSquareWebPImage] Error:", error.message);
			throw error;
		} finally {
			if (isTempInputFile && fs.existsSync(tempInputPath))
				await unlinkAsync(tempInputPath).catch(() => {});
			if (fs.existsSync(tempOutputPath)) await unlinkAsync(tempOutputPath).catch(() => {});
		}
	}

	async convertToSquarePNGImage(base64ImageContent) {
		const tempId = randomBytes(16).toString("hex");

		try {
			if (!base64ImageContent || typeof base64ImageContent !== "string") {
				throw new Error("Invalid base64ImageContent: Must be a non-empty string.");
			}

			const base64Data = base64ImageContent.includes(",")
				? base64ImageContent.split(",")[1]
				: base64ImageContent;

			if (!base64Data) {
				throw new Error("Invalid base64ImageContent: Empty data after stripping prefix.");
			}

			const imageBuffer = Buffer.from(base64Data, "base64");
			const targetSize = 800; // Target dimension for the square output

			const resizedImageBuffer = await sharp(imageBuffer)
				.resize({
					width: targetSize,
					height: targetSize,
					fit: sharp.fit.inside,
					withoutEnlargement: false, // Allow upscaling
					kernel: sharp.kernel.lanczos3
				})
				.toBuffer(); // Get the resized image as a buffer

			const finalImageBuffer = await sharp({
				create: {
					width: targetSize,
					height: targetSize,
					channels: 4, // 4 channels for RGBA (to support transparency)
					background: { r: 0, g: 0, b: 0, alpha: 0 } // Transparent background
				}
			})
				.composite([
					{
						input: resizedImageBuffer, // The buffer of the resized image
						gravity: sharp.gravity.center // Center the image on the new canvas
					}
				])
				.png({
					// PNG specific options for compression:
					compressionLevel: 6, // zlib compression level (0-9), default is 6. Higher is smaller but slower.
					adaptiveFiltering: true // Use adaptive row filtering for potentially smaller file size.
				})
				.toBuffer();

			const base64Png = finalImageBuffer.toString("base64");

			return base64Png;
		} catch (error) {
			this.logger.error(
				`[convertToSquarePNGImage] [${tempId}] Error during Sharp processing: ${error.message}`,
				error.stack
			);
			throw error;
		}
	}

	async convertAnimatedWebpToGif(base64Webp, keepFile = false) {
		const tempId = randomBytes(8).toString("hex");
		const tempDir = os.tmpdir();
		const inputPath = path.join(tempDir, `${tempId}.webp`);
		const outputFileName = `${tempId}.gif`;

		// Output location: public/gifs
		const outputDir = path.join(__dirname, "..", "public", "gifs");
		if (!fs.existsSync(outputDir)) {
			fs.mkdirSync(outputDir, { recursive: true });
		}
		const outputPath = path.join(outputDir, outputFileName);

		// Decode and save base64 WebP to temp file
		const buffer = Buffer.from(base64Webp.split(",").pop(), "base64");
		await writeFileAsync(inputPath, buffer);

		try {
			// imagemagick.convert takes an array of args (like CLI)
			await convertAsync([
				inputPath,
				"-coalesce",
				"-background",
				"none",
				"-alpha",
				"on",
				"-dispose",
				"previous",
				outputPath
			]);

			// Clean up input
			await unlinkAsync(inputPath).catch(() => {});

			// Return public file URL
			const fileUrl = `${process.env.BOT_DOMAIN_LOCAL ?? process.env.BOT_DOMAIN}/gifs/${outputFileName}`;

			// Optionally delete GIF after 60s
			if (!keepFile) {
				setTimeout(() => {
					fs.unlink(outputPath, () => {});
				}, 60000);
			}

			return fileUrl;
		} catch (err) {
			await unlinkAsync(inputPath).catch(() => {});
			console.error(`[convertAnimatedWebpToGif] ImageMagick error: ${err.message}`);
			throw err;
		}
	}

	async convertToSquareAnimatedGif(inputContent, keepFile = false) {
		this.logger.info("[convertToSquareAnimatedGif] ", inputContent.substring(0, 30));
		let inputPath = inputContent;
		let isTempInputFile = false;
		const tempId = randomBytes(16).toString("hex");

		const tempInputDirectory = os.tmpdir();
		const tempInputPath = path.join(tempInputDirectory, `${tempId}_input.tmp`);

		// Define the output directory and ensure it exists
		const outputDir = path.join(__dirname, "..", "public", "gifs");
		if (!fs.existsSync(outputDir)) {
			fs.mkdirSync(outputDir, { recursive: true });
		}
		const outputFileName = `${tempId}.gif`;
		const outputPath = path.join(outputDir, outputFileName);

		try {
			if (
				inputContent &&
				!inputContent.startsWith("http://") &&
				!inputContent.startsWith("https://")
			) {
				this.logger.info(
					"[toSquareAnimatedGif] Input is base64. Decoding and saving to temporary file..."
				);
				const base64Data = inputContent.includes(",") ? inputContent.split(",")[1] : inputContent;
				const buffer = Buffer.from(base64Data, "base64");
				await writeFileAsync(tempInputPath, buffer);
				inputPath = tempInputPath;
				isTempInputFile = true;
				this.logger.info(
					"[toSquareAnimatedGif] Base64 input saved to temporary file:",
					tempInputPath
				);
			} else if (
				inputContent &&
				(inputContent.startsWith("http://") || inputContent.startsWith("https://"))
			) {
				this.logger.info("[toSquareAnimatedGif] Input is a URL:", inputPath);
				// ffmpeg can handle URLs directly
			} else {
				throw new Error("Invalid inputContent provided. Must be a URL or base64 string.");
			}

			this.logger.info(
				"[toSquareAnimatedGif] Starting square animated GIF conversion for:",
				inputPath
			);

			const targetSize = 512;
			const fps = 15; // WhatsApp tends to prefer 10-20 FPS for GIFs. 15 is a good compromise.

			const videoFilter =
				`fps=${fps},` +
				`scale=${targetSize}:${targetSize}:force_original_aspect_ratio=decrease:flags=fast_bilinear,` +
				`pad=${targetSize}:${targetSize}:(ow-iw)/2:(oh-ih)/2:color=black@0.0,` +
				`split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=250:reserve_transparent=on[p];[s1][p]paletteuse=dither=bayer:alpha_threshold=128`;

			await new Promise((resolve, reject) => {
				ffmpeg(inputPath)
					.outputOptions(["-threads", "2", "-vf", videoFilter, "-loop", "0"])
					.toFormat("gif")
					.on("end", () => {
						this.logger.info("[toSquareAnimatedGif] Square animated GIF conversion finished.");
						resolve();
					})
					.on("error", (err) => {
						let ffmpegCommandDetails = "";
						if (err.ffmpegCommand) {
							ffmpegCommandDetails = `FFmpeg command: ${err.ffmpegCommand}`;
						} else if (err.spawnargs) {
							ffmpegCommandDetails = `FFmpeg arguments: ${err.spawnargs.join(" ")}`;
						}
						this.logger.error(
							`[toSquareAnimatedGif] Error during GIF conversion: ${err.message}. ${ffmpegCommandDetails}`,
							err.stack
						);
						reject(err);
					})
					.save(outputPath); // Save to the new permanent path
			});

			this.logger.info("[toSquareAnimatedGif] Square animated GIF saved to:", outputPath);

			// Schedule file deletion
			if (!keepFile) {
				setTimeout(() => {
					fs.unlink(outputPath, (err) => {
						if (err) {
							this.logger.error(`[toSquareAnimatedGif] Error deleting file ${outputPath}:`, err);
						} else {
							this.logger.info(`[toSquareAnimatedGif] Deleted file: ${outputPath}`);
						}
					});
				}, 60000);
			}

			// Check file size - WhatsApp has limits for GIFs (often around 1MB, but can vary)
			const stats = fs.statSync(outputPath);
			const fileSizeInMB = stats.size / (1024 * 1024);
			this.logger.info(`[toSquareAnimatedGif] Output GIF file size: ${fileSizeInMB.toFixed(2)} MB`);
			if (fileSizeInMB > 1.5) {
				// Example threshold, adjust as needed
				this.logger.warn(
					`[toSquareAnimatedGif] WARNING: Output GIF size is ${fileSizeInMB.toFixed(2)} MB, which might be too large for WhatsApp.`
				);
			}

			const fileUrl = `${process.env.BOT_DOMAIN_LOCAL ?? process.env.BOT_DOMAIN}/gifs/${outputFileName}`;
			this.logger.info("[toSquareAnimatedGif] Returning URL:", fileUrl);
			return fileUrl;
		} catch (error) {
			this.logger.error(
				"[toSquareAnimatedGif] Error in convertToSquareAnimatedGif function:",
				error.message,
				error.stack
			);
			throw error;
		} finally {
			if (isTempInputFile && fs.existsSync(tempInputPath)) {
				try {
					await unlinkAsync(tempInputPath);
					this.logger.info("[toSquareAnimatedGif] Temporary input file deleted:", tempInputPath);
				} catch (e) {
					this.logger.error(
						"[toSquareAnimatedGif] Error deleting temporary input file:",
						tempInputPath,
						e.message
					);
				}
			}
		}
	}

	async convertToAnimatedWebP(inputContent) {
		let inputPath = inputContent;
		let isTempInputFile = false;
		const tempId = randomBytes(16).toString("hex");

		const tempDirectory = os.tmpdir();
		const tempInputPath = path.join(tempDirectory, `${tempId}_input.tmp`);
		const tempOutputPath = path.join(tempDirectory, `${tempId}_output.webp`);
		const fnStart = Date.now();

		try {
			if (
				inputContent &&
				!inputContent.startsWith("http://") &&
				!inputContent.startsWith("https://")
			) {
				this.logger.info(
					"[toAnimatedWebP] Input is base64. Decoding and saving to temporary file..."
				);
				const base64Data = inputContent.includes(",") ? inputContent.split(",")[1] : inputContent;
				const buffer = Buffer.from(base64Data, "base64");
				await writeFileAsync(tempInputPath, buffer);
				inputPath = tempInputPath;
				isTempInputFile = true;
				this.logger.info("[toAnimatedWebP] Base64 input saved to temporary file:", tempInputPath);
			} else if (
				inputContent &&
				(inputContent.startsWith("http://") || inputContent.startsWith("https://"))
			) {
				this.logger.info("[toAnimatedWebP] Input is a URL:", inputPath);
			} else {
				throw new Error("Invalid inputContent provided. Must be a URL or base64 string.");
			}

			this.logger.info("[toAnimatedWebP] Starting square animated WebP conversion for:", inputPath);

			// Define as dimensões e perfis sequenciais de fallback para WhatsApp
			const targetSize = 512;
			const profiles = [
				{ duration: 15, fps: 8, qv: 28, desc: "15s @ 8fps (q:28)" },
				{ duration: 15, fps: 8, qv: 18, desc: "15s @ 8fps menor q:v (q:18)" },
				{ duration: 10, fps: 8, qv: 22, desc: "10s @ 8fps (q:22)" },
				{ duration: 5, fps: 8, qv: 25, desc: "5s @ 8fps (q:25)" },
				{ duration: 3.5, fps: 8, qv: 20, desc: "3.5s @ 8fps (q:20)" }
			];

			let finalOutputCreated = false;
			for (let i = 0; i < profiles.length; i++) {
				const p = profiles[i];
				const videoFilter = `fps=${p.fps},scale=${targetSize}:${targetSize}:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=yuva420p,pad=${targetSize}:${targetSize}:(ow-iw)/2:(oh-ih)/2:color=black@0.0`;

				const attemptStart = Date.now();
				await new Promise((resolve, reject) => {
					ffmpeg(inputPath)
						.outputOptions([
							"-threads",
							"2",
							"-vf",
							videoFilter,
							"-t",
							String(p.duration),
							"-loop",
							"0",
							"-c:v",
							"libwebp",
							"-lossless",
							"0",
							"-q:v",
							String(p.qv),
							"-compression_level",
							"4",
							"-preset",
							"default",
							"-an"
						])
						.toFormat("webp")
						.on("end", () => {
							finalOutputCreated = true;
							resolve();
						})
						.on("error", (err) => {
							let ffmpegCommand = "";
							if (err.ffmpegCommand) {
								ffmpegCommand = `FFmpeg command: ${err.ffmpegCommand}`;
							}
							this.logger.error(
								`[toAnimatedWebP] Error during square WebP conversion (${p.desc}): ${err.message}. ${ffmpegCommand}`
							);
							reject(err);
						})
						.save(tempOutputPath);
				});

				// CORREÇÃO: verificação de tamanho DENTRO do loop (antes estava fora)
				if (!finalOutputCreated) {
					throw new Error("Falha ao gerar arquivo WebP animado em todas as tentativas de fallback");
				}

				const stats = await statAsync(tempOutputPath).catch(() => null);
				if (stats) {
					// const sizeKb = (stats.size / 1024).toFixed(1);
					// const attemptMs = Date.now() - attemptStart;
					// this.logger.info(
					// 	`[toAnimatedWebP] Tentativa ${i + 1}/${profiles.length} [${p.desc}]: ${sizeKb} KB em ${attemptMs}ms`
					// );
					if (stats.size <= 490 * 1024) {
						// this.logger.info(
						// 	`[toAnimatedWebP] ✓ Perfil '${p.desc}' aprovado (${sizeKb} KB <= 490 KB). Total: ${Date.now() - fnStart}ms`
						// );
						break;
					}
					this.logger.warn(
						`[toAnimatedWebP] Perfil '${p.desc}' excedeu limite (${(stats.size / 1024).toFixed(1)} KB > 490 KB). Tentando próximo fallback...`
					);
				}
			}

			this.logger.info(
				"[toAnimatedWebP] Square animated WebP saved to temporary file:",
				tempOutputPath
			);

			const webpBuffer = await readFileAsync(tempOutputPath);
			const base64WebP = webpBuffer.toString("base64");
			// this.logger.info(
			// 	`[toAnimatedWebP] ✓ Conversão concluída (${(webpBuffer.length / 1024).toFixed(1)} KB). Total: ${Date.now() - fnStart}ms`
			// );

			return base64WebP;
		} catch (error) {
			this.logger.error(
				"[toAnimatedWebP] Error in convertToAnimatedWebP function:",
				error.message,
				error.stack
			);
			throw error;
		} finally {
			if (isTempInputFile && fs.existsSync(tempInputPath)) {
				try {
					await unlinkAsync(tempInputPath);
					this.logger.info("[toAnimatedWebP] Temporary input file deleted:", tempInputPath);
				} catch (e) {
					this.logger.error(
						"[toAnimatedWebP] Error deleting temporary input file:",
						tempInputPath,
						e.message
					);
				}
			}
			if (fs.existsSync(tempOutputPath)) {
				try {
					await unlinkAsync(tempOutputPath);
					this.logger.info("[toAnimatedWebP] Temporary output file deleted:", tempOutputPath);
				} catch (e) {
					this.logger.error(
						"[toAnimatedWebP] Error deleting temporary output file:",
						tempOutputPath,
						e.message
					);
				}
			}
		}
	}

	async toGif(inputContent) {
		let inputPath = inputContent;
		let isTempFile = false;
		const tempDirectory = os.tmpdir();
		const tempId = randomBytes(16).toString("hex"); // Generate a unique ID for temp files
		const tempInputPath = path.join(tempDirectory, `${tempId}_input.mp4`);
		const tempOutputPath = path.join(tempDirectory, `${tempId}_output.gif`);

		try {
			// Check if inputContent is base64 or URL
			if (!inputContent.startsWith("http://") && !inputContent.startsWith("https://")) {
				// Assume it's base64, decode and write to a temporary file
				const base64Data = inputContent.includes(",") ? inputContent.split(",")[1] : inputContent;
				const buffer = Buffer.from(base64Data, "base64");
				await writeFileAsync(tempInputPath, buffer);
				inputPath = tempInputPath;
				isTempFile = true;
				this.logger.info("[toGif] Input is base64, saved to temporary file:", tempInputPath);
			} else {
				this.logger.info("[toGif] Input is a URL:", inputPath);
			}

			this.logger.info("[toGif] Starting GIF conversion for:", inputPath);

			await new Promise((resolve, reject) => {
				ffmpeg(inputPath)
					.outputOptions([
						"-threads",
						"2",
						"-vf",
						"fps=20,scale=512:-1:flags=fast_bilinear", // Example: 10 fps, 320px width, maintain aspect ratio
						"-loop",
						"0" // 0 for infinite loop, -1 for no loop, N for N loops
					])
					.toFormat("gif")
					.on("end", () => {
						this.logger.info("[toGif] GIF conversion finished.");
						resolve();
					})
					.on("error", (err) => {
						this.logger.error("[toGif] Error during GIF conversion:", err.message);
						reject(err);
					})
					.save(tempOutputPath);
			});

			this.logger.info("[toGif] GIF saved to temporary file:", tempOutputPath);

			// Read the generated GIF and convert to base64
			const gifBuffer = await readFileAsync(tempOutputPath);
			const base64Gif = gifBuffer.toString("base64");
			this.logger.info("[toGif] GIF converted to base64.");

			return base64Gif; // 'data:image/gif;base64,' não inclui
		} catch (error) {
			this.logger.error("[toGif] Error in toGif function:", error);
			throw error; // Re-throw the error to be caught by the caller
		} finally {
			// Clean up temporary files
			if (isTempFile && fs.existsSync(tempInputPath)) {
				try {
					await unlinkAsync(tempInputPath);
					this.logger.info("[toGif] Temporary input file deleted:", tempInputPath);
				} catch (e) {
					this.logger.error(
						"[toGif] Error deleting temporary input file:",
						tempInputPath,
						e.message
					);
				}
			}
			if (fs.existsSync(tempOutputPath)) {
				try {
					await unlinkAsync(tempOutputPath);
					this.logger.info("[toGif] Temporary output file deleted:", tempOutputPath);
				} catch (e) {
					this.logger.error(
						"[toGif] Error deleting temporary output file:",
						tempOutputPath,
						e.message
					);
				}
			}
		}
	}

	/**
	 * Converte um arquivo ou buffer GIF para MP4 compatível com WhatsApp (H.264 / yuv420p / +faststart)
	 * @param {string|Buffer} input - Buffer, base64 ou URL/caminho local do arquivo GIF
	 * @returns {Promise<Buffer>} - Buffer do arquivo MP4 resultante
	 */
	async convertGifToMp4(input) {
		const tempId = randomBytes(16).toString("hex");
		const tempDir = os.tmpdir();
		let tempInputPath = path.join(tempDir, `${tempId}_input.gif`);
		const tempOutputPath = path.join(tempDir, `${tempId}_output.mp4`);

		let isTempFile = false;
		let inputPath = input;

		const isWebpBuffer = (buf) =>
			Buffer.isBuffer(buf) &&
			buf.length >= 12 &&
			buf.subarray(0, 4).toString("ascii") === "RIFF" &&
			buf.subarray(8, 12).toString("ascii") === "WEBP";

		try {
			if (Buffer.isBuffer(input)) {
				if (isWebpBuffer(input)) {
					tempInputPath = path.join(tempDir, `${tempId}_input.webp`);
				}
				await writeFileAsync(tempInputPath, input);
				inputPath = tempInputPath;
				isTempFile = true;
			} else if (typeof input === "string") {
				if (input.startsWith("http://") || input.startsWith("https://")) {
					inputPath = input;
				} else if (fs.existsSync(input)) {
					inputPath = input;
				} else {
					const base64Data = input.includes(",") ? input.split(",")[1] : input;
					const buffer = Buffer.from(base64Data, "base64");
					if (isWebpBuffer(buffer)) {
						tempInputPath = path.join(tempDir, `${tempId}_input.webp`);
					}
					await writeFileAsync(tempInputPath, buffer);
					inputPath = tempInputPath;
					isTempFile = true;
				}
			}

			await new Promise((resolve, reject) => {
				ffmpeg(inputPath)
					.output(tempOutputPath)
					.noAudio()
					.videoCodec("libx264")
					.outputOptions([
						"-threads",
						"2",
						"-pix_fmt yuv420p",
						"-movflags +faststart",
						"-preset fast",
						"-crf 23",
						"-vf",
						"scale=max(2\\,trunc(iw/2)*2):max(2\\,trunc(ih/2)*2)"
					])
					.on("end", resolve)
					.on("error", (err) => {
						this.logger.error(`[convertGifToMp4] Erro ffmpeg: ${err.message}`);
						reject(err);
					})
					.run();
			});

			const mp4Buffer = await readFileAsync(tempOutputPath);
			return mp4Buffer;
		} catch (error) {
			this.logger.error(`[convertGifToMp4] Erro na conversão de GIF para MP4: ${error.message}`);
			throw error;
		} finally {
			if (isTempFile && fs.existsSync(tempInputPath)) {
				unlinkAsync(tempInputPath).catch(() => {});
			}
			if (fs.existsSync(tempOutputPath)) {
				unlinkAsync(tempOutputPath).catch(() => {});
			}
		}
	}

	async getFileSizeByURL(url) {
		try {
			const headResponse = await axios.head(url, {
				headers: {
					"User-Agent":
						this.userAgent ||
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0"
				}
			});
			const contentLength = headResponse.headers["content-length"];
			return contentLength ? parseInt(contentLength, 10) : 0;
		} catch (error) {
			this.logger.warn(`[getFileSizeByURL] Could not get file size for ${url}: ${error.message}`);
			return 0;
		}
	}

	async _materializeBase64Media(base64Str, mimetype = "application/octet-stream") {
		const rawStr = String(base64Str || "");
		const dataUrlMatch = /^data:([^;]+);base64,/i.exec(rawStr);
		const base64Data = rawStr.replace(/^data:.*?;base64,/, "");
		const cleanMime = ((mimetype || dataUrlMatch?.[1] || "application/octet-stream") + "").split(
			";"
		)[0];
		const extension = mime.extension(cleanMime) ?? "bin";
		const tempId = randomBytes(8).toString("hex");
		const fileName = `${tempId}.${extension}`;
		const dlFolder = process.env.DL_FOLDER || path.join(__dirname, "..", "downloads");
		const outputDir = path.join(dlFolder, "attachments");
		if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
		const filePath = path.join(outputDir, fileName);

		if (extension === "bin") {
			this.logger.debug(`[_materializeBase64Media] Arquivo bin? Mimetype ${cleanMime}`);
		}
		await writeFileAsync(filePath, base64Data, "base64");

		setTimeout(
			(fp) => {
				if (fs.existsSync(fp)) fs.unlinkSync(fp);
			},
			10 * 60 * 1000,
			filePath
		);

		let fileUrl = null;
		try {
			const s3Key = `attachments/${fileName}`;
			await storageService.upload(Buffer.from(base64Data, "base64"), s3Key, {
				bucket: storageService.bucketDownloads,
				mimetype: cleanMime
			});
			fileUrl = await storageService.getPresignedUrl(s3Key, {
				bucket: storageService.bucketDownloads
			});
		} catch (s3Err) {
			this.logger.warn(`[_materializeBase64Media] Falha ao subir anexo para S3: ${s3Err.message}`);
			fileUrl = `${process.env.BOT_DOMAIN_LOCAL ?? process.env.BOT_DOMAIN}/attachments/${fileName}`;
		}

		return {
			url: fileUrl,
			mimetype: cleanMime,
			filename: fileName,
			filePath,
			base64: base64Data,
			data: base64Data
		};
	}

	/**
	 * Limites do cache de view-once em RAM (bytes totais, TTL e tamanho máximo por item).
	 * @private
	 */
	_viewOnceCacheLimits() {
		return {
			maxEntries: this.viewOnceCacheMaxEntries ?? VIEW_ONCE_CACHE_MAX_ENTRIES,
			maxBytes: this.viewOnceCacheMaxBytes ?? VIEW_ONCE_CACHE_MAX_BYTES,
			maxItemBytes: this.viewOnceCacheMaxItemBytes ?? VIEW_ONCE_CACHE_MAX_ITEM_BYTES,
			ttlMs: this.viewOnceCacheTtlMs ?? VIEW_ONCE_CACHE_TTL_MS
		};
	}

	/**
	 * Remove do cache de view-once os itens expirados e devolve o total de bytes restante.
	 * @private
	 */
	_pruneViewOnceCache(now = Date.now()) {
		if (!this.viewOnceMediaCache) return 0;
		const { ttlMs } = this._viewOnceCacheLimits();
		let total = 0;
		for (const [key, entry] of this.viewOnceMediaCache) {
			if (!entry || now - (entry.ts || 0) > ttlMs) {
				this.viewOnceMediaCache.delete(key);
				continue;
			}
			total += entry.bytes || 0;
		}
		return total;
	}

	_cacheViewOnceMedia(messageId, viewOnceMedia) {
		if (!this.viewOnceCaptureEnabled) return false;
		if (!messageId || !viewOnceMedia?.base64 || !this.viewOnceMediaCache) return false;
		const cleanId = this.getActualMsgId ? this.getActualMsgId(messageId) : String(messageId);
		const { maxEntries, maxBytes, maxItemBytes } = this._viewOnceCacheLimits();
		const base64 = String(viewOnceMedia.base64);
		const bytes = Math.floor((base64.replace(/^data:.*?;base64,/, "").length * 3) / 4);
		if (bytes > maxItemBytes || bytes > maxBytes) {
			this.logger.debug(
				`[${this.id}] [VIEW-ONCE] Mídia ${cleanId} (${bytes} bytes) acima do limite do cache; ignorando.`
			);
			return false;
		}

		this.viewOnceMediaCache.delete(cleanId);
		let total = this._pruneViewOnceCache();
		// Evicção LRU por quantidade e por bytes totais
		while (
			this.viewOnceMediaCache.size > 0 &&
			(this.viewOnceMediaCache.size >= maxEntries || total + bytes > maxBytes)
		) {
			const oldestKey = this.viewOnceMediaCache.keys().next().value;
			total -= this.viewOnceMediaCache.get(oldestKey)?.bytes || 0;
			this.viewOnceMediaCache.delete(oldestKey);
		}

		this.viewOnceMediaCache.set(cleanId, {
			base64,
			mimetype: viewOnceMedia.mimetype || "application/octet-stream",
			filename: viewOnceMedia.filename || null,
			bytes,
			ts: Date.now()
		});
		return true;
	}

	/**
	 * Lê a mídia view-once em cache (respeitando o TTL). Sempre null com a captura desligada.
	 * @private
	 */
	_getCachedViewOnceMedia(messageId) {
		if (!this.viewOnceCaptureEnabled || !messageId || !this.viewOnceMediaCache) return null;
		const cleanId = this.getActualMsgId ? this.getActualMsgId(messageId) : String(messageId);
		const entry = this.viewOnceMediaCache.get(cleanId);
		if (!entry) return null;
		const { ttlMs } = this._viewOnceCacheLimits();
		if (Date.now() - (entry.ts || 0) > ttlMs) {
			this.viewOnceMediaCache.delete(cleanId);
			return null;
		}
		return entry;
	}

	/**
	 * Indica se dois conjuntos de IDs (PN/LID, com ou sem sufixo) são da mesma pessoa.
	 * @private
	 */
	_isSameViewOnceUser(idsA, idsB) {
		const expand = (ids) => {
			const set = new Set();
			for (const id of ids || []) {
				const digits = PhoneUtils.cleanPhone(id);
				if (!digits) continue;
				set.add(digits);
				const mapped =
					this.lidToPnCache?.get?.(digits) || this.lidToPnCache?.get?.(`${digits}@lid`);
				const mappedDigits = mapped ? PhoneUtils.cleanPhone(mapped) : "";
				if (mappedDigits) set.add(mappedDigits);
			}
			return Array.from(set);
		};
		const a = expand(idsA);
		const b = expand(idsB);
		return a.some((x) => b.some((y) => x === y || PhoneUtils.isSamePhone(x, y)));
	}

	/**
	 * Com a captura de view-once desligada, mídia de visualização única só pode ser baixada a
	 * pedido do próprio autor (ex.: !s na legenda da própria mídia). Pedidos de terceiros
	 * (citando ou reagindo à mídia de outra pessoa) são recusados.
	 * @private
	 */
	_isViewOnceDownloadAllowed(isViewOnce, requesterIds, authorIds, messageId) {
		if (!isViewOnce || this.viewOnceCaptureEnabled) return true;
		const requesters = (requesterIds || []).filter(Boolean);
		if (requesters.length === 0) return true;
		if (this._isSameViewOnceUser(requesters, authorIds)) return true;
		this.logger.info(
			`[${this.id}] [VIEW-ONCE] Download de mídia de visualização única ${messageId || ""} recusado: quem pediu não é o autor.`
		);
		return false;
	}

	/**
	 * Faz o downloadMedia de uma mensagem citada carregar quem pediu (para a regra de view-once).
	 * @private
	 */
	_bindViewOnceRequester(quotedMsg, requesterIds) {
		if (!quotedMsg || typeof quotedMsg.downloadMedia !== "function") return quotedMsg;
		if (this.viewOnceCaptureEnabled) return quotedMsg;
		if (!(quotedMsg.isViewOnce || quotedMsg.origin?.isViewOnce)) return quotedMsg;
		const originalDownload = quotedMsg.downloadMedia;
		quotedMsg.downloadMedia = (downloadOptions = {}) =>
			originalDownload({
				...(downloadOptions || {}),
				requesterIds: downloadOptions?.requesterIds || requesterIds
			});
		return quotedMsg;
	}

	_extractStickerAudioMessage(stickerMessage) {
		return stickerMessage?.Audio?.AudioMessage || stickerMessage?.audioMessage || null;
	}

	_sanitizeMessageForDownload(messageContent) {
		if (!messageContent || typeof messageContent !== "object") return messageContent;
		const sanitized = { ...messageContent };
		for (const key of [
			"imageMessage",
			"videoMessage",
			"audioMessage",
			"stickerMessage",
			"documentMessage"
		]) {
			if (sanitized[key] && typeof sanitized[key] === "object") {
				const clone = { ...sanitized[key] };
				delete clone.contextInfo;
				if (key === "stickerMessage") {
					delete clone.Audio;
					delete clone.audioMessage;
				}
				sanitized[key] = clone;
			}
		}
		return sanitized;
	}

	async _downloadMediaFromWhatsgo(messageContent, messageId = null, { isViewOnce = false } = {}) {
		try {
			const cleanId = messageId && this.getActualMsgId ? this.getActualMsgId(messageId) : messageId;
			const cached = this._getCachedViewOnceMedia(cleanId);
			if (cached?.base64) {
				return await this._materializeBase64Media(cached.base64, cached.mimetype);
			}

			const { unwrapped } = this._unwrapGoMessageContent(messageContent || {});
			const payloadMsg = this._sanitizeMessageForDownload(unwrapped || messageContent);
			// Sem a captura de view-once, não pede ao whatsgo a cópia guardada por messageId
			const sendMessageId = cleanId && (!isViewOnce || this.viewOnceCaptureEnabled);
			const response = await this.apiClient.post("/message/downloadmedia", {
				message: payloadMsg,
				...(sendMessageId ? { messageId: cleanId } : {})
			});
			if (response?.data?.base64) {
				const mimetype = [
					payloadMsg,
					payloadMsg?.imageMessage,
					payloadMsg?.videoMessage,
					payloadMsg?.audioMessage,
					payloadMsg?.stickerMessage,
					payloadMsg?.documentMessage
				]
					.find((msg) => msg?.mimetype)
					?.mimetype?.split(";")[0];

				return await this._materializeBase64Media(response.data.base64, mimetype);
			}
		} catch (error) {
			const errMsg = error?.response?.data?.error || error?.message || "";
			if (String(errMsg).includes("no url present")) {
				this.logger.warn(
					`[${this.id}] Media URL missing and not in view-once cache (${messageId || "no-id"}): ${errMsg}`
				);
			} else {
				this.logger.error(`[${this.id}] Error downloading media from Whatsgo:`, error);
			}
		}
		return null;
	}

	async _storeMediaFile(source, extension, mimetype = null) {
		const dlFolder = process.env.DL_FOLDER || path.join(__dirname, "..", "downloads");
		const outputDir = path.join(dlFolder, "attachments");
		if (!fs.existsSync(outputDir)) {
			fs.mkdirSync(outputDir, { recursive: true });
		}

		const tempId = randomBytes(8).toString("hex");
		const outputFileName = `${tempId}${extension}`;
		const outputFilePath = path.join(outputDir, outputFileName);

		let buffer = null;
		if (Buffer.isBuffer(source)) {
			buffer = source;
			fs.writeFileSync(outputFilePath, source);
		} else if (typeof source === "string" && fs.existsSync(source)) {
			fs.copyFileSync(source, outputFilePath);
			try {
				buffer = fs.readFileSync(outputFilePath);
			} catch {}
		} else {
			throw new Error("Invalid source for _storeMediaFile");
		}

		setTimeout(
			(ofp) => {
				if (fs.existsSync(ofp)) fs.unlinkSync(ofp);
			},
			10 * 60 * 1000,
			outputFilePath
		);

		try {
			const s3Key = `attachments/${outputFileName}`;
			const detectedMime = mimetype || mime.lookup(outputFileName) || "application/octet-stream";
			if (buffer) {
				await storageService.upload(buffer, s3Key, {
					bucket: storageService.bucketDownloads,
					mimetype: detectedMime
				});
			} else {
				await storageService.upload(fs.createReadStream(outputFilePath), s3Key, {
					bucket: storageService.bucketDownloads,
					mimetype: detectedMime
				});
			}
			const presignedUrl = await storageService.getPresignedUrl(s3Key, {
				bucket: storageService.bucketDownloads
			});
			if (presignedUrl) return presignedUrl;
		} catch (s3Err) {
			this.logger.warn(`[_storeMediaFile] Falha ao subir para S3: ${s3Err.message}`);
		}

		return `${process.env.BOT_DOMAIN_LOCAL ?? process.env.BOT_DOMAIN}/attachments/${outputFileName}`;
	}

	async createMediaFromBase64(base64Data, mimetype, filename) {
		try {
			const extension = mime.extension(mimetype) ?? "bin";
			const cleanBase64 =
				typeof base64Data === "string" ? base64Data.replace(/^data:[^;]+;base64,/, "") : base64Data;
			const buffer = Buffer.from(cleanBase64, "base64");
			const size = buffer.length;
			const url = await this._storeMediaFile(buffer, `.${extension}`, mimetype);

			// Fixes
			if (mimetype === "application/mp4") {
				mimetype = "video/mp4";
			}

			const media = {
				mimetype,
				data: cleanBase64,
				filename: filename ?? `file.${extension}`,
				source: "base64",
				url,
				isMessageMedia: true,
				size
			};
			//this.logger.info(`[createMediaFromBase64] `, media );
			return media;
		} catch (error) {
			this.logger.error(`Error in createMediaFromBase64:`, error);
			throw error;
		}
	}

	async createMedia(filePath, customMime = false) {
		try {
			if (!fs.existsSync(filePath)) {
				throw new Error(`File not found: ${filePath}`);
			}

			const stats = fs.statSync(filePath);
			const size = stats.size;
			const extension = path.extname(filePath);
			const resolvedMime =
				typeof customMime === "string"
					? customMime
					: mime.lookup(filePath) || "application/octet-stream";
			const fileUrl = await this._storeMediaFile(filePath, extension, resolvedMime);

			let data = null;
			const sizeLimit = 200 * 1024 * 1024; // 200MB
			if (size < sizeLimit) {
				try {
					data = fs.readFileSync(filePath, { encoding: "base64" });
				} catch (readErr) {
					this.logger.warn(`[createMedia] Falha ao ler base64 de ${filePath}: ${readErr.message}`);
				}
			} else {
				this.logger.info(
					`[createMedia] File size (${size} bytes) exceeds limit, not reading to base64.`
				);
			}

			const filename = path.basename(filePath);
			let mimetype = customMime
				? customMime
				: (mime.lookup(filePath) ?? "application/octet-stream");

			// Fixes
			if (mimetype === "application/mp4") {
				mimetype = "video/mp4";
			}

			const media = {
				mimetype,
				data,
				filename,
				source: "file",
				url: fileUrl,
				isMessageMedia: true,
				size
			};
			//this.logger.info(`[createMedia] `, media );
			return media;
		} catch (error) {
			console.error(`Error creating media from ${filePath}:`, error);
			throw error;
		}
	}

	async createMediaFromURL(url, options = { unsafeMime: true, customMime: false }) {
		try {
			const filename = path.basename(new URL(url).pathname) ?? "media_from_url";
			let mimetype =
				mime.lookup(url.split("?")[0]) ?? (options.unsafeMime ? "application/octet-stream" : null);
			const size = await this.getFileSizeByURL(url);

			if (!mimetype && options.unsafeMime) {
				try {
					const headResponse = await axios.head(url, {
						headers: {
							"User-Agent":
								this.userAgent ||
								"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0"
						}
					});
					this.logger.info("mimetype do header? ", headResponse);
					mimetype = options.customMime
						? options.customMime
						: (headResponse.headers["content-type"]?.split(";")[0] ?? "application/octet-stream");
				} catch (e) {
					/* ignore */
				}
			}

			// Fixes
			if (mimetype === "application/mp4") {
				mimetype = "video/mp4";
			}

			const media = { url, mimetype, filename, source: "url", isMessageMedia: true, size };

			//this.logger.info(`[createMediaFromURL] `, media);
			return media;
		} catch (error) {
			this.logger.error(`[${this.id}] Whatsgo: Error creating media from URL ${url}:`, error);
			throw error;
		}
	}

	async sendReturnMessages(returnMessages, group = null) {
		if (!Array.isArray(returnMessages)) {
			returnMessages = [returnMessages];
		}
		const validMessages = returnMessages.filter((msg) => msg && msg.isValid && msg.isValid());
		if (validMessages.length === 0) {
			this.logger.warn(`[${this.id}] Sem ReturnMessages válidas pra enviar.`);
			return [];
		}

		// Auto-translate logic
		if (group && group.autoTranslateTo) {
			const fields = [];
			for (const message of validMessages) {
				if (GameReceiptDelivery.meta(message.options)) continue;
				for (const key of ["content", "caption"]) {
					if (message[key] && typeof message[key] === "string") fields.push({ message, key });
				}
			}
			if (fields.length > 0) {
				try {
					const translated = await llmTranslateMany(
						fields.map(({ message, key }) => message[key]),
						group.autoTranslateTo,
						this.llmService
					);
					fields.forEach(({ message, key }, idx) => {
						message[key] = translated[idx];
					});
				} catch (e) {
					this.logger.error(`[sendReturnMessages] Translation error`, e);
				}
			}
		}

		const results = [];
		// Chats de PV que receberam mensagem neste lote: o vCard (se devido) vai só no final
		const pvVcardChats = new Map();
		for (const message of validMessages) {
			if (message.delay > 0) {
				await sleep(message.delay);
			}

			// Se for mensagem para grupo e o bot não participa dele, pula imediatamente
			if (
				message.chatId &&
				message.chatId.includes("@g.us") &&
				!this.isParticipating(message.chatId)
			) {
				this.logger.warn(
					`[${this.id}] Ignorando envio de ReturnMessage para ${message.chatId}: bot não participa deste grupo.`
				);
				results.push({
					error: new Error(`Bot ${this.id} não participa do grupo ${message.chatId}`),
					notInGroup: true,
					skipped: true,
					messageContent: message.content,
					getInfo: () => ({ delivery: [], played: [], read: [] })
				});
				continue;
			}

			const contentToSend = message.content;
			const options = { ...(message.options ?? {}) }; // Clone options
			const gameReceipt = GameReceiptDelivery.meta(options);
			if (gameReceipt && !GameReceiptDelivery.canSend(options, message.chatId)) {
				results.push({
					error: new Error("GAME_RECEIPT_SCOPE_INVALID"),
					gameReceiptState: "unknown"
				});
				continue;
			}
			if (message.poll) {
				options.poll = message.poll;
			}
			const isPvChat = Boolean(this.pvSafetyService?.isPvTarget(message.chatId));
			const wantsVcard = isPvChat && !options.skipVcard;
			if (isPvChat) {
				options.skipVcard = true;
			}

			try {
				let result;
				try {
					result = await this.sendMessage(message.chatId, contentToSend, options);
				} catch (firstSendErr) {
					if (gameReceipt || !isTransientSendError(firstSendErr)) throw firstSendErr;
					// Um retry curto antes de marcar como falha: evita estornar roll
					// (ou perder a resposta) por oscilação momentânea de rede.
					this.logger.warn(
						`[${this.id}] Falha transitória ao enviar para ${message.chatId} (${firstSendErr?.message || "erro"}). Tentando de novo em 2s.`
					);
					telemetry.setAttrs({ "ravena.whatsapp.send.retry": true });
					telemetry.addEvent?.("whatsapp send retry", {
						"ravena.whatsapp.send.retry_reason": String(firstSendErr?.message || "unknown").slice(
							0,
							120
						)
					});
					await sleep(2000);
					// skipDedup: a tentativa anterior já registrou o checksum (como
					// timed_out ou o removeu no catch), então o retry seria bloqueado
					// pelo DEDUP-FAILSAFE e viraria um sucesso falso.
					result = await this.sendMessage(message.chatId, contentToSend, {
						...options,
						skipDedup: true
					});
				}
				if (gameReceipt) {
					const providerRef = GameReceiptDelivery.acceptance(result, message.chatId);
					if (!providerRef) {
						results.push({
							error: new Error("GAME_RECEIPT_ACCEPTANCE_UNKNOWN"),
							gameReceiptState: "unknown"
						});
						continue;
					}
					results.push({
						...result,
						gameReceiptState: "accepted",
						receiptId: gameReceipt.receiptId,
						providerRef
					});
				} else results.push(result);
				if (wantsVcard) {
					pvVcardChats.set(message.chatId, options);
				}

				if (options.sendMediaAsSticker && options.quotedMessageId && result?.id) {
					const sentStickerId = result.id._serialized || result.id.id || result.id;
					this.logger.debug(
						`[sendReturnMessages] Registrando sticker enviado ${sentStickerId} para mensagem original ${options.quotedMessageId}`
					);
					this.eventHandler?.registerSentSticker?.(options.quotedMessageId, {
						chatId: message.chatId,
						id: sentStickerId
					});
				}

				// Registra sticker do Lovecell enviado para rastreamento de denúncias
				const lovecellStickerId =
					options.lovecellStickerId ||
					(typeof contentToSend?.filename === "string" &&
						contentToSend.filename.match(/^figs_lovecell_(\d+)\.webp$/)?.[1]);

				if (lovecellStickerId && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const StickerScraper = require("./functions/StickerScraper");
						StickerScraper.recordSentStickerMessage(
							sentMsgId,
							lovecellStickerId,
							message.chatId,
							this.id
						);
					} catch (regErr) {
						this.logger.warn(
							`[sendReturnMessages] Erro ao registrar Lovecell sent sticker #${lovecellStickerId}: ${regErr.message}`
						);
					}
				}

				if ((options.waifuCharacterId || options.waifuRolls) && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const WaifuCommands = require("./functions/WaifuCommands");
						if (typeof WaifuCommands.recordRollMessage === "function") {
							WaifuCommands.recordRollMessage(
								sentMsgId,
								options.waifuRolls || options.waifuCharacterId,
								message.chatId,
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

				if (options.waifuCharSearch && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const WaifuCommands = require("./functions/WaifuCommands");
						if (typeof WaifuCommands.recordCharSearchMessage === "function") {
							WaifuCommands.recordCharSearchMessage(sentMsgId, options.waifuCharSearch);
						}
					} catch (regErr) {
						this.logger.warn(
							`[sendReturnMessages] Erro ao registrar waifu char search message: ${regErr.message}`
						);
					}
				}

				if (options.boletoData && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const ZueiraCommands = require("./functions/ZueiraCommands");
						if (typeof ZueiraCommands.recordBoletoMessage === "function") {
							ZueiraCommands.recordBoletoMessage(sentMsgId, options.boletoData);
						}
					} catch (regErr) {
						this.logger.warn(`[sendReturnMessages] Erro ao registrar boleto: ${regErr.message}`);
					}
				}

				if (options.stickerReportId && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const StickerScraper = require("./functions/StickerScraper");
						if (typeof StickerScraper.recordReportConfirmationMessage === "function") {
							StickerScraper.recordReportConfirmationMessage(
								sentMsgId,
								options.stickerReportId,
								message.chatId,
								this.id,
								typeof contentToSend === "string" ? contentToSend : message.content
							);
						}
					} catch (regErr) {
						this.logger.warn(
							`[sendReturnMessages] Erro ao registrar confirmação de report do sticker #${options.stickerReportId}: ${regErr.message}`
						);
					}
				}

				if ((options.waifuReportCharacterId || options.waifuReportCharacterIds) && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const WaifuCommands = require("./functions/WaifuCommands");
						if (typeof WaifuCommands.recordWaifuReportConfirmation === "function") {
							const reportCharIds =
								options.waifuReportCharacterIds && Array.isArray(options.waifuReportCharacterIds)
									? options.waifuReportCharacterIds
									: [options.waifuReportCharacterId];
							reportCharIds.forEach((charId) => {
								if (charId) {
									WaifuCommands.recordWaifuReportConfirmation(
										sentMsgId,
										charId,
										message.chatId,
										this.id,
										typeof contentToSend === "string" ? contentToSend : message.content
									);
								}
							});
						}
					} catch (regErr) {
						this.logger.warn(
							`[sendReturnMessages] Erro ao registrar confirmação de report waifu: ${regErr.message}`
						);
					}
				}

				if (options.isMenuMessage && result?.id) {
					const sentMsgId = result.id._serialized || result.id.id || result.id;
					try {
						const Menu = require("./functions/Menu");
						if (typeof Menu.recordSentMenuMessage === "function") {
							Menu.recordSentMenuMessage(
								sentMsgId,
								message.chatId,
								options.currentCategory || "initial"
							);
						}
					} catch (regErr) {
						this.logger.warn(
							`[sendReturnMessages] Erro ao registrar menu message: ${regErr.message}`
						);
					}
				}

				if (result && result.id?._serialized) {
					// O bot está reagindo à PRÓPRIA mensagem enviada, isto não é interessante. Deve ser commented out no código.
					/*
					if (message.reaction) {
						// CORRETO: ReturnMessage só tem um reaction
						try {
							await this.sendReaction(message.chatId, result.id._serialized, message.reaction); // Assuming result.id has the ID
						} catch (reactError) {
							this.logger.error(
								`[${this.id}] Erro enviando reaction "${message.reaction}" pra ${result.id._serialized}:`,
								reactError
							);
						}
					}
					*/
					if (message.reactions) {
						// ERRADO: Apenas Command deveria ter mais de 1 reação, então isso deve ser arrumado
						// Esse código precisa ser excluído depois de arrumar todas as ReturnMessage erradas
						this.logger.debug(
							`[sendReturnMessages] ReturnMessage com reactions ao invés de reaction!`,
							{ message }
						);
					}
				}
			} catch (sendError) {
				if (gameReceipt) {
					results.push({
						error: new Error("GAME_RECEIPT_ACCEPTANCE_UNKNOWN"),
						gameReceiptState: "unknown"
					});
					continue;
				}
				if (PvSafetyService.isColdBlockedError(sendError)) {
					// Envio frio no PV bloqueado: registra como não entregue sem tratar como falha do bot
					results.push({
						error: sendError,
						blockedByPvSafety: true,
						skipped: true,
						messageContent: message.content,
						getInfo: () => ({ delivery: [], played: [], read: [] })
					});
					continue;
				}

				const isNotInGroup = sendError?.notInGroup || isNotInGroupError(sendError);
				if (isNotInGroup && message.chatId && message.chatId.includes("@g.us")) {
					this.logger.warn(
						`[${this.id}] Detectado que o bot não participa do grupo ${message.chatId} ao enviar ReturnMessages. Marcando como fora do grupo.`
					);
					await this.markNotInGroup(message.chatId);
				}

				this.logger.error(
					`[${this.id}] Falha enviando ReturnMessages pra ${message.chatId}:`,
					sendError
				);
				results.push({
					error: sendError,
					notInGroup: isNotInGroup,
					messageContent: message.content,
					getInfo: () =>
						// Usado no StreamSystem pra saber se foi enviada
						({ delivery: [], played: [], read: [] })
				});
			}
		}

		for (const [pvChatId, pvOptions] of pvVcardChats) {
			this._queuePvVcardReminder(pvChatId, pvOptions);
		}
		return results;
	}

	async recoverMsgFromCache(messageId) {
		try {
			if (!messageId) {
				return null;
			} else {
				const actualId = this.getActualMsgId(messageId);

				const msg = await this.cacheManager.getGoMessageFromCache(actualId);

				//this.logger.debug(`[recoverMsgFromCache] `, { actualId, msg });
				if (!msg || !msg.goMessageData) {
					return msg ?? null;
				}

				const recovered = await this.formatMessageFromGo(msg.goMessageData, true, true);
				//this.logger.debug(`[recoverMsgFromCache] `, { actualId, recovered });
				if (!recovered) {
					return msg;
				} else {
					return recovered;
				}
			}
		} catch (e) {
			this.logger.error(`[recoverMsgFromCache] Erro recuperando msg '${messageId}'`, e);
			throw e;
		}
	}

	async recoverContactFromCache(number) {
		try {
			if (!number) {
				return null;
			} else {
				const contact = await this.cacheManager.getContactFromCache(number);
				if (contact) {
					contact.block = async () => await this.setCttBlockStatus(number, "block");
					contact.unblock = async () => await this.setCttBlockStatus(number, "unblock");
					return contact;
				} else {
					return null;
				}
			}
		} catch (e) {
			this.logger.error(`[recoverContactFromCache] Erro recuperando contato '${number}'`, e);
			throw e;
		}
	}

	async initialize() {
		await this._loadSkipGroupInfo();
		this.database.registerBotInstance(this);
		ProfileStatusScheduler.getInstance().registerBot(this);
		GrupoAgendamentos.inicializarAgendamentos(this).catch(() => {});
		this.startupTime = Date.now();
		this.lastMessageReceived = Date.now();

		const webhookPath = `/webhook/${this.instanceName}`;
		const instanceDesc = `Webhook on ${this.webhookUrlForLog}`;
		this.logger.info(
			`[${this.startupTime}][${this.id}] Init GoAPI bot instance ${this.instanceName}: ${instanceDesc})`
		); // , { instanceInfo }

		try {
			// Webhook Setup
			this.webhookApp = express();
			this.webhookApp.set("trust proxy", true);
			this.webhookApp.use(express.json({ limit: "500mb" }));
			this.webhookApp.use(express.urlencoded({ extended: true, limit: "500mb" }));

			this.webhookApp.post(webhookPath, this._handleWebhook.bind(this));
			this.webhookApp.get(webhookPath, this._handleWebhook.bind(this));

			await new Promise((resolve, reject) => {
				this.webhookServer = this.webhookApp
					.listen(this.webhookPort, () => {
						resolve();
					})
					.on("error", (err) => {
						this.logger.error(
							`Failed to start webhook listener for bot ${this.instanceName}:`,
							err
						);
						reject(err);
					});
			});
		} catch (error) {
			this.logger.error(`Error during webhook setup for instance ${this.instanceName}:`, error);
		}

		this.logger.info(
			`[${this.id}] [whitelist] ${this.whitelist.length} números na whitelist do PV.`
		);
		this._checkInstanceStatusAndConnect();

		return this;
	}

	async _checkInstanceStatusAndConnect(isRetry = false, forceConnect = false) {
		if (forceConnect) this._renewInstanceCleanup();
		try {
			let response;
			try {
				response = await this.apiClient.get(`/instance/status`);
			} catch (e) {
				if (e && e.status === 401) {
					this.isConnected = false;
					this._hasEmittedConnected = false;
					if (forceConnect) {
						this.logger.info(
							`[${this.id}] Instância não existe na WhatsGoAPI (401). Criando instância automaticamente...`
						);
						try {
							await this.createInstance();
							await this.instanceAdvSettings();
							response = await this.apiClient.get(`/instance/status`);
						} catch (createErr) {
							this.logger.error(`[${this.id}] Erro ao criar instância automaticamente:`, createErr);
							return {
								instanceDetails: { version: this.version, tipo: "whatsgoapi" },
								extra: { connectData: this.connectDataCache?.data || {}, error: createErr.message }
							};
						}
					} else {
						return {
							instanceDetails: { version: this.version, tipo: "whatsgoapi" },
							extra: { connectData: this.connectDataCache?.data || {} }
						};
					}
				} else {
					this.logger.error(
						`[_checkInstanceStatusAndConnect] Erro buscando status de ${this.instanceName}`,
						e
					);
					response = { data: { Connected: false, LoggedIn: false } };
				}
			}

			const statusData = response?.data;
			// Connected = websocket WA estabelecido; LoggedIn = sessão autenticada
			const wsConnected = !!statusData?.Connected;
			const sessionLoggedIn = !!statusData?.LoggedIn;
			const loggedIn = wsConnected && sessionLoggedIn;
			// isConnected = true fica a cargo do _onInstanceConnected, senão ele retorna cedo e não dispara onConnected
			if (!loggedIn) {
				this.isConnected = false;
				this._hasEmittedConnected = false;
			}

			const instanceDetails = { version: this.version, tipo: "whatsgoapi" };
			const extra = {};

			if (statusData?.lastPasskeyRequest) {
				extra.lastPasskeyRequest = statusData.lastPasskeyRequest;
			}

			// Sempre sincroniza o webhookUrl na WhatsGoAPI caso ainda não tenha sido sincronizado nesta sessão ou tenha mudado
			await this.syncWebhookUrl();

			// Totalmente conectado e logado
			if (loggedIn) {
				this._onInstanceConnected();
				extra.ok = true;
				this.connectDataCache = null;
				this._connectingPromise = null;
				return { instanceDetails, extra };
			}

			// Se a sessão já está autenticada (LoggedIn=true no whatsmeow) mas o WS caiu (Connected=false),
			// tenta reconectar o socket sem gerar novo QR/Pairing Code
			if (sessionLoggedIn && !wsConnected) {
				this.logger.info(
					`[${this.id}] Sessão autenticada mas WS desconectado. Solicitando /instance/reconnect...`
				);
				try {
					await this.apiClient.post(`/instance/reconnect`, {}, false);
					if (forceConnect) {
						await sleep(2500);
						const retryStatus = await this.apiClient.get(`/instance/status`);
						if (retryStatus?.data?.Connected && retryStatus?.data?.LoggedIn) {
							this._onInstanceConnected();
							extra.ok = true;
							this.connectDataCache = null;
							this._connectingPromise = null;
							return { instanceDetails, extra };
						}
					}
				} catch (reconnErr) {
					this.logger.warn(
						`[${this.id}] Falha ao solicitar /instance/reconnect automático: ${reconnErr.message}`
					);
				}
				if (!forceConnect) {
					extra.connectData = this.connectDataCache?.data || {};
					return { instanceDetails, extra };
				}
			}

			// Se forceConnect for false, apenas retorna o status sem solicitar QR / pairing code
			if (!forceConnect) {
				extra.connectData = this.connectDataCache?.data || {};
				return { instanceDetails, extra };
			}

			// Não logado — busca QR/pairing code se cache expirou e forceConnect for true
			{
				const now = Date.now();
				const cacheValid = this.connectDataCache && now - this.connectDataCache.timestamp < 55000;

				if (!cacheValid) {
					if (this._connectingPromise) {
						// Já tem uma operação em andamento, espera ela terminar
						await this._connectingPromise;
					} else {
						// Bloqueia requests paralelos imediatamente
						this.connectDataCache = { timestamp: now, data: {} };

						this._connectingPromise = (async () => {
							try {
								const connectData = {};

								if (!wsConnected) {
									// WS não estabelecido: precisa conectar primeiro
									this.logger.info(`[${this.id}] WS desconectado. Chamando /instance/connect...`);
									let connectResponse = await this.apiClient.post(
										`/instance/connect`,
										{
											webhookUrl: this.webhookUrl,
											subscribe: WHATSGO_SUBSCRIBED_EVENTS
										},
										false
									);

									if (connectResponse.message !== "success") {
										this.logger.warn(
											`[${this.id}] Connect retornou: ${connectResponse.message}. Tentando criar instância...`
										);
										try {
											await this.createInstance();
											await this.instanceAdvSettings();
											connectResponse = await this.apiClient.post(
												`/instance/connect`,
												{
													webhookUrl: this.webhookUrl,
													subscribe: WHATSGO_SUBSCRIBED_EVENTS
												},
												false
											);
										} catch (errCreate) {
											this.logger.error(
												`[${this.id}] Erro criando instância no connect retry:`,
												errCreate
											);
											this.connectDataCache = null;
											return;
										}
									}

									this._syncedWebhookUrl = this.webhookUrl;

									// Aguarda o WS do WA inicializar antes de pedir pair
									this.logger.info(
										`[${this.id}] Connect ok. Aguardando 5s para o WA inicializar...`
									);
									await new Promise((resolve) => setTimeout(resolve, 5000));

									// Verifica se a instância já reconectou com sessão existente após o connect
									try {
										const postConnectStatus = await this.apiClient.get(`/instance/status`);
										if (postConnectStatus?.data?.LoggedIn) {
											if (postConnectStatus?.data?.Connected) {
												this._onInstanceConnected();
											}
											this.connectDataCache = null;
											return;
										}
									} catch (_errStatus) {
										// Prossegue para pair/qr se falhar checagem
									}
								} else {
									// WS já está up (Connected=true, LoggedIn=false)
									// Só precisa buscar pair/qr, sem reconectar
									this.logger.info(`[${this.id}] WS já conectado. Buscando pair/qr diretamente...`);
								}

								const pairingCodeResponse = await this.apiClient.post(
									`/instance/pair`,
									{ phone: this.phoneNumber },
									false
								);
								const qrCodeResponse = await this.apiClient.get(`/instance/qr`, {}, false);

								connectData.pairingCode = pairingCode(pairingCodeResponse?.data?.PairingCode);
								connectData.qrCode = qrCodeResponse?.data?.Qrcode || "";
								connectData.code = pairingCode(qrCodeResponse?.data?.Code);

								this.logger.info(
									`[${this.id}] PairingCode: ${connectData.pairingCode || "(vazio)"}, QR: ${connectData.qrCode ? "ok" : "(vazio)"}`
								);

								this.connectDataCache = {
									timestamp: connectData.qrCode ? now : now - 52000,
									data: connectData
								};

								if (connectData.qrCode) {
									const qrCodeLocal = path.join(
										this.database.databasePath,
										"qrcodes",
										`qrcode_${this.id}.png`
									);
									const base64Data = connectData.qrCode.replace(/^data:image\/png;base64,/, "");
									fs.writeFileSync(qrCodeLocal, base64Data, "base64");
								}

								if (connectData.pairingCode) {
									this.logger.info(`[${this.id}] PAIRING CODE: ${connectData.pairingCode}`);
								}
							} catch (connectErr) {
								this.logger.error(`[${this.id}] Erro no connect/pair:`, connectErr);
								this.connectDataCache = null;
							} finally {
								this._connectingPromise = null;
							}
						})();

						await this._connectingPromise;
					}
				}
			}

			if (this.isConnected) {
				extra.ok = true;
				return { instanceDetails, extra };
			}

			extra.connectData = this.connectDataCache?.data || {};
			return { instanceDetails, extra };
		} catch (error) {
			this.logger.error(`Error checking/connecting instance ${this.instanceName}:`, error);
			return { instanceDetails: { version: this.version, tipo: "whatsgoapi" }, extra: {}, error };
		}
	}
	async _onInstanceConnected() {
		if (this._disconnectTimer) {
			clearTimeout(this._disconnectTimer);
			this._disconnectTimer = null;
		}
		this._hasDisconnected = false;
		this.isConnected = true;

		if (this.streamSystem) {
			this.streamSystem.initialize();
			this.streamMonitor = this.streamSystem.streamMonitor;
		}

		this._sendStartupNotifications();
		this.fetchAndPrepareBlockedContacts();

		if (this._hasEmittedConnected) return;
		this._hasEmittedConnected = true;
		this.logger.info(`[${this.id}] Successfully connected to WhatsApp via WhatsgoGO API.`);
		this.broadcastQRUpdate({ type: "connected", botId: this.id });

		if (this.eventHandler && typeof this.eventHandler.onConnected === "function") {
			this.eventHandler.onConnected(this);
		}
	}

	_onInstanceDisconnected(reason = "Unknown") {
		const wasConnected = this.isConnected;
		this.isConnected = false;
		this._hasEmittedConnected = false;
		if (!wasConnected && reason !== "INITIALIZING") return;
		this._hasDisconnected = true;
		this.logger.info(`[${this.id}] Disconnected from WhatsApp. Reason: ${reason}`);
		if (this.eventHandler && typeof this.eventHandler.onDisconnected === "function") {
			this.eventHandler.onDisconnected(this, reason);
		}

		this._scheduleInstanceCleanup();
	}

	_scheduleInstanceCleanup() {
		// Limpar timer anterior se existir
		if (this._disconnectTimer) {
			clearTimeout(this._disconnectTimer);
			this._disconnectTimer = null;
		}

		// Após 15 minutos desconectado, verificar se ainda está deslogado antes de apagar a instância
		const DISCONNECT_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutos
		this._disconnectTimer = setTimeout(
			() =>
				telemetry.withSpan(
					"whatsgo instance.cleanup",
					{ root: true, attributes: { "ravena.bot.id": this.id } },
					(span) => this._cleanupDisconnectedInstance(span)
				),
			DISCONNECT_TIMEOUT_MS
		);
	}

	_renewInstanceCleanup() {
		if (this._hasDisconnected && !this.isConnected) this._scheduleInstanceCleanup();
	}

	async _cleanupDisconnectedInstance(span) {
		const setAction = (action) =>
			telemetry.setAttrs({ "ravena.instance.cleanup.action": action }, span);
		this._scheduleInstanceCleanup();
		const retryTimer = this._disconnectTimer;
		const cancelRetry = () => {
			if (this._disconnectTimer !== retryTimer) return;
			clearTimeout(retryTimer);
			this._disconnectTimer = null;
		};
		try {
			const statusRes = await this.apiClient.get(`/instance/status`).catch(() => null);
			const screenOpen = this.qrSseClients.some((res) => !res.destroyed);
			if (screenOpen || this._disconnectTimer !== retryTimer) {
				setAction("postponed");
				return;
			}
			if (!statusRes?.data) {
				if (await this.getGoInstance(this.instanceName)) {
					setAction("unavailable");
					return;
				}
				cancelRetry();
				setAction("absent");
				return;
			}
			if (statusRes.data.Connected && statusRes.data.LoggedIn) {
				this.logger.info(
					`[${this.id}] Instância já está conectada na WhatsGoAPI no disparo do timer. Sincronizando estado.`
				);
				this._onInstanceConnected();
				setAction("synced");
				return;
			}
			if (statusRes.data.LoggedIn) {
				this.logger.info(
					`[${this.id}] 15 minutos desconectado, mas sessão segue autenticada (LoggedIn=true). Tentando reconectar em vez de apagar...`
				);
				await this.tryReconnect();
				setAction("reconnected");
				return;
			}
			this.logger.info(
				`[${this.id}] 15 minutos desconectado e sem sessão ativa. Apagando instância...`
			);
			await this.deleteInstance();
			cancelRetry();
			setAction("deleted");
			this.connectDataCache = null;
			this.logger.info(`[${this.id}] Instância apagada após timeout de desconexão.`);
			// Notificar clientes SSE
			this.broadcastQRUpdate({ type: "instance_deleted", botId: this.id });
		} catch (err) {
			telemetry.recordError(span, err instanceof Error ? err : new Error(err.message));
			this.logger.error(`[${this.id}] Erro ao processar timeout de desconexão:`, err);
		}
	}

	/**
	 * Transmite atualização de QR code / pairing code para clientes SSE da página de conexão
	 */
	broadcastQRUpdate(data) {
		const payload = `data: ${JSON.stringify(sanitizePairing(data))}\n\n`;
		this.qrSseClients.forEach((res) => {
			try {
				res.write(payload);
			} catch (e) {
				/* ignore */
			}
		});
	}

	/**
	 * Adiciona cliente SSE para receber atualizações de QR code
	 */
	addQRSseClient(res) {
		this.qrSseClients.push(res);
	}

	/**
	 * Remove cliente SSE da lista
	 */
	removeQRSseClient(res) {
		this.qrSseClients = this.qrSseClients.filter((c) => c !== res);
		this._renewInstanceCleanup();
	}

	async _handleWebhook(req, res) {
		if (!webhookTokenOk(this.webhookToken, req.query?.token)) {
			return res.sendStatus(401);
		}
		const payload = req.body;
		// V3 Payload structure: { event: "Message", instance: "...", data: { ... } }

		if (!payload?.event) {
			return res.status(200).send(`hello-${this.instanceName}-${this.id}`);
		}

		if (this.shouldDiscardMessage() && payload.event === "Message") {
			return res.sendStatus(200);
		}

		// Responde 200 imediatamente para evitar timeout (10s) e retentativas de webhook no whatsgoapi durante picos de carga
		res.sendStatus(200);

		try {
			switch (payload.event) {
				case "Connection": // Verificar nome correto do evento na V3
				case "connection.update": // Compatibilidade?
					// Lógica de conexão
					break;

				case "Message": // Mensagens e reactions
				case "SendMessage": {
					if (!this.isConnected) this._onInstanceConnected();
					this.lastMessageReceived = Date.now();
					if (payload.event === "Message" && this.banido) {
						this.banido = false;
						BotBanManager.unmarkBotBanned(this).catch((err) => {
							this.logger.error(`[${this.id}] Erro ao desmarcar status de banido:`, err);
						});
					}
					const msgData = payload.data;

					if (msgData) {
						const info = msgData.Info;
						const msg = msgData.Message;
						const reactionData = msg?.reactionMessage;

						if (info?.ID) {
							const inboundKey = reactionData
								? `react:${info.Chat || ""}:${info.ID}:${reactionData.key?.ID || ""}:${reactionData.text || ""}`
								: `msg:${payload.event}:${info.Chat || ""}:${info.ID}`;
							if (this.inboundDedupCache.has(inboundKey)) {
								this.logger.warn(
									`[${this.id}] [DEDUP-INBOUND] Ignorando webhook duplicado (${inboundKey})`
								);
								break;
							}
							this.inboundDedupCache.set(inboundKey, true);
						}

						if (info.PushName && info.PushName.length > 0) {
							if (info.Sender) {
								this.cacheManager.putPushnameInCache({ id: info.Sender, pushName: info.PushName });
							}
							if (info.SenderAlt) {
								this.cacheManager.putPushnameInCache({
									id: info.SenderAlt,
									pushName: info.PushName
								});
							}
						}

						const chatToFilter = info.Chat;
						if (this.isSystemGroup(chatToFilter)) {
							break;
						}

						if (reactionData) {
							// ravena só processa se VIER uma reaction (campo 'text') e a reação não for do próprio bot
							const isSelfReaction = Boolean(info.IsFromMe || info.fromMe);
							if (reactionData.text !== "" && !isSelfReaction) {
								const targetChat =
									info.Chat || reactionData.key?.remoteJID || reactionData.key?.remoteJid;
								const targetAuthor =
									reactionData.key?.participant ||
									(reactionData.key?.fromMe
										? this.phoneNumber
											? `${this.phoneNumber}@s.whatsapp.net`
											: this.id
										: null);
								const targetFromMe = Boolean(reactionData.key?.fromMe);

								const reactionPayload = {
									reaction: reactionData.text,
									senderId: info.Sender ?? info.SenderAlt,
									// Forma alternativa (PN/LID) de quem reagiu, usada para resolver identidade
									senderIdAlt: info.Sender ? (info.SenderAlt ?? null) : null,
									userName: info.PushName,
									msgId: { _serialized: reactionData.key.ID },
									chatId: targetChat,
									targetAuthor,
									targetFromMe,
									key: reactionData.key
								};

								this.reactionHandler.processReaction(this, reactionPayload);

								if (this.eventHandler && typeof this.eventHandler.onReaction === "function") {
									this.eventHandler.onReaction(this, reactionPayload);
								}
							}
						} else if (msgData.isViewOnceUnavailable || msgData.UnavailableType === "view_once") {
							if (info?.ID) {
								this.formatMessageFromGo({
									...msgData,
									event: payload.event
								})
									.then((formattedStub) => {
										if (formattedStub) {
											this.logger.warn(
												`[${this.id}] Cached unavailable view_once placeholder: ${info.ID} (${info.Chat})`
											);
										}
									})
									.catch((e) => {
										this.logger.error(`[Message] Erro cacheando view_once unavailable`, e);
									});
							}
						} else {
							// Se não for reaction, é qualquer outro tipo de mensagem
							// Adicionar campos para formatMessageFromGo
							const whatsgoMsg = {
								...msgData,
								event: payload.event
							};

							this.formatMessageFromGo(whatsgoMsg)
								.then((formattedMessage) => {
									if (
										formattedMessage &&
										this.eventHandler &&
										typeof this.eventHandler.onMessage === "function"
									) {
										if (!formattedMessage.fromMe) {
											this.eventHandler.onMessage(this, formattedMessage);
										}
									}
								})
								.catch((e) => {
									this.logger.error(`[Message] Erro formatando mensagem`, e);
								});
						}
					}
					break;
				}

				case "GroupInfo": {
					// Payload: { event: "GroupInfo", data: { ... } }
					// data has: JID, Join, Leave, Promote, Demote
					// Aqui vem várias coisas, quando muda titulo, configs, etc.
					const groupInfoData = payload.data;
					if (groupInfoData) {
						// Eventos de mudança de membro
						if (
							groupInfoData.Join ||
							groupInfoData.Leave ||
							groupInfoData.Promote ||
							groupInfoData.Demote
						) {
							await this._handleGroupParticipantsUpdate(groupInfoData);
						}

						// Evento de mudança de configuração de mensagens (abrir/fechar grupo)
						if (groupInfoData.Announce) {
							if (this.eventHandler?.onGroupSettingsUpdate) {
								this.eventHandler.onGroupSettingsUpdate(this, {
									groupId: groupInfoData.JID,
									announce: groupInfoData.Announce.IsAnnounce,
									sender: groupInfoData.SenderPN || groupInfoData.Sender
								});
							}
						}
					}
					break;
				}

				case "JoinedGroup": {
					// Bot joined a group
					// Payload: { event: "JoinedGroup", data: { JID: "...", Participants: [...] } }
					this.logger.info(`[JoinedGroup] `, { payload });
					const joinedData = payload.data;

					// Neste objeto chat dá pra detectar se é comunidade de 2 maneiras:
					// IsParent === true ou LinkedParentJID === ''
					if (joinedData) {
						if (joinedData.JID) {
							await this.markInGroup(joinedData.JID);
							if (Array.isArray(joinedData.Participants) || joinedData.Name) {
								this._buildAndCacheGroupInfo(joinedData, joinedData.JID);
							}
						}
						await this._handleGroupParticipantsUpdate({
							JID: joinedData.JID,
							Join: [this.phoneNumber],
							Sender: joinedData.Sender ?? joinedData.OwnerJID, // Quando é adicionado sem ser por link, não vem o Sender/SenderPN
							SenderPN: joinedData.SenderPN ?? joinedData.OwnerPN,
							isBotJoining: true,
							isCommunity: joinedData.IsParent,
							isAnnounce: joinedData.IsAnnounce,
							_raw: joinedData
						});
					}
					break;
				}

				case "PushName": {
					const newPushName = payload.data.Message?.NewPushName ?? payload.data?.Message?.PushName;

					if (newPushName && payload.data?.JID) {
						this.cacheManager.putPushnameInCache({ id: payload.data.JID, pushName: newPushName });
					}
					if (newPushName && payload.data?.JIDAlt) {
						this.cacheManager.putPushnameInCache({
							id: payload.data.JIDAlt,
							pushName: newPushName
						});
					}
					break;
				}
				case "Contact": {
					// Não precisa, mas já que veio, vamo aproveitar
					if (payload.data?.JID && payload.data?.Action) {
						const nomeCtt = payload.data.Action.fullName ?? payload.data.Action.firstName;
						const pushName = payload.data.Action.pushName || nomeCtt;

						this.cacheManager.putPushnameInCache({ id: payload.data.JID, pushName });

						if (payload.data.Action.lidJID) {
							this.cacheManager.putPushnameInCache({
								id: payload.data.Action.lidJID,
								pushName
							});
						}
					}
					break;
				}
				case "QRCode": {
					// Atualiza o cache local com o QRCode mais recente recebido via webhook
					this.isConnected = false;
					this._hasEmittedConnected = false;
					const qrData = payload.data;
					if (qrData) {
						const qrCodeBase64 = qrData.qrcode || ""; // data:image/png;base64,...
						const qrCode = pairingCode(qrData.code);

						this.connectDataCache = {
							timestamp: Date.now(),
							data: {
								...(this.connectDataCache?.data || {}),
								qrCode: qrCodeBase64,
								code: qrCode
							}
						};

						this.logger.info(
							`[${this.id}] QRCode recebido via webhook (count=${qrData.count}/${qrData.maxCount}). Cache atualizado.`
						);

						// Salva PNG no disco (mesma lógica da rota /instance/qr)
						if (qrCodeBase64) {
							try {
								const qrCodeLocal = path.join(
									this.database.databasePath,
									"qrcodes",
									`qrcode_${this.id}.png`
								);
								const base64Data = qrCodeBase64.replace(/^data:image\/png;base64,/, "");
								fs.mkdirSync(path.dirname(qrCodeLocal), { recursive: true });
								fs.writeFileSync(qrCodeLocal, base64Data, "base64");
							} catch (qrSaveErr) {
								this.logger.warn(`[${this.id}] Falha ao salvar QRCode PNG:`, qrSaveErr);
							}
						}

						// Transmitir atualização via SSE para clientes da página /qrcode/:botId
						this.broadcastQRUpdate({
							type: "qr_update",
							qrCode: qrCodeBase64,
							code: qrCode,
							count: qrData.count,
							maxCount: qrData.maxCount
						});
					}
					break;
				}

				case "QRTimeout": {
					this.connectDataCache = null;
					this.logger.info(`[${this.id}] QR Code expirado (QRTimeout). Cache limpo.`);
					break;
				}

				case "Connected": {
					this.logger.info(
						`[${this.id}] Evento de conexão bem sucedida recebido via webhook (Connected).`
					);
					this._onInstanceConnected();
					break;
				}

				case "Disconnected":
				case "ConnectFailure": {
					const reason = payload.data?.Reason || payload.data?.message || "Desconexão via Webhook";
					this.logger.warn(
						`[${this.id}] Evento de desconexão recebido via webhook (${payload.event}). Razão: ${reason}`
					);
					this._onInstanceDisconnected(reason);
					break;
				}

				case "LoggedOut": {
					this.logger.warn(`[${this.id}] Evento LoggedOut recebido via webhook.`);
					this._onInstanceDisconnected("LoggedOut");
					break;
				}

				case "CallOffer":
				case "CallOfferNotice": {
					const caller = payload.data?.CallCreator || payload.data?.sender || "desconhecido";
					this.logger.info(
						`[${this.id}] Recebida notificação de chamada (${payload.event}) de: ${caller}`
					);
					break;
				}

				case "ChatPresence":
					break;
				case "Receipt":
					break;

				case "UndecryptableMessage": {
					if (payload.data?.UnavailableType === "sender_drop") {
						SenderDropMonitor.getInstance()
							.recordDrop(this, payload.data)
							.catch((err) => {
								this.logger.error(`[${this.id}] Erro ao registrar sender_drop:`, err);
							});
					}
					break;
				}

				default:
					this.logger.debug(`[_handleWebhook] Unhandled event: '${payload.event}'`, { payload });
					break;
			}
		} catch (error) {
			this.logger.error(`[${this.id}] Error processing webhook for event ${payload.event}:`, {
				error,
				payload
			});
		}
	}

	async fetchAndPrepareBlockedContacts() {
		const blockList = await this.apiClient.get(`/user/blocklist`);
		//blockList: {data: {      DHash: '1761266184514262',JIDs: [...  ]},message: 'success'}

		//this.logger.info(`[${this.id}][fetchAndPrepareBlockedContacts] `, { blockList });
		this.blockedContacts = blockList.data?.JIDs?.map((jid) => ({
			id: { _serialized: jid },
			name: `Blocked_${jid}`
		}));

		this.prepareOtherBotsBlockList(); // From original bot
	}

	prepareOtherBotsBlockList() {
		if (!this.otherBots || !this.otherBots.length) return;
		if (!this.blockedContacts || !Array.isArray(this.blockedContacts)) {
			this.blockedContacts = [];
		}
		for (const bot of this.otherBots) {
			if (!bot || typeof bot !== "string") continue; // skip null/undefined entries
			// Assuming otherBots is an array of JID-like strings or bot IDs
			const botId = bot.endsWith("@c.us") || bot.endsWith("@s.whatsapp.net") ? bot : `${bot}@c.us`; // Basic normalization
			if (!this.blockedContacts.some((c) => c.id._serialized === botId)) {
				this.blockedContacts.push({
					id: { _serialized: botId },
					name: `Other Bot: ${bot}` // Or some identifier
				});
				//this.logger.info(`[${this.id}] Added other bot '${botId}' to internal ignore list.`);
			}
		}

		// Update shared database
		this.database.addBlockedContacts(
			"whatsgo_go",
			this.blockedContacts.map((c) => c.id._serialized)
		);

		// this.logger.info(
		// 	`[${this.id}] Ignored contacts/bots list size: ${this.blockedContacts.length}`
		// );
	}

	async formatMessage(data) {
		// Fallback
		return data;
	}

	_unwrapGoMessageContent(rawMsg) {
		let curr = rawMsg;
		let isViewOnce = false;
		for (let i = 0; i < 10 && curr && typeof curr === "object"; i++) {
			if (curr.viewOnceMessage?.message) {
				isViewOnce = true;
				curr = curr.viewOnceMessage.message;
			} else if (curr.viewOnceMessageV2?.message) {
				isViewOnce = true;
				curr = curr.viewOnceMessageV2.message;
			} else if (curr.viewOnceMessageV2Extension?.message) {
				isViewOnce = true;
				curr = curr.viewOnceMessageV2Extension.message;
			} else if (curr.ephemeralMessage?.message) {
				curr = curr.ephemeralMessage.message;
			} else if (curr.documentWithCaptionMessage?.message) {
				curr = curr.documentWithCaptionMessage.message;
			} else if (curr.associatedChildMessage?.message) {
				curr = curr.associatedChildMessage.message;
			} else if (curr.lottieStickerMessage?.message) {
				curr = curr.lottieStickerMessage.message;
			} else if (curr.audioStickerMessage?.message) {
				curr = curr.audioStickerMessage.message;
			} else {
				break;
			}
		}

		if (curr && typeof curr === "object") {
			if (
				curr.imageMessage?.viewOnce ||
				curr.videoMessage?.viewOnce ||
				curr.audioMessage?.viewOnce
			) {
				isViewOnce = true;
			}
		}

		return { unwrapped: curr, isViewOnce };
	}

	_extractGoContextInfo(messageContent) {
		if (!messageContent || typeof messageContent !== "object") return null;
		return (
			messageContent.extendedTextMessage?.contextInfo ||
			messageContent.imageMessage?.contextInfo ||
			messageContent.videoMessage?.contextInfo ||
			messageContent.audioMessage?.contextInfo ||
			messageContent.stickerMessage?.contextInfo ||
			messageContent.documentMessage?.contextInfo ||
			null
		);
	}

	async _downloadStickerAudioFromMessage(
		audioMessage,
		messageId = null,
		{ isViewOnce = false } = {}
	) {
		if (!audioMessage) return null;
		try {
			const downloaded = await this._downloadMediaFromWhatsgo({ audioMessage }, messageId, {
				isViewOnce
			});
			if (downloaded) {
				return {
					mimetype: downloaded.mimetype || audioMessage.mimetype || "audio/ogg; codecs=opus",
					url: downloaded.url,
					data: downloaded.base64,
					filename: downloaded.filename || "sticker-audio.ogg",
					isMessageMedia: true
				};
			}
		} catch (e) {
			this.logger.error(`[downloadStickerAudio] Falha no download do áudio do sticker:`, e);
		}
		return null;
	}

	formatQuotedMessageFromContext(contextInfo, chatId, fromMe = false) {
		if (!contextInfo?.quotedMessage) return null;
		const { unwrapped: quotedContent, isViewOnce: quotedIsViewOnce } = this._unwrapGoMessageContent(
			contextInfo.quotedMessage
		);
		if (!quotedContent) return null;

		const stanzaId = contextInfo.stanzaID;
		const participant = contextInfo.participant;
		const author = this._normalizeId(participant || chatId);
		const isGroup = chatId.includes("@g.us");
		const nestedContextInfo = this._extractGoContextInfo(quotedContent);
		const nestedQuotedId = nestedContextInfo?.stanzaID || null;

		let type = "unknown";
		let content = null;
		let caption = null;
		let mediaInfo = null;

		if (quotedContent.conversation) {
			type = "text";
			content = quotedContent.conversation;
		} else if (quotedContent.extendedTextMessage) {
			type = "text";
			content = quotedContent.extendedTextMessage.text;
		} else if (quotedContent.imageMessage) {
			type = "image";
			caption = quotedContent.imageMessage.caption;
			mediaInfo = {
				mimetype: quotedContent.imageMessage.mimetype,
				url: quotedContent.imageMessage.url,
				_mediaDetails: quotedContent.imageMessage
			};
			content = mediaInfo;
		} else if (quotedContent.videoMessage) {
			type = "video";
			caption = quotedContent.videoMessage.caption;
			mediaInfo = {
				mimetype: quotedContent.videoMessage.mimetype,
				url: quotedContent.videoMessage.url,
				seconds: quotedContent.videoMessage.seconds,
				_mediaDetails: quotedContent.videoMessage
			};
			content = mediaInfo;
		} else if (quotedContent.audioMessage) {
			type = "audio";
			mediaInfo = {
				mimetype: quotedContent.audioMessage.mimetype,
				url: quotedContent.audioMessage.url,
				seconds: quotedContent.audioMessage.seconds,
				_mediaDetails: quotedContent.audioMessage
			};
			content = mediaInfo;
		} else if (quotedContent.stickerMessage) {
			type = "sticker";
			mediaInfo = {
				mimetype: quotedContent.stickerMessage.mimetype,
				url: quotedContent.stickerMessage.url,
				audioMessage: this._extractStickerAudioMessage(quotedContent.stickerMessage),
				_mediaDetails: quotedContent.stickerMessage
			};
			content = mediaInfo;
		} else if (quotedContent.documentMessage) {
			type = "document";
			caption = quotedContent.documentMessage.caption;
			mediaInfo = {
				mimetype: quotedContent.documentMessage.mimetype,
				url: quotedContent.documentMessage.url,
				filename: quotedContent.documentMessage.fileName,
				title: quotedContent.documentMessage.title,
				_mediaDetails: quotedContent.documentMessage
			};
			content = mediaInfo;
		}

		const formattedQuoted = {
			id: stanzaId,
			fromMe: false,
			group: isGroup ? chatId : null,
			from: isGroup ? chatId : author,
			author,
			name: "Usuario",
			pushname: "Usuario",
			authorName: "Usuario",
			type,
			content,
			body: content,
			caption,
			timestamp: Date.now() / 1000,
			hasMedia: !!mediaInfo,
			isViewOnce: quotedIsViewOnce,
			mentions: contextInfo.mentionedJID || [],
			quotedParticipant: participant,
			hasQuotedMsg: Boolean(nestedQuotedId || nestedContextInfo?.quotedMessage),
			quotedMessageId: nestedQuotedId,
			isQuoted: true,
			downloadStickerAudio: async (downloadOptions = {}) => {
				if (
					!this._isViewOnceDownloadAllowed(
						quotedIsViewOnce,
						downloadOptions?.requesterIds,
						[participant, author],
						stanzaId
					)
				) {
					return null;
				}
				return await this._downloadStickerAudioFromMessage(mediaInfo?.audioMessage, stanzaId, {
					isViewOnce: quotedIsViewOnce
				});
			},
			downloadMedia: async (downloadOptions = {}) => {
				if (
					!this._isViewOnceDownloadAllowed(
						quotedIsViewOnce,
						downloadOptions?.requesterIds,
						[participant, author],
						stanzaId
					)
				) {
					return null;
				}
				if (mediaInfo) {
					try {
						const downloaded = await this._downloadMediaFromWhatsgo(quotedContent, stanzaId, {
							isViewOnce: quotedIsViewOnce
						});
						if (downloaded) {
							return {
								mimetype: downloaded.mimetype,
								url: downloaded.url,
								data: downloaded.base64,
								filename: downloaded.filename,
								isMessageMedia: true
							};
						}
					} catch (e) {
						this.logger.error(`[downloadMedia quotedFromContext] Falha no download:`, e);
					}
				}
				return null;
			}
		};

		formattedQuoted.origin = {
			mentionedIds: formattedQuoted.mentions,
			id: {
				_serialized: `${chatId}_false_${stanzaId}`,
				fromMe: false,
				remote: chatId,
				id: stanzaId,
				_serialized_v3: stanzaId
			},
			key: { remoteJid: chatId, fromMe: false, id: stanzaId },
			author,
			from: formattedQuoted.from,
			isViewOnce: quotedIsViewOnce,
			getQuotedMessage: async () => {
				if (nestedQuotedId) {
					const cached = await this.recoverMsgFromCache(nestedQuotedId);
					if (cached) return cached;
				}
				if (nestedContextInfo?.quotedMessage) {
					return this.formatQuotedMessageFromContext(nestedContextInfo, chatId, false);
				}
				return null;
			},
			react: (emoji) => this.sendReaction(chatId, stanzaId, emoji),
			delete: async () =>
				this.deleteMessageByKey({
					remoteJid: chatId,
					id: stanzaId,
					fromMe: false,
					participant
				}),
			body: content
		};

		return formattedQuoted;
	}

	async formatMessageFromGo(goMessageData, skipCache = false, isRecovered = false) {
		try {
			if (!goMessageData) {
				return null;
			}

			//this.logger.debug(`[formatMessageFromGo] `, {goMessageData});
			const info = goMessageData.Info;
			const rawMessageContent = goMessageData.Message;
			const isViewOnceUnavailable = Boolean(
				goMessageData.isViewOnceUnavailable || goMessageData.UnavailableType === "view_once"
			);

			if (!info || (!rawMessageContent && !isViewOnceUnavailable)) {
				return null;
			}

			const { unwrapped: unwrappedContent, isViewOnce: wrappedIsViewOnce } =
				this._unwrapGoMessageContent(rawMessageContent || {});
			const messageContent = unwrappedContent || rawMessageContent || {};

			const chatId = info.Chat;
			const isGroup = info.IsGroup || chatId.includes("@g.us") || chatId.includes("broadcast");
			const fromMe = info.IsFromMe;
			const id = info.ID;
			const timestamp = new Date(info.Timestamp).getTime() / 1000;
			let pushName = info.PushName;
			const sender = info.Sender; // geralmente phoneNumber (JID)
			const senderAlt = info.SenderAlt; // geralmente LID

			if (sender && senderAlt && this.lidToPnCache) {
				const isSenderLid = String(sender).includes("@lid");
				const isAltLid = String(senderAlt).includes("@lid");
				if (isSenderLid && !isAltLid) {
					const cleanLid = PhoneUtils.cleanPhone(sender);
					const cleanPn = PhoneUtils.cleanPhone(senderAlt);
					this.lidToPnCache.set(cleanLid, cleanPn);
					this.lidToPnCache.set(`${cleanLid}@lid`, cleanPn);
				} else if (!isSenderLid && isAltLid) {
					const cleanPn = PhoneUtils.cleanPhone(sender);
					const cleanLid = PhoneUtils.cleanPhone(senderAlt);
					this.lidToPnCache.set(cleanLid, cleanPn);
					this.lidToPnCache.set(`${cleanLid}@lid`, cleanPn);
				}
			}

			if (!pushName || pushName?.length < 1) {
				const cacheObj = await this.fetchPushNameFromCache(senderAlt || sender);
				pushName = cacheObj?.pushName ?? cacheObj ?? "Usuario";
			}

			// Context Info (Reply/Mentions)
			const contextInfo = this._extractGoContextInfo(messageContent);

			const mentions = contextInfo?.mentionedJID ?? [];
			const quotedMessageId = contextInfo?.stanzaID || null;
			const quotedParticipant = contextInfo?.participant;

			//this.logger.debug(`[formatMessageFromGo] `, {goMessageData, contextInfo, quotedMessageId});

			const responseTime = isRecovered ? 0 : Math.max(0, this.getCurrentTimestamp() - timestamp);

			if (!fromMe && !isRecovered) {
				this.loadReport.trackReceivedMessage(isGroup, responseTime, chatId);
			}

			let type = isViewOnceUnavailable && !rawMessageContent ? "view_once_unavailable" : "unknown";
			let content = null;
			let caption = null;
			let mediaInfo = null;

			if (messageContent.conversation) {
				type = "text";
				content = messageContent.conversation;
			} else if (messageContent.extendedTextMessage) {
				type = "text";
				content = messageContent.extendedTextMessage.text;
			} else if (messageContent.imageMessage) {
				type = "image";
				caption = messageContent.imageMessage.caption;
				// Removido download automático para economizar RAM (15+ bots ativos)
				// A mídia será baixada sob demanda via message.downloadMedia()
				mediaInfo = {
					mimetype: messageContent.imageMessage.mimetype,
					url: messageContent.imageMessage.url,
					_mediaDetails: messageContent.imageMessage
				};
				content = mediaInfo;
			} else if (messageContent.videoMessage) {
				type = "video";
				caption = messageContent.videoMessage.caption;
				mediaInfo = {
					mimetype: messageContent.videoMessage.mimetype,
					url: messageContent.videoMessage.url,
					seconds: messageContent.videoMessage.seconds,
					_mediaDetails: messageContent.videoMessage
				};
				content = mediaInfo;
			} else if (messageContent.audioMessage) {
				type = "audio";
				mediaInfo = {
					mimetype: messageContent.audioMessage.mimetype,
					url: messageContent.audioMessage.url,
					seconds: messageContent.audioMessage.seconds,
					_mediaDetails: messageContent.audioMessage
				};
				content = mediaInfo;
			} else if (messageContent.stickerMessage) {
				type = "sticker";
				mediaInfo = {
					mimetype: messageContent.stickerMessage.mimetype,
					url: messageContent.stickerMessage.url,
					audioMessage: this._extractStickerAudioMessage(messageContent.stickerMessage),
					_mediaDetails: messageContent.stickerMessage
				};
				content = mediaInfo;
			} else if (messageContent.documentMessage) {
				type = "document";
				caption = messageContent.documentMessage.caption;
				mediaInfo = {
					mimetype: messageContent.documentMessage.mimetype,
					url: messageContent.documentMessage.url,
					filename: messageContent.documentMessage.fileName,
					title: messageContent.documentMessage.title,
					_mediaDetails: messageContent.documentMessage
				};
				content = mediaInfo;
			} else if (messageContent.locationMessage) {
				type = "location";
				content = {
					latitude: messageContent.locationMessage.degreesLatitude,
					longitude: messageContent.locationMessage.degreesLongitude,
					name: messageContent.locationMessage.name,
					address: messageContent.locationMessage.address
				};
			} else if (messageContent.contactMessage) {
				type = "contact";
				content = {
					displayName: messageContent.contactMessage.displayName,
					vcard: messageContent.contactMessage.vcard
				};
			} else if (
				messageContent.newsletterAdminInviteMessage ||
				goMessageData.newsletterAdminInvite
			) {
				type = "newsletter_admin_invite";
				const invite =
					messageContent.newsletterAdminInviteMessage || goMessageData.newsletterAdminInvite;
				content = {
					newsletterJID: invite.newsletterJID || invite.newsletterJid || invite.NewsletterJID,
					newsletterName: invite.newsletterName || invite.NewsletterName,
					caption: invite.caption || invite.Caption,
					inviteExpiration: invite.inviteExpiration || invite.InviteExpiration
				};
			}

			let pollData = null;
			const pollCreation =
				messageContent.pollCreationMessage ||
				messageContent.pollCreationMessageV2 ||
				messageContent.pollCreationMessageV3;

			if (pollCreation) {
				type = "poll_creation";
				const rawOptions = pollCreation.options || [];
				const optionsList = rawOptions
					.map((opt) => opt.optionName || opt.name || (typeof opt === "string" ? opt : ""))
					.filter(Boolean);
				content = pollCreation.name || "";
				pollData = {
					name: pollCreation.name || "",
					question: pollCreation.name || "",
					options: optionsList,
					selectableOptionsCount: pollCreation.selectableOptionsCount ?? 1,
					allowMultipleAnswers: (pollCreation.selectableOptionsCount ?? 1) !== 1,
					hideParticipantName: Boolean(pollCreation.hideParticipantName)
				};
			}

			let authorJid = sender;
			if (String(sender).includes("@lid")) {
				if (senderAlt && !String(senderAlt).includes("@lid")) {
					authorJid = senderAlt;
				} else if (this.lidToPnCache) {
					const cleanLid = PhoneUtils.cleanPhone(sender);
					const cachedPn =
						this.lidToPnCache.get(cleanLid) || this.lidToPnCache.get(`${cleanLid}@lid`);
					if (cachedPn) authorJid = `${cachedPn}@s.whatsapp.net`;
				}
			}

			const isViewOnce = Boolean(
				goMessageData.IsViewOnce ||
				goMessageData.isViewOnce ||
				goMessageData.isViewOnceV2 ||
				goMessageData.isViewOnceV2Extension ||
				wrappedIsViewOnce ||
				isViewOnceUnavailable
			);

			if (goMessageData.viewOnceMedia) {
				if (this.viewOnceCaptureEnabled) {
					if (goMessageData.viewOnceMedia.base64) {
						this._cacheViewOnceMedia(id, goMessageData.viewOnceMedia);
					}
				} else {
					// Captura desligada: não guarda o base64 nem no objeto da mensagem
					delete goMessageData.viewOnceMedia;
				}
			}

			const formattedMessage = {
				goMessageData,
				id,
				fromMe,
				group: isGroup ? chatId : null,
				from: isGroup ? chatId : sender,
				author: this._normalizeId(authorJid),
				authorAlt: senderAlt,
				name: pushName,
				pushname: pushName,
				authorName: pushName,
				type,
				content,
				body: content,
				poll: pollData,
				pollData,
				isPoll: !!pollCreation,
				caption,
				timestamp,
				responseTime,
				hasMedia: !!mediaInfo,
				isViewOnce,
				isViewOnceUnavailable,
				mentions,
				quotedParticipant,
				hasQuotedMsg: !!quotedMessageId,
				quotedMessageId,
				isQuoted: goMessageData.isQuoted,
				isNewsletter: chatId.includes("newsletter"),

				getContact: async () => await this.getContactDetails(sender, pushName),
				getChat: async () => await this.getChatDetails(chatId),
				delete: async () =>
					this.deleteMessageByKey({
						remoteJid: chatId,
						id,
						fromMe,
						participant: senderAlt
					}),
				downloadStickerAudio: async (downloadOptions = {}) => {
					const reaction = formattedMessage.originReaction;
					const requesterIds =
						downloadOptions?.requesterIds ||
						(reaction ? [reaction.senderId, reaction.senderIdAlt] : null);
					if (
						!this._isViewOnceDownloadAllowed(
							isViewOnce,
							requesterIds,
							[authorJid, sender, senderAlt],
							id
						)
					) {
						return null;
					}
					return await this._downloadStickerAudioFromMessage(mediaInfo?.audioMessage, id, {
						isViewOnce
					});
				},
				downloadMedia: async (downloadOptions = {}) => {
					// Em reações, quem pede é quem reagiu (originReaction é anexado pelo ReactionsHandler)
					const reaction = formattedMessage.originReaction;
					const requesterIds =
						downloadOptions?.requesterIds ||
						(reaction ? [reaction.senderId, reaction.senderIdAlt] : null);
					if (
						!this._isViewOnceDownloadAllowed(
							isViewOnce,
							requesterIds,
							[authorJid, sender, senderAlt],
							id
						)
					) {
						return null;
					}

					if (this.viewOnceCaptureEnabled && goMessageData.viewOnceMedia?.base64) {
						try {
							const materialized = await this._materializeBase64Media(
								goMessageData.viewOnceMedia.base64,
								goMessageData.viewOnceMedia.mimetype || mediaInfo?.mimetype
							);
							if (materialized) {
								return {
									mimetype: materialized.mimetype,
									url: materialized.url,
									data: materialized.base64,
									filename: materialized.filename,
									isMessageMedia: true
								};
							}
						} catch (e) {
							this.logger.warn(`[downloadMedia] Falha materializando viewOnceMedia cached`, e);
						}
					}

					if (mediaInfo) {
						try {
							const downloaded = await this._downloadMediaFromWhatsgo(messageContent, id, {
								isViewOnce
							});
							if (downloaded) {
								return {
									mimetype: downloaded.mimetype,
									url: downloaded.url,
									data: downloaded.base64,
									filename: downloaded.filename,
									isMessageMedia: true
								};
							}
						} catch (e) {
							this.logger.error(`[downloadMedia] Failed`, e);
						}
					}
					return null;
				}
			};

			formattedMessage.origin = {
				mentionedIds: formattedMessage.mentions,
				id: {
					_serialized: `${chatId}_${fromMe}_${id}`,
					fromMe,
					remote: chatId,
					id,
					_serialized_v3: id
				},
				key: { remoteJid: chatId, fromMe, id },
				author: this._normalizeId(formattedMessage.author),
				from: formattedMessage.from,
				isViewOnce,
				isViewOnceUnavailable,
				poll: pollData,
				vote: (options) => this.votePoll(chatId, id, formattedMessage.author, options, fromMe),
				react: (emoji) => this.sendReaction(chatId, id, emoji),
				getContact: formattedMessage.getContact,
				getChat: formattedMessage.getChat,
				getQuotedMessage: async () => {
					// this.logger.debug(`[getQuotedMessage] ${quotedMessageId}`);
					// Quem pede a mídia citada: o autor desta mensagem (ou quem reagiu, em reações)
					const reaction = formattedMessage.originReaction;
					const requesterIds = reaction
						? [reaction.senderId, reaction.senderIdAlt]
						: [authorJid, sender, senderAlt];
					if (quotedMessageId) {
						const cached = await this.recoverMsgFromCache(quotedMessageId);
						if (cached) {
							return this._bindViewOnceRequester(cached, requesterIds);
						}
					}
					// Fallback: se a mensagem não estiver no cache (bot reiniciou ou expiração),
					// reconstrói a partir do contextInfo.quotedMessage enviado pelo WhatsApp
					if (contextInfo?.quotedMessage) {
						// this.logger.debug(
						// 	`[getQuotedMessage] Recuperando mensagem ${quotedMessageId} via contextInfo.quotedMessage (fallback de cache)`
						// );
						return this._bindViewOnceRequester(
							this.formatQuotedMessageFromContext(contextInfo, chatId, fromMe),
							requesterIds
						);
					}
					return null;
				},
				delete: async () =>
					this.deleteMessageByKey({
						remoteJid: chatId,
						id,
						fromMe,
						participant: senderAlt
					}),
				body: content,
				...goMessageData
			};

			if (!skipCache) {
				// Para evitar modificar o objeto original in-place, clonamos goMessageData e origin.
				const cachedMessage = {
					...formattedMessage,
					goMessageData: formattedMessage.goMessageData
						? {
								...formattedMessage.goMessageData,
								groupData: formattedMessage.goMessageData.groupData
									? { ...formattedMessage.goMessageData.groupData }
									: undefined
							}
						: undefined,
					origin: formattedMessage.origin
						? {
								...formattedMessage.origin,
								groupData: formattedMessage.origin.groupData
									? { ...formattedMessage.origin.groupData }
									: undefined
							}
						: undefined
				};

				// Limpa dados pesados antes de salvar no cache para economizar espaço e I/O
				if (cachedMessage.goMessageData) {
					delete cachedMessage.goMessageData.viewOnceMedia;
					if (cachedMessage.goMessageData.groupData) {
						delete cachedMessage.goMessageData.groupData.Participants;
						delete cachedMessage.goMessageData.groupData.Topic;
					}
				}
				if (cachedMessage.origin) {
					delete cachedMessage.origin.viewOnceMedia;
					if (cachedMessage.origin.groupData) {
						delete cachedMessage.origin.groupData.Participants;
						delete cachedMessage.origin.groupData.Topic;
					}
				}

				this.cacheManager.putGoMessageInCache(cachedMessage);
			}

			if (
				!isRecovered &&
				(goMessageData.newsletterAdminInvite || messageContent.newsletterAdminInviteMessage)
			) {
				const invite =
					goMessageData.newsletterAdminInvite || messageContent.newsletterAdminInviteMessage;
				const inviteJid = invite.newsletterJID || invite.newsletterJid || invite.NewsletterJID;
				const inviteName = invite.newsletterName || invite.NewsletterName;
				if (inviteJid) {
					this.logger.info(
						`[NewsletterAdminInvite] Recebido convite de admin para o canal ${inviteJid} (${inviteName}). Tentando aceitar automaticamente...`
					);
					this.acceptNewsletterAdminInvite(inviteJid)
						.then((res) => {
							this.logger.info(
								`[NewsletterAdminInvite] Convite de admin para ${inviteJid} aceite com sucesso!`,
								res
							);
							this.logMsgToGrupo(
								`📢 *Convite de Admin de Canal Aceito!*\n*Canal:* ${inviteName || "Sem Nome"}\n*JID:* ${inviteJid}`
							);
						})
						.catch((err) => {
							this.logger.error(
								`[NewsletterAdminInvite] Erro ao aceitar convite de admin para ${inviteJid}:`,
								err
							);
						});
				}
			}

			return formattedMessage;
		} catch (error) {
			this.logger.error(`[${this.id}] Error formatting message from WhatsgoGO API:`, error);
			return null;
		}
	}

	getActualMsgId(messageId) {
		let actualId = messageId;
		if (
			typeof messageId === "string" &&
			(messageId.includes("_true_") || messageId.includes("_false_"))
		) {
			if (messageId.includes("_true_")) {
				actualId = messageId.split("_true_")[1];
			} else if (messageId.includes("_false_")) {
				actualId = messageId.split("_false_")[1];
			}
		}

		return actualId;
	}

	/**
	 * Limita o conteúdo de texto para evitar mensagens gigantescas ou loops de repetição.
	 * Respeita o limite máximo de caracteres (padrão 15000), de linhas (padrão 200) e repetições consecutivas (máx 15).
	 *
	 * @param {string} text - Texto a ser validado e possivelmente truncado.
	 * @param {number} [maxChars=15000] - Limite máximo de caracteres.
	 * @param {number} [maxLines=200] - Limite máximo de linhas.
	 * @param {number} [maxCharRepeats=15] - Limite máximo de repetições consecutivas do mesmo caractere.
	 * @returns {string} - Texto original ou truncado com indicador.
	 */
	truncateText(text, maxChars = 15000, maxLines = 200, maxCharRepeats = 15) {
		if (typeof text !== "string" || !text) {
			return text;
		}

		let result = text;
		let modified = false;

		// Limita repetições consecutivas do mesmo caractere para no máximo 15 (ex: "KKK...KKK" -> 15 K's)
		if (maxCharRepeats > 0) {
			const repeatRegex =
				maxCharRepeats === 15 ? /(.)\1{15,}/gu : new RegExp(`(.)\\1{${maxCharRepeats},}`, "gu");
			if (repeatRegex.test(result)) {
				result = result.replace(repeatRegex, (match, char) => char.repeat(maxCharRepeats));
				modified = true;
			}
		}

		const lines = result.split(/\r?\n/);
		const exceedsLines = maxLines > 0 && lines.length > maxLines;
		const exceedsChars = maxChars > 0 && result.length > maxChars;

		if (exceedsLines || exceedsChars) {
			modified = true;
			const suffix = "\n... [truncado]";

			if (exceedsLines) {
				const targetLines = Math.max(1, maxLines - 1);
				result = lines.slice(0, targetLines).join("\n") + suffix;
			}

			if (maxChars > 0 && result.length > maxChars) {
				const targetChars = Math.max(0, maxChars - suffix.length);
				let sliced = result.slice(0, targetChars);
				if (typeof sliced.isWellFormed === "function" && !sliced.isWellFormed()) {
					sliced = sliced.replace(
						/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
						""
					);
				}
				result = sliced + suffix;
			}
		}

		if (modified) {
			this.logger.warn(
				`[${this.id}] Mensagem de texto ajustada por filtros de tamanho/repetição (${maxChars} chars / ${maxLines} linhas / máx ${maxCharRepeats} repetições).`
			);
		}

		return typeof result.toWellFormed === "function" ? result.toWellFormed() : result;
	}

	/**
	 * Gera um checksum SHA-256 determinístico para deduplicar envios idênticos (mesmo destinatário,
	 * conteúdo, quote e opções de mídia) dentro da janela de proteção contra delays/retentativas.
	 */
	_computeOutboundChecksum(chatId, content, options = {}) {
		try {
			const quotedMsgId = options.quotedMessageId
				? this.getActualMsgId(options.quotedMessageId)
				: "";
			const asSticker = options.sendMediaAsSticker ? "1" : "0";
			const caption = typeof options.caption === "string" ? options.caption.trim() : "";

			let contentFingerprint = "";
			const pollData = options.poll || (content && (content.isPoll ? content : content.poll));
			if (pollData) {
				const q = pollData.question || pollData.name || "";
				const opts = pollData.options || pollData.pollOptions || [];
				const hide = Boolean(pollData.hideVoters ?? pollData.hideParticipantName);
				const mult = Boolean(pollData.allowMultipleAnswers);
				const end = pollData.endTime || 0;
				contentFingerprint = `poll:${q}:${JSON.stringify(opts)}:${hide}:${mult}:${end}`;
			} else if (typeof content === "string") {
				contentFingerprint = `str:${content.trim()}`;
			} else if (content && typeof content === "object") {
				if (content.data) {
					if (typeof content.data === "string") {
						const len = content.data.length;
						const head = content.data.slice(0, 256);
						const tail = content.data.slice(-256);
						contentFingerprint = `b64:${content.mimetype || ""}:${len}:${head}:${tail}`;
					} else if (Buffer.isBuffer(content.data)) {
						const len = content.data.length;
						const head = content.data.subarray(0, 128).toString("hex");
						const tail = content.data.subarray(Math.max(0, len - 128)).toString("hex");
						contentFingerprint = `buf:${content.mimetype || ""}:${len}:${head}:${tail}`;
					} else {
						contentFingerprint = `data:${content.mimetype || ""}:${String(content.data).slice(0, 256)}`;
					}
				} else if (content.url) {
					contentFingerprint = `url:${String(content.url).split("?")[0]}`;
				} else if (content.isLocation) {
					contentFingerprint = `loc:${content.latitude}:${content.longitude}:${content.name || ""}`;
				} else if (content.isContact) {
					contentFingerprint = `ctc:${content.name || ""}:${content.number || ""}:${content.organization || ""}`;
				} else {
					contentFingerprint = `obj:${JSON.stringify(content).slice(0, 512)}`;
				}
			} else {
				contentFingerprint = `other:${String(content)}`;
			}

			const gameReceipt = GameReceiptDelivery.meta(options);
			const rawKey = `${this.id}|${chatId}|${quotedMsgId}|${asSticker}|${caption}|${contentFingerprint}${gameReceipt ? `|receipt:${gameReceipt.receiptId}` : ""}`;
			return createHash("sha256").update(rawKey).digest("hex");
		} catch (err) {
			this.logger.debug(`[${this.id}] Erro ao calcular checksum de envio: ${err.message}`);
			return null;
		}
	}

	/**
	 * Agenda (com debounce por chat) o envio do vCard/lembrete para depois da última mensagem
	 * enviada ao chat, sem bloquear quem chamou sendMessage.
	 * @param {string} chatId
	 * @param {Object} [options={}]
	 */
	_queuePvVcardReminder(chatId, options = {}) {
		if (!this.pvSafetyService?.isPvTarget(chatId)) return;
		if (!this.pvSafetyService.shouldSendVcard(this)) return;
		if (!this._pvVcardTimers) this._pvVcardTimers = new Map();
		const queueKey = PhoneUtils.cleanPhone(chatId) || String(chatId);
		const pending = this._pvVcardTimers.get(queueKey);
		if (pending) clearTimeout(pending);

		const vcardOptions = {
			vcardDelay: options.vcardDelay,
			vcardReminderDelay: options.vcardReminderDelay
		};
		const timer = setTimeout(() => {
			this._pvVcardTimers.delete(queueKey);
			this._maybeSendPvVcardReminder(chatId, vcardOptions).catch((err) => {
				this.logger.warn(
					`[${this.id}] [PV-SAFETY] Falha no envio agendado do vCard para ${chatId}:`,
					err?.message || err
				);
			});
		}, this.pvVcardDebounceMs ?? 2000);
		if (typeof timer.unref === "function") timer.unref();
		this._pvVcardTimers.set(queueKey, timer);
	}

	/**
	 * Enfileira e aplica espaçamento orgânico aleatório (2s a 3s) entre figurinhas
	 * consecutivas enviadas para o mesmo chat no PV. Evita rajadas/flood ao converter
	 * álbuns ou múltiplas imagens em stickers.
	 * @param {string} chatId
	 * @param {Function} sendFn
	 * @returns {Promise<any>}
	 */
	async _enqueuePvStickerSpacing(chatId, sendFn) {
		const queueKey = PhoneUtils.cleanPhone(chatId) || String(chatId);
		if (!this._pvStickerQueues) this._pvStickerQueues = new Map();
		if (!this._pvLastStickerSent) this._pvLastStickerSent = new Map();

		const lastPromise = this._pvStickerQueues.get(queueKey) || Promise.resolve();

		const currentPromise = (async () => {
			await lastPromise.catch(() => {});

			const lastSent = this._pvLastStickerSent.get(queueKey) || 0;
			const now = Date.now();
			const elapsed = now - lastSent;
			const targetDelay = Math.floor(Math.random() * 1001) + 2000;

			if (lastSent > 0 && elapsed < targetDelay) {
				const waitMs = targetDelay - elapsed;
				this.logger.debug(
					`[${this.id}] [pvStickerSpacing] Aguardando ${waitMs}ms antes de enviar próximo sticker para ${queueKey}`
				);
				await sleep(waitMs);
			}

			try {
				return await sendFn();
			} finally {
				this._pvLastStickerSent.set(queueKey, Date.now());
			}
		})();

		this._pvStickerQueues.set(queueKey, currentPromise);

		currentPromise
			.finally(() => {
				if (this._pvStickerQueues.get(queueKey) === currentPromise) {
					this._pvStickerQueues.delete(queueKey);
				}
			})
			.catch(() => {});

		return currentPromise;
	}

	/**
	 * Envia vCard do bot e lembrete de salvar nos contatos no PV a cada 45 dias (apenas bots não-privados).
	 * @param {string} chatId
	 * @param {Object} [options={}]
	 * @returns {Promise<boolean>}
	 */
	async _maybeSendPvVcardReminder(chatId, options = {}) {
		if (!this.pvSafetyService || !this.isConnected) return false;
		if (!this.pvSafetyService.isPvTarget(chatId)) return false;
		if (this.pvSafetyService.isOwnBotNumber(this, chatId)) return false;

		let lockKey = null;
		try {
			const shouldSend = await this.pvSafetyService.shouldSendVcardNow(this, chatId);
			if (!shouldSend) return false;

			lockKey = await this.pvSafetyService.acquireVcardLock(this, chatId);
			if (!lockKey) return false;

			// Revalida após adquirir o lock para evitar envios duplicados concorrentes
			const stillShouldSend = await this.pvSafetyService.shouldSendVcardNow(this, chatId);
			if (!stillShouldSend) return false;

			const vcardPayload = this.pvSafetyService.buildVcardPayload(this);
			const reminderText = this.pvSafetyService.buildVcardReminderMessage();

			await this.sendMessage(chatId, vcardPayload, {
				delay: options.vcardDelay ?? 600,
				skipDedup: true,
				_isVcardFlow: true,
				bypassPvSafety: true
			});

			// vCard aceito: marca já, para uma falha no texto de lembrete não causar reenvio do
			// vCard a cada mensagem no PV
			await this.pvSafetyService.markVcardSent(this, chatId);

			try {
				await this.sendMessage(chatId, reminderText, {
					delay: options.vcardReminderDelay ?? 500,
					skipDedup: true,
					_isVcardFlow: true,
					bypassPvSafety: true
				});
			} catch (reminderErr) {
				this.logger.warn(
					`[${this.id}] [PV-SAFETY] vCard enviado, mas falhou o texto de lembrete para ${chatId}:`,
					reminderErr?.message || reminderErr
				);
			}
			return true;
		} catch (err) {
			this.logger.warn(
				`[${this.id}] [PV-SAFETY] Falha ao enviar vCard/lembrete para ${chatId}:`,
				err?.message || err
			);
			return false;
		} finally {
			this.pvSafetyService.releaseVcardLock(lockKey);
		}
	}

	async sendMessage(chatId, content, options = {}) {
		let outboundChecksum = null;
		try {
			if (!this.isConnected) throw new Error("Not connected");

			// PVs de usuários LID chegam como número puro, sem domínio. Sem o sufixo,
			// o quesgoapi normaliza o número com heurísticas próprias (ex.: remoção do
			// 9 em celulares BR) e o envio falha com "not registered". Reanexar o domínio
			// aqui evita depender dessa normalização.
			if (typeof chatId === "string" && /^\d{5,15}$/.test(chatId)) {
				chatId = `${chatId}@s.whatsapp.net`;
			}

			if (chatId && chatId.includes("@g.us") && !this.isParticipating(chatId)) {
				this.logger.warn(
					`[${this.id}] Ignorando sendMessage para ${chatId}: bot não participa deste grupo.`
				);
				const err = new Error(`Bot ${this.id} não participa do grupo ${chatId}`);
				err.notInGroup = true;
				err.status = 403;
				throw err;
			}

			if (
				this.pvSafetyService?.isPvTarget(chatId) &&
				!options.bypassPvSafety &&
				!options._isVcardFlow &&
				!this.pvSafetyService.isOwnBotNumber(this, chatId)
			) {
				let pvAllowed = true;
				try {
					pvAllowed = await this.pvSafetyService.hasPvInteraction(this, chatId);
				} catch (pvErr) {
					// Fail-open: erro de consulta não pode silenciar respostas legítimas
					this.logger.warn(
						`[${this.id}] [PV-SAFETY] Falha ao verificar interação em PV para ${chatId} (liberando envio):`,
						pvErr?.message || pvErr
					);
					pvAllowed = true;
				}
				if (!pvAllowed) {
					this.logger.warn(
						`[${this.id}] [PV-SAFETY] Bloqueando envio frio em PV para ${chatId}: sem interação prévia em PV com este bot.`
					);
					// Erro tipado (code=PV_COLD_BLOCKED): loops de fallback tentam o próximo bot e
					// ninguém registra um id de mensagem que nunca foi entregue.
					throw this.pvSafetyService.createColdBlockedError(chatId, this);
				}
			}

			if (!options.skipDedup) {
				outboundChecksum = this._computeOutboundChecksum(chatId, content, options);
				if (outboundChecksum) {
					const existingSend = this.outboundDedupCache.get(outboundChecksum);
					if (existingSend) {
						const elapsedMs = Date.now() - existingSend.timestamp;
						this.logger.warn(
							`[${this.id}] [DEDUP-FAILSAFE] Bloqueando envio duplicado para ${chatId} (checksum=${outboundChecksum.slice(0, 12)}, status=${existingSend.status}, há ${elapsedMs}ms)`
						);
						if (existingSend.result) {
							return existingSend.result;
						}
						return {
							id: { _serialized: `dedup_${outboundChecksum.slice(0, 12)}` },
							ack: 1,
							deduplicated: true,
							timestamp: Math.floor(Date.now() / 1000),
							_data: null,
							getInfo: () => ({ delivery: [1], played: [1], read: [1] }),
							pin: () => true
						};
					}
					this.outboundDedupCache.set(outboundChecksum, {
						status: "in_flight",
						timestamp: Date.now(),
						chatId
					});
				}
			}

			let isGroup = Boolean(chatId && chatId.includes("@g.us"));

			const maxChars = options.maxChars !== undefined ? options.maxChars : 0;
			const maxLines = options.maxLines !== undefined ? options.maxLines : 0;
			const maxCharRepeats = options.maxCharRepeats !== undefined ? options.maxCharRepeats : 15;

			const payload = {
				number: chatId,
				delay: options.delay ?? 0
			};

			//this.logger.debug(`[sendMessage] `, { chatId, content, tipo: typeof content, options });
			if (options.quotedMessageId) {
				const msgIdToQuote = this.getActualMsgId(options.quotedMessageId);

				// V3 quoted structure: { messageId, participant }
				// We need to find the participant if it's a group
				let participant = null;

				if (chatId.includes("@g.us")) {
					isGroup = true;
					// Try to find message in cache to get participant
					const quotedMsg = await this.recoverMsgFromCache(msgIdToQuote);
					if (quotedMsg) participant = quotedMsg.author || quotedMsg.from;
				}

				const target = participant ?? chatId; // Fallback
				const participantFmt = target.endsWith("@s.whatsapp.net")
					? target
					: `${target}@s.whatsapp.net`;

				payload.quoted = {
					messageId: msgIdToQuote,
					participant: participantFmt
				};
			}

			let endpoint = "";
			if (typeof content === "object" && content?.data && content?.mimetype) {
				content.isMessageMedia = true;
			}

			if (options.poll || content?.isPoll || content?.poll) {
				const poll = options.poll || (content?.isPoll ? content : content?.poll);
				endpoint = "/send/poll";
				payload.question =
					poll.question || poll.name || (typeof content === "string" && content ? content : "");
				payload.options = (poll.options || poll.pollOptions || [])
					.map((o) => String(o).trim())
					.filter(Boolean);
				const allowMultiple =
					poll.allowMultipleAnswers ??
					poll.options?.allowMultipleAnswers ??
					(poll.maxAnswer !== undefined ? poll.maxAnswer === 0 || poll.maxAnswer > 1 : false);
				payload.maxAnswer = allowMultiple ? 0 : 1;
				payload.hideVoters = Boolean(poll.hideVoters ?? poll.hideParticipantName ?? poll.anonimo);
				if (poll.endTime) {
					const endSec =
						typeof poll.endTime === "number"
							? poll.endTime > 1e11
								? Math.floor(poll.endTime / 1000)
								: Math.floor(poll.endTime)
							: poll.endTime instanceof Date
								? Math.floor(poll.endTime.getTime() / 1000)
								: 0;
					if (endSec > 0) {
						payload.endTime = endSec;
					}
				}
			} else if (typeof content === "string") {
				if (!GameReceiptDelivery.meta(options) && this.validURL(content)) {
					// Facilidade pra enviar mídia
					endpoint = "/send/media";
					payload.url = content;
					const detectedMime = mime.lookup(content.split("?")[0]) || "";
					const isGifUrl =
						content.split("?")[0].toLowerCase().endsWith(".gif") || detectedMime === "image/gif";
					payload.type = isGifUrl ? "gif" : (detectedMime.split("/")[0] ?? "document");

					// Se sendVideoAsGif estiver ativo ou for arquivo GIF, use "gif" para que a API Go
					// envie com GifPlayback=true (reprodução automática sem controles de vídeo)
					if (options.sendVideoAsGif || isGifUrl) {
						payload.type = "gif";
					}

					if (isGifUrl) {
						try {
							const mp4Buffer = await this.convertGifToMp4(content);
							const media = await this.createMediaFromBase64(
								mp4Buffer.toString("base64"),
								"video/mp4",
								"animation.mp4"
							);
							payload.url = media.url;
						} catch (convErr) {
							this.logger.error(
								`[sendMessage] Erro ao converter GIF URL para MP4: ${convErr.message}`
							);
						}
					}

					this.logger.debug(`[sendMessage] Content is URL! `, { endpoint, payload });
				} else if (options.linkPreview && /(https?:\/\/[^\s]+)/i.test(content)) {
					endpoint = "/send/link";
					payload.text = this.truncateText(content, maxChars, maxLines, maxCharRepeats);
				} else {
					endpoint = "/send/text";
					payload.text = this.truncateText(content, maxChars, maxLines, maxCharRepeats);
				}
			} else if (content.isMessageMedia || options.sendMediaAsSticker) {
				if (options.sendMediaAsSticker) {
					endpoint = "/send/sticker";
					if (!content.url && content.data) {
						let stickerData =
							typeof content.data === "string"
								? content.data.replace(/^data:[^;]+;base64,/, "")
								: content.data;
						let stickerMime = content.mimetype || "image/webp";
						if (!stickerMime.includes("webp")) {
							// ATENÇÃO: Esta conversão só ocorre se o mime NÃO for webp.
							// Se Stickers.js já processou corretamente, este bloco NÃO deve executar.
							// this.logger.warn(
							// 	`[sendMessage] ⚠️ Sticker com mime não-webp detectado (${stickerMime}) — conversão redundante sendo iniciada!`
							// );
							// const convStart = Date.now();
							try {
								if (stickerMime.startsWith("video/") || stickerMime === "image/gif") {
									stickerData = await this.convertToAnimatedWebP(content.data);
									stickerMime = "image/webp";
								} else {
									stickerData = await this.convertToSquareWebPImage(content.data);
									stickerMime = "image/webp";
								}
								// this.logger.warn(
								// 	`[sendMessage] ⚠️ Conversão redundante concluída em ${Date.now() - convStart}ms`
								// );
							} catch (convErr) {
								this.logger.warn(
									`[sendMessage] Erro ao padronizar mídia para WebP sticker: ${convErr.message}`
								);
							}
						} else {
							// this.logger.info(
							// 	`[sendMessage] ✓ Sticker já é WebP (${stickerMime}, ${((content.data.length * 3) / 4 / 1024).toFixed(1)} KB base64) — sem conversão adicional`
							// );
						}
						// const uploadStart = Date.now();
						const media = await this.createMediaFromBase64(
							stickerData,
							stickerMime,
							content.filename ? content.filename.replace(/\.[^/.]+$/, ".webp") : "sticker.webp"
						);
						// this.logger.info(`[sendMessage] Upload do sticker em ${Date.now() - uploadStart}ms`);
						payload.sticker = media.url;
					} else {
						payload.sticker = content.url ?? content.data;
					}

					const defaultAuthor = this.nomeExibir || this.nome || "Ravena";
					payload.sticker_author = options.stickerAuthor || defaultAuthor;
					payload.sticker_name = withStickerSignature(
						options.stickerName || payload.sticker_author
					);
					if (Array.isArray(options.stickerCategories) && options.stickerCategories.length > 0) {
						payload.emojis = options.stickerCategories;
					}

					if (options.stickerAudio) {
						const audioInput = options.stickerAudio;
						let audioUrl =
							typeof audioInput === "string" && audioInput.startsWith("http")
								? audioInput
								: audioInput?.url;
						const rawAudioData =
							typeof audioInput === "string" && !audioInput.startsWith("http")
								? audioInput
								: audioInput?.data;
						if (!audioUrl && rawAudioData) {
							const cleanAudioData = rawAudioData.replace(/^data:[^;]+;base64,/, "");
							const audioMime = audioInput?.mimetype || "audio/ogg";
							const audioFilename = audioInput?.filename || "sticker-audio.ogg";
							const uploadedAudio = await this.createMediaFromBase64(
								cleanAudioData,
								audioMime,
								audioFilename
							);
							audioUrl = uploadedAudio.url;
						}
						if (audioUrl) {
							endpoint = "/send/sticker/audio";
							payload.audio = audioUrl;
						}
					}
				} else {
					endpoint = "/send/media";

					const rawMime = typeof content.mimetype === "string" ? content.mimetype : "image/jpeg";
					const isGifFile =
						rawMime === "image/gif" ||
						(typeof content.filename === "string" &&
							content.filename.toLowerCase().endsWith(".gif")) ||
						(typeof content.data === "string" && content.data.startsWith("R0lGOD"));
					const isAnimatedWebp =
						rawMime === "image/webp" &&
						typeof content.data === "string" &&
						isAnimatedWebpBase64(content.data);
					const isAnimatedImage = isGifFile || isAnimatedWebp;
					let animatedConverted = false;
					let animatedConversionFailed = false;

					const toMp4Filename = (name) => {
						const base = name ? name.replace(/\.(gif|webp)$/i, "") : "animation";
						return base.toLowerCase().endsWith(".mp4") ? base : `${base}.mp4`;
					};

					// WhatsApp exige que GIFs/WebP animados sejam transmitidos como MP4 (H.264 / yuv420p) com GifPlayback=true.
					// Arquivos GIF89a puros enviados como VideoMessage causam placeholder cinza vazio que não carrega no app.
					if (isAnimatedImage && content.data) {
						try {
							const mp4Buffer = await this.convertGifToMp4(content.data);
							content.data = mp4Buffer.toString("base64");
							content.mimetype = "video/mp4";
							content.filename = toMp4Filename(content.filename);
							content.size = mp4Buffer.length;
							// A URL antiga aponta para os bytes originais (GIF/WebP): sem invalidar,
							// payload.url continuaria servindo o formato que o celular não anima.
							content.url = undefined;
							animatedConverted = true;
						} catch (convErr) {
							animatedConversionFailed = true;
							this.logger.error(
								`[sendMessage] Falha ao converter imagem animada para MP4: ${convErr.message}`
							);
						}
					} else if (isAnimatedImage && content.url) {
						try {
							const mp4Buffer = await this.convertGifToMp4(content.url);
							const media = await this.createMediaFromBase64(
								mp4Buffer.toString("base64"),
								"video/mp4",
								toMp4Filename(content.filename)
							);
							content.url = media.url;
							content.mimetype = "video/mp4";
							content.filename = media.filename;
							content.size = mp4Buffer.length;
							animatedConverted = true;
						} catch (convErr) {
							animatedConversionFailed = true;
							this.logger.error(
								`[sendMessage] Falha ao converter imagem animada (URL) para MP4: ${convErr.message}`
							);
						}
					}

					payload.url = content.url;
					if (!payload.url && content.data) {
						const media = await this.createMediaFromBase64(
							content.data,
							content.mimetype,
							content.filename
						);
						payload.url = media.url;
						if (options.sendMediaAsSticker) payload.sticker = media.url;
					}

					payload.caption = typeof options.caption === "string" ? options.caption : "";

					const currentMime =
						typeof content.mimetype === "string" ? content.mimetype : "image/jpeg";
					let mediaType = currentMime ? currentMime.split("/")[0] : "image";

					// Se for GIF/WebP animado convertido (ou sendVideoAsGif), use "gif" para que a API Go
					// envie com GifPlayback=true. Conversão falha degrada para imagem (frame) em vez de vídeo quebrado.
					if ((isAnimatedImage && animatedConverted) || options.sendVideoAsGif) {
						mediaType = "gif";
					} else if (isAnimatedImage && animatedConversionFailed) {
						mediaType = "image";
					}

					const cttSize =
						content.size ?? (await this.getFileSizeByURL(payload.url || content.url)) ?? 0;
					let urlPublica = process.env.BOT_DOMAIN_LOCAL
						? payload.url.replace(process.env.BOT_DOMAIN_LOCAL, process.env.BOT_DOMAIN)
						: payload.url;

					if (options.sendMediaAsDocument || cttSize > 60 * 1024 * 1024) {
						const isVideoMedia = mediaType === "video" || currentMime.startsWith("video");
						mediaType = "document";
						// Se arquivo no disco existir e for grande, sobe para o bucket downloads do HD secundário
						if (content.filePath && fs.existsSync(content.filePath)) {
							try {
								const cleanName = path.basename(content.filePath);
								const key = `attachments/${cleanName}`;
								await storageService.upload(fs.createReadStream(content.filePath), key, {
									bucket: storageService.bucketDownloads,
									mimetype: content.mimetype
								});
								const presigned = await storageService.getPresignedUrl(key, {
									bucket: storageService.bucketDownloads,
									shorten: true
								});
								if (presigned) {
									urlPublica = presigned;
								}
							} catch (s3Err) {
								this.logger.debug(
									`[sendMessage] Fallback para link local em vez do S3: ${s3Err.message}`
								);
							}
						}
						if (!payload.caption.includes("Link direto")) {
							payload.caption += `\n\n> 📥 Link direto (válido por 6h): ${urlPublica}`;
						}
						if (
							isVideoMedia &&
							!payload.caption.includes("Enviado como arquivo devido ao limite")
						) {
							payload.caption += `\n📂 Enviado como arquivo devido ao limite de tamanho para vídeos no WhatsApp`;
						}
					}

					let typeStr = mediaType.split("/")[0];
					if (!["image", "video", "gif", "audio", "document"].includes(typeStr)) {
						typeStr = "document";
					}
					payload.type = typeStr;
					payload.filename = typeof content.filename === "string" ? content.filename : "file";
				}
			} else if (content.isLocation) {
				endpoint = "/send/location";
				payload.latitude = content.latitude;
				payload.longitude = content.longitude;
				payload.name = content.name;
				payload.address = content.address;
			} else if (content.isContact) {
				endpoint = "/send/contact";
				payload.vcard = {
					fullName: content.name,
					phone: content.number
				};
				if (content.organization) {
					payload.vcard.organization = content.organization;
				}
			}

			if (options.mentionAll) {
				const allowedMentions = [];
				try {
					const chat = await this.getChatDetails(chatId);
					const participants = chat?.participants || [];
					for (const p of participants) {
						const pJid = p.id?._serialized || p.JID;
						const pPhone = p.phoneNumber || p.PhoneNumber;
						const pLid = p.lid || p.LID;
						const isIgnored =
							(pJid && this.isMentionIgnored(pJid, chatId)) ||
							(pPhone && this.isMentionIgnored(pPhone, chatId)) ||
							(pLid && this.isMentionIgnored(pLid, chatId));
						if (!isIgnored && pJid) {
							allowedMentions.push(pJid);
						}
					}
				} catch (err) {
					this.logger.warn(`[sendMessage] Erro ao filtrar mentionAll em ${chatId}:`, err);
				}

				if (allowedMentions.length > 0) {
					payload.mentionedJid = allowedMentions.join(",");
				}
			} else if (options.mentions) {
				const mentionsList = Array.isArray(options.mentions)
					? options.mentions
					: [options.mentions];
				const sanitizedMentions = mentionsList
					.filter((m) => !this.isMentionIgnored(m, chatId))
					.map((m) =>
						typeof m === "string" && !m.includes("@") && /^\d+$/.test(m) ? `${m}@s.whatsapp.net` : m
					);
				if (sanitizedMentions.length > 0) {
					payload.mentionedJid = sanitizedMentions.join(",");
				}
			}

			//this.logger.debug(`[sendMessage] '${endpoint}'`, { contentType: typeof content, content, payload });

			if (payload.number.includes("newsletter")) {
				this.logger.debug(`[sendMessage][NEWSLETTER] '${endpoint}'`, {
					contentType: typeof content,
					content,
					payload
				});
			}

			if (typeof payload.text === "string") {
				payload.text = this.truncateText(payload.text, maxChars, maxLines, maxCharRepeats);
			}
			if (typeof payload.caption === "string") {
				payload.caption = this.truncateText(payload.caption, maxChars, maxLines, maxCharRepeats);
			}

			// Anti-duplicação e hashing (janela de 24h)
			if (this.throttler) {
				this.throttler.applyAntiDuplicate(endpoint, payload);
			}

			let response;
			const executeSend = async () =>
				await this.throttler.enqueue(async () => {
					try {
						return await this.apiClient.post(endpoint, payload);
					} catch (postErr) {
						if (endpoint === "/send/link") {
							this.logger.warn(
								`[${this.id}] Falha ao enviar com link preview (/send/link), enviando via /send/text:`,
								postErr.message || postErr
							);
							return await this.apiClient.post("/send/text", payload);
						} else {
							throw postErr;
						}
					}
				}, 1.0);

			const isPvChat = this.pvSafetyService
				? this.pvSafetyService.isPvTarget(chatId)
				: Boolean(
						chatId &&
						typeof chatId === "string" &&
						!chatId.includes("@g.us") &&
						!chatId.includes("broadcast") &&
						!chatId.includes("newsletter")
					);
			const isStickerMsg = endpoint === "/send/sticker" || Boolean(options.sendMediaAsSticker);

			try {
				if (isPvChat && isStickerMsg && !options.skipPvStickerSpacing) {
					response = await this._enqueuePvStickerSpacing(chatId, executeSend);
				} else {
					response = await executeSend();
				}
			} catch (throttleErr) {
				if (throttleErr.message && throttleErr.message.startsWith("THROTTLE_TIMEOUT")) {
					this.logger.warn(
						`[${this.id}] [THROTTLE] Mensagem descartada por timeout na fila para ${chatId}`
					);
					throw throttleErr;
				}
				throw throttleErr;
			}
			this.loadReport.trackSentMessage(isGroup);

			const returnObj = {
				id: { _serialized: response.data?.Info?.ID ?? "unknown" },
				ack: 1,
				timestamp: Math.floor(Date.now() / 1000),
				_data: response,
				getInfo: () =>
					// Usado no StreamSystem pra saber se foi enviada
					({ delivery: [1], played: [1], read: [1] }),
				pin: (tempo) => {
					this.logger.info(
						`[${response?.data?.Info?.ID}] message.pin por ${tempo}ms: Não implementado`
					);
					return true;
				}
			};

			if (outboundChecksum) {
				this.outboundDedupCache.set(outboundChecksum, {
					status: "sent",
					timestamp: Date.now(),
					chatId,
					result: returnObj
				});
			}

			// Não bloqueia o retorno nem intercala no meio de respostas em várias partes:
			// agenda o vCard para depois da última mensagem enviada a este chat.
			if (this.pvSafetyService?.isPvTarget(chatId) && !options._isVcardFlow && !options.skipVcard) {
				this._queuePvVcardReminder(chatId, options);
			}

			return returnObj;
		} catch (error) {
			// Bloqueio de PV já foi logado como warn; não é falha de envio
			if (PvSafetyService.isColdBlockedError(error)) {
				throw error;
			}

			if (outboundChecksum) {
				const isTimeoutError =
					error?.code === "ECONNABORTED" ||
					error?.code === "ETIMEDOUT" ||
					/timeout/i.test(String(error?.message || ""));
				if (isTimeoutError) {
					this.outboundDedupCache.set(outboundChecksum, {
						status: "timed_out",
						timestamp: Date.now(),
						chatId
					});
				} else {
					this.outboundDedupCache.delete(outboundChecksum);
				}
			}

			if (chatId && chatId.includes("@g.us") && isNotInGroupError(error)) {
				this.logger.warn(
					`[${this.id}] Falha enviando mensagem para ${chatId}: bot não participa do grupo. Marcando como fora do grupo.`
				);
				await this.markNotInGroup(chatId);
				error.notInGroup = true;
			}

			this.logger.error(`[${this.id}] Error sending message:`, error);
			throw error;
		}
	}

	async _handleGroupParticipantsUpdate(groupData) {
		// groupData: { JID, Join: [], Leave: [], Promote: [], Demote: [] }
		//this.logger.debug(`[_handleGroupParticipantsUpdate] `, groupData);
		const groupId = groupData.JID;
		if (this.groupCache && groupId && !groupData?._raw) {
			this.groupCache.delete(groupId);
		}

		// Helper to process actions
		const processAction = async (groupData, participants, action) => {
			if (!participants || !participants.length) return;

			const isJoinEvent = action === "add" || action === "join";
			const isLeaveEvent = action === "remove" || action === "leave";
			const groupDetails = await this.getChatDetails(
				groupId,
				isLeaveEvent && !this.isParticipating(groupId) ? { bypassSkipList: true } : {}
			);
			const groupName = groupDetails?.name ?? groupId;

			// Pré-aquece participantes e remetente em um único lote de /user/info (evita rajadas 429)
			await this.prefetchContactsDetails([...participants, groupData.Sender, groupData.SenderPN]);

			// Resolve o responsável uma única vez fora do laço de participantes
			const contactResp =
				(groupData.Sender ? await this.getContactDetails(groupData.Sender) : null) ??
				(groupData.SenderPN ? await this.getContactDetails(groupData.SenderPN) : null);

			for (const participant of participants) {
				// participant is JID string
				const contact = await this.getContactDetails(participant);

				let participantPhone = null;
				if (participant && (participant.endsWith("@lid") || participant.includes("@lid"))) {
					const resolvedPn = this.getPnFromLid(participant, groupDetails);
					if (resolvedPn && typeof resolvedPn === "string" && !resolvedPn.includes("@lid")) {
						participantPhone = resolvedPn;
					}
				}

				const isParticipantBot =
					Boolean(groupData.isBotJoining) ||
					Boolean(groupDetails?.isBotJoining) ||
					(this.phoneNumber && PhoneUtils.isSamePhone(participant, this.phoneNumber)) ||
					(this.myLid &&
						(PhoneUtils.isSamePhone(participant, this.myLid) ||
							participant.includes(this.myLid))) ||
					(participantPhone &&
						this.phoneNumber &&
						PhoneUtils.isSamePhone(participantPhone, this.phoneNumber));

				const eventData = {
					group: {
						id: groupId,
						name: groupName,
						notInGroup: groupDetails.notInGroup,
						fromSkipList: Boolean(groupDetails.fromSkipList),
						isBotJoining: isJoinEvent ? isParticipantBot : false,
						isCommunity: groupData.isCommunity ?? groupData.IsParent ?? groupDetails.isCommunity,
						isAnnounce: groupData.isAnnounce ?? groupData.IsAnnounce ?? groupDetails.isAnnounce
					},
					isCommunity: groupData.isCommunity ?? groupData.IsParent ?? groupDetails.isCommunity,
					isAnnounce: groupData.isAnnounce ?? groupData.IsAnnounce ?? groupDetails.isAnnounce,
					isBotJoining: isJoinEvent ? isParticipantBot : false,
					isBotLeaving: isLeaveEvent ? isParticipantBot : false,
					user: {
						id: participant,
						name: contact?.name ?? participant.split("@")[0],
						phoneNumber: participantPhone || contact?.number || undefined
					},
					responsavel: {
						id: groupData.SenderPN,
						name: contactResp?.name ?? groupData.SenderPN?.split("@")[0]
					},
					action,
					origin: { getChat: async () => await this.getChatDetails(groupId) }
				};

				if (action === "add" || action === "join") {
					if (this.eventHandler?.onGroupJoin) this.eventHandler.onGroupJoin(this, eventData);
				} else if (action === "remove" || action === "leave") {
					if (this.eventHandler?.onGroupLeave) this.eventHandler.onGroupLeave(this, eventData);
				} else if (action === "promote") {
					if (this.eventHandler?.onGroupPromote) this.eventHandler.onGroupPromote(this, eventData);
				} else if (action === "demote") {
					if (this.eventHandler?.onGroupDemote) this.eventHandler.onGroupDemote(this, eventData);
				}
			}
		};

		await processAction(groupData, groupData.Join, "add");
		await processAction(groupData, groupData.Leave, "remove");
		await processAction(groupData, groupData.Promote, "promote");
		await processAction(groupData, groupData.Demote, "demote");
	}

	async listGroups() {
		try {
			const grupos = await this.apiClient.get(`/group/list`);
			//this.logger.debug(`[listGroups][${this.instanceName}]`, { grupos: JSON.stringify(grupos, null, "\t").substring(0,300) });

			return grupos.data;
		} catch (e) {
			this.logger.warn(`[listGroups] Erro listando grupos`, e);
		}
	}

	async clearChat(chatJid, deleteMedia = false) {
		try {
			this.logger.info(
				`[clearChat][${this.instanceName}] Limpando mensagens em '${chatJid}' (deleteMedia: ${deleteMedia})`
			);
			return await this.apiClient.post("/chat/clear", {
				chat: chatJid,
				deleteMedia: Boolean(deleteMedia)
			});
		} catch (e) {
			this.logger.error(`[clearChat][${this.instanceName}] Erro ao limpar chat '${chatJid}':`, e);
			throw e;
		}
	}

	async deleteChat(chatJid, deleteMedia = false) {
		try {
			this.logger.info(
				`[deleteChat][${this.instanceName}] Apagando conversa '${chatJid}' (deleteMedia: ${deleteMedia})`
			);
			return await this.apiClient.post("/chat/delete", {
				chat: chatJid,
				deleteMedia: Boolean(deleteMedia)
			});
		} catch (e) {
			this.logger.error(`[deleteChat][${this.instanceName}] Erro ao apagar chat '${chatJid}':`, e);
			throw e;
		}
	}

	leaveGroup(groupJid) {
		try {
			this.logger.debug(`[leaveGroup][${this.instanceName}] '${groupJid}'`);
			if (this.groupCache && groupJid) this.groupCache.delete(groupJid);
			this.apiClient.post(`/group/leave`, { groupJid });
		} catch (e) {
			this.logger.warn(`[leaveGroup] Erro saindo do grupo '${groupJid}'`, e);
		}
	}

	async removeFromGroup(groupJid, participants) {
		try {
			this.logger.info(
				`[removeFromGroup][${this.instanceName}] Removendo ${participants.length} do grupo ${groupJid}`
			);
			if (this.groupCache && groupJid) this.groupCache.delete(groupJid);
			return await this.apiClient.post(`/group/participant`, {
				groupJid,
				action: "remove",
				participants: Array.isArray(participants) ? participants : [participants]
			});
		} catch (e) {
			this.logger.error(
				`[removeFromGroup][${this.instanceName}] Erro ao remover participantes:`,
				e
			);
		}
	}

	async addToGroup(groupJid, participants) {
		try {
			this.logger.info(
				`[addToGroup][${this.instanceName}] Adicionando ${participants.length} ao grupo ${groupJid}`
			);
			if (this.groupCache && groupJid) this.groupCache.delete(groupJid);
			return await this.apiClient.post(`/group/participant`, {
				groupJid,
				action: "add",
				participants: Array.isArray(participants) ? participants : [participants]
			});
		} catch (e) {
			this.logger.error(`[addToGroup][${this.instanceName}] Erro ao adicionar participantes:`, e);
		}
	}

	async removeFromCommunity(communityJid, participants) {
		try {
			this.logger.info(
				`[removeFromCommunity][${this.instanceName}] Removendo ${participants.length} da comunidade ${communityJid}`
			);
			// Na Whatsgo, para remover uma PESSOA da comunidade, removemos ela do grupo de anúncios (que tem o JID da comunidade)
			return await this.removeFromGroup(communityJid, participants);
		} catch (e) {
			this.logger.error(
				`[removeFromCommunity][${this.instanceName}] Erro ao remover da comunidade:`,
				e
			);
		}
	}

	async promoteInGroup(groupJid, participants) {
		try {
			this.logger.info(
				`[promoteInGroup][${this.instanceName}] Promovendo ${participants.length} no grupo ${groupJid}`
			);
			return await this.apiClient.post(`/group/participant`, {
				groupJid,
				action: "promote",
				participants: Array.isArray(participants) ? participants : [participants]
			});
		} catch (e) {
			this.logger.error(
				`[promoteInGroup][${this.instanceName}] Erro ao promover participantes:`,
				e
			);
			throw e;
		}
	}

	async demoteInGroup(groupJid, participants) {
		try {
			this.logger.info(
				`[demoteInGroup][${this.instanceName}] Rebaixando ${participants.length} no grupo ${groupJid}`
			);
			return await this.apiClient.post(`/group/participant`, {
				groupJid,
				action: "demote",
				participants: Array.isArray(participants) ? participants : [participants]
			});
		} catch (e) {
			this.logger.error(`[demoteInGroup][${this.instanceName}] Erro ao rebaixar participantes:`, e);
			throw e;
		}
	}

	async pinMessage(chatId, messageId, participant = null, fromMe = false, type = "pin") {
		try {
			this.logger.info(
				`[pinMessage][${this.instanceName}] Fixando mensagem ${messageId} no chat ${chatId} (type: ${type})`
			);
			return await this.apiClient.post(`/message/pin`, {
				chat: chatId,
				messageId,
				fromMe: Boolean(fromMe),
				participant: participant || undefined,
				type
			});
		} catch (e) {
			this.logger.error(`[pinMessage][${this.instanceName}] Erro ao fixar mensagem:`, e);
			throw e;
		}
	}

	logMsgToGrupo(msg, extra = false) {
		if (this.grupoLogs && msg) {
			this.logger.info(`[logMsgToGrupo] ${msg}`, extra);
			this.sendMessage(this.grupoLogs, msg).catch((err) => {
				this.logger.warn(
					`[logMsgToGrupo] Falha ao enviar log para ${this.grupoLogs}:`,
					err?.message || err
				);
			});
		}
	}

	async acceptInviteCode(inviteCode) {
		try {
			this.logger.debug(`[acceptInviteCode][${this.instanceName}] '${inviteCode}'`);
			const resp = await this.apiClient.post(`/group/join`, { code: inviteCode });

			return { accepted: true };
		} catch (e) {
			this.logger.warn(
				`[acceptInviteCode][${this.instanceName}] Erro aceitando invite para '${inviteCode}'`,
				{ e }
			);
			return { accepted: false, error: e.data?.error ?? "Erro aceitando invite" };
		}
	}

	/**
	 * Aceita um convite de administrador de canal (Newsletter)
	 * @param {string} canalJid
	 * @returns {Promise<any>}
	 */
	async acceptNewsletterAdminInvite(canalJid) {
		if (!canalJid) {
			throw new Error("JID do canal é obrigatório para aceitar o convite de admin.");
		}
		let cleanJid = canalJid.trim();
		if (!cleanJid.endsWith("@newsletter")) {
			cleanJid = `${cleanJid}@newsletter`;
		}
		this.logger.info(
			`[acceptNewsletterAdminInvite][${this.instanceName}] Aceitando convite de admin para o canal: ${cleanJid}`
		);
		const resp = await this.apiClient.post("/newsletter/accept-admin-invite", { jid: cleanJid });
		return resp;
	}

	async inviteInfo(inviteCode) {
		try {
			this.logger.debug(`[inviteInfo][${this.instanceName}] '${inviteCode}'`);

			let inviteLink = inviteCode;
			if (!inviteCode.includes("chat.whatsapp.com")) {
				inviteLink = `https://chat.whatsapp.com/${inviteCode}`;
			}

			const response = await this.apiClient.post(`/group/invite-info`, { code: inviteLink });

			// The API returns { data: { ... }, message: "success" }
			// We return the inner data which contains the group info
			return response?.data;
		} catch (e) {
			this.logger.warn(`[inviteInfo] Erro pegando invite info para '${inviteCode}'`, e);
			throw e;
		}
	}

	/**
	 * Altera o nome/título de um grupo no WhatsApp via whatsgoapi
	 * @param {string} groupId
	 * @param {string} title
	 * @returns {Promise<boolean>}
	 */
	async setGroupName(groupId, title) {
		if (!groupId || !title) return false;
		try {
			await this.apiClient.post("/group/name", { groupJid: groupId, name: title });
			if (this.groupCache) this.groupCache.delete(groupId);
			return true;
		} catch (err) {
			this.logger.error(`[setGroupName] Erro ao alterar título de ${groupId}:`, err);
			throw err;
		}
	}

	async setGroupSubject(groupId, title) {
		return await this.setGroupName(groupId, title);
	}

	_buildAndCacheGroupInfo(groupInfo, fallbackChatId = null) {
		const chatId = groupInfo?.JID || fallbackChatId;
		if (!groupInfo || !chatId) return null;

		const participants = Array.isArray(groupInfo.Participants) ? groupInfo.Participants : [];
		participants.forEach((p) => {
			const pJid = p.JID || p.id?._serialized;
			const pLid = p.LID || p.lid;
			const pPhone = p.PhoneNumber || p.phoneNumber;
			if (pLid && pPhone) {
				const cleanPhone = String(pPhone).split("@")[0].replace(/\D/g, "");
				const cleanLid = String(pLid).split("@")[0].replace(/\D/g, "");
				if (cleanPhone && cleanLid && this.lidToPnCache) {
					this.lidToPnCache.set(cleanLid, cleanPhone);
					this.lidToPnCache.set(`${cleanLid}@lid`, cleanPhone);
					this.lidToPnCache.set(String(pLid), cleanPhone);
				}
			}
			if (pLid) {
				this.cacheManager.putContactInCache({ id: { _serialized: pJid }, lid: pLid });
			}
			if (
				this.phoneNumber &&
				(PhoneUtils.matchesParticipant(p, this.phoneNumber) ||
					(pJid && pJid.includes(this.phoneNumber)))
			) {
				this.myLid = pLid;
			}
		});

		const chatResult = {
			id: { _serialized: chatId },
			name: groupInfo.Name ?? chatId,
			isGroup: true,
			isCommunity: groupInfo.IsParent,
			isAnnounce: groupInfo.IsAnnounce,
			linkedParentJid: groupInfo.LinkedParentJID,
			notInGroup: false,
			isParticipating: true,
			groupMetadata: { desc: groupInfo.Topic },
			participants: participants.map((p) => ({
				id: { _serialized: p.JID || p.id?._serialized },
				isAdmin: p.IsAdmin,
				isSuperAdmin: p.IsSuperAdmin,
				phoneNumber: p.PhoneNumber,
				lid: p.LID
			})),
			_raw: groupInfo,

			// Métodos do wwebjs
			setSubject: async (title) => await this.setGroupName(chatId, title),
			addParticipants: async (parts) => await this.addToGroup(chatId, parts),
			removeParticipants: async (parts) => await this.removeFromGroup(chatId, parts),
			fetchMessages: async (limit = 30) => false,
			setMessagesAdminsOnly: async (adminOnly) => {
				try {
					const response = await this.apiClient.post(`/group/announce`, {
						groupJid: chatId,
						announce: adminOnly
					});
					return response.data;
				} catch (err) {
					this.logger.error(`[chat] setMessagesAdminsOnly failed:`, err);
					throw err;
				}
			},
			setPicture: async (picture) => await this.setGroupPhoto(chatId, picture)
		};

		if (this.groupCache) {
			this.groupCache.set(chatId, chatResult);
		}
		if (this.groupFallbackCache) {
			this.groupFallbackCache.set(chatId, chatResult);
		}

		return chatResult;
	}

	async getChatDetails(chatId, options = {}) {
		if (!chatId) return null;

		if (chatId.includes("@g.us") && !options?.bypassSkipList && !this.isParticipating(chatId)) {
			this.logger.info(
				`[getChatDetails] Skipping fetch for ${chatId} as it is in skipGroupInfo list.`
			);
			return {
				id: { _serialized: chatId },
				name: chatId,
				isGroup: true,
				notInGroup: true,
				fromSkipList: true,
				isParticipating: false,
				participants: [],
				setSubject: async (title) => await this.setGroupName(chatId, title)
			};
		}

		if (chatId.includes("@g.us") && !options?.forceRefresh && this.groupCache) {
			const cached = this.groupCache.get(chatId);
			if (cached) {
				return cached;
			}
		}

		try {
			if (chatId.includes("@g.us")) {
				const groupInfoResponse = await this.apiClient.post("/group/info", { groupJid: chatId });
				const groupInfo = groupInfoResponse.data;

				if (groupInfo) {
					if (options?.bypassSkipList && !this.isParticipating(chatId)) {
						await this.markInGroup(chatId);
					}
					return this._buildAndCacheGroupInfo(groupInfo, chatId);
				}
			} else {
				const contact = await this.getContactDetails(chatId);
				return {
					id: { _serialized: chatId },
					name: contact?.name ?? chatId,
					isGroup: false
				};
			}
		} catch (e) {
			if (this.groupCache && chatId.includes("@g.us")) {
				this.groupCache.delete(chatId);
			}
			if (e.status === 500 && e.data?.error === "that group does not exist") {
				if (this.groupFallbackCache && chatId.includes("@g.us")) {
					this.groupFallbackCache.delete(chatId);
				}
				this.logger.warn(
					`[getChatDetails] Group ${chatId} does not exist (status 500). Adding to skip list.`
				);
				await this.markNotInGroup(chatId);
				return {
					id: { _serialized: chatId },
					name: chatId,
					isGroup: true,
					notInGroup: true,
					isParticipating: false,
					participants: [],
					setSubject: async (title) => await this.setGroupName(chatId, title)
				};
			} else {
				if (isNotInGroupError(e)) {
					if (this.groupFallbackCache && chatId.includes("@g.us")) {
						this.groupFallbackCache.delete(chatId);
					}
					this.logger.info(`[getChatDetails] Error fetching ${chatId}, bot não está no grupo`);
					await this.markNotInGroup(chatId);
					return {
						id: { _serialized: chatId },
						name: chatId,
						isGroup: true,
						notInGroup: true,
						isParticipating: false,
						participants: [],
						setSubject: async (title) => await this.setGroupName(chatId, title)
					};
				}

				// Fallback cache de 12 horas: usado APENAS se a consulta em tempo real falhou
				if (this.groupFallbackCache && chatId.includes("@g.us")) {
					const fallbackChat = this.groupFallbackCache.get(chatId);
					if (fallbackChat) {
						this.logger.warn(
							`[getChatDetails] Falha ao obter dados ao vivo do grupo '${chatId}': ${e.message || e}. Usando cache de fallback (12h).`
						);
						return fallbackChat;
					}
				}

				this.logger.error(`[getChatDetails] Error fetching ${chatId}`, e);
			}
		}
		return {
			id: { _serialized: chatId },
			name: chatId,
			isGroup: chatId.includes("@g.us"),
			notInGroup: !this.isParticipating(chatId),
			fromSkipList: chatId.includes("@g.us") && !this.isParticipating(chatId),
			isParticipating: this.isParticipating(chatId),
			participants: [],
			setSubject: chatId.includes("@g.us")
				? async (title) => await this.setGroupName(chatId, title)
				: undefined
		};
	}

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
			//this.logger.info(`[SkipGroups] Loaded ${this.skipGroupInfo.length} skipped groups for bot ${this.id}.`);
		} catch (error) {
			this.logger.error(`[SkipGroups] Error loading skip groups:`, error);
			this.skipGroupInfo = [];
		}
	}

	async _saveSkipGroupInfo() {
		// Deprecated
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

	/**
	 * Verifica se o bot participa do grupo (não está na lista de skip).
	 * @param {string} groupId
	 * @returns {boolean}
	 */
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

	/**
	 * Marca que este bot não participa do grupo.
	 * Adiciona à skip list persistente e atualiza group.botNotInGroup no banco.
	 * @param {string} groupId
	 */
	async markNotInGroup(groupId) {
		if (!groupId) return;
		if (this.isSystemGroup(groupId)) {
			this.logger.warn(`[${this.id}] Ignorando markNotInGroup para grupo de sistema: ${groupId}`);
			return;
		}
		if (this.groupFallbackCache) {
			this.groupFallbackCache.delete(groupId);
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
						this.logger.info(`[${this.id}] Marcado botNotInGroup no banco para o grupo ${groupId}`);
					}
				}
			}
		} catch (error) {
			this.logger.error(
				`[${this.id}] Erro ao persistir markNotInGroup no banco para ${groupId}:`,
				error
			);
		}
	}

	/**
	 * Marca que este bot participa do grupo.
	 * Remove da skip list persistente e atualiza group.botNotInGroup no banco.
	 * @param {string} groupId
	 */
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
					this.logger.info(`[${this.id}] Removido botNotInGroup no banco para o grupo ${groupId}`);
				}
			}
		} catch (error) {
			this.logger.error(
				`[${this.id}] Erro ao persistir markInGroup no banco para ${groupId}:`,
				error
			);
		}
	}

	async fetchPushNameFromCache(id) {
		return await this.cacheManager.getPushnameFromCache(id);
	}

	_isRateLimitError(err) {
		if (!err) return false;
		const status = err?.response?.status ?? err?.status;
		if (status === 429) return true;
		const payload =
			typeof err?.response?.data === "string"
				? err.response.data
				: JSON.stringify(err?.response?.data || "");
		const msg = `${err?.message || ""} ${payload}`.toLowerCase();
		return msg.includes("429") || msg.includes("rate-overlimit") || msg.includes("rate limit");
	}

	_isUserInfoCircuitOpen() {
		return Date.now() < (this.userInfoCircuitOpenUntil || 0);
	}

	_tripUserInfoCircuit() {
		const now = Date.now();
		const wasOpen = now < (this.userInfoCircuitOpenUntil || 0);
		const cooldownMs = this.userInfoCircuitCooldownMs || 60000;
		this.userInfoCircuitOpenUntil = now + cooldownMs;
		if (!wasOpen) {
			this.logger?.warn(
				`[${this.id}] Disjuntor de /user/info aberto por ${Math.round(cooldownMs / 1000)}s após rate limit (429).`
			);
		}
	}

	_buildContactObject(id, prefetchedName, info = null) {
		const isLid = id.endsWith("@lid");
		const jidCom = isLid ? id : `${id.split("@")[0]}@s.whatsapp.net`;
		return {
			id: { _serialized: id },
			number: isLid ? null : id.split("@")[0],
			lid: info?.LID ?? (isLid ? id : null),
			name: info?.VerifiedName ?? prefetchedName ?? id.split("@")[0],
			picture: info?.PictureID,
			block: async () => await this.setCttBlockStatus(id, "block"),
			unblock: async () => await this.setCttBlockStatus(id, "unblock"),
			getCommonGroups: async () => {
				try {
					const response = await this.apiClient.post(`/chat/commonGroups`, { jid: jidCom });
					return response.data || [];
				} catch (e) {
					this.logger.error(`[getCommonGroups] Error fetching common groups for ${jidCom}`, e);
					return [];
				}
			}
		};
	}

	/**
	 * Busca detalhes de múltiplos contatos em lote (um único POST /user/info por chunk),
	 * populando o userCache e o cacheManager para evitar rajadas sequenciais.
	 * @param {Array<string>} ids
	 * @param {number} [chunkSize=50]
	 * @returns {Promise<number>} Quantidade de contatos buscados via rede
	 */
	async prefetchContactsDetails(ids, chunkSize = 50) {
		if (!Array.isArray(ids) || ids.length === 0) return 0;
		if (this._isUserInfoCircuitOpen()) {
			telemetry.setAttrs({ "ravena.whatsapp.user_info.circuit_open": true });
			return 0;
		}

		// Mapeia numberToFetch -> lista de ids originais que pediram esse número
		const toFetchMap = new Map();
		for (const rawId of ids) {
			if (!rawId || typeof rawId !== "string") continue;
			const id = rawId.trim();
			if (!id || id.endsWith("@g.us") || id.endsWith("@lid") || id === this.phoneNumber) continue;

			const num = id.split("@")[0];
			if (this.userCache && (this.userCache.get(id) || (num && this.userCache.get(num)))) {
				continue;
			}

			let cacheName = null;
			try {
				const cacheObj = await this.fetchPushNameFromCache(id);
				cacheName = cacheObj?.pushName ?? cacheObj;
			} catch (e) {
				// Ignore
			}
			if (cacheName) {
				if (this.userCache) {
					const cachedObj = this._buildContactObject(id, cacheName);
					this.userCache.set(id, cachedObj);
					if (cachedObj.number && cachedObj.number !== id) {
						this.userCache.set(cachedObj.number, cachedObj);
					}
				}
				continue;
			}

			const numberToFetch = id.includes("@") ? `${num}@s.whatsapp.net` : id;
			if (!toFetchMap.has(numberToFetch)) {
				toFetchMap.set(numberToFetch, new Set());
			}
			toFetchMap.get(numberToFetch).add(id);
		}

		const numbers = [...toFetchMap.keys()];
		if (numbers.length === 0) return 0;

		let fetchedCount = 0;
		const negTtl = this.userInfoNegativeCacheTtlMs || 60000;

		for (let i = 0; i < numbers.length; i += chunkSize) {
			if (this._isUserInfoCircuitOpen()) break;
			const chunk = numbers.slice(i, i + chunkSize);

			try {
				const infoResponse = await telemetry.withSpan(
					"whatsapp user_info.batch",
					{
						attributes: {
							"ravena.whatsapp.batch_size": chunk.length
						}
					},
					() => this.apiClient.post("/user/info", { number: chunk })
				);

				const usersMap = infoResponse?.data?.Users || {};
				fetchedCount += chunk.length;

				for (const numberToFetch of chunk) {
					const info = usersMap[numberToFetch] || null;
					const origIds = toFetchMap.get(numberToFetch);
					for (const origId of origIds) {
						const contactObj = this._buildContactObject(origId, undefined, info);
						if (info && this.cacheManager?.putPushnameInCache) {
							this.cacheManager.putPushnameInCache({ id: origId, pushName: contactObj.name });
							this.cacheManager.putPushnameInCache({
								id: numberToFetch,
								pushName: contactObj.name
							});
						}
						if (this.userCache) {
							this.userCache.set(origId, contactObj);
							if (contactObj.number && contactObj.number !== origId) {
								this.userCache.set(contactObj.number, contactObj);
							}
						}
					}
				}
			} catch (e) {
				if (this._isRateLimitError(e)) {
					this._tripUserInfoCircuit();
				}
				// Negative cache temporário para evitar retentativas imediatas no mesmo lote
				if (this.userCache) {
					for (const numberToFetch of chunk) {
						const origIds = toFetchMap.get(numberToFetch);
						for (const origId of origIds) {
							const fallbackObj = this._buildContactObject(origId);
							this.userCache.set(origId, fallbackObj, negTtl);
							if (fallbackObj.number && fallbackObj.number !== origId) {
								this.userCache.set(fallbackObj.number, fallbackObj, negTtl);
							}
						}
					}
				}
				break;
			}
		}

		return fetchedCount;
	}

	async getContactDetails(id, prefetchedName, cacheDurationHours = 12) {
		if (!id) return null;

		if (id.endsWith("@g.us")) {
			if (!this.isParticipating(id)) {
				return {
					id: { _serialized: id },
					name: id,
					isGroup: true,
					notInGroup: true,
					isParticipating: false,
					participants: []
				};
			}
			return await this.getChatDetails(id);
		}

		if (id === this.phoneNumber) {
			return {
				id: { _serialized: id },
				name: this.instanceName,
				number: this.phoneNumber,
				lid: this.phoneNumber,
				picture: ""
			};
		}

		const isLid = id.endsWith("@lid");
		const pureNum = id.split("@")[0];

		if (this.userCache && !isLid) {
			const cachedUser = this.userCache.get(id) || (pureNum ? this.userCache.get(pureNum) : null);
			if (cachedUser) {
				return cachedUser;
			}
		}

		const returnData = this._buildContactObject(id, prefetchedName);

		let cacheName;
		try {
			const cacheObj = await this.fetchPushNameFromCache(id);
			cacheName = cacheObj?.pushName ?? cacheObj;
			returnData.name = cacheName ?? returnData.name;
		} catch (e) {
			// Ignore
		}

		let failedNetworkFetch = false;
		const negTtl = this.userInfoNegativeCacheTtlMs || 60000;

		try {
			if (!cacheName && !isLid) {
				if (this._isUserInfoCircuitOpen()) {
					telemetry.setAttrs({ "ravena.whatsapp.user_info.circuit_open": true });
					failedNetworkFetch = true;
				} else {
					// Não tem cache e não é LID
					let numberToFetch = id;
					if (numberToFetch.includes("@")) {
						numberToFetch = numberToFetch.split("@")[0] + "@s.whatsapp.net";
					}
					const infoResponse = await this.apiClient.post("/user/info", { number: [numberToFetch] });
					const info = infoResponse.data?.Users?.[numberToFetch];

					if (info) {
						returnData.name = info.VerifiedName ?? returnData.name;
						returnData.lid = info.LID;
						returnData.picture = info.PictureID;

						this.cacheManager.putPushnameInCache({ id, pushName: returnData.name });
						this.cacheManager.putPushnameInCache({ id: numberToFetch, pushName: returnData.name });
					}
				}
			}
		} catch (e) {
			failedNetworkFetch = true;
			if (this._isRateLimitError(e)) {
				this._tripUserInfoCircuit();
			}
		}

		if (this.userCache) {
			const ttlOverride = failedNetworkFetch ? negTtl : undefined;
			this.userCache.set(id, returnData, ttlOverride);
			if (returnData.number && returnData.number !== id) {
				this.userCache.set(returnData.number, returnData, ttlOverride);
			}
		}

		return returnData;
	}

	async sendReaction(chatId, messageId, reaction) {
		if (chatId && chatId.includes("@g.us") && !this.isParticipating(chatId)) {
			this.logger.warn(
				`[${this.id}] Ignorando sendReaction para ${chatId}: bot não participa deste grupo.`
			);
			return false;
		}

		try {
			// Throttling progressivo de saída (peso 1/3 = reação)
			await this.throttler.enqueue(
				async () =>
					await this.apiClient.post("/message/react", {
						number: chatId,
						reaction,
						id: messageId,
						fromMe: false
					}),
				1 / 3
			);
			return true;
		} catch (e) {
			if (e.message && e.message.startsWith("THROTTLE_TIMEOUT")) {
				this.logger.warn(
					`[${this.id}] [THROTTLE] Reação descartada por timeout na fila para ${chatId}`
				);
				return false; // Reação descartada silenciosamente
			}
			if (chatId && chatId.includes("@g.us") && isNotInGroupError(e)) {
				await this.markNotInGroup(chatId);
			}
			this.logger.error(`[sendReaction] Error`, e);
			return false;
		}
	}

	/**
	 * Vota em uma enquete no WhatsApp
	 * @param {string} chatId - JID da conversa (grupo ou PV)
	 * @param {string} pollId - ID da mensagem da enquete
	 * @param {string} pollSender - Remetente da enquete
	 * @param {Array<string>|string} selectedOptions - Opção(ões) para votar
	 * @param {boolean} [fromMe=false] - Se a enquete foi criada pelo próprio bot
	 * @returns {Promise<boolean>}
	 */
	async votePoll(chatId, pollId, pollSender, selectedOptions, fromMe = false) {
		if (chatId && chatId.includes("@g.us") && !this.isParticipating(chatId)) {
			this.logger.warn(
				`[${this.id}] Ignorando votePoll para ${chatId}: bot não participa deste grupo.`
			);
			return false;
		}

		try {
			const optionsList = Array.isArray(selectedOptions) ? selectedOptions : [selectedOptions];
			const actualPollId = this.getActualMsgId(pollId);
			let normalizedSender = pollSender || chatId;
			if (normalizedSender && !normalizedSender.includes("@")) {
				normalizedSender = `${normalizedSender}@s.whatsapp.net`;
			}

			await this.apiClient.post("/send/poll/vote", {
				number: chatId,
				pollId: actualPollId,
				pollSender: normalizedSender,
				selectedOptions: optionsList,
				fromMe: Boolean(fromMe),
				delay: 0
			});
			return true;
		} catch (e) {
			if (chatId && chatId.includes("@g.us") && isNotInGroupError(e)) {
				await this.markNotInGroup(chatId);
			}
			this.logger.error(
				`[votePoll] Erro ao votar na enquete ${pollId} em ${chatId}:`,
				e.message || e
			);
			return false;
		}
	}

	async deleteMessageByKey(key) {
		this.logger.debug(
			`[deleteMessageByKey] ${key.participant} in ${key.remoteJid}, id ${key.id}  `
		);
		return await this.apiClient.post("/message/delete", {
			chat: key.remoteJid,
			messageId: key.id,
			fromMe: key.fromMe ?? true,
			participant: key.participant
		});
	}

	/**
	 * Edita uma mensagem de texto enviada anteriormente pelo bot
	 * @param {string} chat - JID do chat
	 * @param {string} messageId - ID da mensagem a ser editada
	 * @param {string} text - Novo conteúdo de texto da mensagem
	 * @returns {Promise<any>}
	 */
	async editMessage(chat, messageId, text) {
		const actualId =
			typeof this.getActualMsgId === "function" ? this.getActualMsgId(messageId) : messageId;
		this.logger.debug(`[editMessage] ${actualId} in ${chat}`);
		return await this.apiClient.post("/message/edit", {
			chat,
			messageId: actualId,
			message: text
		});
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
			matches(this.grupoAnuncios) ||
			this.isDossieGroup(groupId)
		);
	}

	/**
	 * Verifica se um chat/grupo é o grupo de dossiês do bot
	 * @param {string} groupId - ID do grupo a verificar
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

	getLidFromPn(PN, chat) {
		if (!PN) return "";
		const participants = chat?.Participants || chat?.participants || [];

		// 1. Tenta achar nos participantes do chat usando PhoneUtils
		const found = participants.find((p) => PhoneUtils.matchesParticipant(p, PN));
		if (found) {
			return found.LID || found.lid || found.phoneNumber || found.PhoneNumber || PN;
		}

		// 2. Fallback: Se for o próprio bot e já temos this.myLid, retorna
		if (this.myLid && PhoneUtils.isSamePhone(PN, this.phoneNumber)) {
			return this.myLid;
		}

		// 3. Fallback no cache reverso lidToPnCache
		if (this.lidToPnCache) {
			const variants = PhoneUtils.getPhoneVariants(PN);
			for (const variant of variants) {
				for (const [lidKey, phoneVal] of this.lidToPnCache.entries()) {
					if (PhoneUtils.cleanPhone(phoneVal) === variant) {
						return lidKey;
					}
				}
			}
		}

		return PN;
	}

	getPnFromLid(lid, chat) {
		if (!lid) return "";
		const strLid = String(lid);
		const pure = strLid.split(/[@:]/)[0].replace(/\D/g, "");

		// 1. Normalize the list: Get participants regardless of case
		const participants = chat?.Participants || chat?.participants || [];

		// 2. Find the user: Check all potential ID fields for a match
		const found = participants.find(
			(p) =>
				// We check LID, JID (and their lowercase variants), or the serialized ID
				// Using ?. prevents errors if a field doesn't exist
				p.LID?.startsWith(strLid) ||
				p.lid?.startsWith(strLid) ||
				p.JID?.startsWith(strLid) ||
				p.jid?.startsWith(strLid) ||
				p.id?._serialized?.startsWith(strLid) ||
				(pure &&
					((p.LID && String(p.LID).startsWith(pure)) ||
						(p.lid && String(p.lid).startsWith(pure)) ||
						(p.JID && String(p.JID).startsWith(pure)) ||
						(p.id?._serialized && String(p.id._serialized).startsWith(pure))))
		);

		if (found) {
			const res = found.PhoneNumber || found.phoneNumber;
			if (res) return res;
		}

		// 3. Fallback to lidToPnCache
		if (this.lidToPnCache) {
			if (this.lidToPnCache.has(strLid)) return this.lidToPnCache.get(strLid);
			if (pure && this.lidToPnCache.has(pure)) return this.lidToPnCache.get(pure);
			if (pure && this.lidToPnCache.has(`${pure}@lid`)) return this.lidToPnCache.get(`${pure}@lid`);
		}

		// 4. Return: The normalized PhoneNumber, or fallback to the input lid
		return lid;
	}

	isMentionIgnored(mention, chatId = null) {
		if (!mention) return false;
		const strMention = String(mention).trim();
		if (!strMention) return false;

		// 1. Checa banco global diretamente com a string original
		if (this.database?.isGlobalIgnored?.(strMention)) return true;

		const clean = PhoneUtils.cleanPhone(strMention);
		if (clean && this.database?.isGlobalIgnored?.(clean)) return true;
		if (clean && this.database?.isGlobalIgnored?.(`${clean}@s.whatsapp.net`)) return true;
		if (clean && this.database?.isGlobalIgnored?.(`${clean}@lid`)) return true;

		// 2. Se for LID, tenta resolver para PN e verificar o número de telefone
		if (strMention.includes("@lid") || (clean && clean.length > 14)) {
			const resolvedPn =
				this.lidToPnCache?.get?.(clean) ||
				this.lidToPnCache?.get?.(`${clean}@lid`) ||
				(typeof this.getPnFromLid === "function" ? this.getPnFromLid(strMention, chatId) : null);
			if (resolvedPn) {
				const cleanPn = PhoneUtils.cleanPhone(resolvedPn);
				if (
					this.database?.isGlobalIgnored?.(resolvedPn) ||
					(cleanPn && this.database?.isGlobalIgnored?.(cleanPn)) ||
					(cleanPn && this.database?.isGlobalIgnored?.(`${cleanPn}@s.whatsapp.net`))
				) {
					return true;
				}
			}
		}

		// 3. Se for PN, tenta resolver para LID e verificar
		if (strMention.includes("@s.whatsapp.net") || (clean && clean.length <= 13)) {
			const resolvedLid =
				typeof this.getLidFromPn === "function" ? this.getLidFromPn(clean, chatId) : null;
			if (resolvedLid) {
				const cleanLid = PhoneUtils.cleanPhone(resolvedLid);
				if (
					this.database?.isGlobalIgnored?.(resolvedLid) ||
					(cleanLid && this.database?.isGlobalIgnored?.(cleanLid)) ||
					(cleanLid && this.database?.isGlobalIgnored?.(`${cleanLid}@lid`))
				) {
					return true;
				}
			}
		}

		// 4. Checa lista de ignorados local do grupo caso chatId seja um grupo
		if (chatId && chatId.includes("@g.us")) {
			const cachedGroup = this.groupCache?.get?.(chatId);
			const ignoredList = cachedGroup?.ignoredUsers;
			if (Array.isArray(ignoredList) && ignoredList.length > 0) {
				const checkVariants = [strMention, clean];
				if (
					ignoredList.some((u) => checkVariants.some((cv) => cv && (cv === u || cv.startsWith(u))))
				) {
					return true;
				}
			}
		}

		return false;
	}

	notInWhitelist(author) {
		if (!author && author !== 0) return true;
		let cleanAuthor = PhoneUtils.cleanPhone(author);
		if (!cleanAuthor) return true;

		// Se o ID for um LID, tenta resolver para PhoneNumber
		if (String(author).includes("@lid") || (cleanAuthor.length > 13 && this.lidToPnCache)) {
			const resolved =
				this.lidToPnCache?.get(cleanAuthor) ||
				this.lidToPnCache?.get(`${cleanAuthor}@lid`) ||
				(typeof this.getPnFromLid === "function" ? this.getPnFromLid(author) : null);
			if (resolved) {
				const cleanResolved = PhoneUtils.cleanPhone(resolved);
				if (cleanResolved) cleanAuthor = cleanResolved;
			}
		}

		// 1. Checa variantes no array em memória this.whitelist
		const variants = PhoneUtils.getPhoneVariants(cleanAuthor);
		const inWhitelist = variants.some((v) => this.whitelist.includes(v));
		if (inWhitelist) return false;

		// 2. Fallback dinâmico: verifica se consta como doador no banco de dados
		try {
			const database = this.database || Database.getInstance();
			const donor = database?.getDonorByNumberSync?.(cleanAuthor);
			if (donor) {
				variants.forEach((v) => {
					if (!this.whitelist.includes(v)) this.whitelist.push(v);
				});
				return false;
			}
		} catch (err) {
			// Não bloqueia em caso de erro na consulta
		}

		return true;
	}

	validURL(str) {
		const pattern = new RegExp(
			"^(https?:\\/\\/)?" + // protocol
				"((([a-z\\d]([a-z\\d-]*[a-z\\d])?)\\.)+[a-z]{2,}|" + // domain name
				"((\\d{1,3}\\.){3}\\d{1,3}))" + // OR ip (v4) address
				"(\\:\\d+)?(\\/[-a-z\\d%_.~+]*)*" + // port and path
				"(\\?[;&a-z\\d%_.~+=-]*)?" + // query string
				"(\\#[-a-z\\d_]*)?$",
			"i"
		); // fragment locator
		return !!pattern.test(str);
	}

	_sendStartupNotifications() {}
	shouldDiscardMessage() {
		return false;
	}
	getCurrentTimestamp() {
		return Math.round(Date.now() / 1000);
	}
	rndString() {
		return (Math.random() + 1).toString(36).substring(7);
	}

	async updateProfileStatus(status) {
		if (process.env.DISABLE_ACTIVITY === "true") return;
		try {
			this.logger.debug(`[updateProfileStatus][${this.instanceName}] '${status}'`);
			await this.apiClient.post(`/user/profileStatus`, { status });
		} catch (e) {
			this.logger.warn(
				`[updateProfileStatus][${this.instanceName}] Erro definindo status '${status}'`,
				{ erro: e, token: this.whatsgoInstanceApiKey }
			);
		}
	}

	async updateProfilePicture(picture) {
		let imageData = null;

		if (typeof picture === "string") {
			imageData = picture.trim();
			try {
				if (fs.existsSync(imageData)) {
					const ext = path.extname(imageData).toLowerCase();
					const mimeType = ext === ".png" ? "image/png" : "image/jpeg";
					const base64 = fs.readFileSync(imageData).toString("base64");
					imageData = `data:${mimeType};base64,${base64}`;
				}
			} catch (e) {}
		} else if (picture && typeof picture === "object") {
			if (picture.data) {
				const mimeType = picture.mimetype || "image/jpeg";
				imageData = picture.data.startsWith("data:")
					? picture.data
					: `data:${mimeType};base64,${picture.data}`;
			} else if (picture.base64) {
				const mimeType = picture.mimetype || "image/jpeg";
				imageData = `data:${mimeType};base64,${picture.base64}`;
			} else if (typeof picture.downloadMedia === "function") {
				const downloaded = await picture.downloadMedia();
				if (downloaded && downloaded.data) {
					const mimeType = downloaded.mimetype || "image/jpeg";
					imageData = `data:${mimeType};base64,${downloaded.data}`;
				}
			} else if (picture.url) {
				imageData = picture.url;
			}
		}

		if (!imageData) {
			throw new Error("Dados de imagem inválidos para alteração de foto de perfil");
		}

		this.logger.debug(`[updateProfilePicture][${this.instanceName}] Enviando foto para API`);
		return await this.apiClient.post(`/user/photo`, {
			image: imageData
		});
	}

	async setProfilePicture(picture) {
		return await this.updateProfilePicture(picture);
	}

	async setGroupPhoto(groupJid, picture) {
		let imageData = null;

		if (typeof picture === "string") {
			imageData = picture.trim();
			try {
				if (fs.existsSync(imageData)) {
					const ext = path.extname(imageData).toLowerCase();
					const mimeType = ext === ".png" ? "image/png" : "image/jpeg";
					const base64 = fs.readFileSync(imageData).toString("base64");
					imageData = `data:${mimeType};base64,${base64}`;
				}
			} catch (e) {}
		} else if (Buffer.isBuffer(picture)) {
			imageData = `data:image/jpeg;base64,${picture.toString("base64")}`;
		} else if (picture && typeof picture === "object") {
			if (picture.data) {
				const mimeType = picture.mimetype || "image/jpeg";
				imageData = picture.data.startsWith("data:")
					? picture.data
					: `data:${mimeType};base64,${picture.data}`;
			} else if (picture.base64) {
				const mimeType = picture.mimetype || "image/jpeg";
				imageData = `data:${mimeType};base64,${picture.base64}`;
			} else if (typeof picture.downloadMedia === "function") {
				const downloaded = await picture.downloadMedia();
				if (downloaded && downloaded.data) {
					const mimeType = downloaded.mimetype || "image/jpeg";
					imageData = `data:${mimeType};base64,${downloaded.data}`;
				}
			} else if (picture.url) {
				imageData = picture.url;
			}
		}

		if (!imageData) {
			throw new Error("Dados de imagem inválidos para alteração de foto de grupo");
		}

		let jid = groupJid;
		if (typeof jid === "object" && jid !== null) {
			jid = jid._serialized || jid.id?._serialized || jid.id || "";
		}
		jid = String(jid || "").trim();
		if (!jid.includes("@")) {
			jid = `${jid}@g.us`;
		}

		this.logger.debug(`[setGroupPhoto][${this.instanceName}] Enviando foto para grupo ${jid}`);
		return await this.apiClient.post(`/group/photo`, {
			groupJid: jid,
			image: imageData
		});
	}

	async getProfilePictureUrl(number, preview = false) {
		try {
			if (!number) return null;

			let jid = number;
			if (typeof jid === "object" && jid !== null) {
				jid = jid._serialized || jid.id?._serialized || jid.id || jid.user || "";
			}
			if (typeof jid !== "string") {
				jid = String(jid || "");
			}
			jid = jid.trim();
			if (!jid) return null;

			if (jid.endsWith("@c.us")) {
				jid = jid.replace("@c.us", "@s.whatsapp.net");
			}

			if (!jid.includes("@")) {
				if (jid.startsWith("3") && jid.length >= 14) {
					jid = `${jid}@lid`;
				} else {
					jid = `${jid}@s.whatsapp.net`;
				}
			}

			let response = null;
			try {
				response = await this.apiClient.post("/user/avatar", {
					number: jid,
					preview
				});
			} catch (postErr) {
				// Se falhou e for LID, tenta fallback com PN caso mapeado
				if (jid.endsWith("@lid") || (jid.startsWith("3") && jid.length >= 14)) {
					let pn = typeof this.getPnFromLid === "function" ? this.getPnFromLid(jid) : null;
					if (!pn && this.lidToPnCache) {
						const cleanLid = jid.split("@")[0].replace(/\D/g, "");
						pn = this.lidToPnCache.get(cleanLid) || this.lidToPnCache.get(`${cleanLid}@lid`);
					}
					if (pn) {
						const pnJid = pn.includes("@") ? pn : `${pn}@s.whatsapp.net`;
						response = await this.apiClient
							.post("/user/avatar", { number: pnJid, preview })
							.catch(() => null);
					}
				}
			}

			if (response?.data?.url) {
				return response.data.url;
			}
			if (response?.url) {
				return response.url;
			}
		} catch (error) {
			this.logger.error(
				`[getProfilePictureUrl] Erro ao buscar foto de perfil para ${number}:`,
				error.message || error
			);
		}
		return null;
	}

	async getCurrentGroups() {
		const grupos = await this.apiClient.get(`/group/myall`);
		this.logger.debug(`[getCurrentGroups] `, grupos);
		return grupos;
	}

	async setCttBlockStatus(ctt, blockStatus) {
		try {
			this.logger.debug(`[setCttBlockStatus][${this.instanceName}] '${ctt}' => '${blockStatus}'`);

			if (ctt.includes("@")) {
				const suffix = ctt.endsWith("@lid") ? "@lid" : "@s.whatsapp.net";
				ctt = ctt.split("@")[0] + suffix;
			}

			const resp = await this.apiClient.post(`/user/${blockStatus}`, { number: ctt });

			return resp && resp.message === "success";
		} catch (e) {
			this.logger.warn(`[setCttBlockStatus] Erro setando blockStatus ${blockStatus} para '${ctt}'`);
			throw e;
		}
	}

	async createContact(phoneNumber, name, surname) {
		this.logger.warn(
			`[${this.id}] WhatsAppBotGo.createContact is a mock. Fetching real contact instead.`
		);
		const formattedNumber = phoneNumber.endsWith("@s.whatsapp.net")
			? phoneNumber
			: `${phoneNumber.replace(/\D/g, "")}@s.whatsapp.net`;
		return await this.getContactDetails(formattedNumber, `${name} ${surname}`);
	}

	async destroy() {
		ProfileStatusScheduler.getInstance().unregisterBot(this);
		if (this.versionUpdateInterval) clearInterval(this.versionUpdateInterval);
		if (this.webhookServer) this.webhookServer.close();
		if (this.loadReport) this.loadReport.destroy();
	}
}

WhatsAppBotGo.withStickerSignature = withStickerSignature;
WhatsAppBotGo.isAnimatedWebpBase64 = isAnimatedWebpBase64;

module.exports = WhatsAppBotGo;
