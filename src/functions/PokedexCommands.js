const axios = require("axios");
const Logger = require("../utils/Logger");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const telemetry = require("../telemetry");

const logger = new Logger("pokedex-commands");

const POKEAPI_BASE_URL = "https://pokeapi.co/api/v2";
const HTTP_TIMEOUT_MS = 10000;

// Cache em memória: os dados da PokéAPI nunca mudam, então cada
// pokemon/espécie já consultada fica guardada até o container reiniciar.
const cachePokemon = new Map();
let cacheTotalEspecies = null;

// Tipos da PokéAPI traduzidos para PT-BR
const TIPOS_PT = {
	normal: "Normal",
	fire: "Fogo",
	water: "Água",
	electric: "Elétrico",
	grass: "Planta",
	ice: "Gelo",
	fighting: "Lutador",
	poison: "Veneno",
	ground: "Terrestre",
	flying: "Voador",
	psychic: "Psíquico",
	bug: "Inseto",
	rock: "Pedra",
	ghost: "Fantasma",
	dragon: "Dragão",
	dark: "Sombrio",
	steel: "Aço",
	fairy: "Fada"
};

// Emojis por tipo, para deixar a ficha visual
const EMOJI_TIPO = {
	normal: "⚪",
	fire: "🔥",
	water: "💧",
	electric: "⚡",
	grass: "🌿",
	ice: "❄️",
	fighting: "🥊",
	poison: "☠️",
	ground: "🪨",
	flying: "🕊️",
	psychic: "🔮",
	bug: "🐛",
	rock: "🪵",
	ghost: "👻",
	dragon: "🐉",
	dark: "🌑",
	steel: "⚙️",
	fairy: "✨"
};

/**
 * Normaliza o nome digitado pelo usuário para o formato da PokéAPI
 * (minúsculas, sem acentos, espaços viram hífen)
 * @param {string} texto
 * @returns {string}
 */
function normalizarNome(texto) {
	return String(texto ?? "")
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/'/g, "")
		.replace(/[\s.]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/**
 * Traduz a lista de tipos da PokéAPI para PT-BR com emoji
 * @param {Array<{type: {name: string}}>} tipos
 * @returns {string[]} ex.: ["🔥 Fogo", "🕊️ Voador"]
 */
function traduzirTipos(tipos) {
	if (!Array.isArray(tipos)) return [];
	return tipos.map((t) => {
		const nome = t?.type?.name ?? "";
		const pt = TIPOS_PT[nome] ?? nome;
		const emoji = EMOJI_TIPO[nome] ?? "❔";
		return `${emoji} ${pt}`;
	});
}

/**
 * Capitaliza a primeira letra do nome (mantém o resto como a API devolve)
 * @param {string} nome
 * @returns {string}
 */
function capitalizar(nome) {
	const str = String(nome ?? "");
	return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Formata a altura da PokéAPI (decímetros) em metros legíveis
 * @param {number} decimetros
 * @returns {string}
 */
function formatarAltura(decimetros) {
	if (!Number.isFinite(decimetros)) return "?";
	const metros = decimetros / 10;
	return `${metros.toFixed(1).replace(".", ",")} m`;
}

/**
 * Formata o peso da PokéAPI (hectogramas) em kg legíveis
 * @param {number} hectogramas
 * @returns {string}
 */
function formatarPeso(hectogramas) {
	if (!Number.isFinite(hectogramas)) return "?";
	const kg = hectogramas / 10;
	return `${kg.toFixed(1).replace(".", ",")} kg`;
}

/**
 * Numera a entrada na Pokédex com zero à esquerda (ex.: #0025)
 * @param {number} id
 * @returns {string}
 */
function formatarNumeroPokedex(id) {
	return `#${String(id).padStart(4, "0")}`;
}

/**
 * Busca Pokémon na PokéAPI por nome ou número, com cache em memória
 * @param {string|number} query - Nome normalizado ou id numérico
 * @returns {Promise<Object|null>} - Objeto da API ou null se não encontrado
 */
async function fetchPokemon(query) {
	const chave = String(query ?? "")
		.trim()
		.toLowerCase();
	if (!chave) return null;
	if (/^\d+$/.test(chave) && Number.parseInt(chave, 10) <= 0) return null;
	if (cachePokemon.has(chave)) return cachePokemon.get(chave);

	return telemetry.withSpan(
		"pokedex fetch",
		{ attributes: { "ravena.pokedex.query_type": /^\d+$/.test(chave) ? "id" : "nome" } },
		async () => {
			try {
				const response = await axios.get(
					`${POKEAPI_BASE_URL}/pokemon/${encodeURIComponent(chave)}`,
					{
						timeout: HTTP_TIMEOUT_MS
					}
				);
				const data = response.data ?? null;
				if (!data || (!data.id && !data.name)) return null;
				cachePokemon.set(chave, data);
				if (data.id !== undefined && data.id !== null) cachePokemon.set(String(data.id), data);
				if (data.name) cachePokemon.set(String(data.name).toLowerCase(), data);
				return data;
			} catch (err) {
				if (err?.response?.status === 404) return null;
				throw err;
			}
		}
	);
}

/**
 * Total de espécies conhecidas (cacheado), para sortear um id válido
 * @returns {Promise<number>}
 */
async function obterTotalEspecies() {
	if (cacheTotalEspecies !== null) return cacheTotalEspecies;
	const response = await axios.get(`${POKEAPI_BASE_URL}/pokemon-species?limit=1`, {
		timeout: HTTP_TIMEOUT_MS
	});
	const count = Number.parseInt(response.data?.count, 10);
	cacheTotalEspecies = Number.isFinite(count) && count > 0 ? count : 1025;
	return cacheTotalEspecies;
}

/**
 * Sorteia um Pokémon aleatório (id entre 1 e o total de espécies)
 * @returns {Promise<Object|null>}
 */
async function fetchPokemonAleatorio() {
	const total = await obterTotalEspecies();
	const id = 1 + Math.floor(Math.random() * total);
	return fetchPokemon(id);
}

/**
 * Baixa a sprite oficial do Pokémon como mídia base64
 * @param {Object} pokemon - Objeto da PokéAPI
 * @returns {Promise<Object|null>} - Media para ReturnMessage ou null se falhar
 */
async function fetchSprite(pokemon) {
	const url =
		pokemon?.sprites?.other?.["official-artwork"]?.front_default ??
		pokemon?.sprites?.front_default ??
		null;
	if (!url) return null;
	try {
		const response = await axios.get(url, {
			responseType: "arraybuffer",
			timeout: HTTP_TIMEOUT_MS
		});
		const mimetype = response.headers["content-type"] || "image/png";
		return {
			mimetype,
			data: Buffer.from(response.data).toString("base64"),
			filename: `${pokemon?.name || "pokemon"}.png`,
			isMessageMedia: true
		};
	} catch (err) {
		logger.debug?.("[pokedex] Falha ao baixar sprite:", err?.message);
		return null;
	}
}

/**
 * Monta a legenda da ficha do Pokémon
 * @param {Object} pokemon - Objeto da PokéAPI
 * @param {boolean} [aleatorio] - Sorteia aleatório (muda o título)
 * @returns {string}
 */
function montarMensagemPokedex(pokemon, aleatorio = false) {
	const nome = capitalizar(pokemon?.name ?? "?");
	const numero = formatarNumeroPokedex(pokemon?.id ?? 0);
	const tipos = traduzirTipos(pokemon?.types);
	const altura = formatarAltura(pokemon?.height);
	const peso = formatarPeso(pokemon?.weight);
	const habilidades = (pokemon?.abilities ?? [])
		.filter((a) => a?.ability?.name)
		.map(
			(a) =>
				capitalizar(String(a.ability.name).replaceAll("-", " ")) + (a.is_hidden ? " (oculta)" : "")
		);

	const linhas = [
		aleatorio ? `🎲 *Pokémon aleatório:* ${nome} ${numero}` : `📕 *Pokédex:* ${nome} ${numero}`,
		`🏷️ _Tipos:_ ${tipos.length ? tipos.join(" · ") : "?"}`,
		`📏 ${altura} · ⚖️ ${peso}`
	];
	if (habilidades.length) {
		linhas.push(`✨ _Habilidades:_ ${habilidades.slice(0, 3).join(", ")}`);
	}
	return linhas.join("\n");
}

/**
 * Método do comando !pokedex
 * @param {Object} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array<string>} args - Argumentos do comando
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
 */
async function consultarPokedex(bot, message, args) {
	const chatId = message.group ?? message.author;
	const query = args.join(" ").trim();
	const querySemHash = query.replace(/^#/, "");
	const aleatorio = !query || /^(random|aleatorio|aleatório|sorteio)$/i.test(query);
	const quotedMessageId = message.origin?.id?._serialized;

	try {
		let pokemon = null;
		if (aleatorio) {
			pokemon = await fetchPokemonAleatorio();
		} else if (/^\d+$/.test(querySemHash)) {
			pokemon = await fetchPokemon(Number.parseInt(querySemHash, 10));
		} else {
			pokemon = await fetchPokemon(normalizarNome(query));
		}

		if (!pokemon) {
			telemetry.setAttrs({
				"ravena.pokedex.found": false,
				"ravena.pokedex.random": aleatorio,
				"app.outcome": "rejected",
				"app.reject.reason": "pokemon_nao_encontrado"
			});
			return new ReturnMessage({
				chatId,
				content: aleatorio
					? "❌ A PokéAPI caiu fora. Tenta de novo em instantes!"
					: `❌ Não achei nenhum Pokémon chamado _"${query}"_. Confere o nome ou tenta pelo número, ex.: \`!pokedex 25\``,
				options: {
					quotedMessageId,
					goReply: message.origin
				}
			});
		}

		telemetry.setAttrs({ "ravena.pokedex.found": true, "ravena.pokedex.random": aleatorio });

		const caption = montarMensagemPokedex(pokemon, aleatorio);
		const sprite = await fetchSprite(pokemon);

		if (sprite) {
			return new ReturnMessage({
				chatId,
				content: sprite,
				options: {
					caption,
					quotedMessageId,
					goReply: message.origin
				},
				reaction: "📕"
			});
		}

		// Sem sprite: manda só a ficha em texto
		return new ReturnMessage({
			chatId,
			content: `${caption}\n\n_🖼️ (sem imagem disponível)_`,
			options: {
				quotedMessageId,
				goReply: message.origin
			},
			reaction: "📕"
		});
	} catch (error) {
		logger.error("Erro ao consultar Pokédex:", error);
		telemetry.recordError(telemetry.activeSpan(), error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao consultar a Pokédex. Tenta de novo em instantes!",
			options: {
				quotedMessageId,
				goReply: message.origin
			}
		});
	}
}

// Criar array de comandos usando a classe Command
const commands = [
	new Command({
		name: "pokedex",
		cooldown: 10,
		description: "Consulta dados de um Pokémon na Pokédex (PokéAPI), com imagem oficial",
		category: "cultura",
		usage: "!pokedex pikachu",
		aliases: ["poke"],
		timeout: 30,
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "📕"
		},
		method: consultarPokedex
	})
];

const helper = {
	about:
		"Consulta de Pokémon na Pokédex via PokéAPI, com tipos, altura, peso, habilidades e arte oficial",
	implementation:
		"Busca o Pokémon por nome ou número na PokéAPI (com cache em memória) e monta a ficha com tipos traduzidos para PT-BR, altura, peso, habilidades e sprite oficial; sem argumento ou com 'random' sorteia um Pokémon aleatório",
	tags: "pokemon,pokedex,pokeapi,consulta,ficha,jogo,cultura",
	cmds: [
		{
			cmd: "!pokedex",
			desc: "Busca a ficha de um Pokémon (tipos, altura, peso, habilidades e imagem)",
			usage: ["!pokedex pikachu", "!pokedex 25", "!pokedex random"],
			category: "cultura"
		}
	]
};

module.exports = {
	helper,
	commands,
	consultarPokedex,
	fetchPokemon,
	fetchPokemonAleatorio,
	normalizarNome,
	traduzirTipos,
	capitalizar,
	formatarAltura,
	formatarPeso,
	formatarNumeroPokedex,
	montarMensagemPokedex,
	TIPOS_PT
};
