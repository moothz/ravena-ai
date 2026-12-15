// src/services/FeedbackTriageService.js
// Triagem em background de feedbacks da comunidade (bug/sugestão/duvida).
//
// Quando um feedback é registrado (FeedbackCommands.handleFeedback), o comando
// dispara `triagizar()` SEM awaiting: a triagem roda em background, monta um
// prompt com a colocação do usuário + contexto + catálogo de comandos e despacha
// para o motor configurado:
//
//   - FEEDBACK_TRIAGEM_MOTOR=llm    (default) → LLMService.getCompletion
//   - FEEDBACK_TRIAGEM_MOTOR=hermes           → webhook do Hermes (ele tem acesso
//     maior a todo o escopo) que escreve de volta pela rota interna
//     POST /internal/feedback/:id/triagem
//   - FEEDBACK_TRIAGEM_MOTOR=off               → desliga a triagem
//
// O resultado é um texto GRANDE e estruturado gravado no campo `triagem` do
// feedback.db (FeedbackStore.setTriagem). A triagem NUNCA executa ações — apenas
// analisa e pré-encaminha uma solução para a equipe ler no admin (#/feedback).
//
// Telemetria: span root "feedback triagem" linkado ao span do comando de origem
// (regra do AGENTS.md: trabalho fora da mensagem abre trace próprio com links).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");
const FeedbackStore = require("./FeedbackStore");

const logger = new Logger("feedback-triage");

const MAX_TEXTO_PROMPT = 4000;
const MAX_CATALOGO_PROMPT = 6000;
const LLM_TIMEOUT_MS = 120000;
const HERMES_TIMEOUT_MS = 15000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB de imagem base64 no prompt

const SYSTEM_CONTEXT = [
	"Você é a triagem da equipe da Ravena (bot WhatsApp/Telegram/Discord criado por moothz).",
	"Recebe o feedback bruto de um usuário da comunidade e produz uma análise interna para a equipe.",
	"REGRAS: NÃO execute ações, NÃO responda ao usuário, NÃO invente dados que não estão no feedback.",
	"Responda SEMPRE em português do Brasil, em texto corrido e estruturado, com estas seções exatas:",
	"📋 RESUMO — o que o usuário relatou/pediu, em 2 a 4 frases.",
	"🏷️ CLASSIFICAÇÃO — tipo real (bug | sugestão | dúvida), área/funcionalidade afetada e gravidade (baixa | média | alta).",
	"🔎 ENTENDIMENTO — causa provável (para bugs) ou o que o usuário realmente quer (para sugestões/dúvidas), com evidências do próprio texto.",
	"🛠️ SOLUÇÃO PRÉ-ENCAMINHADA — o que a equipe deve fazer: comando/arquivo/módulo do repositório ravena-ai afetado e o passo a passo sugerido. Use o catálogo de comandos como referência para apontar onde a solução se encaixa.",
	"✅ PRÓXIMOS PASSOS — checklist curto e acionável para quem for atender o feedback.",
	"Seja concreto e cite nomes de comandos/módulos reais do catálogo. Não use markdown de código extenso; texto estruturado com os emoji de seção é suficiente."
].join("\n");

/**
 * Extrai o contexto do span do comando de origem para linkar o trace da triagem.
 * @param {Object} [opts]
 * @returns {Array<{context: Object}>|undefined}
 */
function linksDoSpanPai(opts = {}) {
	const span = opts.parentSpan || telemetry.activeSpan();
	const ctx = span?.spanContext?.();
	if (!ctx) return undefined;
	return [{ context: ctx }];
}

class FeedbackTriageService {
	constructor() {
		this.logger = logger;
		/** @type {Map<number, Promise>} ids em triagem → promise em voo */
		this.emAndamento = new Map();
	}

	static getInstance() {
		if (!FeedbackTriageService.instance) {
			FeedbackTriageService.instance = new FeedbackTriageService();
		}
		return FeedbackTriageService.instance;
	}

	/**
	 * Motor de triagem configurado. Inválido ou ausente cai no default "llm".
	 * @returns {"llm"|"hermes"|"off"}
	 */
	motor() {
		const m = String(process.env.FEEDBACK_TRIAGEM_MOTOR || "llm")
			.trim()
			.toLowerCase();
		if (m === "hermes" || m === "off") return m;
		return "llm";
	}

	/**
	 * Ponto de entrada fire-and-forget: chamado por handleFeedback logo após o
	 * feedback ser gravado. NUNCA lança nem travá o chamador — erros viram log +
	 * telemetria e a triagem fica vazia (a equipe preenche manualmente se quiser).
	 * @param {Object} registro linha do feedback.db (com id, tipo, texto, contexto…)
	 * @param {Object} [opts] { parentSpan, llm, httpPost } — overrides p/ testes
	 * @returns {Promise<Object|null>} a linha atualizada (ou null se não triou)
	 */
	triagizar(registro, opts = {}) {
		if (!registro || !registro.id) return Promise.resolve(null);
		const motor = opts.motor || this.motor();
		if (motor === "off") return Promise.resolve(null);
		if (this.emAndamento.has(registro.id)) return this.emAndamento.get(registro.id);

		const promise = telemetry
			.withSpan(
				"feedback triagem",
				{
					root: true,
					links: linksDoSpanPai(opts),
					attributes: {
						"ravena.feedback.id": registro.id,
						"ravena.feedback.tipo": registro.tipo || "",
						"ravena.feedback.motor": motor
					}
				},
				async (span) => {
					try {
						const resultado =
							motor === "hermes"
								? await this._viaHermes(registro, opts)
								: await this._viaLlm(registro, opts);
						// Hermes: o dispatch foi aceito; a triagem chega depois pela
						// rota interna POST /internal/feedback/:id/triagem (write-back).
						if (resultado && resultado.dispatched) {
							telemetry.setAttrs({ "app.outcome": "dispatched" }, span);
							return null;
						}
						const texto = typeof resultado === "string" ? resultado : null;
						if (!texto) {
							telemetry.setAttrs(
								{ "app.outcome": "skipped", "app.skip.reason": "motor_vazio" },
								span
							);
							return null;
						}
						const store = FeedbackStore.getInstance();
						const updated = await store.setTriagem(registro.id, texto);
						telemetry.setAttrs(
							{
								"ravena.feedback.triagem_chars": String(texto).length,
								"app.outcome": updated ? "ok" : "error"
							},
							span
						);
						return updated;
					} catch (err) {
						telemetry.recordError(span, err);
						this.logger.warn(
							`[triagizar] Falha na triagem #${registro.id} (${motor}): ${err.message}`
						);
						return null;
					}
				}
			)
			.catch((err) => {
				// withSpan já loga/re-throwa; aqui só garantimos fire-and-forget.
				this.logger.warn(`[triagizar] Erro inesperado #${registro.id}: ${err?.message || err}`);
				return null;
			});

		this.emAndamento.set(registro.id, promise);
		promise.finally(() => this.emAndamento.delete(registro.id));
		return promise;
	}

	/** Aguarda todas as triagens em voo (testes / shutdown gracioso). */
	async aguardar() {
		await Promise.allSettled([...this.emAndamento.values()]);
	}

	// ------------------------------------------------------------------ motor LLM

	async _viaLlm(registro, opts = {}) {
		const prompt = this._montarPrompt(registro);
		const options = {
			prompt,
			systemContext: SYSTEM_CONTEXT,
			priority: 5, // background: não compete com resposta de chat
			timeout: LLM_TIMEOUT_MS,
			humanize: false // texto interno estruturado, não é fala do bot
		};

		const imagem = this._lerImagemAnexo(registro);
		if (imagem) options.image = imagem;

		const llm = opts.llm || require("./LLMService").getInstance();
		const resposta = await llm.getCompletion(options);
		if (!resposta || typeof resposta !== "string") return null;
		const limpo = resposta.trim();
		if (!limpo || limpo.startsWith("Erro:")) return null;
		return limpo;
	}

	// ---------------------------------------------------------------- motor Hermes

	async _viaHermes(registro, opts = {}) {
		const url = String(process.env.FEEDBACK_TRIAGEM_HERMES_URL || "").trim();
		const secret = String(process.env.FEEDBACK_TRIAGEM_HERMES_SECRET || "").trim();
		if (!url || !secret) {
			this.logger.warn(
				"[viaHermes] FEEDBACK_TRIAGEM_HERMES_URL/SECRET ausentes — caindo para o motor LLM."
			);
			return await this._viaLlm(registro, opts);
		}

		const body = JSON.stringify({
			event_type: "feedback_triagem",
			feedback_id: registro.id,
			tipo: registro.tipo || "",
			texto: String(registro.texto || "").slice(0, MAX_TEXTO_PROMPT),
			contexto: {
				origem: registro.contexto || "",
				grupo_titulo: registro.grupo_titulo || "",
				plataforma: registro.platform || "",
				bot: registro.bot_id || ""
			},
			writeback: {
				url: this._writebackUrl(registro.id),
				secret_header: "x-feedback-triage-secret"
			}
		});

		const timestamp = String(Math.floor(Date.now() / 1000));
		const headers = { "Content-Type": "application/json" };
		if (process.env.FEEDBACK_TRIAGEM_HERMES_SIGNATURE !== "off") {
			headers["X-Webhook-Timestamp"] = timestamp;
			headers["X-Webhook-Signature-V2"] = crypto
				.createHmac("sha256", secret)
				.update(`${timestamp}.${body}`)
				.digest("hex");
		}
		headers["X-Feedback-Triage-Secret"] = secret;

		const httpPost =
			opts.httpPost || ((u, b, h) => axios.post(u, b, { headers: h, timeout: HERMES_TIMEOUT_MS }));
		await httpPost(url, body, headers);
		// O agente do Hermes analisa em background e escreve de volta pela rota
		// interna; o dispatch em si não retorna a triagem.
		return { dispatched: true };
	}

	/** URL que o Hermes usa para gravar a triagem de volta (BotAPI exposta no host). */
	_writebackUrl(id) {
		const override = String(process.env.FEEDBACK_TRIAGEM_WRITEBACK_URL || "").trim();
		const base = override || `http://127.0.0.1:${process.env.API_PORT || 5000}`;
		return `${base.replace(/\/$/, "")}/internal/feedback/${id}/triagem`;
	}

	// -------------------------------------------------------------------- prompt

	_montarPrompt(registro) {
		const origem =
			registro.contexto === "grupo"
				? `grupo "${registro.grupo_titulo || registro.grupo_jid || "?"}"`
				: "privado (PV)";
		const linhas = [
			`Feedback #${registro.id} (${registro.tipo || "sugestao"}) recebido via ${origem}.`,
			registro.platform ? `Plataforma: ${registro.platform}.` : null,
			registro.bot_id ? `Bot: ${registro.bot_id}.` : null,
			registro.media_file
				? `Há anexo de mídia (${registro.media_kind || "arquivo"}) anexado ao feedback.`
				: null,
			"",
			"Mensagem do usuário:",
			`"""${String(registro.texto || "").slice(0, MAX_TEXTO_PROMPT)}"""`
		].filter((l) => l !== null);

		const catalogo = this._catalogoComandos();
		if (catalogo) {
			linhas.push(
				"",
				"Catálogo de comandos da Ravena (referência para pré-encaminhar a solução):",
				catalogo
			);
		}

		linhas.push(
			"",
			"Produza a triagem seguindo as seções do system prompt. Texto grande, concreto, em português do Brasil."
		);
		return linhas.join("\n");
	}

	_catalogoComandos() {
		try {
			const helper = require("../utils/CommandsHelper").getInstance();
			const indice = helper.getCommandsIndex();
			if (!indice) return "";
			return indice.slice(0, MAX_CATALOGO_PROMPT);
		} catch (err) {
			this.logger.warn(`[catalogo] Falha ao montar índice de comandos: ${err.message}`);
			return "";
		}
	}

	/**
	 * Lê o anexo de imagem do feedback (se houver) como base64 para o LLM ver.
	 * @param {Object} registro
	 * @returns {string|null} base64 puro (sem data: prefixo)
	 */
	_lerImagemAnexo(registro) {
		try {
			if (!registro.media_file || registro.media_kind !== "image") return null;
			const store = FeedbackStore.getInstance();
			const fullPath = store.getMediaPath ? store.getMediaPath(registro) : null;
			if (!fullPath || !fs.existsSync(fullPath)) return null;
			const stat = fs.statSync(fullPath);
			if (stat.size > MAX_IMAGE_BYTES) return null;
			return fs.readFileSync(fullPath).toString("base64");
		} catch (err) {
			this.logger.warn(`[imagem] Falha ao ler anexo do feedback #${registro.id}: ${err.message}`);
			return null;
		}
	}
}

module.exports = {
	getInstance: () => FeedbackTriageService.getInstance(),
	FeedbackTriageService,
	SYSTEM_CONTEXT
};
