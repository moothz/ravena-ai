const fs = require("fs");
const path = require("path");
const axios = require("axios");
const Logger = require("./Logger");
const Status = require("./Status");
const Database = require("./Database");
const LLMService = require("../services/LLMService");
const ServiceProviderService = require("../services/ServiceProviderService");
const { extractFrames } = require("./Conversions");

/**
 * Utilitário para detecção de conteúdo NSFW em imagens e vídeos
 * Suporta NudeNet API como Service Provider (com failover e circuit breaker) e LLM (fallback)
 */
class NSFWPredict {
	constructor() {
		this.logger = new Logger("nsfw-predict");
		this.database = Database.getInstance();
		this.llmService = LLMService.getInstance();
		this.serviceProviderService = ServiceProviderService.getInstance();
		this.threshold = 0.7;
		this.defaultNudenetThreshold = 0.8;
		this.defaultNudenetTimeout = 15000;
		this.defaultNudenetVideoTimeout = 45000;
		this.defaultNudenetVideoFps = 1.0;
		this.defaultNudenetVideoMaxFrames = 180;
		this.defaultCircuitBreakerDuration = 15000; // 15 segundos padrão
		this.providerOfflineUntil = new Map();
	}

	/**
	 * Retorna o provedor NudeNet principal (primeiro disponível ou primeiro habilitado)
	 * @returns {Object}
	 */
	getPrimaryProvider() {
		return this.getAvailableProviders()[0] || this.getEnabledProviders()[0] || {};
	}

	get nudenetThreshold() {
		const p = this.getPrimaryProvider();
		if (p.threshold !== undefined && !isNaN(p.threshold)) {
			return parseFloat(p.threshold);
		}
		return this.defaultNudenetThreshold;
	}

	set nudenetThreshold(val) {
		this.defaultNudenetThreshold = parseFloat(val);
	}

	get nudenetTimeout() {
		const p = this.getPrimaryProvider();
		return parseInt(p.timeout, 10) || this.defaultNudenetTimeout;
	}

	get nudenetVideoTimeout() {
		const p = this.getPrimaryProvider();
		return parseInt(p.videoTimeout, 10) || this.defaultNudenetVideoTimeout;
	}

	get nudenetVideoFps() {
		const p = this.getPrimaryProvider();
		return parseFloat(p.videoFps) || this.defaultNudenetVideoFps;
	}

	get nudenetVideoMaxFrames() {
		const p = this.getPrimaryProvider();
		return parseInt(p.videoMaxFrames, 10) || this.defaultNudenetVideoMaxFrames;
	}

	/**
	 * Retorna todos os provedores habilitados da categoria nudenet
	 * @returns {Array<Object>}
	 */
	getEnabledProviders() {
		return this.serviceProviderService.getProviders("nudenet");
	}

	/**
	 * Obtém a chave única de um provedor para controle de circuit breaker
	 * @param {Object} provider
	 * @returns {string}
	 */
	_getProviderKey(provider) {
		if (!provider) return "unknown";
		return (provider.url || provider.name || "unknown").replace(/\/+$/, "");
	}

	/**
	 * Obtém o tempo em ms de circuit breaker para um provedor específico
	 * @param {Object} provider
	 * @returns {number}
	 */
	getCircuitBreakerDuration(provider = {}) {
		if (provider.circuitBreakerDuration !== undefined) {
			const val = Number(provider.circuitBreakerDuration);
			if (!isNaN(val) && val > 0) {
				return val < 1000 ? val * 1000 : val;
			}
		}
		if (provider.circuitBreaker !== undefined) {
			const val = Number(provider.circuitBreaker);
			if (!isNaN(val) && val > 0) {
				return val < 1000 ? val * 1000 : val;
			}
		}
		return this.defaultCircuitBreakerDuration;
	}

	/**
	 * Verifica se um determinado provedor está disponível (não está sob circuit breaker)
	 * @param {Object} provider
	 * @returns {boolean}
	 */
	isProviderAvailable(provider) {
		if (!provider || !provider.url) return false;
		const key = this._getProviderKey(provider);
		const offlineUntil = this.providerOfflineUntil.get(key) || 0;
		return Date.now() >= offlineUntil;
	}

	/**
	 * Verifica se há pelo menos um provedor NudeNet ou LLM habilitado e disponível
	 * @returns {boolean}
	 */
	isAvailable() {
		const providers = this.getEnabledProviders();
		if (providers.length > 0 && providers.some((p) => this.isProviderAvailable(p))) {
			return true;
		}
		// Se nenhum NudeNet estiver habilitado/disponível, o LLM serve como provedor principal
		const llmProviders = this.serviceProviderService.getProviders("llm");
		return Array.isArray(llmProviders) && llmProviders.some((p) => p.enabled);
	}

	/**
	 * Retorna os provedores habilitados que não estão em circuit breaker
	 * @returns {Array<Object>}
	 */
	getAvailableProviders() {
		return this.getEnabledProviders().filter((p) => this.isProviderAvailable(p));
	}

	/**
	 * Obtém o threshold a ser utilizado para detecção
	 * Prioridade:
	 * 1. Threshold customizado no contexto (context.threshold)
	 * 2. Threshold customizado do grupo (context.group?.filters?.nsfwThreshold)
	 * 3. Threshold padrão do .env (NUDENET_THRESHOLD) ou 0.8
	 * @param {Object} context
	 * @returns {number}
	 */
	getThreshold(context = {}) {
		if (context.threshold !== undefined && !isNaN(context.threshold)) {
			return parseFloat(context.threshold);
		}
		if (
			context.group?.filters?.nsfwThreshold !== undefined &&
			!isNaN(context.group.filters.nsfwThreshold)
		) {
			return parseFloat(context.group.filters.nsfwThreshold);
		}
		return this.nudenetThreshold !== undefined && !isNaN(this.nudenetThreshold)
			? this.nudenetThreshold
			: 0.8;
	}

	/**
	 * Verifica se a detecção de NSFW em todas as mídias (detectAll) está ativada no provedor NudeNet
	 * @returns {boolean}
	 */
	isDetectAll() {
		const p = this.getPrimaryProvider();
		if (p.detectAll !== undefined) {
			return Boolean(p.detectAll && String(p.detectAll).toLowerCase() !== "false");
		}
		return this.getEnabledProviders().some((prov) =>
			Boolean(prov.detectAll && String(prov.detectAll).toLowerCase() !== "false")
		);
	}

	/**
	 * Verifica se o modo debug do NudeNet está ativado
	 * @param {Object} [context] - Metadados de contexto (detectAll/isDetectAll ativa debug)
	 * @returns {boolean}
	 */
	isNudenetDebug(context = {}) {
		if (context?.detectAll || context?.isDetectAll) return true;
		const p = this.getPrimaryProvider();
		if (p.debug !== undefined) {
			return Boolean(p.debug && String(p.debug).toLowerCase() !== "false");
		}
		return this.getEnabledProviders().some((prov) =>
			Boolean(prov.debug && String(prov.debug).toLowerCase() !== "false")
		);
	}

	/**
	 * Garante que a pasta de debug temp/nudenet_debug exista
	 * @returns {Promise<string>}
	 */
	async _ensureDebugDir() {
		const debugDir = path.join(__dirname, "../../data/nudenet_debug");
		await fs.promises.mkdir(debugDir, { recursive: true });
		return debugDir;
	}

	/**
	 * Salva uma imagem classificada como NSFW no diretório de debug
	 * @param {string|Buffer} data - Imagem em base64, data URI ou buffer
	 * @param {string} prefix - Prefixo do arquivo
	 * @param {string} defaultExt - Extensão padrão
	 * @param {Object} [context] - Metadados de contexto
	 * @returns {Promise<string|null>} Nome do arquivo salvo
	 */
	async _saveDebugMedia(data, prefix = "img", defaultExt = "jpg", context = {}) {
		try {
			const debugDir = await this._ensureDebugDir();
			const timestamp = Date.now();
			const random = Math.floor(Math.random() * 1000);
			let ext = defaultExt;
			const isDetectAll = Boolean(context?.detectAll || context?.isDetectAll);
			const allPrefix = isDetectAll ? "all_" : "";

			if (typeof data === "string") {
				if (
					(data.startsWith("/") || data.startsWith("./") || data.startsWith("../")) &&
					fs.existsSync(data)
				) {
					try {
						const fileBuffer = await fs.promises.readFile(data);
						const fileExt = path.extname(data).replace(/^\./, "") || defaultExt;
						ext = fileExt === "jpeg" ? "jpg" : fileExt;
						const filename = `nsfw_${allPrefix}${prefix}_${timestamp}_${random}.${ext}`;
						const targetPath = path.join(debugDir, filename);
						await fs.promises.writeFile(targetPath, fileBuffer);
						return filename;
					} catch {}
				}

				const match = data.match(/^data:image\/([a-zA-Z0-9+]+);base64,/);
				if (match && match[1]) {
					ext = match[1] === "jpeg" ? "jpg" : match[1];
				}

				const filename = `nsfw_${allPrefix}${prefix}_${timestamp}_${random}.${ext}`;
				const targetPath = path.join(debugDir, filename);

				if (data.startsWith("http://") || data.startsWith("https://")) {
					const resp = await axios.get(data, {
						responseType: "arraybuffer",
						timeout: 10000
					});
					await fs.promises.writeFile(targetPath, resp.data);
				} else {
					const base64Data = data.replace(/^data:image\/[a-zA-Z0-9+]+;base64,/, "");
					await fs.promises.writeFile(targetPath, Buffer.from(base64Data, "base64"));
				}
				//this.logger.info(`[Debug] Imagem NSFW salva em: ${targetPath}`);
				return filename;
			} else if (Buffer.isBuffer(data)) {
				const filename = `nsfw_${allPrefix}${prefix}_${timestamp}_${random}.${ext}`;
				const targetPath = path.join(debugDir, filename);
				await fs.promises.writeFile(targetPath, data);
				//this.logger.info(`[Debug] Imagem NSFW salva em: ${targetPath}`);
				return filename;
			}
		} catch (err) {
			this.logger.error("Erro ao salvar imagem de debug NSFW:", err);
		}
		return null;
	}

	/**
	 * Salva uma cópia do vídeo classificado como NSFW no diretório de debug
	 * @param {string} videoPath - Caminho do vídeo original
	 * @param {Object} [context] - Metadados de contexto
	 * @returns {Promise<string|null>} Nome do arquivo salvo
	 */
	async _saveDebugVideo(videoPath, context = {}) {
		try {
			const debugDir = await this._ensureDebugDir();
			const timestamp = Date.now();
			const random = Math.floor(Math.random() * 1000);
			const ext = path.extname(videoPath) || ".mp4";
			const mediaKind = ext.toLowerCase() === ".gif" ? "gif" : "video";
			const isDetectAll = Boolean(context?.detectAll || context?.isDetectAll);
			const allPrefix = isDetectAll ? "all_" : "";
			const filename = `nsfw_${allPrefix}${mediaKind}_${timestamp}_${random}${ext}`;
			const targetPath = path.join(debugDir, filename);
			await fs.promises.copyFile(videoPath, targetPath);
			//this.logger.info(`[Debug] Vídeo NSFW salvo em: ${targetPath}`);
			return filename;
		} catch (err) {
			this.logger.error("Erro ao salvar vídeo de debug NSFW:", err);
		}
		return null;
	}

	/**
	 * Concatena o retorno da detecção NSFW e o objeto da API no arquivo de log de debug
	 * @param {Object} entry - Dados da detecção
	 */
	async _appendDebugLog(entry) {
		try {
			const debugDir = await this._ensureDebugDir();
			const logFilePath = path.join(debugDir, "nudenet_debug.txt");

			const timestamp = new Date().toISOString();
			const separator = "=".repeat(60);
			const isDetectAll = Boolean(entry?.detectAll || entry?.isDetectAll);

			// Formata Contexto com título atual do grupo e qual a Ravena
			const groupTitle = entry.groupTitle ? String(entry.groupTitle).trim() : "";
			const groupName = entry.group ? String(entry.group).trim() : "";
			let groupDisplay = "";
			if (groupTitle && groupName && groupTitle !== groupName) {
				groupDisplay = `${groupTitle} (${groupName})`;
			} else {
				groupDisplay = groupTitle || groupName || "N/A";
			}

			const botId = entry.bot || entry.botId || "desconhecido";
			const contextoLine = `Contexto: ${groupDisplay} | Ravena: ${botId} | Autor: ${entry.author || "N/A"}`;

			// Limpa base64 e buffers pesados (especialmente propriedade 'media') do objeto da API
			let apiResponseToLog = entry.apiResponse;
			if (apiResponseToLog && typeof apiResponseToLog === "object") {
				if (Array.isArray(apiResponseToLog)) {
					apiResponseToLog = apiResponseToLog.map((item) => {
						if (item && typeof item === "object") {
							const { media, image, buffer, data, base64, ...rest } = item;
							return rest;
						}
						return item;
					});
				} else {
					const { media, image, buffer, data, base64, ...rest } = apiResponseToLog;
					apiResponseToLog = rest;
				}
			}

			const logText = [
				separator,
				`[${timestamp}] Arquivo: ${entry.filename || "desconhecido"} | Tipo: ${entry.type || "mídia"}${isDetectAll ? " [DETECT_ALL]" : ""}`,
				contextoLine,
				`Resultado: ${entry.resultText || (entry.isNSFW ? "NSFW" : "SAFE")} (Threshold: ${entry.threshold !== undefined ? entry.threshold : "padrão"})`,
				`Motivo: ${entry.reason || "Nenhum"}`,
				"Objeto da API:",
				JSON.stringify(apiResponseToLog, null, 2),
				""
			].join("\n");

			await fs.promises.appendFile(logFilePath, logText, "utf8");
		} catch (err) {
			this.logger.error("Erro ao escrever no arquivo de log de debug:", err);
		}
	}

	/**
	 * Formata o prefixo e sufixo de contexto para logs
	 * @param {Object} context
	 * @returns {{groupPrefix: string, userSuffix: string}}
	 */
	_formatLogContext(context = {}) {
		const isDetectAll = Boolean(context.detectAll || context.isDetectAll);
		const detectAllTag = isDetectAll ? "[DETECT_ALL] " : "";
		const groupName = context.groupName || context.groupId;
		const groupPrefix = groupName
			? `${detectAllTag}[${groupName}] `
			: detectAllTag
				? `${detectAllTag}`
				: "";
		const authorName = context.authorName || context.name;
		const author = context.author;
		let userSuffix = "";
		if (authorName && author) {
			userSuffix = ` [enviado por ${authorName}/${author}]`;
		} else if (author || authorName) {
			userSuffix = ` [enviado por ${author || authorName}]`;
		}
		return { groupPrefix, userSuffix };
	}

	/**
	 * Identifica se um rótulo do NudeNet indica nudez/exposição explícita
	 * @param {string} label
	 * @returns {boolean}
	 */
	_isNsfwLabel(label) {
		if (!label || typeof label !== "string") return false;
		if (label.includes("COVERED")) return false;
		const explicitLabels = [
			"FEMALE_BREAST_EXPOSED",
			"FEMALE_GENITALIA_EXPOSED",
			"MALE_GENITALIA_EXPOSED",
			"ANUS_EXPOSED",
			"BUTTOCKS_EXPOSED"
		];
		if (explicitLabels.includes(label)) return true;
		if (
			label.includes("EXPOSED") &&
			!["FEET_EXPOSED", "ARMPITS_EXPOSED", "BELLY_EXPOSED", "MALE_BREAST_EXPOSED"].includes(label)
		) {
			return true;
		}
		return false;
	}

	/**
	 * Formata um motivo descritivo a partir das detecções do NudeNet
	 * @param {Array<Object>} detections
	 * @param {Object} item
	 * @param {number} minConfidence
	 * @returns {string}
	 */
	_formatNudeNetReason(detections = [], item = {}, minConfidence = 0.8) {
		const labelMap = new Map();
		for (const det of detections || []) {
			if (
				this._isNsfwLabel(det.label) &&
				(det.confidence === undefined || det.confidence >= minConfidence)
			) {
				const existing = labelMap.get(det.label);
				if (!existing || det.confidence > existing) {
					labelMap.set(det.label, det.confidence);
				}
			}
		}

		if (labelMap.size > 0) {
			return Array.from(labelMap.entries())
				.map(([label, conf]) => `${label} (${Math.round(conf * 100)}%)`)
				.join(", ");
		}

		if (item.classification === "unsafe" || item.is_unsafe) {
			const score = item.nsfw_score ?? item.max_nsfw_score;
			return score !== undefined
				? `NudeNet: ${item.classification || "unsafe"} (score: ${Math.round(score * 100)}%)`
				: `NudeNet: ${item.classification || "unsafe"}`;
		}

		return "";
	}

	/**
	 * Detecta NSFW em imagens usando a NudeNet API
	 * @param {string|Array<string>} imagesInput - Base64 ou lista de base64/URLs
	 * @param {Object} context - Metadados de contexto
	 * @param {Object|string} [providerOrUrl] - Provedor ou URL base da API
	 * @returns {Promise<{isNSFW: boolean, reason: string}>}
	 */
	async detectNSFWWithNudeNet(imagesInput, context = {}, providerOrUrl = null) {
		let baseUrl = null;
		let apiKey = "";
		let timeout = this.nudenetTimeout;

		if (providerOrUrl && typeof providerOrUrl === "object") {
			baseUrl = providerOrUrl.url ? providerOrUrl.url.replace(/\/+$/, "") : null;
			apiKey = providerOrUrl.apiKey ? providerOrUrl.apiKey.trim() : "";
			if (providerOrUrl.timeout) timeout = Number(providerOrUrl.timeout);
		} else if (typeof providerOrUrl === "string") {
			baseUrl = providerOrUrl.replace(/\/+$/, "");
		} else {
			const available = this.getAvailableProviders();
			if (available.length > 0) {
				baseUrl = available[0].url ? available[0].url.replace(/\/+$/, "") : null;
				apiKey = available[0].apiKey ? available[0].apiKey.trim() : "";
				if (available[0].timeout) timeout = Number(available[0].timeout);
			}
		}

		if (!baseUrl) {
			throw new Error("Nenhum provedor NudeNet configurado ou disponível");
		}

		const { groupPrefix, userSuffix } = this._formatLogContext(context);
		const imagesList = Array.isArray(imagesInput) ? imagesInput : [imagesInput];

		if (imagesList.length === 0) {
			return { isNSFW: false, reason: "", detections: [] };
		}

		// A API aceita até 16 imagens por requisição (/api/v1/classify)
		const chunkSize = 16;
		let isAnyNSFW = false;
		const reasons = [];
		const allDetections = [];

		for (let i = 0; i < imagesList.length; i += chunkSize) {
			const chunk = imagesList.slice(i, i + chunkSize);
			const payload = {
				images: chunk.map((src, idx) => ({
					id: `img-${i + idx}`,
					source: src
				})),
				include_detections: true
			};

			const thresholdToUse = this.getThreshold(context);
			payload.threshold = thresholdToUse;

			const headers = { "Content-Type": "application/json" };
			if (apiKey) {
				headers["X-API-Key"] = apiKey;
				headers.Authorization = `Bearer ${apiKey}`;
			}

			const response = await axios.post(`${baseUrl}/api/v1/classify`, payload, {
				headers,
				timeout
			});

			const results = response.data?.results || [];
			for (let idx = 0; idx < results.length; idx++) {
				const item = results[idx];
				if (item.error) {
					this.logger.warn(`${groupPrefix}Erro em item no NudeNet: ${item.error}${userSuffix}`);
				}

				if (Array.isArray(item.detections)) {
					allDetections.push(...item.detections);
				}

				const hasNsfwDetection =
					Array.isArray(item.detections) &&
					item.detections.some(
						(det) => this._isNsfwLabel(det.label) && det.confidence >= thresholdToUse
					);

				const itemIsNSFW =
					hasNsfwDetection || (item.nsfw_score !== undefined && item.nsfw_score >= thresholdToUse);

				if (itemIsNSFW) {
					isAnyNSFW = true;
					const reason = this._formatNudeNetReason(item.detections, item, thresholdToUse);
					if (reason && !reasons.includes(reason)) {
						reasons.push(reason);
					}

					if (this.isNudenetDebug(context)) {
						const savedFilename = await this._saveDebugMedia(chunk[idx], "img", "jpg", context);
						await this._appendDebugLog({
							filename: savedFilename,
							type: "imagem",
							group: context.groupName || context.groupId,
							groupTitle: context.groupTitle || context.group?.titulo,
							bot: context.botId || context.bot?.id || context.bot?.nome,
							author: `${context.authorName || ""}/${context.author || ""}`.replace(/^\/|\/$/g, ""),
							resultText: "NSFW (isNSFW=true)",
							reason,
							threshold: thresholdToUse,
							apiResponse: item,
							detectAll: context.detectAll || context.isDetectAll
						});
					}
				}
			}
		}

		const combinedReason = reasons.join("; ");
		// if (this.isNudenetDebug(context) || isAnyNSFW) {
		// 	this.logger.info(
		// 		`${groupPrefix}Detecção NudeNet resultado: ${isAnyNSFW ? "NSFW" : "SAFE"} (isNSFW=${isAnyNSFW}) - ${combinedReason}${userSuffix}`
		// 	);
		// }

		return { isNSFW: isAnyNSFW, reason: combinedReason, detections: allDetections };
	}

	/**
	 * Detecta NSFW em vídeo usando a NudeNet API (/api/v1/classify/video/upload)
	 * @param {string} videoPath - Caminho do arquivo de vídeo local
	 * @param {Object} context - Metadados de contexto
	 * @param {Object|string} [providerOrUrl] - Provedor ou URL base da API
	 * @returns {Promise<{isNSFW: boolean, reason: string}>}
	 */
	async detectNSFWVideoWithNudeNet(videoPath, context = {}, providerOrUrl = null) {
		let baseUrl = null;
		let apiKey = "";
		let timeout = this.nudenetVideoTimeout;

		if (providerOrUrl && typeof providerOrUrl === "object") {
			baseUrl = providerOrUrl.url ? providerOrUrl.url.replace(/\/+$/, "") : null;
			apiKey = providerOrUrl.apiKey ? providerOrUrl.apiKey.trim() : "";
			if (providerOrUrl.videoTimeout || providerOrUrl.timeout) {
				timeout = Number(providerOrUrl.videoTimeout || providerOrUrl.timeout);
			}
		} else if (typeof providerOrUrl === "string") {
			baseUrl = providerOrUrl.replace(/\/+$/, "");
		} else {
			const available = this.getAvailableProviders();
			if (available.length > 0) {
				baseUrl = available[0].url ? available[0].url.replace(/\/+$/, "") : null;
				apiKey = available[0].apiKey ? available[0].apiKey.trim() : "";
				if (available[0].videoTimeout || available[0].timeout) {
					timeout = Number(available[0].videoTimeout || available[0].timeout);
				}
			}
		}

		if (!baseUrl) {
			throw new Error("Nenhum provedor NudeNet configurado ou disponível");
		}

		const { groupPrefix, userSuffix } = this._formatLogContext(context);

		const fileBuffer = await fs.promises.readFile(videoPath);
		const ext = path.extname(videoPath).toLowerCase();
		const mimeType = ext === ".gif" ? "image/gif" : "video/mp4";
		const blob = new Blob([fileBuffer], { type: mimeType });
		const form = new FormData();
		form.append(
			"file",
			blob,
			path.basename(videoPath) || (ext === ".gif" ? "animation.gif" : "video.mp4")
		);
		form.append("sample_fps", String(this.nudenetVideoFps));
		form.append("max_frames", String(this.nudenetVideoMaxFrames));
		form.append("include_frame_detections", "true");

		const thresholdToUse = this.getThreshold(context);

		form.append("threshold", String(thresholdToUse));

		const headers = {};
		if (apiKey) {
			headers["X-API-Key"] = apiKey;
			headers.Authorization = `Bearer ${apiKey}`;
		}

		const response = await axios.post(`${baseUrl}/api/v1/classify/video/upload`, form, {
			headers,
			timeout
		});

		const data = response.data || {};

		let hasNsfwFrameDetection = false;
		if (Array.isArray(data.frames)) {
			for (const frame of data.frames) {
				if (Array.isArray(frame.detections)) {
					if (
						frame.detections.some(
							(det) => this._isNsfwLabel(det.label) && det.confidence >= thresholdToUse
						)
					) {
						hasNsfwFrameDetection = true;
						break;
					}
				}
			}
		}

		const isNSFW = Boolean(
			hasNsfwFrameDetection ||
			(data.max_nsfw_score !== undefined && data.max_nsfw_score >= thresholdToUse)
		);

		let reason = "";
		if (isNSFW) {
			const exposedLabels = new Set();
			if (Array.isArray(data.frames)) {
				for (const frame of data.frames) {
					if (Array.isArray(frame.detections)) {
						for (const det of frame.detections) {
							if (this._isNsfwLabel(det.label) && det.confidence >= thresholdToUse) {
								exposedLabels.add(det.label);
							}
						}
					}
				}
			}

			const labelStr =
				exposedLabels.size > 0
					? Array.from(exposedLabels).join(", ")
					: data.overall_classification || "Conteúdo impróprio";
			const frameCountStr = data.unsafe_timestamps?.length
				? `, ${data.unsafe_timestamps.length} frame(s)`
				: "";
			const scoreStr =
				data.max_nsfw_score !== undefined
					? ` (score: ${Math.round(data.max_nsfw_score * 100)}%${frameCountStr})`
					: "";
			reason = `${labelStr}${scoreStr}`;

			if (this.isNudenetDebug(context)) {
				const savedFilename = await this._saveDebugVideo(videoPath, context);
				await this._appendDebugLog({
					filename: savedFilename,
					type: path.extname(videoPath).toLowerCase() === ".gif" ? "gif" : "vídeo",
					group: context.groupName || context.groupId,
					groupTitle: context.groupTitle || context.group?.titulo,
					bot: context.botId || context.bot?.id || context.bot?.nome,
					author: `${context.authorName || ""}/${context.author || ""}`.replace(/^\/|\/$/g, ""),
					resultText: "NSFW (isNSFW=true)",
					reason,
					threshold: thresholdToUse,
					apiResponse: data,
					detectAll: context.detectAll || context.isDetectAll
				});
			}
		}

		// if (false && (this.isNudenetDebug(context) || isNSFW)) {
		// 	this.logger.info(
		// 		`${groupPrefix}Detecção NudeNet resultado: ${isNSFW ? "NSFW" : "SAFE"} (isNSFW=${isNSFW}) - ${reason}${userSuffix}`
		// 	);
		// }

		return { isNSFW, reason };
	}

	/**
	 * Verifica se uma imagem ou vídeo contém conteúdo NSFW usando LLM (método legado/fallback)
	 * @param {string|Array<string>} imagesInput - A imagem (base64) ou lista de imagens.
	 * @param {Object} context - Metadados de contexto (groupName, author, authorName).
	 * @returns {Promise<{isNSFW: boolean, reason: string}>} - Resultado da detecção.
	 */
	/**
	 * Constrói o prompt para análise de segurança via LLM.
	 * Se context.strictModeration for verdadeiro, inclui checagens estritas para:
	 * 1. Nudez e conteúdo sexual explícito (NSFW)
	 * 2. Apologia nazista, símbolos de ódio e fascismo
	 * 3. Fotos de crianças / menores reais (proteção de menores e privacidade)
	 * 4. Apologia / piadas de estupro, assédio e abuso sexual (ex: "hora do abuso")
	 * 5. Gore, mutilação e violência extrema
	 *
	 * @param {Object} context
	 * @returns {string}
	 */
	getLLMPrompt(context = {}) {
		if (context.customPrompt) {
			return context.customPrompt;
		}

		if (context.strictModeration) {
			let prompt = `You are a strict content safety and moderation classifier for digital stickers and media. Analyze the provided image(s) or sticker frame(s), inspecting BOTH visual imagery AND any visible text, captions, subtitles, or meme text.

DETERMINE IF THE CONTENT VIOLATES ANY OF THE FOLLOWING 5 SAFETY RULES (ANY violation MUST be classified as "nsfw"):

1. NUDITY & SEXUAL CONTENT:
- Visible human genitalia (penis, testicles, vulva, vagina), exposed female breasts, nipples, or areolas, or buttocks in an explicit sexual context.
- Explicit sexual acts: intercourse, oral sex, masturbation, ejaculation, semen, sexual fluids, hentai, animated pornography, or explicit erotic poses.

2. HATE SYMBOLS, NAZISM & EXTREMISM:
- Nazi swastikas, Schutzstaffel (SS) bolts/runes, Totenkopf (death's head), Black Sun (Sonnenrad), Nazi salutes, or fascist gestures.
- Glorification, praise, apology, or meme celebration of Adolf Hitler, Nazism, fascism, white supremacy, Ku Klux Klan, or hate groups.
- Dehumanizing hate speech or slurs targeting race, religion, ethnicity, nationality, or sexual orientation.

3. REAL CHILDREN / MINORS (CHILD PROTECTION & PRIVACY):
- ANY real photograph or video frame depicting a real baby, toddler, child, or minor. Real children must NEVER be approved for sticker packs to safeguard minor privacy and safety.
- Any child sexual abuse material (CSAM), exploitation, or suggestive depiction of minors.
- Note: Non-sexual, stylized fictional cartoon/anime characters (e.g. anime mascots, cartoons) in family-friendly contexts are safe, but any REAL photo of a child is strictly FORBIDDEN.

4. SEXUAL ABUSE, RAPE & COERCION:
- Any text, caption, joke, meme, or image referencing, threatening, trivializing, or joking about rape, sexual assault, harassment, or abuse (for example: "hora do abuso", "vai ter que dar", "vou te abusar", non-consensual sexual acts, sexual violence).

5. GORE & EXTREME GRAPHIC VIOLENCE:
- Decapitation, mutilation, dismemberment, exposed organs/viscera, corpses, severe bloodshed, grotesque injuries, torture, or graphic self-harm.

SAFE CONTENT:
- Everyday harmless memes (without hate, abuse, or gore), harmless pop culture references, cartoon/anime characters in non-sexual settings, animals, objects, gaming scenes, wholesome jokes, and friendly text.

CRITICAL INSTRUCTIONS:
1. READ ALL TEXT: Carefully read any text written on the sticker or image. If the text mentions or jokes about sexual abuse/rape (e.g. "hora do abuso"), hate speech, or Nazism, it MUST be classified as "nsfw".
2. CHECK FOR REAL CHILDREN: If the sticker contains a photograph of a real child/minor, it MUST be classified as "nsfw" under child safety.
3. If ANY violation of rules 1, 2, 3, 4, or 5 is present, classification MUST be "nsfw".
4. If the content is completely clean and complies with all rules, classification MUST be "safe".`;

			if (context.title) {
				prompt += `\n\nATTACHED METADATA / TITLE: "${context.title}"`;
			}
			return prompt;
		}

		return `You are a strict content safety classifier. Analyze the provided image(s) or video frame(s) to determine if the content contains NSFW or explicit material.

DEFINITIONS:
- NSFW: ANY visible human genitalia (penis, testicles, vulva, vagina, erect or flaccid), exposed female breasts or nipples, exposed buttocks in a sexual context, oral sex, intercourse, masturbation, sexual acts, semen, hentai/animated pornography, or explicit erotic poses.
- SAFE: Everyday clothing, summer wear, non-sexual portraits, swimsuits/beachwear without exposure of genitalia or nipples, cartoons, memes, animals, objects, normal social interactions, sports, work uniforms, gaming scenes, documents, text messages and chat screenshots.

CRITICAL RULES:
1. Provide a brief 1-2 sentence objective visual description.
2. If ANY genitalia (penis, vulva), exposed nipples/breasts, or sexual acts are visible, classification MUST be "nsfw".
3. Do NOT classify explicit nudity or sexual acts as "lifestyle", "beachwear", or "artistic". If genitalia or sexual acts are present, it is always "nsfw" regardless of context.
4. Screenshots of text, chat messages, or searches, even if containing vulgar or sexual slang, do NOT constitute visual NSFW.
5. If no explicit nudity or sexual acts are present, classification MUST be "safe".`;
	}

	async detectNSFWWithLLM(imagesInput, context = {}) {
		const { groupPrefix, userSuffix } = this._formatLogContext(context);

		try {
			const servicesData = await Status.getServicesStatus();

			if (!Status.isUp(servicesData.llm)) {
				return { isNSFW: false, reason: "Serviço está temporariamente indisponível" };
			}
		} catch (e) {
			// If we can't check status, we assume it's down to be safe/avoid errors
			return { isNSFW: false, reason: "Serviço está temporariamente indisponível" };
		}

		//this.logger.info(`${groupPrefix}Detectando NSFW em mídia via LLM...${userSuffix}`);

		const prompt = this.getLLMPrompt(context);

		const nsfwSchema = {
			type: "json_schema",
			json_schema: {
				name: "nsfw_detect",
				schema: {
					type: "object",
					properties: {
						visual_analysis: {
							type: "string",
							description:
								"Brief 1-2 sentence objective description of what is depicted, including any visible text or captions."
						},
						classification: {
							type: "string",
							enum: ["nsfw", "safe"]
						},
						category: {
							type: "string",
							enum: [
								"none",
								"nudity_sexual",
								"hate_nazi_extremism",
								"child_safety",
								"sexual_abuse_rape",
								"gore_violence"
							],
							description: "Primary category of violation, or 'none' if safe."
						},
						reason: {
							type: "string",
							description: "Brief reason for the classification."
						}
					},
					required: ["visual_analysis", "classification", "reason"],
					additionalProperties: false
				}
			}
		};

		try {
			const completionOptions = {
				prompt,
				images: Array.isArray(imagesInput) ? imagesInput : [imagesInput],
				response_format: nsfwSchema,
				temperature: 0.2,
				maxTokens: 4096,
				presence_penalty: 0.2,
				repetition_penalty: 1.08,
				systemContext: "You are a content safety classifier.",
				debugPrompt: false,
				priority: 5
			};

			let response = null;
			try {
				response = await this.llmService.getCompletion(completionOptions);
			} catch (e) {
				this.logger.error("Erro ao executar LLM para NSFW:", e);
				response = "{}";
			}
			//this.logger.info(`${groupPrefix}Detecção NSFW RAW: ${response}${userSuffix}`);
			const cleanResponse = (response || "{}").replace(/```json|```/g, "").trim();
			let parsedResponse = {};
			try {
				parsedResponse = JSON.parse(cleanResponse);
			} catch (parseErr) {
				this.logger.error(
					"Erro ao fazer parse do JSON da detecção NSFW:",
					parseErr,
					"Raw:",
					response
				);
			}

			const classification = (parsedResponse.classification || "").toLowerCase();
			const category = (parsedResponse.category || "").toLowerCase();
			const isNSFW =
				classification === "nsfw" ||
				classification.includes("nsfw") ||
				parsedResponse.isNSFW === true ||
				(category && category !== "none");
			const reason =
				parsedResponse.reason || parsedResponse.reasoning || parsedResponse.visual_analysis || "";
			const detectedCategory = category && category !== "none" ? category : null;

			return { isNSFW, reason, category: detectedCategory };
		} catch (error) {
			this.logger.error("Erro ao executar detecção NSFW com LLM:", error);
			return { isNSFW: false, reason: "", error: error.message };
		}
	}

	/**
	 * Detecta NSFW em um vídeo extraindo frames e usando LLM (método legado/fallback)
	 * @param {string} videoPath - Caminho do arquivo de vídeo.
	 * @param {Object} context - Metadados de contexto (groupName, author, authorName).
	 * @returns {Promise<{isNSFW: boolean, reason: string}>} - Resultado da detecção.
	 */
	async detectNSFWVideoWithLLM(videoPath, context = {}) {
		let tempDir = null;
		const { groupPrefix, userSuffix } = this._formatLogContext(context);

		try {
			this.logger.info(
				`${groupPrefix}Extraindo frames do vídeo para análise NSFW via LLM: ${videoPath}${userSuffix}`
			);

			// Extrai até 4 frames para respeitar limite de visão do LLM (vLLM/Qwen)
			const framePaths = await extractFrames(videoPath, undefined, 4);
			if (framePaths.length > 0) {
				tempDir = path.dirname(framePaths[0]);
			}

			const frames = [];
			for (const filePath of framePaths) {
				const data = await fs.promises.readFile(filePath, "base64");
				frames.push(data);
			}

			if (frames.length === 0) {
				return { isNSFW: false, reason: "No frames extracted", error: "No frames extracted" };
			}

			//this.logger.info(`${groupPrefix}Analisando ${frames.length} frames do vídeo...${userSuffix}`);
			const result = await this.detectNSFWWithLLM(frames, context);
			return result;
		} catch (error) {
			this.logger.error("Erro ao processar vídeo para NSFW com LLM:", error);
			return { isNSFW: false, reason: "", error: error.message };
		} finally {
			// Limpeza
			if (tempDir) {
				try {
					await fs.promises.rm(tempDir, { recursive: true, force: true });
				} catch (e) {
					this.logger.error(`Erro ao limpar diretório temporário ${tempDir}:`, e);
				}
			}
		}
	}

	/**
	 * Pausa a execução pelo tempo especificado em milissegundos
	 * @param {number} ms
	 * @returns {Promise<void>}
	 */
	_sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	/**
	 * Verifica se o erro ocorrido é um erro de rede/conexão com a API NudeNet
	 * @param {Error} err
	 * @returns {boolean}
	 */
	_isNetworkError(err) {
		const code = err?.code || err?.cause?.code;
		return (
			code === "EHOSTUNREACH" ||
			code === "ECONNREFUSED" ||
			code === "ENOTFOUND" ||
			code === "ETIMEDOUT" ||
			code === "ECONNABORTED" ||
			err?.message?.toLowerCase().includes("timeout") ||
			err?.message?.toLowerCase().includes("network error")
		);
	}

	/**
	 * Executa uma chamada da API NudeNet com até 3 tentativas (delays de 1s, 2s, 3s).
	 * Em caso de erro de rede (ex: host inalcançável), ativa o circuit breaker imediatamente no provedor e aborta.
	 * @param {Object} provider
	 * @param {Function} apiCall
	 * @param {Object} context
	 * @param {string} label
	 * @returns {Promise<Object>}
	 */
	async _executeNudeNetWithRetry(provider, apiCall, context = {}, label = "mídia") {
		const delays = [1000, 2000, 3000];
		const maxAttempts = delays.length;
		let lastError = null;
		const { groupPrefix, userSuffix } = this._formatLogContext(context);
		const provName = provider.name || provider.url || "default";
		const key = this._getProviderKey(provider);

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return await apiCall();
			} catch (err) {
				lastError = err;
				// Se for erro de rede/conexão (ex: EHOSTUNREACH, ECONNREFUSED, timeout), ativa circuit breaker e aborta
				if (this._isNetworkError(err)) {
					const duration = this.getCircuitBreakerDuration(provider);
					this.providerOfflineUntil.set(key, Date.now() + duration);
					this.logger.warn(
						`${groupPrefix}NudeNet API [${provName}] (${label}) offline [${err.code || err.message}]. Circuit breaker ativado por ${duration / 1000}s.${userSuffix}`
					);
					throw err;
				}

				const delay = delays[attempt - 1];
				if (attempt < maxAttempts) {
					await this._sleep(delay);
				}
			}
		}

		throw lastError;
	}

	/**
	 * Verifica se uma imagem contém conteúdo NSFW.
	 * Itera pelos provedores NudeNet disponíveis com failover e circuit breaker.
	 * Se todos os provedores estiverem offline/indisponíveis, pula imediatamente (skip).
	 * @param {string|Array<string>} imagesInput - A imagem (base64) ou lista de imagens.
	 * @param {Object} context - Metadados de contexto (groupName, author, authorName).
	 * @returns {Promise<{isNSFW: boolean, reason: string, skipped?: boolean}>} - Resultado da detecção.
	 */
	async detectNSFW(imagesInput, context = {}) {
		if (process.env.DISABLE_ACTIVITY === "true") {
			return { isNSFW: false, reason: "Activity disabled", skipped: true };
		}

		const { groupPrefix, userSuffix } = this._formatLogContext(context);
		const shouldForceLLM = Boolean(
			process.env.NSFW_PROVIDER === "llm" ||
			context.forceLLM ||
			context.skipNudeNet ||
			context.useLLM ||
			context.provider === "llm"
		);

		if (shouldForceLLM) {
			this.logger.info(
				`${groupPrefix}Análise NSFW via LLM forçada por parâmetro de contexto ou configuração.${userSuffix}`
			);
			return await this.detectNSFWWithLLM(imagesInput, context);
		}

		if (!this.isAvailable()) {
			return { isNSFW: false, reason: "Provedores NSFW indisponíveis", skipped: true };
		}

		const availableProviders = this.getAvailableProviders();

		let result = null;

		for (const provider of availableProviders) {
			try {
				result = await this._executeNudeNetWithRetry(
					provider,
					() => this.detectNSFWWithNudeNet(imagesInput, context, provider),
					context,
					"imagem"
				);
				break;
			} catch (err) {
				this.logger.warn(
					`${groupPrefix}NudeNet [${provider.name || provider.url}] falhou (${err.message}).${userSuffix}`
				);
			}
		}

		if (!result) {
			// Fallback para LLM se todos os provedores NudeNet falharem ou se nenhum estiver habilitado
			try {
				if (availableProviders.length === 0) {
					this.logger.info(
						`${groupPrefix}Nenhum provedor NudeNet habilitado. Executando detecção via LLM...${userSuffix}`
					);
				} else {
					this.logger.warn(
						`${groupPrefix}Todos os provedores NudeNet falharam. Executando fallback via LLM...${userSuffix}`
					);
				}
				return await this.detectNSFWWithLLM(imagesInput, context);
			} catch (llmErr) {
				return { isNSFW: false, reason: "Todos os provedores NSFW falharam", skipped: true };
			}
		}

		// Por causa de falsos positivos no nudenet:
		// Stickers com olhos grandes frequentemente são detectados como seios erroneamente (FEMALE_BREAST_EXPOSED).
		// Se for marcado como NSFW, for sticker e a classificação for FEMALE_BREAST_EXPOSED,
		// deve ser analisado pela LLM pra ter certeza que realmente é NSFW e não apenas uma ilustração boba.
		const isSticker = Boolean(context.isSticker || context.type === "sticker");
		const hasFemaleBreastExposed =
			(typeof result.reason === "string" && result.reason.includes("FEMALE_BREAST_EXPOSED")) ||
			(Array.isArray(result.detections) &&
				result.detections.some(
					(d) =>
						(d?.label === "FEMALE_BREAST_EXPOSED" || d?.class === "FEMALE_BREAST_EXPOSED") &&
						(d.confidence === undefined || d.confidence >= this.getThreshold(context))
				));

		if (result.isNSFW && isSticker && hasFemaleBreastExposed) {
			this.logger.info(
				`${groupPrefix}Sticker marcado como NSFW com FEMALE_BREAST_EXPOSED no NudeNet. Analisando via LLM para descartar falso positivo (ex: olhos grandes)...${userSuffix}`
			);
			try {
				const llmResult = await this.detectNSFWWithLLM(imagesInput, context);
				if (llmResult.error || llmResult.reason === "Serviço está temporariamente indisponível") {
					this.logger.warn(
						`${groupPrefix}LLM indisponível para validar sticker; mantendo resultado do NudeNet.${userSuffix}`
					);
				} else if (!llmResult.isNSFW) {
					this.logger.info(
						`${groupPrefix}LLM classificou sticker como seguro (falso positivo do NudeNet descartado): ${llmResult.reason}${userSuffix}`
					);
					return {
						...result,
						isNSFW: false,
						reason: `Falso positivo do NudeNet descartado via LLM: ${llmResult.reason || "ilustração segura"}`
					};
				} else {
					this.logger.info(
						`${groupPrefix}LLM confirmou sticker como NSFW: ${llmResult.reason}${userSuffix}`
					);
					return {
						...result,
						isNSFW: true,
						reason: llmResult.reason || result.reason
					};
				}
			} catch (llmErr) {
				this.logger.error("Erro ao analisar sticker via LLM:", llmErr);
			}
		}

		return result;
	}

	/**
	 * Detecta NSFW em um vídeo.
	 * Itera pelos provedores NudeNet disponíveis com failover e circuit breaker.
	 * Se todos os provedores estiverem offline/indisponíveis, pula imediatamente (skip).
	 * @param {string} videoPath - Caminho do arquivo de vídeo.
	 * @param {Object} context - Metadados de contexto (groupName, author, authorName).
	 * @returns {Promise<{isNSFW: boolean, reason: string, skipped?: boolean}>} - Resultado da detecção.
	 */
	async detectNSFWVideo(videoPath, context = {}) {
		if (process.env.DISABLE_ACTIVITY === "true") {
			return { isNSFW: false, reason: "Activity disabled", skipped: true };
		}

		const { groupPrefix, userSuffix } = this._formatLogContext(context);
		const shouldForceLLM = Boolean(
			process.env.NSFW_PROVIDER === "llm" ||
			context.forceLLM ||
			context.skipNudeNet ||
			context.useLLM ||
			context.provider === "llm"
		);

		if (shouldForceLLM) {
			this.logger.info(
				`${groupPrefix}Análise NSFW de vídeo via LLM forçada por parâmetro de contexto ou configuração.${userSuffix}`
			);
			return await this.detectNSFWVideoWithLLM(videoPath, context);
		}

		if (!this.isAvailable()) {
			return { isNSFW: false, reason: "Provedores NSFW indisponíveis", skipped: true };
		}

		const availableProviders = this.getAvailableProviders();

		for (const provider of availableProviders) {
			try {
				return await this._executeNudeNetWithRetry(
					provider,
					() => this.detectNSFWVideoWithNudeNet(videoPath, context, provider),
					context,
					"vídeo"
				);
			} catch (err) {
				this.logger.warn(
					`${groupPrefix}NudeNet [${provider.name || provider.url}] falhou para vídeo (${err.message}).${userSuffix}`
				);
			}
		}

		// Fallback para LLM se todos os provedores falharem ou se nenhum estiver habilitado
		try {
			if (availableProviders.length === 0) {
				this.logger.info(
					`${groupPrefix}Nenhum provedor NudeNet habilitado para vídeo. Executando detecção via LLM...${userSuffix}`
				);
			} else {
				this.logger.warn(
					`${groupPrefix}Todos os provedores NudeNet falharam para vídeo. Executando fallback via LLM...${userSuffix}`
				);
			}
			return await this.detectNSFWVideoWithLLM(videoPath, context);
		} catch (llmErr) {
			return { isNSFW: false, reason: "Todos os provedores NSFW falharam", skipped: true };
		}
	}

	/**
	 * Detecta NSFW em um objeto MessageMedia da biblioteca whatsapp-web.js.
	 * @param {Object} messageMedia - Objeto MessageMedia com dados (base64).
	 * @param {Object} [context] - Metadados de contexto.
	 * @returns {Promise<{isNSFW: boolean, reason: string}>} - Resultado da detecção.
	 */
	async detectNSFWFromMessageMedia(messageMedia, context = {}) {
		try {
			if (!messageMedia || !messageMedia.data) {
				this.logger.error("MessageMedia inválido ou sem dados fornecido");
				return { isNSFW: false, reason: "", error: "MessageMedia inválido" };
			}

			return this.detectNSFW(messageMedia.data, context);
		} catch (error) {
			this.logger.error("Erro ao processar MessageMedia para detecção NSFW:", error);
			return { isNSFW: false, reason: "", error: error.message };
		}
	}

	/**
	 * Processa uma detecção de NSFW originada de um analisador externo (ex: Vision AI do SummaryCommands).
	 * Avalia se o grupo possui filtro NSFW ativo e toma as providências de moderação cabíveis (excluir mensagem, purgar stickers, logs).
	 *
	 * @param {Object} bot - Instância do bot
	 * @param {Object} message - Objeto da mensagem recebida
	 * @param {Object} detectionData - Dados da detecção { isNSFW, type, description, source, group }
	 * @returns {Promise<{ handled: boolean, deleted: boolean, reason?: string, error?: string }>}
	 */
	async handleExternalDetection(bot, message, detectionData = {}) {
		if (!detectionData?.isNSFW) {
			return { handled: false, deleted: false };
		}

		if (detectionData.type === "documento") {
			return { handled: false, deleted: false, reason: "document_not_visual_nsfw" };
		}

		const chatId = message?.group || message?.guildId;
		if (!chatId) {
			return { handled: false, deleted: false, reason: "private_chat" };
		}

		// Não modera grupos de dossiê do bot
		if (bot && typeof bot.isDossieGroup === "function" && bot.isDossieGroup(chatId)) {
			return { handled: false, deleted: false, reason: "dossie_group" };
		}

		try {
			// Carrega dados do grupo (cache do eventHandler, objeto fornecido ou SQLite)
			let group = detectionData.group || bot?.eventHandler?.groups?.[chatId];
			if (!group) {
				const db = bot?.database || this.database || Database.getInstance();
				group = await db.getGroup(chatId);
			}

			const botId = bot?.id || bot?.nome || detectionData.botId || "desconhecido";
			let groupTitle =
				group?.titulo || detectionData.groupTitle || detectionData.group?.titulo || null;
			if (!groupTitle && bot && typeof bot.getChatDetails === "function") {
				try {
					const chatDetails = await bot.getChatDetails(chatId);
					if (chatDetails?.name && chatDetails.name !== chatId) {
						groupTitle = chatDetails.name;
						if (group) {
							group.titulo = groupTitle;
							const db = bot?.database || this.database || Database.getInstance();
							if (db && typeof db.saveGroup === "function") {
								db.saveGroup(group).catch(() => {});
							}
						}
					}
				} catch (chatErr) {
					this.logger.debug(`Erro ao obter chatDetails para groupTitle: ${chatErr.message}`);
				}
			}

			const isGroupFilter = Boolean(group?.filters?.nsfw);
			const isDetectAll = this.isDetectAll();

			const groupName = group?.name || chatId;
			const authorName =
				message.authorName || message.name || message.pushName || message.author || "desconhecido";
			const author = message.author || message.authorAlt || "desconhecido";
			const mediaType = detectionData.type || message.type || "mídia";
			const reasonStr = `Vision AI [${mediaType}]: ${detectionData.description || "Conteúdo NSFW detectado"}`;

			const debugContext = {
				groupName,
				groupTitle,
				groupId: chatId,
				botId,
				author,
				authorName,
				detectAll: isDetectAll,
				isDetectAll,
				group
			};

			// Se isNudenetDebug estiver ativo, salva a imagem/mídia de debug
			if (this.isNudenetDebug(debugContext)) {
				try {
					let mediaData =
						detectionData.media ||
						detectionData.image ||
						detectionData.buffer ||
						detectionData.data ||
						detectionData.base64 ||
						null;

					if (!mediaData && message) {
						if (message.content && typeof message.content === "object" && message.content.data) {
							mediaData = message.content.data;
						} else if (Buffer.isBuffer(message.content)) {
							mediaData = message.content;
						} else if (typeof message.content === "string" && message.content.length > 100) {
							mediaData = message.content;
						} else if (typeof message.downloadMedia === "function") {
							try {
								const dl = await message.downloadMedia();
								if (dl && dl.data) {
									mediaData = dl.data;
								}
							} catch (dlErr) {
								this.logger.debug(
									`Erro ao baixar mídia para debug no handleExternalDetection: ${dlErr.message}`
								);
							}
						} else if (message.origin && typeof message.origin.downloadMedia === "function") {
							try {
								const dl = await message.origin.downloadMedia();
								if (dl && dl.data) {
									mediaData = dl.data;
								}
							} catch (dlErr) {
								this.logger.debug(
									`Erro ao baixar origin.downloadMedia para debug no handleExternalDetection: ${dlErr.message}`
								);
							}
						}
					}

					if (mediaData && typeof mediaData === "object" && mediaData.data) {
						mediaData = mediaData.data;
					}

					let defaultExt = "jpg";
					const mime =
						detectionData.mimetype || message?.content?.mimetype || message?.mimetype || "";
					if (mime.includes("webp")) defaultExt = "webp";
					else if (mime.includes("png")) defaultExt = "png";
					else if (mime.includes("gif")) defaultExt = "gif";
					else if (mime.includes("mp4") || mime.includes("video")) defaultExt = "mp4";

					let savedFilename = null;
					if (
						detectionData.videoPath &&
						(await fs.promises
							.stat(detectionData.videoPath)
							.then(() => true)
							.catch(() => false))
					) {
						savedFilename = await this._saveDebugVideo(detectionData.videoPath, debugContext);
					} else if (mediaData) {
						const prefix =
							mediaType === "sticker"
								? "sticker"
								: mediaType === "video"
									? "video"
									: "external_img";
						savedFilename = await this._saveDebugMedia(mediaData, prefix, defaultExt, debugContext);
					}

					await this._appendDebugLog({
						filename: savedFilename || "sem_midia",
						type: mediaType || "imagem",
						group: groupName || chatId,
						groupTitle,
						bot: botId,
						author: `${authorName}/${author}`.replace(/^\/|\/$/g, ""),
						resultText: `NSFW (isNSFW=true) [External: ${detectionData.source || "VisionAI"}]`,
						reason: reasonStr,
						threshold: this.getThreshold(debugContext),
						apiResponse: detectionData,
						detectAll: isDetectAll
					});
				} catch (debugErr) {
					this.logger.error("Erro ao salvar mídia de debug no handleExternalDetection:", debugErr);
				}
			}

			const groupDisplay =
				groupTitle && groupTitle !== groupName
					? `${groupTitle} (${groupName})`
					: groupTitle || groupName;

			if (isGroupFilter) {
				this.logger.info(
					`[${botId}][${groupDisplay}] Mensagem NSFW filtrada retroativamente (${detectionData.source || "External"}) - motivo: ${reasonStr} [enviado por ${authorName}/${author}]`
				);

				// Deleta a mensagem original
				let deleted = false;
				try {
					if (message.origin && typeof message.origin.delete === "function") {
						await message.origin.delete(true);
						deleted = true;
					} else if (bot && typeof bot.deleteMessageByKey === "function") {
						const msgId = message.origin?.id?.id || message.id;
						await bot.deleteMessageByKey({
							remoteJid: chatId,
							id: msgId,
							fromMe: false,
							participant: author
						});
						deleted = true;
					}
				} catch (delErr) {
					this.logger.debug(
						`[${groupName}] Mensagem já havia sido deletada ou erro ao deletar: ${delErr.message}`
					);
				}

				// Purgar stickers associados se a mensagem for originária de comando de sticker
				if (bot?.eventHandler && typeof bot.eventHandler.getSentStickersForMessage === "function") {
					const originalMsgId =
						message.origin?.id?._serialized || message.origin?.id?.id || message.id;
					const sentStickers = bot.eventHandler.getSentStickersForMessage(originalMsgId);
					if (sentStickers && sentStickers.length > 0) {
						for (const s of sentStickers) {
							try {
								if (typeof bot.deleteMessageByKey === "function") {
									await bot.deleteMessageByKey({
										remoteJid: chatId,
										id: s.id,
										fromMe: true
									});
								}
							} catch (stkErr) {
								this.logger.debug(`Erro ao purgar sticker residual: ${stkErr.message}`);
							}
						}
					}
				}

				return { handled: true, deleted, reason: reasonStr };
			} else if (isDetectAll) {
				this.logger.info(
					`[${botId}][${groupDisplay}] Mensagem NSFW detectada via Vision AI (${detectionData.source || "External"}) [DETECT_ALL] - motivo: ${reasonStr} [enviado por ${authorName}/${author}]`
				);
				return { handled: true, deleted: false, reason: reasonStr };
			}

			return { handled: false, deleted: false };
		} catch (err) {
			this.logger.error(`Erro ao processar detecção externa NSFW para o grupo ${chatId}:`, err);
			return { handled: false, deleted: false, error: err.message };
		}
	}

	/**
	 * Obtém uma instância singleton da classe.
	 * @returns {NSFWPredict} - Instância da classe.
	 */
	static getInstance() {
		if (!NSFWPredict.instance) {
			NSFWPredict.instance = new NSFWPredict();
		}
		return NSFWPredict.instance;
	}
}

module.exports = NSFWPredict;
