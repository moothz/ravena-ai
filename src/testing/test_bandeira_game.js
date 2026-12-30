/**
 * test_bandeira_game.js
 * Testes unitários do jogo de Bandeira (!bandeira):
 * - normalização (acentos, caixa, pontuação) e match PT/EN/aliases
 * - flagEmoji a partir do ISO alpha-2
 * - calculateFlagScore: 1º ≤5s = 100, 2º <5s = 80, -5/seg acima de 5s (ceil), piso 10
 * - fluxo: start → palpites (certo/errado/duplicado) → endFlagGame persiste e anuncia
 */
"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.NODE_ENV = "test";

const assert = require("assert");
const {
	COUNTRY_ENTRIES,
	normalizeAnswer,
	flagEmoji,
	matchCountry,
	calculateFlagScore,
	startFlagGame,
	handleFlagGuess,
	checkPlainGuess,
	endFlagGame,
	showRanking,
	activeGames,
	commands
} = require("../functions/BandeiraGame");

const GROUP = "120363000000000099@g.us";
const USER1 = "5511999990001@s.whatsapp.net";
const USER2 = "5511999990002@s.whatsapp.net";

function makeMessage(overrides = {}) {
	const reactions = [];
	const message = {
		group: GROUP,
		author: USER1,
		authorName: "Jogador Um",
		content: "",
		origin: {
			id: { _serialized: "test-msg-1" },
			react: (emoji) => reactions.push(emoji)
		},
		...overrides
	};
	return { message, reactions };
}

function seedGame(country, elapsedMs = 0) {
	activeGames[GROUP] = {
		country,
		startTime: Date.now() - elapsedMs,
		endTime: Date.now() + 30000,
		winners: [],
		answeredIds: new Set(),
		timer: null
	};
}

async function main() {
	console.log("Iniciando test_bandeira_game.js...");

	// --- normalizeAnswer ---
	assert.strictEqual(normalizeAnswer("  Uruguaí! "), "uruguai");
	assert.strictEqual(normalizeAnswer("COREIA DO SUL"), "coreia do sul");
	assert.strictEqual(normalizeAnswer("Timor-Leste"), "timor leste");
	assert.strictEqual(normalizeAnswer(""), "");
	assert.strictEqual(normalizeAnswer(null), "");

	// --- flagEmoji ---
	assert.strictEqual(flagEmoji("UY"), "🇺🇾");
	assert.strictEqual(flagEmoji("br"), "🇧🇷");
	assert.strictEqual(flagEmoji("US"), "🇺🇸");

	// --- matchCountry ---
	const uruguay = COUNTRY_ENTRIES.find((c) => c.iso === "UY");
	assert.ok(uruguay, "Uruguai deve estar na lista");
	assert.strictEqual(uruguay.flag, "🇺🇾");
	assert.ok(matchCountry("Uruguai", uruguay));
	assert.ok(matchCountry("URUGUAY", uruguay));
	assert.ok(matchCountry("uruguaí", uruguay));
	assert.ok(matchCountry(" Uruguay ", uruguay));
	assert.ok(!matchCountry("Argentina", uruguay));
	assert.ok(!matchCountry("", uruguay));

	const usa = COUNTRY_ENTRIES.find((c) => c.iso === "US");
	assert.ok(matchCountry("EUA", usa));
	assert.ok(matchCountry("Estados Unidos", usa));
	assert.ok(matchCountry("United States", usa));
	assert.ok(matchCountry("usa", usa));

	const korea = COUNTRY_ENTRIES.find((c) => c.iso === "KR");
	assert.ok(matchCountry("Coreia do Sul", korea));
	assert.ok(matchCountry("south korea", korea));
	assert.ok(!matchCountry("Coreia do Norte", korea));

	// Lista sem duplicatas de ISO, bandeira ou nome normalizado entre países distintos
	const isos = COUNTRY_ENTRIES.map((c) => c.iso);
	assert.strictEqual(new Set(isos).size, isos.length, "ISOs duplicados na lista");
	const flags = COUNTRY_ENTRIES.map((c) => c.flag);
	assert.strictEqual(new Set(flags).size, flags.length, "bandeiras duplicadas na lista");
	assert.ok(isos.length >= 80, `lista curta demais: ${isos.length}`);
	const seenNames = new Map();
	for (const entry of COUNTRY_ENTRIES) {
		assert.match(entry.iso, /^[A-Z]{2}$/, `ISO inválido: ${entry.iso}`);
		assert.ok(entry.pt && entry.en && entry.names.length >= 2, `entrada incompleta: ${entry.iso}`);
		assert.strictEqual(entry.flag, flagEmoji(entry.iso));
		for (const n of entry.names) {
			const norm = normalizeAnswer(n);
			if (seenNames.has(norm) && seenNames.get(norm) !== entry.iso) {
				assert.fail(`nome "${n}" duplicado entre ${seenNames.get(norm)} e ${entry.iso}`);
			}
			seenNames.set(norm, entry.iso);
		}
	}

	// --- calculateFlagScore ---
	assert.strictEqual(calculateFlagScore(1, 0), 100);
	assert.strictEqual(calculateFlagScore(1, 5000), 100, "1º em exatamente 5s vale 100");
	assert.strictEqual(calculateFlagScore(2, 4999), 80, "2º em <5s vale 80");
	assert.strictEqual(calculateFlagScore(2, 5000), 80);
	assert.strictEqual(calculateFlagScore(3, 1000), 64, "3º vale 64 (0,8^2)");
	assert.strictEqual(calculateFlagScore(4, 1000), 51, "4º vale 51");
	assert.strictEqual(calculateFlagScore(1, 6000), 95, "1º em 6s: -5");
	assert.strictEqual(calculateFlagScore(1, 6001), 90, "6,001s arredonda p/ cima: -10");
	assert.strictEqual(calculateFlagScore(2, 7000), 70, "2º em 7s: 80-10");
	assert.strictEqual(calculateFlagScore(1, 30000), 10, "piso de 10");
	assert.strictEqual(calculateFlagScore(20, 1000), 10, "posição tardia cai no piso");
	assert.strictEqual(calculateFlagScore(1, 1000), 100, "teto de 100");

	// --- startFlagGame ---
	const sent = [];
	const fakeBot = { sendMessage: async (chatId, text) => sent.push({ chatId, text }) };
	{
		const { message } = makeMessage();
		const res = await startFlagGame(fakeBot, message, [], null);
		assert.ok(res, "start deve devolver ReturnMessage");
		assert.ok(res.content.includes("🌍 *BANDEIRA*"), "cabeçalho");
		assert.ok(res.content.includes("De que país é essa bandeira?"));
		assert.ok(res.content.includes("30s"));
		assert.ok(
			res.content.includes("30s pra responder! Envie o nome do país no chat!"),
			"mensagem de início deve convidar palpite em texto livre, sem exigir !bandeira"
		);
		assert.ok(
			!res.content.includes("!bandeira <país>"),
			"mensagem de início não deve mencionar !bandeira <país>"
		);
		assert.ok(activeGames[GROUP], "jogo deve ficar ativo");
		const flagInMsg = res.content.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
		assert.ok(flagInMsg, "mensagem deve mostrar a bandeira");
		assert.strictEqual(flagInMsg[0], activeGames[GROUP].country.flag);
		assert.strictEqual(activeGames[GROUP].country.iso, activeGames[GROUP].country.iso);

		// Segunda rodada enquanto ativa: avisa, não troca a bandeira
		const firstIso = activeGames[GROUP].country.iso;
		const res2 = await startFlagGame(fakeBot, message, [], null);
		assert.ok(res2.content.includes("rolando"), "segunda chamada avisa rodada ativa");
		assert.strictEqual(activeGames[GROUP].country.iso, firstIso);
		clearTimeout(activeGames[GROUP].timer);
		delete activeGames[GROUP];
	}

	// --- fluxo de palpites (silencioso: só \u2705 no acerto) ---
	{
		seedGame(uruguay, 2000); // 2s decorridos
		const { message, reactions } = makeMessage();
		// Errado: nenhuma reação, nenhuma resposta, sem vencedor
		const wrong = await handleFlagGuess(fakeBot, message, ["argentina"], null);
		assert.strictEqual(wrong, null);
		assert.deepStrictEqual(reactions, []);
		assert.strictEqual(activeGames[GROUP].winners.length, 0);

		// Certo (EN, maiúsculo): 1º em ~2s = 100, só \u2705
		const right = await handleFlagGuess(fakeBot, message, ["URUGUAY"], null);
		assert.strictEqual(right, null, "acerto explícito não manda mensagem extra");
		assert.deepStrictEqual(reactions, ["\u2705"]);
		assert.strictEqual(activeGames[GROUP].winners.length, 1);
		assert.strictEqual(activeGames[GROUP].winners[0].position, 1);
		assert.strictEqual(activeGames[GROUP].winners[0].score, 100);

		// Repetição do mesmo jogador: silencioso, sem segundo crédito
		const dup = await handleFlagGuess(fakeBot, message, ["uruguai"], null);
		assert.strictEqual(dup, null);
		assert.deepStrictEqual(reactions, ["\u2705"]);
		assert.strictEqual(activeGames[GROUP].winners.length, 1);

		// Segundo jogador em ~2s: 80 pts
		const msg2 = makeMessage({ author: USER2, authorName: "Jogador Dois" });
		const second = await handleFlagGuess(fakeBot, msg2.message, ["Uruguai"], null);
		assert.strictEqual(second, null);
		assert.deepStrictEqual(msg2.reactions, ["\u2705"]);
		assert.strictEqual(activeGames[GROUP].winners.length, 2);
		assert.strictEqual(activeGames[GROUP].winners[1].score, 80);

		// Fim da rodada: anuncia resposta e classifica
		await endFlagGame(fakeBot, GROUP);
		assert.ok(!activeGames[GROUP], "jogo deve ser removido ao encerrar");
		const finalMsg = sent[sent.length - 1];
		assert.ok(finalMsg.text.includes("🇺🇾"), "resultado mostra a bandeira");
		assert.ok(finalMsg.text.includes("*Uruguai*"), "resultado revela o país");
		assert.ok(finalMsg.text.includes("Jogador Um"));
		assert.ok(finalMsg.text.includes("Jogador Dois"));
		assert.ok(
			finalMsg.text.indexOf("Jogador Um") < finalMsg.text.indexOf("Jogador Dois"),
			"1º colocado antes"
		);
	}

	// --- palpite em texto livre (checkPlainGuess) ---
	{
		seedGame(uruguay, 1000);
		// Sem grupo (PV): ignora
		assert.strictEqual(
			checkPlainGuess(fakeBot, { ...makeMessage().message, group: null }, "Uruguai"),
			false
		);
		// Chat falando assunto: sem reação, sem resposta, sem vencedor
		const chat = makeMessage();
		assert.strictEqual(
			checkPlainGuess(fakeBot, chat.message, "boa noite pessoal, almoço bom?"),
			false
		);
		assert.deepStrictEqual(chat.reactions, []);
		// Palpite errado em texto livre: silencioso
		const wrongChat = makeMessage({ author: USER2, authorName: "Jogador Dois" });
		assert.strictEqual(checkPlainGuess(fakeBot, wrongChat.message, "Argentina"), false);
		assert.deepStrictEqual(wrongChat.reactions, []);
		assert.strictEqual(activeGames[GROUP].winners.length, 0);
		// Acerto em texto livre (acentuado, maiúsculo): só \u2705, registra 1º
		const hit = makeMessage();
		assert.strictEqual(checkPlainGuess(fakeBot, hit.message, "URUGUAÍ"), true);
		assert.deepStrictEqual(hit.reactions, ["\u2705"]);
		assert.strictEqual(activeGames[GROUP].winners.length, 1);
		// Quem já acertou, repetindo em texto livre: nada
		assert.strictEqual(checkPlainGuess(fakeBot, hit.message, "Uruguai"), false);
		assert.deepStrictEqual(hit.reactions, ["\u2705"]);
		// Jogo expirado: nem acerto vale
		activeGames[GROUP].endTime = Date.now() - 1;
		const late = makeMessage({ author: USER2, authorName: "Jogador Dois" });
		assert.strictEqual(checkPlainGuess(fakeBot, late.message, "Uruguai"), false);
		assert.deepStrictEqual(late.reactions, []);
		delete activeGames[GROUP];
	}

	// Palpite sem rodada ativa
	{
		const { message } = makeMessage();
		const res = await handleFlagGuess(fakeBot, message, ["Brasil"], null);
		assert.ok(res.content.includes("Nenhuma rodada"), "sem jogo ativo deve orientar");
	}

	// --- ranking (o endFlagGame acima persistiu os pontos) ---
	{
		const { message } = makeMessage();
		const res = await showRanking(fakeBot, message, [], null);
		assert.ok(
			res.content.includes("Ranking de Bandeira"),
			`ranking vazio inesperado: ${res.content}`
		);
		assert.ok(res.content.includes("Jogador Um"));
	}

	// --- cooldowns dos comandos ---
	{
		const byName = Object.fromEntries(commands.map((c) => [c.name, c]));
		assert.strictEqual(
			byName["bandeira"].cooldown,
			5,
			"!bandeira deve ter cooldown de 5s (feedback #194)"
		);
		assert.strictEqual(
			byName["bandeira-ranking"].cooldown,
			20,
			"!bandeira-ranking mantém cooldown de 20s"
		);
	}

	console.log("✓ Todos os testes de BandeiraGame passaram.");
	process.exit(0);
}

main().catch((err) => {
	console.error("✖ Falha nos testes de BandeiraGame:", err);
	process.exit(1);
});
