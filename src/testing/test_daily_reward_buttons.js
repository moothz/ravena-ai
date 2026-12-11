// src/testing/test_daily_reward_buttons.js
// Botões de coleta da recompensa diária (Waifus 💜 e Jardim Lutoso 🎁):
// testa gatilhos de reação no ReactionsHandler, comando !faz-diario (e aliases),
// resgate imediato, cooldown pelo cache sem request repetido e textos de ajuda.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const ReactionsHandler = require("../ReactionsHandler");
const WaifuCommands = require("../functions/WaifuCommands");
const FazendaCommands = require("../functions/FazendaCommands");
const ShadowGardenClient = require("../services/ShadowGardenClient");
const GameEventService = require("../services/GameEventService");

const GROUP = "120363000000000099@g.us";
const LOGS_GROUP = "120363000000000098@g.us";
const FARM_CLAIMER = "5511900099001";
const FARM_COOLDOWN = "5511900099002";
const WAIFU_REACTOR = "5511900099003";
const FARM_REACTOR = "5511900099004";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function textOf(returnMessage) {
	if (!returnMessage) return "";
	const msg = Array.isArray(returnMessage) ? returnMessage[0] : returnMessage;
	if (!msg) return "";
	const caption = msg.options?.caption;
	if (typeof caption === "string" && caption.trim() !== "") return caption;
	return typeof msg.content === "string" ? msg.content : "";
}

function buildReactionBot(id, commandMap) {
	const bot = new FakeBot({ id, grupoLogs: LOGS_GROUP });
	const executed = [];

	bot.client = {
		getMessageById: async (msgId) => ({
			id: { _serialized: msgId },
			from: GROUP,
			author: "5511900099999@s.whatsapp.net",
			body: "Mensagem qualquer no grupo",
			type: "chat"
		})
	};

	bot.formatMessage = async () =>
		createMessage({
			content: "Mensagem qualquer no grupo",
			group: GROUP,
			author: "5511900099999@s.whatsapp.net"
		});

	bot.eventHandler = {
		getOrCreateGroup: async (groupId) => ({ group: { id: groupId, paused: false } }),
		commandHandler: {
			fixedCommands: {
				getCommand: (name) => commandMap.get(name) || null
			},
			executeFixedCommand: async (b, msg, cmd, args, grp) => {
				const res = await cmd.method(b, msg, args, grp);
				executed.push({ cmd: cmd.name, author: msg.author, res });
				return res;
			}
		}
	};

	return { bot, executed };
}

async function testReactionTriggersRegistered() {
	console.log("\n[1] Registro de gatilhos de reação (💜 e 🎁) e aliases de !faz-diario...");

	const muDiario = WaifuCommands.commands.find((c) => c.name === "mu-diario");
	assert.ok(muDiario, "Comando !mu-diario deve existir");
	assert.strictEqual(muDiario.reactions?.trigger, "💜", "!mu-diario deve ter trigger 💜");

	const fazDiario = FazendaCommands.commands.find((c) => c.name === "faz-diario");
	assert.ok(fazDiario, "Comando !faz-diario deve existir");
	assert.strictEqual(fazDiario.reactions?.trigger, "🎁", "!faz-diario deve ter trigger 🎁");
	assert.ok(fazDiario.aliases.includes("faz-daily"), "!faz-diario deve ter alias faz-daily");
	assert.ok(fazDiario.aliases.includes("faz-sacola"), "!faz-diario deve ter alias faz-sacola");

	const reactionsHandler = new ReactionsHandler();
	await reactionsHandler.loadCommands();

	assert.ok(
		Array.isArray(reactionsHandler.reactionCommands["💜"]) &&
			reactionsHandler.reactionCommands["💜"].includes("mu-diario"),
		"ReactionsHandler deve mapear 💜 para mu-diario"
	);
	assert.ok(
		Array.isArray(reactionsHandler.reactionCommands["🎁"]) &&
			reactionsHandler.reactionCommands["🎁"].includes("faz-diario"),
		"ReactionsHandler deve mapear 🎁 para faz-diario"
	);
	console.log("✓ Gatilhos 💜 -> mu-diario e 🎁 -> faz-diario registrados.");
}

async function testFazDiarioClaimAndCooldownCache() {
	console.log("\n[2] !faz-diario: resgate na hora, cooldown pelo cache e cache frio...");

	const bot = new FakeBot({ id: "teste-faz-diario", grupoLogs: LOGS_GROUP });
	const originals = {
		claimDaily: ShadowGardenClient.prototype.claimDaily,
		adminGive: ShadowGardenClient.prototype.adminGive,
		getMultiplier: GameEventService.getMultiplier
	};

	const callsByUser = {};
	ShadowGardenClient.prototype.claimDaily = async (userId) => {
		callsByUser[userId] = (callsByUser[userId] || 0) + 1;
		if (userId === FARM_COOLDOWN) {
			return { claimed: false, alreadyClaimed: true, remainingHours: 7 };
		}
		return {
			claimed: true,
			alreadyClaimed: false,
			coinsWon: 250,
			itemsWon: [{ itemId: "03_corpse_lily", name: "Lírio Cadáver", count: 2 }]
		};
	};
	ShadowGardenClient.prototype.adminGive = async () => ({ success: true });
	GameEventService.getMultiplier = () => 1.0;

	const fazDiarioCmd = FazendaCommands.commands.find((c) => c.name === "faz-diario");
	const msgFor = (uid) =>
		createMessage({ content: "!faz-diario", group: GROUP, author: `${uid}@s.whatsapp.net` });

	try {
		const first = await fazDiarioCmd.method(bot, msgFor(FARM_CLAIMER), [], { id: GROUP });
		assert.strictEqual(callsByUser[FARM_CLAIMER], 1, "Primeiro !faz-diario deve chamar API 1 vez");
		const firstText = textOf(first);
		assert.ok(
			firstText.includes("SACOLA DO COVEIRO RESGATADA"),
			`Deveria confirmar resgate. Texto:\n${firstText}`
		);
		assert.ok(firstText.includes("+250 Petalitas"), "Deveria exibir as Petalitas ganhas");
		assert.ok(firstText.includes("2x Lírio Cadáver"), "Deveria exibir os itens ganhos");
		assert.ok(
			firstText.includes("Próximo resgate:"),
			"Deveria exibir o horário do próximo resgate"
		);

		// Segunda chamada usa cache local sem bater na API do Jardim
		const second = await fazDiarioCmd.method(bot, msgFor(FARM_CLAIMER), [], { id: GROUP });
		assert.strictEqual(
			callsByUser[FARM_CLAIMER],
			1,
			"Cooldown no cache não pode fazer nova chamada à API"
		);
		const secondText = textOf(second);
		assert.ok(
			secondText.includes("Sacola do Coveiro já resgatada"),
			`Deveria avisar cooldown. Texto:\n${secondText}`
		);
		assert.ok(
			secondText.includes("O que você já ganhou hoje:"),
			`Deveria reexibir o que foi ganho no dia. Texto:\n${secondText}`
		);
		assert.ok(secondText.includes("+250 Petalitas"), "Deveria reexibir Petalitas do dia");
		assert.ok(secondText.includes("2x Lírio Cadáver"), "Deveria reexibir itens do dia");

		// Cache frio com API respondendo alreadyClaimed
		const cold = await fazDiarioCmd.method(bot, msgFor(FARM_COOLDOWN), [], { id: GROUP });
		assert.strictEqual(callsByUser[FARM_COOLDOWN], 1, "Cache frio deve consultar a API 1 vez");
		const coldText = textOf(cold);
		assert.ok(
			coldText.includes("Sacola do Coveiro já resgatada"),
			`Deveria avisar cooldown no cache frio. Texto:\n${coldText}`
		);
		assert.ok(
			!coldText.includes("O que você já ganhou hoje:"),
			"Sem resultado em cache não deve exibir bloco de detalhes"
		);

		await fazDiarioCmd.method(bot, msgFor(FARM_COOLDOWN), [], { id: GROUP });
		assert.strictEqual(
			callsByUser[FARM_COOLDOWN],
			1,
			"Indisponibilidade conhecida pela API deve ficar em cache"
		);

		console.log("✓ !faz-diario resgata na hora e responde cooldown pelo cache sem request extra.");
	} finally {
		ShadowGardenClient.prototype.claimDaily = originals.claimDaily;
		ShadowGardenClient.prototype.adminGive = originals.adminGive;
		GameEventService.getMultiplier = originals.getMultiplier;
	}
}

async function testReactionDispatchForBothGames() {
	console.log("\n[3] Disparo por reação 💜 (Waifus) e 🎁 (Jardim) via ReactionsHandler...");

	const originals = {
		waifuPost: WaifuCommands.api.post,
		farmClaimDaily: ShadowGardenClient.prototype.claimDaily,
		farmAdminGive: ShadowGardenClient.prototype.adminGive,
		getMultiplier: GameEventService.getMultiplier
	};

	let waifuCalls = 0;
	let farmCalls = 0;

	WaifuCommands.api.post = async (path) => {
		if (path === "/kakera/daily") {
			waifuCalls += 1;
			return {
				data: {
					success: true,
					data: {
						amount: 510,
						currency: "Zinthos",
						currencyEmoji: "💜",
						newBalance: 4000,
						nextDailyAt: new Date(Date.now() + SIX_HOURS_MS).toISOString(),
						streak: { current: 2, bonusPercent: 10, bonusAmount: 50, maxStreak: 15 }
					}
				}
			};
		}
		return { data: { success: true } };
	};

	ShadowGardenClient.prototype.claimDaily = async () => {
		farmCalls += 1;
		return {
			claimed: true,
			alreadyClaimed: false,
			coinsWon: 199,
			itemsWon: [{ itemId: "01_nightshade", name: "Erva-Moura", count: 1 }]
		};
	};
	ShadowGardenClient.prototype.adminGive = async () => ({ success: true });
	GameEventService.getMultiplier = () => 1.0;

	const muDiario = WaifuCommands.commands.find((c) => c.name === "mu-diario");
	const fazDiario = FazendaCommands.commands.find((c) => c.name === "faz-diario");
	const commandMap = new Map([
		["mu-diario", muDiario],
		["faz-diario", fazDiario]
	]);

	const { bot, executed } = buildReactionBot("teste-reacoes-diario", commandMap);
	const reactionsHandler = new ReactionsHandler();
	await reactionsHandler.loadCommands();

	try {
		// 1ª reação 💜: coleta Zinthos
		const handledWaifu1 = await reactionsHandler.processReaction(bot, {
			reaction: "💜",
			msgId: "msg-reacao-1",
			senderId: `${WAIFU_REACTOR}@s.whatsapp.net`,
			chatId: GROUP
		});
		assert.strictEqual(handledWaifu1, true, "Reação 💜 deve ser tratada");
		assert.strictEqual(waifuCalls, 1, "Primeira reação 💜 deve chamar /kakera/daily 1 vez");
		assert.strictEqual(executed[0].cmd, "mu-diario");
		assert.ok(textOf(executed[0].res).includes("+510 Zinthos"));

		// 2ª reação 💜: usa cache sem novo request
		const handledWaifu2 = await reactionsHandler.processReaction(bot, {
			reaction: "💜",
			msgId: "msg-reacao-2",
			senderId: `${WAIFU_REACTOR}@s.whatsapp.net`,
			chatId: GROUP
		});
		assert.strictEqual(handledWaifu2, true, "Segunda reação 💜 deve responder cooldown");
		assert.strictEqual(waifuCalls, 1, "Segunda reação 💜 não pode chamar /kakera/daily de novo");
		assert.ok(textOf(executed[1].res).includes("Cooldown Diário ativo"));

		// 1ª reação 🎁: coleta Sacola do Coveiro
		const handledFarm1 = await reactionsHandler.processReaction(bot, {
			reaction: "🎁",
			msgId: "msg-reacao-3",
			senderId: `${FARM_REACTOR}@s.whatsapp.net`,
			chatId: GROUP
		});
		assert.strictEqual(handledFarm1, true, "Reação 🎁 deve ser tratada");
		assert.strictEqual(farmCalls, 1, "Primeira reação 🎁 deve chamar claimDaily 1 vez");
		assert.strictEqual(executed[2].cmd, "faz-diario");
		assert.ok(textOf(executed[2].res).includes("+199 Petalitas"));

		// 2ª reação 🎁: usa cache sem novo request
		const handledFarm2 = await reactionsHandler.processReaction(bot, {
			reaction: "🎁",
			msgId: "msg-reacao-4",
			senderId: `${FARM_REACTOR}@s.whatsapp.net`,
			chatId: GROUP
		});
		assert.strictEqual(handledFarm2, true, "Segunda reação 🎁 deve responder cooldown");
		assert.strictEqual(farmCalls, 1, "Segunda reação 🎁 não pode chamar claimDaily de novo");
		assert.ok(textOf(executed[3].res).includes("Sacola do Coveiro já resgatada"));
		assert.ok(textOf(executed[3].res).includes("+199 Petalitas"));

		console.log("✓ Reações 💜 e 🎁 disparam coleta e reaproveitam cache sem request repetido.");
	} finally {
		WaifuCommands.api.post = originals.waifuPost;
		ShadowGardenClient.prototype.claimDaily = originals.farmClaimDaily;
		ShadowGardenClient.prototype.adminGive = originals.farmAdminGive;
		GameEventService.getMultiplier = originals.getMultiplier;
	}
}

async function testHelpTextsAnnounceButtons() {
	console.log("\n[4] Ajuda de !mu-ajuda e !faz-ajuda anunciam os botões de reação...");

	const bot = new FakeBot({ id: "teste-ajuda-diario", grupoLogs: LOGS_GROUP });
	const originals = {
		waifuGet: WaifuCommands.api.get,
		farmClaimDaily: ShadowGardenClient.prototype.claimDaily
	};

	WaifuCommands.api.get = async () => ({ data: { success: false } });
	ShadowGardenClient.prototype.claimDaily = async () => ({
		claimed: false,
		alreadyClaimed: true
	});

	try {
		const muAjuda = WaifuCommands.commands.find((c) => c.name === "mu-ajuda");
		assert.ok(muAjuda, "Comando !mu-ajuda deve existir");
		const muRes = await muAjuda.method(
			bot,
			createMessage({
				content: "!mu-ajuda",
				group: GROUP,
				author: `${FARM_COOLDOWN}@s.whatsapp.net`
			}),
			[],
			{ id: GROUP }
		);
		const muText = textOf(muRes);
		assert.ok(muText.includes("💜"), "!mu-ajuda deve anunciar o botão de reação 💜");
		assert.ok(
			muText.includes("reagindo com 💜"),
			"!mu-ajuda deve explicar a coleta reagindo com 💜"
		);

		const fazAjuda = FazendaCommands.commands.find((c) => c.name === "faz-ajuda");
		assert.ok(fazAjuda, "Comando !faz-ajuda deve existir");
		const fazRes = await fazAjuda.method(
			bot,
			createMessage({
				content: "!faz-ajuda",
				group: GROUP,
				author: `${FARM_COOLDOWN}@s.whatsapp.net`
			}),
			[],
			{ id: GROUP }
		);
		const fazText = textOf(fazRes);
		assert.ok(fazText.includes("!faz-diario"), "!faz-ajuda deve listar !faz-diario");
		assert.ok(
			fazText.includes("reagindo com 🎁") || fazText.includes("reação 🎁"),
			"!faz-ajuda deve anunciar o botão de reação 🎁"
		);

		console.log("✓ !mu-ajuda e !faz-ajuda anunciam os botões 💜 e 🎁.");
	} finally {
		WaifuCommands.api.get = originals.waifuGet;
		ShadowGardenClient.prototype.claimDaily = originals.farmClaimDaily;
	}
}

async function runTests() {
	console.log("=== Testes dos botões de recompensa diária (Waifus 💜 e Jardim 🎁) ===");
	await testReactionTriggersRegistered();
	await testFazDiarioClaimAndCooldownCache();
	await testReactionDispatchForBothGames();
	await testHelpTextsAnnounceButtons();
	console.log("\n=== Todos os testes de botões de recompensa diária passaram! ===");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes de botões de recompensa diária:", err);
		process.exit(1);
	});
