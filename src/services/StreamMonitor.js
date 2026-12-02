const axios = require("axios");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const Database = require("../utils/Database");
const Logger = require("../utils/Logger");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// TikTok: status 4 = sala encerrada (mesma regra usada pelo tiktok-live-connector)
const TIKTOK_ROOM_STATUS_ENDED = 4;
// Respostas do perfil web para usuário inexistente/banido
const TIKTOK_USER_NOT_FOUND_CODES = [10202, 10221, 10223];
// Polls consecutivos com "user_not_found" antes de pausar o canal (~2h no intervalo padrão)
const TIKTOK_NOT_FOUND_LIMIT = 60;
// Erro da API do TikTok para usuário inexistente (statusCode 19881007)
const TIKTOK_API_USER_NOT_FOUND = /user_not_found|19881007/i;
// Quantos itens do perfil olhar para achar o vídeo mais novo (cobre vídeos fixados)
const TIKTOK_VIDEO_SCAN_LIMIT = 6;
// Só notifica vídeos publicados nas últimas 24h (mesma regra do YouTube)
const TIKTOK_RECENT_VIDEO_MS = 24 * 60 * 60 * 1000;
const TIKTOK_YTDLP_TIMEOUT_MS = 60000;

// Retry helper with exponential backoff for network errors
async function retryWithBackoff(fn, maxAttempts = 3, baseDelay = 2000) {
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await fn();
		} catch (error) {
			const isNetworkError =
				error.code === "EAI_AGAIN" ||
				error.code === "ETIMEDOUT" ||
				error.code === "ECONNREFUSED" ||
				error.code === "ECONNRESET" ||
				error.code === "ENOTFOUND";
			if (!isNetworkError) {
				// Non-network errors (auth, rate limit, etc.) — rethrow immediately
				throw error;
			}
			if (attempt === maxAttempts) {
				// Exhausted retries — rethrow
				throw error;
			}
			const delay = baseDelay * Math.pow(2, attempt - 1) + Math.random() * 1000;
			await sleep(delay);
		}
	}
}

// Check if error is a DNS/network error (not an API/auth error)
function isNetworkError(error) {
	return (
		error.code === "EAI_AGAIN" ||
		error.code === "ETIMEDOUT" ||
		error.code === "ECONNREFUSED" ||
		error.code === "ECONNRESET" ||
		error.code === "ENOTFOUND"
	);
}

class StreamMonitor extends EventEmitter {
	// Propriedade estática para armazenar a instância única
	static instance = null;

	/**
	 * Obtém a instância singleton do StreamMonitor
	 * @param {Array} [channels=[]] - Canais iniciais para monitorar (usado apenas na primeira instanciação)
	 * @returns {StreamMonitor} A instância única do StreamMonitor
	 */
	static getInstance(channels = [], totalBots = 50) {
		if (!StreamMonitor.instance) {
			StreamMonitor.instance = new StreamMonitor(channels, totalBots);
		}
		return StreamMonitor.instance;
	}

	constructor(channels = [], totalBots = 50) {
		// Se já existir uma instância, retorna ela
		if (StreamMonitor.instance) {
			return StreamMonitor.instance;
		}

		super();

		this.setMaxListeners(totalBots);

		this.database = Database.getInstance();
		//this.monitoringDbPath = path.join(this.database.databasePath, "monitoramento.json"); // Deprecated
		this.dbNameMonitor = "stream_monitor";
		this.dbNameYt = "ytchannels";

		this.channels = [];
		this.streamStatuses = {};
		this.lastPersistedStatuses = {};
		this.twitchToken = null;
		this.kickToken = null; // Added for Kick token
		this.twitchClientId = process.env.TWITCH_CLIENT_ID;
		this.twitchClientSecret = process.env.TWITCH_CLIENT_SECRET;
		this.kickClientId = process.env.KICK_CLIENT_ID;
		this.kickClientSecret = process.env.KICK_CLIENT_SECRET;

		this.pollingInterval = 60000 * 3; // 3 minute default polling interval (fallback/legado)
		this.pollingIntervalBatches = 30000; // between batches
		this.pollingTimers = {
			twitch: null,
			kick: null,
			youtube: null,
			tiktok: null
		};
		this.customPollingIntervals = {
			twitch: null,
			kick: null,
			youtube: null,
			tiktok: null
		};

		this.youtubeNotFounds = {};
		this.youtubeApiKey = process.env.YOUTUBE_API_KEY || null;
		this.youtubeHeaders = {
			"User-Agent":
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
			"Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
			Cookie: "SOCS=CAESEwgDEgk2MTc4MjE5MzAaAmVuIAEaBgiA_LuuBg; CONSENT=YES+"
		};
		this.twitchNotFounds = {};
		this.kickNotFounds = {};
		this.tiktokNotFounds = {};
		// Chave opcional do Euler Stream (sign server usado pelo tiktok-live-connector como último fallback)
		this.tiktokSignApiKey = process.env.TIKTOK_SIGN_API_KEY || null;
		this.tiktokVideoCheckIntervalMs =
			(parseInt(process.env.TIKTOK_VIDEO_CHECK_MINUTES, 10) || 15) * 60 * 1000;
		this.tiktokLastVideoCheck = {};
		this.tiktokConnections = new Map();
		this._tiktokLibPromise = null;
		this.twitchRateLimitedUntil = null;
		this.kickRateLimitedUntil = null;
		this.twitchRateLimit = {
			limit: 800,
			remaining: 800,
			reset: 0
		};
		this.reactivationTimer = null;

		// Flag para verificar se o monitoramento está ativo
		this.isMonitoring = false;
		this.isReady = false;

		this.isPolling = {
			twitch: false,
			kick: false,
			youtube: false,
			tiktok: false
		};

		this.logger = new Logger("stream-monitor");

		// Cache em disco para controle de duplicatas em caso de reset de DB
		this.notifiedCache = new Set();
		this.notifiedCacheFile = path.join(this.database.databasePath, "notified_streams_cache.json");
		this._loadNotifiedCache();

		this.logger.info("Service StreamMonitor carregado (modo singleton - SQLite)");

		// Initialize database
		this.initPromise = this._initDatabase();

		this.initPromise.then(() => {
			this.isReady = true;
			this.logger.info("StreamMonitor SQLite pronto.");
			// Subscribe to initial channels if provided
			if (channels.length > 0) {
				channels.forEach((channel) => {
					this.subscribe(channel.name, channel.source);
				});
			}
		});

		// Define esta instância como a instância singleton
		StreamMonitor.instance = this;
	}

	/**
	 * Initialize the monitoring database
	 * @private
	 */
	async _initDatabase() {
		try {
			// Stream Monitor DB
			await this.database.getSQLiteDb(
				this.dbNameMonitor,
				`
            CREATE TABLE IF NOT EXISTS monitored_channels (
                name TEXT NOT NULL,
                platform TEXT NOT NULL,
                subscribed_at TEXT,
                PRIMARY KEY (name, platform)
            );
            CREATE TABLE IF NOT EXISTS stream_status (
                platform TEXT NOT NULL,
                channel_name TEXT NOT NULL,
                is_live INTEGER DEFAULT 0,
                title TEXT,
                game TEXT,
                thumbnail TEXT,
                viewer_count INTEGER,
                started_at TEXT,
                last_checked TEXT,
                last_video_id TEXT,
                last_video_data TEXT,
                last_event_type TEXT,
                last_event_time TEXT,
                PRIMARY KEY (platform, channel_name)
            );
        `
			);

			// Ensure new columns exist (migration check)
			try {
				const cols = await this.database.mappers.all(
					this.dbNameMonitor,
					"PRAGMA table_info(stream_status)",
					[]
				);
				const colNames = new Set((cols || []).map((c) => c.name));
				if (!colNames.has("last_event_type")) {
					await this.database.dbRun(
						this.dbNameMonitor,
						"ALTER TABLE stream_status ADD COLUMN last_event_type TEXT"
					);
				}
				if (!colNames.has("last_event_time")) {
					await this.database.dbRun(
						this.dbNameMonitor,
						"ALTER TABLE stream_status ADD COLUMN last_event_time TEXT"
					);
				}
			} catch (migrationErr) {
				this.logger.debug("Migration check notice for stream_status:", migrationErr.message);
			}

			// Migration: normalize all channel_name values to lowercase and remove case-variant duplicates.
			// This prevents the bug where 'zfaalcon' and 'zFaalcon' produce two rows with conflicting
			// is_live / lastEventType values, causing streamOffline to be incorrectly suppressed.
			try {
				// Find all rows where channel_name is not already lowercase
				const nonLower = await this.database.dbAll(
					this.dbNameMonitor,
					"SELECT platform, channel_name, last_checked FROM stream_status WHERE channel_name != LOWER(channel_name)"
				);

				if (nonLower.length > 0) {
					this.logger.info(
						`[Migration] Normalizing ${nonLower.length} channel_name(s) to lowercase in stream_status...`
					);

					for (const row of nonLower) {
						const lcName = row.channel_name.toLowerCase();
						// Check if a lowercase row already exists for this platform/channel
						const existing = await this.database.dbAll(
							this.dbNameMonitor,
							"SELECT channel_name, last_checked FROM stream_status WHERE platform = ? AND channel_name = ?",
							[row.platform, lcName]
						);

						if (existing.length > 0) {
							// Both variants exist — keep the more recent one (already lowercase)
							const keepLower =
								!existing[0].last_checked ||
								!row.last_checked ||
								existing[0].last_checked >= row.last_checked;

							if (keepLower) {
								// The lowercase row is more recent — delete the mixed-case one
								await this.database.dbRun(
									this.dbNameMonitor,
									"DELETE FROM stream_status WHERE platform = ? AND channel_name = ?",
									[row.platform, row.channel_name]
								);
								this.logger.info(
									`[Migration] Removed stale case-variant row: ${row.platform}:${row.channel_name} (keeping ${lcName})`
								);
							} else {
								// The mixed-case row is more recent — update it to lowercase and delete the old lowercase one
								await this.database.dbRun(
									this.dbNameMonitor,
									"DELETE FROM stream_status WHERE platform = ? AND channel_name = ?",
									[row.platform, lcName]
								);
								await this.database.dbRun(
									this.dbNameMonitor,
									"UPDATE stream_status SET channel_name = ? WHERE platform = ? AND channel_name = ?",
									[lcName, row.platform, row.channel_name]
								);
								this.logger.info(
									`[Migration] Replaced stale lowercase row with newer: ${row.platform}:${row.channel_name} → ${lcName}`
								);
							}
						} else {
							// No lowercase duplicate — just rename in-place
							await this.database.dbRun(
								this.dbNameMonitor,
								"UPDATE stream_status SET channel_name = ? WHERE platform = ? AND channel_name = ?",
								[lcName, row.platform, row.channel_name]
							);
						}
					}
					this.logger.info("[Migration] channel_name normalization complete.");
				}

				// Same normalization for monitored_channels
				const nonLowerMc = await this.database.dbAll(
					this.dbNameMonitor,
					"SELECT name, platform FROM monitored_channels WHERE name != LOWER(name)"
				);
				for (const row of nonLowerMc) {
					const lcName = row.name.toLowerCase();
					const existsMc = await this.database.dbAll(
						this.dbNameMonitor,
						"SELECT name FROM monitored_channels WHERE platform = ? AND name = ?",
						[row.platform, lcName]
					);
					if (existsMc.length > 0) {
						await this.database.dbRun(
							this.dbNameMonitor,
							"DELETE FROM monitored_channels WHERE platform = ? AND name = ?",
							[row.platform, row.name]
						);
					} else {
						await this.database.dbRun(
							this.dbNameMonitor,
							"UPDATE monitored_channels SET name = ? WHERE platform = ? AND name = ?",
							[lcName, row.platform, row.name]
						);
					}
				}
			} catch (normErr) {
				this.logger.error(
					"[Migration] Error normalizing channel_name to lowercase:",
					normErr.message
				);
			}

			// YouTube Cache DB
			await this.database.getSQLiteDb(
				this.dbNameYt,
				`
            CREATE TABLE IF NOT EXISTS channel_cache (
                channel_handle TEXT PRIMARY KEY,
                channel_id TEXT NOT NULL
            );
        `
			);

			await this._loadStateFromDB();
		} catch (error) {
			this.logger.error("Error initializing database:", error);
		}
	}

	/**
	 * Load state from SQLite to memory
	 * @private
	 */
	async _loadStateFromDB() {
		try {
			// Load channels
			const channelRows = await this.database.dbAll(
				this.dbNameMonitor,
				"SELECT * FROM monitored_channels"
			);
			const loadedChannels = channelRows.map((r) => ({
				name: r.name,
				source: r.platform,
				subscribedAt: r.subscribed_at
			}));

			// Merge with potentially already subscribed channels (memory)
			for (const ch of loadedChannels) {
				const exists = this.channels.find(
					(c) => c.name.toLowerCase() === ch.name.toLowerCase() && c.source === ch.source
				);
				if (!exists) {
					this.channels.push(ch);
				}
			}

			// Load statuses
			const statusRows = await this.database.dbAll(
				this.dbNameMonitor,
				"SELECT * FROM stream_status ORDER BY last_checked ASC"
			);
			for (const row of statusRows) {
				const key = `${row.platform}:${row.channel_name.toLowerCase()}`;

				// If already in memory (updated by early polls or subscribes), don't overwrite with old DB data
				if (this.streamStatuses[key] && this.streamStatuses[key].lastChecked) {
					continue;
				}

				let lastVideo = null;
				if (row.last_video_data) {
					try {
						lastVideo = JSON.parse(row.last_video_data);
					} catch (e) {
						this.logger.debug(
							`[StreamMonitor] Failed to parse last_video_data for ${key}:`,
							e.message
						);
					}
				}

				// Failsafe: If live but no event history, assume notified at start
				let lastEventType = row.last_event_type;
				let lastEventTime = row.last_event_time;

				if (!!row.is_live && !lastEventTime) {
					lastEventType = "streamOnline";
					lastEventTime = row.started_at || new Date().toISOString();
					this.logger.info(`[Failsafe] Assuming ${key} was already notified at ${lastEventTime}`);
				}

				this.streamStatuses[key] = {
					isLive: !!row.is_live,
					title: row.title,
					game: row.game,
					thumbnail: row.thumbnail,
					viewerCount: row.viewer_count,
					startedAt: row.started_at,
					lastChecked: row.last_checked,
					lastVideo,
					platform: row.platform,
					channelName: row.channel_name,
					lastEventType,
					lastEventTime
				};

				this.lastPersistedStatuses[key] = {
					isLive: !!row.is_live,
					title: row.title,
					game: row.game,
					lastVideo: lastVideo ? { id: lastVideo.id } : null,
					lastEventType,
					lastEventTime
				};
			}

			this.logger.info(
				`Loaded ${this.channels.length} channels and ${statusRows.length} statuses from DB.`
			);
		} catch (error) {
			this.logger.error("Error loading state from DB:", error);
		}
	}

	/**
	 * Save channel to DB
	 * @private
	 */
	async _saveChannelToDB(channel) {
		try {
			await this.database.dbRun(
				this.dbNameMonitor,
				`
              INSERT OR REPLACE INTO monitored_channels (name, platform, subscribed_at)
              VALUES (?, ?, ?)
          `,
				[channel.name.toLowerCase(), channel.source, channel.subscribedAt]
			);
		} catch (error) {
			this.logger.error(`Error saving channel ${channel.name} to DB:`, error);
		}
	}

	/**
	 * Remove channel from DB
	 * @private
	 */
	async _removeChannelFromDB(channelName, platform) {
		try {
			const normalizedName = channelName.toLowerCase();
			await this.database.dbRun(
				this.dbNameMonitor,
				`
              DELETE FROM monitored_channels WHERE name = ? AND platform = ?
          `,
				[normalizedName, platform]
			);

			await this.database.dbRun(
				this.dbNameMonitor,
				`
              DELETE FROM stream_status WHERE channel_name = ? AND platform = ?
          `,
				[normalizedName, platform]
			);
		} catch (error) {
			this.logger.error(`Error removing channel ${channelName} from DB:`, error);
		}
	}

	/**
	 * Check if the stream status has changed significantly enough to write to the database.
	 * Significant changes include platform live state, stream title, game, or last video id/event history.
	 * Minor details like lastChecked or viewerCount are kept in memory and do not trigger DB writes.
	 * @param {string} key - The channel key (platform:name)
	 * @param {Object} newStatus - The new status object
	 * @returns {boolean} - True if a database write is necessary
	 * @private
	 */
	_shouldUpdateDB(key, newStatus) {
		const oldStatus = this.lastPersistedStatuses[key];
		if (!oldStatus) {
			return true;
		}

		const newVideoId = newStatus.lastVideo ? newStatus.lastVideo.id : null;
		const oldVideoId = oldStatus.lastVideo ? oldStatus.lastVideo.id : null;

		return (
			!!newStatus.isLive !== !!oldStatus.isLive ||
			newStatus.title !== oldStatus.title ||
			newStatus.game !== oldStatus.game ||
			newVideoId !== oldVideoId ||
			newStatus.lastEventType !== oldStatus.lastEventType ||
			newStatus.lastEventTime !== oldStatus.lastEventTime
		);
	}

	/**
	 * Update stream status in DB
	 * @private
	 */
	async _updateStatusInDB(key, status) {
		try {
			const [platform, channelName] = key.split(":");
			const lastVideoData = status.lastVideo ? JSON.stringify(status.lastVideo) : null;
			const lastVideoId = status.lastVideo ? status.lastVideo.id : null;

			// Check if a database write is actually required
			if (!this._shouldUpdateDB(key, status)) {
				return;
			}

			await this.database.dbRun(
				this.dbNameMonitor,
				`
              INSERT OR REPLACE INTO stream_status 
              (platform, channel_name, is_live, title, game, thumbnail, viewer_count, started_at, last_checked, last_video_id, last_video_data, last_event_type, last_event_time)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
				[
					status.platform || platform,
					(status.channelName || channelName).toLowerCase(),
					status.isLive ? 1 : 0,
					status.title,
					status.game,
					status.thumbnail,
					status.viewerCount,
					status.startedAt,
					status.lastChecked,
					lastVideoId,
					lastVideoData,
					status.lastEventType || null,
					status.lastEventTime || null
				]
			);

			// Cache the new persisted state
			this.lastPersistedStatuses[key] = {
				isLive: !!status.isLive,
				title: status.title,
				game: status.game,
				lastVideo: status.lastVideo ? { id: status.lastVideo.id } : null,
				lastEventType: status.lastEventType,
				lastEventTime: status.lastEventTime
			};
		} catch (error) {
			this.logger.error(`Error updating status for ${key} in DB:`, error);
		}
	}

	/**
	 * Safely emit event avoiding duplicates
	 * @private
	 */
	async _emitIfSafe(eventName, data) {
		const channelKey = `${data.platform}:${data.channelName.toLowerCase()}`;
		const status = this.streamStatuses[channelKey];

		if (!status) {
			this.emit(eventName, data);
			return;
		}

		// Strict alternation for stream status (Prevent duplicated On/Off notifications)
		if (eventName === "streamOnline" && status.lastEventType === "streamOnline") {
			this.logger.info(
				`[Failsafe] Suppressing duplicate ${eventName} for ${channelKey} (Strict alternation enforced)`
			);
			return;
		}

		if (eventName === "streamOffline" && status.lastEventType === "streamOffline") {
			// We can be less verbose here as offline-after-offline is common if polling glitches
			// this.logger.info(`[Failsafe] Suppressing duplicate ${eventName} for ${channelKey}`);
			return;
		}

		// Failsafe: Prevent duplicate notification spam using persistent notifiedCache (even if DB is restored/reset)
		let notificationKey;
		if (eventName === "streamOnline") {
			if (data.platform === "youtube" && data.videoId) {
				notificationKey = `online:${data.platform}:${data.channelName.toLowerCase()}:${data.videoId}`;
			} else if (data.platform === "tiktok" && data.roomId) {
				notificationKey = `online:${data.platform}:${data.channelName.toLowerCase()}:${data.roomId}`;
			} else {
				const startedAt = data.startedAt || (status && status.startedAt);
				if (startedAt) {
					notificationKey = `online:${data.platform}:${data.channelName.toLowerCase()}:${startedAt}`;
				}
			}
		} else if (eventName === "newVideo") {
			if (data.videoId) {
				notificationKey = `video:${data.platform}:${data.channelName.toLowerCase()}:${data.videoId}`;
			}
		}

		if (notificationKey) {
			if (this.notifiedCache.has(notificationKey)) {
				this.logger.info(
					`[Failsafe] Suppressing duplicate ${eventName} notification for ${channelKey} (Already in notifiedCache: ${notificationKey})`
				);
				return;
			}
			this._addNotifiedCache(notificationKey);
		}

		// For 'newVideo', the caller (poll function) handles ID uniqueness check.
		// We pass it through here to ensure history is updated.

		// Update history
		status.lastEventType = eventName;
		status.lastEventTime = new Date().toISOString();

		// Emit
		this.emit(eventName, data);

		// Persist the event history immediately
		await this._updateStatusInDB(channelKey, status);
	}

	/**
	 * Carrega o cache de transmissões/vídeos notificados do arquivo JSON
	 * @private
	 */
	_loadNotifiedCache() {
		try {
			if (fs.existsSync(this.notifiedCacheFile)) {
				const data = JSON.parse(fs.readFileSync(this.notifiedCacheFile, "utf8"));
				if (Array.isArray(data)) {
					const now = Date.now();
					const cutoff = now - 48 * 60 * 60 * 1000; // 48 horas de retenção

					data.forEach((entry) => {
						if (entry && entry.key && entry.timestamp && entry.timestamp > cutoff) {
							this.notifiedCache.add(entry.key);
						}
					});
					this.logger.info(
						`Carregado cache de notificações com ${this.notifiedCache.size} chaves ativas.`
					);
				}
			}
		} catch (error) {
			this.logger.error("Erro ao carregar cache de notificações:", error);
		}
	}

	/**
	 * Adiciona uma chave ao cache de notificações e persiste em disco
	 * @private
	 */
	_addNotifiedCache(key) {
		this.notifiedCache.add(key);
		try {
			let currentCache = [];
			if (fs.existsSync(this.notifiedCacheFile)) {
				try {
					currentCache = JSON.parse(fs.readFileSync(this.notifiedCacheFile, "utf8")) || [];
				} catch (e) {
					this.logger.debug("[StreamMonitor] Failed to read notifiedCacheFile:", e.message);
				}
			}

			const now = Date.now();
			const cutoff = now - 48 * 60 * 60 * 1000;

			// Filtra chaves antigas e adiciona a nova
			currentCache = currentCache.filter(
				(entry) => entry && entry.timestamp && entry.timestamp > cutoff
			);
			currentCache.push({ key, timestamp: now });

			this.database.saveJSONToFile(this.notifiedCacheFile, currentCache);
		} catch (error) {
			this.logger.error("Erro ao salvar cache de notificações:", error);
		}
	}

	/**
	 * Start monitoring all channels
	 */
	/**
	 * Calcula matematicamente o intervalo mínimo ideal de polling para a Twitch
	 * baseando-se no número de canais ativos, tamanho do lote e limites da API (Helix).
	 *
	 * Modelo matemático:
	 * - Limite oficial Twitch: 800 requisições / minuto (janela deslizante de 60s)
	 * - Capacidade máxima por requisição (/helix/streams?user_login=...): 100 logins (usamos 80 por segurança de URL)
	 * - Fator de utilização alvo (alvo de segurança): 60% = 480 req/min
	 *   Reservando 40% (320 req/min) para comandos do bot (!live, status, exists, fallback de falhas)
	 * - Número de lotes por ciclo: K = Math.ceil(N_canais / batchSize)
	 * - Máximo de ciclos por minuto permitidos pelo rate limit: C_max = R_alvo / K
	 * - Intervalo mínimo pelo rate limit: I_rateLimit = (60 * K) / R_alvo
	 * - Piso físico de utilidade: 30 segundos (o CDN/edge da Twitch atualiza o status de live a cada ~15-20s)
	 * - Tempo estimado de execução do ciclo: T_exec = K * (tempo_http + delay_entre_lotes)
	 *
	 * @param {number} [channelCount] - Quantidade de canais Twitch
	 * @returns {{ intervalMs: number, batchSize: number, batches: number, reqsPerMinute: number, utilizationPct: number, reason: string }}
	 */
	calculateOptimalTwitchInterval(channelCount = null) {
		const count =
			channelCount ?? this.channels.filter((c) => c.source.toLowerCase() === "twitch").length;
		if (count === 0) {
			return {
				intervalMs: 60000,
				batchSize: 80,
				batches: 0,
				reqsPerMinute: 0,
				utilizationPct: 0,
				reason: "Twitch: sem canais cadastrados (padrão 60s)"
			};
		}

		const batchSize = 80;
		const batches = Math.ceil(count / batchSize);

		const TWITCH_RATE_LIMIT_PER_MIN = 800; // Helix App Token limit
		const TARGET_UTILIZATION = 0.6; // 60% da cota para polling (480 req/min)
		const MAX_POLLING_REQS_PER_MIN = TWITCH_RATE_LIMIT_PER_MIN * TARGET_UTILIZATION;

		// Intervalo mínimo imposto pelo rate limit
		const minIntervalRateLimitSec = (60 * batches) / MAX_POLLING_REQS_PER_MIN;

		// Tempo estimado para executar todos os lotes (HTTP ~300ms + delay 350ms)
		const estimatedCycleExecSec = batches * 0.65;

		// Piso físico / cache da Twitch CDN (30s)
		const PHYSICAL_FLOOR_SEC = 30;

		const optimalSec = Math.max(
			PHYSICAL_FLOOR_SEC,
			Math.ceil(minIntervalRateLimitSec),
			Math.ceil(estimatedCycleExecSec + 5)
		);

		const intervalMs = optimalSec * 1000;
		const cyclesPerMin = 60 / optimalSec;
		const reqsPerMinute = Math.round(cyclesPerMin * batches);
		const utilizationPct = Math.round((reqsPerMinute / TWITCH_RATE_LIMIT_PER_MIN) * 100);

		return {
			intervalMs,
			batchSize,
			batches,
			reqsPerMinute,
			utilizationPct,
			reason: `Twitch: ${count} canais em ${batches} lote(s) de até ${batchSize} -> ${optimalSec}s por busca (~${reqsPerMinute} req/min = ${utilizationPct}% da cota)`
		};
	}

	/**
	 * Calcula matematicamente o intervalo mínimo ideal de polling para a Kick
	 * baseando-se no número de canais ativos, tamanho do lote e limites da API da Kick.
	 *
	 * Modelo matemático:
	 * - Limite seguro Kick API (com OAuth Bearer Token e Cloudflare): ~60 requisições / minuto
	 * - Capacidade máxima por requisição (/public/v1/channels?slug=...): 50 slugs (usamos 25 por segurança de 400 bad request)
	 * - Fator de utilização alvo: 50% (30 req/min = 1 requisição a cada 2s no máx)
	 * - Número de lotes por ciclo: K = Math.ceil(N_canais / batchSize)
	 * - Intervalo mínimo pelo rate limit: I_rateLimit = (60 * K) / 30 = 2 * K segundos
	 * - Piso de segurança da Kick: 45 segundos (Kick é mais sensível a polling frequente que a Twitch)
	 *
	 * @param {number} [channelCount] - Quantidade de canais Kick
	 * @returns {{ intervalMs: number, batchSize: number, batches: number, reqsPerMinute: number, utilizationPct: number, reason: string }}
	 */
	calculateOptimalKickInterval(channelCount = null) {
		const count =
			channelCount ?? this.channels.filter((c) => c.source.toLowerCase() === "kick").length;
		if (count === 0) {
			return {
				intervalMs: 60000,
				batchSize: 25,
				batches: 0,
				reqsPerMinute: 0,
				utilizationPct: 0,
				reason: "Kick: sem canais cadastrados (padrão 60s)"
			};
		}

		const batchSize = 25;
		const batches = Math.ceil(count / batchSize);

		const KICK_SAFE_LIMIT_PER_MIN = 60;
		const TARGET_UTILIZATION = 0.5; // 50% = 30 req/min
		const MAX_POLLING_REQS_PER_MIN = KICK_SAFE_LIMIT_PER_MIN * TARGET_UTILIZATION;

		const minIntervalRateLimitSec = (60 * batches) / MAX_POLLING_REQS_PER_MIN;
		const estimatedCycleExecSec = batches * 1.3;

		// Piso de segurança da Kick (45s)
		const PHYSICAL_FLOOR_SEC = 45;

		const optimalSec = Math.max(
			PHYSICAL_FLOOR_SEC,
			Math.ceil(minIntervalRateLimitSec),
			Math.ceil(estimatedCycleExecSec + 5)
		);

		const intervalMs = optimalSec * 1000;
		const cyclesPerMin = 60 / optimalSec;
		const reqsPerMinute = Math.round(cyclesPerMin * batches);
		const utilizationPct = Math.round((reqsPerMinute / KICK_SAFE_LIMIT_PER_MIN) * 100);

		return {
			intervalMs,
			batchSize,
			batches,
			reqsPerMinute,
			utilizationPct,
			reason: `Kick: ${count} canais em ${batches} lote(s) de até ${batchSize} -> ${optimalSec}s por busca (~${reqsPerMinute} req/min = ${utilizationPct}% da cota)`
		};
	}

	/**
	 * Intervalo para YouTube (baseado em RSS XML feed)
	 * @returns {{ intervalMs: number, reason: string }}
	 */
	calculateOptimalYoutubeInterval(channelCount = null) {
		const count =
			channelCount ?? this.channels.filter((c) => c.source.toLowerCase() === "youtube").length;
		const optimalSec = count > 50 ? 180 : 120;
		return {
			intervalMs: optimalSec * 1000,
			reason: `YouTube: ${count} canais -> ${optimalSec}s por busca (RSS XML)`
		};
	}

	/**
	 * Intervalo para TikTok (scraping da página /live, sem API oficial).
	 * Conservador para não ser bloqueado pelo TikTok; vídeos novos são checados em cadência própria.
	 * @returns {{ intervalMs: number, reason: string }}
	 */
	calculateOptimalTiktokInterval(channelCount = null) {
		const count =
			channelCount ?? this.channels.filter((c) => c.source.toLowerCase() === "tiktok").length;
		let optimalSec = 120;
		if (count > 60) {
			optimalSec = 300;
		} else if (count > 20) {
			optimalSec = 180;
		}
		const videoMin = Math.round(this.tiktokVideoCheckIntervalMs / 60000);
		return {
			intervalMs: optimalSec * 1000,
			reason: `TikTok: ${count} canais -> ${optimalSec}s por busca de live (vídeos a cada ${videoMin}min)`
		};
	}

	/**
	 * Agenda o próximo ciclo de polling para uma plataforma específica
	 * usando agendamento recursivo (evita sobreposição de ciclos e adapta intervalos em tempo real).
	 * @private
	 * @param {string} platform - "twitch" | "kick" | "youtube" | "tiktok"
	 * @param {number} [delayMs=0] - Tempo de espera em ms antes de executar
	 */
	_schedulePlatformLoop(platform, delayMs = 0) {
		if (!this.isMonitoring) return;

		if (this.pollingTimers[platform]) {
			clearTimeout(this.pollingTimers[platform]);
			this.pollingTimers[platform] = null;
		}

		this.pollingTimers[platform] = setTimeout(async () => {
			if (!this.isMonitoring) return;
			if (this.isPolling[platform]) {
				this.logger.debug(`[schedulePlatformLoop] Skipping concurrent poll loop for ${platform}`);
				return;
			}

			this.isPolling[platform] = true;
			let nextDelayMs = 30000;
			try {
				if (platform === "twitch") {
					await this._pollTwitchChannels();
					const calc = this.calculateOptimalTwitchInterval();
					nextDelayMs = this.customPollingIntervals?.twitch || calc.intervalMs;

					// Se o rate limit da Twitch estiver baixo, aguarda o reset do bucket
					if (this.twitchRateLimit.remaining < 100 && this.twitchRateLimit.reset) {
						const secondsToReset = Math.max(
							1,
							this.twitchRateLimit.reset - Math.floor(Date.now() / 1000)
						);
						const safeDelay = (secondsToReset + 2) * 1000;
						if (safeDelay > nextDelayMs) {
							this.logger.warn(
								`[_schedulePlatformLoop][twitch] RateLimit baixo (${this.twitchRateLimit.remaining}/${this.twitchRateLimit.limit}). Pausa de segurança por ${secondsToReset}s até reset.`
							);
							nextDelayMs = safeDelay;
						}
					}
				} else if (platform === "kick") {
					await this._pollKickChannels();
					const calc = this.calculateOptimalKickInterval();
					nextDelayMs = this.customPollingIntervals?.kick || calc.intervalMs;

					if (this.kickRateLimitedUntil && Date.now() < this.kickRateLimitedUntil) {
						const waitMs = this.kickRateLimitedUntil - Date.now() + 1000;
						if (waitMs > nextDelayMs) nextDelayMs = waitMs;
					}
				} else if (platform === "youtube") {
					await this._pollYoutubeChannels();
					const calc = this.calculateOptimalYoutubeInterval();
					nextDelayMs = this.customPollingIntervals?.youtube || calc.intervalMs;
				} else if (platform === "tiktok") {
					await this._pollTiktokChannels();
					const calc = this.calculateOptimalTiktokInterval();
					nextDelayMs = this.customPollingIntervals?.tiktok || calc.intervalMs;
				}
			} catch (err) {
				this.logger.error(`[schedulePlatformLoop] Erro no ciclo de polling de ${platform}:`, err);
				nextDelayMs = 60000;
			} finally {
				this.isPolling[platform] = false;
				if (this.isMonitoring) {
					this._schedulePlatformLoop(platform, nextDelayMs);
				}
			}
		}, delayMs);
	}

	/**
	 * Start monitoring all channels
	 */
	async startMonitoring() {
		// Wait for initialization
		await this.initPromise;

		// Evita iniciar o monitoramento várias vezes
		if (this.isMonitoring) {
			this.logger.info("O monitoramento de streams já está ativo (ignorando chamada duplicada)");
			return;
		}

		// Stop any existing polling
		this.stopMonitoring();

		this.isMonitoring = true;

		// Start reactivation timer for paused channels (a cada 5 min)
		this.reactivationTimer = setInterval(() => this.checkPausedChannelsReactivation(), 60000 * 5);
		this.checkPausedChannelsReactivation();

		const twitchCalc = this.calculateOptimalTwitchInterval();
		const kickCalc = this.calculateOptimalKickInterval();
		const ytCalc = this.calculateOptimalYoutubeInterval();
		const tiktokCalc = this.calculateOptimalTiktokInterval();

		this.logger.info(`[startMonitoring] Intervalos calculados para polling de streams:`);
		this.logger.info(`  • ${twitchCalc.reason}`);
		this.logger.info(`  • ${kickCalc.reason}`);
		this.logger.info(`  • ${ytCalc.reason}`);
		this.logger.info(`  • ${tiktokCalc.reason}`);

		// Inicia loops auto-agendados com escalonamento inicial para evitar picos
		this._schedulePlatformLoop("twitch", 0);
		this._schedulePlatformLoop("kick", 1500);
		this._schedulePlatformLoop("youtube", 4000);
		this._schedulePlatformLoop("tiktok", 6000);

		this.logger.info("Monitoramento de streams iniciado (loops auto-agendados otimizados)");
	}

	/**
	 * Stop monitoring all channels
	 */
	stopMonitoring() {
		Object.keys(this.pollingTimers).forEach((platform) => {
			if (this.pollingTimers[platform]) {
				clearTimeout(this.pollingTimers[platform]);
				this.pollingTimers[platform] = null;
			}
		});

		if (this.reactivationTimer) {
			clearInterval(this.reactivationTimer);
			this.reactivationTimer = null;
		}

		this.isMonitoring = false;
		this.logger.info("Monitoramento de streams interrompido");
	}

	/**
	 * Set the polling interval for platforms manually
	 * @param {number} interval - Polling interval in milliseconds
	 * @param {string|null} [platform=null] - "twitch" | "kick" | "youtube" | "tiktok" | null
	 */
	setPollingInterval(interval, platform = null) {
		if (platform && this.customPollingIntervals[platform] !== undefined) {
			this.customPollingIntervals[platform] = interval;
		} else {
			this.customPollingIntervals.twitch = interval;
			this.customPollingIntervals.kick = interval;
			this.customPollingIntervals.youtube = interval;
			this.customPollingIntervals.tiktok = interval;
		}
		this.pollingInterval = interval;
		// Reinicia os loops para aplicar o novo intervalo
		if (this.isMonitoring) {
			this._schedulePlatformLoop("twitch", 0);
			this._schedulePlatformLoop("kick", 1000);
			this._schedulePlatformLoop("youtube", 2000);
			this._schedulePlatformLoop("tiktok", 3000);
		}
	}

	/**
	 * Reseta intervalos customizados e volta a usar o cálculo matemático automático
	 */
	resetToOptimalIntervals() {
		this.customPollingIntervals = {
			twitch: null,
			kick: null,
			youtube: null,
			tiktok: null
		};
		if (this.isMonitoring) {
			this._schedulePlatformLoop("twitch", 0);
			this._schedulePlatformLoop("kick", 1000);
			this._schedulePlatformLoop("youtube", 2000);
			this._schedulePlatformLoop("tiktok", 3000);
		}
	}

	/**
	 * Retorna métricas detalhadas dos intervalos de polling e consumo de rate limit
	 */
	getPollingMetrics() {
		const twitchChannels = this.channels.filter((c) => c.source.toLowerCase() === "twitch");
		const kickChannels = this.channels.filter((c) => c.source.toLowerCase() === "kick");
		const ytChannels = this.channels.filter((c) => c.source.toLowerCase() === "youtube");
		const tiktokChannels = this.channels.filter((c) => c.source.toLowerCase() === "tiktok");

		const twitchCalc = this.calculateOptimalTwitchInterval(twitchChannels.length);
		const kickCalc = this.calculateOptimalKickInterval(kickChannels.length);
		const ytCalc = this.calculateOptimalYoutubeInterval(ytChannels.length);
		const tiktokCalc = this.calculateOptimalTiktokInterval(tiktokChannels.length);

		return {
			isMonitoring: this.isMonitoring,
			twitch: {
				channelCount: twitchChannels.length,
				batchSize: twitchCalc.batchSize,
				batches: twitchCalc.batches,
				intervalSec: Math.round(
					(this.customPollingIntervals?.twitch || twitchCalc.intervalMs) / 1000
				),
				estimatedReqsPerMinute: twitchCalc.reqsPerMinute,
				rateLimitCapacity: 800,
				targetUtilization: `${twitchCalc.utilizationPct}%`,
				liveRateLimit: {
					limit: this.twitchRateLimit.limit,
					remaining: this.twitchRateLimit.remaining,
					resetInSec: this.twitchRateLimit.reset
						? Math.max(0, this.twitchRateLimit.reset - Math.floor(Date.now() / 1000))
						: null
				},
				isRateLimited: !!(this.twitchRateLimitedUntil && Date.now() < this.twitchRateLimitedUntil)
			},
			kick: {
				channelCount: kickChannels.length,
				batchSize: kickCalc.batchSize,
				batches: kickCalc.batches,
				intervalSec: Math.round((this.customPollingIntervals?.kick || kickCalc.intervalMs) / 1000),
				estimatedReqsPerMinute: kickCalc.reqsPerMinute,
				safeCapacity: 60,
				targetUtilization: `${kickCalc.utilizationPct}%`,
				isRateLimited: !!(this.kickRateLimitedUntil && Date.now() < this.kickRateLimitedUntil)
			},
			youtube: {
				channelCount: ytChannels.length,
				intervalSec: Math.round((this.customPollingIntervals?.youtube || ytCalc.intervalMs) / 1000),
				mode: this.youtubeApiKey ? "official_api" : "autonomous",
				hasApiKey: Boolean(this.youtubeApiKey)
			},
			tiktok: {
				channelCount: tiktokChannels.length,
				intervalSec: Math.round(
					(this.customPollingIntervals?.tiktok || tiktokCalc.intervalMs) / 1000
				),
				videoCheckIntervalSec: Math.round(this.tiktokVideoCheckIntervalMs / 1000),
				hasSignApiKey: Boolean(this.tiktokSignApiKey)
			}
		};
	}

	/**
	 * Subscribe to a channel
	 * @param {string} channelName - The name of the channel
	 * @param {string} source - The source platform (twitch, kick, youtube, tiktok)
	 * @returns {boolean} - Success status
	 */
	subscribe(channelName, source) {
		if (!["twitch", "kick", "youtube", "tiktok"].includes(source.toLowerCase())) {
			this.logger.error(
				`Invalid source: ${source}. Must be 'twitch', 'kick', 'youtube', or 'tiktok'`
			);
			return false;
		}

		const normalizedSource = source.toLowerCase();
		const existingChannel = this.channels.find(
			(c) =>
				c.name.toLowerCase() === channelName.toLowerCase() &&
				c.source.toLowerCase() === normalizedSource
		);

		if (!existingChannel) {
			const newChannel = {
				name: channelName,
				source: normalizedSource,
				subscribedAt: new Date().toISOString()
			};

			this.channels.push(newChannel);

			// Initialize status for this channel
			const channelKey = `${normalizedSource}:${channelName.toLowerCase()}`;
			if (!this.streamStatuses[channelKey]) {
				this.streamStatuses[channelKey] = {
					isLive: false,
					lastVideo: null,
					lastChecked: null,
					platform: normalizedSource,
					channelName
				};
			}

			this._saveChannelToDB(newChannel);
			// Do not overwrite DB status with defaults here.
			// Let _loadStateFromDB populate it from history, or polling update it later.
			// this._updateStatusInDB(channelKey, this.streamStatuses[channelKey]);

			return true;
		}

		return false; // Already subscribed
	}

	/**
	 * Unsubscribe from a channel
	 * @param {string} channelName - The name of the channel
	 * @param {string} source - The source platform
	 * @returns {boolean} - Success status
	 */
	unsubscribe(channelName, source) {
		const normalizedSource = source.toLowerCase();
		const initialLength = this.channels.length;

		this.channels = this.channels.filter(
			(c) =>
				!(
					c.name.toLowerCase() === channelName.toLowerCase() &&
					c.source.toLowerCase() === normalizedSource
				)
		);

		// Remove status for this channel
		const channelKey = `${normalizedSource}:${channelName.toLowerCase()}`;
		if (this.streamStatuses[channelKey]) {
			delete this.streamStatuses[channelKey];
		}
		if (this.lastPersistedStatuses && this.lastPersistedStatuses[channelKey]) {
			delete this.lastPersistedStatuses[channelKey];
		}
		if (normalizedSource === "tiktok") {
			delete this.tiktokLastVideoCheck[channelKey];
			this.tiktokConnections.delete(this.sanitizePlatformChannelName(channelName, "tiktok"));
		}

		// Remove from DB
		this._removeChannelFromDB(channelName, normalizedSource);

		return this.channels.length < initialLength;
	}

	/**
	 * Get the status of all monitored streams
	 * @returns {Object} - Status object
	 */
	getStreamStatus() {
		return this.streamStatuses;
	}

	/**
	 * Get the status of a specific channel
	 * @param {string} channelName - The name of the channel
	 * @param {string} source - The source platform
	 * @returns {Object|null} - Channel status or null if not found
	 */
	getChannelStatus(channelName, source) {
		const channelKey = `${source.toLowerCase()}:${channelName.toLowerCase()}`;
		return this.streamStatuses[channelKey] || null;
	}

	/**
	 * Get list of all subscribed channels
	 * @returns {Array} - List of channel objects
	 */
	getSubscribedChannels() {
		return this.channels;
	}

	logErrorToFile(filename, error) {
		try {
			const logErrorFile = path.join(this.database.databasePath, "errors-debug", filename);
			fs.writeFileSync(logErrorFile, error, "utf8");
		} catch (e) {
			this.logger.error(`[logErrorFile] Erro gravando log em arquivo`, e.message);
		}
	}

	/**
	 * Refresh the Twitch API token or load existing token if still valid
	 * @private
	 * @returns {Promise<string|null>} - The valid token or null on error
	 */
	async _refreshTwitchToken() {
		try {
			const tokenFilePath = path.join(this.database.databasePath, "twitch-token.json");

			// Check if we have a saved token that's still valid
			if (fs.existsSync(tokenFilePath)) {
				const tokenData = JSON.parse(fs.readFileSync(tokenFilePath, "utf8"));
				// If token is less than 15 days old, reuse it
				const now = Date.now();
				const tokenAge = now - tokenData.timestamp;
				const fifteenDaysMs = 15 * 24 * 60 * 60 * 1000;

				if (tokenAge < fifteenDaysMs && tokenData.access_token) {
					this.logger.info("Using existing Twitch token (less than 15 days old)");
					this.twitchToken = tokenData.access_token;
					return this.twitchToken;
				}
			}

			// Request a new token
			this.logger.info(`Requesting new Twitch API token`);

			const response = await axios.post("https://id.twitch.tv/oauth2/token", {
				client_id: this.twitchClientId,
				client_secret: this.twitchClientSecret,
				grant_type: "client_credentials"
			});

			if (response.status === 200 && response.data && response.data.access_token) {
				const tokenData = {
					...response.data,
					timestamp: Date.now()
				};
				fs.writeFileSync(tokenFilePath, JSON.stringify(tokenData, null, 2), "utf8");

				this.twitchToken = response.data.access_token;
				this.logger.info("Successfully obtained and saved new Twitch token");
				return this.twitchToken;
			} else {
				this.logger.error(`Unexpected Twitch token response: ${JSON.stringify(response.data)}`);
				return null;
			}
		} catch (error) {
			this.logger.error(`Error refreshing Twitch token: ${error.message}`);
			return null;
		}
	}

	/**
	 * Refresh the Kick API token or load existing token if still valid
	 * @private
	 * @returns {Promise<string|null>} - The valid token or null on error
	 */
	async _refreshKickToken() {
		try {
			const tokenFilePath = path.join(this.database.databasePath, "kick-token.json");

			// Check if we have a saved, unexpired token
			if (fs.existsSync(tokenFilePath)) {
				const tokenData = JSON.parse(fs.readFileSync(tokenFilePath, "utf8"));
				if (tokenData.expires_at && Date.now() < tokenData.expires_at) {
					this.logger.info("Using existing Kick token.");
					this.kickToken = tokenData.access_token;
					return this.kickToken;
				}
			}

			// Request a new token
			this.logger.info(`Requesting new Kick API token`);

			const params = new URLSearchParams();
			params.append("grant_type", "client_credentials");
			params.append("client_id", this.kickClientId);
			params.append("client_secret", this.kickClientSecret);

			const response = await axios.post("https://id.kick.com/oauth/token", params, {
				headers: {
					"Content-Type": "application/x-www-form-urlencoded"
				}
			});

			if (response.status === 200 && response.data && response.data.access_token) {
				const tokenData = {
					...response.data,
					// Calculate expiration time (expires_in is in seconds)
					expires_at: Date.now() + response.data.expires_in * 1000
				};
				fs.writeFileSync(tokenFilePath, JSON.stringify(tokenData, null, 2), "utf8");

				this.kickToken = response.data.access_token;
				this.logger.info("Successfully obtained and saved new Kick token.");
				return this.kickToken;
			} else {
				this.logger.error(`Unexpected Kick token response: ${JSON.stringify(response.data)}`);
				return null;
			}
		} catch (error) {
			this.logger.error(`Error refreshing Kick token (${this.kickClientId}): ${error.message}`);
			return null;
		}
	}

	shuffle(array) {
		for (let i = array.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[array[i], array[j]] = [array[j], array[i]];
		}
		return array;
	}

	/**
	 * Verifica se um canal da Twitch existe
	 * @param {string} channelName - Nome do canal a verificar
	 * @returns {Promise<boolean>} - True se o canal existir, false caso contrário
	 */
	async twitchChannelExists(channelName) {
		try {
			// Ensure we have a valid token
			if (!this.twitchToken) {
				const token = await this._refreshTwitchToken();
				if (!token) return false; // Can't proceed without token
			}

			// Normalize channel name
			const normalizedChannelName = channelName.toLowerCase().trim();

			// Query Twitch API to check if the user exists
			const userResponse = await axios.get(`https://api.twitch.tv/helix/users`, {
				headers: {
					"Client-ID": this.twitchClientId,
					Authorization: `Bearer ${this.twitchToken}`
				},
				params: {
					login: normalizedChannelName
				}
			});

			// If we got data and at least one user, the channel exists
			return userResponse.data && userResponse.data.data && userResponse.data.data.length > 0;
		} catch (error) {
			// If unauthorized, try to refresh token and try again
			if (error.response && error.response.status === 401) {
				await this._refreshTwitchToken();
				// Try one more time with the new token
				try {
					const userResponse = await axios.get(`https://api.twitch.tv/helix/users`, {
						headers: {
							"Client-ID": this.twitchClientId,
							Authorization: `Bearer ${this.twitchToken}`
						},
						params: {
							login: channelName.toLowerCase().trim()
						}
					});

					return userResponse.data && userResponse.data.data && userResponse.data.data.length > 0;
				} catch (retryError) {
					this.logger.error(
						`Error checking if Twitch channel exists (retry): ${channelName}`,
						retryError.message
					);
					return true;
				}
			}

			this.logger.error(`Error checking if Twitch channel exists: ${channelName}`, error.message);
			return true;
		}
	}

	/**
	 * Verifica se um canal do Kick existe
	 * @param {string} channelName - Nome do canal a verificar
	 * @returns {Promise<boolean>} - True se o canal existir, false caso contrário
	 */
	async kickChannelExists(channelName) {
		try {
			if (!this.kickToken) {
				const token = await this._refreshKickToken();
				if (!token) return false;
			}

			const sanitizedName = this.sanitizePlatformChannelName(channelName ?? "", "kick");
			if (!sanitizedName) return false;

			const response = await axios.get(
				`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(sanitizedName)}`,
				{
					headers: {
						Authorization: `Bearer ${this.kickToken}`,
						Accept: "application/json"
					},
					timeout: 10000
				}
			);

			return !!(
				response.status === 200 &&
				response.data &&
				Array.isArray(response.data.data) &&
				response.data.data.length > 0
			);
		} catch (error) {
			if (error.response && error.response.status === 401) {
				this.kickToken = null;
				await this._refreshKickToken();
				try {
					const sanitizedName = this.sanitizePlatformChannelName(channelName ?? "", "kick");
					const retryResponse = await axios.get(
						`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(sanitizedName)}`,
						{
							headers: {
								Authorization: `Bearer ${this.kickToken}`,
								Accept: "application/json"
							},
							timeout: 10000
						}
					);
					return !!(
						retryResponse.status === 200 &&
						retryResponse.data &&
						Array.isArray(retryResponse.data.data) &&
						retryResponse.data.data.length > 0
					);
				} catch (retryError) {
					this.logger.error(
						`Error checking if Kick channel exists (retry): ${channelName} - ${retryError.message}`
					);
					return false;
				}
			}

			// Se status for 400, o canal é inválido ou não existe na Kick
			if (error.response && error.response.status === 400) {
				return false;
			}

			this.logger.error(`Error checking if Kick channel exists: ${channelName} - ${error.message}`);
			return false;
		}
	}

	async cleanupChannelList(channelsObj) {
		try {
			const channels = channelsObj.map((ch) => ch.name);
			this.logger.info(
				`[cleanupChannelList] Algum dos canais desta lista pode estar com erro, verificando todos: `,
				channels
			);
			const groups = await this.database.getGroups();

			const channelsToRemove = [];

			// Processa cada grupo
			for (const channelCheck of channels) {
				// Procura quais grupos tem esse canal

				let channelHasGroup = false;
				for (const group of groups) {
					if (group.twitch && Array.isArray(group.twitch)) {
						for (const gpChannel of group.twitch) {
							if (gpChannel.channel == channelCheck) {
								channelHasGroup = true;

								if (channelCheck.includes("http://") || channelCheck.includes("https://")) {
									this.logger.info(
										`[cleanupChannelList] Canal Twitch formato de link: ${channelCheck} - Removendo do grupo ${group.id} (${group.name ?? "sem nome"})`
									);
									channelsToRemove.push(channelCheck.toLowerCase());
									continue;
								}

								// Ok, canal está num grupo e não é link, mas esse canal existe?
								const channelExists = await this.twitchChannelExists(channelCheck);

								if (!channelExists) {
									this.logger.info(
										`[cleanupChannelList] Canal Twitch não encontrado: ${channelCheck} - Removendo do grupo ${group.id} (${group.name ?? "sem nome"})`
									);
									channelsToRemove.push(channelCheck.toLowerCase());
									continue;
								} else {
									this.logger.info(
										`[cleanupChannelList] ${channelCheck} @ (${group.name ?? "sem nome"}), ok, existe!`
									);
								}
								await sleep(500); // API da twitch fica nervosa com spam
							}
						}
					}
				}

				// Passei por todos os grupos mas não encontrei o canal, só dá unsubscribe
				// Provavelmente chegou aqui pq configuraram errado e depois removeram antes do bot mesmo remover
				if (!channelHasGroup) {
					const resUnsub = await this.unsubscribe(channelCheck, "twitch");
					this.logger.info(
						`[cleanupChannelList] Canal Twitch não está em grupo algum: ${channelCheck} - Apenas unsubscribe ${resUnsub}`
					);
				}
			}

			for (const group of groups) {
				if (channelsToRemove.length > 0) {
					group.twitch = group.twitch.filter(
						(c) => !channelsToRemove.includes(c.channel.toLowerCase())
					);
					await this.database.saveGroup(group);
					this.logger.info(
						`[cleanupChannelList] Removidos ${channelsToRemove.length} canais inexistentes do grupo ${group.id}`,
						channelsToRemove
					);
				}
			}

			for (const chName of channelsToRemove) {
				await this.unsubscribe(chName, "twitch");
			}
		} catch (error) {
			this.logger.error("[cleanupChannelList] Erro ao fazer limpeza dos canais:", error);
		}
	}

	/**
	 * Poll Twitch channels for status updates
	 * @private
	 */
	async _pollTwitchChannels(customChannels = null) {
		const twitchChannels = this.shuffle(
			customChannels ?? this.channels.filter((c) => c.source.toLowerCase() === "twitch")
		);
		if (twitchChannels.length === 0) return;

		// Check if Twitch polling is currently paused due to rate limiting (HTTP 429)
		if (this.twitchRateLimitedUntil && Date.now() < this.twitchRateLimitedUntil) {
			const secondsLeft = Math.ceil((this.twitchRateLimitedUntil - Date.now()) / 1000);
			this.logger.warn(
				`[_pollTwitchChannels] Em pausa por Rate Limit (429) por mais ${secondsLeft}s.`
			);
			return;
		}

		// Ensure we have a valid token
		if (!this.twitchToken) {
			const token = await this._refreshTwitchToken();
			if (!token) return; // Can't proceed without token
		}

		// Split channels into batches (Twitch Helix supports up to 100 logins, 80 is safe for URL length)
		const { batchSize } = this.calculateOptimalTwitchInterval(twitchChannels.length);
		const channelBatches = [];
		for (let i = 0; i < twitchChannels.length; i += batchSize) {
			channelBatches.push(twitchChannels.slice(i, i + batchSize));
		}

		const totalBatches = channelBatches.length;
		this.logger.info(
			`[_pollTwitchChannels][${customChannels ? "Retry" : ""}] Polling ${twitchChannels.length} twitch channels in ${totalBatches} batches.`
		);

		let bAt = 0;
		const failedBatches = [];
		const twitchTimeout = 10000; // 10s timeout per request
		for (const batch of channelBatches) {
			bAt += 1;
			try {
				const sanitizedLogins = batch
					.map((c) => this.sanitizePlatformChannelName(c.name.toLowerCase(), "twitch"))
					.filter(Boolean);

				if (sanitizedLogins.length === 0) continue;

				// Query Twitch streams API directly using user_login (1 single API request per batch)
				const streamResponse = await retryWithBackoff(
					async () =>
						await axios.get(`https://api.twitch.tv/helix/streams`, {
							headers: {
								"Client-ID": this.twitchClientId,
								Authorization: `Bearer ${this.twitchToken}`
							},
							params: {
								user_login: sanitizedLogins
							},
							timeout: twitchTimeout
						}),
					3,
					2000
				);

				// Atualiza métricas de Rate Limit a partir dos headers da resposta Helix
				if (streamResponse && streamResponse.headers) {
					const limit = parseInt(streamResponse.headers["ratelimit-limit"], 10);
					const remaining = parseInt(streamResponse.headers["ratelimit-remaining"], 10);
					const reset = parseInt(streamResponse.headers["ratelimit-reset"], 10);

					if (!isNaN(limit)) this.twitchRateLimit.limit = limit;
					if (!isNaN(remaining)) this.twitchRateLimit.remaining = remaining;
					if (!isNaN(reset)) this.twitchRateLimit.reset = reset;
				}

				// Process the results
				const liveStreams = streamResponse.data.data;

				// Update status for each channel in the batch
				for (const channel of batch) {
					const sanitizedName = this.sanitizePlatformChannelName(
						channel.name.toLowerCase(),
						"twitch"
					);
					if (!sanitizedName) continue;

					const channelKey = `twitch:${sanitizedName}`;
					const liveStream = liveStreams.find(
						(stream) => stream.user_login.toLowerCase() === sanitizedName
					);
					const isLiveNow = !!liveStream;
					const wasLive = this.streamStatuses[channelKey]?.isLive ?? false;
					const channelDisplayName = liveStream?.user_name || channel.name;

					// Create or update status
					if (!this.streamStatuses[channelKey]) {
						this.streamStatuses[channelKey] = {
							isLive: isLiveNow,
							lastChecked: new Date().toISOString(),
							platform: "twitch",
							channelName: channelDisplayName
						};
					} else {
						this.streamStatuses[channelKey].isLive = isLiveNow;
						this.streamStatuses[channelKey].lastChecked = new Date().toISOString();
					}

					// Add stream details if live
					if (isLiveNow && liveStream) {
						this.streamStatuses[channelKey].title = liveStream.title;
						this.streamStatuses[channelKey].thumbnail = liveStream.thumbnail_url
							.replace("{width}", "640")
							.replace("{height}", "360");
						this.streamStatuses[channelKey].viewerCount = liveStream.viewer_count;
						this.streamStatuses[channelKey].platform = "twitch";
						this.streamStatuses[channelKey].channelName = channelDisplayName;
						this.streamStatuses[channelKey].startedAt = liveStream.started_at;
						this.streamStatuses[channelKey].game = liveStream.game_name;
					}

					// Emit events for status changes
					if (isLiveNow && !wasLive) {
						await this._emitIfSafe("streamOnline", {
							platform: "twitch",
							channelName: channelDisplayName,
							title: liveStream.title,
							game: liveStream.game_name,
							url: `https://www.twitch.tv/${channelDisplayName}`,
							thumbnail: liveStream.thumbnail_url
								.replace("{width}", "640")
								.replace("{height}", "360"),
							viewerCount: liveStream.viewer_count,
							startedAt: liveStream.started_at
						});
					} else if (!isLiveNow && wasLive) {
						await this._emitIfSafe("streamOffline", {
							platform: "twitch",
							channelName: channelDisplayName
						});
					}

					// Update DB
					await this._updateStatusInDB(channelKey, this.streamStatuses[channelKey]);
				}
			} catch (error) {
				if (error.response && error.response.status === 401) {
					await this._refreshTwitchToken();
				} else if (error.response && error.response.status === 429) {
					// Twitch Rate Limit hit — pause Twitch polling based on reset header or 60s
					const resetHeader = parseInt(error.response.headers?.["ratelimit-reset"], 10);
					const pauseMs = resetHeader
						? Math.max(5000, resetHeader * 1000 - Date.now() + 1000)
						: 60000;
					this.twitchRateLimitedUntil = Date.now() + pauseMs;
					this.logger.warn(
						`[_pollTwitchChannels] Rate Limit (429) atingido na Twitch. Pausando requisições por ${Math.round(pauseMs / 1000)}s.`
					);
					failedBatches.push(batch);
					break; // Stop remaining batches for this poll cycle
				} else {
					failedBatches.push(batch);
					this.logger.error(
						`Error polling Twitch batch ${bAt} (${batch.length} channels), adding to failed:`,
						error.message
					);
					this.logErrorToFile(`twitch-batch${bAt}-errors.json`, JSON.stringify(error, null, "	"));
				}
			}

			// Delay adaptativo entre lotes (350ms em condições normais; se remaining < 100, aguarda 1.5s)
			if (this.twitchRateLimit.remaining < 100) {
				await sleep(1500);
			} else {
				await sleep(350);
			}
		}

		if (failedBatches.length > 0 && !this.twitchRateLimitedUntil) {
			if (customChannels) {
				this.logger.warn(
					`[_pollTwitchChannels] Error polling ${failedBatches.length} batches while retrying, checking channels.`
				);
				this.cleanupChannelList(customChannels);
			} else {
				// Fallback: try failed channels in smaller mini-batches (15 channels per request)
				const failedChannels = failedBatches.flat();
				this.logger.warn(
					`[_pollTwitchChannels] Batch failed for ${failedBatches.length} batches (${failedChannels.length} channels). Falling back to mini-batch polling.`
				);
				await this._pollTwitchChannelsIndividual(failedChannels);
			}
		}
	}

	/**
	 * Poll Twitch channels in smaller mini-batches as fallback when a large batch fails.
	 * Avoids spamming single requests and respects rate limits.
	 * @private
	 */
	async _pollTwitchChannelsIndividual(channels) {
		if (this.twitchRateLimitedUntil && Date.now() < this.twitchRateLimitedUntil) {
			return;
		}

		// Split failed channels into mini-batches of 15 channels
		const miniBatches = [];
		for (let i = 0; i < channels.length; i += 15) {
			miniBatches.push(channels.slice(i, i + 15));
		}

		this.logger.info(
			`[_pollTwitchChannelsIndividual] Polling ${channels.length} channels in ${miniBatches.length} mini-batches as fallback.`
		);

		const twitchTimeout = 10000;
		const individuallyFailed = [];

		for (const miniBatch of miniBatches) {
			if (this.twitchRateLimitedUntil && Date.now() < this.twitchRateLimitedUntil) break;

			const sanitizedLogins = miniBatch
				.map((c) => this.sanitizePlatformChannelName(c.name.toLowerCase(), "twitch"))
				.filter(Boolean);

			if (sanitizedLogins.length === 0) continue;

			try {
				const streamResponse = await retryWithBackoff(
					async () =>
						await axios.get(`https://api.twitch.tv/helix/streams`, {
							headers: {
								"Client-ID": this.twitchClientId,
								Authorization: `Bearer ${this.twitchToken}`
							},
							params: {
								user_login: sanitizedLogins
							},
							timeout: twitchTimeout
						}),
					2,
					1500
				);

				const liveStreams = streamResponse.data.data;

				for (const channel of miniBatch) {
					const sanitizedName = this.sanitizePlatformChannelName(
						channel.name.toLowerCase(),
						"twitch"
					);
					if (!sanitizedName) continue;

					const channelKey = `twitch:${sanitizedName}`;
					const liveStream = liveStreams.find(
						(stream) => stream.user_login.toLowerCase() === sanitizedName
					);
					const isLiveNow = !!liveStream;
					const wasLive = this.streamStatuses[channelKey]?.isLive ?? false;
					const channelDisplayName = liveStream?.user_name || channel.name;

					if (!this.streamStatuses[channelKey]) {
						this.streamStatuses[channelKey] = {
							isLive: isLiveNow,
							lastChecked: new Date().toISOString(),
							platform: "twitch",
							channelName: channelDisplayName
						};
					} else {
						this.streamStatuses[channelKey].isLive = isLiveNow;
						this.streamStatuses[channelKey].lastChecked = new Date().toISOString();
					}

					if (isLiveNow && liveStream) {
						this.streamStatuses[channelKey].title = liveStream.title;
						this.streamStatuses[channelKey].thumbnail = liveStream.thumbnail_url
							.replace("{width}", "640")
							.replace("{height}", "360");
						this.streamStatuses[channelKey].viewerCount = liveStream.viewer_count;
						this.streamStatuses[channelKey].platform = "twitch";
						this.streamStatuses[channelKey].channelName = channelDisplayName;
						this.streamStatuses[channelKey].startedAt = liveStream.started_at;
						this.streamStatuses[channelKey].game = liveStream.game_name;
					}

					if (isLiveNow && !wasLive) {
						await this._emitIfSafe("streamOnline", {
							platform: "twitch",
							channelName: channelDisplayName,
							title: liveStream.title,
							game: liveStream.game_name,
							url: `https://www.twitch.tv/${channelDisplayName}`,
							thumbnail: liveStream.thumbnail_url
								.replace("{width}", "640")
								.replace("{height}", "360"),
							viewerCount: liveStream.viewer_count,
							startedAt: liveStream.started_at
						});
					} else if (!isLiveNow && wasLive) {
						await this._emitIfSafe("streamOffline", {
							platform: "twitch",
							channelName: channelDisplayName
						});
					}

					await this._updateStatusInDB(channelKey, this.streamStatuses[channelKey]);
				}
			} catch (error) {
				if (error.response && error.response.status === 429) {
					this.twitchRateLimitedUntil = Date.now() + 60000;
					this.logger.warn(
						`[_pollTwitchChannelsIndividual] Rate limit (429) atingido na Twitch. Pausando requisições por 60s.`
					);
					individuallyFailed.push(...miniBatch);
					break;
				}
				individuallyFailed.push(...miniBatch);
				this.logger.error(
					`[Individual] Failed to poll mini-batch (${miniBatch.length} channels):`,
					error.message
				);
			}

			await sleep(1500); // 1.5s delay between mini-batches
		}

		if (individuallyFailed.length > 0) {
			this.logger.warn(
				`[_pollTwitchChannelsIndividual] ${individuallyFailed.length} channels still failed in fallback.`
			);
		}
	}

	/**
	 * Update channel status and emit events for Kick channel
	 * @private
	 */
	async _updateKickChannelStatus(channel, channelData) {
		const channelKey = `kick:${channel.name.toLowerCase()}`;
		const kickSlug = channelData?.slug || channel.name;

		if (!channelData) {
			const notFoundKey = channel.name.toLowerCase();
			if (!this.kickNotFounds[notFoundKey]) {
				this.kickNotFounds[notFoundKey] = 1;
				this.logger.warn(
					`Canal da Kick não encontrado: '${channel.name}'. Iniciando contagem de erros.`
				);
			} else {
				this.kickNotFounds[notFoundKey]++;
				this.logger.warn(
					`Canal da Kick não encontrado (${this.kickNotFounds[notFoundKey]} vezes): '${channel.name}'.`
				);
				if (this.kickNotFounds[notFoundKey] > 50) {
					await this.pauseChannel(channel.name, "kick");
				}
			}
			return;
		} else {
			this.kickNotFounds[channel.name.toLowerCase()] = 0;
		}

		const isLiveNow = !!(channelData && channelData.stream && channelData.stream.is_live);
		const wasLive = this.streamStatuses[channelKey]?.isLive ?? false;

		// Create or update status
		if (!this.streamStatuses[channelKey]) {
			this.streamStatuses[channelKey] = {};
		}
		this.streamStatuses[channelKey].isLive = isLiveNow;
		this.streamStatuses[channelKey].lastChecked = new Date().toISOString();
		this.streamStatuses[channelKey].platform = "kick";
		this.streamStatuses[channelKey].channelName = kickSlug;

		// Add stream details if live
		if (isLiveNow) {
			const stream = channelData.stream;
			this.streamStatuses[channelKey].title =
				stream?.stream_title || channelData.stream_title || "";
			this.streamStatuses[channelKey].thumbnail = stream?.thumbnail || "";
			this.streamStatuses[channelKey].viewerCount = stream?.viewer_count || 0;
			this.streamStatuses[channelKey].startedAt = stream?.start_time || null;
			this.streamStatuses[channelKey].game = channelData.category
				? channelData.category.name
				: "Unknown";
		}

		// Emit events for status changes
		if (isLiveNow && !wasLive) {
			const stream = channelData.stream;
			await this._emitIfSafe("streamOnline", {
				platform: "kick",
				channelName: kickSlug,
				title: stream?.stream_title || channelData.stream_title || "",
				game: channelData.category ? channelData.category.name : "Unknown",
				url: `https://kick.com/${kickSlug}`,
				thumbnail: stream?.thumbnail || "",
				viewerCount: stream?.viewer_count || 0,
				startedAt: stream?.start_time || null
			});
		} else if (!isLiveNow && wasLive) {
			await this._emitIfSafe("streamOffline", {
				platform: "kick",
				channelName: kickSlug
			});
		}

		// Update DB
		await this._updateStatusInDB(channelKey, this.streamStatuses[channelKey]);
	}

	/**
	 * Poll Kick channels individually as fallback when a batch fails.
	 * Isolates which channel causes HTTP 400 (not found/invalid) so valid channels continue to be monitored.
	 * @private
	 */
	async _pollKickChannelsIndividual(channels) {
		this.logger.info(
			`[_pollKickChannelsIndividual] Polling ${channels.length} Kick channels individually as fallback.`
		);

		for (const channel of channels) {
			const sanitizedName = this.sanitizePlatformChannelName(channel.name ?? "", "kick");
			if (!sanitizedName) {
				this.logger.warn(
					`[_pollKickChannelsIndividual] Canal com nome inválido: '${channel.name}'.`
				);
				await this._updateKickChannelStatus(channel, null);
				continue;
			}

			try {
				const response = await axios.get(
					`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(sanitizedName)}`,
					{
						headers: {
							Authorization: `Bearer ${this.kickToken}`,
							Accept: "application/json"
						},
						timeout: 10000
					}
				);

				if (response.status === 200 && response.data && Array.isArray(response.data.data)) {
					const channelData = response.data.data.find(
						(ch) => ch.slug.toLowerCase() === sanitizedName.toLowerCase()
					);
					await this._updateKickChannelStatus(channel, channelData);
				} else {
					await this._updateKickChannelStatus(channel, null);
				}
			} catch (error) {
				if (error.response && error.response.status === 401) {
					this.logger.warn(
						"[_pollKickChannelsIndividual] Kick token unauthorized. Refreshing token."
					);
					this.kickToken = null;
					await this._refreshKickToken();
					break;
				} else if (error.response && error.response.status === 400) {
					this.logger.warn(
						`[_pollKickChannelsIndividual] Canal não existe ou inválido na Kick: '${channel.name}' (HTTP 400).`
					);
					await this._updateKickChannelStatus(channel, null);
				} else if (error.response && error.response.status === 429) {
					this.logger.warn(
						"[_pollKickChannelsIndividual] Rate limit (429) atingido na Kick. Interrompendo fallback."
					);
					break;
				} else {
					this.logger.error(
						`[_pollKickChannelsIndividual] Erro ao consultar canal Kick '${channel.name}': ${error.message}`
					);
				}
			}

			await sleep(500);
		}
	}

	/**
	 * Poll Kick channels for status updates
	 * @private
	 */
	async _pollKickChannels() {
		const kickChannels = this.channels.filter((c) => c.source.toLowerCase() === "kick");
		if (kickChannels.length === 0) return;

		// Check if Kick polling is currently paused due to rate limiting (HTTP 429)
		if (this.kickRateLimitedUntil && Date.now() < this.kickRateLimitedUntil) {
			const secondsLeft = Math.ceil((this.kickRateLimitedUntil - Date.now()) / 1000);
			this.logger.warn(
				`[_pollKickChannels] Em pausa por Rate Limit (429) na Kick por mais ${secondsLeft}s.`
			);
			return;
		}

		// Ensure we have a valid token
		if (!this.kickToken) {
			const token = await this._refreshKickToken();
			if (!token) return; // Can't proceed without a token
		}

		// Split channels into batches (using safe batchSize calculated from formula)
		const { batchSize } = this.calculateOptimalKickInterval(kickChannels.length);
		const channelBatches = [];
		for (let i = 0; i < kickChannels.length; i += batchSize) {
			channelBatches.push(kickChannels.slice(i, i + batchSize));
		}

		this.logger.info(
			`[_pollKickChannels] Polling ${kickChannels.length} Kick channels in ${channelBatches.length} batches.`
		);

		for (const batch of channelBatches) {
			const slugs = [
				...new Set(batch.map((c) => this.sanitizePlatformChannelName(c.name ?? "", "kick")))
			]
				.filter(Boolean)
				.map((name) => `slug=${encodeURIComponent(name.substring(0, 25))}`)
				.join("&");

			if (!slugs) continue;

			try {
				const kickRequestParameters = {
					headers: {
						Authorization: `Bearer ${this.kickToken}`,
						Accept: "application/json"
					},
					timeout: 15000
				};

				this.logger.info(`[_pollKickChannels] Slugs: '${slugs}'`);
				const response = await axios.get(
					`https://api.kick.com/public/v1/channels?${slugs}`,
					kickRequestParameters
				);

				if (response.status === 200 && response.data && Array.isArray(response.data.data)) {
					const liveData = new Map(response.data.data.map((ch) => [ch.slug.toLowerCase(), ch]));

					// Update status for all channels in the batch
					for (const channel of batch) {
						const cleanName = this.sanitizePlatformChannelName(channel.name ?? "", "kick");
						const channelData = liveData.get(cleanName.toLowerCase());
						await this._updateKickChannelStatus(channel, channelData);
					}
				} else {
					this.logger.warn(`[_pollKickChannels] Unexpected response status: ${response.status}`);
					await this._pollKickChannelsIndividual(batch);
				}
			} catch (error) {
				if (error.response && error.response.status === 401) {
					this.logger.warn(
						"[_pollKickChannels] Kick token unauthorized. Refreshing token for next poll."
					);
					// Force a refresh on the next cycle by clearing the current token
					this.kickToken = null;
					await this._refreshKickToken();
				} else if (error.response && error.response.status === 429) {
					const retryAfterSec = parseInt(error.response.headers?.["retry-after"], 10) || 60;
					this.kickRateLimitedUntil = Date.now() + retryAfterSec * 1000;
					this.logger.warn(
						`[_pollKickChannels] Rate Limit (429) atingido na Kick. Pausando requisições por ${retryAfterSec}s.`
					);
					break;
				} else {
					const errorDetail = error.response
						? `HTTP ${error.response.status}: ${JSON.stringify(error.response.data)}`
						: error.message;
					this.logger.error(
						`[_pollKickChannels] Error polling Kick channels batch (${batch.length} channels): ${errorDetail}. Executing fallback individual polling.`
					);
					// Fallback to individual polling so an invalid channel doesn't fail the entire batch
					await this._pollKickChannelsIndividual(batch);
				}
			}
			// Add a small delay between batches to avoid rate limiting
			await sleep(800);
		}
	}

	extractChannelID(html) {
		if (!html || typeof html !== "string") return null;

		// Regex patterns to capture YouTube channel IDs (UC...)
		const patterns = [
			/youtube\.com\/channel\/(UC[\w-]{22})/g,
			/["']channelId["']\s*:\s*["'](UC[\w-]{22})["']/g,
			/itemprop=["']channelId["']\s+content=["'](UC[\w-]{22})["']/g,
			/channel_id=(UC[\w-]{22})/g,
			/["']browseId["']\s*:\s*["'](UC[\w-]{22})["']/g
		];

		const counts = {};
		for (const pattern of patterns) {
			const matches = [...html.matchAll(pattern)];
			for (const match of matches) {
				const id = match[1];
				if (id && id.startsWith("UC") && id.length === 24) {
					counts[id] = (counts[id] ?? 0) + 1;
				}
			}
		}

		let mostFrequentID = null;
		let highestCount = 0;

		for (const [id, count] of Object.entries(counts)) {
			if (count > highestCount) {
				highestCount = count;
				mostFrequentID = id;
			}
		}

		return mostFrequentID;
	}

	/**
	 * Resolves a YouTube handle or channel name to its channel ID (UC...)
	 * @private
	 */
	async getYtChannelID(ch) {
		let channel = ch.includes("/") ? ch.split("/").at(-1) : ch;
		channel = channel.replace("@", "").trim();
		if (!channel) return null;

		// Se já for um Channel ID no formato oficial UC...
		if (channel.startsWith("UC") && channel.length === 24) {
			return channel;
		}

		// Check Cache DB
		try {
			const row = await this.database.dbGet(
				this.dbNameYt,
				`SELECT channel_id FROM channel_cache WHERE channel_handle = ?`,
				[channel.toLowerCase()]
			);

			if (row && row.channel_id) {
				return row.channel_id;
			}
		} catch (err) {
			this.logger.error(`[getYtChannelID] Error checking cache DB:`, err);
		}

		// 1. Se possuir YOUTUBE_API_KEY, resolve via API oficial (1 unidade de cota)
		if (this.youtubeApiKey) {
			try {
				const apiRes = await axios.get("https://www.googleapis.com/youtube/v3/channels", {
					params: {
						part: "id",
						forHandle: channel,
						key: this.youtubeApiKey
					},
					timeout: 8000
				});
				const items = apiRes.data?.items;
				if (items && items.length > 0) {
					const resolvedId = items[0].id;
					await this.database.dbRun(
						this.dbNameYt,
						`INSERT OR REPLACE INTO channel_cache (channel_handle, channel_id) VALUES (?, ?)`,
						[channel.toLowerCase(), resolvedId]
					);
					return resolvedId;
				}
			} catch (apiErr) {
				this.logger.warn(`[getYtChannelID] API resolve failed for ${channel}:`, apiErr.message);
			}
		}

		// 2. Modo Autônomo com cabeçalhos anti-consentimento da Google
		const chUrls = [
			`https://www.youtube.com/@${channel}`,
			`https://www.youtube.com/@${channel}/about`
		];

		for (const chUrl of chUrls) {
			try {
				const resolveResponse = await axios.get(chUrl, {
					headers: this.youtubeHeaders,
					timeout: 8000
				});

				const exID = this.extractChannelID(resolveResponse.data);

				if (exID) {
					// Save to Cache DB
					await this.database.dbRun(
						this.dbNameYt,
						`INSERT OR REPLACE INTO channel_cache (channel_handle, channel_id) VALUES (?, ?)`,
						[channel.toLowerCase(), exID]
					);

					return exID;
				}
			} catch (error) {
				// Ignore resolve errors on individual URLs
			}
		}

		return null;
	}

	/**
	 * Checa se um canal do YouTube está transmitindo ao vivo (Modo Híbrido: API ou /live canônico)
	 * @param {string} channelId - ID canônico do canal (UC...)
	 * @param {string} channelName - Nome de exibição do canal
	 * @returns {Promise<{isLive: boolean, videoId?: string, title?: string, url?: string, thumbnail?: string}>}
	 * @private
	 */
	async _checkYoutubeLiveStatus(channelId, channelName) {
		// 1. Modo Oficial (se YOUTUBE_API_KEY configurada)
		if (this.youtubeApiKey) {
			try {
				const playlistId = "UU" + channelId.substring(2);
				const plRes = await axios.get("https://www.googleapis.com/youtube/v3/playlistItems", {
					params: {
						part: "snippet",
						playlistId,
						maxResults: 3,
						key: this.youtubeApiKey
					},
					timeout: 8000
				});

				const items = plRes.data?.items || [];
				if (items.length > 0) {
					const videoIds = items.map((it) => it.snippet?.resourceId?.videoId).filter(Boolean);
					if (videoIds.length > 0) {
						const vidRes = await axios.get("https://www.googleapis.com/youtube/v3/videos", {
							params: {
								part: "snippet,liveStreamingDetails",
								id: videoIds.join(","),
								key: this.youtubeApiKey
							},
							timeout: 8000
						});

						for (const vid of vidRes.data?.items || []) {
							if (vid.snippet?.liveBroadcastContent === "live") {
								return {
									isLive: true,
									videoId: vid.id,
									title: vid.snippet.title || `Live de ${channelName}`,
									url: `https://www.youtube.com/watch?v=${vid.id}`,
									thumbnail:
										vid.snippet?.thumbnails?.maxres?.url ||
										vid.snippet?.thumbnails?.high?.url ||
										`https://i.ytimg.com/vi/${vid.id}/hqdefault.jpg`
								};
							}
						}
					}
				}
				return { isLive: false };
			} catch (err) {
				this.logger.warn(
					`[_checkYoutubeLiveStatus] API check error for ${channelName}: ${err.message}. Alternando para modo autônomo.`
				);
			}
		}

		// 2. Modo Autônomo via rota canônica /live (Zero Chave)
		try {
			const liveUrl = `https://www.youtube.com/channel/${channelId}/live`;
			const res = await axios.get(liveUrl, {
				headers: this.youtubeHeaders,
				maxRedirects: 5,
				timeout: 8000,
				validateStatus: (status) => (status >= 200 && status < 300) || status === 404
			});

			if (res.status === 404) {
				return { isLive: false };
			}

			const html = res.data;
			if (typeof html !== "string") {
				return { isLive: false };
			}

			// Procura link canônico apontando para watch?v=
			const canonicalMatch = html.match(
				/<link rel=["']canonical["']\s+href=["']https:\/\/www\.youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})["']/
			);
			const videoId =
				canonicalMatch?.[1] ||
				(res.request?.res?.responseUrl || "").match(/watch\?v=([a-zA-Z0-9_-]{11})/)?.[1];

			if (!videoId) {
				return { isLive: false };
			}

			// Avalia se o player está de fato em live ativa
			let isLiveContent = false;
			let title = `Live de ${channelName}`;

			const playerMatch = html.match(
				/ytInitialPlayerResponse\s*=\s*({.+?});(?:var|\s*<\/script>)/s
			);
			if (playerMatch) {
				try {
					const json = JSON.parse(playerMatch[1]);
					const videoDetails = json.videoDetails || {};
					const microformat = json.microformat?.playerMicroformatRenderer || {};
					const liveDetails = microformat.liveBroadcastDetails || {};

					isLiveContent =
						videoDetails.isLiveContent === true ||
						liveDetails.isLiveNow === true ||
						(Boolean(liveDetails.startTimestamp) && !liveDetails.endTimestamp);

					if (videoDetails.title) {
						title = videoDetails.title;
					}
				} catch (e) {
					isLiveContent =
						html.includes('"isLiveContent":true') &&
						!html.includes('"status":"LIVE_STREAM_OFFLINE"');
				}
			} else {
				isLiveContent =
					html.includes('"isLiveContent":true') && !html.includes('"status":"LIVE_STREAM_OFFLINE"');
			}

			if (isLiveContent) {
				if (title === `Live de ${channelName}`) {
					const titleMatch = html.match(/<title>([^<]+)<\/title>/);
					if (titleMatch) {
						title = titleMatch[1].replace(" - YouTube", "").trim();
					}
				}

				return {
					isLive: true,
					videoId,
					title,
					url: `https://www.youtube.com/watch?v=${videoId}`,
					thumbnail: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`
				};
			}

			return { isLive: false };
		} catch (error) {
			this.logger.debug(`[_checkYoutubeLiveStatus] Error for ${channelName}: ${error.message}`);
			return { isLive: false };
		}
	}

	/**
	 * Consulta novos vídeos gravados via feed RSS oficial do YouTube
	 * @param {string} channelId - ID canônico do canal (UC...)
	 * @param {string} channelName - Nome do canal
	 * @returns {Promise<Object|null>}
	 * @private
	 */
	async _checkYoutubeFeedVideos(channelId, channelName) {
		try {
			const response = await axios.get(
				`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
				{
					headers: this.youtubeHeaders,
					timeout: 8000
				}
			);

			const parser = new (require("xml2js").Parser)({ explicitArray: false });
			const feed = await parser.parseStringPromise(response.data);

			if (!feed?.feed?.entry) return null;

			const entries = Array.isArray(feed.feed.entry) ? feed.feed.entry : [feed.feed.entry];
			if (entries.length === 0) return null;

			const latestEntry = entries[0];
			const videoId = latestEntry["yt:videoId"];
			if (!videoId) return null;

			return {
				id: videoId,
				title: latestEntry.title || "Novo Vídeo",
				url: `https://www.youtube.com/watch?v=${videoId}`,
				publishedAt: latestEntry.published,
				thumbnail: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`
			};
		} catch (error) {
			if (error.response && error.response.status === 404) {
				throw error;
			}
			this.logger.debug(`[_checkYoutubeFeedVideos] Erro RSS ${channelName}: ${error.message}`);
			return null;
		}
	}

	async _pollYoutubeChannels() {
		const youtubeChannels = this.channels.filter((c) => c.source.toLowerCase() === "youtube");
		if (youtubeChannels.length === 0) return;

		// Processa canais em lotes concorrentes para reduzir latência total
		const BATCH_SIZE = 5;
		for (let i = 0; i < youtubeChannels.length; i += BATCH_SIZE) {
			const batch = youtubeChannels.slice(i, i + BATCH_SIZE);

			await Promise.allSettled(
				batch.map(async (channel) => {
					try {
						let channelId = this.sanitizePlatformChannelName(channel.name, "youtube");

						// Se não for formato ID (UC...), resolve via cache ou busca
						if (!channelId.startsWith("UC") || channelId.length !== 24) {
							const resolved = await this.getYtChannelID(channelId);
							if (resolved) {
								channelId = resolved;
							} else {
								return;
							}
						}

						const channelKey = `youtube:${channel.name.toLowerCase()}`;

						// Inicializa estado se não existir
						if (!this.streamStatuses[channelKey]) {
							this.streamStatuses[channelKey] = {
								isLive: false,
								lastVideo: null,
								lastChecked: new Date().toISOString(),
								platform: "youtube",
								channelName: channel.name,
								currentLiveVideoId: null
							};
						}

						// Checagens em paralelo: Live Status (rota /live) e Vídeos Recentes (RSS)
						const [liveResult, feedResult] = await Promise.allSettled([
							this._checkYoutubeLiveStatus(channelId, channel.name),
							this._checkYoutubeFeedVideos(channelId, channel.name)
						]);

						// Reset de erros se qualquer consulta tiver tido sucesso
						this.youtubeNotFounds[channel.name] = 0;

						const liveStatus =
							liveResult.status === "fulfilled" && liveResult.value
								? liveResult.value
								: { isLive: false };
						const wasLive = Boolean(this.streamStatuses[channelKey].isLive);

						// 1. Orquestração do Status de LIVE (Online / Offline)
						if (liveStatus.isLive) {
							this.streamStatuses[channelKey].isLive = true;
							this.streamStatuses[channelKey].currentLiveVideoId = liveStatus.videoId;
							this.streamStatuses[channelKey].lastChecked = new Date().toISOString();

							if (!wasLive) {
								await this._emitIfSafe("streamOnline", {
									platform: "youtube",
									channelName: channel.name,
									title: liveStatus.title,
									thumbnail: liveStatus.thumbnail,
									url: liveStatus.url,
									videoId: liveStatus.videoId
								});
							}
						} else {
							this.streamStatuses[channelKey].isLive = false;
							this.streamStatuses[channelKey].currentLiveVideoId = null;
							this.streamStatuses[channelKey].lastChecked = new Date().toISOString();

							if (wasLive) {
								await this._emitIfSafe("streamOffline", {
									platform: "youtube",
									channelName: channel.name
								});
							}
						}

						// 2. Orquestração de Novos Vídeos Gravados (newVideo)
						const latestVideo =
							feedResult.status === "fulfilled" && feedResult.value ? feedResult.value : null;

						if (latestVideo && latestVideo.id) {
							const lastVideoId = this.streamStatuses[channelKey]?.lastVideo?.id ?? "";

							if (latestVideo.id !== lastVideoId) {
								// Failsafe 24h para não disparar em banco limpo/vídeos antigos ou sem data
								const publishedAtStr = latestVideo.publishedAt;
								let isRecent = false;
								if (publishedAtStr) {
									const published = new Date(publishedAtStr);
									const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
									if (!isNaN(published.getTime()) && published >= oneDayAgo) {
										isRecent = true;
									}
								}

								const currentLiveId =
									liveStatus?.videoId || this.streamStatuses[channelKey]?.currentLiveVideoId;

								// Notifica newVideo apenas se for recente e NÃO for a live atual ativa
								if (isRecent && latestVideo.id !== currentLiveId) {
									await this._emitIfSafe("newVideo", {
										platform: "youtube",
										channelName: channel.name,
										title: latestVideo.title,
										thumbnail: latestVideo.thumbnail,
										url: latestVideo.url,
										videoId: latestVideo.id,
										publishedAt: latestVideo.publishedAt
									});
								}

								// Atualiza lastVideo após processar o emit
								this.streamStatuses[channelKey].lastVideo = latestVideo;
							}
						}

						// Persiste status atualizado no SQLite
						await this._updateStatusInDB(channelKey, this.streamStatuses[channelKey]);
					} catch (error) {
						if (error.response && error.response.status === 404) {
							this.youtubeNotFounds[channel.name] = (this.youtubeNotFounds[channel.name] || 0) + 1;
							if (this.youtubeNotFounds[channel.name] > 200) {
								await this.pauseChannel(channel.name, "youtube");
							}
						} else {
							this.logger.debug(
								`Erro temporário ao monitorar YouTube ${channel.name}: ${error.message}`
							);
						}
					}
				})
			);

			if (i + BATCH_SIZE < youtubeChannels.length) {
				await sleep(500);
			}
		}
	}

	/**
	 * Carrega o tiktok-live-connector sob demanda (o pacote é ESM-only e o projeto é CommonJS).
	 * @private
	 */
	_getTiktokLib() {
		if (!this._tiktokLibPromise) {
			this._tiktokLibPromise = import("tiktok-live-connector").catch((error) => {
				this._tiktokLibPromise = null;
				throw error;
			});
		}
		return this._tiktokLibPromise;
	}

	/**
	 * Reaproveita uma TikTokLiveConnection por usuário (mantém cookies/presets entre polls).
	 * Nenhum WebSocket é aberto: só os clientes HTTP da lib são usados.
	 * @private
	 */
	async _getTiktokConnection(username) {
		const cached = this.tiktokConnections.get(username);
		if (cached) return cached;

		const { TikTokLiveConnection } = await this._getTiktokLib();
		const connection = new TikTokLiveConnection(username, {
			signApiKey: this.tiktokSignApiKey || undefined,
			fetchRoomInfoOnConnect: false
		});
		this.tiktokConnections.set(username, connection);
		return connection;
	}

	/**
	 * Converte o objeto liveRoomUserInfo do TikTok ({ user, liveRoom }) no formato do monitor.
	 * @returns {Object|null} null quando o objeto não traz status da sala
	 * @private
	 */
	_parseTiktokRoomInfo(roomInfo, username) {
		const liveRoom = roomInfo?.liveRoom;
		if (!liveRoom || liveRoom.status === undefined || liveRoom.status === null) return null;

		if (liveRoom.status === TIKTOK_ROOM_STATUS_ENDED) {
			return { isLive: false };
		}

		const startTime = Number(liveRoom.startTime);
		const roomId = liveRoom.roomId ?? roomInfo.user?.roomId;
		return {
			isLive: true,
			roomId: roomId ? String(roomId) : null,
			title: liveRoom.title || `Live de ${username}`,
			thumbnail: liveRoom.coverUrl || roomInfo.user?.avatarLarger || null,
			viewerCount: liveRoom.liveRoomStats?.userCount ?? null,
			startedAt: startTime > 0 ? new Date(startTime * 1000).toISOString() : null,
			url: `https://www.tiktok.com/@${username}/live`
		};
	}

	/**
	 * Checa se um usuário do TikTok está ao vivo.
	 * 1. Scraping da página /live (SIGI_STATE): traz título, capa, viewers e roomId.
	 * 2. Fallback no composite da lib (HTML -> API -> Euler) para o status, e API para metadados.
	 * @param {string} username - Usuário sanitizado (sem @)
	 * @returns {Promise<{isLive: boolean, roomId?: string|null, title?: string, thumbnail?: string|null, viewerCount?: number|null, startedAt?: string|null, url?: string}>}
	 * @private
	 */
	async _checkTiktokLiveStatus(username) {
		const lib = await this._getTiktokLib();
		const connection = await this._getTiktokConnection(username);
		const routeArgs = { webClient: connection.webClient, uniqueId: connection.uniqueId };

		try {
			const htmlInfo = await lib.fetchRoomInfoFromHtmlRoute(routeArgs);
			const parsed = this._parseTiktokRoomInfo(htmlInfo, username);
			if (parsed) return parsed;
		} catch (error) {
			this.logger.debug(`[_checkTiktokLiveStatus] HTML falhou para ${username}: ${error.message}`);
		}

		const isLive = await connection.fetchIsLive();
		if (!isLive) return { isLive: false };

		try {
			const apiInfo = await lib.fetchRoomInfoFromApiLiveRoute(routeArgs);
			const parsed = this._parseTiktokRoomInfo(apiInfo?.data, username);
			if (parsed?.isLive) return parsed;
		} catch (error) {
			this.logger.debug(
				`[_checkTiktokLiveStatus] Metadados via API falharam para ${username}: ${error.message}`
			);
		}

		return {
			isLive: true,
			roomId: null,
			title: `Live de ${username}`,
			thumbnail: null,
			viewerCount: null,
			startedAt: null,
			url: `https://www.tiktok.com/@${username}/live`
		};
	}

	/**
	 * Erro definitivo de "usuário não existe" vindo da API do TikTok (direto ou dentro do composite).
	 * @private
	 */
	_isTiktokUserNotFoundError(error) {
		const nested = Array.isArray(error?.config?.requestErrs) ? error.config.requestErrs : [];
		return [error, ...nested].some(
			(err) => typeof err?.message === "string" && TIKTOK_API_USER_NOT_FOUND.test(err.message)
		);
	}

	/**
	 * Busca o vídeo mais recente do perfil via yt-dlp (o tiktok-live-connector só cobre lives).
	 * IDs de vídeo do TikTok carregam o timestamp de criação nos 32 bits mais altos, o que permite
	 * achar o mais novo mesmo com vídeos fixados no topo do perfil.
	 * @param {string} username - Usuário sanitizado (sem @)
	 * @returns {Promise<{id: string, url: string, publishedAt: string}|null>}
	 * @private
	 */
	async _checkTiktokLatestVideo(username) {
		const youtubedl = require("youtube-dl-exec");
		const profile = await youtubedl(
			`https://www.tiktok.com/@${username}`,
			{
				dumpSingleJson: true,
				flatPlaylist: true,
				playlistEnd: TIKTOK_VIDEO_SCAN_LIMIT,
				noWarnings: true
			},
			{ timeout: TIKTOK_YTDLP_TIMEOUT_MS }
		);

		const entries = (profile?.entries || []).filter((entry) => {
			if (!entry) return false;
			const id = String(entry?.id ?? "");
			if (!/^\d{15,25}$/.test(id)) return false;
			if (entry.live_status === "is_live" || entry.is_live === true) return false;
			if (typeof entry.url === "string" && entry.url.includes("/live")) return false;
			return true;
		});
		if (entries.length === 0) return null;

		const newestEntry = entries.reduce((max, entry) =>
			BigInt(entry.id) > BigInt(max.id) ? entry : max
		);
		const newestId = String(newestEntry.id);
		const createdAtSec = Number(BigInt(newestId) >> 32n);

		return {
			id: newestId,
			url: `https://www.tiktok.com/@${username}/video/${newestId}`,
			publishedAt: new Date(createdAtSec * 1000).toISOString()
		};
	}

	/**
	 * Completa título/thumbnail de um vídeo específico. Falhas não bloqueiam a notificação.
	 * @private
	 */
	async _fetchTiktokVideoDetails(video, username) {
		try {
			const youtubedl = require("youtube-dl-exec");
			const info = await youtubedl(
				video.url,
				{ dumpSingleJson: true, skipDownload: true, noWarnings: true },
				{ timeout: TIKTOK_YTDLP_TIMEOUT_MS }
			);

			const isLive =
				info?.live_status === "is_live" ||
				info?.is_live === true ||
				Boolean(info?.webpage_url && String(info.webpage_url).includes("/live"));

			return {
				...video,
				isLive,
				title: info?.title || info?.description || "Novo vídeo",
				thumbnail: info?.thumbnail || null
			};
		} catch (error) {
			this.logger.debug(
				`[_fetchTiktokVideoDetails] Sem detalhes para ${username}/${video.id}: ${error.message}`
			);
			return { ...video, isLive: false, title: "Novo vídeo", thumbnail: null };
		}
	}

	/**
	 * Atualiza o status de live de um canal do TikTok e emite streamOnline/streamOffline.
	 * Erros transitórios não alteram o estado (evita offline falso quando o TikTok bloqueia).
	 * @returns {Promise<boolean>} false se o canal foi pausado
	 * @private
	 */
	async _updateTiktokLiveStatus(channel, username, status) {
		try {
			const live = await this._checkTiktokLiveStatus(username);
			this.tiktokNotFounds[channel.name] = 0;

			const wasLive = Boolean(status.isLive);
			status.lastChecked = new Date().toISOString();

			if (live.isLive) {
				status.isLive = true;
				status.title = live.title;
				status.thumbnail = live.thumbnail;
				status.viewerCount = live.viewerCount;
				// Live nova sem horário (fallback sem metadados) não pode herdar o startedAt da live anterior,
				// senão a chave de dedupe do notifiedCache repete e a notificação é suprimida
				status.startedAt =
					live.startedAt || (wasLive ? status.startedAt : null) || new Date().toISOString();
				status.currentRoomId = live.roomId;

				if (!wasLive) {
					await this._emitIfSafe("streamOnline", {
						platform: "tiktok",
						channelName: channel.name,
						title: live.title,
						thumbnail: live.thumbnail,
						url: live.url,
						roomId: live.roomId,
						viewerCount: live.viewerCount,
						startedAt: live.startedAt
					});
				}
			} else {
				status.isLive = false;
				status.currentRoomId = null;
				status.startedAt = null;

				if (wasLive) {
					await this._emitIfSafe("streamOffline", {
						platform: "tiktok",
						channelName: channel.name
					});
				}
			}
			return true;
		} catch (error) {
			if (this._isTiktokUserNotFoundError(error)) {
				this.tiktokNotFounds[channel.name] = (this.tiktokNotFounds[channel.name] || 0) + 1;
				if (this.tiktokNotFounds[channel.name] > TIKTOK_NOT_FOUND_LIMIT) {
					await this.pauseChannel(channel.name, "tiktok");
					return false;
				}
			} else {
				this.logger.debug(`Erro temporário ao monitorar TikTok ${channel.name}: ${error.message}`);
			}
			return true;
		}
	}

	/**
	 * Checa vídeo novo (cadência própria, mais lenta que a de lives) e emite newVideo.
	 * Mesmas regras do YouTube: só notifica vídeos das últimas 24h.
	 * @private
	 */
	async _updateTiktokLatestVideo(channel, username, status, channelKey) {
		// Primeira checagem de cada perfil é espalhada dentro do intervalo, para os yt-dlp
		// (até 2 execuções por perfil) não caírem todos no mesmo ciclo e atrasarem as lives
		if (this.tiktokLastVideoCheck[channelKey] === undefined) {
			this.tiktokLastVideoCheck[channelKey] =
				Date.now() - Math.floor(Math.random() * this.tiktokVideoCheckIntervalMs);
		}
		const lastCheck = this.tiktokLastVideoCheck[channelKey];
		if (Date.now() - lastCheck < this.tiktokVideoCheckIntervalMs) return;
		this.tiktokLastVideoCheck[channelKey] = Date.now();

		try {
			const latest = await this._checkTiktokLatestVideo(username);
			if (!latest || latest.id === (status.lastVideo?.id ?? "")) return;

			// Ignora se o vídeo encontrado for na verdade a live atual em andamento
			if (
				status.isLive &&
				(latest.id === String(status.currentRoomId || "") ||
					(latest.url && latest.url.includes("/live")))
			) {
				return;
			}

			const published = new Date(latest.publishedAt);
			const isRecent =
				!isNaN(published.getTime()) && published.getTime() >= Date.now() - TIKTOK_RECENT_VIDEO_MS;

			let videoData = latest;
			if (isRecent) {
				videoData = await this._fetchTiktokVideoDetails(latest, username);
				if (videoData.isLive) {
					return;
				}

				await this._emitIfSafe("newVideo", {
					platform: "tiktok",
					channelName: channel.name,
					title: videoData.title,
					thumbnail: videoData.thumbnail,
					url: videoData.url,
					videoId: videoData.id,
					publishedAt: videoData.publishedAt
				});
			}

			status.lastVideo = videoData;
		} catch (error) {
			this.logger.debug(
				`[_updateTiktokLatestVideo] Erro buscando vídeos de ${channel.name}: ${error.message}`
			);
		}
	}

	async _pollTiktokChannels() {
		const tiktokChannels = this.channels.filter((c) => c.source.toLowerCase() === "tiktok");
		if (tiktokChannels.length === 0) return;

		// Lotes pequenos e espaçados: tudo é scraping e o TikTok bloqueia rajadas
		const BATCH_SIZE = 3;
		for (let i = 0; i < tiktokChannels.length; i += BATCH_SIZE) {
			const batch = tiktokChannels.slice(i, i + BATCH_SIZE);

			await Promise.allSettled(
				batch.map(async (channel) => {
					const username = this.sanitizePlatformChannelName(channel.name, "tiktok");
					if (!username) return;

					const channelKey = `tiktok:${channel.name.toLowerCase()}`;
					if (!this.streamStatuses[channelKey]) {
						this.streamStatuses[channelKey] = {
							isLive: false,
							lastVideo: null,
							lastChecked: null,
							platform: "tiktok",
							channelName: channel.name,
							currentRoomId: null
						};
					}
					const status = this.streamStatuses[channelKey];

					const stillMonitored = await this._updateTiktokLiveStatus(channel, username, status);
					if (!stillMonitored) return;

					await this._updateTiktokLatestVideo(channel, username, status, channelKey);
					await this._updateStatusInDB(channelKey, status);
				})
			);

			if (i + BATCH_SIZE < tiktokChannels.length) {
				await sleep(1500);
			}
		}
	}

	/**
	 * Verifica se um usuário do TikTok existe consultando a página pública do perfil.
	 * Só retorna false com resposta definitiva de "usuário não existe"; bloqueios/captcha contam como existente.
	 * @param {string} channelName - Usuário ou URL do perfil
	 * @returns {Promise<boolean>}
	 */
	async tiktokChannelExists(channelName) {
		const username = this.sanitizePlatformChannelName(channelName, "tiktok");
		if (!username) return false;

		try {
			const response = await axios.get(`https://www.tiktok.com/@${username}`, {
				headers: this.youtubeHeaders,
				timeout: 10000,
				validateStatus: () => true
			});
			if (response.status === 404) return false;

			const html = typeof response.data === "string" ? response.data : "";
			const match = html.match(
				/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application\/json">(.*?)<\/script>/s
			);
			if (!match) return true;

			const data = JSON.parse(match[1]);
			const statusCode = data?.__DEFAULT_SCOPE__?.["webapp.user-detail"]?.statusCode;
			return !TIKTOK_USER_NOT_FOUND_CODES.includes(statusCode);
		} catch (error) {
			this.logger.debug(
				`[tiktokChannelExists] Não foi possível checar ${username}: ${error.message}`
			);
			return true;
		}
	}

	/**
	 * Busca o status de streams no Twitch sem necessidade de monitoramento prévio
	 * @param {string|Array<string>} channels - Nome do canal ou array de nomes
	 * @returns {Promise<Object|Array<Object>>} - Status da stream ou array de status
	 */
	async getTwitchLiveStatus(channels) {
		try {
			// Normaliza para array
			const channelArray = Array.isArray(channels) ? channels : [channels];

			// Se não houver canais, retorna array vazio
			if (channelArray.length === 0) {
				return Array.isArray(channels) ? [] : null;
			}

			// Obtém um token válido
			if (!this.twitchToken) {
				const token = await this._refreshTwitchToken();
				if (!token) {
					throw new Error("Não foi possível obter token do Twitch");
				}
			}

			// Divide os canais em lotes de 100 (limite da API do Twitch)
			const results = [];
			const batches = [];
			for (let i = 0; i < channelArray.length; i += 100) {
				batches.push(channelArray.slice(i, i + 100));
			}

			for (const batch of batches) {
				try {
					// Primeiro obtém os IDs dos usuários a partir dos nomes de login
					const userResponse = await axios.get(`https://api.twitch.tv/helix/users`, {
						headers: {
							"Client-ID": this.twitchClientId,
							Authorization: `Bearer ${this.twitchToken}`
						},
						params: {
							login: batch.map((c) => c.toLowerCase())
						}
					});

					// Se não encontrar usuários, continua para o próximo lote
					if (!userResponse.data.data || userResponse.data.data.length === 0) {
						continue;
					}

					const userIds = userResponse.data.data.map((user) => user.id);

					// Obtém o status das streams para esses usuários
					const streamResponse = await axios.get(`https://api.twitch.tv/helix/streams`, {
						headers: {
							"Client-ID": this.twitchClientId,
							Authorization: `Bearer ${this.twitchToken}`
						},
						params: {
							user_id: userIds
						}
					});

					// Processa os resultados
					const liveStreams = streamResponse.data.data ?? [];
					const liveStreamUserIds = liveStreams.map((stream) => stream.user_id);

					// Cria objetos de status para cada canal
					for (const user of userResponse.data.data) {
						const channelName = user.login;
						const isLiveNow = liveStreamUserIds.includes(user.id);
						const liveStream = liveStreams.find((stream) => stream.user_id === user.id);

						//this.logger.debug(`[StreamMonitor] liveStream`, {channel: user.login, streamResponse, liveStream});

						// Cria o objeto de status
						const status = {
							platform: "twitch",
							channelName,
							displayName: user.display_name,
							isLive: isLiveNow,
							lastChecked: new Date().toISOString()
						};

						// Adiciona detalhes da stream se estiver online
						if (isLiveNow && liveStream) {
							status.title = liveStream.title;
							status.game = liveStream.game_name;
							status.thumbnail = liveStream.thumbnail_url
								.replace("{width}", "640")
								.replace("{height}", "360");
							status.viewerCount = liveStream.viewer_count;
							status.startedAt = liveStream.started_at;
						}

						results.push(status);
					}
				} catch (error) {
					// Se não autorizado, tenta atualizar o token
					if (error.response && error.response.status === 401) {
						await this._refreshTwitchToken();
						// Não repete a tentativa aqui para evitar loops infinitos
					}

					this.logger.error(
						`Erro ao obter status do Twitch para ${batch.join(", ")}:`,
						error.message
					);
				}
			}

			// Retorna na mesma forma que a entrada (único objeto ou array)
			return Array.isArray(channels) ? results : results[0] || null;
		} catch (error) {
			this.logger.error("Erro ao obter status do Twitch:", error.message);
			return Array.isArray(channels) ? [] : null;
		}
	}

	/**
	 * Busca o status de streams no Kick sem necessidade de monitoramento prévio
	 * @param {string|Array<string>} channels - Nome do canal ou array de nomes
	 * @returns {Promise<Object|Array<Object>>} - Status da stream ou array de status
	 */
	async getKickLiveStatus(channels) {
		try {
			// Normalize to array
			const channelArray = Array.isArray(channels) ? channels : [channels];

			// If no channels, return empty
			if (channelArray.length === 0) {
				return Array.isArray(channels) ? [] : null;
			}

			// Ensure we have a valid token
			if (!this.kickToken) {
				const token = await this._refreshKickToken();
				if (!token) {
					throw new Error("Could not get Kick token");
				}
			}

			const results = [];
			const batches = [];
			for (let i = 0; i < channelArray.length; i += 25) {
				batches.push(channelArray.slice(i, i + 25));
			}

			for (const batch of batches) {
				const sanitizedBatch = batch
					.map((c) => this.sanitizePlatformChannelName(c ?? "", "kick"))
					.filter(Boolean);

				if (sanitizedBatch.length === 0) continue;

				try {
					// Manually construct the query string for slugs
					const slugsQuery = sanitizedBatch.map((c) => `slug=${encodeURIComponent(c)}`).join("&");

					const response = await axios.get(
						`https://api.kick.com/public/v1/channels?${slugsQuery}`,
						{
							headers: {
								Authorization: `Bearer ${this.kickToken}`,
								Accept: "application/json"
							},
							timeout: 10000
						}
					);

					if (response.status === 200 && response.data && Array.isArray(response.data.data)) {
						const liveData = new Map(response.data.data.map((ch) => [ch.slug.toLowerCase(), ch]));

						for (const channelName of batch) {
							const cleanName = this.sanitizePlatformChannelName(channelName ?? "", "kick");
							const channelData = liveData.get(cleanName.toLowerCase());

							if (!channelData) {
								results.push({
									platform: "kick",
									channelName,
									isLive: false,
									error: "Channel not found",
									lastChecked: new Date().toISOString()
								});
								continue;
							}

							const isLiveNow = !!(channelData.stream && channelData.stream.is_live);
							const status = {
								platform: "kick",
								channelName: channelData.slug,
								displayName: channelData.slug,
								isLive: isLiveNow,
								lastChecked: new Date().toISOString()
							};

							if (isLiveNow) {
								const stream = channelData.stream;
								status.title = stream?.stream_title || channelData.stream_title || "";
								status.game = channelData.category ? channelData.category.name : "Unknown";
								status.thumbnail = stream?.thumbnail || "";
								status.viewerCount = stream?.viewer_count || 0;
								status.startedAt = stream?.start_time || null;
							}
							results.push(status);
						}
					} else {
						// Handle cases where status is not 200 but didn't throw
						for (const channelName of batch) {
							results.push({
								platform: "kick",
								channelName,
								isLive: false,
								error: `API returned status ${response.status}`,
								lastChecked: new Date().toISOString()
							});
						}
					}
				} catch (error) {
					this.logger.warn(
						`Error getting Kick status for batch ${batch.join(", ")} (${error.message}), trying individually.`
					);

					if (error.response && error.response.status === 401) {
						this.logger.warn("Kick token was unauthorized. It will be refreshed on the next call.");
						this.kickToken = null; // Invalidate token
					}

					// Fallback to individual requests for this batch
					for (const channelName of batch) {
						const cleanName = this.sanitizePlatformChannelName(channelName ?? "", "kick");
						if (!cleanName) {
							results.push({
								platform: "kick",
								channelName,
								isLive: false,
								error: "Invalid channel name",
								lastChecked: new Date().toISOString()
							});
							continue;
						}

						try {
							const singleRes = await axios.get(
								`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(cleanName)}`,
								{
									headers: {
										Authorization: `Bearer ${this.kickToken}`,
										Accept: "application/json"
									},
									timeout: 5000
								}
							);

							const channelData = singleRes.data?.data?.[0];
							if (singleRes.status === 200 && channelData) {
								const isLiveNow = !!(channelData.stream && channelData.stream.is_live);
								const status = {
									platform: "kick",
									channelName: channelData.slug,
									displayName: channelData.slug,
									isLive: isLiveNow,
									lastChecked: new Date().toISOString()
								};
								if (isLiveNow) {
									const stream = channelData.stream;
									status.title = stream?.stream_title || channelData.stream_title || "";
									status.game = channelData.category ? channelData.category.name : "Unknown";
									status.thumbnail = stream?.thumbnail || "";
									status.viewerCount = stream?.viewer_count || 0;
									status.startedAt = stream?.start_time || null;
								}
								results.push(status);
							} else {
								results.push({
									platform: "kick",
									channelName,
									isLive: false,
									error: "Channel not found",
									lastChecked: new Date().toISOString()
								});
							}
						} catch (singleErr) {
							results.push({
								platform: "kick",
								channelName,
								isLive: false,
								error: singleErr.response?.status === 400 ? "Channel not found" : singleErr.message,
								lastChecked: new Date().toISOString()
							});
						}
					}
				}
			}

			// Return in the same format as the input (single object or array)
			return Array.isArray(channels) ? results : results[0] || null;
		} catch (error) {
			this.logger.error("Critical error in getKickLiveStatus:", error.message);
			return Array.isArray(channels) ? [] : null;
		}
	}

	/**
	 * Busca o status de live de um ou mais canais do YouTube sem necessidade de monitoramento prévio
	 * @param {string|Array<string>} channels - Handle, URL, nome ou Channel ID (UC...) do canal
	 * @returns {Promise<Object|Array<Object>|null>} - Status da stream ou array de status
	 */
	async getYoutubeLiveStatus(channels) {
		try {
			const isArrayInput = Array.isArray(channels);
			const channelArray = isArrayInput ? channels : [channels];

			if (channelArray.length === 0) {
				return isArrayInput ? [] : null;
			}

			const results = [];

			for (const rawChannel of channelArray) {
				const cleanName = this.sanitizePlatformChannelName(rawChannel ?? "", "youtube");
				if (!cleanName) {
					continue;
				}

				try {
					let channelId = cleanName;
					if (!channelId.startsWith("UC") || channelId.length !== 24) {
						const resolved = await this.getYtChannelID(channelId);
						if (!resolved) {
							continue;
						}
						channelId = resolved;
					}

					const [liveResult, feedResult] = await Promise.allSettled([
						this._checkYoutubeLiveStatus(channelId, cleanName),
						this._checkYoutubeFeedVideos(channelId, cleanName)
					]);

					const liveStatus =
						liveResult.status === "fulfilled" && liveResult.value
							? liveResult.value
							: { isLive: false };
					const latestVideo =
						feedResult.status === "fulfilled" && feedResult.value ? feedResult.value : null;

					const status = {
						platform: "youtube",
						channelName: cleanName,
						displayName: cleanName,
						channelId,
						isLive: Boolean(liveStatus.isLive),
						lastChecked: new Date().toISOString()
					};

					if (liveStatus.isLive) {
						status.videoId = liveStatus.videoId;
						status.title = liveStatus.title;
						status.url =
							liveStatus.url ||
							(liveStatus.videoId ? `https://www.youtube.com/watch?v=${liveStatus.videoId}` : null);
						status.thumbnail = liveStatus.thumbnail || null;
					}

					if (latestVideo) {
						status.lastVideo = latestVideo;
					}

					results.push(status);
				} catch (error) {
					this.logger.error(`Erro ao obter status do YouTube para ${rawChannel}:`, error.message);
				}
			}

			return isArrayInput ? results : results[0] || null;
		} catch (error) {
			this.logger.error("Erro ao obter status do YouTube:", error.message);
			return Array.isArray(channels) ? [] : null;
		}
	}

	/**
	 * Busca o status de live de um ou mais perfis do TikTok sem necessidade de monitoramento prévio
	 * @param {string|Array<string>} channels - Username, @handle ou URL do perfil
	 * @returns {Promise<Object|Array<Object>|null>} - Status da stream ou array de status
	 */
	async getTiktokLiveStatus(channels) {
		try {
			const isArrayInput = Array.isArray(channels);
			const channelArray = isArrayInput ? channels : [channels];

			if (channelArray.length === 0) {
				return isArrayInput ? [] : null;
			}

			const results = [];

			for (const rawChannel of channelArray) {
				const username = this.sanitizePlatformChannelName(rawChannel ?? "", "tiktok");
				if (!username) {
					continue;
				}

				const hadCachedConnection = this.tiktokConnections.has(username);
				try {
					const liveStatus = await this._checkTiktokLiveStatus(username);
					const status = {
						platform: "tiktok",
						channelName: username,
						displayName: username,
						isLive: Boolean(liveStatus?.isLive),
						lastChecked: new Date().toISOString()
					};

					if (liveStatus?.isLive) {
						status.roomId = liveStatus.roomId || null;
						status.title = liveStatus.title || `Live de ${username}`;
						status.thumbnail = liveStatus.thumbnail || null;
						status.viewerCount = liveStatus.viewerCount ?? null;
						status.startedAt = liveStatus.startedAt || null;
						status.url = liveStatus.url || `https://www.tiktok.com/@${username}/live`;
					}

					results.push(status);
				} catch (error) {
					if (this._isTiktokUserNotFoundError(error)) {
						this.logger.debug(`[getTiktokLiveStatus] Usuário não encontrado: ${username}`);
					} else {
						this.logger.error(`Erro ao obter status do TikTok para ${rawChannel}:`, error.message);
					}
				} finally {
					if (!hadCachedConnection) {
						this.tiktokConnections.delete(username);
					}
				}
			}

			return isArrayInput ? results : results[0] || null;
		} catch (error) {
			this.logger.error("Erro ao obter status do TikTok:", error.message);
			return Array.isArray(channels) ? [] : null;
		}
	}

	/**
	 * Busca estatísticas de streams populares em múltiplas plataformas
	 * @param {Object} options - Opções de busca
	 * @param {number} options.limit - Número máximo de resultados por plataforma
	 * @param {boolean} options.includeTwitch - Se deve incluir streams do Twitch
	 * @param {boolean} options.includeKick - Se deve incluir streams do Kick
	 * @returns {Promise<Object>} - Estatísticas de streams
	 */
	async getTopStreams(options = {}) {
		const defaults = {
			limit: 5,
			includeTwitch: true,
			includeKick: true
		};

		const config = { ...defaults, ...options };
		const results = {
			twitch: [],
			kick: []
		};

		try {
			// Busca streams populares do Twitch
			if (config.includeTwitch) {
				try {
					// Garante que temos um token válido
					if (!this.twitchToken) {
						const token = await this._refreshTwitchToken();
						if (!token) {
							throw new Error("Não foi possível obter token do Twitch");
						}
					}

					// Busca os streams mais populares
					const response = await axios.get(`https://api.twitch.tv/helix/streams`, {
						headers: {
							"Client-ID": this.twitchClientId,
							Authorization: `Bearer ${this.twitchToken}`
						},
						params: {
							first: config.limit
						}
					});

					if (response.data && response.data.data) {
						results.twitch = response.data.data.map((stream) => ({
							platform: "twitch",
							channelName: stream.user_name,
							title: stream.title,
							game: stream.game_name,
							viewerCount: stream.viewer_count,
							startedAt: stream.started_at,
							thumbnail: stream.thumbnail_url.replace("{width}", "640").replace("{height}", "360")
						}));
					}
				} catch (error) {
					this.logger.error("Erro ao obter streams populares do Twitch:", error.message);
				}
			}

			// Busca streams populares do Kick
			if (config.includeKick) {
				try {
					// Kick não tem API oficial, mas podemos tentar acessar a página inicial
					const response = await axios.get("https://kick.com/api/v1/featured-livestreams", {
						headers: {
							"User-Agent":
								"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
						}
					});

					if (response.data && response.data.data) {
						results.kick = response.data.data.slice(0, config.limit).map((stream) => ({
							platform: "kick",
							channelName: stream.slug,
							displayName: stream.user?.username ?? stream.slug,
							title: stream.session_title,
							game: stream.categories.length > 0 ? stream.categories[0].name : "Desconhecido",
							viewerCount: stream.viewer_count,
							startedAt: stream.created_at,
							thumbnail: stream.thumbnail?.url ?? stream.user?.profile_pic ?? ""
						}));
					}
				} catch (error) {
					this.logger.error("Erro ao obter streams populares do Kick:", error.message);
				}
			}

			return results;
		} catch (error) {
			this.logger.error("Erro ao obter streams populares:", error.message);
			return results;
		}
	}

	/**
	 * Sanitizes a URL or username into a clean channel handle.
	 * @param {string} inputString - The URL or username to sanitize.
	 * @param {string} platform - 'twitch', 'kick', or 'youtube' (default: 'twitch').
	 */
	sanitizePlatformChannelName(inputString, platform = "twitch") {
		if (typeof inputString !== "string") {
			return "";
		}

		// Configuration for each platform's URL patterns and allowed characters
		const platformRules = {
			twitch: {
				// Removes twitch.tv/
				urlPattern: /^(https?:\/\/)?(www.)?twitch.tv\//i,
				// Twitch only allows alphanumeric and underscores
				illegalChars: /[^a-z0-9_]/g
			},
			kick: {
				// Removes kick.com/
				urlPattern: /^(https?:\/\/)?(www.)?kick.com\//i,
				// Kick follows same rules as Twitch (alphanumeric + underscore)
				illegalChars: /[^a-z0-9_]/g
			},
			youtube: {
				// Removes youtube.com, youtu.be, and handle prefixes like /@, /c/, /user/
				urlPattern: /^(https?:\/\/)?(www.)?(youtube.com\/(c\/|user\/|@|channel\/)?|youtu.be\/)/i,
				// YouTube handles allow hyphens (-) and dots (.)
				illegalChars: /[^a-z0-9_\-.]/g
			},
			tiktok: {
				// Removes tiktok.com/@ (desktop e mobile) ou só o @ inicial
				urlPattern: /^((https?:\/\/)?(www\.|m\.)?tiktok\.com\/)?@?/i,
				// Usernames do TikTok: letras, números, _ e .
				illegalChars: /[^a-z0-9_.]/g
			}
		};

		// Get rules for the requested platform (fallback to twitch if invalid platform passed)
		const rules = platformRules[platform.toLowerCase()] ?? platformRules.twitch;

		// 1. Remove the URL domain/protocol
		let cleaned = inputString.replace(rules.urlPattern, "").trim();

		// TikTok: descarta sufixos como /live, /video/123 e query strings do link colado
		if (platform.toLowerCase() === "tiktok") {
			cleaned = cleaned.split(/[/?#]/)[0];
		}

		// Se for um Channel ID do YouTube (UC + 22 chars), preserva o case exato (Base64URL é case-sensitive)
		const isYoutubeChannelId =
			platform.toLowerCase() === "youtube" && cleaned.startsWith("UC") && cleaned.length === 24;

		if (!isYoutubeChannelId) {
			// Lowercase everything (Standardizes handles/usernames)
			cleaned = cleaned.toLowerCase();
		}

		// 3. Remove any characters that are not allowed on that specific platform
		const illegalChars = isYoutubeChannelId ? /[^a-zA-Z0-9_-]/g : rules.illegalChars;
		const sanitized = cleaned.replace(illegalChars, "");

		return sanitized ?? "";
	}

	/**
	 * Detecta o status de um canal público (banido, deletado/não encontrado, etc.)
	 * fazendo uma requisição HTTP simples à página pública da plataforma.
	 * @param {string} channelName
	 * @param {string} platform - 'twitch' | 'kick'
	 * @returns {Promise<'banned'|'deleted'|'unknown'>}
	 */
	async detectChannelStatus(channelName, platform) {
		try {
			let url;
			if (platform === "twitch") {
				url = `https://www.twitch.tv/${channelName}`;
			} else if (platform === "kick") {
				url = `https://kick.com/${channelName}`;
			} else {
				return "unknown";
			}

			const response = await axios.get(url, {
				timeout: 10000,
				headers: {
					"User-Agent":
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
					Accept: "text/html,application/xhtml+xml"
				},
				validateStatus: () => true // não lança exceção para 4xx/5xx
			});

			const body = (response.data || "").toString().toLowerCase();

			if (platform === "twitch") {
				// Twitch retorna 200 mesmo para banidos/deletados, mas com texto distinto
				if (
					body.includes("terms of service") ||
					body.includes("community guidelines") ||
					body.includes("temporariamente indispon") ||
					body.includes("temporarily unavailable")
				) {
					return "banned";
				}
				if (
					body.includes("máquina do tempo") ||
					body.includes("time machine") ||
					body.includes("content is unavailable") ||
					body.includes("sorry. unless you") ||
					response.status === 404
				) {
					return "deleted";
				}
			} else if (platform === "kick") {
				if (
					response.status === 404 ||
					body.includes("not found") ||
					body.includes("página não encontrada")
				) {
					return "deleted";
				}
				if (body.includes("suspended") || body.includes("banned") || body.includes("violat")) {
					return "banned";
				}
			}

			return "unknown";
		} catch (err) {
			this.logger.warn(
				`[detectChannelStatus] Erro ao verificar status de ${platform}/${channelName}: ${err.message}`
			);
			return "unknown";
		}
	}

	/**
	 * Pausa um canal por 12 horas devido a erros consecutivos de "não encontrado"
	 * @param {string} channelName - Nome do canal
	 * @param {string} platform - Plataforma ('youtube', 'twitch', 'kick')
	 */
	async pauseChannel(channelName, platform) {
		try {
			this.logger.warn(
				`Pausando canal ${platform}/${channelName} por 12 horas devido a erros consecutivos de "não encontrado".`
			);

			// Remove o canal do monitoramento ativo em memória/DB local
			this.unsubscribe(channelName, platform);

			// Reseta o contador local de erros
			const p = platform.toLowerCase();
			const notFoundKey = `${p}NotFounds`;
			if (this[notFoundKey]) {
				this[notFoundKey][channelName] = 0;
			}

			// Define o tempo de pausa (2 horas para YouTube, 12 horas para demais)
			const pauseHours = p === "youtube" ? 2 : 12;
			const pausedUntil = new Date(Date.now() + pauseHours * 60 * 60 * 1000).toISOString();

			// Obtém todos os grupos
			const groups = await this.database.getGroups();

			// Filtra grupos que monitoram este canal
			for (const group of groups) {
				const platformList = group[p];
				if (Array.isArray(platformList)) {
					const channelConfig = platformList.find(
						(c) => c.channel.toLowerCase() === channelName.toLowerCase()
					);

					if (channelConfig) {
						// Define as propriedades de pausa
						channelConfig.pausedUntil = pausedUntil;
						channelConfig.pausedReason = "channel_not_found";

						// Salva o grupo
						await this.database.saveGroup(group);

						// Detecta status do canal (banido vs deletado) — só para Twitch e Kick
						let channelStatus = "unknown";
						if (p === "twitch" || p === "kick") {
							channelStatus = await this.detectChannelStatus(channelName, p);
							this.logger.info(
								`[pauseChannel] Status detectado para ${p}/${channelName}: ${channelStatus}`
							);
						}

						// Emite evento para notificação
						this.emit("channelNotFound", {
							platform: p,
							channelName,
							groupId: group.id,
							groupName: group.name,
							channelStatus
						});
					}
				}
			}
		} catch (error) {
			this.logger.error(`Erro ao pausar canal ${platform}/${channelName}:`, error);
		}
	}

	/**
	 * Verifica periodicamente se canais pausados já completaram o tempo de suspensão e os reativa
	 */
	async checkPausedChannelsReactivation() {
		try {
			const groups = await this.database.getGroups();
			const now = new Date();

			for (const group of groups) {
				let groupModified = false;
				const platforms = ["youtube", "twitch", "kick", "tiktok"];

				for (const platform of platforms) {
					if (group[platform] && Array.isArray(group[platform])) {
						for (const channelConfig of group[platform]) {
							if (channelConfig.pausedUntil) {
								if (new Date(channelConfig.pausedUntil) <= now) {
									this.logger.info(
										`Reativando canal ${platform}/${channelConfig.channel} no grupo ${group.id} (pausa expirada)`
									);
									delete channelConfig.pausedUntil;
									delete channelConfig.pausedReason;
									groupModified = true;

									// Inscreve novamente no StreamMonitor se ele estiver ativo
									if (this.isMonitoring) {
										this.subscribe(channelConfig.channel, platform);
									}
								}
							}
						}
					}
				}

				if (groupModified) {
					await this.database.saveGroup(group);
				}
			}
		} catch (error) {
			this.logger.error("Erro ao verificar reativação de canais pausados:", error);
		}
	}
}

module.exports = StreamMonitor;
