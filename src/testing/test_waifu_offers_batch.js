"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const WaifuCommands = require("../functions/WaifuCommands");

const TEST_USER = "5511999990001@s.whatsapp.net";
const TEST_GROUP = "120363000000000099@g.us";
const USER_ID = "5511999990001";

function makeMessage() {
	return { group: TEST_GROUP, author: TEST_USER };
}

async function runTests() {
	console.log("=== Testes de ofertas em lote (!mu-of-aceitar / !mu-of-negar) ===");
	const bot = new FakeBot({ id: "teste", grupoLogs: TEST_GROUP });
	const originalPost = WaifuCommands.api.post;
	const originalGet = WaifuCommands.api.get;
	const calls = [];

	try {
		// 1. parseOfferIds: vários IDs, dedupe, vírgulas e all/todas
		assert.deepStrictEqual(WaifuCommands.parseOfferIds(["a1", "a2"]), {
			all: false,
			ids: ["a1", "a2"]
		});
		assert.deepStrictEqual(WaifuCommands.parseOfferIds(["a1,a2", "a1"]), {
			all: false,
			ids: ["a1", "a2"]
		});
		assert.deepStrictEqual(WaifuCommands.parseOfferIds(["all"]), { all: true, ids: [] });
		assert.deepStrictEqual(WaifuCommands.parseOfferIds(["Todas"]), { all: true, ids: [] });
		assert.deepStrictEqual(WaifuCommands.parseOfferIds([]), { all: false, ids: [] });
		console.log("✅ parseOfferIds");

		// 2. Sem args -> uso
		let res = await WaifuCommands.aceitarOfertaCmd(bot, makeMessage(), []);
		assert.match(res.content, /Uso: `!mu-of-aceitar/);
		res = await WaifuCommands.negarOfertaCmd(bot, makeMessage(), []);
		assert.match(res.content, /Uso: `!mu-of-negar/);
		console.log("✅ uso sem args");

		// 3. Um ID aceito: preserva mensagem única original
		WaifuCommands.api.post = async (url, body) => {
			calls.push([url, body]);
			return { data: { success: true, message: "Troca feita." } };
		};
		res = await WaifuCommands.aceitarOfertaCmd(bot, makeMessage(), ["off1"]);
		assert.match(res.content, /🎉 \*Oferta Aceita!\*/);
		assert.match(res.content, /Troca feita\./);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0][0], "/market/offers/off1/accept");
		assert.strictEqual(calls[0][1].userId, USER_ID);
		console.log("✅ aceitar único preserva formato");

		// 4. Lote misto: 2 ok + 1 falha (success:false) + 1 erro HTTP -> resumo, sem abortar
		calls.length = 0;
		WaifuCommands.api.post = async (url) => {
			calls.push(url);
			if (url.includes("/off-bad/")) return { data: { success: false, reason: "Oferta expirada" } };
			if (url.includes("/off-err/")) {
				const e = new Error("boom");
				e.response = { data: { error: { message: "Falhou na API" } } };
				throw e;
			}
			return { data: { success: true, message: "ok" } };
		};
		res = await WaifuCommands.aceitarOfertaCmd(bot, makeMessage(), [
			"off1",
			"off-bad",
			"off2",
			"off-err"
		]);
		assert.strictEqual(calls.length, 4, "lote deve tentar todas as ofertas");
		assert.match(res.content, /2 de 4 oferta\(s\) aceita\(s\)/);
		assert.match(res.content, /✅ `off1`/);
		assert.match(res.content, /❌ `off-bad` — Oferta expirada/);
		assert.match(res.content, /❌ `off-err` — Falhou na API/);
		console.log("✅ lote com falha parcial");

		// 5. Negar em lote (resolve = sucesso)
		calls.length = 0;
		WaifuCommands.api.post = async (url) => {
			calls.push(url);
			return { data: { success: true } };
		};
		res = await WaifuCommands.negarOfertaCmd(bot, makeMessage(), ["n1", "n2"]);
		assert.strictEqual(calls.length, 2);
		assert.ok(calls.every((u) => u.endsWith("/reject")));
		assert.match(res.content, /2 de 2 oferta\(s\) negada\(s\)/);
		// negar único preserva formato original
		res = await WaifuCommands.negarOfertaCmd(bot, makeMessage(), ["n1"]);
		assert.match(res.content, /👎 \*Oferta Negada com Sucesso\.\*/);
		console.log("✅ negar em lote e único");

		// 6. all: resolve IDs via GET /market/offers
		WaifuCommands.api.get = async (url) => {
			assert.match(url, /\/market\/offers\?userId=/);
			return { data: { data: [{ id: "p1" }, { id: "p2" }, { id: "p1" }] } };
		};
		calls.length = 0;
		WaifuCommands.api.post = async (url) => {
			calls.push(url);
			return { data: { success: true } };
		};
		res = await WaifuCommands.aceitarOfertaCmd(bot, makeMessage(), ["all"]);
		assert.deepStrictEqual(calls, ["/market/offers/p1/accept", "/market/offers/p2/accept"]);
		assert.match(res.content, /2 de 2/);
		console.log("✅ all via GET pendentes (dedupe)");

		// 7. all sem pendentes
		WaifuCommands.api.get = async () => ({ data: { data: [] } });
		res = await WaifuCommands.negarOfertaCmd(bot, makeMessage(), ["all"]);
		assert.match(res.content, /nenhuma oferta pendente/);
		console.log("✅ all sem pendentes");

		// 8. Lote acima do teto
		res = await WaifuCommands.aceitarOfertaCmd(
			bot,
			makeMessage(),
			Array.from({ length: 51 }, (_, i) => `x${i}`)
		);
		assert.match(res.content, /máximo de 50/);
		console.log("✅ teto de lote");

		// 9. all com mais de 50 ofertas pendentes: limita às 50 primeiras e avisa
		WaifuCommands.api.get = async () => ({
			data: { data: Array.from({ length: 55 }, (_, i) => ({ id: `many-${i}` })) }
		});
		calls.length = 0;
		WaifuCommands.api.post = async (url) => {
			calls.push(url);
			return { data: { success: true } };
		};
		res = await WaifuCommands.negarOfertaCmd(bot, makeMessage(), ["all"]);
		assert.strictEqual(calls.length, 50, "all deve respeitar teto de 50 por execução");
		assert.match(res.content, /50 de 50 oferta\(s\) negada\(s\)/);
		assert.match(res.content, /Lote limitado a 50 de 55/);
		console.log("✅ all respeita teto de 50");

		console.log("\n✅ Todos os testes de ofertas em lote passaram!");
	} finally {
		WaifuCommands.api.post = originalPost;
		WaifuCommands.api.get = originalGet;
	}
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Teste falhou:", err);
	process.exit(1);
});
