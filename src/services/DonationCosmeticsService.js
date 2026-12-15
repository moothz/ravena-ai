const axios = require("axios");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

const logger = new Logger("donation-cosmetics-service");

const WAIFULETES_URL = (
	process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030"
).replace(/\/+$/, "");
const WAIFULETES_KEY = process.env.WAIFULETES_API_KEY;
const TIMEOUT_MS = 15000;

// Marcos de background: 1 item por marco atingido no total doado (limite máx. 1
// por pessoa — o catálogo waifuletes já tem maxOwned=1 nesses itens).
const BACKGROUND_THRESHOLDS = [
	{ min: 30, itemId: "bg_don_banknote", name: "Cédula Imperial" },
	{ min: 50, itemId: "bg_don_coinweave", name: "Trama de Moedas" },
	{ min: 80, itemId: "bg_don_diamondquilt", name: "Açoada de Diamante" },
	{ min: 120, itemId: "bg_don_vaultdoor", name: "Cofre de Tesouro" },
	{ min: 150, itemId: "bg_don_jewelvelvet", name: "Veludo das Joias" },
	{ min: 200, itemId: "bg_don_diamondfire", name: "Fogo de Diamante" },
	{ min: 250, itemId: "bg_don_treasuretide", name: "Maré de Tesouros" },
	{ min: 300, itemId: "bg_don_goldrush", name: "Febre do Ouro" }
];

// Pools de borda por nível (4 designs por tier, sorteio uniforme dentro do tier).
const BORDER_POOLS = {
	1: [
		{ itemId: "border_don_goldrivets", name: "Rebites de Ouro" },
		{ itemId: "border_don_diamondpoints", name: "Pontos de Diamante" },
		{ itemId: "border_don_coinrow", name: "Fileira de Moedas" },
		{ itemId: "border_don_jewelcarving", name: "Entalhe de Joias" }
	],
	2: [
		{ itemId: "border_don_vaultmix", name: "Mistura de Cofre" },
		{ itemId: "border_don_gemframe", name: "Moldura Gemada" },
		{ itemId: "border_don_strongboxline", name: "Linha de Caixa-Forte" },
		{ itemId: "border_don_icytemper", name: "Açoada Gélida" }
	],
	3: [
		{ itemId: "border_don_treasurecrown", name: "Coroa do Tesouro" },
		{ itemId: "border_don_midasbrush", name: "Toque de Midas" },
		{ itemId: "border_don_royalprism", name: "Prisma Real" },
		{ itemId: "border_don_sovereignscepter", name: "Cetro Soberano" }
	]
};

const BORDER_TIER_LABELS = { 1: "Nv. 1", 2: "Nv. 2", 3: "Nv. 3" };

// 1 borda por R$ 5 doados no total; sorteio pela faixa do total APÓS o donate.
// Lacunas (50–55 e 100–105 para totais não múltiplos de 5) caem na faixa de baixo.
function borderTierOdds(totalAmount) {
	const total = Number(totalAmount) || 0;
	if (total <= 50) return { 1: 1 };
	if (total <= 100) return { 2: 0.8, 1: 0.2 };
	return { 3: 0.7, 2: 0.15, 1: 0.15 };
}

/**
 * Sorteia o nível (tier) de uma borda pela faixa do total doado.
 * @param {number} totalAmount - Total doado após o donate
 * @param {Function} [rng] - Gerador aleatório (padrão Math.random)
 * @returns {number} 1, 2 ou 3
 */
function rollBorderTier(totalAmount, rng = Math.random) {
	const odds = borderTierOdds(totalAmount);
	const roll = rng();
	let acc = 0;
	for (const tier of [3, 2, 1]) {
		const p = odds[tier] || 0;
		if (p > 0 && roll < acc + p) return tier;
		acc += p;
	}
	return 1;
}

/**
 * Sorteia uma borda completa (nível ponderado + design uniforme no tier).
 * @param {number} totalAmount
 * @param {Function} [rng]
 * @returns {{tier: number, itemId: string, name: string}}
 */
function rollBorder(totalAmount, rng = Math.random) {
	const tier = rollBorderTier(totalAmount, rng);
	const pool = BORDER_POOLS[tier];
	const design = pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))];
	return { tier, itemId: design.itemId, name: design.name };
}

/**
 * Backgrounds cruzados entre o valor já processado e o total atual.
 * @param {number} previousAmount
 * @param {number} totalAmount
 * @returns {Array<{min: number, itemId: string, name: string}>}
 */
function backgroundsCrossed(previousAmount, totalAmount) {
	const prev = Number(previousAmount) || 0;
	const total = Number(totalAmount) || 0;
	return BACKGROUND_THRESHOLDS.filter((t) => total >= t.min && prev < t.min).map((t) => ({
		...t
	}));
}

/**
 * RNG determinístico (xmur3 + mulberry32) — mesmo seed ⇒ mesma sequência de
 * sorteios, garantindo que o dry-run do retroativo mostre exatamente o que o
 * --apply vai conceder.
 * @param {string} seed
 * @returns {Function}
 */
function makeSeededRng(seed) {
	let h = 1779033703 ^ String(seed).length;
	for (let i = 0; i < String(seed).length; i++) {
		h = Math.imul(h ^ String(seed).charCodeAt(i), 3432918353);
		h = (h << 13) | (h >>> 19);
	}
	let a = (h ^ (h >>> 16)) >>> 0;
	return function () {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Plano puro de cosméticos: quais backgrounds e bordas o doador recebe ao ir de
 * `previousAmount` até `totalAmount`.
 *
 * `events` são os totais cumulativos em cada momento de doação (histórico
 * cronológico) — cada bloco de R$ 5 é sorteado pela faixa do total no momento
 * em que foi atingido (fiel à regra "após o donate"). Sem eventos (doador sem
 * histórico), todos os blocos pendentes são sorteados pela faixa do total
 * atual.
 *
 * @param {number} previousAmount - Valor já processado (tracker de cosméticos)
 * @param {number} totalAmount - Total doado atual
 * @param {number[]} [events] - Totais cumulativos do histórico (cronológicos)
 * @param {Function} [rng]
 * @returns {{backgrounds: Array, borders: Array, previousBlocks: number, totalBlocks: number}}
 */
function planCosmetics(previousAmount, totalAmount, events = [], rng = Math.random) {
	const prev = Math.max(0, Number(previousAmount) || 0);
	const total = Math.max(0, Number(totalAmount) || 0);
	const backgrounds = backgroundsCrossed(prev, total);
	const previousBlocks = Math.floor(prev / 5);
	const totalBlocks = Math.floor(total / 5);
	const borders = [];
	let blockIndex = previousBlocks;

	const eventTotals = (Array.isArray(events) ? events : [])
		.map((v) => Number(v) || 0)
		.filter((v) => v > 0)
		.map((v) => Math.min(v, total));

	if (eventTotals.length > 0) {
		for (const cum of eventTotals) {
			const cumBlocks = Math.floor(cum / 5);
			while (blockIndex < cumBlocks) {
				blockIndex++;
				borders.push({ blockIndex, totalAtRoll: cum, ...rollBorder(cum, rng) });
			}
		}
	}
	// Blocos além do último evento (histórico incompleto) ou fallback sem histórico.
	while (blockIndex < totalBlocks) {
		blockIndex++;
		borders.push({ blockIndex, totalAtRoll: total, ...rollBorder(total, rng) });
	}

	return { backgrounds, borders, previousBlocks, totalBlocks };
}

async function userExists(cleanNumber) {
	const userId = cleanNumber.includes("@")
		? cleanNumber.split("@")[0].split(":")[0]
		: cleanNumber;
	try {
		await axios.get(`${WAIFULETES_URL}/user/${encodeURIComponent(userId)}`, {
			headers: { Authorization: `Bearer ${WAIFULETES_KEY || ""}` },
			timeout: TIMEOUT_MS
		});
		return true;
	} catch (err) {
		if (err.response && err.response.status === 404) return false;
		throw err;
	}
}

async function grantItem(cleanNumber, itemId, amount, source, metadata) {
	const userId = cleanNumber.includes("@")
		? cleanNumber.split("@")[0].split(":")[0]
		: cleanNumber;
	const resp = await axios.post(
		`${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/items/grant`,
		{
			itemId,
			amount,
			source,
			metadata,
			convertOverflowToZinthos: false
		},
		{
			headers: { Authorization: `Bearer ${WAIFULETES_KEY || ""}` },
			timeout: TIMEOUT_MS
		}
	);
	return resp.data?.data || {};
}

/**
 * Concede os cosméticos do plano via API privada do Waifuletes.
 * Doador sem conta no Waifuletes: não cria conta automaticamente — marca
 * userMissing e devolve sem conceder (reprocessa na próxima doação/rodada).
 * Backgrounds: 1 unidade cada (maxOwned=1 limita; já possuído conta como sucesso).
 * Bordas: empilháveis, em chunks de até 100 por chamada.
 *
 * @param {Object} opts
 * @param {string} opts.cleanNumber - Número limpo do doador (userId waifuletes)
 * @param {string} opts.donorName
 * @param {Object} opts.plan - Plano de planCosmetics()
 * @param {string} [opts.source] - Origem registrada na auditoria waifuletes
 * @param {number} [opts.totalAmount]
 * @param {boolean} [opts.dryRun]
 * @returns {Promise<{success: boolean, userMissing: boolean, backgrounds: Array, borders: Array, errors: Array}>}
 */
async function grantDonationCosmetics({
	cleanNumber,
	donorName,
	plan,
	source = "donation_reward",
	totalAmount = null,
	dryRun = false
}) {
	const result = {
		success: false,
		userMissing: false,
		backgrounds: [],
		borders: [],
		errors: []
	};

	for (const bg of plan.backgrounds || []) {
		result.backgrounds.push({
			itemId: bg.itemId,
			name: bg.name,
			min: bg.min,
			count: 1,
			granted: 0,
			alreadyOwned: false
		});
	}
	const borderCounts = new Map();
	for (const b of plan.borders || []) {
		if (!borderCounts.has(b.itemId)) {
			borderCounts.set(b.itemId, {
				itemId: b.itemId,
				name: b.name,
				tier: b.tier,
				count: 0,
				granted: 0
			});
		}
		borderCounts.get(b.itemId).count++;
	}
	result.borders = [...borderCounts.values()];

	if (dryRun) return result;

	if (!cleanNumber) {
		result.errors.push({
			itemId: null,
			message: "Doador sem número cadastrado — cosméticos pendentes até vincular o número"
		});
		return result;
	}

	return telemetry.withSpan(
		"donation cosmetics grant",
		{
			attributes: {
				"ravena.donation.clean_number": cleanNumber,
				"ravena.donation.total_amount": totalAmount ?? null,
				"ravena.donation.backgrounds": result.backgrounds.length,
				"ravena.donation.borders": result.borders.reduce((acc, b) => acc + b.count, 0),
				"ravena.donation.source": source
			}
		},
		async (span) => {
			try {
				const exists = await userExists(cleanNumber);
				if (!exists) {
					result.userMissing = true;
					result.errors.push({
						itemId: null,
						message:
							"Usuário sem conta no Waifuletes — cosméticos pendentes até a conta existir (reprocessa na próxima doação/rodada)"
					});
					return result;
				}
			} catch (err) {
				telemetry.recordError(span, err);
				result.errors.push({
					itemId: null,
					message: `check account: ${err.response?.data?.message || err.message}`
				});
				return result;
			}

			// Backgrounds — 1 unidade cada; maxOwned=1 barra duplicatas no waifuletes.
			for (const bg of result.backgrounds) {
				try {
					const data = await grantItem(cleanNumber, bg.itemId, 1, source, {
						donorName,
						totalAmount,
						kind: "background"
					});
					bg.granted = data.granted ?? 0;
					bg.alreadyOwned = data.alreadyOwned ?? bg.granted === 0;
				} catch (err) {
					telemetry.recordError(span, err);
					result.errors.push({
						itemId: bg.itemId,
						message: err.response?.data?.message || err.message
					});
				}
			}

			// Bordas — empilháveis (maxOwned null); chunks de até 100 por chamada.
			for (const border of result.borders) {
				let remaining = border.count;
				while (remaining > 0) {
					const chunk = Math.min(100, remaining);
					try {
						const data = await grantItem(cleanNumber, border.itemId, chunk, source, {
							donorName,
							totalAmount,
							kind: "border",
							tier: border.tier
						});
						const granted = data.granted ?? chunk;
						border.granted += granted;
						remaining -= chunk;
						if (granted < chunk) break; // limitou no maxOwned (não deve ocorrer)
					} catch (err) {
						telemetry.recordError(span, err);
						result.errors.push({
							itemId: border.itemId,
							message: err.response?.data?.message || err.message
						});
						break;
					}
				}
			}

			result.success = result.errors.length === 0;
			telemetry.setAttrs(
				{ "app.outcome": result.success ? "ok" : "error" },
				span
			);
			return result;
		}
	);
}

/**
 * Resumo textual dos cosméticos de um plano/resultado (seção 🎨 do bonusMsg).
 * Aceita o plano de planCosmetics() ou o resultado de grantDonationCosmetics().
 * @param {Object} cosmetics
 * @returns {string}
 */
function formatCosmeticsSummary(cosmetics) {
	if (!cosmetics) return "";
	const parts = [];

	const backgrounds = cosmetics.backgrounds || [];
	if (backgrounds.length > 0) {
		const names = backgrounds.map((b) => b.name).filter(Boolean);
		parts.push(
			`+${backgrounds.length} ${backgrounds.length === 1 ? "background" : "backgrounds"} (${names.join(", ")})`
		);
	}

	const borders = cosmetics.borders || [];
	if (borders.length > 0) {
		// Agrega por tier+nome (plano tem 1 entrada por borda sorteada).
		const agg = new Map();
		for (const b of borders) {
			const key = `${b.tier}::${b.name}`;
			agg.set(key, (agg.get(key) || 0) + (b.count ?? 1));
		}
		const total = [...agg.values()].reduce((a, n) => a + n, 0);
		const detail = [...agg.entries()]
			.sort((a, b) => {
				const [ta] = a[0].split("::");
				const [tb] = b[0].split("::");
				return Number(tb) - Number(ta) || b[1] - a[1];
			})
			.map(([key, count]) => {
				const [tier, name] = key.split("::");
				return `${count}x ${BORDER_TIER_LABELS[Number(tier)] || tier} ${name}`;
			})
			.join(", ");
		parts.push(`+${total} ${total === 1 ? "borda" : "bordas"} (${detail})`);
	}

	if (parts.length === 0) return "";
	return `🎨 *Waifuletes:* ${parts.join(" · ")}`;
}

/**
 * Lista os itens de doação que o doador já possui no Waifuletes (para o
 * !doar-vantagens). Fail-soft: retorna null se a API não responder.
 * @param {string} cleanNumber
 * @returns {Promise<Array<{itemId: string, name: string, tier: number|null, quantity: number}>|null>}
 */
async function listDonationItemsOwned(cleanNumber) {
	if (!cleanNumber) return null;
	const userId = cleanNumber.includes("@")
		? cleanNumber.split("@")[0].split(":")[0]
		: cleanNumber;
	try {
		const resp = await axios.get(`${WAIFULETES_URL}/user/${encodeURIComponent(userId)}/inventory`, {
			headers: { Authorization: `Bearer ${WAIFULETES_KEY || ""}` },
			timeout: TIMEOUT_MS
		});
		const items = resp.data?.data?.items || [];
		return items
			.filter(
				(i) =>
					typeof i.itemId === "string" &&
					(i.itemId.startsWith("bg_don_") || i.itemId.startsWith("border_don_"))
			)
			.map((i) => {
				const bg = BACKGROUND_THRESHOLDS.find((t) => t.itemId === i.itemId);
				let tier = null;
				let name = i.item?.name || i.itemId;
				if (bg) {
					name = bg.name;
				} else {
					for (const [t, pool] of Object.entries(BORDER_POOLS)) {
						const hit = pool.find((p) => p.itemId === i.itemId);
						if (hit) {
							tier = Number(t);
							name = hit.name;
							break;
						}
					}
				}
				return { itemId: i.itemId, name, tier, quantity: i.quantity || 0 };
			})
			.sort(
				(a, b) =>
					(b.tier || 0) - (a.tier || 0) ||
					a.itemId.localeCompare(b.itemId)
			);
	} catch (err) {
		logger.warn(
			`[DonationCosmeticsService] Falha ao listar inventário de ${userId}: ${err.message}`
		);
		return null;
	}
}

module.exports = {
	BACKGROUND_THRESHOLDS,
	BORDER_POOLS,
	BORDER_TIER_LABELS,
	borderTierOdds,
	rollBorderTier,
	rollBorder,
	backgroundsCrossed,
	planCosmetics,
	makeSeededRng,
	grantDonationCosmetics,
	formatCosmeticsSummary,
	listDonationItemsOwned
};