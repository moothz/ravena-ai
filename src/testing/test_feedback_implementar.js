// src/testing/test_feedback_implementar.js
// Botão "Implementar" do /admin (#/feedback) → Hermes (/code):
// - serviço: montarPayload (sem PII, trunca, carrega triagem/instruções),
//   implementar assina o webhook V2 e despacha, sem env lança
// - rota admin POST /api/admin/feedback/:id/implementar: 400/404/409/503/202
// - admin: montarPayloadImplementar (trim)

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
delete process.env.FEEDBACK_IMPLEMENTAR_HERMES_URL;
delete process.env.FEEDBACK_IMPLEMENTAR_HERMES_SECRET;

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const Database = require("../utils/Database");
const FeedbackStore = require("../services/FeedbackStore");
const FeedbackImplementService = require("../services/FeedbackImplementService");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-implementar-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

const store = FeedbackStore.getInstance();
const service = FeedbackImplementService.getInstance();

async function runTests() {
	console.log("=== INICIANDO TESTES: botão Implementar (Hermes /code) ===\n");

	const row = await store.create({
		tipo: "bug",
		user_key: "5511999990001",
		user_alt: "5511999990001@s.whatsapp.net",
		user_name: "joao",
		platform: "whatsapp",
		bot_id: "bot-teste",
		contexto: "grupo",
		grupo_jid: "120363000000000099@g.us",
		grupo_titulo: "Batata Frita",
		texto: "o !mu-roll some do menu quando o grupo passa de 500 membros"
	});
	assert.ok(row && row.id, "feedback criado");
	await store.updateAdmin(row.id, {
		triagem: "🔎 ENTENDIMENTO — menu truncado em 500 membros.",
		comentario: "priorizar o caminho do grupo"
	});
	const fresh = await store.getById(row.id);

	console.log("▶️ Teste 1: montarPayload carrega trabalho e NÃO vaza PII");
	const payload = FeedbackImplementService.montarPayload(
		fresh,
		"  só no ravena-ai; ignorar Discord  "
	);
	assert.strictEqual(payload.event_type, "feedback_implementar");
	assert.strictEqual(payload.feedback_id, row.id);
	assert.strictEqual(payload.tipo, "bug");
	assert.match(payload.texto, /mu-roll/);
	assert.match(payload.triagem, /ENTENDIMENTO/);
	assert.strictEqual(payload.comentario_equipe, "priorizar o caminho do grupo");
	assert.strictEqual(
		payload.instrucoes_extras,
		"só no ravena-ai; ignorar Discord",
		"instruções trimadas"
	);
	assert.strictEqual(payload.contexto.plataforma, "whatsapp");
	for (const chave of ["user_key", "user_alt", "user_name", "user_jid", "grupo_jid"]) {
		assert.ok(!(chave in payload), `payload sem ${chave}`);
		assert.ok(!(chave in payload.contexto), `contexto sem ${chave}`);
	}
	const semTriagem = FeedbackImplementService.montarPayload(
		{ id: 7, tipo: "sugestao", texto: "x" },
		""
	);
	assert.strictEqual(semTriagem.triagem, null, "sem triagem → null");
	assert.strictEqual(semTriagem.instrucoes_extras, "", "sem instruções → vazio");

	console.log("▶️ Teste 2: montarPayload trunca texto/triagem/instruções");
	const longo = FeedbackImplementService.montarPayload(
		{ id: 8, tipo: "bug", texto: "a".repeat(9000), triagem: "t".repeat(9000) },
		"i".repeat(9000)
	);
	assert.strictEqual(longo.texto.length, FeedbackImplementService.MAX_TEXTO_PROMPT);
	assert.strictEqual(longo.triagem.length, FeedbackImplementService.MAX_TRIAGEM_PROMPT);
	assert.strictEqual(longo.instrucoes_extras.length, FeedbackImplementService.MAX_INSTRUCOES);

	console.log("▶️ Teste 3: implementar sem env lança (configurado=false)");
	assert.strictEqual(service.configurado(), false);
	await assert.rejects(() => service.implementar(fresh, ""), /não configurado/);

	console.log("▶️ Teste 4: implementar assina o webhook V2 e despacha");
	process.env.FEEDBACK_IMPLEMENTAR_HERMES_URL =
		"http://host.docker.internal:8644/webhooks/feedback-implementar";
	process.env.FEEDBACK_IMPLEMENTAR_HERMES_SECRET = "impl-s3c3rt";
	assert.strictEqual(service.configurado(), true);
	const httpCalls = [];
	const res = await service.implementar(fresh, "ignorar Discord", {
		httpPost: async (url, body, headers) => {
			httpCalls.push({ url, body, headers });
			return { status: 202 };
		}
	});
	assert.deepStrictEqual(res, { dispatched: true });
	assert.strictEqual(httpCalls.length, 1, "um POST ao webhook");
	assert.strictEqual(httpCalls[0].url, process.env.FEEDBACK_IMPLEMENTAR_HERMES_URL);
	assert.strictEqual(JSON.parse(httpCalls[0].body).feedback_id, row.id);
	assert.strictEqual(
		httpCalls[0].headers["X-Feedback-Implementar-Secret"],
		"impl-s3c3rt",
		"segredo no header"
	);
	const ts = httpCalls[0].headers["X-Webhook-Timestamp"];
	const esperado = crypto
		.createHmac("sha256", "impl-s3c3rt")
		.update(`${ts}.${httpCalls[0].body}`)
		.digest("hex");
	assert.strictEqual(httpCalls[0].headers["X-Webhook-Signature-V2"], esperado, "assinatura V2");

	console.log("▶️ Teste 5: rota POST /implementar (400/404/409/503/202)");
	const express = require("express");
	const app = express();
	app.use(express.json());
	const apiFake = {
		app,
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {} }
	};
	const dispatched = [];
	require("../BotAPI/routes/feedbackRoutes").registerFeedbackRoutes(apiFake, {
		store,
		implementService: {
			configurado: () => true,
			implementar: async (r, instrucoes) => {
				dispatched.push({ id: r.id, instrucoes });
				return { dispatched: true };
			}
		}
	});
	const server = app.listen(0);
	await new Promise((r) => server.once("listening", r));
	const base = `http://127.0.0.1:${server.address().port}`;
	const postImpl = async (id, corpo) => {
		const res = await fetch(`${base}/api/admin/feedback/${id}/implementar`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(corpo)
		});
		return { status: res.status, body: await res.json() };
	};

	const listOn = await (await fetch(`${base}/api/admin/feedback`)).json();
	assert.strictEqual(
		listOn.implementarDisponivel,
		true,
		"GET /feedback sinaliza implementarDisponivel=true quando configurado"
	);

	assert.strictEqual((await postImpl("abc", {})).status, 400, "id inválido → 400");
	assert.strictEqual(
		(await postImpl(row.id, { instrucoes: 42 })).status,
		400,
		"instrucoes não-texto → 400"
	);
	assert.strictEqual(
		(await postImpl(row.id, { instrucoes: "x".repeat(4001) })).status,
		400,
		"instrucoes longa → 400"
	);
	assert.strictEqual((await postImpl(999999, {})).status, 404, "id desconhecido → 404");

	const ok = await postImpl(row.id, { instrucoes: "  só no grupo  " });
	assert.strictEqual(ok.status, 202, "aberto → 202");
	assert.strictEqual(ok.body.dispatched, true);
	assert.deepStrictEqual(
		dispatched,
		[{ id: row.id, instrucoes: "só no grupo" }],
		"trim + dispatch"
	);

	const semInstrucoes = await postImpl(row.id, {});
	assert.strictEqual(semInstrucoes.status, 202, "sem instruções → 202");
	assert.strictEqual(dispatched[1].instrucoes, "", "vazio ok");

	await store.updateAdmin(row.id, { status: "atendida" });
	assert.strictEqual((await postImpl(row.id, {})).status, 409, "atendida → 409");
	await store.updateAdmin(row.id, { status: "aberta" });

	// 503: serviço não configurado (segunda instância do harness com fake off)
	const app2 = express();
	app2.use(express.json());
	require("../BotAPI/routes/feedbackRoutes").registerFeedbackRoutes(apiFake2(), {
		store,
		implementService: {
			configurado: () => false,
			implementar: async () => {
				throw new Error("não deve ser chamado");
			}
		}
	});
	function apiFake2() {
		return {
			app: app2,
			authenticateBasic: (req, res, next) => next(),
			strictLimiter: (req, res, next) => next(),
			logger: { info: () => {}, warn: () => {}, error: () => {} }
		};
	}
	const server2 = app2.listen(0);
	await new Promise((r) => server2.once("listening", r));
	const listOff = await (
		await fetch(`http://127.0.0.1:${server2.address().port}/api/admin/feedback`)
	).json();
	assert.strictEqual(
		listOff.implementarDisponivel,
		false,
		"GET /feedback sinaliza implementarDisponivel=false quando não configurado"
	);

	const r503 = await fetch(
		`http://127.0.0.1:${server2.address().port}/api/admin/feedback/${row.id}/implementar`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({})
		}
	);
	assert.strictEqual(r503.status, 503, "sem env → 503");
	server2.close();
	server.close();

	console.log("▶️ Teste 6: admin — montarPayloadImplementar trim");
	const admin = await import("../../public/admin/areas/feedback.js");
	assert.strictEqual(typeof admin.montarPayloadImplementar, "function");
	assert.deepStrictEqual(admin.montarPayloadImplementar("  detalhe x  "), {
		instrucoes: "detalhe x"
	});
	assert.deepStrictEqual(admin.montarPayloadImplementar(undefined), { instrucoes: "" });

	console.log("\n=== TODOS OS TESTES DE IMPLEMENTAR PASSARAM ===");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("\n❌ FALHA:", err);
		process.exit(1);
	});
