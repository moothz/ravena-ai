import { h, icon } from "./kit.js";
import { card } from "./fields.js";
import { read, write, store } from "./store.js";

const digits = (v) => v.replace(/\D/g, "");

const NAME_RULE = /^[a-z0-9_\-.]{1,30}$/;

const LANGUAGES = [
	"English (EN)",
	"Spanish (ES)",
	"Russian (RU)",
	"French (FR)",
	"German (DE)",
	"Italian (IT)",
	"Japanese (JA)",
	"Chinese (ZH)",
	"Korean (KO)",
	"Arabic (AR)",
	"Hindi (HI)",
	"Turkish (TR)",
	"Dutch (NL)",
	"Polish (PL)",
	"Indonesian (ID)",
	"Vietnamese (VI)",
	"Thai (TH)"
];

const CATEGORIES = [
	"geral",
	"grupo",
	"stickers",
	"ia",
	"interacao",
	"midia",
	"voz",
	"utilidades",
	"downloaders",
	"jogos",
	"streams",
	"zoeira",
	"mudae",
	"busca",
	"cultura",
	"audio",
	"listas",
	"arquivos",
	"canais",
	"outros"
];

function regexProblem(value) {
	if (value.length < 2) return "O regex precisa de pelo menos 2 caracteres.";
	try {
		const match = value.match(/^\/(.+)\/([gimsuyvd]*)$/);
		if (match) new RegExp(match[1], match[2]);
		else new RegExp(value, "i");
		return null;
	} catch (err) {
		return `Regex inválido: ${err.message}`;
	}
}

function linkNormalize(raw) {
	let value = raw.trim().toLowerCase();
	if (!value.includes("*")) {
		value = value.replace(/^https?:\/\//, "").split(/[/?#]/)[0];
		if (value.startsWith("www.")) value = value.slice(4);
	}
	return value;
}

function nsfwIntensity(filters = {}) {
	if (filters.nsfwIntensity !== undefined && !isNaN(filters.nsfwIntensity))
		return Number(filters.nsfwIntensity);
	if (filters.nsfwThreshold !== undefined && !isNaN(filters.nsfwThreshold))
		return Math.max(0, Math.min(100, Math.round(((0.95 - filters.nsfwThreshold) / 0.75) * 100)));
	return 20;
}

function chancePercent(raw) {
	if (raw === undefined || raw === null) return 1;
	const value = raw >= 100 ? Math.round(raw / 100) : raw > 0 ? raw : 1;
	return Math.min(100, Math.max(1, value));
}

const minutes = (m) =>
	m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;

function formatServer(server) {
	if (!server || !server.host) return typeof server === "string" ? server : "";
	const host = server.host.includes(":") ? `[${server.host}]` : server.host;
	return server.port && Number(server.port) !== 25565 ? `${host}:${server.port}` : host;
}

function mutedCategories() {
	const wrap = h("div", { class: "chips", role: "group", "aria-label": "Categorias de comandos" });
	const paint = () => {
		const muted = (read("mutedCategories") || []).map((c) => String(c).toLowerCase());
		wrap.replaceChildren(
			...CATEGORIES.map((cat) => {
				const isMuted = muted.includes(cat);
				return h(
					"button",
					{
						type: "button",
						class: "chip-toggle",
						"aria-pressed": isMuted ? "true" : "false",
						title: isMuted ? "Silenciada. Toque para liberar." : "Liberada. Toque para silenciar.",
						onClick: () => {
							const current = (read("mutedCategories") || []).filter(
								(c) => String(c).toLowerCase() !== cat
							);
							write("mutedCategories", isMuted ? current : [...current, cat]);
							paint();
						}
					},
					cat
				);
			})
		);
	};
	paint();
	return h(
		"div",
		{ class: "setting stack" },
		h("span", { class: "setting-label", text: "Categorias silenciadas" }),
		h("p", {
			class: "setting-hint",
			text: "Toque numa categoria para os comandos dela pararem de responder no grupo."
		}),
		h("div", { class: "setting-control" }, wrap)
	);
}

export function classicLink(anchor, label, hint, iconName) {
	return h(
		"a",
		{ class: "link-row", href: `${location.pathname}?classic=1#${anchor}` },
		icon(iconName),
		h("span", {}, label, hint ? h("small", { text: hint }) : null),
		icon("external")
	);
}

export const SECTIONS = [
	{
		id: "inicio",
		title: "Início",
		icon: "home",
		intro: "O básico do grupo e como a Ravena se comporta aqui.",
		paths: ["paused"],
		cards: [
			{
				title: "Identidade",
				fields: [
					{
						type: "text",
						path: "name",
						label: "Nome do grupo na Ravena",
						hint: "Usado no !g-painel pelo PV. Letras minúsculas, números, _ - e ., sem espaços.",
						maxLength: 30,
						toModel: (v) => v.trim().toLowerCase(),
						validate: (v) =>
							NAME_RULE.test(v || "") ? null : "Use de 1 a 30 caracteres: letras, números, _ - e ."
					},
					{
						type: "text",
						path: "prefix",
						label: "Prefixo dos comandos",
						hint: "O caractere antes de cada comando, como ! em !ajuda. Deixe vazio para sem prefixo.",
						maxLength: 1,
						validate: (v) => (v && v.length > 1 ? "O prefixo tem no máximo 1 caractere." : null)
					},
					{
						type: "toggle",
						path: "customIgnoresPrefix",
						label: "Comandos do grupo sem prefixo",
						hint: "Os comandos criados aqui respondem mesmo sem o prefixo."
					}
				]
			},
			{
				title: "IA",
				fields: [
					{
						type: "textarea",
						path: "customAIPrompt",
						label: "Personalidade da Ravena",
						hint: "Como ela deve falar e se comportar quando responde com IA neste grupo.",
						placeholder: "Ex.: responda curto, com humor e sempre em português.",
						maxLength: 1500,
						rows: 3,
						fromModel: (v) => v || ""
					},
					{
						type: "toggle",
						path: "dinamicPersonality",
						label: "Personalidade se adapta ao grupo",
						hint: "Ela ajusta o jeito de falar com o tempo, a partir das conversas.",
						fromModel: (v) => v !== false
					}
				]
			},
			{
				title: "Regras",
				fields: [
					{
						type: "textarea",
						path: "regras",
						label: "Regras do grupo",
						hint: "Aparecem no comando !regras.",
						maxLength: 5000,
						rows: 6,
						fromModel: (v) => v || "",
						toModel: (v) => (v.trim() ? v : null)
					}
				]
			}
		]
	},
	{
		id: "comandos",
		title: "Comandos",
		icon: "terminal",
		intro: "Crie respostas próprias do grupo e escolha quais comandos da Ravena ficam ligados.",
		widget: "commands",
		cards: [
			{
				title: "Comandos da Ravena",
				fields: [
					{ type: "custom", path: "mutedCategories", render: mutedCategories },
					{
						type: "tags",
						path: "mutedCommands",
						label: "Comandos silenciados",
						hint: "Digite o nome do comando sem o prefixo, como sticker.",
						placeholder: "nome do comando",
						normalize: (v) =>
							v
								.trim()
								.toLowerCase()
								.replace(/^[!/.#]/, "")
					}
				]
			}
		],
		classic: [
			["acc-frequencia", "Frequência de comandos", "Limite de usos por pessoa ou grupo", "gauge"]
		]
	},
	{
		id: "boas-vindas",
		title: "Boas-vindas",
		icon: "hand",
		intro: "O que a Ravena manda quando alguém entra ou sai.",
		widget: "greetings",
		cards: [
			{
				title: "Várias entradas juntas",
				fields: [
					{
						type: "toggle",
						path: "greetingAccumulation.enabled",
						label: "Juntar boas-vindas",
						hint: "Quando muita gente entra perto, manda uma mensagem só para todos.",
						fromModel: Boolean
					},
					{
						type: "number",
						path: "greetingAccumulation.intervalMinutes",
						label: "Esperar quantos minutos",
						when: () => Boolean(read("greetingAccumulation.enabled")),
						fromModel: (v) => v || 30,
						toModel: (v) => Math.max(1, parseInt(v, 10) || 30)
					}
				]
			}
		]
	},
	{
		id: "moderacao",
		title: "Moderação",
		icon: "shield",
		intro: "Filtros que apagam mensagens e quem a Ravena ignora.",
		cards: [
			{
				title: "Links",
				fields: [
					{
						type: "toggle",
						path: "filters.links",
						label: "Apagar links",
						hint: "Mensagens com link são apagadas.",
						fromModel: Boolean
					},
					{
						type: "tags",
						path: "filters.allowedLinks",
						label: "Sites liberados",
						hint: "Links destes domínios ficam. Aceita * como curinga, como *.google.com.",
						placeholder: "youtube.com",
						inputMode: "url",
						when: () => Boolean(read("filters.links")),
						normalize: linkNormalize
					},
					{
						type: "toggle",
						path: "filters.allowAdmins",
						label: "Admins podem tudo",
						hint: "Os filtros não apagam mensagens de administradores.",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "banirSpammers",
						label: "Banir quem faz spam",
						hint: "Remove do grupo quem manda a mesma mensagem em sequência.",
						fromModel: Boolean
					}
				]
			},
			{
				title: "Conteúdo adulto",
				fields: [
					{
						type: "toggle",
						path: "filters.nsfw",
						label: "Apagar conteúdo adulto",
						hint: "Imagens e figurinhas +18 são apagadas.",
						fromModel: Boolean
					},
					{
						type: "range",
						path: "filters.nsfwIntensity",
						label: "Rigor do filtro",
						hint: "Mais rigor apaga mais, mas erra mais em imagens inocentes.",
						min: 0,
						max: 100,
						step: 5,
						format: (v) => `${v}%`,
						when: () => Boolean(read("filters.nsfw")),
						fromModel: (_, root) => nsfwIntensity(root.filters)
					}
				]
			},
			{
				title: "Palavras e pessoas",
				fields: [
					{
						type: "tags",
						path: "filters.words",
						label: "Palavras proibidas",
						hint: "Mensagens com estas palavras ou frases são apagadas.",
						placeholder: "palavra ou frase",
						splitComma: false
					},
					{
						type: "tags",
						path: "filters.regexes",
						label: "Padrões (regex)",
						hint: "Para quem conhece expressões regulares. Ex.: /comprar\\s+seguidores/i",
						placeholder: "/padrão/i",
						splitComma: false,
						validateItem: regexProblem
					},
					{
						type: "tags",
						path: "filters.people",
						label: "Mensagens sempre apagadas de",
						hint: "Número com DDI e DDD, só dígitos.",
						placeholder: "5511999990000",
						inputMode: "tel",
						normalize: digits
					}
				]
			},
			{
				title: "Permissões",
				fields: [
					{
						type: "tags",
						path: "additionalAdmins",
						label: "Admins extras da Ravena",
						hint: "Podem usar comandos de admin da Ravena sem serem admins do grupo.",
						placeholder: "5511999990000",
						inputMode: "tel",
						normalize: digits
					},
					{
						type: "tags",
						path: "ignoredNumbers",
						label: "Números ignorados",
						hint: "A Ravena não responde a estes números.",
						placeholder: "5511999990000",
						inputMode: "tel",
						normalize: digits
					}
				]
			}
		],
		classic: [
			["acc-monitoramento", "Monitoramento", "Palavras vigiadas e ocorrências", "eye"],
			["acc-advertencias", "Advertências", "Avisos dados a membros", "alert"],
			["acc-dossies", "Dossiês", "Histórico de moderação", "archive"]
		]
	},
	{
		id: "mais",
		title: "Mais",
		icon: "grid",
		intro: "Automações, interações, jogos e ferramentas avançadas.",
		cards: [
			{
				title: "Automações",
				fields: [
					{
						type: "toggle",
						path: "autoStt",
						label: "Transcrever áudios",
						hint: "Todo áudio recebe o texto logo abaixo.",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "notificaGrupoFechado",
						label: "Avisar quando o grupo fechar",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "notificaGrupoAberto",
						label: "Avisar quando o grupo abrir",
						fromModel: Boolean
					},
					{
						type: "select",
						path: "autoTranslateTo",
						label: "Traduzir as respostas para",
						options: [
							{ value: "", label: "Não traduzir" },
							...LANGUAGES.map((l) => ({ value: l, label: l }))
						],
						fromModel: (v) => v || "",
						toModel: (v) => v || false
					}
				]
			},
			{
				title: "Interações espontâneas",
				fields: [
					{
						type: "toggle",
						path: "interact.enabled",
						label: "Ravena puxa assunto",
						hint: "De vez em quando ela comenta ou responde sem ser chamada.",
						fromModel: Boolean
					},
					{
						type: "range",
						path: "interact.chance",
						label: "Chance por mensagem",
						min: 1,
						max: 100,
						format: (v) => `${v}%`,
						when: () => Boolean(read("interact.enabled")),
						fromModel: chancePercent,
						toModel: (v) => v * 100
					},
					{
						type: "range",
						path: "interact.cooldown",
						label: "Intervalo mínimo",
						min: 20,
						max: 720,
						step: 10,
						format: minutes,
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => Math.min(720, Math.max(20, parseInt(v, 10) || 30))
					},
					{
						type: "range",
						path: "interact.proporcao",
						label: "IA ou comandos do grupo",
						hint: "Quanto das interações vem da IA. O resto usa os comandos criados aqui.",
						min: 0,
						max: 100,
						step: 5,
						format: (v) => `IA ${v}%`,
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => (v === undefined ? 50 : v)
					},
					{
						type: "toggle",
						path: "interact.useCmds",
						label: "Usar comandos do grupo",
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => v !== false
					},
					{
						type: "toggle",
						path: "interact.voteInPolls",
						label: "Votar em enquetes",
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => v !== false
					}
				]
			},
			{
				title: "Jogos",
				fields: [
					{
						type: "text",
						path: "minecraftServer",
						label: "Servidor de Minecraft",
						hint: "Endereço para o !mine. Ex.: play.exemplo.com ou 1.2.3.4:25565",
						placeholder: "play.exemplo.com",
						inputMode: "url",
						fromModel: formatServer,
						toModel: (v) => (v.trim() ? v.trim().toLowerCase() : null)
					},
					{
						type: "number",
						path: "roleta.timeoutTime",
						label: "Roleta: tempo fora (segundos)",
						hint: "Quanto tempo quem perde na roleta russa fica sem falar. De 10 a 259200.",
						fromModel: (v) => v ?? 300,
						toModel: (v) => Number(v),
						validate: (v) => {
							const n = Number(v);
							return isNaN(n) || n < 10 || n > 259200 ? "Use de 10 a 259200 segundos." : null;
						}
					},
					{
						type: "toggle",
						path: "roleta.silenciar",
						label: "Roleta: silenciar quem perde",
						fromModel: Boolean
					}
				]
			}
		],
		classic: [
			["acc-streams", "Avisos de live e vídeos", "Twitch, Kick, YouTube e TikTok", "tv"],
			["acc-agendamentos", "Agendamentos", "Abrir e fechar o grupo em horários", "clock"],
			["acc-webhooks", "Webhooks", "Mensagens vindas de outros sistemas", "link"],
			["acc-backups", "Backup dos comandos", "Exportar e importar em ZIP", "archive"],
			["acc-membros", "Membros", "Lista de quem está no grupo", "users"],
			["acc-sair", "Tirar a Ravena do grupo", "Saída amigável", "logout"]
		]
	}
];

export function beforeSave() {
	const filters = store.draft.filters;
	if (filters && filters.nsfwIntensity !== store.original.filters?.nsfwIntensity) {
		filters.nsfwThreshold = parseFloat(
			(0.95 - (Number(filters.nsfwIntensity) / 100) * 0.75).toFixed(4)
		);
	}
}

export function allFields() {
	return SECTIONS.flatMap((s) =>
		s.cards.flatMap((c) => c.fields.map((f) => ({ ...f, section: s })))
	);
}

export function renderCards(section) {
	return section.cards.map((c) => card(c.title, c.fields));
}

export function renderClassic(section) {
	if (!section.classic) return null;
	return h(
		"section",
		{ class: "card", "aria-label": "Ferramentas avançadas" },
		h("div", { class: "card-head" }, h("h2", { text: "Ferramentas avançadas" })),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Estas ainda abrem no painel clássico, no mesmo link."
			}),
			h(
				"div",
				{ class: "links" },
				section.classic.map((args) => classicLink(...args))
			)
		)
	);
}
