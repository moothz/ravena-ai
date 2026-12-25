// src/functions/SlotsGame.js
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const FishingGame = require("./FishingGame");
const GameEventService = require("../services/GameEventService");
const {
	SLOTS_RUNAS_FACTOR,
	SLOTS_ZINTHOS_MULTIPLIER,
	BASE_RUNAS_PER_ZINTHOS,
	BASE_RUNAS_PER_JARDIM,
	convertRunasToCurrencyRange
} = require("../services/economyConstants");
const telemetry = require("../telemetry");

const logger = new Logger("slots-game");
const database = Database.getInstance();
const dbName = "slots";

// Initialize database
database.getSQLiteDb(
	dbName,
	`
    CREATE TABLE IF NOT EXISTS slots_users (
        user_id TEXT PRIMARY KEY,
        user_name TEXT,
        total_plays INTEGER DEFAULT 0,
        total_wins INTEGER DEFAULT 0,
        coins INTEGER DEFAULT 5,
        last_coin_regen INTEGER
    );

    CREATE TABLE IF NOT EXISTS slots_prizes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        prize_name TEXT,
        prize_type TEXT,
        timestamp INTEGER
    );

    CREATE TABLE IF NOT EXISTS slots_group_stats (
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT,
        total_plays INTEGER DEFAULT 0,
        total_wins INTEGER DEFAULT 0,
        PRIMARY KEY (group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS slots_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT,
        user_id TEXT,
        user_name TEXT,
        is_win INTEGER,
        coins_spent INTEGER DEFAULT 1,
        timestamp INTEGER
    );
`
);

const MAX_COINS = 10;
const MAX_STORED_COINS = 3000;
const MAX_ROLLS_PER_COMMAND = 500;
const MAX_DISPLAYED_ROLLS = 5;
const MAX_PARTIAL_DISPLAYED_ROLLS = 3;
const COIN_REGEN_TIME = 90; // 1 minuto e 30 segundos (era 2 minutos)
const SLOT_EMOJIS = ["🍎", "🍋", "🍒", "🍇", "🍉", "🍓", "🍑", "🍍", "🥭", "💎"];

const JUNK_PRIZES = [
	"Meia furada",
	"Papel de bala mascado",
	"Garrafa pet vazia",
	"Guarda-chuva quebrado",
	"Pilha estourada",
	"Chinelo de cor diferente",
	"Fio dental usado",
	"CD arranhado da Xuxa",
	"Controle remoto sem tampa",
	"Carregador com mau contato",
	"Pente faltando dente",
	"Tupperware sem tampa",
	"Pregador de roupa quebrado",
	"Caneta sem carga",
	"Bateria de 9V lambida"
];

const JARDIM_COMMON_SEEDS = [
	{ id: "01_nightshade", name: "Erva-Moura" },
	{ id: "02_tomb_shroom", name: "Cogumelo Tumular" },
	{ id: "03_corpse_lily", name: "Lírio Cadáver" }
];

const JARDIM_BONUS_SEEDS = [
	{ id: "04_black_lotus", name: "Lótus Negra", tier: "rare" },
	{ id: "05_mist_crawler_v2", name: "Rastejante de Névoa", tier: "uncommon" },
	{ id: "06_styx_kelp_v2", name: "Alga do Estige", tier: "uncommon" },
	{ id: "07_spectral_gourd_v2", name: "Cabaça Espectral", tier: "rare" },
	{ id: "08_devouring_root_v2", name: "Raiz Devoradora", tier: "uncommon" },
	{ id: "09_obsidian_clover", name: "Trevo de Obsidiana", tier: "rare" },
	{ id: "10_golden_clover", name: "Trevo Dourado", tier: "rare" },
	{ id: "11_purple_heart", name: "Coração Púrpuro", tier: "rare" },
	{ id: "12_blood_rose", name: "Rosa de Sangue", tier: "rare" }
];

const NON_BUFF_FISHING_EFFECTS = new Set([
	"slots_coins",
	"bank_runas",
	"waifu_zinthos",
	"jardim_petalitas",
	"waifu_shop_item"
]);

const SLOTS_WAIFU_SHOP_DROPS = {
	borderChance: 0.3,
	normalBgChance: 0.05,
	animatedBgChance: 0.01,
	jackpotDiceChance: 0.5,
	jackpotSandsChance: 0.05
};

/**
 * Sorteia itens bônus da Loja do Waifuletes para uma vitória cheia do Slots.
 * @param {boolean} [isDiamond=false]
 * @param {() => number} [rng=Math.random]
 * @returns {Array<string>}
 */
function rollWaifuShopDrops(isDiamond = false, rng = Math.random) {
	const drops = [];
	const cosmeticRoll = rng();
	if (cosmeticRoll < SLOTS_WAIFU_SHOP_DROPS.animatedBgChance) {
		drops.push("background_animated");
	} else if (
		cosmeticRoll <
		SLOTS_WAIFU_SHOP_DROPS.animatedBgChance + SLOTS_WAIFU_SHOP_DROPS.normalBgChance
	) {
		drops.push("background_normal");
	} else if (
		cosmeticRoll <
		SLOTS_WAIFU_SHOP_DROPS.animatedBgChance +
			SLOTS_WAIFU_SHOP_DROPS.normalBgChance +
			SLOTS_WAIFU_SHOP_DROPS.borderChance
	) {
		drops.push("border");
	}

	if (isDiamond) {
		if (rng() < SLOTS_WAIFU_SHOP_DROPS.jackpotDiceChance) {
			drops.push("dice_pack");
		}
		if (rng() < SLOTS_WAIFU_SHOP_DROPS.jackpotSandsChance) {
			drops.push("sands_of_time");
		}
	}

	return drops;
}

function pickFishingBuffs(count) {
	const fishingUpgrades = FishingGame.UPGRADES.filter(
		(u) => !NON_BUFF_FISHING_EFFECTS.has(u.effect)
	);
	const chosen = [];
	for (let b = 0; b < count; b++) {
		const upgrade = fishingUpgrades[Math.floor(Math.random() * fishingUpgrades.length)];
		const buff = {
			type: upgrade.effect,
			value: upgrade.value || 0,
			minValue: upgrade.minValue || 0,
			maxValue: upgrade.maxValue || 0,
			remainingUses: upgrade.duration || 1,
			originalName: upgrade.name,
			emoji: upgrade.emoji || "🛠️",
			description: upgrade.description || ""
		};
		if (upgrade.effect === "extra_baits" || upgrade.effect === "next_fish_bonus") {
			buff.value =
				Math.floor(Math.random() * (upgrade.maxValue - upgrade.minValue + 1)) + upgrade.minValue;
		}
		chosen.push(buff);
	}
	return chosen;
}

function openSacolasDoCoveiro(numBags) {
	const droppedSeeds = {};
	for (let i = 0; i < numBags; i++) {
		const common = JARDIM_COMMON_SEEDS[Math.floor(Math.random() * JARDIM_COMMON_SEEDS.length)];
		if (!droppedSeeds[common.id]) droppedSeeds[common.id] = { name: common.name, count: 0 };
		droppedSeeds[common.id].count += 3;

		if (Math.random() < 0.33) {
			const bonus = JARDIM_BONUS_SEEDS[Math.floor(Math.random() * JARDIM_BONUS_SEEDS.length)];
			if (!droppedSeeds[bonus.id]) droppedSeeds[bonus.id] = { name: bonus.name, count: 0 };
			droppedSeeds[bonus.id].count += 1;
		}
	}
	return droppedSeeds;
}

const SLOTS_CURRENCY_TIERS = {
	tier1: { baseMinRunas: 600, baseMaxRunas: 2000, waifuTickets: 3 },
	tier2: { baseMinRunas: 1600, baseMaxRunas: 3000, waifuTickets: 5 }
};

function getSlotsCurrencyRanges(rates = null) {
	const rateZ =
		Number(rates?.runasPerZinthos) > 0 ? Number(rates.runasPerZinthos) : BASE_RUNAS_PER_ZINTHOS;
	const rateJ =
		Number(rates?.runasPerJardimCoin) > 0
			? Number(rates.runasPerJardimCoin)
			: BASE_RUNAS_PER_JARDIM;

	const buildTier = ({ baseMinRunas, baseMaxRunas, waifuTickets }) => {
		const minRunas = Math.max(1, Math.round(baseMinRunas * SLOTS_RUNAS_FACTOR));
		const maxRunas = Math.max(minRunas, Math.round(baseMaxRunas * SLOTS_RUNAS_FACTOR));
		const zinthosRange = convertRunasToCurrencyRange(minRunas, maxRunas, rateZ);
		const zinthosMin = Math.max(1, Math.round(zinthosRange.min * SLOTS_ZINTHOS_MULTIPLIER));
		const zinthosMax = Math.max(
			zinthosMin,
			Math.round(zinthosRange.max * SLOTS_ZINTHOS_MULTIPLIER)
		);
		return {
			runas: { min: minRunas, max: maxRunas },
			zinthos: { min: zinthosMin, max: zinthosMax },
			petalitas: convertRunasToCurrencyRange(minRunas, maxRunas, rateJ),
			waifuTickets
		};
	};

	return {
		tier1: buildTier(SLOTS_CURRENCY_TIERS.tier1),
		tier2: buildTier(SLOTS_CURRENCY_TIERS.tier2)
	};
}

function rollCurrencyTierReward(
	tierKey,
	tierRanges,
	isPartial,
	mult,
	cashbackRate,
	cashbackPercent
) {
	const currencyIndex = Math.floor(Math.random() * 3); // 0 = runas, 1 = zinthos, 2 = petalitas
	const waifuTickets = isPartial ? 0 : tierRanges.waifuTickets * mult;

	let runas = 0;
	let zinthos = 0;
	let jardimCoins = 0;
	let currencyTag = "runas";

	if (currencyIndex === 0) {
		const { min, max } = tierRanges.runas;
		runas = Math.floor(Math.random() * (max - min + 1)) + min;
		runas = Math.max(1, Math.round(runas * mult));
		if (isPartial) {
			runas = Math.max(1, Math.floor(runas * cashbackRate));
		}
		currencyTag = "runas";
	} else if (currencyIndex === 1) {
		const { min, max } = tierRanges.zinthos;
		zinthos = Math.floor(Math.random() * (max - min + 1)) + min;
		zinthos = Math.max(1, Math.round(zinthos * mult));
		if (isPartial) {
			zinthos = Math.max(1, Math.floor(zinthos * cashbackRate));
		}
		currencyTag = "zinthos";
	} else {
		const { min, max } = tierRanges.petalitas;
		jardimCoins = Math.floor(Math.random() * (max - min + 1)) + min;
		jardimCoins = Math.max(1, Math.round(jardimCoins * mult));
		if (isPartial) {
			jardimCoins = Math.max(1, Math.floor(jardimCoins * cashbackRate));
		}
		currencyTag = "petalitas";
	}

	return {
		category: `${tierKey}_${currencyTag}`,
		runas,
		zinthos,
		jardimCoins,
		waifuTickets,
		junkItem: null,
		coins: 0,
		baits: 0,
		buffs: [],
		jardimBags: 0,
		cashbackPercent
	};
}

function rollSingleReward(isPartial = false, isDiamond = false, rates = null) {
	const mult = isDiamond ? 5 : 1;
	const cashbackPercent = isPartial ? Math.floor(Math.random() * (10 - 5 + 1)) + 5 : 0; // 5% a 10% (inteiros)
	const cashbackRate = cashbackPercent / 100;
	const r = Math.random() * 110;

	if (r < 10) {
		// 10%: Lixo
		const prize = JUNK_PRIZES[Math.floor(Math.random() * JUNK_PRIZES.length)];
		return {
			category: "junk",
			junkItem: prize,
			coins: 0,
			baits: 0,
			buffs: [],
			jardimCoins: 0,
			jardimBags: 0,
			runas: 0,
			zinthos: 0,
			waifuTickets: 0,
			cashbackPercent
		};
	} else if (r < 30) {
		// 20%: 10 a 80 moedas
		let coins = Math.floor(Math.random() * (80 - 10 + 1)) + 10;
		coins *= mult;
		if (isPartial) {
			coins = Math.max(1, Math.floor(coins * cashbackRate));
		}
		return {
			category: "coins",
			coins,
			junkItem: null,
			baits: 0,
			buffs: [],
			jardimCoins: 0,
			jardimBags: 0,
			runas: 0,
			zinthos: 0,
			waifuTickets: 0,
			cashbackPercent
		};
	} else if (r < 50) {
		// 20%: 5 a 25 iscas + 1 buff aleatório de pesca
		let baits = Math.floor(Math.random() * (25 - 5 + 1)) + 5;
		baits *= mult;
		let buffs = [];
		if (isPartial) {
			baits = Math.max(1, Math.floor(baits * cashbackRate));
		} else {
			const countBuffs = 1 * mult;
			buffs = pickFishingBuffs(countBuffs);
		}
		return {
			category: "baits_single_buff",
			baits,
			buffs,
			junkItem: null,
			coins: 0,
			jardimCoins: 0,
			jardimBags: 0,
			runas: 0,
			zinthos: 0,
			waifuTickets: 0,
			cashbackPercent
		};
	} else if (r < 65) {
		// 15%: 15 a 50 iscas, 2 a 5 buffs aleatórios de pesca
		let baits = Math.floor(Math.random() * (50 - 15 + 1)) + 15;
		baits *= mult;
		let buffs = [];
		if (isPartial) {
			baits = Math.max(1, Math.floor(baits * cashbackRate));
		} else {
			const countBuffs = (Math.floor(Math.random() * (5 - 2 + 1)) + 2) * mult;
			buffs = pickFishingBuffs(countBuffs);
		}
		return {
			category: "baits_multi_buffs",
			baits,
			buffs,
			junkItem: null,
			coins: 0,
			jardimCoins: 0,
			jardimBags: 0,
			runas: 0,
			zinthos: 0,
			waifuTickets: 0,
			cashbackPercent
		};
	} else if (r < 85) {
		// 20%: 300 a 2500 moedas do jardim e 1 a 5 sacolas do coveiro
		let jardimCoins = Math.floor(Math.random() * (2500 - 300 + 1)) + 300;
		jardimCoins *= mult;
		let jardimBags = 0;
		if (isPartial) {
			jardimCoins = Math.max(1, Math.floor(jardimCoins * cashbackRate));
		} else {
			jardimBags = (Math.floor(Math.random() * (5 - 1 + 1)) + 1) * mult;
		}
		return {
			category: "jardim",
			jardimCoins,
			jardimBags,
			junkItem: null,
			coins: 0,
			baits: 0,
			buffs: [],
			runas: 0,
			zinthos: 0,
			waifuTickets: 0,
			cashbackPercent
		};
	} else if (r < 100) {
		// 15%: Tier 1 de moeda (Runas, Zinthos ou Petalitas pela cotação atual + 10%) + 3 tickets de waifus
		const ranges = getSlotsCurrencyRanges(rates);
		return rollCurrencyTierReward(
			"runas_tier1",
			ranges.tier1,
			isPartial,
			mult,
			cashbackRate,
			cashbackPercent
		);
	} else {
		// 10%: Tier 2 de moeda (Runas, Zinthos ou Petalitas pela cotação atual + 10%) + 5 tickets de waifus
		const ranges = getSlotsCurrencyRanges(rates);
		return rollCurrencyTierReward(
			"runas_tier2",
			ranges.tier2,
			isPartial,
			mult,
			cashbackRate,
			cashbackPercent
		);
	}
}

const WIN_MESSAGES = [
	"INACREDITÁVEL! Você limpou a banca! 🎰💰",
	"Hoje é seu dia de sorte! O jackpot é seu! ✨",
	"A sorte sorriu para você! Parabéns! 🎉",
	"Você nasceu virado pra lua! Ganhou! 🌕",
	"Os deuses do azar tiraram folga hoje! 🏆",
	"QUE MOMENTO HISTÓRICO! A sorte finalmente bateu na sua porta! 🌟",
	"CRAVOU! A máquina tremeu e soltou o prêmio! 💥💰",
	"Contra todas as probabilidades, você venceu! Pode comemorar! 🥳",
	"A banca chora e você sorri! Vitória espetacular! 🤑✨",
	"Sensacional! As estrelas se alinharam perfeitamente pra você! ⭐",
	"O impossível aconteceu! Você dobrou o destino e levou a melhor! 🍀"
];

const LOSE_MESSAGES = [
	"Não foi dessa vez... A casa sempre vence! 💸",
	"Quase! Só que não. Tente de novo daqui a pouco! 🤡",
	"O azar é seu sobrenome? Que triste... 🙊",
	"Mais sorte na próxima (ou não). 📉",
	"Seu dinheiro foi pro ralo! Literalmente. 🚽",
	"Talvez você devesse tentar algo menos arriscado, tipo... atravessar a rua de olhos fechados? 🚶‍♂️",
	"A banca agradece a sua doação generosa! 🤑",
	"Sinto cheiro de derrota... e é você. 👃",
	"Seu saldo de sorte está negativo. Favor recarregar. 🔋"
];

const MULTI_LOSE_MESSAGES = [
	"Girou tudo isso e NÃO GANHOU NADA?! Isso já não é azar, é uma maldição ancestral! 💀",
	"Rodou a máquina inteira e só colheu decepção. Parabéns pelo recorde mundial de zica! 📉",
	"Gastou todas as fichas pra passar essa vergonha coletiva? Nem se esforçando dava pra ser tão azarado! 🤡",
	"Se azar desse dinheiro, você comprava o cassino inteiro! Perdeu absolutamente tudo! 💸",
	"Impressionante! Errou todas as tentativas. Você foi abençoado pelo próprio deus do azar! 🪦",
	"Tantas chances e zero vitórias... Se você jogar uma moeda pra cima, ela cai em pé e te morde! 🪙🤦‍♂️",
	"A banca nem comemorou dessa vez, ficou foi com pena de você. Que fase tenebrosa! 📉",
	"Nem a física quântica explica esse nível de urucubaca. Você limpou o próprio bolso! 🧹",
	"Você não apenas perdeu, você redefiniu o conceito de azar no universo! 🌌💀",
	"Girou tudo isso e saiu de mãos abanando. Recomendo um banho de sal grosso urgente! 🧂",
	"A máquina engoliu tudo e nem cuspiu um farelo de volta. Simplesmente intocável pelo sucesso! 🎰🚫",
	"Zero acertos! O seu nível de azar devia ser estudado pela NASA! 🚀",
	"Gastou tudo e o único prêmio foi a humilhação pública. Meus pêsames! 🪦🤡",
	"Parabéns! Você conseguiu errar 100% das vezes. Uma verdadeira aula de infortúnio! 📉🤦‍♂️"
];

/**
 * Extrai o 1º mention do comando (via message.mentions, args ou quoted)
 * @param {Object} message - Objeto da mensagem
 * @param {Array} args - Argumentos do comando
 * @returns {{ targetJid: string|null, targetText: string }}
 */
function extractFirstMention(message, args) {
	let targetJid = null;
	let targetText = "";

	const rawMentions =
		Array.isArray(message.mentions) && message.mentions.length > 0
			? message.mentions
			: Array.isArray(message.origin?.mentionedIds) && message.origin.mentionedIds.length > 0
				? message.origin.mentionedIds
				: [];

	if (rawMentions.length > 0) {
		targetJid = rawMentions[0];
	}

	const mentionArg = Array.isArray(args)
		? args.find((a) => typeof a === "string" && a.startsWith("@"))
		: null;

	if (mentionArg) {
		const cleanDigits = mentionArg.replace(/^@/, "").replace(/\D/g, "");
		if (!targetJid && cleanDigits.length >= 7) {
			targetJid = `${cleanDigits}@s.whatsapp.net`;
		}
		if (cleanDigits.length >= 7) {
			targetText = `@${cleanDigits}`;
		} else if (!targetJid) {
			targetText = mentionArg;
		}
	}

	if (!targetJid && !targetText) {
		const quotedParticipant =
			message.quotedParticipant ??
			message.origin?.quotedParticipant ??
			message.quotedMsg?.author ??
			message.origin?.quotedMsg?.author ??
			message.quotedMsg?.participant ??
			message.origin?.quotedMsg?.participant;
		if (quotedParticipant) {
			targetJid = quotedParticipant;
		}
	}

	if (targetJid && !targetText) {
		const cleanNum = targetJid.split("@")[0].replace(/\D/g, "");
		targetText = cleanNum ? `@${cleanNum}` : `@${targetJid.split("@")[0]}`;
	}

	return { targetJid, targetText };
}

/**
 * Obtém dados do usuário
 */
async function getUserData(userId, userName = null) {
	userId = `${userId}`.replace(/\D/g, "");
	let user = await database.dbGet(dbName, "SELECT * FROM slots_users WHERE user_id = ?", [userId]);
	if (!user) {
		const now = Date.now();
		await database.dbRun(
			dbName,
			"INSERT INTO slots_users (user_id, user_name, total_plays, total_wins, coins, last_coin_regen) VALUES (?, ?, 0, 0, ?, ?)",
			[userId, userName, MAX_COINS, now]
		);
		user = {
			user_id: userId,
			user_name: userName,
			total_plays: 0,
			total_wins: 0,
			coins: MAX_COINS,
			last_coin_regen: now
		};
	} else if (userName && user.user_name !== userName) {
		user.user_name = userName;
		await database.dbRun(dbName, "UPDATE slots_users SET user_name = ? WHERE user_id = ?", [
			userName,
			userId
		]);
	}
	return user;
}

/**
 * Salva dados do usuário
 */
async function saveUserData(userData) {
	await database.dbRun(
		dbName,
		`UPDATE slots_users 
         SET total_plays = ?, 
             total_wins = ?,
             coins = ?,
             last_coin_regen = ?,
             user_name = ?
         WHERE user_id = ?`,
		[
			userData.total_plays,
			userData.total_wins,
			userData.coins,
			userData.last_coin_regen,
			userData.user_name,
			userData.user_id
		]
	);
}

/**
 * Regenera moedinhas do usuário
 */
function regenerateCoins(userData) {
	if (userData.coins >= MAX_COINS) {
		userData.last_coin_regen = Date.now();
		return userData;
	}

	const now = Date.now();
	const lastRegen = userData.last_coin_regen || now;
	const elapsedSeconds = Math.floor((now - lastRegen) / 1000);
	const regensCount = Math.floor(elapsedSeconds / COIN_REGEN_TIME);

	if (regensCount > 0) {
		userData.coins = Math.min(userData.coins + regensCount, MAX_COINS);
		userData.last_coin_regen = now - (elapsedSeconds % COIN_REGEN_TIME) * 1000;
	}

	return userData;
}

function getNextCoinRegenTime(userData) {
	const now = Date.now();
	const lastRegen = userData.last_coin_regen || now;
	const elapsedSeconds = Math.floor((now - lastRegen) / 1000);
	const secondsUntilNextCoin = COIN_REGEN_TIME - (elapsedSeconds % COIN_REGEN_TIME);

	return {
		secondsUntilNextCoin,
		nextCoinTime: new Date(now + secondsUntilNextCoin * 1000)
	};
}

function formatTimeString(seconds) {
	const minutes = Math.floor(seconds / 60);
	const remainingSeconds = seconds % 60;
	return `${minutes}m ${remainingSeconds}s`;
}

/**
 * Salva um prêmio ganho
 */
async function savePrize(userId, prizeName, prizeType) {
	await database.dbRun(
		dbName,
		"INSERT INTO slots_prizes (user_id, prize_name, prize_type, timestamp) VALUES (?, ?, ?, ?)",
		[userId, prizeName, prizeType, Date.now()]
	);
}

/**
 * Registra estatísticas do grupo
 */
async function recordGroupStats(groupId, userId, userName, wins = 0, plays = 1) {
	const winsCount = typeof wins === "boolean" ? (wins ? 1 : 0) : Number(wins) || 0;
	const playsCount = Number(plays) || 1;

	await database.dbRun(
		dbName,
		`INSERT INTO slots_group_stats (group_id, user_id, user_name, total_plays, total_wins)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id, user_id) DO UPDATE SET 
            total_plays = total_plays + ?, 
            total_wins = total_wins + ?, 
            user_name = excluded.user_name`,
		[groupId, userId, userName, playsCount, winsCount, playsCount, winsCount]
	);
}

/**
 * Monta o bloco visual dos giros na ordem de interesse: jackpot de diamantes, jackpots,
 * vitórias parciais e por último as derrotas.
 * Vitórias parciais são mostradas individualmente até MAX_PARTIAL_DISPLAYED_ROLLS (3 linhas);
 * a partir de 4 são unificadas em uma única linha (ex: |  [ 🥭 ] [ 🍍 ] [ 🥭 ]  | 🟡 x 15).
 * Até MAX_DISPLAYED_ROLLS linhas totais mostra todas as derrotas;
 * acima disso mostra pelo menos uma derrota e resume o restante na linha "❌ E mais N... ❌".
 * @param {Array<Object>} rollResults
 * @returns {string}
 */
function buildRollsBlock(rollResults) {
	const diamondRolls = rollResults.filter((roll) => roll.isDiamond);
	const jackpotRolls = rollResults.filter((roll) => roll.isWin && !roll.isDiamond);
	const partialRolls = rollResults.filter((roll) => roll.isPartial);
	const losingRolls = rollResults.filter((roll) => !roll.isWin && !roll.isPartial);

	const renderedRows = [
		...diamondRolls.map((roll) => ({
			emoji1: roll.emoji1,
			emoji2: roll.emoji2,
			emoji3: roll.emoji3,
			mark: "💎"
		})),
		...jackpotRolls.map((roll) => ({
			emoji1: roll.emoji1,
			emoji2: roll.emoji2,
			emoji3: roll.emoji3,
			mark: "✅"
		}))
	];

	if (partialRolls.length > MAX_PARTIAL_DISPLAYED_ROLLS) {
		const first = partialRolls[0];
		renderedRows.push({
			emoji1: first.emoji1,
			emoji2: first.emoji2,
			emoji3: first.emoji3,
			mark: `🟡 x ${partialRolls.length}`
		});
	} else {
		for (const roll of partialRolls) {
			renderedRows.push({
				emoji1: roll.emoji1,
				emoji2: roll.emoji2,
				emoji3: roll.emoji3,
				mark: "🟡"
			});
		}
	}

	const shownLosingRolls =
		rollResults.length <= MAX_DISPLAYED_ROLLS
			? losingRolls
			: losingRolls.length > 0
				? [losingRolls[0]]
				: [];

	const hiddenLosses = losingRolls.length - shownLosingRolls.length;

	for (const roll of shownLosingRolls) {
		renderedRows.push({
			emoji1: roll.emoji1,
			emoji2: roll.emoji2,
			emoji3: roll.emoji3,
			mark: "❌"
		});
	}

	let block = "🎰 *CAÇA-COISAS* 🎰\n```---------------\n";
	for (const row of renderedRows) {
		block += `|  [ ${row.emoji1} ] [ ${row.emoji2} ] [ ${row.emoji3} ]  | ${row.mark}\n`;
	}
	if (hiddenLosses > 0) {
		block += `|  ❌ E mais ${hiddenLosses}... ❌  |\n`;
	}
	block += "---------------```\n\n";
	return block;
}

/**
 * Saldo de moedinhas para exibição: o teto passivo (5) só aparece enquanto o saldo
 * estiver dentro dele, porque compras no banco podem deixar o usuário acima do teto.
 * @param {number} coins
 * @returns {string}
 */
function formatCoinsBalance(coins) {
	return coins > MAX_COINS ? `${coins}` : `${coins}/${MAX_COINS}`;
}

/**
 * Junta repetições de um mesmo item preservando a ordem de chegada.
 * @param {Array} items
 * @param {(item: any) => string} keyFn
 * @returns {Array<{ item: any, count: number }>}
 */
function groupRepeated(items, keyFn) {
	const groups = new Map();
	for (const item of items) {
		const key = keyFn(item);
		const group = groups.get(key);
		if (group) {
			group.count += 1;
		} else {
			groups.set(key, { item, count: 1 });
		}
	}
	return [...groups.values()];
}

/**
 * Comando principal do slots
 */
async function slotsCommand(bot, message, args, group) {
	const userId = message.author;
	const chatId = message.group ?? message.author;

	let userName = message.authorName ?? "";
	if (userName.length === 0) {
		try {
			const contact = await message.origin.getContact();
			userName = contact.pushname || contact.name || "Jogador";
		} catch (error) {
			logger.error("Erro ao obter contato:", error);
			userName = "Jogador";
		}
	}

	try {
		const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
		await ShadowGardenBonusService.syncUserBonuses(userId);
	} catch (syncErr) {
		logger.debug(`[slotsCommand] Falha ao sincronizar bônus da fazenda: ${syncErr.message}`);
	}

	let userData = await getUserData(userId, userName);

	// Regenera moedas
	userData = regenerateCoins(userData);

	let rollsCount = 1;
	const numArg = Array.isArray(args)
		? args.find((a) => typeof a === "string" && /^-?\d+$/.test(a))
		: null;
	const maxArg = Array.isArray(args)
		? args.find((a) => typeof a === "string" && /^(tudo|all|max)$/i.test(a))
		: null;

	if (numArg) {
		const parsed = parseInt(numArg, 10);
		if (isNaN(parsed) || parsed <= 0) {
			telemetry.setAttrs({
				"app.outcome": "rejected",
				"app.reject.reason": "invalid_quantity"
			});
			return new ReturnMessage({
				chatId,
				content: `❌ Quantidade inválida! Escolhe de 1 a ${MAX_ROLLS_PER_COMMAND} giros.`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}
		rollsCount = Math.min(parsed, MAX_ROLLS_PER_COMMAND);
	} else if (maxArg) {
		rollsCount = Math.min(Math.max(1, userData.coins), MAX_ROLLS_PER_COMMAND);
	}

	if (userData.coins <= 0) {
		const nextRegen = getNextCoinRegenTime(userData);
		const waitTime = formatTimeString(nextRegen.secondsUntilNextCoin);
		telemetry.setAttrs({
			"app.outcome": "rejected",
			"app.reject.reason": "no_coins"
		});
		return new ReturnMessage({
			chatId,
			content: `❌ Você não tem moedinhas suficientes para jogar! \n\n🪙 Próxima moedinha em: *${waitTime}*`,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	}

	if (rollsCount > userData.coins) {
		telemetry.setAttrs({
			"app.outcome": "rejected",
			"app.reject.reason": "insufficient_coins",
			"ravena.slots.rolls": rollsCount,
			"ravena.slots.coins": userData.coins
		});
		return new ReturnMessage({
			chatId,
			content: `❌ Você não tem moedinhas suficientes para girar *${rollsCount}x*!\n\n🪙 Suas moedinhas: *${formatCoinsBalance(userData.coins)}*`,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	}

	// Consome as moedas
	userData.coins -= rollsCount;
	userData.total_plays += rollsCount;

	const rollResults = [];
	let totalWins = 0;
	let totalPartialWins = 0;
	let hasDiamondJackpot = false;
	const winMult = GameEventService.getMultiplier("slots", "vitoria");

	for (let i = 0; i < rollsCount; i++) {
		const roll1 = Math.floor(Math.random() * SLOT_EMOJIS.length);
		let roll2 = Math.floor(Math.random() * SLOT_EMOJIS.length);
		let roll3 = Math.floor(Math.random() * SLOT_EMOJIS.length);

		let isWin = roll1 === roll2 && roll2 === roll3;

		// Bônus de evento: vitória extra no caça-coisas
		if (!isWin && winMult > 1) {
			const extraChance = 0.01 * (winMult - 1);
			if (Math.random() < extraChance) {
				isWin = true;
				roll2 = roll1;
				roll3 = roll1;
			}
		}

		const isDiamond = isWin && roll1 === 9; // 9 = "💎"
		if (isDiamond) hasDiamondJackpot = true;

		const isPartial = !isWin && (roll1 === roll2 || roll2 === roll3 || roll1 === roll3);

		if (isWin) {
			totalWins++;
		} else if (isPartial) {
			totalPartialWins++;
		}

		rollResults.push({
			emoji1: SLOT_EMOJIS[roll1],
			emoji2: SLOT_EMOJIS[roll2],
			emoji3: SLOT_EMOJIS[roll3],
			isWin,
			isPartial,
			isDiamond
		});
	}

	telemetry.setAttrs({
		"ravena.slots.rolls": rollsCount,
		"ravena.slots.wins": totalWins,
		"ravena.slots.partial_wins": totalPartialWins,
		"ravena.slots.diamond_jackpot": hasDiamondJackpot
	});

	if (message.group) {
		await recordGroupStats(message.group, userId, userName, totalWins, rollsCount);
	}

	try {
		await telemetry.withSpan(
			"slots history.write",
			{ attributes: { "ravena.slots.history_rows": rollResults.length } },
			() =>
				database.dbTransaction(dbName, async () => {
					const timestamp = Date.now();
					for (const roll of rollResults) {
						await database.dbRun(
							dbName,
							`INSERT INTO slots_history (group_id, user_id, user_name, is_win, coins_spent, timestamp)
    						 VALUES (?, ?, ?, ?, 1, ?)`,
							[message.group || null, userId, userName, roll.isWin ? 1 : 0, timestamp]
						);
					}
				})
		);
	} catch (errHist) {
		logger.error("Erro ao gravar histórico do slots:", errHist);
	}

	let resultMessage = buildRollsBlock(rollResults);

	const authorNum = userId.split("@")[0].replace(/\D/g, "");
	const authorMention = authorNum ? `@${authorNum}` : `@${userId}`;

	const { targetJid, targetText } = extractFirstMention(message, args);

	const spinText = rollsCount > 1 ? "girou, girou, girou " : "girou";
	const actionPrefix = targetText
		? `${authorMention} pegou na alavanca de ${targetText}, ${spinText} e... `
		: `${authorMention} ${spinText} e... `;

	if (totalWins > 0 || totalPartialWins > 0) {
		userData.total_wins += totalWins;

		let totalCoinsWon = 0;
		let totalBaitsWon = 0;
		const totalBuffsWon = [];
		let totalJardimCoinsWon = 0;
		let totalJardimBagsWon = 0;
		let totalRunasWon = 0;
		let totalZinthosWon = 0;
		let totalTicketsWon = 0;
		const waifuShopPoolsWon = [];
		const junkItemsWon = [];
		const partialCashbackPercents = [];

		const BankService = require("../services/BankService");
		const rewardRates = await BankService.getCurrentRatesSafe();

		for (const roll of rollResults) {
			if (roll.isWin) {
				const reward = rollSingleReward(false, roll.isDiamond, rewardRates);
				totalCoinsWon += reward.coins;
				totalBaitsWon += reward.baits;
				if (reward.buffs.length > 0) totalBuffsWon.push(...reward.buffs);
				totalJardimCoinsWon += reward.jardimCoins;
				totalJardimBagsWon += reward.jardimBags;
				totalRunasWon += reward.runas || 0;
				totalZinthosWon += reward.zinthos || 0;
				totalTicketsWon += reward.waifuTickets;
				if (reward.junkItem) junkItemsWon.push(reward.junkItem);
				waifuShopPoolsWon.push(...rollWaifuShopDrops(roll.isDiamond));
			} else if (roll.isPartial) {
				const reward = rollSingleReward(true, false, rewardRates);
				totalCoinsWon += reward.coins;
				totalBaitsWon += reward.baits;
				totalJardimCoinsWon += reward.jardimCoins;
				totalRunasWon += reward.runas || 0;
				totalZinthosWon += reward.zinthos || 0;
				if (reward.junkItem) junkItemsWon.push(reward.junkItem);
				if (reward.cashbackPercent) partialCashbackPercents.push(reward.cashbackPercent);
			}
		}

		// Credita moedas de slots
		if (totalCoinsWon > 0) {
			const coinMult = GameEventService.getMultiplier("slots", "moedas");
			if (coinMult > 1) {
				totalCoinsWon = Math.max(1, Math.round(totalCoinsWon * coinMult));
			}
			userData.coins = Math.min((userData.coins || 0) + totalCoinsWon, MAX_STORED_COINS);
			await savePrize(userId, `${totalCoinsWon} Moedinhas`, "bom");
		}

		// Credita iscas de pesca (se estourar o teto, soma as Runas ao totalRunasWon para extrato único)
		let baitResult = null;
		if (totalBaitsWon > 0) {
			const baitMult = GameEventService.getMultiplier("slots", "iscas");
			if (baitMult > 1) {
				totalBaitsWon = Math.max(1, Math.round(totalBaitsWon * baitMult));
			}
			baitResult = await FishingGame.addBaits(userId, totalBaitsWon, {
				source: "slots_prize",
				deferBankCredit: true
			});
			if (baitResult?.runas > 0) {
				totalRunasWon += baitResult.runas;
			}
			if (baitResult?.overflow > 0 && baitResult.added === 0) {
				await savePrize(
					userId,
					`${totalBaitsWon} Iscas (viraram ${baitResult.runas} ᚱ no teto)`,
					"bom"
				);
			} else {
				await savePrize(userId, `${totalBaitsWon} Iscas`, "bom");
			}
		}

		// Credita buffs de pesca (se estourar o teto de capacidade, soma as Runas ao totalRunasWon usando o valor do item)
		let buffOverflowRunas = 0;
		for (const buff of totalBuffsWon) {
			const buffResult = await FishingGame.addBuff(userId, buff, false, {
				source: "slots_prize",
				deferBankCredit: true,
				valueByItem: true
			});
			if (buffResult?.runas > 0) {
				buffOverflowRunas += buffResult.runas;
				totalRunasWon += buffResult.runas;
			}
			await savePrize(userId, buff.originalName || "Buff de Pesca", "bom");
		}

		// Credita moedas do jardim e sacolas do coveiro
		let allOpenedSeeds = null;
		if (totalJardimCoinsWon > 0 || totalJardimBagsWon > 0) {
			const farmFortuneMult = GameEventService.getMultiplier("fazenda", "fortuna");
			if (farmFortuneMult > 1 && totalJardimCoinsWon > 0) {
				totalJardimCoinsWon = Math.max(1, Math.round(totalJardimCoinsWon * farmFortuneMult));
			}
			try {
				const ShadowGardenClient = require("../services/ShadowGardenClient");
				const jardimClient = new ShadowGardenClient();
				if (totalJardimCoinsWon > 0) {
					await jardimClient.adminGive(userId, {
						coins: totalJardimCoinsWon,
						reason: "slots_prize"
					});
				}
				if (totalJardimBagsWon > 0) {
					allOpenedSeeds = openSacolasDoCoveiro(totalJardimBagsWon);
					for (const seedId of Object.keys(allOpenedSeeds)) {
						await jardimClient.adminGive(userId, {
							itemId: seedId,
							amount: allOpenedSeeds[seedId].count,
							reason: "slots_sacola"
						});
					}
				}
				const jardimPrizeLabel =
					totalJardimBagsWon > 0
						? `${totalJardimCoinsWon} Petalitas + ${totalJardimBagsWon} Sacolas`
						: `${totalJardimCoinsWon} Petalitas`;
				await savePrize(userId, jardimPrizeLabel, "bom");
			} catch (jardimErr) {
				logger.warn(`[slots] Falha ao entregar prêmio do Jardim: ${jardimErr.message}`);
			}
		}

		// Credita Runas no RavenaBank
		if (totalRunasWon > 0) {
			try {
				const BankService = require("../services/BankService");
				await BankService.creditRunas(userId, totalRunasWon, {
					recordTransaction: true,
					source: "slots_prize"
				});
				await savePrize(userId, `${totalRunasWon} Runas`, "bom");
			} catch (rErr) {
				logger.warn(`[slots] Falha ao entregar Runas: ${rErr.message}`);
			}
		}

		// Credita Zinthos (caso haja remanescente)
		if (totalZinthosWon > 0) {
			try {
				const WaifuCommands = require("./WaifuCommands");
				if (typeof WaifuCommands.grantZinthos === "function") {
					await WaifuCommands.grantZinthos(userId, totalZinthosWon, { source: "SLOTS_PRIZE" });
				}
				await savePrize(userId, `${totalZinthosWon} Zinthos`, "bom");
			} catch (zErr) {
				logger.warn(`[slots] Falha ao entregar Zinthos: ${zErr.message}`);
			}
		}

		telemetry.setAttrs({
			"ravena.slots.runas_won": totalRunasWon,
			"ravena.slots.zinthos_won": totalZinthosWon,
			"ravena.slots.petalitas_won": totalJardimCoinsWon
		});

		// Credita Tickets de Waifus
		if (totalTicketsWon > 0) {
			try {
				const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
				await ShadowGardenBonusService.addWaifuBonus(userId, { rolls: totalTicketsWon });
				await savePrize(userId, `${totalTicketsWon} Tickets de Waifu`, "bom");
			} catch (tErr) {
				logger.warn(`[slots] Falha ao entregar Tickets de Waifu: ${tErr.message}`);
			}
		}

		// Credita itens bônus da Loja do Waifuletes (bordas, backgrounds, dados, areias)
		const waifuShopGranted = [];
		if (waifuShopPoolsWon.length > 0) {
			try {
				const WaifuCommands = require("./WaifuCommands");
				if (typeof WaifuCommands.grantRandomShopItem === "function") {
					for (const poolType of waifuShopPoolsWon) {
						try {
							const granted = await WaifuCommands.grantRandomShopItem(userId, poolType, {
								source: hasDiamondJackpot ? "slots_jackpot" : "slots_prize",
								groupId: message.group || userId,
								userName,
								convertOverflowToZinthos: true
							});
							if (granted && (granted.granted > 0 || granted.convertedZinthos > 0)) {
								waifuShopGranted.push(granted);
								const prizeLabel =
									granted.convertedZinthos > 0
										? `Loja Waifuletes: ${granted.itemName} (convertido em +${granted.convertedZinthos} Zinthos)`
										: `Loja Waifuletes: ${granted.itemName}`;
								await savePrize(userId, prizeLabel, "bom");
							}
						} catch (itemErr) {
							logger.warn(
								`[slots] Falha ao entregar item da Loja Waifuletes (${poolType}): ${itemErr.message}`
							);
						}
					}
				}
			} catch (shopErr) {
				logger.warn(
					`[slots] Falha ao carregar WaifuCommands para drop da loja: ${shopErr.message}`
				);
			}
			if (waifuShopGranted.length > 0) {
				telemetry.setAttrs({ "ravena.slots.waifu_shop_items_won": waifuShopGranted.length });
			}
		}

		// Salva itens de lixo
		for (const junk of junkItemsWon) {
			await savePrize(userId, junk, "normal");
		}

		// Formata cabeçalho do resultado
		if (hasDiamondJackpot) {
			resultMessage += `${actionPrefix}💎 *JACKPOT LENDÁRIO DE DIAMANTES! (Prêmios QUINTUPLICADOS!)* 💎\n\n`;
		} else if (totalWins > 0) {
			const winMsg = WIN_MESSAGES[Math.floor(Math.random() * WIN_MESSAGES.length)];
			resultMessage += `${actionPrefix}🎊 *${winMsg}* 🎊\n\n`;
		} else {
			resultMessage += `${actionPrefix}✨ *Vitória Parcial! Você acertou 2 símbolos e garantiu cashback!* ✨\n\n`;
		}

		resultMessage += `🎁 *Resumo dos Prêmios Conquistados:*\n`;
		if (totalCoinsWon > 0) resultMessage += `• 🪙 *+${totalCoinsWon} Moedinhas do Slots*\n`;
		if (totalBaitsWon > 0) {
			if (baitResult && baitResult.overflow > 0) {
				const runasFmt =
					typeof FishingGame.formatRunas === "function"
						? FishingGame.formatRunas(baitResult.runas)
						: `${baitResult.runas} ᚱ`;
				if (baitResult.added > 0) {
					resultMessage += `• 🎣 *+${baitResult.added} Iscas de Pesca* _(teto de ${FishingGame.BAITS_HARD_CAP} iscas: ${baitResult.overflow} viraram ${runasFmt} no RavenaBank)_\n`;
				} else {
					resultMessage += `• 🎣 *+${totalBaitsWon} Iscas de Pesca* ➔ _Teto de ${FishingGame.BAITS_HARD_CAP} atingido! Convertidas em ${runasFmt} no RavenaBank_\n`;
				}
			} else {
				resultMessage += `• 🎣 *+${totalBaitsWon} Iscas de Pesca*\n`;
			}
		}
		if (totalBuffsWon.length > 0) {
			const buffGroups = groupRepeated(totalBuffsWon, (b) => `${b.originalName}||${b.description}`);
			resultMessage += `• 🛠️ *Buffs de Pesca (${totalBuffsWon.length}):*\n`;
			for (const group of buffGroups) {
				const buff = group.item;
				resultMessage += `  - ${group.count}x ${buff.emoji} *${buff.originalName}:* _${buff.description || "Aprimoramento de Pesca"}_\n`;
			}
			if (buffOverflowRunas > 0) {
				resultMessage += `  _Teto de capacidade atingido: +${buffOverflowRunas.toLocaleString("pt-BR")} ᚱ somadas ao prêmio em Runas._\n`;
			}
		}
		if (totalJardimCoinsWon > 0 || totalJardimBagsWon > 0) {
			let jDesc = `• 🌸 *+${totalJardimCoinsWon.toLocaleString("pt-BR")} Petalitas (Moedas do Jardim)*`;
			if (totalJardimBagsWon > 0) {
				jDesc += ` e *${totalJardimBagsWon} Sacola${totalJardimBagsWon > 1 ? "s" : ""} do Coveiro*`;
				if (allOpenedSeeds && Object.keys(allOpenedSeeds).length > 0) {
					const seedParts = Object.values(allOpenedSeeds).map((s) => `${s.count}x ${s.name}`);
					jDesc += `\n  _Drops das sacolas: ${seedParts.join(", ")}_`;
				}
			}
			resultMessage += `${jDesc}\n`;
		}
		if (totalRunasWon > 0) {
			resultMessage += `• ᚱ *+${totalRunasWon.toLocaleString("pt-BR")} Runas no RavenaBank*\n`;
		}
		if (totalZinthosWon > 0) {
			resultMessage += `• 💜 *+${totalZinthosWon.toLocaleString("pt-BR")} Zinthos*\n`;
		}
		if (totalTicketsWon > 0) {
			resultMessage += `• 🎫 *+${totalTicketsWon} Ticket${totalTicketsWon > 1 ? "s" : ""} de Waifus*\n`;
		}
		if (waifuShopGranted.length > 0) {
			const shopGroups = groupRepeated(
				waifuShopGranted,
				(g) => `${g.itemId || g.itemName}||${g.convertedZinthos > 0 ? "conv" : "inv"}`
			);
			for (const grp of shopGroups) {
				const g = grp.item;
				const icon =
					g.itemId === "dice_pack"
						? "🎲"
						: g.itemId === "sands_of_time"
							? "⏳"
							: g.category === "BACKGROUND"
								? "🎨"
								: "🖼️";
				const qtyPrefix = grp.count > 1 ? `${grp.count}x ` : "";
				if (g.convertedZinthos > 0) {
					const totalConv = g.convertedZinthos * grp.count;
					resultMessage += `• ${icon} *Loja Waifuletes:* ${qtyPrefix}*${g.itemName}* _(inventário cheio ➔ +${totalConv.toLocaleString("pt-BR")} 💜 Zinthos)_\n`;
				} else {
					resultMessage += `• ${icon} *Loja Waifuletes:* ${qtyPrefix}*${g.itemName}* _(adicionado ao inventário)_\n`;
				}
			}
		}
		if (junkItemsWon.length > 0) {
			const junkGroups = groupRepeated(junkItemsWon, (junk) => junk);
			const junkDesc = junkGroups.map((g) => (g.count > 1 ? `${g.count}x ${g.item}` : g.item));
			resultMessage += `• 🗑️ *Lixo de Colecionador:* ${junkDesc.join(", ")}\n`;
		}
	} else {
		const loseMsg =
			rollsCount > 1
				? MULTI_LOSE_MESSAGES[Math.floor(Math.random() * MULTI_LOSE_MESSAGES.length)]
				: LOSE_MESSAGES[Math.floor(Math.random() * LOSE_MESSAGES.length)];
		resultMessage += `${actionPrefix}❌ ${loseMsg}`;
	}

	resultMessage += `\n\n> 🪙 Moedinhas: ${formatCoinsBalance(userData.coins)}`;

	const eventBanner = GameEventService.getEventBanner("slots");
	if (eventBanner) {
		resultMessage += eventBanner;
	}

	await saveUserData(userData);

	const mentionsList = [userId];
	if (targetJid && !mentionsList.includes(targetJid)) {
		mentionsList.push(targetJid);
	}

	return new ReturnMessage({
		chatId,
		content: resultMessage,
		options: {
			quotedMessageId: message.origin?.id?._serialized,
			goReply: message.origin,
			mentions: mentionsList
		}
	});
}

/**
 * Exibe a tabela de probabilidades, prêmios e regras do caça-coisas
 */
async function slotsHelpCommand(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	const sub = Array.isArray(args) && args.length > 0 ? args[0].toLowerCase() : "";
	if (sub === "historico" || sub === "history" || sub === "meus") {
		return await slotsPrizesCommand(bot, message, args, group);
	}

	const BankService = require("../services/BankService");
	const rates = await BankService.getCurrentRatesSafe();
	const ranges = getSlotsCurrencyRanges(rates);
	const fmt = (n) => Number(n || 0).toLocaleString("pt-BR");

	// Saldo do autor também na ajuda/info (fail-soft: sem ele a tabela segue).
	let balanceHeader = "";
	try {
		const userData = await fetchSlotsCoinBalance(message.author);
		const coins = userData.coins || 0;
		balanceHeader = `🪙 *Suas moedinhas:* ${formatCoinsBalance(coins)}`;
		if (coins < MAX_COINS) {
			const nextRegen = getNextCoinRegenTime(userData);
			balanceHeader += `\n⏳ *Próxima moedinha em:* ${formatTimeString(nextRegen.secondsUntilNextCoin)}`;
		}
		balanceHeader += "\n\n";
	} catch (balanceErr) {
		logger.debug(`[slotsHelpCommand] Saldo não exibido na ajuda: ${balanceErr.message}`);
	}

	const helpMessage = `${balanceHeader}🎰 *TABELA DE PROBABILIDADES E PRÊMIOS — CAÇA-COISAS* 🎰

🎯 *Probabilidades por Giro:*
• 🏆 *Jackpot (3 símbolos iguais):* 1% (1 em 100 giros)
• 💎 *Jackpot Lendário (3x 💎):* 0,1% (1 em 1.000 giros) — *QUINTUPLICA O PRÊMIO!*
• 🥈 *Vitória Parcial (2 símbolos iguais):* 27% — *Ganha de 5% a 10% de cashback do prêmio numérico sorteado*
• ❌ *Derrota (3 diferentes):* 72%

🎁 *Tabela de Prêmios por Vitória:*
• 🗑️ *10%* — Lixo (1 item inútil de colecionador)
• 🪙 *20%* — 10 a 80 Moedinhas do Slots
• 🎣 *20%* — 5 a 25 Iscas de Pesca + 1 Buff Aleatório
• 🎣 *15%* — 15 a 50 Iscas de Pesca + 2 a 5 Buffs Aleatórios (com descrição de efeitos)
• 🌾 *20%* — 300 a 2.500 Petalitas (Moedas do Jardim) + 1 a 5 Sacolas do Coveiro
• 💰 *15%* — Moeda aleatória (1/3 cada) + 3 Tickets de Waifus:
  - ᚱ ${fmt(ranges.tier1.runas.min)} a ${fmt(ranges.tier1.runas.max)} Runas
  - 💜 ${fmt(ranges.tier1.zinthos.min)} a ${fmt(ranges.tier1.zinthos.max)} Zinthos _(cotação atual +10%, ${SLOTS_ZINTHOS_MULTIPLIER}x)_
  - 🌸 ${fmt(ranges.tier1.petalitas.min)} a ${fmt(ranges.tier1.petalitas.max)} Petalitas _(cotação atual +10%)_
• 💰 *10%* — Moeda aleatória (1/3 cada) + 5 Tickets de Waifus:
  - ᚱ ${fmt(ranges.tier2.runas.min)} a ${fmt(ranges.tier2.runas.max)} Runas
  - 💜 ${fmt(ranges.tier2.zinthos.min)} a ${fmt(ranges.tier2.zinthos.max)} Zinthos _(cotação atual +10%, ${SLOTS_ZINTHOS_MULTIPLIER}x)_
  - 🌸 ${fmt(ranges.tier2.petalitas.min)} a ${fmt(ranges.tier2.petalitas.max)} Petalitas _(cotação atual +10%)_

🛍️ *Drops Bônus da Loja Waifuletes (em vitórias cheias):*
• 🖼️ *30%* — 1 Borda aleatória de personagem
• 🎨 *5%* — 1 Background de harém (sólido, gradiente ou texturizado)
• ✨ *1%* — 1 Background Animado raro
• 💎 *No Jackpot Lendário (3x 💎), também pode ganhar:*
  - 🎲 *50%* — 1 Jogo de Dados (+9 rolls)
  - ⏳ *5%* — 1 Areias do Tempo (reseta cooldowns de casamento)

⚙️ *Regras e Funcionamento:*
• 🪙 *Custo:* 1 moedinha por giro.
• 🎰 *Giros por comando:* até ${MAX_ROLLS_PER_COMMAND} (\`!slots <quantidade>\` ou \`!slots tudo\`). Só os giros que premiaram são listados; o restante vira "E mais N...".
• ⏳ *Recarga passiva:* 1 moedinha a cada 1 minuto e 30 segundos (acumula até ${MAX_COINS} passivas).
• 🥈 *Vitória Parcial (2 símbolos):* Concede de 5% a 10% (aleatório) de moedas, iscas, Runas, Zinthos ou Petalitas (arredondado para baixo, mín. 1). Se cair lixo, entrega 1. Itens, buffs e tickets não entram na vitória parcial.
• 📜 Para consultar seu histórico de prêmios pessoais: \`!slots-historico\` ou \`!slots-premios historico\`
• 🪙 Para ver suas moedinhas sem girar: \`!slots-coin\` ou \`!slots-c\``;

	return new ReturnMessage({
		chatId,
		content: helpMessage
	});
}

/**
 * Lista prêmios ganhos
 */
async function slotsPrizesCommand(bot, message, args, group) {
	const userId = message.author;
	const chatId = message.group ?? message.author;

	const prizes = await database.dbAll(
		dbName,
		"SELECT * FROM slots_prizes WHERE user_id = ? ORDER BY timestamp DESC LIMIT 20",
		[userId]
	);

	if (!prizes || prizes.length === 0) {
		return new ReturnMessage({
			chatId,
			content: "🎰 Nenhum prêmio registrado no seu baú ainda. Tenta a sorte no `!slots`!"
		});
	}

	let msg = `🏆 *SEUS PRÊMIOS* 🏆\n\n`;
	prizes.forEach((p) => {
		const date = new Date(p.timestamp).toLocaleString("pt-BR");
		const emoji = p.prize_type === "bom" ? "🌟" : "🗑️";
		msg += `${emoji} *${p.prize_name}* - _${date}_\n`;
	});

	return new ReturnMessage({
		chatId,
		content: msg
	});
}

/**
 * Retorna o saldo atualizado de moedas do usuário (com regeneração por tempo)
 * @param {string} userId
 * @returns {Promise<number>}
 */
async function getUserCoins(userId) {
	userId = `${userId}`.replace(/\D/g, "");
	let userData = await getUserData(userId);
	userData = regenerateCoins(userData);
	await saveUserData(userData);
	return userData.coins || 0;
}

/**
 * Saldo efetivo de moedinhas pós-regen (mesmo caminho de getUserCoins),
 * persistindo a regen calculada. Retorna os dados do usuário.
 */
async function fetchSlotsCoinBalance(userId) {
	let userData = await getUserData(userId);
	userData = regenerateCoins(userData);
	await saveUserData(userData);
	return userData;
}

/**
 * Consulta avulsa de moedinhas: saldo pós-regen, próxima moedinha
 * (só abaixo do teto passivo) e totais de giros/vitórias, sem gastar giro.
 */
async function slotsCoinsCommand(bot, message, args, group) {
	try {
		const chatId = message.group ?? message.author;
		const userData = await fetchSlotsCoinBalance(message.author);
		const coins = userData.coins || 0;

		telemetry.setAttrs({
			"ravena.slots.coins": coins,
			"ravena.slots.total_plays": userData.total_plays || 0,
			"ravena.slots.total_wins": userData.total_wins || 0,
			"ravena.slots.below_passive_cap": coins < MAX_COINS ? 1 : 0
		});

		let msg = `🎰 *CAÇA-COISAS — Suas Moedinhas* 🎰\n\n🪙 *Moedinhas:* ${formatCoinsBalance(coins)}\n`;
		if (coins < MAX_COINS) {
			const nextRegen = getNextCoinRegenTime(userData);
			msg += `⏳ *Próxima moedinha em:* ${formatTimeString(nextRegen.secondsUntilNextCoin)}\n`;
		}
		msg += `🎲 *Giros:* ${userData.total_plays || 0}  •  🏆 *Vitórias:* ${userData.total_wins || 0}\n\n> Para girar: \`!slots\` • Prêmios: \`!slots-premios\``;

		return new ReturnMessage({ chatId, content: msg });
	} catch (error) {
		logger.error("Erro ao mostrar moedinhas do slots:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Falha ao consultar suas moedinhas. Tenta de novo em instantes!"
		});
	}
}

/**
 * Adiciona moedinhas a um usuário (usado por outros módulos)
 * @param {string} userId - ID ou telefone do usuário
 * @param {number} amount - Quantidade de moedas
 * @param {boolean} [isBonus=false] - Mantido para compatibilidade
 */
async function addCoins(userId, amount, isBonus = false) {
	userId = `${userId}`.replace(/\D/g, "");
	let userData = await getUserData(userId);
	userData = regenerateCoins(userData);
	userData.coins = Math.min((userData.coins || 0) + amount, MAX_STORED_COINS);
	await saveUserData(userData);
	return userData;
}

const EMOJIS_RANKING = ["", "🥇", "🥈", "🥉", "🐅", "🐆", "🦌", "🐐", "🐏", "🐓", "🐇"];

/**
 * Mostra ranking do caça-coisas no grupo
 */
async function slotsRankingCommand(bot, message, args, group) {
	try {
		if (!message.group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "🎰 O ranking do Caça-coisas só pode ser visto em grupos."
			});
		}

		const groupId = message.group;

		// Ranking de Vencedores (mais vitórias)
		const winnersRanking = await database.dbAll(
			dbName,
			`SELECT user_name, total_wins
             FROM slots_group_stats
             WHERE group_id = ? AND total_wins > 0
             ORDER BY total_wins DESC
             LIMIT 10`,
			[groupId]
		);

		// Ranking de Perdedores (mais jogadas sem vitória)
		const losersRanking = await database.dbAll(
			dbName,
			`SELECT user_name, (total_plays - total_wins) as losses
             FROM slots_group_stats
             WHERE group_id = ? AND losses > 0
             ORDER BY losses DESC
             LIMIT 10`,
			[groupId]
		);

		if (winnersRanking.length === 0 && losersRanking.length === 0) {
			return new ReturnMessage({
				chatId: groupId,
				content:
					"🎰 Ninguém girou o caça-coisas neste grupo ainda. Usa *!slots* pra estrear o placar!"
			});
		}

		let mensagem = `🎰 *Rankings Caça-coisas - ${group.name || "Grupo"}* 🏆\n\n`;

		if (winnersRanking.length > 0) {
			mensagem += "🍀 *Top Vencedores (Vitórias)*\n";
			winnersRanking.forEach((jogador, index) => {
				const emoji = index < EMOJIS_RANKING.length ? EMOJIS_RANKING[index + 1] : "";
				mensagem += `  ${emoji} ${index + 1}°: ${jogador.total_wins} - ${jogador.user_name || "Desconhecido"}\n`;
			});
			mensagem += "\n";
		}

		if (losersRanking.length > 0) {
			mensagem += "🤡 *Ranking de Jogadas sem Vitória (Perdedores)*\n";
			losersRanking.forEach((jogador, index) => {
				const medal =
					index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `${index + 1}.`;
				mensagem += `  ${medal} ${jogador.losses} perdas - ${jogador.user_name || "Desconhecido"}\n`;
			});
		}

		return new ReturnMessage({
			chatId: groupId,
			content: mensagem
		});
	} catch (error) {
		logger.error("Erro ao mostrar ranking do slots:", error);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Falha ao carregar o ranking do Caça-coisas. Tenta de novo em instantes!"
		});
	}
}

const commands = [
	new Command({
		name: "slots",
		cooldown: 20,
		description: "Joga o caça-coisas",
		category: "jogos",
		reactions: { after: "🎰", error: "❌" },
		method: slotsCommand
	}),
	new Command({
		name: "slots-premios",
		aliases: ["slots-info"],
		description: "Mostra tabela de prêmios e probabilidades do caça-coisas",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🏆", error: "❌" },
		method: slotsHelpCommand
	}),
	new Command({
		name: "slots-coin",
		aliases: ["slots-c", "slots-coins", "slots-moedas"],
		hiddenAliases: ["slots-moedas"],
		description: "Mostra quantas moedinhas de slots você tem",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🪙", error: "❌" },
		method: slotsCoinsCommand
	}),
	new Command({
		name: "slots-historico",
		description: "Lista seus prêmios conquistados no caça-coisas",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "📜", error: "❌" },
		method: slotsPrizesCommand
	}),
	new Command({
		name: "slots-ranking",
		description: "Mostra o ranking de vitórias do caça-coisas no grupo",
		category: "jogos",
		cooldown: 20,
		reactions: { after: "🏆", error: "❌" },
		method: slotsRankingCommand
	})
];

const helper = {
	about: "Jogo de caça-níqueis (Slots / Caça-Coisas) com moedas e prêmios colecionáveis",
	implementation:
		"Simula rolos de caça-níqueis com combinações premiadas, controle de moedas por usuário e inventário de prêmios",
	tags: "slots,caca niquel,cassino,jogos,premios,moedas,sorte",
	cmds: [
		{
			cmd: "!slots [quantidade]",
			desc: "Gira a máquina de caça-níqueis (opcional: quantidade de 1 a 500, ou 'tudo')",
			usage: ["!slots", "!slots 5", "!slots 500", "!slots tudo"],
			category: "jogos"
		},
		{
			cmd: "!slots-premios",
			desc: "Mostra a tabela de probabilidades, prêmios e regras do caça-coisas",
			usage: ["!slots-premios", "!slots-info"],
			category: "jogos"
		},
		{
			cmd: "!slots-coin",
			desc: "Mostra quantas moedinhas de slots você tem, sem girar",
			usage: ["!slots-coin", "!slots-c", "!slots-coins"],
			category: "jogos"
		},
		{
			cmd: "!slots-historico",
			desc: "Exibe a sua coleção de prêmios conquistados no caça-níqueis",
			usage: ["!slots-historico", "!slots-premios historico"],
			category: "jogos"
		},
		{
			cmd: "!slots-ranking",
			desc: "Exibe o ranking dos maiores vencedores do caça-níqueis",
			usage: ["!slots-ranking"],
			category: "jogos"
		}
	]
};

/**
 * Obtém os dados da semana do Slots para o resumo semanal
 * @param {number} sinceMs
 * @returns {Promise<Array<Object>>}
 */
async function getWeeklySlotsStats(sinceMs) {
	try {
		const rows = await database.dbAll(
			dbName,
			`SELECT user_id,
			        MAX(user_name) as user_name,
			        SUM(CASE WHEN is_win = 1 THEN 1 ELSE 0 END) as wins,
			        COUNT(*) as plays,
			        SUM(coins_spent) as coins_spent
			 FROM slots_history
			 WHERE timestamp >= ?
			   AND user_id NOT LIKE 'user_%'
			   AND user_id NOT IN ('user1', 'user2')
			   AND group_id != '123@g.us'
			   AND group_id NOT LIKE 'test_%'
			 GROUP BY user_id
			 HAVING wins > 0
			 ORDER BY wins DESC, plays ASC
			 LIMIT 10`,
			[sinceMs]
		);
		const mostUnlucky = await database.dbGet(
			dbName,
			`SELECT user_id,
			        MAX(user_name) as user_name,
			        SUM(coins_spent) as coins_spent,
			        COUNT(*) as plays
			 FROM slots_history
			 WHERE timestamp >= ?
			   AND user_id NOT LIKE 'user_%'
			   AND user_id NOT IN ('user1', 'user2')
			   AND group_id != '123@g.us'
			   AND group_id NOT LIKE 'test_%'
			 GROUP BY user_id
			 HAVING SUM(CASE WHEN is_win = 1 THEN 1 ELSE 0 END) = 0
			 ORDER BY coins_spent DESC
			 LIMIT 1`,
			[sinceMs]
		);
		const result = (rows || [])
			.filter((r) => (Number(r.wins) || 0) > 0)
			.map((r) => ({
				user_id: r.user_id,
				user_name: r.user_name || "Jogador",
				wins: Number(r.wins) || 0,
				plays: Number(r.plays) || 0,
				coins_spent: Number(r.coins_spent) || 0
			}));
		if (mostUnlucky && (Number(mostUnlucky.coins_spent) || 0) > 0) {
			result.mostUnlucky = {
				user_name: mostUnlucky.user_name || "Jogador",
				coins_spent: Number(mostUnlucky.coins_spent) || 0,
				plays: Number(mostUnlucky.plays) || 0
			};
		}
		return result;
	} catch (error) {
		logger.error("Erro ao buscar estatísticas semanais de Slots:", error);
		return [];
	}
}

module.exports = {
	helper,
	commands,
	addCoins,
	getUserCoins,
	getWeeklySlotsStats,
	openSacolasDoCoveiro,
	buildRollsBlock,
	rollSingleReward,
	rollWaifuShopDrops,
	SLOTS_WAIFU_SHOP_DROPS,
	getSlotsCurrencyRanges,
	MAX_COINS,
	COIN_REGEN_TIME,
	MAX_STORED_COINS,
	MAX_ROLLS_PER_COMMAND
};
