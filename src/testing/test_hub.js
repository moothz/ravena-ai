process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const express = require("express");
const BetterSqlite = require("better-sqlite3");

const { HubOverviewService } = require("../services/HubOverviewService");
const { AccountService } = require("../services/AccountService");
const { registerAccountRoutes } = require("../BotAPI/routes/accountRoutes");
const { registerHubRoutes, withHubFlag, gameUserOf } = require("../BotAPI/routes/hubRoutes");
const MemoryService = require("../services/MemoryService");

const WA = "5511999990001";
const TG = "700000001";

function memoryDatabase() {
	const memory = new BetterSqlite(":memory:");
	return {
		raw: memory,
		getSQLiteDb: (name, schema) => memory.exec(schema),
		dbRun: async (name, sql, params = []) => memory.prepare(sql).run(...params),
		dbGet: async (name, sql, params = []) => memory.prepare(sql).get(...params),
		dbAll: async (name, sql, params = []) => memory.prepare(sql).all(...params)
	};
}

function fakeSources(overrides = {}) {
	const calls = [];
	const track = (name, value) => async (userId) => {
		calls.push([name, userId]);
		return typeof value === "function" ? value() : value;
	};
	return {
		calls,
		bankAccount: track("bank", { runas: 1234.5 }),
		fishTotals: track("fish", { count: 7, weight: 12.345 }),
		baits: track("baits", { baits: 3, maxBaits: 5 }),
		slotsCoins: track("slots", 80),
		zinthos: track("zinthos", 900),
		waifuProfile: track("profile", {
			_count: { harem: 12, soulmates: 2, wishlist: 4 },
			harem: [{ character: { name: "Personagem A" } }, { character: { name: "Personagem B" } }]
		}),
		farm: track("farm", {
			farmName: "Horta",
			coins: 55,
			stats: { totalHarvested: 40 },
			slots: [
				{ plantId: "p1", stage: "ready" },
				{ plantId: "p2", stage: "growing" },
				{ plantId: null, stage: "empty" }
			]
		}),
		facts: track("facts", [{ fact_text: "Gosta de pescar", category: "hobby" }]),
		...overrides
	};
}

async function testOverview() {
	const sources = fakeSources();
	const service = new HubOverviewService({ sources });
	const o = await service.overview(WA);
	assert.deepStrictEqual(o.bank, { runas: 1234.5 });
	assert.deepStrictEqual(o.pesca, { count: 7, weight: 12.35, baits: 3, maxBaits: 5 });
	assert.deepStrictEqual(o.slots, { coins: 80 });
	assert.deepStrictEqual(o.waifuletes, {
		zinthos: 900,
		harem: 12,
		soulmates: 2,
		wishlist: 4,
		favorites: ["Personagem A", "Personagem B"]
	});
	assert.deepStrictEqual(o.jardim, {
		name: "Horta",
		coins: 55,
		planted: 2,
		ready: 1,
		harvested: 40
	});
	assert.deepStrictEqual(o.fatos, [{ text: "Gosta de pescar", category: "hobby" }]);
	assert.deepStrictEqual(o.unavailable, []);
	assert.ok(
		sources.calls.every(([, id]) => id === WA),
		"toda fonte recebe o id do jogo"
	);

	const broken = new HubOverviewService({
		timeoutMs: 50,
		sources: fakeSources({
			farm: async () => {
				throw new Error("fora do ar");
			},
			zinthos: () => new Promise(() => {}),
			waifuProfile: () => new Promise(() => {})
		})
	});
	const partial = await broken.overview(WA);
	assert.strictEqual(partial.jardim, null);
	assert.strictEqual(partial.waifuletes, null);
	assert.deepStrictEqual(partial.bank, { runas: 1234.5 }, "o resto continua");
	assert.deepStrictEqual(partial.unavailable.sort(), ["jardim", "waifuletes"]);

	const holdings = await service.holdings(WA);
	assert.deepStrictEqual(holdings, {
		fishWeight: 12.345,
		fishCount: 7,
		zinthos: 900,
		gardenCoins: 55,
		slotsCoins: 80,
		baits: 3,
		maxBaits: 5
	});
	console.log("OK: resumo junta as fontes e sobrevive a uma fora do ar");
}

function testHelpers() {
	assert.strictEqual(withHubFlag("/ravenabank?token=abc"), "/ravenabank?token=abc&hub=1");
	assert.strictEqual(withHubFlag("https://w.example/user/1"), "https://w.example/user/1?hub=1");
	assert.strictEqual(withHubFlag("https://j.example/a?x=1#y"), "https://j.example/a?x=1&hub=1#y");
	assert.strictEqual(
		gameUserOf([
			{ platform: "telegram", platformId: TG },
			{ platform: "whatsapp", platformId: WA }
		]),
		WA,
		"com WhatsApp, os jogos usam o número"
	);
	assert.strictEqual(gameUserOf([{ platform: "telegram", platformId: TG }]), TG);
	console.log("OK: link com ?hub=1 e id do jogo pela plataforma principal");
}

async function testFacts() {
	const db = memoryDatabase();
	db.raw.exec(`
		CREATE TABLE memory_identities (canonical_user_id TEXT, platform TEXT, platform_id TEXT);
		CREATE TABLE memory_user_facts (canonical_user_id TEXT, fact_text TEXT, category TEXT, confidence REAL, last_confirmed_at INTEGER);
		INSERT INTO memory_identities VALUES ('wa_lid_123', 'whatsapp', '${WA}@s.whatsapp.net');
		INSERT INTO memory_user_facts VALUES ('wa_${WA}', 'Fato pelo número', 'geral', 1, 2);
		INSERT INTO memory_user_facts VALUES ('wa_lid_123', 'Fato pela identidade', 'geral', 1, 3);
		INSERT INTO memory_user_facts VALUES ('user_unknown', 'Fato sem dono', 'geral', 1, 4);
		INSERT INTO memory_user_facts VALUES ('wa_5511999990002', 'Fato de outra pessoa', 'geral', 1, 5);
	`);
	const ctx = { database: db, cleanPhone: MemoryService.prototype.cleanPhone };
	const facts = await MemoryService.prototype.factsForUser.call(ctx, `${WA}@s.whatsapp.net`);
	assert.deepStrictEqual(
		facts.map((f) => f.fact_text),
		["Fato pela identidade", "Fato pelo número"]
	);
	assert.deepStrictEqual(
		(await MemoryService.prototype.factsForUser.call(ctx, WA)).length,
		2,
		"só o número também acha"
	);
	assert.deepStrictEqual(await MemoryService.prototype.factsForUser.call(ctx, ""), []);
	console.log("OK: fatos do usuário pelo número ou pela identidade, sem os de outra pessoa");
}

async function testRoutes() {
	const db = memoryDatabase();
	const links = new Map();
	const linkService = {
		linkDirect: async (p, id, wa) => links.set(`${p}:${id}`, wa),
		unlink: async (p, id) => links.delete(`${p}:${id}`),
		getLinkedWhatsApp: (p, id) => links.get(`${p}:${id}`) || null,
		getAllLinksForWhatsApp: () => ({ telegram: null, discord: null })
	};
	const service = new AccountService({ database: db, linkService });
	const asked = [];
	const overview = {
		overview: async (userId) => {
			asked.push(userId);
			return { bank: { runas: 1 }, unavailable: [] };
		}
	};
	const opened = [];
	const openers = {
		banco: async (userId) => {
			opened.push(["banco", userId]);
			return "/ravenabank?token=tok";
		},
		waifuletes: async () => {
			throw new Error("fora do ar");
		},
		jardim: async () => null
	};

	const app = express();
	app.set("trust proxy", true);
	app.use(express.json());
	const pass = (req, res, next) => next();
	const api = {
		app,
		strictLimiter: pass,
		generalLimiter: pass,
		logger: { error: () => {}, info: () => {}, warn: () => {} }
	};
	registerAccountRoutes(api, { service });
	registerHubRoutes(api, { service, overview, openers });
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
		assert.strictEqual((await fetch(`${base}/api/hub/overview`)).status, 401);

		const code = (await service.createCode("whatsapp", WA)).code;
		const created = await post("/api/account/register", {
			username: "hubber",
			password: "senha-do-hub",
			code
		});
		const cookie = created.headers.get("set-cookie").split(";")[0];

		const res = await fetch(`${base}/api/hub/overview`, { headers: { Cookie: cookie } });
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.username, "hubber");
		assert.deepStrictEqual(body.platforms, ["whatsapp"]);
		assert.deepStrictEqual(body.bank, { runas: 1 });
		assert.deepStrictEqual(asked, [WA]);
		assert.strictEqual(res.headers.get("cache-control"), "no-store");

		const bank = await post("/api/hub/open", { app: "banco" }, { Cookie: cookie });
		assert.strictEqual(bank.status, 200);
		assert.strictEqual((await bank.json()).url, "/ravenabank?token=tok&hub=1");
		assert.deepStrictEqual(opened, [["banco", WA]]);

		assert.strictEqual(
			(await post("/api/hub/open", { app: "outro" }, { Cookie: cookie })).status,
			404
		);
		const down = await post("/api/hub/open", { app: "waifuletes" }, { Cookie: cookie });
		assert.strictEqual(down.status, 502);
		assert.doesNotMatch((await down.json()).message, /fora do ar/, "erro interno não vaza");
		assert.strictEqual(
			(await post("/api/hub/open", { app: "jardim" }, { Cookie: cookie })).status,
			502
		);
		assert.strictEqual(
			(
				await post(
					"/api/hub/open",
					{ app: "banco" },
					{ Cookie: cookie, "Sec-Fetch-Site": "cross-site" }
				)
			).status,
			403,
			"outro site não abre o banco da pessoa"
		);
		assert.strictEqual((await post("/api/hub/open", { app: "banco" })).status, 401);

		const page = await fetch(`${base}/hub`);
		assert.strictEqual(page.status, 200);
		assert.match(await page.text(), /data-page="hub"/);
		console.log("OK: rotas do hub pedem sessão, usam o WhatsApp e abrem com ?hub=1");
	} finally {
		server.close();
	}
}

async function main() {
	await testOverview();
	testHelpers();
	await testFacts();
	await testRoutes();
	console.log("\nTodos os testes do hub passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
