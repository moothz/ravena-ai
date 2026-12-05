/**
 * POST /api/bots/:botId/avatar — busca a foto de perfil no whatsgoapi e salva em
 * public/os/img/profiles/<botId>.jpg. Casos: bot desconhecido (404), instância sem WhatsApp
 * (409), sem conexão (409), sem foto no WhatsApp (409) e sucesso (200 + arquivo no disco).
 * GET não muda nada. Dados 100% sintéticos; a "foto" vem de um servidor HTTP local.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.BOTAPI_USER = "admin";
process.env.BOTAPI_PASSWORD = "senha-teste";

const assert = require("assert");
const fs = require("fs").promises;
const path = require("path");
const http = require("http");
const { EventEmitter } = require("events");
const Database = require("../utils/Database");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");

const PORT = 5987;
const PHOTO_PORT = 5988;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = `Basic ${Buffer.from("admin:senha-teste").toString("base64")}`;
const JSON_BODY = { "content-type": "application/json" };

const PROFILE_DIR = path.join(__dirname, "../../public/os/img/profiles");
const PROFILE_FILE = path.join(PROFILE_DIR, "rav-avatar.jpg");
// Bytes sintéticos de "imagem" (não é JPEG de verdade; o teste só confere os bytes gravados).
const FOTO_BYTES = Buffer.from("fotinha-sintetica-da-ravena-0123456789");

function botFalso(id = "rav-avatar", extra = {}) {
	const bot = new FakeBot({ id, phoneNumber: "5511999990002" });
	bot.isConnected = true;
	Object.assign(bot, extra);
	return bot;
}

async function pedirAvatar(
	botId,
	{ method = "POST", headers = { ...JSON_BODY, authorization: ADMIN } } = {}
) {
	const res = await fetch(`${BASE}/api/bots/${encodeURIComponent(botId)}/avatar`, {
		method,
		headers,
		body: method === "POST" ? "{}" : undefined
	});
	let body = null;
	try {
		body = await res.json();
	} catch {
		body = null;
	}
	return { status: res.status, body };
}

async function main() {
	Database.getInstance({ disableBackup: true, testMode: true });

	// Servidor local que faz o papel do CDN do WhatsApp entregando a foto.
	const fotoServer = http.createServer((_req, res) => {
		res.setHeader("content-type", "image/jpeg");
		res.end(FOTO_BYTES);
	});
	await new Promise((r) => fotoServer.listen(PHOTO_PORT, "127.0.0.1", r));

	const bots = [
		botFalso("rav-avatar", {
			getProfilePictureUrl: async () => `http://127.0.0.1:${PHOTO_PORT}/foto.jpg`
		}),
		botFalso("rav-tg", { useTelegram: true, getProfilePictureUrl: async () => null }),
		botFalso("rav-offline", {
			isConnected: false,
			getProfilePictureUrl: async () => `http://127.0.0.1:${PHOTO_PORT}/foto.jpg`
		}),
		botFalso("rav-semfoto", { getProfilePictureUrl: async () => null })
	];
	const botApi = new BotAPI({ port: PORT, bots, eventHandler: new EventEmitter() });
	await botApi.start();

	try {
		// Remove um resíduo de execução anterior, se houver.
		await fs.rm(PROFILE_FILE, { force: true });

		const desconhecido = await pedirAvatar("rav-que-nao-existe");
		assert.strictEqual(desconhecido.status, 404, "bot desconhecido deveria dar 404");

		const semWhatsapp = await pedirAvatar("rav-tg");
		assert.strictEqual(semWhatsapp.status, 409, "instância sem WhatsApp deveria dar 409");

		const offline = await pedirAvatar("rav-offline");
		assert.strictEqual(offline.status, 409, "instância sem conexão deveria dar 409");

		const semFoto = await pedirAvatar("rav-semfoto");
		assert.strictEqual(semFoto.status, 409, "instância sem foto no WhatsApp deveria dar 409");

		const GET = await pedirAvatar("rav-avatar", { method: "GET" });
		assert.ok(
			GET.status >= 400,
			`GET no endpoint de avatar deveria ser recusado (veio ${GET.status})`
		);

		const ok = await pedirAvatar("rav-avatar");
		assert.strictEqual(ok.status, 200, `avatar com sucesso deveria dar 200 (veio ${ok.status})`);
		assert.strictEqual(ok.body?.status, "ok");

		const gravado = await fs.readFile(PROFILE_FILE);
		assert.ok(gravado.equals(FOTO_BYTES), "arquivo gravado deveria ter os bytes baixados");
		const sobrouTmp = await fs
			.access(`${PROFILE_FILE}.tmp`)
			.then(() => true)
			.catch(() => false);
		assert.ok(!sobrouTmp, "não deveria sobrar arquivo .tmp");

		// Segunda chamada sobrescreve sem erro (update idempotente).
		const deNovo = await pedirAvatar("rav-avatar");
		assert.strictEqual(deNovo.status, 200, "segunda atualização deveria dar 200");

		console.log(
			"✓ POST /api/bots/:botId/avatar: 404/409 nos casos de recusa, 200 + arquivo no sucesso"
		);
	} finally {
		await fs.rm(PROFILE_FILE, { force: true });
		await botApi.stop();
		await new Promise((r) => fotoServer.close(r));
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
