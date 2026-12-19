process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const DonorBonusService = require("../services/DonorBonusService");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");

async function runTests() {
	console.log("=== INICIANDO TESTES DO SISTEMA DE BÔNUS DE DOADORES ===");

	// 1. Testes de cálculo de bônus por valor
	console.log("\n--- 1. Testando cálculos de bônus (DonorBonusService.calculateBonuses) ---");

	// R$ 10
	const b10 = DonorBonusService.calculateBonuses(10);
	assert.strictEqual(b10.pesca.baits, 20, "R$10 deve conceder 20 iscas");
	assert.strictEqual(b10.slots.coins, 30, "R$10 deve conceder 30 moedas");
	assert.strictEqual(b10.pesca.simpleItemsCount, 2, "R$10 deve conceder 2 itens simples");
	assert.strictEqual(b10.pesca.mediumItemsCount, 0, "R$10 não atinge faixa média");
	assert.strictEqual(b10.pesca.totalHighItems, 0, "R$10 não atinge faixa alta");
	assert.strictEqual(b10.runas, 500, "R$10 deve conceder 500 Runas");
	assert.strictEqual(b10.mythicSlots, 0, "R$10: 0 slots míticos");
	assert.strictEqual(b10.waifu.bonusRolls, 15, "R$10: 1 bloco * 15 rolls (mínimo de 15)");
	assert.strictEqual(b10.waifu.rarityMultipliers.RARE, 1.2, "R$10: RARE 1.20x");
	assert.strictEqual(b10.waifu.rarityMultipliers.EPIC, 1.35, "R$10: EPIC 1.35x");
	assert.strictEqual(b10.waifu.rarityMultipliers.LEGENDARY, 1.2, "R$10: LEGENDARY 1.20x");
	assert.strictEqual(b10.waifu.wishlistMultiplier, null, "R$10: wishlist não ativada");
	assert.strictEqual(b10.pinto.bonusPercent, 10, "R$10: pinto +10%");
	console.log("✓ R$ 10 cálculos OK");

	// Validação direta do helper getRollsPer10Block
	assert.strictEqual(DonorBonusService.getRollsPer10Block(9), 15, "9 rolls: ceil(4.5)=5 -> min 15");
	assert.strictEqual(DonorBonusService.getRollsPer10Block(10), 15, "10 rolls: ceil(5)=5 -> min 15");
	assert.strictEqual(
		DonorBonusService.getRollsPer10Block(30),
		15,
		"30 rolls: ceil(15)=15 -> min 15"
	);
	assert.strictEqual(DonorBonusService.getRollsPer10Block(31), 16, "31 rolls: ceil(15.5)=16");
	assert.strictEqual(DonorBonusService.getRollsPer10Block(120), 60, "120 rolls: ceil(60)=60");
	console.log("✓ getRollsPer10Block helper OK");

	// R$ 20
	const b20 = DonorBonusService.calculateBonuses(20);
	assert.strictEqual(b20.pesca.baits, 40, "R$20 deve conceder 40 iscas");
	assert.strictEqual(b20.slots.coins, 60, "R$20 deve conceder 60 moedas");
	assert.strictEqual(b20.pesca.simpleItemsCount, 4, "R$20 deve conceder 4 itens simples");
	assert.strictEqual(b20.pesca.mediumItemsCount, 1, "R$20 deve conceder 1 item médio");
	assert.strictEqual(b20.pesca.totalHighItems, 0, "R$20 não atinge faixa alta");
	assert.strictEqual(
		b20.waifu.renewClaimCooldowns,
		true,
		"R$20 deve ativar renovação de cooldowns"
	);
	assert.strictEqual(
		b20.waifu.dailyMarryBlocks,
		0,
		"R$20: 0 blocos de limite diário (precisa de R$30)"
	);
	console.log("✓ R$ 20 cálculos OK");

	// R$ 35
	const b35 = DonorBonusService.calculateBonuses(35);
	assert.strictEqual(b35.pesca.baits, 70, "R$35 deve conceder 70 iscas");
	assert.strictEqual(b35.slots.coins, 105, "R$35 deve conceder 105 moedas");
	assert.strictEqual(b35.pesca.simpleItemsCount, 7, "R$35 deve conceder 7 itens simples");
	assert.strictEqual(b35.pesca.mediumItemsCount, 1, "R$35 deve conceder 1 item médio");
	assert.strictEqual(
		b35.pesca.highItems30to50Count,
		1,
		"R$35 deve conceder 1 item alto da faixa 30-50"
	);
	assert.strictEqual(b35.pesca.totalHighItems, 1, "R$35 total itens altos = 1");
	assert.strictEqual(
		b35.waifu.renewClaimCooldowns,
		true,
		"R$35 deve ativar renovação de cooldowns"
	);
	assert.strictEqual(b35.waifu.dailyMarryBlocks, 1, "R$35 deve conceder 1 bloco de redução diária");
	console.log("✓ R$ 35 cálculos OK");

	// R$ 50
	const b50 = DonorBonusService.calculateBonuses(50);
	assert.strictEqual(b50.pesca.baits, 100, "R$50 deve conceder 100 iscas");
	assert.strictEqual(b50.slots.coins, 150, "R$50 deve conceder 150 moedas");
	assert.strictEqual(b50.pesca.simpleItemsCount, 10, "R$50 deve conceder 10 itens simples");
	assert.strictEqual(b50.pesca.mediumItemsCount, 1, "R$50 deve conceder 1 item médio");
	assert.strictEqual(
		b50.pesca.highItems30to50Count,
		1,
		"R$50 deve conceder 1 item alto faixa 30-50"
	);
	assert.strictEqual(b50.pesca.highItemsAbove50Count, 1, "R$50 base acima de 50 = 1 item alto");
	assert.strictEqual(b50.pesca.totalHighItems, 2, "R$50 total itens altos = 2");
	assert.strictEqual(b50.mythicSlots, 1, "R$50: 1 slot mítico");
	assert.strictEqual(b50.waifu.wishlistMultiplier, 4.0, "R$50 wishlist base = 4.0x (+300%)");
	console.log("✓ R$ 50 cálculos OK");

	// R$ 80
	const b80 = DonorBonusService.calculateBonuses(80);
	assert.strictEqual(b80.pesca.baits, 160, "R$80 deve conceder 160 iscas");
	assert.strictEqual(b80.slots.coins, 240, "R$80 deve conceder 240 moedas");
	assert.strictEqual(b80.pesca.simpleItemsCount, 16, "R$80 deve conceder 16 itens simples");
	assert.strictEqual(b80.pesca.mediumItemsCount, 1, "R$80 deve conceder 1 item médio");
	assert.strictEqual(
		b80.pesca.highItems30to50Count,
		1,
		"R$80 deve conceder 1 item alto faixa 30-50"
	);
	assert.strictEqual(
		b80.pesca.highItemsAbove50Count,
		4,
		"R$80 deve conceder 4 itens altos (1 + 3)"
	);
	assert.strictEqual(b80.pesca.totalHighItems, 5, "R$80 total itens altos = 5");
	assert.strictEqual(b80.waifu.wishlistMultiplier, 6.4, "R$80 wishlist = 6.4x (4.0 + 30*0.08)");
	console.log("✓ R$ 80 cálculos OK");

	// R$ 100 e validação da taxa de lendário ~8%
	const b100 = DonorBonusService.calculateBonuses(100);
	assert.strictEqual(b100.pesca.baits, 200, "R$100 deve conceder 200 iscas");
	assert.strictEqual(b100.slots.coins, 300, "R$100 deve conceder 300 moedas");
	assert.strictEqual(b100.mythicSlots, 2, "R$100: 2 slots míticos");
	assert.strictEqual(b100.waifu.rarityMultipliers.RARE, 3.0, "R$100: RARE 3.0x");
	assert.strictEqual(b100.waifu.rarityMultipliers.EPIC, 4.5, "R$100: EPIC 4.5x");
	assert.strictEqual(b100.waifu.rarityMultipliers.LEGENDARY, 3.0, "R$100: LEGENDARY 3.0x");
	assert.strictEqual(b100.waifu.wishlistMultiplier, 8.0, "R$100: Wishlist 8.0x (+700%)");
	const b300 = DonorBonusService.calculateBonuses(300);
	assert.strictEqual(
		b300.waifu.wishlistMultiplier,
		20.0,
		"R$300: Wishlist capada em 20.0x (+1900%)"
	);

	// Cálculo da probabilidade ponderada de lendário
	const legWeight = 2.5 * b100.waifu.rarityMultipliers.LEGENDARY; // 7.5
	const epicWeight = 8 * b100.waifu.rarityMultipliers.EPIC; // 36
	const rareWeight = 25 * b100.waifu.rarityMultipliers.RARE; // 75
	const uncomWeight = 60;
	const comWeight = 100;
	const totalWeight = legWeight + epicWeight + rareWeight + uncomWeight + comWeight;
	const legChance = (legWeight / totalWeight) * 100;
	console.log(`Chance calculada de Lendário aos R$100: ${legChance.toFixed(2)}% (esperado ~2.7%)`);
	assert.ok(legChance >= 2.5 && legChance <= 3.0, "Chance de lendário deve estar em torno de 2.7%");
	console.log("✓ R$ 100 e calibração de Waifus OK");

	// 2. Testes de cálculo incremental (delta)
	console.log("\n--- 2. Testando cálculo incremental (calculateIncrementalBonuses) ---");
	const inc = DonorBonusService.calculateIncrementalBonuses(80, 50);
	assert.strictEqual(inc.deltaAmount, 30, "Delta amount deve ser 30");
	assert.strictEqual(inc.deltaBaits, 60, "Delta baits deve ser 60 (160 - 100)");
	assert.strictEqual(inc.deltaCoins, 90, "Delta coins deve ser 90 (240 - 150)");
	assert.strictEqual(inc.deltaRunas, 1500, "Delta runas deve ser 1500 (4000 - 2500)");
	assert.strictEqual(inc.deltaSimpleItems, 6, "Delta simple items deve ser 6 (16 - 10)");
	assert.strictEqual(inc.deltaMediumItems, 0, "Delta medium items deve ser 0 (já recebeu)");
	assert.strictEqual(inc.deltaHighItems, 3, "Delta high items deve ser 3 (5 - 2)");
	assert.strictEqual(inc.deltaMythicSlots, 0, "Delta mythic slots deve ser 0 (80 e 50 têm 1)");
	assert.strictEqual(
		inc.deltaBonusRolls,
		45,
		"Delta rolls: 3 blocos de R$10 com teto base 14 (ceil(7)=7 -> min 15) = 45 rolls"
	);
	assert.strictEqual(
		DonorBonusService.calculateIncrementalBonuses(100, 50).deltaMythicSlots,
		1,
		"Delta de 50 para 100 deve conceder 1 slot mítico"
	);

	// Cenário A do usuário: Doador antigo com 120 rolls de teto total (R$1110 -> 9 + 111 = 120 max rolls) doa R$30
	// Esperado: 3 blocos de R$10 * ceil(120 * 0.5) = 3 * 60 = 180 rolls
	const incAntigo = DonorBonusService.calculateIncrementalBonuses(1140, 1110);
	assert.strictEqual(
		incAntigo.deltaBonusRolls,
		180,
		"Doador com 120 rolls doando R$30 deve ganhar 60 * 3 = 180 rolls"
	);

	// Cenário B do usuário: Novo doador com 9 rolls de teto total doa R$10
	// Esperado: 1 bloco de R$10 * max(15, ceil(9 * 0.5)) = 1 * 15 = 15 rolls
	const incNovo = DonorBonusService.calculateIncrementalBonuses(10, 0);
	assert.strictEqual(
		incNovo.deltaBonusRolls,
		15,
		"Novo doador com 9 rolls doando R$10 deve ganhar 15 rolls"
	);

	// Teto absoluto de 207 rolls (9 base + 198 extras em R$1980)
	assert.strictEqual(DonorBonusService.MAX_ROLLS_CAP, 207, "Teto absoluto deve ser 207 rolls");
	assert.strictEqual(
		DonorBonusService.MAX_EXTRA_MAX_ROLLS,
		198,
		"Teto de rolls extras deve ser 198 (207 - 9)"
	);
	assert.strictEqual(
		DonorBonusService.extraMaxRollsFromTotal(-50),
		0,
		"Valor negativo -> 0 extras"
	);
	assert.strictEqual(DonorBonusService.extraMaxRollsFromTotal(1980), 198, "R$1980 -> 198 extras");
	assert.strictEqual(
		DonorBonusService.extraMaxRollsFromTotal(3900),
		198,
		"R$3900 -> limitado a 198 extras"
	);

	const b1980 = DonorBonusService.calculateBonuses(1980);
	assert.strictEqual(b1980.waifu.extraMaxRolls, 198, "R$1980: 198 extras (total 207)");
	const b3900 = DonorBonusService.calculateBonuses(3900);
	assert.strictEqual(b3900.waifu.extraMaxRolls, 198, "R$3900: teto de 198 extras aplicado");
	assert.strictEqual(
		b3900.waifu.bonusRolls,
		b1980.waifu.bonusRolls,
		"R$3900: bonusRolls nao ultrapassa o teto de R$1980"
	);

	// Incremental cruzando o teto (R$1970 -> R$1980): apenas 1 bloco restante (197 -> 198)
	const incCruzandoTeto = DonorBonusService.calculateIncrementalBonuses(1980, 1970);
	assert.strictEqual(
		incCruzandoTeto.deltaBonusRolls,
		103,
		"R$1970 -> R$1980: 1 bloco restante * ceil(206 * 0.5) = 103 rolls"
	);

	// Incremental totalmente acima do teto (R$1990 -> R$3900): blocos contam sem truncar,
	// o teto de 207 só limita o maxRolls. 191 blocos * ceil(207 * 0.5) = 191 * 104 = 19864
	const incAcimaTeto = DonorBonusService.calculateIncrementalBonuses(3900, 1990);
	assert.strictEqual(
		incAcimaTeto.deltaBonusRolls,
		19864,
		"Acima do teto (R$1990 -> R$3900) a recarga continua: 191 blocos * 104 = 19864 rolls"
	);
	console.log("✓ Cálculo incremental e teto de 207 rolls OK");

	// 3. Teste do comando !doar-vantagens via EventHandler e FakeBot
	console.log("\n--- 3. Testando comando !doar-vantagens ---");
	const bot = new FakeBot({ id: "teste", grupoLogs: null, dossieGroups: null });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.fixedCommands.loadCommands();

	async function waitForReply(maxMs = 5000) {
		const start = Date.now();
		while (Date.now() - start < maxMs) {
			if (bot.capturedMessages.length > 0) return bot.capturedMessages;
			await new Promise((r) => setTimeout(r, 100));
		}
		return bot.capturedMessages;
	}

	// Teste com não-doador
	eventHandler.commandHandler.userDebounceMap?.clear();
	bot.resetCapture();
	const msgNaoDoador = createMessage({
		content: "!doar-vantagens",
		group: "120363000000000000@g.us",
		author: "5599999999999@s.whatsapp.net"
	});
	await eventHandler.processMessage(bot, msgNaoDoador);
	await waitForReply();
	const capturedNaoDoador = bot.capturedMessages[bot.capturedMessages.length - 1];
	assert.ok(capturedNaoDoador, "Deve capturar mensagem de resposta");
	const contentNaoDoador = capturedNaoDoador.content || capturedNaoDoador.text;
	assert.ok(
		contentNaoDoador.includes("Você ainda não é um apoiador"),
		"Deve exibir mensagem amigável para não-doador"
	);
	assert.ok(contentNaoDoador.includes("Pescaria:"), "Deve listar regras de Pescaria");
	assert.ok(contentNaoDoador.includes("Caça-Níqueis (Slots):"), "Deve listar regras de Slots");
	assert.ok(contentNaoDoador.includes("Waifus (Mudae):"), "Deve listar regras de Waifus");
	assert.ok(contentNaoDoador.includes("50 Runas"), "Deve citar 50 Runas por real");
	assert.ok(
		contentNaoDoador.includes("Fazenda (Jardim Lutoso):"),
		"Deve listar regras da Fazenda (Jardim Lutoso)"
	);
	assert.ok(
		contentNaoDoador.includes("cap em R$ 450 (10x)"),
		"Deve informar o cap de lendários em R$ 450 (10x)"
	);
	assert.ok(
		contentNaoDoador.includes("cap em R$ 250 (20x)"),
		"Deve informar o cap de wishlist em R$ 250 (20x)"
	);
	assert.ok(
		contentNaoDoador.includes("Rolls no Waifuletes:"),
		"Deve citar bônus de Rolls no Waifuletes a cada R$ 10"
	);
	assert.ok(
		contentNaoDoador.includes("Teto absoluto: *207 rolls*"),
		"Deve informar o teto absoluto de 207 rolls"
	);
	assert.ok(
		contentNaoDoador.includes("mínimo garantido de 15 rolls"),
		"Deve citar mínimo garantido de 15 rolls"
	);
	assert.ok(
		contentNaoDoador.includes("Renovação de Cooldowns de Casamento:"),
		"Deve citar renovação de cooldowns a cada R$20"
	);
	assert.ok(
		contentNaoDoador.includes("Redução do Limite Diário de Casamento:"),
		"Deve citar redução do limite diário a cada R$30"
	);
	console.log("✓ !doar-vantagens para não-doador OK");

	// Teste com doador conhecido (Agrius / 5511981010487)
	eventHandler.commandHandler.userDebounceMap?.clear();
	bot.resetCapture();
	const msgDoador = createMessage({
		content: "!doar-vantagens",
		group: "120363000000000000@g.us",
		author: "5511981010487@s.whatsapp.net"
	});
	await eventHandler.processMessage(bot, msgDoador);
	await waitForReply();
	const capturedDoador = bot.capturedMessages[bot.capturedMessages.length - 1];
	assert.ok(capturedDoador, "Deve capturar mensagem para doador");
	const contentDoador = capturedDoador.content || capturedDoador.text;
	assert.ok(contentDoador.includes("Você é um apoiador!"), "Deve agradecer ao doador");
	assert.ok(contentDoador.includes("iscas"), "Deve listar iscas acumuladas");
	assert.ok(contentDoador.includes("moedas"), "Deve listar moedas acumuladas");
	assert.ok(contentDoador.includes("Runas creditadas"), "Deve listar Runas creditadas");
	assert.ok(
		contentDoador.includes("eficiência extra na rede de pesca (!pesca-rede)"),
		"Deve listar eficiência da rede para doador"
	);
	assert.ok(
		contentDoador.includes("Cinzas Líquidas") && contentDoador.includes("4"),
		"Deve listar 4 Cinzas Líquidas para o doador"
	);
	assert.ok(
		contentDoador.includes("Lágrimas de Midas") && contentDoador.includes("3"),
		"Deve listar 3 Lágrimas de Midas para o doador"
	);
	assert.ok(
		contentDoador.includes("Suspiros Espectrais") && contentDoador.includes("2"),
		"Deve listar 2 Suspiros Espectrais para o doador"
	);
	assert.ok(
		contentDoador.includes("decorações VIP exclusivas") && contentDoador.includes("2"),
		"Deve listar 2 decorações VIP para o doador"
	);
	assert.ok(
		contentDoador.includes("rolls extras no Waifuletes entregues"),
		"Deve listar rolls extras no Waifuletes entregues"
	);
	console.log("✓ !doar-vantagens para apoiador OK");

	// 3.1 Teste do comando !mu-chances para apoiador com caps
	console.log("\n--- 3.1. Testando comando !mu-chances com caps para apoiador ---");
	eventHandler.commandHandler.userDebounceMap?.clear();
	bot.resetCapture();
	const msgChancesDoador = createMessage({
		content: "!mu-chances",
		group: "120363000000000000@g.us",
		author: "5511981010487@s.whatsapp.net"
	});
	await eventHandler.processMessage(bot, msgChancesDoador);
	await waitForReply();
	const capturedChances = bot.capturedMessages[bot.capturedMessages.length - 1];
	assert.ok(capturedChances, "Deve responder ao comando !mu-chances");
	const textChances = capturedChances.content || capturedChances.text;
	assert.ok(textChances.includes("Doador, obrigado!"), "Deve conter header de doador");
	assert.ok(textChances.includes("Lendário"), "Deve conter menção a Lendário");
	assert.ok(textChances.includes("Cap 10x"), "Deve conter menção ao cap de 10x de lendários");
	assert.ok(textChances.includes("Cap 20x"), "Deve conter menção ao cap de 20x de wishlist");
	assert.ok(textChances.includes("Cap no roll: 0,80%"), "Deve indicar cap no roll de lendários");
	assert.ok(textChances.includes("desacoplado"), "Deve indicar bônus desacoplado de lendários");
	console.log("✓ !mu-chances com caps para apoiador OK");

	// 4. Teste de concessão simulada (dry-run)
	console.log("\n--- 4. Testando concessão simulada (awardDonorBonuses dryRun) ---");
	const fakeAgrius = {
		nome: "Agrius Metamorphosis",
		numero: "5511981010487",
		valor: 80,
		bonusesProcessedAmount: 0,
		runasProcessedAmount: 0,
		rollsProcessedAmount: 0
	};
	const resDry = await DonorBonusService.awardDonorBonuses(fakeAgrius, 80, 0, {
		dryRun: true
	});
	assert.strictEqual(resDry.success, true, "Concessão simulada deve ter sucesso");
	assert.strictEqual(resDry.dryRun, true, "Deve confirmar dry-run");
	assert.strictEqual(resDry.delta.deltaBaits, 160, "Deve calcular 160 iscas");
	assert.strictEqual(resDry.delta.deltaCoins, 240, "Deve calcular 240 moedas");
	assert.strictEqual(resDry.delta.deltaRunas, 4000, "Deve calcular 4000 Runas (80 * 50)");
	assert.strictEqual(
		resDry.delta.deltaBonusRolls,
		120,
		"Deve calcular 120 rolls no Waifuletes (8 * 15)"
	);
	assert.strictEqual(
		resDry.delta.renewClaimCooldowns,
		true,
		"R$80 >= 20 deve renovar cooldowns de casamento"
	);
	assert.strictEqual(
		resDry.delta.deltaDailyMarryBlocks,
		2,
		"R$80 deve conceder 2 blocos de redução diária (80 / 30 = 2)"
	);
	assert.strictEqual(
		resDry.chosenItems.length,
		22,
		"Total de itens sorteados deve ser 16 + 1 + 1 + 4 = 22"
	);
	assert(resDry.bonusMsg, "Deve gerar bonusMsg formatada");
	assert(resDry.bonusMsg.includes("+160 iscas"), "Deve conter +160 iscas");
	assert(resDry.bonusMsg.includes("+240 moedas"), "Deve conter +240 moedas");
	assert(resDry.bonusMsg.includes("+4.000 Runas (ᚱ)"), "Deve conter +4.000 Runas (ᚱ)");
	assert(
		resDry.bonusMsg.includes("+120 rolls no Waifuletes"),
		"Deve conter +120 rolls no Waifuletes"
	);
	assert(
		resDry.bonusMsg.includes("Cooldowns de casamento renovados"),
		"Deve conter renovação de cooldowns"
	);
	assert(
		resDry.bonusMsg.includes("-2 lendário, -2 épico, -10 raros, -20 incomuns, -30 comuns"),
		"Deve conter expansão do limite diário"
	);
	assert(resDry.bonusMsg.includes("+22 itens de pesca"), "Deve conter +22 itens de pesca");
	assert(resDry.bonusMsg.includes("Fazenda"), "Deve conter seção da Fazenda");
	assert(resDry.bonusMsg.includes("Cinzas Líquidas"), "Deve conter Cinzas Líquidas");
	assert(resDry.bonusMsg.includes("Lágrimas de Midas"), "Deve conter Lágrimas de Midas");
	assert(resDry.bonusMsg.includes("Suspiros Espectrais"), "Deve conter Suspiros Espectrais");
	assert(resDry.bonusMsg.includes("decorações VIP"), "Deve conter decorações VIP");
	console.log("   bonusMsg formatada:\n" + resDry.bonusMsg);
	console.log("✓ awardDonorBonuses com dryRun e formatBonusMessage OK");

	// 4.1 Teste incremental de Runas (prevenção do bug de cálculo pelo total)
	console.log("\n--- 4.1 Testando concessão incremental de Runas (Bugfix) ---");
	const fakeDonorWithHistory = {
		nome: "DoadorAntigo",
		numero: "5511988887777",
		valor: 40,
		bonusesProcessedAmount: 35,
		runasProcessedAmount: 35,
		zinthosProcessedAmount: 35,
		rollsProcessedAmount: 35
	};
	const resIncremental = await DonorBonusService.awardDonorBonuses(fakeDonorWithHistory, 40, 35, {
		dryRun: true
	});
	assert.strictEqual(
		resIncremental.delta.deltaRunas,
		250,
		"Deve calcular 250 Runas para doação de R$5 (R$40 - R$35), NUNCA 2000 Runas"
	);
	assert.strictEqual(
		resIncremental.delta.deltaBonusRolls,
		15,
		"R$35 -> R$40 cruza a marca de R$40 (4º múltiplo de 10), concedendo 15 rolls"
	);
	console.log("✓ Cálculo incremental de Runas (R$5 novo sobre R$35 = +250 Runas) OK");

	// 4.2 Teste de awardDonorBonuses com bônus dinâmico de rolls
	console.log("\n--- 4.2 Testando concessão dinâmica de rolls (awardDonorBonuses) ---");
	// Cenário A: Usuário antigo com 120 rolls (R$1110 -> 9 + 111 = 120) doando R$30 (agora R$1140)
	const donorAntigo = {
		nome: "DoadorAntigo120",
		numero: "5511987654321",
		valor: 1140,
		bonusesProcessedAmount: 1110,
		runasProcessedAmount: 1110,
		rollsProcessedAmount: 1110
	};
	const resAntigo = await DonorBonusService.awardDonorBonuses(donorAntigo, 1140, 1110, {
		dryRun: true
	});
	assert.strictEqual(
		resAntigo.delta.deltaBonusRolls,
		180,
		"Doador com 120 rolls doando R$30 deve receber 60 * 3 = 180 rolls"
	);
	assert.ok(
		resAntigo.bonusMsg.includes("+180 rolls no Waifuletes"),
		"bonusMsg deve conter +180 rolls"
	);

	// Cenário B: Novo doador com 9 rolls de teto total doando R$10
	const donorNovo = {
		nome: "DoadorNovo9",
		numero: "5511912345678",
		valor: 10,
		bonusesProcessedAmount: 0,
		runasProcessedAmount: 0,
		rollsProcessedAmount: 0
	};
	const resNovo = await DonorBonusService.awardDonorBonuses(donorNovo, 10, 0, {
		dryRun: true
	});
	assert.strictEqual(
		resNovo.delta.deltaBonusRolls,
		15,
		"Novo doador com 9 rolls doando R$10 deve receber 15 rolls (mínimo)"
	);
	assert.ok(resNovo.bonusMsg.includes("+15 rolls no Waifuletes"), "bonusMsg deve conter +15 rolls");

	// Cenário C: Doador acima do teto de 207 rolls (R$1990 -> R$2090) continua recebendo
	// recarga: 10 blocos * ceil(207 * 0.5) = 10 * 104 = 1040 rolls (maxRolls stays 207)
	const donorAcimaTeto = {
		nome: "DoadorTeto207",
		numero: "5511999990009",
		valor: 2090,
		bonusesProcessedAmount: 1990,
		runasProcessedAmount: 1990,
		rollsProcessedAmount: 1990
	};
	const resAcimaTeto = await DonorBonusService.awardDonorBonuses(donorAcimaTeto, 2090, 1990, {
		dryRun: true
	});
	assert.strictEqual(
		resAcimaTeto.delta.deltaBonusRolls,
		1040,
		"Doador acima do teto recebe recarga: 10 blocos * 104 = 1040 rolls no awardDonorBonuses"
	);
	assert.ok(
		resAcimaTeto.bonusMsg.includes("+1040 rolls no Waifuletes"),
		"bonusMsg deve conter +1040 rolls para doador acima do teto"
	);
	console.log(
		"✓ Concessão dinâmica de rolls (Cenários 120 rolls, 9 rolls e recarga acima do teto 207) OK"
	);

	// 5. Teste da mensagem de notificação de donate em grupos logs/avisos
	console.log("\n--- 5. Testando notifyGroupsAboutDonation com e sem número vinculado ---");
	const dummyBot = {
		id: "ravenavip",
		isConnected: true,
		grupoLogs: "logs@g.us",
		grupoAvisos: "avisos@g.us",
		sent: [],
		async sendMessage(target, msg) {
			this.sent.push({ target, msg });
			return { pin: async () => {} };
		}
	};
	const BotAPI = require("../BotAPI");
	const dummyApi = {
		database: {
			getDonorByName: async (name) => {
				if (name === "DoadorComNumero") return { nome: "DoadorComNumero", numero: "5511999999999" };
				return { nome: "DoadorSemNumero", numero: null };
			}
		},
		bots: [dummyBot],
		logger: { error: () => {}, info: () => {} },
		notifyGroupsAboutDonation: BotAPI.prototype.notifyGroupsAboutDonation
	};

	// Doador sem número
	dummyBot.sent = [];
	await dummyApi.notifyGroupsAboutDonation("DoadorSemNumero", 20, "Parabens pelo bot!", 20);
	assert.ok(dummyBot.sent.length >= 2, "Deve enviar para grupoLogs e grupoAvisos");
	assert.ok(
		dummyBot.sent[0].msg.includes("❗️ Ainda não tenho seu número salvo, me chama no grupão!"),
		"Deve incluir aviso de número pendente para doador sem número"
	);
	assert.ok(
		dummyBot.sent[1].msg.includes("❗️ Ainda não tenho seu número salvo, me chama no grupão!"),
		"Deve incluir aviso no grupo de avisos também"
	);

	// Doador com número
	dummyBot.sent = [];
	await dummyApi.notifyGroupsAboutDonation("DoadorComNumero", 50, "Top!", 50);
	assert.ok(dummyBot.sent.length >= 2, "Deve enviar para grupoLogs e grupoAvisos");
	assert.ok(
		!dummyBot.sent[0].msg.includes("❗️ Ainda não tenho seu número salvo, me chama no grupão!"),
		"Não deve incluir aviso de número para doador com número salvo"
	);
	assert.ok(
		!dummyBot.sent[1].msg.includes("❗️ Ainda não tenho seu número salvo, me chama no grupão!"),
		"Não deve incluir aviso no grupo de avisos para doador com número salvo"
	);

	// Doador com bônus concedidos → mensagem anuncia o bônus completo + sufixo de inventário nos cosméticos
	dummyBot.sent = [];
	const bonusResultFake = {
		success: true,
		bonusMsg:
			"\n🎁 *Bônus concedidos:* +40 iscas, +60 moedas, +1.000 Runas (ᚱ), +30 rolls no Waifuletes!" +
			"\n🦇 *Fazenda:* +1 Cinzas Líquidas!" +
			"\n🎨 *Waifuletes:* +1 background (Trama de Moedas)",
		cosmetics: { backgrounds: [{ name: "Trama de Moedas" }], borders: [] },
		cosmeticsSummary: "🎨 *Waifuletes:* +1 background (Trama de Moedas)"
	};
	await dummyApi.notifyGroupsAboutDonation(
		"DoadorComNumero",
		20,
		"Valeu!",
		50,
		null,
		bonusResultFake
	);
	assert.ok(
		dummyBot.sent[0].msg.includes(
			"🎁 *Bônus concedidos:* +40 iscas, +60 moedas, +1.000 Runas (ᚱ), +30 rolls no Waifuletes!"
		),
		"Mensagem deve anunciar o bônus concedido (iscas, moedas, Runas, rolls)"
	);
	assert.ok(
		dummyBot.sent[0].msg.includes("🦇 *Fazenda:* +1 Cinzas Líquidas!"),
		"Mensagem deve anunciar o bônus da fazenda"
	);
	assert.ok(
		dummyBot.sent[0].msg.includes(
			"🎨 *Waifuletes:* +1 background (Trama de Moedas) entregues no inventário de DoadorComNumero no Waifuletes!"
		),
		"Linha de cosméticos deve/carregar o sufixo de inventário"
	);
	assert.ok(
		dummyBot.sent[0].msg.includes("também```\n\n🎁"),
		"Bloco de bônus deve vir após o bloco !doar, separado por linha em branco"
	);

	// Bônus sem cosméticos → sem sufixo de inventário
	dummyBot.sent = [];
	await dummyApi.notifyGroupsAboutDonation("DoadorComNumero", 20, "Valeu!", 50, null, {
		success: true,
		bonusMsg: "\n🎁 *Bônus concedidos:* +40 iscas!",
		cosmetics: null,
		cosmeticsSummary: ""
	});
	assert.ok(
		dummyBot.sent[0].msg.includes("🎁 *Bônus concedidos:* +40 iscas!"),
		"Mensagem deve anunciar bônus mesmo sem cosméticos"
	);
	assert.ok(
		!dummyBot.sent[0].msg.includes("entregues no inventário"),
		"Não deve incluir sufixo de inventário sem cosméticos"
	);

	// Sem bônus pendente (noChanges) → mensagem sem bloco de bônus
	dummyBot.sent = [];
	await dummyApi.notifyGroupsAboutDonation("DoadorComNumero", 20, "Valeu!", 50, null, {
		success: true,
		noChanges: true,
		delta: {},
		message: "Nenhum bônus pendente para conceder"
	});
	assert.ok(
		!dummyBot.sent[0].msg.includes("Bônus concedidos"),
		"Não deve incluir bloco de bônus quando não há bônus pendente"
	);

	// Canal de avisos @newsletter NÃO deve receber notificação de doação
	dummyBot.grupoAvisos = "120363425083483471@newsletter";
	dummyBot.sent = [];
	const originalSendMessage = dummyBot.sendMessage;
	dummyBot.sendMessage = async (target, msg, opts) => {
		dummyBot.sent.push({ target, msg, opts });
		return { pin: async () => {} };
	};
	await dummyApi.notifyGroupsAboutDonation("DoadorNewsletter", 100, "Vida longa!", 100);
	assert.ok(
		!dummyBot.sent.some((s) => s.target === "120363425083483471@newsletter"),
		"Doação NÃO DEVE ser notificada no canal de avisos newsletter"
	);
	dummyBot.sendMessage = originalSendMessage;
	dummyBot.grupoAvisos = "avisos@g.us";

	console.log("✓ notifyGroupsAboutDonation com e sem número + bloco de bônus OK");

	// 6. Teste da resposta de addDonorNumber e addNewDonate no SuperAdmin
	console.log("\n--- 6. Testando addDonorNumber no SuperAdmin ---");
	const SuperAdmin = require("../commands/SuperAdmin");
	const sa = new SuperAdmin();
	sa.isSuperAdmin = () => true;
	const originalUpdateDonorNumber = sa.database.updateDonorNumber;
	const originalGetDonorByName = sa.database.getDonorByName;
	sa.database.updateDonorNumber = async () => true;
	sa.database.getDonorByName = async () => ({
		nome: "Agrius Metamorphosis",
		numero: "5511999998888",
		valor: 50,
		bonusesProcessedAmount: 0
	});

	const dummySaBot = {
		whitelist: [],
		createContact: async (num) => `Contato ${num}`
	};
	const dummyMsg = {
		author: "5511999999999@s.whatsapp.net",
		group: "123@g.us"
	};

	const saRes = await sa.addDonorNumber(dummySaBot, dummyMsg, [
		"5511999998888",
		"Agrius",
		"Metamorphosis"
	]);
	assert.ok(Array.isArray(saRes), "Deve retornar array de ReturnMessage");
	const replyContent = saRes[0].content;
	console.log("   Mensagem do SuperAdmin no addDonorNumber:\n" + replyContent);
	assert.ok(
		replyContent.includes("adicionado com sucesso ao doador Agrius Metamorphosis"),
		"Deve conter mensagem de sucesso"
	);
	assert.ok(
		replyContent.includes(
			"🎁 *Bônus concedidos:* +100 iscas, +150 moedas, +2.500 Runas (ᚱ), +75 rolls no Waifuletes, +13 itens de pesca!"
		),
		"Deve conter bônus de pesca, runas e rolls waifuletes"
	);
	assert.ok(replyContent.includes("🦇 *Fazenda:*"), "Deve conter seção da Fazenda");
	assert.ok(replyContent.includes("Cinzas Líquidas"), "Deve conter Cinzas Líquidas");
	assert.ok(replyContent.includes("Lágrimas de Midas"), "Deve conter Lágrimas de Midas");
	assert.ok(replyContent.includes("Suspiro Espectral"), "Deve conter Suspiro Espectral");
	assert.ok(replyContent.includes("decoração VIP"), "Deve conter decoração VIP");
	assert.ok(
		replyContent.includes("Cooldowns de casamento renovados"),
		"Deve conter renovação de cooldowns no SuperAdmin"
	);
	assert.ok(
		replyContent.includes("-1 lendário, -1 épico, -5 raros, -10 incomuns, -15 comuns"),
		"Deve conter redução diária de casamento no SuperAdmin"
	);
	console.log("✓ SuperAdmin addDonorNumber exibindo bônus da fazenda OK");

	sa.database.updateDonorNumber = originalUpdateDonorNumber;
	sa.database.getDonorByName = originalGetDonorByName;

	console.log("\n==========================================================");
	console.log("🎉 TODOS OS TESTES DE BÔNUS DE DOADORES PASSARAM COM SUCESSO!");
	console.log("==========================================================");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes:", err);
		process.exit(1);
	});
