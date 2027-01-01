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
	totalCharacters: 15,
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
	totalCharacters: 9,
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
	totalCharacters: 3,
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
	const earnedCalls = [];
	const haremCalls = [];
	let earnedEmpty = false;
	WaifuCommands.api.get = async (url, options) => {
		if (url.includes("/leaderboard/zinthos-earned")) {
			earnedCalls.push({ url, params: options?.params });
			if (earnedEmpty) {
				return { data: { success: true, data: { topEarned: [] } } };
			}
			return {
				data: {
					success: true,
					data: {
						topEarned: [
							{ ...PUBLIC_USER, totalEarned: 9876 },
							{ ...PRIVATE_USER, totalEarned: 4321 }
						]
					}
				}
			};
		}
		if (url.includes("/leaderboard/users")) {
			return {
				data: {
					success: true,
					data: { topRich: [PUBLIC_USER, PRIVATE_USER, NO_PUBLIC_ID_USER] }
				}
			};
		}
		if (url.includes("/leaderboard/harem")) {
			haremCalls.push({ url, params: options?.params });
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

		// Cenário A2 — maiores-harem: sort=count, linha só com quantidade (míticos incluídos)
		const mhRes = await WaifuCommands.verRanking(bot, rankMsg, ["maiores-harem"], null);
		const mhContent = Array.isArray(mhRes) ? mhRes[0].content : mhRes.content;
		assert.deepStrictEqual(haremCalls[1].params, { limit: 10, sort: "count" });
		assert.ok(mhContent.includes("*Maiores Haréns*"), "maiores-harem: cabeçalho");
		assert.ok(mhContent.includes("*15 personagens*"), "maiores-harem: totalCharacters, não pontos");
		assert.ok(!mhContent.includes("420 pts"), "maiores-harem: sem pontos na linha");
		console.log("✓ Cenário A2 (maiores-harem): sort=count, só quantidade");

		// Cenário A3 — harem-pontos: sort=points, linha só com pontos
		const hpRes = await WaifuCommands.verRanking(bot, rankMsg, ["harem-pontos"], null);
		const hpContent = Array.isArray(hpRes) ? hpRes[0].content : hpRes.content;
		assert.deepStrictEqual(haremCalls[2].params, { limit: 10, sort: "points" });
		assert.ok(hpContent.includes("*Haréns mais Valiosos*"), "harem-pontos: cabeçalho");
		assert.ok(hpContent.includes("*420 pts*"), "harem-pontos: pontos na linha");
		assert.ok(!hpContent.includes("15 personagens"), "harem-pontos: sem quantidade na linha");
		console.log("✓ Cenário A3 (harem-pontos): sort=points, só pontos");

		// Cenário A4 — casamentos continua como pontos (compatibilidade)
		const casCompat = await WaifuCommands.verRanking(bot, rankMsg, ["casamentos"], null);
		assert.deepStrictEqual(haremCalls[3].params, { limit: 10, sort: "points" });
		assert.ok(
			(Array.isArray(casCompat) ? casCompat[0].content : casCompat.content).includes(
				"*Haréns mais Valiosos*"
			)
		);
		console.log("✓ Cenário A4 (casamentos): compatível com sort=points");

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

		// Cenário D — acumulado semanal (zinthos-earned period=7d)
		const semRes = await WaifuCommands.verRanking(bot, rankMsg, ["zinthos", "semanal"], null);
		const semContent = Array.isArray(semRes) ? semRes[0].content : semRes.content;
		assert.deepStrictEqual(earnedCalls[0].params, { period: "7d", limit: 10 });
		assert.ok(semContent.includes("Zinthos Ganhos na Semana"), "semanal: cabeçalho da semana");
		assert.ok(
			semContent.includes("*9876* Zinthos ganhos"),
			"semanal: totalEarned acumulado, não saldo"
		);
		assert.ok(semContent.includes(`🔗 ${WEB}/user/pub-111`), "semanal: link do público presente");
		assert.ok(semContent.includes("*Jogador Privado* 🔒"), "semanal: privado marcado com 🔒");
		assert.ok(!semContent.includes(`${WEB}/user/pub-222`), "semanal: sem link para harém privado");
		console.log("✓ Cenário D (zinthos semanal): period=7d, acumulado + link/🔒");

		// Cenário E — Maiores Fortunas (zinthos-earned period=all)
		const forRes = await WaifuCommands.verRanking(bot, rankMsg, ["zinthos", "fortuna"], null);
		const forContent = Array.isArray(forRes) ? forRes[0].content : forRes.content;
		assert.deepStrictEqual(earnedCalls[1].params, { period: "all", limit: 10 });
		assert.ok(forContent.includes("Maiores Fortunas"), "fortuna: cabeçalho de Maiores Fortunas");
		assert.ok(forContent.includes("*4321* Zinthos ganhos"), "fortuna: totalEarned acumulado");
		console.log("✓ Cenário E (zinthos fortuna): period=all, acumulado");

		// Cenário E2 — subcomando direto com limite (!mu-rank semanal 25) e clamp em negativo
		await WaifuCommands.verRanking(bot, rankMsg, ["semanal", "25"], null);
		assert.deepStrictEqual(earnedCalls[2].params, { period: "7d", limit: 25 });
		await WaifuCommands.verRanking(bot, rankMsg, ["zinthos", "fortuna", "-5"], null);
		assert.deepStrictEqual(earnedCalls[3].params, { period: "all", limit: 10 });
		console.log("✓ Cenário E2 (atalho semanal <limit> + clamp de limite negativo)");

		// Cenário F — semanal vazio
		earnedEmpty = true;
		const emptyRes = await WaifuCommands.verRanking(bot, rankMsg, ["zinthos", "semanal"], null);
		assert.ok(
			emptyRes.content.includes("Nenhum ganho de Zinthos registrado ainda nesta semana."),
			"semanal vazio: mensagem"
		);
		console.log("✓ Cenário F (semanal vazio): mensagem de vazio");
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
