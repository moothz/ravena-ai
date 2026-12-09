// src/testing/test_feedback_callbacks.js
// Testes do desfecho de feedback no Telegram: botões "Atendido"/"Recusado"
// (fb_atender/fb_rejeitar), modo manual do operador no grupo de sugestões
// ("#<id> atendida <link do PR>" / reply) e aviso ao usuário na plataforma de origem.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.NOTIFICATIONS_TELEGRAM_BOT_TOKEN = "test-token";
process.env.HEALTH_CHECK_TELEGRAM_CHAT_ID = "-100222333444";
process.env.TELEGRAM_GRUPO_SUGESTOES = "-1009988776655";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const Database = require("../utils/Database");
const TelegramNotificationService = require("../services/TelegramNotificationService");
const FeedbackStore = require("../services/FeedbackStore");

// Banco dedicado para os testes
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-feedback-cb-test-"));
const database = Database.getInstance();
database.mappers.databasePath = tmpDir;

// Stub do axios: captura chamadas ao Telegram e simula o GitHub
const tgCalls = [];
const ghCalls = [];
const originalPost = axios.post;
const originalGet = axios.get;
axios.post = async (url, data) => {
	tgCalls.push({ url, data });
	return { data: { ok: true, result: { message_id: 555 } } };
};
axios.get = async (url) => {
	ghCalls.push(url);
	return {
		data: {
			title: "feat: comando de lista de tarefas",
			body: "Implementa o !tarefas com cooldown e limites diários."
		}
	};
};

// Bot fake que captura as mensagens enviadas ao usuário
const sentToUser = [];
const botFake = {
	id: "bot-teste",
	nomeExibir: "ravena-teste",
	isConnected: true,
	sendMessage: async (chatId, content) => {
		sentToUser.push({ chatId, content });
		return { success: true };
	}
};

const store = FeedbackStore.getInstance(database);

function msgDeFeedback(texto) {
	return {
		chat: { id: -1009988776655 },
		message_id: 555,
		text: texto
	};
}

async function runTests() {
	console.log("=== INICIANDO TESTES: desfecho de feedback no Telegram ===\n");

	// Prepara um feedback aberto no banco
	const row = await store.create({
		tipo: "sugestao",
		userKey: "5511999990001@s.whatsapp.net",
		userJid: "5511999990001@s.whatsapp.net",
		userName: "joao",
		platform: "whatsapp",
		botId: "bot-teste",
		grupoJid: "120363000000000099@g.us",
		contexto: "grupo",
		texto: "criem um comando de lista de tarefas no grupo",
		telegramChatId: "-1009988776655",
		telegramMessageId: 555
	});
	assert.ok(row?.id, "Feedback criado no banco");
	const id = row.id;

	const service = new TelegramNotificationService({
		bots: [botFake],
		database,
		token: "test-token",
		chatId: "-100222333444"
	});

	// 1. Botão "Atendido" → status atendida, aviso ao usuário e edição da mensagem
	console.log("▶️ Teste 1: botão Atendido resolve e avisa o usuário");
	tgCalls.length = 0;
	sentToUser.length = 0;
	let ok = await service.handleCallbackQuery({
		id: "cq1",
		data: `fb_atender:${id}`,
		message: msgDeFeedback("💡 Sugestão #id de '5511999990001'".replace("#id", `#${id}`)),
		from: { username: "moothz" }
	});
	assert.strictEqual(ok, true, "Callback processado");
	let after = await store.getById(id);
	assert.strictEqual(after.status, "atendida", "Status atendida");
	assert.strictEqual(after.resolvida_por, "@moothz", "Quem resolveu registrado");
	assert.strictEqual(after.user_notified, 1, "Usuário marcado como avisado");
	assert.strictEqual(sentToUser.length, 1, "Usuário avisado uma vez");
	assert.match(sentToUser[0].chatId, /^5511999990001@s\.whatsapp\.net$/, "Aviso no JID do usuário");
	assert.match(
		sentToUser[0].content,
		/\*Sugestão #\d+ — Atendida! ✅\*/,
		"Texto em formato WhatsApp (negrito com *)"
	);
	assert.match(
		sentToUser[0].content,
		/link do PR aparece aqui/,
		"Sem PR ainda, avisa que o link virá"
	);
	const editCall = tgCalls.find((c) => c.url.includes("editMessageText"));
	assert.ok(editCall, "Mensagem do grupo editada");
	assert.match(editCall.data.text, /Atendida<\/b> por @moothz/, "Marcação de atendida na mensagem");
	assert.deepStrictEqual(
		editCall.data.reply_markup.inline_keyboard,
		[],
		"Botões removidos após resolver"
	);

	// 2. Botão em feedback já resolvido → alerta, sem nova notificação
	console.log("▶️ Teste 2: botão em feedback já resolvido não repete");
	tgCalls.length = 0;
	sentToUser.length = 0;
	ok = await service.handleCallbackQuery({
		id: "cq2",
		data: `fb_rejeitar:${id}`,
		message: msgDeFeedback("x"),
		from: { username: "moothz" }
	});
	assert.strictEqual(ok, false, "Callback recusado");
	const alertCall = tgCalls.find((c) => c.url.includes("answerCallbackQuery"));
	assert.ok(alertCall && alertCall.data.show_alert, "Alerta para o operador");
	assert.strictEqual(sentToUser.length, 0, "Usuário não é avisado de novo");

	// 3. Modo manual: "#id atendida <link do PR>" no grupo
	console.log("▶️ Teste 3: modo manual com link do PR no grupo de sugestões");
	const row2 = await store.create({
		tipo: "bug",
		userKey: "5511999991111@s.whatsapp.net",
		userJid: "5511999991111@s.whatsapp.net",
		userName: "maria",
		platform: "whatsapp",
		botId: "bot-teste",
		contexto: "pv",
		texto: "o comando !pesca travou quando citava uma figurinha animada",
		telegramChatId: "-1009988776655",
		telegramMessageId: 556
	});
	tgCalls.length = 0;
	sentToUser.length = 0;
	ghCalls.length = 0;
	ok = await service.handleSugestoesGroupMessage({
		chat: { id: -1009988776655 },
		message_id: 600,
		text: `#${row2.id} atendida https://github.com/moothz/ravena-ai/pull/77`,
		from: { username: "moothz" }
	});
	assert.strictEqual(ok, true, "Mensagem manual processada");
	assert.ok(
		ghCalls.some((u) => u.includes("api.github.com/repos/moothz/ravena-ai/pulls/77")),
		"Consultou o GitHub"
	);
	after = await store.getById(row2.id);
	assert.strictEqual(after.status, "atendida", "Status atendida via manual");
	assert.strictEqual(
		after.pr_url,
		"https://github.com/moothz/ravena-ai/pull/77",
		"Link do PR gravado"
	);
	assert.strictEqual(after.pr_titulo, "feat: comando de lista de tarefas", "Título do PR gravado");
	assert.match(after.pr_descricao, /Implementa o !tarefas/, "Descrição do PR gravada");
	assert.strictEqual(sentToUser.length, 1, "Usuário avisado");
	assert.match(
		sentToUser[0].content,
		/github\.com\/moothz\/ravena-ai\/pull\/77/,
		"Aviso leva o link do PR"
	);
	assert.match(
		sentToUser[0].content,
		/feat: comando de lista de tarefas/,
		"Aviso leva o título do PR"
	);
	assert.strictEqual(after.user_notified, 1, "Marcado como avisado");

	// 4. Mensagem em outro chat (fora do grupo de sugestões) é ignorada
	console.log("▶️ Teste 4: mensagem fora do grupo de sugestões é ignorada");
	ok = await service.handleSugestoesGroupMessage({
		chat: { id: -100222333444 },
		message_id: 601,
		text: `#${row2.id} recusada`,
		from: { username: "moothz" }
	});
	assert.strictEqual(ok, false, "Ignorada");

	// 5. Reply em mensagem de feedback marca o desfecho nela
	console.log("▶️ Teste 5: reply marca desfecho na mensagem original");
	const row3 = await store.create({
		tipo: "sugestao",
		userKey: "5511999993333@s.whatsapp.net",
		userJid: "5511999993333@s.whatsapp.net",
		platform: "whatsapp",
		botId: "bot-teste",
		texto: "sugestão de melhoria qualquer aqui ok",
		telegramChatId: "-1009988776655",
		telegramMessageId: 557
	});
	tgCalls.length = 0;
	sentToUser.length = 0;
	ok = await service.handleSugestoesGroupMessage({
		chat: { id: -1009988776655 },
		message_id: 602,
		text: "recusada",
		reply_to_message: { message_id: 557, text: "💡 Sugestão de alguém" },
		from: { first_name: "Guilherme" }
	});
	assert.strictEqual(ok, true, "Reply processado");
	after = await store.getById(row3.id);
	assert.strictEqual(after.status, "recusada", "Status recusada via reply");
	assert.strictEqual(after.resolvida_por, "Guilherme", "Operador sem username usa first_name");
	const editReply = tgCalls.find((c) => c.url.includes("editMessageText"));
	assert.ok(editReply, "Mensagem original editada");
	assert.match(editReply.data.text, /Recusada<\/b> por Guilherme/, "Marcação de recusada");
	assert.match(editReply.data.text, /^💡 Sugestão de alguém/, "Mantém o texto original");

	// 6. Mensagem do próprio bot no grupo é ignorada
	console.log("▶️ Teste 6: mensagem de bot no grupo é ignorada");
	ok = await service.handleSugestoesGroupMessage({
		chat: { id: -1009988776655 },
		message_id: 603,
		text: `#${row3.id} atendida`,
		from: { username: "ravena_bot", is_bot: true }
	});
	assert.strictEqual(ok, false, "Bot ignorado");

	fs.rmSync(tmpDir, { recursive: true, force: true });
	axios.post = originalPost;
	axios.get = originalGet;
	console.log("✅ Todos os testes de desfecho de feedback passaram com sucesso!");
	process.exit(0);
}

runTests().catch((err) => {
	axios.post = originalPost;
	axios.get = originalGet;
	console.error("❌ Erro nos testes de desfecho de feedback:", err);
	process.exit(1);
});
