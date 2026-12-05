const path = require("path");
const fs = require("fs").promises;
const telemetry = require("../../telemetry");

const DEFAULT_PATH = path.join(__dirname, "../../../bots.json");

const botsJsonPath = () => process.env.BOTS_JSON_PATH || DEFAULT_PATH;

async function readBotsConfig() {
	let raw;
	try {
		raw = await fs.readFile(botsJsonPath(), "utf8");
	} catch (err) {
		if (err.code !== "ENOENT") throw err;
		raw = process.env.BOTS_JSON || "[]";
	}
	const data = JSON.parse(raw);
	return Array.isArray(data) ? data : [];
}

let queue = Promise.resolve();

function updateBotsConfig(source, mutate) {
	const run = queue.then(() =>
		telemetry.withSpan(
			"instance config.save",
			{ attributes: { "ravena.instance.config.source": source } },
			async () => {
				const next = await mutate(await readBotsConfig());
				if (!next) return null;
				await fs.writeFile(botsJsonPath(), JSON.stringify(next, null, 2), "utf8");
				return next;
			}
		)
	);
	queue = run.catch(() => {});
	return run;
}

function findLiveBot(bots, botConfig) {
	return bots.find(
		(b) =>
			b.id === botConfig.nome ||
			(botConfig.numero && b.phoneNumber && String(b.phoneNumber) === String(botConfig.numero))
	);
}

function findBotConfig(bots, botId, phoneNumber) {
	return (
		bots.find((b) => b && b.nome === botId) ||
		(phoneNumber
			? bots.find((b) => b && b.numero && String(b.numero) === String(phoneNumber))
			: undefined)
	);
}

function syncLiveBot(liveBot, botConfig) {
	liveBot.enabled = Boolean(botConfig.enabled);
	liveBot.nomeExibir = botConfig.nomeExibir || botConfig.nome;
	liveBot.prefix = botConfig.customPrefix || (liveBot.useTelegram ? "/" : "!");
	liveBot.privado = Boolean(botConfig.privado);
	liveBot.vip = Boolean(botConfig.vip);
	liveBot.comunitario = Boolean(botConfig.comunitario);
	liveBot.banido = Boolean(botConfig.banido);
	liveBot.ignorePV = Boolean(botConfig.ignorePV);
	liveBot.autoDownloadPV = Boolean(botConfig.autoDownloadPV);
	liveBot.ignoreInvites = Boolean(botConfig.ignoreInvites);
	liveBot.pvAI = Boolean(botConfig.pvAI);
	liveBot.blockRemovedores =
		typeof botConfig.blockRemovedores === "boolean" ? botConfig.blockRemovedores : undefined;
	// Sincronizar rateLimit e delays orgânicos em tempo real sem reiniciar o bot
	const newRateLimit = typeof botConfig.ratelimit === "number" ? botConfig.ratelimit : 0;
	const newDelayMin = typeof botConfig.delayMin === "number" ? botConfig.delayMin : 0;
	const newDelayMax =
		typeof botConfig.delayMax === "number" ? botConfig.delayMax : liveBot.privado ? 0 : 2;
	if (liveBot.throttler) {
		liveBot.throttler.rateLimit = newRateLimit;
		liveBot.throttler.delayMin = newDelayMin;
		liveBot.throttler.delayMax = newDelayMax;
	}
	liveBot.rateLimit = newRateLimit;
	liveBot.delayMin = newDelayMin;
	liveBot.delayMax = newDelayMax;
	liveBot.updateStatus =
		botConfig.updateStatus !== undefined ? Boolean(botConfig.updateStatus) : true;
	liveBot.sendJoinInfo =
		botConfig.sendJoinInfo !== undefined ? Boolean(botConfig.sendJoinInfo) : true;
	liveBot.aiPersonality = botConfig.aiPersonality || "";
	liveBot.supportMsg = botConfig.msgSuporte || botConfig.supportMsg || null;
	liveBot.sobre = botConfig.sobre || null;
	liveBot.numeroResponsavel = botConfig.numeroResponsavel || null;
	if (botConfig.dataNascimento !== undefined) liveBot.dataNascimento = botConfig.dataNascimento;
	if (botConfig.dataMorte !== undefined) liveBot.dataMorte = botConfig.dataMorte;
	if (botConfig.managementUser) liveBot.managementUser = botConfig.managementUser;
	if (botConfig.managementPW) liveBot.managementPW = botConfig.managementPW;
	if (botConfig.grupoLogs !== undefined) liveBot.grupoLogs = botConfig.grupoLogs;
	if (botConfig.grupoAvisos !== undefined) liveBot.grupoAvisos = botConfig.grupoAvisos;
	if (botConfig.grupoInvites !== undefined) {
		liveBot.grupoInvites = botConfig.grupoInvites || process.env.GRUPO_INVITES;
	}
	if (botConfig.dossieGroups !== undefined) liveBot.dossieGroups = botConfig.dossieGroups;
	if (botConfig.linkGrupao !== undefined) liveBot.linkGrupao = botConfig.linkGrupao;
	if (botConfig.linkAvisos !== undefined) liveBot.linkAvisos = botConfig.linkAvisos;
	if (botConfig.linkComunidade !== undefined) liveBot.linkComunidade = botConfig.linkComunidade;
	if (botConfig.deleteMessagesInterval !== undefined)
		liveBot.deleteMessagesInterval = botConfig.deleteMessagesInterval;
	liveBot.extras = botConfig.extras ? JSON.parse(JSON.stringify(botConfig.extras)) : {};
}

module.exports = {
	botsJsonPath,
	readBotsConfig,
	updateBotsConfig,
	findLiveBot,
	findBotConfig,
	syncLiveBot
};
