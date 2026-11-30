process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const axios = require("axios");
const express = require("express");
const path = require("path");
const fs = require("fs");

const CommandDraftModule = require("../services/CommandDraftService");
const { CommandDraftService, DraftRejected, normalizeDraft, LIMIT_PER_HOUR } = CommandDraftModule;
const { registerManagementRoutes } = require("../BotAPI/routes/managementRoutes");
const { registerIndexRoutes } = require("../BotAPI/routes/indexRoutes");
const { COMMAND_LIMIT_BOUNDS, validateCommandLimits } = require("../utils/CommandLimits");
const { WEBHOOK_BOUNDS, validateGroupWebhooks } = require("../utils/GroupWebhooks");
const { NICK_BOUNDS } = require("../utils/GroupMembers");
const GroupMonitoringService = require("../services/GroupMonitoringService");
const { validateGroupStreams, addedStreamChannels } = require("../utils/GroupStreams");

const GROUP_ID = "120363000000000099@g.us";
const HOUR_MS = 60 * 60 * 1000;

const fakeLlm = (answers) => {
	const calls = [];
	return {
		calls,
		getCompletion: async (opts) => {
			calls.push(opts);
			const next = answers.length > 1 ? answers.shift() : answers[0];
			return typeof next === "string" ? next : JSON.stringify(next);
		}
	};
};

const goodAnswer = {
	trigger: "!BomDia",
	responses: ["Bom dia, {pessoa}! Hoje é {day}. ☀️", "Bom diaaa {pessoa}"],
	sendAllResponses: false,
	adminOnly: false,
	reply: true,
	cooldown: 30,
	note: "Confira o tom."
};

function testNormalize() {
	const draft = normalizeDraft(goodAnswer, { prefix: "!", existingTriggers: [] });
	assert.strictEqual(draft.command.startsWith, "bomdia");
	assert.strictEqual(draft.command.responses.length, 2);
	assert.strictEqual(draft.command.cooldown, 30);
	assert.strictEqual(draft.note, "Confira o tom.");

	const clash = normalizeDraft(goodAnswer, {
		prefix: "!",
		existingTriggers: ["bomdia", "bomdia2"]
	});
	assert.strictEqual(clash.command.startsWith, "bomdia3");
	assert.match(clash.note, /virou !bomdia3/);

	const media = normalizeDraft(
		{
			...goodAnswer,
			responses: ["{image-gato.jpg} olha o gato", "{audio-x.mp3}", ...Array(20).fill("oi")],
			cooldown: 999999,
			sendAllResponses: true
		},
		{ prefix: "#" }
	);
	assert.deepStrictEqual(media.command.responses.slice(0, 2), ["olha o gato", "oi"]);
	assert.strictEqual(media.command.responses.length, 10);
	assert.strictEqual(media.command.cooldown, 3600);
	assert.strictEqual(media.command.sendAllResponses, true);

	const single = normalizeDraft({ ...goodAnswer, responses: ["só uma"], sendAllResponses: true });
	assert.strictEqual(single.command.sendAllResponses, false);

	assert.throws(() => normalizeDraft({ ...goodAnswer, trigger: "  !  " }), DraftRejected);
	assert.throws(
		() => normalizeDraft({ ...goodAnswer, responses: ["{image-a.jpg}"] }),
		DraftRejected
	);
	assert.throws(() => normalizeDraft(null), DraftRejected);
	console.log("OK: rascunho da IA é normalizado e limitado");
}

async function testService() {
	let now = 1_000_000;
	const llm = fakeLlm([goodAnswer]);
	const service = new CommandDraftService({ llm, now: () => now });
	const draft = await service.draft({
		groupId: GROUP_ID,
		description: "um bom dia com o nome",
		prefix: "!",
		existingTriggers: []
	});
	assert.strictEqual(draft.command.startsWith, "bomdia");
	const prompt = llm.calls[0].systemContext;
	assert.match(prompt, /\{pessoa\}/);
	assert.doesNotMatch(
		prompt,
		/\{nomeCanal\}/,
		"variáveis de live não entram no prompt de comandos"
	);
	assert.doesNotMatch(
		prompt,
		/\{plural_s\}/,
		"variáveis de boas-vindas não entram no prompt de comandos"
	);
	assert.strictEqual(llm.calls[0].response_format.json_schema.name, "custom_command_draft");
	assert.ok(!llm.calls[0].systemContext.includes(GROUP_ID));

	for (let i = 1; i < LIMIT_PER_HOUR; i++) {
		await service.draft({
			groupId: GROUP_ID,
			description: "um bom dia com o nome",
			prefix: "!",
			existingTriggers: []
		});
	}
	await assert.rejects(
		service.draft({
			groupId: GROUP_ID,
			description: "um bom dia com o nome",
			prefix: "!",
			existingTriggers: []
		}),
		(err) => err instanceof DraftRejected && err.reason === "rate_limit"
	);
	await service.draft({
		groupId: "120363000000000098@g.us",
		description: "outro grupo não divide a cota",
		prefix: "!",
		existingTriggers: []
	});
	now += HOUR_MS + 1;
	await service.draft({
		groupId: GROUP_ID,
		description: "depois de uma hora volta",
		prefix: "!",
		existingTriggers: []
	});

	const broken = new CommandDraftService({ llm: fakeLlm(["isso não é json"]) });
	await assert.rejects(
		broken.draft({
			groupId: GROUP_ID,
			description: "um comando qualquer",
			prefix: "!",
			existingTriggers: []
		}),
		(err) => err.reason === "invalid_output"
	);
	await assert.rejects(
		broken.draft({ groupId: GROUP_ID, description: "curto", prefix: "!", existingTriggers: [] }),
		(err) => err.reason === "too_short"
	);
	console.log("OK: serviço limita por grupo e recusa saída inválida");
}

async function testRoute() {
	const llm = fakeLlm([goodAnswer]);
	CommandDraftModule.getInstance().llm = llm;
	let expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
	const app = express();
	app.use(express.json());
	registerManagementRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		generalLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		database: {
			getGroup: async (id) => ({ id, prefix: "!" }),
			getCustomCommands: async () => [
				{ startsWith: "bomdia", deleted: false },
				{ startsWith: "antigo", deleted: true }
			]
		},
		readWebManagementToken: async (token) =>
			token === "tok-ok" ? { groupId: GROUP_ID, expiresAt } : null
	});
	const server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const url = `http://127.0.0.1:${server.address().port}/api/custom-commands/${encodeURIComponent(GROUP_ID)}/ai-draft`;
	const post = (body) => axios.post(url, body, { validateStatus: () => true });
	try {
		const ok = await post({ token: "tok-ok", description: "um bom dia com o nome da pessoa" });
		assert.strictEqual(ok.status, 200);
		assert.strictEqual(
			ok.data.draft.command.startsWith,
			"bomdia2",
			"o gatilho que já existe é trocado"
		);
		assert.strictEqual(llm.calls.length, 1);

		const wrong = await post({ token: "outro", description: "um bom dia com o nome da pessoa" });
		assert.strictEqual(wrong.status, 401);

		expiresAt = new Date(Date.now() - 1000).toISOString();
		const expired = await post({ token: "tok-ok", description: "um bom dia com o nome da pessoa" });
		assert.strictEqual(expired.status, 401);
		const base = `http://127.0.0.1:${server.address().port}/api/custom-commands/${encodeURIComponent(GROUP_ID)}`;
		const opts = { validateStatus: () => true };
		const command = { startsWith: "novo", responses: ["oi"] };
		for (const call of [
			() => axios.post(base, { token: "tok-ok", command }, opts),
			() => axios.put(`${base}/bomdia`, { token: "tok-ok", command }, opts),
			() => axios.delete(`${base}/bomdia?token=tok-ok`, opts),
			() => axios.get(`${base}/export-zip?token=tok-ok`, opts)
		])
			assert.strictEqual((await call()).status, 401, "link vencido não altera comandos");
		expiresAt = new Date(Date.now() + HOUR_MS).toISOString();

		const short = await post({ token: "tok-ok", description: "oi" });
		assert.strictEqual(short.status, 422);

		let last;
		for (let i = 0; i < LIMIT_PER_HOUR; i++)
			last = await post({ token: "tok-ok", description: "um bom dia com o nome da pessoa" });
		assert.strictEqual(last.status, 429);
		assert.match(last.data.message, /rascunhos nesta hora/);
		assert.strictEqual(llm.calls.length, LIMIT_PER_HOUR, "nenhuma chamada ao LLM passa do limite");
		console.log("OK: rota do rascunho confere token, validade e limite");
	} finally {
		server.close();
	}
}

function testCommandLimitsMatchServer() {
	assert.deepStrictEqual(
		panelConst("limits.js", "LIMITS"),
		{ ...COMMAND_LIMIT_BOUNDS },
		"o painel usa os limites do servidor"
	);

	const fromPanel = [
		{ command: "sticker", maxUses: 3, hours: 24, scope: "user", ignoreAdmins: true },
		{ command: "roleta", maxUses: 1, hours: 720, scope: "global", ignoreAdmins: false }
	];
	const checked = validateCommandLimits(fromPanel);
	assert.strictEqual(checked.valid, true);
	assert.deepStrictEqual(checked.limits, fromPanel, "o formato do painel passa sem mudar");
	console.log("OK: frequência de comandos do painel segue os limites do servidor");
}

function testVariablesCatalog() {
	const file = path.join(__dirname, "../../public/manage/variables.json");
	const data = JSON.parse(fs.readFileSync(file, "utf8"));
	const categories = new Set(data.categories.map((c) => c.id));
	const seen = new Set();
	for (const v of data.variables) {
		assert.ok(categories.has(v.category), `${v.code} tem categoria conhecida`);
		assert.match(v.code, /^\{[^{}\s]+\}$/, `${v.code} tem formato de variável`);
		const key = `${v.scope || "commands"}:${v.code}`;
		assert.ok(!seen.has(key), `${v.code} aparece uma vez por contexto`);
		seen.add(key);
		if (v.pattern)
			assert.ok(new RegExp(v.pattern).test(v.code), `${v.code} casa com o próprio padrão`);
	}
	const processor = fs.readFileSync(
		path.join(__dirname, "../utils/CustomVariableProcessor.js"),
		"utf8"
	);
	for (const v of data.variables.filter((x) => !x.scope && !x.pattern && x.category !== "stream")) {
		const name = v.code.slice(1, -1);
		assert.ok(processor.includes(name), `${v.code} é tratada pelo CustomVariableProcessor`);
	}
	console.log("OK: catálogo de variáveis do painel é consistente");
}

async function testPanelPages() {
	const app = express();
	registerIndexRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res) => res.status(401).end(),
		isAdmin: () => false,
		setAdminSessionCookie: () => {},
		clearAdminSessionCookie: () => {},
		readWebManagementToken: () => null,
		logger: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
		database: {},
		serviceProviderService: {}
	});
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		const fresh = await fetch(`${base}/manage/tok-teste`);
		const freshBody = await fresh.text();
		assert.strictEqual(fresh.status, 200);
		assert.match(freshBody, /\/manage\/app\.js/, "o painel novo é o padrão");
		assert.match(fresh.headers.get("cache-control") || "", /no-store/);

		const classic = await fetch(`${base}/manage/tok-teste?classic=1`);
		assert.match(await classic.text(), /management\.js/, "?classic=1 abre o painel antigo");

		for (const mod of [
			"/manage/app.js",
			"/manage/kit.js",
			"/manage/commands.js",
			"/manage/limits.js",
			"/manage/schedules.js",
			"/manage/leave.js",
			"/manage/webhooks.js",
			"/manage/backup.js",
			"/manage/members.js",
			"/manage/warnings.js",
			"/manage/dossiers.js",
			"/manage/monitoring.js",
			"/manage/streams.js",
			"/manage/variables.json"
		]) {
			const res = await fetch(`${base}${mod}?v=abc`);
			assert.strictEqual(res.status, 200, `${mod} servido`);
			assert.strictEqual(res.headers.get("cache-control"), "no-cache", `${mod} revalida sempre`);
			if (mod.endsWith(".js")) assert.match(res.headers.get("content-type") || "", /javascript/);
		}
		console.log("OK: /manage/:token abre o painel novo e ?classic=1 o antigo");
	} finally {
		server.close();
	}
}

function panelConst(file, name) {
	const source = fs.readFileSync(path.join(__dirname, "../../public/manage", file), "utf8");
	const literal = source.match(new RegExp(`export const ${name} = (\\{[^}]*\\});`));
	assert.ok(literal, `${file} declara ${name}`);
	return new Function(`return ${literal[1]}`)();
}

function testWebhooksMatchServer() {
	assert.deepStrictEqual(
		panelConst("webhooks.js", "WEBHOOKS"),
		{ ...WEBHOOK_BOUNDS },
		"o painel usa os limites de webhook do servidor"
	);
	const fromPanel = [
		{
			name: "vendas",
			header: { name: "x-token", value: "segredo-de-teste" },
			headerValue: "include",
			template: "Venda nova de {{cliente.nome}}",
			createdAt: 1700000000000
		},
		{
			name: "deploy",
			header: { name: "x-hub", value: "outro" },
			headerValue: "match",
			template: "Deploy feito",
			botId: "bot-teste"
		}
	];
	const ok = validateGroupWebhooks(fromPanel);
	assert.strictEqual(ok.valid, true);
	assert.deepStrictEqual(ok.webhooks, fromPanel, "o formato do painel passa sem mudar");

	const one = fromPanel[0];
	for (const [list, why] of [
		[[{ ...one, header: { name: "x token", value: "a" } }], "cabeçalho com espaço"],
		[[{ ...one, header: { name: "x-token", value: "" } }], "segredo vazio"],
		[[{ ...one, template: "  " }], "mensagem vazia"],
		[[one, { ...one }], "nome repetido"],
		[Array.from({ length: 11 }, (_, i) => ({ ...one, name: `w${i}` })), "mais de 10"],
		["nada", "não é lista"]
	])
		assert.strictEqual(validateGroupWebhooks(list).valid, false, why);
	assert.strictEqual(
		validateGroupWebhooks([{ ...one, headerValue: "regex" }]).webhooks[0].headerValue,
		"match",
		"modo desconhecido vira match"
	);
	console.log("OK: webhooks do painel seguem as regras do servidor");
}

async function testWebhookRoutes() {
	const saved = [];
	let reloads = 0;
	const expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
	const app = express();
	app.use(express.json());
	registerManagementRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		generalLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		database: {
			getGroup: async (id) => ({ id, name: "grupo-teste", webhooks: [] }),
			getGroupByName: async () => null,
			saveGroup: async (group) => saved.push(group)
		},
		reloadWebhooks: async () => reloads++,
		readWebManagementToken: async (token) =>
			token === "tok-ok" ? { groupId: GROUP_ID, botId: "bot-teste", expiresAt } : null
	});
	const server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const root = `http://127.0.0.1:${server.address().port}`;
	const opts = { validateStatus: () => true };
	const env = { on: process.env.GROUP_WEBHOOKS, domain: process.env.GROUP_WEBHOOKS_DOMAIN };
	try {
		process.env.GROUP_WEBHOOKS = "1";
		process.env.GROUP_WEBHOOKS_DOMAIN = "https://webhooks.example.com/";
		const session = await axios.get(`${root}/api/validate-token?token=tok-ok`, opts);
		assert.strictEqual(
			session.data.webhookUrl,
			"https://webhooks.example.com/bot-teste/120363000000000099",
			"o painel recebe o endereço que o servidor de webhooks escuta"
		);
		delete process.env.GROUP_WEBHOOKS;
		const off = await axios.get(`${root}/api/validate-token?token=tok-ok`, opts);
		assert.strictEqual(off.data.webhookUrl, null, "sem servidor de webhooks, sem endereço");

		const update = (webhooks) =>
			axios.post(
				`${root}/api/update-group`,
				{ token: "tok-ok", groupId: GROUP_ID, changes: { webhooks } },
				opts
			);
		const bad = await update([
			{ name: "x", header: { name: "x token", value: "a" }, template: "t" }
		]);
		assert.strictEqual(bad.status, 400);
		assert.strictEqual(saved.length, 0, "webhook inválido não é salvo");

		const good = await update([
			{ name: " vendas ", header: { name: "x-token", value: "abc" }, template: "oi {{a}}" }
		]);
		assert.strictEqual(good.status, 200);
		assert.deepStrictEqual(saved[0].webhooks, [
			{
				name: "vendas",
				header: { name: "x-token", value: "abc" },
				headerValue: "match",
				template: "oi {{a}}"
			}
		]);
		assert.strictEqual(reloads, 1, "salvar webhooks recarrega o servidor de webhooks");

		await axios.post(
			`${root}/api/update-group`,
			{ token: "tok-ok", groupId: GROUP_ID, changes: { prefix: "#" } },
			opts
		);
		assert.strictEqual(reloads, 1, "salvar outra coisa não recarrega os webhooks");
		console.log("OK: rotas validam webhooks, recarregam e dão o endereço certo");
	} finally {
		for (const [key, value] of [
			["GROUP_WEBHOOKS", env.on],
			["GROUP_WEBHOOKS_DOMAIN", env.domain]
		])
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		server.close();
	}
}

async function testMemberRoutes() {
	const saved = [];
	const stored = {
		id: GROUP_ID,
		name: "grupo-teste",
		nicks: [],
		warnings: [
			{ jid: "5511999990001@s.whatsapp.net", numero: "5511999990001", count: 2 },
			{ jid: "5511999990002@s.whatsapp.net", numero: "5511999990002", count: 1 },
			{ jid: "5511999990003@s.whatsapp.net", numero: "5511999990003", count: 3 }
		]
	};
	const expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
	const app = express();
	app.use(express.json());
	registerManagementRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		generalLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		database: {
			getGroup: async () => JSON.parse(JSON.stringify(stored)),
			getGroupByName: async () => null,
			saveGroup: async (group) => {
				saved.push(group);
				Object.assign(stored, JSON.parse(JSON.stringify(group)));
			}
		},
		readWebManagementToken: async (token) =>
			token === "tok-ok" ? { groupId: GROUP_ID, botId: "bot-teste", expiresAt } : null
	});
	const server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const root = `http://127.0.0.1:${server.address().port}`;
	const opts = { validateStatus: () => true };
	try {
		const update = (nicks) =>
			axios.post(
				`${root}/api/update-group`,
				{ token: "tok-ok", groupId: GROUP_ID, changes: { nicks } },
				opts
			);
		const bad = await update([{ numero: "", apelido: "Ana" }]);
		assert.strictEqual(bad.status, 400, "apelido sem número é recusado");
		assert.strictEqual((await update("ana")).status, 400, "apelidos precisam ser uma lista");
		assert.strictEqual(saved.length, 0);

		const good = await update([
			{ numero: "5511999990001@s.whatsapp.net", apelido: "  Ana  " },
			{ numero: "5511999990002@s.whatsapp.net", apelido: "   " },
			{ numero: "5511999990003@s.whatsapp.net", apelido: "Um apelido comprido demais aqui" },
			{ numero: "5511999990001@s.whatsapp.net", apelido: "Aninha" }
		]);
		assert.strictEqual(good.status, 200);
		assert.deepStrictEqual(stored.nicks, [
			{ numero: "5511999990001@s.whatsapp.net", apelido: "Aninha" },
			{
				numero: "5511999990003@s.whatsapp.net",
				apelido: "Um apelido comprido demais aqui".slice(0, NICK_BOUNDS.maxNickLength)
			}
		]);

		const remove = (body, token = "tok-ok") =>
			axios.post(`${root}/api/group-warnings/remove`, { token, groupId: GROUP_ID, ...body }, opts);
		assert.strictEqual((await remove({ numero: "5511999990001" }, "tok-x")).status, 401);
		assert.strictEqual((await remove({})).status, 400, "sem número nem all, nada sai");
		assert.strictEqual((await remove({ all: "true" })).status, 400, "all precisa ser true");

		stored.warnings.push({
			jid: "5511999990004@s.whatsapp.net",
			numero: "5511999990004",
			count: 1
		});
		const one = await remove({ numero: "5511999990001@s.whatsapp.net" });
		assert.strictEqual(one.status, 200);
		assert.strictEqual(one.data.removed, 1);
		assert.deepStrictEqual(
			stored.warnings.map((w) => w.numero),
			["5511999990002", "5511999990003", "5511999990004"],
			"tira só a pessoa escolhida e mantém advertência dada depois de abrir o painel"
		);
		assert.deepStrictEqual(one.data.warnings, stored.warnings, "devolve a lista atual");

		const before = saved.length;
		const none = await remove({ numero: "5511999990009" });
		assert.strictEqual(none.data.removed, 0);
		assert.strictEqual(saved.length, before, "quem não tem advertência não regrava o grupo");

		const all = await remove({ all: true });
		assert.strictEqual(all.data.removed, 3);
		assert.deepStrictEqual(stored.warnings, []);
		console.log("OK: rotas validam apelidos e tiram advertências sem perder as novas");
	} finally {
		server.close();
	}
}

function testNicksMatchServer() {
	assert.strictEqual(
		panelConst("members.js", "NICKS").maxNickLength,
		NICK_BOUNDS.maxNickLength,
		"o painel usa o tamanho de apelido do servidor"
	);
	console.log("OK: tamanho do apelido igual no painel e no servidor");
}

function fakeMonitoringDb() {
	const state = {
		rules: [
			{ id: 2, group_id: GROUP_ID, type: "word", pattern: "palavra um" },
			{ id: 7, group_id: GROUP_ID, type: "word", pattern: "palavra dois" },
			{ id: 9, group_id: GROUP_ID, type: "regex", pattern: "/teste\\d+/i" }
		],
		occurrences: [
			{ id: 2, group_id: GROUP_ID, is_read: 0, pattern: "palavra um" },
			{ id: 5, group_id: GROUP_ID, is_read: 0, pattern: "palavra dois" }
		],
		selects: []
	};
	return {
		state,
		getSQLiteDb: () => null,
		dbAll: async (db, sql, params) => {
			state.selects.push(sql);
			if (sql.includes("FROM monitoring_rules")) return state.rules.map((r) => ({ ...r }));
			const unreadOnly = sql.includes("is_read = 0");
			const rows = state.occurrences.filter((o) => !unreadOnly || !o.is_read);
			return (sql.includes("DESC") ? [...rows].reverse() : rows).map((o) => ({ ...o }));
		},
		dbRun: async (db, sql, params) => {
			if (sql.startsWith("DELETE FROM monitoring_rules"))
				state.rules = state.rules.filter((r) => r.id !== params[0]);
			if (sql.startsWith("UPDATE monitoring_occurrences SET is_read = 1 WHERE id"))
				state.occurrences.find((o) => o.id === params[0]).is_read = 1;
			return { changes: 1 };
		}
	};
}

async function testMonitoringRoutes() {
	const db = fakeMonitoringDb();
	const previous = GroupMonitoringService.instance;
	GroupMonitoringService.instance = new GroupMonitoringService({ database: db });
	const expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
	const app = express();
	app.use(express.json());
	registerManagementRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		generalLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		database: { getGroup: async () => ({ id: GROUP_ID }) },
		readWebManagementToken: async (token) =>
			token === "tok-ok" ? { groupId: GROUP_ID, botId: "bot-teste", expiresAt } : null
	});
	const server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const root = `http://127.0.0.1:${server.address().port}`;
	const opts = { validateStatus: () => true };
	try {
		const del = (ruleId, token = "tok-ok") =>
			axios.delete(`${root}/api/group-monitoring/rule`, {
				...opts,
				data: { token, groupId: GROUP_ID, ruleId }
			});
		assert.strictEqual((await del(2, "tok-x")).status, 401);
		const gone = await del(2);
		assert.strictEqual(gone.status, 200);
		assert.deepStrictEqual(
			db.state.rules.map((r) => r.id),
			[7, 9],
			"o painel tira a regra pelo id, não pela posição"
		);
		assert.strictEqual((await del(1)).status, 400, "id que não existe não tira nada");
		assert.strictEqual(db.state.rules.length, 2);

		const mark = (body) =>
			axios.post(
				`${root}/api/group-monitoring/mark-read`,
				{ token: "tok-ok", groupId: GROUP_ID, ...body },
				opts
			);
		const one = await mark({ occurrenceId: 2 });
		assert.strictEqual(one.status, 200);
		assert.deepStrictEqual(
			db.state.occurrences.map((o) => o.is_read),
			[1, 0],
			"o painel marca a ocorrência pelo id"
		);

		const data = await GroupMonitoringService.instance.getGroupData(GROUP_ID);
		assert.deepStrictEqual(
			data.occurrences.map((o) => o.id),
			[5, 2],
			"o painel recebe as ocorrências mais novas primeiro"
		);
		console.log("OK: monitoramento pelo painel usa o id e mostra as mais novas");
	} finally {
		server.close();
		GroupMonitoringService.instance = previous;
	}
}

function testMonitoringMatchServer() {
	const panel = panelConst("monitoring.js", "MONITORING");
	const service = new GroupMonitoringService({ database: fakeMonitoringDb() });
	assert.strictEqual(panel.maxRules, service.MAX_RULES_PER_GROUP);
	assert.strictEqual(panel.minWordLength, service.MIN_PATTERN_LENGTH);
	console.log("OK: limites do monitoramento iguais no painel e no servidor");
}

function testStreamsMatchServer() {
	const panel = panelConst("streams.js", "STREAMS");
	const routes = fs.readFileSync(
		path.join(__dirname, "../BotAPI/routes/managementRoutes.js"),
		"utf8"
	);
	const fallback = routes.match(/LIMIT_STREAMS, 10\) \|\| (\d+)/);
	assert.ok(fallback, "o servidor tem um limite padrão de canais");
	assert.strictEqual(
		panel.defaultLimit,
		Number(fallback[1]),
		"o painel usa o limite padrão do servidor"
	);

	const catalog = JSON.parse(
		fs.readFileSync(path.join(__dirname, "../../public/manage/variables.json"), "utf8")
	);
	const system = fs.readFileSync(path.join(__dirname, "../StreamSystem.js"), "utf8");
	const streamVars = catalog.variables.filter((v) => v.category === "stream");
	assert.ok(
		streamVars.some((v) => v.code === "{canal}"),
		"o painel conhece {canal}"
	);
	for (const v of streamVars)
		assert.ok(system.includes(`/${v.code}/g`), `${v.code} é trocada no aviso de live`);

	const changes = {
		twitch: [{ channel: " canaldaana ", onConfig: { media: [] } }],
		tiktok: null
	};
	assert.strictEqual(validateGroupStreams(changes).valid, true);
	assert.strictEqual(changes.twitch[0].channel, "canaldaana", "o nome do canal perde os espaços");
	assert.deepStrictEqual(changes.tiktok, [], "lista nula vira vazia");
	for (const [bad, why] of [
		[{ twitch: "canal" }, "não é lista"],
		[{ kick: [null] }, "canal nulo"],
		[{ youtube: [{ channel: "" }] }, "sem nome"],
		[{ youtube: [{ channel: "dois nomes" }] }, "com espaço"],
		[{ twitch: [{ channel: "Ana" }, { channel: "ana" }] }, "repetido"]
	])
		assert.strictEqual(validateGroupStreams(bad).valid, false, why);

	const future = new Date(Date.now() + HOUR_MS).toISOString();
	assert.deepStrictEqual(
		addedStreamChannels(
			{ twitch: [{ channel: "Ana" }], youtube: [] },
			{
				twitch: [{ channel: "ana" }, { channel: "bia" }],
				youtube: [{ channel: "pausado", pausedUntil: future }, { channel: "UCteste" }]
			}
		),
		[
			{ platform: "twitch", channel: "bia" },
			{ platform: "youtube", channel: "UCteste" }
		],
		"só os canais novos e não pausados entram no monitor"
	);
	console.log("OK: avisos de live do painel seguem as regras do servidor");
}

async function testStreamRoutes() {
	const expiresAt = new Date(Date.now() + HOUR_MS).toISOString();
	const saved = [];
	const subscribed = [];
	let group = null;
	const app = express();
	app.use(express.json());
	registerManagementRoutes({
		app,
		bots: [],
		authenticateBasic: (req, res, next) => next(),
		strictLimiter: (req, res, next) => next(),
		generalLimiter: (req, res, next) => next(),
		logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
		database: {
			getGroup: async () => JSON.parse(JSON.stringify(group)),
			getGroupByName: async () => null,
			saveGroup: async (g) => saved.push(g)
		},
		readWebManagementToken: async (token) =>
			token === "tok-ok" ? { groupId: GROUP_ID, botId: "bot-teste", expiresAt } : null
	});
	const monitorPath = require.resolve("../services/StreamMonitor");
	const previousMonitor = require.cache[monitorPath];
	require.cache[monitorPath] = {
		id: monitorPath,
		filename: monitorPath,
		loaded: true,
		exports: {
			instance: {
				isMonitoring: true,
				subscribe: (channel, platform) => subscribed.push(`${platform}:${channel}`) > 0
			}
		}
	};
	const previousLimit = process.env.LIMIT_STREAMS;
	process.env.LIMIT_STREAMS = "3";
	const server = app.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const root = `http://127.0.0.1:${server.address().port}`;
	const opts = { validateStatus: () => true };
	const update = (changes) =>
		axios.post(`${root}/api/update-group`, { token: "tok-ok", groupId: GROUP_ID, changes }, opts);
	const channel = (name) => ({
		channel: name,
		onConfig: { media: [{ type: "text", content: "oi" }] }
	});
	try {
		const session = await axios.get(`${root}/api/validate-token?token=tok-ok`, opts);
		assert.strictEqual(session.data.streamLimit, 3, "o painel recebe o limite de canais");

		group = { id: GROUP_ID, name: "grupo-teste", twitch: [channel("ana"), channel("bia")] };
		const over = await update({ youtube: [channel("UCum"), channel("UCdois")] });
		assert.strictEqual(over.status, 400, "conta os canais de todas as plataformas");
		assert.match(over.data.message, /até 3 canais/);
		assert.strictEqual(saved.length, 0);

		const ok = await update({ youtube: [channel("UCum")] });
		assert.strictEqual(ok.status, 200);
		assert.deepStrictEqual(subscribed, ["youtube:UCum"], "o canal novo entra no monitor na hora");

		const edit = await update({ twitch: [channel("ana"), { ...channel("bia"), useAI: true }] });
		assert.strictEqual(edit.status, 200);
		assert.deepStrictEqual(subscribed, ["youtube:UCum"], "editar canal não inscreve de novo");

		const bad = await update({ twitch: [channel("ana"), channel("ANA")] });
		assert.strictEqual(bad.status, 400, "canal repetido é recusado");

		group = {
			id: GROUP_ID,
			name: "grupo-teste",
			kick: ["a", "b", "c", "d", "e"].map(channel)
		};
		const shrink = await update({ kick: ["a", "b", "c", "d"].map(channel) });
		assert.strictEqual(shrink.status, 200, "grupo acima do limite consegue tirar canais");
		const other = await update({ prefix: "#" });
		assert.strictEqual(other.status, 200, "grupo acima do limite salva outras coisas");
		const grow = await update({ kick: ["a", "b", "c", "d", "e", "f"].map(channel) });
		assert.strictEqual(grow.status, 400, "grupo acima do limite não ganha canal");
		console.log("OK: rotas contam o limite de canais e inscrevem os novos no monitor");
	} finally {
		if (previousMonitor) require.cache[monitorPath] = previousMonitor;
		else delete require.cache[monitorPath];
		if (previousLimit === undefined) delete process.env.LIMIT_STREAMS;
		else process.env.LIMIT_STREAMS = previousLimit;
		server.close();
	}
}

async function main() {
	testNormalize();
	await testService();
	await testRoute();
	testVariablesCatalog();
	testCommandLimitsMatchServer();
	testWebhooksMatchServer();
	await testWebhookRoutes();
	testNicksMatchServer();
	await testMemberRoutes();
	testMonitoringMatchServer();
	await testMonitoringRoutes();
	testStreamsMatchServer();
	await testStreamRoutes();
	await testPanelPages();
	console.log("\nTodos os testes do painel novo passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
