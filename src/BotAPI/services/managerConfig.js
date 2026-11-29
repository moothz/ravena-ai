const { blocksRemovers } = require("../../utils/removalPunishment");

const SECTIONS = [
	{ id: "geral", title: "Geral" },
	{ id: "envio", title: "Envio e limpeza" },
	{ id: "privado", title: "Ravena privada", privado: true },
	{ id: "grupos", title: "Grupos", privado: true }
];

const num = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const text = (v) => (v === undefined || v === null ? "" : String(v));

const FIELDS = [
	{
		key: "enabled",
		section: "geral",
		type: "bool",
		label: "Instância ativa",
		hint: "Desligada, a ravena para de ler e responder. Se o servidor reiniciar com ela desligada, esta página deixa de abrir e só o admin religa.",
		read: (c) => c.enabled !== false
	},
	{
		key: "ignorePV",
		section: "geral",
		type: "bool",
		label: "Ignorar PV",
		hint: "Não responde mensagens no privado.",
		read: (c) => Boolean(c.ignorePV)
	},
	{
		key: "autoDownloadPV",
		section: "geral",
		type: "bool",
		label: "Download automático no PV",
		hint: "Baixa as mídias dos links enviados no privado.",
		read: (c) => Boolean(c.autoDownloadPV)
	},
	{
		key: "pvAI",
		section: "geral",
		type: "bool",
		label: "IA no privado",
		hint: "Conversa com IA nas mensagens no privado.",
		read: (c) => Boolean(c.pvAI)
	},
	{
		key: "updateStatus",
		section: "geral",
		type: "bool",
		label: "Atualizar status",
		hint: "Atualiza sozinha o recado do perfil.",
		read: (c) => c.updateStatus !== false
	},
	{
		key: "blockRemovedores",
		section: "geral",
		type: "bool",
		label: "Bloquear quem remover",
		hint: "Quem tirar a ravena de um grupo em menos de 24 h e os admins desse grupo são bloqueados. Em ravena privada vem desligado.",
		read: blocksRemovers
	},
	{
		key: "banido",
		section: "geral",
		type: "bool",
		label: "Marcar como banida",
		hint: "Indica que o número foi banido pelo WhatsApp. A marca sai sozinha quando a ravena volta a receber mensagens.",
		read: (c) => Boolean(c.banido)
	},
	{
		key: "msgSuporte",
		section: "geral",
		type: "text",
		maxLength: 2000,
		label: "Mensagem de suporte",
		hint: "Texto enviado quando alguém pede suporte.",
		read: (c) => text(c.msgSuporte || c.supportMsg)
	},
	{
		key: "numeroResponsavel",
		section: "geral",
		type: "phone",
		label: "Número do responsável",
		hint: "Contato de quem cuida desta ravena, com DDI e DDD, só dígitos.",
		placeholder: "5511999990001",
		read: (c) => text(c.numeroResponsavel)
	},
	{
		key: "managementPW",
		section: "geral",
		type: "password",
		label: "Nova senha desta página",
		hint: "Em branco, a senha atual continua valendo.",
		read: () => ""
	},
	{
		key: "ratelimit",
		section: "envio",
		type: "number",
		min: 0,
		max: 600,
		step: 1,
		label: "Limite de envio por minuto",
		hint: "0 = sem limite. Reações valem 1/3 de mensagem.",
		read: (c) => num(c.ratelimit, 0)
	},
	{
		key: "delayMin",
		section: "envio",
		type: "number",
		min: 0,
		max: 5,
		step: 0.1,
		label: "Atraso mínimo (segundos)",
		hint: "Espera antes de cada mensagem.",
		read: (c) => num(c.delayMin, 0)
	},
	{
		key: "delayMax",
		section: "envio",
		type: "number",
		min: 0,
		max: 5,
		step: 0.1,
		label: "Atraso máximo (segundos)",
		hint: "O atraso é sorteado entre o mínimo e o máximo.",
		read: (c) => num(c.delayMax, c.privado ? 0 : 2)
	},
	{
		key: "deleteMessagesInterval",
		section: "envio",
		type: "days",
		min: 0,
		max: 365,
		step: 1,
		label: "Limpar conversas a cada (dias)",
		hint: "0 = nunca. A limpeza roda às 03:30.",
		read: (c) => {
			const days = parseInt(c.deleteMessagesInterval, 10);
			return days > 0 ? days : 0;
		}
	},
	{
		key: "ignoreInvites",
		section: "privado",
		type: "bool",
		label: "Ignorar convites",
		hint: "Não entra em grupos por link de convite.",
		read: (c) => Boolean(c.ignoreInvites)
	},
	{
		key: "sendJoinInfo",
		section: "privado",
		type: "bool",
		label: "Enviar info ao entrar",
		hint: "Manda a mensagem de boas-vindas ao entrar num grupo.",
		read: (c) => c.sendJoinInfo !== false
	},
	{
		key: "aiPersonality",
		section: "privado",
		type: "text",
		maxLength: 4000,
		label: "Personalidade da IA",
		hint: "Entra como contexto nos comandos de IA desta ravena.",
		read: (c) => text(c.aiPersonality)
	},
	{
		key: "grupoLogs",
		section: "grupos",
		type: "jid",
		label: "Grupo de logs",
		hint: "ID do grupo que recebe os logs.",
		placeholder: "120363000000000001@g.us",
		read: (c) => text(c.grupoLogs)
	},
	{
		key: "grupoAvisos",
		section: "grupos",
		type: "jid",
		label: "Grupo de avisos",
		hint: "ID do grupo de comunicados.",
		placeholder: "120363000000000002@g.us",
		read: (c) => text(c.grupoAvisos)
	},
	{
		key: "grupoInvites",
		section: "grupos",
		type: "jid",
		label: "Grupo de convites",
		hint: "ID do grupo de triagem de convites.",
		placeholder: "120363000000000003@g.us",
		read: (c) => text(c.grupoInvites)
	},
	{
		key: "dossieGroups",
		section: "grupos",
		type: "jids",
		label: "Grupos de dossiês",
		hint: "IDs dos grupos dos dossiês, separados por vírgula.",
		placeholder: "120363000000000004@g.us",
		read: (c) => text(c.dossieGroups)
	}
];

const GROUP_JID = /^\d[\d-]*@g\.us$/;
const ok = (value) => ({ value });
const bad = (message) => ({ error: message });

const PARSERS = {
	bool: (v) => (typeof v === "boolean" ? ok(v) : bad("use verdadeiro ou falso")),
	text: (v, f) =>
		typeof v === "string" && v.trim().length <= f.maxLength
			? ok(v.trim())
			: bad(`texto de até ${f.maxLength} caracteres`),
	phone: (v) => {
		const digits = typeof v === "string" ? v.replace(/\D/g, "") : null;
		return digits !== null && (digits === "" || (digits.length >= 10 && digits.length <= 15))
			? ok(digits)
			: bad("número com DDI e DDD, de 10 a 15 dígitos");
	},
	number: (v, f) =>
		typeof v === "number" &&
		Number.isFinite(v) &&
		v >= f.min &&
		v <= f.max &&
		(f.step !== 1 || Number.isInteger(v))
			? ok(v)
			: bad(`número de ${f.min} a ${f.max}`),
	days: (v, f) =>
		Number.isInteger(v) && v >= f.min && v <= f.max
			? ok(v === 0 ? false : v)
			: bad(`dias de ${f.min} a ${f.max} (0 = nunca)`),
	jid: (v) =>
		typeof v === "string" && (v.trim() === "" || GROUP_JID.test(v.trim()))
			? ok(v.trim() || null)
			: bad("ID de grupo terminado em @g.us"),
	jids: (v) => {
		const ids =
			typeof v === "string"
				? v
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean)
				: null;
		return ids && ids.every((id) => GROUP_JID.test(id))
			? ok(ids.join(",") || null)
			: bad("IDs de grupo terminados em @g.us, separados por vírgula");
	},
	password: (v) =>
		typeof v === "string" && v.length >= 8 && v.length <= 128 && v.trim() === v
			? ok(v)
			: bad("senha de 8 a 128 caracteres, sem espaço no começo nem no fim")
};

const PRIVATE_SECTIONS = new Set(SECTIONS.filter((s) => s.privado).map((s) => s.id));

const fieldsFor = (cfg) => FIELDS.filter((f) => !PRIVATE_SECTIONS.has(f.section) || cfg.privado);

function managerView(cfg) {
	const fields = fieldsFor(cfg);
	return {
		bot: {
			nome: cfg.nome,
			nomeExibir: cfg.nomeExibir || cfg.nome,
			privado: Boolean(cfg.privado),
			comunitario: Boolean(cfg.comunitario)
		},
		sections: SECTIONS.filter((s) => fields.some((f) => f.section === s.id)).map(
			({ id, title }) => ({ id, title })
		),
		fields: fields.map(({ read, ...field }) => field),
		values: Object.fromEntries(fields.map((f) => [f.key, f.read(cfg)]))
	};
}

function parseManagerPatch(cfg, body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { reason: "invalid_body" };
	const keys = Object.keys(body);
	if (!keys.length) return { reason: "empty_patch" };
	const allowed = new Map(fieldsFor(cfg).map((f) => [f.key, f]));
	const patch = {};
	for (const key of keys) {
		const field = allowed.get(key);
		if (!field) return { reason: "field_not_allowed", field: key };
		const parsed = PARSERS[field.type](body[key], field);
		if (parsed.error) return { reason: "invalid_value", field: key, message: parsed.error };
		patch[key] = parsed.value;
	}
	return { patch };
}

module.exports = { managerView, parseManagerPatch };
