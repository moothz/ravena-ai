// src/testing/test_feedback_commands.js
// Testes unitários dos comandos !bug, !sugestao e !sugestoes (FeedbackCommands):
// validação de tamanho mínimo, formato da mensagem enviada ao Telegram,
// presença/ausência da seção de configurações do grupo, variante de PV,
// gravação no feedback.db, botões no grupo de sugestões e listagem do !sugestoes.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.NOTIFICATIONS_TELEGRAM_BOT_TOKEN = "test-token";
process.env.HEALTH_CHECK_TELEGRAM_CHAT_ID = "-100222333444";

delete process.env.TELEGRAM_GRUPO_SUGESTOES;

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const Database = require("../utils/Database");
const { commands } = require("../functions/FeedbackCommands");

// Banco dedicado para os testes: aponta o diretório de sqlite para um tmp
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ravena-feedback-test-"));
Database.getInstance().mappers.databasePath = tmpDir;

// Stub do axios para capturar as chamadas ao Telegram sem rede
const telegramCalls = [];
const originalPost = axios.post;
axios.post = async (url, data) => {
	telegramCalls.push({ url, data });
	return { data: { ok: true, result: { message_id: 9999 } } };
};

const groupTeste = {
	id: "120363000000000099@g.us",
	name: "batatafrita",
	titulo: "Batata Frita",
	prefix: "!",
	paused: false,
	customIgnoresPrefix: false,
	mutedCommands: ["pix", "casal"],
	mutedCategories: [],
	banirSpammers: true,
	filters: { links: true, nsfw: false, words: ["palavrinha"] },
	interact: { enabled: true }
};

function getCommand(nome) {
	const cmd = commands.find((c) => c.name === nome);
	assert.ok(cmd, `Comando ${nome} deveria existir`);
	return cmd;
}

function msgGrupo(texto) {
	return {
		author: "5511999990001@s.whatsapp.net",
		authorName: "joao",
		content: texto,
		group: groupTeste.id,
		origin: { react: async () => {} }
	};
}

function msgPv(texto) {
	return {
		author: "5511999990001@s.whatsapp.net",
		authorName: "joao",
		content: texto,
		group: null,
		origin: { react: async () => {} }
	};
}

const botFake = {
	id: "bot-teste",
	nomeExibir: "ravena-teste"
};

async function runTests() {
	console.log("=== INICIANDO TESTES: FeedbackCommands (!bug / !sugestao) ===\n");

	const bug = getCommand("bug");
	const sugestao = getCommand("sugestao");

	// 1. !bug com mensagem curta → recusa e nada enviado ao Telegram
	console.log("▶️ Teste 1: !bug recusa mensagem curta");
	telegramCalls.length = 0;
	let resp = await bug.method(botFake, msgGrupo("!bug"), ["curta"], null);
	assert.match(
		resp.content,
		/pelo menos 30 caracteres/,
		"Recusa deve pedir mínimo de 30 caracteres"
	);
	assert.strictEqual(telegramCalls.length, 0, "Nenhuma chamada ao Telegram em recusa");

	// 2. !bug completo → envia ao Telegram com contexto de grupo
	console.log("▶️ Teste 2: !bug completo envia report com contexto do grupo");
	telegramCalls.length = 0;
	const textoBug = "pesquei 5 peixes mas só 2 apareceram na mochila depois do update";
	resp = await bug.method(botFake, msgGrupo("!bug"), textoBug.split(" "), groupTeste);
	assert.match(resp.content, /Bug reportado com sucesso/, "Confirmação ao usuário");
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	const bugText = telegramCalls[0].data.text;
	console.log("   Mensagem gerada:\n", bugText, "\n");
	assert.match(bugText, /<b>Bug report<\/b>/, "Cabeçalho de bug report");
	assert.match(bugText, /'5511999990001' \(joao\)/, "Usuário numerado e nome");
	assert.match(
		bugText,
		/grupo 'Batata Frita' \(<code>120363000000000099@g\.us<\/code>\)/,
		"Grupo nomeado e JID"
	);
	assert.match(
		bugText,
		/Recebido pela 'ravena-teste' às \d{2}:\d{2} \d{2}\/\d{2}\/\d{4}/,
		"Bot e timestamp"
	);
	assert.match(bugText, /Usuário (é|não é) admin do grupo/, "Linha de admin");
	assert.match(bugText, /Grupos em comum com o usuário:/, "Linha de grupos em comum");
	assert.match(bugText, /<b>Configurações do grupo:<\/b>/, "Seção de configurações no bug");
	assert.match(bugText, /Prefixo: "!"/, "Prefixo do grupo");
	assert.match(bugText, /Comandos mutados: pix, casal/, "Comandos mutados");
	assert.match(bugText, /Bot habilitado: Sim/, "Toggle do bot");
	assert.match(
		bugText,
		new RegExp(textoBug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
		"Texto do usuário incluído"
	);
	assert.strictEqual(telegramCalls[0].data.parse_mode, "HTML", "parse_mode HTML");
	assert.ok(telegramCalls[0].url.includes("api.telegram.org"), "URL da API do Telegram");

	// 3. !sugestao completa → envia sem a seção de configurações
	console.log("▶️ Teste 3: !sugestao envia sem configurações do grupo");
	telegramCalls.length = 0;
	const textoSug = "criem um comando de lista de tarefas no grupo";
	resp = await sugestao.method(botFake, msgGrupo("!sugestao"), textoSug.split(" "), groupTeste);
	assert.match(resp.content, /Sugestão enviada/, "Confirmação ao usuário");
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	const sugText = telegramCalls[0].data.text;
	console.log("   Mensagem gerada:\n", sugText, "\n");
	assert.match(sugText, /<b>Sugestão<\/b>/, "Cabeçalho de sugestão");
	assert.doesNotMatch(
		sugText,
		/Configurações do grupo/,
		"Sugestão não leva configurações do grupo"
	);
	assert.match(sugText, /Grupos em comum com o usuário:/, "Sugestão mantém grupos em comum");
	assert.match(sugText, /Recebido pela 'ravena-teste'/, "Timestamp/bot na sugestão");

	// 4. !sugestao curta → recusa
	console.log("▶️ Teste 4: !sugestao recusa mensagem curta");
	telegramCalls.length = 0;
	resp = await sugestao.method(botFake, msgGrupo("!sugestao"), ["ideia"], null);
	assert.match(
		resp.content,
		/pelo menos 15 caracteres/,
		"Recusa deve pedir mínimo de 15 caracteres"
	);
	assert.strictEqual(telegramCalls.length, 0, "Nenhuma chamada ao Telegram em recusa");

	// 5. !bug no PV → cabeçalho "no PV" e sem seção de grupo
	console.log("▶️ Teste 5: !bug no PV não exibe parte do grupo");
	telegramCalls.length = 0;
	resp = await bug.method(botFake, msgPv("!bug"), textoBug.split(" "), null);
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	const pvText = telegramCalls[0].data.text;
	console.log("   Mensagem gerada:\n", pvText, "\n");
	assert.match(pvText, /no PV/, "Cabeçalho indica PV");
	assert.doesNotMatch(pvText, /grupo '/, "PV não exibe parte do grupo");
	assert.doesNotMatch(pvText, /Configurações do grupo/, "PV não exibe configurações");
	assert.doesNotMatch(pvText, /admin do grupo/, "PV não exibe linha de admin");

	// 6. Escape de HTML em conteúdo malicioso
	console.log("▶️ Teste 6: conteúdo do usuário é escapado (HTML)");
	telegramCalls.length = 0;
	const textoMal = "<script>alert(1)</script> teste de escape html bem longo aqui ok";
	resp = await bug.method(botFake, msgGrupo("!bug"), textoMal.split(" "), groupTeste);
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	assert.doesNotMatch(
		telegramCalls[0].data.text,
		/<script>/,
		"Tags do usuário devem ser escapadas"
	);
	assert.match(telegramCalls[0].data.text, /&lt;script&gt;/, "Tags escapadas com entidades");

	// 7. Sem TELEGRAM_GRUPO_SUGESTOES: cai no chat admin atual, sem botões
	console.log("▶️ Teste 7: sem grupo de sugestões configurado, vai pro chat admin sem botões");
	telegramCalls.length = 0;
	resp = await sugestao.method(
		botFake,
		msgGrupo("!sugestao"),
		"ideia de melhoria bem legal aqui ok".split(" "),
		groupTeste
	);
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	assert.strictEqual(
		String(telegramCalls[0].data.chat_id),
		"-100222333444",
		"Sem grupo configurado, usa o chat admin (HEALTH_CHECK_TELEGRAM_CHAT_ID)"
	);
	assert.strictEqual(telegramCalls[0].data.reply_markup, undefined, "Sem botões no fallback");
	const idFallback = /#(\d+)/.exec(telegramCalls[0].data.text);
	assert.ok(idFallback, "Mensagem leva o id do feedback (#id)");

	// 8. Com TELEGRAM_GRUPO_SUGESTOES: vai pro grupo com botões Atendido/Recusado
	console.log("▶️ Teste 8: com grupo de sugestões, envia pro grupo com botões");
	process.env.TELEGRAM_GRUPO_SUGESTOES = "-1009988776655";
	telegramCalls.length = 0;
	resp = await sugestao.method(
		botFake,
		msgGrupo("!sugestao"),
		"criem um comando de lista de tarefas no grupo".split(" "),
		groupTeste
	);
	assert.strictEqual(telegramCalls.length, 1, "Uma chamada ao Telegram");
	assert.strictEqual(
		String(telegramCalls[0].data.chat_id),
		"-1009988776655",
		"Com grupo configurado, envia para ele"
	);
	const keyboard = telegramCalls[0].data.reply_markup?.inline_keyboard;
	assert.ok(Array.isArray(keyboard), "Mensagem no grupo leva teclado inline");
	assert.strictEqual(keyboard.length, 1, "Uma linha de botões");
	assert.match(keyboard[0][0].callback_data, /^fb_atender:\d+$/, "Botão Atendido");
	assert.match(keyboard[0][1].callback_data, /^fb_rejeitar:\d+$/, "Botão Recusado");
	const idGrupo = Number(keyboard[0][0].callback_data.split(":")[1]);
	delete process.env.TELEGRAM_GRUPO_SUGESTOES;

	// 9. Feedback gravado no feedback.db e listável pelo !sugestoes
	console.log("▶️ Teste 9: !sugestoes lista os feedbacks do usuário com status");
	const FeedbackStore = require("../services/FeedbackStore");
	const store = FeedbackStore.getInstance();
	const row = await store.getById(idGrupo);
	assert.ok(row, "Feedback gravado no banco");
	assert.strictEqual(row.tipo, "sugestao");
	assert.strictEqual(row.status, "aberta");
	assert.strictEqual(row.user_key, "5511999990001", "user_key normalizado (só dígitos)");
	assert.strictEqual(row.grupo_jid, groupTeste.id, "grupo de origem gravado");

	telegramCalls.length = 0;
	resp = await commands
		.find((c) => c.name === "sugestoes")
		.method(botFake, msgPv("!sugestoes"), [], null);
	assert.match(resp.content, /Suas sugestões e bugs/, "Cabeçalho da listagem");
	assert.match(resp.content, new RegExp(`#${idGrupo}`), "Lista o feedback enviado");
	assert.match(resp.content, /Em análise/, "Status em análise");

	// 10. !sugestoes vazio
	console.log("▶️ Teste 10: !sugestoes sem feedbacks avisa");
	const outroUser = { ...msgPv("!sugestoes"), author: "5511999992222@s.whatsapp.net" };
	resp = await commands.find((c) => c.name === "sugestoes").method(botFake, outroUser, [], null);
	assert.match(resp.content, /ainda não enviou/, "Aviso de vazio");

	// 11. Alias escondido !sugestão e comando !sugestoes registrados
	console.log("▶️ Teste 11: alias escondido e comandos registrados");
	const sugCmd = getCommand("sugestao");
	assert.ok(sugCmd.aliases.includes("sugestão"), "Alias !sugestão funciona");
	assert.ok(sugCmd.hiddenAliases.includes("sugestão"), "Alias !sugestão é escondido das listagens");
	assert.ok(getCommand("sugestoes"), "Comando !sugestoes existe");

	// 12. findCommonGroups inclui o grupo de origem mesmo sem snapshot/API
	console.log("▶️ Teste 12: grupo de origem sempre entra em grupos em comum");
	const { findCommonGroups } = require("../functions/FeedbackCommands");
	const grupos = await findCommonGroups({ id: "bot-sem-api" }, msgGrupo("qualquer"));
	assert.ok(grupos.includes(groupTeste.id), "Grupo de origem incluído");

	fs.rmSync(tmpDir, { recursive: true, force: true });
	axios.post = originalPost;
	console.log("✅ Todos os testes de FeedbackCommands passaram com sucesso!");
	process.exit(0);
}

runTests().catch((err) => {
	axios.post = originalPost;
	console.error("❌ Erro nos testes de FeedbackCommands:", err);
	process.exit(1);
});
