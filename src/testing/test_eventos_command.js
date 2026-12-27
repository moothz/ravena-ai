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

	const stubEvents = (events) => async () => ScheduledEventService.classifyEvents(events, now);

	const futureFixture = [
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
	];

	scheduledService.listEvents = stubEvents(futureFixture);

	try {
		const bot = new FakeBot({ id: "test-bot", grupoLogs: "123456@g.us", testMode: true });
		const eventHandler = new EventHandler();
		await eventHandler.commandHandler.fixedCommands.loadCommands();
		// Vários comandos no mesmo teste: desliga o cooldown para não mascarar os casos.
		eventHandler.commandHandler.checkCooldown = async () => ({ inCooldown: false, timeLeft: 0 });

		const runCmd = async (content, name) => {
			bot.resetCapture();
			const m = createMessage({
				content,
				author: "5511999990001@s.whatsapp.net",
				group: "120363000000000099@g.us"
			});
			await eventHandler.commandHandler.processCommand(bot, m, name, [], null);
			assert.ok(bot.capturedMessages.length > 0, `Deve responder ao comando ${name}`);
			return bot.capturedMessages[0].content;
		};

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

		assert.ok(
			/\*Falta:\* (?:\d+d )?(\d+h )?\d+m/.test(resp),
			"!eventos deve mostrar a contagem regressiva do próximo evento (ex.: 34d 6h 31m)"
		);

		console.log("✓ !eventos com próximo evento completo + lista de próximos validado!");

		// !eventos-proximo: só o primeiro evento, sem lista nem seções de ativos.
		const proximo = await runCmd("!eventos-proximo", "eventos-proximo");
		assert.ok(
			proximo.includes("PRÓXIMO EVENTO PROGRAMADO"),
			"!eventos-proximo deve mostrar o próximo"
		);
		assert.ok(
			proximo.includes("Festival das Estrelas"),
			"!eventos-proximo deve mostrar o primeiro evento"
		);
		assert.ok(
			/\*Falta:\* (?:\d+d )?(\d+h )?\d+m/.test(proximo),
			"!eventos-proximo deve mostrar a contagem regressiva"
		);
		assert.ok(
			!proximo.includes("Noite da Lua Cheia"),
			"!eventos-proximo não deve incluir o segundo evento"
		);
		assert.ok(
			!proximo.includes("Virada Cósmica"),
			"!eventos-proximo não deve incluir o terceiro evento"
		);
		assert.ok(
			!proximo.includes("Próximos Eventos:"),
			"!eventos-proximo não deve listar demais eventos"
		);
		assert.ok(
			!proximo.includes("EVENTOS ESPECIAIS"),
			"!eventos-proximo não deve mostrar seções de ativos de jogos"
		);
		assert.ok(
			!proximo.includes("EVENTO ATIVO AGORA"),
			"!eventos-proximo não deve mostrar eventos ativos"
		);
		console.log("✓ !eventos-proximo isolado validado!");

		// !eventos com evento programado ativo: exibe o ativo (com "Termina em") antes do próximo.
		scheduledService.listEvents = stubEvents([
			{
				id: 100,
				name: "Semana de Ouro",
				startTime: now - dayMs,
				endTime: now + dayMs,
				startGrants: { "waifu.zinthos": 100 },
				ongoingBuffs: { "slots.vitoria": 15 }
			},
			...futureFixture
		]);
		const comAtivo = await runCmd("!eventos", "eventos");
		assert.ok(
			comAtivo.includes("EVENTO ATIVO AGORA"),
			"!eventos deve mostrar o evento programado ativo"
		);
		assert.ok(
			!comAtivo.includes("não tem nenhum evento temporário rolando"),
			"!eventos não deve dizer que não há evento rolando quando há evento programado ativo"
		);
		assert.ok(comAtivo.includes("Semana de Ouro"), "!eventos deve mostrar o nome do evento ativo");
		assert.ok(
			/\*Termina em:\* (?:\d+d )?(\d+h )?\d+m/.test(comAtivo),
			"!eventos deve mostrar quanto falta para o evento ativo terminar"
		);
		assert.ok(
			comAtivo.indexOf("EVENTO ATIVO AGORA") < comAtivo.indexOf("PRÓXIMO EVENTO PROGRAMADO"),
			"!eventos deve exibir o ativo antes do próximo"
		);
		assert.ok(
			comAtivo.includes("Festival das Estrelas"),
			"!eventos deve continuar mostrando o próximo"
		);
		console.log("✓ !eventos com evento programado ativo validado!");

		// !eventos-proximo sem nenhum futuro: mensagem curta.
		scheduledService.listEvents = stubEvents([
			{
				id: 99,
				name: "Evento Passado",
				startTime: now - 2 * dayMs,
				endTime: now - dayMs,
				startGrants: {},
				ongoingBuffs: {}
			}
		]);
		const semFuturo = await runCmd("!eventos-proximo", "eventos-proximo");
		assert.ok(
			semFuturo.includes("Nenhum evento programado"),
			"Sem futuros, deve avisar que não há evento programado"
		);
		assert.ok(
			!semFuturo.includes("PRÓXIMO EVENTO PROGRAMADO"),
			"Sem futuros, não deve mostrar detalhe de próximo"
		);
		console.log("✓ !eventos-proximo sem futuros validado!");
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
