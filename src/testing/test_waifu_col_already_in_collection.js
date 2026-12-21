/**
 * test_waifu_col_already_in_collection.js
 * Prova que o 409 ALREADY_IN_COLLECTION do waifuletes (PR #226) vira
 * mensagem clara no chat via handleApiError/customMsgs, em vez de cair
 * no defaultMsg genérico.
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const WaifuCommands = require("../functions/WaifuCommands");

function runTests() {
	console.log("=== TESTE ALREADY_IN_COLLECTION (feedback #113) ===");

	// 1. Com a mensagem do backend: preserva nome/coleção e marca com ⚠️.
	const errWithMsg = {
		response: {
			data: {
				error: {
					code: "ALREADY_IN_COLLECTION",
					message: 'Rem já está nesta coleção ("Isekai").'
				}
			}
		}
	};
	const retWithMsg = WaifuCommands.handleApiError(
		errWithMsg,
		"123@g.us",
		"Erro ao adicionar personagem à coleção."
	);
	assert.ok(
		retWithMsg.content.startsWith("⚠️ Rem já está nesta coleção"),
		`Deve exibir a mensagem do backend com ⚠️, recebido: ${retWithMsg.content}`
	);
	assert.ok(
		!retWithMsg.content.includes("Erro ao adicionar personagem"),
		"Não deve cair no defaultMsg genérico"
	);
	console.log("✓ 409 com message do backend exibe mensagem clara");

	// 2. Só o código (sem message): fallback customizado, não o defaultMsg.
	const errCodeOnly = {
		response: { data: { error: { code: "ALREADY_IN_COLLECTION" } } }
	};
	const retCodeOnly = WaifuCommands.handleApiError(
		errCodeOnly,
		"123@g.us",
		"Erro ao adicionar personagem à coleção."
	);
	assert.ok(
		retCodeOnly.content.includes("já está nesta coleção"),
		`Fallback customizado esperado, recebido: ${retCodeOnly.content}`
	);
	assert.ok(
		!retCodeOnly.content.includes("Erro ao adicionar personagem"),
		"Não deve cair no defaultMsg genérico"
	);
	console.log("✓ 409 só com código usa fallback customizado");

	console.log("\n🎉 TODOS OS TESTES ALREADY_IN_COLLECTION PASSARAM!");
	return true;
}

runTests();
process.exit(0);
