// src/functions/BandeiraGame.js
const Logger = require("../utils/Logger");
const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");
const Database = require("../utils/Database");

const logger = new Logger("bandeira-game");
const database = Database.getInstance();
const dbName = "bandeira_game";

database.getSQLiteDb(
	dbName,
	`
    CREATE TABLE IF NOT EXISTS bandeira_scores (
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT,
        total_score INTEGER DEFAULT 0,
        hits INTEGER DEFAULT 0,
        last_updated INTEGER,
        PRIMARY KEY (group_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS bandeira_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT,
        user_id TEXT,
        user_name TEXT,
        points INTEGER,
        position INTEGER,
        elapsed_ms INTEGER,
        timestamp INTEGER
    );
`
);

// Constantes do jogo
const GAME_DURATION = 30 * 1000; // 30 segundos por rodada
const MIN_SCORE = 10;
const MAX_SCORE = 100;
const FAST_THRESHOLD_MS = 5 * 1000; // até 5s: sem dedução de tempo
const POSITION_DECAY = 0.8; // cada posição seguinte vale 20% menos
const DEDUCTION_PER_SECOND = 5; // pts por segundo acima de 5s (ceil)

// [iso alpha-2, nome PT, nome EN, ...aliases]
// A bandeira é o emoji gerado a partir do ISO (indicadores regionais).
const COUNTRIES = [
	["BR", "Brasil", "Brazil"],
	["PT", "Portugal", "Portugal"],
	["UY", "Uruguai", "Uruguay"],
	["AR", "Argentina", "Argentina"],
	["CL", "Chile", "Chile"],
	["CO", "Colômbia", "Colombia"],
	["PE", "Peru", "Peru"],
	["VE", "Venezuela", "Venezuela"],
	["PY", "Paraguai", "Paraguay"],
	["BO", "Bolívia", "Bolivia"],
	["EC", "Equador", "Ecuador"],
	["GY", "Guiana", "Guyana"],
	["SR", "Suriname", "Suriname"],
	[
		"US",
		"Estados Unidos",
		"United States",
		"EUA",
		"USA",
		"Estados Unidos da América",
		"United States of America",
		"América",
		"America"
	],
	["CA", "Canadá", "Canada"],
	["MX", "México", "Mexico"],
	["CU", "Cuba", "Cuba"],
	["DO", "República Dominicana", "Dominican Republic"],
	["JM", "Jamaica", "Jamaica"],
	["HT", "Haiti", "Haiti"],
	["PR", "Porto Rico", "Puerto Rico"],
	["PA", "Panamá", "Panama"],
	["CR", "Costa Rica", "Costa Rica"],
	["NI", "Nicarágua", "Nicaragua"],
	["HN", "Honduras", "Honduras"],
	["SV", "El Salvador", "El Salvador"],
	["GT", "Guatemala", "Guatemala"],
	["BZ", "Belize", "Belize"],
	[
		"GB",
		"Reino Unido",
		"United Kingdom",
		"UK",
		"Inglaterra",
		"England",
		"Grã-Bretanha",
		"Great Britain"
	],
	["IE", "Irlanda", "Ireland"],
	["ES", "Espanha", "Spain"],
	["FR", "França", "France"],
	["DE", "Alemanha", "Germany"],
	["IT", "Itália", "Italy"],
	["NL", "Holanda", "Netherlands", "Países Baixos", "Holland"],
	["BE", "Bélgica", "Belgium"],
	["CH", "Suíça", "Switzerland"],
	["AT", "Áustria", "Austria"],
	["PL", "Polônia", "Poland"],
	["SE", "Suécia", "Sweden"],
	["NO", "Noruega", "Norway"],
	["DK", "Dinamarca", "Denmark"],
	["FI", "Finlândia", "Finland"],
	["IS", "Islândia", "Iceland"],
	["GR", "Grécia", "Greece"],
	["TR", "Turquia", "Turkey", "Türkiye"],
	["IL", "Israel", "Israel"],
	["SA", "Arábia Saudita", "Saudi Arabia"],
	["AE", "Emirados Árabes Unidos", "United Arab Emirates", "Emirados Árabes", "EAU", "UAE"],
	["QA", "Catar", "Qatar"],
	["KW", "Kuwait", "Kuwait"],
	["IR", "Irã", "Iran"],
	["IQ", "Iraque", "Iraq"],
	["IN", "Índia", "India"],
	["PK", "Paquistão", "Pakistan"],
	["CN", "China", "China"],
	["JP", "Japão", "Japan"],
	["KR", "Coreia do Sul", "South Korea"],
	["KP", "Coreia do Norte", "North Korea"],
	["TW", "Taiwan", "Taiwan"],
	["TH", "Tailândia", "Thailand"],
	["VN", "Vietnã", "Vietnam"],
	["ID", "Indonésia", "Indonesia"],
	["MY", "Malásia", "Malaysia"],
	["SG", "Singapura", "Singapore", "Cingapura"],
	["PH", "Filipinas", "Philippines"],
	["AU", "Austrália", "Australia"],
	["NZ", "Nova Zelândia", "New Zealand"],
	["ZA", "África do Sul", "South Africa"],
	["NG", "Nigéria", "Nigeria"],
	["EG", "Egito", "Egypt"],
	["MA", "Marrocos", "Morocco"],
	["DZ", "Argélia", "Algeria"],
	["TN", "Tunísia", "Tunisia"],
	["KE", "Quênia", "Kenya"],
	["GH", "Gana", "Ghana"],
	["SN", "Senegal", "Senegal"],
	["AO", "Angola", "Angola"],
	["MZ", "Moçambique", "Mozambique"],
	["RU", "Rússia", "Russia"],
	["UA", "Ucrânia", "Ukraine"],
	["CZ", "República Tcheca", "Czech Republic", "Tchéquia", "Czechia", "República Checa", "Chéquia"],
	["HU", "Hungria", "Hungary"],
	["RO", "Romênia", "Romania"],
	["HR", "Croácia", "Croatia"],
	["RS", "Sérvia", "Serbia"],
	["BG", "Bulgária", "Bulgaria"],
	["SK", "Eslováquia", "Slovakia"],
	["SI", "Eslovênia", "Slovenia"],
	["LU", "Luxemburgo", "Luxembourg"],
	["MT", "Malta", "Malta"],
	["CY", "Chipre", "Cyprus"]
];

// Armazena os jogos ativos por chat (grupo ou PV)
const activeGames = {};
const lastCountryByChat = {};

/**
 * Normaliza um nome de país para comparação: minúsculas, sem acentos,
 * sem pontuação e com espaços colapsados.
 * @param {string} text
 * @returns {string}
 */
function normalizeAnswer(text) {
	if (!text || typeof text !== "string") return "";
	return text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Converte um ISO alpha-2 (ex.: "UY") no emoji de bandeira (indicadores regionais).
 * @param {string} iso
 * @returns {string}
 */
function flagEmoji(iso) {
	return [...String(iso).toUpperCase()]
		.map((c) => String.fromCodePoint(127397 + c.charCodeAt(0)))
		.join("");
}

function toCountryEntry([iso, pt, en, ...aliases]) {
	return { iso, pt, en, names: [pt, en, ...aliases], flag: flagEmoji(iso) };
}

const COUNTRY_ENTRIES = COUNTRIES.map(toCountryEntry);

/**
 * Sorteia um país, evitando repetir o último sorteado no mesmo chat.
 * @param {string} chatId
 * @returns {{iso:string, pt:string, en:string, names:string[], flag:string}}
 */
function getRandomCountry(chatId) {
	let entry = COUNTRY_ENTRIES[Math.floor(Math.random() * COUNTRY_ENTRIES.length)];
	if (chatId && lastCountryByChat[chatId] && COUNTRY_ENTRIES.length > 1) {
		while (entry.iso === lastCountryByChat[chatId]) {
			entry = COUNTRY_ENTRIES[Math.floor(Math.random() * COUNTRY_ENTRIES.length)];
		}
	}
	if (chatId) lastCountryByChat[chatId] = entry.iso;
	return entry;
}

/**
 * Verifica se o palpite bate com algum nome/alias do país.
 * @param {string} guess
 * @param {{names:string[]}} country
 * @returns {boolean}
 */
function matchCountry(guess, country) {
	const normalized = normalizeAnswer(guess);
	if (!normalized || !country) return false;
	return country.names.some((name) => normalizeAnswer(name) === normalized);
}

/**
 * Pontuação de um acerto: 10–100 pts.
 * 1º acerto em ≤ 5s = 100; cada posição seguinte vale 20% menos
 * (2º = 80, 3º = 64, ...). Cada segundo acima de 5s (ceil) tira 5 pts.
 * @param {number} position - posição do acerto (1-based)
 * @param {number} elapsedMs - tempo desde o início da rodada, em ms
 * @returns {number}
 */
function calculateFlagScore(position, elapsedMs) {
	const pos = Math.max(1, Math.floor(position) || 1);
	let score = Math.round(MAX_SCORE * Math.pow(POSITION_DECAY, pos - 1));
	const elapsed = Math.max(0, Number(elapsedMs) || 0);
	if (elapsed > FAST_THRESHOLD_MS) {
		score -= Math.ceil((elapsed - FAST_THRESHOLD_MS) / 1000) * DEDUCTION_PER_SECOND;
	}
	return Math.min(MAX_SCORE, Math.max(MIN_SCORE, score));
}

async function startFlagGame(bot, message, args, group) {
	try {
		const chatId = message.group || message.author;

		if (activeGames[chatId]) {
			const timeRemaining = Math.max(
				1,
				Math.ceil((activeGames[chatId].endTime - Date.now()) / 1000)
			);
			return new ReturnMessage({
				chatId,
				content: `🌍 Já tem uma rodada rolando (faltam ${timeRemaining}s). Manda o nome do país no chat ou *!bandeira <país>*.`
			});
		}

		const country = getRandomCountry(chatId);
		const startTime = Date.now();

		activeGames[chatId] = {
			country,
			startTime,
			endTime: startTime + GAME_DURATION,
			winners: [], // { id, name, score, position, elapsedMs }
			answeredIds: new Set(),
			timer: setTimeout(() => endFlagGame(bot, chatId), GAME_DURATION)
		};
		activeGames[chatId].timer.unref?.();

		const msg =
			`🌍 *BANDEIRA*\n\n` +
			`De que país é essa bandeira?\n\n` +
			`${country.flag}\n\n` +
			`⏱️ ${GAME_DURATION / 1000}s pra responder no chat ou com *!bandeira <país>* (português ou inglês).`;

		return new ReturnMessage({
			chatId,
			content: msg,
			options: {
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.warn("Erro ao iniciar jogo de Bandeira:", error);
		return new ReturnMessage({
			chatId: message.group || message.author,
			content: "❌ Não consegui abrir a rodada agora. Tenta de novo daqui a pouco."
		});
	}
}

/**
 * Registra um acerto na rodada ativa, se o palpite estiver certo.
 * Retorna o vencedor gravado ou null (palpite errado, repetido ou sem jogo).
 */
function recordWinner(game, userId, userName, guessText) {
	if (!game || game.answeredIds.has(userId)) return null;
	if (!matchCountry(guessText, game.country)) return null;
	const elapsedMs = Date.now() - game.startTime;
	const position = game.winners.length + 1;
	const winner = {
		id: userId,
		name: userName,
		score: calculateFlagScore(position, elapsedMs),
		position,
		elapsedMs
	};
	game.winners.push(winner);
	game.answeredIds.add(userId);
	return winner;
}

/**
 * Detecta um palpite em mensagem de texto livre (sem prefixo/comando),
 * durante uma rodada ativa no grupo. Silencioso: só reage com ✅ quando
 * acerta — mensagens que não são palpites não geram reação nem resposta.
 * @returns {boolean} true se a mensagem foi um acerto registrado
 */
function checkPlainGuess(bot, message, textContent) {
	try {
		const chatId = message.group;
		const game = chatId && activeGames[chatId];
		if (!game || Date.now() > game.endTime || !textContent || typeof textContent !== "string")
			return false;
		if (game.answeredIds.has(message.author)) return false;
		const winner = recordWinner(game, message.author, message.authorName || "Jogador", textContent);
		if (!winner) return false;
		message.origin?.react?.("✅");
		return true;
	} catch (error) {
		logger.warn("Erro ao detectar palpite livre de Bandeira:", error);
		return false;
	}
}

async function handleFlagGuess(bot, message, args, group) {
	try {
		const chatId = message.group || message.author;

		// Sem args, !bandeira sorteia uma nova rodada
		if (!args || args.length === 0) {
			return startFlagGame(bot, message, args, group);
		}

		const game = activeGames[chatId];
		if (!game) {
			return new ReturnMessage({
				chatId,
				content: "⚠️ Nenhuma rodada ativa agora. Usa *!bandeira* pra abrir uma."
			});
		}
		if (Date.now() > game.endTime) {
			return new ReturnMessage({
				chatId,
				content: "⏱️ O tempo acabou, essa rodada já fechou."
			});
		}

		const userId = message.author;
		const userName = message.authorName || "Jogador";

		// Silencioso como o palpite livre: só reage ✅ no acerto.
		// A única mensagem extra da rodada é a do fim do tempo (endFlagGame).
		if (recordWinner(game, userId, userName, args.join(" "))) {
			message.origin?.react?.("✅");
		}
		return null;
	} catch (error) {
		logger.warn("Erro ao processar palpite de Bandeira:", error);
		return null;
	}
}

async function endFlagGame(bot, chatId) {
	const game = activeGames[chatId];
	if (!game) return;

	delete activeGames[chatId];
	if (game.timer) clearTimeout(game.timer);

	try {
		const sameName = game.country.pt.toLowerCase() === game.country.en.toLowerCase();
		const countryLabel = sameName
			? `*${game.country.pt}*`
			: `*${game.country.pt}* (${game.country.en})`;

		let text = `🏁 *Fim da rodada*\n\n`;
		text += `Era ${game.country.flag} ${countryLabel}.\n\n`;

		if (game.winners.length > 0) {
			const sorted = [...game.winners].sort((a, b) => b.score - a.score || a.position - b.position);
			text += `🏆 *Acertos:*\n`;
			for (const [idx, winner] of sorted.entries()) {
				const medal = idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : "🔹";
				text += `${medal} *${winner.name}* (+${winner.score} pts, ${(winner.elapsedMs / 1000).toFixed(1)}s)\n`;
				await updateScore(
					chatId,
					winner.id,
					winner.name,
					winner.score,
					winner.position,
					winner.elapsedMs
				);
			}
			text += `\n📊 *!bandeira-ranking*`;
		} else {
			text += `Ninguém acertou a tempo.`;
		}

		await bot.sendMessage(chatId, text);
	} catch (error) {
		logger.warn("Erro ao finalizar jogo de Bandeira:", error);
		try {
			await bot.sendMessage(chatId, "❌ Deu erro ao fechar a rodada.");
		} catch (sendError) {
			logger.warn("Erro ao enviar mensagem de fim de Bandeira:", sendError);
		}
	}
}

async function updateScore(chatId, userId, userName, scoreToAdd, position, elapsedMs) {
	try {
		const now = Date.now();
		await database.dbRun(
			dbName,
			`
            INSERT INTO bandeira_scores (group_id, user_id, user_name, total_score, hits, last_updated)
            VALUES (?, ?, ?, ?, 1, ?)
            ON CONFLICT(group_id, user_id) DO UPDATE SET
                user_name = excluded.user_name,
                total_score = total_score + excluded.total_score,
                hits = hits + 1,
                last_updated = excluded.last_updated
        `,
			[chatId, userId, userName, scoreToAdd, now]
		);
		await database.dbRun(
			dbName,
			`INSERT INTO bandeira_history (group_id, user_id, user_name, points, position, elapsed_ms, timestamp)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
			[chatId, userId, userName, scoreToAdd, position, elapsedMs, now]
		);
	} catch (error) {
		logger.error("Erro ao salvar pontuação de Bandeira no DB:", error);
	}
}

async function showRanking(bot, message, args, group) {
	try {
		const chatId = message.group || message.author;
		const rows = await database.dbAll(
			dbName,
			`
            SELECT user_name, total_score, hits
            FROM bandeira_scores
            WHERE group_id = ?
            ORDER BY total_score DESC
            LIMIT 10
        `,
			[chatId]
		);

		if (!rows || rows.length === 0) {
			return new ReturnMessage({
				chatId,
				content: "📉 Ninguém pontuou no Bandeira por aqui ainda. Usa *!bandeira* pra começar."
			});
		}

		let text = `📊 *Ranking de Bandeira*\n\n`;
		rows.forEach((row, i) => {
			const medal = i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `${i + 1}.`;
			const label = row.hits === 1 ? "acerto" : "acertos";
			text += `${medal} *${row.user_name}*\n   └ ${row.total_score} pts (${row.hits} ${label})\n`;
		});

		return new ReturnMessage({ chatId, content: text });
	} catch (error) {
		logger.error("Erro ao mostrar ranking de Bandeira:", error);
		return new ReturnMessage({
			chatId: message.group || message.author,
			content: "❌ Não consegui carregar o ranking agora. Tenta de novo mais tarde."
		});
	}
}

/**
 * Ranking da semana de Bandeira (acumulado por usuário).
 * @param {number} sinceMs
 * @returns {Promise<Array<Object>>}
 */
async function getWeeklyBandeiraStats(sinceMs) {
	try {
		const rows = await database.dbAll(
			dbName,
			`SELECT user_id,
			        MAX(user_name) as user_name,
			        SUM(points) as points,
			        COUNT(*) as hits
		     FROM bandeira_history
		     WHERE timestamp >= ?
		       AND user_id NOT LIKE 'user_%'
		       AND user_id NOT IN ('user1', 'user2')
		       AND group_id != '123@g.us'
		       AND group_id NOT LIKE 'test_%'
		     GROUP BY user_id
		     ORDER BY points DESC
		     LIMIT 10`,
			[sinceMs]
		);
		return (rows || []).map((r) => ({
			user_id: r.user_id,
			user_name: r.user_name || "Jogador",
			points: Number(r.points) || 0,
			hits: Number(r.hits) || 0
		}));
	} catch (error) {
		logger.error("Erro ao buscar estatísticas semanais de Bandeira:", error);
		return [];
	}
}

const commands = [
	new Command({
		name: "bandeira",
		description: "Inicia uma rodada de Bandeira ou envia um palpite (!bandeira <país>)",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "🌍" },
		method: handleFlagGuess
	}),
	new Command({
		name: "bandeira-ranking",
		description: "Ver o ranking de Bandeira do grupo",
		category: "jogos",
		cooldown: 20,
		reactions: { before: "📊" },
		method: showRanking
	})
];

const helper = {
	about:
		"Jogo de adivinhação de bandeiras: o bot sorteia uma bandeira e os jogadores escrevem o país",
	implementation:
		"Sorteia países (PT/EN), valida palpites ignorando acentos e maiúsculas, pontua por velocidade e posição e grava ranking em SQLite",
	tags: "bandeira,geografia,paises,jogos,ranking,quiz",
	cmds: [
		{
			cmd: "!bandeira",
			desc: "Inicia uma nova rodada de Bandeira",
			usage: ["!bandeira"],
			category: "jogos"
		},
		{
			cmd: "!bandeira <país>",
			desc: "Envia um palpite para a bandeira atual",
			usage: ["!bandeira Uruguai", "!bandeira Uruguay"],
			category: "jogos"
		},
		{
			cmd: "!bandeira-ranking",
			desc: "Exibe o ranking de maiores pontuadores de Bandeira",
			usage: ["!bandeira-ranking"],
			category: "jogos"
		}
	]
};

module.exports = {
	helper,
	commands,
	activeGames,
	COUNTRIES,
	COUNTRY_ENTRIES,
	GAME_DURATION,
	MIN_SCORE,
	MAX_SCORE,
	normalizeAnswer,
	flagEmoji,
	getRandomCountry,
	matchCountry,
	calculateFlagScore,
	startFlagGame,
	handleFlagGuess,
	checkPlainGuess,
	recordWinner,
	endFlagGame,
	showRanking,
	getWeeklyBandeiraStats
};
