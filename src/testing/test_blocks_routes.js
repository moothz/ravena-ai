process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const express = require("express");
const { registerBlocksRoutes } = require("../BotAPI/routes/blocksRoutes");
const { BlocksService } = require("../services/BlocksService");

function memoryRepo() {
	const records = new Map();
	const instances = new Map();
	const audit = [];
	return {
		records,
		instances,
		audit,
		upsertRecord(number, { reason = null } = {}, now = Date.now()) {
			records.set(number, { number, reason, updated_at: now });
		},
		getRecord: (number) => records.get(number) || null,
		setReason(number, reason) {
			const row = records.get(number);
			if (!row) return false;
			row.reason = reason;
			return true;
		},
		deleteRecord: (number) => records.delete(number),
		listLocalBlocks: () => [],
		listRecords: () => [...records.values()],
		addAudit: (entry) => audit.push(entry),
		listAudit: () => [...audit].reverse(),
		replaceInstanceList: (instanceId, entries) => instances.set(instanceId, entries),
		listInstance: (instanceId) => instances.get(instanceId) || [],
		latestSync: () => Date.now(),
		savePersonSnapshot: () => {}
	};
}

async function runTests() {
	console.log("=== Teste blocksRoutes ===");
	const repo = memoryRepo();
	const spammerCalls = [];
	const bot = {
		id: "bot-a",
		privado: false,
		enabled: true,
		apiClient: { get: async () => ({ data: { JIDs: ["5511999990001@s.whatsapp.net"] } }) },
		client: {
			getContactById: async () => ({
				block: async () => {},
				unblock: async () => {},
				getCommonGroups: async () => []
			})
		}
	};
	const service = new BlocksService({
		repo,
		getBots: () => [bot],
		readBotsConfig: async () => [{ nome: "bot-a", enabled: true, privado: false }],
		isSuperAdmin: () => false,
		setGeneralBlock: async () => {},
		clearGeneralBlock: async () => {},
		addKnownSpammer: async (n, reason, addedBy) => {
			spammerCalls.push({ n, reason, addedBy });
		},
		removeKnownSpammer: async () => {},
		logger: { warn: () => {}, error: () => {} }
	});

	const app = express();
	app.use(express.json());
	const api = {
		app,
		bots: [bot],
		authenticateBasic: (req, res, next) =>
			req.headers["x-test-admin"] === "1" ? next() : res.status(401).json({ status: "error" }),
		generalLimiter: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		database: {},
		logger: { warn: () => {}, error: () => {}, info: () => {} }
	};
	registerBlocksRoutes(api, { service });

	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const H = { "X-Test-Admin": "1", "Content-Type": "application/json" };
	try {
		// Auth
		assert.strictEqual((await fetch(`${base}/api/admin/blocks`)).status, 401);
		// Lista vazia
		assert.deepStrictEqual(
			(await (await fetch(`${base}/api/admin/blocks`, { headers: H })).json()).data,
			[]
		);
		// POST sem números válidos → 400
		const bad = await fetch(`${base}/api/admin/blocks`, {
			method: "POST",
			headers: H,
			body: JSON.stringify({ numbers: ["123"] })
		});
		assert.strictEqual(bad.status, 400);
		// POST bloqueia (normaliza avatar) e grava motivo
		const blocked = await (
			await fetch(`${base}/api/admin/blocks`, {
				method: "POST",
				headers: H,
				body: JSON.stringify({
					numbers: ["+55 11 99999-0001"],
					instanceIds: ["bot-a"],
					general: true,
					reason: "spam"
				})
			})
		).json();
		assert.ok(blocked.data.some((r) => r.number === "5511999990001" && r.ok));
		assert.strictEqual(repo.getRecord("5511999990001").reason, "spam");
		// Lista geral reflete
		const list = (await (await fetch(`${base}/api/admin/blocks`, { headers: H })).json()).data;
		assert.strictEqual(list[0].number, "5511999990001");
		// PATCH reason
		const patched = await fetch(`${base}/api/admin/blocks/5511999990001/reason`, {
			method: "PATCH",
			headers: H,
			body: JSON.stringify({ reason: "flood" })
		});
		assert.strictEqual(patched.status, 200);
		assert.strictEqual(repo.getRecord("5511999990001").reason, "flood");
		assert.strictEqual(
			(
				await fetch(`${base}/api/admin/blocks/5511000000001/reason`, {
					method: "PATCH",
					headers: H,
					body: JSON.stringify({ reason: "x" })
				})
			).status,
			404
		);
		// Refresh grava snapshot; list lê
		const refreshed = await (
			await fetch(`${base}/api/admin/blocks/bot-a/refresh`, {
				method: "POST",
				headers: H,
				body: "{}"
			})
		).json();
		assert.strictEqual(refreshed.data.count, 1);
		const snap = (await (await fetch(`${base}/api/admin/blocks/bot-a/list`, { headers: H })).json())
			.data;
		assert.deepStrictEqual(
			snap.entries.map((e) => e.number),
			["5511999990001"]
		);
		// Preview tudo (sem grupos)
		const preview = await (
			await fetch(`${base}/api/admin/blocks/tudo/preview`, {
				method: "POST",
				headers: H,
				body: JSON.stringify({ number: "5511999990001", instanceIds: ["bot-a"] })
			})
		).json();
		assert.deepStrictEqual(preview.data.instances[0].groups, []);
		// knownSpammer via checkbox da confirmação
		const withSpammer = await (
			await fetch(`${base}/api/admin/blocks`, {
				method: "POST",
				headers: H,
				body: JSON.stringify({
					numbers: ["5511888880001"],
					general: false,
					knownSpammer: true,
					reason: "flood"
				})
			})
		).json();
		assert.ok(withSpammer.data.some((r) => r.knownSpammer && r.ok));
		assert.deepStrictEqual(spammerCalls, [
			{ n: "5511888880001", reason: "flood", addedBy: "admin-bloqueios" }
		]);
		// Unblock
		await fetch(`${base}/api/admin/blocks/unblock`, {
			method: "POST",
			headers: H,
			body: JSON.stringify({ numbers: ["5511999990001"], instanceIds: ["bot-a"], general: true })
		});
		assert.strictEqual(repo.getRecord("5511999990001"), null);
		// Auditoria tem entradas
		const auditRows = (await (await fetch(`${base}/api/admin/blocks/audit`, { headers: H })).json())
			.data;
		assert.ok(auditRows.some((r) => r.action === "block"));
		assert.ok(auditRows.some((r) => r.action === "refresh"));
		console.log("✓ rotas: auth, lista, block, reason, refresh/list, preview, unblock, audit");
	} finally {
		server.close();
	}
	console.log("Todos os testes de blocksRoutes passaram.");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
