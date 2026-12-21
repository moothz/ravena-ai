// src/services/FeedbackImplementService.js
// Disparo "Implementar" do painel /admin (#/feedback): o operador clica em
// Implementar numa linha ABERTA, digita instruções extras e o admin envia um
// webhook assinado para o Hermes (rota `feedback-implementar`), que executa a
// skill /code: worktree, implementação, testes e PR para review, linkando o PR
// no feedback (status atendida, sem notificar o usuário).
//
// Espelha o motor Hermes de FeedbackTriageService (assinatura V2, header de
// segredo próprio), mas ao contrário da triagem AQUI o agente EXECUTA — por
// isso o payload só carrega o necessário ao trabalho (id, tipo, texto, triagem,
// comentário da equipe, instruções extras e contexto de origem) e NUNCA
// user_key/JID/nome do usuário (privacidade: o agente não precisa de quem
// reportou para implementar, e o write-back é por #id).
//
// Configuração (env do container):
//   FEEDBACK_IMPLEMENTAR_HERMES_URL    ex.: http://host.docker.internal:8644/webhooks/feedback-implementar
//   FEEDBACK_IMPLEMENTAR_HERMES_SECRET segredo HMAC compartilhado com a rota
// Sem as duas, `configurado()` é false e a rota admin responde 503.

const crypto = require("crypto");
const axios = require("axios");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

const logger = new Logger("feedback-implementar");

const MAX_TEXTO_PROMPT = 4000;
const MAX_TRIAGEM_PROMPT = 8000;
const MAX_INSTRUCOES = 4000;
const HERMES_TIMEOUT_MS = 15000;

/**
 * Monta o payload do webhook a partir da linha crua do feedback.db.
 * Função pura (exportada p/ teste) — não lê env nem rede.
 * @param {Object} registro linha do feedback.db (id, tipo, texto, triagem…)
 * @param {string} [instrucoes] instruções extras digitadas no popup do admin
 * @returns {Object}
 */
function montarPayload(registro, instrucoes) {
	return {
		event_type: "feedback_implementar",
		feedback_id: registro.id,
		tipo: registro.tipo || "sugestao",
		texto: String(registro.texto || "").slice(0, MAX_TEXTO_PROMPT),
		triagem: registro.triagem ? String(registro.triagem).slice(0, MAX_TRIAGEM_PROMPT) : null,
		comentario_equipe: registro.comentario || null,
		instrucoes_extras: String(instrucoes || "")
			.trim()
			.slice(0, MAX_INSTRUCOES),
		contexto: {
			origem: registro.contexto || "",
			grupo_titulo: registro.grupo_titulo || "",
			plataforma: registro.platform || "",
			bot: registro.bot_id || ""
		}
	};
}

class FeedbackImplementService {
	constructor() {
		this.logger = logger;
		/** @type {Map<number, Promise>} ids em dispatch → promise em voo (dedupe de duplo-clique) */
		this.emAndamento = new Map();
	}

	static getInstance() {
		if (!FeedbackImplementService.instance) {
			FeedbackImplementService.instance = new FeedbackImplementService();
		}
		return FeedbackImplementService.instance;
	}

	/** Rota Hermes de implementação configurada (URL + segredo presentes). */
	configurado() {
		return Boolean(
			String(process.env.FEEDBACK_IMPLEMENTAR_HERMES_URL || "").trim() &&
			String(process.env.FEEDBACK_IMPLEMENTAR_HERMES_SECRET || "").trim()
		);
	}

	/**
	 * Despacha o webhook ao Hermes e resolve com `{ dispatched: true }` quando o
	 * gateway aceita (202). O trabalho do agente é assíncrono: o PR e a marcação
	 * do feedback chegam depois, pela própria sessão do Hermes.
	 * @param {Object} registro linha do feedback.db
	 * @param {string} [instrucoes] instruções extras do popup
	 * @param {Object} [opts] { httpPost } — override p/ testes
	 */
	async implementar(registro, instrucoes, opts = {}) {
		if (!registro || !registro.id) {
			throw new Error("Feedback sem id para implementar.");
		}
		if (this.emAndamento.has(registro.id)) return this.emAndamento.get(registro.id);
		const url = String(process.env.FEEDBACK_IMPLEMENTAR_HERMES_URL || "").trim();
		const secret = String(process.env.FEEDBACK_IMPLEMENTAR_HERMES_SECRET || "").trim();
		if (!url || !secret) {
			throw new Error("Hermes de implementação não configurado (env ausente).");
		}
		const promise = telemetry
			.withSpan(
				"feedback implementar",
				{
					attributes: {
						"ravena.feedback.id": registro.id,
						"ravena.feedback.tipo": registro.tipo || "",
						"ravena.feedback.tem_instrucoes": Boolean(String(instrucoes || "").trim())
					}
				},
				async (span) => {
					try {
						const body = JSON.stringify(montarPayload(registro, instrucoes));
						const timestamp = String(Math.floor(Date.now() / 1000));
						const headers = { "Content-Type": "application/json" };
						if (process.env.FEEDBACK_IMPLEMENTAR_HERMES_SIGNATURE !== "off") {
							headers["X-Webhook-Timestamp"] = timestamp;
							headers["X-Webhook-Signature-V2"] = crypto
								.createHmac("sha256", secret)
								.update(`${timestamp}.${body}`)
								.digest("hex");
						}
						headers["X-Feedback-Implementar-Secret"] = secret;
						const httpPost =
							opts.httpPost ||
							((u, b, h) => axios.post(u, b, { headers: h, timeout: HERMES_TIMEOUT_MS }));
						await httpPost(url, body, headers);
						telemetry.setAttrs({ "app.outcome": "dispatched" }, span);
						return { dispatched: true };
					} catch (err) {
						telemetry.recordError(span, err);
						throw err;
					}
				}
			)
			.catch((err) => {
				// withSpan já loga/re-throwa; aqui só garantimos que o erro sobe p/ a rota.
				this.logger.warn(`[implementar] Falha no dispatch #${registro.id}: ${err?.message || err}`);
				throw err;
			});
		this.emAndamento.set(registro.id, promise);
		promise.finally(() => this.emAndamento.delete(registro.id)).catch(() => {});
		return promise;
	}
}

module.exports = {
	getInstance: () => FeedbackImplementService.getInstance(),
	FeedbackImplementService,
	montarPayload,
	MAX_TEXTO_PROMPT,
	MAX_TRIAGEM_PROMPT,
	MAX_INSTRUCOES
};
