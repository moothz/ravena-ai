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
const WebManagement = require("../utils/WebManagement");
const { HubGroupsService } = require("../services/HubGroupsService");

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
			haremCount: 12,
			soulmateCount: 2,
			wishlistCount: 4,
			favoriteCharacters: [{ name: "Personagem A" }, { name: "Personagem B" }]
		}),
		waifuCooldowns: track("cooldowns", {
			roll: { availableRolls: 3, maxRolls: 9, fullRechargeSeconds: 1800 },
			claim: {
				byRarity: {
					COMMON: { active: false, remainingSeconds: 0 },
					UNCOMMON: { active: false, remainingSeconds: 0 },
					RARE: { active: true, remainingSeconds: 600 },
					EPIC: { active: false, remainingSeconds: 0 },
					LEGENDARY: { active: false, remainingSeconds: 0 }
				}
			},
			dailyMarry: {
				byRarity: {
					COMMON: { canMarry: true, remaining: 25 },
					UNCOMMON: { canMarry: true, remaining: 19 },
					RARE: { canMarry: true, remaining: 15 },
					EPIC: { canMarry: false, remaining: 0 },
					LEGENDARY: { canMarry: true, remaining: null }
				}
			}
		}),
		farm: track("farm", {
			farmName: "Horta",
			coins: 55,
			stats: { totalHarvested: 40 },
			slots: [
				{ plantId: "p1", stage: "ready", remainingSecondsToHarvest: 0 },
				{ plantId: "p2", stage: "growing", remainingSecondsToHarvest: 1920 },
				{ plantId: "p3", stage: "growing", remainingSecondsToHarvest: 5000 },
				{ plantId: "p4", stage: "withered", remainingSecondsToHarvest: 0 },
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
		rolls: { available: 3, max: 9, fullInSeconds: 1800 },
		marry: [
			{ rarity: "COMMON", readyInSeconds: 0, exhausted: false, remainingToday: 25 },
			{ rarity: "UNCOMMON", readyInSeconds: 0, exhausted: false, remainingToday: 19 },
			{ rarity: "RARE", readyInSeconds: 600, exhausted: false, remainingToday: 15 },
			{ rarity: "EPIC", readyInSeconds: 0, exhausted: true, remainingToday: 0 },
			{ rarity: "LEGENDARY", readyInSeconds: 0, exhausted: false, remainingToday: null }
		]
	});
	assert.deepStrictEqual(o.jardim, {
		name: "Horta",
		nextPlantSeconds: 1920,
		coins: 55,
		planted: 4,
		ready: 1,
		growing: 2,
		withered: 1,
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
	const groupCalls = [];
	const groups = {
		list: async (ids) => {
			groupCalls.push(["list", ids]);
			return [{ id: "g1@g.us", name: "Grupo Um", lastUsedAt: 1 }];
		},
		open: async (ids, groupId) =>
			groupId === "g1@g.us" ? { url: "/manage/TOKEN" } : { error: "not_admin" }
	};
	registerHubRoutes(api, { service, overview, openers, groups });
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

		assert.strictEqual((await fetch(`${base}/api/hub/groups`)).status, 401);
		const gl = await fetch(`${base}/api/hub/groups`, { headers: { Cookie: cookie } });
		assert.deepStrictEqual((await gl.json()).groups, [
			{ id: "g1@g.us", name: "Grupo Um", lastUsedAt: 1 }
		]);
		assert.deepStrictEqual(groupCalls, [["list", [WA]]]);
		const go = await post("/api/hub/groups/open", { groupId: "g1@g.us" }, { Cookie: cookie });
		assert.strictEqual((await go.json()).url, "/manage/TOKEN?hub=1");
		const gx = await post("/api/hub/groups/open", { groupId: "g2@g.us" }, { Cookie: cookie });
		assert.strictEqual(gx.status, 403, "perdeu o admin: não abre");

		const page = await fetch(`${base}/hub`);
		assert.strictEqual(page.status, 200);
		assert.match(await page.text(), /data-page="hub"/);
		console.log("OK: rotas do hub pedem sessão, usam o WhatsApp e abrem com ?hub=1");
	} finally {
		server.close();
	}
}

async function testGroups() {
	const wm = Object.create(WebManagement.prototype);
	wm.logger = { error: () => {}, info: () => {}, warn: () => {} };
	wm.DB_NAME = "web_management";
	wm.database = memoryDatabase();
	wm.database.getSQLiteDb(wm.DB_NAME, WebManagement.SCHEMA);

	await wm.saveToken({
		token: "t1",
		requestNumber: `${WA}@s.whatsapp.net`,
		groupId: "g1@g.us",
		groupName: "Grupo Um"
	});
	await wm.saveToken({
		token: "t2",
		requestNumber: `${WA}@s.whatsapp.net`,
		groupId: "g2@g.us",
		groupName: "Grupo Dois"
	});
	await wm.saveToken({
		token: "t3",
		requestNumber: "5511999990002@s.whatsapp.net",
		groupId: "g3@g.us",
		groupName: "De outro"
	});

	const admins = new Set(["g1@g.us", "g2@g.us"]);
	const chatOf = (id) => ({
		isGroup: true,
		participants: [
			{ id: WA, isAdmin: admins.has(id) },
			{ id: "5511999990009", isAdmin: true }
		]
	});
	let liveReads = 0;
	const bot = {
		id: "botx",
		isConnected: true,
		isParticipating: () => true,
		client: {
			getChatById: async (id) => {
				liveReads++;
				return chatOf(id);
			}
		}
	};
	const groupsDb = {
		g1: { id: "g1@g.us", name: "Grupo Um", botsInGroup: ["botx"] },
		g2: { id: "g2@g.us", name: "Grupo Dois" },
		g3: { id: "g3@g.us", name: "De outro" }
	};
	const database = {
		botInstances: [bot],
		getGroup: async (id) => Object.values(groupsDb).find((g) => g.id === id) || null,
		getActiveBotIdForGroup: async () => "botx"
	};
	// Como o AdminUtils real: o cache de 12 h só vale quando não há participantes ao vivo.
	const cached = new Set(["g2@g.us"]);
	const adminCalls = [];
	const adminUtils = {
		isAdmin: async (user, group, chat, bot, debug, options) => {
			adminCalls.push(options);
			if (chat?.participants?.length)
				return chat.participants.some(
					(p) => String(p.id).split("@")[0] === String(user).split("@")[0] && p.isAdmin
				);
			return cached.has(group.id);
		}
	};
	let clock = 1_000_000;
	const service = new HubGroupsService({
		store: wm,
		database,
		adminUtils,
		tokenMinutes: 30,
		now: () => clock
	});

	let list = await service.list([WA]);
	assert.deepStrictEqual(
		list.map((g) => g.id).sort(),
		["g1@g.us", "g2@g.us"],
		"só os grupos da pessoa"
	);

	assert.strictEqual(liveReads, 2, "uma leitura ao vivo por grupo");
	await service.list([WA]);
	assert.strictEqual(liveReads, 2, "a segunda listagem usa o cache de 24 h");

	admins.delete("g2@g.us");
	clock += 25 * 60 * 60 * 1000;
	list = await service.list([WA]);
	assert.strictEqual(liveReads, 4, "passadas 24 h, lê de novo");
	assert.deepStrictEqual(
		list.map((g) => g.id),
		["g1@g.us"],
		"quem perdeu o admin some da lista"
	);

	admins.add("g2@g.us");
	const ex = await service.open([WA], "g2@g.us", "hubber");
	assert.ok(ex.url, "admin de volta abre");
	admins.delete("g2@g.us");
	clock += 1000;
	const reads = liveReads;
	const lost = await service.open([WA], "g2@g.us", "hubber");
	assert.strictEqual(liveReads, reads + 1, "abrir o painel lê ao vivo, sem usar o cache");
	assert.strictEqual(lost.error, "not_admin");
	const foreign = await service.open([WA], "g3@g.us", "hubber");
	assert.strictEqual(foreign.error, "not_found", "grupo que não é da lista não abre");

	const opened = await service.open([WA], "g1@g.us", "hubber");
	assert.match(opened.url, /^\/manage\/[A-Za-z0-9]{32}$/);
	const saved = wm.database.raw
		.prepare("SELECT json_data FROM tokens WHERE token = ?")
		.get(opened.url.split("/").pop());
	const data = JSON.parse(saved.json_data);
	assert.strictEqual(data.groupId, "g1@g.us");
	assert.strictEqual(data.botId, "botx");
	assert.ok(new Date(data.expiresAt) > new Date());
	assert.deepStrictEqual(await service.list([]), []);
	assert.ok(
		adminCalls.every((o) => o?.crossBot === false),
		"o AdminUtils não repete a leitura nos outros bots (furaria o cache)"
	);

	// Duas identidades com o mesmo grupo: um registro só, com o uso mais recente.
	await wm.recordUserGroup("5511999990003", "g1@g.us", "Grupo Um");
	const merged = await wm.groupsForUsers([WA, "5511999990003"]);
	assert.strictEqual(
		merged.filter((r) => r.group_id === "g1@g.us").length,
		1,
		"grupo sem repetição"
	);
	assert.strictEqual((await wm.groupsForUsers([WA], 1)).length, 1, "respeita o limite");

	// Grupo que nenhum bot lê: tenta de novo só depois de 15 min, e não a cada listagem.
	let failedReads = 0;
	bot.client.getChatById = async () => {
		failedReads++;
		throw new Error("offline");
	};
	const blind = new HubGroupsService({ store: wm, database, adminUtils, now: () => clock });
	await blind.list([WA]);
	const firstFailed = failedReads;
	assert.ok(firstFailed > 0);
	await blind.list([WA]);
	assert.strictEqual(failedReads, firstFailed, "falha recente não volta ao whatsgoapi");
	clock += 16 * 60 * 1000;
	await blind.list([WA]);
	assert.ok(failedReads > firstFailed, "passados 15 min, tenta de novo");
	console.log("OK: Meus grupos lista o que a pessoa abriu e revalida o admin");
}

async function main() {
	await testOverview();
	await testGroups();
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
