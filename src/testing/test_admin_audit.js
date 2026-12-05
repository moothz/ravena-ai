/**
 * test_admin_audit.js
 *
 * Testa o AdminAuditService (auditoria de comandos de admin) e os hooks
 * do CommandHandler que registram tentativas permitidas e bloqueadas.
 *
 * Roda sem rede e sem serviço: Database em testMode (bloqueia escrita real).
 * O service aceita injeção de banco, então os testes unitários usam um fake.
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");

// Precisa vir antes dos módulos do bot: ativa testMode no Database (sem escrita real)
const bot = new FakeBot({ id: "test-bot" });

const AdminAuditService = require("../services/AdminAuditService");
const CommandHandler = require("../CommandHandler");

const GROUP_ID = "123@g.us";
const ALICE = "5511999999999@s.whatsapp.net";
const BOB = "5511888888888@s.whatsapp.net";

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeFakeDb() {
	const state = { inserts: [], deletes: [], queries: [] };
	return {
		state,
		getSQLiteDb() {},
		dbRun: async (dbName, sql, params) => {
			if (/INSERT INTO admin_audit_log/.test(sql)) {
				state.inserts.push({ dbName, params });
			} else if (/DELETE FROM admin_audit_log/.test(sql)) {
				state.deletes.push({ dbName, params });
			}
			return { lastID: 0, changes: 0 };
		},
		dbAll: async (dbName, sql, params) => {
			state.queries.push({ dbName, sql, params });
			return [];
		}
	};
}

// ─── Testes unitários do service ────────────────────────────────────────────

function testRetencao() {
	assert.strictEqual(AdminAuditService.RETENTION_DAYS, 60, "retenção deve ser 60 dias");
}

async function testLogAdminCommandInsereRegistro() {
	const fake = makeFakeDb();
	const service = new AdminAuditService(fake);

	await service.logAdminCommand({
		botId: "rav-teste",
		groupId: GROUP_ID,
		command: "pausar",
		args: "motivo qualquer",
		userId: ALICE,
		outcome: "allowed",
		origin: "group"
	});

	assert.strictEqual(fake.state.inserts.length, 1, "deve inserir um registro");
	const [, , , command, args, userId, outcome, , origin] = fake.state.inserts[0].params;
	assert.strictEqual(command, "pausar");
	assert.strictEqual(args, "motivo qualquer");
	assert.strictEqual(userId, ALICE);
	assert.strictEqual(outcome, "allowed");
	assert.strictEqual(origin, "group");
}

async function testLogAdminCommandTruncaArgumentos() {
	const fake = makeFakeDb();
	const service = new AdminAuditService(fake);

	const argsLongos = "a".repeat(500);
	await service.logAdminCommand({
		groupId: GROUP_ID,
		command: "addCmd",
		args: argsLongos,
		userId: ALICE,
		outcome: "allowed"
	});

	const args = fake.state.inserts[0].params[4];
	assert.ok(args.length <= 201, `argumentos truncados (tamanho ${args.length})`);
}

async function testLogAdminCommandNuncaLanca() {
	const fake = makeFakeDb();
	fake.dbRun = async () => {
		throw new Error("db fora do ar");
	};
	const service = new AdminAuditService(fake);

	// Não deve lançar: auditoria quebrada não pode derrubar o comando
	await service.logAdminCommand({
		groupId: GROUP_ID,
		command: "pausar",
		userId: ALICE,
		outcome: "allowed"
	});
}

async function testLogAdminCommandIgnoraDadosInvalidos() {
	const fake = makeFakeDb();
	const service = new AdminAuditService(fake);

	await service.logAdminCommand({ groupId: GROUP_ID, outcome: "allowed" }); // sem command/user
	await service.logAdminCommand(null);

	assert.strictEqual(fake.state.inserts.length, 0, "não insere com dados incompletos");
}

async function testPruneExpiredUsaCorteDe60Dias() {
	const fake = makeFakeDb();
	const service = new AdminAuditService(fake);

	const antes = Date.now();
	await service.pruneExpired();

	const deleteRuns = fake.state.deletes.filter((d) => d.params.length > 0);
	assert.ok(deleteRuns.length >= 1, "purge executou um DELETE");
	const cutoff = deleteRuns[deleteRuns.length - 1].params[0];
	const esperado = antes - 60 * 24 * 60 * 60 * 1000;
	assert.ok(
		Math.abs(cutoff - esperado) < 5000,
		`cutoff (~60 dias atrás): diff ${Math.abs(cutoff - esperado)}ms`
	);
}

// ─── Testes de integração com o CommandHandler ──────────────────────────────

function makeRecorder() {
	const records = [];
	return {
		records,
		logAdminCommand: async (data) => records.push(data)
	};
}

async function testTentativaDeNaoAdminERegistrada() {
	const handler = new CommandHandler();
	const rec = makeRecorder();
	handler.adminAudit = rec;

	const group = {
		id: GROUP_ID,
		name: "Grupo de Teste",
		addedBy: BOB, // alice não é dona
		prefix: "!",
		paused: false
	};
	const message = createMessage({
		content: "!g-pausar",
		group: GROUP_ID,
		author: ALICE
	});

	const result = await handler.processManagementCommand(bot, message, "g-pausar", [], group);

	assert.strictEqual(rec.records.length, 1, "uma tentativa registrada");
	const audit = rec.records[0];
	assert.strictEqual(audit.outcome, "rejected");
	assert.strictEqual(audit.rejectReason, "not_admin");
	assert.strictEqual(audit.command, "g-pausar");
	assert.strictEqual(audit.userId, ALICE);
	assert.strictEqual(audit.groupId, GROUP_ID);
	assert.ok(result, "retorna mensagem para o usuário");
}

async function testComandoDeAdminPermitidoERegistrado() {
	const handler = new CommandHandler();
	const rec = makeRecorder();
	handler.adminAudit = rec;

	const group = {
		id: GROUP_ID,
		name: "Grupo de Teste",
		addedBy: ALICE, // alice é dona → admin
		prefix: "!",
		paused: false
	};
	const message = createMessage({
		content: "!g-pausar",
		group: GROUP_ID,
		author: ALICE
	});

	await handler.processManagementCommand(bot, message, "g-pausar", [], group);

	assert.strictEqual(rec.records.length, 1, "um comando registrado");
	const audit = rec.records[0];
	assert.strictEqual(audit.outcome, "allowed");
	assert.strictEqual(audit.command, "g-pausar");
	assert.strictEqual(audit.userId, ALICE);
	assert.strictEqual(audit.groupId, GROUP_ID);
	assert.strictEqual(audit.origin, "group");
}

async function testComandoDesconhecidoERegistrado() {
	const handler = new CommandHandler();
	const rec = makeRecorder();
	handler.adminAudit = rec;

	const group = {
		id: GROUP_ID,
		name: "Grupo de Teste",
		addedBy: ALICE,
		prefix: "!",
		paused: false
	};
	const message = createMessage({
		content: "!g-comando-inexistente",
		group: GROUP_ID,
		author: ALICE
	});

	await handler.processManagementCommand(bot, message, "g-comando-inexistente", [], group);

	assert.strictEqual(rec.records.length, 1);
	assert.strictEqual(rec.records[0].outcome, "rejected");
	assert.strictEqual(rec.records[0].rejectReason, "unknown_command");
}

async function testBuildPausedNotice() {
	const handler = new CommandHandler();

	const pausado = handler.management.buildPausedNotice({ id: GROUP_ID, paused: true, prefix: "!" });
	assert.ok(pausado.includes("pausado"), "aviso menciona o estado pausado");
	assert.ok(pausado.includes("!g-pausar"), "aviso aponta o comando de reativação");

	const ativo = handler.management.buildPausedNotice({ id: GROUP_ID, paused: false });
	assert.strictEqual(ativo, "", "grupo ativo não recebe aviso");

	const semGrupo = handler.management.buildPausedNotice(null);
	assert.strictEqual(semGrupo, "", "grupo ausente não recebe aviso");
}

async function testGetRecentLogsPassaDbNameEFiltros() {
	const fake = makeFakeDb();
	const service = new AdminAuditService(fake);

	await service.getRecentLogs({ groupId: GROUP_ID, command: "pausar", limit: 10 });

	assert.strictEqual(fake.state.queries.length, 1, "deve executar uma consulta dbAll");
	const query = fake.state.queries[0];
	assert.strictEqual(
		query.dbName,
		"admin_audit",
		"dbAll deve receber dbName como primeiro argumento"
	);
	assert.match(query.sql, /FROM admin_audit_log WHERE group_id = \? AND command = \?/);
	assert.deepStrictEqual(query.params, [GROUP_ID, "pausar", 10]);
}

// ─── Runner ─────────────────────────────────────────────────────────────────

async function main() {
	testRetencao();
	await testLogAdminCommandInsereRegistro();
	await testLogAdminCommandTruncaArgumentos();
	await testLogAdminCommandNuncaLanca();
	await testLogAdminCommandIgnoraDadosInvalidos();
	await testPruneExpiredUsaCorteDe60Dias();
	await testGetRecentLogsPassaDbNameEFiltros();
	await testTentativaDeNaoAdminERegistrada();
	await testComandoDeAdminPermitidoERegistrado();
	await testComandoDesconhecidoERegistrado();
	await testBuildPausedNotice();
}

main()
	.then(() => {
		console.log("\n✅ test_admin_audit: todos os testes passaram");
		process.exit(0);
	})
	.catch((err) => {
		console.error("\n❌ test_admin_audit falhou:", err);
		process.exit(1);
	});
