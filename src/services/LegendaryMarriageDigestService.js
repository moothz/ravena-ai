// src/services/LegendaryMarriageDigestService.js
// Acumula os casamentos Lendários do dia (Waifuletes) e envia um único resumo
// consolidado nos canais de avisos às 20:00 (America/Sao_Paulo), no lugar de uma
// notificação por casamento. Soulmates seguem com notificação imediata (fora daqui).
//
// Persistência simples em JSON (data/legendary_marriages.json), escrita atômica
// (tmp + rename), no mesmo estilo do NovidadesStore.
//
// Estrutura do arquivo:
//   { "<YYYY-MM-DD (fuso BRT)>": [
//       { characterId, name, series, imageUrl, userName, acquisitionType, ts }
//   ] }
//
// O resumo:
// - ordena as linhas pelo ranking do personagem (rank do waifuletes, menor = melhor;
//   sem rank vai para o fim, desempate por nome);
// - usa os emojis do ranking na ordem RANKING_EMOJIS, um por linha, repetindo a lista;
// - marca com 💸 no fim da linha os casamentos obtidos via investimento (cotas);
// - anexa um vídeo (slideshow sem som, 1 imagem a cada 0,75s com fade in/out simples,
//   gerado via ffmpeg) com as imagens dos personagens; se a geração falhar ou não
//   houver imagem, envia só o texto.

"use strict";

const fs = require("fs").promises;
const fsSync = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const ffmpeg = require("fluent-ffmpeg");
const Logger = require("../utils/Logger");
const ReturnMessage = require("../models/ReturnMessage");
const telemetry = require("../telemetry");
const { isMainBot } = require("../utils/mainBot");
const { getMarriagePhoto } = require("../utils/WaifuMarriagePhotoHelper");

const logger = new Logger("legendary-marriage-digest");

const TIME_ZONE = "America/Sao_Paulo";
const TARGET_HOUR = parseInt(process.env.LEGENDARY_DIGEST_HOUR || "20", 10);
const TARGET_MINUTE = parseInt(process.env.LEGENDARY_DIGEST_MINUTE || "0", 10);

// Emojis do ranking, na ordem, um por linha do resumo (a lista repete quando acaba)
const RANKING_EMOJIS = [
	"❤️‍🔥",
	"💘",
	"💓",
	"❤️",
	"💕",
	"💗",
	"💝",
	"💞",
	"❣️",
	"💟",
	"💜",
	"🖤",
	"💚",
	"💙",
	"🤍",
	"💛",
	"🧡",
	"🤎",
	"♥️"
];

// Slideshow: 1 imagem a cada 0,75s com fade in/out simples
const SLIDE_DURATION_S = 0.75;
const SLIDE_FADE_S = 0.25;
const SLIDE_MAX_IMAGES = 20;
const SLIDE_WIDTH = 1080;
const SLIDE_HEIGHT = 1080;
const SLIDE_FPS = 30;

const RETENTION_DAYS = 7;
const MAX_ENTRIES_PER_DAY = 200;

function defaultFile() {
	if (process.env.LEGENDARY_MARRIAGES_FILE && process.env.LEGENDARY_MARRIAGES_FILE.trim()) {
		return process.env.LEGENDARY_MARRIAGES_FILE.trim();
	}
	return path.join(process.cwd(), "data", "legendary_marriages.json");
}

/** Chave de dia (YYYY-MM-DD) no fuso de São Paulo. */
function dateKeyOf(date = new Date()) {
	// en-CA formata como YYYY-MM-DD
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: TIME_ZONE,
		year: "numeric",
		month: "2-digit",
		day: "2-digit"
	}).format(date);
}

/** Rótulo dd/mm do dia (fuso BRT), para o cabeçalho de resumo de dia anterior. */
function dayLabel(dateKey) {
	const [, month, day] = String(dateKey).split("-");
	return `${day}/${month}`;
}

function normalizeAcquisitionType(value) {
	const v = String(value || "")
		.trim()
		.toLowerCase();
	if (v === "cotas" || v === "waifinder") return v;
	return null;
}

class LegendaryMarriageDigestService {
	constructor(options = {}) {
		this.logger = logger;
		this.file = options.file || defaultFile();
		this.targetHour = Number.isFinite(options.targetHour) ? options.targetHour : TARGET_HOUR;
		this.targetMinute = Number.isFinite(options.targetMinute)
			? options.targetMinute
			: TARGET_MINUTE;
		this.timeZone = options.timeZone || TIME_ZONE;

		this.timer = null;
		this.isRunning = false;
		this.lastSentKey = null;
		this.writeLock = Promise.resolve();
		this.registeredBots = new Set();
	}

	static getInstance(options = {}) {
		if (!LegendaryMarriageDigestService.instance) {
			LegendaryMarriageDigestService.instance = new LegendaryMarriageDigestService(options);
		}
		return LegendaryMarriageDigestService.instance;
	}

	registerBot(bot) {
		if (bot && bot.id) {
			this.registeredBots.add(bot);
		}
	}

	unregisterBot(bot) {
		if (bot) {
			this.registeredBots.delete(bot);
		}
	}

	// ─── Persistência ─────────────────────────────────────────────────────────

	async readStore() {
		try {
			const raw = await fs.readFile(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed;
			}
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

	/** Serializa escritas concorrentes no arquivo (fila simples por promise). */
	withStoreWrite(fn) {
		const run = this.writeLock.then(fn, fn);
		// Mantém a fila viva mesmo quando fn falha
		this.writeLock = run.catch(() => {});
		return run;
	}

	/**
	 * Registra um casamento Lendário no balde do dia.
	 * @returns {Promise<boolean>} true quando o evento foi acumulado
	 */
	async registerMarriage({ character, userName, acquisitionType = null } = {}) {
		if (!character) return false;
		const rarity = String(character.rarity || character.baseRarity || "").toUpperCase();
		if (rarity !== "LEGENDARY") return false;

		const characterId = character.id != null ? String(character.id) : "";
		const name = String(character.name || "").trim();
		if (!characterId && !name) return false;

		const entry = {
			characterId,
			name: name || characterId,
			series: character.series ? String(character.series).trim() : "",
			imageUrl: character.imageUrl ? String(character.imageUrl) : null,
			userName: String(userName || "").trim() || "Alguém",
			acquisitionType: normalizeAcquisitionType(acquisitionType),
			ts: Date.now()
		};

		const dateKey = dateKeyOf();
		return telemetry.withSpan(
			"waifu marry.digest.register",
			{ attributes: { "ravena.waifu.acquisition_type": entry.acquisitionType || "roll" } },
			async () =>
				this.withStoreWrite(async () => {
					const store = await this.readStore();
					const today = Array.isArray(store[dateKey]) ? store[dateKey] : [];

					// Dedupe: mesmo personagem + mesmo jogador no mesmo dia atualiza o registro
					const dupIdx = today.findIndex(
						(e) =>
							(e.characterId || e.name) === (entry.characterId || entry.name) &&
							e.userName === entry.userName
					);
					if (dupIdx >= 0) {
						today[dupIdx] = { ...today[dupIdx], ...entry, ts: Date.now() };
					} else {
						today.push(entry);
					}

					// Limite diário e poda de dias antigos
					const trimmed = today.slice(-MAX_ENTRIES_PER_DAY);
					const cutoff = new Date();
					cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);
					const store2 = {};
					for (const [key, value] of Object.entries(store)) {
						if (!Array.isArray(value) || value.length === 0) continue;
						const [y, m, d] = String(key)
							.split("-")
							.map((n) => parseInt(n, 10));
						const keyDate = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
						if (keyDate >= cutoff) store2[key] = value;
					}
					store2[dateKey] = trimmed;

					await this.writeStore(store2);
					telemetry.setAttrs({ "ravena.waifu.digest.day_total": trimmed.length });
					this.logger.info(
						`[registerMarriage] Casamento lendário acumulado (${dateKey}): ${entry.userName} → ${entry.name}`
					);
					return true;
				})
		);
	}

	/** Claves de dia com pendências, da mais antiga para a mais nova. */
	async getPendingKeys() {
		const store = await this.readStore();
		return Object.keys(store)
			.filter((k) => Array.isArray(store[k]) && store[k].length > 0)
			.sort();
	}

	/** Remove e retorna as entradas de um dia. */
	async takeDay(dateKey) {
		return this.withStoreWrite(async () => {
			const store = await this.readStore();
			const entries = Array.isArray(store[dateKey]) ? store[dateKey] : [];
			if (entries.length > 0) {
				delete store[dateKey];
				await this.writeStore(store);
			}
			return entries;
		});
	}

	// ─── Montagem do resumo ───────────────────────────────────────────────────

	/**
	 * Resolve o ranking (rank do waifuletes, menor = melhor) dos personagens via API.
	 * Falhas individuais viram null (ordenam no fim).
	 * Sobrescrevível em testes.
	 */
	async resolveRanks(entries) {
		const ranks = new Map();
		const uniqueIds = [...new Set(entries.map((e) => e.characterId).filter(Boolean))];
		if (uniqueIds.length === 0) return ranks;

		const baseUrl = (process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030").replace(
			/\/+$/,
			""
		);
		const headers = process.env.WAIFULETES_API_KEY
			? { Authorization: `Bearer ${process.env.WAIFULETES_API_KEY}` }
			: {};

		await Promise.all(
			uniqueIds.map(async (id) => {
				try {
					const { data } = await axios.get(`${baseUrl}/characters/${encodeURIComponent(id)}`, {
						headers,
						timeout: 5000
					});
					const rank = data?.data?.rank;
					if (Number.isFinite(rank) && rank > 0) ranks.set(id, rank);
				} catch {
					// sem rank: ordena no fim
				}
			})
		);
		return ranks;
	}

	/** Ordena as entradas pelo ranking do personagem (menor rank primeiro, sem rank no fim). */
	sortByRank(entries, ranks) {
		return [...entries].sort((a, b) => {
			const ra = ranks.has(a.characterId) ? ranks.get(a.characterId) : null;
			const rb = ranks.has(b.characterId) ? ranks.get(b.characterId) : null;
			if (ra != null && rb != null && ra !== rb) return ra - rb;
			if (ra != null && rb == null) return -1;
			if (ra == null && rb != null) return 1;
			return String(a.name || "").localeCompare(String(b.name || ""), "pt-BR");
		});
	}

	/** Monta a legenda do resumo consolidado. */
	buildCaption(entries, dateKey = dateKeyOf()) {
		const count = entries.length;
		const todayKey = dateKeyOf();
		const whenStr =
			dateKey === todayKey
				? count === 1
					? "Hoje *1* lendário foi *UNIDO PELO DESTINO!*"
					: `Hoje *${count}* lendários foram *UNIDOS PELO DESTINO!*`
				: count === 1
					? `*1* lendário foi *UNIDO PELO DESTINO!* em ${dayLabel(dateKey)}`
					: `*${count}* lendários foram *UNIDOS PELO DESTINO!* em ${dayLabel(dateKey)}`;

		let caption = `👑 ✨ *CASAMENTOS LENDÁRIOS!* ✨ 👑\n\n`;
		caption += `🌌 ${whenStr}, selando o sagrado matrimônio com as lendas:\n\n`;

		entries.forEach((e, idx) => {
			const emoji = RANKING_EMOJIS[idx % RANKING_EMOJIS.length];
			const seriesPart = e.series ? ` _(${e.series})_` : "";
			const investMark = e.acquisitionType === "cotas" ? " 💸" : "";
			caption += `${emoji} *${e.userName}*: ${e.name}${seriesPart}${investMark}\n`;
		});

		return caption.trimEnd();
	}

	// ─── Slideshow (vídeo sem som via ffmpeg) ─────────────────────────────────

	/** Baixa a imagem de um personagem como Buffer JPEG (foto de casamento tem prioridade). */
	async fetchEntryImage(entry) {
		try {
			if (entry.characterId) {
				const saved = await getMarriagePhoto(entry.characterId);
				if (saved && saved.exists) {
					if (saved.buffer && saved.buffer.length > 0) return saved.buffer;
					if (saved.photoPath && fsSync.existsSync(saved.photoPath)) {
						return await fs.readFile(saved.photoPath);
					}
				}
			}
		} catch (err) {
			this.logger.debug(`[fetchEntryImage] Foto de casamento falhou: ${err.message}`);
		}
		if (!entry.imageUrl) return null;
		try {
			const res = await axios.get(entry.imageUrl, {
				responseType: "arraybuffer",
				timeout: 8000,
				maxContentLength: 15 * 1024 * 1024
			});
			return Buffer.from(res.data);
		} catch (err) {
			this.logger.debug(`[fetchEntryImage] Falha ao baixar ${entry.imageUrl}: ${err.message}`);
			return null;
		}
	}

	/** Executa um comando fluent-ffmpeg como Promise. */
	runFfmpeg(buildCmd) {
		return new Promise((resolve, reject) => {
			const cmd = buildCmd(ffmpeg());
			cmd.on("end", () => resolve()).on("error", (err) => reject(err));
		});
	}

	/**
	 * Gera o slideshow (mp4 sem som) com as imagens das personagens:
	 * 1 imagem a cada 0,75s com fade in/out simples.
	 * @returns {Promise<Buffer|null>}
	 */
	async generateSlideshow(entries) {
		const usable = entries.slice(0, SLIDE_MAX_IMAGES);
		if (usable.length === 0) return null;

		const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "legend-digest-"));
		const segmentPaths = [];
		try {
			const images = await Promise.all(usable.map((e) => this.fetchEntryImage(e)));

			const fadeOutStart = Math.max(0, SLIDE_DURATION_S - SLIDE_FADE_S).toFixed(2);
			const vf = [
				`scale=${SLIDE_WIDTH}:${SLIDE_HEIGHT}:force_original_aspect_ratio=decrease`,
				`pad=${SLIDE_WIDTH}:${SLIDE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
				"setsar=1",
				`fps=${SLIDE_FPS}`,
				`fade=t=in:st=0:d=${SLIDE_FADE_S}`,
				`fade=t=out:st=${fadeOutStart}:d=${SLIDE_FADE_S}`,
				"format=yuv420p"
			].join(",");

			let added = 0;
			for (let i = 0; i < usable.length; i++) {
				if (!images[i]) continue;
				const segPath = path.join(workDir, `seg_${String(i).padStart(2, "0")}.mp4`);
				const imgPath = path.join(workDir, `img_${String(i).padStart(2, "0")}.img`);
				try {
					await fs.writeFile(imgPath, images[i]);
					await this.runFfmpeg((ff) => {
						const c = ff.input(imgPath);
						c.inputOptions(["-loop", "1", "-t", String(SLIDE_DURATION_S)]);
						c.outputOptions([
							"-threads",
							"2",
							"-vf",
							vf,
							"-c:v",
							"libx264",
							"-preset",
							"veryfast",
							"-crf",
							"28",
							"-pix_fmt",
							"yuv420p",
							"-an",
							"-movflags",
							"+faststart"
						]);
						return c.save(segPath);
					});
					segmentPaths.push(segPath);
					added++;
				} catch (errImg) {
					this.logger.warn(
						`[generateSlideshow] Pulando imagem inválida (${usable[i]?.name || i}): ${errImg.message}`
					);
				}
			}

			if (added === 0) return null;
			if (added === 1) {
				return await fs.readFile(segmentPaths[0]);
			}

			const listPath = path.join(workDir, "concat.txt");
			const listContent = segmentPaths.map((p) => `file '${p}'`).join("\n");
			await fs.writeFile(listPath, listContent, "utf8");

			const outPath = path.join(workDir, "digest.mp4");
			await this.runFfmpeg((ff) => {
				const c = ff.input(listPath);
				c.inputOptions(["-f", "concat", "-safe", "0"]);
				c.outputOptions(["-c", "copy", "-movflags", "+faststart"]);
				return c.save(outPath);
			});

			return await fs.readFile(outPath);
		} finally {
			fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	// ─── Envio do resumo ──────────────────────────────────────────────────────

	/** Seleciona o bot WhatsApp (principal/vip) e os canais de avisos, como no resumo semanal. */
	resolveTargets() {
		const bots = Array.from(this.registeredBots);
		if (bots.length === 0) return { targetBot: null, targets: [] };

		const targetBot =
			bots.find(
				(b) =>
					!b.useTelegram &&
					!b.useDiscord &&
					(isMainBot(b) || b.vip) &&
					(b.isConnected || b.testMode)
			) || bots.find((b) => !b.useTelegram && !b.useDiscord && (b.isConnected || b.testMode));

		if (!targetBot) return { targetBot: null, targets: [] };

		const targets = [];
		if (process.env.GRUPO_ANUNCIOS && process.env.GRUPO_ANUNCIOS.trim()) {
			targets.push(process.env.GRUPO_ANUNCIOS.trim());
		} else if (targetBot.grupoAnuncios) {
			targets.push(targetBot.grupoAnuncios);
		}
		if (process.env.GRUPO_AVISOS && process.env.GRUPO_AVISOS.trim()) {
			targets.push(process.env.GRUPO_AVISOS.trim());
		} else if (targetBot.grupoAvisos) {
			targets.push(targetBot.grupoAvisos);
		}

		const valid = [...new Set(targets.filter(Boolean))].filter(
			(chatId) => !String(chatId).endsWith("@newsletter") && !String(chatId).includes("newsletter")
		);
		return { targetBot, targets: valid };
	}

	/**
	 * Envia o resumo consolidado de um dia (e limpa o balde).
	 * @param {string} [dateKey] - YYYY-MM-DD; padrão: hoje
	 * @param {{ generateMedia?: boolean }} [opts] - generateMedia=false envia só o texto
	 * @returns {Promise<boolean>}
	 */
	async sendDigest(dateKey = null, opts = {}) {
		const key = dateKey || dateKeyOf();
		const entries = await this.takeDay(key);
		if (entries.length === 0) {
			this.logger.info(`[sendDigest] Nenhum casamento lendário acumulado para ${key}.`);
			return false;
		}

		return telemetry.withSpan(
			"waifu marry.digest",
			{ root: true, attributes: { "ravena.waifu.digest_count": entries.length } },
			async (span) => {
				try {
					const { targetBot, targets } = this.resolveTargets();
					if (!targetBot || targets.length === 0) {
						this.logger.warn(
							`[sendDigest] Sem bot WhatsApp/destino configurado; resumo de ${key} mantido no balde para nova tentativa.`
						);
						// Devolve as entradas para não perder o resumo
						await this.withStoreWrite(async () => {
							const store = await this.readStore();
							const existing = Array.isArray(store[key]) ? store[key] : [];
							store[key] = [...existing, ...entries].slice(-MAX_ENTRIES_PER_DAY);
							await this.writeStore(store);
						});
						telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "no_channel" });
						return false;
					}

					let ranks;
					try {
						ranks = await this.resolveRanks(entries);
					} catch (errRank) {
						ranks = new Map();
						this.logger.debug(`[sendDigest] Falha ao resolver ranks: ${errRank.message}`);
					}
					const sorted = this.sortByRank(entries, ranks);
					const caption = this.buildCaption(sorted, key);

					let mediaBuffer = null;
					if (opts.generateMedia !== false) {
						try {
							mediaBuffer = await this.generateSlideshow(sorted);
						} catch (errSlide) {
							this.logger.error(
								`[sendDigest] Falha ao gerar slideshow; enviando só o texto: ${errSlide.message}`
							);
							telemetry.recordError(span, errSlide);
						}
					}

					let sentCount = 0;
					for (const targetChat of targets) {
						try {
							const retMsg = mediaBuffer
								? new ReturnMessage({
										chatId: targetChat,
										content: {
											mimetype: "video/mp4",
											data: mediaBuffer.toString("base64"),
											filename: `lendarios_${key}.mp4`,
											isMessageMedia: true
										},
										options: {
											caption,
											sendVideoAsGif: true
										}
									})
								: new ReturnMessage({
										chatId: targetChat,
										content: caption
									});

							if (typeof targetBot.sendReturnMessages === "function") {
								await targetBot.sendReturnMessages(retMsg);
							} else if (typeof targetBot.sendMessage === "function") {
								await targetBot.sendMessage(targetChat, mediaBuffer ? retMsg : caption);
							} else {
								throw new Error("Bot sem sendReturnMessages/sendMessage");
							}
							sentCount++;
						} catch (errSend) {
							this.logger.error(`[sendDigest] Erro ao enviar resumo para ${targetChat}:`, errSend);
						}
					}

					if (sentCount === 0) {
						// Nenhum canal aceitou: devolve as entradas para tentar de novo no próximo tick
						await this.withStoreWrite(async () => {
							const store = await this.readStore();
							const existing = Array.isArray(store[key]) ? store[key] : [];
							store[key] = [...existing, ...entries].slice(-MAX_ENTRIES_PER_DAY);
							await this.writeStore(store);
						});
						telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "send_failed" });
						return false;
					}

					telemetry.setAttrs({ "ravena.waifu.digest.sent": sentCount, "app.outcome": "ok" });
					this.logger.info(
						`[sendDigest] Resumo de ${key} enviado para ${sentCount} canal(is) com ${entries.length} casamento(s).`
					);
					return true;
				} catch (err) {
					this.logger.error("[sendDigest] Erro ao enviar resumo consolidado:", err);
					telemetry.recordError(span, err);
					return false;
				}
			}
		);
	}

	// ─── Agendador ────────────────────────────────────────────────────────────

	/**
	 * Envia pendências de dias anteriores (recuperação após restart fora do horário)
	 * e dispara o resumo do dia no horário alvo.
	 */
	async flushPending() {
		const todayKey = dateKeyOf();
		const pending = await this.getPendingKeys();
		for (const key of pending) {
			if (key >= todayKey) continue; // hoje é tratado pelo agendário
			this.logger.info(`[flushPending] Enviando resumo atrasado de ${key}...`);
			await this.sendDigest(key).catch((err) => {
				this.logger.error(`[flushPending] Erro no resumo atrasado de ${key}:`, err);
			});
		}
	}

	checkSchedule() {
		const timeFormatter = new Intl.DateTimeFormat("pt-BR", {
			timeZone: this.timeZone,
			hour: "2-digit",
			minute: "2-digit",
			hour12: false
		});
		const timeStr = timeFormatter.format(new Date());
		const [hourStr, minStr] = timeStr.split(":");
		const hour = parseInt(hourStr, 10);
		const minute = parseInt(minStr, 10);

		if (hour === this.targetHour && minute === this.targetMinute) {
			const key = `${dateKeyOf()}-${hour}:${minute}`;
			if (this.lastSentKey !== key) {
				this.lastSentKey = key;
				this.logger.info(
					`[checkSchedule] Horário alvo atingido (${timeStr}). Enviando resumo consolidado...`
				);
				(async () => {
					await this.flushPending();
					const sent = await this.sendDigest();
					if (!sent) {
						const remaining = await this.getPendingKeys();
						if (remaining.includes(dateKeyOf())) {
							this.lastSentKey = null;
						}
					}
				})().catch((err) => {
					this.lastSentKey = null;
					this.logger.error("[checkSchedule] Erro no envio automático do resumo:", err);
				});
			}
		}
	}

	start() {
		if (this.isRunning) return;
		if (process.env.DISABLE_ACTIVITY === "true") {
			this.logger.info(
				"[LegendaryMarriageDigestService] DISABLE_ACTIVITY=true. Agendador não iniciado."
			);
			return;
		}

		this.isRunning = true;
		this.logger.info(
			`[LegendaryMarriageDigestService] Iniciado. Resumo diário às ${String(this.targetHour).padStart(2, "0")}:${String(this.targetMinute).padStart(2, "0")} (${this.timeZone}).`
		);

		// Recupera resumos de dias anteriores não enviados (restart fora do horário)
		this.flushPending().catch((err) => {
			this.logger.error("[start] Erro ao recuperar pendências:", err);
		});

		this.timer = setInterval(() => {
			try {
				this.checkSchedule();
			} catch (e) {
				this.logger.error("[checkSchedule] Erro na verificação do agendador:", e);
			}
		}, 30 * 1000);
	}

	stop() {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.isRunning = false;
	}
}

module.exports = LegendaryMarriageDigestService;
module.exports.RANKING_EMOJIS = RANKING_EMOJIS;
