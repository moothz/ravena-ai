/**
 * Caminho de URL que vai para os spans (url.path, url.full, http.target, ravena.downstream.*).
 * Tira a query string, o token de bot do Telegram, sequências longas de dígitos, JIDs e os
 * trechos do caminho que carregam o que o usuário digitou (nick, Riot ID, placa) ou um segredo.
 * Ver OBSERVABILITY.md, seção de privacidade.
 */
"use strict";

const maskTelegramToken = require("../utils/maskTelegramToken");

/**
 * Trechos do caminho com entrada do usuário, por host da API de consulta. Regra sem host vale
 * para qualquer caminho (inclusive as rotas de entrada da BotAPI).
 * @type {{ host?: RegExp, path: RegExp, to: string }[]}
 */
const USER_INPUT_SEGMENTS = [
	{
		host: /(^|\.)api-fortnite\.com$/i,
		path: /(\/account\/displayName\/)[^/]+/i,
		to: "$1{user}"
	},
	{ host: /(^|\.)api-fortnite\.com$/i, path: /(\/stats\/)[^/]+/i, to: "$1{id}" },
	{
		host: /(^|\.)api\.riotgames\.com$/i,
		path: /(\/by-riot-id\/)[^/]+(?:\/[^/]+)?/i,
		to: "$1{user}/{tag}"
	},
	{ host: /(^|\.)api\.riotgames\.com$/i, path: /(\/by-puuid\/)[^/]+/i, to: "$1{id}" },
	{
		host: /^vaccie\.pythonanywhere\.com$/i,
		path: /^(\/mmr\/)[^/]+(?:\/[^/]+)?/i,
		to: "$1{user}/{tag}"
	},
	{ host: /(^|\.)reng\.ar$/i, path: /^(\/api\/rank\/)[^/]+(?:\/[^/]+)?/i, to: "$1{user}/{tag}" },
	{
		host: /(^|\.)wdapi2\.com\.br$/i,
		path: /^(\/consulta\/)[^/]+(?:\/[^/]+)?/i,
		to: "$1{placa}/***"
	},
	{ path: /^(\/manage\/)[^/]+/i, to: "$1{token}" },
	{ path: /^(\/api\/donates\/detail\/)[^/]+/i, to: "$1{user}" }
];

/**
 * @param {string} p - caminho (com ou sem query)
 * @param {string} [host] - host da chamada de saída (com ou sem porta); ausente nas rotas de entrada
 * @returns {string}
 */
function sanitizePath(p, host) {
	const hostname = String(host || "")
		.split(":")[0]
		.toLowerCase();
	let path = maskTelegramToken(String(p || "").split("?")[0]).replace(/\/bot[^/]+/, "/bot***");
	for (const rule of USER_INPUT_SEGMENTS) {
		if (!rule.host || rule.host.test(hostname)) path = path.replace(rule.path, rule.to);
	}
	return path
		.replace(/[0-9]{6,}/g, "{n}")
		.replace(/[^/]*(@|%40)(c\.us|g\.us|lid|s\.whatsapp\.net)/gi, "{id}");
}

module.exports = { sanitizePath, USER_INPUT_SEGMENTS };
