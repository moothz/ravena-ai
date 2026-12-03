process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const Database = require("../utils/Database");
Database.getInstance({ testMode: true });

const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const GameEventService = require("../services/GameEventService");
const ScheduledEventService = require("../services/ScheduledEventService");

async function runTests() {
	console.log("=== Testando !eventos com próximo evento completo e lista de próximos ===");

	await GameEventService.init();
	for (const game of Object.keys(GameEventService.SUPPORTED_GAMES)) {
		for (const type of GameEventService.SUPPORTED_GAMES[game]) {
			await GameEventService.removeEvent(game, type);
		}
	}

	const scheduledService = ScheduledEventService.getInstance();
	const originalListEvents = scheduledService.listEvents.bind(scheduledService);

	const now = Date.now();
	const dayMs = 24 * 60 * 60 * 1000;
	const t1Start = now + 2 * dayMs;
	const t1End = t1Start + 2 * dayMs;
	const t2Start = now + 10 * dayMs;
	const t2End = t2Start + dayMs;
	const t3Start = now + 25 * dayMs;
	const t3End = t3Start + dayMs;

	scheduledService.listEvents = async () =>
		ScheduledEventService.classifyEvents(
			[
				{
					id: 101,
					name: "Festival das Estrelas",
					startTime: t1Start,
					endTime: t1End,
					startGrants: { "waifu.zinthos": 750, "pesca.iscas": 12 },
					ongoingBuffs: { "pesca.peso": 40, "waifu.raros": 60 }
				},
				{
					id: 102,
					name: "Noite da Lua Cheia",
					startTime: t2Start,
					endTime: t2End,
					startGrants: { "slots.moedas": 30 },
					ongoingBuffs: { "slots.vitoria": 20 }
				},
				{
					id: 103,
					name: "Virada Cósmica",
					startTime: t3Start,
					endTime: t3End,
					startGrants: {},
					ongoingBuffs: { "fazenda.fortuna": 50 }
				}
			],
			now
		);

	try {
		const bot = new FakeBot({ id: "test-bot", grupoLogs: "123456@g.us", testMode: true });
		const eventHandler = new EventHandler();
		await eventHandler.commandHandler.fixedCommands.loadCommands();

		const msg = createMessage({
			content: "!eventos",
			author: "5511999990001@s.whatsapp.net",
			group: "120363000000000099@g.us"
		});

		await eventHandler.commandHandler.processCommand(bot, msg, "eventos", [], null);
		assert.ok(bot.capturedMessages.length > 0, "Deve responder ao comando !eventos");

		const resp = bot.capturedMessages[0].content;
		assert.ok(resp.includes("PRÓXIMO EVENTO PROGRAMADO"), "Deve mostrar seção do próximo evento");
		assert.ok(resp.includes("Festival das Estrelas"), "Deve mostrar o nome do próximo evento");
		assert.ok(
			resp.includes("Ganho ao iniciar"),
			"Deve mostrar ganhos ao iniciar do próximo evento"
		);
		assert.ok(resp.includes("+750 Zinthos"), "Deve listar grant de Zinthos");
		assert.ok(resp.includes("+12 iscas"), "Deve listar grant de iscas");
		assert.ok(resp.includes("Buffs durante o evento"), "Deve mostrar buffs do próximo evento");
		assert.ok(resp.includes("+40%"), "Deve listar buff de peso");
		assert.ok(resp.includes("+60%"), "Deve listar buff de raros");

		assert.ok(
			resp.includes("Próximos Eventos:"),
			"Deve mostrar lista resumida dos próximos eventos"
		);
		assert.ok(resp.includes("Noite da Lua Cheia"), "Deve incluir o segundo evento na lista");
		assert.ok(resp.includes("Virada Cósmica"), "Deve incluir o terceiro evento na lista");
		assert.ok(
			!resp.includes("Noite da Lua Cheia:*"),
			"Eventos subsequentes devem aparecer apenas com data e nome"
		);

		console.log("✓ !eventos com próximo evento completo + lista de próximos validado!");
	} finally {
		scheduledService.listEvents = originalListEvents;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Erro nos testes:", err);
		process.exit(1);
	});
