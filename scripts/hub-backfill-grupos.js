#!/usr/bin/env node
/**
 * Pré-preenche o "Meus grupos" do hub com quem já usou o !g-painel ou o !g-manage (histórico de comandos em
 * cmd_usage.db). O hub revalida o admin a cada listagem, então quem perdeu o admin não aparece.
 * Rode da raiz do projeto (/app no contêiner), depois do deploy que criou a tabela user_groups:
 *   docker exec ravena-ai node scripts/hub-backfill-grupos.js            # só mostra o que faria
 *   docker exec ravena-ai node scripts/hub-backfill-grupos.js --aplicar
 *   docker exec ravena-ai node scripts/hub-backfill-grupos.js --aplicar --dias 90
 * Só acrescenta ou adianta a data de uso; nunca apaga nem recua. Pode rodar mais de uma vez.
 * SQLITE_DIR muda a pasta dos bancos (padrão: data/sqlites).
 */
"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const path = require("path");
const BetterSqlite = require("better-sqlite3");

const args = process.argv.slice(2);
const apply = args.includes("--aplicar");
const daysIdx = args.indexOf("--dias");
const days = daysIdx >= 0 ? Number(args[daysIdx + 1]) : null;
if (daysIdx >= 0 && !(days > 0)) {
	console.error("--dias precisa de um número positivo.");
	process.exit(1);
}

const dir = process.env.SQLITE_DIR || path.join(process.cwd(), "data", "sqlites");
const SCHEMA = require("../src/utils/WebManagement").SCHEMA;

function main() {
	const usage = new BetterSqlite(path.join(dir, "cmd_usage.db"), { readonly: true });
	const core = new BetterSqlite(path.join(dir, "core.db"), { readonly: true });
	const since = days ? Date.now() - days * 86400000 : 0;
	const pairs = usage
		.prepare(
			`SELECT user, group_id, MAX(timestamp) AS last_used FROM cmd_usage_log
			 WHERE type = 'management' AND lower(command) IN ('painel', 'manage') AND group_id LIKE '%@g.us' AND timestamp >= ?
			 GROUP BY user, group_id`
		)
		.all(since);
	const names = new Map(
		core
			.prepare("SELECT id, name FROM groups")
			.all()
			.map((g) => [g.id, g.name])
	);

	const rows = [];
	let unknownGroup = 0;
	for (const p of pairs) {
		const key = String(p.user || "")
			.split("@")[0]
			.split(":")[0]
			.trim();
		if (!key) continue;
		if (!names.has(p.group_id)) {
			unknownGroup++;
			continue;
		}
		rows.push([key, p.group_id, names.get(p.group_id) || null, p.last_used]);
	}
	const users = new Set(rows.map((r) => r[0]));
	console.log(
		`Pares usuário/grupo no histórico: ${pairs.length}. A registrar: ${rows.length} (${users.size} pessoas). Grupo que não existe mais: ${unknownGroup}.`
	);
	if (!apply) {
		console.log("Simulação. Rode com --aplicar para gravar.");
		return;
	}

	const wm = new BetterSqlite(path.join(dir, "web_management.db"));
	wm.pragma("busy_timeout = 5000");
	wm.exec(SCHEMA);
	const upsert = wm.prepare(
		`INSERT INTO user_groups (user_key, group_id, group_name, last_used_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(user_key, group_id) DO UPDATE SET
		   group_name = COALESCE(excluded.group_name, group_name),
		   last_used_at = MAX(last_used_at, excluded.last_used_at)`
	);
	wm.transaction(() => {
		for (const r of rows) upsert.run(...r);
	})();
	const total = wm.prepare("SELECT COUNT(*) AS c FROM user_groups").get().c;
	console.log(`Gravado. user_groups agora tem ${total} registros.`);
	wm.close();
}

try {
	main();
	process.exit(0);
} catch (err) {
	console.error(err);
	process.exit(1);
}
