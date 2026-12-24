"use strict";

const path = require("path");
const { requireSameOriginJson } = require("../middleware/security");
const AccountModule = require("../../services/AccountService");
const HubOverviewModule = require("../../services/HubOverviewService");
const HubGroupsModule = require("../../services/HubGroupsService");
const { createRequireSession, failWith, maskIdentity } = require("./accountRoutes");
const AccountJobModule = require("../../services/AccountJobService");
const telemetry = require("../../telemetry");

const { AccountError } = AccountModule;
const PUBLIC_DIR = path.join(__dirname, "../../../public");
const APPS = ["banco", "waifuletes", "jardim"];

function withHubFlag(url) {
	if (!url) return null;
	const [base, hash] = String(url).split("#");
	const joined = `${base}${base.includes("?") ? "&" : "?"}hub=1`;
	return hash ? `${joined}#${hash}` : joined;
}

function defaultOpeners({ resolveGlobalNick } = {}) {
	return {
		banco: async (userId) => {
			const session = await require("../../services/BankService").createSession(userId);
			return `/ravenabank?token=${session.token}`;
		},
		waifuletes: async (userId) => {
			const { createWebPanelSession } = require("../../functions/WaifuCommands");
			// Apelido global (PV/Hub) é a fonte: passar o @ do Hub aqui rebaixava
			// o nome de exibição no Waifuletes a cada abertura. Sem global, omite
			// `userName` e o upsert preserva o nome atual.
			let globalNick = null;
			if (typeof resolveGlobalNick === "function") {
				try {
					globalNick = await resolveGlobalNick(userId);
				} catch (_) {
					globalNick = null;
				}
			}
			return (await createWebPanelSession(userId, { userName: globalNick || undefined })).url;
		},
		jardim: async (userId) => {
			const ShadowGardenClient = require("../../services/ShadowGardenClient");
			const res = await new ShadowGardenClient().getAdminUrl(userId);
			return typeof res === "object" ? res?.url || res?.link : res;
		}
	};
}

function gameUserOf(identities) {
	const wa = identities.find((i) => i.platform === "whatsapp");
	return (wa || identities[0])?.platformId || null;
}

function registerHubRoutes(api, { service, overview, openers, jobs, groups, nicks, sync } = {}) {
	const { app } = api;
	const accounts = () => service || AccountModule.getInstance();
	const hub = () => overview || HubOverviewModule.getInstance();
	const hubGroups = () => groups || HubGroupsModule.getInstance();
	const jobService = () => jobs || AccountJobModule.getInstance();
	const nickStore = () => nicks || require("../../utils/Database").getInstance();
	const getGlobalNick = async (userId) => {
		const store = nickStore();
		return typeof store.getGlobalNick === "function" ? store.getGlobalNick(userId) : null;
	};
	const saveGlobalNick = async (userId, nickname) => {
		const store = nickStore();
		return typeof store.saveGlobalNick === "function"
			? store.saveGlobalNick(userId, nickname)
			: false;
	};
	// Sync no Waifuletes é best-effort: o global_nicks é a fonte da verdade.
	const syncWaifuletes =
		typeof sync === "function"
			? sync
			: async (userId, nickname) => {
					try {
						const { syncWaifuletesDisplayName } = require("../../functions/WaifuCommands");
						if (typeof syncWaifuletesDisplayName === "function")
							await syncWaifuletesDisplayName(userId, nickname);
					} catch (e) {
						api.logger.warn(`[hub apelido] Falha ao sincronizar Waifuletes: ${e.message}`);
					}
				};
	const open = openers || defaultOpeners({ resolveGlobalNick: getGlobalNick });
	const fail = failWith(api);
	const requireSession = createRequireSession(accounts, fail);

	const gameUser = async (req) => {
		const identities = await accounts().identities(req.account.accountId);
		const userId = gameUserOf(identities);
		if (!userId)
			throw new AccountError(
				"no_identity",
				"Sua conta ainda não tem nenhuma plataforma vinculada. Mande !hub para a Ravena-AI.",
				409
			);
		return { userId, identities };
	};

	app.get("/hub", (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.sendFile(path.join(PUBLIC_DIR, "hub/index.html"));
	});

	app.get("/api/hub/overview", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const { userId, identities } = await gameUser(req);
			const data = await hub().overview(userId);
			res.setHeader("Cache-Control", "no-store");
			return res.json({
				username: req.account.username,
				platforms: identities.map((i) => i.platform),
				...data
			});
		} catch (err) {
			return fail(res, err);
		}
	});

	app.get("/api/hub/groups", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const identities = await accounts().identities(req.account.accountId);
			const list = await hubGroups().list(identities.map((i) => i.platformId));
			res.setHeader("Cache-Control", "no-store");
			return res.json({ groups: list });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.get("/api/hub/feedback", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const identities = await accounts().identities(req.account.accountId);
			const FeedbackStore = require("../../services/FeedbackStore");
			const rows = await FeedbackStore.getInstance().listByUserKeys(
				identities.map((i) => i.platformId),
				30
			);
			const feedback = rows.map((row) => ({
				id: row.id,
				tipo: row.tipo,
				status: row.status,
				texto: row.texto,
				comentario: row.comentario || null,
				hasMedia: Boolean(row.media_file),
				mediaKind: row.media_kind || null,
				prUrl: row.pr_url || null,
				prTitulo: row.pr_titulo || null,
				prDescricao: row.pr_descricao || null,
				criadoEm: row.criado_em,
				resolvidaEm: row.resolvida_em
			}));
			res.setHeader("Cache-Control", "no-store");
			return res.json({ feedback });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post(
		"/api/hub/feedback",
		api.strictLimiter,
		requireSameOriginJson,
		requireSession,
		async (req, res) => {
			try {
				const { userId, identities } = await gameUser(req);
				const chosen = identities.find((i) => i.platformId === userId) || identities[0];
				const tipo = String(req.body?.tipo || "");
				const MIN_CHARS = { bug: 30, sugestao: 15, duvida: 15 };
				if (!Object.hasOwn(MIN_CHARS, tipo)) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_tipo" });
					throw new AccountError(
						"invalid_tipo",
						"Tipo inválido. Use sugestão, bug ou dúvida.",
						400
					);
				}
				const texto = String(req.body?.texto || "").trim();
				if (texto.length < MIN_CHARS[tipo]) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "mensagem_curta" });
					throw new AccountError(
						"mensagem_curta",
						`${tipo === "bug" ? "Bug" : tipo === "duvida" ? "Dúvida" : "Sugestão"} precisa de pelo menos ${MIN_CHARS[tipo]} caracteres.`,
						400
					);
				}
				if (texto.length > 2000) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "mensagem_longa" });
					throw new AccountError(
						"mensagem_longa",
						"Texto muito longo (máximo de 2000 caracteres).",
						400
					);
				}
				const FeedbackStore = require("../../services/FeedbackStore");
				const row = await telemetry.withSpan(
					"hub feedback.create",
					{
						attributes: {
							"ravena.feedback.tipo": tipo,
							"ravena.feedback.contexto": "hub"
						}
					},
					async () =>
						FeedbackStore.getInstance().create({
							tipo,
							userKey: userId,
							userName: req.account.username || null,
							platform: chosen?.platform || null,
							botId: "hub",
							contexto: "hub",
							texto
						})
				);
				if (!row) {
					telemetry.setAttrs({ "app.outcome": "error" });
					throw new AccountError("create_failed", "Não deu para enviar agora. Tente de novo.", 502);
				}
				telemetry.setAttrs({ "ravena.feedback.id": row.id, "app.outcome": "ok" });
				// Triagem em background (fire-and-forget), como no !bug/!sugestao.
				try {
					require("../../services/FeedbackTriageService")
						.getInstance()
						.triagizar(row, { parentSpan: telemetry.activeSpan() });
				} catch (triageErr) {
					api.logger.warn(
						`[hub feedback.create] Falha ao disparar triagem #${row.id}: ${triageErr.message}`
					);
				}
				res.setHeader("Cache-Control", "no-store");
				return res.status(201).json({
					feedback: {
						id: row.id,
						tipo: row.tipo,
						status: row.status,
						texto: row.texto,
						comentario: row.comentario || null,
						hasMedia: Boolean(row.media_file),
						mediaKind: row.media_kind || null,
						prUrl: row.pr_url || null,
						prTitulo: row.pr_titulo || null,
						prDescricao: row.pr_descricao || null,
						criadoEm: row.criado_em,
						resolvidaEm: row.resolvida_em
					}
				});
			} catch (err) {
				return fail(res, err);
			}
		}
	);

	app.post(
		"/api/hub/feedback/:id/cancel",
		api.strictLimiter,
		requireSameOriginJson,
		requireSession,
		async (req, res) => {
			try {
				const id = Number(req.params.id);
				if (!Number.isInteger(id) || id <= 0)
					throw new AccountError("invalid_id", "Id de feedback inválido.", 400);
				const identities = await accounts().identities(req.account.accountId);
				const FeedbackStore = require("../../services/FeedbackStore");
				const row = await telemetry.withSpan(
					"hub feedback.cancel",
					{ attributes: { "ravena.feedback.id": id } },
					async () => {
						const result = await FeedbackStore.getInstance().cancelByUser(
							id,
							identities.map((i) => i.platformId)
						);
						if (!result.ok) {
							if (result.reason === "not_found" || result.reason === "forbidden") {
								telemetry.setAttrs({
									"app.outcome": "rejected",
									"app.reject.reason": result.reason
								});
								throw new AccountError(
									"not_found",
									"Esse feedback não existe (ou não é seu).",
									404
								);
							}
							if (result.reason === "nao_aberta") {
								telemetry.setAttrs({
									"app.outcome": "rejected",
									"app.reject.reason": "nao_aberta"
								});
								const estadoLabel =
									result.status === "atendida"
										? "atendido"
										: result.status === "recusada"
											? "recusado"
											: result.status === "cancelada"
												? "cancelado"
												: "resolvido";
								throw new AccountError(
									"nao_aberta",
									`Esse feedback já foi ${estadoLabel} — não dá mais para cancelar.`,
									409
								);
							}
							telemetry.setAttrs({ "app.outcome": "error" });
							throw new AccountError(
								"cancel_failed",
								"Não deu para cancelar agora. Tente de novo.",
								502
							);
						}
						const cancelled = result.row;
						telemetry.setAttrs({
							"ravena.feedback.tipo": cancelled.tipo,
							"app.outcome": "ok"
						});
						// Marca a mensagem no grupo de sugestões (se houver) e tira os botões.
						if (
							cancelled.telegram_chat_id &&
							cancelled.telegram_message_id &&
							cancelled.telegram_text
						) {
							try {
								const TelegramNotificationService = require("../../services/TelegramNotificationService");
								const tg = TelegramNotificationService.getInstance();
								const kind = cancelled.media_kind;
								const pseudoMsg =
									kind === "image"
										? { photo: [{}] }
										: kind === "video"
											? { video: [{}] }
											: kind === "document" || kind === "audio"
												? { document: [{}] }
												: {};
								const now = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
								await tg.editMessageTextOrCaption(
									cancelled.telegram_chat_id,
									cancelled.telegram_message_id,
									pseudoMsg,
									`${cancelled.telegram_text}\n\n🚫 <b>Cancelada pelo usuário</b> em ${now}`,
									{ reply_markup: { inline_keyboard: [] } }
								);
							} catch (tgErr) {
								// Cancelamento já gravado; falha de edição no Telegram não derruba a resposta.
								api.logger.warn(
									`[hub feedback.cancel] Falha ao marcar msg #${cancelled.telegram_message_id}: ${tgErr.message}`
								);
							}
						}
						return cancelled;
					}
				);
				res.setHeader("Cache-Control", "no-store");
				return res.json({
					feedback: {
						id: row.id,
						tipo: row.tipo,
						status: row.status,
						texto: row.texto,
						comentario: row.comentario || null,
						hasMedia: Boolean(row.media_file),
						mediaKind: row.media_kind || null,
						prUrl: row.pr_url || null,
						prTitulo: row.pr_titulo || null,
						prDescricao: row.pr_descricao || null,
						criadoEm: row.criado_em,
						resolvidaEm: row.resolvida_em
					}
				});
			} catch (err) {
				return fail(res, err);
			}
		}
	);

	app.get("/api/hub/apelido", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const { userId } = await gameUser(req);
			const apelido = await getGlobalNick(userId);
			res.setHeader("Cache-Control", "no-store");
			return res.json({ apelido: apelido || null });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post(
		"/api/hub/apelido",
		api.strictLimiter,
		requireSameOriginJson,
		requireSession,
		async (req, res) => {
			try {
				const { userId } = await gameUser(req);
				const rawApelido = typeof req.body?.apelido === "string" ? req.body.apelido : "";
				const apelido = rawApelido.trim();
				if (apelido.length < 2) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "apelido_curto" });
					throw new AccountError(
						"apelido_curto",
						"O apelido precisa de pelo menos 2 caracteres.",
						400
					);
				}
				if (apelido.length > 20) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "apelido_longo" });
					throw new AccountError(
						"apelido_longo",
						"O apelido pode ter no máximo 20 caracteres.",
						400
					);
				}
				const saved = await saveGlobalNick(userId, apelido);
				if (!saved)
					throw new AccountError("save_failed", "Não deu para salvar agora. Tente de novo.", 502);
				await syncWaifuletes(userId, apelido);
				res.setHeader("Cache-Control", "no-store");
				return res.json({ apelido });
			} catch (err) {
				return fail(res, err);
			}
		}
	);

	app.post(
		"/api/hub/groups/open",
		api.strictLimiter,
		requireSameOriginJson,
		requireSession,
		async (req, res) => {
			try {
				const groupId = String(req.body?.groupId || "");
				const identities = await accounts().identities(req.account.accountId);
				const result = await hubGroups().open(
					identities.map((i) => i.platformId),
					groupId,
					req.account.username
				);
				if (result.error === "not_admin")
					throw new AccountError("not_admin", "Você não é mais administrador desse grupo.", 403);
				if (result.error)
					throw new AccountError(
						"group_unavailable",
						"Esse grupo não está na sua lista. Mande !g-painel nele de novo.",
						404
					);
				res.setHeader("Cache-Control", "no-store");
				return res.json({ url: withHubFlag(result.url) });
			} catch (err) {
				return fail(res, err);
			}
		}
	);

	app.get("/api/hub/actions", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const accountId = req.account.accountId;
			const [pending, principal] = await Promise.all([
				jobService().pending(accountId),
				jobService().principalOptions(accountId)
			]);
			const options = principal.available
				? await Promise.all(
						principal.options.map(async (o) => ({
							platform: o.platform,
							label: maskIdentity(o.platform, o.platformId),
							phrase: o.phrase,
							summary: await hub().overview(o.platformId)
						}))
					)
				: [];
			res.setHeader("Cache-Control", "no-store");
			return res.json({
				pending,
				principal: { available: principal.available, options },
				erase: { phrase: AccountJobModule.ERASE_PHRASE, graceDays: 7 }
			});
		} catch (err) {
			return fail(res, err);
		}
	});

	const action = (path, fn) =>
		app.post(path, api.strictLimiter, requireSameOriginJson, requireSession, async (req, res) => {
			try {
				return res.json(await fn(req));
			} catch (err) {
				return fail(res, err);
			}
		});

	action("/api/hub/principal", async (req) => {
		const { platform, password, phrase } = req.body || {};
		const job = await jobService().requestPrincipal(req.account.accountId, {
			platform,
			password,
			phrase
		});
		return { job };
	});

	action("/api/hub/erase", async (req) => {
		const { password, code, phrase } = req.body || {};
		const job = await jobService().requestErase(req.account.accountId, { password, code, phrase });
		return { job };
	});

	action("/api/hub/erase/cancel", async (req) => {
		const cancelled = await jobService().cancel(req.account.accountId);
		if (!cancelled)
			throw new AccountError("nothing_to_cancel", "Não há pedido para apagar tudo esperando.", 404);
		return { cancelled };
	});

	app.post(
		"/api/hub/open",
		api.strictLimiter,
		requireSameOriginJson,
		requireSession,
		async (req, res) => {
			const target = String(req.body?.app || "");
			try {
				if (!APPS.includes(target))
					throw new AccountError("unknown_app", "Esse jogo não existe no hub.", 404);
				const { userId } = await gameUser(req);
				const url = await telemetry.withSpan(
					"hub app.open",
					{ attributes: { "ravena.hub.app": target } },
					() => open[target](userId, { username: req.account.username })
				);
				if (!url)
					throw new AccountError(
						"app_unavailable",
						"Não consegui abrir agora. Tente de novo em instantes.",
						502
					);
				res.setHeader("Cache-Control", "no-store");
				return res.json({ url: withHubFlag(url) });
			} catch (err) {
				if (!(err instanceof AccountError)) {
					api.logger.warn(`[hub] Falha ao abrir ${target}: ${err.message}`);
					return res
						.status(502)
						.json({ message: "Não consegui abrir agora. Tente de novo em instantes." });
				}
				return fail(res, err);
			}
		}
	);
}

module.exports = { registerHubRoutes, defaultOpeners, withHubFlag, gameUserOf };
