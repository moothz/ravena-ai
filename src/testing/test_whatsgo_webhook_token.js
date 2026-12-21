/**
 * Token opcional do webhook whatsgoapi → ravena (WHATSGO_WEBHOOK_TOKEN).
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const { withWebhookToken, webhookTokenOk } = require("../utils/webhookToken");
const WhatsAppBotGo = require("../WhatsAppBotGo");

async function main() {
	// URL
	assert.strictEqual(
		withWebhookToken("http://ravena:3000/webhook/bot", ""),
		"http://ravena:3000/webhook/bot"
	);
	assert.strictEqual(
		withWebhookToken("http://ravena:3000/webhook/bot", "a b&c"),
		"http://ravena:3000/webhook/bot?token=a%20b%26c"
	);

	// Checagem
	assert.strictEqual(webhookTokenOk("", undefined), true, "sem token configurado, aceita tudo");
	assert.strictEqual(webhookTokenOk("s3gredo", "s3gredo"), true);
	assert.strictEqual(webhookTokenOk("s3gredo", "errado"), false);
	assert.strictEqual(webhookTokenOk("s3gredo", undefined), false);
	assert.strictEqual(webhookTokenOk("s3gredo", ["s3gredo"]), false, "query repetida vira array");

	// Handler: payload sem evento responde o hello; token errado responde 401
	const handle = (bot, query) =>
		new Promise((resolve) => {
			const res = {
				status(code) {
					return { send: () => resolve(code) };
				},
				sendStatus: (code) => resolve(code)
			};
			WhatsAppBotGo.prototype._handleWebhook.call(bot, { body: {}, query }, res);
		});
	const bot = { id: "bot", instanceName: "bot", webhookToken: "" };
	assert.strictEqual(await handle(bot, {}), 200, "sem token configurado, segue como antes");

	bot.webhookToken = "s3gredo";
	assert.strictEqual(await handle(bot, {}), 401);
	assert.strictEqual(await handle(bot, { token: "errado" }), 401);
	assert.strictEqual(await handle(bot, { token: "s3gredo" }), 200);

	console.log("✓ Token opcional do webhook do whatsgoapi aprovado!");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
