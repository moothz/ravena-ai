/**
 * Página /qrcode/:botId na BotAPI de verdade: o HTML não leva usuário nem senha (do gerente ou do
 * admin), as chamadas da página não põem credencial na URL e mandam um token curto no cabeçalho
 * Authorization, que só vale para esta instância e cai com a troca de senha. Instância sem usuário
 * e senha de gerente próprios recebe um aviso no lugar da página. Dados 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.BOTAPI_USER = "admin-teste";
process.env.BOTAPI_PASSWORD = "senha-admin-ficticia";

const assert = require("assert");
const vm = require("vm");
const { EventEmitter } = require("events");
const Database = require("../utils/Database");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");
const WhatsAppBotGo = require("../WhatsAppBotGo");
const { createInstancePageToken } = require("../BotAPI/middleware/auth");

const PORT = 5982;
const BASE = `http://127.0.0.1:${PORT}`;
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
const ADMIN = basic("admin-teste", "senha-admin-ficticia");
const GESTOR_A = basic("gestor-alfa", "senha-gestor-alfa");

function fakeBot(id, manager) {
	const bot = new FakeBot({ id, phoneNumber: "5511999990001" });
	if (manager) [bot.managementUser, bot.managementPW] = manager;
	bot.isConnected = false;
	bot._checkInstanceStatusAndConnect = async () => ({});
	bot.tryReconnect = async () => ({ status: "ok" });
	bot.recreateInstance = async () => [];
	bot.logout = async () => ({ status: "ok" });
	bot.apiClient = { get: async () => ({ data: [{ name: bot.instanceName }] }) };
	bot.addQRSseClient = (res) =>
		res.write(`data: ${JSON.stringify({ type: "qr_update", pairingCode: "ABCD-1234" })}\n\n`);
	bot.removeQRSseClient = () => {};
	bot.instanceName = id;
	return bot;
}

const segredos = (...pares) =>
	pares.flatMap(([u, p]) => [
		p,
		Buffer.from(`${u}:${p}`).toString("base64"),
		encodeURIComponent(`Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`)
	]);

function semSegredo(texto, lista, onde) {
	for (const s of lista) assert.ok(!texto.includes(s), `${onde} contém uma credencial`);
	assert.ok(!/[?&]auth=/.test(texto), `${onde} põe ?auth= numa URL`);
}

/** Roda o script da página com um DOM mínimo; fetch vai para a BotAPI e fica registrado. */
function abrirPagina(html) {
	const byId = new Map();
	class El {
		constructor() {
			this.style = {};
			this.classList = { add() {}, remove() {}, toggle() {} };
			this.textContent = "";
			this.value = "";
			this.children = [];
		}
		set id(v) {
			byId.set(v, this);
		}
		set innerHTML(_) {
			this.children = [];
		}
		appendChild(c) {
			this.children.push(c);
			return c;
		}
		setAttribute() {}
	}
	const body = html.slice(html.indexOf("<body>"), html.indexOf("<script>"));
	for (const [, id] of body.matchAll(/\sid="([^"]+)"/g)) new El().id = id;
	const pagina = { pedidos: [], recargas: 0 };
	const ctx = vm.createContext({
		document: { getElementById: (id) => byId.get(id) || null, createElement: () => new El() },
		window: { location: { reload: () => pagina.recargas++ } },
		fetch: async (url, opts = {}) => {
			pagina.pedidos.push({ url, method: opts.method || "GET", headers: opts.headers || {} });
			const res = await fetch(BASE + url, opts);
			pagina.ultimo = res.status;
			return res;
		},
		setInterval: () => 0,
		setTimeout: () => 0,
		confirm: () => true,
		TextDecoder
	});
	vm.runInContext(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")), ctx);
	pagina.fn = ctx;
	return pagina;
}

async function main() {
	Database.getInstance({ disableBackup: true, testMode: true });
	const alfa = fakeBot("rav-alfa", ["gestor-alfa", "senha-gestor-alfa"]);
	const beta = fakeBot("rav-beta", ["gestor-beta", "senha-gestor-beta"]);
	const semGestor = fakeBot("rav-sem-gestor", null);
	const real = new WhatsAppBotGo({
		id: "rav-real",
		phoneNumber: "5511999990009",
		whatsgoApiUrl: "http://127.0.0.1:9",
		whatsgoApiKey: "chave-ficticia",
		webhookHost: "127.0.0.1"
	});
	const botApi = new BotAPI({
		port: PORT,
		bots: [alfa, beta, semGestor, real],
		eventHandler: new EventEmitter()
	});
	await botApi.start();
	const todos = segredos(
		["gestor-alfa", "senha-gestor-alfa"],
		["admin-teste", "senha-admin-ficticia"]
	);

	try {
		for (const [quem, auth] of [
			["gerente", GESTOR_A],
			["admin", ADMIN]
		]) {
			const res = await fetch(`${BASE}/qrcode/rav-alfa`, { headers: { authorization: auth } });
			assert.strictEqual(res.status, 200, `${quem} abre a página`);
			semSegredo(await res.text(), todos, `página aberta pelo ${quem}`);
		}
		console.log("✓ a página não leva usuário nem senha, do gerente ou do admin");

		const pagina = abrirPagina(
			await (
				await fetch(`${BASE}/qrcode/rav-alfa`, { headers: { authorization: GESTOR_A } })
			).text()
		);
		const codigo = pagina.fn.document.getElementById("pairing-code");
		for (let i = 0; i < 100 && codigo.textContent !== "ABCD-1234"; i++)
			await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(codigo.textContent, "ABCD-1234", "o stream da página não chegou");
		await pagina.fn.checkStatus();
		await pagina.fn.tryReconnect();
		await pagina.fn.forceConnect();
		await pagina.fn.logoutBot();
		await pagina.fn.loadConfig();
		const caminhos = pagina.pedidos.map((p) => `${p.method} ${p.url.split("?")[0]}`);
		for (const esperado of [
			"GET /qrcode-stream/rav-alfa",
			"GET /qrcode-status/rav-alfa",
			"POST /reconnect/rav-alfa",
			"POST /qrcode-initconnect/rav-alfa",
			"POST /logout/rav-alfa",
			"GET /qrcode-config/rav-alfa"
		]) {
			assert.ok(caminhos.includes(esperado), `a página não chamou ${esperado}: ${caminhos}`);
		}
		for (const p of pagina.pedidos) {
			semSegredo(p.url, todos, `URL ${p.url}`);
			assert.match(p.headers.Authorization || "", /^Bearer \d+\.[0-9a-f]{64}$/);
		}
		assert.strictEqual(pagina.fn.document.getElementById("auth-notice").textContent, "");
		console.log("✓ as chamadas da página levam só o token no cabeçalho e funcionam");

		const token = pagina.pedidos[0].headers.Authorization;
		const pedir = (caminho, auth, opts = {}) =>
			fetch(BASE + caminho, { ...opts, headers: { authorization: auth, ...opts.headers } });
		assert.strictEqual((await pedir("/qrcode-status/rav-alfa", token)).status, 200);
		const stream = await pedir("/qrcode-stream/rav-alfa", token);
		assert.strictEqual(stream.status, 200);
		assert.match(stream.headers.get("content-type"), /text\/event-stream/);
		await stream.body.cancel();
		assert.strictEqual((await pedir("/qrcode-status/rav-beta", token)).status, 401);
		assert.strictEqual((await pedir("/api/bots", token)).status, 401);
		assert.strictEqual((await pedir("/qrcode-status/rav-alfa", "Bearer 1.abc")).status, 401);
		const agora = Date.now;
		Date.now = () => agora() - 16 * 60 * 1000;
		const vencido = createInstancePageToken(botApi, alfa);
		Date.now = agora;
		assert.strictEqual((await pedir("/qrcode-status/rav-alfa", `Bearer ${vencido}`)).status, 401);
		console.log("✓ o token só vale para esta instância, só nas rotas dela e por pouco tempo");

		alfa.managementPW = "senha-gestor-alfa-nova";
		assert.strictEqual((await pedir("/qrcode-status/rav-alfa", token)).status, 401);
		pagina.fn.checkStatus();
		const aviso = pagina.fn.document.getElementById("auth-notice");
		for (let i = 0; i < 100 && !aviso.textContent; i++) await new Promise((r) => setTimeout(r, 20));
		assert.notStrictEqual(aviso.textContent, "", "a página não avisou do acesso perdido");
		console.log("✓ trocar a senha do gerente derruba o token e a página pede login de novo");

		assert.strictEqual(
			real.managementUser,
			null,
			"instância sem gerente herdou o usuário do admin"
		);
		assert.strictEqual(real.managementPW, null, "instância sem gerente herdou a senha do admin");
		for (const id of ["rav-sem-gestor", "rav-real"]) {
			const res = await fetch(`${BASE}/qrcode/${id}`, { headers: { authorization: ADMIN } });
			const html = await res.text();
			assert.strictEqual(res.status, 403, `${id}: ${res.status}`);
			assert.ok(html.includes("usuário e senha de gerente próprios"), "faltou o aviso");
			assert.ok(!html.includes("<script"), "a página de aviso não tem script");
			semSegredo(html, todos, `aviso de ${id}`);
		}
		console.log("✓ instância sem gerente próprio mostra o aviso, sem página funcional");
	} finally {
		botApi.server.closeAllConnections();
		await botApi.stop();
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
