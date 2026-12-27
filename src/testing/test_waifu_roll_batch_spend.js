process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const WaifuCommands = require("../functions/WaifuCommands");

function runTests() {
	console.log("=== Gasto de lote de rolls (feedback #166) ===");

	// Lote limpo: tudo sorteado é gasto normal.
	assert.deepStrictEqual(
		WaifuCommands.computeBatchRollSpend({ drawn: 9, refunded: 0, farmConsumed: 0 }),
		{ drawn: 9, refunded: 0, farmConsumed: 0, paid: 9 },
		"9 sorteados sem devolução/fazenda = 9 gastos"
	);

	// Devolvido (mítico/casado) não consome saldo: o reroll repõe a tentativa.
	assert.strictEqual(
		WaifuCommands.computeBatchRollSpend({ drawn: 3, refunded: 1, farmConsumed: 0 }).paid,
		2,
		"1 devolvido em 3 sorteados = 2 gastos"
	);

	// Bônus da fazenda é gratuito.
	assert.strictEqual(
		WaifuCommands.computeBatchRollSpend({ drawn: 9, refunded: 0, farmConsumed: 1 }).paid,
		8,
		"1 fazenda em 9 sorteados = 8 gastos"
	);

	// Mistura + clamp: nunca gasto negativo.
	assert.strictEqual(
		WaifuCommands.computeBatchRollSpend({ drawn: 2, refunded: 2, farmConsumed: 1 }).paid,
		0,
		"devoluções + fazenda acima dos sorteados clampam em 0"
	);
	assert.deepStrictEqual(
		WaifuCommands.computeBatchRollSpend({}),
		{ drawn: 0, refunded: 0, farmConsumed: 0, paid: 0 },
		"sem argumentos = zeros"
	);

	const line = WaifuCommands.formatBatchRollSpendLine({
		drawn: 9,
		refunded: 0,
		farmConsumed: 1,
		remaining: 1,
		max: 9
	});
	assert.ok(line.includes("*8 roll(s) gasto(s) neste lote*"), `linha deve exibir o gasto: ${line}`);
	assert.ok(line.includes("9 sorteado(s)"), "linha deve exibir sorteados");
	assert.ok(line.includes("1 bônus da fazenda"), "linha deve exibir bônus da fazenda");
	assert.ok(line.includes("Rolls restantes: *1/9*"), "linha deve exibir o restante");

	const noRemaining = WaifuCommands.formatBatchRollSpendLine({
		drawn: 3,
		refunded: 1,
		farmConsumed: 0
	});
	assert.ok(!noRemaining.includes("Rolls restantes"), "sem remaining/max não inventa restante");

	console.log("✓ computeBatchRollSpend/formatBatchRollSpendLine corretos.");
	process.exit(0);
}

try {
	runTests();
} catch (err) {
	console.error("❌ Falha:", err);
	process.exit(1);
}
