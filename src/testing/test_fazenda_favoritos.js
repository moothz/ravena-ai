/**
 * test_fazenda_favoritos.js
 *
 * Favoritos de sementes/poções (feedback #132): ordenação estável favoritos-primeiro
 * em buildInventoryContentAndButtons e toggle de !faz-favoritar via ShadowGardenClient.
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FazendaCommands = require("../functions/FazendaCommands");
const ShadowGardenClient = require("../services/ShadowGardenClient");
const ShadowGardenBonusService = require("../services/ShadowGardenBonusService");

async function runTests() {
	console.log("==================================================================");
	console.log("⭐ TESTE DOS FAVORITOS DA FAZENDA (feedback #132)");
	console.log("==================================================================\n");

	// --- helpers puros ---
	console.log("1. sortFavoritesFirst mantém favoritos no topo, estável nos demais...");
	const items = [
		{ itemId: "01_nightshade", baseId: "01_nightshade", name: "Erva-Moura", type: "seed" },
		{ itemId: "02_tomb_shroom", baseId: "02_tomb_shroom", name: "Cogumelo Tumular", type: "seed" },
		{ itemId: "03_corpse_lily", baseId: "03_corpse_lily", name: "Lírio Cadáver", type: "seed" }
	];
	assert.deepStrictEqual(
		FazendaCommands.sortFavoritesFirst(items, ["03_corpse_lily"]).map((i) => i.itemId),
		["03_corpse_lily", "01_nightshade", "02_tomb_shroom"]
	);
	assert.deepStrictEqual(
		FazendaCommands.sortFavoritesFirst(items, []).map((i) => i.itemId),
		["01_nightshade", "02_tomb_shroom", "03_corpse_lily"]
	);
	console.log("✓ sortFavoritesFirst\n");

	console.log("2. resolveFavoriteItem resolve id, índice e nome; rejeita colheita/decor...");
	const invItems = [
		...items.map((i) => ({ ...i, catalogIndex: parseInt(i.itemId, 10), quantity: 2 })),
		{
			itemId: "crop_01_nightshade",
			baseId: "01_nightshade",
			name: "Erva-Moura (Colhida)",
			type: "crop",
			catalogIndex: 1,
			quantity: 1
		},
		{
			itemId: "decor_13",
			baseId: "decor_13",
			name: "Pedregulhos",
			type: "decoration",
			catalogIndex: 13,
			quantity: 1
		}
	];
	assert.strictEqual(
		FazendaCommands.resolveFavoriteItem(invItems, "02_tomb_shroom")?.itemId,
		"02_tomb_shroom"
	);
	assert.strictEqual(FazendaCommands.resolveFavoriteItem(invItems, "3")?.itemId, "03_corpse_lily");
	assert.strictEqual(
		FazendaCommands.resolveFavoriteItem(invItems, "erva-moura")?.itemId,
		"01_nightshade"
	);
	assert.strictEqual(FazendaCommands.resolveFavoriteItem(invItems, "inexistente"), null);
	// nome de colheita não deve casar com o item de tipo crop quando há semente homônima
	assert.strictEqual(FazendaCommands.resolveFavoriteItem(invItems, "Erva-Moura (Colhida)"), null);
	console.log("✓ resolveFavoriteItem\n");

	// --- buildInventoryContentAndButtons: favoritos no topo (texto + botões) ---
	console.log("3. !faz-inv coloca favoritos no topo com ⭐ (texto e botões Telegram)...");
	ShadowGardenClient.prototype.getTexts = async () => {
		throw new Error("sem API");
	};
	ShadowGardenBonusService.reconcileHarvestBonus = async () => [];
	ShadowGardenBonusService.getWaifuBonus = async () => ({ rolls: 0, tickets: 0 });
	ShadowGardenClient.prototype.getInventory = async () => ({
		items: [
			{
				itemId: "01_nightshade",
				baseId: "01_nightshade",
				name: "Erva-Moura",
				type: "seed",
				catalogIndex: 1,
				quantity: 2
			},
			{
				itemId: "02_tomb_shroom",
				baseId: "02_tomb_shroom",
				name: "Cogumelo Tumular",
				type: "seed",
				catalogIndex: 2,
				quantity: 1
			},
			{
				itemId: "blood_ruby",
				baseId: "blood_ruby",
				name: "Rubi Sanguíneo",
				type: "consumable",
				catalogIndex: 31,
				quantity: 1
			},
			{
				itemId: "niflheim_frost",
				baseId: "niflheim_frost",
				name: "Geada de Niflheim",
				type: "consumable",
				catalogIndex: 32,
				quantity: 1
			}
		],
		favorites: ["02_tomb_shroom", "niflheim_frost"]
	});
	const { text, buttons } = await FazendaCommands.buildInventoryContentAndButtons(
		"5511999998888",
		true
	);
	assert(
		text.indexOf("Cogumelo Tumular") < text.indexOf("Erva-Moura"),
		"semente favorita deve vir antes"
	);
	assert(
		text.indexOf("Geada de Niflheim") < text.indexOf("Rubi Sanguíneo"),
		"poção favorita deve vir antes"
	);
	assert(text.includes("⭐ [2] Cogumelo Tumular"), "linha favorita deve ter ⭐");
	const flatButtons = buttons.flat();
	assert.strictEqual(
		flatButtons[0].text,
		"⭐ 🌱 Plantar Cogumelo Tumular (1x)",
		"primeiro botão deve ser a favorita"
	);
	assert.strictEqual(
		flatButtons[2].text,
		"⭐ 🧪 Usar Geada de Niflheim (1x)",
		"primeiro botão de poção deve ser a favorita"
	);
	console.log("✓ ordenação no inventário\n");

	// --- handleFazFavoritar: toggle ---
	console.log("4. !faz-favoritar favorita, desfavorita e rejeita item inexistente...");
	const calls = [];
	ShadowGardenClient.prototype.setFavorite = async (userId, itemId) => {
		calls.push(["set", userId, itemId]);
		return { favorited: true };
	};
	ShadowGardenClient.prototype.removeFavorite = async (userId, itemId) => {
		calls.push(["remove", userId, itemId]);
		return { favorited: false };
	};
	const fakeBot = { useTelegram: false };
	const baseMsg = {
		author: "5511999998888@s.whatsapp.net",
		group: "120363000000@g.us",
		content: ""
	};
	const res1 = await FazendaCommands.handleFazFavoritar(fakeBot, {
		...baseMsg,
		content: "!faz-favoritar 1"
	});
	assert(res1.content.includes("favoritada"), `deveria favoritar: ${res1.content}`);
	assert.deepStrictEqual(calls, [["set", "5511999998888", "01_nightshade"]]);

	// já favorita → toggle desfavorita
	ShadowGardenClient.prototype.getInventory = async () => ({
		items: invItems,
		favorites: ["01_nightshade"]
	});
	calls.length = 0;
	const res2 = await FazendaCommands.handleFazFavoritar(fakeBot, {
		...baseMsg,
		content: "!faz-favoritar Erva-Moura"
	});
	assert(res2.content.includes("desfavoritada"), `deveria desfavoritar: ${res2.content}`);
	assert.deepStrictEqual(calls, [["remove", "5511999998888", "01_nightshade"]]);

	// inexistente → erro, sem chamada
	calls.length = 0;
	const res3 = await FazendaCommands.handleFazFavoritar(fakeBot, {
		...baseMsg,
		content: "!faz-favoritar inexistente"
	});
	assert(res3.content.includes("Não achei"), `deveria rejeitar: ${res3.content}`);
	assert.deepStrictEqual(calls, []);

	// !faz-disfavoritar em item não favoritado → aviso, sem chamada
	ShadowGardenClient.prototype.getInventory = async () => ({
		items: invItems,
		favorites: []
	});
	calls.length = 0;
	const res4 = await FazendaCommands.handleFazFavoritar(fakeBot, {
		...baseMsg,
		content: "!faz-disfavoritar 1"
	});
	assert(res4.content.includes("já não estava"), `deveria avisar: ${res4.content}`);
	assert.deepStrictEqual(calls, []);
	console.log("✓ toggle de !faz-favoritar\n");

	console.log("TODOS OS TESTES DE FAVORITOS PASSARAM!");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("✗ FALHA:", err);
	process.exit(1);
});
