"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const CommandHandler = require("../CommandHandler");
const Group = require("../models/Group");
const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");

async function main() {
	console.log("=== Iniciando teste: comandos embutidos ignoram cooldown do usuário ===");

	const bot = new FakeBot({ id: "test-bot", grupoLogs: "123@g.us" });
	const commandHandler = new CommandHandler();
	const testGroupId = "120363000000000002@g.us";
	const group = new Group({ id: testGroupId, prefix: "!" });

	let executou = 0;

	// Comando fixo com cooldown alto: chamadas embutidas ({cmd-...}) na mesma
	// mensagem devem todas executar, enquanto a chamada direta deve ser barrada.
	commandHandler.fixedCommands.commands.push(
		new Command({
			name: "teste-cd",
			cooldown: 9999,
			method: async () => {
				executou += 1;
				return new ReturnMessage({ chatId: testGroupId, content: `ping-${executou}` });
			}
		})
	);

	commandHandler.customCommands[testGroupId] = [
		{
			startsWith: "setup-puro",
			responses: ["{cmd-teste-cd} {cmd-teste-cd} {cmd-teste-cd}"],
			cooldown: 0
		},
		{
			startsWith: "setup-misto",
			responses: ["x {cmd-teste-cd} y {cmd-teste-cd}"],
			cooldown: 0
		}
	];

	// -------------------------------------------------------------
	// TESTE 1: caminho puro (embedded-commands) — 3 execuções seguidas
	// -------------------------------------------------------------
	console.log("\n[Teste 1] Comandos embutidos puros ({cmd-teste-cd} x3)...");
	const msg1 = createMessage({
		content: "!setup-puro",
		group: testGroupId,
		author: "5511999990001@s.whatsapp.net"
	});
	bot.resetCapture();
	const res1 = await commandHandler.processCommand(bot, msg1, "setup-puro", [], group);

	assert.strictEqual(
		executou,
		3,
		`Os 3 comandos embutidos deveriam executar. Executou: ${executou}`
	);
	const content1 = Array.isArray(res1) ? res1.map((r) => r.content).join(" | ") : res1?.content;
	assert.ok(
		!String(content1).includes("[Comando embutido"),
		`Nenhum comando embutido deveria falhar. Recebido: ${content1}`
	);
	console.log("✓ Teste 1 passou: 3 execuções embutidas ignoraram o cooldown (caminho puro).");

	// -------------------------------------------------------------
	// TESTE 2: caminho misturado — 2 execuções seguidas com texto
	// -------------------------------------------------------------
	console.log("\n[Teste 2] Comandos embutidos misturados ('x {cmd-teste-cd} y {cmd-teste-cd}')...");
	const msg2 = createMessage({
		content: "!setup-misto",
		group: testGroupId,
		author: "5511999990001@s.whatsapp.net"
	});
	bot.resetCapture();
	const res2 = await commandHandler.processCommand(bot, msg2, "setup-misto", [], group);

	assert.strictEqual(
		executou,
		5,
		`Os 5 comandos embutidos deveriam executar. Executou: ${executou}`
	);
	const content2 = Array.isArray(res2) ? res2.map((r) => r.content).join(" | ") : res2?.content;
	assert.ok(
		!String(content2).includes("[Comando embutido"),
		`Nenhum comando embutido deveria falhar. Recebido: ${content2}`
	);
	console.log("✓ Teste 2 passou: execuções embutidas ignoraram o cooldown (caminho misturado).");

	// -------------------------------------------------------------
	// TESTE 3: chamada direta ainda respeita o cooldown
	// (primeira direta executa e grava cooldown; a segunda é barrada)
	// -------------------------------------------------------------
	console.log("\n[Teste 3] Chamada direta (!teste-cd) ainda respeita o cooldown...");
	const msg3 = createMessage({
		content: "!teste-cd",
		group: testGroupId,
		author: "5511999990002@s.whatsapp.net"
	});
	bot.resetCapture();
	const res3 = await commandHandler.processCommand(bot, msg3, "teste-cd", [], group);

	assert.strictEqual(
		executou,
		6,
		`Primeira chamada direta deveria executar. Executou: ${executou}`
	);
	assert.ok(res3, `Primeira chamada direta deveria retornar mensagem. Recebido: ${res3}`);

	const msg3b = createMessage({
		content: "!teste-cd",
		group: testGroupId,
		author: "5511999990002@s.whatsapp.net"
	});
	bot.resetCapture();
	const res3b = await commandHandler.processCommand(bot, msg3b, "teste-cd", [], group);

	assert.strictEqual(
		executou,
		6,
		`Segunda chamada direta deveria ser barrada pelo cooldown. Executou: ${executou}`
	);
	assert.strictEqual(
		res3b,
		null,
		`Chamada direta em cooldown deveria retornar null. Recebido: ${res3b}`
	);
	console.log("✓ Teste 3 passou: chamada direta ainda é bloqueada pelo cooldown.");

	// -------------------------------------------------------------
	// TESTE 4: execução embutida não consome o cooldown do usuário
	// (o mesmo usuário que rodou o comando embutido usa direto em seguida)
	// -------------------------------------------------------------
	console.log("\n[Teste 4] Execução embutida não consome o cooldown do usuário...");
	const msg4 = createMessage({
		content: "!teste-cd",
		group: testGroupId,
		author: "5511999990001@s.whatsapp.net"
	});
	bot.resetCapture();
	const res4 = await commandHandler.processCommand(bot, msg4, "teste-cd", [], group);

	assert.strictEqual(
		executou,
		7,
		`Usuário sem cooldown gravado deveria conseguir usar o comando direto. Executou: ${executou}`
	);
	assert.ok(res4, `Chamada direta deveria retornar mensagem. Recebido: ${res4}`);
	console.log("✓ Teste 4 passou: uso embutido não gravou cooldown para o usuário.");

	console.log("\n=== TODOS OS TESTES DE COOLDOWN EM COMANDOS EMBUTIDOS PASSARAM! ===");
	process.exit(0);
}

main().catch((err) => {
	console.error("Falha no teste:", err);
	process.exit(1);
});
