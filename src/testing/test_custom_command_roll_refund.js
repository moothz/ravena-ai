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
const WaifuCommands = require("../functions/WaifuCommands");

const TEST_GROUP_ID = "120363000000000002@g.us";
const TEST_USER_ID = "5511999990002";

function rollReturnMessage() {
	return new ReturnMessage({
		chatId: TEST_GROUP_ID,
		content: {
			mimetype: "image/jpeg",
			data: "ZmFrZWdyaWQ=",
			filename: "waifus.jpg",
			isMessageMedia: true
		},
		options: {
			caption: "🎲 Waifuletes! 9 rolls:",
			isWaifuRoll: true,
			waifuRollMeta: {
				userId: TEST_USER_ID,
				rollCount: 9,
				farmBonusesConsumed: [],
				characterIds: ["char-a"],
				groupId: TEST_GROUP_ID
			}
		}
	});
}

function falhaEnvio(bot) {
	// Simula o que o WhatsAppBotGo devolve quando o envio falha:
	// um item com { error } por mensagem.
	bot.sendReturnMessages = async (messages) => {
		const list = Array.isArray(messages) ? messages : [messages];
		return list.map(() => ({ error: new Error("timeout of 60000ms exceeded") }));
	};
}

function sucessoEnvio(bot) {
	bot.sendReturnMessages = async (messages) => {
		const list = Array.isArray(messages) ? messages : [messages];
		return list.map((msg) => ({ id: `fake-${msg.chatId}` }));
	};
}

function avisoEnviado(bot) {
	return bot.capturedMessages.some(
		(m) => typeof m?.content === "string" && m.content.includes("devolvidos para a sua conta")
	);
}

async function main() {
	console.log("=== Estorno de rolls quando o envio falha (customizado, fixo e sucesso) ===");

	const refundCalls = [];
	const originalRefund = WaifuCommands.refundFailedRoll;
	WaifuCommands.refundFailedRoll = async (meta, reason) => {
		refundCalls.push({ meta, reason });
		return true;
	};

	try {
		const bot = new FakeBot({ id: "test-bot", grupoLogs: TEST_GROUP_ID });
		const commandHandler = new CommandHandler();
		const group = new Group({ id: TEST_GROUP_ID, prefix: "!" });

		// Comando fixo que simula um roll de waifu (devolve waifuRollMeta)
		commandHandler.fixedCommands.commands.push(
			new Command({
				name: "mu-rollf-fake",
				cooldown: 0,
				method: async () => rollReturnMessage()
			})
		);

		// Comando customizado que embute o roll
		commandHandler.customCommands[TEST_GROUP_ID] = [
			{ startsWith: "mr-roll", responses: ["{cmd-mu-rollf-fake 9}"], cooldown: 0 }
		];

		// -------------------------------------------------------------
		// TESTE 1: comando customizado com roll embutido + falha de envio
		// Deve estornar os 9 rolls e avisar no grupo.
		// -------------------------------------------------------------
		console.log("\n[Teste 1] Comando customizado com falha de envio...");
		falhaEnvio(bot);
		refundCalls.length = 0;
		bot.resetCapture();

		const msg1 = createMessage({
			content: "!mr-roll",
			group: TEST_GROUP_ID,
			author: `${TEST_USER_ID}@s.whatsapp.net`
		});
		await commandHandler.processCommand(bot, msg1, "mr-roll", [], group);

		assert.strictEqual(
			refundCalls.length,
			1,
			`Deveria chamar o estorno 1 vez. Recebido: ${refundCalls.length}`
		);
		assert.strictEqual(refundCalls[0].meta.rollCount, 9, "O estorno deveria devolver 9 rolls.");
		assert.strictEqual(
			refundCalls[0].meta.userId,
			TEST_USER_ID,
			"O estorno deveria ser do usuário correto."
		);
		assert.strictEqual(
			refundCalls[0].reason,
			"timeout of 60000ms exceeded",
			"O motivo do estorno deveria ser o erro de envio."
		);
		assert.ok(avisoEnviado(bot), "Deveria avisar no grupo que os rolls foram devolvidos.");
		console.log("✓ Teste 1 passou: caminho customizado estorna e avisa.");

		// -------------------------------------------------------------
		// TESTE 2: caminho de comando fixo continua estornando (regressão)
		// -------------------------------------------------------------
		console.log("\n[Teste 2] Comando fixo com falha de envio...");
		falhaEnvio(bot);
		refundCalls.length = 0;
		bot.resetCapture();

		const msg2 = createMessage({
			content: "!mu-rollf-fake",
			group: TEST_GROUP_ID,
			author: `${TEST_USER_ID}@s.whatsapp.net`
		});
		await commandHandler.processCommand(bot, msg2, "mu-rollf-fake", [], group);

		assert.strictEqual(
			refundCalls.length,
			1,
			`Deveria chamar o estorno 1 vez. Recebido: ${refundCalls.length}`
		);
		assert.strictEqual(refundCalls[0].meta.rollCount, 9, "O estorno deveria devolver 9 rolls.");
		assert.ok(avisoEnviado(bot), "Deveria avisar no grupo que os rolls foram devolvidos.");
		console.log("✓ Teste 2 passou: caminho fixo mantém o estorno.");

		// -------------------------------------------------------------
		// TESTE 3: envio com sucesso não dispara estorno
		// -------------------------------------------------------------
		console.log("\n[Teste 3] Envio com sucesso não estorna...");
		sucessoEnvio(bot);
		refundCalls.length = 0;
		bot.resetCapture();

		const msg3 = createMessage({
			content: "!mr-roll",
			group: TEST_GROUP_ID,
			author: `${TEST_USER_ID}@s.whatsapp.net`
		});
		await commandHandler.processCommand(bot, msg3, "mr-roll", [], group);

		assert.strictEqual(refundCalls.length, 0, "Com envio ok não deveria haver estorno.");
		assert.ok(!avisoEnviado(bot), "Com envio ok não deveria haver aviso de estorno.");
		console.log("✓ Teste 3 passou: envio com sucesso não estorna.");

		// -------------------------------------------------------------
		// TESTE 4: lote com falha parcial estorna apenas o roll que falhou
		// -------------------------------------------------------------
		console.log("\n[Teste 4] Lote com falha parcial estorna apenas o roll que falhou...");
		const rollOk = rollReturnMessage();
		rollOk.options.waifuRollMeta.rollCount = 3;
		const rollFail = rollReturnMessage();
		rollFail.options.waifuRollMeta.rollCount = 5;
		bot.sendReturnMessages = async () => [
			{ id: "fake-ok" },
			{ error: new Error("partial send failure") }
		];
		refundCalls.length = 0;
		bot.resetCapture();

		await commandHandler._sendReturnMessagesWithRefund(bot, [rollOk, rollFail], group, {
			message: msg3
		});

		assert.strictEqual(
			refundCalls.length,
			1,
			`Deveria estornar apenas o roll que falhou. Recebido: ${refundCalls.length}`
		);
		assert.strictEqual(
			refundCalls[0].meta.rollCount,
			5,
			"Deveria estornar apenas o segundo roll (5), preservando o primeiro (3) que foi entregue."
		);
		assert.strictEqual(refundCalls[0].reason, "partial send failure");
		console.log("✓ Teste 4 passou: falha parcial em lote estorna só o roll que falhou.");

		console.log("\n=== Todos os testes passaram ===");
	} finally {
		WaifuCommands.refundFailedRoll = originalRefund;
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
