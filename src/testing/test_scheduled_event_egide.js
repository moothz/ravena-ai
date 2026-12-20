process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const ScheduledEventService = require("../services/ScheduledEventService");

const svc = new ScheduledEventService();

async function main() {
	// Catálogo + validação (min 1 / max 10)
	const entry = ScheduledEventService.START_GRANTS_CATALOG.find((i) => i.id === "waifu.egide");
	assert.ok(entry, "catálogo deve ter waifu.egide");
	assert.strictEqual(entry.min, 1);
	assert.strictEqual(entry.max, 10);
	assert.strictEqual(entry.unit, "itens");

	const validated = ScheduledEventService.validateEventPayload({
		name: "Natal",
		startTime: Date.parse("2026-12-25T03:00:00.000Z"),
		endTime: Date.parse("2026-12-26T02:59:00.000Z"),
		startGrants: { "waifu.egide": 5 },
		ongoingBuffs: {}
	});
	assert.strictEqual(validated.startGrants["waifu.egide"], 5);
	assert.throws(
		() =>
			ScheduledEventService.validateEventPayload({
				name: "Natal",
				startTime: Date.parse("2026-12-25T03:00:00.000Z"),
				endTime: Date.parse("2026-12-26T02:59:00.000Z"),
				startGrants: { "waifu.egide": 11 },
				ongoingBuffs: {}
			}),
		/fora do limite/
	);

	// Mensagem de anúncio inclui a Égide
	const message = ScheduledEventService.generateWhatsAppMessage({
		name: "Natal",
		startTime: Date.parse("2026-12-25T03:00:00.000Z"),
		endTime: Date.parse("2026-12-26T02:59:00.000Z"),
		startGrants: { "waifu.egide": 5 },
		ongoingBuffs: {}
	});
	assert.ok(message.includes("Égide do Paraíso"), "mensagem deve citar a Égide");
	assert.ok(message.includes("+5 itens"), "mensagem deve citar +5 itens");

	// grantShopItemAll: payload, auth e isolamento de falha por usuário
	const calls = [];
	const fetchFn = async (url, opts) => {
		calls.push({ url, opts });
		return url.includes("/u-bad/") ? { ok: false, status: 500 } : { ok: true, status: 200 };
	};
	const result = await svc.grantShopItemAll(
		5,
		"egide_do_paraiso",
		{ id: 3, name: "Natal" },
		{
			getUserIds: async () => ["u-ok", "u-bad"],
			fetchFn,
			baseUrl: "http://waifuletes.test:3030/",
			apiKey: "test-key"
		}
	);
	assert.deepStrictEqual(result, { granted: 1, failed: 1, total: 2 });
	assert.strictEqual(calls.length, 2);
	assert.strictEqual(
		calls[0].url,
		"http://waifuletes.test:3030/api/private/users/u-ok/items/grant"
	);
	assert.strictEqual(calls[0].opts.method, "POST");
	assert.strictEqual(calls[0].opts.headers.Authorization, "Bearer test-key");
	assert.deepStrictEqual(JSON.parse(calls[0].opts.body), {
		itemId: "egide_do_paraiso",
		amount: 5,
		source: "scheduled_event",
		metadata: { eventId: 3, eventName: "Natal" }
	});

	// Sem API key ou sem usuários: erro explícito (não silêncio)
	await assert.rejects(
		() =>
			svc.grantShopItemAll(
				5,
				"egide_do_paraiso",
				{ id: 3 },
				{ getUserIds: async () => ["u1"], fetchFn, apiKey: "" }
			),
		/WAIFULETES_API_KEY/
	);
	await assert.rejects(
		() =>
			svc.grantShopItemAll(
				5,
				"egide_do_paraiso",
				{ id: 3 },
				{ getUserIds: async () => [], fetchFn, apiKey: "k" }
			),
		/Nenhum usuário/
	);

	// Grant genérico de item da loja: waifu.shop:<itemId> (backgrounds, bordas, consumíveis...)
	assert.deepStrictEqual(ScheduledEventService.resolveShopItemSpec("waifu.shop:border_don_jewel"), {
		id: "waifu.shop:border_don_jewel",
		game: "waifu",
		gameLabel: "Waifuletes",
		key: "shop_item",
		label: "Item da loja: border_don_jewel",
		unit: "itens",
		emoji: "🛒",
		min: 1,
		max: 10
	});
	assert.strictEqual(ScheduledEventService.resolveShopItemSpec("waifu.shop:"), null);
	assert.strictEqual(ScheduledEventService.resolveShopItemSpec("waifu.shop:bad id!"), null);
	assert.strictEqual(ScheduledEventService.resolveShopItemSpec("waifu.zinthos"), null);

	const validatedShop = ScheduledEventService.validateEventPayload({
		name: "Natal",
		startTime: Date.parse("2026-12-25T03:00:00.000Z"),
		endTime: Date.parse("2026-12-26T02:59:00.000Z"),
		startGrants: { "waifu.shop:bg_sunset": 1, "waifu.shop:dice_pack": 2 },
		ongoingBuffs: {}
	});
	assert.deepStrictEqual(validatedShop.startGrants, {
		"waifu.shop:bg_sunset": 1,
		"waifu.shop:dice_pack": 2
	});
	assert.throws(
		() =>
			ScheduledEventService.validateEventPayload({
				name: "Natal",
				startTime: Date.parse("2026-12-25T03:00:00.000Z"),
				endTime: Date.parse("2026-12-26T02:59:00.000Z"),
				startGrants: { "waifu.shop:": 1 },
				ongoingBuffs: {}
			}),
		/Buff desconhecido/
	);
	assert.throws(
		() =>
			ScheduledEventService.validateEventPayload({
				name: "Natal",
				startTime: Date.parse("2026-12-25T03:00:00.000Z"),
				endTime: Date.parse("2026-12-26T02:59:00.000Z"),
				startGrants: {},
				ongoingBuffs: { "waifu.shop:bg_sunset": 1 }
			}),
		/Buff desconhecido/
	);
	const shopMessage = ScheduledEventService.generateWhatsAppMessage({
		name: "Natal",
		startTime: Date.parse("2026-12-25T03:00:00.000Z"),
		endTime: Date.parse("2026-12-26T02:59:00.000Z"),
		startGrants: { "waifu.shop:bg_sunset": 1 },
		ongoingBuffs: {}
	});
	assert.ok(shopMessage.includes("Item da loja: bg_sunset"), "mensagem deve citar o item da loja");

	// executeStartGrants despacha waifu.shop:* para grantShopItemAll com o itemId parseado
	const seen = [];
	svc.grantShopItemAll = async (amount, itemId, event) => {
		seen.push({ amount, itemId, event });
		return { granted: 2, failed: 0, total: 2 };
	};
	const dispatchedShop = await svc.executeStartGrants({
		id: 3,
		name: "Natal",
		startGrants: { "waifu.shop:border_don_jewel": 1 }
	});
	assert.deepStrictEqual(seen, [
		{
			amount: 1,
			itemId: "border_don_jewel",
			event: { id: 3, name: "Natal", startGrants: { "waifu.shop:border_don_jewel": 1 } }
		}
	]);
	assert.deepStrictEqual(dispatchedShop, [
		{
			grantId: "waifu.shop:border_don_jewel",
			ok: true,
			amount: 1,
			itemId: "border_don_jewel",
			granted: 2,
			failed: 0,
			total: 2
		}
	]);

	// executeStartGrants despacha waifu.egide para grantShopItemAll(egide_do_paraiso)
	seen.length = 0;
	const dispatched = await svc.executeStartGrants({
		id: 3,
		name: "Natal",
		startGrants: { "waifu.egide": 5 }
	});
	assert.strictEqual(seen[0].itemId, "egide_do_paraiso");
	assert.strictEqual(seen[0].amount, 5);
	assert.deepStrictEqual(dispatched, [
		{ grantId: "waifu.egide", ok: true, amount: 5, granted: 2, failed: 0, total: 2 }
	]);

	console.log("OK: waifu.egide — catálogo, validação, grant e dispatch");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("FAIL:", err);
		process.exit(1);
	});
