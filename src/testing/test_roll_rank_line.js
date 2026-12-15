process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_WEB_URL = "https://waifuletes.moothz.com";
process.env.WAIFULETES_API_KEY = process.env.WAIFULETES_API_KEY || "teste";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");
const Group = require("../models/Group");

async function runTests() {
	console.log("=== Teste de rank na legenda de roll: linha '> Rank #X (mudae #Y)' no !mu-roll ===");

	// ─── 1. Unit: buildRollRankLine ────────────────────────────────────────
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: 148153, rank: 152984 }),
		"> Rank #148153 (mudae #152984)\n",
		"Deve montar a linha completa quando ambos os ranks existem"
	);
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: "12", rank: "34" }),
		"> Rank #12 (mudae #34)\n",
		"Deve aceitar ranks como string (vindos de JSON)"
	);
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: 5, rank: null }),
		"> Rank #5\n",
		"Sem rank Mudae deve mostrar apenas o rank Waifuletes"
	);
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: null, rank: 7 }),
		"> Mudae #7\n",
		"Sem rank Waifuletes deve mostrar apenas o rank Mudae"
	);
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: 5, mudaeRank: 7 }),
		"> Rank #5 (mudae #7)\n",
		"Deve aceitar o formato de slot multi-roll (mudaeRank)"
	);
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: null, rank: null }),
		"",
		"Sem nenhum rank deve omitir a linha"
	);
	assert.strictEqual(WaifuCommands.buildRollRankLine({}), "", "Personagem sem ranks → linha vazia");
	assert.strictEqual(
		WaifuCommands.buildRollRankLine({ waifuRank: -5, rank: Infinity }),
		"",
		"Ranks negativos ou não-finitos devem ser ignorados"
	);
	assert.strictEqual(WaifuCommands.buildRollRankLine(null), "", "null → linha vazia");
	assert.strictEqual(WaifuCommands.buildRollRankLine(undefined), "", "undefined → linha vazia");
	console.log("✓ 1. buildRollRankLine cobre todos os casos (ambos, parcial, ausente).");

	// ─── Harness ───────────────────────────────────────────────────────────
	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const groupId = "12036306@g.us";
	const userAdmin = "5511977770004";

	const groupObj = new Group({
		id: groupId,
		name: "Grupo de Teste Rank",
		additionalAdmins: [userAdmin],
		filters: { waifuRollMarcar: true }
	});

	bot.database = {
		groups: new Map([[groupId, groupObj]]),
		async getGroup(id) {
			return this.groups.get(id);
		},
		async saveGroup(group) {
			this.groups.set(group.id, group);
			return true;
		}
	};

	const charsComRank = [
		{
			id: "sasuke-rank",
			name: "Sasuke",
			series: "MAGATSUNOTE",
			rarity: "COMMON",
			rank: 152984,
			waifuRank: 148153,
			imageUrl: null
		},
		{
			id: "seiko-rank",
			name: "Seiko Hui Guo Rou",
			series: "Hunter × Hunter",
			rarity: "UNCOMMON",
			rank: 109962,
			waifuRank: 27262,
			imageUrl: null
		},
		{
			id: "felicia-rank",
			name: "Felicia Rand Philis",
			series: "The Legend of Maian",
			rarity: "RARE",
			rank: 32850,
			waifuRank: 77117,
			imageUrl: null
		},
		{
			id: "tera-sem-rank",
			name: "Tera",
			series: "Mirai Shounen Conan",
			rarity: "COMMON",
			rank: null,
			waifuRank: null,
			imageUrl: null
		}
	];

	let rollCallIndex = 0;
	const originalPost = WaifuCommands.api.post;
	WaifuCommands.api.post = async (url, payload) => {
		if (url === "/roll") {
			const char = charsComRank[rollCallIndex % charsComRank.length];
			rollCallIndex += 1;
			return {
				data: {
					success: true,
					data: {
						character: char,
						available: true,
						isOwner: false,
						isWishlist: false,
						owner: null,
						rollsRemaining: 5,
						maxRolls: 9
					}
				}
			};
		}
		if (url === "/kakera/daily" || url === "/user/ensure") {
			return { data: { success: true } };
		}
		return originalPost(url, payload);
	};

	const originalBuildRollGridImage = WaifuCommands.buildRollGridImage;
	WaifuCommands.buildRollGridImage = async () => Buffer.from("fake-grid");

	try {
		// ─── 2. Roll único com ranks ───────────────────────────────────────
		console.log("2. Testando !mu-roll (roll único com ranks)...");
		rollCallIndex = 0;
		const msgRoll = createMessage({
			content: "!mu-roll",
			author: userAdmin,
			group: groupId
		});
		const singleRes = await WaifuCommands.rollAny(bot, msgRoll, [], groupObj);
		const singleReturn = Array.isArray(singleRes) ? singleRes[0] : singleRes;
		const singleText = singleReturn.options?.caption || singleReturn.content;

		assert.ok(
			singleText.includes("> Rank #148153 (mudae #152984)"),
			`Roll único deve conter a linha de rank completa. Texto:\n${singleText}`
		);
		const rarityPos = singleText.indexOf("[Comum]");
		const rankPos = singleText.indexOf("> Rank #148153");
		assert.ok(
			rarityPos !== -1 && rankPos > rarityPos,
			`Linha de rank deve vir logo após a linha de raridade. Texto:\n${singleText}`
		);
		assert.strictEqual(
			WaifuCommands.extractCharacterFromRollText(singleText),
			"sasuke-rank",
			"Parser de roll único deve continuar extraindo o ID com a linha de rank presente"
		);
		console.log("✓ 2.1. Roll único exibe '> Rank #148153 (mudae #152984)' após a raridade.");

		// ─── 3. Multi-roll com ranks ───────────────────────────────────────
		console.log("3. Testando !mu-roll 3 (multi-roll com ranks)...");
		rollCallIndex = 0;
		const msgMulti = createMessage({
			content: "!mu-roll 3",
			author: userAdmin,
			group: groupId
		});
		const multiRes = await WaifuCommands.rollAny(bot, msgMulti, ["3"], groupObj);
		const multiReturn = Array.isArray(multiRes) ? multiRes[0] : multiRes;
		const multiText = multiReturn.options?.caption || multiReturn.content;

		assert.ok(
			multiText.includes("> Rank #27262 (mudae #109962)"),
			`Multi-roll deve conter o rank do Seiko. Texto:\n${multiText}`
		);
		assert.ok(
			multiText.includes("> Rank #77117 (mudae #32850)"),
			`Multi-roll deve conter o rank da Felicia. Texto:\n${multiText}`
		);

		// A linha de rank deve vir entre a linha do slot e o link da página
		const lines = multiText.split("\n");
		for (const char of charsComRank.slice(0, 3)) {
			const slotLineIdx = lines.findIndex((l) => l.includes(char.name));
			assert.ok(slotLineIdx !== -1, `Slot de ${char.name} deve existir. Texto:\n${multiText}`);
			const nextLine = lines[slotLineIdx + 1] || "";
			assert.ok(
				nextLine.startsWith("> Rank #"),
				`Linha de rank deve seguir imediatamente o slot de ${char.name}. Obtido: ${nextLine}`
			);
		}
		console.log("✓ 3.1. Multi-roll exibe a linha de rank sob cada slot, antes do link.");

		// Parser de slots continua resolvendo IDs/nomes/raridades com ranks presentes
		const parsedSlots = WaifuCommands.extractMultiRollSlotsFromText(multiText);
		assert.strictEqual(
			parsedSlots.length,
			3,
			`Deveria extrair 3 slots com a linha de rank presente. Obtido: ${parsedSlots.length}`
		);
		for (const char of charsComRank.slice(0, 3)) {
			const slot = parsedSlots.find((s) => s.characterId === char.id);
			assert.ok(
				slot,
				`Slot de ${char.id} deve ser resolvido pelo link. Slots: ${JSON.stringify(parsedSlots)}`
			);
			assert.strictEqual(slot.characterName, char.name, `Nome do slot ${char.id} incorreto`);
		}
		console.log("✓ 3.2. extractMultiRollSlotsFromText continua resolvendo slots com ranks.");

		// ─── 4. Personagem sem ranks: linha omitida (retrocompatibilidade) ──
		console.log("4. Testando !mu-roll (personagem sem ranks)...");
		rollCallIndex = 3; // tera-sem-rank
		const msgSemRank = createMessage({
			content: "!mu-roll",
			author: userAdmin,
			group: groupId
		});
		const semRankRes = await WaifuCommands.rollAny(bot, msgSemRank, [], groupObj);
		const semRankReturn = Array.isArray(semRankRes) ? semRankRes[0] : semRankRes;
		const semRankText = semRankReturn.options?.caption || semRankReturn.content;
		assert.ok(
			!semRankText.includes("> Rank") && !semRankText.includes("> Mudae"),
			`Personagem sem ranks não deve exibir linha de rank. Texto:\n${semRankText}`
		);
		assert.ok(
			semRankText.includes("[Comum]"),
			`Roll sem ranks deve manter o resto da legenda. Texto:\n${semRankText}`
		);
		console.log("✓ 4.1. Personagem sem ranks omite a linha (legenda inalterada).");

		console.log("=== Todos os testes de rank na legenda de roll passaram ===");
	} finally {
		WaifuCommands.api.post = originalPost;
		WaifuCommands.buildRollGridImage = originalBuildRollGridImage;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("FALHA NO TESTE:", err);
		process.exit(1);
	});
