// src/testing/test_feedback_em_analise.js
// Status "em_analise" (issue #301): nova chegada nasce "aberta" (usuário vê
// "Aguardando"); o botão Analisar do /admin grava status "em_analise" + texto
// livre no campo Comentário (usuário passa a ver "Em análise"). Sem push ao
// usuário; cancelar pelo dono continua só em "aberta".
// - FeedbackStore: updateAdmin -> em_analise (sem resolvida_por/em), contadores
//   e filtro por em_analise, em_analise -> atendida marca resolvida,
//   em_analise -> aberta limpa resolvida, cancelByUser rejeita em_analise.
// - FeedbackCommands.statusLabel: aberta -> Aguardando, em_analise -> Em análise.
// - admin: montarPayloadAnalisar (pura) monta { status, comentario } com trim.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.FEEDBACK_TRIAGEM_MOTOR = "off";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("../utils/Database");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-em-analise-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

async function runTests() {
	const FeedbackStore = require("../services/FeedbackStore");
	const store = FeedbackStore.getInstance();
	const WA1 = "5511999990001";

	console.log("▶️ Teste 1: nasce aberta (Aguardando) e Analisar move p/ em_analise");
	const row = await store.create({
		tipo: "sugestao",
		userKey: WA1,
		userJid: `${WA1}@s.whatsapp.net`,
		userName: "analisado",
		platform: "whatsapp",
		texto: "sugestão grande que vai ser analisada com calma depois"
	});
	assert.ok(row && row.id, "feedback criado");
	assert.strictEqual(row.status, "aberta", "nascimento em aberta");

	const analise = await store.updateAdmin(row.id, {
		status: "em_analise",
		comentario: "  Estou olhando isso com calma.  "
	});
	assert.strictEqual(analise.status, "em_analise", "status vira em_analise");
	assert.strictEqual(
		analise.comentario,
		"Estou olhando isso com calma.",
		"comentário gravado com trim"
	);
	assert.ok(!analise.resolvida_por && !analise.resolvida_em, "em análise não é desfecho");

	console.log("▶️ Teste 2: contadores e filtro por em_analise");
	const outra = await store.create({
		tipo: "bug",
		userKey: WA1,
		userJid: `${WA1}@s.whatsapp.net`,
		userName: "analisado",
		platform: "whatsapp",
		texto: "bug que ainda aguarda primeira análise"
	});
	assert.ok(outra && outra.id);
	const all = await store.listAll({ limit: 50 });
	assert.ok(all.counts.em_analise >= 1, "counts.em_analise conta o analisado");
	assert.ok(all.counts.aberta >= 1, "counts.aberta conta o aguardando");
	const filtrada = await store.listAll({ status: "em_analise", limit: 50 });
	assert.ok(
		filtrada.items.some((i) => i.id === row.id),
		"filtro em_analise lista o analisado"
	);
	assert.ok(
		!filtrada.items.some((i) => i.id === outra.id),
		"filtro em_analise não lista aguardando"
	);

	console.log("▶️ Teste 3: cancelByUser não cancela em_analise");
	const rCancel = await store.cancelByUser(row.id, [WA1]);
	assert.strictEqual(rCancel.ok, false);
	assert.strictEqual(rCancel.reason, "nao_aberta", "em análise não cancela pelo dono");
	assert.strictEqual(rCancel.status, "em_analise");

	console.log("▶️ Teste 4: em_analise -> atendida marca resolvida; -> aberta limpa");
	const atendida = await store.updateAdmin(row.id, { status: "atendida" });
	assert.strictEqual(atendida.status, "atendida");
	assert.ok(atendida.resolvida_em > 0, "atendida marca resolvida_em");
	const voltou = await store.updateAdmin(row.id, { status: "aberta" });
	assert.ok(!voltou.resolvida_por && !voltou.resolvida_em, "reabrir limpa resolvida");
	const deNovo = await store.updateAdmin(row.id, {
		status: "em_analise",
		comentario: "Reanalisando depois do reabrir."
	});
	assert.strictEqual(deNovo.status, "em_analise");
	assert.ok(!deNovo.resolvida_em, "voltar a em análise não marca resolvida");

	console.log("▶️ Teste 5: statusLabel e montarPayloadAnalisar");
	const { statusLabel } = require("../functions/FeedbackCommands");
	assert.strictEqual(statusLabel({ status: "aberta" }), "🕐 Aguardando");
	assert.strictEqual(statusLabel({ status: "em_analise" }), "⏳ Em análise");
	const admin = await import("../../public/admin/areas/feedback.js");
	assert.strictEqual(typeof admin.montarPayloadAnalisar, "function", "helper exportado");
	assert.deepStrictEqual(admin.montarPayloadAnalisar("  estou olhando  "), {
		status: "em_analise",
		comentario: "estou olhando"
	});
	assert.deepStrictEqual(admin.montarPayloadAnalisar(undefined), {
		status: "em_analise",
		comentario: ""
	});

	fs.rmSync(tmpDir, { recursive: true, force: true });
	console.log("✅ Todos os testes de em_analise passaram com sucesso!");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Erro nos testes de em_analise:", err);
	process.exit(1);
});
