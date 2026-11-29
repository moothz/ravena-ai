process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const http = require("http");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const storageService = require("../services/StorageService");

function rawGet(port, rawPath) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode));
		});
		req.on("error", reject);
		req.end();
	});
}

async function main() {
	console.log("=== TESTES DO /media-direct ===");
	const testPort = 5994;
	const groupId = "120363000000000099@g.us";
	const bot = new FakeBot({ id: "bot-midia", phoneNumber: "5511999990001", prefix: "!" });
	const botApi = new BotAPI({ port: testPort, bots: [bot], eventHandler: new EventHandler() });

	const storedNames = ["foto.jpg", "../segredo.txt", "..\\segredo.txt", "pasta/foto.jpg", ".."];
	botApi.readWebManagementToken = async () => ({
		groupId,
		expiresAt: new Date(Date.now() + 60000).toISOString()
	});
	botApi.database.getGroup = async () => ({
		id: groupId,
		greetings: { text: storedNames.join(" ") }
	});
	botApi.database.getCustomCommands = async () => [];

	const requested = [];
	storageService.get = async (name) => {
		requested.push(name);
		return { buffer: Buffer.from("ok"), mimetype: "image/jpeg" };
	};

	await botApi.start();
	try {
		const bad = [
			"..%2Fsegredo.txt",
			"..%5Csegredo.txt",
			"pasta%2Ffoto.jpg",
			"..",
			"%2E%2E",
			"foto.jpg%00"
		];
		for (const name of bad) {
			const status = await rawGet(testPort, `/media-direct/${name}?token=t`);
			assert.notStrictEqual(status, 200, `${name} não pode ser entregue`);
			console.log(`✓ ${name} -> ${status}`);
		}
		assert.deepStrictEqual(requested, [], "nome inválido não chega ao storage");

		const ok = await rawGet(testPort, "/media-direct/foto.jpg?token=t");
		assert.strictEqual(ok, 200, "nome simples presente no grupo é entregue");
		assert.deepStrictEqual(requested, ["foto.jpg"]);
		console.log("✓ foto.jpg -> 200");

		const missingToken = await rawGet(testPort, "/media-direct/foto.jpg");
		assert.strictEqual(missingToken, 400);
		console.log("✓ sem token -> 400");
	} finally {
		if (botApi.server?.closeAllConnections) botApi.server.closeAllConnections();
		await botApi.stop();
	}
	console.log("Todos os testes do /media-direct passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
