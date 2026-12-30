// Triggers de reação comuns (#334):
// - 💍 em mensagem que não é roll: casarWaifu retorna false (sem mensagem de erro
//   e sem casar o claim pendente de outra rolagem).
// - TTS: só 🗣️ dispara; 🦇, 👩, 👨 e 🎙️ não têm trigger.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const ReactionsHandler = require("../ReactionsHandler");
const WaifuCommands = require("../functions/WaifuCommands");
const SpeechCommands = require("../functions/SpeechCommands");

const GROUP = "120363000000000099@g.us";

async function runTests() {
	console.log("=== Testes de triggers de reação comuns (#334) ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });

	// Claim pendente válido no grupo: sem a guarda, a reação em mensagem comum
	// cairia na seção 4 e tentaria casar este personagem (erro da API / casamento errado).
	WaifuCommands.pendingClaims.set(GROUP, {
		characterId: "pending-char",
		expiresAt: Date.now() + 60000
	});

	const origApiPost = WaifuCommands.api.post;
	WaifuCommands.api.post = async () => ({
		data: {
			success: true,
			data: {
				character: { id: "emilia-re-zero", name: "Emilia", series: "Re:Zero" },
				keys: 1,
				isNew: true
			}
		}
	});

	try {
		// Reação 💍 em mensagem comum (fallback: sem texto) — args vazios
		const msgFallback = createMessage({
			content: "",
			group: GROUP,
			author: "5511999999999@s.whatsapp.net"
		});
		msgFallback.originReaction = { reaction: "💍", msgId: { _serialized: "MSG_COMUM_1" } };
		msgFallback.id = "MSG_COMUM_1";
		const resFallback = await WaifuCommands.casarWaifu(bot, msgFallback, []);
		assert.strictEqual(
			resFallback,
			false,
			"💍 em fallback sem texto deve retornar false (silencioso)"
		);

		// Reação 💍 em mensagem de texto comum — args = palavras do texto alvo
		const msgTexto = createMessage({
			content: "oi pessoal, bom dia!",
			group: GROUP,
			author: "5511999999999@s.whatsapp.net"
		});
		msgTexto.originReaction = { reaction: "💍", msgId: { _serialized: "MSG_COMUM_2" } };
		msgTexto.id = "MSG_COMUM_2";
		const resTexto = await WaifuCommands.casarWaifu(bot, msgTexto, [
			"oi",
			"pessoal,",
			"bom",
			"dia!"
		]);
		assert.strictEqual(resTexto, false, "💍 em mensagem comum deve retornar false (sem erro)");

		// Reação 💍 em roll registrada continua resolvendo o personagem (não quebra o caminho válido)
		const msgRoll = createMessage({
			content: "🎲 *Emilia* — _Re:Zero_\n💍 *LIVRE!* Digite `!mu-casar` em até 120s para casar!",
			group: GROUP,
			author: "5511999999999@s.whatsapp.net"
		});
		msgRoll.originReaction = { reaction: "💍", msgId: { _serialized: "MSG_ROLL_EMILIA" } };
		msgRoll.id = "MSG_ROLL_EMILIA";
		WaifuCommands.recordRollMessage("MSG_ROLL_EMILIA", "emilia-re-zero", GROUP);
		const resRoll = await WaifuCommands.casarWaifu(bot, msgRoll, []);
		assert.notStrictEqual(
			resRoll,
			false,
			"💍 em roll deve prosseguir (não retorna false silencioso)"
		);

		// Fluxo completo via ReactionsHandler: 💍 em mensagem comum NÃO chama executeFixedCommand
		// (evita reagir `before: 💍` na mensagem comum e evita queimar cooldown de !mu-casar).
		const handler = new ReactionsHandler();
		await handler.loadCommands();
		const commandMap = new Map(WaifuCommands.commands.map((c) => [c.name, c]));
		const executed = [];
		const reactionsSent = [];
		const msgStore = new Map([
			[
				"MSG_COMUM_101",
				{
					id: "MSG_COMUM_101",
					type: "text",
					content: "bom dia grupo!",
					group: GROUP,
					author: "5511999990001@s.whatsapp.net",
					origin: { react: (e) => reactionsSent.push(e) }
				}
			],
			[
				"MSG_ROLL_102",
				{
					id: "MSG_ROLL_102",
					type: "text",
					content: "🎲 *Emilia* — _Re:Zero_\n💍 *LIVRE!* Digite `!mu-casar`",
					group: GROUP,
					author: "5511999990001@s.whatsapp.net",
					origin: { react: (e) => reactionsSent.push(e) }
				}
			]
		]);
		WaifuCommands.recordRollMessage("MSG_ROLL_102", "emilia-re-zero", GROUP);

		const reactionBot = {
			id: "teste-rh",
			client: { getMessageById: async (id) => msgStore.get(id) || null },
			formatMessage: async (m) => ({ ...m }),
			eventHandler: {
				getOrCreateGroup: async (id) => ({ group: { id, paused: false } }),
				commandHandler: {
					fixedCommands: { getCommand: (name) => commandMap.get(name) || null },
					executeFixedCommand: async (_b, _m, cmd) => {
						executed.push(cmd.name);
						return { ok: true };
					}
				}
			}
		};

		const handledCommon = await handler.processReaction(reactionBot, {
			reaction: "💍",
			msgId: "MSG_COMUM_101",
			senderId: "5511999990002@s.whatsapp.net",
			chatId: GROUP
		});
		assert.strictEqual(handledCommon, false, "ReactionsHandler deve ignorar 💍 em texto comum");
		assert.strictEqual(
			executed.length,
			0,
			"💍 em texto comum não deve acionar executeFixedCommand (nem cooldown/before)"
		);
		assert.strictEqual(reactionsSent.length, 0, "💍 em texto comum não deve reagir na mensagem");

		const handledFallback = await handler.processReaction(reactionBot, {
			reaction: "💍",
			msgId: "MSG_NAO_CACHEADA",
			senderId: "5511999990002@s.whatsapp.net",
			chatId: GROUP
		});
		assert.strictEqual(
			handledFallback,
			false,
			"ReactionsHandler deve ignorar 💍 em fallback comum"
		);
		assert.strictEqual(executed.length, 0, "💍 em fallback comum não deve acionar comando");

		const handledValidRoll = await handler.processReaction(reactionBot, {
			reaction: "💍",
			msgId: "MSG_ROLL_102",
			senderId: "5511999990002@s.whatsapp.net",
			chatId: GROUP
		});
		assert.strictEqual(handledValidRoll, true, "ReactionsHandler deve disparar 💍 em roll válida");
		assert.deepStrictEqual(executed, ["mu-casar"], "Roll válida deve disparar mu-casar");
		console.log(
			"✓ 💍 silencioso fora de roll (inclusive sem before/cooldown no ReactionsHandler); roll válida prossegue"
		);

		// TTS: triggers
		const byName = (name) => SpeechCommands.commands.find((c) => c.name === name);
		assert.strictEqual(byName("tts").reactions?.trigger, "🗣️", "tts deve manter trigger 🗣️");
		assert.strictEqual(
			byName("tts-mulher").reactions?.trigger,
			undefined,
			"tts-mulher sem trigger 👩"
		);
		assert.strictEqual(
			byName("tts-homem").reactions?.trigger,
			undefined,
			"tts-homem sem trigger 👨"
		);
		assert.strictEqual(
			byName("tts-narrador").reactions?.trigger,
			undefined,
			"tts-narrador sem trigger 🎙️"
		);

		assert.ok(
			Array.isArray(handler.reactionCommands["🗣️"]) &&
				handler.reactionCommands["🗣️"].includes("tts"),
			"ReactionsHandler deve mapear 🗣️ para tts"
		);
		for (const emoji of ["🦇", "👩", "👨", "🎙️"]) {
			assert.ok(
				!Array.isArray(handler.reactionCommands[emoji]) || !handler.reactionCommands[emoji].length,
				`ReactionsHandler não deve mapear ${emoji}`
			);
		}
		console.log("✓ TTS: só 🗣️ -> tts; 🦇/👩/👨/🎙️ sem trigger");

		console.log("\n=== Todos os testes de triggers comuns (#334) passaram! ===");
	} finally {
		WaifuCommands.api.post = origApiPost;
		WaifuCommands.pendingClaims.delete(GROUP);
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes de triggers comuns (#334):", err);
		process.exit(1);
	});
