"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

async function waitForCaptured(bot, n = 1, timeout = 3000) {
	const start = Date.now();
	while (bot.capturedMessages.length < n) {
		if (Date.now() - start > timeout) break;
		await new Promise((r) => setTimeout(r, 50));
	}
	return bot.capturedMessages;
}

async function runTests() {
	console.log("=== Testes: filtro soulmate em !mu-harem (feedback #208) ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "logs@g.us" });
	const eventHandler = new EventHandler();
	const testGroup = "120363000000000000@g.us";
	const testUser = "5511999990001@s.whatsapp.net";

	await eventHandler.commandHandler.fixedCommands.loadCommands();
	eventHandler.commandHandler.checkCooldown = async () => ({ inCooldown: false });

	const origGet = WaifuCommands.api.get;
	let lastHaremParams = null;
	let collectionsCalls = 0;
	let returnEmptyHarem = false;

	const entry = (id, name, keys, isSoulmate, extra = {}) => ({
		id: `entry-${id}`,
		characterId: id,
		keys,
		isSoulmate,
		isFavorite: false,
		collectionId: null,
		claimedAt: new Date("2026-01-01T00:00:00Z"),
		marriedAt: null,
		becameSoulmateAt: isSoulmate ? new Date("2026-01-02T00:00:00Z") : null,
		...extra,
		character: { id, name, series: "Série Teste", baseRarity: "LEGENDARY", isMythic: false }
	});

	WaifuCommands.api.get = async (url, config) => {
		if (url.startsWith("/harem/")) {
			lastHaremParams = config?.params || null;
			return {
				data: {
					success: true,
					data: {
						total: returnEmptyHarem ? 0 : 2,
						page: config?.params?.page || 1,
						limit: 15,
						totalPages: returnEmptyHarem ? 1 : 3,
						haremName: null,
						userName: "Jogador Teste",
						haremPrivate: false,
						data: returnEmptyHarem
							? []
							: [
									entry("char-record-only", "Só Registro", 2, true),
									entry("char-by-keys", "Dez Chaves", 10, true)
								]
					}
				}
			};
		}
		if (url.endsWith("/collections")) {
			collectionsCalls += 1;
			return { data: { success: true, data: [] } };
		}
		if (url.includes("/shared-access")) {
			return { data: { success: true, data: { hasSharedAccess: false } } };
		}
		return { data: { success: true, data: [] } };
	};

	try {
		// 1. `!mu-harem soulmate` repassa soulmate=true e sem withoutCollection (sem buscar coleções)
		collectionsCalls = 0;
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-harem soulmate", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		assert.strictEqual(lastHaremParams.soulmate, true, "deve repassar soulmate=true");
		assert.strictEqual(
			lastHaremParams.withoutCollection,
			false,
			"soulmate inclui personagens em coleção"
		);
		assert.strictEqual(collectionsCalls, 0, "soulmate não deve consultar /collections");
		assert.ok(
			bot.capturedMessages[0].content.includes("só soulmates"),
			"cabeçalho indica o filtro"
		);
		// 💖 por registro (keys 2, isSoulmate) — não só por keys >= 10
		const soulmateLine = bot.capturedMessages[0].content
			.split("\n")
			.find((l) => l.includes("Só Registro"));
		assert.ok(
			soulmateLine && soulmateLine.includes("💖"),
			"💖 deve sair para soulmate só por registro"
		);
		console.log("✓ !mu-harem soulmate repassa o filtro e exibe 💖 por registro");

		// 2. `!mu-harem 2 sm` — página 2 + alias; hint preserva o token
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-harem 2 sm", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		assert.strictEqual(lastHaremParams.page, 2);
		assert.strictEqual(lastHaremParams.soulmate, true);
		assert.ok(
			bot.capturedMessages[0].content.includes("!mu-harem soulmate 3"),
			"hint da próxima página preserva soulmate"
		);
		console.log("✓ alias `sm` + página 2 e hint com token");

		// 3. Sem token, sem param soulmate e withoutCollection volta ao padrão
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-harem", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		assert.strictEqual(lastHaremParams.soulmate, undefined);
		assert.strictEqual(lastHaremParams.withoutCollection, true);
		assert.ok(!bot.capturedMessages[0].content.includes("só soulmates"));
		assert.strictEqual(collectionsCalls, 1, "modo padrão deve consultar /collections");
		console.log("✓ sem token, comportamento padrão preservado");

		// 4. Sem soulmates, exibe mensagem específica de filtro vazio
		returnEmptyHarem = true;
		eventHandler.commandHandler.userDebounceMap.clear();
		bot.resetCapture();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-harem soulmate", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		assert.ok(
			bot.capturedMessages[0].content.includes("ainda não tem soulmates"),
			"estado vazio do filtro deve mencionar soulmates"
		);
		console.log("✓ estado vazio de soulmates tratado corretamente");

		console.log("✅ Todos os testes de !mu-harem soulmate passaram!");
	} finally {
		WaifuCommands.api.get = origGet;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
