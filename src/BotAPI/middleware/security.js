/**
 * Cabeçalhos e checagens de segurança gerais da BotAPI.
 * Arquivo: src/BotAPI/middleware/security.js
 */

const FRAME_ANCESTORS = "frame-ancestors 'self'";

const ADMIN_CSP = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data:",
	"font-src 'self'",
	"connect-src 'self'",
	"base-uri 'none'",
	"form-action 'none'",
	FRAME_ANCESTORS
].join("; ");

/**
 * Proíbe que outros sites ponham as páginas da Ravena num iframe (clickjacking).
 * A própria Ravena continua podendo: o Desktop OS e o painel /admin embutem telas
 * da mesma origem. X-Frame-Options fica para navegadores que não leem frame-ancestors.
 * @returns {import("express").RequestHandler}
 */
function createFrameAncestorsGuard() {
	return (req, res, next) => {
		res.setHeader("Content-Security-Policy", FRAME_ANCESTORS);
		res.setHeader("X-Frame-Options", "SAMEORIGIN");
		next();
	};
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Hosts aceitos como origem de uma escrita: o Host da requisição, o X-Forwarded-Host do
 * proxy reverso e os de BOTAPI_ALLOWED_ORIGINS (lista separada por vírgula, ex.:
 * "https://painel.exemplo,https://ravena.exemplo").
 * @param {import("express").Request} req
 * @returns {Set<string>}
 */
function allowedHosts(req) {
	const hosts = new Set();
	const add = (value) => {
		if (!value) return;
		for (const part of String(value).split(",")) {
			const host = part.trim().toLowerCase();
			if (host) hosts.add(host);
		}
	};
	add(req.headers.host);
	add(req.headers["x-forwarded-host"]);
	for (const origin of String(process.env.BOTAPI_ALLOWED_ORIGINS || "").split(",")) {
		try {
			if (origin.trim()) hosts.add(new URL(origin.trim()).host.toLowerCase());
		} catch {
			/* valor inválido: ignora */
		}
	}
	return hosts;
}

/**
 * A requisição veio de outro site? Regra única da guarda de origem da BotAPI (também usada
 * por requireSameOriginJson).
 * - Sec-Fetch-Site é posto pelo navegador e não pode ser forjado por página: "cross-site" e
 *   "same-site" recusam; "same-origin" aceita mesmo com Origin diferente do Host (proxy ou
 *   túnel que troca o Host sem X-Forwarded-Host).
 * - Sem Sec-Fetch-Site (navegador antigo, HTTP puro), Origin "null" ou de um host fora de
 *   allowedHosts recusa.
 * - Sem os dois, não decide (devolve false): curl, webhooks e servidor a servidor.
 * @param {import("express").Request} req
 * @returns {boolean}
 */
function isCrossOrigin(req) {
	const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
	if (site === "cross-site" || site === "same-site") return true;
	if (site === "same-origin") return false;
	const origin = req.headers.origin;
	if (!origin) return false;
	try {
		return origin === "null" || !allowedHosts(req).has(new URL(origin).host.toLowerCase());
	} catch {
		return true;
	}
}

/**
 * Recusa (403) escritas com credencial de admin que vêm de outro site (CSRF).
 *
 * Só olha requisições que carregam credencial (cookie de sessão, Authorization ou ?auth=),
 * porque é aí que o navegador anexa a sessão sozinho. Sem Origin e sem Sec-Fetch-Site
 * (webhooks, curl, servidor a servidor) a requisição passa como antes. A regra de origem
 * está em isCrossOrigin. Rotas que mudam estado de uma instância exigem também
 * requireSameOriginJson.
 * @param {{ hasCredentials: (req: import("express").Request) => boolean, logger?: Object }} options
 * @returns {import("express").RequestHandler}
 */
function createSameOriginGuard({ hasCredentials, logger } = {}) {
	return (req, res, next) => {
		if (!WRITE_METHODS.has(req.method)) return next();
		if (typeof hasCredentials === "function" && !hasCredentials(req)) return next();
		if (!isCrossOrigin(req)) return next();

		logger?.warn?.(
			`Escrita recusada por origem: ${req.method} ${req.path} (Origin: ${req.headers.origin || "-"}, Sec-Fetch-Site: ${req.headers["sec-fetch-site"] || "-"})`
		);
		return res.status(403).json({ status: "error", message: "Origem não permitida." });
	};
}

/**
 * Escrita que só aceita a própria origem e corpo JSON. Formulário de outro site não manda
 * Content-Type application/json, e fetch de outro site com esse cabeçalho precisa de preflight,
 * que a BotAPI não libera (sem CORS). Mesma origem: 403 para o que isCrossOrigin recusa; sem
 * JSON: 415. Quem chama por script manda -H "Content-Type: application/json" -d "{}".
 * @type {import("express").RequestHandler}
 */
function requireSameOriginJson(req, res, next) {
	if (isCrossOrigin(req)) {
		return res.status(403).json({ status: "error", message: "Origem recusada" });
	}
	if (!/^application\/json\b/i.test(String(req.get("content-type") || ""))) {
		return res
			.status(415)
			.json({ status: "error", message: "Envie Content-Type: application/json" });
	}
	return next();
}

module.exports = {
	ADMIN_CSP,
	createFrameAncestorsGuard,
	createSameOriginGuard,
	requireSameOriginJson,
	isCrossOrigin,
	allowedHosts
};
