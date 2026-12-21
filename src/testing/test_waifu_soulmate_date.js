"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

async function waitForCaptured(bot, count, timeoutMs = 5000) {
	const start = Date.now();
	while (bot.capturedMessages.length < count) {
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timeout esperando ${count} mensagem(ns) capturada(s)`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

async function runTests() {
	console.log("=== Testes: data de soulmate em !mu-soulmates e !mu-harem ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "logs@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.fixedCommands.loadCommands();

	const testUser = "5511999990001@s.whatsapp.net";
	const testGroup = "120363000000000000@g.us";

	// 2026-12-10T23:00:00Z = 20:00 BRT; 2026-11-25T22:30:00Z = 19:30 BRT
	const becameSoulmateAt = "2026-12-10T23:00:00.000Z";
	const marriedAt = "2026-11-25T22:30:00.000Z";

	const mockSoulmates = [
		{
			id: "sm-1",
			becameSoulmateAt,
			alias: "Ami",
			note: null,
			character: { id: "rem-re-zero", name: "Rem", series: "Re:Zero" }
		},
		{
			id: "sm-2",
			becameSoulmateAt: null,
			alias: null,
			note: null,
			character: { id: "emilia-re-zero", name: "Emilia", series: "Re:Zero" }
		}
	];

	const mockEntries = [
		{
			id: "e-fav",
			keys: 12,
			isFavorite: true,
			collectionId: null,
			marriedAt,
			becameSoulmateAt,
			character: {
				id: "rem-re-zero",
				name: "Rem",
				series: "Re:Zero",
				baseRarity: "LEGENDARY",
				rarity: "LEGENDARY",
				isMythic: false
			}
		},
		{
			id: "e-rest-sm",
			keys: 10,
			isFavorite: false,
			collectionId: null,
			becameSoulmateAt,
			character: {
				id: "emilia-re-zero",
				name: "Emilia",
				series: "Re:Zero",
				baseRarity: "EPIC",
				rarity: "EPIC",
				isMythic: false
			}
		},
		{
			id: "e-rest-plain",
			keys: 3,
			isFavorite: false,
			collectionId: null,
			becameSoulmateAt: null,
			character: {
				id: "ram-re-zero",
				name: "Ram",
				series: "Re:Zero",
				baseRarity: "RARE",
				rarity: "RARE",
				isMythic: false
			}
		}
	];

	const origGet = WaifuCommands.api.get;
	WaifuCommands.api.get = async (url) => {
		if (url.startsWith("/soulmates/")) return { data: { data: mockSoulmates } };
		if (url.startsWith("/harem/")) {
			return {
				data: {
					data: { data: mockEntries, total: mockEntries.length, totalPages: 1, haremPrivate: false }
				}
			};
		}
		if (url.includes("/collections")) return { data: { data: [] } };
		throw new Error(`URL inesperada no mock: ${url}`);
	};

	try {
		// !mu-soulmates: exibe data BRT do soulmate; omite quando ausente
		bot.resetCapture();
		eventHandler.commandHandler.userDebounceMap.clear();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-soulmates", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		const smText = bot.capturedMessages[0].content;
		assert.ok(
			smText.includes("Soulmate desde *10/12/2026 às 20:00*"),
			`!mu-soulmates deve exibir a data de soulmate em BRT:\n${smText}`
		);
		// Só o primeiro soulmate tem data: uma única ocorrência
		assert.strictEqual(
			smText.split("Soulmate desde").length - 1,
			1,
			"soulmate sem becameSoulmateAt não deve gerar linha de data"
		);
		console.log("✓ !mu-soulmates exibe 'Soulmate desde' em BRT e omite quando ausente");

		// !mu-harem: 💖 ao lado do 💍 nas favoritas e nas demais listas
		bot.resetCapture();
		eventHandler.commandHandler.userDebounceMap.clear();
		await eventHandler.processMessage(
			bot,
			createMessage({ content: "!mu-harem", author: testUser, group: testGroup })
		);
		await waitForCaptured(bot, 1);
		const haremText = bot.capturedMessages[0].content;
		assert.ok(
			haremText.includes("💍 25/11/2026 às 19:30"),
			`!mu-harem deve exibir data de casamento em BRT:\n${haremText}`
		);
		assert.ok(
			haremText.includes("💖 10/12/2026 às 20:00"),
			`!mu-harem deve exibir data de soulmate em BRT:\n${haremText}`
		);
		// Favorita (Rem) e demais (Emilia): duas ocorrências de data de soulmate; Ram (3 chaves) não
		assert.strictEqual(
			haremText.split("💖 10/12/2026 às 20:00").length - 1,
			2,
			`datas de soulmate esperadas em favoritas e demais:\n${haremText}`
		);
		console.log("✓ !mu-harem exibe 💖 ao lado do 💍 e nas demais listas");
	} finally {
		WaifuCommands.api.get = origGet;
	}

	console.log("\nTodos os testes de data de soulmate passaram!");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
