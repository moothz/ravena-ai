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
	mgmt.database.saveCustomCommand = async (groupId, cmd) => {
		savedCommands.push({ groupId, cmd });
		return true;
	};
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

	// 3. Criação direta em minúsculas e com espaços extras/quebra após o gatilho
	{
		savedCommands.length = 0;
		const msg = msgTexto("!g-addcmd   oi2\nlinha A\nlinha B", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommand(bot, msg, ["oi2", "linha", "A", "linha", "B"], group);
		assert.strictEqual(savedCommands.length, 1, "Comando em minúsculas deve ser salvo");
		assert.strictEqual(
			savedCommands[0].cmd.responses[0],
			"linha A\nlinha B",
			"Chamada direta case-insensitive deve preservar quebras de linha"
		);
		console.log("OK: criação direta case-insensitive com whitespace flexível preserva quebras");
	}

	// 4. Alias cuja própria resposta menciona "!g-addCmd <gatilho>" no meio do texto:
	//    a regex ancorada no início não pode fatiar a partir da menção interna.
	{
		savedCommands.length = 0;
		const msg = msgTexto("!adc ajuda Use !g-addCmd ajuda texto", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommand(bot, msg, ["ajuda", "Use", "!g-addCmd", "ajuda", "texto"], group);
		assert.strictEqual(
			savedCommands.length,
			1,
			"Comando via alias citando g-addCmd deve ser salvo"
		);
		assert.strictEqual(
			savedCommands[0].cmd.responses[0],
			"Use !g-addCmd ajuda texto",
			"Menção interna a !g-addCmd não deve truncar a resposta"
		);
		console.log("OK: alias que menciona !g-addCmd no meio do texto não é truncado");
	}

	// 5. Prefixo e gatilho com caracteres especiais de regex (ex.: "." e "+")
	{
		savedCommands.length = 0;
		const dotGroup = { id: "120363000000000099@g.us", prefix: ".", name: "Grupo Ponto" };
		const msg = msgTexto(".g-addCmd v2.0+ linha 1\nlinha 2", { group: dotGroup.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommand(bot, msg, ["v2.0+", "linha", "1", "linha", "2"], dotGroup);
		assert.strictEqual(savedCommands.length, 1, "Comando com chars de regex deve ser salvo");
		assert.strictEqual(
			savedCommands[0].cmd.responses[0],
			"linha 1\nlinha 2",
			"Escape de regex em prefixo e gatilho deve preservar o body"
		);
		console.log("OK: prefixo e gatilho com metacaracteres de regex funcionam");
	}

	// 6. addCmdReply direto e via alias
	{
		existingCommands = [
			{ startsWith: "oi", responses: ["primeira"], active: true, deleted: false }
		];
		updatedCommands.length = 0;
		const msgDirect = msgTexto("!g-addcmdreply oi segunda\nterceira", { group: group.id });
		msgDirect.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommandReply(bot, msgDirect, ["oi", "segunda", "terceira"], group);
		assert.strictEqual(updatedCommands.length, 1, "Resposta direta deve ser atualizada");
		assert.deepStrictEqual(
			updatedCommands[0].cmd.responses,
			["primeira", "segunda\nterceira"],
			"addCmdReply direto case-insensitive deve preservar quebras de linha"
		);

		updatedCommands.length = 0;
		const msg = msgTexto("!adc2 oi {cmd-slots 5}", { group: group.id });
		msg.origin.getQuotedMessage = async () => null;
		await mgmt.addCustomCommandReply(bot, msg, ["oi", "{cmd-slots", "5}"], group);
		assert.strictEqual(updatedCommands.length, 1, "Resposta via alias deve ser atualizada");
		const respostas = updatedCommands[0].cmd.responses;
		assert.deepStrictEqual(
			respostas,
			["primeira", "segunda\nterceira", "{cmd-slots 5}"],
			"addCmdReply via alias deve anexar a resposta completa"
		);
		console.log("OK: addCmdReply direto e via alias funcionam");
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
