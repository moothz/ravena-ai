"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_API_KEY = "test-key";

const assert = require("assert");
const http = require("http");
const { createMessage } = require("./FakeMessage");

const baseCooldowns = {
	roll: { availableRolls: 3, maxRolls: 9, remainingSeconds: 600, fullRechargeSeconds: 3600 },
	claim: { active: false, remainingSeconds: 0, byRarity: {} },
	daily: { active: false, remainingSeconds: 0 },
	dailyMarry: { byRarity: {} }
};

let scenarioMining = undefined;

const server = http.createServer((req, res) => {
	if (req.url.startsWith("/user/") && req.url.includes("/cooldowns")) {
		const data = { ...baseCooldowns };
		if (scenarioMining !== undefined) data.mining = scenarioMining;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ success: true, data }));
		return;
	}
	res.writeHead(404).end();
});

async function main() {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	process.env.WAIFULETES_API_URL = `http://127.0.0.1:${port}`;

	const DonorBonusService = require("../services/DonorBonusService");
	DonorBonusService.getWaifuRollBonuses = async () => ({ extraMaxRolls: 0 });
	const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");
	ShadowGardenBonusService.getWaifuBonus = async () => ({ rolls: 0, tickets: 0 });

	const WaifuCommands = require("../functions/WaifuCommands");
	const bot = {};
	const run = () =>
		WaifuCommands.verCooldowns(bot, createMessage({ content: "!mu-cd", author: "5511999999999" }));

	// Pool parcial
	scenarioMining = {
		poolLimit: 500000,
		remaining: 100000,
		collected: 400000,
		percentRemaining: 20,
		exhausted: false
	};
	let res = await run();
	assert.ok(
		res.content.includes("⛏️ Mineração via roll"),
		`linha de mineração ausente: ${res.content}`
	);
	assert.ok(res.content.includes("*100.000/500.000 Zinthos restantes*"), res.content);
	assert.ok(res.content.includes("(400.000 coletados, 20%)"), res.content);

	// Pool esgotada
	scenarioMining = {
		poolLimit: 500000,
		remaining: 0,
		collected: 500000,
		percentRemaining: 0,
		exhausted: true
	};
	res = await run();
	assert.ok(res.content.includes("Mineração via roll: ❌ *Esgotado*"), res.content);
	assert.ok(res.content.includes("0/500.000 Zinthos restantes"), res.content);

	// Mining ausente (waifuletes antigo): comando não quebra e não mostra a linha
	scenarioMining = undefined;
	res = await run();
	assert.ok(res.content.includes("Seus Cooldowns Atuais"), res.content);
	assert.ok(!res.content.includes("Mineração via roll"), res.content);

	// poolLimit <= 0: linha omitida
	scenarioMining = {
		poolLimit: 0,
		remaining: 0,
		collected: 0,
		percentRemaining: 0,
		exhausted: false
	};
	res = await run();
	assert.ok(res.content.includes("Seus Cooldowns Atuais"), res.content);
	assert.ok(!res.content.includes("Mineração via roll"), res.content);

	server.close();
	console.log("✓ !mu-cd mostra pool parcial, esgotada e degrada sem mining/poolLimit<=0");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Falha no teste:", err);
		process.exit(1);
	});
