// Testes do acumulador de casamentos LENDÁRIOS e do resumo consolidado das 20:00.
// Desde a unificação, notifySpecialMarriage NÃO envia mais na hora: registra o evento
// no LegendaryMarriageDigestService (JSON diário) e o resumo sai às 20:00 (BRT) com
// ordenação pelo ranking do personagem, emojis do ranking por linha e 💸 nas cotas.

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Arquivo de store isolado para o teste (antes de qualquer require do serviço)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "legend-digest-test-"));
process.env.LEGENDARY_MARRIAGES_FILE = path.join(tmpDir, "legendary_marriages.json");
// Limpa os destinos do ambiente para o teste usar os canais dos bots sintéticos
process.env.GRUPO_ANUNCIOS = "";
process.env.GRUPO_AVISOS = "";

const FakeBot = require("./FakeBot");
const WaifuCommands = require("../functions/WaifuCommands");
const { notifySpecialMarriage } = WaifuCommands;
const LegendaryMarriageDigestService = require("../services/LegendaryMarriageDigestService");
const { RANKING_EMOJIS } = LegendaryMarriageDigestService;

async function runTests() {
	console.log("--- Starting Waifu Legendary Marriage Digest Tests ---");

	const service = LegendaryMarriageDigestService.getInstance({
		file: process.env.LEGENDARY_MARRIAGES_FILE
	});

	const bot = new FakeBot({
		id: "test-waifu-bot",
		grupoAvisos: "avisos@g.us",
		grupoAnuncios: "anuncios@g.us",
		grupoLogs: "logs@g.us"
	});
	bot.testMode = true;
	service.registerBot(bot);

	const legendaryChar = {
		id: "katsuki-bakugou",
		name: "Katsuki Bakugou",
		series: "Boku no Hero Academia",
		rarity: "LEGENDARY",
		imageUrl: "http://localhost:3030/images/bakugou.jpg"
	};

	// 1. Casamento LENDÁRIO deve ser acumulado e NÃO notificado na hora
	const resAccum = await notifySpecialMarriage(bot, legendaryChar, "ivri matte");
	assert.ok(resAccum, "notifySpecialMarriage para LENDÁRIO deve acumular o evento");
	assert.strictEqual(
		bot.capturedMessages.length,
		0,
		"Nenhuma mensagem deve ser enviada na hora (resumo sai às 20:00)"
	);

	const store = JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"));
	const todayKeys = Object.keys(store);
	assert.strictEqual(todayKeys.length, 1, "Deve existir um balde diário no store");
	assert.strictEqual(store[todayKeys[0]].length, 1, "1 evento acumulado no balde do dia");
	assert.strictEqual(store[todayKeys[0]][0].userName, "ivri matte");
	assert.strictEqual(store[todayKeys[0]][0].characterId, "katsuki-bakugou");
	console.log("✓ 1. Casamento lendário acumulado no balde diário (sem envio imediato)");

	// 2. Dedupe: mesmo personagem + mesmo jogador atualiza o registro em vez de duplicar
	await notifySpecialMarriage(bot, legendaryChar, "ivri matte");
	const store2 = JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"));
	assert.strictEqual(
		store2[todayKeys[0]].length,
		1,
		"Evento duplicado (mesmo personagem + jogador) não deve duplicar no balde"
	);
	console.log("✓ 2. Dedupe por personagem + jogador funcionando");

	// 3. Raridades não-lendárias (EPIC, COMMON) devem ser ignoradas
	const resEpic = await notifySpecialMarriage(
		bot,
		{ id: "tsunade-senju", name: "Tsunade Senju", rarity: "EPIC" },
		"William~~"
	);
	assert.strictEqual(resEpic, false, "EPIC não deve ser acumulado");
	const resCommon = await notifySpecialMarriage(
		bot,
		{ id: "common-guy", name: "Common Guy", rarity: "COMMON" },
		"Player1"
	);
	assert.strictEqual(resCommon, false, "COMMON não deve ser acumulado");
	console.log("✓ 3. Raridades não-lendárias ignoradas");

	// 4. Resumo consolidado: ordenação por ranking, emojis do ranking e 💸 nas cotas
	bot.resetCapture();

	const entryRoll = {
		characterId: "ryoshu",
		name: "Ryōshū",
		series: "Limbus Company",
		imageUrl: null,
		userName: "Enzo",
		acquisitionType: null
	};
	const entryInvest = {
		characterId: "bocchi",
		name: "Bocchi Hitori",
		series: "Hitoribocchi no Marumaru Seikatsu",
		imageUrl: null,
		userName: "vam",
		acquisitionType: "cotas"
	};
	const entryRoll2 = {
		characterId: "voldemort",
		name: "Lord Voldemort",
		series: "Harry Potter",
		imageUrl: null,
		userName: "Beowulf",
		acquisitionType: null
	};

	// Registra via balde diretamente (simula o dia com 3 lendários)
	const todayKey = Object.keys(
		JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"))
	)[0];
	const pending = await service.takeDay(todayKey);
	const merged = [...pending, entryRoll, entryInvest, entryRoll2];
	await service.withStoreWrite(async () => {
		const s = await service.readStore();
		s[todayKey] = merged;
		await service.writeStore(s);
	});

	// Rank conhecido: Ryōshū #2, Bocchi #50, Voldemort #10 → ordenação Ryōshū, Bocchi, Voldemort
	service.resolveRanks = async () =>
		new Map([
			["ryoshu", 2],
			["bocchi", 50],
			["voldemort", 10]
		]);

	const sent = await service.sendDigest(todayKey, { generateMedia: false });
	assert.ok(sent, "sendDigest deve enviar o resumo consolidado");
	assert.strictEqual(
		bot.capturedMessages.length,
		2,
		"Deve enviar para grupoAnuncios e grupoAvisos"
	);

	const digestMsg = bot.capturedMessages.find((m) => m.chatId === "anuncios@g.us");
	assert.ok(digestMsg, "Mensagem deve incluir o grupo de anúncios");
	const caption =
		typeof digestMsg.content === "string" ? digestMsg.content : digestMsg.options?.caption || "";
	assert.ok(caption.includes("CASAMENTOS LENDÁRIOS"), "Cabeçalho do resumo");
	// pending (Bakugou do teste 1) + 3 entradas = 4 lendários no dia
	assert.ok(caption.includes("*4* lendários"), "Contagem de lendários no dia");

	const lines = caption
		.split("\n")
		.filter((l) => l.startsWith(RANKING_EMOJIS[0]) || /💘|💓/.test(l));
	const ryoshuLine = lines.find((l) => l.includes("Ryōshū"));
	const bocchiLine = lines.find((l) => l.includes("Bocchi"));
	const voldemortLine = lines.find((l) => l.includes("Voldemort"));
	assert.ok(ryoshuLine && bocchiLine && voldemortLine, "Todas as linhas presentes");
	assert.ok(
		caption.indexOf("Ryōshū") < caption.indexOf("Voldemort") &&
			caption.indexOf("Voldemort") < caption.indexOf("Bocchi"),
		"Linhas ordenadas pelo ranking do personagem (2, 10, 50)"
	);
	assert.ok(
		ryoshuLine.startsWith(RANKING_EMOJIS[0]),
		`Primeira linha usa o primeiro emoji do ranking (${RANKING_EMOJIS[0]})`
	);
	assert.ok(
		voldemortLine.startsWith(RANKING_EMOJIS[1]),
		"Segunda linha usa o segundo emoji do ranking"
	);
	assert.ok(
		bocchiLine.trimEnd().endsWith("💸"),
		"Linha obtida via investimento (cotas) termina com 💸"
	);
	assert.ok(!voldemortLine.includes("💸"), "Linha sem investimento não deve ter 💸");
	console.log("✓ 4. Resumo ordenado por ranking com emojis do ranking e 💸 nas cotas");

	// 5. Balde limpo após o envio
	const storeAfter = JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"));
	assert.strictEqual(
		(storeAfter[todayKey] || []).length,
		0,
		"Balde do dia deve ser esvaziado após o envio"
	);
	console.log("✓ 5. Balde diário esvaziado após o envio");

	// 6. Sem canal/bot disponível: entradas retornam ao balde (nenhuma perda)
	bot.resetCapture();
	await service.registerMarriage({
		character: { id: "ana-overwatch", name: "Ana", series: "Overwatch", rarity: "LEGENDARY" },
		userName: "Sheik das Taxas",
		acquisitionType: "cotas"
	});
	service.unregisterBot(bot);
	const storeNow = JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"));
	const keyToday = Object.keys(storeNow).find(
		(k) => Array.isArray(storeNow[k]) && storeNow[k].length > 0
	);
	assert.ok(keyToday, "Deve haver pendência para o teste de canal indisponível");
	service.resolveRanks = async () => new Map();
	const sentNoChannel = await service.sendDigest(keyToday, { generateMedia: false });
	assert.strictEqual(sentNoChannel, false, "Sem bot/canal, o envio deve falhar graciosamente");
	const storeRetry = JSON.parse(fs.readFileSync(process.env.LEGENDARY_MARRIAGES_FILE, "utf8"));
	assert.ok(
		(storeRetry[keyToday] || []).length === 1,
		"Entrada deve voltar ao balde quando nenhum canal aceita o envio"
	);
	service.registerBot(bot);
	console.log("✓ 6. Sem canal disponível: resumo não se perde (entradas voltam ao balde)");

	// 7. Isolamento de newsletter: resumo NUNCA vai para canais @newsletter
	bot.resetCapture();
	const newsletterBot = new FakeBot({
		id: "newsletter-test-bot",
		grupoAvisos: "120363000000000098@newsletter",
		grupoAnuncios: "120363000000000099@g.us"
	});
	newsletterBot.testMode = true;
	service.registerBot(newsletterBot);
	const sentNl = await service.sendDigest(keyToday, { generateMedia: false });
	assert.ok(sentNl, "Resumo deve ser enviado para o canal válido");
	assert.ok(
		newsletterBot.capturedMessages.every((m) => !String(m.chatId).includes("newsletter")),
		"NENHUMA mensagem do resumo deve ir para a newsletter"
	);
	service.unregisterBot(newsletterBot);
	console.log("✓ 7. Isolamento de Newsletter validado");

	fs.rmSync(tmpDir, { recursive: true, force: true });
	console.log("--- ALL TESTS PASSED SUCCESSFULLY! ---");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("Test failed:", err);
	process.exit(1);
});
