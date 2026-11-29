/**
 * Cooldown das interações automáticas: mínimo de 20 minutos (hard), máximo 720.
 * Cobre o helper, a leitura do banco (GroupMapper) e o comando !g-interagir-cd.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const { MIN_INTERACT_COOLDOWN, clampInteractCooldown } = require("../utils/interactCooldown");
const GroupMapper = require("../utils/db/mappers/GroupMapper");

async function main() {
	// Helper
	assert.strictEqual(MIN_INTERACT_COOLDOWN, 20);
	assert.strictEqual(clampInteractCooldown(1), 20);
	assert.strictEqual(clampInteractCooldown(0), 20);
	assert.strictEqual(clampInteractCooldown(-5), 20);
	assert.strictEqual(clampInteractCooldown("5"), 20);
	assert.strictEqual(clampInteractCooldown(20), 20);
	assert.strictEqual(clampInteractCooldown(45), 45);
	assert.strictEqual(clampInteractCooldown(9999), 720);
	assert.strictEqual(clampInteractCooldown(undefined), 30);
	assert.strictEqual(clampInteractCooldown("abc"), 30);
	console.log("✓ clampInteractCooldown");

	// Leitura do banco: valor antigo de 1 minuto vira 20
	const row = {
		id: "120363000000000099@g.us",
		interact: JSON.stringify({ enabled: true, cooldown: 1, chance: 100, lastInteraction: 0 })
	};
	const g = GroupMapper.fromRow(row);
	assert.strictEqual(g.interact.cooldown, 20, "cooldown antigo de 1 min deve virar 20");
	const g2 = GroupMapper.fromRow({ ...row, interact: JSON.stringify({ cooldown: 60 }) });
	assert.strictEqual(g2.interact.cooldown, 60);
	const g3 = GroupMapper.fromRow({ id: row.id, interact: null });
	assert.strictEqual(g3.interact.cooldown, 30);
	console.log("✓ GroupMapper.fromRow");

	// Comando !g-interagir-cd
	const Management = require("../commands/Management");
	const saved = [];
	const fakeThis = { database: { saveGroup: async (grp) => saved.push(grp) } };
	const group = { id: row.id, interact: { enabled: true, cooldown: 30, chance: 100 } };
	const message = { author: "5511999990001@s.whatsapp.net" };

	let ret = await Management.prototype.setInteractionCooldown.call(
		fakeThis,
		null,
		message,
		["1"],
		group
	);
	assert.strictEqual(group.interact.cooldown, 20);
	assert.ok(ret.content.includes("mínimo de 20 minutos"), ret.content);

	ret = await Management.prototype.setInteractionCooldown.call(
		fakeThis,
		null,
		message,
		["25"],
		group
	);
	assert.strictEqual(group.interact.cooldown, 25);

	ret = await Management.prototype.setInteractionCooldown.call(
		fakeThis,
		null,
		message,
		["1000"],
		group
	);
	assert.strictEqual(group.interact.cooldown, 720);

	ret = await Management.prototype.setInteractionCooldown.call(fakeThis, null, message, [], group);
	assert.ok(ret.content.includes("Valores entre 20 minutos"), ret.content);
	assert.strictEqual(saved.length, 3);
	console.log("✓ !g-interagir-cd");
}

main()
	.then(() => {
		console.log("Todos os testes passaram.");
		process.exit(0);
	})
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
