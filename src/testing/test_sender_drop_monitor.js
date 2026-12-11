const assert = require("assert");
const axios = require("axios");
const SenderDropMonitor = require("../services/SenderDropMonitor");

async function runTests() {
	console.log("=== Iniciando testes de SenderDropMonitor ===");

	const monitor = SenderDropMonitor.getInstance();
	monitor.reset();

	// Configurações controladas para teste rápido
	monitor.threshold = 3;
	monitor.windowMs = 5000;
	monitor.cooldownMs = 10000;
	// Detector esparso desligado nos testes 1-5 (comportamento clássico do monitor)
	monitor.sparseThreshold = 999;
	monitor.sparseWindowMs = 60000;

	// Mock do axios.post para interceptar chamadas ao Telegram
	const sentMessages = [];
	const originalPost = axios.post;
	axios.post = async (url, data, config) => {
		sentMessages.push({ url, data, config });
		return { data: { ok: true } };
	};

	try {
		// Mock de bot
		const fakeBot = {
			id: "rav-teste",
			nomeExibir: "Ravena Teste",
			eventHandler: {
				groups: {
					"120363000000000001@g.us": {
						name: "grupo_teste",
						titulo: "Grupo de Teste VIP"
					}
				}
			}
		};

		const makeEvent = (chatId, sender) => ({
			Info: {
				Chat: chatId,
				Sender: sender,
				ID: "MSG_" + Math.random().toString(36).substring(7)
			},
			IsUnavailable: true,
			UnavailableType: "sender_drop"
		});

		// 1. Drops abaixo do threshold não disparam alerta
		console.log("Teste 1: Drops abaixo do threshold...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000001@g.us", "5511999999999@s.whatsapp.net")
		);
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000001@g.us", "5511888888888@s.whatsapp.net")
		);
		assert.strictEqual(
			sentMessages.length,
			0,
			"Nenhum alerta deveria ter sido enviado com 2 drops (threshold=3)"
		);
		console.log("  ✓ OK");

		// 2. Drop atingindo o threshold dispara o alerta
		console.log("Teste 2: Atingindo threshold...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000001@g.us", "5511777777777@s.whatsapp.net")
		);
		// Pequeno delay para garantir que a Promise assíncrona resolveu
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			1,
			"Exatamente 1 alerta deveria ter sido enviado ao bater o threshold"
		);
		const alertPayload = sentMessages[0];
		assert.ok(
			alertPayload.data.text.includes("sender_drop em massa detectado"),
			"Texto deve conter título do alerta"
		);
		assert.ok(
			alertPayload.data.text.includes("Grupo de Teste VIP"),
			"Texto deve conter título do grupo"
		);
		assert.ok(
			alertPayload.data.text.includes("120363000000000001@g.us"),
			"Texto deve conter ID do grupo"
		);
		assert.ok(
			alertPayload.data.text.includes(
				"query-whatsgo.js rav-teste sendText 120363000000000001@g.us"
			),
			"Texto deve conter comando de recuperação"
		);
		console.log("  ✓ OK");

		// 3. Drops subsequentes dentro do cooldown NÃO disparam novo alerta
		console.log("Teste 3: Drops dentro do cooldown...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000001@g.us", "5511666666666@s.whatsapp.net")
		);
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000001@g.us", "5511555555555@s.whatsapp.net")
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			1,
			"Alertas subsequentes durante cooldown devem ser suprimidos"
		);
		console.log("  ✓ OK");

		// 4. Outro grupo recebe alerta independente
		console.log("Teste 4: Outro grupo deve ter contagem independente...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363999999999999@g.us", "5511111111111@s.whatsapp.net")
		);
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363999999999999@g.us", "5511222222222@s.whatsapp.net")
		);
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363999999999999@g.us", "5511333333333@s.whatsapp.net")
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			2,
			"Segundo grupo deve disparar seu próprio alerta ao atingir threshold"
		);
		console.log("  ✓ OK");

		// 5. Ignora mensagens privadas (chatId que não termina em @g.us)
		console.log("Teste 5: Ignora chats privados...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("5511999999999@s.whatsapp.net", "5511999999999@s.whatsapp.net")
		);
		assert.strictEqual(
			sentMessages.length,
			2,
			"Chats que não são grupos (@g.us) devem ser ignorados"
		);
		console.log("  ✓ OK");

		// 6. Detector esparso: drops abaixo do threshold de massa, mas acima do esparso, alertam
		console.log("Teste 6: Quedas esparsas persistentes disparam alerta...");
		monitor.sparseThreshold = 2;
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000002@g.us", "5511444444444@s.whatsapp.net")
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			2,
			"1 drop esparso não deve disparar alerta (sparseThreshold=2)"
		);
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000002@g.us", "5511333333333@s.whatsapp.net")
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			3,
			"2 drops esparsos devem disparar alerta persistente (sparseThreshold=2)"
		);
		const sparseAlert = sentMessages[2];
		assert.ok(
			sparseAlert.data.text.includes("sender_drop persistente detectado"),
			"Alerta esparso deve ter título de queda persistente"
		);
		assert.ok(
			sparseAlert.data.text.includes("query-whatsgo.js rav-teste sendText 120363000000000002@g.us"),
			"Alerta esparso deve conter comando de recuperação"
		);
		console.log("  ✓ OK");

		// 7. Detector esparso respeita o cooldown compartilhado
		console.log("Teste 7: Alerta esparso dentro do cooldown é suprimido...");
		await monitor.recordDrop(
			fakeBot,
			makeEvent("120363000000000002@g.us", "5511222222222@s.whatsapp.net")
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			3,
			"Segundo alerta esparso dentro do cooldown deve ser suprimido"
		);
		console.log("  ✓ OK");

		// 8. Dedupe por ID: replay da mesma mensagem não conta duas vezes
		console.log("Teste 8: Replay da mesma mensagem ID é deduplicado...");
		monitor.sparseThreshold = 2;
		const replayId = "MSG_REPLAY_SAME_ID";
		const replayEvent = makeEvent("120363000000000003@g.us", "5511999990001@s.whatsapp.net");
		replayEvent.Info.ID = replayId;
		await monitor.recordDrop(fakeBot, replayEvent);
		await monitor.recordDrop(fakeBot, replayEvent); // replay do history sync, mesmo ID
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			3,
			"Replay da mesma mensagem não deve somar na janela (1 drop único < sparseThreshold=2)"
		);
		const replayEvent2 = makeEvent("120363000000000003@g.us", "5511999990002@s.whatsapp.net");
		await monitor.recordDrop(fakeBot, replayEvent2); // ID diferente conta
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			4,
			"Segundo drop com ID diferente deve completar a janela e disparar alerta"
		);
		console.log("  ✓ OK");

		// 9. Timestamp antigo é replay do store, não queda viva
		console.log("Teste 9: Drop com timestamp antigo é ignorado...");
		monitor.maxAgeMs = 1000;
		const staleEvent = makeEvent("120363000000000004@g.us", "5511999990003@s.whatsapp.net");
		staleEvent.Info.Timestamp = new Date(Date.now() - 60000).toISOString();
		await monitor.recordDrop(fakeBot, staleEvent);
		await monitor.recordDrop(fakeBot, staleEvent);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			4,
			"Drops com timestamp mais velho que maxAgeMs não devem entrar na janela"
		);
		const freshEvent = makeEvent("120363000000000004@g.us", "5511999990004@s.whatsapp.net");
		freshEvent.Info.Timestamp = new Date().toISOString();
		await monitor.recordDrop(fakeBot, freshEvent);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(sentMessages.length, 4, "1 drop vivo ainda não dispara (sparseThreshold=2)");
		const freshEvent2 = makeEvent("120363000000000004@g.us", "5511999990005@s.whatsapp.net");
		freshEvent2.Info.Timestamp = new Date().toISOString();
		await monitor.recordDrop(fakeBot, freshEvent2);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			5,
			"Drops vivos dentro de maxAgeMs devem contar normalmente"
		);
		monitor.maxAgeMs = 86400 * 1000;
		console.log("  ✓ OK");

		// 10. Bot saiu do grupo (saída manual registrada) e não voltou: drops suprimidos
		console.log("Teste 10: Bot que saiu do grupo não alerta sobre replay...");
		monitor.threshold = 3;
		const botDb = {
			leave: null,
			botsInGroup: [],
			async getManualGroupLeave() {
				return this.leave;
			},
			async getGroup() {
				return { id: "120363000000000005@g.us", botsInGroup: this.botsInGroup };
			}
		};
		const fakeBotLeft = { id: "rav-teste", database: botDb };
		botDb.leave = { group_id: "120363000000000005@g.us", bot_id: "rav-teste", left_at: Date.now() };
		for (let i = 0; i < 3; i++) {
			await monitor.recordDrop(
				fakeBotLeft,
				makeEvent("120363000000000005@g.us", `55119999900${10 + i}@s.whatsapp.net`)
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			5,
			"Bot que saiu do grupo não deve alertar sobre drops de replay"
		);

		// 10b. Bot voltou ao grupo (botsInGroup reposto): drops voltam a contar
		botDb.botsInGroup = ["rav-teste"];
		for (let i = 0; i < 3; i++) {
			await monitor.recordDrop(
				fakeBotLeft,
				makeEvent("120363000000000005@g.us", `55119999900${20 + i}@s.whatsapp.net`)
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			6,
			"Bot readiccionado ao grupo deve voltar a alertar sobre drops"
		);

		// 10c. Saída manual registrada por OUTRO bot não suprime este bot
		// (grupo novo para não colidir com o cooldown do grupo anterior)
		botDb.leave = {
			group_id: "120363000000000006@g.us",
			bot_id: "rav-outro-bot",
			left_at: Date.now()
		};
		botDb.botsInGroup = [];
		for (let i = 0; i < 3; i++) {
			await monitor.recordDrop(
				fakeBotLeft,
				makeEvent("120363000000000006@g.us", `55119999900${30 + i}@s.whatsapp.net`)
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.strictEqual(
			sentMessages.length,
			7,
			"Saída manual de outro bot não deve suprimir os drops deste bot"
		);
		console.log("  ✓ OK");

		console.log("\n✅ Todos os testes de SenderDropMonitor passaram com sucesso!");
	} finally {
		// Restaura axios.post
		axios.post = originalPost;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes:", err);
		process.exit(1);
	});
