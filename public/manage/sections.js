import { h, icon } from "./kit.js";
import { card } from "./fields.js";
import { read, write, store } from "./store.js";
import { limitsWidget } from "./limits.js";
import { schedulesWidget } from "./schedules.js";
import { leaveWidget } from "./leave.js";
import { webhooksWidget } from "./webhooks.js";
import { backupWidget } from "./backup.js";
import { membersWidget } from "./members.js";
import { warningsWidget } from "./warnings.js";
import { dossiersWidget } from "./dossiers.js";
import { monitoringRulesWidget, occurrencesWidget } from "./monitoring.js";
import { streamsFor } from "./streams.js";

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

function channelCount(platform) {
	const list = read(platform);
	const n = Array.isArray(list) ? list.length : 0;
	return n === 0 ? "Nenhum canal" : n === 1 ? "1 canal" : `${n} canais`;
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
						keywords: ["nome", "identificador", "apelido do grupo", "painel pv"],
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
						keywords: ["prefixo", "!", "símbolo", "caractere", "comando"],
						label: "Prefixo dos comandos",
						hint: "O caractere antes de cada comando, como ! em !ajuda. Deixe vazio para sem prefixo.",
						maxLength: 1,
						validate: (v) => (v && v.length > 1 ? "O prefixo tem no máximo 1 caractere." : null)
					},
					{
						type: "toggle",
						path: "customIgnoresPrefix",
						keywords: ["sem prefixo", "prefixo", "comandos personalizados"],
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
						keywords: [
							"ia",
							"personalidade",
							"prompt",
							"jeito",
							"gpt",
							"inteligência artificial",
							"comportamento"
						],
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
						keywords: ["ia", "personalidade", "adaptar", "aprender"],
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
						keywords: ["regras", "!regras", "normas", "descrição"],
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
		paths: ["commandLimits"],
		tools: [limitsWidget, backupWidget],
		find: [
			{
				label: "Comandos do grupo",
				hint: "Respostas próprias do grupo, criadas aqui.",
				keywords: ["comando", "personalizado", "resposta", "gatilho", "criar"],
				widget: 0
			},
			{
				label: "Frequência de comandos",
				hint: "Quantas vezes cada comando pode ser usado.",
				keywords: ["limite", "cooldown", "frequência", "spam", "vezes", "intervalo"],
				tool: 0
			},
			{
				label: "Backup dos comandos",
				hint: "Um arquivo ZIP com os comandos do grupo e as mídias deles.",
				keywords: ["backup", "exportar", "importar", "restaurar", "baixar", "arquivo"],
				tool: 1
			}
		],
		cards: [
			{
				title: "Comandos da Ravena",
				fields: [
					{
						type: "custom",
						path: "mutedCategories",
						label: "Categorias silenciadas",
						hint: "Toque numa categoria para os comandos dela pararem de responder no grupo.",
						keywords: [
							"categoria",
							"silenciar",
							"desligar",
							"figurinhas",
							"jogos",
							"ia",
							"downloads"
						],
						render: mutedCategories
					},
					{
						type: "tags",
						path: "mutedCommands",
						keywords: ["silenciar", "desligar", "bloquear", "desativar", "mute", "comando"],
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
		]
	},
	{
		id: "moderacao",
		title: "Moderação",
		icon: "shield",
		intro:
			"Filtros que apagam mensagens, quem a Ravena ignora, palavras vigiadas, advertências e dossiês.",
		tools: [monitoringRulesWidget, occurrencesWidget, warningsWidget, dossiersWidget],
		find: [
			{
				label: "Palavras vigiadas",
				hint: "Avisa os admins quando alguém fala certas palavras.",
				keywords: ["vigiar", "monitorar", "alerta", "palavra", "avisar admins"],
				tool: 0
			},
			{
				label: "Ocorrências",
				hint: "O que as palavras vigiadas já pegaram.",
				keywords: ["ocorrência", "histórico", "registro", "alerta"],
				tool: 1
			},
			{
				label: "Advertências",
				hint: "Advertências dadas a membros do grupo.",
				keywords: ["advertência", "adv", "warn", "punição", "aviso"],
				tool: 2
			},
			{
				label: "Dossiês",
				hint: "Anotações sobre membros.",
				keywords: ["dossiê", "dossie", "ficha", "anotação", "histórico"],
				tool: 3
			}
		],
		cards: [
			{
				title: "Links",
				fields: [
					{
						type: "toggle",
						path: "filters.links",
						keywords: ["link", "url", "anti-link", "antilink", "apagar", "filtro", "divulgação"],
						label: "Apagar links",
						hint: "Mensagens com link são apagadas.",
						fromModel: Boolean
					},
					{
						type: "tags",
						path: "filters.allowedLinks",
						keywords: ["liberar", "permitir", "domínio", "site", "whitelist", "link"],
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
						keywords: ["admin", "administrador", "exceção", "filtro"],
						label: "Admins podem tudo",
						hint: "Os filtros não apagam mensagens de administradores.",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "banirSpammers",
						keywords: ["spam", "flood", "banir", "remover", "repetida"],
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
						keywords: ["nsfw", "+18", "pornografia", "adulto", "nudez", "filtro", "imagem"],
						label: "Apagar conteúdo adulto",
						hint: "Imagens e figurinhas +18 são apagadas.",
						fromModel: Boolean
					},
					{
						type: "range",
						path: "filters.nsfwIntensity",
						keywords: ["rigor", "sensibilidade", "nsfw", "intensidade"],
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
						keywords: ["palavrão", "palavra", "proibida", "censura", "xingamento", "filtro"],
						label: "Palavras proibidas",
						hint: "Mensagens com estas palavras ou frases são apagadas.",
						placeholder: "palavra ou frase",
						splitComma: false
					},
					{
						type: "tags",
						path: "filters.regexes",
						keywords: ["regex", "expressão regular", "padrão", "filtro"],
						label: "Padrões (regex)",
						hint: "Para quem conhece expressões regulares. Ex.: /comprar\\s+seguidores/i",
						placeholder: "/padrão/i",
						splitComma: false,
						validateItem: regexProblem
					},
					{
						type: "tags",
						path: "filters.people",
						keywords: ["pessoa", "número", "apagar", "silenciar", "calar", "membro"],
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
						keywords: ["admin", "administrador", "permissão", "moderador", "extra"],
						label: "Admins extras da Ravena",
						hint: "Podem usar comandos de admin da Ravena sem serem admins do grupo.",
						placeholder: "5511999990000",
						inputMode: "tel",
						normalize: digits
					},
					{
						type: "tags",
						path: "ignoredNumbers",
						keywords: ["ignorar", "bloquear", "número", "bot", "pessoa"],
						label: "Números ignorados",
						hint: "A Ravena não responde a estes números.",
						placeholder: "5511999990000",
						inputMode: "tel",
						normalize: digits
					}
				]
			}
		]
	},
	{
		id: "boas-vindas",
		title: "Boas-vindas",
		icon: "hand",
		intro: "O que a Ravena manda quando alguém entra ou sai.",
		widget: "greetings",
		find: [
			{
				label: "Quando alguém entra",
				hint: "Mensagem de boas-vindas para quem entra no grupo.",
				keywords: ["boas-vindas", "bem-vindo", "entrada", "entrou", "novo membro", "saudação"],
				widget: 0
			},
			{
				label: "Quando alguém sai",
				hint: "Mensagem de despedida para quem sai do grupo.",
				keywords: ["despedida", "saída", "saiu", "tchau", "adeus"],
				widget: 1
			}
		],
		cards: [
			{
				title: "Várias entradas juntas",
				fields: [
					{
						type: "toggle",
						path: "greetingAccumulation.enabled",
						keywords: ["juntar", "acumular", "agrupar", "boas-vindas", "entrada"],
						label: "Juntar boas-vindas",
						hint: "Quando muita gente entra perto, manda uma mensagem só para todos.",
						fromModel: Boolean
					},
					{
						type: "number",
						path: "greetingAccumulation.intervalMinutes",
						keywords: ["minutos", "tempo", "espera", "acumular"],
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
		id: "mais",
		title: "Mais",
		icon: "grid",
		intro:
			"Interações, automações, avisos de live e o resto: membros, webhooks, abrir e fechar o grupo e jogos.",
		paths: ["webhooks", "nicks"],
		tools: [membersWidget, webhooksWidget, schedulesWidget, leaveWidget],
		find: [
			{
				label: "Membros e apelidos",
				hint: "Apelidos que a Ravena usa para cada pessoa.",
				keywords: ["apelido", "nick", "nome", "pessoas", "participantes"],
				tool: 0
			},
			{
				label: "Webhooks",
				hint: "Mensagens enviadas ao grupo por outros sistemas.",
				keywords: ["webhook", "integração", "api", "url", "automação externa"],
				tool: 1
			},
			{
				label: "Abrir e fechar o grupo",
				hint: "Horários para o grupo abrir e fechar sozinho.",
				keywords: ["agendar", "agendamento", "horário", "fechar", "abrir", "trancar", "noite"],
				tool: 2
			},
			{
				label: "Tirar a Ravena do grupo",
				hint: "A Ravena sai do grupo.",
				keywords: ["sair", "remover", "expulsar", "bot", "despedida"],
				tool: 3
			}
		],
		cards: [
			{
				title: "Jogos",
				fields: [
					{
						type: "text",
						path: "minecraftServer",
						keywords: ["minecraft", "mine", "servidor", "ip", "jogo"],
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
						keywords: ["roleta", "russa", "tempo", "castigo", "jogo"],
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
						keywords: ["roleta", "silenciar", "calar", "jogo"],
						label: "Roleta: silenciar quem perde",
						fromModel: Boolean
					}
				]
			}
		]
	},
	{
		id: "interacoes",
		parent: "mais",
		blurb: "Puxar assunto sozinha",
		title: "Interações",
		icon: "sparkles",
		intro: "A Ravena puxando assunto sozinha: se liga, com que frequência e de onde vêm as falas.",
		cards: [
			{
				title: "Interações espontâneas",
				fields: [
					{
						type: "toggle",
						path: "interact.enabled",
						keywords: ["interação", "puxar assunto", "espontânea", "conversar", "falar sozinha"],
						label: "Ravena puxa assunto",
						hint: "De vez em quando ela comenta ou responde sem ser chamada.",
						fromModel: Boolean
					},
					{
						type: "range",
						path: "interact.chance",
						keywords: ["chance", "probabilidade", "frequência", "porcentagem"],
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
						keywords: ["intervalo", "cooldown", "tempo", "espera", "frequência"],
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
						keywords: ["ia", "proporção", "comandos"],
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
						keywords: ["comandos", "personalizados"],
						label: "Usar comandos do grupo",
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => v !== false
					},
					{
						type: "toggle",
						path: "interact.voteInPolls",
						keywords: ["enquete", "votar", "poll"],
						label: "Votar em enquetes",
						when: () => Boolean(read("interact.enabled")),
						fromModel: (v) => v !== false
					}
				]
			}
		]
	},
	{
		id: "automacoes",
		parent: "mais",
		blurb: "Áudios, avisos e tradução",
		title: "Automações",
		icon: "clock",
		intro:
			"O que a Ravena faz sozinha: transcrever áudios, avisar abertura e fechamento e traduzir.",
		cards: [
			{
				title: "Áudio, avisos e tradução",
				fields: [
					{
						type: "toggle",
						path: "autoStt",
						keywords: ["áudio", "audio", "transcrição", "transcrever", "voz", "texto"],
						label: "Transcrever áudios",
						hint: "Todo áudio recebe o texto logo abaixo.",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "notificaGrupoFechado",
						keywords: ["fechar", "fechado", "aviso", "notificar"],
						label: "Avisar quando o grupo fechar",
						fromModel: Boolean
					},
					{
						type: "toggle",
						path: "notificaGrupoAberto",
						keywords: ["abrir", "aberto", "aviso", "notificar"],
						label: "Avisar quando o grupo abrir",
						fromModel: Boolean
					},
					{
						type: "select",
						path: "autoTranslateTo",
						keywords: ["traduzir", "tradução", "idioma", "língua", "inglês", "espanhol"],
						label: "Traduzir as respostas para",
						options: [
							{ value: "", label: "Não traduzir" },
							...LANGUAGES.map((l) => ({ value: l, label: l }))
						],
						fromModel: (v) => v || "",
						toModel: (v) => v || false
					}
				]
			}
		]
	},
	{
		id: "twitch",
		parent: "mais",
		blurb: () => channelCount("twitch"),
		title: "Twitch",
		icon: "tv",
		intro: "Avise o grupo quando um canal do Twitch entrar em live.",
		paths: ["twitch"],
		tools: [streamsFor("twitch")],
		find: [
			{
				label: "Canais do Twitch",
				hint: "Avisos de live, mensagens, nome e foto do grupo durante a live.",
				keywords: ["live", "stream", "canal", "aviso", "notificação", "ao vivo"],
				tool: 0
			}
		],
		cards: []
	},
	{
		id: "kick",
		parent: "mais",
		blurb: () => channelCount("kick"),
		title: "Kick",
		icon: "tv",
		intro: "Avise o grupo quando um canal do Kick entrar em live.",
		paths: ["kick"],
		tools: [streamsFor("kick")],
		find: [
			{
				label: "Canais do Kick",
				hint: "Avisos de live, mensagens, nome e foto do grupo durante a live.",
				keywords: ["live", "stream", "canal", "aviso", "notificação", "ao vivo"],
				tool: 0
			}
		],
		cards: []
	},
	{
		id: "youtube",
		parent: "mais",
		blurb: () => channelCount("youtube"),
		title: "YouTube",
		icon: "video",
		intro: "Avise o grupo quando um canal do YouTube entrar em vídeo novo ou live.",
		paths: ["youtube"],
		tools: [streamsFor("youtube")],
		find: [
			{
				label: "Canais do YouTube",
				hint: "Avisos de vídeo novo ou live, mensagens, nome e foto do grupo durante a live.",
				keywords: ["live", "stream", "canal", "aviso", "notificação", "ao vivo", "vídeo", "video"],
				tool: 0
			}
		],
		cards: []
	},
	{
		id: "tiktok",
		parent: "mais",
		blurb: () => channelCount("tiktok"),
		title: "TikTok",
		icon: "video",
		intro: "Avise o grupo quando um canal do TikTok entrar em vídeo novo ou live.",
		paths: ["tiktok"],
		tools: [streamsFor("tiktok")],
		find: [
			{
				label: "Canais do TikTok",
				hint: "Avisos de vídeo novo ou live, mensagens, nome e foto do grupo durante a live.",
				keywords: ["live", "stream", "canal", "aviso", "notificação", "ao vivo", "vídeo", "video"],
				tool: 0
			}
		],
		cards: []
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
