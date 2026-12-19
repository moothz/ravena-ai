process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const LLMService = require("../services/LLMService");
const BonsaiCommands = require("../functions/BonsaiCommands");
const ReturnMessage = require("../models/ReturnMessage");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");

async function runTests() {
	console.log("=== Testando tool generate_image (feedback #87) ===");
	const llm = LLMService.getInstance();

	// 1. Tool anunciada em getTools() com prompt obrigatório e sem estética fixa
	const tools = llm.getTools();
	const tool = tools.find((t) => t.function?.name === "generate_image");
	assert(tool, "Tool 'generate_image' deve estar presente em getTools()");
	assert.deepStrictEqual(tool.function.parameters.required, ["prompt"]);
	assert.strictEqual(tool.function.parameters.properties.prompt.type, "string");
	assert(tool.function.description.includes("sem sufixo de estética fixa"));
	console.log("✓ generate_image registrada com schema correto");

	// 2. Dispatch chama BonsaiCommands.generateImage com freeStyle + isProgrammatic
	const originalGenerateImage = BonsaiCommands.generateImage;
	let captured = null;
	BonsaiCommands.generateImage = async (bot, message, args, group, skipNotify, options) => {
		captured = { bot, message, args, group, skipNotify, options };
		return new ReturnMessage({
			chatId: message.group ?? message.author,
			content: "🎨 *Prompt:* teste livre",
			options: { caption: "🎨 *Prompt:* teste livre" }
		});
	};

	try {
		const bot = new FakeBot({ id: "teste" });
		const message = createMessage({
			content: "!ia gere uma imagem",
			author: "5511999999999@s.whatsapp.net",
			group: "120363000000000000@g.us"
		});
		const options = {
			bot,
			message,
			group: { id: "120363000000000000@g.us" },
			pendingReturnMessages: []
		};

		const res = await llm.executeToolCall(
			"generate_image",
			{
				prompt: "  um gato astronauta em aquarela  ",
				width: 1024,
				height: 512,
				steps: 10,
				guidance: 4.2
			},
			options
		);

		assert(captured, "generateImage deveria ter sido chamada");
		assert.strictEqual(captured.options.isProgrammatic, true);
		assert.strictEqual(captured.options.freeStyle, true, "modo livre: sem sufixo de estética");
		assert.deepStrictEqual(captured.args, ["um gato astronauta em aquarela"]);
		assert.strictEqual(captured.options.width, 1024);
		assert.strictEqual(captured.options.height, 512);
		assert.strictEqual(captured.options.steps, 10);
		assert.strictEqual(captured.options.guidance, 4.2);
		assert.strictEqual(
			options.pendingReturnMessages.length,
			1,
			"retorno deve ir para pendingReturnMessages"
		);
		assert.ok(res.includes("Imagem gerada via Bonsai"), `resposta inesperada: ${res}`);
		console.log("✓ Dispatch com freeStyle/isProgrammatic e pendingReturnMessages OK");

		// 3. Sem contexto de bot/mensagem -> erro textual, sem chamar o Bonsai
		captured = null;
		const resNoCtx = await llm.executeToolCall("generate_image", { prompt: "um castelo" }, {});
		assert.ok(resNoCtx.includes("Contexto de chat/bot"), resNoCtx);
		assert.strictEqual(captured, null);

		// 4. Prompt curto -> erro textual
		const resShort = await llm.executeToolCall("generate_image", { prompt: "oi" }, options);
		assert.ok(resShort.includes("pelo menos 4 caracteres"), resShort);

		console.log("✓ Guardas de contexto e prompt OK");
		console.log("🎉 TODOS OS TESTES PASSARAM!");
		process.exit(0);
	} finally {
		BonsaiCommands.generateImage = originalGenerateImage;
	}
}

runTests().catch((err) => {
	console.error("❌ ERRO NO TESTE:", err);
	process.exit(1);
});
