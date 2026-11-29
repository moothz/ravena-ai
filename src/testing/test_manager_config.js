/**
 * Prova da allowlist de configuração do gerente (rotas /qrcode-config/:botId da página /qrcode):
 * sem credencial é 401, o gerente de uma instância não lê nem escreve a outra, e campo fora da
 * allowlist é recusado sem tocar no bots.json. Números e nomes 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const path = require("path");
const fs = require("fs").promises;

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

		console.log("\n[7] blockRemovedores aparece na comunitária e na privada, ligado por padrão");
		const betaLeitura = await axios.get(`${base}/qrcode-config/ravena-beta`, admin);
		const gamaLeitura = await axios.get(`${base}/qrcode-config/ravena-gama`, admin);
		for (const leitura of [betaLeitura, gamaLeitura]) {
			assert(
				leitura.data.fields.some((f) => f.key === "blockRemovedores"),
				"campo na página"
			);
			assert.strictEqual(leitura.data.values.blockRemovedores, true, "sem o campo salvo, bane");
		}
		assert.strictEqual(removalPunishment(fakeGama), "full");
		const gamaDesligou = await axios.post(
			`${base}/qrcode-config/ravena-gama`,
			{ blockRemovedores: false },
			as("gestor-gama", "senha-gama-123")
		);
		assert.strictEqual(gamaDesligou.status, 200);
		assert.strictEqual(gamaDesligou.data.values.blockRemovedores, false);
		assert.strictEqual(
			(await readFixture()).find((b) => b.nome === "ravena-gama").blockRemovedores,
			false
		);
		assert.strictEqual(removalPunishment(fakeGama), "invites", "a punição segue o que foi salvo");
		console.log("✓ o gerente da privada desliga o bloqueio, fica salvo e a punição obedece");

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
