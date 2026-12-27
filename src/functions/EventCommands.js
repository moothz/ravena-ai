const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const GameEventService = require("../services/GameEventService");
const ScheduledEventService = require("../services/ScheduledEventService");
const telemetry = require("../telemetry");

const MAX_UPCOMING_LIST = 10;

function formatShortDateBRT(tsMs) {
	if (!Number.isFinite(tsMs)) return "-";
	return new Intl.DateTimeFormat("pt-BR", {
		timeZone: "America/Sao_Paulo",
		day: "2-digit",
		month: "2-digit",
		year: "numeric"
	}).format(new Date(tsMs));
}

function formatCountdown(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return "agora";
	const totalMinutes = Math.floor(ms / 60000);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	const parts = [];
	if (days > 0) parts.push(`${days}d`);
	if (days > 0 || hours > 0) parts.push(`${hours}h`);
	parts.push(`${minutes}m`);
	return parts.join(" ");
}

function formatScheduledEventFull(
	ev,
	{ heading, countdownLabel, countdownMs, showGrants = true } = {}
) {
	const lines = [
		heading,
		`🏷️ *${ev.name}*`,
		`🕒 *Início:* ${ev.startFormatted}`,
		`⏳ *Duração:* ${ev.durationLabel} _(até ${ev.endFormatted})_`
	];

	if (countdownLabel) {
		lines.push(`⏳ *${countdownLabel}:* ${formatCountdown(countdownMs)}`);
	}

	if (showGrants && Array.isArray(ev.grantsList) && ev.grantsList.length > 0) {
		lines.push("", "🎁 *Ganho ao iniciar (para todos):*");
		for (const g of ev.grantsList) {
			lines.push(
				`• ${g.emoji} *${g.label} (${g.gameLabel}):* +${Number(g.value).toLocaleString("pt-BR")} ${g.unit}`
			);
		}
	}

	if (Array.isArray(ev.buffsList) && ev.buffsList.length > 0) {
		lines.push("", "⚡ *Buffs durante o evento:*");
		for (const b of ev.buffsList) {
			lines.push(
				`• ${b.emoji} *${b.label} (${b.gameLabel}):* +${Number(b.value).toLocaleString("pt-BR")}%`
			);
		}
	}

	return lines.join("\n");
}

function formatNextEventFull(ev, now = Date.now()) {
	return formatScheduledEventFull(ev, {
		heading: "📅 *PRÓXIMO EVENTO PROGRAMADO*",
		countdownLabel: "Falta",
		countdownMs: ev.startTime - now
	});
}

function formatActiveEventFull(ev, now = Date.now()) {
	return formatScheduledEventFull(ev, {
		heading: "🔥 *EVENTO ATIVO AGORA*",
		countdownLabel: "Termina em",
		countdownMs: ev.endTime - now,
		showGrants: false
	});
}

async function loadScheduledEvents(now = Date.now()) {
	try {
		const allScheduled = await ScheduledEventService.getInstance().listEvents({}, now);
		return Array.isArray(allScheduled) ? allScheduled : [];
	} catch {
		return [];
	}
}

function byStartTime(a, b) {
	return a.startTime - b.startTime;
}

function upcomingFrom(allScheduled, now) {
	return (allScheduled || []).filter((ev) => ev.startTime > now).sort(byStartTime);
}

function activeFrom(allScheduled, now) {
	return (allScheduled || [])
		.filter((ev) => ev.startTime <= now && ev.endTime > now)
		.sort(byStartTime);
}

function formatUpcomingList(events) {
	if (!events || events.length === 0) return "";
	const shown = events.slice(0, MAX_UPCOMING_LIST);
	const lines = ["🗓️ *Próximos Eventos:*"];
	for (const ev of shown) {
		lines.push(`• ${formatShortDateBRT(ev.startTime)} — ${ev.name}`);
	}
	if (events.length > MAX_UPCOMING_LIST) {
		const extra = events.length - MAX_UPCOMING_LIST;
		lines.push(`_... e mais ${extra} evento${extra === 1 ? "" : "s"} no calendário._`);
	}
	return lines.join("\n");
}

/**
 * Exibe os eventos temporários ativos e os próximos eventos programados
 */
async function eventosCommand(bot, message) {
	const chatId = message.group ?? message.author;
	const events = GameEventService.getActiveEvents() || [];

	const now = Date.now();
	const allScheduled = await loadScheduledEvents(now);
	const upcomingEvents = upcomingFrom(allScheduled, now);
	const activeScheduledEvents = activeFrom(allScheduled, now);

	telemetry.setAttrs({
		"ravena.eventos.active_count": events.length,
		"ravena.eventos.scheduled_active_count": activeScheduledEvents.length,
		"ravena.eventos.upcoming_count": upcomingEvents.length
	});

	let text = "";

	if (events.length === 0 && activeScheduledEvents.length === 0) {
		text +=
			"🎉 *EVENTOS ESPECIAIS NA RAVENA* 🎉\n\n" +
			"No momento não tem nenhum evento temporário rolando.\n" +
			"Fica de olho nos avisos do grupo pros próximos eventos com bônus de Pesca, Waifus e Slots!";
	} else if (events.length === 0) {
		text += "🎉 *EVENTOS ESPECIAIS ATIVOS NA RAVENA* 🎉";
	} else {
		const eventsByGame = {
			pesca: events.filter((e) => e.game === "pesca"),
			waifu: events.filter((e) => e.game === "waifu"),
			slots: events.filter((e) => e.game === "slots"),
			fazenda: events.filter((e) => e.game === "fazenda")
		};

		text += "🎉 *EVENTOS ESPECIAIS ATIVOS NA RAVENA* 🎉\n\n";

		// Pesca
		text += "🎣 *Pesca:*\n";
		if (eventsByGame.pesca.length > 0) {
			for (const ev of eventsByGame.pesca) {
				if (ev.type === "peso") {
					text += `• *+${ev.value}%* no peso de todos os peixes pescados _(${ev.remainingText})_\n`;
				} else if (ev.type === "lendario") {
					text += `• *+${ev.value}%* na chance de capturar peixes lendários _(${ev.remainingText})_\n`;
				}
			}
		} else {
			text += "• Nenhum evento ativo no momento.\n";
		}
		text += "\n";

		// Waifus
		text += "🌸 *Waifus (Mudae):*\n";
		if (eventsByGame.waifu.length > 0) {
			for (const ev of eventsByGame.waifu) {
				if (ev.type === "raros") {
					text += `• *+${ev.value}%* de chance para personagens raros, épicos e lendários _(${ev.remainingText})_\n`;
				} else if (ev.type === "wish") {
					text += `• *+${ev.value}%* de chance extra para personagens da sua wishlist _(${ev.remainingText})_\n`;
				}
			}
		} else {
			text += "• Nenhum evento ativo no momento.\n";
		}
		text += "\n";

		// Slots
		text += "🎰 *Caça-Coisas (Slots):*\n";
		if (eventsByGame.slots.length > 0) {
			for (const ev of eventsByGame.slots) {
				if (ev.type === "vitoria") {
					text += `• *+${ev.value}%* de chance de vitória nos giros _(${ev.remainingText})_\n`;
				} else if (ev.type === "moedas") {
					text += `• *+${ev.value}%* de moedas ganhas nos prêmios _(${ev.remainingText})_\n`;
				} else if (ev.type === "iscas") {
					text += `• *+${ev.value}%* de iscas de pesca ganhas nos prêmios _(${ev.remainingText})_\n`;
				}
			}
		} else {
			text += "• Nenhum evento ativo no momento.\n";
		}
		text += "\n";

		// Fazenda
		text += "🌱 *Jardim das Sombras (Fazenda):*\n";
		if (eventsByGame.fazenda.length > 0) {
			for (const ev of eventsByGame.fazenda) {
				if (ev.type === "apodrecer") {
					text += `• *+${ev.value}%* no tempo que as plantas demoram para apodrecer _(${ev.remainingText})_\n`;
				} else if (ev.type === "fortuna") {
					text += `• *+${ev.value}%* no ganho de moedas em todas as fontes da fazenda _(${ev.remainingText})_\n`;
				}
			}
		} else {
			text += "• Nenhum evento ativo no momento.\n";
		}
	}

	if (activeScheduledEvents.length > 0) {
		for (const ev of activeScheduledEvents) {
			text = `${text.trim()}\n\n${formatActiveEventFull(ev, now)}`;
		}
	}

	if (upcomingEvents.length > 0) {
		text = `${text.trim()}\n\n${formatNextEventFull(upcomingEvents[0], now)}`;
		if (upcomingEvents.length > 1) {
			text += `\n\n${formatUpcomingList(upcomingEvents.slice(1))}`;
		}
	}

	return new ReturnMessage({
		chatId,
		content: text.trim()
	});
}

/**
 * Exibe apenas o próximo evento programado, sem lista de demais eventos
 * nem seções de eventos ativos.
 */
async function eventosProximoCommand(bot, message) {
	const chatId = message.group ?? message.author;
	const now = Date.now();
	const allScheduled = await loadScheduledEvents(now);
	const upcomingEvents = upcomingFrom(allScheduled, now);

	telemetry.setAttrs({
		"ravena.eventos_proximo.upcoming_count": upcomingEvents.length,
		"ravena.eventos_proximo.has_next": upcomingEvents.length > 0
	});

	if (upcomingEvents.length === 0) {
		return new ReturnMessage({
			chatId,
			content: "📭 Nenhum evento programado no momento. Fica de olho nos avisos do grupo!"
		});
	}

	return new ReturnMessage({
		chatId,
		content: formatNextEventFull(upcomingEvents[0], now)
	});
}

const commands = [
	new Command({
		name: "eventos",
		cooldown: 20,
		aliases: ["evento", "eventos-ativos", "eventos-jogos"],
		description: "Mostra os eventos especiais temporários ativos na Ravena",
		category: "jogos",
		usage: "!eventos",
		method: eventosCommand
	}),
	new Command({
		name: "eventos-proximo",
		cooldown: 20,
		description: "Mostra apenas as informações do próximo evento programado",
		category: "jogos",
		usage: "!eventos-proximo",
		method: eventosProximoCommand
	})
];

module.exports = { commands };
