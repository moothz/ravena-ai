process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.GRUPO_ANUNCIOS = "";
process.env.GRUPO_AVISOS = "";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const Queue = require("../services/SoulmateNotificationQueueService");
const FakeBot = require("./FakeBot");
const WaifuCommands = require("../functions/WaifuCommands");

const tmpFiles = [];
const tmpFile = () => {
	const file = path.join(
		os.tmpdir(),
		`soulmate-queue-${process.pid}-${Math.random().toString(36).slice(2)}.json`
	);
	tmpFiles.push(file);
	return file;
};

function freshQueue(file) {
	process.env.SOULMATE_NOTIFICATIONS_FILE = file;
	Queue.instance = null;
	return Queue.getInstance();
}

async function testQueueService() {
	const q = freshQueue(tmpFile());
	const char = { id: "fern", name: "Fern", series: "Sousou no Frieren", rarity: "LEGENDARY" };

	const first = await q.enqueue({ character: char, userName: "Jogador Teste" });
	assert.strictEqual(first.deduped, false, "primeiro enqueue não deduplica");
	assert.strictEqual(first.entry.status, "pending");

	// Pendência existente: não reseta tentativas nem duplica
	await q.recordFailure(first.entry.key, new Error("boom"));
	const again = await q.enqueue({ character: char, userName: "Jogador Teste" });
	assert.strictEqual(again.deduped, true, "pendência existente deduplica");
	assert.strictEqual(again.entry.attempts, 1, "tentativas preservadas");

	// Outro personagem = entrada distinta (caso Fern vs Tatsumaki)
	const other = await q.enqueue({
		character: { ...char, id: "tatsumaki", name: "Tatsumaki" },
		userName: "Jogador Teste"
	});
	assert.strictEqual(other.deduped, false, "personagem diferente não deduplica");
	assert.notStrictEqual(other.entry.key, first.entry.key);

	// Backoff: 1ª falha agenda retry no futuro (a entrada de Fern não vence)
	const dueFern = (await q.listDue()).filter((e) => e.character.id === "fern");
	assert.strictEqual(dueFern.length, 0, "com backoff, Fern não vence logo após falha");

	// Marca a segunda entrada como vencida e processa com sender injetado
	const store = await q.readStore();
	store[other.entry.key].nextRetryAt = Date.now() - 1000;
	await q.writeStore(store);
	let calls = 0;
	const res = await q.processDue(null, async () => {
		calls += 1;
		return true;
	});
	assert.strictEqual(calls, 1, "processDue envia só a vencida");
	assert.strictEqual(res.sent, 1);
	const sentEntry = await q.findEntry({ userName: "Jogador Teste", characterId: "tatsumaki" });
	assert.strictEqual(sentEntry.status, "sent");

	// Envio bem-sucedido recente deduplica (sem force)
	const dupSent = await q.enqueue({
		character: { ...char, id: "tatsumaki", name: "Tatsumaki" },
		userName: "Jogador Teste"
	});
	assert.strictEqual(dupSent.deduped, true, "sent recente deduplica");
	assert.strictEqual(dupSent.entry.status, "sent");

	// force reabre a entrada para reenvio deliberado
	const forced = await q.enqueue({
		character: { ...char, id: "tatsumaki", name: "Tatsumaki" },
		userName: "Jogador Teste",
		force: true
	});
	assert.strictEqual(forced.deduped, false, "force não deduplica");
	assert.strictEqual(forced.entry.status, "pending");

	// Falha até esgotar tentativas -> failed
	for (let i = 0; i < Queue.MAX_ATTEMPTS; i++) {
		const e = await q.recordFailure(forced.entry.key, new Error("falhou"));
		if (i < Queue.MAX_ATTEMPTS - 1) assert.strictEqual(e.status, "pending");
	}
	const final = await q.findEntry({ userName: "Jogador Teste", characterId: "tatsumaki" });
	assert.strictEqual(final.status, "failed", "tentativas esgotadas viram failed");
	assert.strictEqual(final.attempts, Queue.MAX_ATTEMPTS, "contador acumula até o teto");

	// force em entrada failed zera tentativas para permitir novo ciclo de retries
	const reforced = await q.enqueue({
		character: { ...char, id: "tatsumaki", name: "Tatsumaki" },
		userName: "Jogador Teste",
		force: true
	});
	assert.strictEqual(reforced.deduped, false, "force em failed reabre");
	assert.strictEqual(reforced.entry.attempts, 0, "force em failed zera contador de tentativas");

	// processDue pula entradas já em voo (evita duplicata com envio inicial)
	const qInFlight = freshQueue(tmpFile());
	const enqFlight = await qInFlight.enqueue({ character: char, userName: "Em Voo" });
	const storeFlight = await qInFlight.readStore();
	storeFlight[enqFlight.entry.key].nextRetryAt = Date.now() - 1000;
	await qInFlight.writeStore(storeFlight);
	qInFlight.markInFlight(enqFlight.entry.key);
	let flightCalls = 0;
	const resFlight = await qInFlight.processDue(null, async () => {
		flightCalls += 1;
		return true;
	});
	qInFlight.clearInFlight(enqFlight.entry.key);
	assert.strictEqual(flightCalls, 0, "entrada em voo não deve ser duplicada por processDue");
	assert.strictEqual(resFlight.skipped, 1);

	// resolveBot prefere bot WhatsApp conectado sobre Telegram/desconectado
	const qBot = freshQueue(tmpFile());
	const tgBot = { id: "tg", useTelegram: true, isConnected: true, sendReturnMessages: () => {} };
	const waOffline = { id: "wa-off", isConnected: false, sendReturnMessages: () => {} };
	const waOnline = { id: "wa-on", isConnected: true, vip: true, sendReturnMessages: () => {} };
	qBot.registerBot(tgBot);
	qBot.registerBot(waOffline);
	qBot.registerBot(waOnline);
	assert.strictEqual(qBot.resolveBot().id, "wa-on", "resolveBot deve preferir WhatsApp conectado");

	// Sender que lança erro é capturado como falha, sem propagar
	const q2 = freshQueue(tmpFile());
	const enq2 = await q2.enqueue({ character: char, userName: "Outro Jogador" });
	const store2 = await q2.readStore();
	store2[enq2.entry.key].nextRetryAt = Date.now() - 1000;
	await q2.writeStore(store2);
	const res2 = await q2.processDue(null, async () => {
		throw new Error("rede caiu");
	});
	assert.strictEqual(res2.failed, 1);
	const after = await q2.findEntry({ userName: "Outro Jogador", characterId: "fern" });
	assert.strictEqual(after.status, "pending");
	assert.strictEqual(after.attempts, 1);
	assert.ok(after.nextRetryAt > Date.now(), "retry agendado no futuro");

	console.log("✓ QueueService: enqueue/dedup/backoff/processDue/failed");
}

async function testNotifyWrapper() {
	const bot = new FakeBot({
		id: "test-soulmate-queue",
		grupoAvisos: "avisos@g.us",
		grupoLogs: "logs@g.us"
	});
	freshQueue(tmpFile());
	const char = { id: "fern", name: "Fern", series: "Sousou no Frieren", rarity: "LEGENDARY" };
	const customMedia = { data: Buffer.from("DUMMY").toString("base64"), mimetype: "image/jpeg" };

	const ok1 = await WaifuCommands.notifySoulmateAchievement(
		bot,
		char,
		"Jogador Teste",
		null,
		null,
		customMedia
	);
	assert.strictEqual(ok1, true, "primeiro envio retorna true");
	assert.strictEqual(bot.capturedMessages.length, 1, "uma mensagem capturada");

	const ok2 = await WaifuCommands.notifySoulmateAchievement(
		bot,
		char,
		"Jogador Teste",
		null,
		null,
		customMedia
	);
	assert.strictEqual(ok2, true, "segundo envio deduplicado retorna true");
	assert.strictEqual(bot.capturedMessages.length, 1, "dedup não reenvia");

	const entry = await Queue.getInstance().findEntry({
		userName: "Jogador Teste",
		characterId: "fern"
	});
	assert.strictEqual(entry.status, "sent", "sucesso grava sent na fila");

	// Bot sem canal: envio falha e a intenção fica pendente (não some)
	const botSemCanal = new FakeBot({ id: "test-sem-canal" });
	freshQueue(tmpFile());
	const okFail = await WaifuCommands.notifySoulmateAchievement(
		botSemCanal,
		{ id: "tatsumaki", name: "Tatsumaki", series: "One Punch Man", rarity: "LEGENDARY" },
		"Jogador Teste"
	);
	assert.strictEqual(okFail, false, "sem canal retorna false");
	const pending = await Queue.getInstance().findEntry({
		userName: "Jogador Teste",
		characterId: "tatsumaki"
	});
	assert.ok(pending, "falha registra pendência");
	assert.strictEqual(pending.status, "pending");
	assert.strictEqual(pending.attempts, 1);
	assert.ok(pending.nextRetryAt > Date.now(), "retry agendado");

	console.log("✓ Wrapper: sucesso grava sent, dedup, falha grava pendência");
}

async function main() {
	try {
		await testQueueService();
		await testNotifyWrapper();
		console.log("--- All Soulmate Queue Tests Passed! ---");
	} finally {
		for (const f of tmpFiles) {
			try {
				fs.unlinkSync(f);
			} catch (_e) {}
		}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error("Test failed:", err);
	process.exit(1);
});
