// src/testing/test_hub_feedback_create.js
// Criação de feedback pelo Hub (issue #260 / feedback #89):
// - POST /api/hub/feedback: 401 sem sessão, 400 tipo inválido e texto curto
//   (bug 30 / sugestao+duvida 15), 201 grava aberta com contexto/botId "hub"
//   e userKey da identidade principal (WhatsApp), aparecendo em GET /api/hub/feedback.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.FEEDBACK_TRIAGEM_MOTOR = "off";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const Database = require("../utils/Database");
const { AccountService } = require("../services/AccountService");
const { registerAccountRoutes } = require("../BotAPI/routes/accountRoutes");
const { registerHubRoutes } = require("../BotAPI/routes/hubRoutes");

const WA1 = "5511999990001";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-hub-feedback-create-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

function memoryDatabase() {
	const BetterSqlite = require("better-sqlite3");
	const memory = new BetterSqlite(":memory:");
	return {
		getSQLiteDb: (name, schema) => memory.exec(schema),
		dbRun: async (name, sql, params = []) => memory.prepare(sql).run(...params),
		dbGet: async (name, sql, params = []) => memory.prepare(sql).get(...params),
		dbAll: async (name, sql, params = []) => memory.prepare(sql).all(...params)
	};
}

async function runTests() {
	const FeedbackStore = require("../services/FeedbackStore");
	const store = FeedbackStore.getInstance();

	const db = memoryDatabase();
	const links = new Map();
	const linkService = {
		linkDirect: async (p, id, wa) => links.set(`${p}:${id}`, wa),
		unlink: async (p, id) => links.delete(`${p}:${id}`),
		getLinkedWhatsApp: (p, id) => links.get(`${p}:${id}`) || null,
		getAllLinksForWhatsApp: () => ({ telegram: null, discord: null })
	};
	const service = new AccountService({ database: db, linkService });
	const overview = { overview: async () => ({ bank: { runas: 0 }, unavailable: [] }) };
	const openers = {
		banco: async () => "/x",
		waifuletes: async () => "/y",
		jardim: async () => null
	};
	const groups = { list: async () => [], open: async () => ({ error: "x" }) };

	const app = express();
	app.set("trust proxy", true);
	app.use(express.json());
	const pass = (req, res, next) => next();
	const api = {
		app,
		strictLimiter: pass,
		generalLimiter: pass,
		logger: { error: () => {}, info: () => {}, warn: () => {} }
	};
	registerAccountRoutes(api, { service });
	registerHubRoutes(api, { service, overview, openers, groups });
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = (p, body, headers = {}) =>
		fetch(`${base}${p}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body)
		});

	try {
		assert.strictEqual(
			(await post("/api/hub/feedback", { tipo: "sugestao", texto: "sugestão sem sessão aqui" }))
				.status,
			401,
			"sem sessão"
		);

		const code = (await service.createCode("whatsapp", WA1)).code;
		const created = await post("/api/account/register", {
			username: "criador_hub",
			password: "senha-do-hub",
			code
		});
		assert.strictEqual(created.status, 200, "registro da conta");
		const cookie = created.headers.get("set-cookie").split(";")[0];

		assert.strictEqual(
			(
				await post(
					"/api/hub/feedback",
					{ tipo: "elogio", texto: "texto longo o bastante" },
					{ Cookie: cookie }
				)
			).status,
			400,
			"tipo inválido"
		);
		assert.strictEqual(
			(await post("/api/hub/feedback", { tipo: "bug", texto: "curto demais" }, { Cookie: cookie }))
				.status,
			400,
			"bug exige 30 caracteres"
		);
		assert.strictEqual(
			(await post("/api/hub/feedback", { tipo: "sugestao", texto: "curto" }, { Cookie: cookie }))
				.status,
			400,
			"sugestão exige 15 caracteres"
		);

		const ok = await post(
			"/api/hub/feedback",
			{ tipo: "sugestao", texto: "sugestão criada pelo Hub, com texto suficiente" },
			{ Cookie: cookie }
		);
		assert.strictEqual(ok.status, 201, "criação responde 201");
		const body = await ok.json();
		assert.strictEqual(body.feedback.status, "aberta");
		assert.strictEqual(body.feedback.tipo, "sugestao");
		assert.ok(body.feedback.id > 0, "id devolvido");

		const row = await store.getById(body.feedback.id);
		assert.ok(row, "linha gravada no feedback.db");
		assert.strictEqual(row.contexto, "hub");
		assert.strictEqual(row.bot_id, "hub");
		assert.strictEqual(
			require("../services/FeedbackStore").normalizeKey(row.user_key),
			WA1,
			"userKey = identidade principal"
		);
		assert.strictEqual(row.platform, "whatsapp");

		const listRes = await fetch(`${base}/api/hub/feedback`, { headers: { Cookie: cookie } });
		const listBody = await listRes.json();
		assert.ok(
			listBody.feedback.some((f) => f.id === body.feedback.id),
			"feedback aparece em GET /api/hub/feedback"
		);

		// Bug com exatamente 30 caracteres passa.
		const bug30 = await post(
			"/api/hub/feedback",
			{ tipo: "bug", texto: "x".repeat(30) },
			{ Cookie: cookie }
		);
		assert.strictEqual(bug30.status, 201, "bug com 30 caracteres passa");
	} finally {
		server.close();
	}

	fs.rmSync(tmpDir, { recursive: true, force: true });
	console.log("✅ test_hub_feedback_create: todos os testes passaram");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
