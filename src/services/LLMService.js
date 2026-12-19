const axios = require("axios");
const cheerio = require("cheerio");
const Logger = require("../utils/Logger");
const fs = require("fs");
const path = require("path");
const Database = require("../utils/Database");
const Queue = require("./Queue");
const ServiceProviderService = require("./ServiceProviderService");
const CommandsHelper = require("../utils/CommandsHelper");
const HumanizerHelper = require("../utils/HumanizerHelper");

const TOOL_CALLING_POLICY = `### POLÍTICA OBRIGATÓRIA DE USO DE FERRAMENTAS:
1. SEMPRE que o usuário fizer uma pergunta ou solicitação que possa ser respondida, enriquecida ou executada por uma ferramenta disponível (ex: previsão do tempo, horário/data, pesquisas na web, notícias, cotações/preços, wikipedia, filmes/séries no IMDb, animes, dados de placa de veículo, letras de música, jogos grátis, horóscopo, rankings do chat ou executar comandos nativos do bot via execute_bot_command), você DEVE chamar a ferramenta correspondente diretamente.
2. Priorize executar a ferramenta para trazer a resposta ou ação pronta ao usuário; você pode complementar sua resposta sugerindo e ensinando o comando correspondente do bot (ex: '!clima <cidade>').
3. Não peça confirmação prévia nem faça perguntas antes de buscar informações de leitura ou executar comandos. Invoque a ferramenta imediatamente.
4. Para eventos recentes, dados em tempo real ou informações fora do seu conhecimento prévio, SEMPRE use as ferramentas de busca na web (web_search / fetch_web_content).
5. Para gerar uma imagem a pedido do usuário, use a ferramenta generate_image (geração livre via Bonsai, sem estética fixa) em vez de execute_bot_command com '!imagine' — passe o prompt completo do usuário, sem acrescentar estilo, estética ou contexto próprio.`;

/**
 * Serviço para interagir com APIs de LLM
 */
class LLMService {
	/**
	 * Get Singleton Instance
	 * @param {Object} config - Configuration options (only used on first creation)
	 * @returns {LLMService}
	 */
	static getInstance(config = {}) {
		if (!LLMService.instance) {
			LLMService.instance = new LLMService(config);
		}
		return LLMService.instance;
	}

	/**
	 * Cria um novo serviço LLM (Private - use getInstance)
	 * @param {Object} config - Opções de configuração
	 */
	constructor(config = {}) {
		this.logger = new Logger("llm-service");
		this.apiTimeout = config.apiTimeout ?? 60000;

		// Initialize Database for stats
		this.database = Database.getInstance();
		this.DB_NAME = "llm_stats";

		// Queue System
		const queueConcurrency = config.concurrency ?? 2;
		const queueTaskTimeout = config.taskTimeout ?? 20000;
		this.queue = new Queue({ concurrency: queueConcurrency, taskTimeout: queueTaskTimeout });

		this.database.getSQLiteDb(
			this.DB_NAME,
			`
			CREATE TABLE IF NOT EXISTS usage_stats (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				timestamp INTEGER,
				provider TEXT,
				model TEXT,
				request_type TEXT,
				input_tokens INTEGER,
				output_tokens INTEGER,
				is_success INTEGER DEFAULT 1,
				api_user TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_timestamp ON usage_stats(timestamp);
			CREATE TABLE IF NOT EXISTS request_outcomes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				timestamp INTEGER,
				request_type TEXT,
				outcome TEXT,
				attempts INTEGER DEFAULT 1,
				provider_failures INTEGER DEFAULT 0,
				final_provider TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_outcomes_timestamp ON request_outcomes(timestamp);
			`,
			true
		);

		// Migration: Add is_success and api_user columns if they don't exist
		try {
			this.database
				.dbRun(this.DB_NAME, `ALTER TABLE usage_stats ADD COLUMN is_success INTEGER DEFAULT 1`)
				.catch(() => {}); // Ignore error if column already exists
			this.database
				.dbRun(this.DB_NAME, `ALTER TABLE usage_stats ADD COLUMN api_user TEXT`)
				.catch(() => {}); // Ignore error if column already exists
		} catch (e) {
			// Silent fail on migration error
		}

		this.serviceProviderService = ServiceProviderService.getInstance();
		this.buildProviders();

		this.lastQueueChangeTimestamp = 0;
		this.resetQueueTimeout = 30 * 1000; // 30 segundos
	}

	/**
	 * Definição das ferramentas/functions disponíveis para o LLM.
	 * @returns {Array<Object>}
	 */
	getTools() {
		return [
			{
				type: "function",
				function: {
					name: "web_search",
					description:
						"Pesquisa na web por informações atualizadas, notícias, preços, fatos recentes ou respostas para perguntas gerais quando o link exato não for conhecido.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description: "Termos ou frase de busca (ex: 'peugeot 207 preco tabela fipe hoje')"
							}
						},
						required: ["query"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "fetch_web_content",
					description:
						"Busca e extrai o conteúdo textual ou markdown de uma URL da web para obter informações detalhadas ou consultar links completos.",
					parameters: {
						type: "object",
						properties: {
							url: {
								type: "string",
								description: "A URL completa da página web (ex: https://exemplo.com/noticia)"
							}
						},
						required: ["url"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_command_info",
					description:
						"Obtém informações detalhadas, sintaxe exata, parâmetros, exemplos práticos de uso e comandos relacionados diretamente das definições de um comando do bot Ravena ou de gerenciamento (!g-).",
					parameters: {
						type: "object",
						properties: {
							command: {
								type: "string",
								description:
									"Nome do comando a consultar (ex: 'pescar', 'clima', 'g-addCmd', 'g-banir', 'mu-roll', 'stt')"
							}
						},
						required: ["command"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "commands_helper",
					description:
						"Busca comandos e funcionalidades do bot Ravena por palavra-chave, ou lista todos os comandos de uma categoria, para descobrir quais comandos utilizar. Para a sintaxe de um comando cujo nome você já sabe, use get_command_info.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description:
									"Termo de busca, funcionalidade ou palavra-chave (ex: 'criar comando personalizado', 'bloquear links', 'pesca', 'tts', 'clima')"
							},
							category: {
								type: "string",
								description:
									"Categoria para listar todos os seus comandos (ex: 'stickers', 'ia', 'jogos', 'downloaders', 'voz', 'utilidades', 'gerenciamento', 'mudae', 'busca', 'geral', 'midia', 'interacao', 'all')"
							}
						},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_current_time",
					description:
						"Retorna a data atual, horário preciso em tempo real, dia da semana, mês, ano e fuso horário oficial (America/Sao_Paulo / UTC-3). Use sempre que precisar saber que dia ou hora é hoje.",
					parameters: {
						type: "object",
						properties: {},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_weather",
					description:
						"Consulta a previsão do tempo meteorológica detalhada e atualizada em tempo real (temperatura atual, sensação térmica, umidade, vento, chuva e previsão dos próximos dias) para uma cidade ou estado.",
					parameters: {
						type: "object",
						properties: {
							city: {
								type: "string",
								description:
									"Nome da cidade e opcionalmente estado/país (ex: 'São Paulo', 'Belo Horizonte - MG', 'Lisboa')"
							}
						},
						required: ["city"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_wikipedia",
					description:
						"Pesquisa na enciclopédia Wikipédia em português por resumos confiáveis, artigos históricos, biografias, conceitos científicos e fatos.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description:
									"Termo, nome ou assunto a pesquisar na Wikipedia (ex: 'Albert Einstein', 'Inteligência Artificial', 'Segunda Guerra Mundial')"
							}
						},
						required: ["query"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_imdb",
					description:
						"Pesquisa informações detalhadas sobre filmes, séries e programas de TV no IMDb (ano, nota, sinopse, diretor, elenco, gênero, duração).",
					parameters: {
						type: "object",
						properties: {
							title: {
								type: "string",
								description:
									"Título do filme ou série a pesquisar (ex: 'Interestelar', 'Breaking Bad', 'O Poderoso Chefão')"
							}
						},
						required: ["title"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_anime",
					description:
						"Pesquisa informações detalhadas sobre animes japoneses no MyAnimeList (episódios, estúdio, nota, ranking, status de exibição, sinopse em português).",
					parameters: {
						type: "object",
						properties: {
							name: {
								type: "string",
								description:
									"Nome do anime a pesquisar (ex: 'Naruto', 'Frieren', 'Attack on Titan', 'Death Note')"
							}
						},
						required: ["name"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_game",
					description:
						"Pesquisa informações detalhadas sobre jogos eletrônicos e videogames no IGDB (ano de lançamento, plataformas, desenvolvedores, gêneros, avaliação agregada e sinopse).",
					parameters: {
						type: "object",
						properties: {
							name: {
								type: "string",
								description:
									"Nome do jogo a pesquisar (ex: 'The Witcher 3', 'Elden Ring', 'Chrono Trigger', 'Hollow Knight')"
							}
						},
						required: ["name"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "query_vehicle_plate",
					description:
						"Consulta dados cadastrais, modelo, ano de fabricação, cor, município e histórico de preços na Tabela FIPE de um veículo brasileiro através de sua placa (antiga ou Mercosul).",
					parameters: {
						type: "object",
						properties: {
							plate: {
								type: "string",
								description: "Placa do veículo a consultar (ex: 'ABC1234' ou 'ABC1D23')"
							}
						},
						required: ["plate"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "query_fipe_price",
					description:
						"Consulta o preço de veículos na Tabela FIPE (Brasil) por modelo, ano e combustível. Retorna as versões encontradas por ordem de relevância, com preço atual, mês de referência, histórico mensal e comparações (mês anterior e mesmo mês do ano passado). Use quando o usuário quiser saber quanto vale um carro/moto/caminhão por modelo, ex: 'Fiat Palio ELX 2005' ou 'Volvo S60 T5 Dynamic 2011'.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description:
									"Descrição do veículo com marca, modelo e opcionalmente ano/versão/combustível (ex: 'palio elx 2005 fire 1.0', 'volvo s60 t5 dynamic 2011')"
							}
						},
						required: ["query"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "check_live_streams",
					description:
						"Verifica o status em tempo real das transmissões e canais de streamers monitorados pelo bot (Twitch, Kick, YouTube e TikTok), exibindo quem está ao vivo, jogo, título e espectadores.",
					parameters: {
						type: "object",
						properties: {
							platform: {
								type: "string",
								description:
									"Plataforma opcional para filtrar: 'twitch', 'kick', 'youtube', 'tiktok' ou 'all' (padrão: 'all')"
							}
						},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "query_metar_aviation",
					description:
						"Consulta o boletim meteorológico oficial de aeródromos e aeroportos (METAR/TAF) para aviação a partir do código ICAO do aeroporto (ex: SBGR para Guarulhos, SBRJ para Santos Dumont, SBPA para Porto Alegre).",
					parameters: {
						type: "object",
						properties: {
							icao: {
								type: "string",
								description:
									"Código ICAO de 4 letras do aeroporto (ex: 'SBGR', 'SBSP', 'SBGL', 'SBRJ', 'SBPA')"
							}
						},
						required: ["icao"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_lyrics",
					description:
						"Pesquisa e retorna a letra completa de uma música (com nome da faixa, artista e letra sincronizada/original).",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description:
									"Nome da música e opcionalmente o artista (ex: 'Bohemian Rhapsody Queen', 'Tempo Perdido Legião Urbana')"
							}
						},
						required: ["query"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_gaming_freebies",
					description:
						"Consulta e lista jogos gratuitos, brindes, DLCs e promoções de 100% de desconto disponíveis no momento para resgate (Steam, Epic Games, GOG, PC, consoles) e o valor total economizado.",
					parameters: {
						type: "object",
						properties: {
							platform: {
								type: "string",
								description:
									"Plataforma opcional para filtrar: 'pc', 'steam', 'epic-games-store', 'gog', 'ps4', 'ps5', 'xbox-one', 'all' (padrão: 'all')"
							}
						},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "search_steam",
					description:
						"Pesquisa informações, preços atuais em Reais (BRL), porcentagens de desconto e detalhes de jogos na loja da Steam (Steam Store), ou consulta conquistas/platinas de um usuário.",
					parameters: {
						type: "object",
						properties: {
							query: {
								type: "string",
								description:
									"Nome do jogo para pesquisar o preço/dados, ou nome de usuário da Steam"
							},
							type: {
								type: "string",
								description:
									"Tipo de consulta: 'game' (padrão) para pesquisar jogo/preço na loja, ou 'profile' para platinas de usuário",
								enum: ["game", "profile"]
							}
						},
						required: ["query"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_daily_horoscope",
					description:
						"Consulta a previsão diária do horóscopo e astrologia para um signo específico do zodíaco ou para todos os signos (Áries, Touro, Gêmeos, Câncer, Leão, Virgem, Libra, Escorpião, Sagitário, Capricórnio, Aquário, Peixes).",
					parameters: {
						type: "object",
						properties: {
							signo: {
								type: "string",
								description:
									"Nome do signo do zodíaco (ex: 'Áries', 'Touro', 'Gêmeos', 'Câncer', 'Leão', 'Virgem', 'Libra', 'Escorpião', 'Sagitário', 'Capricórnio', 'Aquário', 'Peixes') ou vazio para todos"
							}
						},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "get_group_ranking_stats",
					description:
						"Consulta o ranking e estatísticas dos membros mais ativos e com mais mensagens enviadas no grupo do WhatsApp atual.",
					parameters: {
						type: "object",
						properties: {},
						required: []
					}
				}
			},
			{
				type: "function",
				function: {
					name: "execute_bot_command",
					description:
						"Executa um comando ou funcionalidade nativa do bot Ravena no chat (ex: 'pescar', 'd20', 'roll', 'slots', 'audio', 's', 'tarot', 'figrandom', etc.) ou comando personalizado do grupo quando o usuário solicitar para realizar uma ação, jogar ou invocar um recurso em vez de apenas tirar uma dúvida.",
					parameters: {
						type: "object",
						properties: {
							command: {
								type: "string",
								description:
									"Nome do comando a ser executado sem o prefixo '!' (ex: 'pescar', 'd20', 'roll', 'slots', 'audio', 'tarot', 'figrandom', 's')"
							},
							args: {
								type: "string",
								description:
									"Argumentos adicionais do comando, se houver (ex: '20' para rolar d20, 'gemidão' para áudio, etc.)"
							}
						},
						required: ["command"]
					}
				}
			},
			{
				type: "function",
				function: {
					name: "generate_image",
					description:
						"Gera uma imagem a partir de uma descrição textual usando o modelo Bonsai, em modo livre: o prompt é enviado exatamente como descrito, sem sufixo de estética fixa (diferente de '!imagine'). Use quando o usuário pedir para criar, desenhar ou gerar uma imagem. A imagem gerada é entregue ao usuário automaticamente; responda apenas confirmando em texto.",
					parameters: {
						type: "object",
						properties: {
							prompt: {
								type: "string",
								description:
									"Descrição completa da imagem desejada, exatamente como o usuário pediu (sem acrescentar estilo, estética ou contexto próprio)."
							},
							width: {
								type: "integer",
								minimum: 256,
								maximum: 2048,
								description: "Largura da imagem em pixels (padrão 768)."
							},
							height: {
								type: "integer",
								minimum: 256,
								maximum: 2048,
								description: "Altura da imagem em pixels (padrão 768)."
							},
							steps: {
								type: "integer",
								minimum: 1,
								maximum: 50,
								description: "Número de passos de geração (padrão 6)."
							},
							guidance: {
								type: "number",
								minimum: 0,
								maximum: 20,
								description: "Força de aderência ao prompt (padrão 3.5)."
							}
						},
						required: ["prompt"]
					}
				}
			}
		];
	}

	/**
	 * Decodifica URLs redirecionadas do Bing (formato /ck/a?&u=a1<base64>).
	 * @param {string} rawUrl - URL bruta do Bing
	 * @returns {string} - URL real decodificada
	 * @private
	 */
	_decodeBingUrl(rawUrl) {
		if (!rawUrl) return "";
		if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
			if (rawUrl.includes("bing.com/ck/a?")) {
				const uMatch = rawUrl.match(/[?&]u=a1([^&]+)/);
				if (uMatch) {
					try {
						let base64 = uMatch[1].replace(/[-_]/g, (m) => (m === "-" ? "+" : "/"));
						while (base64.length % 4 !== 0) base64 += "=";
						return Buffer.from(base64, "base64").toString("utf8");
					} catch (e) {}
				}
			}
			return rawUrl;
		}
		return rawUrl;
	}

	/**
	 * Realiza pesquisa na web usando DuckDuckGo com fallbacks para Bing e DDG Instant Answer.
	 * @param {string} query - Termo de busca
	 * @returns {Promise<string>} - Resultados formatados ou mensagem amigável
	 */
	async searchWeb(query) {
		if (!query || typeof query !== "string") {
			return "Nenhum termo de pesquisa fornecido.";
		}

		const cleanQuery = query.trim();
		this.logger.info(`[searchWeb] Iniciando busca web para: "${cleanQuery}"`);

		// Tentativa 1: DuckDuckGo HTML
		try {
			this.logger.info(`[searchWeb] [Tentativa 1 - DuckDuckGo] Buscando "${cleanQuery}"`);
			const res = await axios.get("https://html.duckduckgo.com/html/", {
				params: { q: cleanQuery },
				headers: {
					"User-Agent":
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/119.0",
					Accept:
						"text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
					"Accept-Language": "pt-BR,pt;q=0.8,en-US;q=0.5,en;q=0.3",
					"Sec-Fetch-Dest": "document",
					"Sec-Fetch-Mode": "navigate",
					"Sec-Fetch-Site": "none",
					"Sec-Fetch-User": "?1",
					"Upgrade-Insecure-Requests": "1"
				},
				timeout: 10000
			});

			if (res.status !== 200) {
				throw new Error(`HTTP ${res.status}`);
			}

			const $ = cheerio.load(res.data);
			const results = [];
			$(".result").each((i, el) => {
				if (results.length >= 5) return;
				const title = $(el).find(".result__title a").text().trim();
				let rawUrl = $(el).find(".result__title a").attr("href");
				const snippet = $(el).find(".result__snippet").text().trim();
				if (rawUrl && rawUrl.includes("uddg=")) {
					const match = rawUrl.match(/uddg=([^&]+)/);
					if (match) rawUrl = decodeURIComponent(match[1]);
				}
				if (title && rawUrl) {
					results.push({ title, url: rawUrl, snippet });
				}
			});

			if (results.length > 0) {
				this.logger.info(
					`[searchWeb] [Tentativa 1 - DuckDuckGo] Sucesso! ${results.length} resultados encontrados.`
				);
				let formatted = `Resultados da busca web para "${cleanQuery}":\n\n`;
				results.forEach((r, idx) => {
					formatted += `${idx + 1}. **${r.title}**\n   Link: ${r.url}\n`;
					if (r.snippet) formatted += `   Resumo: ${r.snippet}\n`;
					formatted += `\n`;
				});
				return formatted.trim();
			}
		} catch (ddgErr) {
			this.logger.warn(
				`[searchWeb] [Tentativa 1 - DuckDuckGo] Falhou (${ddgErr.message}). Tentando fallback (Bing)...`
			);
		}

		// Tentativa 2: Bing
		try {
			this.logger.info(`[searchWeb] [Tentativa 2 - Bing] Buscando "${cleanQuery}"`);
			const res = await axios.get("https://www.bing.com/search", {
				params: { q: cleanQuery, setlang: "pt-br", setmkt: "pt-BR" },
				headers: {
					"User-Agent":
						"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
					"Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7"
				},
				timeout: 10000
			});

			if (res.status !== 200) {
				throw new Error(`HTTP ${res.status}`);
			}

			const $ = cheerio.load(res.data);
			const results = [];
			$(".b_algo").each((i, el) => {
				if (results.length >= 5) return;
				const title = $(el).find("h2 a").text().trim();
				const rawUrl = $(el).find("h2 a").attr("href");
				const url = this._decodeBingUrl(rawUrl);
				const snippet = $(el).find(".b_caption p, .b_algoSlug, .b_lineclamp2, p").text().trim();
				if (title && url) {
					results.push({ title, url, snippet });
				}
			});

			if (results.length > 0) {
				this.logger.info(
					`[searchWeb] [Tentativa 2 - Bing] Sucesso! ${results.length} resultados encontrados.`
				);
				let formatted = `Resultados da busca web para "${cleanQuery}":\n\n`;
				results.forEach((r, idx) => {
					formatted += `${idx + 1}. **${r.title}**\n   Link: ${r.url}\n`;
					if (r.snippet) formatted += `   Resumo: ${r.snippet}\n`;
					formatted += `\n`;
				});
				return formatted.trim();
			}
		} catch (bingErr) {
			this.logger.warn(`[searchWeb] [Tentativa 2 - Bing] Falhou (${bingErr.message}).`);
		}

		// Tentativa 3: DuckDuckGo Instant Answer API
		try {
			this.logger.info(`[searchWeb] [Tentativa 3 - DDG Instant Answer] Buscando "${cleanQuery}"`);
			const res = await axios.get("https://api.duckduckgo.com/", {
				params: { q: cleanQuery, format: "json", no_html: 1, skip_disambig: 1 },
				headers: {
					"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
				},
				timeout: 8000
			});

			const results = [];
			if (res.data.AbstractText) {
				results.push({
					title: res.data.Heading || "Resumo",
					url: res.data.AbstractURL || "",
					snippet: res.data.AbstractText
				});
			}
			if (Array.isArray(res.data.RelatedTopics)) {
				for (const topic of res.data.RelatedTopics) {
					if (results.length >= 5) break;
					if (topic.Text) {
						results.push({
							title: topic.Text.slice(0, 50),
							url: topic.FirstURL || "",
							snippet: topic.Text
						});
					}
				}
			}

			if (results.length > 0) {
				this.logger.info(
					`[searchWeb] [Tentativa 3 - DDG Instant Answer] Sucesso! ${results.length} resultados encontrados.`
				);
				let formatted = `Resultados da busca web para "${cleanQuery}":\n\n`;
				results.forEach((r, idx) => {
					formatted += `${idx + 1}. **${r.title}**\n`;
					if (r.url) formatted += `   Link: ${r.url}\n`;
					if (r.snippet) formatted += `   Resumo: ${r.snippet}\n`;
					formatted += `\n`;
				});
				return formatted.trim();
			}
		} catch (ddgApiErr) {
			this.logger.error(`[searchWeb] [Tentativa 3 - DDG API] Falhou: ${ddgApiErr.message}`);
		}

		return `Não foi possível encontrar resultados na pesquisa web para "${cleanQuery}".`;
	}

	/**
	 * Extrai conteúdo de uma URL usando Jina Reader com fallback para Cheerio.
	 * @param {string} url - URL para extração de conteúdo
	 * @returns {Promise<string>} - Conteúdo extraído ou mensagem de erro amigável
	 */
	async fetchWebContent(url) {
		if (!url || typeof url !== "string") {
			return "Não foi possível completar a extração de conteúdo desta URL.";
		}

		let targetUrl = url.trim();
		if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
			targetUrl = `https://${targetUrl}`;
		}

		this.logger.info(`[fetchWebContent] Iniciando busca para URL: ${targetUrl}`);

		// Tentativa 1: Jina Reader (https://r.jina.ai/<URL>)
		try {
			this.logger.info(
				`[fetchWebContent] [Tentativa 1 - Jina Reader] Requisitando https://r.jina.ai/${targetUrl}`
			);
			const headers = {
				"User-Agent":
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
			};
			if (process.env.JINA_API_KEY) {
				headers.Authorization = `Bearer ${process.env.JINA_API_KEY.trim()}`;
			}

			const jinaResponse = await axios.get(`https://r.jina.ai/${targetUrl}`, {
				headers,
				timeout: 15000
			});

			if (jinaResponse.status === 200 && jinaResponse.data) {
				const content =
					typeof jinaResponse.data === "string"
						? jinaResponse.data.trim()
						: JSON.stringify(jinaResponse.data);

				if (content.length > 0) {
					this.logger.info(
						`[fetchWebContent] [Tentativa 1 - Jina Reader] Sucesso! Conteúdo extraído (${content.length} caracteres)`
					);
					this.logger.debug(
						`[fetchWebContent] Amostra do conteúdo Jina: ${this.summarizeString(content)}`
					);
					// Limita tamanho para não estourar contexto do modelo
					return content.length > 20000
						? `${content.slice(0, 20000)}\n\n[Conteúdo truncado...]`
						: content;
				}
			}
			throw new Error(`Resposta vazia ou status inválido: ${jinaResponse.status}`);
		} catch (jinaError) {
			this.logger.warn(
				`[fetchWebContent] [Tentativa 1 - Jina Reader] Falhou (${jinaError.message}). Acionando Tentativa 2 (Cheerio)...`
			);

			// Tentativa 2: Cheerio (GET direto na URL e parsing de HTML)
			try {
				this.logger.info(
					`[fetchWebContent] [Tentativa 2 - Cheerio] Requisitando diretamente ${targetUrl}`
				);
				const directResponse = await axios.get(targetUrl, {
					headers: {
						"User-Agent":
							"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
						Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
					},
					timeout: 15000
				});

				if (directResponse.status === 200 && directResponse.data) {
					const html = typeof directResponse.data === "string" ? directResponse.data : "";
					if (html.length > 0) {
						const $ = cheerio.load(html);

						// Remover tags de lixo
						$("script, style, nav, footer, header, noscript, iframe, svg").remove();

						// Extrair texto útil
						let extractedText = "";
						const article = $("article, main");
						if (article.length > 0) {
							extractedText = article.text();
						} else {
							extractedText = $("body").text();
						}

						// Limpar espaços em branco excessivos
						const cleanedText = extractedText
							.replace(/[ \t]+/g, " ")
							.replace(/\n\s*\n+/g, "\n\n")
							.trim();

						if (cleanedText.length > 0) {
							this.logger.info(
								`[fetchWebContent] [Tentativa 2 - Cheerio] Sucesso! Conteúdo extraído (${cleanedText.length} caracteres)`
							);
							this.logger.debug(
								`[fetchWebContent] Amostra do conteúdo Cheerio: ${this.summarizeString(cleanedText)}`
							);
							return cleanedText.length > 20000
								? `${cleanedText.slice(0, 20000)}\n\n[Conteúdo truncado...]`
								: cleanedText;
						}
					}
				}
				throw new Error(
					`Cheerio não conseguiu extrair texto da página (status ${directResponse.status})`
				);
			} catch (cheerioError) {
				this.logger.error(
					`[fetchWebContent] [Tentativa 2 - Cheerio] Falhou (${cheerioError.message}). Acionando Fallback Seguro...`
				);

				// Tentativa 3: Fallback Seguro
				return "Não foi possível completar a extração de conteúdo desta URL.";
			}
		}
	}

	/**
	 * Consulta a documentação de comandos e funcionalidades da Ravena via CommandsHelper
	 * @param {string} query - Termo de busca
	 * @returns {Promise<string>}
	 */
	async searchCommands(query) {
		try {
			this.logger.info(`[searchCommands] Consultando CommandsHelper para: "${query}"`);
			const helperInstance = CommandsHelper.getInstance();
			const result = helperInstance.listCommands({ query });
			return result;
		} catch (error) {
			this.logger.error(`[searchCommands] Erro ao consultar comandos: ${error.message}`);
			return "Erro ao consultar informações dos comandos no momento.";
		}
	}

	/**
	 * Consulta comandos, categorias e instruções de uso no CommandsHelper
	 * @param {Object} args - Argumentos ({ category, command, query })
	 * @returns {Promise<string>}
	 */
	async listCommands(args = {}) {
		try {
			this.logger.info(`[listCommands] Consultando CommandsHelper com args:`, args);
			const helperInstance = CommandsHelper.getInstance();
			const result = helperInstance.listCommands(args);
			return result;
		} catch (error) {
			this.logger.error(`[listCommands] Erro ao consultar comandos: ${error.message}`);
			return "Erro ao consultar informações dos comandos no momento.";
		}
	}

	/**
	 * Despacha e executa uma chamada de ferramenta com tratamento unificado de erros
	 * @param {string} fnName - Nome da função chamada pelo modelo
	 * @param {Object} args - Argumentos passados
	 * @param {Object} [options] - Opções originais da requisição (contexto do grupo, chatId, etc.)
	 * @returns {Promise<string>}
	 */
	/**
	 * Extrai chamadas de ferramentas a partir de respostas em XML/MiniMax nativo quando não vêm no JSON.
	 * @param {string} content - Conteúdo da mensagem retornado pelo modelo
	 * @returns {Array<Object>|null} - Lista de tool_calls no padrão OpenAI ou null se não houver
	 * @private
	 */
	_extractXmlToolCalls(content) {
		if (typeof content !== "string") return null;

		// Checagem rápida de gatilhos
		if (
			!content.includes("minimax") &&
			!content.includes("<tool_call") &&
			!content.includes("<invoke")
		) {
			return null;
		}

		// Remove tokens de controle do MiniMax
		const normalized = content
			.replace(/\]<\]minimax\[>[\][]?/gi, "")
			.replace(/<\|minimax:[^>]*\|>/gi, "")
			.replace(/\[minimax\]/gi, "");

		const invokeRegex =
			/<invoke\s+name=["']([^"']+)["']>([\s\S]*?)(?:<\/invoke>|(?=<\/?invoke|<\/(?:minimax:)?tool_call>|$))/gi;
		const toolCalls = [];
		let match;

		while ((match = invokeRegex.exec(normalized)) !== null) {
			let fnName = match[1].trim();
			const body = match[2];

			// Normalização de aliases comuns
			if (fnName === "web_fetch" || fnName === "get") {
				fnName = "fetch_web_content";
			} else if (fnName === "google_search" || fnName === "search") {
				fnName = "web_search";
			}

			const args = {};

			// Tenta extrair tags do tipo <parameter name="key">val</parameter>
			const paramRegex = /<parameter\s+name=["']([^"']+)["']>([\s\S]*?)<\/parameter>/gi;
			let paramMatch;
			let foundParams = false;
			while ((paramMatch = paramRegex.exec(body)) !== null) {
				foundParams = true;
				const key = paramMatch[1].trim();
				const val = paramMatch[2].trim();
				args[key] = val;
			}

			// Se não encontrou parâmetros nomeados, extrai tags diretas como <query>val</query>, <url>val</url>
			if (!foundParams) {
				const tagRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/gi;
				let tagMatch;
				while ((tagMatch = tagRegex.exec(body)) !== null) {
					const key = tagMatch[1].trim();
					const val = tagMatch[2].trim();
					if (val || !args[key]) {
						args[key] = val;
					}
				}
			}

			// Se corpo tiver formato JSON direto
			if (Object.keys(args).length === 0 && body.trim().startsWith("{")) {
				try {
					Object.assign(args, JSON.parse(body.trim()));
				} catch (e) {}
			}

			toolCalls.push({
				id: `call_xml_${Date.now()}_${toolCalls.length}`,
				type: "function",
				function: {
					name: fnName,
					arguments: JSON.stringify(args)
				}
			});
		}

		return toolCalls.length > 0 ? toolCalls : null;
	}

	/**
	 * Despacha e executa uma chamada de ferramenta com tratamento unificado de erros
	 * @param {string} fnName - Nome da função chamada pelo modelo
	 * @param {Object} args - Argumentos passados
	 * @param {Object} [options] - Opções originais da requisição (contexto do grupo, chatId, etc.)
	 * @returns {Promise<string>}
	 */
	async executeToolCall(fnName, args = {}, options = {}) {
		try {
			let normalizedName = fnName;
			if (normalizedName === "web_fetch" || (normalizedName === "get" && args.url)) {
				normalizedName = "fetch_web_content";
			} else if (normalizedName === "google_search" || normalizedName === "search") {
				normalizedName = "web_search";
			}

			if (normalizedName === "web_search") {
				this.logger.info(`[LLMService] Executando web_search para: "${args.query}"`);
				const res = await this.searchWeb(args.query);
				this.logger.info(`[LLMService] Resultado do web_search (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "fetch_web_content") {
				this.logger.info(`[LLMService] Executando fetch_web_content para URL: ${args.url}`);
				const res = await this.fetchWebContent(args.url);
				this.logger.info(`[LLMService] Resultado do fetch_web_content (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "get_command_info") {
				const cmd = args?.command || args?.query || args?.cmd || "";
				this.logger.info(`[LLMService] Executando get_command_info para: "${cmd}"`);
				const res = CommandsHelper.getInstance().getCommandDetails(cmd);
				this.logger.info(`[LLMService] Resultado do get_command_info (${res.length} caracteres)`);
				return res;
			}

			// Aliases legados (não são mais anunciados em getTools(), mas modelos/prompts antigos ainda chamam)
			if (normalizedName === "list_commands" || normalizedName === "search_commands") {
				this.logger.info(`[LLMService] Executando ${normalizedName} com args:`, args);
				const res = await this.listCommands(args);
				this.logger.info(`[LLMService] Resultado do ${normalizedName} (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "commands_helper") {
				this.logger.info("[LLMService] Executando commands_helper com args:", args);
				const helperArgs = args?.query ? { query: args.query, ...args } : args;
				const res = await this.listCommands(helperArgs);
				this.logger.info(`[LLMService] Resultado do commands_helper (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "get_current_time") {
				this.logger.info("[LLMService] Executando get_current_time");
				const res = this.getCurrentTime();
				this.logger.info(`[LLMService] Resultado de get_current_time: ${res}`);
				return res;
			}

			if (normalizedName === "get_weather") {
				this.logger.info(`[LLMService] Executando get_weather para: "${args.city}"`);
				const res = await this.getWeather(args.city);
				this.logger.info(`[LLMService] Resultado de get_weather (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "search_wikipedia") {
				this.logger.info(`[LLMService] Executando search_wikipedia para: "${args.query}"`);
				const res = await this.searchWikipedia(args.query);
				this.logger.info(`[LLMService] Resultado de search_wikipedia (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "search_imdb") {
				const queryTitle = args.title || args.query;
				this.logger.info(`[LLMService] Executando search_imdb para: "${queryTitle}"`);
				const res = await this.searchImdb(queryTitle);
				this.logger.info(`[LLMService] Resultado de search_imdb (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "search_anime") {
				const animeName = args.name || args.query;
				this.logger.info(`[LLMService] Executando search_anime para: "${animeName}"`);
				const res = await this.searchAnime(animeName);
				this.logger.info(`[LLMService] Resultado de search_anime (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "search_game" || normalizedName === "search_igdb") {
				const gameName = args.name || args.title || args.query;
				this.logger.info(`[LLMService] Executando search_game para: "${gameName}"`);
				const res = await this.searchGame(gameName);
				this.logger.info(`[LLMService] Resultado de search_game (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "query_vehicle_plate") {
				const plate = args.plate || args.placa || args.query;
				this.logger.info(`[LLMService] Executando query_vehicle_plate para: "${plate}"`);
				const res = await this.queryVehiclePlate(plate);
				this.logger.info(
					`[LLMService] Resultado de query_vehicle_plate (${res.length} caracteres)`
				);
				return res;
			}

			if (normalizedName === "query_fipe_price" || normalizedName === "query_fipe") {
				const fipeQuery = args.query || args.veiculo || args.modelo || args.model;
				this.logger.info(`[LLMService] Executando query_fipe_price para: "${fipeQuery}"`);
				const res = await this.queryFipePrice(fipeQuery);
				this.logger.info(`[LLMService] Resultado de query_fipe_price (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "check_live_streams") {
				const platform = args.platform || "all";
				this.logger.info(`[LLMService] Executando check_live_streams para platform: "${platform}"`);
				const res = await this.checkLiveStreams(platform);
				this.logger.info(`[LLMService] Resultado de check_live_streams (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "query_metar_aviation") {
				const icao = args.icao || args.code || args.query;
				this.logger.info(`[LLMService] Executando query_metar_aviation para icao: "${icao}"`);
				const res = await this.queryMetar(icao);
				this.logger.info(
					`[LLMService] Resultado de query_metar_aviation (${res.length} caracteres)`
				);
				return res;
			}

			if (normalizedName === "search_lyrics") {
				const queryMusic = args.query || args.song || args.music || args.title;
				this.logger.info(`[LLMService] Executando search_lyrics para: "${queryMusic}"`);
				const res = await this.searchMusicLyrics(queryMusic);
				this.logger.info(`[LLMService] Resultado de search_lyrics (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "get_gaming_freebies") {
				const platform = args.platform || "all";
				this.logger.info(
					`[LLMService] Executando get_gaming_freebies para platform: "${platform}"`
				);
				const res = await this.getGamingFreebies(platform);
				this.logger.info(
					`[LLMService] Resultado de get_gaming_freebies (${res.length} caracteres)`
				);
				return res;
			}

			if (normalizedName === "search_steam") {
				const query = args.query || args.game || args.user;
				const type = args.type || "game";
				this.logger.info(`[LLMService] Executando search_steam (${type}) para: "${query}"`);
				const res = await this.searchSteam(query, type);
				this.logger.info(`[LLMService] Resultado de search_steam (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "get_daily_horoscope") {
				const signo = args.signo || args.sign || "";
				this.logger.info(`[LLMService] Executando get_daily_horoscope para signo: "${signo}"`);
				const res = await this.getDailyHoroscope(signo);
				this.logger.info(
					`[LLMService] Resultado de get_daily_horoscope (${res.length} caracteres)`
				);
				return res;
			}

			if (normalizedName === "get_group_ranking_stats") {
				// O chat vem SEMPRE do contexto da requisição, nunca dos argumentos do modelo
				// (args.chatId permitiria consultar o ranking de qualquer outro grupo)
				const chatId = options.chatId || options.groupId || options.group?.id;
				this.logger.info(
					`[LLMService] Executando get_group_ranking_stats para chatId: "${chatId}"`
				);
				const res = await this.getGroupRankingStats(chatId);
				this.logger.info(
					`[LLMService] Resultado de get_group_ranking_stats (${res.length} caracteres)`
				);
				return res;
			}

			if (normalizedName === "generate_image") {
				this.logger.info(`[LLMService] Executando generate_image para: "${args?.prompt}"`);
				if (!options.bot || !options.message) {
					return "Erro: Contexto de chat/bot não disponível para gerar a imagem.";
				}
				if (!args?.prompt || typeof args.prompt !== "string" || args.prompt.trim().length < 4) {
					return "Erro: Informe uma descrição (prompt) com pelo menos 4 caracteres para gerar a imagem.";
				}
				if (process.env.DISABLE_IMAGINE_COMMAND === "true") {
					return "A geração de imagens está desabilitada temporariamente.";
				}
				const clampNum = (val, min, max, round = false) => {
					const n = Number(val);
					if (val === undefined || val === null || !Number.isFinite(n)) return undefined;
					const clamped = Math.min(max, Math.max(min, n));
					return round ? Math.round(clamped) : clamped;
				};
				const { generateImage } = require("../functions/BonsaiCommands");
				const result = await generateImage(
					options.bot,
					options.message,
					[args.prompt.trim()],
					options.group,
					true,
					{
						isProgrammatic: true,
						freeStyle: true,
						width: clampNum(args.width, 256, 2048, true),
						height: clampNum(args.height, 256, 2048, true),
						steps: clampNum(args.steps, 1, 50, true),
						guidance: clampNum(args.guidance, 0, 20, false)
					}
				);
				const items = Array.isArray(result) ? result : result ? [result] : [];
				if (!options.pendingReturnMessages) options.pendingReturnMessages = [];
				options.pendingReturnMessages.push(...items);
				const textParts = items
					.filter((item) => item && typeof item === "object")
					.map((item) =>
						typeof item.content === "string" ? item.content.trim() : item.options?.caption?.trim()
					)
					.filter(Boolean);
				const hasMedia = items.some(
					(item) =>
						item &&
						typeof item === "object" &&
						((item.content && typeof item.content !== "string") || Boolean(item.options?.caption))
				);
				let res;
				if (!hasMedia && textParts.length) {
					res = `Não foi possível entregar a imagem: ${textParts.join(" ")}`;
				} else if (textParts.length) {
					res = `Imagem gerada via Bonsai (modo livre, sem estética fixa) e entregue ao usuário. ${textParts.join(" ")}`;
				} else {
					res = "Imagem gerada via Bonsai (modo livre, sem estética fixa) e entregue ao usuário.";
				}
				this.logger.info(`[LLMService] Resultado de generate_image (${res.length} caracteres)`);
				return res;
			}

			if (normalizedName === "execute_bot_command") {
				this.logger.info("[LLMService] Executando execute_bot_command:", args);
				const res = await this.executeBotCommand(args, options);
				this.logger.info(
					`[LLMService] Resultado de execute_bot_command (${res.length} caracteres)`
				);
				return res;
			}

			// Sem fallback dinâmico (this[nome]): o nome da ferramenta vem do modelo e pode ser induzido por
			// prompt injection a chamar qualquer método interno do serviço. Só as ferramentas acima são aceitas.
			this.logger.warn(
				`[LLMService] Ferramenta não reconhecida solicitada pelo modelo: "${fnName}"`
			);

			return "Ferramenta não reconhecida.";
		} catch (err) {
			this.logger.error(`[LLMService] Erro ao executar tool ${fnName}:`, err.message);
			return `Erro ao executar ferramenta ${fnName}: ${err.message}`;
		}
	}

	/**
	 * Executa um comando real do bot Ravena a pedido da LLM
	 * @param {Object} args - Argumentos da ferramenta ({ command: string, args?: string })
	 * @param {Object} options - Opções da requisição (contém bot, message, group)
	 * @returns {Promise<string>} - Resultado em texto para a LLM
	 */
	async executeBotCommand(args, options = {}) {
		const bot = options.bot;
		const message = options.message;
		const group = options.group;

		if (!bot || !message) {
			return "Erro: Contexto de chat/bot não disponível para executar o comando.";
		}

		const rawCmd = args?.command || args?.cmd || "";
		const cmdName = String(rawCmd)
			.replace(/^[!/.]/, "")
			.trim()
			.toLowerCase();
		const argsStr = args?.args ? String(args.args).trim() : "";

		if (!cmdName) {
			return "Erro: Nome do comando não especificado.";
		}

		// Bloqueia comandos de IA e comandos dependentes de LLM para evitar auto-recursão e deadlock de fila
		const llmAliases = [
			"ai",
			"ia",
			"gemini",
			"gpt",
			"ajuda",
			"help",
			"traduza",
			"traduzir",
			"tr",
			"translate",
			"ocr",
			"tarot",
			"anagrama",
			"stop",
			"resumo",
			"resumir",
			"anoni",
			"anonimo",
			"anonima"
		];
		if (llmAliases.includes(cmdName)) {
			return `Comando de IA não pode ser executado recursivamente por outra IA. O comando '!${cmdName}' utiliza o modelo de linguagem.`;
		}

		const fixedCommands = bot.eventHandler?.commandHandler?.fixedCommands;
		if (!fixedCommands) {
			return "Erro: Módulo de comandos fixos não inicializado no bot.";
		}

		const fixedCmd = fixedCommands.getCommand(cmdName);
		if (!fixedCmd) {
			// Verifica se é um comando personalizado do grupo
			if (group && group.id && bot.eventHandler?.commandHandler) {
				const commandHandler = bot.eventHandler.commandHandler;
				const customCommands = commandHandler.customCommands?.[group.id] || [];
				const cmdArgs = argsStr.length > 0 ? argsStr.split(" ").filter((a) => a.length > 0) : [];
				const matchResult = commandHandler.findCustomCommand(cmdName, customCommands, cmdArgs);

				if (matchResult) {
					const { customCommand, newArgs } = matchResult;
					this.logger.info(
						`[LLMService] Invocando comando personalizado '!${customCommand.startsWith}' com args: "${newArgs.join(" ")}"`
					);

					// Clona a mensagem de forma rasa para configurar a invocação do comando
					const cmdMessage = Object.assign(Object.create(Object.getPrototypeOf(message)), message);
					const fullCommandString = `!${customCommand.startsWith} ${newArgs.join(" ")}`.trim();

					if (cmdMessage.type === "image" || cmdMessage.type === "video" || cmdMessage.hasMedia) {
						cmdMessage.caption = fullCommandString;
					} else {
						cmdMessage.body = fullCommandString;
						cmdMessage.content = fullCommandString;
					}

					const result = await commandHandler.executeCustomCommand(
						bot,
						cmdMessage,
						customCommand,
						newArgs,
						group,
						true
					);

					let textOutput = "";
					const items = Array.isArray(result) ? result : result ? [result] : [];

					for (const item of items) {
						if (typeof item === "string") {
							textOutput += (textOutput ? "\n" : "") + item;
						} else if (item && typeof item === "object") {
							if (typeof item.content === "string" && item.content.trim()) {
								textOutput += (textOutput ? "\n" : "") + item.content.trim();
							}
							if (typeof item.options?.caption === "string" && item.options.caption.trim()) {
								textOutput += (textOutput ? "\n" : "") + item.options.caption.trim();
							}
							// Se o comando gerou mídia (sticker, imagem, etc.), preserva para envio
							if (item.options?.sendMediaAsSticker || item.media || item.options?.sendAsDocument) {
								if (!options.pendingReturnMessages) options.pendingReturnMessages = [];
								options.pendingReturnMessages.push(item);
							}
						}
					}

					if (!textOutput) {
						if (items.length > 0) {
							textOutput = `Comando personalizado !${customCommand.startsWith} executado com sucesso (resposta multimídia gerada).`;
						} else {
							textOutput = `Comando personalizado !${customCommand.startsWith} executado sem mensagens de retorno.`;
						}
					}

					const customArgsStr = newArgs.length > 0 ? ` ${newArgs.join(" ")}` : "";
					return `[Resultado da execução de comando personalizado !${customCommand.startsWith}${customArgsStr}]:\n${textOutput}`;
				}
			}

			return `Comando '!${cmdName}' não encontrado no bot Ravena. Você pode usar as ferramentas 'commands_helper' (busca) ou 'get_command_info' (detalhes) para verificar os comandos disponíveis.`;
		}

		try {
			this.logger.info(`[LLMService] Invocando comando '!${cmdName}' com args: "${argsStr}"`);

			// Clona a mensagem de forma rasa para configurar a invocação do comando
			const cmdMessage = Object.assign(Object.create(Object.getPrototypeOf(message)), message);
			const fullCommandString = `!${cmdName} ${argsStr}`.trim();

			if (cmdMessage.type === "image" || cmdMessage.type === "video" || cmdMessage.hasMedia) {
				cmdMessage.caption = fullCommandString;
			} else {
				cmdMessage.body = fullCommandString;
				cmdMessage.content = fullCommandString;
			}

			const cmdArgs = argsStr.length > 0 ? argsStr.split(" ").filter((a) => a.length > 0) : [];
			const result = await fixedCmd.execute(bot, cmdMessage, cmdArgs, group);

			let textOutput = "";
			const items = Array.isArray(result) ? result : result ? [result] : [];

			for (const item of items) {
				if (typeof item === "string") {
					textOutput += (textOutput ? "\n" : "") + item;
				} else if (item && typeof item === "object") {
					if (typeof item.content === "string" && item.content.trim()) {
						textOutput += (textOutput ? "\n" : "") + item.content.trim();
					}
					if (typeof item.options?.caption === "string" && item.options.caption.trim()) {
						textOutput += (textOutput ? "\n" : "") + item.options.caption.trim();
					}
					// Se o comando gerou mídia (sticker, imagem, etc.), preserva para envio
					if (item.options?.sendMediaAsSticker || item.media || item.options?.sendAsDocument) {
						if (!options.pendingReturnMessages) options.pendingReturnMessages = [];
						options.pendingReturnMessages.push(item);
					}
				}
			}

			if (!textOutput) {
				if (items.length > 0) {
					textOutput = `Comando !${cmdName} executado com sucesso (resposta multimídia gerada).`;
				} else {
					textOutput = `Comando !${cmdName} executado sem mensagens de retorno.`;
				}
			}

			return `[Resultado da execução de !${cmdName} ${argsStr}]:\n${textOutput}`;
		} catch (err) {
			this.logger.error(`[LLMService] Erro ao executar !${cmdName}:`, err);
			return `Erro ao executar o comando !${cmdName}: ${err.message}`;
		}
	}

	/**
	 * Consulta jogos gratuitos e promoções 100% off no GamingFreebies
	 * @param {string} [platform]
	 * @returns {Promise<string>}
	 */
	async getGamingFreebies(platform = "all") {
		try {
			const { fetchFreebiesSummary } = require("../functions/GamingFreebies");
			return await fetchFreebiesSummary(platform);
		} catch (error) {
			this.logger.error("[getGamingFreebies] Erro ao buscar jogos grátis:", error.message);
			return `Erro ao buscar jogos gratuitos: ${error.message}`;
		}
	}

	/**
	 * Consulta jogo ou platinas na Steam via SteamCommands
	 * @param {string} query
	 * @param {string} [type] - "game" ou "profile"
	 * @returns {Promise<string>}
	 */
	async searchSteam(query, type = "game") {
		try {
			if (!query || typeof query !== "string" || query.trim().length === 0) {
				return "Por favor, informe o nome do jogo ou usuário da Steam.";
			}
			const { fetchSteamGameInfo, fetchSteamPlatinums } = require("../functions/SteamCommands");
			if (type === "profile" || type === "platina" || type === "platinas") {
				return await fetchSteamPlatinums(query);
			}
			return await fetchSteamGameInfo(query);
		} catch (error) {
			this.logger.error(`[searchSteam] Erro ao consultar Steam para ${query}:`, error.message);
			return `Erro ao consultar Steam: ${error.message}`;
		}
	}

	/**
	 * Consulta horóscopo do dia via HoroscopoCommands
	 * @param {string} [signo]
	 * @returns {Promise<string>}
	 */
	async getDailyHoroscope(signo = "") {
		try {
			const { fetchHoroscopeInfo } = require("../functions/HoroscopoCommands");
			return await fetchHoroscopeInfo(signo);
		} catch (error) {
			this.logger.error("[getDailyHoroscope] Erro ao buscar horóscopo:", error.message);
			return `Erro ao consultar horóscopo: ${error.message}`;
		}
	}

	/**
	 * Consulta estatísticas e ranking de faladores do grupo via RankingMessages
	 * @param {string} [chatId]
	 * @returns {Promise<string>}
	 */
	async getGroupRankingStats(chatId) {
		try {
			const { fetchGroupRankingSummary } = require("../functions/RankingMessages");
			return await fetchGroupRankingSummary(chatId);
		} catch (error) {
			this.logger.error("[getGroupRankingStats] Erro ao buscar ranking do grupo:", error.message);
			return `Erro ao consultar ranking do grupo: ${error.message}`;
		}
	}

	/**
	 * Consulta a letra de uma música via YoutubeDownloader/LRCLib
	 * @param {string} query - Nome da música e artista
	 * @returns {Promise<string>}
	 */
	async searchMusicLyrics(query) {
		try {
			if (!query || typeof query !== "string" || query.trim().length === 0) {
				return "Por favor, informe o nome da música para buscar a letra.";
			}
			const { searchLyrics } = require("../functions/YoutubeDownloader");
			const res = await searchLyrics(query.trim());
			if (!res || !res.lyrics) {
				return `Não foi possível encontrar a letra para a música "${query}".`;
			}
			return `🎵 **${res.title}** - *${res.artist}*\n\n${res.lyrics}`;
		} catch (error) {
			this.logger.error(`[searchMusicLyrics] Erro ao buscar letra para ${query}:`, error.message);
			return `Erro ao buscar letra: ${error.message}`;
		}
	}

	/**
	 * Consulta boletim METAR aeronáutico via MetarStatistics
	 * @param {string} icao - Código ICAO do aeroporto (ex: SBGR)
	 * @returns {Promise<string>}
	 */
	async queryMetar(icao) {
		try {
			if (!icao || typeof icao !== "string" || icao.trim().length === 0) {
				return "Por favor, informe o código ICAO do aeroporto (ex: SBGR, SBRJ, SBPA).";
			}
			const { buscarMetar } = require("../functions/MetarStatistics");
			const cleanIcao = icao.trim().toUpperCase();
			const metarData = await buscarMetar(cleanIcao);
			if (!metarData || metarData.toLowerCase().includes("no data found")) {
				return `Não foi possível encontrar dados meteorológicos METAR para o aeroporto "${cleanIcao}".`;
			}
			return `🌤️ **METAR (${cleanIcao}):**\n\`\`\`\n${metarData}\n\`\`\``;
		} catch (error) {
			this.logger.error(`[queryMetar] Erro ao consultar METAR para ${icao}:`, error.message);
			return `Erro ao consultar METAR: ${error.message}`;
		}
	}

	/**
	 * Consulta o resumo das lives monitoradas via StreamCommands
	 * @param {string} platform - Plataforma ('twitch', 'kick', 'youtube', 'all')
	 * @returns {Promise<string>}
	 */
	async checkLiveStreams(platform = "all") {
		try {
			const { getMonitoredStreamsSummary } = require("../functions/StreamCommands");
			return await getMonitoredStreamsSummary(platform);
		} catch (error) {
			this.logger.error(`[checkLiveStreams] Erro ao consultar streams:`, error.message);
			return `Erro ao consultar transmissões ao vivo: ${error.message}`;
		}
	}

	/**
	 * Consulta informações veiculares e FIPE via PlacasCommands
	 * @param {string} plate - Placa do veículo
	 * @returns {Promise<string>}
	 */
	async queryVehiclePlate(plate) {
		try {
			if (!plate || typeof plate !== "string" || plate.trim().length === 0) {
				return "Por favor, informe uma placa de veículo válida.";
			}
			const { fetchVehicleInfo } = require("../functions/PlacasCommands");
			return await fetchVehicleInfo(plate);
		} catch (error) {
			this.logger.error(`[queryVehiclePlate] Erro ao consultar placa ${plate}:`, error.message);
			return `Erro ao consultar veículo: ${error.message}`;
		}
	}

	/**
	 * Consulta preço de veículos na Tabela FIPE via FipeCommands
	 * @param {string} query - Descrição do veículo (ex: 'Fiat Palio ELX 2005')
	 * @returns {Promise<string>}
	 */
	async queryFipePrice(query) {
		try {
			if (!query || typeof query !== "string" || query.trim().length === 0) {
				return "Por favor, informe o modelo do veículo para buscar na Tabela FIPE.";
			}
			const { fetchFipeInfo } = require("../functions/FipeCommands");
			return await fetchFipeInfo(query);
		} catch (error) {
			this.logger.error(`[queryFipePrice] Erro ao consultar FIPE para ${query}:`, error.message);
			return `Erro ao consultar a Tabela FIPE: ${error.message}`;
		}
	}

	/**
	 * Consulta animes no MyAnimeList via AnimeCommands
	 * @param {string} name - Nome do anime
	 * @returns {Promise<string>}
	 */
	async searchAnime(name) {
		try {
			if (!name || typeof name !== "string" || name.trim().length === 0) {
				return "Por favor, informe o nome do anime para pesquisar.";
			}
			const { fetchAnimeInfo } = require("../functions/AnimeCommands");
			return await fetchAnimeInfo(name);
		} catch (error) {
			this.logger.error(`[searchAnime] Erro ao consultar anime ${name}:`, error.message);
			return `Erro ao consultar anime: ${error.message}`;
		}
	}

	/**
	 * Consulta filmes e séries via ImdbCommands
	 * @param {string} title - Nome do filme ou série
	 * @returns {Promise<string>}
	 */
	async searchImdb(title) {
		try {
			if (!title || typeof title !== "string" || title.trim().length === 0) {
				return "Por favor, informe o título do filme ou série para buscar no IMDb.";
			}
			const { fetchImdbInfo } = require("../functions/ImdbCommands");
			return await fetchImdbInfo(title);
		} catch (error) {
			this.logger.error(`[searchImdb] Erro ao consultar IMDb para ${title}:`, error.message);
			return `Erro ao consultar IMDb: ${error.message}`;
		}
	}

	/**
	 * Consulta jogos eletrônicos via GameCommands (IGDB)
	 * @param {string} name - Nome do jogo
	 * @returns {Promise<string>}
	 */
	async searchGame(name) {
		try {
			if (!name || typeof name !== "string" || name.trim().length === 0) {
				return "Por favor, informe o nome do jogo para pesquisar no IGDB.";
			}
			const { fetchGameInfo } = require("../functions/GameCommands");
			return await fetchGameInfo(name);
		} catch (error) {
			this.logger.error(`[searchGame] Erro ao consultar IGDB para ${name}:`, error.message);
			return `Erro ao consultar IGDB: ${error.message}`;
		}
	}

	/**
	 * Consulta a Wikipedia via WikipediaCommands
	 * @param {string} query - Termo de busca
	 * @returns {Promise<string>}
	 */
	async searchWikipedia(query) {
		try {
			if (!query || typeof query !== "string" || query.trim().length === 0) {
				return "Por favor, especifique um termo para pesquisar na Wikipedia.";
			}
			const { fetchWikiSummary } = require("../functions/WikipediaCommands");
			return await fetchWikiSummary(query);
		} catch (error) {
			this.logger.error(
				`[searchWikipedia] Erro ao pesquisar Wikipedia para ${query}:`,
				error.message
			);
			return `Erro ao pesquisar Wikipedia: ${error.message}`;
		}
	}

	/**
	 * Consulta dados meteorológicos via WeatherMeteo
	 * @param {string} city - Nome da cidade
	 * @returns {Promise<string>}
	 */
	async getWeather(city) {
		try {
			if (!city || typeof city !== "string" || city.trim().length === 0) {
				return "Por favor, especifique o nome de uma cidade para consultar o clima.";
			}
			const {
				getCityCoordinates,
				getWeatherData,
				formatWeatherMessage
			} = require("../functions/WeatherMeteo");
			const location = await getCityCoordinates(city.trim());
			const weather = await getWeatherData(location.lat, location.lon);
			return formatWeatherMessage(location, weather);
		} catch (error) {
			this.logger.error(`[getWeather] Erro ao consultar clima para ${city}:`, error.message);
			return `Não foi possível obter dados meteorológicos para "${city}": ${error.message}`;
		}
	}

	/**
	 * Retorna data, hora, dia da semana e fuso horário formatados
	 * @returns {string}
	 */
	getCurrentTime() {
		const now = new Date();
		const tz = "America/Sao_Paulo";
		const dateOptions = { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" };
		const timeOptions = {
			timeZone: tz,
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false
		};
		const weekdayOptions = { timeZone: tz, weekday: "long" };

		const dateStr = new Intl.DateTimeFormat("pt-BR", dateOptions).format(now);
		const timeStr = new Intl.DateTimeFormat("pt-BR", timeOptions).format(now);
		const weekday = new Intl.DateTimeFormat("pt-BR", weekdayOptions).format(now);

		return JSON.stringify(
			{
				date: dateStr,
				time: timeStr,
				day_of_week: weekday,
				timezone: tz,
				iso: now.toISOString()
			},
			null,
			2
		);
	}

	/**
	 * Constrói a lista de provedores a partir da configuração
	 */
	buildProviders() {
		const llmConfigs = this.serviceProviderService.getProviders("llm");
		this.providerDefinitions = [];

		for (const config of llmConfigs) {
			// Store textOnly flag for use during provider selection
			const textOnly = config.textOnly === true;
			const toolCalling = config.toolCalling === true;

			const providerDef = {
				name: config.name,
				textOnly,
				toolCalling,
				contextLength: config.contextLength,
				maxTokens: config.maxTokens ?? config.max_tokens,
				maxImages: config.maxImages !== undefined ? Number(config.maxImages) : 4,
				method: async (options) => {
					// Clona para evitar mutar o objeto options compartilhado entre tentativas
					const completionOptions = { ...options };

					// Aplica valores da configuração respeitando se options já definiu
					if (config.model && !completionOptions.model) completionOptions.model = config.model;
					if (config.maxImages !== undefined && completionOptions.maxImages === undefined) {
						completionOptions.maxImages = Number(config.maxImages);
					}
					if (completionOptions.maxImages === undefined) {
						completionOptions.maxImages = 4;
					}
					if (config.temperature !== undefined && completionOptions.temperature === undefined) {
						completionOptions.temperature = config.temperature;
					}
					if (config.top_k !== undefined && completionOptions.top_k === undefined) {
						completionOptions.top_k = config.top_k;
					}
					if (config.top_p !== undefined && completionOptions.top_p === undefined) {
						completionOptions.top_p = config.top_p;
					}
					if (config.min_p !== undefined && completionOptions.min_p === undefined) {
						completionOptions.min_p = config.min_p;
					}
					if (
						config.frequency_penalty !== undefined &&
						completionOptions.frequency_penalty === undefined
					) {
						completionOptions.frequency_penalty = config.frequency_penalty;
					}
					if (
						config.presence_penalty !== undefined &&
						completionOptions.presence_penalty === undefined
					) {
						completionOptions.presence_penalty = config.presence_penalty;
					}
					if (
						config.repetition_penalty !== undefined &&
						completionOptions.repetition_penalty === undefined
					) {
						completionOptions.repetition_penalty = config.repetition_penalty;
					}
					// Só define maxTokens do config caso a chamada não tenha especificado
					if (completionOptions.maxTokens === undefined) {
						if (config.maxTokens !== undefined) completionOptions.maxTokens = config.maxTokens;
						else if (config.max_tokens !== undefined)
							completionOptions.maxTokens = config.max_tokens;
					}
					if (config.contextLength !== undefined && completionOptions.contextLength === undefined) {
						completionOptions.contextLength = config.contextLength;
					}
					if (config.apiKey && !completionOptions.apiKey) completionOptions.apiKey = config.apiKey;
					if (config.timeout_multiplier) {
						completionOptions.timeout = completionOptions.timeout
							? completionOptions.timeout * config.timeout_multiplier
							: 30000 * config.timeout_multiplier;
					}
					if (config.ignoreVideo !== undefined && completionOptions.ignoreVideo === undefined) {
						completionOptions.ignoreVideo = config.ignoreVideo;
					}
					if (config.toolCalling !== undefined && completionOptions.toolCalling === undefined) {
						completionOptions.toolCalling = config.toolCalling;
					}

					completionOptions.customEndpoint = config.url;
					completionOptions.providerName = config.name;
					if (completionOptions.toolCalling === undefined) {
						completionOptions.toolCalling = toolCalling;
					}

					const attachUsageMeta = (err, responseObj = null) => {
						err.isFormatError = true;
						if (responseObj && typeof responseObj === "object") {
							err.usageTracked = Boolean(responseObj._usageTracked);
							err.usageStatId = responseObj._usageStatId || null;
						}
						return err;
					};

					const validateJsonResponse = (content, responseObj = null) => {
						if (!content || typeof content !== "string") return content;

						const hasImages =
							(completionOptions.images && completionOptions.images.length > 0) ||
							completionOptions.image;

						if (hasImages) {
							const lower = content.toLowerCase();
							if (
								lower.includes("no vision-capable provider") ||
								lower.includes("unable to see the image") ||
								lower.includes("could not process image") ||
								lower.includes("cannot process this image")
							) {
								throw attachUsageMeta(
									new Error(
										`Provedor (${config.name}) indicou incapacidade de processar visão: ${content.slice(0, 150)}...`
									),
									responseObj
								);
							}
						}

						if (completionOptions.response_format) {
							try {
								let clean = this._cleanResponse(content);
								if (clean.startsWith("```")) {
									clean = clean.replace(/^```(?:json)?\n?|```$/g, "").trim();
								}
								const parsed = JSON.parse(clean);
								if (parsed && typeof parsed === "object") {
									if (
										parsed.status === "error" ||
										parsed.error ||
										parsed.classification === null ||
										parsed.classification === "UNAVAILABLE" ||
										parsed.classification === "unknown"
									) {
										throw attachUsageMeta(
											new Error(
												`Provedor (${config.name}) retornou status de erro/indisponibilidade no JSON: ${JSON.stringify(parsed)}`
											),
											responseObj
										);
									}
								}
							} catch (jsonErr) {
								if (jsonErr.isFormatError) {
									throw jsonErr;
								}
								// Tenta extrair o bloco JSON caso haja texto ao redor
								const jsonMatch = content.match(/\{[\s\S]*\}/);
								if (jsonMatch) {
									try {
										const parsed = JSON.parse(jsonMatch[0]);
										if (
											parsed &&
											(parsed.status === "error" ||
												parsed.error ||
												parsed.classification === null ||
												parsed.classification === "UNAVAILABLE" ||
												parsed.classification === "unknown")
										) {
											throw attachUsageMeta(
												new Error(
													`Provedor (${config.name}) retornou status de erro/indisponibilidade no JSON: ${JSON.stringify(parsed)}`
												),
												responseObj
											);
										}
										return content;
									} catch (innerErr) {
										if (innerErr.isFormatError) throw innerErr;
									}
								}
								throw attachUsageMeta(
									new Error(
										`Provedor (${config.name}) retornou resposta fora do formato JSON esperado: ${content.slice(0, 150)}...`
									),
									responseObj
								);
							}
						}
						return content;
					};

					let response;
					switch (config.type) {
						case "ollama":
							response = await this.ollamaCompletion(completionOptions);
							if (response && response.message && response.message.content) {
								return validateJsonResponse(response.message.content, response);
							}
							if (
								response &&
								response.choices &&
								response.choices[0] &&
								response.choices[0].message
							) {
								return validateJsonResponse(response.choices[0].message.content, response);
							}
							throw new Error(`Resposta inválida ou vazia do Ollama (${config.name})`);
						case "openai":
						case "openrouter":
							const providerMethod = `${config.type}Completion`;
							if (typeof this[providerMethod] === "function") {
								response = await this[providerMethod](completionOptions);
								// Handle standard OpenAI format
								if (
									response &&
									response.choices &&
									response.choices[0] &&
									response.choices[0].message
								) {
									const choice = response.choices[0];
									const rawContent = choice.message.content;
									if (
										(!rawContent || typeof rawContent !== "string" || rawContent.trim() === "") &&
										choice.finish_reason === "length"
									) {
										const lengthErr = new Error(
											`Provedor (${config.name}) atingiu o limite de tokens (finish_reason: length) sem gerar conteúdo final visível`
										);
										throw attachUsageMeta(lengthErr, response);
									}
									return validateJsonResponse(rawContent, response);
								}
								return response;
							}
							throw new Error(`Tipo de provedor não suportado: ${config.type}`);
						default:
							throw new Error(`Tipo de provedor desconhecido: ${config.type}`);
					}
				}
			};
			this.providerDefinitions.push(providerDef);
		}

		this.providerQueue = [...this.providerDefinitions];
	}

	/**
	 * Updates and logs the token usage to SQLite.
	 * @param {string} provider - The name of the provider.
	 * @param {Object} response - The API response object containing usage data.
	 * @param {string} model - The model used.
	 * @param {Object} options - Original request options (to determine request type).
	 * @param {boolean} isSuccess - Whether the request was successful.
	 * @private
	 */
	async _trackUsage(provider, response, model, options, isSuccess = true) {
		// Testes (testMode) não poluem as estatísticas reais de uso
		if (this.database.testMode) return;

		let promptTokens = 0;
		let completionTokens = 0;

		// Determine request type
		let requestType = "text";
		if (options.images && options.images.length > 1) {
			requestType = "video";
		} else if (options.image || (options.images && options.images.length > 0)) {
			requestType = "image";
		}

		// OpenAI / compatible APIs
		if (response && response.usage) {
			promptTokens = response.usage.prompt_tokens || 0;
			completionTokens = response.usage.completion_tokens || 0;
		}
		// Ollama (standard /api/chat)
		else if (
			response &&
			(response.prompt_eval_count !== undefined || response.eval_count !== undefined)
		) {
			promptTokens = response.prompt_eval_count || 0;
			completionTokens = response.eval_count || 0;
		}

		if (promptTokens > 0 || completionTokens > 0) {
			const elapsedMs = options._startTime ? Date.now() - options._startTime : null;
			const timeStr = elapsedMs !== null ? ` | Time: ${elapsedMs}ms` : "";
			this.logger.info(
				`[TokenUsage][${provider}] Type: ${requestType} | Model: ${model} | In: ${promptTokens} | Out: ${completionTokens}${timeStr}`
			);

			const apiUser = options.apiUser || null;
			if (response && typeof response === "object") {
				response._usageTracked = true;
			}
			try {
				const res = await this.database.dbRun(
					this.DB_NAME,
					`INSERT INTO usage_stats (timestamp, provider, model, request_type, input_tokens, output_tokens, is_success, api_user) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					[
						Date.now(),
						provider,
						model,
						requestType,
						promptTokens,
						completionTokens,
						isSuccess ? 1 : 0,
						apiUser
					]
				);
				if (response && typeof response === "object" && res?.lastID) {
					response._usageStatId = res.lastID;
				}
			} catch (e) {
				this.logger.error("Error saving LLM stats:", e);
			}
		} else if (!isSuccess) {
			// Track failure even with 0 tokens
			const apiUser = options.apiUser || null;
			try {
				await this.database.dbRun(
					this.DB_NAME,
					`INSERT INTO usage_stats (timestamp, provider, model, request_type, input_tokens, output_tokens, is_success, api_user) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					[Date.now(), provider, model, requestType, 0, 0, 0, apiUser]
				);
			} catch (e) {
				this.logger.error("Error saving LLM failure stats:", e);
			}
		}
	}

	/**
	 * Registra o desfecho ponta a ponta de uma requisição em getCompletion:
	 *  - 'success': atendida de primeira, sem falhas de provedor
	 *  - 'recovered': houve falha em provedor/tentativa, mas recuperada via fallback/retry
	 *  - 'failed': falha real definitiva (nenhum provedor conseguiu atender)
	 * @private
	 */
	async _recordRequestOutcome(options, outcome, meta = {}) {
		// Testes (testMode) não poluem os desfechos reais de requisição
		if (this.database.testMode) return;

		let requestType = "text";
		if (options?.images && options.images.length > 1) {
			requestType = "video";
		} else if (options?.image || (options?.images && options.images.length === 1)) {
			requestType = "image";
		}

		try {
			const telemetry = require("../telemetry");
			telemetry.setAttrs({
				"ravena.llm.outcome": outcome,
				"ravena.llm.provider_failures": meta.providerFailures || 0,
				"ravena.llm.recovered": outcome === "recovered",
				...(outcome === "failed" ? { "app.outcome": "error" } : {})
			});
		} catch {}

		try {
			await this.database.dbRun(
				this.DB_NAME,
				`INSERT INTO request_outcomes (timestamp, request_type, outcome, attempts, provider_failures, final_provider) VALUES (?, ?, ?, ?, ?, ?)`,
				[
					Date.now(),
					requestType,
					outcome,
					meta.attempts || 1,
					meta.providerFailures || 0,
					meta.finalProvider || null
				]
			);
		} catch (e) {
			this.logger.error("Error saving LLM request outcome:", e);
		}
	}

	/**
	 * Retorna o status atual da fila de requisições.
	 * @returns {Object} - Objeto com a quantidade de requisições por prioridade.
	 */
	getQueueStatus() {
		return this.queue.getStats();
	}

	/**
	 * Limpa todas as requisições pendentes na fila do LLM.
	 * @param {string} [reason="Fila limpa pelo administrador"] - Motivo do cancelamento
	 * @returns {number} - Quantidade de requisições canceladas
	 */
	clearQueue(reason = "Fila limpa pelo administrador") {
		const count = this.queue.clear(reason);
		this.logger.warn(
			`[LLMService] Fila limpa: ${count} requisições marcadas como falhas/canceladas.`
		);
		return count;
	}

	/**
	 * Retrieves aggregated usage statistics from the database.
	 * @returns {Promise<Object>} - Aggregated stats.
	 */
	async getStats(timeframeMs = null, options = {}) {
		try {
			// Provedores a excluir da agregação (ex.: mocks de teste e provedores não reais)
			const excludeProviders = Array.isArray(options.excludeProviders)
				? options.excludeProviders
						.filter((p) => typeof p === "string" && p.trim())
						.map((p) => p.trim().toLowerCase())
				: [];
			const excludeMockProviders = Boolean(options.excludeMockProviders);
			const placeholders = excludeProviders.map(() => "?").join(",");

			// --- LLM Stats ---
			let query =
				"SELECT provider, request_type, COUNT(*) as total, SUM(CASE WHEN is_success = 1 THEN 1 ELSE 0 END) as requests, SUM(CASE WHEN is_success = 0 THEN 1 ELSE 0 END) as failures, SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens, MIN(timestamp) as min_ts FROM usage_stats";
			const params = [];
			const conditions = [];
			if (timeframeMs) {
				conditions.push("timestamp > ?");
				params.push(Date.now() - timeframeMs);
			}
			if (excludeProviders.length > 0) {
				conditions.push(`(provider IS NULL OR LOWER(provider) NOT IN (${placeholders}))`);
				params.push(...excludeProviders);
			}
			if (excludeMockProviders) {
				conditions.push(`(provider IS NULL OR LOWER(provider) NOT LIKE 'mock%')`);
			}
			if (conditions.length > 0) {
				query += ` WHERE ${conditions.join(" AND ")}`;
			}
			query += " GROUP BY provider, request_type";

			const rows = await this.database.dbAll(this.DB_NAME, query, params);

			const stats = {
				total_requests: 0,
				total_failures: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				external_requests: 0,
				first_record_timestamp: null,
				outcomes: {
					total: 0,
					direct_success: 0,
					recovered: 0,
					failed: 0,
					by_type: {}
				},
				by_type: {
					text: { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0, external: 0 },
					image: { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0, external: 0 },
					video: { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0, external: 0 },
					stt: { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0, external: 0 },
					tts: { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0, external: 0 }
				},
				by_provider: {},
				by_api_user: {}
			};

			// Query external requests breakdown for LLM
			try {
				let extQuery =
					"SELECT api_user, COUNT(*) as count FROM usage_stats WHERE api_user IS NOT NULL";
				const extParams = [];
				if (timeframeMs) {
					extQuery += " AND timestamp > ?";
					extParams.push(Date.now() - timeframeMs);
				}
				extQuery += " GROUP BY api_user";
				const extRows = await this.database.dbAll(this.DB_NAME, extQuery, extParams);
				for (const extRow of extRows) {
					const u = extRow.api_user;
					if (!stats.by_api_user[u])
						stats.by_api_user[u] = { total: 0, llm: 0, image: 0, stt: 0, tts: 0 };
					stats.by_api_user[u].llm += extRow.count || 0;
					stats.by_api_user[u].total += extRow.count || 0;
					stats.external_requests += extRow.count || 0;
					stats.by_type.text.external += extRow.count || 0;
				}
			} catch (extErr) {}

			for (const row of rows) {
				const type = row.request_type || "text";
				const provider = row.provider || "Unknown";

				// Defesa extra: descarta linhas de provedores excluídos (case-insensitive)
				if (
					excludeProviders.length > 0 &&
					row.provider &&
					excludeProviders.includes(String(row.provider).toLowerCase())
				) {
					continue;
				}

				stats.total_requests += row.requests;
				stats.total_failures += row.failures;
				stats.total_input_tokens += row.input_tokens;
				stats.total_output_tokens += row.output_tokens;

				if (
					row.min_ts &&
					(!stats.first_record_timestamp || row.min_ts < stats.first_record_timestamp)
				) {
					stats.first_record_timestamp = row.min_ts;
				}

				if (!stats.by_type[type]) {
					stats.by_type[type] = { requests: 0, failures: 0, input_tokens: 0, output_tokens: 0 };
				}
				stats.by_type[type].requests += row.requests;
				stats.by_type[type].failures += row.failures;
				stats.by_type[type].input_tokens += row.input_tokens;
				stats.by_type[type].output_tokens += row.output_tokens;

				if (!stats.by_provider[provider]) {
					stats.by_provider[provider] = {
						requests: 0,
						failures: 0,
						input_tokens: 0,
						output_tokens: 0,
						by_type: {}
					};
				}
				stats.by_provider[provider].requests += row.requests;
				stats.by_provider[provider].failures += row.failures;
				stats.by_provider[provider].input_tokens += row.input_tokens;
				stats.by_provider[provider].output_tokens += row.output_tokens;
				stats.by_provider[provider].by_type[type] = {
					requests: row.requests,
					failures: row.failures,
					input_tokens: row.input_tokens,
					output_tokens: row.output_tokens
				};
			}

			// Query end-to-end request outcomes (direct success vs fallback-recovered vs real failures)
			try {
				let outcomesQuery = "SELECT request_type, outcome, COUNT(*) as cnt FROM request_outcomes";
				const outcomesParams = [];
				const outcomeConditions = [];
				if (timeframeMs) {
					outcomeConditions.push("timestamp > ?");
					outcomesParams.push(Date.now() - timeframeMs);
				}
				if (excludeProviders.length > 0) {
					outcomeConditions.push(
						`(final_provider IS NULL OR LOWER(final_provider) NOT IN (${placeholders}))`
					);
					outcomesParams.push(...excludeProviders);
				}
				if (excludeMockProviders) {
					outcomeConditions.push(
						`(final_provider IS NULL OR LOWER(final_provider) NOT LIKE 'mock%')`
					);
				}
				if (outcomeConditions.length > 0) {
					outcomesQuery += ` WHERE ${outcomeConditions.join(" AND ")}`;
				}
				outcomesQuery += " GROUP BY request_type, outcome";
				const outcomeRows = await this.database.dbAll(this.DB_NAME, outcomesQuery, outcomesParams);
				for (const oRow of outcomeRows) {
					const cnt = Number(oRow.cnt) || 0;
					const rType = oRow.request_type || "text";
					const outcome = oRow.outcome;
					stats.outcomes.total += cnt;
					if (!stats.outcomes.by_type[rType]) {
						stats.outcomes.by_type[rType] = {
							total: 0,
							direct_success: 0,
							recovered: 0,
							failed: 0
						};
					}
					stats.outcomes.by_type[rType].total += cnt;
					if (outcome === "success") {
						stats.outcomes.direct_success += cnt;
						stats.outcomes.by_type[rType].direct_success += cnt;
					} else if (outcome === "recovered") {
						stats.outcomes.recovered += cnt;
						stats.outcomes.by_type[rType].recovered += cnt;
					} else if (outcome === "failed") {
						stats.outcomes.failed += cnt;
						stats.outcomes.by_type[rType].failed += cnt;
					}
				}
			} catch (outErr) {
				// Ignore if request_outcomes table does not exist in older mocks
			}

			// --- Audio & Image Stats ---
			const speechProvider = "Speech System";
			const mediaParams = timeframeMs ? [Date.now() - timeframeMs] : [];
			const mediaFilter = timeframeMs ? " WHERE timestamp > ?" : "";

			// ALWAYS query absolute earliest timestamps across all relevant tables
			// to provide a correct 'since' date for the dashboard.
			const [llmFirst, sttFirst, ttsFirst, bonsaiFirst, comfyFirst] = await Promise.all([
				this.database
					.dbGet(this.DB_NAME, "SELECT MIN(timestamp) as ts FROM usage_stats")
					.catch(() => null),
				this.database
					.dbGet("media_stats", "SELECT MIN(timestamp) as ts FROM speech_transcription_stats")
					.catch(() => null),
				this.database
					.dbGet("media_stats", "SELECT MIN(timestamp) as ts FROM speech_generation_stats")
					.catch(() => null),
				this.database
					.dbGet("bonsai_stats", "SELECT MIN(timestamp) as ts FROM bonsai_stats")
					.catch(() => null),
				this.database
					.dbGet("media_stats", "SELECT MIN(timestamp) as ts FROM comfy_stats")
					.catch(() => null)
			]);
			const absoluteTimestamps = [
				llmFirst?.ts,
				sttFirst?.ts,
				ttsFirst?.ts,
				bonsaiFirst?.ts,
				comfyFirst?.ts
			].filter((ts) => ts);
			if (absoluteTimestamps.length > 0) {
				const absoluteMin = Math.min(...absoluteTimestamps);
				if (!stats.first_record_timestamp || absoluteMin < stats.first_record_timestamp) {
					stats.first_record_timestamp = absoluteMin;
				}
			}

			// 1. Bonsai Image Generation Stats
			try {
				const bonsaiAgg = await this.database.dbGet(
					"bonsai_stats",
					`SELECT SUM(CASE WHEN is_success IS NULL OR is_success = 1 THEN count ELSE 0 END) as requests,
					        SUM(CASE WHEN is_success = 0 THEN count ELSE 0 END) as failures,
					        MIN(timestamp) as min_ts FROM bonsai_stats${mediaFilter}`,
					mediaParams
				);

				if (bonsaiAgg && ((bonsaiAgg.requests || 0) > 0 || (bonsaiAgg.failures || 0) > 0)) {
					const provider = "Bonsai";
					if (!stats.by_provider[provider]) {
						stats.by_provider[provider] = {
							requests: 0,
							failures: 0,
							input_tokens: 0,
							output_tokens: 0,
							by_type: {}
						};
					}

					const requests = bonsaiAgg.requests || 0;
					const failures = bonsaiAgg.failures || 0;

					stats.total_requests += requests;
					stats.total_failures += failures;
					stats.by_type.image.requests += requests;
					stats.by_type.image.failures += failures;

					stats.by_provider[provider].requests += requests;
					stats.by_provider[provider].failures += failures;
					stats.by_provider[provider].by_type.image = {
						requests,
						failures,
						input_tokens: 0,
						output_tokens: 0
					};

					if (
						bonsaiAgg.min_ts &&
						(!stats.first_record_timestamp || bonsaiAgg.min_ts < stats.first_record_timestamp)
					) {
						stats.first_record_timestamp = bonsaiAgg.min_ts;
					}
				}

				// Bonsai external users query
				try {
					let bonsaiExtQuery =
						"SELECT api_user, SUM(count) as count FROM bonsai_stats WHERE api_user IS NOT NULL";
					const bonsaiExtParams = [];
					if (timeframeMs) {
						bonsaiExtQuery += " AND timestamp > ?";
						bonsaiExtParams.push(Date.now() - timeframeMs);
					}
					bonsaiExtQuery += " GROUP BY api_user";
					const bonsaiExtRows = await this.database.dbAll(
						"bonsai_stats",
						bonsaiExtQuery,
						bonsaiExtParams
					);
					for (const extRow of bonsaiExtRows) {
						const u = extRow.api_user;
						if (!stats.by_api_user[u])
							stats.by_api_user[u] = { total: 0, llm: 0, image: 0, stt: 0, tts: 0 };
						stats.by_api_user[u].image += extRow.count || 0;
						stats.by_api_user[u].total += extRow.count || 0;
						stats.external_requests += extRow.count || 0;
						stats.by_type.image.external += extRow.count || 0;
					}
				} catch (e) {}
			} catch (bonsaiErr) {
				this.logger.error("Error getting Bonsai stats:", bonsaiErr);
			}

			// 2. ComfyUI Image Generation Stats
			try {
				const comfyAgg = await this.database.dbGet(
					"media_stats",
					`SELECT SUM(CASE WHEN is_success IS NULL OR is_success = 1 THEN count ELSE 0 END) as requests,
					        SUM(CASE WHEN is_success = 0 THEN count ELSE 0 END) as failures,
					        MIN(timestamp) as min_ts FROM comfy_stats${mediaFilter}`,
					mediaParams
				);

				if (comfyAgg && ((comfyAgg.requests || 0) > 0 || (comfyAgg.failures || 0) > 0)) {
					const provider = "ComfyUI";
					if (!stats.by_provider[provider]) {
						stats.by_provider[provider] = {
							requests: 0,
							failures: 0,
							input_tokens: 0,
							output_tokens: 0,
							by_type: {}
						};
					}

					const requests = comfyAgg.requests || 0;
					const failures = comfyAgg.failures || 0;

					stats.total_requests += requests;
					stats.total_failures += failures;
					stats.by_type.image.requests += requests;
					stats.by_type.image.failures += failures;

					stats.by_provider[provider].requests += requests;
					stats.by_provider[provider].failures += failures;
					stats.by_provider[provider].by_type.image = {
						requests,
						failures,
						input_tokens: 0,
						output_tokens: 0
					};

					if (
						comfyAgg.min_ts &&
						(!stats.first_record_timestamp || comfyAgg.min_ts < stats.first_record_timestamp)
					) {
						stats.first_record_timestamp = comfyAgg.min_ts;
					}
				}
			} catch (comfyErr) {
				this.logger.error("Error getting ComfyUI stats:", comfyErr);
			}

			try {
				// STT Stats
				const sttAgg = await this.database.dbGet(
					"media_stats",
					`SELECT COUNT(*) as requests, SUM(char_count) as input_tokens, SUM(duration_sec) as duration_sec, MIN(timestamp) as min_ts FROM speech_transcription_stats${mediaFilter}`,
					mediaParams
				);

				if (sttAgg && sttAgg.requests > 0) {
					if (!stats.by_provider[speechProvider]) {
						stats.by_provider[speechProvider] = {
							requests: 0,
							failures: 0,
							input_tokens: 0,
							output_tokens: 0,
							by_type: {}
						};
					}

					const data = {
						requests: sttAgg.requests,
						failures: 0,
						input_tokens: sttAgg.input_tokens || 0,
						output_tokens: 0,
						duration_sec: sttAgg.duration_sec || 0
					};

					stats.total_requests += data.requests;
					stats.total_input_tokens += data.input_tokens;
					stats.by_type.stt.requests += data.requests;
					stats.by_type.stt.input_tokens += data.input_tokens;

					stats.by_provider[speechProvider].requests += data.requests;
					stats.by_provider[speechProvider].input_tokens += data.input_tokens;
					stats.by_provider[speechProvider].by_type.stt = data;

					if (
						sttAgg.min_ts &&
						(!stats.first_record_timestamp || sttAgg.min_ts < stats.first_record_timestamp)
					) {
						stats.first_record_timestamp = sttAgg.min_ts;
					}
				}

				// STT external users query
				try {
					let sttExtQuery =
						"SELECT api_user, COUNT(*) as count FROM speech_transcription_stats WHERE api_user IS NOT NULL";
					const sttExtParams = [];
					if (timeframeMs) {
						sttExtQuery += " AND timestamp > ?";
						sttExtParams.push(Date.now() - timeframeMs);
					}
					sttExtQuery += " GROUP BY api_user";
					const sttExtRows = await this.database.dbAll("media_stats", sttExtQuery, sttExtParams);
					for (const extRow of sttExtRows) {
						const u = extRow.api_user;
						if (!stats.by_api_user[u])
							stats.by_api_user[u] = { total: 0, llm: 0, image: 0, stt: 0, tts: 0 };
						stats.by_api_user[u].stt += extRow.count || 0;
						stats.by_api_user[u].total += extRow.count || 0;
						stats.external_requests += extRow.count || 0;
						stats.by_type.stt.external += extRow.count || 0;
					}
				} catch (e) {}

				// TTS Stats
				const ttsAgg = await this.database.dbGet(
					"media_stats",
					`SELECT COUNT(*) as requests, SUM(char_count) as output_tokens, MIN(timestamp) as min_ts FROM speech_generation_stats${mediaFilter}`,
					mediaParams
				);

				if (ttsAgg && ttsAgg.requests > 0) {
					if (!stats.by_provider[speechProvider]) {
						stats.by_provider[speechProvider] = {
							requests: 0,
							failures: 0,
							input_tokens: 0,
							output_tokens: 0,
							by_type: {}
						};
					}

					const data = {
						requests: ttsAgg.requests,
						failures: 0,
						input_tokens: 0,
						output_tokens: ttsAgg.output_tokens || 0
					};

					stats.total_requests += data.requests;
					stats.total_output_tokens += data.output_tokens;
					stats.by_type.tts.requests += data.requests;
					stats.by_type.tts.output_tokens += data.output_tokens;

					stats.by_provider[speechProvider].requests += data.requests;
					stats.by_provider[speechProvider].output_tokens += data.output_tokens;
					stats.by_provider[speechProvider].by_type.tts = data;

					if (
						ttsAgg.min_ts &&
						(!stats.first_record_timestamp || ttsAgg.min_ts < stats.first_record_timestamp)
					) {
						stats.first_record_timestamp = ttsAgg.min_ts;
					}
				}

				// TTS external users query
				try {
					let ttsExtQuery =
						"SELECT api_user, COUNT(*) as count FROM speech_generation_stats WHERE api_user IS NOT NULL";
					const ttsExtParams = [];
					if (timeframeMs) {
						ttsExtQuery += " AND timestamp > ?";
						ttsExtParams.push(Date.now() - timeframeMs);
					}
					ttsExtQuery += " GROUP BY api_user";
					const ttsExtRows = await this.database.dbAll("media_stats", ttsExtQuery, ttsExtParams);
					for (const extRow of ttsExtRows) {
						const u = extRow.api_user;
						if (!stats.by_api_user[u])
							stats.by_api_user[u] = { total: 0, llm: 0, image: 0, stt: 0, tts: 0 };
						stats.by_api_user[u].tts += extRow.count || 0;
						stats.by_api_user[u].total += extRow.count || 0;
						stats.external_requests += extRow.count || 0;
						stats.by_type.tts.external += extRow.count || 0;
					}
				} catch (e) {}
			} catch (speechErr) {
				this.logger.error("Error getting optimized speech stats:", speechErr);
			}

			return stats;
		} catch (err) {
			this.logger.error("Error getting optimized LLM stats:", err);
			return null;
		}
	}

	/**
	 * Executa POST com retry automático caso a API retorne HTTP 400 por estouro de contexto
	 * (ajustando max_tokens para os tokens restantes disponíveis no contexto).
	 *
	 * @param {string} endpoint - URL do endpoint
	 * @param {Object} payload - Payload JSON a enviar
	 * @param {Object} headers - Headers HTTP
	 * @param {number} timeout - Timeout em ms
	 * @param {string} providerName - Nome do provedor para logs
	 * @returns {Promise<Object>} - Resposta do axios
	 * @private
	 */
	async _postWithContextRetry(endpoint, payload, headers, timeout, providerName = "OpenAI") {
		const maxRetries = 2;
		let attempt = 0;

		while (attempt <= maxRetries) {
			try {
				return await axios.post(endpoint, payload, { headers, timeout });
			} catch (error) {
				attempt++;
				if (attempt > maxRetries) throw error;

				const errMsg =
					error.response?.data?.error?.message ||
					(typeof error.response?.data === "string" ? error.response.data : "") ||
					"";

				// Caso 1: Estouro de tokens de saída somados ao prompt
				// Ex: "This model's maximum context length is 16384 tokens. However, you requested 2000 output tokens and your prompt contains at least 14385 input tokens..."
				const tokenMatch = errMsg.match(
					/maximum context length is (\d+) tokens.*?(?:requested|request) (\d+) output tokens.*?prompt contains (?:at least )?(\d+) input tokens/i
				);

				if (tokenMatch) {
					const maxContext = parseInt(tokenMatch[1], 10);
					const requestedTokens = parseInt(tokenMatch[2], 10);
					const inputTokens = parseInt(tokenMatch[3], 10);
					// Margem de 300 tokens para comportar chat template, overhead de tools e tokens especiais do tokenizer
					const availableTokens = maxContext - inputTokens - 300;

					if (availableTokens >= 30) {
						this.logger.warn(
							`[LLMService][${providerName}] Contexto excedido: modelo suporta ${maxContext} tokens, prompt tem ${inputTokens} tokens. Ajustando max_tokens de ${requestedTokens} para ${availableTokens} e retentando (tentativa ${attempt}/${maxRetries})...`
						);
						payload.max_tokens = availableTokens;
						continue;
					}
				}

				// Caso 2: Prompt excede limite de caracteres
				// Ex: "This model's maximum context length is 16384 tokens. However, you requested 2000 output tokens and your prompt contains 604962 characters (more than 445904 characters, which is the upper bound for 14384 input tokens)..."
				const charMatch = errMsg.match(
					/maximum context length is (\d+) tokens.*?(?:requested|request) (\d+) output tokens.*?prompt contains (\d+) characters.*?upper bound for (\d+) input tokens/i
				);

				if (charMatch && Array.isArray(payload.messages) && payload.messages.length > 0) {
					const maxContext = parseInt(charMatch[1], 10);
					const boundTokens = parseInt(charMatch[4], 10);
					this.logger.warn(
						`[LLMService][${providerName}] Prompt em caracteres excede limite do contexto (${charMatch[3]} chars). Truncando mensagens do prompt e retentando (tentativa ${attempt}/${maxRetries})...`
					);

					const charBudget = Math.floor(boundTokens * 2.5);
					for (let i = payload.messages.length - 1; i >= 0; i--) {
						const msg = payload.messages[i];
						if (msg.role === "user" && typeof msg.content === "string") {
							if (msg.content.length > charBudget) {
								msg.content = msg.content.slice(-charBudget);
							}
							break;
						}
					}

					payload.max_tokens = Math.max(100, maxContext - boundTokens - 300);
					continue;
				}

				throw error;
			}
		}
	}

	/**
	 * Sanitiza strings e objetos para garantir que todo texto seja UTF-8 válido e bem-formado,
	 * eliminando surrogates isolados (ex: \uD83C sem par de baixa ordem que quebra emojis).
	 * Surrogates isolados causam erros HTTP 400 (TextEncodeInput) em tokenizers Rust/HF (ex: vLLM).
	 * @param {*} value
	 * @returns {*}
	 * @private
	 */
	_sanitizeUtf8(value) {
		if (typeof value === "string") {
			if (typeof value.isWellFormed === "function" && value.isWellFormed()) {
				return value;
			}
			const cleaned = value.replace(
				/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
				""
			);
			return typeof cleaned.toWellFormed === "function" ? cleaned.toWellFormed() : cleaned;
		}
		if (Array.isArray(value)) {
			return value.map((item) => this._sanitizeUtf8(item));
		}
		if (value && typeof value === "object") {
			const result = {};
			for (const [k, v] of Object.entries(value)) {
				result[k] = this._sanitizeUtf8(v);
			}
			return result;
		}
		return value;
	}

	/**
	 * Distribui uniformemente uma lista de imagens quando a quantidade excede maxCount.
	 * @param {Array<string>} images - Array de strings de imagem (base64 ou URL)
	 * @param {number} [maxCount=4] - Quantidade máxima permitida
	 * @returns {Array<string>}
	 */
	_sampleImages(images, maxCount = 4) {
		if (!Array.isArray(images) || images.length <= maxCount || maxCount <= 0) {
			return images;
		}
		if (maxCount === 1) {
			return [images[0]];
		}
		const sampled = [];
		const step = (images.length - 1) / (maxCount - 1);
		for (let i = 0; i < maxCount; i++) {
			const index = Math.round(i * step);
			sampled.push(images[index]);
		}
		return sampled;
	}

	/**
	 * Envia uma solicitação de completion para API compatível com OpenAI (OpenAI, LM Studio, DeepSeek, etc.)
	 * @param {Object} options - Opções de solicitação
	 * @param {string} options.prompt - O texto do prompt
	 * @param {string} [options.model='gpt-3.5-turbo'] - O modelo a usar
	 * @param {number} [options.maxTokens=5000] - Número máximo de tokens a gerar
	 * @param {number} [options.temperature=0.7] - Temperatura de amostragem
	 * @param {string} [options.customEndpoint] - Endpoint customizado (para APIs compatíveis)
	 * @returns {Promise<Object>} - A resposta da API
	 */
	async openaiCompletion(options) {
		const providerName = options?.providerName || "OpenAI";
		try {
			// Determina endpoint
			let endpoint = "https://api.openai.com/v1/chat/completions";
			if (options.customEndpoint && options.customEndpoint.trim() !== "") {
				if (options.customEndpoint.endsWith("/chat/completions")) {
					endpoint = options.customEndpoint;
				} else {
					endpoint = `${options.customEndpoint.replace(/\/$/, "")}/chat/completions`;
				}
			}

			if (!options.apiKey) {
				this.logger.error("Chave da API não configurada");
				throw new Error("Chave da API não configurada");
			}

			const apiKey = `Bearer ${options.apiKey}`;
			const model = options.model ?? "gpt-3.5-turbo";

			const hasImages = !!(options.image || (options.images && options.images.length > 0));
			const allowToolCalling =
				options.toolCalling === true && !options.response_format && !hasImages;

			let ctxInclude =
				options.systemContext ??
				"Você é ravena, um bot de whatsapp criado por moothz. Não se apresente, a menos que solicitado pelo usuário.";

			if (allowToolCalling && !ctxInclude.includes("POLÍTICA OBRIGATÓRIA DE USO DE FERRAMENTAS")) {
				ctxInclude = `${ctxInclude}\n\n${TOOL_CALLING_POLICY}`;
			}

			// Monta o conteúdo do user message (texto simples ou array com imagens para vision)
			let userContent;
			if (hasImages) {
				let imagesToProcess = options.images ? options.images : [options.image];
				if (options.ignoreVideo) {
					imagesToProcess = [imagesToProcess[0]];
				} else {
					const maxImages = options.maxImages !== undefined ? Number(options.maxImages) : 4;
					imagesToProcess = this._sampleImages(imagesToProcess, maxImages);
				}
				userContent = [{ type: "text", text: options.prompt || "" }];
				for (const img of imagesToProcess) {
					let base64;
					if (img.startsWith("data:image")) {
						// Já é data URL completo
						userContent.push({
							type: "image_url",
							image_url: { url: img }
						});
					} else {
						// Raw base64 — detectar mime type pelo header ou assumir jpeg
						base64 = img;
						let mime = "image/jpeg";
						if (base64.startsWith("/9j/")) mime = "image/jpeg";
						else if (base64.startsWith("iVBOR")) mime = "image/png";
						else if (base64.startsWith("R0lGO")) mime = "image/gif";
						else if (base64.startsWith("UklGR")) mime = "image/webp";
						userContent.push({
							type: "image_url",
							image_url: { url: `data:${mime};base64,${base64}` }
						});
					}
				}
			} else {
				userContent = options.prompt || "";
			}

			let messages;
			if (Array.isArray(options.messages) && options.messages.length > 0) {
				messages = [...options.messages];
				if (ctxInclude && !messages.some((m) => m.role === "system")) {
					messages.unshift({ role: "system", content: ctxInclude });
				}
			} else {
				messages = [
					{ role: "system", content: ctxInclude },
					{ role: "user", content: userContent }
				];
			}

			messages = this._sanitizeUtf8(messages);

			const initialTemperature =
				options.toolTemperature ??
				(options.temperature !== undefined
					? allowToolCalling
						? Math.min(options.temperature, 0.2)
						: options.temperature
					: allowToolCalling
						? 0.1
						: 0.7);

			const maxTokens = options.maxTokens ?? 4096;
			// Modelos com raciocínio (reasoning/thinking) como Gemma 4 / Qwen 3.8 / DeepSeek R1 consomem tokens
			// na fase de pensamento antes de produzir a resposta. Garantimos um piso no payload
			// enviado à API para evitar que o orçamento seja esgotado apenas pelo reasoning.
			let apiMaxTokens = Math.max(maxTokens, 2048);

			// Ajusta dinamicamente caso o contextLength do modelo seja conhecido e o prompt esteja próximo do limite
			const contextLength = options.contextLength;
			if (contextLength && typeof contextLength === "number") {
				let estimatedPromptTokens = 0;
				if (Array.isArray(messages)) {
					for (const msg of messages) {
						if (typeof msg.content === "string") {
							estimatedPromptTokens += Math.ceil(msg.content.length / 3);
						} else if (Array.isArray(msg.content)) {
							for (const item of msg.content) {
								if (item.type === "text" && item.text) {
									estimatedPromptTokens += Math.ceil(item.text.length / 3);
								} else if (item.type === "image_url") {
									estimatedPromptTokens += 1000;
								}
							}
						}
					}
				}

				if (allowToolCalling) {
					const availableTools = Array.isArray(options.tools) ? options.tools : this.getTools();
					if (Array.isArray(availableTools) && availableTools.length > 0) {
						estimatedPromptTokens += Math.ceil(JSON.stringify(availableTools).length / 3);
					}
				}

				const available = contextLength - estimatedPromptTokens - 100;
				if (available > 30 && available < apiMaxTokens) {
					this.logger.warn(
						`[LLMService][${providerName}] Contexto do modelo (${contextLength} tokens) próximo do limite. Ajustando max_tokens de ${apiMaxTokens} para ${available}.`
					);
					apiMaxTokens = available;
				}
			}

			const payload = {
				model,
				messages,
				max_tokens: apiMaxTokens,
				temperature: initialTemperature,
				stream: false
			};

			if (options.top_p !== undefined) payload.top_p = options.top_p;
			if (options.top_k !== undefined) payload.top_k = options.top_k;
			if (options.min_p !== undefined) payload.min_p = options.min_p;
			if (options.frequency_penalty !== undefined) {
				payload.frequency_penalty = options.frequency_penalty;
			}
			if (options.presence_penalty !== undefined) {
				payload.presence_penalty = options.presence_penalty;
			}
			if (options.repetition_penalty !== undefined) {
				payload.repetition_penalty = options.repetition_penalty;
			}

			if (options.response_format) {
				payload.response_format = options.response_format;
			}

			if (allowToolCalling) {
				const availableTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				if (Array.isArray(availableTools) && availableTools.length > 0) {
					payload.tools = availableTools;
				}
			}

			// Garantia estrita: vLLM e outros endpoints OpenAI rejeitam tools se for array vazio
			if (payload.tools && (!Array.isArray(payload.tools) || payload.tools.length === 0)) {
				delete payload.tools;
			}

			const timeout = options.timeout ?? this.apiTimeout;

			let currentResponse = await this._postWithContextRetry(
				endpoint,
				payload,
				{
					Authorization: apiKey,
					"Content-Type": "application/json"
				},
				timeout,
				providerName
			);

			await this._trackUsage(providerName, currentResponse.data, model, options);

			let turn = 0;
			const maxTurns = 4;

			// Loop do Agente (tool_calls estruturado ou fallback XML/MiniMax)
			while (allowToolCalling && turn < maxTurns) {
				const currentMessage = currentResponse.data?.choices?.[0]?.message;
				if (!currentMessage) break;

				let toolCalls = null;
				if (Array.isArray(currentMessage.tool_calls) && currentMessage.tool_calls.length > 0) {
					toolCalls = currentMessage.tool_calls;
				} else if (typeof currentMessage.content === "string") {
					toolCalls = this._extractXmlToolCalls(currentMessage.content);
				}

				if (!toolCalls || toolCalls.length === 0) {
					break;
				}

				turn++;
				this.logger.info(
					`[LLMService][${providerName}] LLM solicitou ${toolCalls.length} tool call(s) (Turno ${turn}/${maxTurns})`
				);

				messages.push({
					role: "assistant",
					content: this._sanitizeUtf8(currentMessage.content || null),
					tool_calls: toolCalls
				});

				for (const toolCall of toolCalls) {
					const fnName = toolCall.function?.name;
					let parsedArgs = {};
					try {
						parsedArgs =
							typeof toolCall.function?.arguments === "string"
								? JSON.parse(toolCall.function.arguments)
								: toolCall.function?.arguments || {};
					} catch (e) {
						this.logger.error(
							`[LLMService] Erro ao analisar argumentos de tool_call (${toolCall.function?.arguments}):`,
							e.message
						);
					}

					const toolOutput = await this.executeToolCall(fnName, parsedArgs, options);

					messages.push({
						role: "tool",
						tool_call_id: toolCall.id,
						name: fnName,
						content: this._sanitizeUtf8(toolOutput)
					});
				}

				this.logger.info(
					`[LLMService][${providerName}] Enviando chamada subsequente ${turn + 1} ao LLM com os resultados das tools...`
				);

				const nextPayload = {
					model,
					messages,
					max_tokens: options.maxTokens ?? 5000,
					temperature: options.temperature ?? 0.7,
					stream: false
				};

				if (options.top_p !== undefined) nextPayload.top_p = options.top_p;
				if (options.top_k !== undefined) nextPayload.top_k = options.top_k;
				if (options.min_p !== undefined) nextPayload.min_p = options.min_p;
				if (options.frequency_penalty !== undefined) {
					nextPayload.frequency_penalty = options.frequency_penalty;
				}
				if (options.presence_penalty !== undefined) {
					nextPayload.presence_penalty = options.presence_penalty;
				}
				if (options.repetition_penalty !== undefined) {
					nextPayload.repetition_penalty = options.repetition_penalty;
				}

				// No último turno permitido mantém `tools` + `tool_choice: "none"` e instrui resposta final em texto:
				// omitir `tools` no vLLM/Qwen com histórico de tool_calls pode fazer o parser filtrar uma nova tool call e devolver content: null.
				const isFinalTurn = turn >= maxTurns;
				const activeTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				if (Array.isArray(activeTools) && activeTools.length > 0) {
					nextPayload.tools = activeTools;
					if (isFinalTurn) {
						nextPayload.tool_choice = "none";
						messages.push({
							role: "user",
							content:
								"Com base nos resultados das ferramentas acima, responda diretamente ao usuário agora, sem chamar novas ferramentas."
						});
						this.logger.info(
							`[LLMService][${providerName}] Limite de ${maxTurns} turnos de ferramentas atingido: chamada final com tool_choice="none".`
						);
					}
				}

				currentResponse = await this._postWithContextRetry(
					endpoint,
					nextPayload,
					{
						Authorization: apiKey,
						"Content-Type": "application/json"
					},
					timeout,
					providerName
				);

				await this._trackUsage(providerName, currentResponse.data, model, options);
			}

			let finalMessage = currentResponse.data?.choices?.[0]?.message;
			if (finalMessage && typeof finalMessage.content === "string") {
				finalMessage.content = this._cleanResponse(finalMessage.content);
			}

			// Fallback defensivo: se após uso de tools o modelo ainda devolver content vazio/null (ex: vLLM filtrando tool call),
			// faz 1 retry direto travando tool_choice="none".
			if (turn > 0 && (!finalMessage || !finalMessage.content || !finalMessage.content.trim())) {
				this.logger.warn(
					`[LLMService][${providerName}] Resposta vazia após ${turn} turno(s) de ferramentas (finish_reason=${currentResponse.data?.choices?.[0]?.finish_reason || "unknown"}). Tentando retry final com tool_choice="none"...`
				);
				const retryMessages = [
					...messages,
					{
						role: "user",
						content:
							"Responda diretamente ao usuário agora com base nas informações já obtidas, sem chamar ferramentas."
					}
				];
				const activeTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				const retryPayload = {
					model,
					messages: retryMessages,
					max_tokens: options.maxTokens ?? 5000,
					temperature: options.temperature ?? 0.6,
					stream: false
				};
				if (Array.isArray(activeTools) && activeTools.length > 0) {
					retryPayload.tools = activeTools;
					retryPayload.tool_choice = "none";
				}
				currentResponse = await this._postWithContextRetry(
					endpoint,
					retryPayload,
					{
						Authorization: apiKey,
						"Content-Type": "application/json"
					},
					timeout,
					providerName
				);
				await this._trackUsage(providerName, currentResponse.data, model, options);
				finalMessage = currentResponse.data?.choices?.[0]?.message;
				if (finalMessage && typeof finalMessage.content === "string") {
					finalMessage.content = this._cleanResponse(finalMessage.content);
				}
			}

			return currentResponse.data;
		} catch (error) {
			this.logger.error(
				`Erro ao chamar API compatível com OpenAI (${providerName}):`,
				error.message
			);
			if (error.response) {
				this.logger.error(
					`[LLMService][${providerName}] Detalhes do erro HTTP ${error.response.status}:`,
					typeof error.response.data === "object"
						? JSON.stringify(error.response.data)
						: error.response.data
				);
			}
			throw error;
		}
	}

	/**
	 * Envia uma solicitação de completion para a API OpenRouter (OpenAI-compatível).
	 * @param {Object} options - Opções de solicitação
	 * @param {string} options.prompt - O texto do prompt
	 * @param {string} [options.model] - O modelo a usar (ex: 'anthropic/claude-3-haiku')
	 * @param {number} [options.maxTokens=5000] - Número máximo de tokens a gerar
	 * @param {number} [options.temperature=0.7] - Temperatura de amostragem
	 * @param {string} [options.customEndpoint] - Endpoint customizado (fallback)
	 * @returns {Promise<Object>} - A resposta da API
	 */
	async openrouterCompletion(options) {
		const providerName = options?.providerName || "OpenRouter";
		try {
			const apiKey = options.apiKey;
			if (!apiKey) {
				this.logger.error("Chave da API OpenRouter não configurada");
				throw new Error("Chave da API OpenRouter não configurada");
			}

			const endpoint =
				options.customEndpoint && options.customEndpoint.trim() !== ""
					? options.customEndpoint.replace(/\/$/, "") + "/chat/completions"
					: "https://openrouter.ai/api/v1/chat/completions";

			const model = options.model ?? "openai/gpt-3.5-turbo";

			const hasImages = !!(options.image || (options.images && options.images.length > 0));
			const allowToolCalling =
				options.toolCalling === true && !options.response_format && !hasImages;

			let ctxInclude =
				options.systemContext ??
				"Você é ravena, um bot de whatsapp criado por moothz. Não se apresente, a menos que solicitado pelo usuário.";

			if (allowToolCalling && !ctxInclude.includes("POLÍTICA OBRIGATÓRIA DE USO DE FERRAMENTAS")) {
				ctxInclude = `${ctxInclude}\n\n${TOOL_CALLING_POLICY}`;
			}

			// Monta o conteúdo do user message (texto simples ou array com imagens para vision)
			let userContent;
			if (hasImages) {
				let imagesToProcess = options.images ? options.images : [options.image];
				if (options.ignoreVideo) {
					imagesToProcess = [imagesToProcess[0]];
				} else {
					const maxImages = options.maxImages !== undefined ? Number(options.maxImages) : 4;
					imagesToProcess = this._sampleImages(imagesToProcess, maxImages);
				}
				userContent = [{ type: "text", text: options.prompt || "" }];
				for (const img of imagesToProcess) {
					if (img.startsWith("data:image")) {
						userContent.push({
							type: "image_url",
							image_url: { url: img }
						});
					} else {
						let mime = "image/jpeg";
						if (img.startsWith("/9j/")) mime = "image/jpeg";
						else if (img.startsWith("iVBOR")) mime = "image/png";
						else if (img.startsWith("R0lGO")) mime = "image/gif";
						else if (img.startsWith("UklGR")) mime = "image/webp";
						userContent.push({
							type: "image_url",
							image_url: { url: `data:${mime};base64,${img}` }
						});
					}
				}
			} else {
				userContent = options.prompt || "";
			}

			let messages;
			if (Array.isArray(options.messages) && options.messages.length > 0) {
				messages = [...options.messages];
				if (ctxInclude && !messages.some((m) => m.role === "system")) {
					messages.unshift({ role: "system", content: ctxInclude });
				}
			} else {
				messages = [
					{ role: "system", content: ctxInclude },
					{ role: "user", content: userContent }
				];
			}

			messages = this._sanitizeUtf8(messages);

			const initialTemperature =
				options.toolTemperature ??
				(options.temperature !== undefined
					? allowToolCalling
						? Math.min(options.temperature, 0.2)
						: options.temperature
					: allowToolCalling
						? 0.1
						: 0.7);

			let maxTokens = options.maxTokens ?? 4096;

			const contextLength = options.contextLength;
			if (contextLength && typeof contextLength === "number") {
				let estimatedPromptTokens = 0;
				if (Array.isArray(messages)) {
					for (const msg of messages) {
						if (typeof msg.content === "string") {
							estimatedPromptTokens += Math.ceil(msg.content.length / 3);
						} else if (Array.isArray(msg.content)) {
							for (const item of msg.content) {
								if (item.type === "text" && item.text) {
									estimatedPromptTokens += Math.ceil(item.text.length / 3);
								} else if (item.type === "image_url") {
									estimatedPromptTokens += 1000;
								}
							}
						}
					}
				}

				if (allowToolCalling) {
					const availableTools = Array.isArray(options.tools) ? options.tools : this.getTools();
					if (Array.isArray(availableTools) && availableTools.length > 0) {
						estimatedPromptTokens += Math.ceil(JSON.stringify(availableTools).length / 3);
					}
				}

				const available = contextLength - estimatedPromptTokens - 100;
				if (available > 30 && available < maxTokens) {
					this.logger.warn(
						`[LLMService][${providerName}] Contexto do modelo (${contextLength} tokens) próximo do limite. Ajustando max_tokens de ${maxTokens} para ${available}.`
					);
					maxTokens = available;
				}
			}

			const payload = {
				model,
				messages,
				max_tokens: maxTokens,
				temperature: initialTemperature,
				stream: false
			};

			if (options.top_p !== undefined) payload.top_p = options.top_p;
			if (options.top_k !== undefined) payload.top_k = options.top_k;
			if (options.min_p !== undefined) payload.min_p = options.min_p;
			if (options.frequency_penalty !== undefined) {
				payload.frequency_penalty = options.frequency_penalty;
			}
			if (options.presence_penalty !== undefined) {
				payload.presence_penalty = options.presence_penalty;
			}
			if (options.repetition_penalty !== undefined) {
				payload.repetition_penalty = options.repetition_penalty;
			}

			if (options.response_format) {
				payload.response_format = options.response_format;
			}

			if (allowToolCalling) {
				const availableTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				if (Array.isArray(availableTools) && availableTools.length > 0) {
					payload.tools = availableTools;
				}
			}

			// Garantia estrita: vLLM e outros endpoints OpenAI rejeitam tools se for array vazio
			if (payload.tools && (!Array.isArray(payload.tools) || payload.tools.length === 0)) {
				delete payload.tools;
			}

			const timeout = options.timeout ?? this.apiTimeout;

			let currentResponse = await this._postWithContextRetry(
				endpoint,
				payload,
				{
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					"HTTP-Referer": "https://ravena.local",
					"X-Title": "RavenaBot"
				},
				timeout,
				providerName
			);

			await this._trackUsage(providerName, currentResponse.data, model, options);

			let turn = 0;
			const maxTurns = 4;

			// Loop do Agente (tool_calls estruturado ou fallback XML/MiniMax)
			while (allowToolCalling && turn < maxTurns) {
				const currentMessage = currentResponse.data?.choices?.[0]?.message;
				if (!currentMessage) break;

				let toolCalls = null;
				if (Array.isArray(currentMessage.tool_calls) && currentMessage.tool_calls.length > 0) {
					toolCalls = currentMessage.tool_calls;
				} else if (typeof currentMessage.content === "string") {
					toolCalls = this._extractXmlToolCalls(currentMessage.content);
				}

				if (!toolCalls || toolCalls.length === 0) {
					break;
				}

				turn++;
				this.logger.info(
					`[LLMService][${providerName}] LLM solicitou ${toolCalls.length} tool call(s) (Turno ${turn}/${maxTurns})`
				);

				messages.push({
					role: "assistant",
					content: this._sanitizeUtf8(currentMessage.content || null),
					tool_calls: toolCalls
				});

				for (const toolCall of toolCalls) {
					const fnName = toolCall.function?.name;
					let parsedArgs = {};
					try {
						parsedArgs =
							typeof toolCall.function?.arguments === "string"
								? JSON.parse(toolCall.function.arguments)
								: toolCall.function?.arguments || {};
					} catch (e) {
						this.logger.error(
							`[LLMService] Erro ao analisar argumentos de tool_call (${toolCall.function?.arguments}):`,
							e.message
						);
					}

					const toolOutput = await this.executeToolCall(fnName, parsedArgs, options);

					messages.push({
						role: "tool",
						tool_call_id: toolCall.id,
						name: fnName,
						content: this._sanitizeUtf8(toolOutput)
					});
				}

				this.logger.info(
					`[LLMService][${providerName}] Enviando chamada subsequente ${turn + 1} ao LLM com os resultados das tools...`
				);

				const nextPayload = {
					model,
					messages,
					max_tokens: options.maxTokens ?? 5000,
					temperature: options.temperature ?? 0.7,
					stream: false
				};

				if (options.top_p !== undefined) nextPayload.top_p = options.top_p;
				if (options.top_k !== undefined) nextPayload.top_k = options.top_k;
				if (options.min_p !== undefined) nextPayload.min_p = options.min_p;
				if (options.frequency_penalty !== undefined) {
					nextPayload.frequency_penalty = options.frequency_penalty;
				}
				if (options.presence_penalty !== undefined) {
					nextPayload.presence_penalty = options.presence_penalty;
				}
				if (options.repetition_penalty !== undefined) {
					nextPayload.repetition_penalty = options.repetition_penalty;
				}

				// No último turno permitido mantém `tools` + `tool_choice: "none"` e instrui resposta final em texto:
				// omitir `tools` em provedores OpenAI-compatíveis/vLLM com histórico de tool_calls pode resultar em content: null.
				const isFinalTurn = turn >= maxTurns;
				const activeTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				if (Array.isArray(activeTools) && activeTools.length > 0) {
					nextPayload.tools = activeTools;
					if (isFinalTurn) {
						nextPayload.tool_choice = "none";
						messages.push({
							role: "user",
							content:
								"Com base nos resultados das ferramentas acima, responda diretamente ao usuário agora, sem chamar novas ferramentas."
						});
						this.logger.info(
							`[LLMService][${providerName}] Limite de ${maxTurns} turnos de ferramentas atingido: chamada final com tool_choice="none".`
						);
					}
				}

				currentResponse = await this._postWithContextRetry(
					endpoint,
					nextPayload,
					{
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
						"HTTP-Referer": "https://ravena.local",
						"X-Title": "RavenaBot"
					},
					timeout,
					providerName
				);

				await this._trackUsage(providerName, currentResponse.data, model, options);
			}

			let finalMessage = currentResponse.data?.choices?.[0]?.message;
			if (finalMessage && typeof finalMessage.content === "string") {
				finalMessage.content = this._cleanResponse(finalMessage.content);
			}

			if (turn > 0 && (!finalMessage || !finalMessage.content || !finalMessage.content.trim())) {
				this.logger.warn(
					`[LLMService][${providerName}] Resposta vazia após ${turn} turno(s) de ferramentas (finish_reason=${currentResponse.data?.choices?.[0]?.finish_reason || "unknown"}). Tentando retry final com tool_choice="none"...`
				);
				const retryMessages = [
					...messages,
					{
						role: "user",
						content:
							"Responda diretamente ao usuário agora com base nas informações já obtidas, sem chamar ferramentas."
					}
				];
				const activeTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				const retryPayload = {
					model,
					messages: retryMessages,
					max_tokens: options.maxTokens ?? 5000,
					temperature: options.temperature ?? 0.6,
					stream: false
				};
				if (Array.isArray(activeTools) && activeTools.length > 0) {
					retryPayload.tools = activeTools;
					retryPayload.tool_choice = "none";
				}
				currentResponse = await this._postWithContextRetry(
					endpoint,
					retryPayload,
					{
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
						"HTTP-Referer": "https://ravena.local",
						"X-Title": "RavenaBot"
					},
					timeout,
					providerName
				);
				await this._trackUsage(providerName, currentResponse.data, model, options);
				finalMessage = currentResponse.data?.choices?.[0]?.message;
				if (finalMessage && typeof finalMessage.content === "string") {
					finalMessage.content = this._cleanResponse(finalMessage.content);
				}
			}

			return currentResponse.data;
		} catch (error) {
			this.logger.error(`Erro ao chamar API OpenRouter (${providerName}):`, error.message);
			if (error.response) {
				this.logger.error(
					`[LLMService][${providerName}] Detalhes do erro HTTP ${error.response.status}:`,
					typeof error.response.data === "object"
						? JSON.stringify(error.response.data)
						: error.response.data
				);
			}
			throw error;
		}
	}

	summarizeString(text) {
		if (typeof text !== "string") return "";

		if (text.length <= 200) {
			return text;
		}

		const firstPart = text.slice(0, 100);
		const lastPart = text.slice(-100);

		return `${firstPart}[...]${lastPart}`;
	}

	/**
	 * Limpa a resposta da LLM removendo tags de pensamento e outros artefatos.
	 * @param {string} response - A resposta bruta da LLM.
	 * @returns {string} - A resposta limpa.
	 * @private
	 */
	_cleanResponse(response) {
		if (typeof response !== "string") return response;

		let cleaned = response
			.replace(/<think>[\s\S]*?<\/think>/gi, "")
			.replace(/<think>[\s\S]*/gi, "")
			.replace(/<\|think\|>[\s\S]*?<channel\|>/gi, "")
			.replace(/<\|thought\|>[\s\S]*?<\|thought_end\|>/gi, "")
			.replace(
				/<\|channel\|?>thought[\s\S]*?(?:<channel\|?>|<\|channel\|?>(?:response|call)?)/gi,
				""
			)
			.replace(/<\/start_of_turn>/g, "")
			.replace(/<\/end_of_turn>/g, "")
			.replace(/<\/blockquote>/g, "")
			.replace(/<\|channel\|?>thought/gi, "")
			.replace(/<\|channel\|?>/gi, "")
			.replace(/<channel\|?>/gi, "")
			.replace(/<\|turn\|?>/gi, "")
			.replace(/<turn\|?>/gi, "")
			.replace(/<\|think\|?>/gi, "")
			// Delimitadores e tags residuais MiniMax/tool_call
			.replace(/\]<\]minimax\[>[\][]?/gi, "")
			.replace(/<\|minimax:[^>]*\|>/gi, "")
			.replace(/\[minimax\]/gi, "")
			.replace(/<(?:minimax:)?tool_call>[\s\S]*?<\/(?:minimax:)?tool_call>/gi, "")
			.replace(
				/<invoke\s+name=["'][^"']+["']>[\s\S]*?(?:<\/invoke>|(?=<\/?invoke|<\/(?:minimax:)?tool_call>|$))/gi,
				""
			)
			.replace(/<\/?(?:minimax:)?tool_call>/gi, "")
			.replace(/<\/?invoke[^>]*>/gi, "")
			.trim();

		// Remove blocos de código Markdown (por exemplo, ```json ... ``` ou ``` ... ```) se existirem
		if (cleaned.startsWith("```")) {
			cleaned = cleaned.replace(/^```(?:json)?\n?|```$/g, "").trim();
		}

		return cleaned.replace(/^"|"$/g, "");
	}

	/**
	 * Limita o conteúdo de texto do LLM para evitar loops de repetição ou respostas gigantescas.
	 * Respeita o limite máximo de caracteres (padrão 3000), de linhas (padrão 200) e repetições consecutivas (máx 15).
	 *
	 * @param {string} text - Texto a ser validado e possivelmente truncado.
	 * @param {number} [maxChars=3000] - Limite máximo de caracteres.
	 * @param {number} [maxLines=200] - Limite máximo de linhas.
	 * @param {number} [maxCharRepeats=15] - Limite máximo de repetições consecutivas do mesmo caractere.
	 * @returns {string} - Texto original ou truncado com indicador.
	 */
	truncateText(text, maxChars = 3000, maxLines = 200, maxCharRepeats = 15) {
		if (typeof text !== "string" || !text) {
			return text;
		}

		let result = text;
		let modified = false;

		// Limita repetições consecutivas do mesmo caractere para no máximo 15 (ex: "KKK...KKK" -> 15 K's)
		if (maxCharRepeats > 0) {
			const repeatRegex =
				maxCharRepeats === 15 ? /(.)\1{15,}/gu : new RegExp(`(.)\\1{${maxCharRepeats},}`, "gu");
			if (repeatRegex.test(result)) {
				result = result.replace(repeatRegex, (match, char) => char.repeat(maxCharRepeats));
				modified = true;
			}
		}

		const lines = result.split(/\r?\n/);
		const exceedsLines = maxLines > 0 && lines.length > maxLines;
		const exceedsChars = maxChars > 0 && result.length > maxChars;

		if (exceedsLines || exceedsChars) {
			modified = true;
			const suffix = "\n... [truncado]";

			if (exceedsLines) {
				const targetLines = Math.max(1, maxLines - 1);
				result = lines.slice(0, targetLines).join("\n") + suffix;
			}

			if (maxChars > 0 && result.length > maxChars) {
				const targetChars = Math.max(0, maxChars - suffix.length);
				let sliced = result.slice(0, targetChars);
				if (typeof sliced.isWellFormed === "function" && !sliced.isWellFormed()) {
					sliced = sliced.replace(
						/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
						""
					);
				}
				result = sliced + suffix;
			}
		}

		if (modified) {
			this.logger.warn(
				`[LLMService] Mensagem de texto ajustada por filtros de tamanho/repetição (${maxChars} chars / ${maxLines} linhas / máx ${maxCharRepeats} repetições).`
			);
		}

		return this._sanitizeUtf8(result);
	}

	/**
	 * Sends a completion request to the Ollama API.
	 * This method handles text, system context, and image inputs.
	 * @param {Object} options - Request options.
	 * @param {string} options.prompt - The text prompt.
	 * @param {string} [options.model] - The model to use (e.g., 'gemma3:12b').
	 * @param {number} [options.maxTokens=8096] - Maximum number of tokens to generate. Ollama uses 'num_predict'.
	 * @param {number} [options.temperature=0.7] - Sampling temperature.
	 * @param {string} [options.image] - Image for vision input (can be a file path or a base64 string).
	 * @param {string} [options.systemContext] - The system context/instruction.
	 * @param {number} [options.timeout] - Request timeout in milliseconds.
	 * @returns {Promise<Object>} - The response from the Ollama API.
	 */
	async ollamaCompletion(options) {
		const providerName = options?.providerName || "Ollama";
		try {
			const endpoint = (options.customEndpoint ?? "http://localhost:11434") + "/api/chat";

			let messages = [];
			const hasImages = !!(options.images || options.image);

			let ollamaFormat = null;
			if (options.response_format) {
				if (
					options.response_format.type === "json_schema" &&
					options.response_format.json_schema?.schema
				) {
					ollamaFormat = options.response_format.json_schema.schema;
				} else {
					ollamaFormat = options.response_format;
				}
			}

			const allowToolCalling = options.toolCalling === true && !ollamaFormat && !hasImages;

			let systemContext =
				options.systemContext ??
				"Você é ravena, um bot de whatsapp criado por moothz. Não se apresente, a menos que solicitado pelo usuário.";

			if (
				allowToolCalling &&
				!systemContext.includes("POLÍTICA OBRIGATÓRIA DE USO DE FERRAMENTAS")
			) {
				systemContext = `${systemContext}\n\n${TOOL_CALLING_POLICY}`;
			}

			messages.push({ role: "system", content: systemContext });

			const userMessage = {
				role: "user",
				content: options.prompt
			};

			if (hasImages) {
				let imagesToProcess = options.images ? options.images : [options.image];
				const processedImages = [];

				if (options.ignoreVideo) {
					imagesToProcess = [imagesToProcess[0]];
				} else {
					const maxImages = options.maxImages !== undefined ? Number(options.maxImages) : 4;
					imagesToProcess = this._sampleImages(imagesToProcess, maxImages);
				}

				for (const img of imagesToProcess) {
					let base64Image;
					if (img.startsWith("data:image")) {
						base64Image = img.split(",")[1];
					} else if (fs.existsSync(img)) {
						base64Image = fs.readFileSync(img, "base64");
					} else {
						base64Image = img;
					}

					if (base64Image) {
						processedImages.push(base64Image);
					}
				}

				if (processedImages.length > 0) {
					userMessage.images = processedImages;
				}
			}

			messages.push(userMessage);

			messages = this._sanitizeUtf8(messages);

			const initialTemperature =
				options.toolTemperature ??
				(options.temperature !== undefined
					? allowToolCalling
						? Math.min(options.temperature, 0.2)
						: options.temperature
					: allowToolCalling
						? 0.1
						: 0.7);

			const payload = {
				model: options.model ?? "gemma3:12b",
				messages,
				format: ollamaFormat,
				stream: false,
				options: {
					temperature: initialTemperature,
					num_predict: options.maxTokens ?? 8096,
					top_k: options.top_k,
					top_p: options.top_p
				}
			};

			if (allowToolCalling) {
				const availableTools = Array.isArray(options.tools) ? options.tools : this.getTools();
				if (Array.isArray(availableTools) && availableTools.length > 0) {
					payload.tools = availableTools;
				}
			}

			if (payload.tools && (!Array.isArray(payload.tools) || payload.tools.length === 0)) {
				delete payload.tools;
			}

			const toTime = options.timeout ?? this.apiTimeout ?? 60000;
			const ollamaHeaders = {
				"Content-Type": "application/json",
				...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {})
			};

			let currentResponse = await axios.post(endpoint, payload, {
				headers: ollamaHeaders,
				timeout: toTime
			});

			await this._trackUsage(providerName, currentResponse.data, payload.model, options);

			let turn = 0;
			const maxTurns = 4;

			while (allowToolCalling && turn < maxTurns) {
				const currentMsg = currentResponse.data?.message;
				if (!currentMsg) break;

				let toolCalls = null;
				if (Array.isArray(currentMsg.tool_calls) && currentMsg.tool_calls.length > 0) {
					toolCalls = currentMsg.tool_calls;
				} else if (typeof currentMsg.content === "string") {
					toolCalls = this._extractXmlToolCalls(currentMsg.content);
				}

				if (!toolCalls || toolCalls.length === 0) {
					break;
				}

				turn++;
				this.logger.info(
					`[LLMService][Ollama] LLM solicitou ${toolCalls.length} tool call(s) (Turno ${turn}/${maxTurns})`
				);

				messages.push({
					role: "assistant",
					content: this._sanitizeUtf8(currentMsg.content || null),
					tool_calls: toolCalls
				});

				for (const toolCall of toolCalls) {
					const fnName = toolCall.function?.name;
					const parsedArgs =
						typeof toolCall.function?.arguments === "string"
							? JSON.parse(toolCall.function.arguments)
							: toolCall.function?.arguments || {};

					const toolOutput = await this.executeToolCall(fnName, parsedArgs, options);

					messages.push({
						role: "tool",
						content: this._sanitizeUtf8(toolOutput)
					});
				}

				this.logger.info(
					`[LLMService][Ollama] Enviando chamada subsequente ${turn + 1} ao Ollama com os resultados das tools...`
				);

				const nextTemperature = options.temperature !== undefined ? options.temperature : 0.6;
				const nextOptions = { ...payload.options, temperature: nextTemperature };

				const nextPayload = {
					model: payload.model,
					messages,
					format: ollamaFormat,
					stream: false,
					options: nextOptions
				};

				// No último turno permitido não envia tools: força a resposta final em texto
				// (com tools o modelo pode devolver só outra tool_call e o usuário fica sem resposta)
				const isFinalTurn = turn >= maxTurns;
				const nextTools = isFinalTurn
					? null
					: Array.isArray(options.tools)
						? options.tools
						: this.getTools();
				if (Array.isArray(nextTools) && nextTools.length > 0) {
					nextPayload.tools = nextTools;
				} else if (isFinalTurn) {
					messages.push({
						role: "user",
						content:
							"Com base nos resultados das ferramentas acima, responda diretamente ao usuário agora, sem chamar novas ferramentas."
					});
					this.logger.info(
						`[LLMService][${providerName}] Limite de ${maxTurns} turnos de ferramentas atingido: chamada final sem tools.`
					);
				}

				currentResponse = await axios.post(endpoint, nextPayload, {
					headers: ollamaHeaders,
					timeout: toTime
				});

				await this._trackUsage(providerName, currentResponse.data, payload.model, options);
			}

			const finalMsg = currentResponse.data?.message;
			if (finalMsg && typeof finalMsg.content === "string") {
				finalMsg.content = this._cleanResponse(finalMsg.content);
			}

			return currentResponse.data;
		} catch (error) {
			this.logger.error(`[LLMService] Error calling Ollama API (${providerName}):`, error.message);
			if (error.response) {
				this.logger.error(
					`[LLMService][${providerName}] Detalhes do erro HTTP ${error.response.status}:`,
					typeof error.response.data === "object"
						? JSON.stringify(error.response.data)
						: error.response.data
				);
			} else if (error.request) {
				this.logger.error(`[LLMService][${providerName}] Ollama API No Response Received.`);
			}
			throw error;
		}
	}

	/**
	 * Reescreve um texto removendo vícios de IA e aplicando o estilo humanizer (Two-Pass).
	 * @param {string} text - Texto a ser reescrito
	 * @param {Object} [options={}] - Opções adicionais
	 * @returns {Promise<string>}
	 */
	async humanizeText(text, options = {}) {
		return HumanizerHelper.humanizeText(this, text, options);
	}

	/**
	 * Obtém completion de texto de qualquer LLM configurado
	 * @param {Object} options - Opções de solicitação
	 * @param {string} options.prompt - O texto do prompt
	 * @param {string} [options.provider] - O provedor a usar ('ollama', 'openai', 'openrouter')
	 * @param {string} [options.model] - O modelo a usar (específico do provedor)
	 * @param {number} [options.maxTokens=5000] - Número máximo de tokens a gerar
	 * @param {number} [options.temperature=0.7] - Temperatura de amostragem
	 * @param {number} [options.priority=0] - Prioridade da requisição (0-5)
	 * @param {boolean} [options.humanize=true] - Se deve aplicar diretrizes e sanitização do estilo humanizer
	 * @returns {Promise<string>} - O texto gerado
	 */
	async getCompletion(options) {
		const EventHandler = require("../EventHandler");
		EventHandler.getInstance().emit("activity", { type: "llm" });
		options._startTime = options._startTime || Date.now();
		if (typeof options.prompt === "string") {
			options.prompt = this._sanitizeUtf8(options.prompt);
		}
		if (typeof options.systemContext === "string") {
			options.systemContext = this._sanitizeUtf8(options.systemContext);
		}
		if (Array.isArray(options.messages)) {
			options.messages = this._sanitizeUtf8(options.messages);
		}

		const allowHumanize = options.humanize !== false && !options.response_format;
		if (allowHumanize) {
			const baseCtx =
				typeof options.systemContext === "string" && options.systemContext.trim().length > 0
					? options.systemContext
					: "Você é ravena, um bot de whatsapp criado por moothz. Não se apresente, a menos que solicitado pelo usuário.";
			if (!baseCtx.includes("DIRETRIZES DE ESTILO DE ESCRITA HUMANA")) {
				options.systemContext = `${baseCtx}\n\n${HumanizerHelper.HUMANIZER_DIRECTIVE}`;
			}
		}

		const priority = options.priority ?? 0;
		const maxQueueRetries = 2; // Até 2 re-enfileiramentos na fila (3 tentativas totais)
		const requestMeta = { providerFailures: 0, attempts: 0, finalProvider: null };
		options._requestMeta = requestMeta;
		const FINAL_ERROR_MSG =
			"Erro: Não foi possível gerar uma resposta. Por favor, tente novamente mais tarde.";

		const task = async () => {
			try {
				let result;
				if (options.provider) {
					requestMeta.attempts++;
					const response = await this.getCompletionFromSpecificProvider(options);
					result = this._cleanResponse(response);
					if (result === FINAL_ERROR_MSG) {
						requestMeta.providerFailures++;
					} else {
						requestMeta.finalProvider = options.provider;
					}
				}
				// Caso contrário, tente múltiplos provedores em sequência
				else {
					const response = await this.getCompletionFromProviders(options, priority);
					result = this._cleanResponse(response);
				}

				if (allowHumanize && typeof result === "string") {
					result = HumanizerHelper.sanitizeHumanizerResidue(result);
				}

				if (options.maxChars !== undefined || options.truncate === true) {
					result = this.truncateText(
						result,
						options.maxChars ?? 3000,
						options.maxLines ?? 200,
						options.maxCharRepeats ?? 15
					);
				}

				return result;
			} catch (error) {
				this.logger.error("Erro ao obter completion:", error.message);
				throw error;
			}
		};

		// Se a chamada for sub-requisição ou explicitamente configurada para ignorar a fila, executa diretamente
		if (options.bypassQueue || options.isSubRequest) {
			try {
				const result = await task();
				const outcome =
					result === FINAL_ERROR_MSG
						? "failed"
						: requestMeta.providerFailures > 0
							? "recovered"
							: "success";
				await this._recordRequestOutcome(options, outcome, requestMeta);
				return result;
			} catch (err) {
				await this._recordRequestOutcome(options, "failed", requestMeta);
				throw err;
			}
		}

		const scheduleRequest = async (attempt = 0) => {
			try {
				const result = await this.queue.add(task, { priority });
				const outcome =
					result === FINAL_ERROR_MSG
						? "failed"
						: requestMeta.providerFailures > 0
							? "recovered"
							: "success";
				await this._recordRequestOutcome(options, outcome, requestMeta);
				return result;
			} catch (err) {
				if (
					err.noRetry ||
					err.message?.includes("Queue cleared") ||
					err.message?.includes("QUEUE_CLEARED")
				) {
					this.logger.warn(`[LLMService] Requisição cancelada sem retry: ${err.message}`);
					return "Solicitação cancelada ou fila reiniciada.";
				}

				if (attempt < maxQueueRetries) {
					this.logger.warn(
						`[LLMService] Request failed across providers, re-queueing at the end of priority ${priority} queue. (Queue Attempt ${attempt + 1}/${maxQueueRetries})`
					);
					// Pequeno delay antes de re-enfileirar para evitar loop acelerado em fila vazia
					await new Promise((r) => setTimeout(r, 1500));
					return scheduleRequest(attempt + 1);
				}

				this.logger.error(
					`[LLMService] Requisição falhou definitivamente após ${attempt + 1} tentativas na fila (P${priority}).`
				);
				await this._recordRequestOutcome(options, "failed", requestMeta);
				return FINAL_ERROR_MSG;
			}
		};

		return scheduleRequest(0);
	}

	/**
	 * Obtém completion de um provedor específico
	 * @param {Object} options - Opções de solicitação
	 * @returns {Promise<string>} - O texto gerado
	 * @private
	 */
	async getCompletionFromSpecificProvider(options) {
		let response;

		switch (options.provider) {
			case "ollama":
				response = await this.ollamaCompletion(options);
				if (response && response.message && response.message.content) {
					return response.message.content;
				}
				if (
					!response ||
					!response.choices ||
					!response.choices[0] ||
					!response.choices[0].message
				) {
					this.logger.error("Resposta inválida da API ollama:", response);
					this._trackUsage("Ollama", {}, options.model || "Unknown", options, false);
					return "Erro: Não foi possível gerar uma resposta. Por favor, tente novamente mais tarde.";
				}
				return response.choices[0].message.content;

			case "openrouter":
				response = await this.openrouterCompletion(options);
				if (
					!response ||
					!response.choices ||
					!response.choices[0] ||
					!response.choices[0].message
				) {
					this.logger.error("Resposta inválida da API OpenRouter:", response);
					this._trackUsage("OpenRouter", {}, options.model || "Unknown", options, false);
					return "Erro: Não foi possível gerar uma resposta. Por favor, tente novamente mais tarde.";
				}
				return response.choices[0].message.content;

			case "openai":
			default:
				response = await this.openaiCompletion(options);
				if (
					!response ||
					!response.choices ||
					!response.choices[0] ||
					!response.choices[0].message
				) {
					this.logger.error("Resposta inválida da API OpenAI:", response);
					this._trackUsage("OpenAI", {}, options.model || "Unknown", options, false);
					return "Erro: Não foi possível gerar uma resposta. Por favor, tente novamente mais tarde.";
				}
				return response.choices[0].message.content;
		}
	}

	/**
	 * Tenta múltiplos provedores em sequência até que um funcione
	 * @param {Object} options - Opções de solicitação
	 * @param {number} priority - Prioridade da requisição
	 * @returns {Promise<string>} - O texto gerado pelo primeiro provedor disponível
	 */
	/**
	 * Rebaixa um provedor movendo-o para o final da fila de provedores.
	 * @param {string} providerName - Nome do provedor a ser rebaixado
	 */
	demoteProvider(providerName) {
		const index = this.providerQueue.findIndex((p) => p.name === providerName);
		if (index !== -1) {
			const [removed] = this.providerQueue.splice(index, 1);
			this.providerQueue.push(removed);
			this.lastQueueChangeTimestamp = Date.now();
			this.logger.warn(`[LLMService] Rebaixando provedor ${providerName} para o final da fila.`);
		}
	}

	/**
	 * Tenta múltiplos provedores em sequência até que um funcione
	 * @param {Object} options - Opções de solicitação
	 * @param {number} priority - Prioridade da requisição
	 * @returns {Promise<string>} - O texto gerado pelo primeiro provedor disponível
	 */
	async getCompletionFromProviders(options, priority = 0) {
		const now = Date.now();
		if (
			this.lastQueueChangeTimestamp > 0 &&
			now - this.lastQueueChangeTimestamp > this.resetQueueTimeout
		) {
			this.logger.info(
				`[LLMService] Resetando a fila de provedores para a ordem padrão após ${this.resetQueueTimeout / 1000} segundos.`
			);
			this.providerQueue = [...this.providerDefinitions];
			this.lastQueueChangeTimestamp = 0;
		}

		const totalProviders = this.providerQueue.length;
		if (totalProviders === 0) {
			this.logger.error("Nenhum provedor definido.");
			throw new Error("Erro: Nenhum provedor de IA configurado.");
		}

		// Snapshot dos provedores no momento da requisição
		const candidateProviders = [...this.providerQueue];

		// Tenta os provedores disponíveis em sequência (fallback entre provedores)
		let maxAttempts = candidateProviders.length;

		for (let i = 0; i < maxAttempts && i < candidateProviders.length; i++) {
			const provider = candidateProviders[i];

			// Check if provider is textOnly and request has images
			const hasImages = !!(options.image || (options.images && options.images.length > 0));
			if (provider.textOnly && hasImages) {
				this.logger.info(
					`[LLMService] Provedor ${provider.name} é textOnly, pulando para o próximo (requisição contém imagens).`
				);
				// If single attempt, allow trying next candidate
				if (maxAttempts <= i + 1 && i < candidateProviders.length - 1) {
					maxAttempts = i + 2;
				}
				continue;
			}

			try {
				// this.logger.debug(`[LLMService] Tentando provedor: ${provider.name}`);
				if (options._requestMeta) options._requestMeta.attempts++;
				const result = await provider.method(options);

				if (!result || typeof result !== "string" || result.trim() === "") {
					throw new Error("Resposta vazia ou inválida do provedor");
				}

				if (options._requestMeta) options._requestMeta.finalProvider = provider.name;
				return result;
			} catch (error) {
				if (options._requestMeta) options._requestMeta.providerFailures++;
				if (error.isFormatError) {
					this.logger.warn(
						`[LLMService] Provedor ${provider.name} retornou formato inválido (${error.message}). Repassando para o próximo modelo sem rebaixá-lo na fila global.`
					);
					try {
						const telemetry = require("../telemetry");
						telemetry.addEvent("llm.format_error", { "ravena.llm.provider": provider.name });
					} catch {}
					if (error.usageStatId) {
						this.database
							.dbRun(this.DB_NAME, "UPDATE usage_stats SET is_success = 0 WHERE id = ?", [
								error.usageStatId
							])
							.catch(() => {});
					} else if (!error.usageTracked) {
						this._trackUsage(provider.name, {}, "Unknown", options, false);
					}
					// Dá oportunidade ao próximo modelo de atender a requisição atual
					if (maxAttempts <= i + 1 && i < candidateProviders.length - 1) {
						maxAttempts = i + 2;
					}
				} else {
					this.logger.error(`Erro ao usar provedor ${provider.name}:`, error.message);

					// Rebaixa o provedor que falhou por indisponibilidade/erro de execução, movendo-o para o final da fila global.
					this.demoteProvider(provider.name);
					this._trackUsage(provider.name, {}, "Unknown", options, false);
				}
			}
		}

		// Se o loop terminar, todos os provedores foram tentados e falharam.
		this.logger.error("Todos os provedores falharam");
		throw new Error(
			"Erro: Não foi possível gerar uma resposta de nenhum provedor disponível. Por favor, tente novamente mais tarde."
		);
	}

	/**
	 * Retorna o status detalhado do serviço LLM, incluindo o modelo ativo e o tempo para reset da fila.
	 * @returns {Object} - Objeto com o status, modelo ativo e segundos para reset.
	 */
	getDetailedStatus() {
		const totalProviders = this.providerQueue.length;
		if (totalProviders === 0) {
			return { status: "down", model: "Nenhum", isPrimary: false, resetSeconds: 0 };
		}

		const activeProvider = this.providerQueue[0];
		const primaryProvider = this.providerDefinitions[0];
		const isPrimary = activeProvider.name === primaryProvider.name;

		let resetSeconds = 0;
		if (!isPrimary && this.lastQueueChangeTimestamp > 0) {
			const elapsed = Date.now() - this.lastQueueChangeTimestamp;
			resetSeconds = Math.max(0, Math.floor((this.resetQueueTimeout - elapsed) / 1000));
		}

		return {
			status: isPrimary ? "up" : "backup",
			model: activeProvider.name,
			isPrimary,
			resetSeconds
		};
	}
}

// ─────────────────────────────────────────────────────────────
// OpenTelemetry (no-op se desligado). Envolve os métodos sem mexer no corpo da classe:
//  - getCompletion → span "llm.request" (fila, tentativas); a tarefa enfileirada mantém o contexto
//  - *Completion   → span GenAI CLIENT "chat {modelo}" (provider, modelo, tokens, rodadas de tool)
//  - executeToolCall → span "execute_tool {ferramenta}"
// Prompt, mensagens e respostas NUNCA entram em atributos (conteúdo GenAI é opt-in e fica desligado).
// ─────────────────────────────────────────────────────────────
{
	const telemetry = require("../telemetry");
	const proto = LLMService.prototype;

	const origGetCompletion = proto.getCompletion;
	proto.getCompletion = function (options = {}) {
		if (!telemetry.isEnabled()) return origGetCompletion.call(this, options);
		return telemetry.withSpan(
			"llm.request",
			{
				attributes: {
					"ravena.llm.priority": options.priority ?? 0,
					"ravena.llm.queued": !(options.bypassQueue || options.isSubRequest),
					"ravena.llm.provider_pinned": options.provider || undefined,
					"ravena.llm.has_image": Boolean(options.image || options.images?.length),
					"ravena.llm.tool_calling": options.toolCalling === true,
					"ravena.llm.humanize": options.humanize !== false && !options.response_format
				}
			},
			() => {
				// A fila executa a tarefa no contexto de quem a drenou; amarra o contexto deste pedido.
				if (this.queue && !this.queue.__otelPatched) {
					const queue = this.queue;
					const origAdd = queue.add.bind(queue);
					queue.add = (task, opts) => {
						const enqueuedAt = Date.now();
						const bound = telemetry.context.bind(telemetry.context.active(), async (...a) => {
							telemetry.addEvent("llm.dequeued", {
								"ravena.llm.queue_wait_ms": Date.now() - enqueuedAt
							});
							telemetry.setAttrs({ "ravena.llm.queue_wait_ms": Date.now() - enqueuedAt });
							return task(...a);
						});
						return origAdd(bound, opts);
					};
					queue.__otelPatched = true;
				}
				return origGetCompletion.call(this, options);
			}
		);
	};

	const PROVIDER_KIND = {
		openaiCompletion: "openai",
		openrouterCompletion: "openrouter",
		ollamaCompletion: "ollama"
	};
	for (const [method, kind] of Object.entries(PROVIDER_KIND)) {
		const orig = proto[method];
		if (typeof orig !== "function") continue;
		proto[method] = function (options = {}) {
			if (!telemetry.isEnabled()) return orig.call(this, options);
			const model = options.model || "unknown";
			return telemetry.withSpan(
				`chat ${model}`,
				{
					kind: telemetry.SpanKind.CLIENT,
					attributes: {
						"gen_ai.operation.name": "chat",
						"gen_ai.provider.name": kind,
						"gen_ai.request.model": model,
						"ravena.llm.provider": options.providerName || kind
					}
				},
				() => orig.call(this, options)
			);
		};
	}

	const origTrack = proto._trackUsage;
	proto._trackUsage = function (provider, response, model, options, isSuccess = true) {
		const span = telemetry.activeSpan();
		if (
			telemetry.isEnabled() &&
			span &&
			span.isRecording() &&
			span.attributes?.["gen_ai.operation.name"]
		) {
			try {
				const u = response?.usage || {};
				const inTok = u.prompt_tokens ?? response?.prompt_eval_count ?? 0;
				const outTok = u.completion_tokens ?? response?.eval_count ?? 0;
				const prev = span.attributes;
				span.setAttributes({
					"gen_ai.usage.input_tokens":
						(prev["gen_ai.usage.input_tokens"] || 0) + (Number(inTok) || 0),
					"gen_ai.usage.output_tokens":
						(prev["gen_ai.usage.output_tokens"] || 0) + (Number(outTok) || 0),
					"ravena.llm.rounds": (prev["ravena.llm.rounds"] || 0) + 1
				});
				if (response?.model) span.setAttribute("gen_ai.response.model", String(response.model));
				if (model && model !== prev["gen_ai.request.model"]) {
					span.setAttribute("gen_ai.request.model", String(model));
					span.updateName(`chat ${model}`);
				}
				if (!isSuccess) span.setAttribute("app.outcome", "error");
			} catch {}
		}
		return origTrack.call(this, provider, response, model, options, isSuccess);
	};

	const origTool = proto.executeToolCall;
	proto.executeToolCall = function (fnName, args = {}, options = {}) {
		if (!telemetry.isEnabled()) return origTool.call(this, fnName, args, options);
		const name = String(fnName || "unknown").slice(0, 64);
		return telemetry.withSpan(
			`execute_tool ${name}`,
			{ attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name } },
			() => origTool.call(this, fnName, args, options)
		);
	};
}

module.exports = LLMService;
