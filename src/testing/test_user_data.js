process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const express = require("express");
const BetterSqlite = require("better-sqlite3");

const { UserDataService, STORES, KEPT } = require("../services/UserDataService");
const {
	AccountJobService,
	ERASE_PHRASE,
	ERASE_GRACE_MS
} = require("../services/AccountJobService");
const { AccountService, AccountError } = require("../services/AccountService");
const { registerAccountRoutes } = require("../BotAPI/routes/accountRoutes");
const { registerHubRoutes } = require("../BotAPI/routes/hubRoutes");

const WA = "5511999990001";
const TG = "700000001";
const DC = "800000000000000001";

function multiDatabase() {
	const dbs = new Map();
	const conn = (name) => {
		if (!dbs.has(name)) dbs.set(name, new BetterSqlite(":memory:"));
		return dbs.get(name);
	};
	return {
		conn,
		getSQLiteDb: (name, schema) => conn(name).exec(schema),
		dbRun: async (name, sql, params = []) =>
			conn(name)
				.prepare(sql)
				.run(...params),
		dbGet: async (name, sql, params = []) =>
			conn(name)
				.prepare(sql)
				.get(...params),
		dbAll: async (name, sql, params = []) =>
			conn(name)
				.prepare(sql)
				.all(...params)
	};
}

const rejects = (promise, reason) =>
	assert.rejects(promise, (err) => err instanceof AccountError && err.reason === reason);

async function testLocalStores() {
	const db = multiDatabase();
	db.conn("bank").exec(
		"CREATE TABLE bank_accounts (user_id TEXT PRIMARY KEY, runas REAL); CREATE TABLE bank_sessions (token TEXT, user_id TEXT);"
	);
	db.conn("fishing").exec(
		"CREATE TABLE fishing_inventory (id INTEGER PRIMARY KEY, user_id TEXT, weight REAL);"
	);
	db.conn("msgranking").exec(
		"CREATE TABLE ranking (group_id TEXT, user_id TEXT, count INTEGER, PRIMARY KEY (group_id, user_id));"
	);
	db.conn("memory").exec(`
		CREATE TABLE memory_identities (canonical_user_id TEXT, platform TEXT, platform_id TEXT);
		CREATE TABLE memory_user_facts (canonical_user_id TEXT, fact_text TEXT);
		CREATE TABLE memory_message_buffer (canonical_user_id TEXT, author_id TEXT, text_content TEXT);
	`);
	const seed = () => {
		const run = (name, sql) => db.conn(name).exec(sql);
		run(
			"bank",
			`DELETE FROM bank_accounts; DELETE FROM bank_sessions;
			INSERT INTO bank_accounts VALUES ('${WA}', 100), ('${TG}', 900), ('5511999990002', 7);
			INSERT INTO bank_sessions VALUES ('t1', '${TG}');`
		);
		run(
			"fishing",
			`DELETE FROM fishing_inventory;
			INSERT INTO fishing_inventory (user_id, weight) VALUES ('${WA}@s.whatsapp.net', 1), ('${TG}', 2), ('${TG}', 3);`
		);
		run(
			"msgranking",
			`DELETE FROM ranking;
			INSERT INTO ranking VALUES ('g1', '${TG}', 50), ('g1', '${WA}', 5);`
		);
		run(
			"memory",
			`DELETE FROM memory_identities; DELETE FROM memory_user_facts; DELETE FROM memory_message_buffer;
			INSERT INTO memory_identities VALUES ('tg_${TG}', 'telegram', '${TG}');
			INSERT INTO memory_user_facts VALUES ('tg_${TG}', 'Gosta de pescar'), ('wa_${WA}', 'Fato antigo do WhatsApp'), ('wa_5511999990002', 'Outra pessoa');
			INSERT INTO memory_message_buffer VALUES ('tg_${TG}', '${TG}', 'oi');`
		);
	};
	const service = new UserDataService({ database: db });
	const all = (name, sql) => db.conn(name).prepare(sql).all();

	seed();
	const erased = await service.eraseLocal(WA);
	assert.deepStrictEqual(
		all("bank", "SELECT user_id FROM bank_accounts ORDER BY user_id").map((r) => r.user_id),
		["5511999990002", TG]
	);
	assert.strictEqual(
		all("fishing", "SELECT * FROM fishing_inventory").length,
		2,
		"apaga também a forma com @s.whatsapp.net"
	);
	assert.strictEqual(erased.memory.facts, 1);
	assert.ok(erased.touched["bank.bank_accounts"] >= 1);

	seed();
	await service.eraseLocal(WA);
	await service.moveLocal(TG, WA);
	assert.deepStrictEqual(all("bank", "SELECT user_id, runas FROM bank_accounts ORDER BY user_id"), [
		{ user_id: WA, runas: 900 },
		{ user_id: "5511999990002", runas: 7 }
	]);
	assert.strictEqual(
		all("bank", "SELECT * FROM bank_sessions").length,
		0,
		"sessão não se move, sai"
	);
	assert.deepStrictEqual(
		all("fishing", "SELECT user_id, weight FROM fishing_inventory ORDER BY weight"),
		[
			{ user_id: WA, weight: 2 },
			{ user_id: WA, weight: 3 }
		]
	);
	assert.deepStrictEqual(all("msgranking", "SELECT user_id, count FROM ranking"), [
		{ user_id: WA, count: 50 }
	]);
	assert.deepStrictEqual(
		all("memory", "SELECT canonical_user_id, fact_text FROM memory_user_facts ORDER BY fact_text"),
		[
			{ canonical_user_id: `wa_${WA}`, fact_text: "Gosta de pescar" },
			{ canonical_user_id: "wa_5511999990002", fact_text: "Outra pessoa" }
		]
	);
	assert.strictEqual(all("memory", "SELECT * FROM memory_message_buffer").length, 0);

	await service.moveLocal(TG, WA);
	assert.strictEqual(
		all("bank", "SELECT * FROM bank_accounts WHERE user_id = '" + WA + "'")[0].runas,
		900,
		"repetir o move não estraga"
	);
	console.log("OK: apagar e mover nos bancos locais, com as formas do id e a memória");
}

function testGuard() {
	const root = path.join(__dirname, "..");
	const files = [];
	const walk = (dir) => {
		for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, f.name);
			if (f.isDirectory()) {
				if (f.name !== "testing") walk(p);
			} else if (f.name.endsWith(".js")) files.push(p);
		}
	};
	walk(root);
	const userish =
		/^(user_id|userid|author|author_id|numero|player_id|canonical_user_id|whatsapp_id|sender|sender_id|participant|user|owner_id|target_id|winner_id|creator|creator_id|platform_id|jid|member_id|added_by|phone)$/i;
	const wildcardFiles = {
		"AccountService.js": "accounts",
		"AccountJobService.js": "accounts",
		"AccountLinkService.js": "linked_accounts",
		"CmdUsage.js": "cmd_usage",
		"MemoryService.js": "memory",
		"EconomyAnalyticsStore.js": "analytics"
	};
	const covered = new Set([
		...STORES.map((s) => s.table),
		...Object.keys(KEPT)
			.filter((k) => !k.endsWith(".*"))
			.map((k) => k.split(".")[1])
	]);
	const missing = [];
	for (const file of files) {
		const src = fs.readFileSync(file, "utf8");
		const wild = wildcardFiles[path.basename(file)];
		if (wild && KEPT[`${wild}.*`]) continue;
		for (const m of src.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(/g)) {
			let depth = 1;
			let j = m.index + m[0].length;
			while (depth && j < src.length) {
				if (src[j] === "(") depth++;
				else if (src[j] === ")") depth--;
				j++;
			}
			const body = src.slice(m.index + m[0].length, j - 1);
			const cols = [...body.matchAll(/(?:^|,)\s*(\w+)\s+(?:TEXT|VARCHAR|INTEGER|REAL)/gm)].map(
				(c) => c[1]
			);
			if (cols.some((c) => userish.test(c)) && !covered.has(m[1]))
				missing.push(`${path.relative(root, file)}: ${m[1]}`);
		}
	}
	assert.deepStrictEqual(
		missing,
		[],
		"tabela com coluna de usuário fora do UserDataService (ponha em STORES ou em KEPT com o motivo)"
	);
	console.log("OK: toda tabela com coluna de usuário está no registro ou na lista do que fica");
}

function accountsFixture() {
	const db = multiDatabase();
	const links = new Map();
	const linkService = {
		linkDirect: async (p, id, wa) => links.set(`${p}:${id}`, wa),
		unlink: async (p, id) => links.delete(`${p}:${id}`),
		unlinkWhatsApp: async (wa) => {
			for (const [k, v] of links) if (v === wa) links.delete(k);
		},
		getLinkedWhatsApp: (p, id) => links.get(`${p}:${id}`) || null,
		getAllLinksForWhatsApp: () => ({ telegram: null, discord: null })
	};
	const clock = { now: Date.parse("2026-11-30T12:00:00Z") };
	const accounts = new AccountService({ database: db, linkService, now: () => clock.now });
	const calls = [];
	const failOnce = new Set();
	const userData = {
		steps: (op, from, to) =>
			["local", "waifuletes", "jardim"].map((system) => [
				system,
				async () => {
					const key = `${op}:${from}${to ? `>${to}` : ""}:${system}`;
					if (failOnce.has(key)) {
						failOnce.delete(key);
						throw new Error(`${system} fora do ar`);
					}
					calls.push(key);
				}
			])
	};
	const jobs = new AccountJobService({ database: db, accounts, userData, now: () => clock.now });
	return { db, links, clock, accounts, calls, failOnce, jobs };
}

async function newAccount(accounts, username, ...identities) {
	const [first, ...rest] = identities;
	const created = await accounts.register({
		username,
		password: `senha-${username}`,
		code: (await accounts.createCode(first[0], first[1])).code
	});
	for (const [platform, id] of rest)
		await accounts.login({
			username,
			password: `senha-${username}`,
			code: (await accounts.createCode(platform, id)).code
		});
	return created.accountId;
}

async function testPrincipal() {
	const f = accountsFixture();
	const id = await newAccount(
		f.accounts,
		"duda",
		["whatsapp", WA],
		["telegram", TG],
		["discord", DC]
	);

	const opts = await f.jobs.principalOptions(id);
	assert.strictEqual(opts.available, true);
	assert.strictEqual(
		opts.options.find((o) => o.platform === "telegram").phrase,
		"Apagar os dados de WhatsApp e Discord e usar Telegram como principal"
	);
	assert.strictEqual(
		opts.options.find((o) => o.platform === "whatsapp").phrase,
		"Apagar os dados de Telegram e Discord e usar WhatsApp como principal"
	);

	const phrase = "Apagar os dados de WhatsApp e Discord e usar Telegram como principal";
	await rejects(
		f.jobs.requestPrincipal(id, { platform: "telegram", password: "errada!!", phrase }),
		"bad_credentials"
	);
	await rejects(
		f.jobs.requestPrincipal(id, { platform: "telegram", password: "senha-duda", phrase: "apagar" }),
		"wrong_phrase"
	);

	f.failOnce.add(`move:${TG}>${WA}:waifuletes`);
	const first = await f.jobs.requestPrincipal(id, {
		platform: "telegram",
		password: "senha-duda",
		phrase: `  ${phrase} `
	});
	assert.strictEqual(first.status, "failed", "um jogo fora do ar deixa o job para depois");
	assert.deepStrictEqual(f.calls, [
		`erase:${WA}:local`,
		`erase:${WA}:waifuletes`,
		`erase:${WA}:jardim`,
		`erase:${DC}:local`,
		`erase:${DC}:waifuletes`,
		`erase:${DC}:jardim`,
		`move:${TG}>${WA}:local`
	]);
	await rejects(
		f.jobs.requestPrincipal(id, { platform: "telegram", password: "senha-duda", phrase }),
		"job_pending"
	);
	assert.strictEqual(await f.jobs.runDue(), 0, "espera 10 minutos antes de tentar de novo");
	f.clock.now += 10 * 60 * 1000 + 1;
	assert.strictEqual(await f.jobs.runDue(), 1);
	assert.deepStrictEqual(
		f.calls.slice(7),
		[`move:${TG}>${WA}:waifuletes`, `move:${TG}>${WA}:jardim`],
		"retoma de onde parou, sem repetir o que já foi"
	);
	assert.strictEqual(await f.jobs.pending(id), null);

	const solo = await newAccount(f.accounts, "solo", ["telegram", "700000009"]);
	assert.strictEqual(
		(await f.jobs.principalOptions(solo)).available,
		false,
		"sem WhatsApp não há troca"
	);
	console.log("OK: conta principal com senha e frase, e o job retoma sozinho");
}

async function testErase() {
	const f = accountsFixture();
	const id = await newAccount(f.accounts, "edu", ["whatsapp", WA], ["telegram", TG]);
	const other = await newAccount(f.accounts, "outra", ["whatsapp", "5511999990002"]);
	const base = { password: "senha-edu", phrase: ERASE_PHRASE };

	await rejects(f.jobs.requestErase(id, { ...base, code: "" }), "proof_required");
	const strange = (await f.accounts.createCode("whatsapp", "5511999990002")).code;
	await rejects(f.jobs.requestErase(id, { ...base, code: strange }), "proof_required");
	const proof = (await f.accounts.createCode("telegram", TG)).code;
	await rejects(
		f.jobs.requestErase(id, { ...base, code: proof, phrase: "Eu tenho certeza" }),
		"wrong_phrase"
	);
	await rejects(
		f.jobs.requestErase(id, { ...base, code: proof, password: "errada!!" }),
		"bad_credentials"
	);

	const job = await f.jobs.requestErase(id, { ...base, code: proof });
	assert.strictEqual(job.status, "scheduled");
	assert.strictEqual(job.runAfter, f.clock.now + ERASE_GRACE_MS);
	assert.strictEqual(await f.accounts.peekCode(proof), null, "a prova é de uso único");
	assert.strictEqual(await f.jobs.cancel(id), true);
	assert.strictEqual(await f.jobs.pending(id), null);

	await f.jobs.requestErase(id, {
		...base,
		code: (await f.accounts.createCode("whatsapp", WA)).code
	});
	f.clock.now += ERASE_GRACE_MS - 1000;
	assert.strictEqual(await f.jobs.runDue(), 0, "nada antes dos 7 dias");
	f.clock.now += 2000;
	assert.strictEqual(await f.jobs.runDue(), 1);
	assert.deepStrictEqual(f.calls.sort(), [
		`erase:${WA}:jardim`,
		`erase:${WA}:local`,
		`erase:${WA}:waifuletes`,
		`erase:${TG}:jardim`,
		`erase:${TG}:local`,
		`erase:${TG}:waifuletes`
	]);
	assert.deepStrictEqual(await f.accounts.identities(id), []);
	await rejects(
		f.accounts.login({ username: "edu", password: "senha-edu", ip: "x" }),
		"bad_credentials"
	);
	assert.strictEqual((await f.accounts.identities(other)).length, 1, "outra conta não é tocada");
	assert.strictEqual(await f.jobs.cancel(id), false, "depois de apagado não há o que cancelar");
	console.log("OK: apagar tudo pede senha, prova e frase, espera 7 dias e dá para desistir");
}

async function testRoutes() {
	const f = accountsFixture();
	const id = await newAccount(f.accounts, "rota", ["whatsapp", WA], ["telegram", TG]);
	const app = express();
	app.use(express.json());
	const pass = (req, res, next) => next();
	const api = {
		app,
		strictLimiter: pass,
		generalLimiter: pass,
		logger: { error() {}, info() {}, warn() {} }
	};
	registerAccountRoutes(api, { service: f.accounts });
	registerHubRoutes(api, {
		service: f.accounts,
		jobs: f.jobs,
		overview: {
			overview: async (userId) => ({ bank: { runas: userId === WA ? 1 : 2 }, unavailable: [] })
		},
		openers: {}
	});
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const login = await fetch(`${base}/api/account/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ username: "rota", password: "senha-rota" })
	});
	const cookie = login.headers.get("set-cookie").split(";")[0];
	const post = (p, body, headers = {}) =>
		fetch(`${base}${p}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
			body: JSON.stringify(body)
		});
	try {
		const actions = await (
			await fetch(`${base}/api/hub/actions`, { headers: { Cookie: cookie } })
		).json();
		assert.strictEqual(actions.principal.available, true);
		assert.deepStrictEqual(
			actions.principal.options.map((o) => [o.platform, o.summary.bank.runas]),
			[
				["whatsapp", 1],
				["telegram", 2]
			],
			"cada opção mostra o resumo do próprio id"
		);
		assert.ok(!JSON.stringify(actions).includes(WA), "o número inteiro não sai na resposta");
		assert.strictEqual(actions.erase.phrase, ERASE_PHRASE);

		const wrong = await post("/api/hub/principal", {
			platform: "telegram",
			password: "senha-rota",
			phrase: "x"
		});
		assert.strictEqual(wrong.status, 400);
		const cross = await post(
			"/api/hub/erase",
			{ password: "senha-rota", code: "x", phrase: ERASE_PHRASE },
			{ "Sec-Fetch-Site": "cross-site" }
		);
		assert.strictEqual(cross.status, 403);
		const noProof = await post("/api/hub/erase", {
			password: "senha-rota",
			code: "x",
			phrase: ERASE_PHRASE
		});
		assert.strictEqual((await noProof.json()).reason, "proof_required");
		const proof = (await f.accounts.createCode("telegram", TG)).code;
		const ok = await post("/api/hub/erase", {
			password: "senha-rota",
			code: proof,
			phrase: ERASE_PHRASE
		});
		assert.strictEqual((await ok.json()).job.status, "scheduled");
		assert.strictEqual((await post("/api/hub/erase/cancel", {})).status, 200);
		assert.strictEqual((await post("/api/hub/erase/cancel", {})).status, 404);
		assert.ok(id);
		console.log("OK: rotas de conta principal e apagar tudo pedem sessão e mesma origem");
	} finally {
		server.close();
	}
}

async function main() {
	await testLocalStores();
	testGuard();
	await testPrincipal();
	await testErase();
	await testRoutes();
	console.log("\nTodos os testes de dados do usuário passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
