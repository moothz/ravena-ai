process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_API_KEY = process.env.WAIFULETES_API_KEY || "teste";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

function makeRoll(slots, extra = {}) {
	return {
		isMultiRoll: true,
		groupId: "group_lote@g.us",
		rollerUserId: "5511999990001",
		rollerUserName: "Rolador",
		expiresAt: Date.now() + 300000,
		slots,
		...extra
	};
}

function slot(n, id, name, extra = {}) {
	return {
		slot: n,
		characterId: id,
		characterName: name,
		series: "Serie Teste",
		rarity: "COMMON",
		available: true,
		claimed: false,
		exclusiveUntil: null,
		...extra
	};
}

async function runTests() {
	console.log("=== Teste de !mu-casar em lote (feedback #165) ===");
	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const groupId = "group_lote@g.us";
	const userCaller = "5511999990002";

	const marryCalls = [];
	let failFor = null;
	const originalPost = WaifuCommands.api.post;
	WaifuCommands.api.post = async (url, payload) => {
		if (url === "/marry") {
			if (failFor && payload.characterId === failFor) {
				const err = new Error("falha simulada");
				err.response = { data: { error: { message: "falha simulada no backend" } } };
				throw err;
			}
			marryCalls.push(payload);
			return {
				data: {
					data: {
						character: { id: payload.characterId, name: "Casado", rarity: "COMMON" },
						keys: 1,
						isSoulmate: false,
						kakeraBalance: 50
					}
				}
			};
		}
		return originalPost(url, payload);
	};

	const call = (content, args, quoted) => {
		const msg = createMessage({ content, author: userCaller, group: groupId });
		if (quoted) msg.origin.getQuotedMessage = async () => quoted;
		return WaifuCommands.casarWaifu(bot, msg, args);
	};

	try {
		// 1. Lote válido sem citação: "1,2,3"
		console.log("1. Lote válido 1,2,3 sem citação...");
		WaifuCommands.recentMultiRollsByGroup.set(groupId, [
			makeRoll([
				slot(1, "char-um", "Char Um"),
				slot(2, "char-dois", "Char Dois"),
				slot(3, "char-tres", "Char Tres")
			])
		]);
		marryCalls.length = 0;
		const res1 = await call("!mu-casar 1,2,3", ["1,2,3"]);
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["char-um", "char-dois", "char-tres"]
		);
		assert.ok(res1.content.includes("✅ Slot 1: *Char Um*"), res1.content);
		assert.ok(res1.content.includes("✅ Slot 3: *Char Tres*"), res1.content);
		console.log("✓ 1. Lote válido casa os três slots.");

		// 2. Duplicado + separador ; e espaços (args separados)
		console.log("2. Duplicado e separadores...");
		WaifuCommands.recentMultiRollsByGroup.set(groupId, [
			makeRoll([
				slot(1, "char-um", "Char Um"),
				slot(2, "char-dois", "Char Dois"),
				slot(3, "char-tres", "Char Tres")
			])
		]);
		marryCalls.length = 0;
		const res2 = await call("!mu-casar 1; 2 2", ["1;", "2", "2"]);
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["char-um", "char-dois"],
			"Duplicado deve ser casado uma única vez"
		);
		assert.ok(res2.content.includes("Slot 2 duplicado"), res2.content);
		console.log("✓ 2. Duplicado deduplicado, ; e espaço aceitos.");

		// 3. Slot inexistente + já casado não abortam o válido
		console.log("3. Slot inexistente e já casado...");
		WaifuCommands.recentMultiRollsByGroup.set(groupId, [
			makeRoll([
				slot(1, "char-um", "Char Um"),
				slot(2, "char-dois", "Char Dois", { claimed: true }),
				slot(3, "char-tres", "Char Tres")
			])
		]);
		marryCalls.length = 0;
		const res3 = await call("!mu-casar 1,2,9", ["1,2,9"]);
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["char-um"]
		);
		assert.ok(res3.content.includes("❌ Slot 2:"), res3.content);
		assert.ok(res3.content.includes("❌ Slot 9:"), res3.content);
		console.log("✓ 3. Falhas parciais não abortam o lote.");

		// 4. Exclusividade de um item agenda e não chama /marry para ele
		console.log("4. Exclusividade de um item...");
		WaifuCommands.recentMultiRollsByGroup.set(groupId, [
			makeRoll([
				slot(1, "char-um", "Char Um"),
				slot(2, "char-dois", "Char Dois", { exclusiveUntil: Date.now() + 60000 }),
				slot(3, "char-tres", "Char Tres")
			])
		]);
		marryCalls.length = 0;
		const res4 = await call("!mu-casar 1,2,3", ["1,2,3"]);
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["char-um", "char-tres"],
			"Slot exclusivo não deve chamar /marry agora"
		);
		assert.ok(res4.content.includes("⏱️ Slot 2:"), res4.content);
		console.log("✓ 4. Exclusividade agenda o item e casa os demais.");

		// 5. Falha parcial no /marry de um item
		console.log("5. Falha parcial no /marry...");
		WaifuCommands.recentMultiRollsByGroup.set(groupId, [
			makeRoll([
				slot(1, "char-um", "Char Um"),
				slot(2, "char-dois", "Char Dois"),
				slot(3, "char-tres", "Char Tres")
			])
		]);
		failFor = "char-dois";
		marryCalls.length = 0;
		const res5 = await call("!mu-casar 1,2,3", ["1,2,3"]);
		failFor = null;
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["char-um", "char-tres"]
		);
		assert.ok(res5.content.includes("❌ Slot 2:"), res5.content);
		assert.ok(res5.content.includes("falha simulada no backend"), res5.content);
		console.log("✓ 5. Erro de um item não aborta os demais.");

		// 6. Lote citando o roll (cache via recordRollMessage)
		console.log("6. Lote citando o roll...");
		WaifuCommands.recordRollMessage(
			"roll-lote-1",
			[
				{ slot: 1, characterId: "cit-um", characterName: "Cit Um", rarity: "COMMON" },
				{ slot: 2, characterId: "cit-dois", characterName: "Cit Dois", rarity: "COMMON" },
				{ slot: 3, characterId: "cit-tres", characterName: "Cit Tres", rarity: "COMMON" }
			],
			groupId,
			Date.now() + 300000,
			"5511999990001",
			null,
			"Rolador"
		);
		marryCalls.length = 0;
		const res6 = await call("!mu-casar 2,3", ["2,3"], { id: { _serialized: "roll-lote-1" } });
		assert.deepStrictEqual(
			marryCalls.map((c) => c.characterId),
			["cit-dois", "cit-tres"]
		);
		assert.ok(res6.content.includes("✅ Slot 2: *Cit Dois*"), res6.content);
		console.log("✓ 6. Citação resolve os slots do roll citado.");

		console.log("=== Todos os testes de !mu-casar em lote passaram! ===");
	} finally {
		WaifuCommands.api.post = originalPost;
		WaifuCommands.recentMultiRollsByGroup.delete(groupId);
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("FALHA NO TESTE:", err);
		process.exit(1);
	});
