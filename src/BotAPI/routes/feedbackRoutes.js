"use strict";

/**
 * Rotas do painel /admin — área "Sugestões, Bugs & Dúvidas" (public/admin/areas/feedback.js).
 *
 * - GET    /api/admin/feedback          lista com filtros (status, tipo, q, limit) + contadores
 * - GET    /api/admin/feedback/ranking  ranking read-only de colaboradores (atendidos, bug/sugestao)
 * - GET    /api/admin/feedback/:id      detalhe de um registro
 * - GET    /api/admin/feedback/:id/media serve o anexo (imagem/vídeo) de um registro
 * - PUT    /api/admin/feedback/:id      edita status, tipo, texto, comentário, PR (busca título/descrição no GitHub se só a URL for enviada) e opcionalmente notifica o usuário
 * - POST   /api/admin/feedback/:id/implementar  despacha feedback aberto ao Hermes (/code) com instruções extras
 * - DELETE /api/admin/feedback/:id      remove um registro (e o anexo em disco, se houver)
 */

const crypto = require("crypto");
const { requireSameOriginJson } = require("../middleware/security");
const FeedbackStore = require("../../services/FeedbackStore");
const FeedbackImplementService = require("../../services/FeedbackImplementService");
const TelegramNotificationService = require("../../services/TelegramNotificationService");

function formatRow(row) {
	if (!row) return null;
	return {
		id: row.id,
		tipo: row.tipo,
		status: row.status,
		userKey: row.user_key,
		userName: row.user_name || null,
		platform: row.platform || null,
		botId: row.bot_id || null,
		grupoTitulo: row.grupo_titulo || null,
		contexto: row.contexto || null,
		texto: row.texto || "",
		comentario: row.comentario || null,
		triagem: row.triagem || null,
		hasMedia: Boolean(row.media_file),
		mediaKind: row.media_kind || null,
		mediaMimetype: row.media_mimetype || null,
		mediaSize: row.media_size || null,
		mediaUrl: row.media_file ? `/api/admin/feedback/${row.id}/media` : null,
		prUrl: row.pr_url || null,
		prTitulo: row.pr_titulo || null,
		prDescricao: row.pr_descricao || null,
		resolvidaPor: row.resolvida_por || null,
		resolvidaEm: row.resolvida_em || null,
		userNotified: Boolean(row.user_notified),
		criadoEm: row.criado_em,
		atualizadoEm: row.atualizado_em
	};
}

/**
 * Monta o texto final da notificação de desfecho (mesma montagem do envio real:
 * buildResolutionUserText + conversão para o formato WhatsApp quando a plataforma
 * de origem não é telegram/discord). Usado pelo preview do painel.
 * @param {Object} row linha crua do feedback.db
 * @returns {string}
 */
function buildNotificationText(row) {
	const { buildResolutionUserText } = require("../../functions/FeedbackCommands");
	const tg = TelegramNotificationService.getInstance();
	let text = buildResolutionUserText(row, {
		prUrl: row.pr_url,
		prTitulo: row.pr_titulo,
		prDescricao: row.pr_descricao,
		comentario: row.comentario || null
	});
	if (row.platform !== "telegram" && row.platform !== "discord") {
		text = tg.feedbackTextToWhatsApp(text);
	}
	return text;
}

/** Bloco de destino da notificação (para o modal de preview do painel). */
function notificationDestino(row) {
	return {
		canal: "mensagem privada do usuário (não no grupo)",
		plataforma: row.platform || null,
		usuario: { nome: row.user_name || null, numero: row.user_key || null },
		grupoTitulo: row.grupo_titulo || null,
		botId: row.bot_id || null
	};
}

function registerFeedbackRoutes(api, opts = {}) {
	const getStore = () => opts.store || FeedbackStore.getInstance();
	const getImplementService = () => opts.implementService || FeedbackImplementService.getInstance();
	const write = [api.authenticateBasic, api.strictLimiter, requireSameOriginJson];

	api.app.get("/api/admin/feedback", api.authenticateBasic, async (req, res) => {
		try {
			const { items, counts } = await getStore().listAll({
				status: req.query.status ? String(req.query.status).trim() : undefined,
				tipo: req.query.tipo ? String(req.query.tipo).trim() : undefined,
				search: req.query.q ? String(req.query.q) : undefined,
				limit: req.query.limit ? Number(req.query.limit) : 150
			});
			res.setHeader("Cache-Control", "no-store");
			return res.json({
				status: "ok",
				items: items.map(formatRow),
				counts,
				implementarDisponivel: getImplementService().configurado()
			});
		} catch (error) {
			api.logger.error("[feedbackRoutes] Erro ao listar feedbacks:", error);
			return res.status(500).json({ status: "error", message: "Erro ao listar sugestões e bugs." });
		}
	});

	// Antes de /:id — "ranking" não é um id numérico.
	api.app.get("/api/admin/feedback/ranking", api.authenticateBasic, async (req, res) => {
		try {
			const ranking = await getStore().getContributorsRanking({
				limit: req.query.limit ? Number(req.query.limit) : 10,
				since: req.query.since ? Number(req.query.since) : undefined
			});
			res.setHeader("Cache-Control", "no-store");
			return res.json({ status: "ok", ranking });
		} catch (error) {
			api.logger.error("[feedbackRoutes] Erro ao montar ranking de colaboradores:", error);
			return res.status(500).json({ status: "error", message: "Erro ao montar ranking." });
		}
	});

	api.app.get("/api/admin/feedback/:id", api.authenticateBasic, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		try {
			const row = await getStore().getById(id);
			if (!row) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}
			res.setHeader("Cache-Control", "no-store");
			return res.json({ status: "ok", item: formatRow(row) });
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao buscar feedback #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao buscar registro." });
		}
	});

	api.app.get("/api/admin/feedback/:id/media", api.authenticateBasic, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		try {
			const store = getStore();
			const row = await store.getById(id);
			if (!row || !row.media_file) {
				return res.status(404).json({ status: "error", message: "Anexo não encontrado." });
			}
			const mediaPath = store.getMediaPath(row);
			if (!mediaPath) {
				return res.status(404).json({ status: "error", message: "Arquivo de anexo ausente." });
			}
			res.setHeader("Content-Type", row.media_mimetype || "application/octet-stream");
			res.setHeader("Content-Disposition", `inline; filename="${row.media_file}"`);
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Cache-Control", "private, max-age=3600");
			return res.sendFile(mediaPath);
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao servir anexo do feedback #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao carregar anexo." });
		}
	});

	api.app.put("/api/admin/feedback/:id", ...write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		const body = req.body && typeof req.body === "object" ? req.body : {};
		try {
			const store = getStore();
			const existing = await store.getById(id);
			if (!existing) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}

			const patch = {
				tipo: body.tipo,
				status: body.status,
				texto: body.texto,
				comentario: body.comentario,
				triagem: body.triagem,
				prUrl: body.prUrl,
				prTitulo: body.prTitulo,
				prDescricao: body.prDescricao,
				resolvidaPor: "admin"
			};

			// Se enviou uma URL de PR do GitHub sem título/descrição (ou pediu fetchPr), busca no GitHub
			const prUrlClean = typeof patch.prUrl === "string" ? patch.prUrl.trim() : "";
			const shouldFetchPr =
				Boolean(prUrlClean) &&
				(body.fetchPr === true ||
					(!String(patch.prTitulo || "").trim() && !String(patch.prDescricao || "").trim()));
			if (shouldFetchPr) {
				const tg = TelegramNotificationService.getInstance();
				const info = await tg.fetchPullRequestInfo(prUrlClean);
				if (info) {
					patch.prUrl = info.url;
					if (!String(patch.prTitulo || "").trim() && info.titulo) patch.prTitulo = info.titulo;
					if (!String(patch.prDescricao || "").trim() && info.descricao) {
						patch.prDescricao = info.descricao;
					}
				}
			}

			const updated = await store.updateAdmin(id, patch);
			let notified = false;
			if (
				body.notifyUser === true &&
				updated &&
				!["aberta", "em_analise"].includes(updated.status)
			) {
				const tg = TelegramNotificationService.getInstance();
				const override =
					typeof body.mensagem === "string" && body.mensagem.trim() ? body.mensagem : null;
				notified = await tg.notifyFeedbackUser(updated, null, override);
				if (notified) await store.markUserNotified(id);
			}

			const finalRow = notified ? await store.getById(id) : updated;
			return res.json({ status: "ok", item: formatRow(finalRow), notified });
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao atualizar feedback #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao atualizar registro." });
		}
	});

	// Preview da notificação de desfecho: monta o texto (sem enviar) e o destino,
	// para o painel exibir num modal editável antes do envio real (POST /notify).
	api.app.get(
		"/api/admin/feedback/:id/notification-preview",
		api.authenticateBasic,
		async (req, res) => {
			const id = Number(req.params.id);
			if (!Number.isInteger(id) || id <= 0) {
				return res.status(400).json({ status: "error", message: "ID inválido." });
			}
			try {
				const row = await getStore().getById(id);
				if (!row) {
					return res.status(404).json({ status: "error", message: "Registro não encontrado." });
				}
				const notificavel = !["aberta", "em_analise"].includes(row.status) && Boolean(row.user_jid);
				return res.json({
					status: "ok",
					notificavel,
					motivo: ["aberta", "em_analise"].includes(row.status)
						? "Status aguardando/em análise — mude para atendida/recusada/cancelada para notificar."
						: !row.user_jid
							? "Registro sem user_jid — não há para onde enviar."
							: null,
					mensagem: notificavel ? buildNotificationText(row) : null,
					destino: notificationDestino(row)
				});
			} catch (error) {
				api.logger.error(`[feedbackRoutes] Erro no preview de notificação #${id}:`, error);
				return res.status(500).json({ status: "error", message: "Erro ao montar preview." });
			}
		}
	);

	// Envio real da notificação com o texto (possivelmente editado no modal do painel).
	// O texto vai literal: sem rebuild e sem reconversão — o preview já veio final.
	api.app.post("/api/admin/feedback/:id/notify", ...write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		const body = req.body && typeof req.body === "object" ? req.body : {};
		const mensagem = typeof body.mensagem === "string" ? body.mensagem.trim() : "";
		if (!mensagem) {
			return res.status(400).json({ status: "error", message: "Campo 'mensagem' vazio." });
		}
		try {
			const store = getStore();
			const row = await store.getById(id);
			if (!row) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}
			if (["aberta", "em_analise"].includes(row.status)) {
				return res.status(409).json({
					status: "error",
					message:
						"Status aguardando/em análise — mude para atendida/recusada/cancelada antes de notificar."
				});
			}
			if (!row.user_jid) {
				return res
					.status(409)
					.json({ status: "error", message: "Registro sem user_jid — não há para onde enviar." });
			}
			const tg = TelegramNotificationService.getInstance();
			const notified = await tg.notifyFeedbackUser(row, null, mensagem);
			if (!notified) {
				return res
					.status(502)
					.json({ status: "error", message: "Falha ao enviar — verifique se há bot conectado." });
			}
			await store.markUserNotified(id);
			return res.json({
				status: "ok",
				notified: true,
				destino: notificationDestino(row),
				item: formatRow(await store.getById(id))
			});
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao notificar usuário do feedback #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao notificar usuário." });
		}
	});

	// "Implementar" do painel: despacha o feedback ABERTO ao Hermes (rota
	// feedback-implementar, skill /code) com as instruções extras do popup.
	// Aceito (202) = gateway Hermes recebeu; o PR e a marcação atendida
	// chegam depois pela sessão do agente — sem merge, rebuild ou aviso
	// ao usuário nesta etapa.
	api.app.post("/api/admin/feedback/:id/implementar", ...write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		const body = req.body && typeof req.body === "object" ? req.body : {};
		const instrucoes = body.instrucoes === undefined ? "" : body.instrucoes;
		if (typeof instrucoes !== "string") {
			return res
				.status(400)
				.json({ status: "error", message: "Campo 'instrucoes' deve ser texto." });
		}
		if (instrucoes.trim().length > FeedbackImplementService.MAX_INSTRUCOES) {
			return res.status(400).json({
				status: "error",
				message: `Instruções extras acima de ${FeedbackImplementService.MAX_INSTRUCOES} caracteres.`
			});
		}
		try {
			const store = getStore();
			const row = await store.getById(id);
			if (!row) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}
			if (!["aberta", "em_analise"].includes(row.status)) {
				return res.status(409).json({
					status: "error",
					message: "Somente feedbacks aguardando ou em análise podem ser implementados."
				});
			}
			const svc = getImplementService();
			if (!svc.configurado()) {
				return res.status(503).json({
					status: "error",
					message: "Implementação via Hermes não configurada."
				});
			}
			await svc.implementar(row, instrucoes.trim());
			return res.status(202).json({ status: "ok", dispatched: true, item: formatRow(row) });
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao despachar implementação #${id}:`, error);
			return res
				.status(500)
				.json({ status: "error", message: "Erro ao enviar para implementação." });
		}
	});

	api.app.delete("/api/admin/feedback/:id", ...write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		try {
			const deleted = await getStore().deleteById(id);
			if (!deleted) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}
			return res.json({ status: "ok", deleted: true });
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro ao remover feedback #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao remover registro." });
		}
	});

	// Write-back da triagem do Hermes: o agente (webhook feedback-triagem) analisa a
	// colocação em background e grava o texto no campo "triagem" desta rota, autenticada
	// pelo segredo compartilhado FEEDBACK_TRIAGEM_HERMES_SECRET (header
	// x-feedback-triage-secret). Idempotente: sobrescreve a triagem anterior.
	api.app.post("/internal/feedback/:id/triagem", async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return res.status(400).json({ status: "error", message: "ID inválido." });
		}
		const secret = String(process.env.FEEDBACK_TRIAGEM_HERMES_SECRET || "").trim();
		const provided = String(req.headers["x-feedback-triage-secret"] || "");
		const secretBuf = Buffer.from(secret);
		const providedBuf = Buffer.from(provided);
		if (
			!secret ||
			secretBuf.length !== providedBuf.length ||
			!crypto.timingSafeEqual(secretBuf, providedBuf)
		) {
			return res.status(401).json({ status: "error", message: "Segredo de triagem inválido." });
		}
		const body = req.body && typeof req.body === "object" ? req.body : {};
		const texto = typeof body.triagem === "string" ? body.triagem : "";
		if (!texto.trim()) {
			return res.status(400).json({ status: "error", message: "Campo 'triagem' vazio." });
		}
		try {
			const store = getStore();
			const existing = await store.getById(id);
			if (!existing) {
				return res.status(404).json({ status: "error", message: "Registro não encontrado." });
			}
			const updated = await store.setTriagem(id, texto);
			if (!updated) {
				return res.status(500).json({ status: "error", message: "Erro ao gravar triagem." });
			}
			return res.json({ status: "ok", item: formatRow(updated) });
		} catch (error) {
			api.logger.error(`[feedbackRoutes] Erro no write-back da triagem #${id}:`, error);
			return res.status(500).json({ status: "error", message: "Erro ao gravar triagem." });
		}
	});
}

module.exports = { registerFeedbackRoutes };
