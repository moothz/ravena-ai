process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

/**
 * Feedback #127: reação numérica em slot exclusivo deve AGENDAR o casamento
 * (como casarWaifu) em vez de recusar, e o fallback por texto sem cache deve
 * preservar o exclusiveUntil original em vez de fabricar now + janela.
 */
async function runTests() {
	console.log("=== Teste: reação numérica + exclusividade (feedback #127) ===");
	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const groupId = "grupo-127@g.us";
	const rollerUser = "5511999990001";
	const otherUser = "5511999990002";

	const marryCalls = [];
	const originalPost = WaifuCommands.api.post;
	WaifuCommands.api.post = async (endpoint, data) => {
		if (endpoint === "/marry") {
			marryCalls.push(data.characterId);
			return {
				data: {
					success: true,
					data: {
						character: { id: data.characterId, name: data.characterId },
						keys: 1,
						isSoulmate: false,
						kakeraBalance: 0
					}
				}
			};
		}
		return originalPost.call(WaifuCommands.api, endpoint, data);
	};

	const reactMsg = (msgId, emoji, senderId, text) => {
		const msg = createMessage({
			content: text || "Mensagem de roll múltiplo",
			caption: text || "Mensagem de roll múltiplo",
			group: groupId,
			author: "bot@s.whatsapp.net"
		});
		msg.id = msgId;
		msg.originReaction = {
			reaction: emoji,
			senderId,
			userName: senderId === rollerUser ? "Rolador" : "OutroJogador",
			msgId: { _serialized: msgId }
		};
		return msg;
	};

	try {
		// 1. Cache em memória: LENDÁRIO exclusivo por 120s, janela de 300s →
		//    outro jogador reagindo agenda (não recusa), sem chamar /marry ainda.
		const msgId = "MSG_127_LEGENDARY";
		WaifuCommands.recordRollMessage(
			msgId,
			[
				{
					slot: 1,
					characterId: "char-1",
					characterName: "Char 1",
					rarity: "COMMON",
					available: true
				},
				{
					slot: 2,
					characterId: "char-2-legendary",
					characterName: "Char 2 Lendario",
					rarity: "LEGENDARY",
					available: true,
					exclusiveUntil: Date.now() + 120000
				}
			],
			groupId,
			Date.now() + 300000,
			rollerUser,
			null,
			"Rolador"
		);
		const scheduled = await WaifuCommands.processWaifuReaction(
			bot,
			reactMsg(msgId, "2️⃣", otherUser)
		);
		assert.ok(scheduled, "Deve retornar ReturnMessage");
		assert.ok(
			scheduled.content.includes("Casamento agendado!"),
			`Reação em slot exclusivo deve agendar. Retornou: ${scheduled.content}`
		);
		assert.ok(scheduled.content.includes("Personagem exclusivo"), scheduled.content);
		assert.strictEqual(
			marryCalls.length,
			0,
			"/marry não deve ser chamado antes da exclusividade expirar"
		);
		console.log("✓ 1. Reação em LENDÁRIO exclusivo agendou o casamento (120s < janela de 300s).");

		// 1b. Segunda reação do mesmo jogador: já agendado.
		const again = await WaifuCommands.processWaifuReaction(bot, reactMsg(msgId, "2️⃣", otherUser));
		assert.ok(
			again.content.includes("já possui um casamento agendado"),
			`Segunda reação deve avisar agendamento existente. Retornou: ${again.content}`
		);
		console.log("✓ 1b. Reação repetida reporta o agendamento existente.");

		// 2. Fallback por texto (sem cache de mensagem): claim ativo com
		//    exclusiveUntil JÁ EXPIRADO deve casar de imediato — o fallback
		//    antigo fabricava now + 120s (LEGENDARY) e bloqueava.
		const text = `🎲 Waifuletes! *2* rolls:\n\n1️⃣ ⭐ [Lendário] Homelander — The Boys\n> !mu-casar homelander\n\n2️⃣ ⚪ [Comum] Personagem Dois — Serie Dois\n> !mu-casar personagem-dois\n`;
		WaifuCommands.activeClaimsByCharGroup.set(`${groupId}:homelander`, {
			isMultiRoll: true,
			characterId: "homelander",
			characterName: "Homelander",
			groupId,
			rollerUserId: rollerUser,
			rollerUserName: "Rolador",
			exclusiveUntil: Date.now() - 1000,
			expiresAt: Date.now() + 300000
		});
		marryCalls.length = 0;
		const expiredRes = await WaifuCommands.processWaifuReaction(
			bot,
			reactMsg("MSG_127_TEXT_EXPIRED", "1️⃣", otherUser, text)
		);
		assert.deepStrictEqual(
			marryCalls,
			["homelander"],
			"Exclusividade expirada preservada: deve casar já"
		);
		assert.ok(expiredRes && expiredRes.content.includes("homelander"), expiredRes?.content);
		console.log("✓ 2. Fallback por texto não recria exclusiveUntil expirado (casou de imediato).");

		// 3. Fallback por texto com exclusividade original curta (30s): agenda
		//    com o prazo preservado (~30s), não com a janela nova de 120s.
		WaifuCommands.activeClaimsByCharGroup.set(`${groupId}:homelander`, {
			isMultiRoll: true,
			characterId: "homelander",
			characterName: "Homelander",
			groupId,
			rollerUserId: rollerUser,
			rollerUserName: "Rolador",
			exclusiveUntil: Date.now() + 30000,
			expiresAt: Date.now() + 300000
		});
		marryCalls.length = 0;
		const preserved = await WaifuCommands.processWaifuReaction(
			bot,
			reactMsg("MSG_127_TEXT_FUTURE", "1️⃣", "5511999990003", text)
		);
		assert.ok(preserved.content.includes("Casamento agendado!"), preserved.content);
		assert.ok(
			!preserved.content.includes("120s") && !preserved.content.includes("em *120"),
			`Prazo deve ser o original (~30s), não a janela nova. Retornou: ${preserved.content}`
		);
		assert.strictEqual(marryCalls.length, 0, "/marry não deve ser chamado antes do agendamento");
		console.log("✓ 3. Fallback preserva o exclusiveUntil original ao agendar (~30s, não 120s).");
	} finally {
		WaifuCommands.api.post = originalPost;
	}

	console.log("\n=== Todos os testes de reação/exclusividade (#127) passaram! ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Falha nos testes #127:", err);
	process.exit(1);
});
