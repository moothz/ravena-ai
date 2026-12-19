"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const EventHandler = require("../EventHandler");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

async function runTests() {
	console.log("=== Testes !mu-col-editar (feedback #86) ===");

	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const eventHandler = new EventHandler();
	await eventHandler.commandHandler.fixedCommands.loadCommands();
	assert.ok(
		WaifuCommands.commands.map((c) => c.name).includes("mu-col-editar"),
		"mu-col-editar registrado"
	);

	const mockCollections = [
		{ id: "col-1", name: "Isekai", description: "Original", characterCount: 0, characters: [] }
	];

	const originalGet = WaifuCommands.api.get;
	const originalPatch = WaifuCommands.api.patch;
	WaifuCommands.api.get = async (url) => {
		if (url.endsWith("/collections")) return { data: { success: true, data: mockCollections } };
		throw new Error(`Unexpected GET ${url}`);
	};
	WaifuCommands.api.patch = async (url, body) => {
		const col = mockCollections.find(
			(c) => c.id === decodeURIComponent(url.split("/collections/")[1])
		);
		if (!col) throw new Error("COLLECTION_NOT_FOUND");
		if (body.name !== undefined) col.name = body.name;
		if (body.description !== undefined) col.description = body.description || null;
		return { data: { success: true, data: { ...col } } };
	};

	const send = async (content) => {
		eventHandler.commandHandler.userDebounceMap.clear();
		eventHandler.commandHandler.cooldownCache?.clear();
		bot.resetCapture();
		await eventHandler.processMessage(
			bot,
			createMessage({
				content,
				author: "5511999999999@s.whatsapp.net",
				group: "120363000000000000@g.us"
			})
		);
		for (let i = 0; i < 50 && bot.capturedMessages.length === 0; i++)
			await new Promise((r) => setTimeout(r, 50));
		assert.ok(bot.capturedMessages.length >= 1, `Sem resposta para: ${content}`);
		return bot.capturedMessages[0].content || "";
	};

	try {
		let out = await send("!mu-col-editar Isekai | | Nova descrição");
		assert.ok(out.includes('Coleção "Isekai" atualizada com sucesso!'), out);
		assert.strictEqual(mockCollections[0].description, "Nova descrição");
		assert.strictEqual(mockCollections[0].name, "Isekai");

		out = await send("!mu-col-editar 1 | Isekai Renomeada");
		assert.ok(out.includes('Coleção "Isekai Renomeada" atualizada com sucesso!'), out);
		assert.strictEqual(
			mockCollections[0].description,
			"Nova descrição",
			"renomear não toca descrição"
		);

		out = await send("!mu-col-editar Isekai Renomeada | | limpar");
		assert.ok(out.includes("atualizada com sucesso!"), out);
		assert.strictEqual(mockCollections[0].description, null);

		out = await send("!mu-col-editar Não Existe | X");
		assert.ok(out.includes("não encontrada"), out);

		console.log("✓ !mu-col-editar: descrição, nome, limpar e não-encontrada OK");
		console.log("🎉 TODOS OS TESTES PASSARAM!");
		process.exit(0);
	} catch (err) {
		console.error("❌ ERRO NO TESTE:", err);
		process.exit(1);
	} finally {
		WaifuCommands.api.get = originalGet;
		WaifuCommands.api.patch = originalPatch;
	}
}

runTests();
