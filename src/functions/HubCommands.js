"use strict";

const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");
const Logger = require("../utils/Logger");
const PvSafetyService = require("../services/PvSafetyService");
const AccountModule = require("../services/AccountService");
const telemetry = require("../telemetry");

const logger = new Logger("hub-commands");
const BOT_DOMAIN = (process.env.BOT_DOMAIN || "https://ravena.moothz.com").replace(/\/+$/, "");

function identityOf(bot, message) {
	if (bot.useTelegram)
		return {
			platform: "telegram",
			platformId: String(message.platformAuthor || message.author).split("@")[0]
		};
	if (bot.useDiscord)
		return {
			platform: "discord",
			platformId: String(message.platformAuthor || message.author).split("@")[0]
		};
	return { platform: "whatsapp", platformId: String(message.author || "").replace(/\D/g, "") };
}

function hubText(link, username) {
	if (username) {
		return (
			`🔐 *Sua conta na Ravena: @${username}*\n\n` +
			`Abra para entrar no hub:\n${link}\n\n` +
			`Esqueceu a senha? No mesmo link dá para criar outra.\n\n` +
			`⏳ O link vale por 10 minutos e funciona uma vez só. Não passe para ninguém.`
		);
	}
	return (
		`✨ *Hub da Ravena*\n\n` +
		`Crie sua conta (ou entre numa que já tem) e veja tudo seu num lugar só: RavenaBank, Waifuletes, Jardim das Sombras e mais.\n\n` +
		`${link}\n\n` +
		`⏳ O link vale por 10 minutos e funciona uma vez só. Não passe para ninguém.`
	);
}

async function hubCommand(bot, message) {
	const isWhatsApp = !bot.useTelegram && !bot.useDiscord;
	const inGroup = Boolean(message.group);
	telemetry.setAttrs({
		"ravena.hub.platform": identityOf(bot, message).platform,
		"ravena.hub.in_group": inGroup
	});

	if (inGroup && !isWhatsApp) {
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "group_not_supported" });
		return new ReturnMessage({
			chatId: message.group,
			content: "🔐 O link do hub é pessoal. Me chame no privado e mande /hub por lá."
		});
	}

	if (inGroup) {
		const pvCheck = await PvSafetyService.getInstance().ensureGroupPvAllowed(bot, message);
		if (!pvCheck.allowed) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "pv_not_allowed" });
			return pvCheck.returnMessage;
		}
	}

	const identity = identityOf(bot, message);
	let created;
	try {
		created = await AccountModule.getInstance().createCode(identity.platform, identity.platformId);
	} catch (err) {
		logger.error("Erro ao gerar link do hub:", err);
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "❌ Não consegui gerar seu link agora. Tente de novo em instantes."
		});
	}
	telemetry.setAttrs({ "app.outcome": "ok", "ravena.hub.has_account": Boolean(created.username) });

	const link = `${BOT_DOMAIN}/hub/entrar#c=${created.code}`;
	const content = hubText(link, created.username);
	const privateChat = message.author;

	if (!inGroup) {
		return new ReturnMessage({
			chatId: privateChat,
			content,
			options: { quotedMessageId: message.origin?.id?._serialized, goReply: message.origin }
		});
	}

	await bot.sendReturnMessages([new ReturnMessage({ chatId: privateChat, content })]);
	try {
		if (typeof message.origin?.react === "function") await message.origin.react("📨");
	} catch {}
	return null;
}

const commands = [
	new Command({
		name: "hub",
		cooldown: 20,
		aliases: ["conta", "minhaconta"],
		description: "Link pessoal para criar ou entrar na sua conta do hub da Ravena",
		usage: "!hub (de preferência no privado)",
		category: "geral",
		reactions: { before: "🔐", after: "✅", error: "❌" },
		method: hubCommand
	})
];

module.exports = { commands, hubCommand, identityOf };
