process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const { normalizePhoneInput, parsePhoneList, BlocksService } = require("../services/BlocksService");

function memoryRepo() {
	const records = new Map();
	const localBlocks = new Map();
	const audit = [];
	const instances = new Map();
	const snapshots = new Map();
	let seq = 0;
	return {
		records,
		localBlocks,
		audit,
		instances,
		snapshots,
		upsertRecord(number, { reason = null, source = "admin" } = {}, now = Date.now()) {
			const prev = records.get(number);
			records.set(number, {
				number,
				reason,
				source,
				created_at: prev?.created_at || now,
				updated_at: now
			});
		},
		getRecord: (number) => records.get(number) || null,
		setReason(number, reason, now = Date.now()) {
			const row = records.get(number);
			if (!row) return false;
			row.reason = reason;
			row.updated_at = now;
			return true;
		},
		deleteRecord: (number) => records.delete(number),
		listLocalBlocks: () => [...localBlocks.values()],
		listRecords: () => [...records.values()],
		addAudit(entry, now = Date.now()) {
			audit.push({ id: ++seq, created_at: now, ...entry });
		},
		listAudit: () => [...audit].reverse(),
		replaceInstanceList(instanceId, entries, now = Date.now()) {
			instances.set(
				instanceId,
				entries.map((e) => ({
					instance_id: instanceId,
					number: e.number,
					jid: e.jid || null,
					synced_at: now
				}))
			);
		},
		listInstance: (instanceId) => instances.get(instanceId) || [],
		latestSync: (instanceId) => instances.get(instanceId)?.[0]?.synced_at ?? null,
		savePersonSnapshot(number, instanceId, groups) {
			snapshots.set(`${number}|${instanceId}`, groups);
		}
	};
}

function fakeBot(id, { blockList = [] } = {}) {
	const calls = { blocked: [], unblocked: [], left: [], chats: [] };
	return {
		id,
		privado: false,
		enabled: true,
		calls,
		apiClient: {
			get: async (path) => {
				assert.strictEqual(path, "/user/blocklist");
				return { data: { JIDs: blockList } };
			}
		},
		client: {
			getContactById: async (jid) => ({
				block: async () => calls.blocked.push(jid),
				unblock: async () => calls.unblocked.push(jid),
				getCommonGroups: async () => ["120363000000000001@g.us"]
			}),
			getChatById: async (groupId) => {
				calls.chats.push(groupId);
				return {
					name: "Grupo Teste",
					participants: [
						{ id: { _serialized: "5511999990001@s.whatsapp.net" }, isAdmin: true },
						{
							id: { _serialized: "5511999990002@s.whatsapp.net" },
							PhoneNumber: "5511999990002",
							isAdmin: false
						},
						{ id: { _serialized: "5511999990003@c.us" } }
					]
				};
			},
			leaveGroup: async (groupId) => calls.left.push(groupId)
		}
	};
}

async function runTests() {
	console.log("=== Teste BlocksService ===");

	// Normalização
	assert.strictEqual(normalizePhoneInput("+55 55 9999-8888"), "555599998888");
	assert.strictEqual(normalizePhoneInput("5555999999999"), "5555999999999");
	assert.strictEqual(normalizePhoneInput("5511999999@c.us"), "5511999999");
	assert.strictEqual(normalizePhoneInput("5511999990001@s.whatsapp.net"), "5511999990001");
	assert.strictEqual(normalizePhoneInput("123"), null);
	assert.strictEqual(normalizePhoneInput(""), null);
	assert.strictEqual(normalizePhoneInput(null), null);
	assert.deepStrictEqual(parsePhoneList("+55 11 99999-0001, 5511999990001\n5511888880002"), [
		"5511999990001",
		"5511888880002"
	]);
	assert.deepStrictEqual(parsePhoneList("lixo, 123"), []);
	console.log("✓ normalização e parse de lista");

	const repo = memoryRepo();
	const botA = fakeBot("bot-a", {
		blockList: ["5511999990001@s.whatsapp.net", "lixo", "5511888880002@c.us"]
	});
	const botB = fakeBot("bot-b");
	botB.privado = true;
	const general = { set: [], cleared: [] };
	const spammers = { added: [], removed: [] };
	const service = new BlocksService({
		repo,
		getBots: () => [botA, botB],
		readBotsConfig: async () => [
			{ nome: "bot-a", enabled: true, privado: false },
			{ nome: "bot-b", enabled: true, privado: true }
		],
		isSuperAdmin: (id) => id === "5511000000001" || id === "5511000000001@c.us",
		setGeneralBlock: async (n) => {
			general.set.push(n);
			repo.localBlocks.set(n, { number: n, timestamp: Date.now() });
		},
		clearGeneralBlock: async (n) => {
			general.cleared.push(n);
			repo.localBlocks.delete(n);
		},
		addKnownSpammer: async (n, reason, addedBy) => spammers.added.push({ n, reason, addedBy }),
		removeKnownSpammer: async (n) => spammers.removed.push(n),
		logger: { warn: () => {}, error: () => {}, info: () => {} }
	});

	// Instâncias: privadas por último
	const instances = await service.listInstances();
	assert.deepStrictEqual(
		instances.map((i) => i.id),
		["bot-a", "bot-b"]
	);
	assert.strictEqual(instances[1].privado, true);
	console.log("✓ instâncias ordenadas (privadas por último)");

	// Block normal: instância + geral, motivo, audit; superadmin protegido
	const results = await service.block({
		numbers: ["5511999990001", "5511000000001"],
		instanceIds: ["bot-a"],
		general: true,
		reason: "spam"
	});
	assert.ok(results.some((r) => r.instanceId === "bot-a" && r.ok));
	assert.ok(results.some((r) => r.general && r.ok));
	assert.ok(results.some((r) => r.skipped === "superadmin"));
	assert.strictEqual(repo.getRecord("5511999990001").reason, "spam");
	assert.ok(repo.audit.some((a) => a.action === "block" && a.number === "5511999990001"));
	console.log("✓ block normal (instância + geral + motivo + audit + superadmin)");

	// listGeneral funde local_blocks legado sem registro
	repo.localBlocks.set("5511777770009", { number: "5511777770009", timestamp: 123 });
	assert.ok(
		service.listGeneral().some((r) => r.number === "5511777770009" && r.source === "legado")
	);
	assert.ok(service.listGeneral("5511999").some((r) => r.number === "5511999990001"));
	console.log("✓ listGeneral funde legado e filtra por dígitos");

	// Reason: edita e limpa; legado em local_blocks é promovido; sem bloqueio não edita
	assert.strictEqual(service.setReason("5511999990001", ""), true);
	assert.strictEqual(repo.getRecord("5511999990001").reason, null);
	assert.strictEqual(service.setReason("5511777770009", "motivo legado"), true);
	assert.strictEqual(repo.getRecord("5511777770009").reason, "motivo legado");
	assert.strictEqual(service.setReason("5511000000001", "x"), false);
	console.log("✓ motivo editável e removível (incluindo legado)");

	// Refresh substitui o snapshot (segundo refresh sem o primeiro número)
	const first = await service.refreshInstance("bot-a");
	assert.strictEqual(first.count, 2);
	botA.apiClient.get = async () => ({ data: { JIDs: ["5511888880002@c.us"] } });
	const second = await service.refreshInstance("bot-a");
	assert.strictEqual(second.count, 1);
	assert.deepStrictEqual(
		service.listInstance("bot-a").entries.map((e) => e.number),
		["5511888880002"]
	);
	console.log("✓ refresh grava e substitui o snapshot da instância");

	// Preview: captura grupos/membros sem bloquear nem sair
	const preview = await service.previewTudo({ number: "5511999990001", instanceIds: ["bot-a"] });
	const groups = preview.instances[0].groups;
	assert.strictEqual(groups.length, 1);
	assert.strictEqual(groups[0].name, "Grupo Teste");
	assert.strictEqual(groups[0].members.length, 2); // alvo excluído
	assert.strictEqual(groups[0].members.find((m) => m.number === "5511999990002").isAdmin, false);
	assert.ok(groups[0].members.some((m) => m.number === "5511999990003"));
	assert.strictEqual(botA.calls.blocked.length, 1, "preview não bloqueia ninguém");
	assert.strictEqual(botA.calls.left.length, 0);
	assert.ok(repo.snapshots.has("5511999990001|bot-a"));
	console.log("✓ preview captura grupos/membros sem executar");

	// Confirm: bloqueia pessoa, sai do grupo marcado, bloqueia só membros marcados
	const confirmed = await service.confirmTudo({
		number: "5511999990001",
		general: false,
		reason: "tudo",
		groups: [
			{
				instanceId: "bot-a",
				groupId: "120363000000000001@g.us",
				leave: true,
				memberNumbers: ["5511999990002"]
			}
		]
	});
	assert.deepStrictEqual(botA.calls.left, ["120363000000000001@g.us"]);
	assert.ok(confirmed.blockedMembers.some((m) => m.number === "5511999990002"));
	assert.ok(!confirmed.blockedMembers.some((m) => m.number === "5511999990003"));
	assert.ok(repo.audit.some((a) => a.action === "leave_group"));
	assert.ok(repo.audit.some((a) => a.action === "block_member" && a.number === "5511999990002"));
	console.log("✓ confirm executa só o marcado (saída + membros)");

	// Confirm sem grupos marcados ainda bloqueia a pessoa nas instâncias selecionadas
	const blockedBeforeNoGroup = botA.calls.blocked.length;
	const confirmedNoGroups = await service.confirmTudo({
		number: "5511999990001",
		instanceIds: ["bot-a"],
		general: false,
		reason: "tudo-sem-grupo",
		groups: []
	});
	assert.strictEqual(botA.calls.blocked.length, blockedBeforeNoGroup + 1);
	assert.ok(confirmedNoGroups.blocked.some((r) => r.instanceId === "bot-a" && r.ok));

	// Unblock em massa
	await service.unblock({ numbers: ["5511999990001"], instanceIds: ["bot-a"], general: true });
	assert.ok(botA.calls.unblocked.includes("5511999990001@c.us"));
	assert.strictEqual(repo.getRecord("5511999990001"), null);
	console.log("✓ unblock em massa");

	// knownSpammer: só entra com o checkbox; unblock com a flag remove
	await service.block({ numbers: ["5511888880001"], instanceIds: [], general: false });
	assert.strictEqual(spammers.added.length, 0, "sem checkbox, não entra nos known spammers");
	await service.block({
		numbers: ["5511888880001"],
		instanceIds: [],
		general: false,
		knownSpammer: true,
		reason: "flood"
	});
	assert.deepStrictEqual(spammers.added, [
		{ n: "5511888880001", reason: "flood", addedBy: "admin-bloqueios" }
	]);
	assert.ok(repo.audit.some((a) => a.action === "known_spammer" && a.number === "5511888880001"));
	await service.unblock({ numbers: ["5511888880001"], knownSpammer: true });
	assert.deepStrictEqual(spammers.removed, ["5511888880001"]);
	console.log("✓ known spammers: checkbox adiciona (com motivo), unblock remove");

	console.log("Todos os testes de BlocksService passaram.");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
