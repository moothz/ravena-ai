"use strict";

const net = require("net");
const path = require("path");
const { getCookie } = require("../middleware/auth");
const { requireSameOriginJson } = require("../middleware/security");
const AccountModule = require("../../services/AccountService");

const { AccountError } = AccountModule;
const COOKIE = "ravena_account";
const PUBLIC_DIR = path.join(__dirname, "../../../public");

function setSessionCookie(res, { token, maxAgeSeconds }) {
	const secure = res.req?.secure ? "; Secure" : "";
	res.setHeader(
		"Set-Cookie",
		`${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure}`
	);
}

function clearSessionCookie(res) {
	const secure = res.req?.secure ? "; Secure" : "";
	res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
}

function clientIp(req) {
	const forwarded = String(req.get?.("cf-connecting-ip") || "").trim();
	if (forwarded && net.isIP(forwarded)) return forwarded;
	return req.ip || "?";
}

function maskIdentity(platform, platformId) {
	const id = String(platformId || "");
	if (platform === "whatsapp") return `final ${id.slice(-4)}`;
	return id.length > 4 ? `…${id.slice(-3)}` : "vinculado";
}

function failWith(api) {
	return (res, err) => {
		if (err instanceof AccountError)
			return res.status(err.status).json({ message: err.message, reason: err.reason });
		api.logger.error("[account] Erro inesperado:", err);
		return res.status(500).json({ message: "Algo deu errado. Tente de novo em instantes." });
	};
}

function createRequireSession(accounts, fail) {
	return async (req, res, next) => {
		try {
			const session = await accounts().sessionAccount(getCookie(req, COOKIE));
			if (!session)
				return res
					.status(401)
					.json({ message: "Entre na sua conta para continuar.", reason: "no_session" });
			req.account = session;
			accounts()
				.noteAccess(session.accountId, clientIp(req))
				.catch(() => {});
			return next();
		} catch (err) {
			return fail(res, err);
		}
	};
}

function registerAccountRoutes(api, { service } = {}) {
	const { app } = api;
	const accounts = () => service || AccountModule.getInstance();
	const write = [api.strictLimiter, requireSameOriginJson];

	const fail = failWith(api);

	const requireSession = createRequireSession(accounts, fail);
	const startSession = async (req, res, accountId) => {
		setSessionCookie(res, await accounts().createSession(accountId));
		await accounts()
			.noteAccess(accountId, clientIp(req))
			.catch(() => {});
	};

	for (const [route, file] of [
		["/hub/entrar", "hub/entrar.html"],
		["/hub/conta", "hub/conta.html"]
	]) {
		app.get(route, (req, res) => {
			res.setHeader("Cache-Control", "no-store");
			res.setHeader("Referrer-Policy", "no-referrer");
			res.sendFile(path.join(PUBLIC_DIR, file));
		});
	}

	app.post("/api/account/claim", ...write, async (req, res) => {
		try {
			const claim = await accounts().peekCode(String(req.body?.code || ""));
			if (!claim) return res.json({ valid: false });
			return res.json({
				valid: true,
				platform: claim.platform,
				username: claim.account?.username || null
			});
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/register", ...write, async (req, res) => {
		try {
			const { username, password, code } = req.body || {};
			const result = await accounts().register({
				username,
				password,
				code,
				ip: clientIp(req)
			});
			await startSession(req, res, result.accountId);
			return res.json({
				success: true,
				username: result.username,
				registrationBonus: result.registrationBonus
			});
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/login", ...write, async (req, res) => {
		try {
			const { username, password, code } = req.body || {};
			const result = await accounts().login({ username, password, code, ip: clientIp(req) });
			await startSession(req, res, result.accountId);
			return res.json({ success: true, username: result.username });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/reset", ...write, async (req, res) => {
		try {
			const { code, password } = req.body || {};
			const result = await accounts().resetPassword({ code, password });
			await startSession(req, res, result.accountId);
			return res.json({ success: true, username: result.username });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/logout", ...write, async (req, res) => {
		try {
			await accounts().destroySession(getCookie(req, COOKIE));
			clearSessionCookie(res);
			return res.json({ success: true });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.get("/api/account/me", api.generalLimiter, requireSession, async (req, res) => {
		try {
			const identities = await accounts().identities(req.account.accountId);
			res.setHeader("Cache-Control", "no-store");
			return res.json({
				username: req.account.username,
				createdAt: req.account.createdAt,
				identities: identities.map((i) => ({
					platform: i.platform,
					label: maskIdentity(i.platform, i.platformId),
					linkedAt: i.linkedAt
				}))
			});
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/password", ...write, requireSession, async (req, res) => {
		try {
			const { current, next } = req.body || {};
			await accounts().changePassword(req.account.accountId, { current, next });
			return res.json({ success: true });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/link", ...write, requireSession, async (req, res) => {
		try {
			const claim = await accounts().peekCode(String(req.body?.code || ""));
			if (!claim)
				throw new AccountError(
					"invalid_code",
					"Este link expirou ou já foi usado. Mande !hub de novo para receber outro.",
					410
				);
			if (claim.account && claim.account.id !== req.account.accountId)
				throw new AccountError(
					"identity_taken",
					`Este ${claim.platform} já está na conta @${claim.account.username}.`,
					409
				);
			await accounts().attachIdentity(
				req.account.accountId,
				await accounts().consumeCode(req.body.code)
			);
			return res.json({ success: true, platform: claim.platform });
		} catch (err) {
			return fail(res, err);
		}
	});

	app.post("/api/account/unlink", ...write, requireSession, async (req, res) => {
		try {
			const platform = String(req.body?.platform || "");
			const removed = await accounts().detachIdentity(req.account.accountId, platform);
			if (!removed)
				throw new AccountError("not_linked", "Essa plataforma não está na sua conta.", 404);
			return res.json({ success: true });
		} catch (err) {
			return fail(res, err);
		}
	});
}

module.exports = {
	registerAccountRoutes,
	createRequireSession,
	failWith,
	COOKIE,
	maskIdentity,
	clientIp
};
