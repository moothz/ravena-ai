"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");
const SlotsGame = require("../functions/SlotsGame");
const FishingGame = require("../functions/FishingGame");

const TEST_USER = "5511999990001@s.whatsapp.net";
const TEST_GROUP = "120363000000000099@g.us";

const MOCK_CONSUMABLES = [
	{
		id: "dice_pack",
		name: "Jogo de Dados",
		description: "Adiciona +9 rolls extras imediatos.",
		category: "CONSUMABLE",
		price: 100000,
		weeklyLimit: 10,
		maxOwned: 50,
		remainingThisWeek: 8,
		ownedQuantity: 2,
		cooldownRemainingSeconds: 0,
		isActive: true,
		config: { effect: "ADD_ROLLS", rollsAmount: 9 }
	},
	{
		id: "sands_of_time",
		name: "Areias do Tempo",
		description: "Reseta todos os seus cooldowns de casamento.",
		category: "CONSUMABLE",
		price: 500000,
		weeklyLimit: 2,
		remainingThisWeek: 2,
		ownedQuantity: 1,
		cooldownRemainingSeconds: 0,
		isActive: true,
		config: { effect: "RESET_CLAIM_COOLDOWNS" }
	},
	{
		id: "medal_bronze",
		name: "Medalha de Bronze",
		description: "Promove 1 personagem COMUM para INCOMUM.",
		category: "CONSUMABLE",
		price: 1000000,
		weeklyLimit: 1,
		remainingThisWeek: 1,
		ownedQuantity: 1,
		cooldownRemainingSeconds: 0,
		isActive: true,
		config: { effect: "UPGRADE_RARITY", fromRarity: "COMMON", toRarity: "UNCOMMON" }
	},
	{
		id: "medal_gold",
		name: "Medalha de Ouro",
		description: "Promove 1 personagem RARO para ÉPICO.",
		category: "CONSUMABLE",
		price: 10000000,
		weeklyLimit: 1,
		remainingThisWeek: 0,
		ownedQuantity: 0,
		cooldownRemainingSeconds: 0,
		isActive: true,
		config: { effect: "UPGRADE_RARITY", fromRarity: "RARE", toRarity: "EPIC" }
	}
];

async function runTests() {
	console.log("=== Testes da Loja de Consumíveis (!mu-loja, !mu-inventario, !mu-usar) + Drops ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: TEST_GROUP });

	// 1. Registro dos comandos
	const cmdNames = new Set(WaifuCommands.commands.map((c) => c.name));
	assert.ok(cmdNames.has("mu-loja"), "!mu-loja deve estar registrado");
	assert.ok(cmdNames.has("mu-inventario"), "!mu-inventario deve estar registrado");
	assert.ok(cmdNames.has("mu-usar"), "!mu-usar deve estar registrado");
	console.log("✓ Comandos registrados corretamente");

	const originalGet = WaifuCommands.api.get;
	const originalPost = WaifuCommands.api.post;
	const calls = [];

	try {
		WaifuCommands.api.get = async (url, opts) => {
			calls.push({ method: "GET", url, params: opts?.params });

			if (url.endsWith("/shop") && opts?.params?.category === "CONSUMABLE") {
				return {
					data: {
						success: true,
						data: {
							userKakera: 2500000,
							secondsUntilWeeklyReset: 172800,
							items: MOCK_CONSUMABLES
						}
					}
				};
			}

			if (url.endsWith("/shop") && opts?.params?.category === "BACKGROUND") {
				return {
					data: {
						success: true,
						data: {
							items: [
								{
									id: "bg_solid_sakura",
									name: "Sakura Suave",
									category: "BACKGROUND",
									isActive: true,
									ownedQuantity: 1,
									config: { tier: "solid" }
								},
								{
									id: "bg_grad_aurora",
									name: "Aurora Polar",
									category: "BACKGROUND",
									isActive: true,
									ownedQuantity: 0,
									config: { tier: "gradient" }
								},
								{
									id: "bg_anim_cosmos",
									name: "Cosmos Vivo",
									category: "BACKGROUND",
									isActive: true,
									ownedQuantity: 0,
									config: { tier: "animated" }
								}
							]
						}
					}
				};
			}

			if (url.endsWith("/shop") && opts?.params?.category === "BORDER") {
				return {
					data: {
						success: true,
						data: {
							items: [
								{
									id: "border_gold_solid_solid_none",
									name: "Borda Ouro Clássica",
									category: "BORDER",
									isActive: true,
									ownedQuantity: 0
								}
							]
						}
					}
				};
			}

			if (url.endsWith("/inventory")) {
				const allInv = [
					{
						itemId: "dice_pack",
						quantity: 2,
						useCooldownRemainingSeconds: 0,
						item: MOCK_CONSUMABLES[0]
					},
					{
						itemId: "sands_of_time",
						quantity: 1,
						useCooldownRemainingSeconds: 0,
						item: MOCK_CONSUMABLES[1]
					},
					{
						itemId: "medal_bronze",
						quantity: 1,
						useCooldownRemainingSeconds: 0,
						item: MOCK_CONSUMABLES[2]
					},
					{
						itemId: "bg_solid_sakura",
						quantity: 1,
						item: { id: "bg_solid_sakura", name: "Sakura Suave", category: "BACKGROUND" }
					},
					{
						itemId: "border_gold_solid_solid_none",
						quantity: 3,
						item: {
							id: "border_gold_solid_solid_none",
							name: "Borda Ouro Clássica",
							category: "BORDER"
						}
					}
				];
				const cat = opts?.params?.category;
				return {
					data: {
						success: true,
						data: {
							items: cat ? allInv.filter((e) => e.item.category === cat) : allInv
						}
					}
				};
			}

			if (url === "/characters" && opts?.params?.search === "Rem") {
				return {
					data: {
						success: true,
						data: {
							data: [
								{ id: "rem-other", name: "Rem", owner: { id: "5511999990099@s.whatsapp.net" } },
								{ id: "rem-re-zero", name: "Rem", owner: { id: "5511999990001@s.whatsapp.net" } }
							]
						}
					}
				};
			}

			throw new Error(`Unexpected GET ${url}`);
		};

		WaifuCommands.api.post = async (url, body) => {
			calls.push({ method: "POST", url, body });
			if (url === "/user/ensure") {
				return { data: { success: true } };
			}
			if (url.endsWith("/shop/buy")) {
				return {
					data: {
						success: true,
						data: {
							item: MOCK_CONSUMABLES.find((i) => i.id === body.itemId),
							quantity: body.quantity,
							totalCost: 100000 * body.quantity,
							newKakera: 2500000 - 100000 * body.quantity,
							newQuantity: 2 + body.quantity,
							remainingThisWeek: 8 - body.quantity
						}
					}
				};
			}
			if (url.endsWith("/inventory/use")) {
				if (body.itemId === "dice_pack") {
					return {
						data: {
							success: true,
							data: {
								effect: "ADD_ROLLS",
								addedRolls: 9,
								availableRolls: 19,
								maxRolls: 10,
								message: "🎲 Você usou Jogo de Dados e recebeu +9 rolls!"
							}
						}
					};
				}
				if (body.itemId === "medal_bronze") {
					return {
						data: {
							success: true,
							data: {
								effect: "UPGRADE_RARITY",
								characterId: body.characterId,
								message: "🥉 Rem promovida de Comum para Incomum!"
							}
						}
					};
				}
			}
			if (url.includes("/items/grant")) {
				return {
					data: {
						success: true,
						data: {
							itemId: body.itemId,
							itemName: body.itemId,
							category: body.itemId.startsWith("bg_")
								? "BACKGROUND"
								: body.itemId.startsWith("border_")
									? "BORDER"
									: "CONSUMABLE",
							granted: body.amount || 1,
							alreadyOwned: false
						}
					}
				};
			}
			throw new Error(`Unexpected POST ${url}`);
		};

		const msg = createMessage({
			content: "!mu-loja",
			group: TEST_GROUP,
			author: TEST_USER,
			authorName: "Jogador Teste"
		});

		// 2. !mu-loja sem args
		const listRes = await WaifuCommands.lojaWaifuCmd(bot, msg, []);
		assert.ok(listRes.content.includes("LOJINHA DO WAIFULETES"), "Deve mostrar título da Lojinha");
		assert.ok(listRes.content.includes("Jogo de Dados"), "Deve listar Jogo de Dados");
		assert.ok(listRes.content.includes("8/10 sem."), "Deve exibir limite semanal restante");
		assert.ok(listRes.content.includes("2.500.000"), "Deve exibir saldo");
		assert.ok(listRes.content.includes("2/50"), "Deve exibir limite de inventário");
		console.log("✓ !mu-loja (listagem) OK");

		// 3. !mu-loja comprar 1 2
		const buyRes = await WaifuCommands.lojaWaifuCmd(bot, msg, ["comprar", "1", "2"]);
		assert.ok(buyRes.content.includes("Compra realizada"), "Deve confirmar compra");
		const buyCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/shop/buy"));
		assert.strictEqual(buyCall.body.itemId, "dice_pack");
		assert.strictEqual(buyCall.body.quantity, 2);
		console.log("✓ !mu-loja comprar 1 2 OK");

		// 4. !mu-loja comprar medalha (ambíguo)
		const ambigRes = await WaifuCommands.lojaWaifuCmd(bot, msg, ["comprar", "medalha"]);
		assert.ok(ambigRes.content.includes("Mais de um item"), "Deve avisar ambiguidade");
		console.log("✓ !mu-loja comprar ambíguo OK");

		// 5. !mu-loja dados (sem 'comprar' — apenas info segura)
		const buyCallsBefore = calls.filter((c) => c.url.endsWith("/shop/buy")).length;
		const infoRes = await WaifuCommands.lojaWaifuCmd(bot, msg, ["dados"]);
		assert.ok(infoRes.content.includes("!mu-loja comprar 1"), "Deve sugerir comando de compra");
		assert.strictEqual(
			calls.filter((c) => c.url.endsWith("/shop/buy")).length,
			buyCallsBefore,
			"Não deve comprar sem a palavra comprar"
		);
		console.log("✓ !mu-loja <item> (seguro contra compra acidental) OK");

		// 6. !mu-inventario
		const invRes = await WaifuCommands.inventarioWaifuCmd(bot, msg, []);
		assert.ok(invRes.content.includes("SEU INVENTÁRIO"), "Deve exibir cabeçalho do inventário");
		assert.ok(invRes.content.includes("Jogo de Dados"), "Deve listar consumíveis");
		assert.ok(
			invRes.content.includes("1 background e 3 bordas"),
			"Deve resumir estéticos do painel web no rodapé"
		);
		console.log("✓ !mu-inventario OK");

		// 7. !mu-usar 1 (dice_pack)
		const useDiceRes = await WaifuCommands.usarItemWaifuCmd(bot, msg, ["1"]);
		assert.ok(useDiceRes.content.includes("+9 rolls"), "Deve confirmar +9 rolls");
		assert.ok(useDiceRes.content.includes("19/10"), "Deve mostrar rolls disponíveis");
		console.log("✓ !mu-usar 1 (Jogo de Dados) OK");

		// 8. !mu-usar medalha de bronze (sem personagem)
		const useMissingChar = await WaifuCommands.usarItemWaifuCmd(bot, msg, [
			"medalha",
			"de",
			"bronze"
		]);
		assert.ok(
			useMissingChar.content.includes("precisa de um personagem"),
			"Deve exigir personagem para medalha"
		);
		console.log("✓ !mu-usar medalha sem personagem OK");

		// 9. !mu-usar medalha de bronze Rem (nome composto + homônimo resolvido para o dono)
		const useMedalRes = await WaifuCommands.usarItemWaifuCmd(bot, msg, [
			"medalha",
			"de",
			"bronze",
			"Rem"
		]);
		assert.ok(useMedalRes.content.includes("promovida"), "Deve confirmar promoção");
		const medalUseCall = calls
			.filter((c) => c.method === "POST" && c.url.endsWith("/inventory/use"))
			.pop();
		assert.strictEqual(medalUseCall.body.itemId, "medal_bronze");
		assert.strictEqual(
			medalUseCall.body.characterId,
			"rem-re-zero",
			"Deve priorizar o personagem que pertence ao próprio usuário"
		);
		console.log("✓ !mu-usar medalha de bronze Rem OK");

		// 10. grantRandomShopItem (backgrounds filtrando já possuídos e tiers)
		const normalBg = await WaifuCommands.grantRandomShopItem(TEST_USER, "background_normal", {
			source: "slots_prize"
		});
		assert.strictEqual(
			normalBg.itemId,
			"bg_grad_aurora",
			"Deve escolher apenas background normal ainda não possuído"
		);

		const animBg = await WaifuCommands.grantRandomShopItem(TEST_USER, "background_animated", {
			source: "slots_prize"
		});
		assert.strictEqual(animBg.itemId, "bg_anim_cosmos", "Deve escolher apenas background animado");

		const borderGrant = await WaifuCommands.grantRandomShopItem(TEST_USER, "border", {
			source: "slots_prize",
			convertOverflowToZinthos: true
		});
		assert.strictEqual(borderGrant.itemId, "border_gold_solid_solid_none");
		const lastGrantCall = calls.filter((c) => c.url.includes("/items/grant")).pop();
		assert.strictEqual(lastGrantCall.body.convertOverflowToZinthos, true);
		console.log(
			"✓ grantRandomShopItem (pools, filtro de já possuídos e convertOverflowToZinthos) OK"
		);

		// 11. Probabilidades do Slots (rollWaifuShopDrops)
		assert.deepStrictEqual(
			SlotsGame.rollWaifuShopDrops(false, () => 0.005),
			["background_animated"]
		);
		assert.deepStrictEqual(
			SlotsGame.rollWaifuShopDrops(false, () => 0.03),
			["background_normal"]
		);
		assert.deepStrictEqual(
			SlotsGame.rollWaifuShopDrops(false, () => 0.2),
			["border"]
		);
		assert.deepStrictEqual(
			SlotsGame.rollWaifuShopDrops(false, () => 0.5),
			[]
		);

		const seq = [0.2, 0.4, 0.02]; // border + dice_pack (<0.5) + sands_of_time (<0.05)
		let idx = 0;
		assert.deepStrictEqual(
			SlotsGame.rollWaifuShopDrops(true, () => seq[idx++]),
			["border", "dice_pack", "sands_of_time"]
		);
		console.log("✓ Probabilidades de drops da loja no Slots OK");

		// 12. Drops da Pesca (UPGRADES)
		const fishingShopDrops = FishingGame.UPGRADES.filter((u) => u.effect === "waifu_shop_item");
		assert.strictEqual(fishingShopDrops.length, 4, "Pesca deve ter 4 drops da Loja Waifuletes");
		const byPool = Object.fromEntries(fishingShopDrops.map((u) => [u.shopPool, u.chance]));
		assert.strictEqual(byPool.sands_of_time, 0.00005);
		assert.strictEqual(byPool.dice_pack, 0.0005);
		assert.strictEqual(byPool.background_normal, 0.001);
		assert.strictEqual(byPool.background_animated, 0.0005);
		console.log("✓ Drops da loja na Pesca configurados corretamente");

		console.log("\n✅ TODOS OS TESTES DA LOJA E DROPS PASSARAM!");
	} finally {
		WaifuCommands.api.get = originalGet;
		WaifuCommands.api.post = originalPost;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes:", err);
		process.exit(1);
	});
