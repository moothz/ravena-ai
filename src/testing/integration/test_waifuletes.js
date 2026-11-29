require("../guard").integration();
const assert = require("assert");
const FakeBot = require("../FakeBot");
const EventHandler = require("../../EventHandler");
const { createMessage } = require("../FakeMessage");
const waifuModule = require("../../functions/WaifuCommands");

async function runTests() {
	console.log("=== Iniciando Testes de WaifuCommands ===");

	// 1. Validar comandos exportados
	console.log(`[Teste 1] Validando exportação de comandos...`);
	assert.ok(Array.isArray(waifuModule.commands), "commands deve ser um array");
	assert.ok(
		waifuModule.commands.length >= 40,
		`Esperado >= 40 comandos/aliases, recebido: ${waifuModule.commands.length}`
	);

	// Verificar se os comandos essenciais estão presentes
	const cmdNames = new Set(waifuModule.commands.map((c) => c.name));
	const requiredCommands = [
		"mu-roll",
		"mu-r",
		"mu-w",
		"mu-rollm",
		"mu-rollf",
		"mu-casar",
		"mu-claim",
		"mu-c",
		"mu-divorciar",
		"mu-div",
		"mu-like",
		"mu-diario",
		"mu-daily",
		"mu-dk",
		"mu-saldo",
		"mu-k",
		"mu-harem",
		"mu-h",
		"mu-perfil",
		"mu-p",
		"mu-wishlist",
		"mu-wl",
		"mu-desejar",
		"mu-wish",
		"mu-removerdesejo",
		"mu-rmwish",
		"mu-favorito",
		"mu-fav",
		"mu-soulmates",
		"mu-sm",
		"mu-ranking",
		"mu-top",
		"mu-topchars",
		"mu-personagens",
		"mu-chars",
		"mu-char",
		"mu-info",
		"mu-cooldowns",
		"mu-cd",
		"mu-chances",
		"mu-taxas",
		"mu-prob"
	];

	for (const req of requiredCommands) {
		assert.ok(cmdNames.has(req), `Comando/alias obrigatório ausente: ${req}`);
	}
	console.log(
		`✓ Todos os ${requiredCommands.length} comandos e aliases principais foram encontrados com sucesso.`
	);

	// 2. Setup do bot de teste
	const bot = new FakeBot({ id: "test-waifu-bot", grupoLogs: "120363000000000000@g.us" });
	const eventHandler = new EventHandler();

	// Garantir que os comandos fixos foram carregados
	console.log("Aguardando carregamento de comandos fixos...");
	await eventHandler.commandHandler.fixedCommands.loadCommands();
	console.log(
		`Comandos carregados: ${eventHandler.commandHandler.fixedCommands.getAllCommands().length}`
	);

	const testUser = "5511999990001@s.whatsapp.net";
	const testGroup = "120363999999999999@g.us";

	async function waitForReply(maxMs = 15000) {
		const start = Date.now();
		while (Date.now() - start < maxMs) {
			if (bot.capturedMessages.length > 0) return bot.capturedMessages;
			await new Promise((r) => setTimeout(r, 100));
		}
		return bot.capturedMessages;
	}

	// 3. Testar busca de personagens (!mu-personagens)
	console.log(`[Teste 2] Executando !mu-personagens Frieren...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgBusca = createMessage({
		content: "!mu-personagens Frieren",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgBusca);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-personagens");
	console.log(
		`✓ Resposta de busca recebida: ${bot.capturedMessages[0]?.content?.substring(0, 50)}...`
	);

	// 4. Testar detalhes de personagem (!mu-char)
	console.log(`[Teste 3] Executando !mu-char 0-08-lord-of-mysteries...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgChar = createMessage({
		content: "!mu-char 0-08-lord-of-mysteries",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgChar);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-char");
	console.log(`✓ Resposta de char recebida.`);

	// 5. Testar consulta de saldo (!mu-saldo)
	console.log(`[Teste 4] Executando !mu-saldo...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgSaldo = createMessage({
		content: "!mu-saldo",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgSaldo);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-saldo");
	console.log(`✓ Resposta de saldo: ${bot.capturedMessages[0]?.content}`);

	// 6. Testar harém (!mu-harem)
	console.log(`[Teste 5] Executando !mu-harem...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgHarem = createMessage({
		content: "!mu-harem",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgHarem);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-harem");
	console.log(`✓ Resposta de harém: ${bot.capturedMessages[0]?.content?.substring(0, 50)}...`);

	// 7. Testar ranking de Zinthos (!mu-ranking)
	console.log(`[Teste 6] Executando !mu-ranking...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgRanking = createMessage({
		content: "!mu-ranking",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgRanking);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-ranking");
	console.log(`✓ Resposta de ranking recebida.`);

	// 8. Testar ranking de personagens populares (!mu-topchars)
	console.log(`[Teste 7] Executando !mu-topchars...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgTop = createMessage({
		content: "!mu-topchars",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgTop);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-topchars");
	console.log(`✓ Resposta de top characters recebida.`);

	// 9. Testar cooldowns (!mu-cooldowns)
	console.log(`[Teste 8] Executando !mu-cooldowns...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgCd = createMessage({
		content: "!mu-cooldowns",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgCd);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-cooldowns");
	console.log(`✓ Resposta de cooldowns: ${bot.capturedMessages[0]?.content?.substring(0, 60)}...`);

	// 10. Testar Wishlist (!mu-wishlist, !mu-desejar, !mu-removerdesejo)
	console.log(`[Teste 9] Executando fluxo de Wishlist...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgAddWish = createMessage({
		content: "!mu-desejar 0-08-lord-of-mysteries",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgAddWish);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-desejar");

	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgRmWish = createMessage({
		content: "!mu-removerdesejo 0-08-lord-of-mysteries",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgRmWish);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-removerdesejo");
	console.log(`✓ Fluxo de Wishlist passou.`);

	// 10.1. Testar !waifus (Guia com probabilidades e limite de 100)
	console.log(`[Teste 9.1] Executando !waifus...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgWaifus = createMessage({
		content: "!waifus",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgWaifus);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !waifus");
	const waifusContent = bot.capturedMessages[0]?.content || "";
	assert.ok(waifusContent.includes("1000"), "!waifus deveria mencionar limite de 1000 na wishlist");
	assert.ok(
		waifusContent.includes("Comum") || waifusContent.includes("93"),
		"!waifus deveria listar probabilidades das categorias"
	);
	console.log(`✓ Guia !waifus com probabilidades e limite de 1000 passou.`);

	// 10.2. Testar !mu-chances
	console.log(`[Teste 9.2] Executando !mu-chances...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgChances = createMessage({
		content: "!mu-chances",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgChances);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-chances");
	const chancesContent = bot.capturedMessages[0]?.content || "";
	assert.ok(chancesContent.includes("PROBABILIDADES"), "!mu-chances deveria exibir probabilidades");
	assert.ok(chancesContent.includes("100"), "!mu-chances deveria mencionar limite de 100");
	assert.ok(
		chancesContent.includes("0,80%"),
		"!mu-chances deve informar o cap de 0,80% no roll para lendários"
	);
	assert.ok(
		chancesContent.includes("R$ 450 (10x)"),
		"!mu-chances deve informar o cap de lendários em R$ 450 (10x)"
	);
	assert.ok(
		chancesContent.includes("R$ 250 (20x)"),
		"!mu-chances deve informar o cap da wishlist em R$ 250 (20x)"
	);
	console.log(`✓ Comando !mu-chances passou.`);

	// 11. Testar Roll de personagem (!mu-roll)
	console.log(`[Teste 10] Executando !mu-roll...`);
	const rollUser = `551177777${Date.now().toString().slice(-4)}@s.whatsapp.net`;
	const rollGroup = `120363${Date.now().toString().slice(-8)}@g.us`;

	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgRoll = createMessage({
		content: "!mu-roll",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgRoll);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-roll");
	console.log(`✓ Resposta de roll recebida (com mídia ou texto).`);

	// 12. Testar Casamento com o personagem rolado (!mu-casar)
	console.log(`[Teste 11] Executando !mu-casar pós-roll...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgCasar = createMessage({
		content: "!mu-casar",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgCasar);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-casar");
	const casarText =
		typeof bot.capturedMessages[0]?.content === "string"
			? bot.capturedMessages[0]?.content
			: bot.capturedMessages[0]?.caption || "";
	console.log(`✓ Resposta de casamento: ${casarText.substring(0, 60)}...`);

	// 12.1. Testar Favoritar Waifu do Harém (!mu-favorito)
	console.log(`[Teste 11.1] Executando !mu-favorito...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgFavNotInHarem = createMessage({
		content: "!mu-favorito frieren-que-nao-ta-no-harem",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgFavNotInHarem);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-favorito");
	assert.ok(
		bot.capturedMessages[0]?.content?.includes("não faz parte do seu harém") ||
			bot.capturedMessages[0]?.content?.includes("não encontrado"),
		"Deveria avisar que personagem não está no harém"
	);
	console.log(`✓ Resposta de favorito não no harém validada.`);

	// Testa favoritar o personagem casado do harém
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgCheckHarem = createMessage({
		content: "!mu-harem",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgCheckHarem);
	await waitForReply();
	const haremText = bot.capturedMessages[0]?.content || "";
	const matchId = haremText.match(/ID: `([^`]+)`/);
	if (matchId && matchId[1]) {
		const marriedCharId = matchId[1];
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		const msgFavSuccess = createMessage({
			content: `!mu-favorito ${marriedCharId}`,
			author: rollUser,
			authorName: "RollTester",
			group: rollGroup
		});
		await eventHandler.processMessage(bot, msgFavSuccess);
		await waitForReply();
		assert.ok(
			bot.capturedMessages.length > 0,
			"Deveria responder ao comando !mu-favorito com sucesso"
		);
		assert.ok(
			bot.capturedMessages[0]?.content?.includes("favorita em destaque"),
			"Mensagem deveria confirmar waifu favorita em destaque"
		);
		console.log(
			`✓ Definição de favorito com sucesso validada: ${bot.capturedMessages[0]?.content?.substring(0, 60)}...`
		);

		// Desfaz casamento do teste para não deixar waifu presa no banco
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		const msgDivorce = createMessage({
			content: `!mu-divorciar ${marriedCharId}`,
			author: rollUser,
			authorName: "RollTester",
			group: rollGroup
		});
		await eventHandler.processMessage(bot, msgDivorce);
		await waitForReply();
		console.log(`✓ Divórcio de limpeza do teste executado para ${marriedCharId}.`);
	}

	// 13. Testar Diário de Zinthos (!mu-diario)
	console.log(`[Teste 12] Executando !mu-diario...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgDaily = createMessage({
		content: "!mu-diario",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgDaily);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-diario");
	console.log(`✓ Resposta de diário: ${bot.capturedMessages[0]?.content?.substring(0, 60)}...`);

	// 14. Testar Saldo de Zinthos (!mu-zinthos)
	console.log(`[Teste 13] Executando !mu-zinthos...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgZinthos = createMessage({
		content: "!mu-zinthos",
		author: rollUser,
		authorName: "RollTester",
		group: rollGroup
	});
	await eventHandler.processMessage(bot, msgZinthos);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !mu-zinthos");
	assert.ok(
		bot.capturedMessages[0]?.content?.includes("Zinthos"),
		"Mensagem de saldo deve conter Zinthos"
	);
	console.log(
		`✓ Resposta de saldo Zinthos: ${bot.capturedMessages[0]?.content?.substring(0, 60)}...`
	);

	// 15. Testar Guia Completo do Jogo (!waifus / !munae)
	console.log(`[Teste 14] Executando !waifus (guia explicativo e lista de comandos)...`);
	eventHandler.commandHandler.userDebounceMap.clear();
	bot.resetCapture();
	const msgGuia = createMessage({
		content: "!waifus",
		author: testUser,
		authorName: "TestPlayer",
		group: testGroup
	});
	await eventHandler.processMessage(bot, msgGuia);
	await waitForReply();
	assert.ok(bot.capturedMessages.length > 0, "Deveria responder ao comando !waifus");
	assert.ok(
		bot.capturedMessages[0]?.content?.includes("Clone Não-Oficial do Mudae"),
		"Mensagem deve conter aviso de clone não-oficial do Mudae"
	);
	assert.ok(
		bot.capturedMessages[0]?.content?.includes("!mu-roll"),
		"Mensagem deve listar os comandos principais"
	);
	console.log(`✓ Resposta do guia !waifus validada com sucesso.`);

	console.log("=== Todos os testes de WaifuCommands foram concluídos com SUCESSO! ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Falha nos testes de WaifuCommands:", err);
	process.exit(1);
});
