process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");

const Queue = require("../services/SoulmateNotificationQueueService");
const WaifuCommands = require("../functions/WaifuCommands");
const { registerFeaturesRoutes } = require("../BotAPI/routes/featuresRoutes");

const VALID_SECRET = "segredo-de-teste-soulmate-route-0123456789";

async function main() {
	process.env.MARKET_API_SECRET = VALID_SECRET;
	process.env.SOULMATE_NOTIFICATIONS_FILE = path.join(
		os.tmpdir(),
		`soulmate-route-${process.pid}-${Math.random().toString(36).slice(2)}.json`
	);
	Queue.instance = null;
	const queue = Queue.getInstance();

	const char = { id: "fern", name: "Fern", series: "Sousou no Frieren", rarity: "LEGENDARY" };
	const enq = await queue.enqueue({ character: char, userName: "Jogador Teste" });
	await queue.recordSent(enq.entry.key);

	let notifyCalls = [];
	const origNotify = WaifuCommands.notifySoulmateAchievement;
	WaifuCommands.notifySoulmateAchievement = async (...args) => {
		notifyCalls.push(args);
		return true;
	};

	const app = express();
	app.use(express.json());
	const pass = (req, res, next) => next();
	registerFeaturesRoutes({
		app,
		generalLimiter: pass,
		strictLimiter: pass,
		logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
		database: { databasePath: "/nonexistent", dbAll: async () => [], dbGet: async () => null }
	});
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const baseUrl = `http://127.0.0.1:${server.address().port}`;
	const headers = { "X-Market-Secret": VALID_SECRET, "Content-Type": "application/json" };

	try {
		// Sem force, envio já registrado -> alreadySent, sem chamar o envio
		const dup = await fetch(`${baseUrl}/api/market/notify-soulmate`, {
			method: "POST",
			headers,
			body: JSON.stringify({ character: char, userName: "Jogador Teste" })
		});
		assert.strictEqual(dup.status, 200);
		const dupJson = await dup.json();
		assert.strictEqual(dupJson.alreadySent, true);
		assert.strictEqual(dupJson.notified, false);
		assert.strictEqual(notifyCalls.length, 0, "não deve reenviar quando já enviado");

		// force + dateStr -> reenvio deliberado com a data real
		const forced = await fetch(`${baseUrl}/api/market/notify-soulmate`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				character: char,
				userName: "Jogador Teste",
				dateStr: "25/12/2026",
				force: true
			})
		});
		assert.strictEqual(forced.status, 200);
		const forcedJson = await forced.json();
		assert.strictEqual(forcedJson.notified, true);
		assert.strictEqual(notifyCalls.length, 1);
		assert.strictEqual(notifyCalls[0][3], "25/12/2026", "dateStr repassada");
		assert.strictEqual(notifyCalls[0][6].force, true, "force repassado");

		// dateStr malformada é descartada (não quebra o envio)
		notifyCalls = [];
		const badDate = await fetch(`${baseUrl}/api/market/notify-soulmate`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				character: { ...char, id: "tatsumaki", name: "Tatsumaki" },
				userName: "Jogador Teste",
				dateStr: "ontem",
				force: true
			})
		});
		assert.strictEqual((await badDate.json()).notified, true);
		assert.strictEqual(notifyCalls[0][3], null, "dateStr inválida vira null");

		console.log("✓ Rota notify-soulmate: alreadySent, force+dateStr, dateStr inválida");
		console.log("--- All Soulmate Notify Route Tests Passed! ---");
	} finally {
		WaifuCommands.notifySoulmateAchievement = origNotify;
		await new Promise((resolve) => server.close(resolve));
		try {
			fs.unlinkSync(process.env.SOULMATE_NOTIFICATIONS_FILE);
		} catch (_e) {}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error("Test failed:", err);
	process.exit(1);
});
