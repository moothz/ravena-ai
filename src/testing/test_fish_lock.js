process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

require("./guard").unit();
const assert = require("assert");
const {
	normalizeFishName,
	fishMatchesLockRule,
	fishMatchesAnyLockRule
} = require("../utils/fishLock");

function runTests() {
	console.log("--- Iniciando testes unitários de fishLock ---");

	assert.strictEqual(normalizeFishName("*Piracanjuba*"), "Piracanjuba");
	assert.strictEqual(normalizeFishName("  _Garoupa_  "), "Garoupa");
	assert.strictEqual(normalizeFishName("`Peixe-elefante`"), "Peixe-elefante");
	assert.strictEqual(normalizeFishName("~Tilápia~   rendalli"), "Tilápia rendalli");
	assert.strictEqual(normalizeFishName("***"), "");

	const fish = { name: "Piracanjuba", weight: 1309.52 };
	assert.strictEqual(
		fishMatchesLockRule(fish, { fish_name: "*piracanjuba*", weight: 1309.52 }),
		true,
		"Regra com markdown deve casar com peixe do inventário"
	);
	assert.strictEqual(
		fishMatchesLockRule(fish, { fish_name: "piracanjuba", weight: 1309.5 }),
		true,
		"Diferença menor que 0.05 kg deve casar"
	);
	assert.strictEqual(
		fishMatchesLockRule(fish, { fish_name: "piracanjuba", weight: 1309.4 }),
		false,
		"Diferença maior ou igual a 0.05 kg não deve casar"
	);
	assert.strictEqual(
		fishMatchesLockRule(fish, { fish_name: "*PIRACANJUBA*", weight: null }),
		true,
		"Regra sem peso deve travar qualquer peso da espécie"
	);
	assert.strictEqual(
		fishMatchesAnyLockRule(fish, [
			{ fish_name: "garoupa", weight: 1110.2 },
			{ fish_name: "*piracanjuba*", weight: 1309.52 }
		]),
		true
	);
	assert.strictEqual(
		fishMatchesAnyLockRule({ name: "Tilápia", weight: 20.5 }, [
			{ fish_name: "garoupa", weight: 1110.2 }
		]),
		false
	);

	console.log("✓ Todos os testes unitários de fishLock passaram!");
	process.exit(0);
}

try {
	runTests();
} catch (err) {
	console.error("Erro no teste unitário de fishLock:", err);
	process.exit(1);
}
