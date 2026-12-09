const Logger = require("../utils/Logger");
const Command = require("../models/Command");
const Database = require("../utils/Database");
const ReturnMessage = require("../models/ReturnMessage");
const telemetry = require("../telemetry");
const { getFromFipeApi } = require("./PlacasCommands");

const logger = new Logger("fipe-commands");
const database = Database.getInstance();

// Reusa o banco "fipe" (criado pelo PlacasCommands) e acrescenta a tabela de
// histórico mensal acumulado, para comparações ano a ano ao longo do tempo.
database.getSQLiteDb(
	"fipe",
	`
  CREATE TABLE IF NOT EXISTS fipe_monthly (
    code_fipe TEXT NOT NULL,
    year_code TEXT NOT NULL,
    ref TEXT NOT NULL,
    month_key TEXT NOT NULL,
    price TEXT,
    price_num REAL,
    saved_at INTEGER,
    PRIMARY KEY (code_fipe, year_code, ref)
  );
`
);

const MESES_PT = [
	"janeiro",
	"fevereiro",
	"março",
	"abril",
	"maio",
	"junho",
	"julho",
	"agosto",
	"setembro",
	"outubro",
	"novembro",
	"dezembro"
];

const FUEL_KEYWORDS = [
	{ key: "flex", words: ["flex", "fflex", "flex"] },
	{ key: "gasolina", words: ["gasolina", "gas"] },
	{ key: "alcool", words: ["alcool", "etanol", "alcool", "etanolica"] },
	{ key: "diesel", words: ["diesel"] },
	{ key: "eletrico", words: ["eletrico", "eletrico", "eletrico"] }
];

const MAX_RESULTADOS = 6;
const MAX_MODELOS_POR_MARCA = 10;
const MAX_CANDIDATOS_PRECO = 12;
const CONCURRENCY = 10;

/**
 * Normaliza texto para comparação: minúsculas, sem acentos e sem pontuação
 * @param {string} texto
 * @returns {string}
 */
function normalizar(texto) {
	return String(texto ?? "")
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^\p{L}\p{N}.\s/]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Converte "R$ 15.804,00" em número (15804)
 * @param {string} preco
 * @returns {number|null}
 */
function parsePreco(preco) {
	if (preco == null) return null;
	const limpo = String(preco).replace(/[^\d,.-]/g, "");
	if (!limpo) return null;
	const num = Number.parseFloat(limpo.replace(/\./g, "").replace(",", "."));
	return Number.isFinite(num) ? num : null;
}

/**
 * Formata um número como moeda brasileiro
 * @param {number} num
 * @returns {string}
 */
function formatarPreco(num) {
	if (!Number.isFinite(num)) return "R$ ?";
	return `R$ ${num
		.toFixed(2)
		.replace(".", ",")
		.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/**
 * Converte "dezembro de 2026" em { monthKey: "2026-12", short: "dez/26" }
 * @param {string} ref
 * @returns {{monthKey: string|null, short: string}}
 */
function parseReferencia(ref) {
	const str = String(ref ?? "").trim();
	const m = str.match(/^(.*?)\s+de\s+(\d{4})$/i);
	if (!m) return { monthKey: null, short: str };
	const mesIdx = MESES_PT.findIndex((mes) => str.toLowerCase().startsWith(mes));
	const ano = Number.parseInt(m[2], 10);
	if (mesIdx < 0 || !Number.isFinite(ano)) return { monthKey: null, short: str };
	const mm = String(mesIdx + 1).padStart(2, "0");
	return {
		monthKey: `${ano}-${mm}`,
		short: `${MESES_PT[mesIdx].slice(0, 3)}/${String(ano).slice(2)}`
	};
}

/**
 * Calcula a variação percentual entre dois preços
 * @param {number} atual
 * @param {number} anterior
 * @returns {string|null} ex: "+0,9%" / "-3,4%"
 */
function formatarVariacao(atual, anterior) {
	if (!Number.isFinite(atual) || !Number.isFinite(anterior) || anterior === 0) return null;
	const pct = ((atual - anterior) / anterior) * 100;
	const sinal = pct >= 0 ? "+" : "";
	return `${sinal}${pct.toFixed(1).replace(".", ",")}%`;
}

/**
 * Executa promises com concorrência limitada
 * @param {Array<Function>} tasks - Funções que retornam Promise
 * @param {number} [concurrency]
 * @returns {Promise<Array>}
 */
async function mapLimit(tasks, concurrency = CONCURRENCY) {
	const results = new Array(tasks.length);
	let index = 0;
	async function worker() {
		while (index < tasks.length) {
			const i = index++;
			results[i] = await tasks[i]();
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
	return results;
}

/**
 * Faz o parse da consulta do usuário em termos, ano e combustível
 * Ex: "palio elx 2005 fire 1.0" -> termos [palio, elx, fire, 1.0], ano 2005
 * @param {string} query
 * @returns {{termos: string[], ano: number|null, combustivel: string|null}}
 */
function parseFipeQuery(query) {
	const tokens = String(query ?? "")
		.split(/\s+/)
		.map((t) => t.trim())
		.filter(Boolean);

	let ano = null;
	let combustivel = null;
	const termos = [];

	for (const token of tokens) {
		const norm = normalizar(token);

		const anoMatch = norm.match(/^(19|20)(\d{2})$/);
		if (anoMatch && ano === null) {
			ano = Number.parseInt(norm, 10);
			continue;
		}

		if (combustivel === null) {
			const fuel = FUEL_KEYWORDS.find((f) => f.words.some((w) => norm === w || norm.includes(w)));
			if (fuel && norm.length >= 4) {
				combustivel = fuel.key;
				continue;
			}
		}

		termos.push(norm);
	}

	return { termos, ano, combustivel };
}

/**
 * Força de casamento de um termo com um nome de veículo:
 * 2 = casa forte (substring ou token), 1 = casa fraca (termo só começa com o token), 0 = não casa
 * @param {string} termo - Termo normalizado
 * @param {string} nome - Nome normalizado
 * @returns {number}
 */
function forcaTermo(termo, nome) {
	if (!termo || !nome) return 0;
	const termoSem = termo.replace(/[\s.]/g, "");
	if (nome.includes(termo)) return 2;
	if (termoSem.length >= 2 && nome.replace(/\s+/g, "").includes(termoSem)) return 2;
	const tokensNome = nome.split(/[\s/.]+/).filter(Boolean);
	for (const t of tokensNome) {
		const tSem = t.replace(/[\s.]/g, "");
		if (t.startsWith(termo)) return 2;
		if (tSem && termoSem && (tSem === termoSem || tSem.startsWith(termoSem))) return 2;
	}
	if (termo.length >= 3 && tokensNome.some((t) => t.length >= 3 && termo.startsWith(t))) return 1;
	return 0;
}

function termoCasa(termo, nome) {
	return forcaTermo(termo, nome) > 0;
}

/**
 * Conta quantos termos casam com um nome e devolve a cobertura (0..1)
 * @param {string[]} termos
 * @param {string} nomeNormalizado
 * @returns {number}
 */
function coberturaTermos(termos, nomeNormalizado) {
	if (!termos.length) return 0.5;
	const soma = termos.reduce((acc, t) => acc + forcaTermo(t, nomeNormalizado), 0);
	return soma / (termos.length * 2);
}

/**
 * Acumula o histórico retornado pela API na tabela fipe_monthly
 * @param {string} codeFipe
 * @param {string} yearCode
 * @param {Array<{price: string, month: string}>} priceHistory
 */
async function acumularHistorico(codeFipe, yearCode, priceHistory) {
	if (!Array.isArray(priceHistory) || priceHistory.length === 0) return;
	const now = Date.now();
	for (const entry of priceHistory) {
		const { monthKey } = parseReferencia(entry.month);
		if (!monthKey) continue;
		try {
			await database.dbRun(
				"fipe",
				`INSERT OR REPLACE INTO fipe_monthly
				 (code_fipe, year_code, ref, month_key, price, price_num, saved_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[codeFipe, yearCode, entry.month, monthKey, entry.price, parsePreco(entry.price), now]
			);
		} catch (err) {
			logger.debug?.(`[fipe] Erro ao acumular histórico ${codeFipe}:`, err?.message);
		}
	}
}

/**
 * Mescla o histórico da API com o histórico acumulado no banco
 * @param {string} codeFipe
 * @param {string} yearCode
 * @param {Array} apiHistory - priceHistory da API (mais recente primeiro)
 * @returns {Promise<Array>} - [{monthKey, short, ref, price, priceNum}] ordenado desc
 */
async function obterHistoricoMensal(codeFipe, yearCode, apiHistory = []) {
	await acumularHistorico(codeFipe, yearCode, apiHistory);

	const porKey = new Map();
	const adicionar = (ref, price, priceNum) => {
		const { monthKey, short } = parseReferencia(ref);
		if (!monthKey || porKey.has(monthKey)) return;
		porKey.set(monthKey, { monthKey, short, ref, price, priceNum });
	};

	for (const entry of apiHistory) {
		adicionar(entry.month, entry.price, parsePreco(entry.price));
	}

	try {
		const rows = await database.dbAll(
			"fipe",
			"SELECT ref, price, price_num FROM fipe_monthly WHERE code_fipe = ? AND year_code = ?",
			[codeFipe, yearCode]
		);
		for (const row of rows ?? []) {
			adicionar(row.ref, row.price, row.price_num);
		}
	} catch (err) {
		logger.debug?.("[fipe] Erro ao ler histórico acumulado:", err?.message);
	}

	return [...porKey.values()].sort((a, b) => b.monthKey.localeCompare(a.monthKey));
}

/**
 * Compara o preço atual com o mês anterior e com o mesmo mês do ano passado
 * @param {Array} historico - Ordenado do mais recente para o mais antigo
 * @returns {{var1m: string|null, varAno: string|null, refAno: string|null}}
 */
function calcularComparacoes(historico) {
	const atual = historico[0];
	if (!atual) return { var1m: null, varAno: null, refAno: null };

	const anterior = historico[1];
	const var1m = anterior ? formatarVariacao(atual.priceNum, anterior.priceNum) : null;

	let varAno = null;
	let refAno = null;
	if (atual.monthKey) {
		const [anoStr, mm] = atual.monthKey.split("-");
		const keyAnoAnterior = `${Number.parseInt(anoStr, 10) - 1}-${mm}`;
		const mesmoMesAnoPassado = historico.find((h) => h.monthKey === keyAnoAnterior);
		if (mesmoMesAnoPassado) {
			varAno = formatarVariacao(atual.priceNum, mesmoMesAnoPassado.priceNum);
			refAno = mesmoMesAnoPassado.short;
		}
	}

	return { var1m, varAno, refAno };
}

/**
 * Busca na Tabela FIPE os veículos que casam com a consulta do usuário
 * @param {string} query - Ex: "palio elx 2005 fire 1.0" ou "VOLVO S60 T5 DYNAMIC 2011"
 * @param {Object} [opts]
 * @param {number} [opts.maxResultados]
 * @returns {Promise<{consulta: Object, resultados: Array}>}
 */
async function buscarCandidatosFipe(query, opts = {}) {
	const maxResultados = opts.maxResultados ?? MAX_RESULTADOS;
	const consulta = parseFipeQuery(query);

	if (!consulta.termos.length && consulta.ano === null) {
		return { consulta, resultados: [] };
	}

	return telemetry.withSpan(
		"fipe search",
		{
			attributes: {
				"ravena.fipe.has_year": consulta.ano !== null,
				"ravena.fipe.has_fuel": consulta.combustivel !== null
			}
		},
		async () => {
			const resultados = await buscarCandidatosFipeInterno(consulta, maxResultados);
			telemetry.setAttrs({ "ravena.fipe.results": resultados.length });
			return { consulta, resultados };
		}
	);
}

/**
 * Busca candidatos de preço FIPE para a consulta já parseada
 * @param {{termos: string[], ano: number|null, combustivel: string|null}} consulta
 * @param {number} maxResultados
 * @returns {Promise<Array>}
 */
async function buscarCandidatosFipeInterno(consulta, maxResultados) {
	const { termos, ano, combustivel } = consulta;

	const brands = await getFromFipeApi("/cars/brands");
	if (!Array.isArray(brands) || brands.length === 0) return [];

	// 1. Marca: tenta casar pelo nome; se nenhuma casar, varre todas as marcas
	//    (lista de modelos fica em cache permanente, então a varredura é barata).
	let marcasCasa = brands
		.map((b) => ({
			brand: b,
			score: termos.length ? coberturaTermos(termos, normalizar(b.name)) : 0.5
		}))
		.filter((m) => m.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, 6);

	if (marcasCasa.length === 0) {
		logger.info(
			`[fipe] Marca não encontrada para [${termos.join(" ")}], varrendo todas as marcas...`
		);
		const scans = await mapLimit(
			brands.map((b) => async () => {
				const models = await getFromFipeApi(`/cars/brands/${b.code}/models`);
				if (!Array.isArray(models)) return null;
				const score = coberturaTermos(termos, normalizar(b.name)) || 0;
				const modelosCasa = models
					.map((m) => ({ model: m, score: coberturaTermos(termos, normalizar(m.name)) }))
					.filter((m) => m.score > 0)
					.sort((a, b) => b.score - a.score);
				if (!modelosCasa.length) return null;
				return { brand: b, modelosCasa: modelosCasa.slice(0, MAX_MODELOS_POR_MARCA) };
			}),
			CONCURRENCY
		);
		marcasCasa = scans
			.filter(Boolean)
			.sort((a, b) => b.modelosCasa[0].score - a.modelosCasa[0].score);
	}

	if (marcasCasa.length === 0) return [];

	// 2. Modelos: para marcas casadas direto pelo nome, busca a lista de modelos
	const pares = [];
	for (const { brand } of marcasCasa) {
		let modelos;
		if (Array.isArray(brand.modelosCasa)) {
			modelos = brand.modelosCasa;
		} else {
			const models = await getFromFipeApi(`/cars/brands/${brand.code}/models`);
			if (!Array.isArray(models)) continue;
			modelos = models
				.map((m) => ({ model: m, score: coberturaTermos(termos, normalizar(m.name)) }))
				.filter((m) => m.score > 0)
				.sort((a, b) => b.score - a.score)
				.slice(0, MAX_MODELOS_POR_MARCA);
		}
		for (const { model, score } of modelos) {
			pares.push({ brand, model, score });
		}
	}

	if (!pares.length) return [];

	// 3. Anos: filtra por ano/combustível informados
	const candidatos = [];
	for (const par of pares) {
		const years = await getFromFipeApi(
			`/cars/brands/${par.brand.code}/models/${par.model.code}/years`,
			true
		);
		if (!Array.isArray(years) || years.length === 0) continue;

		let anosFiltrados = years;
		if (ano !== null) {
			anosFiltrados = years.filter(
				(y) => String(y.code).startsWith(`${ano}-`) || String(y.name).startsWith(String(ano))
			);
			if (!anosFiltrados.length) continue; // modelo não tem o ano pedido
		}

		if (combustivel !== null) {
			const comFuel = anosFiltrados.filter((y) =>
				normalizar(y.name).includes(combustivel === "alcool" ? "alcool" : combustivel)
			);
			if (comFuel.length) anosFiltrados = comFuel;
		}

		const escolhidos = ano === null ? anosFiltrados.slice(-2).reverse() : anosFiltrados.slice(0, 4);

		for (const year of escolhidos) {
			let score = par.score * 10;
			if (ano !== null) score += 8;
			if (
				combustivel !== null &&
				normalizar(year.name).includes(combustivel === "alcool" ? "alcool" : combustivel)
			)
				score += 4;
			candidatos.push({ ...par, year, score });
		}
	}

	if (!candidatos.length) return [];

	// 4. Preço + histórico para os melhores candidatos
	candidatos.sort((a, b) => b.score - a.score);
	const top = candidatos.slice(0, MAX_CANDIDATOS_PRECO);

	const comPrecos = await mapLimit(
		top.map((cand) => async () => {
			try {
				const detail = await getFromFipeApi(
					`/cars/brands/${cand.brand.code}/models/${cand.model.code}/years/${cand.year.code}`
				);
				if (!detail || detail.error || !detail.codeFipe) return null;

				const history = await getFromFipeApi(
					`/cars/${detail.codeFipe}/years/${cand.year.code}/history`,
					true
				);
				const priceHistory = Array.isArray(history?.priceHistory) ? history.priceHistory : [];
				const historico = await obterHistoricoMensal(detail.codeFipe, cand.year.code, priceHistory);

				return {
					score: cand.score,
					marca: detail.brand ?? cand.brand.name,
					modelo: detail.model ?? cand.model.name,
					ano: detail.modelYear ?? cand.year.code.split("-")[0],
					combustivel: detail.fuel ?? cand.year.name,
					codeFipe: detail.codeFipe,
					preco: detail.price ?? priceHistory[0]?.price ?? null,
					referencia: detail.referenceMonth ?? priceHistory[0]?.month ?? null,
					historico,
					comparacoes: calcularComparacoes(historico)
				};
			} catch (err) {
				logger.debug?.(
					`[fipe] Erro ao buscar preço de ${cand.brand.code}/${cand.model.code}:`,
					err?.message
				);
				return null;
			}
		}),
		CONCURRENCY
	);

	return comPrecos
		.filter(Boolean)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResultados);
}

/**
 * Monta o bloco de histórico/comparações de um candidato
 * @param {Object} r - Resultado de buscarCandidatosFipe
 * @returns {string}
 */
function montarBlocoHistorico(r) {
	const linhas = [];

	const historico = (r.historico ?? []).slice(1, 5);
	if (historico.length) {
		linhas.push(
			`   📊 _Histórico:_ ${historico.map((h) => `${h.short} ${formatarPreco(h.priceNum)}`).join(" · ")}`
		);
	}

	const comps = [];
	if (r.comparacoes?.var1m) comps.push(`1 mês: ${r.comparacoes.var1m}`);
	if (r.comparacoes?.varAno) comps.push(`vs ${r.comparacoes.refAno}: ${r.comparacoes.varAno}`);
	if (comps.length) linhas.push(`   🔁 _Variação_ — ${comps.join(" · ")}`);

	return linhas.join("\n");
}

/**
 * Monta a mensagem final com a lista de candidatos
 * @param {string} query - Consulta original
 * @param {Array} resultados
 * @returns {string}
 */
function montarMensagemFipe(query, resultados) {
	const titulo = `🚗 *Tabela FIPE* — _"${query.trim()}"_`;

	if (!resultados.length) {
		return `${titulo}\n\nNenhum veículo encontrado com essa descrição. Tenta ser mais específico (marca + modelo + ano) ou conferir o nome.`;
	}

	const blocos = resultados.map((r, i) => {
		const partes = [
			`*${i + 1}. ${r.marca} ${r.modelo}*`,
			`   📅 ${r.ano} · ⛽ ${r.combustivel} · 🧾 ${r.codeFipe}`,
			`   💰 *${r.preco ?? "R$ ?"}*${r.referencia ? ` _(${r.referencia})_` : ""}`
		];
		const hist = montarBlocoHistorico(r);
		if (hist) partes.push(hist);
		return partes.join("\n");
	});

	return `${titulo} (${resultados.length} encontrad${resultados.length > 1 ? "os" : "o"}):\n\n${blocos.join("\n\n")}`;
}

/**
 * Método do comando !fipe
 * @param {Object} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array<string>} args - Argumentos do comando
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
 */
async function consultarFipe(bot, message, args) {
	const chatId = message.group ?? message.author;
	const query = args.join(" ");

	if (!query.trim()) {
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "sem_consulta" });
		return new ReturnMessage({
			chatId,
			content:
				"Me diz o modelo que eu busco na FIPE. Exemplos:\n`!fipe palio`\n`!fipe palio elx 2005 fire 1.0`\n`!fipe volvo s60 2011`"
		});
	}

	try {
		const { resultados } = await buscarCandidatosFipe(query);
		if (!resultados.length) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "sem_resultado" });
		}

		const content = montarMensagemFipe(query, resultados);
		return new ReturnMessage({
			chatId,
			content,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			},
			reaction: "🚗"
		});
	} catch (error) {
		logger.error("Erro ao consultar FIPE:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao consultar a FIPE. Tenta de novo em instantes!",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Consulta FIPE por texto livre, para a tool do !ia
 * @param {string} query - Ex: "Fiat Palio ELX 2005" ou "VOLVO S60 T5 DYNAMIC 2011"
 * @returns {Promise<string>}
 */
async function fetchFipeInfo(query) {
	if (!query || typeof query !== "string" || query.trim().length === 0) {
		return "Por favor, informe o modelo do veículo para buscar na Tabela FIPE (ex: 'Fiat Palio ELX 2005').";
	}

	try {
		const { resultados } = await buscarCandidatosFipe(query);
		if (!resultados.length) {
			return `Nenhum veículo encontrado na Tabela FIPE para "${query}". Pede pro usuário detalhar marca, modelo e ano.`;
		}
		return montarMensagemFipe(query, resultados);
	} catch (err) {
		logger.error(`[fetchFipeInfo] Erro ao consultar FIPE para "${query}":`, err.message);
		return `Erro ao consultar a Tabela FIPE para "${query}": ${err.message}`;
	}
}

// Criar array de comandos usando a classe Command
const commands = [
	new Command({
		name: "fipe",
		cooldown: 15,
		description: "Consulta o preço de veículos na Tabela FIPE por modelo e ano",
		category: "busca",
		usage: "!fipe palio elx 2005",
		aliases: ["tabela"],
		timeout: 60,
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🚗"
		},
		method: consultarFipe
	})
];

const helper = {
	about: "Consulta de preço de veículos na Tabela FIPE por modelo, ano e combustível",
	implementation:
		"Busca marca, modelo e ano na API FIPE, lista as versões encontradas por ordem de relevância com preço atual, histórico mensal e comparações",
	tags: "fipe,tabela,preco,veiculo,carro,modelo,consulta,avaliacao",
	cmds: [
		{
			cmd: "!fipe",
			desc: "Busca o preço FIPE de um veículo por modelo e ano, com histórico e comparações",
			usage: ["!fipe palio", "!fipe palio elx 2005 fire 1.0", "!fipe volvo s60 2011"],
			category: "busca"
		}
	]
};

module.exports = {
	helper,
	commands,
	consultarFipe,
	fetchFipeInfo,
	buscarCandidatosFipe,
	parseFipeQuery,
	montarMensagemFipe,
	parsePreco,
	parseReferencia,
	formatarPreco,
	formatarVariacao,
	calcularComparacoes
};
