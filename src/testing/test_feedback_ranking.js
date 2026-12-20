// src/testing/test_feedback_ranking.js
// Ranking read-only de colaboradores (feedback #92, issue #257):
// - store: só atendida + bug/sugestao contam; duvida/aberta/recusada fora
// - ordenação: total desc, desempate bugs desc, depois primeiro registro mais antigo
// - since recorta por janela (season) e limit respeitado
// - rota admin: GET /api/admin/feedback/ranking (registrada antes de /:id)

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("../utils/Database");
const FeedbackStore = require("../services/FeedbackStore");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-ranking-test-"));
Database.getInstance().mappers.databasePath = tmpDir;
const store = FeedbackStore.getInstance();

async function seed(userKey, tipo, status, userName = null, prUrl = null) {
	const row = await store.create({
		tipo,
		texto: `${tipo} de ${userKey}`,
		userKey,
		userName,
		platform: "whatsapp"
	});
	assert.ok(row, `seed ${tipo}/${userKey} criado`);
	if (status !== "aberta" || prUrl) {
		const updated = await store.updateAdmin(row.id, {
			...(status !== "aberta" ? { status } : {}),
			...(prUrl ? { prUrl } : {})
		});
		if (status !== "aberta") assert.strictEqual(updated.status, status);
	}
	return row;
}

async function main() {
	// A: 2 atendidos (1 bug, 1 sugestao) — empatado em total com B, vence no desempate de bugs
	//    (mesmo PR nos dois → prs distintos = 1)
	await seed(
		"5511000000001",
		"bug",
		"atendida",
		"Ana",
		"https://github.com/moothz/ravena-ai/pull/1"
	);
	await seed(
		"5511000000001",
		"sugestao",
		"atendida",
		null,
		"https://github.com/moothz/ravena-ai/pull/1"
	);
	// B: 2 atendidos (2 sugestoes), só um com PR
	await seed(
		"5511000000002",
		"sugestao",
		"atendida",
		"Beto",
		"https://github.com/moothz/ravena-ai/pull/2"
	);
	await seed("5511000000002", "sugestao", "atendida");
	// C: 1 atendida (sem PR) + ruido que nao conta (aberta, duvida atendida, recusada)
	await seed("5511000000003", "bug", "atendida", "Cida");
	await seed("5511000000003", "bug", "aberta");
	await seed("5511000000003", "duvida", "atendida");
	await seed("5511000000003", "bug", "recusada");

	const ranking = await store.getContributorsRanking();
	assert.strictEqual(ranking.length, 3, "só quem tem atendido bug/sugestao entra");
	assert.deepStrictEqual(
		ranking.map((r) => r.userKey),
		["5511000000001", "5511000000002", "5511000000003"],
		"total desc, desempate bugs desc"
	);
	assert.deepStrictEqual(
		{ total: ranking[0].total, bugs: ranking[0].bugs, sugestoes: ranking[0].sugestoes },
		{ total: 2, bugs: 1, sugestoes: 1 }
	);
	assert.strictEqual(ranking[0].userName, "Ana");
	assert.deepStrictEqual(
		ranking.map((r) => r.prs),
		[1, 1, 0],
		"prs = PRs distintos com pr_url; atendida sem PR conta no total, não em prs"
	);
	assert.ok(ranking[0].firstCreated <= ranking[0].lastCreated);

	const limitado = await store.getContributorsRanking({ limit: 1 });
	assert.strictEqual(limitado.length, 1);
	assert.strictEqual(limitado[0].userKey, "5511000000001");

	// since no futuro exclui tudo; since antigo mantém
	assert.deepStrictEqual(await store.getContributorsRanking({ since: Date.now() + 100000 }), []);
	assert.strictEqual((await store.getContributorsRanking({ since: 0 })).length, 3);

	// Rota admin
	const express = require("express");
	const app = express();
	app.use(express.json());
	const apiFake = {
		app,
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {} }
	};
	require("../BotAPI/routes/feedbackRoutes").registerFeedbackRoutes(apiFake);
	const server = app.listen(0);
	await new Promise((r) => server.once("listening", r));
	try {
		const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/feedback/ranking`);
		assert.strictEqual(res.status, 200, "rota ranking responde 200 (não cai no /:id)");
		const body = await res.json();
		assert.strictEqual(body.status, "ok");
		assert.strictEqual(body.ranking[0].userKey, "5511000000001");
	} finally {
		server.close();
	}

	console.log("✅ test_feedback_ranking: todos os testes passaram");
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
