/**
 * adminRoutes.js
 *
 * Rotas de apoio do painel de admin unificado (/admin).
 * Arquivo: src/BotAPI/routes/adminRoutes.js
 *
 * Rotas registradas (todas com authenticateBasic):
 * - GET /api/admin/links - endereços dos "Outros painéis" (Grafana, admin do Waifuletes,
 *                          super-admin do Jardim), lidos do .env. Sem valor, o item volta com
 *                          url null e a variável que falta, e o painel mostra o item desabilitado.
 *
 * Variáveis (.env, seção 2.5):
 * - ADMIN_GRAFANA_URL     base do Grafana (ex. https://grafana.exemplo); os painéis são montados
 *                         a partir dos uids fixos de GRAFANA_DASHBOARDS
 * - WAIFULETES_ADMIN_URL  admin do Waifuletes (padrão: WAIFULETES_WEB_URL + "/admin")
 * - JARDIM_SUPERADMIN_URL super-admin do Jardim das Sombras (ex. https://jardim.exemplo/super-admin)
 *
 * Contas do Hub (aba Pessoas → Hub; authenticateBasic + limitadores; escritas só same-origin):
 * - GET    /api/admin/hub/stats                   números, cadastros por dia (?days=30)
 * - GET    /api/admin/hub/accounts                lista (?q=&limit=&offset=&sort=created|login)
 * - GET    /api/admin/hub/accounts/:id            ficha (vínculos, sessões, IPs)
 * - PATCH  /api/admin/hub/accounts/:id            { username } renomeia
 * - POST   /api/admin/hub/accounts/:id/password   { password? } define ou gera senha temporária
 * - POST   /api/admin/hub/accounts/:id/sessions/revoke   encerra as sessões
 * - DELETE /api/admin/hub/accounts/:id/identities/:platform   desvincula uma plataforma
 *
 * @param {Object} api - Instância da BotAPI
 */
"use strict";

const { requireSameOriginJson } = require("../middleware/security");
const AccountModule = require("../../services/AccountService");
const { AdminIgnoredStore } = require("../../services/AdminIgnoredStore");
const telemetry = require("../../telemetry");

/**
 * Painéis do Grafana conhecidos pelo admin, pelo uid do dashboard.
 * - economia e jogador: observability/grafana/dashboards/{economia,jogador}.json (metadata.name);
 * - red: observability/grafana/dashboards/ravena-red.json (uid);
 * - llm: "Uso de LLM", ainda a criar (o uid fica reservado).
 */
const GRAFANA_DASHBOARDS = {
	economia: { uid: "ravena-economia", title: "Economia" },
	jogador: { uid: "ravena-jogador", title: "Ficha do jogador" },
	red: { uid: "ravena-red", title: "Operação (RED)" },
	llm: { uid: "ravena-llm", title: "Uso de LLM" }
};

/**
 * Normaliza um endereço do .env: só http(s), sem barra no fim. Inválido → null.
 * @param {string|undefined} value
 * @returns {string|null}
 */
function cleanUrl(value) {
	const raw = String(value || "").trim();
	if (!raw) return null;
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		if (url.username || url.password) return null; // nunca repassa credencial embutida
		return url.toString().replace(/\/+$/, "");
	} catch {
		return null;
	}
}

/**
 * Monta a resposta de /api/admin/links a partir de um objeto de ambiente.
 * @param {Object<string, string|undefined>} env
 */
function buildAdminLinks(env = process.env) {
	const grafanaBase = cleanUrl(env.ADMIN_GRAFANA_URL);
	const dashboards = {};
	for (const [id, d] of Object.entries(GRAFANA_DASHBOARDS)) {
		dashboards[id] = {
			uid: d.uid,
			title: d.title,
			url: grafanaBase ? `${grafanaBase}/d/${d.uid}` : null
		};
	}

	const waifuWeb = cleanUrl(env.WAIFULETES_WEB_URL);
	const waifuAdmin = cleanUrl(env.WAIFULETES_ADMIN_URL) || (waifuWeb ? `${waifuWeb}/admin` : null);
	const jardim = cleanUrl(env.JARDIM_SUPERADMIN_URL);

	const grafanaItem = (id, sub) => ({
		id,
		title: GRAFANA_DASHBOARDS[id].title,
		sub,
		kind: "grafana",
		url: dashboards[id].url,
		missing: grafanaBase ? null : "ADMIN_GRAFANA_URL"
	});

	return {
		status: "ok",
		grafana: { base: grafanaBase, dashboards, missing: grafanaBase ? null : "ADMIN_GRAFANA_URL" },
		panels: [
			grafanaItem("economia", "Grafana · moedas, inflação e jogadores"),
			grafanaItem("red", "Grafana · taxa, erros e tempo de resposta"),
			grafanaItem("llm", "Grafana · requisições e custo de IA"),
			{
				id: "waifuletes",
				title: "Waifuletes",
				sub: "admin próprio",
				kind: "waifuletes",
				url: waifuAdmin,
				missing: waifuAdmin ? null : "WAIFULETES_ADMIN_URL"
			},
			{
				id: "jardim",
				title: "Jardim",
				sub: "super-admin · plantas e decorações",
				kind: "jardim",
				url: jardim,
				missing: jardim ? null : "JARDIM_SUPERADMIN_URL"
			}
		]
	};
}

function registerAdminRoutes(api, { ignoredStore } = {}) {
	const store = ignoredStore || new AdminIgnoredStore();
	const read = [api.authenticateBasic, api.generalLimiter].filter(Boolean);
	const write = [api.authenticateBasic, api.strictLimiter, requireSameOriginJson].filter(Boolean);

	api.app.get("/api/admin/links", api.authenticateBasic, (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.json(buildAdminLinks(process.env));
	});

	api.app.get("/api/admin/ignored", ...read, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		try {
			const data = await store.read();
			res.json({ status: "ok", ...data });
		} catch (err) {
			api.logger.error("[admin-ignored] Falha ao ler ignorados:", err);
			res.status(500).json({ status: "error", message: "Erro ao ler itens ignorados." });
		}
	});

	api.app.post("/api/admin/ignored/toggle", ...write, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		const kind = String(req.body?.kind || "").trim();
		const id = String(req.body?.id || "").trim();
		const ignored = Boolean(req.body?.ignored);
		telemetry.setAttrs({
			"ravena.admin.ignored_kind": kind || "unknown",
			"ravena.admin.ignored": ignored
		});
		try {
			const data = await store.setIgnored(kind, id, ignored);
			res.json({ status: "ok", ...data });
		} catch (err) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_input" });
			res.status(400).json({ status: "error", message: err.message });
		}
	});
}

function registerAdminHubRoutes(api, { service } = {}) {
	const accounts = () => service || AccountModule.getInstance();
	const read = [api.authenticateBasic, api.generalLimiter];
	const write = [api.authenticateBasic, api.strictLimiter, requireSameOriginJson];
	const base = "/api/admin/hub";

	const fail = (res, err) => {
		if (err instanceof AccountModule.AccountError)
			return res.status(err.status).json({ message: err.message, reason: err.reason });
		api.logger.error("[admin-hub] Erro inesperado:", err);
		return res.status(500).json({ message: "Erro interno ao consultar as contas do Hub." });
	};
	const handle = (fn) => async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		try {
			res.json(await fn(req));
		} catch (err) {
			fail(res, err);
		}
	};
	const found = (value) => {
		if (!value) throw new AccountModule.AccountError("not_found", "Conta não encontrada.", 404);
		return value;
	};

	api.app.get(
		`${base}/stats`,
		...read,
		handle((req) => accounts().adminStats(req.query.days))
	);
	api.app.get(
		`${base}/accounts`,
		...read,
		handle((req) =>
			accounts().adminList({
				q: String(req.query.q || "").slice(0, 60),
				limit: req.query.limit,
				offset: req.query.offset,
				sort: req.query.sort
			})
		)
	);
	api.app.get(
		`${base}/accounts/:id`,
		...read,
		handle(async (req) => found(await accounts().adminAccount(req.params.id)))
	);
	api.app.patch(
		`${base}/accounts/:id`,
		...write,
		handle((req) => accounts().adminRename(req.params.id, req.body?.username))
	);
	api.app.post(
		`${base}/accounts/:id/password`,
		...write,
		handle((req) => accounts().adminSetPassword(req.params.id, req.body?.password))
	);
	api.app.post(
		`${base}/accounts/:id/sessions/revoke`,
		...write,
		handle((req) => accounts().adminRevokeSessions(req.params.id))
	);
	api.app.delete(
		`${base}/accounts/:id/identities/:platform`,
		...write,
		handle((req) => accounts().adminDetach(req.params.id, req.params.platform))
	);
}

module.exports = {
	registerAdminRoutes,
	registerAdminHubRoutes,
	buildAdminLinks,
	GRAFANA_DASHBOARDS
};
