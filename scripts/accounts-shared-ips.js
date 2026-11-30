#!/usr/bin/env node
/**
 * Lista os IPs usados por mais de uma conta do hub (possível multi-conta). Rode da raiz do projeto
 * (/app no contêiner):
 *   docker exec ravena-ai node scripts/accounts-shared-ips.js
 *   docker exec ravena-ai node scripts/accounts-shared-ips.js --json
 * O IP vem do header CF-Connecting-IP (Cloudflare) e, sem ele, do req.ip. Fica guardado 180 dias.
 */
"use strict";

require("dotenv").config({ quiet: true });
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const AccountModule = require("../src/services/AccountService");

const day = (ms) => new Date(Number(ms)).toISOString().slice(0, 10);

async function main() {
	const shared = await AccountModule.getInstance().sharedIps();
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(shared, null, 2));
		return;
	}
	if (!shared.length) {
		console.log("Nenhum IP usado por mais de uma conta.");
		return;
	}
	for (const { ip, accounts } of shared) {
		console.log(`\n${ip} · ${accounts.length} contas`);
		for (const a of accounts)
			console.log(
				`  @${a.username}  ${day(a.firstSeenAt)} → ${day(a.lastSeenAt)}  (${a.hits} acessos)`
			);
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
