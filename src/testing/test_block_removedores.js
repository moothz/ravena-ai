/**
 * Prova da flag blockRemovedores na punição de quem removeu a ravena do grupo:
 * "full" bloqueia quem removeu e os admins, "invites" só bloqueia convites, "none" não bloqueia.
 * Sem o campo salvo, comum e comunitária punem; VIP e privada só punem se o gerente ligar a opção.
 * Números e grupos sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const EventHandler = require("../EventHandler");
const FakeBot = require("./FakeBot");
const WhatsAppBotGo = require("../WhatsAppBotGo");
const ReturnMessage = require("../models/ReturnMessage");
const { blocksRemovers, removalPunishment } = require("../utils/removalPunishment");

const BOT_PHONE = "5511988887777";
const REMOVER = "5511999990001";
const INVITER = "5511999990002";
const ADMIN = "5511999990003";

function setup() {
	const eventHandler = new EventHandler();
	const groupsMap = {};

	eventHandler.database.getGroup = async (groupId) => groupsMap[groupId] || null;
	eventHandler.database.getInviteHistoryByGroup = async () => [
		{ invite_code: "CODESINT", author_id: `${INVITER}@c.us` }
	];
	eventHandler.database.getDonations = async () => [];
	eventHandler.database.getGroupMembershipPeriods = async (groupId) => [
		{
			join_timestamp: groupsMap[groupId]?.date,
			leave_timestamp: Date.now(),
			duration: Date.now() - groupsMap[groupId]?.date
		}
	];
	eventHandler.database.saveGroup = async (group) => {
		groupsMap[group.id] = group;
		return group;
	};
	eventHandler.database.recordGroupLeave = async () => {};
	eventHandler.database.setBotInGroup = async () => {};

	const executados = [];
	eventHandler.commandHandler.superAdmin.blockList = async (bot, msg, args) => {
		executados.push({ cmd: "blockList", args });
		return new ReturnMessage({ chatId: msg.group, content: "blockList" });
	};
	eventHandler.commandHandler.superAdmin.blockInvites = async (bot, msg, args) => {
		executados.push({ cmd: "blockInvites", args });
		return new ReturnMessage({ chatId: msg.group, content: "blockInvites" });
	};

	return { eventHandler, groupsMap, executados };
}

function newBot(overrides = {}) {
	const bot = new FakeBot({
		id: "ravena-teste",
		grupoLogs: "120363000000000099@g.us",
		prefix: "!",
		...overrides
	});
	bot.phoneNumber = BOT_PHONE;
	bot.isParticipating = () => true;
	bot.getChatDetails = async () => ({ notInGroup: true });
	if ("blockRemovedores" in overrides) bot.blockRemovedores = overrides.blockRemovedores;
	return bot;
}

async function leave(eventHandler, bot, groupsMap, ageMs) {
	const group = {
		id: "120363000000000088@g.us",
		name: "Grupo Sintetico",
		date: Date.now() - ageMs,
		inviteCode: "CODESINT",
		addedBy: `${INVITER}@c.us`,
		admins: [`${ADMIN}@c.us`]
	};
	groupsMap[group.id] = group;
	eventHandler.groups[group.id] = group;
	bot.capturedMessages = [];

	await eventHandler.processGroupLeave(bot, {
		isBotLeaving: true,
		user: { id: `${BOT_PHONE}@c.us`, name: "Ravena" },
		group: { id: group.id, name: group.name },
		responsavel: { id: `${REMOVER}@c.us`, name: "Quem removeu" }
	});
	await new Promise((resolve) => setTimeout(resolve, 150));
	return bot.capturedMessages.map((m) => m.content).join("\n");
}

async function main() {
	console.log("=== blockRemovedores NA PUNIÇÃO POR REMOÇÃO ===");

	console.log("\n[1] Sem o campo salvo VIP e privada não punem");
	assert.strictEqual(removalPunishment({ id: "a" }), "full");
	assert.strictEqual(removalPunishment({ id: "a", comunitario: true }), "full");
	assert.strictEqual(removalPunishment({ id: "a", privado: true }), "none");
	assert.strictEqual(removalPunishment({ id: "a", vip: true }), "none");
	assert.strictEqual(removalPunishment({ id: "a", vip: true, privado: true }), "none");
	assert.strictEqual(removalPunishment({ id: "a", blockRemovedores: false }), "invites");
	assert.strictEqual(
		removalPunishment({ id: "a", privado: true, blockRemovedores: false }),
		"none"
	);
	assert.strictEqual(removalPunishment({ id: "a", vip: true, blockRemovedores: true }), "full");
	assert.strictEqual(removalPunishment({ id: "a", vip: true, blockRemovedores: false }), "none");
	assert.strictEqual(blocksRemovers({ id: "a", privado: true }), false);
	assert.strictEqual(removalPunishment({ id: "a", privado: true, blockRemovedores: true }), "full");
	assert.strictEqual(blocksRemovers({ id: "a", vip: true }), false);
	assert.strictEqual(
		blocksRemovers({ id: "a", comunitario: true, blockRemovedores: false }),
		false
	);
	console.log("✓ full / invites / none conforme a flag e o padrão por tipo de bot");

	console.log("\n[2] Bot comum removido em < 24 h: block geral + bloqueio de convites");
	const caso2 = setup();
	const bot2 = newBot();
	const log2 = await leave(caso2.eventHandler, bot2, caso2.groupsMap, 3 * 60 * 60 * 1000);
	const blocos2 = caso2.executados.map((b) => b.cmd);
	assert.ok(blocos2.includes("blockList"), "blockList em quem removeu e nos admins");
	assert.ok(log2.includes("Bloqueio GERAL"), "log traz a punição geral");
	const alvoBlockList = caso2.executados.find((b) => b.cmd === "blockList").args.join(" ");
	[REMOVER, INVITER, ADMIN].forEach((numero) =>
		assert.ok(alvoBlockList.includes(numero), `${numero} bloqueado`)
	);
	assert.ok(blocos2.includes("blockInvites"), "bloqueio de convites continua");
	console.log("✓ admins, quem removeu e quem convidou bloqueados; convites também");

	console.log("\n[3] blockRemovedores false: não bloqueia pessoas, convites continuam");
	const caso3 = setup();
	const bot3 = newBot({ blockRemovedores: false });
	const log3 = await leave(caso3.eventHandler, bot3, caso3.groupsMap, 3 * 60 * 60 * 1000);
	assert.deepStrictEqual(
		caso3.executados.map((b) => b.cmd),
		["blockInvites"],
		"nenhum blockList, só o bloqueio de convites"
	);
	const alvos3 = caso3.executados.flatMap((b) => b.args);
	assert.ok(
		alvos3.includes("CODESINT") || alvos3.includes(INVITER),
		"o convite continua bloqueado com a flag desligada"
	);
	assert.ok(!log3.includes("Bloqueio GERAL"), "sem punição geral no log");
	console.log("✓ com a flag desligada só o blockInvites roda");

	console.log("\n[4] Bot privado sem o campo: não pune (como hoje)");
	const caso4 = setup();
	const bot4 = newBot({ privado: true });
	const log4 = await leave(caso4.eventHandler, bot4, caso4.groupsMap, 3 * 60 * 60 * 1000);
	assert.deepStrictEqual(caso4.executados, [], "ravena privada sem o campo não pune");
	assert.ok(!log4.includes("Bloqueio"), "sem seção de bloqueio no log");
	console.log("✓ privada sem o campo salvo mantém o comportamento atual");

	console.log("\n[4b] Bot privado com blockRemovedores true: pune quem removeu");
	const caso4b = setup();
	const bot4b = newBot({ privado: true, blockRemovedores: true });
	const log4b = await leave(caso4b.eventHandler, bot4b, caso4b.groupsMap, 3 * 60 * 60 * 1000);
	assert.ok(
		caso4b.executados.some((b) => b.cmd === "blockList"),
		"ravena privada com a opção ligada bloqueia quem removeu"
	);
	assert.ok(log4b.includes("Bloqueio GERAL"), "log traz a punição geral");
	console.log("✓ privada com a opção ligada bloqueia quem removeu e os admins");

	console.log("\n[5] Bot privado com blockRemovedores false: não pune");
	const caso5 = setup();
	const bot5 = newBot({ privado: true, blockRemovedores: false });
	await leave(caso5.eventHandler, bot5, caso5.groupsMap, 3 * 60 * 60 * 1000);
	assert.deepStrictEqual(caso5.executados, [], "o gerente da privada deixa a opção desligada");
	console.log("✓ a flag desligada na privada não pune");

	console.log("\n[6] Bot VIP sem o campo: nada é bloqueado (como hoje)");
	const caso6 = setup();
	const bot6 = newBot({ vip: true });
	const log6 = await leave(caso6.eventHandler, bot6, caso6.groupsMap, 3 * 60 * 60 * 1000);
	assert.deepStrictEqual(caso6.executados, [], "ravena VIP não pune");
	assert.ok(!log6.includes("Bloqueio"), "sem seção de bloqueio no log");
	console.log("✓ VIP sem o campo mantém o comportamento atual");

	console.log(
		"\n[7] O responsável da privada ou da comunitária tirando a própria ravena não é punido"
	);
	for (const tipo of ["privado", "comunitario"]) {
		const caso = setup();
		const bot = newBot({ [tipo]: true, numeroResponsavel: REMOVER });
		await leave(caso.eventHandler, bot, caso.groupsMap, 3 * 60 * 60 * 1000);
		assert.deepStrictEqual(caso.executados, [], `${tipo}: o responsável não é bloqueado`);
	}
	console.log("✓ quem cuida da ravena pode tirá-la de um grupo sem ser bloqueado");

	console.log("\n[8] Entre 24 h e 7 dias: só bloqueio de convites, com ou sem a flag");
	for (const blockRemovedores of [undefined, false, true]) {
		const caso = setup();
		const bot = newBot(blockRemovedores === undefined ? {} : { blockRemovedores });
		await leave(caso.eventHandler, bot, caso.groupsMap, 2 * 24 * 60 * 60 * 1000);
		const cmds = caso.executados.map((b) => b.cmd);
		assert.ok(cmds.length >= 1, "algum bloqueio de convite roda");
		assert.ok(
			cmds.every((cmd) => cmd === "blockInvites"),
			`na faixa de 24 h a 7 dias só roda blockInvites (veio: ${cmds.join(", ")})`
		);
	}
	console.log("✓ punição de convites independe da flag nessa faixa de tempo");

	console.log("\n[9] A escolha salva no bots.json chega ao bot quando ele é criado (restart)");
	for (const blockRemovedores of [false, true]) {
		const bot = new WhatsAppBotGo({
			id: "ravena-restart",
			phoneNumber: BOT_PHONE,
			whatsgoApiUrl: "http://127.0.0.1:9",
			whatsgoApiKey: "chave-teste",
			webhookHost: "127.0.0.1",
			privado: true,
			blockRemovedores
		});
		assert.strictEqual(blocksRemovers(bot), blockRemovedores, `salvo ${blockRemovedores}`);
	}
	console.log("✓ o construtor guarda blockRemovedores e a punição segue o que foi salvo");

	console.log("\n=== TODOS OS TESTES DE blockRemovedores PASSARAM ===");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
