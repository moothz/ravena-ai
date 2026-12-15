// src/testing/test_feedback_triagem.js
// Testes da triagem em background de feedbacks (FeedbackTriageService + campo
// "triagem" no FeedbackStore + rota interna de write-back do Hermes + filtro
// padrão "Abertas" da área admin):
// - store: setTriagem grava sem tocar status, trunca em 12000 chars, updateAdmin aceita triagem
// - serviço: motor (default llm / hermes / off), prompt com colocação do usuário,
//   falha do LLM não derruba o fluxo, hermes assina o webhook e despacha,
//   fallback do hermes para o llm sem env
// - comando: !bug dispara a triagem SEM awaiting (resposta volta com o LLM ainda pendente)
// - rota interna: POST /internal/feedback/:id/triagem (segredo ok/errado, corpo vazio, id desconhecido)
// - rotas admin: notification-preview (monta texto+destino sem enviar) e notify (envio literal
//   com override editado; PUT notifyUser sem override reconstrói a mensagem)
// - admin: entrouNaArea (pura) decide o reset do filtro para "Abertas" na entrada

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.NOTIFICATIONS_TELEGRAM_BOT_TOKEN = "test-token";
process.env.HEALTH_CHECK_TELEGRAM_CHAT_ID = "-100222333444";

delete process.env.TELEGRAM_GRUPO_SUGESTOES;
delete process.env.FEEDBACK_TRIAGEM_HERMES_URL;
delete process.env.FEEDBACK_TRIAGEM_HERMES_SECRET;
process.env.FEEDBACK_TRIAGEM_MOTOR = "llm";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const Database = require("../utils/Database");
const FeedbackStore = require("../services/FeedbackStore");
const FeedbackTriageService = require("../services/FeedbackTriageService");
const { commands } = require("../functions/FeedbackCommands");

// Banco dedicado para os testes
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-triagem-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

// Stub do axios para o Telegram sem rede
const telegramCalls = [];
axios.post = async (url, data) => {
	telegramCalls.push({ url, data });
	return { data: { ok: true, result: { message_id: 9999 } } };
};

const store = FeedbackStore.getInstance();
const service = FeedbackTriageService.getInstance();

const groupTeste = {
	id: "120363000000000099@g.us",
	name: "batatafrita",
	titulo: "Batata Frita",
	prefix: "!",
	paused: false,
	customIgnoresPrefix: false,
	mutedCommands: [],
	mutedCategories: [],
	banirSpammers: false,
	filters: { links: true, nsfw: false, words: [] },
	interact: { enabled: true }
};

function msgGrupo(texto) {
	return {
		author: "5511999990001@s.whatsapp.net",
		authorName: "joao",
		content: texto,
		group: groupTeste.id,
		origin: { react: async () => {} }
	};
}

function getCommand(nome) {
	const cmd = commands.find((c) => c.name === nome);
	assert.ok(cmd, `Comando ${nome} deveria existir`);
	return cmd;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTests() {
	console.log("=== INICIANDO TESTES: triagem em background (FeedbackTriageService) ===\n");

	// ---------------------------------------------------------------- store

	console.log("▶️ Teste 1: setTriagem grava sem tocar status e trunca em 12000 chars");
	const row = await store.create({
		tipo: "bug",
		user_key: "5511999990001",
		user_alt: "5511999990001@s.whatsapp.net",
		user_name: "joao",
		platform: "whatsapp",
		bot_id: "bot-teste",
		contexto: "grupo",
		grupo_jid: groupTeste.id,
		grupo_titulo: "Batata Frita",
		texto: "pesquei 5 peixes mas só 2 apareceram na mochila depois do update"
	});
	assert.ok(row && row.id, "create devolve a linha");
	assert.strictEqual(row.status, "aberta", "Status inicial aberta");
	assert.strictEqual(row.triagem, null, "Triagem initially vazia");

	const textoLongo = "x".repeat(13000);
	const atualizada = await store.setTriagem(row.id, textoLongo);
	assert.ok(atualizada, "setTriagem devolve a linha");
	assert.ok(atualizada.triagem, "Triagem gravada");
	assert.ok(
		atualizada.triagem.length <= 12000,
		`Truncada em <=12000 (veio ${atualizada.triagem.length})`
	);
	assert.ok(atualizada.triagem.endsWith("…"), "Corte marcado com reticências");
	assert.strictEqual(atualizada.status, "aberta", "setTriagem NÃO altera status");
	assert.strictEqual(atualizada.resolvida_por, null, "setTriagem NÃO toca desfecho");

	console.log("▶️ Teste 2: updateAdmin aceita patch de triagem e preserva o resto");
	const editada = await store.updateAdmin(row.id, { triagem: "triagem manual da equipe" });
	assert.strictEqual(editada.triagem, "triagem manual da equipe", "Triagem editável pela equipe");
	const soStatus = await store.updateAdmin(row.id, { status: "atendida" });
	assert.strictEqual(soStatus.status, "atendida", "Status atualizável");
	assert.strictEqual(
		soStatus.triagem,
		"triagem manual da equipe",
		"Patch parcial não apaga triagem"
	);
	// restaura para aberta para os próximos testes
	await store.updateAdmin(row.id, { status: "aberta" });

	// ------------------------------------------------------------- serviço

	console.log("▶️ Teste 3: motor() — default llm, hermes/off explícitos, inválido cai no llm");
	assert.strictEqual(service.motor(), "llm", "Default llm");
	process.env.FEEDBACK_TRIAGEM_MOTOR = "hermes";
	assert.strictEqual(service.motor(), "hermes", "hermes respeitado");
	process.env.FEEDBACK_TRIAGEM_MOTOR = "off";
	assert.strictEqual(service.motor(), "off", "off respeitado");
	process.env.FEEDBACK_TRIAGEM_MOTOR = "banana";
	assert.strictEqual(service.motor(), "llm", "Inválido cai no default llm");
	process.env.FEEDBACK_TRIAGEM_MOTOR = "llm";

	console.log("▶️ Teste 4: _montarPrompt leva colocação do usuário, id, tipo e origem");
	const prompt = service._montarPrompt({
		id: 42,
		tipo: "sugestao",
		texto: "criem um comando de lista de tarefas no grupo",
		contexto: "grupo",
		grupo_titulo: "Batata Frita",
		platform: "whatsapp",
		bot_id: "bot-teste"
	});
	assert.match(prompt, /Feedback #42 \(sugestao\)/, "Identificação do feedback");
	assert.match(prompt, /grupo "Batata Frita"/, "Origem nomeada");
	assert.match(
		prompt,
		/criem um comando de lista de tarefas no grupo/,
		"Colocação do usuário incluída"
	);
	assert.match(prompt, /Mensagem do usuário:/, "Seção de mensagem");

	console.log("▶️ Teste 5: triagizar (llm) grava a triagem e monta prompt/system coerentes");
	const llmCalls = [];
	const llmFake = {
		getCompletion: async (options) => {
			llmCalls.push(options);
			return "📋 RESUMO — o usuário relatou...\n🏷️ CLASSIFICAÇÃO — sugestão, baixa\n🛠️ SOLUÇÃO PRÉ-ENCAMINHADA — criar comando de tarefas\n✅ PRÓXIMOS PASSOS — validar escopo";
		}
	};
	const triada = await service.triagizar(row, { llm: llmFake });
	assert.ok(triada, "triagizar devolve a linha atualizada");
	assert.match(triada.triagem, /RESUMO/, "Triagem gravada no campo");
	assert.strictEqual(llmCalls.length, 1, "Uma chamada ao LLM");
	assert.match(llmCalls[0].prompt, /Feedback #/, "Prompt identifica o feedback");
	assert.match(llmCalls[0].prompt, /pesquei 5 peixes/, "Prompt leva a colocação do usuário");
	assert.match(llmCalls[0].systemContext, /NÃO execute ações/, "System prompt proíbe ações");
	assert.match(llmCalls[0].systemContext, /RESUMO/, "System prompt pede as seções");
	assert.strictEqual(llmCalls[0].priority, 5, "Prioridade de background");
	assert.strictEqual(llmCalls[0].humanize, false, "Sem humanize (texto interno)");

	console.log("▶️ Teste 6: falha do LLM ('Erro: ...') não derruba o fluxo e deixa triagem vazia");
	await store.updateAdmin(row.id, { triagem: "marcador-teste-6" });
	const llmFalho = { getCompletion: async () => "Erro: Não foi possível gerar uma resposta." };
	const semTriagem = await service.triagizar(row, { llm: llmFalho });
	assert.strictEqual(semTriagem, null, "Falha vira null, sem throw");
	const depoisFalha = await store.getById(row.id);
	assert.strictEqual(
		depoisFalha.triagem,
		"marcador-teste-6",
		"Triagem anterior preservada na falha"
	);

	console.log("▶️ Teste 7: motor off não chama o LLM");
	let chamadoOff = false;
	const llmOff = {
		getCompletion: async () => {
			chamadoOff = true;
			return "x";
		}
	};
	const off = await service.triagizar(row, { llm: llmOff, motor: "off" });
	assert.strictEqual(off, null, "off resolve null");
	assert.strictEqual(chamadoOff, false, "LLM nem foi chamado");

	console.log("▶️ Teste 8: motor hermes despacha webhook assinado e NÃO grava direto");
	await store.updateAdmin(row.id, { triagem: "marcador-teste-8" });
	process.env.FEEDBACK_TRIAGEM_HERMES_URL =
		"http://host.docker.internal:8644/webhooks/feedback-triagem";
	process.env.FEEDBACK_TRIAGEM_HERMES_SECRET = "tr14gm-s3c3rt";
	const httpCalls = [];
	const httpPostFake = async (url, body, headers) => {
		httpCalls.push({ url, body, headers });
		return { status: 200 };
	};
	const despachada = await service.triagizar(row, { httpPost: httpPostFake, motor: "hermes" });
	assert.strictEqual(despachada, null, "Dispatch não devolve linha (write-back chega depois)");
	assert.strictEqual(httpCalls.length, 1, "Um POST ao webhook");
	assert.strictEqual(httpCalls[0].url, process.env.FEEDBACK_TRIAGEM_HERMES_URL, "URL do webhook");
	const body = JSON.parse(httpCalls[0].body);
	assert.strictEqual(body.event_type, "feedback_triagem", "Evento de triagem");
	assert.strictEqual(body.feedback_id, row.id, "Id do feedback no payload");
	assert.match(body.texto, /pesquei 5 peixes/, "Colocação do usuário no payload");
	assert.match(
		body.writeback.url,
		new RegExp(`/internal/feedback/${row.id}/triagem$`),
		"URL de write-back no payload"
	);
	assert.strictEqual(
		body.writeback.secret_header,
		"x-feedback-triage-secret",
		"Header do segredo no payload"
	);
	assert.strictEqual(
		httpCalls[0].headers["X-Feedback-Triage-Secret"],
		"tr14gm-s3c3rt",
		"Segredo no header"
	);
	const ts = httpCalls[0].headers["X-Webhook-Timestamp"];
	const crypto = require("crypto");
	const esperado = crypto
		.createHmac("sha256", "tr14gm-s3c3rt")
		.update(`${ts}.${httpCalls[0].body}`)
		.digest("hex");
	assert.strictEqual(
		httpCalls[0].headers["X-Webhook-Signature-V2"],
		esperado,
		"Assinatura V2 correta"
	);
	const aposDispatch = await store.getById(row.id);
	assert.strictEqual(aposDispatch.triagem, "marcador-teste-8", "Dispatch não grava triagem direta");

	console.log("▶️ Teste 9: hermes sem env cai para o motor LLM");
	delete process.env.FEEDBACK_TRIAGEM_HERMES_URL;
	delete process.env.FEEDBACK_TRIAGEM_HERMES_SECRET;
	const llmFallback = { getCompletion: async () => "📋 RESUMO — fallback llm" };
	const fallback = await service.triagizar(row, { llm: llmFallback, motor: "hermes" });
	assert.ok(fallback, "Fallback grava triagem");
	assert.match(fallback.triagem, /fallback llm/, "Triagem veio do llm");

	// ------------------------------------------------- comando (não bloqueia)

	console.log(
		"▶️ Teste 10: !bug dispara a triagem SEM awaiting — resposta volta com o LLM pendente"
	);
	// Stub do LLMService via require cache (o serviço faz require preguiçoso)
	const llmPath = require.resolve("../services/LLMService");
	let llmResolvido = false;
	require.cache[llmPath] = {
		id: llmPath,
		filename: llmPath,
		loaded: true,
		exports: {
			getInstance: () => ({
				getCompletion: async () => {
					await sleep(800);
					llmResolvido = true;
					return "📋 RESUMO — triagem lenta de teste";
				}
			})
		}
	};
	const bug = getCommand("bug");
	telegramCalls.length = 0;
	const t0 = Date.now();
	const resp = await bug.method(
		botFakeGlobal(),
		msgGrupo("!bug"),
		"o comando !g some do menu quando o grupo passa de 500 membros".split(" "),
		groupTeste
	);
	const elapsed = Date.now() - t0;
	assert.match(resp.content, /Bug reportado com sucesso/, "Confirmação ao usuário");
	assert.ok(
		elapsed < 500,
		`Comando respondeu em ${elapsed}ms (<500ms) com o LLM de 800ms ainda pendente`
	);
	assert.strictEqual(llmResolvido, false, "LLM ainda pendente quando o comando respondeu");
	await service.aguardar();
	assert.strictEqual(llmResolvido, true, "Triagem concluiu em background");
	const bugRow = await store.listAll({ status: "aberta", limit: 10 });
	const triadoBug = bugRow.items.find((i) => i.texto.includes("500 membros"));
	assert.ok(triadoBug, "Feedback do teste 10 encontrado");
	assert.match(triadoBug.triagem, /triagem lenta de teste/, "Triagem gravada em background");
	delete require.cache[llmPath];

	// ------------------------------------------------------- rota interna

	console.log(
		"▶️ Teste 11: rota interna POST /internal/feedback/:id/triagem (write-back do Hermes)"
	);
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
	process.env.FEEDBACK_TRIAGEM_HERMES_SECRET = "tr14gm-s3c3rt";
	const server = app.listen(0);
	await new Promise((r) => server.once("listening", r));
	const port = server.address().port;
	const base = `http://127.0.0.1:${port}`;

	const postTriagem = async (id, corpo, secret) => {
		const res = await fetch(`${base}/internal/feedback/${id}/triagem`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(secret ? { "x-feedback-triage-secret": secret } : {})
			},
			body: JSON.stringify(corpo)
		});
		return { status: res.status, body: await res.json() };
	};

	const ok = await postTriagem(
		row.id,
		{ triagem: "triagem vinda do agente Hermes" },
		"tr14gm-s3c3rt"
	);
	assert.strictEqual(ok.status, 200, "Write-back com segredo ok");
	assert.strictEqual(
		ok.body.item.triagem,
		"triagem vinda do agente Hermes",
		"Triagem gravada via rota"
	);
	const aposWriteback = await store.getById(row.id);
	assert.strictEqual(aposWriteback.triagem, "triagem vinda do agente Hermes", "Campo persistido");
	assert.strictEqual(aposWriteback.status, "aberta", "Write-back NÃO altera status");

	const semSegredo = await postTriagem(row.id, { triagem: "x" }, null);
	assert.strictEqual(semSegredo.status, 401, "Sem segredo → 401");
	const segredoErrado = await postTriagem(row.id, { triagem: "x" }, "errado");
	assert.strictEqual(segredoErrado.status, 401, "Segredo errado → 401");
	const vazio = await postTriagem(row.id, { triagem: "   " }, "tr14gm-s3c3rt");
	assert.strictEqual(vazio.status, 400, "Triagem vazia → 400");
	const desconhecido = await postTriagem(999999, { triagem: "x" }, "tr14gm-s3c3rt");
	assert.strictEqual(desconhecido.status, 404, "Id desconhecido → 404");

	// GET admin expõe triagem (formatRow)
	const lista = await fetch(`${base}/api/admin/feedback?status=aberta&limit=50`);
	const listaBody = await lista.json();
	const itemLista = listaBody.items.find((i) => i.id === row.id);
	assert.ok(itemLista, "Item visível na listagem admin");
	assert.strictEqual(
		itemLista.triagem,
		"triagem vinda do agente Hermes",
		"formatRow expõe triagem"
	);

	// ------------------------------------------------- preview/notify admin

	console.log(
		"▶️ Teste 13: rotas admin notification-preview + notify (modal editável do painel)"
	);
	const rowNtf = await store.create({
		tipo: "duvida",
		userKey: "5511888880002",
		userJid: "5511888880002@s.whatsapp.net",
		userName: "maria",
		platform: "whatsapp",
		grupoTitulo: "Batata Frita",
		texto: "quantos zinthos e moedas e tudo eu tenho?"
	});
	const previewAberta = await fetch(
		`${base}/api/admin/feedback/${rowNtf.id}/notification-preview`
	);
	const previewAbertaBody = await previewAberta.json();
	assert.strictEqual(previewAberta.status, 200, "Preview responde 200");
	assert.strictEqual(previewAbertaBody.notificavel, false, "Status aberta → não notificável");
	assert.match(previewAbertaBody.motivo, /aberta/i, "Motivo cita o status aberta");
	assert.strictEqual(previewAbertaBody.mensagem, null, "Sem mensagem quando não notificável");

	await store.updateAdmin(rowNtf.id, {
		status: "atendida",
		prUrl: "https://github.com/moothz/ravena-ai/pull/999",
		prTitulo: "feat: consolida saldos",
		comentario: "Veja !banco no grupo."
	});
	const preview = await fetch(
		`${base}/api/admin/feedback/${rowNtf.id}/notification-preview`
	);
	const previewBody = await preview.json();
	assert.strictEqual(previewBody.notificavel, true, "Atendida → notificável");
	assert.match(previewBody.mensagem, /Atendida! ✅/, "Mensagem de atendida montada");
	assert.match(previewBody.mensagem, /quantos zinthos e moedas/, "Cita a mensagem do usuário");
	assert.match(previewBody.mensagem, /pull\/999/, "Cita o PR");
	assert.match(previewBody.mensagem, /\*Dúvida #/, "Negrito WhatsApp (*...*) aplicado");
	assert.strictEqual(
		previewBody.destino.usuario.numero,
		"5511888880002",
		"Destino traz o número do usuário"
	);
	assert.match(previewBody.destino.canal, /privada/i, "Canal é mensagem privada");

	const notifyVazio = await fetch(`${base}/api/admin/feedback/${rowNtf.id}/notify`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mensagem: "  " })
	});
	assert.strictEqual(notifyVazio.status, 400, "Mensagem vazia → 400");
	const notifyDesconhecido = await fetch(`${base}/api/admin/feedback/999998/notify`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mensagem: "x" })
	});
	assert.strictEqual(notifyDesconhecido.status, 404, "Id desconhecido → 404");
	const notifyAberta = await fetch(`${base}/api/admin/feedback/${row.id}/notify`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mensagem: "x" })
	});
	assert.strictEqual(notifyAberta.status, 409, "Status aberta → 409");

	// Bot fake capturando o envio: override vai literal, sem rebuild.
	const TelegramNotificationService = require("../services/TelegramNotificationService");
	const tgService = TelegramNotificationService.getInstance();
	const enviados = [];
	tgService.bots = [
		{ isConnected: true, sendMessage: async (jid, text) => enviados.push({ jid, text }) }
	];
	const notifyOk = await fetch(`${base}/api/admin/feedback/${rowNtf.id}/notify`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mensagem: "Texto editado pela equipe ✅" })
	});
	const notifyOkBody = await notifyOk.json();
	assert.strictEqual(notifyOk.status, 200, "Notify com bot conectado → 200");
	assert.strictEqual(notifyOkBody.notified, true, "notified true");
	assert.strictEqual(enviados.length, 1, "Bot recebeu 1 mensagem");
	assert.strictEqual(
		enviados[0].jid,
		"5511888880002@s.whatsapp.net",
		"Enviou ao JID do usuário"
	);
	assert.strictEqual(enviados[0].text, "Texto editado pela equipe ✅", "Override enviado literal");
	assert.strictEqual(notifyOkBody.item.userNotified, true, "userNotified marcado");

	// PUT com notifyUser sem override → mensagem reconstruída (caminho legado).
	enviados.length = 0;
	const putNtf = await fetch(`${base}/api/admin/feedback/${rowNtf.id}`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ status: "recusada", notifyUser: true })
	});
	const putNtfBody = await putNtf.json();
	assert.strictEqual(putNtf.status, 200, "PUT notifyUser → 200");
	assert.strictEqual(putNtfBody.notified, true, "notified true no PUT");
	assert.strictEqual(enviados.length, 1, "Bot recebeu a mensagem do PUT");
	assert.match(enviados[0].text, /Recusada ❌/, "PUT sem override reconstrói a mensagem");
	delete tgService.bots;

	server.close();

	// ------------------------------------------------------------ admin UI

	console.log("▶️ Teste 12: admin — entrouNaArea decide o reset do filtro para Abertas");
	const admin = await import("../../public/admin/areas/feedback.js");
	assert.strictEqual(typeof admin.entrouNaArea, "function", "Função pura exportada");
	assert.strictEqual(admin.entrouNaArea(null, "#/feedback"), true, "Load inicial → entrada");
	assert.strictEqual(
		admin.entrouNaArea("#/hub", "#/feedback"),
		true,
		"Vinda de outra área → entrada"
	);
	assert.strictEqual(
		admin.entrouNaArea("#/instancias", "#/feedback/5"),
		true,
		"Deep link → entrada"
	);
	assert.strictEqual(
		admin.entrouNaArea("#/feedback", "#/feedback/5"),
		false,
		"Dentro da área → refresh"
	);
	assert.strictEqual(
		admin.entrouNaArea("#/feedback/5", "#/feedback"),
		false,
		"Volta do editor → refresh"
	);
	assert.strictEqual(
		admin.entrouNaArea("#/feedback", "#/hub"),
		false,
		"Saindo da área → não é entrada"
	);
	assert.strictEqual(
		admin.entrouNaArea("#/feedback", "#/feedback"),
		false,
		"Mesmo hash → não é entrada"
	);

	console.log("\n=== TODOS OS TESTES DE TRIAGEM PASSARAM ===");
}

function botFakeGlobal() {
	return { id: "bot-teste", nomeExibir: "ravena-teste" };
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("\n❌ FALHA:", err);
		process.exit(1);
	});
