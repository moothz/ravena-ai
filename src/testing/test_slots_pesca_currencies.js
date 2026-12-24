"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const {
	BASE_RUNAS_PER_ZINTHOS,
	BASE_RUNAS_PER_JARDIM,
	CURRENCY_REWARD_RATE_BONUS,
	SLOTS_RUNAS_FACTOR,
	SLOTS_ZINTHOS_MULTIPLIER,
	FISHING_ZINTHOS_MULTIPLIER,
	convertRunasToCurrencyRange,
	economyParams
} = require("../services/economyConstants");
const SlotsGame = require("../functions/SlotsGame");
const FishingGame = require("../functions/FishingGame");
const WaifuCommands = require("../functions/WaifuCommands");
const ShadowGardenClient = require("../services/ShadowGardenClient");
const GameEventService = require("../services/GameEventService");

async function main() {
	console.log("=== [Teste] Zinthos e Petalitas em !slots e !pesca ===");

	assert.strictEqual(SLOTS_ZINTHOS_MULTIPLIER, 5, "Slots: Zinthos deve ser 5x");
	assert.strictEqual(FISHING_ZINTHOS_MULTIPLIER, 5, "Pesca: Bolsa de Zinthos deve ser 5x");
	assert.strictEqual(
		economyParams().slots.SLOTS_ZINTHOS_MULTIPLIER,
		5,
		"SLOTS_ZINTHOS_MULTIPLIER deve ser exposta em economyParams().slots"
	);
	assert.strictEqual(
		economyParams().pesca.FISHING_ZINTHOS_MULTIPLIER,
		5,
		"FISHING_ZINTHOS_MULTIPLIER deve ser exposta em economyParams().pesca"
	);

	// 1. Constante e fórmula de conversão (+10% sobre cotação atual)
	assert.strictEqual(CURRENCY_REWARD_RATE_BONUS, 1.1, "Bônus deve ser +10% (1.1)");
	assert.strictEqual(
		economyParams().cambio.CURRENCY_REWARD_RATE_BONUS,
		1.1,
		"CURRENCY_REWARD_RATE_BONUS deve ser exposta em economyParams().cambio"
	);

	const sampleRates = {
		runasPerZinthos: 0.2382,
		runasPerJardimCoin: 0.1119
	};

	const fishZ = convertRunasToCurrencyRange(50, 500, sampleRates.runasPerZinthos);
	assert.strictEqual(fishZ.min, Math.round((50 / 0.2382) * 1.1));
	assert.strictEqual(fishZ.max, Math.round((500 / 0.2382) * 1.1));

	const fishP = convertRunasToCurrencyRange(50, 500, sampleRates.runasPerJardimCoin);
	assert.strictEqual(fishP.min, Math.round((50 / 0.1119) * 1.1));
	assert.strictEqual(fishP.max, Math.round((500 / 0.1119) * 1.1));

	assert.throws(
		() => convertRunasToCurrencyRange(50, 500, 0),
		/Cotação inválida/,
		"Deve rejeitar cotação zero ou inválida"
	);
	console.log("✓ Fórmula convertRunasToCurrencyRange e economyConstants OK");

	// 2. Ranges do !slots com cotação atual +10% e SLOTS_RUNAS_FACTOR
	const slotsRanges = SlotsGame.getSlotsCurrencyRanges(sampleRates);
	const expectedT1Min = Math.round(600 * SLOTS_RUNAS_FACTOR);
	const expectedT1Max = Math.round(2000 * SLOTS_RUNAS_FACTOR);
	const expectedT2Min = Math.round(1600 * SLOTS_RUNAS_FACTOR);
	const expectedT2Max = Math.round(3000 * SLOTS_RUNAS_FACTOR);

	assert.deepStrictEqual(slotsRanges.tier1.runas, { min: expectedT1Min, max: expectedT1Max });
	assert.deepStrictEqual(slotsRanges.tier2.runas, { min: expectedT2Min, max: expectedT2Max });
	{
		const base = convertRunasToCurrencyRange(
			expectedT1Min,
			expectedT1Max,
			sampleRates.runasPerZinthos
		);
		assert.deepStrictEqual(slotsRanges.tier1.zinthos, {
			min: base.min * SLOTS_ZINTHOS_MULTIPLIER,
			max: base.max * SLOTS_ZINTHOS_MULTIPLIER
		});
	}
	assert.deepStrictEqual(
		slotsRanges.tier1.petalitas,
		convertRunasToCurrencyRange(expectedT1Min, expectedT1Max, sampleRates.runasPerJardimCoin)
	);
	{
		const base = convertRunasToCurrencyRange(
			expectedT2Min,
			expectedT2Max,
			sampleRates.runasPerZinthos
		);
		assert.deepStrictEqual(slotsRanges.tier2.zinthos, {
			min: base.min * SLOTS_ZINTHOS_MULTIPLIER,
			max: base.max * SLOTS_ZINTHOS_MULTIPLIER
		});
	}
	assert.deepStrictEqual(
		slotsRanges.tier2.petalitas,
		convertRunasToCurrencyRange(expectedT2Min, expectedT2Max, sampleRates.runasPerJardimCoin)
	);

	// Fallback para cotação base quando rates é null
	const fallbackRanges = SlotsGame.getSlotsCurrencyRanges(null);
	{
		const base = convertRunasToCurrencyRange(expectedT1Min, expectedT1Max, BASE_RUNAS_PER_ZINTHOS);
		assert.deepStrictEqual(fallbackRanges.tier1.zinthos, {
			min: base.min * SLOTS_ZINTHOS_MULTIPLIER,
			max: base.max * SLOTS_ZINTHOS_MULTIPLIER
		});
	}
	assert.deepStrictEqual(
		fallbackRanges.tier1.petalitas,
		convertRunasToCurrencyRange(expectedT1Min, expectedT1Max, BASE_RUNAS_PER_JARDIM)
	);
	console.log("✓ Ranges dinâmicos e fallback do SlotsGame OK");

	assert.strictEqual(SlotsGame.MAX_COINS, 10, "Teto passivo de moedas de slots deve ser 10");
	assert.strictEqual(SlotsGame.COIN_REGEN_TIME, 90, "Recarga de moeda de slots deve ser 90s");
	console.log("✓ Teto (10) e recarga (90s) de moedas de slots OK");

	// 3. Sorteio determinístico das 3 moedas nas faixas de moeda do !slots
	const origRandom = Math.random;
	try {
		// r = 0.85 * 110 = 93.5 => tier1; currencyRoll: 0.0 => runas, 0.4 => zinthos, 0.8 => petalitas
		const rollWithSeq = (seq, isPartial = false, isDiamond = false) => {
			let idx = 0;
			Math.random = () => seq[idx++ % seq.length];
			return SlotsGame.rollSingleReward(isPartial, isDiamond, sampleRates);
		};

		// Tier 1 - Runas (min)
		const rRunas = rollWithSeq([0.85, 0.0, 0.0], false, false);
		assert.strictEqual(rRunas.category, "runas_tier1_runas");
		assert.strictEqual(rRunas.runas, slotsRanges.tier1.runas.min);
		assert.strictEqual(rRunas.zinthos, 0);
		assert.strictEqual(rRunas.jardimCoins, 0);
		assert.strictEqual(rRunas.waifuTickets, 3);

		// Tier 1 - Zinthos (max)
		const rZinthos = rollWithSeq([0.85, 0.4, 0.999999], false, false);
		assert.strictEqual(rZinthos.category, "runas_tier1_zinthos");
		assert.strictEqual(rZinthos.runas, 0);
		assert.strictEqual(rZinthos.zinthos, slotsRanges.tier1.zinthos.max);
		assert.strictEqual(rZinthos.jardimCoins, 0);
		assert.strictEqual(rZinthos.waifuTickets, 3);

		// Tier 2 - Petalitas (diamond 5x)
		// r = 0.95 * 110 = 104.5 => tier2; currencyRoll: 0.8 => petalitas; valor min
		const rPetalitasDiamond = rollWithSeq([0.95, 0.8, 0.0], false, true);
		assert.strictEqual(rPetalitasDiamond.category, "runas_tier2_petalitas");
		assert.strictEqual(rPetalitasDiamond.runas, 0);
		assert.strictEqual(rPetalitasDiamond.zinthos, 0);
		assert.strictEqual(rPetalitasDiamond.jardimCoins, slotsRanges.tier2.petalitas.min * 5);
		assert.strictEqual(rPetalitasDiamond.waifuTickets, 25);

		// Vitória parcial - Zinthos (sem tickets, cashback 5% a 10%)
		// isPartial consome 1 random para cashbackPercent (0.0 => 5%), depois r=0.85 (tier1), currency=0.4 (zinthos), val=0.0 (min)
		const rPartialZ = rollWithSeq([0.0, 0.85, 0.4, 0.0], true, false);
		assert.strictEqual(rPartialZ.category, "runas_tier1_zinthos");
		assert.strictEqual(rPartialZ.waifuTickets, 0);
		assert.strictEqual(
			rPartialZ.zinthos,
			Math.max(1, Math.floor(slotsRanges.tier1.zinthos.min * 0.05))
		);
	} finally {
		Math.random = origRandom;
	}
	console.log(
		"✓ Sorteio de Runas, Zinthos e Petalitas no SlotsGame (normal, diamond e parcial) OK"
	);

	// 4. Itens de moeda no FishingGame.UPGRADES
	const carteira = FishingGame.UPGRADES.find((u) => u.effect === "bank_runas");
	const bolsaZinthos = FishingGame.UPGRADES.find((u) => u.effect === "waifu_zinthos");
	const potePetalitas = FishingGame.UPGRADES.find((u) => u.effect === "jardim_petalitas");

	assert.ok(carteira, "Carteira Furada deve continuar existindo");
	assert.ok(bolsaZinthos, "Bolsa de Zinthos deve existir em UPGRADES");
	assert.ok(potePetalitas, "Pote de Petalitas deve existir em UPGRADES");
	assert.strictEqual(
		bolsaZinthos.chance,
		carteira.chance,
		"Chance de Zinthos deve igualar Carteira Furada"
	);
	assert.strictEqual(
		potePetalitas.chance,
		carteira.chance,
		"Chance de Petalitas deve igualar Carteira Furada"
	);

	assert.deepStrictEqual(FishingGame.getFishingCurrencyRange(bolsaZinthos, sampleRates), {
		min: fishZ.min * FISHING_ZINTHOS_MULTIPLIER,
		max: fishZ.max * FISHING_ZINTHOS_MULTIPLIER
	});
	assert.deepStrictEqual(FishingGame.getFishingCurrencyRange(potePetalitas, sampleRates), fishP);
	{
		const base = convertRunasToCurrencyRange(50, 500, BASE_RUNAS_PER_ZINTHOS);
		assert.deepStrictEqual(FishingGame.getFishingCurrencyRange(bolsaZinthos, null), {
			min: base.min * FISHING_ZINTHOS_MULTIPLIER,
			max: base.max * FISHING_ZINTHOS_MULTIPLIER
		});
	}
	assert.deepStrictEqual(
		FishingGame.getFishingCurrencyRange(potePetalitas, null),
		convertRunasToCurrencyRange(50, 500, BASE_RUNAS_PER_JARDIM)
	);
	console.log("✓ Itens e ranges dinâmicos no FishingGame OK");

	// 5. Aplicação de efeito (crédito mockado sem rede) no FishingGame.applyItemEffect
	const origGrantZinthos = WaifuCommands.grantZinthos;
	const origAdminGive = ShadowGardenClient.prototype.adminGive;
	const origGetMultiplier = GameEventService.getMultiplier;

	const grantedZinthosCalls = [];
	const grantedPetalitasCalls = [];

	WaifuCommands.grantZinthos = async (uid, amount, meta) => {
		grantedZinthosCalls.push({ uid, amount, meta });
		return { success: true };
	};
	ShadowGardenClient.prototype.adminGive = async (uid, payload) => {
		grantedPetalitasCalls.push({ uid, payload });
		return { success: true };
	};
	GameEventService.getMultiplier = () => 1.0;

	try {
		const fakeUser = { userId: "5511999990001", baits: 10, buffs: [], debuffs: [] };

		const itemZ = { ...bolsaZinthos, type: "upgrade", value: 1234 };
		const resZ = await FishingGame.applyItemEffect(fakeUser, itemZ);
		assert.strictEqual(grantedZinthosCalls.length, 1);
		assert.strictEqual(grantedZinthosCalls[0].uid, "5511999990001");
		assert.strictEqual(grantedZinthosCalls[0].amount, 1234);
		assert.strictEqual(itemZ.awardedAmount, 1234);
		assert.strictEqual(itemZ.awardedUnit, "Zinthos");
		assert.ok(resZ.effectMessage.includes("Zinthos"), "Mensagem deve mencionar Zinthos");

		const itemP = { ...potePetalitas, type: "upgrade", value: 2345 };
		const resP = await FishingGame.applyItemEffect(fakeUser, itemP);
		assert.strictEqual(grantedPetalitasCalls.length, 1);
		assert.strictEqual(grantedPetalitasCalls[0].uid, "5511999990001");
		assert.strictEqual(grantedPetalitasCalls[0].payload.coins, 2345);
		assert.strictEqual(itemP.awardedAmount, 2345);
		assert.strictEqual(itemP.awardedUnit, "Petalitas");
		assert.ok(resP.effectMessage.includes("Petalitas"), "Mensagem deve mencionar Petalitas");
	} finally {
		WaifuCommands.grantZinthos = origGrantZinthos;
		ShadowGardenClient.prototype.adminGive = origAdminGive;
		GameEventService.getMultiplier = origGetMultiplier;
	}
	console.log("✓ applyItemEffect para Zinthos e Petalitas no FishingGame OK");

	console.log("=== Todos os testes passaram! ===");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
