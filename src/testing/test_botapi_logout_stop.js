process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const http = require("http");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");

function request(port, { method = "GET", path, headers = {} }) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", (c) => (body += c));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.on("error", reject);
		req.end();
	});
}

function clearsSession(res) {
	return []
		.concat(res.headers["set-cookie"] || [])
		.some((c) => /ravena_admin_session=;.*Max-Age=0/.test(c));
}

async function main() {
	console.log("=== TESTES DO /logout E DO stop() DA BotAPI ===");
	const port = 5993;
	const bot = new FakeBot({ id: "bot-stop", phoneNumber: "5511999990001", prefix: "!" });
	const sseClients = new Set();
	bot.addQRSseClient = (res) => sseClients.add(res);
	bot.removeQRSseClient = (res) => sseClients.delete(res);
	const botApi = new BotAPI({ port, bots: [bot], eventHandler: new EventHandler() });
	await botApi.start();

	const getLogout = await request(port, { path: "/logout" });
	assert.strictEqual(getLogout.status, 200);
	assert.ok(!clearsSession(getLogout), "GET /logout não pode limpar a sessão");
	assert.ok(
		/<form method="post" action="\/logout">/.test(getLogout.body),
		"GET /logout mostra o botão"
	);
	console.log("✓ GET /logout só mostra o botão");

	const indexLogout = await request(port, { path: "/?logout" });
	assert.ok(!clearsSession(indexLogout), "/?logout não pode limpar a sessão");
	console.log("✓ /?logout não limpa a sessão");

	const crossOrigin = await request(port, {
		method: "POST",
		path: "/logout",
		headers: { Origin: "https://outro-site.example", Cookie: "ravena_admin_session=x" }
	});
	assert.strictEqual(crossOrigin.status, 403);
	assert.ok(!clearsSession(crossOrigin));
	console.log("✓ POST /logout de outra origem → 403");

	const sameOrigin = await request(port, {
		method: "POST",
		path: "/logout",
		headers: { Origin: `http://127.0.0.1:${port}`, Host: `127.0.0.1:${port}` }
	});
	assert.strictEqual(sameOrigin.status, 303);
	assert.strictEqual(sameOrigin.headers.location, "/");
	assert.ok(clearsSession(sameOrigin), "POST /logout da própria origem limpa a sessão");
	console.log("✓ POST /logout da própria origem limpa a sessão");

	const auth = Buffer.from(`${botApi.apiUser}:${botApi.apiPassword}`).toString("base64");
	await new Promise((resolve, reject) => {
		const req = http.request({
			host: "127.0.0.1",
			port,
			path: "/qrcode-stream/bot-stop",
			headers: { Authorization: `Basic ${auth}`, Accept: "text/event-stream" }
		});
		req.on("response", (res) => {
			assert.strictEqual(res.statusCode, 200);
			res.on("data", () => {});
			res.on("error", () => {});
			resolve();
		});
		req.on("error", reject);
		req.end();
	});
	assert.strictEqual(sseClients.size, 1, "stream conectado");

	const started = Date.now();
	const result = await Promise.race([
		botApi.stop().then(() => "parou"),
		new Promise((resolve) => setTimeout(() => resolve("travou"), 5000))
	]);
	assert.strictEqual(result, "parou", "stop() deve terminar com stream conectado");
	console.log(`✓ stop() terminou em ${Date.now() - started}ms com stream conectado`);
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
