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
	const resTexto = await WaifuCommands.casarWaifu(bot, msgTexto, ["oi", "pessoal,", "bom", "dia!"]);
	assert.strictEqual(resTexto, false, "💍 em mensagem comum deve retornar false (sem erro)");

	// Reação 💍 em roll registrada continua resolvendo o personagem (não quebra o caminho válido)
	const msgRoll = createMessage({
		content: "🎲 *Emilia* — _Re:Zero_\\n💍 *LIVRE!* Digite `!mu-casar` em até 120s para casar!",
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
	console.log("✓ 💍 silencioso fora de roll; roll válida continua prosseguindo");

	// TTS: triggers
	const byName = (name) => SpeechCommands.commands.find((c) => c.name === name);
	assert.strictEqual(byName("tts").reactions?.trigger, "🗣️", "tts deve manter trigger 🗣️");
	assert.strictEqual(
		byName("tts-mulher").reactions?.trigger,
		undefined,
		"tts-mulher sem trigger 👩"
	);
	assert.strictEqual(byName("tts-homem").reactions?.trigger, undefined, "tts-homem sem trigger 👨");
	assert.strictEqual(
		byName("tts-narrador").reactions?.trigger,
		undefined,
		"tts-narrador sem trigger 🎙️"
	);

	const handler = new ReactionsHandler();
	await handler.loadCommands();
	assert.ok(
		Array.isArray(handler.reactionCommands["🗣️"]) && handler.reactionCommands["🗣️"].includes("tts"),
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
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes de triggers comuns (#334):", err);
		process.exit(1);
	});
