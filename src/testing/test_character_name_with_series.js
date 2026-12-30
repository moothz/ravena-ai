process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_WEB_URL = "https://waifuletes.moothz.com";
process.env.WAIFULETES_API_KEY = process.env.WAIFULETES_API_KEY || "teste";

const assert = require("assert");
const WaifuCommands = require("../functions/WaifuCommands");

function runTests() {
	console.log(
		"=== Teste: nome do personagem com série nos textos de casamento/divórcio (feedback #196) ==="
	);

	const fmt = WaifuCommands.formatCharacterNameWithSeries;
	assert.strictEqual(typeof fmt, "function", "formatCharacterNameWithSeries deve ser exportada");

	assert.strictEqual(
		fmt({ name: "Moothz", series: "Orkut" }),
		"*Moothz* — _Orkut_",
		"Com série: *Nome* — _Série_ (formato do feedback #196)"
	);
	assert.strictEqual(
		fmt({ name: "Moothz", series: "  Orkut  " }),
		"*Moothz* — _Orkut_",
		"Série com espaços nas bordas deve ser aparada"
	);
	assert.strictEqual(fmt({ name: "Moothz", series: "" }), "*Moothz*", "Série vazia: só o nome");
	assert.strictEqual(fmt({ name: "Moothz" }), "*Moothz*", "Sem campo series: só o nome");
	assert.strictEqual(
		fmt({ name: "Moothz", series: "   " }),
		"*Moothz*",
		"Série só com espaços: só o nome"
	);
	assert.strictEqual(fmt({ series: "Orkut" }), " — _Orkut_", "Sem nome: mantém o sufixo de série");
	assert.strictEqual(fmt(null), "", "null → string vazia");
	assert.strictEqual(fmt(undefined), "", "undefined → string vazia");
	assert.strictEqual(fmt({}), "", "Objeto vazio → string vazia");

	console.log("✓ formatCharacterNameWithSeries cobre série, ausência e valores inválidos.");

	// Os sites de casamento/divórcio devem usar o helper (não citar só o nome).
	const fs = require("fs");
	const path = require("path");
	const src = fs.readFileSync(path.join(__dirname, "../functions/WaifuCommands.js"), "utf8");
	const helperUsages = src.split("formatCharacterNameWithSeries(character)").length - 1;
	assert.ok(
		helperUsages >= 10,
		`Esperados >= 10 usos do helper nos textos de casamento/divórcio, obtidos: ${helperUsages}`
	);
	assert.ok(
		!src.includes("Você se casou com *${character.name}"),
		"Texto de casamento ainda cita só o nome sem série"
	);
	assert.ok(
		!src.includes("Você se separou de *${character.name}"),
		"Texto de divórcio ainda cita só o nome sem série"
	);
	console.log(
		`✓ ${helperUsages} usos do helper; nenhum texto de casamento/divórcio restante sem série.`
	);

	console.log("=== Todos os testes de nome com série passaram ===");
}

runTests();
process.exit(0);
