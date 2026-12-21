const { timingSafeEqual } = require("crypto");

/**
 * Token opcional do webhook whatsgoapi → ravena (WHATSGO_WEBHOOK_TOKEN).
 * Vai na query da URL registrada no whatsgoapi, que repassa a URL como está.
 * Sem token configurado, a URL e a checagem ficam como antes.
 */
function withWebhookToken(url, token) {
	return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

function webhookTokenOk(expected, received) {
	if (!expected) return true;
	if (typeof received !== "string") return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(received);
	return a.length === b.length && timingSafeEqual(a, b);
}

module.exports = { withWebhookToken, webhookTokenOk };
