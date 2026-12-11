const axios = require("axios");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

/**
 * Escapa caracteres HTML para mensagens do Telegram com parse_mode: 'HTML'
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
	if (!str) return "";
	return String(str)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

/**
 * Monitora mensagens indecifráveis do WhatsApp com UnavailableType 'sender_drop'.
 * Quando um grupo sofre dessincronização de SenderKeys, o WhatsApp para de entregar
 * mensagens cifradas para este bot. Este serviço contabiliza os drops e envia um alerta
 * no Telegram com o comando formatado para recuperação rápida.
 *
 * Dois detectores:
 * - massa (janela curta, padrão 300s, threshold 15): rajada de drops, dessincronização aguda;
 * - esparso persistente (janela longa, padrão 24h, threshold 5): quedas lentas que sozinhas
 *   nunca cruzam o threshold de massa, mas mantêm o grupo mudo por dias.
 *
 * Filtros anti-replay (o whatsmeow reemite drops antigos do history sync a cada reconexão):
 * - dedupe por ID da mensagem (a mesma mensagem reemitida não conta duas vezes);
 * - idade máxima do drop (mensagem com timestamp muito antigo é replay, não queda viva);
 * - pertencimento ao grupo (se o bot saiu do grupo via !sa-leaveGrupo e não voltou,
 *   os drops do grupo são suprimidos — o replay é de mensagens velhas, não de entrega viva).
 */
class SenderDropMonitor {
	static instance = null;

	static getInstance() {
		if (!SenderDropMonitor.instance) {
			SenderDropMonitor.instance = new SenderDropMonitor();
		}
		return SenderDropMonitor.instance;
	}

	constructor() {
		this.logger = new Logger("sender-drop-monitor");
		this.hits = new Map(); // key -> Array<number (timestamps)> (janela curta)
		this.hitsSparse = new Map(); // key -> Array<number (timestamps)> (janela longa)
		this.lastAlert = new Map(); // key -> number (timestamp)
		this.seenIds = new Map(); // key -> Set<string> (IDs de mensagem já contados, anti-replay)

		this.threshold = parseInt(process.env.SENDER_DROP_ALERT_THRESHOLD, 10) || 15;
		this.windowMs = (parseInt(process.env.SENDER_DROP_ALERT_WINDOW_SEC, 10) || 300) * 1000;
		this.cooldownMs = (parseInt(process.env.SENDER_DROP_ALERT_COOLDOWN_SEC, 10) || 3600) * 1000;

		this.sparseThreshold = parseInt(process.env.SENDER_DROP_ALERT_SPARSE_THRESHOLD, 10) || 5;
		this.sparseWindowMs =
			(parseInt(process.env.SENDER_DROP_ALERT_SPARSE_WINDOW_SEC, 10) || 86400) * 1000;

		// Drop mais antigo que isso é tratado como replay do history sync (padrão = janela esparsa).
		this.maxAgeMs = (parseInt(process.env.SENDER_DROP_ALERT_MAX_AGE_SEC, 10) || 86400) * 1000;
		// Limite de IDs memorizados por chat para o dedupe (memória bounded).
		this.maxSeenIdsPerChat = parseInt(process.env.SENDER_DROP_ALERT_MAX_SEEN_IDS, 10) || 500;
	}

	/**
	 * Verifica se o bot saiu manualmente deste grupo (via !sa-leaveGrupo) e ainda não voltou.
	 * Usa o registro de saída manual (group_manual_leaves) e a presença atual do bot na lista
	 * botsInGroup do grupo. Fail-open: em qualquer dúvida, conta o drop normalmente.
	 * @param {Object} bot
	 * @param {string} botId
	 * @param {string} chatId
	 * @returns {Promise<boolean>} true = suprimir (bot fora do grupo)
	 */
	async isBotLeftGroup(bot, botId, chatId) {
		try {
			const db = bot?.database;
			if (!db || typeof db.getManualGroupLeave !== "function") {
				return false;
			}
			const leave = await db.getManualGroupLeave(chatId);
			if (!leave || leave.bot_id !== botId) {
				return false;
			}
			// Existe saída manual registrada para este bot: confere se ele já voltou.
			// O EventHandler marca setBotInGroup(true) em join e ao receber mensagem no grupo,
			// então botsInGroup vazio = bot continua fora.
			if (typeof db.getGroup === "function") {
				const group = await db.getGroup(chatId);
				if (group && Array.isArray(group.botsInGroup)) {
					return !group.botsInGroup.includes(botId);
				}
			}
			return true;
		} catch (err) {
			this.logger.error(
				`[isBotLeftGroup] Erro ao checar pertencimento de ${botId} em ${chatId}:`,
				err
			);
			return false;
		}
	}

	/**
	 * Registra um evento de sender_drop e verifica se deve disparar alerta
	 * @param {Object} bot - Instância do bot que recebeu o evento
	 * @param {Object} data - Objeto do evento UndecryptableMessage
	 */
	async recordDrop(bot, data) {
		try {
			const chatId = data?.Info?.Chat;
			if (!chatId || !chatId.endsWith("@g.us")) {
				return;
			}

			const botId = bot?.id || bot?.instanceName || "unknown-bot";
			const key = `${botId}|${chatId}`;
			const now = Date.now();

			// Filtro anti-replay 1: dedupe por ID da mensagem. O history sync reemite as
			// mesmas mensagens indecifráveis a cada reconexão; contar de novo inflaria a janela.
			const msgId = data?.Info?.ID;
			if (msgId) {
				let seen = this.seenIds.get(key);
				if (!seen) {
					seen = new Set();
					this.seenIds.set(key, seen);
				}
				if (seen.has(msgId)) {
					telemetry.addEvent("sender-drop replay suppressed", {
						"ravena.sender-drop.reason": "duplicate-id"
					});
					return;
				}
				seen.add(msgId);
				if (seen.size > this.maxSeenIdsPerChat) {
					// Set itera em ordem de inserção: remove os mais antigos até metade da capacidade.
					const half = Math.floor(this.maxSeenIdsPerChat / 2);
					for (const id of seen) {
						seen.delete(id);
						if (seen.size <= half) break;
					}
				}
			}

			// Filtro anti-replay 2: idade do drop. Mensagem com timestamp muito antigo é
			// replay do store, não entrega viva do grupo.
			const msgTs = Date.parse(data?.Info?.Timestamp || "");
			if (Number.isFinite(msgTs) && now - msgTs > this.maxAgeMs) {
				telemetry.addEvent("sender-drop replay suppressed", {
					"ravena.sender-drop.reason": "stale-timestamp"
				});
				return;
			}

			// Filtro anti-replay 3: bot saiu do grupo (via !sa-leaveGrupo) e não voltou.
			// Os drops restantes são mensagens velhas do store sendo reemitidas no reconecte.
			if (await this.isBotLeftGroup(bot, botId, chatId)) {
				telemetry.addEvent("sender-drop replay suppressed", {
					"ravena.sender-drop.reason": "bot-left-group"
				});
				return;
			}

			// Atualiza janela deslizante
			const timestamps = (this.hits.get(key) || []).filter((ts) => now - ts <= this.windowMs);
			timestamps.push(now);
			this.hits.set(key, timestamps);

			// Atualiza janela longa (detector de quedas esparsas persistentes)
			const sparseTimestamps = (this.hitsSparse.get(key) || []).filter(
				(ts) => now - ts <= this.sparseWindowMs
			);
			sparseTimestamps.push(now);
			this.hitsSparse.set(key, sparseTimestamps);

			telemetry.addEvent("sender-drop recorded", {
				"ravena.sender-drop.count": timestamps.length,
				"ravena.sender-drop.sparse-count": sparseTimestamps.length
			});

			const lastAlertTime = this.lastAlert.get(key) || 0;
			const cooldownOk = now - lastAlertTime >= this.cooldownMs;

			let mode = null;
			if (timestamps.length >= this.threshold) {
				mode = "mass";
			} else if (sparseTimestamps.length >= this.sparseThreshold) {
				mode = "sparse";
			}

			if (mode && cooldownOk) {
				this.lastAlert.set(key, now);
				const dropCount = mode === "mass" ? timestamps.length : sparseTimestamps.length;
				telemetry.addEvent("sender-drop alert", {
					"ravena.sender-drop.mode": mode,
					"ravena.sender-drop.count": dropCount
				});
				this.dispatchAlert(bot, chatId, dropCount, mode).catch((err) => {
					this.logger.error(`[recordDrop] Erro ao despachar alerta para ${key}:`, err);
				});
			}
		} catch (err) {
			this.logger.error("[recordDrop] Erro inesperado ao processar drop:", err);
		}
	}

	/**
	 * Monta o texto do alerta e envia para o Telegram
	 * @param {Object} bot
	 * @param {string} chatId
	 * @param {number} dropCount
	 * @param {"mass"|"sparse"} mode - qual detector disparou
	 */
	async dispatchAlert(bot, chatId, dropCount, mode = "mass") {
		const botId = bot?.id || bot?.instanceName || "ravena";
		const botExibir = bot?.nomeExibir || "";

		// Tenta obter o nome/título do grupo a partir do cache do EventHandler ou do bot
		let groupName = "";
		if (bot?.eventHandler?.groups?.[chatId]) {
			const grp = bot.eventHandler.groups[chatId];
			groupName = grp.titulo || grp.name || "";
		}

		const isSparse = mode === "sparse";
		const windowSec = Math.round((isSparse ? this.sparseWindowMs : this.windowMs) / 1000);
		const windowLabel = windowSec >= 3600 ? `${Math.round(windowSec / 3600)}h` : `${windowSec}s`;
		const recoveryCmd = `cd whatsgoapi && node query-whatsgo.js ${botId} sendText ${chatId} "teste"`;

		const text =
			`⚠️ <b>sender_drop ${isSparse ? "persistente" : "em massa"} detectado</b>\n` +
			`🤖 <b>Bot:</b> <code>${escapeHtml(botId)}</code>${botExibir ? ` (${escapeHtml(botExibir)})` : ""}\n` +
			`👥 <b>Grupo:</b> ${groupName ? `<b>${escapeHtml(groupName)}</b> ` : ""}<code>${escapeHtml(chatId)}</code>\n` +
			`📉 <b>Quedas:</b> ${dropCount} mensagens descartadas em ${windowLabel}\n` +
			`ℹ️ <i>O bot parou de decifrar mensagens deste grupo (sender-keys desatualizadas).</i>\n\n` +
			`💡 <b>Para restaurar, execute no host:</b>\n` +
			`<code>${escapeHtml(recoveryCmd)}</code>`;

		this.logger.warn(
			`[dispatchAlert] Disparando alerta de sender_drop ${isSparse ? "persistente (esparsa)" : "em massa"}: ${botId} em ${chatId} (${dropCount} drops)`
		);

		return await this.sendTelegram(text);
	}

	/**
	 * Envia mensagem HTML para o Telegram configurado nas variáveis de ambiente
	 * @param {string} htmlMessage
	 * @returns {Promise<boolean>}
	 */
	async sendTelegram(htmlMessage) {
		const TelegramNotificationService = require("./TelegramNotificationService");
		const notifier = TelegramNotificationService.getInstance();
		const result = await notifier.sendAlert(htmlMessage, {
			parse_mode: "HTML"
		});

		if (result && result.success) {
			this.logger.info(`[sendTelegram] Alerta de sender_drop enviado com sucesso para o Telegram.`);
			return true;
		}

		return false;
	}

	/**
	 * Reseta estado em memória (útil para testes unitários)
	 */
	reset() {
		this.hits.clear();
		this.hitsSparse.clear();
		this.lastAlert.clear();
		this.seenIds.clear();
	}
}

module.exports = SenderDropMonitor;
