const Logger = require("../utils/Logger");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const Database = require("../utils/Database");
const axios = require("axios");
const cron = require("node-cron");
const telemetry = require("../telemetry");

const logger = new Logger("correios-commands");
const database = Database.getInstance();
const DB_NAME = "correios";
const urlAPI = (process.env.CORREIOS_API || "").replace(/\/$/, "");
const bots = new Map();
let ready;
let scheduledTask;
let queue = Promise.resolve();
let polling;

// Serialize manual commands and scheduled checks, including their database writes and sends.
function exclusive(fn) {
	const result = queue.then(fn);
	queue = result.catch(() => {});
	return result;
}

function initialize() {
	if (!ready) {
		ready = (async () => {
			await database.getSQLiteDb(
				DB_NAME,
				`CREATE TABLE IF NOT EXISTS tracks (
				id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, chat_id TEXT, code TEXT,
				description TEXT, last_event_text TEXT, last_event_date TEXT, last_check INTEGER,
				UNIQUE(chat_id, code)
			);`,
				true
			);
			const columns = await database.dbAll(DB_NAME, "PRAGMA table_info(tracks)");
			const additions = {
				bot_id: "TEXT",
				delivered: "INTEGER NOT NULL DEFAULT 0",
				pending_message: "TEXT",
				location: "TEXT NOT NULL DEFAULT ''"
			};
			for (const [name, type] of Object.entries(additions)) {
				if (!columns.some((column) => column.name === name)) {
					await database.dbRun(DB_NAME, `ALTER TABLE tracks ADD COLUMN ${name} ${type}`);
				}
			}
		})().catch((error) => {
			ready = undefined;
			throw error;
		});
	}
	return ready;
}

async function registerBot(bot) {
	bots.set(String(bot.id), bot);
	await initialize();
	// Old subscriptions had no bot owner. Adopt them once; reconnects do not reassign owners.
	await database.dbRun(DB_NAME, "UPDATE tracks SET bot_id = ? WHERE bot_id IS NULL", [
		String(bot.id)
	]);
}

async function inicializarRastreio(bot) {
	if (!urlAPI) return;
	await exclusive(() => registerBot(bot));
	if (!scheduledTask) {
		scheduledTask = cron.schedule(
			"0 9,15 * * *",
			() =>
				telemetry
					.withSpan("correios scheduled_check", { root: true }, () => checkAllPackages())
					.catch(() => logger.error("Falha na verificação agendada de rastreios.")),
			{ timezone: "America/Sao_Paulo" }
		);
	}
}

function latestEvent(result) {
	const event = result?.events?.[0];
	if (
		typeof event?.descricao !== "string" ||
		!event.descricao.trim() ||
		typeof event?.dtHrCriado?.date !== "string" ||
		!event.dtHrCriado.date
	)
		return null;
	return event;
}

function isDelivered(event) {
	// Exact provider status, never a substring: "não entregue" is not delivery.
	return (
		event.descricao
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.trim()
			.replace(/\.$/, "")
			.toLowerCase() === "objeto entregue ao destinatario"
	);
}

function locationOf(event) {
	const address = event.unidade?.endereco;
	return [address?.cidade, address?.uf]
		.filter((value) => typeof value === "string")
		.map((value) => value.trim())
		.filter(Boolean)
		.join("/");
}

async function fetchCode(code) {
	return telemetry.withSpan("correios fetch", {}, async () => {
		try {
			const response = await axios.get(`${urlAPI}/fetch/${code}`, { timeout: 10000 });
			return { event: latestEvent(response.data), unavailable: false };
		} catch (error) {
			if (error.response?.status === 404) return { event: null, unavailable: false };
			telemetry.setAttrs({ "ravena.correios.api_unavailable": true });
			logger.warn("API de rastreio indisponível; último status preservado.");
			return { event: null, unavailable: true };
		}
	});
}

async function untrackIfUnused(code) {
	const active = await database.dbGet(
		DB_NAME,
		"SELECT id FROM tracks WHERE code = ? AND delivered = 0",
		[code]
	);
	if (!active) {
		try {
			await telemetry.withSpan("correios untrack", {}, () =>
				axios.post(`${urlAPI}/untrack`, { code }, { timeout: 5000 })
			);
		} catch {
			logger.warn("Não foi possível encerrar rastreio na API; cadastro local já encerrado.");
		}
	}
}

async function sendPending(track) {
	if (!track.pending_message) return;
	const bot = bots.get(track.bot_id);
	if (!bot) return;
	try {
		await bot.sendMessage(track.chat_id, track.pending_message);
	} catch {
		logger.warn("Aviso de rastreio pendente; envio será tentado novamente.");
		return;
	}
	await database.dbRun(DB_NAME, "UPDATE tracks SET pending_message = NULL WHERE id = ?", [
		track.id
	]);
	track.pending_message = null;
	if (track.delivered) await untrackIfUnused(track.code);
}

async function refresh(track) {
	let unavailable = false;
	if (!track.delivered) {
		const result = await fetchCode(track.code);
		unavailable = result.unavailable;
		if (result.event) {
			const event = result.event;
			const delivered = isDelivered(event) ? 1 : 0;
			const changed =
				event.descricao !== track.last_event_text ||
				event.dtHrCriado.date !== track.last_event_date;
			if (changed || delivered) {
				const location = locationOf(event);
				const pending = delivered
					? `✅ ${track.description} entregue! Removido dos rastreios ativos.\nCódigo: ${track.code}`
					: `📦 ${track.description} — ${track.code}\n${event.descricao}\n${location}\n${event.dtHrCriado.date}`;
				// Delivery and its pending notification are committed together before attempting send.
				await database.dbRun(
					DB_NAME,
					`UPDATE tracks SET last_event_text = ?, last_event_date = ?,
					location = ?, delivered = ?, pending_message = ?, last_check = ? WHERE id = ?`,
					[
						event.descricao,
						event.dtHrCriado.date,
						location,
						delivered,
						pending,
						Date.now(),
						track.id
					]
				);
				Object.assign(track, {
					last_event_text: event.descricao,
					last_event_date: event.dtHrCriado.date,
					location,
					delivered,
					pending_message: pending
				});
			}
		}
		await database.dbRun(DB_NAME, "UPDATE tracks SET last_check = ? WHERE id = ?", [
			Date.now(),
			track.id
		]);
	}
	await sendPending(track);
	return unavailable;
}

function checkAllPackages(bot) {
	if (!urlAPI) return Promise.resolve();
	if (polling) return polling;
	polling = exclusive(async () => {
		if (bot) await registerBot(bot);
		else await initialize();
		const tracks = await database.dbAll(
			DB_NAME,
			"SELECT * FROM tracks WHERE delivered = 0 OR pending_message IS NOT NULL"
		);
		telemetry.setAttrs({ "ravena.correios.subscriptions": tracks.length });
		for (const track of tracks) {
			if (!bots.has(track.bot_id)) continue;
			try {
				await refresh(track);
			} catch {
				logger.error("Falha ao atualizar rastreio; os demais serão verificados.");
			}
		}
	}).finally(() => {
		polling = undefined;
	});
	return polling;
}

function reply(message, content) {
	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content,
		options: { quotedMessageId: message.origin?.id?._serialized }
	});
}

function reject(message, reason, content) {
	telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason });
	return reply(message, content);
}

const usage = "Use !rastreio-add AA123456789BR Nome da compra para adicionar uma encomenda.";

async function add(bot, message, args) {
	const code = (args[0] || "").toUpperCase();
	if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(code)) {
		return reject(message, "invalid_code", `Código inválido. ${usage}`);
	}
	const chat = message.group ?? message.author;
	const existing = await database.dbGet(
		DB_NAME,
		"SELECT * FROM tracks WHERE chat_id = ? AND code = ?",
		[chat, code]
	);
	if (existing) {
		await refresh(existing);
		return reply(
			message,
			existing.delivered
				? `✅ ${existing.description} já foi entregue. Removido dos rastreios ativos.`
				: `Esse código já está cadastrado como ${existing.description}. Use !rastreio para acompanhar.\nCódigo: ${code}\n${existing.last_event_text}\n${existing.location || ""}\n${existing.last_event_date}`
		);
	}
	try {
		await telemetry.withSpan("correios register", {}, () =>
			axios.post(`${urlAPI}/track`, { code }, { timeout: 10000 })
		);
	} catch {
		return reject(
			message,
			"api_unavailable",
			"API de rastreio indisponível. Não foi possível cadastrar; tente novamente."
		);
	}
	const { event } = await fetchCode(code);
	const description = args.slice(1).join(" ").trim() || code;
	const delivered = event && isDelivered(event) ? 1 : 0;
	const pending = delivered
		? `✅ ${description} entregue! Removido dos rastreios ativos.\nCódigo: ${code}`
		: null;
	await database.dbRun(
		DB_NAME,
		`INSERT INTO tracks
		(user_id, chat_id, code, description, last_event_text, last_event_date, last_check,
		bot_id, delivered, pending_message, location) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		[
			message.author,
			chat,
			code,
			description,
			event?.descricao || "Sem dados ainda",
			event?.dtHrCriado.date || "-",
			Date.now(),
			String(bot.id),
			delivered,
			pending,
			event ? locationOf(event) : ""
		]
	);
	if (delivered) {
		await sendPending(
			await database.dbGet(DB_NAME, "SELECT * FROM tracks WHERE chat_id = ? AND code = ?", [
				chat,
				code
			])
		);
		return reply(message, `✅ ${description} já foi entregue. Removido dos rastreios ativos.`);
	}
	return reply(
		message,
		`Adicionado! Use !rastreio para acompanhar.\n📦 ${description}\nCódigo: ${code}\n${event?.descricao || "Sem dados ainda"}\nVerificações às 9h e 15h (horário de Brasília).`
	);
}

async function list(bot, message) {
	const chat = message.group ?? message.author;
	const tracks = await database.dbAll(
		DB_NAME,
		"SELECT * FROM tracks WHERE chat_id = ? AND (delivered = 0 OR pending_message IS NOT NULL) ORDER BY id",
		[chat]
	);
	let unavailable = false;
	for (const track of tracks) unavailable = (await refresh(track)) || unavailable;
	const active = tracks.filter((track) => !track.delivered);
	telemetry.setAttrs({ "ravena.correios.active": active.length });
	const content = active.length
		? `📦 Rastreios ativos (${active.length})\n\n` +
			active
				.map(
					(track) =>
						`• ${track.description} — ${track.code}\n  ${track.last_event_text}\n  ${[track.location, track.last_event_date !== "-" ? track.last_event_date : ""].filter(Boolean).join(" · ")}`
				)
				.join("\n\n")
		: `Nenhuma encomenda ativa por aqui.\n${usage}`;
	return reply(
		message,
		content + (unavailable ? "\n\nAPI indisponível. Exibindo o último status conhecido." : "")
	);
}

async function remove(bot, message, args) {
	const code = (args[0] || "").toUpperCase();
	if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(code)) {
		return reject(message, "invalid_code", "Código inválido. Use !rastreio-del AA123456789BR.");
	}
	const result = await database.dbRun(
		DB_NAME,
		"DELETE FROM tracks WHERE chat_id = ? AND code = ?",
		[message.group ?? message.author, code]
	);
	if (!result.changes)
		return reject(message, "not_found", "Esse código não está cadastrado nesta conversa.");
	await untrackIfUnused(code);
	return reply(message, `Rastreio ${code} removido.`);
}

function command(name, method, aliases = []) {
	return new Command({
		name,
		aliases,
		cooldown: 20,
		timeout: 120,
		category: "utilidades",
		ignoreInteract: true,
		description:
			name === "rastreio"
				? "Lista encomendas da conversa"
				: name === "rastreio-add"
					? "Adiciona encomenda dos Correios"
					: "Remove encomenda da conversa",
		method: (bot, message, args = []) =>
			exclusive(async () => {
				if (!urlAPI)
					return reject(
						message,
						"api_not_configured",
						"Rastreio indisponível: configure CORREIOS_API para ativar as consultas dos Correios."
					);
				try {
					await registerBot(bot);
					return await method(bot, message, args);
				} catch {
					logger.error("Falha no comando de rastreio.");
					return reply(message, "Não foi possível concluir o rastreio. Tente novamente.");
				}
			})
	});
}

const commands = [
	command("rastreio-add", add),
	command("rastreio", list, ["correios-lista"]),
	command("rastreio-del", remove, ["correios-del"]),
	command("correios", (bot, message, args) =>
		args.length
			? add(bot, message, args)
			: reply(message, `${usage}\nUse !rastreio para listar e !rastreio-del CÓDIGO para remover.`)
	)
];
const helper = {
	about: "Rastreamento compartilhado de encomendas dos Correios por conversa",
	implementation:
		"Persistência SQLite, consulta manual e avisos às 9h e 15h de Brasília; entrega encerra o rastreio com aviso persistente.",
	tags: "correios,rastreio,encomenda,pacote,sedex,pac",
	cmds: commands.map((item) => ({
		cmd: `!${item.name}`,
		desc: item.description,
		usage: [item.name === "rastreio-add" ? "!rastreio-add AA123456789BR Teclado" : `!${item.name}`],
		category: "utilidades"
	}))
};
module.exports = { commands, helper, inicializarRastreio, checkAllPackages };
