/**
 * test_bicho_game.js
 *
 * Teste completo de integração do Jogo do Bicho:
 * - Inicialização e schema de bicho.db
 * - Configuração dinâmica e atualização via updateConfig
 * - Colocação de aposta com débito em Runas (CAS)
 * - Verificação de recusa por saldo insuficiente ou limites
 * - Execução de sorteio com liquidação de apostas e crédito de prêmios
 * - Comandos !bicho via FakeBot e FakeMessage
 */
"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.DISABLE_BICHO_TIMER = "true";
process.env.MAIN_BOT_ID = "ravenavip"; // os bots de teste usam esse id como principal
process.env.NODE_ENV = "test";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const Database = require("../utils/Database");
const BankService = require("../services/BankService");
const BichoService = require("../services/BichoService");

async function main() {
	console.log("Iniciando test_bicho_game.js...");

	const database = Database.getInstance();
	const bankService = BankService;
	const bichoService = BichoService.getInstance();

	const testUser = "5511999990001";
	const testGroup = "120363000000000099@g.us";

	// 1. Configura conta com saldo inicial de 50.000 ᚱ
	await database.dbRun(
		"bank",
		"INSERT INTO bank_accounts (user_id, runas, total_deposited_runas, total_withdrawn_runas, created_at, updated_at) VALUES (?, 50000, 50000, 0, ?, ?) ON CONFLICT(user_id) DO UPDATE SET runas = 50000",
		[testUser, Date.now(), Date.now()]
	);

	const initialAccount = await bankService.getAccount(testUser);
	assert.strictEqual(initialAccount.runas, 50000, "Saldo inicial deve ser 50.000 ᚱ");

	// 2. Teste de getConfig e updateConfig
	const config = await bichoService.getConfig();
	assert.strictEqual(config.minBet, 1000);
	assert.strictEqual(config.maxBet, 500000);
	assert.strictEqual(config.multipliers.grupo, 18);

	await bichoService.updateConfig({ minBet: 2000 }, "test-admin");
	const updatedConfig = await bichoService.getConfig();
	assert.strictEqual(updatedConfig.minBet, 2000, "minBet deve ter sido atualizado para 2000");

	// Restaura minBet para 1000
	await bichoService.updateConfig({ minBet: 1000 }, "test-admin");

	// 3. Teste de aposta rejeitada por saldo insuficiente
	const poorUser = "5511999990002";
	// Outro teste da suíte pode ter deixado saldo nesse usuário; zera antes.
	await database.dbRun(
		"bank",
		"INSERT INTO bank_accounts (user_id, runas, total_deposited_runas, total_withdrawn_runas, created_at, updated_at) VALUES (?, 0, 0, 0, ?, ?) ON CONFLICT(user_id) DO UPDATE SET runas = 0",
		[poorUser, Date.now(), Date.now()]
	);
	const rejRes = await bichoService.placeBet({
		userId: poorUser,
		userName: "SemGrana",
		groupId: testGroup,
		rawArgs: ["jacare", "5000"]
	});
	assert.strictEqual(rejRes.success, false, "Deve recusar aposta de quem não tem saldo");
	assert.match(rejRes.error, /Saldo insuficiente/i);

	// 4. Teste de aposta com sucesso
	const betRes = await bichoService.placeBet({
		userId: testUser,
		userName: "Apostador1",
		groupId: testGroup,
		rawArgs: ["jacare", "5000", "cercado"]
	});
	assert.strictEqual(betRes.success, true, "Aposta válida deve ser aceita");
	assert.strictEqual(betRes.modality, "grupo");
	assert.strictEqual(betRes.pick, "15"); // Jacaré = Grupo 15
	assert.strictEqual(betRes.amount, 5000);
	assert.strictEqual(betRes.scope, "cercado");

	// Verifica se debitou 5.000 ᚱ da conta
	const afterBetAccount = await bankService.getAccount(testUser);
	assert.strictEqual(afterBetAccount.runas, 45000, "Saldo após aposta deve ser 45.000 ᚱ");

	// 5. Teste de sorteio e liquidação
	const drawDate = betRes.drawDate;
	const drawResult = await bichoService.runDraw(drawDate);
	assert.ok(drawResult.drawDate === drawDate);
	assert.strictEqual(drawResult.prizes.length, 5);

	// Verifica se a aposta no banco foi liquidada
	const userBets = await bichoService.getUserBets(testUser);
	assert.ok(userBets.length >= 1);
	const targetBet = userBets.find((b) => b.id === betRes.betId);
	assert.ok(
		["WON", "LOST"].includes(targetBet.status),
		"Aposta deve estar finalizada como WON ou LOST"
	);

	// 6. Teste de comandos via FakeBot e CommandHandler
	const bot = new FakeBot({ id: "teste", grupoLogs: "logs@g.us", dossieGroups: "dossie@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.loadAllCommands();
	database.testMode = false;
	eventHandler.commandHandler.cmdDebounceTime = 0;
	eventHandler.commandHandler.checkCooldown = async () => ({ inCooldown: false, timeLeft: 0 });

	// 6.1 !bicho tabela
	const msgTabela = createMessage({
		content: "!bicho tabela",
		group: testGroup,
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgTabela, "bicho", ["tabela"], null);
	const tabelaReplies = bot.capturedMessages;
	assert.ok(tabelaReplies.length > 0, "Deve responder ao comando !bicho tabela");
	assert.match(tabelaReplies[0].content, /TABELA OFICIAL/i);
	assert.match(tabelaReplies[0].content, /Jacaré/i);
	// Sem chatId o bot real descarta a resposta e só a reação aparece
	assert.strictEqual(tabelaReplies[0].chatId, testGroup, "a resposta precisa ir para o grupo");
	assert.ok(tabelaReplies[0].isValid(), "a resposta precisa ser uma ReturnMessage válida");
	bot.resetCapture();

	// 6.1b !bicho-info
	const msgInfo = createMessage({
		content: "!bicho-info",
		group: testGroup,
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgInfo, "bicho-info", [], null);
	const infoReply = bot.capturedMessages[0];
	assert.ok(infoReply?.isValid(), "!bicho-info deve responder com mensagem válida");
	assert.match(infoReply.content, /COMO FUNCIONA/);
	assert.match(infoReply.content, /paga 18x, chance 4%, retorno médio 72%/);
	assert.match(infoReply.content, /chance de acertar ao menos um 18,46%/);
	bot.resetCapture();

	// Em PV a resposta vai para o autor
	const msgPv = createMessage({
		content: "!bicho",
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgPv, "bicho", [], null);
	assert.strictEqual(bot.capturedMessages[0]?.chatId, `${testUser}@s.whatsapp.net`);
	bot.resetCapture();

	// 6.2 !bicho resultado
	const msgResultado = createMessage({
		content: "!bicho resultado",
		group: testGroup,
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgResultado, "bicho", ["resultado"], null);
	const resReplies = bot.capturedMessages;
	assert.ok(resReplies.length > 0, "Deve responder ao comando !bicho resultado");
	assert.match(resReplies[0].content, /RESULTADO DO JOGO DO BICHO/i);
	bot.resetCapture();

	// 6.3 !bicho apostas
	const msgApostas = createMessage({
		content: "!bicho apostas",
		group: testGroup,
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgApostas, "bicho", ["apostas"], null);
	const apostasReplies = bot.capturedMessages;
	assert.ok(apostasReplies.length > 0, "Deve responder ao comando !bicho apostas");
	assert.match(apostasReplies[0].content, /SUAS ÚLTIMAS APOSTAS/i);
	bot.resetCapture();

	// 6.4 !bicho avisos não inscreve mais o grupo: o resultado sai só no grupo de anúncios
	const msgAvisos = createMessage({
		content: "!bicho avisos on",
		group: testGroup,
		author: `${testUser}@s.whatsapp.net`,
		authorName: "Apostador1"
	});
	await eventHandler.commandHandler.processCommand(bot, msgAvisos, "bicho", ["avisos", "on"], null);
	assert.match(bot.capturedMessages[0]?.content || "", /grupo de anúncios/i);
	const sub = await database.dbGet(
		"bicho",
		"SELECT enabled FROM bicho_subscriptions WHERE group_id = ?",
		[testGroup]
	);
	assert.ok(!sub, "!bicho avisos não grava inscrição");
	bot.resetCapture();

	// 7. Extração reservada: aposta recusada e prêmio pago uma vez só, mesmo com duas execuções
	const { getAnimalForNumber } = require("../services/bichoRules");
	const fixedPrizes = ["1257", "0001", "0005", "0009", "0013"].map((number, i) => {
		const { ten, animal } = getAnimalForNumber(number);
		return {
			prize: i + 1,
			number,
			ten,
			group: animal.group,
			animalName: animal.name,
			animalEmoji: animal.emoji
		};
	});
	const futureDate = "2099-01-01";
	const realTarget = bichoService.calculateTargetDrawDate.bind(bichoService);
	bichoService.calculateTargetDrawDate = () => ({ drawDate: futureDate, isToday: false });

	const winner = "5511999990003";
	await database.dbRun(
		"bank",
		"INSERT INTO bank_accounts (user_id, runas, total_deposited_runas, total_withdrawn_runas, created_at, updated_at) VALUES (?, 100000, 100000, 0, ?, ?) ON CONFLICT(user_id) DO UPDATE SET runas = 100000",
		[winner, Date.now(), Date.now()]
	);
	const winBet = await bichoService.placeBet({
		userId: winner,
		userName: "Sortudo",
		groupId: testGroup,
		rawArgs: ["jacare", "1000"]
	});
	assert.strictEqual(winBet.success, true, winBet.error);
	await database.dbRun(
		"bicho",
		"INSERT INTO bicho_draws (draw_date, prizes_json, status, created_at, executed_at) VALUES (?, ?, 'RUNNING', ?, ?)",
		[futureDate, JSON.stringify(fixedPrizes), Date.now(), Date.now()]
	);

	const lateBet = await bichoService.placeBet({
		userId: winner,
		userName: "Sortudo",
		groupId: testGroup,
		rawArgs: ["jacare", "1000"]
	});
	assert.strictEqual(lateBet.success, false, "aposta numa extração já reservada é recusada");
	assert.strictEqual((await bankService.getAccount(winner)).runas, 99000, "recusa não debita");

	const [runA, runB] = await Promise.all([
		bichoService.runDraw(futureDate),
		bichoService.runDraw(futureDate)
	]);
	assert.strictEqual(
		(await bankService.getAccount(winner)).runas,
		99000 + 18000,
		"prêmio de grupo na cabeça (18x) pago uma vez só"
	);
	assert.strictEqual([runA, runB].filter((r) => !r.alreadyRun).length, 1, "uma execução fecha");
	assert.strictEqual(runA.prizes[0].number, "1257", "usa os prêmios guardados na reserva");
	const closedDraw = await database.dbGet(
		"bicho",
		"SELECT status, total_payout, winners_count FROM bicho_draws WHERE draw_date = ?",
		[futureDate]
	);
	assert.strictEqual(closedDraw.status, "COMPLETED");
	assert.strictEqual(closedDraw.total_payout, 18000);
	assert.strictEqual(closedDraw.winners_count, 1);

	// 7.1 Texto do resultado: data dd/mm/yyyy, ganhadores pelo nome e sem telefone inteiro
	assert.strictEqual(bichoService.formatDrawDate("2099-01-01"), "01/01/2099");
	const winners = await bichoService.getDrawWinners(futureDate);
	assert.deepStrictEqual(
		winners.map((w) => [w.userId, w.payout]),
		[[winner, 18000]]
	);
	const closedResult = {
		drawDate: futureDate,
		prizes: fixedPrizes,
		totalBets: 1,
		totalAmount: 1000,
		totalPayout: 18000,
		winnersCount: 1
	};
	const plain = await bichoService.buildDrawResultMessage(closedResult, { winners });
	assert.match(plain.text, /Extração: \*01\/01\/2099\*/);
	assert.match(plain.text, /Ganhadores:\*\n• Sortudo — 18\.000 ᚱ/);
	assert.match(plain.text, /Total apostado: 1\.000 ᚱ/);
	assert.deepStrictEqual(plain.mentions, [], "sem grupo de menção, ninguém é marcado");

	const inGroup = await bichoService.buildDrawResultMessage(closedResult, {
		winners,
		mentionGroupId: testGroup
	});
	assert.match(inGroup.text, new RegExp(`• @${winner} — 18\\.000 ᚱ`));
	assert.deepStrictEqual(inGroup.mentions, [`${winner}@s.whatsapp.net`]);
	const otherGroup = await bichoService.buildDrawResultMessage(closedResult, {
		winners,
		mentionGroupId: "120363000000000098@g.us"
	});
	assert.deepStrictEqual(otherGroup.mentions, [], "quem apostou em outro grupo não é marcado");

	const masked = await bichoService.resolveWinnerName({ userId: "5511999990009", userName: "" });
	assert.strictEqual(masked, "Jogador ••••0009");

	const noWinners = bichoService.formatDrawResultText({ ...closedResult, totalPayout: 0 }, []);
	assert.match(noWinners, /Ninguém acertou dessa vez/);
	assert.doesNotMatch(noWinners, /Ganhadores/);

	// 7.2 Anúncio: só a ravenavip, só no GRUPO_ANUNCIOS, sem menção
	const sends = [];
	const stubBot = (id, extra = {}) => ({
		id,
		isConnected: true,
		grupoAnuncios: "120363000000000097@g.us",
		sendMessage: async (chatId, text, options) => {
			sends.push({ id, chatId, text, options });
			return {};
		},
		...extra
	});
	const realBots = database.botInstances;
	database.botInstances = [stubBot("malenia"), stubBot("raveruza"), stubBot("ravenavip")];
	try {
		const out = await bichoService.broadcastDrawResult(closedResult);
		assert.strictEqual(out.sent, 1);
		assert.strictEqual(sends.length, 1, "um envio só");
		assert.strictEqual(sends[0].id, "ravenavip");
		assert.strictEqual(sends[0].chatId, "120363000000000097@g.us");
		assert.ok(!sends[0].options?.mentions, "anúncio não marca ninguém");
		assert.match(sends[0].text, /• Sortudo — 18\.000 ᚱ/);
	} finally {
		database.botInstances = realBots;
	}

	// 8. Extração perdida (bot fora do ar no horário) é liquidada pela rotina de pendentes
	await database.dbRun(
		"bicho",
		"INSERT INTO bicho_bets (draw_date, user_id, modality, scope, pick, amount, status, created_at) VALUES ('2000-01-01', ?, 'grupo', 'cabeca', '15', 1000, 'OPEN', ?)",
		[winner, Date.now()]
	);
	await bichoService.settlePendingDraws();
	const stale = await database.dbGet(
		"bicho",
		"SELECT COUNT(*) AS n FROM bicho_bets WHERE draw_date = '2000-01-01' AND status = 'OPEN'",
		[]
	);
	assert.strictEqual(stale.n, 0, "aposta de extração passada não fica aberta");
	bichoService.calculateTargetDrawDate = realTarget;

	// 9. Configuração inválida do /admin é recusada
	await assert.rejects(
		bichoService.updateConfig({ cutoffHour: 19, cutoffMinute: 30 }),
		/antes do horário do sorteio/
	);
	await assert.rejects(
		bichoService.updateConfig({ multipliers: { grupo: "abc" } }),
		/maiores que zero/
	);
	await assert.rejects(bichoService.updateConfig({ maxBetsPerDraw: 0 }), /inteiro maior que zero/);
	assert.strictEqual((await bichoService.getConfig()).multipliers.grupo, 18);

	console.log("Todos os testes de test_bicho_game.js passaram com sucesso!");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Falha em test_bicho_game.js:", err);
		process.exit(1);
	});
