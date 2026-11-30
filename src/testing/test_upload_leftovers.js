"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const BetterSQLite = require("better-sqlite3");
const { withoutLeftovers, leftoverKeys } = require("../utils/uploadLeftovers");
const GroupMapper = require("../utils/db/mappers/GroupMapper");

const LEFTOVER = { file: "1764460000000-foto.jpg", uploadedAt: "2026-11-29T00:00:00.000Z" };
const greetings = {
	text: "Bem-vindo, {pessoa}!",
	image: { file: "1764400000000-boasvindas.jpg", caption: "" },
	1764460000000: LEFTOVER
};

function testFilter() {
	assert.deepStrictEqual(Object.keys(withoutLeftovers(greetings)).sort(), ["image", "text"]);
	assert.deepStrictEqual(leftoverKeys(greetings), ["1764460000000"]);
	assert.deepStrictEqual(withoutLeftovers({ 1764460000000: "texto" }), { 1764460000000: "texto" });
	assert.strictEqual(withoutLeftovers(null), null);
	console.log("OK: só sai entrada de chave numérica com arquivo");
}

function testMapper() {
	const group = GroupMapper.fromRow({
		id: "120363000000000099@g.us",
		greetings: JSON.stringify(greetings),
		farewells: JSON.stringify({ 1764460000001: LEFTOVER })
	});
	assert.deepStrictEqual(Object.keys(group.greetings).sort(), ["image", "text"]);
	assert.deepStrictEqual(group.farewells, {});
	console.log("OK: grupo carregado do banco já vem sem a sobra");
}

function testScript() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leftovers-"));
	const dbPath = path.join(dir, "core.db");
	const db = new BetterSQLite(dbPath);
	db.exec(
		"CREATE TABLE groups (id TEXT PRIMARY KEY, greetings TEXT, farewells TEXT, json_data TEXT)"
	);
	const insert = db.prepare("INSERT INTO groups VALUES (?, ?, ?, ?)");
	insert.run(
		"120363000000000099@g.us",
		JSON.stringify(greetings),
		"{}",
		JSON.stringify({ name: "teste", greetings, farewells: {} })
	);
	insert.run("120363000000000098@g.us", JSON.stringify({ text: "oi" }), "{}", "{}");
	db.close();

	const script = path.join(__dirname, "../../scripts/clean-upload-leftovers.js");
	const env = { ...process.env, CORE_DB_PATH: dbPath };
	const dry = execFileSync("node", [script], { env, encoding: "utf8" });
	assert.match(dry, /1 sobra\(s\) em 1 grupo\(s\)/);
	const read = () => new BetterSQLite(dbPath, { readonly: true });
	let check = read();
	assert.ok(
		check
			.prepare("SELECT greetings FROM groups WHERE id = ?")
			.get("120363000000000099@g.us")
			.greetings.includes("1764460000000"),
		"sem --apply nada muda"
	);
	check.close();

	execFileSync("node", [script, "--apply"], { env, encoding: "utf8" });
	check = read();
	const row = check
		.prepare("SELECT greetings, json_data FROM groups WHERE id = ?")
		.get("120363000000000099@g.us");
	assert.deepStrictEqual(Object.keys(JSON.parse(row.greetings)).sort(), ["image", "text"]);
	assert.deepStrictEqual(Object.keys(JSON.parse(row.json_data).greetings).sort(), [
		"image",
		"text"
	]);
	assert.strictEqual(JSON.parse(row.json_data).name, "teste");
	check.close();
	assert.match(execFileSync("node", [script], { env, encoding: "utf8" }), /0 sobra/);
	fs.rmSync(dir, { recursive: true, force: true });
	console.log("OK: script mostra, limpa com --apply e não mexe no resto");
}

try {
	testFilter();
	testMapper();
	testScript();
	console.log("\nTodos os testes da sobra de upload passaram.");
	process.exit(0);
} catch (err) {
	console.error(err);
	process.exit(1);
}
