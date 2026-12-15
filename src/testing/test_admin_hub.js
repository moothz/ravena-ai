// src/testing/test_admin_hub.js
// Aba Pessoas → Hub do /admin: AccountService.admin* (lista, números, ficha, renomear, senha,
// sessões, desvincular) e as rotas /api/admin/hub/*. Dados sintéticos, banco em memória.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const express = require("express");
const BetterSqlite = require("better-sqlite3");
const { AccountService, AccountError } = require("../services/AccountService");
const { registerAdminHubRoutes } = require("../BotAPI/routes/adminRoutes");

const WA1 = "5511999990001";
const WA2 = "5511999990002";
const TG1 = "700000001";

function fixture() {
	const conn = new BetterSqlite(":memory:");
	const database = {
		getSQLiteDb: (name, schema) => conn.exec(schema),
		dbRun: async (name, sql, params = []) => conn.prepare(sql).run(...params),
		dbGet: async (name, sql, params = []) => conn.prepare(sql).get(...params),
		dbAll: async (name, sql, params = []) => conn.prepare(sql).all(...params)
	};
	const linkService = {
		linkDirect: async () => {},
		unlink: async () => {},
		unlinkWhatsApp: async () => {},
		getLinkedWhatsApp: () => null,
		getAllLinksForWhatsApp: () => ({})
	};
	const clock = { now: Date.parse("2026-11-30T15:00:00Z") };
	const accounts = new AccountService({ database, linkService, now: () => clock.now });
	return { accounts, clock };
}

async function create(accounts, username, platform, id) {
	const { code } = await accounts.createCode(platform, id);
	return (await accounts.register({ username, password: `senha-${username}`, code })).accountId;
}

async function testService() {
	const { accounts, clock } = fixture();
	const DAY = 24 * 60 * 60 * 1000;
	const a = await create(accounts, "ana", "whatsapp", WA1);
	clock.now += 2 * DAY;
	const b = await create(accounts, "bia", "whatsapp", WA2);
	await accounts.login({
		username: "bia",
		password: "senha-bia",
		code: (await accounts.createCode("telegram", TG1)).code
	});

	const list = await accounts.adminList();
	assert.strictEqual(list.total, 2);
	assert.strictEqual(list.items[0].username, "bia", "mais recente primeiro");
	assert.deepStrictEqual(list.items[0].identities.map((i) => i.platform).sort(), [
		"telegram",
		"whatsapp"
	]);
	assert.strictEqual((await accounts.adminList({ q: "an" })).total, 1);
	assert.strictEqual((await accounts.adminList({ q: WA2 })).items[0].username, "bia");
	assert.strictEqual((await accounts.adminList({ q: "%" })).total, 0, "% não é curinga");
	assert.strictEqual((await accounts.adminList({ limit: 1, offset: 1 })).items[0].username, "ana");

	// Multiaccount: IP usado por mais de uma conta (IPs de documentação, sintéticos)
	await accounts.noteAccess(a, "198.51.100.7");
	await accounts.noteAccess(b, "198.51.100.7");
	await accounts.noteAccess(a, "203.0.113.5");
	const flagged = await accounts.adminList();
	const byName = Object.fromEntries(flagged.items.map((i) => [i.username, i]));
	assert.deepStrictEqual(byName.ana.sharedIps, [{ ip: "198.51.100.7", accounts: 2 }]);
	assert.deepStrictEqual(byName.bia.sharedIps, [{ ip: "198.51.100.7", accounts: 2 }]);
	const byIp = await accounts.adminList({ q: "198.51.100.7" });
	assert.deepStrictEqual(byIp.items.map((i) => i.username).sort(), ["ana", "bia"]);
	assert.strictEqual(
		(await accounts.adminList({ q: "203.0.113.5" })).total,
		1,
		"IP só de uma conta"
	);
	assert.strictEqual((await accounts.adminList({ q: "198.51.100" })).total, 0, "IP é busca exata");

	const stats = await accounts.adminStats(7);
	assert.strictEqual(stats.total, 2);
	assert.strictEqual(stats.createdLast24h, 1);
	assert.strictEqual(stats.createdLast7d, 2);
	assert.strictEqual(stats.perPlatform.whatsapp, 2);
	assert.strictEqual(stats.perPlatform.telegram, 1);
	assert.strictEqual(stats.perPlatform.discord, 0);
	assert.strictEqual(stats.multiPlatform, 1);
	assert.strictEqual(stats.daily.length, 7);
	assert.strictEqual(
		stats.daily.reduce((s, d) => s + d.count, 0),
		2
	);

	const detail = await accounts.adminAccount(b);
	assert.strictEqual(detail.username, "bia");
	assert.strictEqual(detail.identities.length, 2);
	assert.strictEqual(await accounts.adminAccount("nao-existe"), null);

	await assert.rejects(
		accounts.adminRename(a, "bia"),
		(e) => e instanceof AccountError && e.reason === "username_taken"
	);
	await assert.rejects(
		accounts.adminRename(a, "admin"),
		(e) => e instanceof AccountError && e.reason === "reserved_username"
	);
	await assert.rejects(
		accounts.adminRename("x", "novo"),
		(e) => e instanceof AccountError && e.status === 404
	);
	await accounts.adminRename(a, "Ana_2");
	assert.strictEqual((await accounts.adminAccount(a)).username, "ana_2");

	await accounts.login({ username: "ana_2", password: "senha-ana" });
	await accounts.createSession(a);
	assert.ok((await accounts.adminAccount(a)).sessions.length >= 1);
	const temp = await accounts.adminSetPassword(a);
	assert.ok(temp.temporary && temp.temporary.length >= 8);
	assert.strictEqual((await accounts.adminAccount(a)).sessions.length, 0, "senha encerra sessões");
	await accounts.login({ username: "ana_2", password: temp.temporary });
	await assert.rejects(accounts.adminSetPassword(a, "curta"), (e) => e.reason === "weak_password");
	assert.strictEqual((await accounts.adminSetPassword(a, "senha-nova-123")).temporary, null);
	await accounts.login({ username: "ana_2", password: "senha-nova-123" });

	await accounts.createSession(a);
	assert.ok((await accounts.adminRevokeSessions(a)).revoked >= 1);

	assert.deepStrictEqual(await accounts.adminDetach(b, "telegram"), { detached: true });
	await assert.rejects(accounts.adminDetach(b, "whatsapp"), (e) => e.reason === "last_identity");
	await assert.rejects(accounts.adminDetach(b, "icq"), (e) => e.reason === "invalid_platform");
	console.log("OK: serviço admin do Hub");
}

async function testRoutes() {
	const { accounts } = fixture();
	const id = await create(accounts, "rota", "whatsapp", WA1);
	const app = express();
	app.use(express.json());
	const pass = (req, res, next) => next();
	const auth = (req, res, next) =>
		req.headers["x-admin"] === "1" ? next() : res.status(401).json({ message: "no" });
	registerAdminHubRoutes(
		{
			app,
			authenticateBasic: auth,
			generalLimiter: pass,
			strictLimiter: pass,
			logger: { error() {}, info() {}, warn() {} }
		},
		{ service: accounts }
	);
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}/api/admin/hub`;
	const call = (method, path, body, admin = true) =>
		fetch(`${base}${path}`, {
			method,
			headers: { "Content-Type": "application/json", ...(admin ? { "x-admin": "1" } : {}) },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
	try {
		assert.strictEqual((await call("GET", "/stats", undefined, false)).status, 401);
		assert.strictEqual(
			(await call("PATCH", `/accounts/${id}`, { username: "x1" }, false)).status,
			401
		);
		const list = await (await call("GET", "/accounts?q=rot")).json();
		assert.strictEqual(list.total, 1);
		assert.ok(!JSON.stringify(list).includes("password"), "nunca expõe hash de senha");
		assert.strictEqual((await call("GET", "/accounts/nao-existe")).status, 404);
		const ok = await call("GET", `/accounts/${id}`);
		assert.ok(!JSON.stringify(await ok.json()).includes("password_hash"));
		assert.strictEqual((await call("PATCH", `/accounts/${id}`, { username: "a" })).status, 400);
		assert.strictEqual(
			(await call("PATCH", `/accounts/${id}`, { username: "rota_ok" })).status,
			200
		);
		const pw = await (await call("POST", `/accounts/${id}/password`, {})).json();
		assert.ok(pw.temporary);
		assert.strictEqual((await call("POST", `/accounts/${id}/sessions/revoke`, {})).status, 200);
		assert.strictEqual((await call("DELETE", `/accounts/${id}/identities/whatsapp`)).status, 409);
		const cross = await fetch(`${base}/accounts/${id}/sessions/revoke`, {
			method: "POST",
			headers: {
				"x-admin": "1",
				"Content-Type": "application/json",
				"Sec-Fetch-Site": "cross-site"
			},
			body: "{}"
		});
		assert.strictEqual(cross.status, 403, "escrita cross-site recusada");
		console.log("OK: rotas admin do Hub");
	} finally {
		server.close();
	}
}

// Todo import relativo dos módulos do /admin tem de apontar para um arquivo que existe
// (um "../core.js" errado derrubou o painel inteiro: o navegador recusa o módulo).
function testAdminImports() {
	const fs = require("fs");
	const path = require("path");
	const root = path.join(__dirname, "../../public/admin");
	const missing = [];
	const walk = (dir) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.name.endsWith(".js")) {
				const src = fs
					.readFileSync(full, "utf8")
					.split("\n")
					.filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
					.join("\n");
				for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
					// Cachebuster (?v=…) não faz parte do nome do arquivo
					const target = m[1].split("?")[0];
					if (!fs.existsSync(path.resolve(path.dirname(full), target)))
						missing.push(`${path.relative(root, full)} → ${m[1]}`);
				}
			}
		}
	};
	walk(root);
	assert.deepStrictEqual(missing, [], "import relativo do /admin aponta para arquivo inexistente");
	console.log("OK: imports do /admin resolvem");
}

(async () => {
	testAdminImports();
	await testService();
	await testRoutes();
	console.log("Todos os testes do admin Hub passaram");
})()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
