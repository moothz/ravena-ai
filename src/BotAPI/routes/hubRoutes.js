"use strict";

const path = require("path");
const { requireSameOriginJson } = require("../middleware/security");
const AccountModule = require("../../services/AccountService");
const HubOverviewModule = require("../../services/HubOverviewService");
const { createRequireSession, failWith } = require("./accountRoutes");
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

function defaultOpeners() {
	return {
		banco: async (userId) => {
			const session = await require("../../services/BankService").createSession(userId);
			return `/ravenabank?token=${session.token}`;
		},
		waifuletes: async (userId, { username }) => {
			const { createWebPanelSession } = require("../../functions/WaifuCommands");
			return (await createWebPanelSession(userId, { userName: username })).url;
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

function registerHubRoutes(api, { service, overview, openers } = {}) {
	const { app } = api;
	const accounts = () => service || AccountModule.getInstance();
	const hub = () => overview || HubOverviewModule.getInstance();
	const open = openers || defaultOpeners();
	const fail = failWith(api);
	const requireSession = createRequireSession(accounts, fail);

	const gameUser = async (req) => {
		const identities = await accounts().identities(req.account.accountId);
		const userId = gameUserOf(identities);
		if (!userId)
			throw new AccountError(
				"no_identity",
				"Sua conta ainda não tem nenhuma plataforma vinculada. Mande !hub para a Ravena.",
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

module.exports = { registerHubRoutes, withHubFlag, gameUserOf };
