process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const InviteSystem = require("../InviteSystem");
const { createMessage } = require("./FakeMessage");
const TelegramNotificationService = require("../services/TelegramNotificationService");

function mockGetInviteInfo(bot) {
	bot.client.getInviteInfo = async () => ({
		IsCommunity: false,
		ParticipantCount: 15,
		JID: "120363111111@g.us",
		Name: "Grupo Amigos",
		Participants: [{ JID: "5511999990001@s.whatsapp.net" }]
	});
}

async function testSemMotivoERepassado() {
	console.log("--- Teste 1: convite sem motivo é repassado ao grupoInvites ---");

	const bot = new FakeBot({ id: "test-bot", grupoInvites: "admin-invites@g.us" });
	const inviteSystem = new InviteSystem(bot);
	mockGetInviteInfo(bot);

	process.env.DISABLE_INVITE_AUTO_ACCEPT = "true";
	bot.resetCapture();

	const userJid = "5511999990001@s.whatsapp.net";
	const inviteCode = "TESTSEMMOTIVO1";
	const inviteLink = `https://chat.whatsapp.com/${inviteCode}`;

	await inviteSystem.handleInviteRequest(
		userJid,
		inviteCode,
		inviteLink,
		"Nenhum motivo fornecido",
		createMessage({
			content: "",
			author: userJid,
			group: null
		}),
		null,
		null
	);

	const adminMsg = bot.capturedMessages.find((m) => m.chatId === "admin-invites@g.us");
	assert.ok(adminMsg, "Convite sem motivo deve ser repassado ao grupoInvites");
	assert.ok(
		adminMsg.content.includes("sem motivo"),
		`Mensagem ao admin deve indicar "sem motivo": '${adminMsg.content}'`
	);
	assert.ok(
		adminMsg.content.includes(inviteCode),
		"Mensagem ao admin deve conter o código do convite"
	);

	const joinCommandMsg = bot.capturedMessages.find(
		(m) => m.chatId === "admin-invites@g.us" && m.content.startsWith("!sa-joinGrupo")
	);
	assert.ok(joinCommandMsg, "Deve gerar comando !sa-joinGrupo para decisão manual");

	const userMsg = bot.capturedMessages.find((m) => m.chatId === userJid);
	assert.ok(userMsg, "Usuário deve receber confirmação de que o convite foi recebido");
	assert.ok(
		!userMsg.content.includes("não foi processado"),
		"Usuário não deve mais receber a mensagem de descarte"
	);

	// Mesmo com auto-accept habilitado, convite sem motivo nunca é auto-aceito
	delete process.env.DISABLE_INVITE_AUTO_ACCEPT;
	bot.resetCapture();
	inviteSystem.evaluateAutoAcceptWithLLM = async () => ({
		shouldAutoAccept: true,
		reason: "deveria aceitar (stub)"
	});
	inviteSystem.evaluateAutoAcceptRecentlyBanned = async () => ({
		shouldAutoAccept: true,
		reason: "deveria aceitar (stub)"
	});

	await inviteSystem.handleInviteRequest(
		userJid,
		"TESTSEMMOTIVO2",
		"https://chat.whatsapp.com/TESTSEMMOTIVO2",
		"Nenhum motivo fornecido",
		createMessage({ content: "", author: userJid, group: null }),
		null,
		null
	);

	const adminMsg2 = bot.capturedMessages.find((m) => m.chatId === "admin-invites@g.us");
	assert.ok(adminMsg2, "Convite sem motivo (auto-accept ligado) deve ser repassado");
	assert.ok(
		!adminMsg2.content.includes("ACEITO AUTOMATICAMENTE"),
		"Convite sem motivo nunca deve ser auto-aceito, mesmo com LLM favorável"
	);
	assert.ok(
		adminMsg2.content.includes("Motivo não informado pelo usuário"),
		"Mensagem ao admin deve explicar que o auto-accept foi bloqueado por falta de motivo"
	);

	console.log('✓ Convite sem motivo é repassado ao grupoInvites marcado como "sem motivo"');
	console.log("✓ Convite sem motivo nunca é auto-aceito (mesmo com LLM favorável)");
}

async function testAlertaTelegramEmFalhaDeEnvio() {
	console.log("--- Teste 2: falha ao notificar grupoInvites gera alerta no Telegram ---");

	const bot = new FakeBot({ id: "test-bot", grupoInvites: "admin-invites@g.us" });
	const inviteSystem = new InviteSystem(bot);
	mockGetInviteInfo(bot);

	// Simula bot fora do grupoInvites: sendMessage para o grupo falha
	const originalSend = bot.sendMessage.bind(bot);
	bot.sendMessage = async (chatId, content, ...rest) => {
		if (chatId === "admin-invites@g.us") {
			const err = new Error("not-authorized: bot is not a member of the group");
			throw err;
		}
		return originalSend(chatId, content, ...rest);
	};

	// Intercepta o envio real ao Telegram
	const telegramCalls = [];
	const originalSendNotification = TelegramNotificationService.prototype.sendNotification;
	TelegramNotificationService.prototype.sendNotification = async function (chatId, text, opts) {
		telegramCalls.push({ chatId, text, opts });
		return { success: true, messageId: 1 };
	};

	process.env.DISABLE_INVITE_AUTO_ACCEPT = "true";
	process.env.GRUPO_INVITES_TELEGRAM = "-1002614748000";
	bot.resetCapture();

	const userJid = "5511999990002@s.whatsapp.net";
	const inviteCode = "TESTFALHANOTIF1";
	const inviteLink = `https://chat.whatsapp.com/${inviteCode}`;

	try {
		await inviteSystem.handleInviteRequest(
			userJid,
			inviteCode,
			inviteLink,
			"Gostaria de adicionar o bot para jogos e comandos no grupo",
			createMessage({
				content: "Gostaria de adicionar o bot para jogos e comandos no grupo",
				author: userJid,
				group: null,
				name: "Pessoa Teste"
			}),
			null,
			null
		);
	} finally {
		TelegramNotificationService.prototype.sendNotification = originalSendNotification;
		delete process.env.GRUPO_INVITES_TELEGRAM;
		delete process.env.DISABLE_INVITE_AUTO_ACCEPT;
	}

	assert.strictEqual(
		telegramCalls.length,
		1,
		`Deve enviar exatamente 1 alerta ao Telegram (recebeu ${telegramCalls.length})`
	);
	const alert = telegramCalls[0];
	assert.strictEqual(
		alert.chatId,
		"-1002614748000",
		"Alerta deve ir para o GRUPO_INVITES_TELEGRAM"
	);
	assert.ok(alert.text.includes("Falha ao notificar convite"), "Alerta deve identificar a falha");
	assert.ok(alert.text.includes(inviteCode), "Alerta deve conter o código do convite");
	assert.ok(alert.text.includes("not-authorized"), "Alerta deve conter o erro original");
	assert.ok(alert.text.includes("test-bot"), "Alerta deve identificar o bot");
	assert.strictEqual(alert.opts?.parse_mode, "HTML", "Alerta deve usar HTML");

	console.log("✓ Falha ao notificar grupoInvites gera alerta no grupo de convites do Telegram");
}

async function runTests() {
	console.log("--- Starting SEM_MOTIVO + TELEGRAM_ALERT tests ---");
	await testSemMotivoERepassado();
	await testAlertaTelegramEmFalhaDeEnvio();
	console.log("--- ALL SEM_MOTIVO + TELEGRAM_ALERT TESTS PASSED! ---");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("Test failed:", err);
	process.exit(1);
});
