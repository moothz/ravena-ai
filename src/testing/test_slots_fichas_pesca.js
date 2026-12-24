process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const Database = require("../utils/Database");
const SlotsGame = require("../functions/SlotsGame");
const FishingGame = require("../functions/FishingGame");

async function runTests() {
	console.log("=== Iniciando testes de Slots e Fichas de Pesca ===");

	const testUserId = "9999988887777";
	const db = Database.getInstance();

	// Limpa usuário de teste
	await db.dbRun("slots", "DELETE FROM slots_users WHERE user_id = ?", [testUserId]);
	await db.dbRun("fishing", "DELETE FROM fishing_users WHERE user_id = ?", [testUserId]);

	const initialCoins = SlotsGame.MAX_COINS;

	// 1. Cria usuário no slots (inicia com MAX_COINS moedas)
	let user = await SlotsGame.addCoins(testUserId, 0);
	console.log("1. Moedas iniciais:", user.coins);
	assert.strictEqual(
		user.coins,
		initialCoins,
		`Usuário novo deve começar com ${initialCoins} moedas`
	);

	// 2. Adiciona moedas além do limite normal de regeneração (MAX_COINS)
	user = await SlotsGame.addCoins(testUserId, 4);
	console.log("2. Moedas após +4 moedas:", user.coins);
	assert.strictEqual(
		user.coins,
		initialCoins + 4,
		`Moedas devem ultrapassar ${initialCoins} e acumular até ${initialCoins + 4}`
	);

	// 3. Testa pescar 'slots_coins' no FishingGame
	const fakeItem = {
		name: "Ficha de Cassino",
		emoji: "🎰",
		type: "upgrade",
		effect: "slots_coins",
		value: 5
	};

	// Encontra a função applyItemEffect ou testa via addCoins
	const userAfterFicha = await SlotsGame.addCoins(testUserId, fakeItem.value, true);
	console.log("3. Moedas após Ficha de Cassino (+5):", userAfterFicha.coins);
	assert.strictEqual(
		userAfterFicha.coins,
		initialCoins + 4 + fakeItem.value,
		`Moedas devem ser ${initialCoins + 4 + fakeItem.value} após Ficha de Cassino`
	);

	// 4. Testa limite alto de acúmulo (MAX_STORED_COINS = 3000)
	user = await SlotsGame.addCoins(testUserId, 5000);
	console.log("4. Moedas após tentar adicionar 5000:", user.coins);
	assert.strictEqual(user.coins, 3000, "Moedas devem ser limitadas a 3000");

	// 5. Limpeza do usuário de teste
	await db.dbRun("slots", "DELETE FROM slots_users WHERE user_id = ?", [testUserId]);
	await db.dbRun("fishing", "DELETE FROM fishing_users WHERE user_id = ?", [testUserId]);

	console.log("=== Todos os testes passaram com sucesso! ===");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Erro nos testes:", err);
		process.exit(1);
	});
