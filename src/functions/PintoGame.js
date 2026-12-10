// src/functions/PintoGame.js
const path = require("path");
const Logger = require("../utils/Logger");
const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");
const Database = require("../utils/Database");
const DonorBonusService = require("../services/DonorBonusService");
const GroupContextHelper = require("../utils/GroupContextHelper");
const telemetry = require("../telemetry");

const logger = new Logger("pinto-game");
const database = Database.getInstance();
const dbName = "pinto";

// Initialize database
database.getSQLiteDb(
	dbName,
	`
    CREATE TABLE IF NOT EXISTS pinto_scores (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      flaccid REAL,
      erect REAL,
      girth REAL,
      curvature REAL,
      score INTEGER,
      last_updated INTEGER,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS pinto_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT,
      user_id TEXT,
      user_name TEXT,
      flaccid REAL,
      erect REAL,
      girth REAL,
      curvature REAL,
      score INTEGER,
      timestamp INTEGER
    );
    CREATE TABLE IF NOT EXISTS xereca_scores (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      profundidade REAL,
      abertura INTEGER,
      umidade INTEGER,
      formato_nivel INTEGER,
      formato_texto TEXT,
      score INTEGER,
      last_updated INTEGER,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS xereca_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT,
      user_id TEXT,
      user_name TEXT,
      profundidade REAL,
      abertura INTEGER,
      umidade INTEGER,
      formato_nivel INTEGER,
      formato_texto TEXT,
      score INTEGER,
      timestamp INTEGER
    );
`
);

// Constantes do jogo
const MIN_FLACCID = 3.0;
const MAX_FLACCID = 12.0;
const MIN_ERECT = 5.0;
const BASE_MAX_ERECT = 25.0;
const MAX_ERECT = 35.0;
const TOP_TIER_CHANCE = 0.05; // 5% de chance fixa de entrar no sorteio raro de 25.1cm a 35.0cm
const MIN_GIRTH = 8.0;
const MAX_GIRTH = 18.0;
const MAX_SCORE = 1000;
const COOLDOWN_DAYS = 3; // 3 dias de cooldown

/**
 * Gera um valor aleatório entre min e max com 1 casa decimal
 * @param {number} min - Valor mínimo
 * @param {number} max - Valor máximo
 * @returns {number} - Valor aleatório com 1 casa decimal
 */
function generateRandomValue(min, max) {
	const value = Math.random() * (max - min) + min;
	return Math.round(value * 10) / 10; // Arredonda para 1 casa decimal
}

/**
 * Calcula o score com base nos valores
 * @param {number} flaccid - Comprimento flácido
 * @param {number} erect - Comprimento ereto
 * @param {number} girth - Circunferência
 * @param {number} curvature - Curvatura em graus (-30 a 30)
 * @returns {number} - Score calculado (pode ultrapassar 1000 pontos para ereto > 25cm)
 */
function calculateScore(flaccid, erect, girth, curvature) {
	// Normaliza os valores (0 a 1)
	const normFlaccid = (flaccid - MIN_FLACCID) / (MAX_FLACCID - MIN_FLACCID);
	// Comprimento ereto normalizado na escala base de 25cm (valores até 35cm ultrapassam 1.0)
	const normErect = (erect - MIN_ERECT) / (BASE_MAX_ERECT - MIN_ERECT);
	const normGirth = (girth - MIN_GIRTH) / (MAX_GIRTH - MIN_GIRTH);

	// Curvatura: 0 é o maior score, módulo de 30 adiciona 0
	const normCurvature = 1 - Math.abs(curvature) / 30;

	// Calcula a média ponderada (dando mais peso para o comprimento ereto)
	const weightedAvg = normFlaccid * 0.2 + normErect * 0.5 + normGirth * 0.2 + normCurvature * 0.1;

	// Converte para o score final
	return Math.round(weightedAvg * MAX_SCORE);
}

/**
 * Gera o comprimento ereto considerando a faixa base (5 a 25cm) e o sorteio separado dos últimos 10cm (25 a 35cm).
 * Buffs de donate e outros não podem influenciar em valores acima de 25cm - os últimos 10cm são um random separado, igual para todos.
 * @param {number} flaccid - Comprimento flácido já gerado
 * @param {number} [donorMultiplier=1] - Multiplicador de bônus de doador
 * @returns {number} - Comprimento ereto final
 */
function generateErect(flaccid, donorMultiplier = 1) {
	// Random separado para a faixa rara (25.1 a 35.0 cm), chance fixa igual para todos sem bônus
	const entersTopTier = Math.random() < TOP_TIER_CHANCE;
	if (entersTopTier) {
		// Curva quadrática torna valores próximos de 35cm progressivamente mais raros
		const topValue =
			BASE_MAX_ERECT + 0.1 + (MAX_ERECT - (BASE_MAX_ERECT + 0.1)) * Math.random() ** 2;
		return Math.round(topValue * 10) / 10;
	}

	// Faixa base até 25cm (usa o flácido original antes do bônus para não contar o multiplicador duas vezes)
	let erect = generateRandomValue(Math.max(flaccid, MIN_ERECT), BASE_MAX_ERECT);
	if (donorMultiplier > 1) {
		erect = Math.min(BASE_MAX_ERECT, Math.round(erect * donorMultiplier * 10) / 10);
	}
	return erect;
}

/**
 * Retorna o nome do doutor para o jogo, usando o nome personalizado do bot se definido.
 * @param {Object} bot - Instância do bot
 * @returns {string} - Nome do doutor (ex: "Dr. Stallone", "Dr. Raveno")
 */
function getDoctorName(bot) {
	if (!bot?.nomeExibir) return "Dr. Raveno";
	const nome = bot.nomeExibir.trim();
	if (/^dr[a-z]?\./i.test(nome)) {
		return nome;
	}
	return `Dr. ${nome}`;
}

const INTRO_A = [
	"Olá {pessoa}, entre e fique à vontade no consultório do {doutor}! 🩺",
	"Seja bem-vindo(a), {pessoa}. Pode ir tirando a roupa para o exame... 🥼",
	"Ah, {pessoa}! Estava te esperando. Sente-se na maca, por favor. 🛋️",
	"Bom dia, {pessoa}. Pronto para sua avaliação trimestral? 📝",
	"Ora ora, se não é o(a) {pessoa}. Veio finalmente tirar a prova? 🔍",
	"Entre, {pessoa}. Não precisa ter vergonha, já vi de tudo por aqui. 🏥",
	"Aproxime-se, {pessoa}. Vamos ver como andam as coisas... 🧐",
	"Saudações, {pessoa}! O {doutor} está pronto para atendê-lo(a). 🎩",
	"Oi {pessoa}, veio fazer o check-up de rotina? 💉",
	"{pessoa}, você de novo? Veio ver se mudou alguma coisa? 🔄",
	"Bem-vindo(a) à clínica de estética do {doutor}, {pessoa}! ✨",
	"Olha só quem apareceu... Pode entrar, {pessoa}. 🚪",
	"Sente-se, {pessoa}. O procedimento será rápido e indolor (espero). ⚡",
	"Preparado(a) para o veredito, {pessoa}? A ciência não mente! 🔬",
	"Finalmente você criou coragem, {pessoa}! Vamos ao que interessa. 🧪"
];

const INTRO_B = [
	"Hmm, vejo que hoje o dia está... 'animado' por aqui. 🌡️",
	"Nossa, parece que alguém veio bem preparado para a consulta! 😋",
	"Interessante... O formato me parece bem peculiar. 📐",
	"Pelos meus cálculos iniciais, temos algo digno de nota aqui. 📊",
	"Rapaz, a genética é mesmo uma caixa de surpresas... 🎁",
	"Opa! Quase precisei de uma régua maior para essa primeira olhada. 📏",
	"Calma, deixe-me ajustar meus óculos... Agora sim. 👓",
	"É... Digamos que eu esperava algo diferente, mas vamos prosseguir. 😶",
	"Uau! Acho que o ar condicionado não está afetando em nada aqui. ❄️",
	"Sinto uma energia... potente vindo desta direção. ⚡",
	"O clima esquentou de repente ou é impressão minha? 🔥",
	"De acordo com os manuais de anatomia, isso aqui é raro... 📚",
	"Mantenha a calma. O {doutor} é profissional. 🧤",
	"Sempre fico surpreso com o que encontro nesta profissão... 😮",
	"Tudo bem, respire fundo. O processo de medição vai começar. ⏱️"
];

const INTRO_C = [
	"Vamos lá, posicione-se para a medição oficial. 📋",
	"Iniciando o escaneamento biométrico em 3... 2... 1... 📡",
	"Vou usar o paquímetro digital de precisão para não haver erros. 🛠️",
	"Não se mova! Qualquer milímetro faz diferença no score final. 🎯",
	"Pronto, agora relaxe enquanto o sistema processa os dados. 💾",
	"Certo, já anotei os valores preliminares. Vamos ao cálculo! ✍️",
	"O resultado vai te surpreender (ou não). 🎰",
	"Lembrando que tamanho não é documento, mas o score é! 🏆",
	"A ciência é absoluta. Veja o que descobrimos: 🧬",
	"Terminei a inspeção visual. Agora, los números frios e calculistas: 🔢",
	"Interessante... Muito interessante mesmo. Veja só: 🧐",
	"Não precisa ficar vermelho(a)! Os dados são confidenciais. 🤫",
	"Segura a emoção que lá vem o resultado! 🎢",
	"Depois de cruzar os dados com o IBGE, chegamos a isto: 🌍",
	"Prontinho! O laudo médico está saindo do forno: 🍞"
];

/**
 * Gera um comentário com base no score com maior variedade
 * @param {number} score - Score calculado
 * @param {string} [doctorName] - Nome do médico/doutor
 * @returns {string} - Comentário engraçado
 */
function getComment(score, doctorName = "Dr. Raveno") {
	if (score >= 1200) return "🪐 *ANOMALIA GRAVITACIONAL!* Dobrou o espaço-tempo no consultório!";
	if (score >= 1100) return "⚡ *COLOSSO CÓSMICO!* Não cabe nem nos compêndios médicos!";
	if (score >= 1000) return "🌌 *DEUS DO OLIMPO!* Isso não é um membro, é um monumento histórico!";
	if (score >= 950)
		return "🔥 *LENDÁRIO!* As lendas urbanas falavam de algo assim, mas eu não acreditava!";
	if (score >= 900)
		return "⚡ *IMPRESSIONANTE!* Você precisa de uma licença especial para carregar isso?";
	if (score >= 850) return `🏆 *CAMPEÃO PESO-PESADO!* O ${doctorName} ficou até sem fôlego!`;
	if (score >= 800) return "🌟 *EXCEPCIONAL!* Um verdadeiro espécime de elite, parabéns!";
	if (score >= 750) return "💎 *JOIA RARA!* Acima de qualquer expectativa razoável!";
	if (score >= 700) return "👏 *INCRÍVEL!* Um resultado que impõe respeito em qualquer lugar!";
	if (score >= 650) return "✨ *BRILHANTE!* Você está muito bem servido, sem dúvidas!";
	if (score >= 600) return "👍 *MUITO BOM!* Acima da média e com muito potencial!";
	if (score >= 550) return "✅ *SÓLIDO!* Um resultado respeitável e equilibrado.";
	if (score >= 500) return "😊 *NA MÉDIA!* O famoso 'padrão brasileiro' de qualidade.";
	if (score >= 450) return "🙂 *ACEITÁVEL!* Não ganha medalha, mas também não passa vergonha.";
	if (score >= 400) return "😐 *OK.* Cumpre o que promete, sem grandes firulas.";
	if (score >= 350) return "📉 *UM POUCO ABAIXO.* Talvez seja o frio do consultório?";
	if (score >= 300) return "😬 *EITA.* O importante é o que importa, certo?";
	if (score >= 250) return "🔍 *ONDE ESTÁ?* Brincadeira! Mas uma lupinha ajudaria...";
	if (score >= 200) return "🤏 *COMPACTO!* Ideal para viagens, ocupa pouco espaço.";
	if (score >= 150) return "🧸 *FOFINHO!* Pelo menos é fácil de cuidar.";
	if (score >= 100) return "💀 *F NO CHAT.* A natureza esqueceu de passar na sua casa?";
	if (score >= 50) return "🐜 *FORMIGUINHA?* É... realmente... uma situação complicada.";
	return "🔬 *MICROSCÓPICO!* A ciência agradece por poder estudar algo tão minúsculo!";
}

/**
 * Extrai o 1º mention do comando (via message.mentions, args ou quoted)
 * @param {Object} message - Objeto da mensagem
 * @param {Array} args - Argumentos do comando
 * @returns {{ targetJid: string|null, targetText: string }}
 */
function extractFirstMention(message, args) {
	let targetJid = null;
	let targetText = "";

	const rawMentions =
		Array.isArray(message.mentions) && message.mentions.length > 0
			? message.mentions
			: Array.isArray(message.origin?.mentionedIds) && message.origin.mentionedIds.length > 0
				? message.origin.mentionedIds
				: [];

	if (rawMentions.length > 0) {
		targetJid = rawMentions[0];
	}

	const mentionArg = Array.isArray(args)
		? args.find((a) => typeof a === "string" && a.startsWith("@"))
		: null;

	if (mentionArg) {
		const cleanDigits = mentionArg.replace(/^@/, "").replace(/\D/g, "");
		if (!targetJid && cleanDigits.length >= 7) {
			targetJid = `${cleanDigits}@s.whatsapp.net`;
		}
		if (cleanDigits.length >= 7) {
			targetText = `@${cleanDigits}`;
		} else if (!targetJid) {
			targetText = mentionArg;
		}
	}

	if (!targetJid && !targetText) {
		const quotedParticipant =
			message.quotedParticipant ??
			message.origin?.quotedParticipant ??
			message.quotedMsg?.author ??
			message.origin?.quotedMsg?.author ??
			message.quotedMsg?.participant ??
			message.origin?.quotedMsg?.participant;
		if (quotedParticipant) {
			targetJid = quotedParticipant;
		}
	}

	if (targetJid && !targetText) {
		const cleanNum = targetJid.split("@")[0].replace(/\D/g, "");
		targetText = cleanNum ? `@${cleanNum}` : `@${targetJid.split("@")[0]}`;
	}

	return { targetJid, targetText };
}

/**
 * Gera as frases de introdução aleatórias
 * @param {string} userName - Nome do usuário
 * @param {string} [doctorName] - Nome do médico/doutor
 * @param {string} [targetText] - Menção ao usuário
 * @returns {string} - Frase combinada
 */
function generateFlavorText(userName, doctorName = "Dr. Raveno", targetText = null) {
	const a = INTRO_A[Math.floor(Math.random() * INTRO_A.length)]
		.replace("{pessoa}", `*${userName}*`)
		.replace("{doutor}", doctorName);
	const b = INTRO_B[Math.floor(Math.random() * INTRO_B.length)].replace("{doutor}", doctorName);
	const c = INTRO_C[Math.floor(Math.random() * INTRO_C.length)];

	if (targetText) {
		const mentionPhrases = [
			`Ah, você trouxe ${targetText} junto pra consulta?`,
			`${targetText}, pode ajudar a segurar aqui?`
		];
		const chosen = mentionPhrases[Math.floor(Math.random() * mentionPhrases.length)];
		return `${a}\n${chosen}\n${b}\n${c}`;
	}

	return `${a}\n${b}\n${c}`;
}

/**
 * Formata data para exibição
 * @param {number} timestamp - Timestamp em milissegundos
 * @returns {string} - Data formatada
 */
function formatDate(timestamp) {
	const date = new Date(timestamp);
	return date.toLocaleDateString("pt-BR", {
		day: "2-digit",
		month: "2-digit",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit"
	});
}

/**
 * Verifica se o usuário está em cooldown com base no lastUpdated salvo no banco
 * @param {string} groupId - ID do grupo
 * @param {string} userId - ID do usuário
 * @returns {Promise<Object>} - Status do cooldown e próxima data disponível
 */
async function checkCooldown(groupId, userId) {
	try {
		const row = await database.dbGet(
			dbName,
			`
      SELECT last_updated FROM pinto_scores
      WHERE group_id = ? AND user_id = ?
    `,
			[groupId, userId]
		);

		if (row && row.last_updated) {
			const now = Date.now();
			const lastUsed = row.last_updated;
			const cooldownMs = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

			if (now - lastUsed < cooldownMs) {
				const nextAvailable = new Date(lastUsed + cooldownMs);
				const timeUntil = nextAvailable - now;
				const daysUntil = Math.ceil(timeUntil / (24 * 60 * 60 * 1000));

				return {
					inCooldown: true,
					nextAvailable,
					daysUntil
				};
			}
		}
	} catch (error) {
		logger.error("Erro ao verificar cooldown:", error);
	}

	// Sem cooldown ativo
	return {
		inCooldown: false
	};
}

/**
 * Gera os resultados do comando !pinto
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} Mensagem de retorno
 */
async function pintoCommand(bot, message, args, group) {
	try {
		// Verifica se está em um grupo
		if (!message.group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "🍆 Esse jogo só rola em grupos!",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Obtém IDs e nome
		const groupId = message.group;
		const userId = message.author ?? message.authorAlt;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Fulano";

		// Verifica o cooldown baseado no lastUpdated salvo no banco
		const cooldownStatus = await checkCooldown(groupId, userId);

		if (cooldownStatus.inCooldown) {
			return new ReturnMessage({
				chatId: groupId,
				content: `⌛️ Calma, ${userName}! Você já fez sua medição recentemente.\n\nPróxima avaliação liberada em ${cooldownStatus.daysUntil} dia(s), no dia ${formatDate(cooldownStatus.nextAvailable)}.`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Gera os valores aleatórios base
		const baseFlaccid = generateRandomValue(MIN_FLACCID, MAX_FLACCID);
		let flaccid = baseFlaccid;
		let girth = generateRandomValue(MIN_GIRTH, MAX_GIRTH);
		const curvature = generateRandomValue(-30, 30);

		// Bônus para doadores (+1% por real doado, sem ultrapassar os máximos definidos)
		const donorTotal = await DonorBonusService.getDonorTotal(userId);
		let donorBonusText = "";
		let donorMultiplier = 1;
		if (donorTotal > 0) {
			donorMultiplier = 1 + donorTotal * 0.01;
			flaccid = Math.min(MAX_FLACCID, Math.round(flaccid * donorMultiplier * 10) / 10);
			girth = Math.min(MAX_GIRTH, Math.round(girth * donorMultiplier * 10) / 10);
			donorBonusText = `\n💎 *Benefício de Apoiador:* +${Math.round(donorTotal)}% de bônus estético aplicado!`;
		}

		// Gera o comprimento ereto usando o flácido original (antes do bônus) para o multiplicador contar apenas 1x
		const erect = generateErect(baseFlaccid, donorMultiplier);

		// Calcula o score com os valores finais
		const score = calculateScore(flaccid, erect, girth, curvature);

		const doctorName = getDoctorName(bot);

		// Obtém um comentário baseado no score
		const comment = getComment(score, doctorName);

		// Timestamp atual
		const currentTimestamp = Date.now();

		// Salva os resultados no banco de dados
		try {
			// Salva ou atualiza os dados do jogador para este grupo
			await database.dbRun(
				dbName,
				`
        INSERT INTO pinto_scores (group_id, user_id, user_name, flaccid, erect, girth, curvature, score, last_updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, user_id) DO UPDATE SET
          user_name = excluded.user_name,
          flaccid = excluded.flaccid,
          erect = excluded.erect,
          girth = excluded.girth,
          curvature = excluded.curvature,
          score = excluded.score,
          last_updated = excluded.last_updated
      `,
				[groupId, userId, userName, flaccid, erect, girth, curvature, score, currentTimestamp]
			);

			// Adiciona ao histórico geral
			await database.dbRun(
				dbName,
				`
        INSERT INTO pinto_history (group_id, user_id, user_name, flaccid, erect, girth, curvature, score, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
				[groupId, userId, userName, flaccid, erect, girth, curvature, score, currentTimestamp]
			);
		} catch (dbError) {
			logger.error("Erro ao salvar dados do jogo:", dbError);
			throw dbError; // Re-throw para cair no catch principal se falhar o banco
		}

		// Determina o texto descritivo da curvatura
		let curvatureText = "";
		const absCurvature = Math.abs(curvature);
		if (curvature >= -5 && curvature <= 5) {
			curvatureText = `${absCurvature.toFixed(1)}°, retinho!`;
		} else if (curvature < -5) {
			curvatureText = `${absCurvature.toFixed(1)}°, torto para esquerda`;
		} else {
			curvatureText = `${absCurvature.toFixed(1)}°, torto para direita`;
		}

		// Determina menção
		const { targetJid, targetText } = extractFirstMention(message, args);

		// Prepara a mensagem de resposta
		const flavorText = generateFlavorText(userName, doctorName, targetText);
		const response =
			`${flavorText}\n\n` +
			`• *Comprimento Flácido:* ${flaccid.toFixed(1)} cm\n` +
			`• *Comprimento Ereto:* ${erect.toFixed(1)} cm\n` +
			`• *Circunferência:* ${girth.toFixed(1)} cm\n` +
			`• *Curvatura:* ${curvatureText}\n` +
			`• *Score:* _${score} pontos_${donorBonusText}\n\n` +
			`${comment}\n\n` +
			`> Volta daqui a ${COOLDOWN_DAYS} dias pra medir de novo!`;

		const mentionsList = targetJid ? [targetJid] : [];

		return new ReturnMessage({
			chatId: groupId,
			content: response,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin,
				mentions: mentionsList
			}
		});
	} catch (error) {
		logger.error("Erro no comando de pinto:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Deu ruim na medição. Tenta de novo em instantes!",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Mostra o ranking do jogo Pinto
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} Mensagem de retorno
 */
async function pintoRankingCommand(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroup(bot, message, group, {
			featureName: "o ranking do jogo"
		});
		if (errorResponse) return errorResponse;

		const groupId = targetGroup.id;

		// Obtém o ranking do banco de dados
		const topPlayers = await database.dbAll(
			dbName,
			`
      SELECT user_id, user_name, score
      FROM pinto_scores
      WHERE group_id = ?
      ORDER BY score DESC
      LIMIT 10
    `,
			[groupId]
		);

		if (topPlayers.length === 0) {
			return new ReturnMessage({
				chatId,
				content: `🏆 Ninguém colocou o tamanho na mesa no grupo *${targetGroup.name || targetGroup.id}* ainda. Manda um \`!pinto\` pra estrear!`
			});
		}

		// Prepara a mensagem de ranking
		let rankingMessage = `🍆 *Ranking do Tamanho - ${targetGroup.name || "Grupo"}*\n\n`;

		topPlayers.forEach((player, index) => {
			const medal = index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `${index + 1}.`;
			rankingMessage += `${medal} ${player.user_name}: ${player.score} pontos\n`;
		});

		// Verifica a posição do usuário se ele não estiver no top 10
		const userId = message.author ?? message.authorAlt;
		const userInTop10 = topPlayers.some((p) => p.user_id === userId);

		if (!userInTop10) {
			const userScore = await database.dbGet(
				dbName,
				`
        SELECT score FROM pinto_scores
        WHERE group_id = ? AND user_id = ?
      `,
				[groupId, userId]
			);

			if (userScore) {
				const betterPlayers = await database.dbGet(
					dbName,
					`
          SELECT COUNT(*) as count FROM pinto_scores
          WHERE group_id = ? AND score > ?
        `,
					[groupId, userScore.score]
				);

				const rank = betterPlayers.count + 1;
				rankingMessage += `
...

`;
				rankingMessage += `${rank}. Você: ${userScore.score} pontos`;
			}
		}

		return new ReturnMessage({
			chatId: groupId,
			content: rankingMessage
		});
	} catch (error) {
		logger.error("Erro ao mostrar ranking do jogo:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Falha ao carregar o ranking. Tenta de novo mais tarde!"
		});
	}
}

/**
 * Reseta os dados do jogo Pinto para um grupo específico
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage[]>} Array de mensagens de retorno
 */
async function pintoResetCommand(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroupAndAdmin(bot, message, group, {
			featureName: "os dados do jogo"
		});
		if (errorResponse) return [errorResponse];

		const groupId = targetGroup.id;

		// Verifica quantos jogadores existem antes de deletar
		const countResult = await database.dbGet(
			dbName,
			`
      SELECT COUNT(*) as count FROM pinto_scores WHERE group_id = ?
    `,
			[groupId]
		);

		const numJogadores = countResult ? countResult.count : 0;

		// Verifica se há dados para este grupo
		if (numJogadores === 0) {
			return [
				new ReturnMessage({
					chatId,
					content: `⚠️ Sem histórico de medições pro grupo *${targetGroup.name || targetGroup.id}*.`,
					options: {
						quotedMessageId: message.origin?.id?._serialized,
						goReply: message.origin
					}
				})
			];
		}

		// Obtém o ranking atual antes de resetar
		const rankingMessage = await pintoRankingCommand(bot, message, args, targetGroup);
		if (rankingMessage && rankingMessage.chatId !== chatId) {
			rankingMessage.chatId = chatId;
		}

		// Reseta os dados do grupo (Scores)
		await database.dbRun(
			dbName,
			`
      DELETE FROM pinto_scores WHERE group_id = ?
    `,
			[groupId]
		);

		// Retorna mensagens
		return [
			rankingMessage,
			new ReturnMessage({
				chatId,
				content: `🔄 *Ranking do Tamanho Zerado*\n\nHistórico removido para ${numJogadores} jogador(es) do grupo *${targetGroup.name || targetGroup.id}*.\n\nO ranking acima registra a foto final antes do reset.`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			})
		];
	} catch (error) {
		logger.error("Erro ao resetar dados do jogo:", error);

		return [
			new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Falha ao resetar o ranking. Tenta de novo!"
			})
		];
	}
}

// ============================================================================
// JOGO !XERECA — avaliação do órgão feminino, mesmo esquema do !pinto
// ============================================================================

const XERECA_MIN_PROF = 2.0; // cm
const XERECA_MAX_PROF = 20.0; // cm
const XERECA_MIN_ABERTURA = 20; // mm
const XERECA_MAX_ABERTURA = 50; // mm
const XERECA_MAX_UMIDADE = 100; // %
const XERECA_MAX_FORMATO = 10; // nível 1 a 10
const XERECA_MAX_SCORE = 1000;
const XERECA_COOLDOWN_DAYS = 3; // 3 dias de cooldown

/**
 * Palavras que descrevem o formato do órgão. Não afetam o score —
 * são puramente flavor. O score usa apenas o nível numérico (1 a 10).
 */
const XERECA_FORMATOS = [
	"Discreto",
	"Proeminente",
	"Assimétrico",
	"Simétrico",
	"Volumoso",
	"Alongado",
	"Compacto",
	"Curvado pra cima",
	"Curvado pra baixo",
	"Em arco suave",
	"Bulboso",
	"Esguio e fininho",
	"Robusto",
	"Minimalista",
	"Escultural",
	"Arquitetônico",
	"Duplo",
	"Trino",
	"Com rebordo",
	"Em pétala"
];

/**
 * Palavras de cor, combinadas ao formato com 50% de chance.
 * Também não afetam o score.
 */
const XERECA_CORES = [
	"rosado",
	"rosado-claro",
	"arroxeado",
	"avermelhado",
	"tom de ameixa",
	"tom de morango",
	"cor de pêssego",
	"vinho",
	"ruborizado",
	"carmim intenso"
];

/**
 * Calcula o score do !xereca (máx. 1000 pontos).
 * Profundidade: maior = mais ponto. Abertura: menor = mais ponto.
 * Umidade: maior = mais ponto. Formato (nível 1-10): maior = mais ponto.
 * @param {number} profundidade - Profundidade em cm (2 a 20)
 * @param {number} abertura - Abertura em mm (20 a 50)
 * @param {number} umidade - Umidade em % (0 a 100)
 * @param {number} formatoNivel - Nível de formato (1 a 10)
 * @returns {number} - Score calculado (0 a 1000)
 */
function calculateXerecaScore(profundidade, abertura, umidade, formatoNivel) {
	// Normaliza os valores (0 a 1)
	const normProf = (profundidade - XERECA_MIN_PROF) / (XERECA_MAX_PROF - XERECA_MIN_PROF);
	// Abertura normalizada invertida: 20mm vale 1, 50mm vale 0
	const normAbertura =
		1 - (abertura - XERECA_MIN_ABERTURA) / (XERECA_MAX_ABERTURA - XERECA_MIN_ABERTURA);
	const normUmidade = umidade / XERECA_MAX_UMIDADE;
	const normFormato = (formatoNivel - 1) / (XERECA_MAX_FORMATO - 1);

	// Média ponderada (profundidade pesa mais)
	const weightedAvg = normProf * 0.35 + normAbertura * 0.25 + normUmidade * 0.2 + normFormato * 0.2;

	return Math.round(weightedAvg * XERECA_MAX_SCORE);
}

/**
 * Sorteia o formato: nível numérico (1 a 10, entra no score) e uma
 * descrição em palavras (não afeta o score). Com 50% de chance,
 * combina formato + cor (ex.: "Volumoso, tom de ameixa").
 * @returns {{ nivel: number, texto: string }}
 */
function generateXerecaFormato() {
	const nivel = Math.floor(Math.random() * XERECA_MAX_FORMATO) + 1;
	let texto = XERECA_FORMATOS[Math.floor(Math.random() * XERECA_FORMATOS.length)];
	if (Math.random() < 0.5) {
		const cor = XERECA_CORES[Math.floor(Math.random() * XERECA_CORES.length)];
		texto += `, ${cor}`;
	}
	return { nivel, texto };
}

const XERECA_INTRO_A = [
	"Olá {pessoa}, seja bem-vindo(a) ao consultório ginecológico da {doutora}! 🩺",
	"Entre, {pessoa}, pode fechar a porta e relaxar. Exame rápido! 🛋️",
	"{pessoa}, que bom te ver por aqui! A {doutora} já separou a prancha. 🦩",
	"Bom dia, {pessoa}! Pronto(a) para o check-up de rotina? 📝",
	"Ora ora, se não é o(a) {pessoa}. Veio finalmente mostrar a mercadoria? 🔍",
	"Saudações, {pessoa}! O {doutor} vai fazer a eco do dia. 🎩",
	"Oi {pessoa}, hoje o dia é de ultrassom com toque de qualidade. 💉",
	"{pessoa}, você de novo? Veio ver se cresceu? 🔄",
	"Bem-vindo(a) à clínica da {doutora}, {pessoa}! Deita aí na maca. ✨",
	"Olha só quem apareceu... Pode ir tirando a roupa, {pessoa}. 🚪",
	"Sente-se, {pessoa}. O estetoscópio já está quente (é de borracha mesmo). 🩱",
	"Preparado(a) para o veredito, {pessoa}? A ciência não mente! 🔬",
	"Finalmente você criou coragem, {pessoa}! Vamos ao que interessa. 🧪",
	"{pessoa}, já vi de tudo neste consultório. Mas confio, nunca é demais ver. 🏥",
	"Aproxime-se, {pessoa}. Vamos medir com o calibrador de precisão. 📏"
];

const XERECA_INTRO_B = [
	"Hmm, vejo que hoje o dia está... 'fértil' por aqui. 🌡️",
	"Nossa, parece que alguém veio bem preparada para a avaliação! 😋",
	"Interessante... A anatomia me parece bem peculiar. 📐",
	"Pelos meus cálculos iniciais, temos algo digno de nota aqui. 📊",
	"Rapaz, a genética é mesmo uma caixa de surpresas... 🎁",
	"Calma, deixe-me ajustar meus óculos... Agora sim. 👓",
	"É... Digamos que eu esperava algo diferente, mas vamos prosseguir. 😶",
	"Uau! Acho que o café de hoje foi forte demais. ☕",
	"Sinto uma energia... úmida vindo desta direção. 💧",
	"O clima esquentou de repente ou é impressão minha? 🔥",
	"De acordo com os manuais de anatomia, isso aqui é raro... 📚",
	"Mantenha a calma. O {doutor} é profissional. 🧤",
	"Sempre fico surpreso com o que encontro nesta profissão... 😮",
	"Tudo bem, respire fundo. O processo de medição vai começar. ⏱️",
	"Já pedi a maca extra? Essa aqui pede reforço. 🛏️"
];

const XERECA_INTRO_C = [
	"Vamos lá, posição para a medição oficial. 📋",
	"Iniciando o escaneamento biométrico em 3... 2... 1... 📡",
	"Vou usar o paquímetro digital de precisão para não haver erros. 🛠️",
	"Não se mova! Qualquer milímetro faz diferença no score final. 🎯",
	"Pronto, agora relaxe enquanto o sistema processa os dados. 💾",
	"Certo, já anotei os valores preliminares. Vamos ao cálculo! ✍️",
	"O resultado vai te surpreender (ou não). 🎰",
	"Lembrando que tamanho não é documento, mas o score é! 🏆",
	"A ciência é absoluta. Veja o que descobrimos: 🧬",
	"Terminei a inspeção visual. Agora, os números frios e calculistas: 🔢",
	"Interessante... Muito interessante mesmo. Veja só: 🧐",
	"Não precisa ficar vermelho(a)! Os dados são confidenciais. 🤫",
	"Segura a emoção que lá vem o resultado! 🎢",
	"Depois de cruzar os dados com o IBGE, chegamos a isto: 🌍",
	"Prontinho! O laudo médico está saindo do forno: 🍞"
];

/**
 * Retorna o nome da doutora para o jogo, usando o nome personalizado do bot se definido.
 * @param {Object} bot - Instância do bot
 * @returns {string} - Nome da doutora (ex: "Dra. Ravena")
 */
function getDoutoraName(bot) {
	if (!bot?.nomeExibir) return "Dra. Ravena";
	const nome = bot.nomeExibir.trim();
	if (/^dra?[a-z]?\./i.test(nome)) {
		return nome;
	}
	return `Dra. ${nome}`;
}

/**
 * Gera comentário humorístico baseado no score do !xereca
 * @param {number} score - Score calculado
 * @param {string} [doutoraName] - Nome da doutora
 * @returns {string} - Comentário engraçado
 */
function getXerecaComment(score, doutoraName = "Dra. Ravena") {
	if (score >= 950)
		return "🌋 *SUPERNOVA GINECOLÓGICA!* A {doutora} já anotou nos anais da medicina!";
	if (score >= 900) return "👑 *IMPERATRIZ!* Este órgão merece trono e coroa!";
	if (score >= 850)
		return "🔥 *LENDÁRIA!* As lendas urbanas falavam de algo assim, mas eu não acreditava!";
	if (score >= 800)
		return "⚡ *ESPECULAR!* O {doutor} pediu para arquivar o laudo no mural de destaque!";
	if (score >= 750) return "💎 *JOIA RARA!* Acima de qualquer expectativa razoável!";
	if (score >= 700)
		return "👏 *INCRÍVEL!* Um resultado que impõe respeito em qualquer consultório!";
	if (score >= 650) return "✨ *BRILHANTE!* Você está muito bem servida, sem dúvidas!";
	if (score >= 600) return "👍 *MUITO BOM!* Acima da média e com muito potencial!";
	if (score >= 550) return "✅ *SÓLIDO!* Um resultado respeitável e equilibrado.";
	if (score >= 500) return "😊 *NA MÉDIA!* O famoso 'padrão brasileiro' de qualidade.";
	if (score >= 450) return "🙂 *ACEITÁVEL!* Não ganha medalha, mas também não passa vergonha.";
	if (score >= 400) return "😐 *OK.* Cumpre o que promete, sem grandes firulas.";
	if (score >= 350) return "📉 *UM POUCO ABAIXO.* Talvez seja o frio do consultório?";
	if (score >= 300) return "😬 *EITA.* O importante é o que importa, certo?";
	if (score >= 250) return "🔍 *ONDE ESTÁ?* Brincadeira! Mas uma lupinha ajudaria...";
	if (score >= 200) return "🤏 *DISCRETO!* Ideal para quem gosta de mistério.";
	if (score >= 150) return "🧸 *FOFINHO!* Pelo menos é fácil de cuidar.";
	if (score >= 100) return "💀 *F NO CHAT.* A natureza esqueceu de passar na sua casa?";
	if (score >= 50) return "🐜 *MICROSCÓPICO?* É... realmente... uma situação complicada.";
	return "🔬 *ACHADO ARQUEOLÓGICO!* A ciência agradece por poder estudar algo tão raro!";
}

/**
 * Verifica se o usuário está em cooldown do !xereca com base no lastUpdated salvo no banco
 * @param {string} groupId - ID do grupo
 * @param {string} userId - ID do usuário
 * @returns {Promise<Object>} - Status do cooldown e próxima data disponível
 */
async function checkXerecaCooldown(groupId, userId) {
	try {
		const row = await database.dbGet(
			dbName,
			`
      SELECT last_updated FROM xereca_scores
      WHERE group_id = ? AND user_id = ?
    `,
			[groupId, userId]
		);

		if (row && row.last_updated) {
			const now = Date.now();
			const lastUsed = row.last_updated;
			const cooldownMs = XERECA_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

			if (now - lastUsed < cooldownMs) {
				const nextAvailable = new Date(lastUsed + cooldownMs);
				const timeUntil = nextAvailable - now;
				const daysUntil = Math.ceil(timeUntil / (24 * 60 * 60 * 1000));

				return {
					inCooldown: true,
					nextAvailable,
					daysUntil
				};
			}
		}
	} catch (error) {
		logger.error("Erro ao verificar cooldown do xereca:", error);
	}

	// Sem cooldown ativo
	return {
		inCooldown: false
	};
}

/**
 * Gera as frases de introdução aleatórias do !xereca
 * @param {string} userName - Nome do usuário
 * @param {string} [doutoraName] - Nome da doutora
 * @param {string} [targetText] - Menção ao usuário
 * @returns {string} - Frase combinada
 */
function generateXerecaFlavorText(userName, doutoraName = "Dra. Ravena", targetText = null) {
	const a = XERECA_INTRO_A[Math.floor(Math.random() * XERECA_INTRO_A.length)]
		.replace("{pessoa}", `*${userName}*`)
		.replace("{doutora}", doutoraName)
		.replace("{doutor}", doutoraName);
	const b = XERECA_INTRO_B[Math.floor(Math.random() * XERECA_INTRO_B.length)]
		.replace("{doutor}", doutoraName)
		.replace("{doutora}", doutoraName);
	const c = XERECA_INTRO_C[Math.floor(Math.random() * XERECA_INTRO_C.length)];

	if (targetText) {
		const mentionPhrases = [
			`Ah, você trouxe ${targetText} junto pra consulta?`,
			`${targetText}, pode ajudar a segurar a prancha aqui?`
		];
		const chosen = mentionPhrases[Math.floor(Math.random() * mentionPhrases.length)];
		return `${a}\n${chosen}\n${b}\n${c}`;
	}

	return `${a}\n${b}\n${c}`;
}

/**
 * Gera os resultados do comando !xereca
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} Mensagem de retorno
 */
async function xerecaCommand(bot, message, args, group) {
	try {
		// Verifica se está em um grupo
		if (!message.group) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "no_group" });
			return new ReturnMessage({
				chatId: message.author,
				content: "🌸 Esse jogo só rola em grupos!",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Obtém IDs e nome
		const groupId = message.group;
		const userId = message.author ?? message.authorAlt;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Fulana";

		// Verifica o cooldown baseado no lastUpdated salvo no banco
		const cooldownStatus = await checkXerecaCooldown(groupId, userId);

		if (cooldownStatus.inCooldown) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "cooldown" });
			return new ReturnMessage({
				chatId: groupId,
				content: `⌛️ Calma, ${userName}! Você já fez sua avaliação recentemente.\n\nPróxima consulta liberada em ${cooldownStatus.daysUntil} dia(s), no dia ${formatDate(cooldownStatus.nextAvailable)}.`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Gera os valores aleatórios base
		const profundidade = generateRandomValue(XERECA_MIN_PROF, XERECA_MAX_PROF);
		const abertura =
			Math.floor(Math.random() * (XERECA_MAX_ABERTURA - XERECA_MIN_ABERTURA + 1)) +
			XERECA_MIN_ABERTURA;
		const umidade = Math.floor(Math.random() * (XERECA_MAX_UMIDADE + 1));
		const formato = generateXerecaFormato();

		// Bônus para doadores (+1% por real doado, sem ultrapassar os extremos):
		// profundidade e umidade sobem até o teto; abertura desce até o mínimo
		const donorTotal = await DonorBonusService.getDonorTotal(userId);
		let donorBonusText = "";
		let donorMultiplier = 1;
		let finalProfundidade = profundidade;
		let finalAbertura = abertura;
		let finalUmidade = umidade;
		if (donorTotal > 0) {
			donorMultiplier = 1 + donorTotal * 0.01;
			finalProfundidade = Math.min(
				XERECA_MAX_PROF,
				Math.round(profundidade * donorMultiplier * 10) / 10
			);
			finalUmidade = Math.min(XERECA_MAX_UMIDADE, Math.round(umidade * donorMultiplier));
			finalAbertura = Math.max(XERECA_MIN_ABERTURA, Math.round(abertura / donorMultiplier));
			donorBonusText = `\n💎 *Benefício de Apoiador:* +${Math.round(donorTotal)}% de bônus estético aplicado!`;
		}

		// Calcula o score com os valores finais
		const score = calculateXerecaScore(
			finalProfundidade,
			finalAbertura,
			finalUmidade,
			formato.nivel
		);

		telemetry.setAttrs({
			"ravena.xereca.score": score,
			"ravena.xereca.formato_nivel": formato.nivel,
			"ravena.xereca.donor_bonus_pct": Math.round(donorTotal)
		});

		const doutoraName = getDoutoraName(bot);

		// Obtém um comentário baseado no score
		const comment = getXerecaComment(score, doutoraName).replace("{doutor}", doutoraName);

		// Timestamp atual
		const currentTimestamp = Date.now();

		// Salva os resultados no banco de dados
		try {
			// Salva ou atualiza os dados da jogadora para este grupo
			await database.dbRun(
				dbName,
				`
        INSERT INTO xereca_scores (group_id, user_id, user_name, profundidade, abertura, umidade, formato_nivel, formato_texto, score, last_updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, user_id) DO UPDATE SET
          user_name = excluded.user_name,
          profundidade = excluded.profundidade,
          abertura = excluded.abertura,
          umidade = excluded.umidade,
          formato_nivel = excluded.formato_nivel,
          formato_texto = excluded.formato_texto,
          score = excluded.score,
          last_updated = excluded.last_updated
      `,
				[
					groupId,
					userId,
					userName,
					finalProfundidade,
					finalAbertura,
					finalUmidade,
					formato.nivel,
					formato.texto,
					score,
					currentTimestamp
				]
			);

			// Adiciona ao histórico geral
			await database.dbRun(
				dbName,
				`
        INSERT INTO xereca_history (group_id, user_id, user_name, profundidade, abertura, umidade, formato_nivel, formato_texto, score, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
				[
					groupId,
					userId,
					userName,
					finalProfundidade,
					finalAbertura,
					finalUmidade,
					formato.nivel,
					formato.texto,
					score,
					currentTimestamp
				]
			);
		} catch (dbError) {
			logger.error("Erro ao salvar dados do jogo xereca:", dbError);
			telemetry.recordError(undefined, dbError);
			throw dbError; // Re-throw para cair no catch principal se falhar o banco
		}

		// Determina menção
		const { targetJid, targetText } = extractFirstMention(message, args);

		// Prepara a mensagem de resposta
		const flavorText = generateXerecaFlavorText(userName, doutoraName, targetText);
		const response =
			`${flavorText}\n\n` +
			`• *Profundidade:* ${finalProfundidade.toFixed(1)} cm\n` +
			`• *Abertura:* ${finalAbertura} mm\n` +
			`• *Umidade:* ${finalUmidade}%\n` +
			`• *Formato:* ${formato.texto} (nível ${formato.nivel}/${XERECA_MAX_FORMATO})\n` +
			`• *Score:* _${score} pontos_${donorBonusText}\n\n` +
			`${comment}\n\n` +
			`> Volta daqui a ${XERECA_COOLDOWN_DAYS} dias pra se consultar de novo!`;

		const mentionsList = targetJid ? [targetJid] : [];

		return new ReturnMessage({
			chatId: groupId,
			content: response,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin,
				mentions: mentionsList
			}
		});
	} catch (error) {
		logger.error("Erro no comando xereca:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Deu ruim na consulta. Tenta de novo em instantes!",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Mostra o ranking do jogo Xereca
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage>} Mensagem de retorno
 */
async function xerecaRankingCommand(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroup(bot, message, group, {
			featureName: "o ranking do jogo"
		});
		if (errorResponse) return errorResponse;

		const groupId = targetGroup.id;

		// Obtém o ranking do banco de dados
		const topPlayers = await database.dbAll(
			dbName,
			`
      SELECT user_id, user_name, score
      FROM xereca_scores
      WHERE group_id = ?
      ORDER BY score DESC
      LIMIT 10
    `,
			[groupId]
		);

		if (topPlayers.length === 0) {
			return new ReturnMessage({
				chatId,
				content: `🏆 Ninguém colocou o formato na mesa no grupo *${targetGroup.name || targetGroup.id}* ainda. Manda um \`!xereca\` pra estrear!`
			});
		}

		// Prepara a mensagem de ranking
		let rankingMessage = `🌸 *Ranking da Xereca - ${targetGroup.name || "Grupo"}*\n\n`;

		topPlayers.forEach((player, index) => {
			const medal = index === 0 ? "🥇" : index === 1 ? "🥈" : index === 2 ? "🥉" : `${index + 1}.`;
			rankingMessage += `${medal} ${player.user_name}: ${player.score} pontos\n`;
		});

		// Verifica a posição do usuário se ele não estiver no top 10
		const userId = message.author ?? message.authorAlt;
		const userInTop10 = topPlayers.some((p) => p.user_id === userId);

		if (!userInTop10) {
			const userScore = await database.dbGet(
				dbName,
				`
        SELECT score FROM xereca_scores
        WHERE group_id = ? AND user_id = ?
      `,
				[groupId, userId]
			);

			if (userScore) {
				const betterPlayers = await database.dbGet(
					dbName,
					`
          SELECT COUNT(*) as count FROM xereca_scores
          WHERE group_id = ? AND score > ?
        `,
					[groupId, userScore.score]
				);

				const rank = betterPlayers.count + 1;
				rankingMessage += `\n...\n\n${rank}. Você: ${userScore.score} pontos`;
			}
		}

		return new ReturnMessage({
			chatId: groupId,
			content: rankingMessage
		});
	} catch (error) {
		logger.error("Erro ao mostrar ranking do jogo xereca:", error);

		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Falha ao carregar o ranking. Tenta de novo mais tarde!"
		});
	}
}

/**
 * Reseta os dados do jogo Xereca para um grupo específico
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage[]>} Array de mensagens de retorno
 */
async function xerecaResetCommand(bot, message, args, group) {
	try {
		const {
			targetGroup,
			responseChatId: chatId,
			errorResponse
		} = await GroupContextHelper.resolveGroupAndAdmin(bot, message, group, {
			featureName: "os dados do jogo"
		});
		if (errorResponse) return [errorResponse];

		const groupId = targetGroup.id;

		// Verifica quantas jogadoras existem antes de deletar
		const countResult = await database.dbGet(
			dbName,
			`
      SELECT COUNT(*) as count FROM xereca_scores WHERE group_id = ?
    `,
			[groupId]
		);

		const numJogadoras = countResult ? countResult.count : 0;

		// Verifica se há dados para este grupo
		if (numJogadoras === 0) {
			return [
				new ReturnMessage({
					chatId,
					content: `⚠️ Sem histórico de avaliações pro grupo *${targetGroup.name || targetGroup.id}*.`,
					options: {
						quotedMessageId: message.origin?.id?._serialized,
						goReply: message.origin
					}
				})
			];
		}

		// Obtém o ranking atual antes de resetar
		const rankingMessage = await xerecaRankingCommand(bot, message, args, targetGroup);
		if (rankingMessage && rankingMessage.chatId !== chatId) {
			rankingMessage.chatId = chatId;
		}

		// Reseta os dados do grupo (Scores)
		await database.dbRun(
			dbName,
			`
      DELETE FROM xereca_scores WHERE group_id = ?
    `,
			[groupId]
		);

		// Retorna mensagens
		return [
			rankingMessage,
			new ReturnMessage({
				chatId,
				content: `🔄 *Ranking da Xereca Zerado*\n\nHistórico removido para ${numJogadoras} jogadora(s) do grupo *${targetGroup.name || targetGroup.id}*.

O ranking acima registra a foto final antes do reset.`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			})
		];
	} catch (error) {
		logger.error("Erro ao resetar dados do jogo xereca:", error);

		return [
			new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Falha ao resetar o ranking. Tenta de novo!"
			})
		];
	}
}

// Criar array de comandos usando a classe Command
const commands = [
	new Command({
		name: "pinto",
		description: "Gera uma avaliação de tamanho aleatória",
		category: "jogos",
		cooldown: 20, // O cooldown é controlado internamente pelo lastUpdated
		reactions: {
			before: "📏",
			after: "🍆",
			error: "❌"
		},
		method: pintoCommand
	}),

	new Command({
		name: "pinto-ranking",
		description: "Mostra o ranking do jogo",
		category: "jogos",
		cooldown: 30,
		reactions: {
			after: "🏆",
			error: "❌"
		},
		method: pintoRankingCommand
	}),

	new Command({
		name: "pinto-reset",
		description: "Reseta os dados do jogo para este grupo",
		category: "jogos",
		adminOnly: true,
		cooldown: 60,
		reactions: {
			after: "🔄",
			error: "❌"
		},
		method: pintoResetCommand
	}),

	new Command({
		name: "xereca",
		description: "Gera uma avaliação ginecológica aleatória",
		category: "jogos",
		cooldown: 20, // O cooldown é controlado internamente pelo lastUpdated
		reactions: {
			before: "🩺",
			after: "🌸",
			error: "❌"
		},
		method: xerecaCommand
	}),

	new Command({
		name: "xereca-ranking",
		description: "Mostra o ranking do jogo da xereca",
		category: "jogos",
		cooldown: 30,
		reactions: {
			after: "🏆",
			error: "❌"
		},
		method: xerecaRankingCommand
	}),

	new Command({
		name: "xereca-reset",
		description: "Reseta os dados do jogo da xereca para este grupo",
		category: "jogos",
		adminOnly: true,
		cooldown: 60,
		reactions: {
			after: "🔄",
			error: "❌"
		},
		method: xerecaResetCommand
	})
];

const helper = {
	about: "Brincadeira de medição diária de tamanho com ranking cômico do grupo",
	implementation:
		"Gera tamanho randômico por algoritmo diário determinístico por usuário, com mensagens de humor e ranking SQLite",
	tags: "pinto,tamanho,ranking,zoeira,brincadeira,diversao",
	cmds: [
		{
			cmd: "!pinto",
			desc: "Mede seu tamanho do dia e exibe seu resultado",
			usage: ["!pinto"],
			category: "zoeira"
		},
		{
			cmd: "!pinto-ranking",
			desc: "Exibe o ranking dos maiores e menores tamanhos do grupo",
			usage: ["!pinto-ranking"],
			category: "zoeira"
		},
		{
			cmd: "!pinto-reset",
			desc: "Reseta os registros do jogo no grupo (Apenas Administradores)",
			usage: ["!pinto-reset"],
			category: "zoeira"
		},
		{
			cmd: "!xereca",
			desc: "Mede profundidade, abertura, umidade e formato do dia e exibe o resultado",
			usage: ["!xereca"],
			category: "zoeira"
		},
		{
			cmd: "!xereca-ranking",
			desc: "Exibe o ranking das melhores xerecas do grupo",
			usage: ["!xereca-ranking"],
			category: "zoeira"
		},
		{
			cmd: "!xereca-reset",
			desc: "Reseta os registros do jogo da xereca no grupo (Apenas Administradores)",
			usage: ["!xereca-reset"],
			category: "zoeira"
		}
	]
};

/**
 * Obtém o ranking semanal do PintoGame para o resumo semanal
 * @param {number} sinceMs
 * @returns {Promise<Array<Object>>}
 */
async function getWeeklyPintoStats(sinceMs) {
	try {
		const rows = await database.dbAll(
			dbName,
			`SELECT user_id,
			        MAX(user_name) as user_name,
			        MAX(erect) as erect,
			        MAX(score) as score
			 FROM pinto_history
			 WHERE timestamp >= ?
			   AND user_id NOT LIKE 'user_%'
			   AND user_id NOT IN ('user1', 'user2', '5511999999999@s.whatsapp.net')
			   AND user_id NOT LIKE 'user%@s.whatsapp.net'
			   AND group_id != '123@g.us'
			   AND group_id NOT LIKE 'test_%'
			   AND group_id != 'group1'
			   AND group_id NOT LIKE 'grp%'
			   AND group_id != 'SEU_GROUP_ID_AQUI@g.us'
			 GROUP BY user_id
			 ORDER BY score DESC, erect DESC
			 LIMIT 10`,
			[sinceMs]
		);
		const smallestRow = await database.dbGet(
			dbName,
			`SELECT user_id,
			        MAX(user_name) as user_name,
			        MIN(erect) as erect
			 FROM pinto_history
			 WHERE timestamp >= ?
			   AND user_id NOT LIKE 'user_%'
			   AND user_id NOT IN ('user1', 'user2', '5511999999999@s.whatsapp.net')
			   AND erect > 0
			 GROUP BY user_id
			 ORDER BY erect ASC
			 LIMIT 1`,
			[sinceMs]
		);
		const result = (rows || []).map((r) => ({
			user_id: r.user_id,
			user_name: r.user_name || "Jogador",
			erect: Number(r.erect) || 0,
			score: Number(r.score) || 0
		}));
		if (smallestRow && Number(smallestRow.erect) > 0) {
			result.smallest = {
				user_name: smallestRow.user_name || "Jogador",
				erect: Number(smallestRow.erect) || 0
			};
		}
		return result;
	} catch (error) {
		logger.error("Erro ao buscar estatísticas semanais do PintoGame:", error);
		return [];
	}
}

module.exports = {
	helper,
	commands,
	getWeeklyPintoStats,
	calculateScore,
	getComment,
	generateErect,
	MIN_ERECT,
	BASE_MAX_ERECT,
	MAX_ERECT,
	TOP_TIER_CHANCE,
	MAX_SCORE,
	// Xereca
	calculateXerecaScore,
	getXerecaComment,
	generateXerecaFormato,
	XERECA_MIN_PROF,
	XERECA_MAX_PROF,
	XERECA_MIN_ABERTURA,
	XERECA_MAX_ABERTURA,
	XERECA_MAX_UMIDADE,
	XERECA_MAX_FORMATO,
	XERECA_MAX_SCORE,
	XERECA_FORMATOS,
	XERECA_CORES
};
