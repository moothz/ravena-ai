/**
 * BichoGame.js
 *
 * Comandos do Jogo do Bicho na Ravena:
 * !bicho <modalidade/palpite> <valor> [cabeca|cercado] - Fazer aposta
 * !bicho-info - Horários, chances, cotações e retorno
 * !bicho tabela - Tabela oficial dos 25 bichos e dezenas
 * !bicho apostas - Minhas apostas abertas e histórico
 * !bicho resultado - Último resultado sorteado
 * O resultado diário é anunciado no GRUPO_ANUNCIOS (BichoService.broadcastDrawResult)
 */
"use strict";

const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const BichoService = require("../services/BichoService");
const { ANIMALS } = require("../services/bichoRules");

const bichoService = BichoService.getInstance();

/** Sem chatId o bot descarta a resposta ("Sem ReturnMessages válidas") e só fica a reação. */
function replyTo(message) {
	return {
		chatId: message.group ?? message.author,
		options: { quotedMessageId: message.origin?.id?._serialized }
	};
}

async function handleBicho(bot, message, args, group) {
	const userId = message.author;
	const userName = message.authorName;
	const groupId = message.group;

	// Sem argumentos: ajuda e status
	if (!args || args.length === 0) {
		const config = await bichoService.getConfig();
		const lastDraw = await bichoService.getLastDraw();
		const { drawDate, isToday } = bichoService.calculateTargetDrawDate(config);

		let txt = `🎲 *JOGO DO BICHO — RAVENA* 🎲\n\n`;
		txt += `Aposte em Runas (ᚱ) e concorra na extração oficial das *${String(config.drawHour).padStart(2, "0")}:${String(config.drawMinute).padStart(2, "0")} BRT*!\n\n`;
		txt += `📅 *Próximo sorteio:* ${bichoService.formatDrawDate(drawDate)} ${isToday ? "(Hoje)" : "(Amanhã)"}\n`;
		txt += `⏰ *Apostas encerram às:* ${String(config.cutoffHour).padStart(2, "0")}:${String(config.cutoffMinute).padStart(2, "0")} BRT\n`;
		txt += `💰 *Aposta:* ${config.minBet.toLocaleString("pt-BR")} ᚱ a ${config.maxBet.toLocaleString("pt-BR")} ᚱ (Teto: ${(config.maxBet * config.maxPayoutMultiplier).toLocaleString("pt-BR")} ᚱ)\n\n`;
		txt += `📋 *Como Apostar:*\n`;
		txt += `• \`!bicho <bicho> <valor>\` (ex: \`!bicho jacare 1000\`)\n`;
		txt += `• \`!bicho dezena <00-99> <valor>\` (ex: \`!bicho dezena 42 2000\`)\n`;
		txt += `• \`!bicho centena <000-999> <valor>\` (ex: \`!bicho centena 342 1000\`)\n`;
		txt += `• \`!bicho milhar <0000-9999> <valor>\` (ex: \`!bicho milhar 1234 1000 cercado\`)\n\n`;
		txt += `💡 Adicione \`cercado\` ao final para jogar do 1º ao 5º prêmio!\n`;
		txt += `ℹ️ Chances, cotações e horários: \`!bicho-info\`\n`;
		txt += `🔍 Veja a tabela de animais com: \`!bicho tabela\`\n`;
		txt += `🎟️ Veja suas apostas com: \`!bicho apostas\`\n`;

		if (lastDraw) {
			txt += `\n🏆 *Última Extração (${bichoService.formatDrawDate(lastDraw.draw_date)}):*\n`;
			txt += `1º Prêmio: ${lastDraw.prizes[0].number} — ${lastDraw.prizes[0].animalEmoji} ${lastDraw.prizes[0].animalName}`;
		}

		return [new ReturnMessage({ content: txt, ...replyTo(message) })];
	}

	const sub = String(args[0]).toLowerCase();

	if (["info", "regras", "ajuda", "chances"].includes(sub)) {
		return handleInfo(bot, message);
	}
	if (["tabela", "t", "bichos"].includes(sub)) {
		return handleTabela(bot, message);
	}
	if (["apostas", "minhas", "historico"].includes(sub)) {
		return handleMinhasApostas(bot, message);
	}
	if (["resultado", "ultimo", "res"].includes(sub)) {
		return handleResultado(bot, message);
	}
	if (["avisos", "notificacao", "notificacoes"].includes(sub)) {
		return handleAvisos(bot, message);
	}

	// É uma aposta!
	const res = await bichoService.placeBet({
		userId,
		userName,
		groupId,
		rawArgs: args
	});

	if (!res.success) {
		return [new ReturnMessage({ content: `❌ ${res.error}`, ...replyTo(message) })];
	}

	let receipt = `🎟️ *BILHETE REGISTRADO COM SUCESSO!* 🎟️\n\n`;
	receipt += `• *Bilhete nº:* #${res.betId}\n`;
	receipt += `• *Apostador:* ${userName}\n`;
	receipt += `• *Modalidade:* ${res.modality.toUpperCase()} (${res.scope === "cabeca" ? "1º Prêmio / Cabeça" : "Cercado 1º ao 5º"})\n`;
	receipt += `• *Palpite:* ${res.pick}\n`;
	receipt += `• *Valor Apostado:* ${res.amount.toLocaleString("pt-BR")} ᚱ\n`;
	receipt += `• *Prêmio Máximo Potencial:* ${res.potentialPayout.toLocaleString("pt-BR")} ᚱ${res.capped ? " *(Limitado pelo Teto da Banca)*" : ""}\n`;
	receipt += `• *Concorre na Extração:* ${bichoService.formatDrawDate(res.drawDate)} ${res.isToday ? "(Hoje às 19:00 BRT)" : "(Amanhã às 19:00 BRT)"}\n`;
	receipt += `\nBoa sorte! O resultado sairá às 19:00 BRT.`;

	return [new ReturnMessage({ content: receipt, ...replyTo(message) })];
}

const hhmm = (h, m) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
const pct = (x) =>
	`${(x * 100)
		.toFixed(x < 0.001 ? 3 : 2)
		.replace(/\.?0+$/, "")
		.replace(".", ",")}%`;

// Chance de um palpite acertar um prêmio: as 5 milhares saem de 0000 a 9999, sem viés
const MODALITIES = [
	{ key: "grupo", label: "Grupo (bicho)", chance: 1 / 25, exemplo: "!bicho jacare 1000" },
	{ key: "dezena", label: "Dezena", chance: 1 / 100, exemplo: "!bicho dezena 42 1000" },
	{ key: "centena", label: "Centena", chance: 1 / 1000, exemplo: "!bicho centena 342 1000" },
	{ key: "milhar", label: "Milhar", chance: 1 / 10000, exemplo: "!bicho milhar 1234 1000" }
];

async function handleInfo(bot, message) {
	const config = await bichoService.getConfig();
	const { drawDate, isToday } = bichoService.calculateTargetDrawDate(config);
	const { multipliers } = config;
	const divisor = multipliers.cercadoDivisor;
	const maxPayout = config.maxBet * config.maxPayoutMultiplier;
	const n = (v) => v.toLocaleString("pt-BR");

	let txt = `🎲 *JOGO DO BICHO — COMO FUNCIONA* 🎲\n\n`;
	if (!config.active) {
		txt += `⚠️ _O jogo está pausado no momento: novas apostas não são aceitas._\n\n`;
	}
	txt += `⏰ *Horários (BRT)*\n`;
	txt += `• Sorteio diário às *${hhmm(config.drawHour, config.drawMinute)}*\n`;
	txt += `• Apostas encerram às *${hhmm(config.cutoffHour, config.cutoffMinute)}*; depois disso valem para o dia seguinte\n`;
	txt += `• Próxima extração: ${drawDate} ${isToday ? "(hoje)" : "(amanhã)"}\n\n`;

	txt += `🎰 *O sorteio*\n`;
	txt += `São sorteadas 5 milhares (0000 a 9999), do 1º ao 5º prêmio. A dezena final de cada uma define o bicho (\`!bicho tabela\`).\n\n`;

	txt += `💰 *Apostas*\n`;
	txt += `• De ${n(config.minBet)} ᚱ a ${n(config.maxBet)} ᚱ por bilhete\n`;
	txt += `• Até ${config.maxBetsPerDraw} bilhetes por extração\n`;
	txt += `• Prêmio máximo por bilhete: ${n(maxPayout)} ᚱ\n\n`;

	txt += `🎯 *Na cabeça* (só o 1º prêmio)\n`;
	for (const m of MODALITIES) {
		const mult = multipliers[m.key];
		txt += `• *${m.label}:* paga ${n(mult)}x, chance ${pct(m.chance)}, retorno médio ${pct(m.chance * mult)}\n`;
	}
	txt += `\n🔄 *Cercado* (do 1º ao 5º, adicione \`cercado\` no fim)\n`;
	txt += `Cada prêmio acertado paga a cotação ÷ ${divisor}, e os acertos somam.\n`;
	for (const m of MODALITIES) {
		const mult = multipliers[m.key];
		const anyHit = 1 - (1 - m.chance) ** 5;
		txt += `• *${m.label}:* ${n(mult / divisor)}x por acerto, chance de acertar ao menos um ${pct(anyHit)}, retorno médio ${pct((5 * m.chance * mult) / divisor)}\n`;
	}

	txt += `\n📋 *Comandos*\n`;
	for (const m of MODALITIES) {
		txt += `• \`${m.exemplo}\`\n`;
	}
	txt += `• \`!bicho-apostas\` seus bilhetes\n`;
	txt += `• \`!bicho-resultado\` última extração\n`;
	txt += `• \`!bicho-tabela\` os 25 bichos e dezenas\n`;
	txt += `\n_Retorno médio é quanto volta, em média, de cada ᚱ apostada. Abaixo de 100% a banca ganha no longo prazo._`;

	return [new ReturnMessage({ content: txt, ...replyTo(message) })];
}

async function handleTabela(bot, message) {
	let txt = `📋 *TABELA OFICIAL DO JOGO DO BICHO* 📋\n\n`;
	for (const a of ANIMALS) {
		const grp = String(a.group).padStart(2, "0");
		const tens = a.tens.join(", ");
		txt += `*${grp}* ${a.emoji} *${a.name}:* ${tens}\n`;
	}
	txt += `\nPara apostar: \`!bicho <nome ou grupo> <valor>\``;
	return [new ReturnMessage({ content: txt, ...replyTo(message) })];
}

async function handleMinhasApostas(bot, message) {
	const userId = message.author;
	const bets = await bichoService.getUserBets(userId, 8);

	if (!bets || bets.length === 0) {
		return [
			new ReturnMessage({
				content: "Você ainda não possui apostas registradas no Jogo do Bicho.",
				...replyTo(message)
			})
		];
	}

	let txt = `🎟️ *SUAS ÚLTIMAS APOSTAS NO BICHO* 🎟️\n\n`;
	for (const b of bets) {
		const statusIcon =
			b.status === "OPEN"
				? "⏳ Aberta"
				: b.status === "WON"
					? `✅ Ganhou (${b.payout.toLocaleString("pt-BR")} ᚱ)`
					: "❌ Não premiada";
		txt += `• *#${b.id}* [${bichoService.formatDrawDate(b.draw_date)}] ${b.modality.toUpperCase()} *${b.pick}* (${b.scope})\n`;
		txt += `  Aposta: ${b.amount.toLocaleString("pt-BR")} ᚱ | Status: ${statusIcon}\n`;
	}

	return [new ReturnMessage({ content: txt, ...replyTo(message) })];
}

async function handleResultado(bot, message) {
	const lastDraw = await bichoService.getLastDraw();
	if (!lastDraw) {
		return [
			new ReturnMessage({
				content: "Nenhum sorteio foi realizado ainda.",
				...replyTo(message)
			})
		];
	}

	// Marca só quem ganhou apostando neste mesmo grupo; os demais aparecem pelo nome
	const winners = await bichoService.getDrawWinners(lastDraw.drawDate);
	const mentionGroupId = message.group?.includes("@g.us") ? message.group : null;
	const { text, mentions } = await bichoService.buildDrawResultMessage(lastDraw, {
		winners,
		mentionGroupId
	});
	const reply = replyTo(message);
	if (mentions.length > 0) reply.options.mentions = mentions;
	return [new ReturnMessage({ content: text, ...reply })];
}

/** Os avisos por grupo foram desligados: o resultado sai só no grupo de anúncios */
async function handleAvisos(bot, message) {
	return [
		new ReturnMessage({
			content:
				"📢 O resultado do Jogo do Bicho é anunciado todo dia às 19:00 BRT no grupo de anúncios da ravena. Para ver a última extração aqui: `!bicho resultado`",
			...replyTo(message)
		})
	];
}

const commands = [
	new Command({
		name: "bicho",
		aliases: ["jb", "jogodobicho"],
		description: "Jogue no clássico Jogo do Bicho usando Runas",
		usage: "!bicho <bicho/palpite> <valor> [cercado]",
		category: "jogos",
		method: handleBicho
	}),
	new Command({
		name: "bicho-info",
		aliases: ["bichoinfo", "bicho-regras", "bicho-chances"],
		description: "Explica o Jogo do Bicho: horários, chances, cotações e retorno",
		usage: "!bicho-info",
		category: "jogos",
		method: (bot, msg) => handleInfo(bot, msg)
	}),
	new Command({
		name: "bicho-tabela",
		aliases: ["bichotabela", "tabelabicho"],
		description: "Exibe a tabela oficial dos 25 bichos e suas dezenas",
		usage: "!bicho-tabela",
		category: "jogos",
		method: (bot, msg) => handleTabela(bot, msg)
	}),
	new Command({
		name: "bicho-apostas",
		aliases: ["bichoapostas", "minhasapostas"],
		description: "Consulta suas apostas abertas e histórico recente do Jogo do Bicho",
		usage: "!bicho-apostas",
		category: "jogos",
		method: (bot, msg) => handleMinhasApostas(bot, msg)
	}),
	new Command({
		name: "bicho-resultado",
		aliases: ["bichoresultado", "resultadobicho"],
		description: "Consulta o resultado da última extração oficial do Jogo do Bicho",
		usage: "!bicho-resultado",
		category: "jogos",
		method: (bot, msg) => handleResultado(bot, msg)
	})
];

module.exports = { commands };
