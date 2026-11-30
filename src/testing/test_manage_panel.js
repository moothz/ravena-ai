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
	const source = fs.readFileSync(path.join(__dirname, "../../public/manage/limits.js"), "utf8");
	const literal = source.match(/export const LIMITS = (\{[^}]*\});/);
	assert.ok(literal, "limits.js declara LIMITS");
	const panel = new Function(`return ${literal[1]}`)();
	assert.deepStrictEqual(panel, { ...COMMAND_LIMIT_BOUNDS }, "o painel usa os limites do servidor");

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

async function main() {
	testNormalize();
	await testService();
	await testRoute();
	testVariablesCatalog();
	testCommandLimitsMatchServer();
	await testPanelPages();
	console.log("\nTodos os testes do painel novo passaram.");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
