process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_WEB_URL = "https://waifuletes.example.com/";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

const WEB = "https://waifuletes.example.com";

const PUBLIC_USER = {
	id: "5511999990001",
	name: "Jogador Publico",
	publicId: "pub-111",
	haremPrivate: false,
	kakera: 5000,
	collectionPoints: 420,
	totalMarriages: 10,
	totalKeys: 25,
	commonCount: 2,
	uncommonCount: 3,
	rareCount: 3,
	epicCount: 1,
	legendaryCount: 1,
	_count: { harem: 15, soulmates: 2 }
};

const PRIVATE_USER = {
	id: "5511999990002",
	name: "Jogador Privado",
	publicId: "pub-222",
	haremPrivate: true,
	kakera: 3200,
	collectionPoints: 300,
	totalMarriages: 8,
	totalKeys: 12,
	commonCount: 1,
	uncommonCount: 2,
	rareCount: 2,
	epicCount: 1,
	legendaryCount: 0,
	_count: { harem: 8, soulmates: 0 }
};

const NO_PUBLIC_ID_USER = {
	id: "5511999990003",
	name: "Jogador Sem PublicId",
	haremPrivate: false,
	kakera: 100,
	collectionPoints: 50,
	totalMarriages: 3,
	totalKeys: 4,
	commonCount: 1,
	uncommonCount: 1,
	rareCount: 0,
	epicCount: 0,
	legendaryCount: 0,
	_count: { harem: 3, soulmates: 0 }
};

async function runTests() {
	console.log("=== Testes: ranking com link do harém público (feedback #124) ===");

	// ── Helpers ──
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl(PUBLIC_USER),
		`${WEB}/user/pub-111`,
		"público com publicId gera URL"
	);
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl(PRIVATE_USER),
		null,
		"harém privado não gera URL"
	);
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl(NO_PUBLIC_ID_USER),
		null,
		"sem publicId não gera URL"
	);
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl({ ...PUBLIC_USER, publicId: "   " }),
		null,
		"publicId em branco não gera URL"
	);
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl(null),
		null,
		"entrada nula não gera URL"
	);
	assert.strictEqual(
		WaifuCommands.formatRankingPlayerName("Jogador Privado", PRIVATE_USER),
		"*Jogador Privado* 🔒",
		"privado mostra 🔒 ao lado do nome"
	);
	assert.strictEqual(
		WaifuCommands.formatRankingPlayerName("Jogador Publico", PUBLIC_USER),
		"*Jogador Publico*",
		"público não mostra 🔒"
	);
	assert.strictEqual(
		WaifuCommands.rankingHaremLinkLine(PUBLIC_USER),
		`   🔗 ${WEB}/user/pub-111\n`,
		"linha de link com ícone 🔗"
	);
	assert.strictEqual(
		WaifuCommands.rankingHaremLinkLine(PRIVATE_USER),
		"",
		"privado sem linha de link"
	);
	console.log("✓ Helpers de link/🔒");

	// Fallback sem WAIFULETES_WEB_URL: nome como antes, sem 🔗 nem 🔒 indevido
	const savedWebUrl = process.env.WAIFULETES_WEB_URL;
	delete process.env.WAIFULETES_WEB_URL;
	assert.strictEqual(
		WaifuCommands.getRankingPublicHaremUrl(PUBLIC_USER),
		null,
		"sem WAIFULETES_WEB_URL, sem URL (fallback silencioso)"
	);
	process.env.WAIFULETES_WEB_URL = savedWebUrl;
	console.log("✓ Fallback sem WAIFULETES_WEB_URL");

	// ── verRanking com mock da API ──
	const origGet = WaifuCommands.api.get;
	WaifuCommands.api.get = async (url) => {
		if (url.includes("/leaderboard/users")) {
			return {
				data: {
					success: true,
					data: { topRich: [PUBLIC_USER, PRIVATE_USER, NO_PUBLIC_ID_USER] }
				}
			};
		}
		if (url.includes("/leaderboard/harem")) {
			return {
				data: {
					success: true,
					data: { topHarem: [PUBLIC_USER, PRIVATE_USER, NO_PUBLIC_ID_USER] }
				}
			};
		}
		return origGet(url);
	};

	try {
		const bot = new FakeBot({ id: "teste", grupoLogs: "logs123@g.us" });
		const rankMsg = createMessage({
			content: "!mu-ranking",
			group: "group1@g.us",
			author: "5511999990001@s.whatsapp.net"
		});

		const assertLinkShape = (content, label) => {
			assert.ok(content.includes(`🔗 ${WEB}/user/pub-111`), `${label}: link do público presente`);
			assert.ok(content.includes("*Jogador Privado* 🔒"), `${label}: privado marcado com 🔒`);
			assert.ok(!content.includes(`${WEB}/user/pub-222`), `${label}: sem link para harém privado`);
			assert.ok(
				!content.includes("5511999990001") && !content.includes("5511999990002"),
				`${label}: id interno nunca aparece no texto`
			);
			assert.ok(content.includes("Jogador Sem PublicId"), `${label}: sem publicId listado`);
		};

		// Cenário A — casamentos
		const casRes = await WaifuCommands.verRanking(bot, rankMsg, ["casamentos"], null);
		assert.ok(Array.isArray(casRes) || casRes.content, "cenário A retorna ReturnMessage");
		assertLinkShape(Array.isArray(casRes) ? casRes[0].content : casRes.content, "cenário A");
		console.log("✓ Cenário A (casamentos): 🔗 público, 🔒 privado, sem publicId sem link");

		// Cenário B — zinthos
		const zinRes = await WaifuCommands.verRanking(bot, rankMsg, ["zinthos"], null);
		assertLinkShape(Array.isArray(zinRes) ? zinRes[0].content : zinRes.content, "cenário B");
		console.log("✓ Cenário B (zinthos): 🔗 público, 🔒 privado, sem publicId sem link");

		// Cenário C — consolidado
		const conRes = await WaifuCommands.verRanking(bot, rankMsg, [], null);
		assertLinkShape(conRes.content, "cenário C");
		assert.ok(
			conRes.content.includes("Toque no link ao lado de um nome"),
			"cenário C: dica de link no cabeçalho"
		);
		console.log("✓ Cenário C (consolidado): 🔗 público, 🔒 privado, dica de link");
	} finally {
		WaifuCommands.api.get = origGet;
	}

	console.log("\nTodos os testes de link do harém público no ranking passaram.");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
