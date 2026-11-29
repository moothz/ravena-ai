/**
 * Prova da allowlist de configuração do gerente (rotas /qrcode-config/:botId da página /qrcode):
 * sem credencial é 401, o gerente de uma instância não lê nem escreve a outra, e campo fora da
 * allowlist é recusado sem tocar no bots.json. A página aberta segue autenticada depois de trocar
 * a senha e pede login de novo quando a credencial cai. Números e nomes 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const path = require("path");
const fs = require("fs").promises;
const vm = require("vm");

const FIXTURE = path.join(__dirname, "../../temp/bots-manager-config.json");
process.env.BOTS_JSON_PATH = FIXTURE;

const axios = require("axios");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { removalPunishment } = require("../utils/removalPunishment");

const TEST_PORT = 5998;

const ALFA = {
	nome: "ravena-alfa",
	numero: "5511999990001",
	enabled: true,
	managementUser: "gestor-alfa",
	managementPW: "senha-alfa-123",
	msgSuporte: "suporte antigo",
	delayMax: 2
};
const BETA = {
	nome: "ravena-beta",
	numero: "5511999990002",
	enabled: true,
	comunitario: true,
	managementUser: "gestor-beta",
	managementPW: "senha-beta-123"
};
const GAMA = {
	nome: "ravena-gama",
	numero: "5511999990003",
	enabled: true,
	privado: true,
	managementUser: "gestor-gama",
	managementPW: "senha-gama-123"
};

const as = (user, pass) => ({
	auth: { username: user, password: pass },
	validateStatus: () => true
});
const anon = { validateStatus: () => true };

const until = async (cond, ms = 3000) => {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("a página não chegou no estado esperado");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

function openPage(html, base) {
	const byId = new Map();
	class El {
		constructor(tag) {
			this.tagName = tag;
			this.children = [];
			this.style = {};
			this.classList = { add() {}, remove() {}, toggle() {} };
			this.textContent = "";
			this.value = "";
		}
		get id() {
			return this._id;
		}
		set id(value) {
			this._id = value;
			byId.set(value, this);
		}
		set innerHTML(_) {
			this.children = [];
		}
		appendChild(child) {
			this.children.push(child);
			return child;
		}
		setAttribute() {}
	}
	const body = html.slice(html.indexOf("<body>"), html.indexOf("<script>"));
	for (const [, id] of body.matchAll(/\sid="([^"]+)"/g)) new El("div").id = id;

	const page = { requests: [], reloads: 0, pendingTimers: [], byId };
	const context = vm.createContext({
		document: { getElementById: (id) => byId.get(id) || null, createElement: (tag) => new El(tag) },
		window: { location: { reload: () => page.reloads++ } },
		fetch: async (url, options) => {
			const res = await fetch(base + url, options);
			page.requests.push({ path: url.split("?")[0], status: res.status });
			return res;
		},
		EventSource: class {
			close() {}
		},
		setInterval: () => 0,
		clearInterval: () => {},
		setTimeout: (fn) => page.pendingTimers.push(fn),
		confirm: () => true,
		atob,
		btoa,
		TextEncoder
	});
	vm.runInContext(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")), context);
	page.fn = context;
	return page;
}

async function main() {
	console.log("=== CONFIGURAÇÃO DO GERENTE (/qrcode-config/:botId) ===");

	await fs.mkdir(path.dirname(FIXTURE), { recursive: true });
	await fs.writeFile(FIXTURE, JSON.stringify([ALFA, BETA, GAMA], null, 2), "utf8");

	const fakeAlfa = new FakeBot({
		id: "ravena-alfa",
		phoneNumber: "5511999990001",
		managementUser: "gestor-alfa",
		managementPW: "senha-alfa-123"
	});
	const fakeBeta = new FakeBot({
		id: "ravena-beta",
		phoneNumber: "5511999990002",
		comunitario: true,
		managementUser: "gestor-beta",
		managementPW: "senha-beta-123"
	});
	const fakeGama = new FakeBot({
		id: "ravena-gama",
		phoneNumber: "5511999990003",
		privado: true,
		managementUser: "gestor-gama",
		managementPW: "senha-gama-123"
	});
	[
		[fakeAlfa, "alfa"],
		[fakeBeta, "beta"],
		[fakeGama, "gama"]
	].forEach(([bot, nome]) => {
		bot.managementUser = `gestor-${nome}`;
		bot.managementPW = `senha-${nome}-123`;
	});

	const botApi = new BotAPI({
		port: TEST_PORT,
		bots: [fakeAlfa, fakeBeta, fakeGama],
		eventHandler: new EventHandler()
	});
	await botApi.start();
	const base = `http://localhost:${TEST_PORT}`;
	const gestorAlfa = as("gestor-alfa", "senha-alfa-123");
	const admin = as(botApi.apiUser, botApi.apiPassword);
	const readFixture = async () => JSON.parse(await fs.readFile(FIXTURE, "utf8"));

	try {
		console.log("\n[1] Sem credencial: 401");
		assert.strictEqual((await axios.get(`${base}/qrcode-config/ravena-alfa`, anon)).status, 401);
		assert.strictEqual(
			(await axios.post(`${base}/qrcode-config/ravena-alfa`, { ignorePV: true }, anon)).status,
			401
		);
		console.log("✓ GET e POST sem credencial respondem 401");

		console.log("\n[2] Gerente da alfa na instância da beta: 401");
		assert.strictEqual(
			(await axios.get(`${base}/qrcode-config/ravena-beta`, gestorAlfa)).status,
			401
		);
		assert.strictEqual(
			(await axios.post(`${base}/qrcode-config/ravena-beta`, { ignorePV: true }, gestorAlfa))
				.status,
			401
		);
		const betaAfterIntrusao = (await readFixture()).find((b) => b.nome === "ravena-beta");
		assert.strictEqual(betaAfterIntrusao.ignorePV, undefined, "Nada foi escrito na instância beta");
		console.log("✓ o gerente da alfa não lê nem escreve a beta, e a beta continua igual");

		console.log("\n[3] O próprio gerente e o admin geral leem a config");
		const leituraAlfa = await axios.get(`${base}/qrcode-config/ravena-alfa`, gestorAlfa);
		assert.strictEqual(leituraAlfa.status, 200);
		assert.strictEqual(leituraAlfa.data.bot.nome, "ravena-alfa");
		assert.strictEqual(leituraAlfa.data.values.msgSuporte, "suporte antigo");
		assert.strictEqual(
			leituraAlfa.data.values.managementPW,
			"",
			"a senha atual nunca sai na leitura"
		);
		const chavesAlfa = new Set(leituraAlfa.data.fields.map((f) => f.key));
		for (const proibida of ["vip", "comunitario", "privado", "nome", "numero", "managementUser"]) {
			assert(!chavesAlfa.has(proibida), `campo '${proibida}' não está na allowlist`);
		}
		assert.strictEqual((await axios.get(`${base}/qrcode-config/ravena-beta`, admin)).status, 200);
		console.log("✓ GET devolve a allowlist da instância (sem senha, sem campos de outros)");

		console.log("\n[4] Seções de ravena privada só aparecem para ravena privada");
		const keysGama = new Set(
			(await axios.get(`${base}/qrcode-config/ravena-gama`, admin)).data.fields.map((f) => f.key)
		);
		for (const chave of ["aiPersonality", "ignoreInvites", "grupoLogs"]) {
			assert(keysGama.has(chave), `'${chave}' deve estar liberada para ravena privada`);
			assert(!chavesAlfa.has(chave), `'${chave}' não pode estar liberada para instância pública`);
		}
		assert.strictEqual(
			(await axios.post(`${base}/qrcode-config/ravena-alfa`, { aiPersonality: "x" }, gestorAlfa))
				.status,
			400
		);
		console.log("✓ campo de ravena privada é recusado em instância pública");

		console.log("\n[5] Campo fora da allowlist é recusado e nada muda no bots.json");
		const antes = await readFixture();
		const recusado = await axios.post(
			`${base}/qrcode-config/ravena-alfa`,
			{ vip: true },
			gestorAlfa
		);
		assert.strictEqual(recusado.status, 400);
		assert.strictEqual(recusado.data.reason, "field_not_allowed");
		assert.deepStrictEqual(await readFixture(), antes, "bots.json intocado na recusa");
		const valorInvalido = await axios.post(
			`${base}/qrcode-config/ravena-alfa`,
			{ ratelimit: 9999 },
			gestorAlfa
		);
		assert.strictEqual(valorInvalido.status, 400);
		assert.strictEqual(valorInvalido.data.reason, "invalid_value");
		const vazio = await axios.post(`${base}/qrcode-config/ravena-alfa`, {}, gestorAlfa);
		assert.strictEqual(vazio.status, 400);
		assert.strictEqual(vazio.data.reason, "empty_patch");
		const formulario = await axios.post(
			`${base}/qrcode-config/ravena-alfa`,
			new URLSearchParams({ managementPW: "senha-de-outro-site" }).toString(),
			{ ...gestorAlfa, headers: { "Content-Type": "application/x-www-form-urlencoded" } }
		);
		assert.strictEqual(formulario.status, 400, "formulário de outro site não troca a senha");
		assert.strictEqual(formulario.data.reason, "invalid_body");
		assert.deepStrictEqual(await readFixture(), antes, "bots.json intocado nas recusas");
		console.log("✓ field_not_allowed, invalid_value e empty_patch recusados sem gravar");

		console.log("\n[6] Patch válido grava no bots.json e sincroniza a instância ao vivo");
		const salvo = await axios.post(
			`${base}/qrcode-config/ravena-alfa`,
			{ blockRemovedores: false, msgSuporte: "suporte novo", delayMax: 1.5, ignorePV: true },
			gestorAlfa
		);
		assert.strictEqual(salvo.status, 200);
		assert.strictEqual(salvo.data.values.blockRemovedores, false);
		const alfaSalva = (await readFixture()).find((b) => b.nome === "ravena-alfa");
		assert.strictEqual(alfaSalva.blockRemovedores, false);
		assert.strictEqual(alfaSalva.msgSuporte, "suporte novo");
		assert.strictEqual(alfaSalva.delayMax, 1.5);
		assert.strictEqual(alfaSalva.vip, undefined, "campo recusado não entrou");
		assert.strictEqual(fakeAlfa.blockRemovedores, false, "sincronizado em memória sem restart");
		assert.strictEqual(fakeAlfa.supportMsg, "suporte novo");
		assert.strictEqual(fakeAlfa.ignorePV, true);
		console.log("✓ salvo no arquivo e aplicado na instância em tempo real");

		console.log(
			"\n[7] blockRemovedores aparece na comunitária e na privada, ligado por padrão só na comunitária"
		);
		const betaLeitura = await axios.get(`${base}/qrcode-config/ravena-beta`, admin);
		const gamaLeitura = await axios.get(`${base}/qrcode-config/ravena-gama`, admin);
		for (const leitura of [betaLeitura, gamaLeitura]) {
			assert(
				leitura.data.fields.some((f) => f.key === "blockRemovedores"),
				"campo na página"
			);
		}
		assert.strictEqual(
			betaLeitura.data.values.blockRemovedores,
			true,
			"comunitária sem o campo salvo bane"
		);
		assert.strictEqual(
			gamaLeitura.data.values.blockRemovedores,
			false,
			"privada sem o campo salvo não bane"
		);
		assert.strictEqual(removalPunishment(fakeGama), "none");
		const gamaLigou = await axios.post(
			`${base}/qrcode-config/ravena-gama`,
			{ blockRemovedores: true },
			as("gestor-gama", "senha-gama-123")
		);
		assert.strictEqual(gamaLigou.status, 200);
		assert.strictEqual(gamaLigou.data.values.blockRemovedores, true);
		assert.strictEqual(
			(await readFixture()).find((b) => b.nome === "ravena-gama").blockRemovedores,
			true
		);
		assert.strictEqual(removalPunishment(fakeGama), "full", "a punição segue o que foi salvo");
		console.log("✓ o gerente da privada liga o bloqueio, fica salvo e a punição obedece");

		console.log("\n[8] Trocar a senha da página pela página passa a valer na hora");
		const trocou = await axios.post(
			`${base}/qrcode-config/ravena-alfa`,
			{ managementPW: "nova-senha-alfa" },
			gestorAlfa
		);
		assert.strictEqual(trocou.status, 200);
		assert.strictEqual(
			(await readFixture()).find((b) => b.nome === "ravena-alfa").managementPW,
			"nova-senha-alfa"
		);
		assert.strictEqual(
			(await axios.get(`${base}/qrcode-config/ravena-alfa`, as("gestor-alfa", "nova-senha-alfa")))
				.status,
			200
		);
		assert.strictEqual(
			(await axios.get(`${base}/qrcode-config/ravena-alfa`, as("gestor-alfa", "senha-alfa-123")))
				.status,
			401
		);
		console.log("✓ a senha nova autentica; a antiga não vale mais");

		console.log("\n[9] A página aberta continua autenticada depois de trocar a senha");
		const tela = await axios.get(`${base}/qrcode/ravena-beta`, as("gestor-beta", "senha-beta-123"));
		assert.strictEqual(tela.status, 200);
		fakeBeta._checkInstanceStatusAndConnect = async () => ({});
		const page = openPage(tela.data, base);
		await until(() => page.byId.has("cfg-managementPW"));
		page.byId.get("cfg-managementPW").value = "senha-beta-nova-1";
		await page.fn.saveConfig();
		assert.strictEqual(
			(await readFixture()).find((b) => b.nome === "ravena-beta").managementPW,
			"senha-beta-nova-1"
		);
		page.requests.length = 0;
		await page.fn.loadConfig();
		await page.fn.checkStatus();
		assert.deepStrictEqual(
			page.requests.map((r) => `${r.path} ${r.status}`),
			["/qrcode-config/ravena-beta 200", "/qrcode-status/ravena-beta 200"],
			"depois de salvar, a página já manda a senha nova"
		);
		assert.strictEqual(page.byId.get("auth-notice").textContent, "");
		assert.strictEqual(page.reloads, 0);
		console.log("✓ a página troca a credencial na hora e não leva 401");

		console.log("\n[10] Credencial derrubada por fora: aviso e login de novo");
		await axios.post(
			`${base}/qrcode-config/ravena-beta`,
			{ managementPW: "senha-beta-outra" },
			admin
		);
		page.fn.checkStatus();
		await until(() => page.byId.get("auth-notice").textContent !== "");
		assert.strictEqual(page.reloads, 0, "o aviso aparece antes de recarregar");
		page.pendingTimers.forEach((fn) => fn());
		assert.strictEqual(page.reloads, 1, "a página recarrega para o navegador pedir o login");
		console.log("✓ 401 mostra o aviso e força um login novo");

		console.log("\n=== TODOS OS TESTES DA CONFIG DO GERENTE PASSARAM ===");
	} finally {
		await fs.rm(FIXTURE, { force: true });
		await botApi.stop();
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
