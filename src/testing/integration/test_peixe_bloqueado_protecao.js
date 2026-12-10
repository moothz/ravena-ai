process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

require("../guard").integration();
const assert = require("assert");
const FakeBot = require("../FakeBot");
const EventHandler = require("../../EventHandler");
const Database = require("../../utils/Database");
const BankService = require("../../services/BankService");
const { createMessage } = require("../FakeMessage");

/**
 * Cobertura do bloqueio de peixe (bug: peixe bloqueado era vendido no banco e sumia
 * ao limpar inventário):
 * 1. Regra antiga gravada com markdown ("*piracanjuba*") continua protegendo a venda.
 * 2. !peixe-bloquear com nome em markdown marca a linha do inventário e grava a
 *    regra sem os asteriscos.
 * 3. !pesca-abandonar mantém os peixes bloqueados e avisa o usuário.
 */
async function runTests() {
	console.log("--- Iniciando testes de proteção do peixe bloqueado ---");

	const bot = new FakeBot({ id: "teste-bot", grupoLogs: "123@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.loadAllCommands();
	const database = Database.getInstance();
	database.testMode = false;
	const testUser = "5511999992222@s.whatsapp.net";
	const testGroup = "120363000000000001@g.us";
	const cleanUser = testUser.replace(/@.*$/, "");

	eventHandler.commandHandler.cmdDebounceTime = 0;
	const abandonCmd = eventHandler.commandHandler.fixedCommands.getCommand("pesca-abandonar");
	if (abandonCmd) abandonCmd.cooldown = 0;

	try {
		await database.dbRun(
			"fishing",
			`INSERT OR REPLACE INTO fishing_users
			(user_id, name, baits, last_bait_regen, total_weight, inventory_weight, total_catches, total_baits_used, total_trash_caught, biggest_fish_json)
			VALUES (?, 'PescadorLock', 5, ?, 0, 0, 0, 0, 0, NULL)`,
			[testUser, Date.now()]
		);

		// 1. Regra antiga com asteriscos: o peixe não pode ser vendido
		await database.dbRun(
			"fishing",
			`INSERT INTO fishing_inventory (user_id, name, weight, is_rare, timestamp, emoji, data_json, is_locked)
			 VALUES (?, 'Piracanjuba', 1309.52, 0, ?, '🐟', '{}', 0)`,
			[testUser, Date.now()]
		);
		await database.dbRun(
			"fishing",
			"INSERT INTO fishing_locked_rules (user_id, fish_name, weight, created_at) VALUES (?, '*piracanjuba*', 1309.52, ?)",
			[testUser, Date.now()]
		);

		let saleError = null;
		try {
			await BankService.depositFish(testUser, "tudo");
		} catch (err) {
			saleError = err;
		}
		assert.ok(
			saleError && saleError.message.includes("não possui peixes"),
			"Venda deve recusar peixe coberto por regra antiga com asteriscos"
		);
		const afterSale = await database.dbAll(
			"fishing",
			"SELECT * FROM fishing_inventory WHERE user_id = ?",
			[testUser]
		);
		assert.strictEqual(afterSale.length, 1, "Peixe com regra deve continuar no inventário");
		console.log("✓ Teste 1 passou: regra com markdown protege a venda do banco.");
		bot.resetCapture();

		// 2. !peixe-bloquear com markdown marca a linha e grava regra limpa
		await database.dbRun("fishing", "DELETE FROM fishing_inventory WHERE user_id = ?", [testUser]);
		await database.dbRun("fishing", "DELETE FROM fishing_locked_rules WHERE user_id = ?", [
			testUser
		]);
		await database.dbRun(
			"fishing",
			`INSERT INTO fishing_inventory (user_id, name, weight, is_rare, timestamp, emoji, data_json, is_locked)
			 VALUES (?, 'Garoupa', 1110.2, 0, ?, '🐟', '{}', 0)`,
			[testUser, Date.now()]
		);

		const msgLock = createMessage({
			content: "!peixe-bloquear *Garoupa* 1110.2",
			group: testGroup,
			author: testUser,
			authorName: "PescadorLock"
		});
		await eventHandler.commandHandler.processCommand(
			bot,
			msgLock,
			"peixe-bloquear",
			["*Garoupa*", "1110.2"],
			null
		);

		assert.strictEqual(bot.capturedMessages.length, 1, "Deveria capturar 1 mensagem de lock");
		assert.ok(
			bot.capturedMessages[0].content.includes("1 peixe(s)"),
			"Mensagem deve reportar o peixe marcado no inventário"
		);
		const lockedRow = await database.dbGet(
			"fishing",
			"SELECT is_locked FROM fishing_inventory WHERE user_id = ? AND name = 'Garoupa'",
			[testUser]
		);
		assert.strictEqual(lockedRow.is_locked, 1, "Linha do inventário deve ficar is_locked = 1");
		const rule = await database.dbGet(
			"fishing",
			"SELECT fish_name FROM fishing_locked_rules WHERE user_id = ?",
			[testUser]
		);
		assert.strictEqual(rule.fish_name, "garoupa", "Regra deve ser gravada sem markdown");
		console.log("✓ Teste 2 passou: lock com markdown marca a linha e grava regra limpa.");
		bot.resetCapture();

		// 2b. !peixe-desbloquear remove também regra legada gravada com markdown
		await database.dbRun(
			"fishing",
			"INSERT INTO fishing_locked_rules (user_id, fish_name, weight, created_at) VALUES (?, '*piracanjuba*', 1309.52, ?)",
			[testUser, Date.now()]
		);
		const msgUnlock = createMessage({
			content: "!peixe-desbloquear Piracanjuba 1309.52",
			group: testGroup,
			author: testUser,
			authorName: "PescadorLock"
		});
		await eventHandler.commandHandler.processCommand(
			bot,
			msgUnlock,
			"peixe-desbloquear",
			["Piracanjuba", "1309.52"],
			null
		);
		const remainingMarkdownRules = await database.dbAll(
			"fishing",
			"SELECT * FROM fishing_locked_rules WHERE user_id = ? AND fish_name LIKE '%piracanjuba%'",
			[testUser]
		);
		assert.strictEqual(
			remainingMarkdownRules.length,
			0,
			"!peixe-desbloquear deve remover regra legada gravada com markdown"
		);
		console.log("✓ Teste 2b passou: unlock remove regra legada gravada com markdown.");
		bot.resetCapture();

		// 3. !pesca-abandonar mantém peixes bloqueados
		await database.dbRun("fishing", "DELETE FROM fishing_inventory WHERE user_id = ?", [testUser]);
		await database.dbRun("fishing", "DELETE FROM fishing_locked_rules WHERE user_id = ?", [
			testUser
		]);
		await database.dbRun(
			"fishing",
			`INSERT INTO fishing_inventory (user_id, name, weight, is_rare, timestamp, emoji, data_json, is_locked)
			 VALUES (?, 'Garoupa', 1110.2, 0, ?, '🐟', '{}', 1)`,
			[testUser, Date.now()]
		);
		await database.dbRun(
			"fishing",
			`INSERT INTO fishing_inventory (user_id, name, weight, is_rare, timestamp, emoji, data_json, is_locked)
			 VALUES (?, 'Tilápia', 20.5, 0, ?, '🐟', '{}', 0)`,
			[testUser, Date.now()]
		);

		const msgAbandon = createMessage({
			content: "!pesca-abandonar",
			group: testGroup,
			author: testUser,
			authorName: "PescadorLock"
		});
		await eventHandler.commandHandler.processCommand(bot, msgAbandon, "pesca-abandonar", [], null);
		assert.strictEqual(bot.capturedMessages.length, 1, "Deveria capturar a confirmação");
		assert.ok(
			bot.capturedMessages[0].content.includes("serão mantidos"),
			"Listagem deve avisar que os bloqueados serão mantidos"
		);
		bot.resetCapture();

		await eventHandler.commandHandler.processCommand(bot, msgAbandon, "pesca-abandonar", [], null);
		assert.strictEqual(bot.capturedMessages.length, 1, "Deveria capturar a confirmação final");
		assert.ok(
			bot.capturedMessages[0].content.includes("foram mantidos"),
			"Mensagem final deve confirmar que os bloqueados foram mantidos"
		);

		const afterAbandon = await database.dbAll(
			"fishing",
			"SELECT name FROM fishing_inventory WHERE user_id = ?",
			[testUser]
		);
		assert.strictEqual(afterAbandon.length, 1, "Só o peixe bloqueado deve sobreviver");
		assert.strictEqual(afterAbandon[0].name, "Garoupa", "O que sobrevive é o peixe bloqueado");
		console.log("✓ Teste 3 passou: abandonar mantém peixes bloqueados.");
	} finally {
		await database.dbRun("fishing", "DELETE FROM fishing_inventory WHERE user_id = ?", [testUser]);
		await database.dbRun("fishing", "DELETE FROM fishing_locked_rules WHERE user_id = ?", [
			testUser
		]);
		await database.dbRun("fishing", "DELETE FROM fishing_users WHERE user_id = ?", [testUser]);
		await database.dbRun("bank", "DELETE FROM bank_transactions WHERE user_id = ? OR user_id = ?", [
			testUser,
			cleanUser
		]);
		await database.dbRun("bank", "DELETE FROM bank_accounts WHERE user_id = ? OR user_id = ?", [
			testUser,
			cleanUser
		]);
		await database.dbRun("bank", "DELETE FROM bank_daily_quotas WHERE user_id = ? OR user_id = ?", [
			testUser,
			cleanUser
		]);
	}

	console.log("--- Todos os testes de proteção do peixe bloqueado passaram! ---");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("Erro no teste:", err);
	process.exit(1);
});
