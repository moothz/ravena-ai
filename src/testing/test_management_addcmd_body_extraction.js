process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const Management = require("../commands/Management");
const { msgTexto } = require("./helpers");

/**
 * Regression test para #179: g-addCmd/g-addCmdReply extraíam a resposta via
 * indexOf(`${prefixo}g-addCmd ${gatilho}`) no body da mensagem. Quando o
 * comando era executado por alias (ex.: resposta {cmd-g-addCmd}), o body era
 * a mensagem original do alias, o indexOf retornava -1 e substring(-1 + len)
 * gravava um trecho truncado e corrompido da resposta.
 */

async function runTests() {
	console.log("--- Testes de extração do body em g-addCmd/g-addCmdReply via alias ---");

	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	bot.eventHandler = bot.eventHandler || {};
	bot.eventHandler.commandHandler = { loadCustomCommandsForGroup: async () => {} };

	const mgmt = new Management();
	const group = { id: "120363000000000099@g.us", prefix: "!", name: "Grupo Teste" };

	// Stub do banco para não tocar em dados reais
	const savedCommands = [];
	const updatedCommands = [];
	let existingCommands = [];
	mgmt.database.getCustomCommands = async () => existingCommands;
	mgmt.database.saveCustomCommand = async (groupId, cmd) => savedCommands.push({ groupId, cmd });
	mgmt.database.updateCustomCommand = async (groupId, cmd) =>
		updatedCommands.push({ groupId, cmd });
	mgmt.database.clearCache = () => {};

	// 1. Criação direta: body contém "g-addCmd", extrai o resto intacto (com quebras de linha)
	{
		const msg = msgTexto("!g-addCmd oi linha 1\nlinha 2", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommand(bot, msg, ["oi", "linha", "1", "linha", "2"], group);
		assert.strictEqual(savedCommands.length, 1, "Comando direto deve ser salvo");
		assert.strictEqual(savedCommands[0].cmd.startsWith, "oi");
		assert.strictEqual(
			savedCommands[0].cmd.responses[0],
			"linha 1\nlinha 2",
			"Caminho direto deve preservar o texto extraído do body"
		);
		console.log("OK: criação direta extrai o body intacto");
	}

	// 2. Criação via alias: body é a mensagem do alias, sem "g-addCmd".
	//    O indexOf falhava (-1) e gravava "-oi}" em vez do texto dos args.
	{
		savedCommands.length = 0;
		const msg = msgTexto("!adc oi {cmd-slots all}", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		// Args como chegam ao comando durante execução embutida do alias
		await mgmt.addCustomCommand(bot, msg, ["oi", "{cmd-slots", "all}"], group);
		assert.strictEqual(savedCommands.length, 1, "Comando via alias deve ser salvo");
		assert.strictEqual(savedCommands[0].cmd.startsWith, "oi");
		assert.strictEqual(
			savedCommands[0].cmd.responses[0],
			"{cmd-slots all}",
			"Via alias deve cair no fallback dos args e gravar a variável completa"
		);
		console.log("OK: criação via alias grava a resposta completa (fallback dos args)");
	}

	// 3. addCmdReply via alias: mesmo padrão, deve usar o fallback dos args
	{
		existingCommands = [
			{ startsWith: "oi", responses: ["primeira"], active: true, deleted: false }
		];
		updatedCommands.length = 0;
		const msg = msgTexto("!adc2 oi {cmd-slots 5}", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommandReply(bot, msg, ["oi", "{cmd-slots", "5}"], group);
		assert.strictEqual(updatedCommands.length, 1, "Resposta via alias deve ser atualizada");
		const respostas = updatedCommands[0].cmd.responses;
		assert.deepStrictEqual(
			respostas,
			["primeira", "{cmd-slots 5}"],
			"addCmdReply via alias deve anexar a resposta completa"
		);
		console.log("OK: addCmdReply via alias anexa a resposta completa");
	}

	console.log("--- TODOS OS TESTES PASSARAM! ---");
}

runTests()
	.then(() => {
		process.exit(0);
	})
	.catch((error) => {
		console.error("FALHOU:", error);
		process.exit(1);
	});
