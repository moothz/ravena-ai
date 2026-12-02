// Public command + scheduler contract. Real temporary SQLite; no real bot data or network.
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const DatabaseSync = require("better-sqlite3");

async function main() {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-tracks-"));
	const file = path.join(temp, "correios.db");
	let conn = new DatabaseSync(file);
	// Legacy schema/data must migrate without losing subscriptions.
	conn.exec(`CREATE TABLE tracks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT,
		chat_id TEXT, code TEXT, description TEXT, last_event_text TEXT,
		last_event_date TEXT, last_check INTEGER, UNIQUE(chat_id, code));`);
	const db = {
		getSQLiteDb: (name, schema) => conn.exec(schema),
		dbAll: async (name, sql, params = []) => conn.prepare(sql).all(...params),
		dbGet: async (name, sql, params = []) => conn.prepare(sql).get(...params),
		dbRun: async (name, sql, params = []) => conn.prepare(sql).run(...params)
	};
	let response = { events: [] };
	let getCalls = 0;
	let postFails = false;
	let getFails = false;
	let holdGet;
	const api = {
		get: async () => {
			getCalls++;
			if (holdGet) await holdGet;
			if (getFails) throw new Error("offline");
			return { data: response };
		},
		post: async () => {
			if (postFails) throw new Error("offline");
			return { data: {} };
		}
	};
	const jobs = [];
	const cron = {
		schedule: (...args) => {
			jobs.push(args);
			return { stop() {} };
		}
	};
	const telemetry = { setAttrs() {}, withSpan: (name, opts, fn) => fn({}), recordError() {} };
	const originalLoad = Module._load;
	const modulePath = require.resolve("../functions/CorreiosCommands");
	function load(enabled = true) {
		if (enabled) process.env.CORREIOS_API = "http://tracking.invalid";
		else delete process.env.CORREIOS_API;
		delete require.cache[modulePath];
		Module._load = function (request, parent, isMain) {
			if (parent?.filename === modulePath) {
				if (request === "../utils/Database") return { getInstance: () => db };
				if (request === "../utils/Logger")
					return class {
						warn() {}
						error() {}
						info() {}
					};
				if (request === "axios") return api;
				if (request === "node-cron") return cron;
				if (request === "../telemetry") return telemetry;
			}
			return originalLoad.call(this, request, parent, isMain);
		};
		try {
			return require(modulePath);
		} finally {
			Module._load = originalLoad;
		}
	}
	const sent = [];
	let sendFails = false;
	const bot = {
		id: "test-bot",
		sendMessage: async (chat, text) => {
			if (sendFails) throw Object.assign(new Error("blocked"), { code: "PV_COLD_BLOCKED" });
			sent.push({ chat, text });
		}
	};
	const message = {
		group: "test-group",
		author: "test-user",
		origin: { id: { _serialized: "test-message" } }
	};
	let mod = load(false);
	const invoke = (name, args = [], msg = message, instance = bot) => {
		const command = mod.commands.find((c) => c.name === name || c.aliases.includes(name));
		assert.ok(command, `Missing command ${name}`);
		return command.method(instance, msg, args, {});
	};
	const event = (text, date = "2026-12-02 08:00:00") => ({
		events: [
			{
				descricao: text,
				dtHrCriado: { date },
				unidade: { endereco: { cidade: "Cidade teste", uf: "SP" } }
			}
		]
	});
	try {
		assert.match((await invoke("rastreio")).content, /CORREIOS_API/);
		await mod.inicializarRastreio(bot);
		assert.equal(jobs.length, 0);
		console.log("PASS missing configuration remains discoverable");
		mod = load();
		await Promise.all([mod.inicializarRastreio(bot), mod.inicializarRastreio(bot)]);
		assert.equal(jobs.length, 1);
		assert.equal(jobs[0][0], "0 9,15 * * *");
		assert.equal(jobs[0][2].timezone, "America/Sao_Paulo");
		await jobs[0][1]();
		assert.equal(getCalls, 0);
		assert.match((await invoke("rastreio")).content, /!rastreio-add/);
		assert.match((await invoke("rastreio-add", ["bad"])).content, /inválido/i);
		console.log("PASS schedule singleton, timezone, empty list, invalid code");
		response = event("Objeto postado");
		assert.match(
			(await invoke("rastreio-add", ["aa123456789br", "Teclado"])).content,
			/Use !rastreio/
		);
		await invoke("rastreio-add", ["AA123456789BR", "Duplicado"]);
		let list = await invoke("rastreio");
		assert.equal((list.content.match(/AA123456789BR/g) || []).length, 1);
		assert.match(list.content, /Teclado/);
		const other = { ...message, group: "other-group" };
		assert.doesNotMatch((await invoke("rastreio", [], other)).content, /Teclado/);
		await invoke("correios", ["AA123456789BR"], other);
		assert.match((await invoke("correios-lista", [], other)).content, /AA123456789BR/);
		await invoke("correios-del", ["AA123456789BR"], other);
		await mod.checkAllPackages(bot);
		assert.equal(sent.length, 0, "initial status must not be announced again");
		console.log(
			"PASS registration, duplicate, chat isolation, legacy aliases, default description"
		);
		for (const text of [
			"Objeto não entregue ao destinatário",
			"Saiu para entrega ao destinatário",
			"Objeto devolvido ao remetente"
		]) {
			response = event(text);
			await jobs[0][1]();
			assert.match((await invoke("rastreio")).content, /Teclado/);
		}
		const count = sent.length;
		await mod.checkAllPackages(bot);
		assert.equal(sent.length, count);
		getFails = true;
		assert.match((await invoke("rastreio")).content, /Teclado/);
		assert.match((await invoke("rastreio")).content, /indisponível|último|atualizar/i);
		getFails = false;
		response = { events: [] };
		assert.match((await invoke("rastreio")).content, /Teclado/);
		response = { events: [{}] };
		assert.match((await invoke("rastreio")).content, /Teclado/);
		console.log(
			"PASS non-delivery statuses, unchanged status, outage, empty/malformed provider data"
		);
		response = event("Objeto entregue ao destinatário");
		sendFails = true;
		await mod.checkAllPackages(bot);
		assert.doesNotMatch((await invoke("rastreio")).content, /•.*Teclado/);
		// Simulate process/database restart while a delivery notification is pending.
		conn.close();
		conn = new DatabaseSync(file);
		mod = load();
		await mod.inicializarRastreio(bot);
		sendFails = false;
		await mod.checkAllPackages(bot);
		assert.equal(sent.length, count + 1);
		assert.match(sent.at(-1).text, /Teclado entregue! Removido dos rastreios ativos/);
		const afterDelivery = getCalls;
		await mod.checkAllPackages(bot);
		assert.equal(sent.length, count + 1);
		assert.equal(getCalls, afterDelivery, "delivered subscriptions stop polling");
		console.log(
			"PASS delivery archives immediately, durable retry after restart, no repeated notification"
		);
		response = event("Objeto postado");
		await invoke("rastreio-add", ["BB123456789BR"]);
		conn.close();
		conn = new DatabaseSync(file);
		mod = load();
		assert.match((await invoke("rastreio")).content, /BB123456789BR/);
		response = event("Objeto em trânsito");
		let release;
		holdGet = new Promise((resolve) => {
			release = resolve;
		});
		const before = getCalls;
		const checks = [mod.checkAllPackages(bot), mod.checkAllPackages(bot)];
		await new Promise((resolve) => setImmediate(resolve));
		release();
		await Promise.all(checks);
		holdGet = null;
		assert.equal(getCalls, before + 1, "concurrent scheduler calls coalesce");
		response = event("Objeto entregue ao destinatário");
		list = await invoke("rastreio");
		assert.doesNotMatch(list.content, /•.*BB123456789BR/);
		await mod.checkAllPackages(bot);
		console.log("PASS active persistence, concurrent polling, manual delivery cleanup");
		response = { events: [] };
		postFails = true;
		assert.match((await invoke("rastreio-add", ["CC123456789BR"])).content, /indisponível|tente/i);
		assert.doesNotMatch((await invoke("rastreio")).content, /CC123456789BR/);
		postFails = false;
		response = event("Objeto entregue ao destinatário");
		assert.match((await invoke("rastreio-add", ["DD123456789BR", "Livro"])).content, /entregue/);
		assert.doesNotMatch((await invoke("rastreio")).content, /•.*Livro/);
		console.log("PASS registration failure and already-delivered registration");
	} finally {
		Module._load = originalLoad;
		conn.close();
		fs.rmSync(temp, { recursive: true, force: true });
	}
}
main()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error);
		process.exit(1);
	});
