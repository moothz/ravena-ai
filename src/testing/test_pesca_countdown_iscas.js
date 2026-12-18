process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const path = require("path");

const FishingGame = require("../functions/FishingGame");
const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
const bonsaiModule = require("../functions/BonsaiCommands");
const LLMService = require("../services/LLMService");
const ProfilePictureHelper = require("../utils/ProfilePictureHelper");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const database = require("../utils/Database");

const TEST_USER = "5511999990079";
const TEST_GROUP = "120363000000000079@g.us";

// ---------------------------------------------------------------------------
// 1. Unitário: getBaitCountdownSuffix
// ---------------------------------------------------------------------------
function testCountdownSuffixUnit() {
	const now = Date.now();

	// Abaixo do teto: countdown coerente com a regen lazy (1 isca/hora).
	const belowCap = {
		userId: TEST_USER,
		baits: 2,
		lastBaitRegen: now - 30 * 60 * 1000, // 30min desde o último tick
		buffs: []
	};
	const suffix = FishingGame.getBaitCountdownSuffix(belowCap);
	assert.ok(/próxima em 30min/.test(suffix), `Sufixo deveria mostrar 30min, got: "${suffix}"`);

	// No teto: sem countdown (nada regenerando).
	const atCap = {
		userId: TEST_USER,
		baits: 5,
		lastBaitRegen: now - 30 * 60 * 1000,
		buffs: []
	};
	assert.strictEqual(
		FishingGame.getBaitCountdownSuffix(atCap),
		"",
		"No teto o sufixo deve ser vazio"
	);

	// Tick recém-zeralado: próxima isca em uma hora cheia.
	const justRegened = {
		userId: TEST_USER,
		baits: 1,
		lastBaitRegen: now,
		buffs: []
	};
	const justSuffix = FishingGame.getBaitCountdownSuffix(justRegened);
	assert.ok(
		/próxima em 60min/.test(justSuffix),
		`Tick zerado deveria mostrar 60min, got: "${justSuffix}"`
	);

	console.log("✔ getBaitCountdownSuffix: unitário OK");
}

// ---------------------------------------------------------------------------
// 2. Integração: !pesca mostra o countdown na resposta da ação
// ---------------------------------------------------------------------------
async function testPescaResponseHasCountdown() {
	// Mocks: evita rede (fazenda, Bonsai, LLM, foto de perfil) no caminho do comando.
	ShadowGardenBonusService.syncUserBonuses = async () => [];
	bonsaiModule.generateImage = async () => ({
		content: { mimetype: "image/jpeg", data: "fake-jpeg-bytes" }
	});
	LLMService.prototype.getCompletion = async () => "Um peixe comum.";
	ProfilePictureHelper.fetchUserProfilePictureMedia = async () => null;

	// Seed: 2 iscas, último tick há 30min → após pescar (1 isca), o countdown
	// deve mostrar ~30min para a próxima.
	const db = database.getInstance();
	await db.dbRun("fishing", "DELETE FROM fishing_users WHERE user_id = ? OR user_id = ?", [
		TEST_USER,
		`${TEST_USER}@s.whatsapp.net`
	]);
	await db.dbRun(
		"fishing",
		"INSERT INTO fishing_users (user_id, name, baits, last_bait_regen, total_weight, inventory_weight, total_catches, total_baits_used, total_trash_caught, biggest_fish_json) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, NULL)",
		[TEST_USER, "Pescador Teste", 2, Date.now() - 30 * 60 * 1000]
	);

	const bot = new FakeBot({ id: "test-bot", grupoLogs: "logs@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.loadAllCommands();
	eventHandler.commandHandler.cmdDebounceTime = 0;
	if (eventHandler.commandHandler.cooldownCache) {
		eventHandler.commandHandler.cooldownCache.clear();
	}

	const msg = createMessage({
		content: "!pesca",
		group: TEST_GROUP,
		// Em produção o author chega limpo (número sem sufixo JID) — é o que
		// fishCommand usa como userId e o que está gravado em fishing_users.
		author: TEST_USER,
		authorName: "Pescador Teste"
	});

	await eventHandler.commandHandler.processCommand(bot, msg, "pesca", [], null);

	assert.ok(bot.capturedMessages.length > 0, "!pesca deveria ter gerado ao menos uma mensagem");

	const content = bot.capturedMessages.map((m) => m.content || "").join("\n");

	// Esperado calculado do estado real do DB após o comando (mesmo instante
	// que a resposta usou): immune a drift de clock entre seed e asserção.
	const row = await db.dbGet(
		"fishing",
		"SELECT baits, last_bait_regen FROM fishing_users WHERE user_id = ?",
		[TEST_USER]
	);
	assert.ok(row, "fishing_users deveria ter a linha do usuário de teste");
	const elapsedSeconds = Math.floor((Date.now() - row.last_bait_regen) / 1000);
	const expectedMins = Math.ceil((3600 - (elapsedSeconds % 3600)) / 60);

	assert.ok(
		/Iscas restantes: \d+\/\d+/.test(content),
		`Resposta deveria mostrar o saldo de iscas, got:\n${content}`
	);
	assert.ok(
		/próxima em \d+min/.test(content),
		`Resposta de !pesca deveria trazer o countdown da próxima isca (feedback #79), got:\n${content}`
	);
	assert.ok(
		content.includes(`próxima em ${expectedMins}min`),
		`Countdown deveria ser ${expectedMins}min, got:\n${content}`
	);

	// Cleanup
	await db.dbRun("fishing", "DELETE FROM fishing_users WHERE user_id = ? OR user_id = ?", [
		TEST_USER,
		`${TEST_USER}@s.whatsapp.net`
	]);
	await db.dbRun("fishing", "DELETE FROM fishing_inventory WHERE user_id = ? OR user_id = ?", [
		TEST_USER,
		`${TEST_USER}@s.whatsapp.net`
	]);
	await db.dbRun("fishing", "DELETE FROM fishing_group_stats WHERE user_id = ? OR user_id = ?", [
		TEST_USER,
		`${TEST_USER}@s.whatsapp.net`
	]);
	await db.dbRun("fishing", "DELETE FROM fishing_buffs WHERE user_id = ? OR user_id = ?", [
		TEST_USER,
		`${TEST_USER}@s.whatsapp.net`
	]);

	console.log("✔ !pesca: resposta da ação traz o countdown (integração OK)");
}

async function main() {
	testCountdownSuffixUnit();
	await testPescaResponseHasCountdown();
	console.log("=== Todos os testes passaram com sucesso! ===");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Erro no teste:", err);
		process.exit(1);
	});
