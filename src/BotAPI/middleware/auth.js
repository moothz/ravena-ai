const crypto = require("crypto");

/**
 * Funções e middlewares de autenticação para a BotAPI
 */

/**
 * Obtém ou deriva o segredo da sessão de admin
 * @param {Object} api - Instância da BotAPI
 * @returns {string}
 */
function getAdminSessionSecret(api) {
	if (!api._adminSessionSecret) {
		api._adminSessionSecret = crypto
			.createHash("sha256")
			.update(`${api.apiUser}:${api.apiPassword}:ravena_admin_salt`)
			.digest("hex");
	}
	return api._adminSessionSecret;
}

/**
 * Cria um token assinado para a sessão de admin
 * @param {Object} api - Instância da BotAPI
 * @returns {string}
 */
function createAdminSessionToken(api) {
	const timestamp = Date.now().toString();
	const secret = getAdminSessionSecret(api);
	const signature = crypto.createHmac("sha256", secret).update(timestamp).digest("hex");
	return `${timestamp}.${signature}`;
}

/**
 * Valida um token de sessão de admin
 * @param {Object} api - Instância da BotAPI
 * @param {string} token
 * @returns {boolean}
 */
function isValidAdminSession(api, token) {
	if (!token || typeof token !== "string") return false;
	const parts = token.split(".");
	if (parts.length !== 2) return false;

	const [timestampStr, signature] = parts;
	const timestamp = parseInt(timestampStr, 10);
	if (isNaN(timestamp)) return false;

	// Sessão expira em 30 dias
	const MAX_SESSION_AGE = 30 * 24 * 60 * 60 * 1000;
	if (Date.now() - timestamp > MAX_SESSION_AGE) {
		return false;
	}

	const secret = getAdminSessionSecret(api);
	const expectedSignature = crypto.createHmac("sha256", secret).update(timestampStr).digest("hex");

	try {
		return crypto.timingSafeEqual(
			Buffer.from(signature, "hex"),
			Buffer.from(expectedSignature, "hex")
		);
	} catch {
		return false;
	}
}

/**
 * Obtém um cookie da requisição
 * @param {import("express").Request} req
 * @param {string} name
 * @returns {string|null}
 */
function getCookie(req, name) {
	if (!req || !req.headers || !req.headers.cookie) return null;
	const cookies = req.headers.cookie.split(";");
	for (const cookie of cookies) {
		const [k, ...v] = cookie.trim().split("=");
		if (k === name) {
			return decodeURIComponent(v.join("="));
		}
	}
	return null;
}

/**
 * Define o cookie de sessão de admin na resposta
 * @param {Object} api - Instância da BotAPI
 * @param {import("express").Response} res
 */
function setAdminSessionCookie(api, res) {
	if (!res || res.headersSent) return;
	const token = createAdminSessionToken(api);
	const maxAge = 30 * 24 * 60 * 60; // 30 dias em segundos
	res.setHeader(
		"Set-Cookie",
		`ravena_admin_session=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureFlag(res)}`
	);
}

/**
 * "; Secure" quando a requisição chegou por HTTPS (req.secure respeita o X-Forwarded-Proto
 * com trust proxy). Em HTTP puro (desenvolvimento, rede local) o cookie segue sem Secure,
 * senão o navegador o descartaria.
 * @param {import("express").Response} res
 * @returns {string}
 */
function secureFlag(res) {
	return res && res.req && res.req.secure ? "; Secure" : "";
}

/**
 * Remove o cookie de sessão de admin na resposta
 * @param {import("express").Response} res
 */
function clearAdminSessionCookie(res) {
	if (!res || res.headersSent) return;
	res.setHeader(
		"Set-Cookie",
		`ravena_admin_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secureFlag(res)}`
	);
}

/**
 * Verifica se a requisição possui credenciais válidas de administrador
 * @param {Object} api - Instância da BotAPI
 * @param {import("express").Request} req
 * @returns {boolean}
 */
function isAdmin(api, req) {
	if (!req) return false;

	// 1. Verifica cookie de sessão
	const sessionCookie = getCookie(req, "ravena_admin_session");
	if (sessionCookie && isValidAdminSession(api, sessionCookie)) {
		return true;
	}

	// 2. Verifica cabeçalho Authorization Basic ou query param auth
	let authHeader = req.headers ? req.headers.authorization : null;
	if (!authHeader && req.query && req.query.auth) {
		authHeader = req.query.auth.startsWith("Basic ") ? req.query.auth : "Basic " + req.query.auth;
	}

	if (authHeader && authHeader.startsWith("Basic ")) {
		try {
			const base64Credentials = authHeader.split(" ")[1];
			const credentials = Buffer.from(base64Credentials, "base64").toString("utf8");
			const [username, ...passParts] = credentials.split(":");
			const password = passParts.join(":");

			if (username === api.apiUser && password === api.apiPassword) {
				return true;
			}
		} catch (error) {
			api.logger.error("Erro ao verificar autenticação de admin:", error);
		}
	}

	return false;
}

/** Validade do token da página /qrcode/:botId (renovado a cada consulta de estado da página). */
const INSTANCE_PAGE_TOKEN_TTL_MS = 15 * 60 * 1000;

/**
 * A instância tem usuário e senha de gerente próprios (managementUser/managementPW)?
 * @param {Object} bot
 * @returns {boolean}
 */
function hasManagerCredentials(bot) {
	return Boolean(bot && bot.managementUser && bot.managementPW);
}

function instancePageSignature(api, bot, expiresAt) {
	return crypto
		.createHmac("sha256", getAdminSessionSecret(api))
		.update(
			JSON.stringify(["instance-page", bot.id, expiresAt, bot.managementUser, bot.managementPW])
		)
		.digest("hex");
}

/**
 * Token curto da página /qrcode/:botId: vale só para as rotas :botId desta instância, vai no
 * cabeçalho Authorization: Bearer e cai quando o usuário ou a senha do gerente mudam.
 * @param {Object} api - Instância da BotAPI
 * @param {Object} bot - instância com credencial de gerente
 * @returns {string}
 */
function createInstancePageToken(api, bot) {
	const expiresAt = Date.now() + INSTANCE_PAGE_TOKEN_TTL_MS;
	return `${expiresAt}.${instancePageSignature(api, bot, expiresAt)}`;
}

/**
 * @param {Object} api - Instância da BotAPI
 * @param {Object} bot
 * @param {string} token
 * @returns {boolean}
 */
function isValidInstancePageToken(api, bot, token) {
	if (!hasManagerCredentials(bot) || typeof token !== "string") return false;
	const parts = token.split(".");
	if (parts.length !== 2) return false;
	const expiresAt = Number(parts[0]);
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
	return safeSecretEquals(parts[1], instancePageSignature(api, bot, expiresAt));
}

/**
 * Cria o middleware de autenticação básica
 * @param {Object} api - Instância da BotAPI
 * @returns {import("express").RequestHandler}
 */
function createAuthenticateBasic(api) {
	return (req, res, next) => {
		const { botId } = req.params;
		let user = api.apiUser;
		let pass = api.apiPassword;

		// O admin geral (sessão do painel ou usuário da API) gerencia qualquer instância; a
		// credencial própria da instância continua valendo para quem só tem ela.
		if (isAdmin(api, req)) return next();

		const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || "");
		if (bearer) {
			const bot = botId && api.bots.find((b) => b.id === botId);
			if (bot && isValidInstancePageToken(api, bot, bearer[1])) return next();
			return res.status(401).json({
				status: "error",
				reason: "page_token_invalid",
				message: "O acesso desta página expirou ou a senha mudou."
			});
		}

		if (botId) {
			const bot = api.bots.find((b) => b.id === botId);
			if (hasManagerCredentials(bot)) {
				user = bot.managementUser;
				pass = bot.managementPW;
				api.logger.debug(`[authenticateBasic] Using credentials for bot '${botId}'`);
			}
		} else if (isAdmin(api, req)) {
			return next();
		}

		// Verifica se os cabeçalhos ou parâmetro de consulta existem
		let authHeader = req.headers.authorization;
		if (!authHeader && req.query && req.query.auth) {
			authHeader = req.query.auth.startsWith("Basic ") ? req.query.auth : "Basic " + req.query.auth;
		}

		if (!authHeader) {
			res.set("WWW-Authenticate", 'Basic realm="RavenaBot API"');
			return res.status(401).json({
				status: "error",
				message: "Autenticação requerida"
			});
		}

		// Decodifica e verifica credenciais
		try {
			const base64Credentials = authHeader.split(" ")[1];
			const credentials = Buffer.from(base64Credentials, "base64").toString("utf8");
			const [username, ...passParts] = credentials.split(":");
			const password = passParts.join(":");

			if (username === user && password === pass) {
				if (username === api.apiUser && password === api.apiPassword) {
					setAdminSessionCookie(api, res);
				}
				return next();
			}
		} catch (error) {
			api.logger.error("Erro ao processar autenticação básica:", error);
		}

		// Credenciais inválidas
		res.set("WWW-Authenticate", 'Basic realm="RavenaBot API"');
		return res.status(401).json({
			status: "error",
			message: "Credenciais inválidas"
		});
	};
}

/**
 * Cria o middleware para autenticar UPS via header secreto
 * @param {Object} api - Instância da BotAPI
 * @returns {import("express").RequestHandler}
 */
function createAuthenticateUPS(api) {
	return (req, res, next) => {
		if (!api.upsApiSecret) {
			api.logger.warn("UPS_API_SECRET não configurado. Endpoint UPS desprotegido!");
			return next();
		}

		const secret = req.headers["x-ups-secret"];
		if (secret && secret === api.upsApiSecret) {
			return next();
		}

		api.logger.warn(`Tentativa de acesso UPS não autorizado do IP: ${req.ip}`);
		return res.status(403).json({
			status: "error",
			message: "Não autorizado"
		});
	};
}

/** Tamanho mínimo aceito para o segredo compartilhado com a API do Waifuletes */
const MARKET_SECRET_MIN_LENGTH = 16;

/**
 * Lê o segredo compartilhado das rotas internas de mercado (/api/market/*).
 * Retorna null quando ausente ou curto demais (a rota deve falhar fechada).
 * @returns {string|null}
 */
function getMarketApiSecret() {
	const raw = process.env.MARKET_API_SECRET;
	if (typeof raw !== "string") return null;
	const secret = raw.trim();
	return secret.length >= MARKET_SECRET_MIN_LENGTH ? secret : null;
}

/**
 * Compara dois segredos em tempo constante, sem vazar o tamanho esperado
 * (os dois lados são reduzidos a um hash SHA-256 de 32 bytes antes do timingSafeEqual).
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
function safeSecretEquals(provided, expected) {
	if (typeof provided !== "string" || typeof expected !== "string") return false;
	const a = crypto.createHash("sha256").update(provided, "utf8").digest();
	const b = crypto.createHash("sha256").update(expected, "utf8").digest();
	return crypto.timingSafeEqual(a, b);
}

/**
 * Cria o middleware que autentica chamadas servidor-a-servidor do Waifuletes
 * às rotas internas de mercado via header `X-Market-Secret`.
 *
 * Falha fechada: sem MARKET_API_SECRET válido (>= 16 caracteres) responde 503.
 * Não há fallback por IP: `trust proxy` está ativo e o app fica atrás de proxy reverso.
 * @param {Object} api - Instância da BotAPI (usa api.logger)
 * @returns {import("express").RequestHandler}
 */
function createAuthenticateMarket(api) {
	let warnedMissingSecret = false;
	const warnMissingSecretOnce = () => {
		if (warnedMissingSecret) return;
		warnedMissingSecret = true;
		api.logger?.warn?.(
			`MARKET_API_SECRET ausente ou com menos de ${MARKET_SECRET_MIN_LENGTH} caracteres: rotas /api/market/* respondem 503 até o segredo ser configurado (mesmo valor no .env do Waifuletes).`
		);
	};

	if (!getMarketApiSecret()) {
		warnMissingSecretOnce();
	}

	return (req, res, next) => {
		const expected = getMarketApiSecret();
		if (!expected) {
			warnMissingSecretOnce();
			return res.status(503).json({ success: false, reason: "MARKET_API_SECRET não configurado" });
		}

		const header = req.headers ? req.headers["x-market-secret"] : undefined;
		const provided = typeof header === "string" ? header.trim() : "";
		if (!provided || !safeSecretEquals(provided, expected)) {
			api.logger?.warn?.(
				`Acesso não autorizado à rota interna de mercado ${req.method} ${req.path} (IP: ${req.ip})`
			);
			return res.status(401).json({ success: false, reason: "Não autorizado" });
		}

		return next();
	};
}

module.exports = {
	MARKET_SECRET_MIN_LENGTH,
	getMarketApiSecret,
	safeSecretEquals,
	createAuthenticateMarket,
	getAdminSessionSecret,
	createAdminSessionToken,
	isValidAdminSession,
	getCookie,
	setAdminSessionCookie,
	clearAdminSessionCookie,
	isAdmin,
	hasManagerCredentials,
	createInstancePageToken,
	isValidInstancePageToken,
	createAuthenticateBasic,
	createAuthenticateUPS
};
