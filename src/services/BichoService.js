/**
 * BichoService.js
 *
 * Gerencia persistência (bicho.db), agendamento do sorteio diário (19:00 BRT),
 * corte de apostas (18:45 BRT), liquidação automática e anúncio do resultado no GRUPO_ANUNCIOS.
 */
"use strict";

const Database = require("../utils/Database");
const Logger = require("../utils/Logger");
const BankService = require("./BankService");
const telemetry = require("../telemetry");
const { BICHO_MULTIPLIERS, BICHO_LIMITS } = require("./economyConstants");
const { parseBetArgs, generateDrawNumbers, evaluateBet } = require("./bichoRules");
const { getWhatsAppBroadcastBot } = require("../utils/BroadcastHelper");

const logger = new Logger("bicho-service");
const dbName = "bicho";

// Hora/minuto salvos como texto: 0 vale, vazio ou inválido volta ao padrão
const clockValue = (raw, fallback) => {
	const n = Number(raw);
	return raw === undefined || raw === null || raw === "" || !Number.isInteger(n) ? fallback : n;
};

class BichoService {
	constructor() {
		this.database = Database.getInstance();
		this.bankService = BankService;
		this.cronTasks = [];
		this.cronGeneration = 0;
		this.betLocks = new Map();
		this._initDatabase();
		this._setupCron();
	}

	static getInstance() {
		if (!BichoService.instance) {
			BichoService.instance = new BichoService();
		}
		return BichoService.instance;
	}

	_initDatabase() {
		this.database.getSQLiteDb(
			dbName,
			`
			CREATE TABLE IF NOT EXISTS bicho_config (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER,
				updated_by TEXT
			);

			CREATE TABLE IF NOT EXISTS bicho_draws (
				draw_date TEXT PRIMARY KEY,
				prizes_json TEXT NOT NULL,
				status TEXT DEFAULT 'COMPLETED',
				total_bets INTEGER DEFAULT 0,
				total_amount REAL DEFAULT 0,
				total_payout REAL DEFAULT 0,
				winners_count INTEGER DEFAULT 0,
				created_at INTEGER NOT NULL,
				executed_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS bicho_bets (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				draw_date TEXT NOT NULL,
				user_id TEXT NOT NULL,
				user_name TEXT,
				group_id TEXT,
				modality TEXT NOT NULL,
				scope TEXT NOT NULL,
				pick TEXT NOT NULL,
				amount REAL NOT NULL,
				potential_payout REAL,
				capped INTEGER DEFAULT 0,
				status TEXT DEFAULT 'OPEN',
				payout REAL DEFAULT 0,
				hits INTEGER DEFAULT 0,
				created_at INTEGER NOT NULL,
				settled_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_bicho_bets_user ON bicho_bets(user_id);
			CREATE INDEX IF NOT EXISTS idx_bicho_bets_date_status ON bicho_bets(draw_date, status);

			CREATE TABLE IF NOT EXISTS bicho_subscriptions (
				group_id TEXT PRIMARY KEY,
				preferred_bot_id TEXT,
				enabled INTEGER DEFAULT 1,
				updated_at INTEGER NOT NULL
			);
			`
		);

		// Inicializa configurações padrão se ainda não existirem
		this._seedDefaultConfig();
	}

	_seedDefaultConfig() {
		const defaults = {
			active: "true",
			min_bet: String(BICHO_LIMITS.minBet),
			max_bet: String(BICHO_LIMITS.maxBet),
			max_payout_multiplier: String(BICHO_LIMITS.maxPayoutMultiplier),
			max_bets_per_draw: String(BICHO_LIMITS.maxBetsPerDraw),
			draw_hour: String(BICHO_LIMITS.drawHour),
			draw_minute: String(BICHO_LIMITS.drawMinute),
			cutoff_hour: String(BICHO_LIMITS.cutoffHour),
			cutoff_minute: String(BICHO_LIMITS.cutoffMinute),
			mult_grupo: String(BICHO_MULTIPLIERS.grupo),
			mult_dezena: String(BICHO_MULTIPLIERS.dezena),
			mult_centena: String(BICHO_MULTIPLIERS.centena),
			mult_milhar: String(BICHO_MULTIPLIERS.milhar),
			mult_cercado_divisor: String(BICHO_MULTIPLIERS.cercadoDivisor)
		};

		const now = Date.now();
		for (const [k, v] of Object.entries(defaults)) {
			this.database
				.getSQLiteDb(dbName)
				.run(
					`INSERT OR IGNORE INTO bicho_config (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'system')`,
					[k, v, now]
				);
		}
	}

	/**
	 * Retorna a configuração consolidada como objeto tipado
	 */
	async getConfig() {
		const rows = await this.database.dbAll(dbName, "SELECT key, value FROM bicho_config");
		const map = {};
		for (const r of rows) {
			map[r.key] = r.value;
		}

		return {
			active: map.active !== "false",
			minBet: Number(map.min_bet) || BICHO_LIMITS.minBet,
			maxBet: Number(map.max_bet) || BICHO_LIMITS.maxBet,
			maxPayoutMultiplier: Number(map.max_payout_multiplier) || BICHO_LIMITS.maxPayoutMultiplier,
			maxBetsPerDraw: Number(map.max_bets_per_draw) || BICHO_LIMITS.maxBetsPerDraw,
			drawHour: clockValue(map.draw_hour, BICHO_LIMITS.drawHour),
			drawMinute: clockValue(map.draw_minute, BICHO_LIMITS.drawMinute),
			cutoffHour: clockValue(map.cutoff_hour, BICHO_LIMITS.cutoffHour),
			cutoffMinute: clockValue(map.cutoff_minute, BICHO_LIMITS.cutoffMinute),
			multipliers: {
				grupo: Number(map.mult_grupo) || BICHO_MULTIPLIERS.grupo,
				dezena: Number(map.mult_dezena) || BICHO_MULTIPLIERS.dezena,
				centena: Number(map.mult_centena) || BICHO_MULTIPLIERS.centena,
				milhar: Number(map.mult_milhar) || BICHO_MULTIPLIERS.milhar,
				cercadoDivisor: Number(map.mult_cercado_divisor) || BICHO_MULTIPLIERS.cercadoDivisor
			}
		};
	}

	/**
	 * Atualiza configurações a partir do /admin
	 */
	async updateConfig(patch = {}, updatedBy = "admin") {
		const current = await this.getConfig();
		const pick = (value, fallback) =>
			value === undefined || value === null || value === "" ? fallback : Number(value);
		const mults = patch.multipliers || {};
		const next = {
			active: patch.active === undefined ? current.active : patch.active === true,
			minBet: pick(patch.minBet, current.minBet),
			maxBet: pick(patch.maxBet, current.maxBet),
			maxPayoutMultiplier: pick(patch.maxPayoutMultiplier, current.maxPayoutMultiplier),
			maxBetsPerDraw: pick(patch.maxBetsPerDraw, current.maxBetsPerDraw),
			drawHour: pick(patch.drawHour, current.drawHour),
			drawMinute: pick(patch.drawMinute, current.drawMinute),
			cutoffHour: pick(patch.cutoffHour, current.cutoffHour),
			cutoffMinute: pick(patch.cutoffMinute, current.cutoffMinute),
			multipliers: {
				grupo: pick(mults.grupo, current.multipliers.grupo),
				dezena: pick(mults.dezena, current.multipliers.dezena),
				centena: pick(mults.centena, current.multipliers.centena),
				milhar: pick(mults.milhar, current.multipliers.milhar),
				cercadoDivisor: pick(mults.cercadoDivisor, current.multipliers.cercadoDivisor)
			}
		};

		// Validações
		const positives = [
			next.minBet,
			next.maxBet,
			next.maxPayoutMultiplier,
			...Object.values(next.multipliers)
		];
		if (!positives.every((v) => Number.isFinite(v) && v > 0)) {
			throw new Error("Apostas, teto e cotações devem ser números maiores que zero.");
		}
		if (next.maxBet < next.minBet) {
			throw new Error("A aposta mínima deve ser positiva e menor ou igual à aposta máxima.");
		}
		if (!Number.isInteger(next.maxBetsPerDraw) || next.maxBetsPerDraw < 1) {
			throw new Error("O limite de apostas por extração deve ser um inteiro maior que zero.");
		}
		const isClock = (h, m) =>
			Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59;
		if (!isClock(next.drawHour, next.drawMinute)) {
			throw new Error("Horário do sorteio inválido.");
		}
		if (!isClock(next.cutoffHour, next.cutoffMinute)) {
			throw new Error("Horário de corte das apostas inválido.");
		}
		if (next.cutoffHour * 60 + next.cutoffMinute >= next.drawHour * 60 + next.drawMinute) {
			throw new Error("O corte das apostas precisa ser antes do horário do sorteio, no mesmo dia.");
		}

		const entries = [
			["active", String(next.active)],
			["min_bet", String(next.minBet)],
			["max_bet", String(next.maxBet)],
			["max_payout_multiplier", String(next.maxPayoutMultiplier)],
			["max_bets_per_draw", String(next.maxBetsPerDraw)],
			["draw_hour", String(next.drawHour)],
			["draw_minute", String(next.drawMinute)],
			["cutoff_hour", String(next.cutoffHour)],
			["cutoff_minute", String(next.cutoffMinute)],
			["mult_grupo", String(next.multipliers.grupo)],
			["mult_dezena", String(next.multipliers.dezena)],
			["mult_centena", String(next.multipliers.centena)],
			["mult_milhar", String(next.multipliers.milhar)],
			["mult_cercado_divisor", String(next.multipliers.cercadoDivisor)]
		];

		const now = Date.now();
		for (const [k, v] of entries) {
			await this.database.dbRun(
				dbName,
				`INSERT INTO bicho_config (key, value, updated_at, updated_by)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
				[k, v, now, updatedBy]
			);
		}

		// Reconfigura o cron se o horário do sorteio mudou
		this._setupCron();

		return await this.getConfig();
	}

	/**
	 * Retorna a data (YYYY-MM-DD) do fuso de Brasília para um Date
	 */
	getBrtDateParts(date = new Date()) {
		const formatter = new Intl.DateTimeFormat("en-CA", {
			timeZone: "America/Sao_Paulo",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false
		});

		const parts = formatter.formatToParts(date);
		const get = (type) => parts.find((p) => p.type === type)?.value;
		const y = get("year");
		const m = get("month");
		const d = get("day");
		const hour = Number(get("hour"));
		const minute = Number(get("minute"));

		return {
			dateStr: `${y}-${m}-${d}`,
			hour,
			minute
		};
	}

	/**
	 * Calcula para qual extração (draw_date) a aposta atual deve ser direcionada
	 * Se já passou do horário de corte de hoje, vai para o dia seguinte
	 */
	calculateTargetDrawDate(config, now = new Date()) {
		const { dateStr, hour, minute } = this.getBrtDateParts(now);
		const currentMinutes = hour * 60 + minute;
		const cutoffMinutes = config.cutoffHour * 60 + config.cutoffMinute;

		if (currentMinutes < cutoffMinutes) {
			return { drawDate: dateStr, isToday: true };
		}

		// Amanhã em BRT
		const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
		const tomorrowParts = this.getBrtDateParts(tomorrow);
		return { drawDate: tomorrowParts.dateStr, isToday: false };
	}

	/**
	 * Registra uma nova aposta do usuário
	 */
	async placeBet({ userId, userName, groupId, rawArgs }) {
		return await telemetry.withSpan(
			"bicho bet.place",
			{
				attributes: {
					"ravena.user.id": telemetry.userIdAttr(userId),
					"ravena.chat.id": telemetry.chatIdAttr(groupId)
				}
			},
			async (span) => {
				const reject = (reason, error) => {
					const attrs = { "app.outcome": "rejected", "app.reject.reason": reason };
					telemetry.setAttrs(attrs, span);
					telemetry.setAttrs(attrs, telemetry.currentCommandSpan());
					return { success: false, error };
				};

				const config = await this.getConfig();

				if (!config.active) {
					return reject(
						"bicho_disabled",
						"O Jogo do Bicho está temporariamente desativado pela moderação."
					);
				}

				const parsed = parseBetArgs(rawArgs);
				if (parsed.error) {
					return reject("invalid_args", parsed.error);
				}

				const { modality, pick, amount, scope } = parsed;

				if (amount < config.minBet) {
					return reject(
						"bet_below_min",
						`A aposta mínima é de ${config.minBet.toLocaleString("pt-BR")} ᚱ. Você apostou ${amount.toLocaleString("pt-BR")} ᚱ.`
					);
				}

				if (amount > config.maxBet) {
					return reject(
						"bet_above_max",
						`A aposta máxima permitida por bilhete é de ${config.maxBet.toLocaleString("pt-BR")} ᚱ.`
					);
				}

				const cleanUser = String(userId).replace(/\D/g, "") || String(userId);

				// Uma aposta por vez por usuário: o limite por extração não pode ser furado com mensagens simultâneas
				return await this._withBetLock(cleanUser, async () => {
					const { drawDate, isToday } = this.calculateTargetDrawDate(config);

					const closed = await this.database.dbGet(
						dbName,
						"SELECT 1 AS closed FROM bicho_draws WHERE draw_date = ?",
						[drawDate]
					);
					if (closed) {
						return reject(
							"draw_closed",
							`A extração de ${drawDate} já foi sorteada. Aposte de novo para a próxima.`
						);
					}

					// Verifica limite de apostas por usuário nesta extração
					const userBetsCountRow = await this.database.dbGet(
						dbName,
						"SELECT COUNT(*) as count FROM bicho_bets WHERE user_id = ? AND draw_date = ?",
						[cleanUser, drawDate]
					);
					const userBetsCount = userBetsCountRow?.count || 0;
					if (userBetsCount >= config.maxBetsPerDraw) {
						return reject(
							"max_bets_exceeded",
							`Você já atingiu o limite de ${config.maxBetsPerDraw} apostas para a extração de ${drawDate}.`
						);
					}

					// Calcula teto e prêmio potencial máximo
					const maxPayout = config.maxBet * config.maxPayoutMultiplier;
					const mult = config.multipliers[modality] || 0;
					const unitMultiplier =
						scope === "cercado" ? mult / config.multipliers.cercadoDivisor : mult;
					const potentialRaw = amount * unitMultiplier * (scope === "cercado" ? 5 : 1);
					const capped = potentialRaw > maxPayout;
					const potentialPayout = capped ? maxPayout : Math.round(potentialRaw);

					// Debita as Runas atomicamente via CAS
					try {
						await this.bankService.debitRunas(cleanUser, amount, {
							type: "BICHO_BET",
							source: "bicho",
							details: { modality, pick, scope, drawDate, amount }
						});
					} catch (err) {
						return reject("insufficient_balance", err.message);
					}

					const refund = async (reason, extra = {}) => {
						await this.bankService.creditRunas(cleanUser, amount, {
							recordTransaction: true,
							source: "bicho_refund",
							details: { reason, drawDate, ...extra }
						});
					};

					// Grava a aposta só se a extração ainda não começou (a reserva do sorteio é um INSERT em bicho_draws)
					const now = Date.now();
					let betId = null;
					try {
						const insertRes = await this.database.dbRun(
							dbName,
							`INSERT INTO bicho_bets (draw_date, user_id, user_name, group_id, modality, scope, pick, amount, potential_payout, capped, status, created_at)
							 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?
							 WHERE NOT EXISTS (SELECT 1 FROM bicho_draws WHERE draw_date = ?)`,
							[
								drawDate,
								cleanUser,
								userName || "Apostador",
								groupId || "",
								modality,
								scope,
								pick,
								amount,
								potentialPayout,
								capped ? 1 : 0,
								now,
								drawDate
							]
						);
						if (!insertRes || insertRes.changes !== 1) {
							await refund("draw_closed");
							return reject(
								"draw_closed",
								`A extração de ${drawDate} acabou de ser sorteada. O valor foi estornado.`
							);
						}
						betId = insertRes.lastID;
					} catch (dbErr) {
						// Estorno de segurança se a inserção falhar
						logger.error("Erro ao inserir aposta no bicho.db, estornando:", dbErr);
						await refund("db_insert_error", { error: dbErr.message });
						telemetry.recordError(span, dbErr);
						return {
							success: false,
							error: "Ocorreu um erro interno ao registrar sua aposta. O valor foi estornado."
						};
					}

					telemetry.setAttrs(
						{
							"ravena.bicho.bet_id": betId,
							"ravena.bicho.modality": modality,
							"ravena.bicho.scope": scope,
							"ravena.bicho.amount": amount,
							"ravena.bicho.draw_date": drawDate
						},
						span
					);

					return {
						success: true,
						betId,
						drawDate,
						isToday,
						modality,
						scope,
						pick,
						amount,
						potentialPayout,
						capped,
						cutoffHour: config.cutoffHour,
						cutoffMinute: config.cutoffMinute
					};
				});
			}
		);
	}

	/**
	 * Enfileira fn atrás da aposta anterior do mesmo usuário (neste processo)
	 */
	async _withBetLock(key, fn) {
		const previous = this.betLocks.get(key) || Promise.resolve();
		const run = previous.then(fn);
		const tail = run.catch(() => {});
		this.betLocks.set(key, tail);
		try {
			return await run;
		} finally {
			if (this.betLocks.get(key) === tail) this.betLocks.delete(key);
		}
	}
	/**
	 * Executa a extração (sorteio) para uma determinada data.
	 * Idempotente: a linha de bicho_draws reserva a data e guarda os prêmios, e cada aposta
	 * só é liquidada (e paga) por quem a tira de OPEN. Duas execuções simultâneas, ou uma
	 * retomada depois de queda, nunca pagam o mesmo bilhete duas vezes.
	 */
	async runDraw(targetDateStr = null) {
		return await telemetry.withSpan("bicho draw.run", {}, async (span) => {
			const config = await this.getConfig();
			const dateStr = targetDateStr || this.getBrtDateParts(new Date()).dateStr;
			const startedAt = Date.now();

			await this.database.dbRun(
				dbName,
				`INSERT OR IGNORE INTO bicho_draws (draw_date, prizes_json, status, created_at, executed_at)
				 VALUES (?, ?, 'RUNNING', ?, ?)`,
				[dateStr, JSON.stringify(generateDrawNumbers()), startedAt, startedAt]
			);
			const draw = await this.database.dbGet(
				dbName,
				"SELECT * FROM bicho_draws WHERE draw_date = ?",
				[dateStr]
			);
			if (!draw) {
				throw new Error(`Não foi possível reservar a extração de ${dateStr}.`);
			}
			const prizes = JSON.parse(draw.prizes_json);

			if (draw.status === "COMPLETED") {
				return {
					alreadyRun: true,
					drawDate: draw.draw_date,
					prizes,
					totalBets: draw.total_bets,
					totalAmount: draw.total_amount,
					totalPayout: draw.total_payout,
					winnersCount: draw.winners_count
				};
			}

			const maxPayout = config.maxBet * config.maxPayoutMultiplier;
			const bets = await this.database.dbAll(
				dbName,
				"SELECT * FROM bicho_bets WHERE draw_date = ? AND status = 'OPEN'",
				[dateStr]
			);

			for (const b of bets) {
				const evalResult = evaluateBet(
					{
						modality: b.modality,
						pick: b.pick,
						amount: b.amount,
						scope: b.scope
					},
					prizes,
					{ multipliers: config.multipliers, maxPayout }
				);

				const payout = evalResult.won ? evalResult.payout : 0;
				const hits = evalResult.hits || 0;
				const status = evalResult.won ? "WON" : "LOST";

				// Tira a aposta de OPEN antes de pagar: só quem conseguiu a troca credita o prêmio
				const claim = await this.database.dbRun(
					dbName,
					`UPDATE bicho_bets SET status = ?, payout = ?, hits = ?, settled_at = ?
					 WHERE id = ? AND status = 'OPEN'`,
					[status, payout, hits, Date.now(), b.id]
				);
				if (!claim || claim.changes !== 1 || !evalResult.won) continue;

				try {
					await this.bankService.creditRunas(b.user_id, payout, {
						recordTransaction: true,
						source: "bicho_prize",
						details: {
							betId: b.id,
							drawDate: dateStr,
							modality: b.modality,
							scope: b.scope,
							pick: b.pick,
							hits,
							payout
						}
					});
				} catch (creditErr) {
					logger.error(`Erro ao creditar prêmio do bilhete #${b.id} do bicho:`, creditErr);
					telemetry.recordError(span, creditErr);
				}
			}

			const totals = await this.database.dbGet(
				dbName,
				`SELECT COUNT(*) AS total_bets,
					COALESCE(SUM(amount), 0) AS total_amount,
					COALESCE(SUM(payout), 0) AS total_payout,
					COALESCE(SUM(CASE WHEN status = 'WON' THEN 1 ELSE 0 END), 0) AS winners_count
				 FROM bicho_bets WHERE draw_date = ? AND status != 'OPEN'`,
				[dateStr]
			);
			const totalBets = totals?.total_bets || 0;
			const totalAmount = totals?.total_amount || 0;
			const totalPayout = totals?.total_payout || 0;
			const winnersCount = totals?.winners_count || 0;

			// Só a execução que fecha a extração anuncia o resultado
			const finish = await this.database.dbRun(
				dbName,
				`UPDATE bicho_draws SET status = 'COMPLETED', total_bets = ?, total_amount = ?, total_payout = ?,
					winners_count = ?, executed_at = ?
				 WHERE draw_date = ? AND status = 'RUNNING'`,
				[totalBets, totalAmount, totalPayout, winnersCount, Date.now(), dateStr]
			);
			const finishedHere = Boolean(finish && finish.changes === 1);

			logger.info(
				`[BichoService] Extração ${dateStr} finalizada: ${totalBets} apostas, ${totalAmount} ᚱ apostados, ${winnersCount} ganhadores, ${totalPayout} ᚱ pagos.`
			);

			telemetry.setAttrs(
				{
					"ravena.bicho.draw_date": dateStr,
					"ravena.bicho.total_bets": totalBets,
					"ravena.bicho.total_amount": totalAmount,
					"ravena.bicho.total_payout": totalPayout,
					"ravena.bicho.winners_count": winnersCount
				},
				span
			);

			const drawResult = {
				alreadyRun: !finishedHere,
				drawDate: dateStr,
				prizes,
				totalBets,
				totalAmount,
				totalPayout,
				winnersCount
			};

			if (finishedHere) {
				this.broadcastDrawResult(drawResult).catch((err) => {
					logger.error("[BichoService] Erro ao enviar avisos de resultado:", err);
				});
			}

			return drawResult;
		});
	}

	/**
	 * Fecha extrações de dias anteriores que ficaram com apostas abertas ou pela metade
	 * (bot fora do ar às 19:00, queda no meio da liquidação). O cron não recupera horário perdido.
	 */
	async settlePendingDraws(now = new Date()) {
		const today = this.getBrtDateParts(now).dateStr;
		const rows = await this.database.dbAll(
			dbName,
			`SELECT draw_date FROM bicho_bets WHERE status = 'OPEN' AND draw_date < ?
			 UNION
			 SELECT draw_date FROM bicho_draws WHERE status = 'RUNNING' AND draw_date < ?
			 ORDER BY draw_date`,
			[today, today]
		);
		for (const r of rows) {
			await this.runDraw(r.draw_date);
		}
		return rows.length;
	}
	/**
	 * Envia o resultado da extração só para o GRUPO_ANUNCIOS, pelo bot de broadcast
	 * (o principal de MAIN_BOT_ID, depois um vip, depois qualquer WhatsApp conectado: a mesma regra das doações).
	 * Sem menção: no grupo de anúncios ninguém é marcado.
	 */
	async broadcastDrawResult(drawResult) {
		return await telemetry.withSpan("bicho draw.broadcast", {}, async (span) => {
			const waBot = getWhatsAppBroadcastBot(this.database.botInstances || []);
			const target = String(waBot?.grupoAnuncios || process.env.GRUPO_ANUNCIOS || "").trim();
			if (!waBot || !target || target.includes("newsletter")) {
				logger.warn(
					"[BichoService] Resultado não anunciado: sem bot WhatsApp ou GRUPO_ANUNCIOS configurado."
				);
				telemetry.setAttrs({ "ravena.bicho.broadcast.sent": 0 }, span);
				return { sent: 0 };
			}

			telemetry.setAttrs(
				{
					"ravena.bicho.broadcast.bot_id": waBot.id,
					"ravena.bicho.broadcast.chat.id": telemetry.chatIdAttr(target)
				},
				span
			);

			try {
				const winners = await this.getDrawWinners(drawResult.drawDate);
				const { text } = await this.buildDrawResultMessage(drawResult, { winners });
				await waBot.sendMessage(target, text);
				telemetry.setAttrs({ "ravena.bicho.broadcast.sent": 1 }, span);
				return { sent: 1 };
			} catch (err) {
				logger.error(
					`[BichoService] Falha ao anunciar o resultado pelo bot ${waBot.id}:`,
					err?.message || err
				);
				telemetry.recordError(span, err);
				return { sent: 0 };
			}
		});
	}

	/**
	 * "2026-11-29" -> "29/11/2026"
	 */
	formatDrawDate(dateStr) {
		const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
		return m ? `${m[3]}/${m[2]}/${m[1]}` : String(dateStr || "");
	}

	/**
	 * Ganhadores de uma extração, um por apostador, do maior prêmio para o menor
	 */
	async getDrawWinners(dateStr) {
		const rows = await this.database.dbAll(
			dbName,
			`SELECT user_id, MAX(user_name) AS user_name, MAX(group_id) AS group_id,
				SUM(payout) AS payout, MIN(id) AS first_bet
			 FROM bicho_bets WHERE draw_date = ? AND status = 'WON'
			 GROUP BY user_id ORDER BY payout DESC, first_bet ASC`,
			[dateStr]
		);
		return (rows || []).map((r) => ({
			userId: r.user_id,
			userName: r.user_name,
			groupId: r.group_id,
			payout: r.payout || 0
		}));
	}

	/**
	 * Nome do ganhador: apelido global, apelido no grupo da aposta, nome do WhatsApp
	 * ou "Jogador ••••1234" (nunca o telefone inteiro)
	 */
	async resolveWinnerName(winner) {
		const digits = String(winner.userId || "").replace(/\D/g, "");
		try {
			const globalNick = await this.database.getGlobalNick(winner.userId);
			if (globalNick) return globalNick;
		} catch (_) {}

		if (winner.groupId) {
			try {
				const group = await this.database.getGroup(winner.groupId);
				const nick = Array.isArray(group?.nicks)
					? group.nicks.find((n) => n && String(n.numero).replace(/\D/g, "") === digits)
					: null;
				if (nick?.apelido) return nick.apelido;
			} catch (_) {}
		}

		const zapName = typeof winner.userName === "string" ? winner.userName.trim() : "";
		if (zapName && zapName !== "Apostador" && zapName.replace(/\D/g, "") !== digits) {
			return zapName;
		}
		return digits.length >= 4 ? `Jogador ••••${digits.slice(-4)}` : "Jogador";
	}

	/**
	 * Monta o resultado com a lista de ganhadores.
	 * mentionGroupId: marca (com @) só quem apostou nesse mesmo grupo; os demais aparecem pelo nome.
	 * @returns {Promise<{text: string, mentions: string[]}>}
	 */
	async buildDrawResultMessage(drawResult, { winners = [], mentionGroupId = null } = {}) {
		const mentions = [];
		const lines = [];
		for (const w of winners) {
			const digits = String(w.userId || "").replace(/\D/g, "");
			let who;
			if (mentionGroupId && w.groupId === mentionGroupId && digits) {
				mentions.push(`${digits}@s.whatsapp.net`);
				who = `@${digits}`;
			} else {
				who = await this.resolveWinnerName(w);
			}
			lines.push(`• ${who} — ${Number(w.payout).toLocaleString("pt-BR")} ᚱ`);
		}
		return { text: this.formatDrawResultText(drawResult, lines), mentions };
	}

	/**
	 * Formata o texto oficial do resultado do sorteio
	 * @param {Object} drawResult
	 * @param {string[]} [winnerLines] - Linhas já formatadas dos ganhadores
	 */
	formatDrawResultText(drawResult, winnerLines = []) {
		const { drawDate, prizes, totalBets, totalAmount, totalPayout } = drawResult;
		let msg = `🎲 *RESULTADO DO JOGO DO BICHO* 🎲\n`;
		msg += `📅 Extração: *${this.formatDrawDate(drawDate)}*\n\n`;

		for (const p of prizes) {
			const pos = p.prize === 1 ? "1º (Cabeça)" : `${p.prize}º Prêmio`;
			msg += `*${pos}:* ${p.number} — Gr. ${String(p.group).padStart(2, "0")} ${p.animalEmoji} *${p.animalName}*\n`;
		}

		msg += `\n📊 *Resumo da Rodada:*\n`;
		msg += `• Bilhetes jogados: ${totalBets}\n`;
		msg += `• Total apostado: ${Number(totalAmount || 0).toLocaleString("pt-BR")} ᚱ\n`;

		if (winnerLines.length > 0) {
			msg += `\n🏆 *Ganhadores:*\n${winnerLines.join("\n")}\n`;
			msg += `💰 Total pago: ${Number(totalPayout || 0).toLocaleString("pt-BR")} ᚱ\n`;
		} else if (totalBets > 0) {
			msg += `\n😶 Ninguém acertou dessa vez. Fica pra próxima extração! 🍀\n`;
		}

		msg += `\nPara apostar na próxima extração: \`!bicho <palpite> <valor>\``;

		return msg;
	}

	/**
	 * Retorna o último sorteio executado
	 */
	async getLastDraw() {
		const row = await this.database.dbGet(
			dbName,
			"SELECT * FROM bicho_draws WHERE status = 'COMPLETED' ORDER BY draw_date DESC LIMIT 1"
		);
		if (!row) return null;
		return {
			...row,
			drawDate: row.draw_date,
			totalBets: row.total_bets,
			totalAmount: row.total_amount,
			totalPayout: row.total_payout,
			winnersCount: row.winners_count,
			prizes: JSON.parse(row.prizes_json)
		};
	}

	/**
	 * Retorna as apostas do usuário (abertas e histórico recente)
	 */
	async getUserBets(userId, limit = 10) {
		const cleanUser = String(userId).replace(/\D/g, "") || String(userId);
		return await this.database.dbAll(
			dbName,
			"SELECT * FROM bicho_bets WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
			[cleanUser, limit]
		);
	}

	/**
	 * Configura o cron de extração diária
	 */
	async _setupCron() {
		// Cada chamada invalida as anteriores: só a última agenda (evita dois sorteios no mesmo minuto)
		const generation = ++this.cronGeneration;
		const stopAll = () => {
			for (const t of this.cronTasks) {
				if (t && typeof t.stop === "function") {
					t.stop();
				}
			}
			this.cronTasks = [];
		};

		if (
			process.env.NODE_ENV === "test" ||
			process.env.DISABLE_ACTIVITY === "true" ||
			process.env.DISABLE_BICHO_TIMER === "true"
		) {
			stopAll();
			return;
		}

		try {
			const cron = require("node-cron");
			const config = await this.getConfig();
			if (generation !== this.cronGeneration) return;
			stopAll();
			const tz = "America/Sao_Paulo";
			// Agendamento diário: minute hour * * *
			const cronExpr = `${config.drawMinute} ${config.drawHour} * * *`;

			const task = cron.schedule(
				cronExpr,
				async () => {
					try {
						logger.info("[BichoService] Disparando extração diária agendada...");
						await this.runDraw();
						await this.settlePendingDraws();
					} catch (err) {
						logger.error("[BichoService] Erro na execução da extração agendada:", err);
					}
				},
				{ timezone: tz }
			);

			this.cronTasks.push(task);
			logger.info(`[BichoService] Agendador de sorteio ativo: ${cronExpr} (${tz}).`);
		} catch (err) {
			logger.error("[BichoService] Erro ao agendar cron do bicho:", err);
		}
	}
}

module.exports = BichoService;
