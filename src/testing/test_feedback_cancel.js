// src/testing/test_feedback_cancel.js
// Cancelamento de feedback pelo dono (issue #235 / feedback da comunidade #70):
// - FeedbackStore.cancelByUser: dono cancela feedback aberto (status vira "cancelada",
//   resolvida_por "usuario", a linha permanece no banco); não-dono → forbidden;
//   feedback já resolvido → nao_aberta; id inexistente → not_found.
// - Rota POST /api/hub/feedback/:id/cancel: 401 sem sessão, 404 de feedback alheio,
//   409 de feedback já resolvido, 200 do dono com feedback cancelado; a mensagem no
//   grupo de sugestões é editada com "🚫 Cancelada pelo usuário" e os botões somem;
//   GET /api/hub/feedback reflete o status cancelada.
// - FeedbackCommands: statusLabel e buildResolutionUserText cobrem o status cancelada.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.NOTIFICATIONS_TELEGRAM_BOT_TOKEN = "test-token";
process.env.FEEDBACK_TRIAGEM_MOTOR = "off";

delete process.env.TELEGRAM_GRUPO_SUGESTOES;

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const axios = require("axios");
const Database = require("../utils/Database");
const { AccountService } = require("../services/AccountService");
const { registerAccountRoutes } = require("../BotAPI/routes/accountRoutes");
const { registerHubRoutes } = require("../BotAPI/routes/hubRoutes");

const WA1 = "5511999990001";
const WA2 = "5511999990002";

// Banco dedicado para os testes: aponta o diretório de sqlite para um tmp
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-feedback-cancel-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

// Stub do axios para capturar as chamadas ao Telegram sem rede
const telegramCalls = [];
const originalPost = axios.post;
axios.post = async (url, data) => {
	telegramCalls.push({ url, data });
	return { data: { ok: true, result: { message_id: 7777 } } };
};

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

	// ---------- Store ----------
	console.log("▶️ Teste 1: cancelByUser — dono cancela feedback aberto");
	const criada = await store.create({
		tipo: "sugestao",
		userKey: WA1,
		userJid: `${WA1}@s.whatsapp.net`,
		userName: "dono",
		platform: "whatsapp",
		texto: "sugestão enviada para ser cancelada pelo hub logo abaixo",
		telegramChatId: "-100777",
		telegramMessageId: 501
	});
	assert.ok(criada && criada.id, "feedback criado no store");
	await store.setTelegramMessage(criada.id, "-100777", 501, "<b>Sugestão</b> original no grupo");

	const r1 = await store.cancelByUser(criada.id, [WA1]);
	assert.strictEqual(r1.ok, true, "dono cancela o próprio feedback");
	assert.strictEqual(r1.row.status, "cancelada", "status vira cancelada");
	assert.strictEqual(r1.row.resolvida_por, "usuario", "resolvida_por registra o usuário");
	assert.ok(r1.row.resolvida_em > 0, "resolvida_em preenchido");
	const lida = await store.getById(criada.id);
	assert.ok(lida, "a linha permanece no banco (cancelamento suave, não apaga)");
	assert.strictEqual(lida.status, "cancelada");

	console.log("▶️ Teste 2: cancelByUser — regras de dono e de status");
	const alheia = await store.create({
		tipo: "bug",
		userKey: WA2,
		userJid: `${WA2}@s.whatsapp.net`,
		userName: "dono2",
		platform: "whatsapp",
		texto: "bug de outra pessoa que não pode ser cancelado por este usuário"
	});
	const rForbid = await store.cancelByUser(alheia.id, [WA1]);
	assert.strictEqual(rForbid.ok, false);
	assert.strictEqual(rForbid.reason, "forbidden", "não-dono não cancela");
	assert.strictEqual((await store.getById(alheia.id)).status, "aberta", "intocada");

	const rNotFound = await store.cancelByUser(999999, [WA1]);
	assert.strictEqual(rNotFound.ok, false);
	assert.strictEqual(rNotFound.reason, "not_found", "id inexistente");

	await store.resolve(alheia.id, "atendida", { resolvidaPor: "equipe" });
	const rResolvida = await store.cancelByUser(alheia.id, [WA2]);
	assert.strictEqual(rResolvida.ok, false);
	assert.strictEqual(rResolvida.reason, "nao_aberta", "já resolvida não cancela");
	assert.strictEqual(rResolvida.status, "atendida");

	// Chave com formatação diferente ainda casa (normalizeKey é só dígitos)
	const formatada = await store.create({
		tipo: "duvida",
		userKey: WA1,
		userJid: `${WA1}@s.whatsapp.net`,
		userName: "dono",
		platform: "whatsapp",
		texto: "dúvida que o dono cancela mandando a chave com formatação"
	});
	const rFmt = await store.cancelByUser(formatada.id, [`+${WA1}`]);
	assert.strictEqual(rFmt.ok, true, "chave formatada casa com a gravada");

	const contagem = await store.listAll({ status: "cancelada", limit: 50 });
	assert.ok(
		contagem.items.some((i) => i.id === criada.id),
		"listAll filtra por cancelada"
	);
	assert.ok(contagem.counts.cancelada >= 2, "counts.cancelada soma os cancelados");

	// ---------- Rota hub ----------
	console.log("▶️ Teste 3: POST /api/hub/feedback/:id/cancel — sessão, dono e status");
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
			(await post(`/api/hub/feedback/${criada.id}/cancel`, {})).status,
			401,
			"sem sessão"
		);

		const code = (await service.createCode("whatsapp", WA1)).code;
		const created = await post("/api/account/register", {
			username: "cancelador",
			password: "senha-do-hub",
			code
		});
		assert.strictEqual(created.status, 200, "registro da conta do dono");
		const cookie = created.headers.get("set-cookie").split(";")[0];

		// Id inválido
		assert.strictEqual(
			(await post("/api/hub/feedback/0/cancel", {}, { Cookie: cookie })).status,
			400,
			"id inválido"
		);
		// Feedback inexistente
		assert.strictEqual(
			(await post("/api/hub/feedback/999999/cancel", {}, { Cookie: cookie })).status,
			404,
			"id inexistente"
		);
		// Feedback de outra conta (a sessão é do WA1; a alheia é do WA2)
		assert.strictEqual(
			(await post(`/api/hub/feedback/${alheia.id}/cancel`, {}, { Cookie: cookie })).status,
			404,
			"feedback alheio não vaza existence"
		);

		// Cancela um feedback aberto do dono, com mensagem no grupo do Telegram
		const praCancelar = await store.create({
			tipo: "sugestao",
			userKey: WA1,
			userJid: `${WA1}@s.whatsapp.net`,
			userName: "dono",
			platform: "whatsapp",
			texto: "sugestão que o dono vai cancelar pela rota do hub agora",
			telegramChatId: "-100777",
			telegramMessageId: 502
		});
		await store.setTelegramMessage(praCancelar.id, "-100777", 502, "<b>Sugestão</b> no grupo");
		telegramCalls.length = 0;

		const ok = await post(`/api/hub/feedback/${praCancelar.id}/cancel`, {}, { Cookie: cookie });
		assert.strictEqual(ok.status, 200, "dono cancela pela rota");
		const body = await ok.json();
		assert.strictEqual(body.feedback.status, "cancelada");
		assert.strictEqual(body.feedback.id, praCancelar.id);
		assert.strictEqual(ok.headers.get("cache-control"), "no-store");

		// Mensagem no grupo editada com a marca e botões removidos
		const edit = telegramCalls.find((c) => c.url.includes("/editMessageText"));
		assert.ok(edit, "editMessageText chamado no grupo de sugestões");
		assert.match(edit.data.text, /🚫 <b>Cancelada pelo usuário<\/b>/, "marca de cancelamento");
		assert.deepStrictEqual(edit.data.reply_markup, { inline_keyboard: [] }, "botões somem");

		// Cancelar de novo → 409
		const second = await post(`/api/hub/feedback/${praCancelar.id}/cancel`, {}, { Cookie: cookie });
		assert.strictEqual(second.status, 409, "já cancelada não cancela de novo");
		assert.match((await second.json()).message, /já foi/i);

		// A listagem do hub reflete o status
		const listRes = await fetch(`${base}/api/hub/feedback`, { headers: { Cookie: cookie } });
		const listBody = await listRes.json();
		const shown = listBody.feedback.find((f) => f.id === praCancelar.id);
		assert.ok(shown, "feedback aparece na listagem do hub");
		assert.strictEqual(shown.status, "cancelada", "listagem mostra cancelada");
	} finally {
		server.close();
	}

	// ---------- Comandos ----------
	console.log("▶️ Teste 4: statusLabel e buildResolutionUserText cobrem cancelada");
	const { statusLabel, buildResolutionUserText } = require("../functions/FeedbackCommands");
	assert.strictEqual(statusLabel({ status: "cancelada" }), "🚫 Cancelada");
	assert.strictEqual(statusLabel({ status: "aberta" }), "🕐 Aguardando");
	assert.strictEqual(statusLabel({ status: "em_analise" }), "⏳ Em análise");
	const textoCancelada = buildResolutionUserText({ ...criada, status: "cancelada" });
	assert.match(textoCancelada, /<b>Sugestão #\d+ — Cancelada 🚫<\/b>/, "cabeçalho de cancelada");
	assert.match(textoCancelada, /cancelado por você/, "wording de cancelamento pelo usuário");

	fs.rmSync(tmpDir, { recursive: true, force: true });
	axios.post = originalPost;
	console.log("✅ Todos os testes de cancelamento de feedback passaram com sucesso!");
	process.exit(0);
}

runTests().catch((err) => {
	axios.post = originalPost;
	console.error("❌ Erro nos testes de cancelamento de feedback:", err);
	process.exit(1);
});
