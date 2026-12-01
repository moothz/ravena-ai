"use strict";

const axios = require("axios");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const telemetry = require("../telemetry");

const SOURCE_TIMEOUT_MS = 4000;
const FACTS_LIMIT = 30;

const waifuBase = () =>
	(process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030").replace(/\/+$/, "");
const waifuHeaders = () => ({ Authorization: `Bearer ${process.env.WAIFULETES_API_KEY || ""}` });

function withTimeout(promise, ms = SOURCE_TIMEOUT_MS) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("timeout")), ms);
		})
	]).finally(() => clearTimeout(timer));
}

function defaultSources() {
	const database = Database.getInstance();
	const lazy = (load) => {
		let cached;
		return () => (cached ??= load());
	};
	const bank = lazy(() => require("./BankService"));
	const jardim = lazy(() => new (require("./ShadowGardenClient"))());
	return {
		bankAccount: (userId) => bank().getAccount(userId),
		fishTotals: async (userId) => {
			const row = await database.dbGet(
				"fishing",
				"SELECT COUNT(*) as c, SUM(weight) as w FROM fishing_inventory WHERE user_id = ? AND (is_rare = 0 OR is_rare IS NULL) AND (is_locked = 0 OR is_locked IS NULL)",
				[userId]
			);
			return { count: row?.c || 0, weight: row?.w || 0 };
		},
		baits: (userId) => require("../functions/FishingGame").getUserBaitsInfo(userId),
		slotsCoins: (userId) => require("../functions/SlotsGame").getUserCoins(userId),
		zinthos: async (userId) => {
			const { data } = await axios.get(`${waifuBase()}/kakera/${encodeURIComponent(userId)}`, {
				headers: waifuHeaders(),
				timeout: SOURCE_TIMEOUT_MS
			});
			return data?.data?.balance ?? data?.data?.kakera ?? 0;
		},
		waifuProfile: async (userId) => {
			try {
				const { data } = await axios.get(`${waifuBase()}/user/${encodeURIComponent(userId)}`, {
					headers: waifuHeaders(),
					timeout: SOURCE_TIMEOUT_MS
				});
				return data?.data || null;
			} catch (err) {
				if (err.response?.status === 404) return null;
				throw err;
			}
		},
		waifuCooldowns: async (userId) => {
			try {
				const { data } = await axios.get(
					`${waifuBase()}/user/${encodeURIComponent(userId)}/cooldowns`,
					{ headers: waifuHeaders(), timeout: SOURCE_TIMEOUT_MS }
				);
				return data?.data || null;
			} catch (err) {
				if (err.response?.status === 404) return null;
				throw err;
			}
		},
		farm: (userId) => jardim().getStatus(userId),
		facts: (userId) => require("./MemoryService").getInstance().factsForUser(userId)
	};
}

const RARITIES = ["COMMON", "UNCOMMON", "RARE", "EPIC", "LEGENDARY"];

/** Segundos até a próxima planta ficar pronta (null se nada está crescendo). */
function nextPlantSeconds(slots) {
	const waits = slots
		.filter((x) => x.plantId && x.stage !== "ready" && x.stage !== "withered")
		.map((x) => Number(x.remainingSecondsToHarvest))
		.filter((n) => Number.isFinite(n) && n > 0);
	return waits.length ? Math.min(...waits) : null;
}

/** Casamento por raridade: quais podem casar agora e quanto falta para as outras. */
function marryByRarity(claim, daily) {
	if (!claim?.byRarity) return null;
	return RARITIES.filter((r) => claim.byRarity[r]).map((r) => {
		const wait = claim.byRarity[r].active ? claim.byRarity[r].remainingSeconds || 0 : 0;
		const day = daily?.byRarity?.[r];
		const exhausted = day ? day.canMarry === false : false;
		return {
			rarity: r,
			readyInSeconds: wait,
			exhausted,
			remainingToday: day?.remaining ?? null
		};
	});
}

class HubOverviewService {
	constructor({ sources, timeoutMs = SOURCE_TIMEOUT_MS } = {}) {
		this.logger = new Logger("hub-overview");
		this.sources = sources || null;
		this.timeoutMs = timeoutMs;
	}

	static getInstance() {
		if (!HubOverviewService.instance) HubOverviewService.instance = new HubOverviewService();
		return HubOverviewService.instance;
	}

	src() {
		if (!this.sources) this.sources = defaultSources();
		return this.sources;
	}

	async settle(name, fn, failed) {
		try {
			return await withTimeout(Promise.resolve().then(fn), this.timeoutMs);
		} catch (err) {
			failed.push(name);
			this.logger.warn(`[hub] Fonte ${name} falhou: ${err.message}`);
			return undefined;
		}
	}

	async holdings(userId) {
		const s = this.src();
		const failed = [];
		const [fish, zinthos, farm, slotsCoins, baits] = await Promise.all([
			this.settle("pesca", () => s.fishTotals(userId), failed),
			this.settle("waifuletes", () => s.zinthos(userId), failed),
			this.settle("jardim", () => s.farm(userId), failed),
			this.settle("slots", () => s.slotsCoins(userId), failed),
			this.settle("iscas", () => s.baits(userId), failed)
		]);
		return {
			fishWeight: fish?.weight || 0,
			fishCount: fish?.count || 0,
			zinthos: zinthos || 0,
			gardenCoins: farm?.coins || 0,
			slotsCoins: slotsCoins || 0,
			baits: baits?.baits ?? 0,
			maxBaits: baits?.maxBaits ?? 5
		};
	}

	async overview(userId) {
		return telemetry.withSpan("hub overview", {}, async (span) => {
			const s = this.src();
			const failed = [];
			const [account, fish, baits, slotsCoins, zinthos, profile, cooldowns, farm, facts] =
				await Promise.all([
					this.settle("banco", () => s.bankAccount(userId), failed),
					this.settle("pesca", () => s.fishTotals(userId), failed),
					this.settle("iscas", () => s.baits(userId), failed),
					this.settle("slots", () => s.slotsCoins(userId), failed),
					this.settle("waifuletes", () => s.zinthos(userId), failed),
					this.settle("waifuletes", () => s.waifuProfile(userId), failed),
					this.settle("waifuletes", () => s.waifuCooldowns?.(userId), failed),
					this.settle("jardim", () => s.farm(userId), failed),
					this.settle("fatos", () => s.facts(userId), failed)
				]);
			const slots = Array.isArray(farm?.slots) ? farm.slots : [];
			const result = {
				bank: account ? { runas: Number(account.runas) || 0 } : null,
				pesca: fish
					? {
							count: fish.count,
							weight: Math.round((fish.weight || 0) * 100) / 100,
							baits: baits?.baits ?? null,
							maxBaits: baits?.maxBaits ?? null
						}
					: null,
				slots: slotsCoins === undefined ? null : { coins: slotsCoins || 0 },
				waifuletes:
					zinthos === undefined && profile === undefined
						? null
						: {
								zinthos: zinthos || 0,
								harem: profile?.haremCount ?? 0,
								soulmates: profile?.soulmateCount ?? 0,
								wishlist: profile?.wishlistCount ?? 0,
								rolls: cooldowns?.roll
									? {
											available: cooldowns.roll.availableRolls ?? 0,
											max: cooldowns.roll.maxRolls ?? 0,
											fullInSeconds: cooldowns.roll.fullRechargeSeconds ?? 0
										}
									: null,
								marry: marryByRarity(cooldowns?.claim, cooldowns?.dailyMarry)
							},
				jardim: farm
					? {
							name: farm.farmName || null,
							nextPlantSeconds: nextPlantSeconds(slots),
							coins: farm.coins || 0,
							planted: slots.filter((x) => x.plantId).length,
							ready: slots.filter((x) => x.plantId && x.stage === "ready").length,
							growing: slots.filter(
								(x) => x.plantId && x.stage !== "ready" && x.stage !== "withered"
							).length,
							withered: slots.filter((x) => x.plantId && x.stage === "withered").length,
							harvested: farm.stats?.totalHarvested || 0
						}
					: null,
				fatos: Array.isArray(facts)
					? facts.slice(0, FACTS_LIMIT).map((f) => ({
							text: f.fact_text,
							category: f.category || null
						}))
					: null,
				unavailable: [...new Set(failed)]
			};
			telemetry.setAttrs(
				{
					"app.outcome": "ok",
					"ravena.hub.sources_failed": result.unavailable.length
				},
				span
			);
			return result;
		});
	}
}

module.exports = { HubOverviewService, getInstance: () => HubOverviewService.getInstance() };
