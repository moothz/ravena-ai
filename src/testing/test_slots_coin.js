process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const Database = require("../utils/Database");
const SlotsGame = require("../functions/SlotsGame");

// Em testMode as escritas passam pelo Database.dbRun(), bloqueado de propósito.
// O seed usa Database.mappers.run() (leituras continuam liberadas) e as
// asserções ficam na resposta do comando.
function seedUser(db, userId, { coins, totalPlays = 0, totalWins = 0, lastRegenOffsetMs = 0 }) {
	db.mappers.run(
		"slots",
		`INSERT OR REPLACE INTO slots_users (user_id, user_name, total_plays, total_wins, coins, last_coin_regen)
         VALUES (?, ?, ?, ?, ?, ?)`,
		[userId, "Testador", totalPlays, totalWins, coins, Date.now() - lastRegenOffsetMs]
	);
}

function cleanUser(db, userId) {
	db.mappers.run("slots", "DELETE FROM slots_users WHERE user_id = ?", [userId]);
}

async function runTests() {
	console.log("=== Iniciando Suíte de Testes: slots-coin ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.fixedCommands.loadCommands();
	eventHandler.commandHandler.checkCooldown = async () => ({ inCooldown: false, timeLeft: 0 });

	const testUserId = "5511999990001@s.whatsapp.net";
	const testUserIdDigits = "5511999990001";
	const testGroupId = "12036302@g.us";
	const db = Database.getInstance();

	async function waitForReply(maxMs = 10000) {
		const start = Date.now();
		while (Date.now() - start < maxMs) {
			if (bot.capturedMessages.length > 0) return bot.capturedMessages;
			await new Promise((r) => setTimeout(r, 100));
		}
		return bot.capturedMessages;
	}

	function prepareStep() {
		bot.resetCapture();
		if (eventHandler.commandHandler?.userDebounceMap) {
			eventHandler.commandHandler.userDebounceMap.clear();
		}
	}

	function send(content) {
		return createMessage({
			content,
			group: testGroupId,
			author: testUserId,
			authorName: "Testador"
		});
	}

	async function ask(content) {
		prepareStep();
		await eventHandler.processMessage(bot, send(content));
		await waitForReply();
		assert.strictEqual(bot.capturedMessages.length, 1, `Uma resposta esperada para ${content}`);
		return bot.capturedMessages[0].content || "";
	}

	cleanUser(db, testUserIdDigits);

	// ─── Registro do comando ──────────────────────────────────────────────────
	const coinCmd = SlotsGame.commands.find((c) => c.name === "slots-coin");
	assert(coinCmd, "Comando slots-coin deve estar registrado");
	assert.deepStrictEqual(coinCmd.aliases, ["slots-c", "slots-coins", "slots-moedas"]);
	assert.deepStrictEqual(coinCmd.hiddenAliases, ["slots-moedas"]);
	assert.strictEqual(coinCmd.cooldown, 20);

	const premiosCmd = SlotsGame.commands.find((c) => c.name === "slots-premios");
	assert(premiosCmd.aliases.includes("slots-info"), "slots-premios deve ter alias slots-info");
	const helperEntry = SlotsGame.helper.cmds.find((c) => c.cmd === "!slots-coin");
	assert(helperEntry, "helper.cmds deve listar !slots-coin");
	console.log("✓ Registro do comando passou!");

	// ─── Teste 1: saldo abaixo do teto passivo ────────────────────────────────
	console.log("\n[Teste 1] Saldo abaixo de 10 mostra /10, próxima moedinha e totais...");
	seedUser(db, testUserIdDigits, { coins: 3, totalPlays: 12, totalWins: 5 });
	const r1 = await ask("!slots-coin");
	console.log("Resposta:", r1);
	assert(r1.includes("🪙 *Moedinhas:* 3/10"), "Deve mostrar 3/10");
	assert(r1.includes("⏳ *Próxima moedinha em:* 1m"), "Deve mostrar próxima moedinha (~90s)");
	assert(r1.includes("🎲 *Giros:* 12"), "Deve mostrar total de giros");
	assert(r1.includes("🏆 *Vitórias:* 5"), "Deve mostrar total de vitórias");
	console.log("✓ Teste 1 passou!");

	// ─── Teste 2: regen vencida é aplicada antes de exibir ────────────────────
	console.log("\n[Teste 2] Tick de regen vencido soma 1 moedinha...");
	seedUser(db, testUserIdDigits, { coins: 3, lastRegenOffsetMs: 91_000 });
	const r2 = await ask("!slots-coin");
	console.log("Resposta:", r2);
	assert(r2.includes("🪙 *Moedinhas:* 4/10"), "Deve mostrar 4/10 após 1 tick de 90s");
	assert(r2.includes("Próxima moedinha em:"), "Ainda abaixo do teto: próxima moedinha");
	console.log("✓ Teste 2 passou!");

	// ─── Teste 3: saldo acima do teto passivo ────────────────────────────────
	console.log("\n[Teste 3] Saldo acima de 10 não mostra /10 nem próxima moedinha...");
	seedUser(db, testUserIdDigits, { coins: 1280, totalPlays: 42, totalWins: 7 });
	const r3 = await ask("!slots-coin");
	console.log("Resposta:", r3);
	assert(r3.includes("🪙 *Moedinhas:* 1280"), "Deve mostrar só o número");
	assert(!r3.includes("1280/10"), "Não deve mostrar /10 acima do teto");
	assert(!r3.includes("Próxima moedinha"), "Não deve mostrar próxima moedinha acima do teto");
	assert(r3.includes("🎲 *Giros:* 42"), "Deve mostrar total de giros");
	console.log("✓ Teste 3 passou!");

	// ─── Teste 4: aliases visível e oculto ────────────────────────────────────
	console.log("\n[Teste 4] Aliases !slots-c e !slots-moedas respondem...");
	seedUser(db, testUserIdDigits, { coins: 7 });
	assert((await ask("!slots-c")).includes("🪙 *Moedinhas:* 7/10"), "!slots-c deve responder");
	assert(
		(await ask("!slots-moedas")).includes("🪙 *Moedinhas:* 7/10"),
		"!slots-moedas (oculto) deve responder"
	);
	console.log("✓ Teste 4 passou!");

	// ─── Teste 5: saldo também na ajuda / slots-info ──────────────────────────
	console.log("\n[Teste 5] !slots-premios e !slots-info mostram o saldo...");
	seedUser(db, testUserIdDigits, { coins: 3 });
	const help = await ask("!slots-premios");
	assert(help.includes("🪙 *Suas moedinhas:* 3/10"), "Ajuda deve mostrar o saldo");
	assert(help.includes("Próxima moedinha em:"), "Ajuda abaixo do teto mostra próxima moedinha");
	assert(help.includes("TABELA DE PROBABILIDADES"), "Ajuda deve manter a tabela");
	assert(help.includes("!slots-coin"), "Ajuda deve mencionar !slots-coin");
	assert(
		(await ask("!slots-info")).includes("🪙 *Suas moedinhas:* 3/10"),
		"!slots-info deve responder"
	);
	console.log("✓ Teste 5 passou!");

	cleanUser(db, testUserIdDigits);
	console.log("\n=== Todos os testes de slots-coin passaram! ===");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Erro nos testes:", err);
		process.exit(1);
	});
