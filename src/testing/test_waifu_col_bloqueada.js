"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

async function runTests() {
	console.log("=== Testes !mu-col-bloqueada (feedback #154) ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const msg = createMessage({
		content: "!mu-col-bloqueada Isekai",
		group: "123@g.us",
		author: "5511999990001@s.whatsapp.net"
	});

	assert.ok(
		WaifuCommands.commands.some((c) => c.name === "mu-col-bloqueada"),
		"Comando !mu-col-bloqueada deve estar registrado"
	);
	assert.strictEqual(typeof WaifuCommands.alternarBloqueioColecao, "function");

	const mockCollections = [
		{ id: "col-1", name: "Isekai", isLocked: false },
		{ id: "col-2", name: "Shonen", isLocked: true },
		{ id: "col-3", name: "1ª Favoritas", isLocked: false }
	];
	const origGet = WaifuCommands.api.get;
	const origPatch = WaifuCommands.api.patch;

	WaifuCommands.api.get = async (url) => {
		if (url.endsWith("/collections")) {
			return { data: { success: true, data: mockCollections } };
		}
		return { data: { success: true, data: [] } };
	};
	WaifuCommands.api.patch = async (url, body) => {
		const parts = url.split("/");
		const colId = decodeURIComponent(parts[4]);
		const col = mockCollections.find((c) => c.id === colId);
		if (!col) throw new Error("COLLECTION_NOT_FOUND");
		col.isLocked = typeof body?.isLocked === "boolean" ? body.isLocked : !col.isLocked;
		return {
			data: {
				success: true,
				data: { id: col.id, name: col.name, isLocked: col.isLocked }
			}
		};
	};

	try {
		// Bloqueia por nome
		let res = await WaifuCommands.alternarBloqueioColecao(bot, msg, ["Isekai"]);
		assert.ok(res.content.includes("BLOQUEADA"), "deve bloquear por nome: " + res.content);
		assert.strictEqual(mockCollections[0].isLocked, true);

		// Desbloqueia por número
		res = await WaifuCommands.alternarBloqueioColecao(bot, msg, ["1"]);
		assert.ok(res.content.includes("DESBLOQUEADA"), "deve desbloquear por número: " + res.content);
		assert.strictEqual(mockCollections[0].isLocked, false);

		// Desbloqueia coleção já bloqueada por trecho do nome
		res = await WaifuCommands.alternarBloqueioColecao(bot, msg, ["sho"]);
		assert.ok(res.content.includes("DESBLOQUEADA"), "deve resolver por trecho: " + res.content);
		assert.strictEqual(mockCollections[1].isLocked, false);

		// Nome começando com dígito não deve ser confundido com índice 1
		res = await WaifuCommands.alternarBloqueioColecao(bot, msg, ["1ª", "Favoritas"]);
		assert.ok(res.content.includes("1ª Favoritas"), "deve casar pasta por nome: " + res.content);
		assert.strictEqual(mockCollections[2].isLocked, true);
		assert.strictEqual(mockCollections[0].isLocked, false);

		// Sem args
		res = await WaifuCommands.alternarBloqueioColecao(bot, msg, []);
		assert.ok(
			res.content.includes("Informe o nome ou número"),
			"deve pedir o nome: " + res.content
		);

		// Inexistente
		res = await WaifuCommands.alternarBloqueioColecao(bot, msg, ["NaoExiste"]);
		assert.ok(res.content.includes("não encontrada"), "deve recusar inexistente: " + res.content);

		console.log("✓ Todos os testes !mu-col-bloqueada passaram!");
	} finally {
		WaifuCommands.api.get = origGet;
		WaifuCommands.api.patch = origPatch;
	}
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
