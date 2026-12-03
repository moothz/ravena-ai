process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const express = require("express");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");

const waBot = new FakeBot({ id: "bot-wa" });
const tgBot = new FakeBot({ id: "bot-tg", useTelegram: true });

const AccountModule = require("../services/AccountService");
const {
	AccountService,
	AccountError,
	hashPassword,
	verifyPassword,
	SESSION_TTL_MS,
	CODE_TTL_MS,
	FAILS_PER_USERNAME
} = AccountModule;
const { registerAccountRoutes, COOKIE, clientIp } = require("../BotAPI/routes/accountRoutes");

const WA = "5511999990001";
const WA2 = "5511999990002";
const TG = "700000001";

let clock = Date.parse("2026-11-30T12:00:00Z");
const linkCalls = [];
const linkMap = new Map();
const linkService = {
	linkDirect: async (platform, platformId, wa) => {
		linkCalls.push(["link", platform, platformId, wa]);
		for (const [key, value] of linkMap)
			if (key.startsWith(`${platform}:`) && value === wa) linkMap.delete(key);
		linkMap.set(`${platform}:${platformId}`, wa);
	},
	unlink: async (platform, platformId) => {
		linkCalls.push(["unlink", platform, platformId]);
		linkMap.delete(`${platform}:${platformId}`);
	},
	getLinkedWhatsApp: (platform, platformId) => linkMap.get(`${platform}:${platformId}`) || null,
	getAllLinksForWhatsApp: (wa) => {
		const found = { telegram: null, discord: null };
		for (const [key, value] of linkMap)
			if (value === wa) found[key.split(":")[0]] = key.split(":")[1];
		return found;
	}
};
const BetterSqlite = require("better-sqlite3");
const memory = new BetterSqlite(":memory:");
const memoryDatabase = {
	getSQLiteDb: (name, schema) => memory.exec(schema),
	dbRun: async (name, sql, params = []) => memory.prepare(sql).run(...params),
	dbGet: async (name, sql, params = []) => memory.prepare(sql).get(...params),
	dbAll: async (name, sql, params = []) => memory.prepare(sql).all(...params)
};
const bonusCalls = [];
const bonusGranter = async (payload) => {
	bonusCalls.push(payload);
};
const service = new AccountService({
	database: memoryDatabase,
	linkService,
	now: () => clock,
	bonusGranter
});

const withCode = async (platform, platformId) =>
	(await service.createCode(platform, platformId)).code;

const rejects = (promise, reason) =>
	assert.rejects(promise, (err) => err instanceof AccountError && err.reason === reason);

async function testPasswords() {
	const stored = await hashPassword("senha-forte-1");
	assert.match(stored, /^scrypt\$16384\$8\$1\$/);
	assert.ok(!stored.includes("senha-forte-1"));
	assert.strictEqual(await verifyPassword("senha-forte-1", stored), true);
	assert.strictEqual(await verifyPassword("senha-forte-2", stored), false);
	assert.notStrictEqual(await hashPassword("senha-forte-1"), stored, "cada hash tem seu sal");
	console.log("OK: senha guardada com scrypt e sal");
}

async function testRegisterAndLogin() {
	await rejects(
		service.register({ username: "sem_vinculo", password: "senha-sem-vinculo" }),
		"identity_required"
	);
	const ana = await service.register({
		username: "Ana_01",
		password: "senha-da-ana",
		code: await withCode("whatsapp", "5511999990010")
	});
	assert.strictEqual(ana.username, "ana_01");
	await rejects(
		service.register({
			username: "ana_01",
			password: "outra-senha",
			code: await withCode("whatsapp", "5511999990011")
		}),
		"username_taken"
	);
	await rejects(service.register({ username: "ab", password: "senha-da-ana" }), "invalid_username");
	await rejects(
		service.register({ username: "com espaço", password: "senha-da-ana" }),
		"invalid_username"
	);
	await rejects(
		service.register({ username: "ravena", password: "senha-da-ana" }),
		"reserved_username"
	);
	await rejects(service.register({ username: "beto", password: "curta" }), "weak_password");

	const ok = await service.login({ username: "ANA_01", password: "senha-da-ana", ip: "10.0.0.1" });
	assert.strictEqual(ok.accountId, ana.accountId);
	await rejects(
		service.login({ username: "ana_01", password: "errada!!", ip: "10.0.0.1" }),
		"bad_credentials"
	);
	await rejects(
		service.login({ username: "ninguem", password: "qualquer-uma", ip: "10.0.0.1" }),
		"bad_credentials"
	);

	for (let i = 1; i < FAILS_PER_USERNAME; i++) {
		await rejects(
			service.login({ username: "ana_01", password: "errada!!", ip: `10.0.1.${i}` }),
			"bad_credentials"
		);
	}
	await rejects(
		service.login({ username: "ana_01", password: "senha-da-ana", ip: "10.0.0.9" }),
		"rate_limit"
	);
	clock += 15 * 60 * 1000 + 1;
	assert.ok(await service.login({ username: "ana_01", password: "senha-da-ana", ip: "10.0.0.9" }));
	console.log("OK: cadastro, login e limite de tentativas por usuário");
}

async function testCodesAndIdentities() {
	const waCode = await service.createCode("whatsapp", `${WA}@s.whatsapp.net`);
	assert.strictEqual(waCode.username, null);
	assert.ok(waCode.code.length >= 20);
	const peek = await service.peekCode(waCode.code);
	assert.deepStrictEqual([peek.platform, peek.platformId, peek.account], ["whatsapp", WA, null]);

	const bia = await service.register({
		username: "bia",
		password: "senha-da-bia",
		code: waCode.code
	});
	assert.deepStrictEqual(
		(await service.identities(bia.accountId)).map((i) => [i.platform, i.platformId]),
		[["whatsapp", WA]]
	);
	assert.strictEqual(await service.peekCode(waCode.code), null, "código é de uso único");
	await rejects(
		service.register({ username: "bia2", password: "senha-da-bia", code: waCode.code }),
		"invalid_code"
	);

	const again = await service.createCode("whatsapp", WA);
	assert.strictEqual(again.username, "bia", "o !hub já sabe de quem é o número");
	await rejects(
		service.register({ username: "intrusa", password: "senha-da-intrusa", code: again.code }),
		"identity_taken"
	);

	const tgCode = await service.createCode("telegram", TG);
	linkCalls.length = 0;
	await service.login({
		username: "bia",
		password: "senha-da-bia",
		code: tgCode.code,
		ip: "10.0.0.2"
	});
	assert.deepStrictEqual(
		linkCalls,
		[["link", "telegram", TG, WA]],
		"Telegram passa a valer como o WhatsApp nos jogos"
	);

	const expiring = await service.createCode("whatsapp", WA2);
	clock += CODE_TTL_MS + 1;
	assert.strictEqual(await service.peekCode(expiring.code), null, "código vence em 10 minutos");

	linkCalls.length = 0;
	assert.strictEqual(await service.detachIdentity(bia.accountId, "telegram"), true);
	assert.deepStrictEqual(linkCalls, [["unlink", "telegram", TG]]);
	assert.strictEqual(await service.detachIdentity(bia.accountId, "telegram"), false);
	await rejects(service.detachIdentity(bia.accountId, "whatsapp"), "last_identity");
	console.log("OK: códigos de uso único, vínculo entre plataformas e desvínculo");
	return bia;
}

async function testSessionsAndReset(bia) {
	const s1 = await service.createSession(bia.accountId);
	const s2 = await service.createSession(bia.accountId);
	assert.strictEqual((await service.sessionAccount(s1.token)).username, "bia");
	assert.strictEqual(await service.sessionAccount("token-inventado"), null);

	const code = await service.createCode("whatsapp", WA);
	await service.resetPassword({ code: code.code, password: "nova-senha-bia" });
	assert.strictEqual(
		await service.sessionAccount(s1.token),
		null,
		"trocar a senha derruba as sessões"
	);
	assert.strictEqual(await service.sessionAccount(s2.token), null);
	await rejects(
		service.login({ username: "bia", password: "senha-da-bia", ip: "10.0.0.3" }),
		"bad_credentials"
	);
	assert.ok(await service.login({ username: "bia", password: "nova-senha-bia", ip: "10.0.0.3" }));

	const orphan = await service.createCode("whatsapp", WA2);
	await rejects(
		service.resetPassword({ code: orphan.code, password: "qualquer-senha" }),
		"no_account"
	);

	await service.changePassword(bia.accountId, {
		current: "nova-senha-bia",
		next: "terceira-senha"
	});
	await rejects(
		service.changePassword(bia.accountId, { current: "errada!!", next: "quarta-senha" }),
		"bad_credentials"
	);

	const s3 = await service.createSession(bia.accountId);
	clock += SESSION_TTL_MS + 1;
	assert.strictEqual(await service.sessionAccount(s3.token), null, "sessão vence sem uso");
	const s4 = await service.createSession(bia.accountId);
	await service.destroySession(s4.token);
	assert.strictEqual(await service.sessionAccount(s4.token), null);
	console.log("OK: sessões, recuperação e troca de senha");
}

async function testRoutes() {
	const app = express();
	app.set("trust proxy", true);
	app.use(express.json());
	const pass = (req, res, next) => next();
	registerAccountRoutes(
		{
			app,
			strictLimiter: pass,
			generalLimiter: pass,
			logger: { error: () => {}, info: () => {}, warn: () => {} }
		},
		{ service }
	);
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = (path, body, headers = {}) =>
		fetch(`${base}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body)
		});
	try {
		const code = (await service.createCode("whatsapp", WA2)).code;
		const claim = await (await post("/api/account/claim", { code })).json();
		assert.deepStrictEqual(claim, { valid: true, platform: "whatsapp", username: null });

		const created = await post("/api/account/register", {
			username: "caio",
			password: "senha-do-caio",
			code
		});
		assert.strictEqual(created.status, 200);
		const cookie = created.headers.get("set-cookie");
		assert.match(
			cookie,
			new RegExp(`^${COOKIE}=[^;]+; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax`)
		);
		const session = cookie.split(";")[0];

		const meRes = await fetch(`${base}/api/account/me`, { headers: { Cookie: session } });
		const me = await meRes.json();
		assert.strictEqual(me.username, "caio");
		assert.deepStrictEqual(
			me.identities.map((i) => [i.platform, i.label]),
			[["whatsapp", "final 0002"]]
		);
		assert.ok(!JSON.stringify(me).includes(WA2), "o número inteiro nunca sai na resposta");
		assert.strictEqual(meRes.headers.get("cache-control"), "no-store");

		assert.strictEqual((await fetch(`${base}/api/account/me`)).status, 401);

		const cross = await post(
			"/api/account/login",
			{ username: "caio", password: "senha-do-caio" },
			{ "Sec-Fetch-Site": "cross-site" }
		);
		assert.strictEqual(cross.status, 403, "login vindo de outro site é recusado");
		const form = await fetch(`${base}/api/account/login`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: "username=caio"
		});
		assert.strictEqual(form.status, 415);

		const wrong = await post("/api/account/login", { username: "caio", password: "errada!!!" });
		assert.strictEqual(wrong.status, 401);
		assert.strictEqual((await wrong.json()).message, "Usuário ou senha incorretos.");

		const out = await post("/api/account/logout", {}, { Cookie: session });
		assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
		assert.strictEqual(
			(await fetch(`${base}/api/account/me`, { headers: { Cookie: session } })).status,
			401
		);

		const page = await fetch(`${base}/hub/entrar`);
		assert.strictEqual(page.status, 200);
		assert.match(await page.text(), /\/hub\/hub\.js/);
		assert.strictEqual(page.headers.get("referrer-policy"), "no-referrer");
		console.log("OK: rotas de conta com cookie HttpOnly, origem e JSON conferidos");
	} finally {
		server.close();
	}
}

async function testHubCommand() {
	const original = AccountModule.getInstance;
	AccountModule.getInstance = () => service;
	try {
		const { hubCommand } = require("../functions/HubCommands");
		const pv = await hubCommand(
			waBot,
			createMessage({ content: "!hub", author: `${WA}@s.whatsapp.net`, group: null })
		);
		assert.strictEqual(pv.chatId, `${WA}@s.whatsapp.net`);
		assert.match(pv.content, /\/hub\/entrar#c=[A-Za-z0-9_-]{20,}/);
		assert.match(pv.content, /@bia/, "quem já tem conta vê o próprio usuário");
		const code = pv.content.match(/#c=([A-Za-z0-9_-]+)/)[1];
		assert.strictEqual((await service.peekCode(code)).platformId, WA);

		const tgGroup = await hubCommand(
			tgBot,
			createMessage({ content: "/hub", author: TG, platformAuthor: TG, group: "-100123" })
		);
		assert.doesNotMatch(tgGroup.content, /hub\/entrar/, "no grupo do Telegram o link não aparece");

		const tgPv = await hubCommand(
			tgBot,
			createMessage({ content: "/hub", author: TG, platformAuthor: TG, group: null })
		);
		const tgCode = tgPv.content.match(/#c=([A-Za-z0-9_-]+)/)[1];
		assert.strictEqual((await service.peekCode(tgCode)).platform, "telegram");
		console.log("OK: !hub manda o link pessoal só no privado");
	} finally {
		AccountModule.getInstance = original;
	}
}

async function testVincularIsHubLink() {
	const WA_E = "5511999990020";
	const TG_E = "700000020";
	const DC_E = "800000020";
	linkMap.set(`telegram:${TG_E}`, WA_E);
	const edu = await service.register({
		username: "edu",
		password: "senha-do-edu",
		code: await withCode("whatsapp", WA_E)
	});
	const mine = async (id) =>
		(await service.identities(id)).map((i) => `${i.platform}:${i.platformId}`).sort();
	assert.deepStrictEqual(
		await mine(edu.accountId),
		[`telegram:${TG_E}`, `whatsapp:${WA_E}`],
		"o Telegram do !vincular entra na conta junto com o WhatsApp"
	);

	linkMap.set(`discord:${DC_E}`, WA_E);
	const viaDiscord = await service.createCode("discord", DC_E);
	assert.strictEqual(viaDiscord.username, "edu", "o !hub no Discord vinculado acha a conta");

	const TG_F = "700000021";
	const WA_F = "5511999990021";
	const fabi = await service.register({
		username: "fabi",
		password: "senha-da-fabi",
		code: await withCode("telegram", TG_F)
	});
	assert.deepStrictEqual(await mine(fabi.accountId), [`telegram:${TG_F}`]);
	linkMap.set(`telegram:${TG_F}`, WA_F);
	assert.strictEqual(await service.onPlatformLinked("telegram", TG_F, WA_F), "fabi");
	assert.deepStrictEqual(
		await mine(fabi.accountId),
		[`telegram:${TG_F}`, `whatsapp:${WA_F}`],
		"!vincular depois da conta leva o WhatsApp para ela"
	);

	linkMap.set(`telegram:${TG_F}`, WA_E);
	assert.strictEqual(await service.onPlatformLinked("telegram", TG_F, WA_E), "edu");
	assert.deepStrictEqual(await mine(fabi.accountId), [`whatsapp:${WA_F}`]);
	assert.ok((await mine(edu.accountId)).includes(`telegram:${TG_F}`));

	linkMap.delete(`telegram:${TG_F}`);
	await service.onPlatformUnlinked("telegram", TG_F);
	assert.deepStrictEqual(
		await mine(edu.accountId),
		[`discord:${DC_E}`, `whatsapp:${WA_E}`],
		"!desvincular tira da conta"
	);
	assert.strictEqual(
		await service.onPlatformLinked("telegram", "700000099", "5511999990099"),
		null
	);
	console.log("OK: vínculo do hub e do !vincular são o mesmo");
	return { edu, fabi };
}

async function testAccessIps({ edu, fabi }) {
	assert.strictEqual(clientIp({ get: () => "203.0.113.7", ip: "172.16.0.1" }), "203.0.113.7");
	assert.strictEqual(clientIp({ get: () => "forjado", ip: "172.16.0.1" }), "172.16.0.1");
	assert.strictEqual(clientIp({ get: () => "", ip: "172.16.0.1" }), "172.16.0.1");

	await service.noteAccess(edu.accountId, "203.0.113.7");
	await service.noteAccess(edu.accountId, "203.0.113.7");
	await service.noteAccess(fabi.accountId, "203.0.113.7");
	await service.noteAccess(fabi.accountId, "198.51.100.4");
	const shared = await service.sharedIps();
	assert.deepStrictEqual(
		shared.map((s) => [s.ip, s.accounts.map((a) => a.username).sort()]),
		[["203.0.113.7", ["edu", "fabi"]]]
	);
	assert.strictEqual(
		shared[0].accounts.find((a) => a.username === "edu").hits,
		1,
		"acesso repetido em 10 minutos não conta de novo"
	);
	clock += 181 * 24 * 60 * 60 * 1000;
	assert.deepStrictEqual(await service.sharedIps(), [], "IP sai depois de 180 dias");
	console.log("OK: IP de acesso por conta, com Cloudflare e prazo de guarda");
}

async function testLinkServiceRefactor() {
	const AccountLinkService = require("../services/AccountLinkService");
	const links = new AccountLinkService({ database: memoryDatabase });
	await links.loadCache();
	const code = await links.createLinkCode(WA);
	const result = await links.linkAccount(code, "telegram", "700000009");
	assert.strictEqual(result.success, true);
	assert.strictEqual(links.getLinkedWhatsApp("telegram", "700000009"), WA);
	assert.strictEqual(
		(await links.linkAccount(code, "telegram", "700000010")).error,
		"invalid_code",
		"!vincular segue de uso único"
	);

	assert.strictEqual(await links.linkDirect("discord", "800000001", `${WA}@s.whatsapp.net`), true);
	assert.strictEqual(links.getLinkedPlatformUser("discord", WA), "800000001");
	await links.linkDirect("discord", "800000002", WA);
	assert.strictEqual(
		links.getLinkedWhatsApp("discord", "800000001"),
		null,
		"trocar o Discord tira o antigo do cache"
	);
	const reloaded = new AccountLinkService({ database: memoryDatabase });
	await reloaded.loadCache();
	assert.strictEqual(
		reloaded.getLinkedWhatsApp("discord", "800000002"),
		WA,
		"vínculo gravado no banco"
	);
	console.log("OK: AccountLinkService segue igual no !vincular e grava o linkDirect");
}

async function testRegistrationBonus() {
	bonusCalls.length = 0;
	const ipA = "198.51.100.42";
	const ipB = "198.51.100.99";

	const first = await service.register({
		username: "bonus_um",
		password: "senha-forte-1",
		code: await withCode("whatsapp", "5511900000001"),
		ip: ipA
	});
	assert.strictEqual(first.registrationBonus.granted, true);
	assert.deepStrictEqual(first.registrationBonus.bonus, {
		runas: 10000,
		slotsCoins: 50,
		baits: 50
	});
	assert.strictEqual(bonusCalls.length, 1);
	assert.strictEqual(bonusCalls[0].userId, "5511900000001");

	// Segunda conta no mesmo IP não recebe bônus (anti multi-account)
	const multi = await service.register({
		username: "bonus_multi",
		password: "senha-forte-1",
		code: await withCode("whatsapp", "5511900000002"),
		ip: ipA
	});
	assert.strictEqual(multi.registrationBonus.granted, false);
	assert.strictEqual(multi.registrationBonus.reason, "multiaccount_ip");
	assert.strictEqual(bonusCalls.length, 1);

	// Terceira conta em outro IP recebe normalmente
	const other = await service.register({
		username: "bonus_outro",
		password: "senha-forte-1",
		code: await withCode("whatsapp", "5511900000003"),
		ip: ipB
	});
	assert.strictEqual(other.registrationBonus.granted, true);
	assert.strictEqual(bonusCalls.length, 2);
	console.log("OK: bônus de cadastro concedido uma vez e bloqueado por IP em multi-account");
}

async function main() {
	await testPasswords();
	await testRegisterAndLogin();
	const bia = await testCodesAndIdentities();
	await testSessionsAndReset(bia);
	await testRoutes();
	await testHubCommand();
	await testAccessIps(await testVincularIsHubLink());
	await testLinkServiceRefactor();
	await testRegistrationBonus();
	console.log("\nTodos os testes de contas passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
