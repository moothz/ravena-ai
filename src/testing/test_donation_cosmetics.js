/**
 * Testes de guard-unit — cosméticos de doação (backgrounds + bordas Waifuletes).
 *
 * Roda no host ou no container sem bot nem API:
 *   node src/testing/test_donation_cosmetics.js
 *
 * Cobre: faixas de probabilidade das bordas, sorteio determinístico, marcos de
 * background (limite 1 por pessoa), replay do histórico, fallback sem histórico,
 * resumo textual e o hook de awardDonorBonuses (dry-run) + formatBonusMessage.
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const DonationCosmeticsService = require("../services/DonationCosmeticsService");
const DonorBonusService = require("../services/DonorBonusService");

let passed = 0;
function ok(name, fn) {
	try {
		fn();
		passed++;
		console.log(`  ✅ ${name}`);
	} catch (err) {
		console.error(`  ❌ ${name}: ${err.message}`);
		process.exitCode = 1;
	}
}
async function okAsync(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`  ✅ ${name}`);
	} catch (err) {
		console.error(`  ❌ ${name}: ${err.message}`);
		process.exitCode = 1;
	}
}

// rng falso controlado
const rngAlways = (v) => () => v;

console.log("1. borderTierOdds — faixas por total");
ok("total 0 → 100% nv1", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(0), { 1: 1 });
});
ok("total 50 (limite da faixa 1) → 100% nv1", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(50), { 1: 1 });
});
ok("total 55 → 80% nv2 / 20% nv1", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(55), {
		2: 0.8,
		1: 0.2
	});
});
ok("total 100 (limite da faixa 2) → 80% nv2 / 20% nv1", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(100), {
		2: 0.8,
		1: 0.2
	});
});
ok("total 105 → 70% nv3 / 15% nv2 / 15% nv1", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(105), {
		3: 0.7,
		2: 0.15,
		1: 0.15
	});
});
ok("total 9999 → mesma faixa 3", () => {
	assert.deepStrictEqual(DonationCosmeticsService.borderTierOdds(9999), {
		3: 0.7,
		2: 0.15,
		1: 0.15
	});
});

console.log("2. rollBorderTier — corte das probabilidades");
ok("total 40, qualquer rng → nv1", () => {
	for (const v of [0, 0.25, 0.5, 0.75, 0.999]) {
		assert.strictEqual(DonationCosmeticsService.rollBorderTier(40, rngAlways(v)), 1);
	}
});
ok("total 60: rng<0.8 → nv2; rng≥0.8 → nv1", () => {
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(60, rngAlways(0.0)), 2);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(60, rngAlways(0.79)), 2);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(60, rngAlways(0.8)), 1);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(60, rngAlways(0.999)), 1);
});
ok("total 110: rng<0.7 → nv3; <0.85 → nv2; resto → nv1", () => {
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.0)), 3);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.69)), 3);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.7)), 2);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.84)), 2);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.85)), 1);
	assert.strictEqual(DonationCosmeticsService.rollBorderTier(110, rngAlways(0.999)), 1);
});
ok("borda sorteada pertence ao pool do tier", () => {
	const pools = DonationCosmeticsService.BORDER_POOLS;
	for (const v of [0.1, 0.3, 0.5, 0.7, 0.9]) {
		const b = DonationCosmeticsService.rollBorder(110, rngAlways(v));
		const names = pools[b.tier].map((p) => p.itemId);
		assert.ok(names.includes(b.itemId), `itemId ${b.itemId} fora do pool nv${b.tier}`);
		assert.ok(b.name && b.tier >= 1 && b.tier <= 3);
	}
});

console.log("3. backgroundsCrossed — marcos e limite de 1 por pessoa");
ok("total 300 do zero → os 8 marcos", () => {
	const crossed = DonationCosmeticsService.backgroundsCrossed(0, 300);
	assert.strictEqual(crossed.length, 8);
	assert.deepStrictEqual(
		crossed.map((c) => c.min),
		[30, 50, 80, 120, 150, 200, 250, 300]
	);
});
ok("de 50 para 80 → só o marco 80", () => {
	const crossed = DonationCosmeticsService.backgroundsCrossed(50, 80);
	assert.deepStrictEqual(
		crossed.map((c) => c.min),
		[80]
	);
});
ok("de 300 para 300 → nenhum (limite 1 por pessoa já atingido)", () => {
	assert.deepStrictEqual(DonationCosmeticsService.backgroundsCrossed(300, 300), []);
});
ok("total 29 → nenhum marco", () => {
	assert.deepStrictEqual(DonationCosmeticsService.backgroundsCrossed(0, 29), []);
});

console.log("4. planCosmetics — blocos de borda, replay e fallback");
ok("R$ 25 do zero → 5 bordas nv1, sem background", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 25, [], rngAlways(0.5));
	assert.strictEqual(plan.borders.length, 5);
	assert.strictEqual(plan.backgrounds.length, 0);
	assert.ok(plan.borders.every((b) => b.totalAtRoll === 25 && b.tier === 1));
});
ok("R$ 120 do zero → 4 backgrounds + 24 bordas", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 120, [], rngAlways(0.5));
	assert.deepStrictEqual(
		plan.backgrounds.map((b) => b.min),
		[30, 50, 80, 120]
	);
	assert.strictEqual(plan.borders.length, 24);
});
ok("de R$ 50 para R$ 120 → 2 backgrounds + 14 bordas (blocos 11-24)", () => {
	const plan = DonationCosmeticsService.planCosmetics(50, 120, [], rngAlways(0.5));
	assert.deepStrictEqual(
		plan.backgrounds.map((b) => b.min),
		[80, 120]
	);
	assert.strictEqual(plan.borders.length, 14);
	assert.strictEqual(plan.borders[0].blockIndex, 11);
	assert.strictEqual(plan.borders[plan.borders.length - 1].blockIndex, 24);
});
ok("replay do histórico: blocos rolados pela faixa do total no momento", () => {
	// Histórico: R$ 30 e depois +R$ 80 (cumulativo 110). Blocos 1-6 rolados em 30
	// (faixa nv1); blocos 7-22 rolados em 110 (faixa nv3/nv2/nv1).
	const plan = DonationCosmeticsService.planCosmetics(0, 110, [30, 110], rngAlways(0.1));
	assert.strictEqual(plan.borders.length, 22);
	const first6 = plan.borders.slice(0, 6);
	const rest = plan.borders.slice(6);
	assert.ok(
		first6.every((b) => b.totalAtRoll === 30 && b.tier === 1),
		"blocos 1-6 devem ser nv1 rolados em R$ 30"
	);
	assert.ok(
		rest.every((b) => b.totalAtRoll === 110),
		"blocos 7-22 rolados no cumulativo 110"
	);
	assert.ok(
		rest.every((b) => b.tier === 3),
		"rng 0.1 em faixa nv3 → todas nv3"
	);
});
ok("histórico parcial: blocos além do último evento rolados no total atual", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 130, [50], rngAlways(0.5));
	assert.strictEqual(plan.borders.length, 26);
	assert.strictEqual(plan.borders[9].totalAtRoll, 50);
	assert.ok(
		plan.borders.slice(10).every((b) => b.totalAtRoll === 130),
		"blocos 11-26 rolados no total atual 130"
	);
});
ok("sem histórico (fallback): tudo pela faixa do total atual", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 60, [], rngAlways(0.5));
	assert.strictEqual(plan.borders.length, 12);
	assert.ok(plan.borders.every((b) => b.totalAtRoll === 60 && b.tier === 2));
});
ok("determinismo: mesma seed → mesmo plano", () => {
	const seed = "Doador X";
	const a = DonationCosmeticsService.planCosmetics(
		0,
		150,
		[40, 150],
		DonationCosmeticsService.makeSeededRng(seed)
	);
	const b = DonationCosmeticsService.planCosmetics(
		0,
		150,
		[40, 150],
		DonationCosmeticsService.makeSeededRng(seed)
	);
	assert.deepStrictEqual(a, b);
});
ok("seeds diferentes → planos diferentes (sorteio varia)", () => {
	const a = DonationCosmeticsService.planCosmetics(
		0,
		200,
		[],
		DonationCosmeticsService.makeSeededRng("Alpha")
	);
	const b = DonationCosmeticsService.planCosmetics(
		0,
		200,
		[],
		DonationCosmeticsService.makeSeededRng("Beta")
	);
	const tiersA = a.borders.map((x) => x.tier).join(",");
	const tiersB = b.borders.map((x) => x.tier).join(",");
	assert.notStrictEqual(tiersA, tiersB);
});

console.log("5. formatCosmeticsSummary — resumo 🎨");
ok("plano com backgrounds e bordas → resumo agregado por tier", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 60, [], rngAlways(0.5));
	const summary = DonationCosmeticsService.formatCosmeticsSummary(plan);
	assert.ok(summary.startsWith("🎨 *Waifuletes:*"), summary);
	assert.ok(summary.includes("+2 backgrounds"), summary);
	assert.ok(summary.includes("Cédula Imperial") && summary.includes("Trama de Moedas"), summary);
	assert.ok(summary.includes("+12 bordas"), summary);
	assert.ok(summary.includes("12x Nv. 2"), summary);
});
ok("plano vazio → string vazia", () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 0, []);
	assert.strictEqual(DonationCosmeticsService.formatCosmeticsSummary(plan), "");
});

(async () => {
console.log("6. grantDonationCosmetics — dry-run não toca HTTP");
await okAsync("dry-run devolve plano sem conceder", async () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 80, [], rngAlways(0.5));
	const result = await DonationCosmeticsService.grantDonationCosmetics({
		cleanNumber: "5511999999999",
		donorName: "Teste",
		plan,
		dryRun: true
	});
	assert.strictEqual(result.success, false);
	assert.strictEqual(result.backgrounds.length, 3); // marcos 30, 50 e 80
	assert.strictEqual(
		result.borders.reduce((acc, b) => acc + b.count, 0),
		16
	);
});
await okAsync("sem número → erro reportado, sem concessão", async () => {
	const plan = DonationCosmeticsService.planCosmetics(0, 30, []);
	const result = await DonationCosmeticsService.grantDonationCosmetics({
		cleanNumber: "",
		donorName: "SemNúmero",
		plan
	});
	assert.strictEqual(result.success, false);
	assert.ok(result.errors.length > 0);
});

console.log("7. hook em awardDonorBonuses (dry-run) + formatBonusMessage");
await okAsync("doador novo em R$ 120 → cosméticos no plano e no bonusMsg", async () => {
	const donor = {
		nome: "CosmetaDoador",
		numero: "5511987654321",
		historico: [{ ts: 1, valor: 120 }],
		bonusesProcessedAmount: 0,
		runasProcessedAmount: 0,
		rollsProcessedAmount: 0,
		dailyMarryProcessedAmount: 0
	};
	const res = await DonorBonusService.awardDonorBonuses(donor, 120, 0, {
		dryRun: true
	});
	assert.strictEqual(res.success, true);
	assert.ok(res.cosmetics, "cosmetics deveria estar no retorno");
	assert.deepStrictEqual(
		res.cosmetics.backgrounds.map((b) => b.min),
		[30, 50, 80, 120]
	);
	assert.strictEqual(res.cosmetics.borders.length, 24);
	assert.ok(res.bonusMsg.includes("🎨 *Waifuletes:*"), res.bonusMsg);
	assert.ok(res.bonusMsg.includes("+4 backgrounds"), res.bonusMsg);
	assert.ok(res.bonusMsg.includes("+24 bordas"), res.bonusMsg);
});
await okAsync("doador já processado em cosméticos → sem cosméticos no plano", async () => {
	const donor = {
		nome: "CosmetaDoador2",
		numero: "5511987654322",
		historico: [{ ts: 1, valor: 120 }],
		bonusesProcessedAmount: 120,
		runasProcessedAmount: 120,
		rollsProcessedAmount: 120,
		dailyMarryProcessedAmount: 120,
		cosmeticsProcessedAmount: 120
	};
	const res = await DonorBonusService.awardDonorBonuses(donor, 120, 120, {
		dryRun: true
	});
	assert.strictEqual(res.noChanges, true);
	assert.strictEqual(res.cosmetics, undefined);
});
await okAsync("doador só com cosméticos pendentes → bonusMsg só com 🎨", async () => {
	const donor = {
		nome: "CosmetaDoador3",
		numero: "5511987654323",
		historico: [{ ts: 1, valor: 30 }],
		bonusesProcessedAmount: 30,
		runasProcessedAmount: 30,
		rollsProcessedAmount: 30,
		dailyMarryProcessedAmount: 30,
		cosmeticsProcessedAmount: 0
	};
	const res = await DonorBonusService.awardDonorBonuses(donor, 30, 30, {
		dryRun: true
	});
	assert.strictEqual(res.success, true);
	assert.ok(res.cosmetics, "cosmetics pendente de background");
	assert.deepStrictEqual(
		res.cosmetics.backgrounds.map((b) => b.min),
		[30]
	);
	assert.ok(res.bonusMsg.includes("🎨 *Waifuletes:*"), res.bonusMsg);
	assert.ok(!res.bonusMsg.includes("Bônus concedidos"), res.bonusMsg);
});
await okAsync("formatBonusMessage vazio sem delta e sem cosméticos", () => {
	assert.strictEqual(
		DonorBonusService.formatBonusMessage({
			success: true,
			delta: { deltaAmount: 0, deltaRunas: 0, deltaMythicSlots: 0, deltaBonusRolls: 0 },
			chosenItems: []
		}),
		""
	);
});

console.log(`\n${passed} teste(s) passaram.${process.exitCode ? " FALHAS!" : ""}`);
process.exit(process.exitCode || 0);
})().catch((err) => {
	console.error("Erro nos testes:", err);
	process.exit(1);
});