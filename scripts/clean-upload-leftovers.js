#!/usr/bin/env node
/**
 * Limpa a sobra que o upload do painel deixava nas boas-vindas e despedidas dos grupos: entradas com
 * chave numérica (o timestamp do envio) e um `file`. Rode da raiz do projeto (/app no contêiner),
 * depois do deploy que para de gravar a sobra:
 *   docker exec ravena-ai node scripts/clean-upload-leftovers.js           (só mostra)
 *   docker exec ravena-ai node scripts/clean-upload-leftovers.js --apply   (grava)
 * Só mexe nas colunas greetings/farewells e no json_data. Os arquivos de mídia ficam onde estão.
 */
"use strict";

require("dotenv").config({ quiet: true });
const path = require("path");
const BetterSQLite = require("better-sqlite3");
const { withoutLeftovers, leftoverKeys } = require("../src/utils/uploadLeftovers");

const FIELDS = ["greetings", "farewells"];
const apply = process.argv.includes("--apply");
const dbPath = path.resolve(process.env.CORE_DB_PATH || "data/sqlites/core.db");

const parse = (raw) => {
	try {
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
};

function main() {
	const db = new BetterSQLite(dbPath, { readonly: !apply });
	const rows = db.prepare("SELECT id, greetings, farewells, json_data FROM groups").all();
	const update = apply
		? db.prepare("UPDATE groups SET greetings = ?, farewells = ?, json_data = ? WHERE id = ?")
		: null;
	let groups = 0;
	let entries = 0;
	const run = () => {
		for (const row of rows) {
			const found = FIELDS.map((f) => leftoverKeys(parse(row[f])).length);
			const total = found[0] + found[1];
			if (!total) continue;
			groups++;
			entries += total;
			console.log(`${row.id}: ${found[0]} em boas-vindas, ${found[1]} em despedidas`);
			if (!apply) continue;
			const json = parse(row.json_data);
			const clean = {};
			for (const f of FIELDS) {
				clean[f] = withoutLeftovers(parse(row[f]) ?? {});
				if (json && json[f]) json[f] = withoutLeftovers(json[f]);
			}
			update.run(
				JSON.stringify(clean.greetings),
				JSON.stringify(clean.farewells),
				json ? JSON.stringify(json) : row.json_data,
				row.id
			);
		}
	};
	if (apply) db.transaction(run)();
	else run();
	db.close();
	console.log(
		`\n${entries} sobra(s) em ${groups} grupo(s). ${apply ? "Limpo." : "Nada gravado: rode com --apply para limpar."}`
	);
}

try {
	main();
	process.exit(0);
} catch (err) {
	console.error(err);
	process.exit(1);
}
