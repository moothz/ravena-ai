// src/services/SoulmateNotificationQueueService.js
// Fila persistente de notificações de soulmate (10 chaves).
//
// Antes, `notifySoulmateAchievement` era fire-and-forget: sem canal, exceção
// no envio ou restart perdia a mensagem sem deixar rastro — não havia como
// distinguir "na fila" de "perdida" nem reenviar sem risco de duplicata.
// Agora a intenção é persistida (JSON atômico, mesmo estilo do
// LegendaryMarriageDigestService) ANTES do envio, com dedup por
// (jogador, personagem) e retry com backoff até um teto de tentativas.
//
// Estrutura do arquivo (data/soulmate_notifications.json):
//   { "<dedupKey>": { key, character, userName, dateStr, status,
//                     attempts, nextRetryAt, lastError, createdAt,
//                     updatedAt, sentAt } }
// status: "pending" | "sent" | "failed" (tentativas esgotadas)
//
// A identidade do jogador é persistida só como hash (sha256) do
// userKey/nome de exibição — nunca telefone/JID em disco versionável
// (o arquivo é gitignored, mas o hash evita vazamento acidental).

"use strict";

const crypto = require("crypto");
const fs = require("fs").promises;
const path = require("path");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");
const { isMainBot } = require("../utils/mainBot");

const logger = new Logger("soulmate-notification-queue");

const TIME_ZONE = "America/Sao_Paulo";
const MAX_ATTEMPTS = 5;
// Backoff por tentativa (1ª falha → 2ª → 3ª → 4ª → 5ª esgota)
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];
const DEDUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const POLL_INTERVAL_MS = 60 * 1000;

function defaultFile() {
	if (process.env.SOULMATE_NOTIFICATIONS_FILE && process.env.SOULMATE_NOTIFICATIONS_FILE.trim()) {
		return process.env.SOULMATE_NOTIFICATIONS_FILE.trim();
	}
	return path.join(process.cwd(), "data", "soulmate_notifications.json");
}

/** Chave de dedup (jogador, personagem). Identidade só como hash. */
function dedupKeyFor({ userKey, userName, characterId } = {}) {
	const identity = String(userKey || userName || "")
		.trim()
		.toLowerCase();
	const charId = String(characterId || "")
		.trim()
		.toLowerCase();
	return crypto.createHash("sha256").update(`${identity}::${charId}`).digest("hex").slice(0, 32);
}

function nextRetryDelayMs(attempts) {
	const idx = Math.min(Math.max(attempts - 1, 0), RETRY_DELAYS_MS.length - 1);
	return RETRY_DELAYS_MS[idx];
}

class SoulmateNotificationQueueService {
	constructor(options = {}) {
		this.logger = logger;
		this.file = options.file || defaultFile();
		this.maxAttempts = Number.isFinite(options.maxAttempts) ? options.maxAttempts : MAX_ATTEMPTS;
		this.dedupWindowMs = Number.isFinite(options.dedupWindowMs)
			? options.dedupWindowMs
			: DEDUP_WINDOW_MS;
		this.pollIntervalMs = Number.isFinite(options.pollIntervalMs)
			? options.pollIntervalMs
			: POLL_INTERVAL_MS;
		this.timer = null;
		this.isRunning = false;
		this.isProcessing = false;
		this.registeredBots = new Set();
		this.inFlight = new Set();
		this.writeLock = Promise.resolve();
	}

	isInFlight(key) {
		return Boolean(key && this.inFlight.has(key));
	}

	markInFlight(key) {
		if (key) this.inFlight.add(key);
	}

	clearInFlight(key) {
		if (key) this.inFlight.delete(key);
	}

	static getInstance(options = {}) {
		if (!SoulmateNotificationQueueService.instance) {
			SoulmateNotificationQueueService.instance = new SoulmateNotificationQueueService(options);
		}
		return SoulmateNotificationQueueService.instance;
	}

	registerBot(bot) {
		if (bot && bot.id) this.registeredBots.add(bot);
	}

	unregisterBot(bot) {
		if (bot) this.registeredBots.delete(bot);
	}

	async readStore() {
		try {
			const raw = await fs.readFile(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
		} catch (err) {
			if (err.code !== "ENOENT") {
				this.logger.warn(`[readStore] Falha ao ler ${this.file}: ${err.message}`);
			}
		}
		return {};
	}

	async writeStore(store) {
		const tmp = `${this.file}.tmp`;
		await fs.mkdir(path.dirname(this.file), { recursive: true });
		await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
		await fs.rename(tmp, this.file);
	}

	withStoreWrite(fn) {
		const run = this.writeLock.then(fn, fn);
		this.writeLock = run.catch(() => {});
		return run;
	}

	/** Descarta registros antigos de sent/failed (chamado dentro de escrita). */
	prune(store, now = Date.now()) {
		for (const [key, entry] of Object.entries(store)) {
			if (!entry || typeof entry !== "object") {
				delete store[key];
				continue;
			}
			if (
				entry.status === "sent" &&
				now - (entry.sentAt || entry.updatedAt || 0) > SENT_RETENTION_MS
			) {
				delete store[key];
			} else if (entry.status === "failed" && now - (entry.updatedAt || 0) > FAILED_RETENTION_MS) {
				delete store[key];
			}
		}
	}

	/**
	 * Registra a intenção ANTES do envio. Se já houver envio bem-sucedido
	 * dentro da janela de dedup, retorna { deduped: true } para o chamador
	 * pular o envio. Pendência existente é mantida (sem resetar tentativas).
	 */
	async enqueue({ character, userName, userKey = null, dateStr = null, force = false } = {}) {
		if (!character || !character.id || !character.name) return { deduped: false, entry: null };
		const now = Date.now();
		const key = dedupKeyFor({ userKey, userName, characterId: character.id });
		return telemetry.withSpan(
			"waifu soulmate.queue.enqueue",
			{ attributes: { "ravena.waifu.character.id": String(character.id) } },
			() =>
				this.withStoreWrite(async () => {
					const store = await this.readStore();
					this.prune(store, now);
					const existing = store[key];
					if (
						!force &&
						existing &&
						existing.status === "sent" &&
						now - (existing.sentAt || existing.updatedAt || 0) < this.dedupWindowMs
					) {
						return { deduped: true, entry: existing };
					}
					if (!force && existing && existing.status === "pending") {
						return { deduped: true, entry: existing };
					}
					const entry = {
						key,
						character: {
							id: String(character.id),
							name: String(character.name),
							series: character.series ? String(character.series) : null,
							rarity: character.rarity || character.baseRarity || "COMMON",
							imageUrl: character.imageUrl ? String(character.imageUrl) : null
						},
						userName: String(userName || "Jogador"),
						dateStr: dateStr ? String(dateStr) : null,
						status: "pending",
						attempts: 0,
						nextRetryAt: now + RETRY_DELAYS_MS[0],
						lastError: null,
						createdAt: existing?.createdAt || now,
						updatedAt: now,
						sentAt: null
					};
					store[key] = entry;
					await this.writeStore(store);
					return { deduped: false, entry };
				})
		);
	}

	async recordSent(key) {
		if (!key) return false;
		return this.withStoreWrite(async () => {
			const store = await this.readStore();
			const entry = store[key];
			if (!entry) return false;
			const now = Date.now();
			entry.status = "sent";
			entry.sentAt = now;
			entry.updatedAt = now;
			entry.nextRetryAt = null;
			entry.lastError = null;
			await this.writeStore(store);
			return true;
		});
	}

	async recordFailure(key, error) {
		if (!key) return null;
		const now = Date.now();
		return this.withStoreWrite(async () => {
			const store = await this.readStore();
			const entry = store[key];
			if (!entry) return null;
			entry.attempts += 1;
			entry.lastError = error
				? String(error.message || error).slice(0, 300)
				: "envio retornou false";
			entry.updatedAt = now;
			if (entry.attempts >= this.maxAttempts) {
				entry.status = "failed";
				entry.nextRetryAt = null;
			} else {
				entry.status = "pending";
				entry.nextRetryAt = now + nextRetryDelayMs(entry.attempts);
			}
			await this.writeStore(store);
			return entry;
		});
	}

	async findEntry({ userKey, userName, characterId } = {}) {
		const store = await this.readStore();
		return store[dedupKeyFor({ userKey, userName, characterId })] || null;
	}

	async listDue(now = Date.now()) {
		const store = await this.readStore();
		return Object.values(store)
			.filter((e) => e && e.status === "pending" && e.nextRetryAt && e.nextRetryAt <= now)
			.sort((a, b) => (a.nextRetryAt || 0) - (b.nextRetryAt || 0));
	}

	/** Envia pendências vencidas. `sendFn(bot, entry) => Promise<boolean>`. */
	async processDue(bot, sendFn) {
		if (typeof sendFn !== "function") return { sent: 0, failed: 0, skipped: 0 };
		const due = await this.listDue();
		let sent = 0;
		let failed = 0;
		let skipped = 0;
		for (const entry of due) {
			if (this.inFlight.has(entry.key)) {
				skipped += 1;
				continue;
			}
			this.inFlight.add(entry.key);
			try {
				const ok = await sendFn(bot, entry);
				if (ok) {
					await this.recordSent(entry.key);
					sent += 1;
				} else {
					await this.recordFailure(entry.key, null);
					failed += 1;
				}
			} catch (err) {
				await this.recordFailure(entry.key, err);
				failed += 1;
			} finally {
				this.inFlight.delete(entry.key);
			}
		}
		return { sent, failed, skipped };
	}

	resolveBot() {
		const bots = [...this.registeredBots];
		const canSend = (b) =>
			typeof b.sendReturnMessages === "function" || typeof b.sendMessage === "function";
		return (
			bots.find(
				(b) =>
					canSend(b) &&
					!b.useTelegram &&
					!b.useDiscord &&
					(isMainBot(b) || b.vip) &&
					(b.isConnected || b.testMode)
			) ||
			bots.find(
				(b) => canSend(b) && !b.useTelegram && !b.useDiscord && (b.isConnected || b.testMode)
			) ||
			bots.find(canSend) ||
			null
		);
	}

	async flushPending(sendFn) {
		if (this.isProcessing) return { sent: 0, failed: 0, skipped: 0 };
		const bot = this.resolveBot();
		if (!bot) return { sent: 0, failed: 0, skipped: 0 };
		this.isProcessing = true;
		try {
			return await telemetry.withSpan("waifu soulmate.queue.flush", { root: true }, () =>
				this.processDue(bot, sendFn)
			);
		} catch (err) {
			this.logger.error("[flushPending] Erro ao reprocessar pendências:", err);
			return { sent: 0, failed: 0, skipped: 0 };
		} finally {
			this.isProcessing = false;
		}
	}

	start(sendFn) {
		if (this.isRunning) return;
		if (process.env.DISABLE_ACTIVITY === "true") {
			this.logger.info(
				"[SoulmateNotificationQueueService] DISABLE_ACTIVITY=true. Agendador não iniciado."
			);
			return;
		}
		this.isRunning = true;
		this.logger.info(
			`[SoulmateNotificationQueueService] Iniciado. Retry a cada ${Math.round(this.pollIntervalMs / 1000)}s.`
		);
		this.flushPending(sendFn).catch((err) => {
			this.logger.error("[start] Erro ao recuperar pendências:", err);
		});
		this.timer = setInterval(() => {
			this.flushPending(sendFn).catch((err) => {
				this.logger.error("[tick] Erro ao reprocessar pendências:", err);
			});
		}, this.pollIntervalMs);
		if (typeof this.timer.unref === "function") this.timer.unref();
	}

	stop() {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.isRunning = false;
	}
}

module.exports = SoulmateNotificationQueueService;
module.exports.dedupKeyFor = dedupKeyFor;
module.exports.nextRetryDelayMs = nextRetryDelayMs;
module.exports.MAX_ATTEMPTS = MAX_ATTEMPTS;
module.exports.RETRY_DELAYS_MS = RETRY_DELAYS_MS;
module.exports.TIME_ZONE = TIME_ZONE;
