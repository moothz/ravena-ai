// src/testing/test_cmd_folders.js
// Pastas de comandos personalizados do grupo: normalização de nomes, agrupamento,
// texto do !cmd-grupo (agrupado e por pasta) e os comandos !g-addPasta / !g-delPasta /
// !g-cmd-setPasta do Management com banco stubado.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");

const GROUP_ID = "120363000000000099@g.us";
const USER_JID = "5511999990000@s.whatsapp.net";

function makeMessage() {
	return {
		author: USER_JID,
		authorName: "Tester",
		group: GROUP_ID,
		content: "!g-addPasta"
	};
}

function makeBot() {
	return {
		prefix: "!",
		eventHandler: {
			commandHandler: {
				loadCustomCommandsForGroup: async () => {}
			}
		}
	};
}

function makeFakeDatabase() {
	const state = {
		folders: [], // [{ name, createdBy, createdAt }]
		commands: [] // comandos personalizados (objetos completos)
	};
	return {
		state,
		async getCmdFolders(groupId) {
			return state.folders.map((f) => ({ ...f }));
		},
		async addCmdFolder(groupId, name, createdBy) {
			if (state.folders.some((f) => f.name === name)) return false;
			state.folders.push({ name, createdBy: createdBy ?? null, createdAt: Date.now() });
			return true;
		},
		async deleteCmdFolder(groupId, name) {
			const idx = state.folders.findIndex((f) => f.name === name);
			if (idx === -1) return false;
			state.folders.splice(idx, 1);
			return true;
		},
		async getCustomCommands(groupId) {
			return state.commands.map((c) => ({ ...c }));
		},
		async updateCustomCommand(groupId, command) {
			const idx = state.commands.findIndex((c) => c.startsWith === command.startsWith);
			if (idx === -1) state.commands.push({ ...command });
			else state.commands[idx] = { ...command };
			return true;
		},
		clearCache() {}
	};
}

function makeCommand(startsWith, folder) {
	return {
		startsWith,
		responses: [`resposta de ${startsWith}`],
		adminOnly: false,
		active: true,
		deleted: false,
		count: 0,
		folder: folder ?? null,
		metadata: { createdBy: USER_JID, createdAt: Date.now() }
	};
}

async function runTests() {
	console.log("=== INICIANDO TESTES: PASTAS DE COMANDOS PERSONALIZADOS ===");

	const {
		normalizeCmdFolderName,
		cmdFolderOf,
		groupCustomCommandsByFolder
	} = require("../utils/cmdFolders");

	// 1. Normalização de nomes de pasta
	console.log("\n--- Teste 1: normalizeCmdFolderName ---");
	{
		assert.strictEqual(normalizeCmdFolderName("Jogos"), "jogos");
		assert.strictEqual(normalizeCmdFolderName("  jogos_2026-x "), "jogos_2026-x");
		assert.strictEqual(normalizeCmdFolderName("café"), "café", "deve aceitar acentos");
		assert.strictEqual(normalizeCmdFolderName("meus comandos"), null, "não aceita espaço");
		assert.strictEqual(
			normalizeCmdFolderName("a!".concat("b".repeat(40))),
			null,
			"limite 30 chars"
		);
		assert.strictEqual(normalizeCmdFolderName(""), null);
		assert.strictEqual(normalizeCmdFolderName(null), null);
		assert.strictEqual(normalizeCmdFolderName(undefined), null);
		console.log("✓ Normalização ok.");
	}

	// 2. Agrupamento por pasta (comandos com pasta morta vão para a raiz)
	console.log("\n--- Teste 2: groupCustomCommandsByFolder ---");
	{
		const commands = [
			makeCommand("a", "jogos"),
			makeCommand("b", "jogos"),
			makeCommand("c", "meme"),
			makeCommand("d", "pasta-que-nao-existe"),
			makeCommand("e", null)
		];
		const { groups, root } = groupCustomCommandsByFolder(commands, [
			{ name: "jogos" },
			{ name: "meme" }
		]);
		assert.deepStrictEqual([...groups.keys()], ["jogos", "meme"], "ordem das pastas preservada");
		assert.deepStrictEqual(
			groups.get("jogos").map((c) => c.startsWith),
			["a", "b"]
		);
		assert.deepStrictEqual(
			groups.get("meme").map((c) => c.startsWith),
			["c"]
		);
		assert.deepStrictEqual(
			root.map((c) => c.startsWith).sort(),
			["d", "e"],
			"pasta morta e sem pasta vão para a raiz"
		);
		assert.strictEqual(cmdFolderOf(makeCommand("x", "A")), "a");
		console.log("✓ Agrupamento ok.");
	}

	// 3. Texto do !cmd-grupo agrupado e por pasta
	console.log("\n--- Teste 3: textos do !cmd-grupo (Menu.js) ---");
	{
		const {
			buildGroupedCustomCommandsText,
			buildFolderCustomCommandsText
		} = require("../functions/Menu");

		const commands = [
			makeCommand("bomdia", "jogos"),
			makeCommand("pix", "jogos"),
			makeCommand("meme", "meme"),
			makeCommand("aviso")
		];
		const folders = [{ name: "jogos" }, { name: "meme" }];

		const grouped = buildGroupedCustomCommandsText(commands, folders, "!");
		assert.ok(grouped.includes("📋 *Comandos Personalizados do Grupo*"), "cabeçalho geral");
		assert.ok(grouped.includes("📁 *jogos*"), "seção da pasta jogos");
		assert.ok(grouped.includes("📁 *meme*"), "seção da pasta meme");
		assert.ok(grouped.includes("📄 *Sem pasta*"), "seção sem pasta");
		assert.ok(
			grouped.indexOf("📁 *jogos*") < grouped.indexOf("📁 *meme*"),
			"ordem das pastas segue a lista"
		);
		assert.ok(
			grouped.indexOf("📁 *meme*") < grouped.indexOf("📄 *Sem pasta*"),
			"sem pasta por último"
		);
		assert.ok(grouped.includes("• *!pix*"), "comando listado com prefixo");

		// Pasta vazia não aparece no resumo agrupado
		const groupedVazia = buildGroupedCustomCommandsText(
			[makeCommand("meme", "meme")],
			[{ name: "jogos" }, { name: "meme" }],
			"!"
		);
		assert.ok(!groupedVazia.includes("📁 *jogos*"), "pasta vazia não aparece no resumo");

		// Visão de uma pasta
		const folderView = buildFolderCustomCommandsText(commands, "jogos", "!");
		assert.ok(folderView.includes('📁 *Comandos da pasta "jogos"*'), "cabeçalho da pasta");
		assert.ok(
			folderView.includes("• *!bomdia*") && folderView.includes("• *!pix*"),
			"só os da pasta"
		);
		assert.ok(!folderView.includes("• *!meme*"), "não vaza outra pasta");

		const folderVazia = buildFolderCustomCommandsText(commands, "outro", "!");
		assert.ok(folderVazia.includes("Pasta vazia"), "aviso de pasta vazia");
		assert.ok(folderVazia.includes("!g-cmd-setPasta <comando> outro"), "dica de movimento");
		console.log("✓ Textos do !cmd-grupo ok.");
	}

	// 4. !g-addPasta / !g-delPasta / !g-cmd-setPasta (Management)
	console.log("\n--- Teste 4: comandos !g-addPasta, !g-delPasta e !g-cmd-setPasta ---");
	{
		const Management = require("../commands/Management");
		const management = new Management();
		const fakeDb = makeFakeDatabase();
		management.database = fakeDb;

		const bot = makeBot();
		const message = makeMessage();
		const group = { id: GROUP_ID, prefix: "!" };

		// addCmdFolder: sem argumento pede exemplo
		const semArgs = await management.addCmdFolder(bot, message, [], group);
		assert.ok(semArgs.content.includes("Exemplo"), "sem args pede exemplo");

		// addCmdFolder: nome inválido
		const invalida = await management.addCmdFolder(bot, message, ["meus comandos"], group);
		assert.ok(invalida.content.includes("inválido"), "nome com espaço é recusado");

		// addCmdFolder: cria com sucesso
		const criada = await management.addCmdFolder(bot, message, ["Jogos"], group);
		assert.ok(criada.content.includes("Pasta *jogos* criada"), "cria normalizando para minúsculas");
		assert.deepStrictEqual(
			fakeDb.state.folders.map((f) => f.name),
			["jogos"]
		);

		// addCmdFolder: duplicada é recusada
		const duplicada = await management.addCmdFolder(bot, message, ["jogos"], group);
		assert.ok(duplicada.content.includes("Já existe"), "duplicada é recusada");

		// setCmdFolder: sem argumentos pede exemplo
		const semArgSet = await management.setCmdFolder(bot, message, ["pix"], group);
		assert.ok(semArgSet.content.includes("Exemplo"), "setPasta sem pasta pede exemplo");

		// setCmdFolder: comando inexistente
		const cmdSumiu = await management.setCmdFolder(bot, message, ["naoexiste", "jogos"], group);
		assert.ok(cmdSumiu.content.includes("não encontrado"), "comando inexistente");

		fakeDb.state.commands.push(makeCommand("pix"), makeCommand("bomdia"));

		// setCmdFolder: pasta inexistente
		const pastaSumiu = await management.setCmdFolder(bot, message, ["pix", "fantasma"], group);
		assert.ok(pastaSumiu.content.includes("não encontrada"), "pasta inexistente");

		// setCmdFolder: move para a pasta
		const movido = await management.setCmdFolder(bot, message, ["PIX", "jogos"], group);
		assert.ok(movido.content.includes("pasta *jogos*"), "move com sucesso");
		assert.strictEqual(fakeDb.state.commands.find((c) => c.startsWith === "pix").folder, "jogos");

		// setCmdFolder: aceita gatilho com prefixo (!bomdia)
		const movidoComPrefixo = await management.setCmdFolder(
			bot,
			message,
			["!bomdia", "jogos"],
			group
		);
		assert.ok(
			movidoComPrefixo.content.includes("pasta *jogos*"),
			"remove prefixo do gatilho antes de buscar o comando"
		);
		assert.strictEqual(
			fakeDb.state.commands.find((c) => c.startsWith === "bomdia").folder,
			"jogos"
		);

		// setCmdFolder: nome de pasta com espaço é recusado (não trunca para a primeira palavra)
		const pastaComEspaco = await management.setCmdFolder(
			bot,
			message,
			["pix", "jogos", "extras"],
			group
		);
		assert.ok(
			pastaComEspaco.content.includes("inválido"),
			"pasta com múltiplos tokens é recusada como inválida"
		);

		// setCmdFolder: tira da pasta com "-"
		const removido = await management.setCmdFolder(bot, message, ["pix", "-"], group);
		assert.ok(removido.content.includes("sem pasta"), "tira da pasta");
		assert.strictEqual(fakeDb.state.commands.find((c) => c.startsWith === "pix").folder, null);

		// delCmdFolder: inexistente
		const sumiu = await management.deleteCmdFolder(bot, message, ["fantasma"], group);
		assert.ok(sumiu.content.includes("não encontrada"), "delPasta de pasta inexistente");

		// delCmdFolder: apaga existente
		await management.addCmdFolder(bot, message, ["meme"], group);
		const apagada = await management.deleteCmdFolder(bot, message, ["jogos"], group);
		assert.ok(apagada.content.includes("Pasta *jogos* apagada"), "apaga pasta");
		assert.deepStrictEqual(
			fakeDb.state.folders.map((f) => f.name),
			["meme"]
		);

		// Os comandos continuam existindo (a pasta era só agrupamento)
		assert.strictEqual(fakeDb.state.commands.length, 2, "comandos não são apagados junto");
		console.log("✓ Comandos !g-addPasta/!g-delPasta/!g-cmd-setPasta ok.");
	}

	console.log("\n=== TODOS OS TESTES DE PASTAS PASSARAM ===");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
