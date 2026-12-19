process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const DiscordBot = require("../DiscordBot");

// Harness da causa 2 do bug #82: no Discord as reações (💍 e números dos rolls de
// waifu) nunca chegavam ao ReactionsHandler porque faltava o listener messageReactionAdd,
// o método _handleReactionAdd e o passthrough formatMessage (contrato do handler).
// Testamos o wiring sem conectar ao Discord, chamando os métodos da prototype com um stub.

async function runTests() {
	console.log("=== Teste de Wiring de Reações no Discord (bug #82 — causa 2) ===");

	// ─── TESTE 1: formatMessage existe e é passthrough ──────────────────────
	console.log("\n[Teste 1] Validando passthrough formatMessage (contrato do ReactionsHandler)...");
	assert.strictEqual(
		typeof DiscordBot.prototype.formatMessage,
		"function",
		"DiscordBot deve expor o método formatMessage que o ReactionsHandler chama"
	);
	const sentinel = { id: "MSG", group: "CH", content: "x", author: "BOTID" };
	const out = await DiscordBot.prototype.formatMessage.call({}, sentinel);
	assert.deepStrictEqual(
		out,
		sentinel,
		"formatMessage deve preservar os campos da mensagem formatada"
	);
	out.author = "OTHER";
	assert.strictEqual(
		sentinel.author,
		"BOTID",
		"mutações em formatMessage não devem corromper o objeto em cache"
	);
	console.log("✓ Teste 1 passou: formatMessage é passthrough.");

	// ─── TESTE 2: _handleReactionAdd monta o payload e despacha ─────────────
	console.log("\n[Teste 2] Validando _handleReactionAdd (payload + dispatch)...");
	assert.strictEqual(
		typeof DiscordBot.prototype._handleReactionAdd,
		"function",
		"DiscordBot deve expor o método _handleReactionAdd"
	);

	const dispatched = [];
	const stub = {
		discordClient: { user: { id: "BOTID" } },
		discordBotId: "BOTID",
		reactionHandler: {
			reactionCommands: { "💍": ["mu-casar"], "1️⃣": ["reactionWaifuHelper"] },
			processReaction: async (bot, payload) => {
				dispatched.push({ kind: "processReaction", payload });
				return true;
			}
		},
		recoverMsgFromCache: async (id) => (id === "MSG1" ? { id: "MSG1" } : null),
		formatMessageFromDiscord: async (m) => ({ id: m.id, formatted: true }),
		eventHandler: {
			onReaction: (bot, payload) => {
				dispatched.push({ kind: "onReaction", payload });
			}
		},
		isSystemGroup: () => false,
		logger: { error: () => {} }
	};

	const reaction = {
		emoji: { name: "💍" },
		message: {
			id: "MSG1",
			partial: false,
			channel: { id: "CH1" },
			author: { id: "USER1" }
		}
	};
	const user = { id: "USER1", bot: false, globalName: "JogadorTeste" };

	await DiscordBot.prototype._handleReactionAdd.call(stub, reaction, user);

	const pr = dispatched.find((d) => d.kind === "processReaction");
	assert.ok(pr, "processReaction deve ser chamado");
	assert.strictEqual(pr.payload.reaction, "💍", "payload.reaction deve ser o emoji");
	assert.strictEqual(pr.payload.senderId, "USER1", "payload.senderId deve ser quem reagiu");
	assert.strictEqual(
		pr.payload.userName,
		"JogadorTeste",
		"payload.userName deve ser o display name"
	);
	assert.strictEqual(
		pr.payload.msgId._serialized,
		"MSG1",
		"payload.msgId._serialized deve ser o id da mensagem"
	);
	assert.strictEqual(pr.payload.chatId, "CH1", "payload.chatId deve ser o canal");
	assert.strictEqual(
		pr.payload.targetAuthor,
		"USER1",
		"payload.targetAuthor deve ser o autor da mensagem"
	);
	assert.strictEqual(
		pr.payload.targetFromMe,
		false,
		"payload.targetFromMe deve ser false (autor != bot)"
	);
	assert.strictEqual(pr.payload.key.id, "MSG1", "payload.key.id deve ser o id da mensagem");
	assert.strictEqual(pr.payload.key.remoteJid, "CH1", "payload.key.remoteJid deve ser o canal");

	const or = dispatched.find((d) => d.kind === "onReaction");
	assert.ok(or, "eventHandler.onReaction deve ser chamado");
	assert.strictEqual(or.payload.reaction, "💍", "onReaction recebe o mesmo payload");
	console.log("✓ Teste 2 passou: payload de reação montado corretamente e despachado.");

	// ─── TESTE 3: ignora reação do próprio bot e de outros bots ─────────────
	console.log("\n[Teste 3] Validando que reações do bot/bots são ignoradas...");
	dispatched.length = 0;
	await DiscordBot.prototype._handleReactionAdd.call(stub, reaction, { id: "BOTID", bot: false });
	assert.strictEqual(dispatched.length, 0, "Reação do próprio bot deve ser ignorada");
	dispatched.length = 0;
	await DiscordBot.prototype._handleReactionAdd.call(stub, reaction, { id: "USER2", bot: true });
	assert.strictEqual(dispatched.length, 0, "Reação de outro bot deve ser ignorada");
	console.log("✓ Teste 3 passou: reações do bot e de bots ignoradas.");

	// ─── TESTE 4: emoji sem comando mapeado não despacha ────────────────────
	console.log("\n[Teste 4] Validando que emoji sem comando mapeado não despacha...");
	dispatched.length = 0;
	const reactionThumb = { emoji: { name: "👍" }, message: reaction.message };
	await DiscordBot.prototype._handleReactionAdd.call(stub, reactionThumb, user);
	assert.strictEqual(dispatched.length, 0, "Emoji sem comando mapeado não deve despachar");
	console.log("✓ Teste 4 passou: emoji não mapeado ignorado.");

	// ─── TESTE 5: mensagem fora do cache é formatada+cacheada antes ─────────
	console.log("\n[Teste 5] Validando que mensagem fora do cache é formatada antes do dispatch...");
	dispatched.length = 0;
	let formattedCalled = false;
	const stub2 = {
		...stub,
		recoverMsgFromCache: async () => null, // fora do cache (assíncrono como CacheManager.getMessageFromCache)
		formatMessageFromDiscord: async (m) => {
			formattedCalled = true;
			return { id: m.id };
		}
	};
	await DiscordBot.prototype._handleReactionAdd.call(stub2, reaction, user);
	assert.ok(
		formattedCalled,
		"formatMessageFromDiscord deve ser chamado quando a mensagem não está no cache"
	);
	assert.ok(
		dispatched.some((d) => d.kind === "processReaction"),
		"processReaction ainda deve ser chamado"
	);
	console.log("✓ Teste 5 passou: mensagem fora do cache é formatada antes do dispatch.");

	console.log("\n=======================================================");
	console.log("🎉 WIRING DE REAÇÕES NO DISCORD OK! 🎉");
	console.log("=======================================================\n");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Erro nos testes:", err);
		process.exit(1);
	});
