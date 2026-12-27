// Testes da foto de referência enviada pelo painel web na geração de foto de casamento.
// Sem rede: LLM e Bonsai são substituídos por fakes; o diretório de fotos e o S3 são isolados.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

const LLMService = require("../services/LLMService");
const bonsaiModule = require("../functions/BonsaiCommands");
const storageService = require("../services/StorageService");
const waifuHelper = require("../utils/WaifuMarriagePhotoHelper");

async function main() {
	const dummyBuffer = await sharp({
		create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 120, b: 80 } }
	})
		.jpeg()
		.toBuffer();
	const dummyBase64 = dummyBuffer.toString("base64");

	const origGetCompletion = LLMService.prototype.getCompletion;
	const origBonsai = bonsaiModule.generateImage;
	const origDescribeCharacter = waifuHelper.describeCharacter;
	const origGetMarriagesDir = waifuHelper.getMarriagesDir;
	const origStorageUpload = storageService.upload;

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "test-marriage-ref-"));
	waifuHelper.getMarriagesDir = () => tempDir;
	storageService.upload = async () => ({ success: true });
	waifuHelper.describeCharacter = async () => ({
		success: true,
		description: "anime girl with black hair",
		originalBase64: dummyBase64
	});
	bonsaiModule.generateImage = async (_bot, _msg, prompt) => {
		capturedPrompt = prompt;
		return { content: { mimetype: "image/jpeg", data: dummyBase64 } };
	};
	let capturedPrompt = null;
	let llmImages = [];

	LLMService.prototype.getCompletion = async ({ image }) => {
		llmImages.push(image);
		return "man with brown hair and glasses";
	};

	try {
		// normalizeReferenceImageBase64: data URL, base64 puro, lixo e oversize
		assert.strictEqual(
			waifuHelper.normalizeReferenceImageBase64(`data:image/jpeg;base64,${dummyBase64}`),
			dummyBase64
		);
		assert.strictEqual(
			waifuHelper.normalizeReferenceImageBase64(`data:text/plain;base64,${dummyBase64}`),
			null
		);
		assert.strictEqual(waifuHelper.normalizeReferenceImageBase64(dummyBase64), dummyBase64);
		assert.strictEqual(waifuHelper.normalizeReferenceImageBase64("nao-e-base64!!!"), null);
		assert.strictEqual(waifuHelper.normalizeReferenceImageBase64(""), null);
		assert.strictEqual(waifuHelper.normalizeReferenceImageBase64(null), null);
		assert.strictEqual(waifuHelper.normalizeReferenceImageBase64(123), null);
		assert.strictEqual(
			waifuHelper.normalizeReferenceImageBase64(Buffer.alloc(3500001, 1).toString("base64")),
			null
		);

		// describeUserFromImageBase64 usa a imagem enviada e devolve a descrição da LLM
		const desc = await waifuHelper.describeUserFromImageBase64(dummyBase64);
		assert.strictEqual(desc, "man with brown hair and glasses");
		assert.strictEqual(llmImages[llmImages.length - 1], dummyBase64);
		assert.strictEqual(await waifuHelper.describeUserFromImageBase64("lixo!!!"), null);

		// generateAndSaveMarriageImage com referência: prompt usa a descrição da foto enviada,
		// sem consultar avatar do bot (bot null, message null).
		llmImages = [];
		const char = {
			id: "ref-test-char",
			name: "Rem",
			series: "Re:Zero",
			baseRarity: "RARE",
			imageUrl: "http://example.com/rem.jpg"
		};
		const res = await waifuHelper.generateAndSaveMarriageImage(
			null,
			null,
			char,
			"5511999990001",
			"Tester",
			null,
			{ referenceImageBase64: dummyBase64 }
		);
		assert.strictEqual(res.success, true, "Geração com referência deve ter sucesso");
		assert.ok(capturedPrompt, "Prompt deve chegar ao Bonsai");
		assert.ok(
			capturedPrompt.includes("man with brown hair and glasses"),
			"Prompt deve usar a descrição da foto de referência"
		);
		assert.ok(fs.existsSync(res.photoPath), "Foto deve ser salva em disco");

		// Referência inválida na descrição -> cai no avatar do bot (aqui, sem bot, genérico),
		// mas a geração continua e o prompt não quebra.
		LLMService.prototype.getCompletion = async () => {
			throw new Error("LLM indisponível");
		};
		const resFallback = await waifuHelper.generateAndSaveMarriageImage(
			null,
			null,
			{ ...char, id: "ref-fallback-char" },
			"5511999990001",
			"Tester",
			null,
			{ referenceImageBase64: dummyBase64 }
		);
		assert.strictEqual(resFallback.success, true, "Fallback sem descrição deve gerar mesmo assim");
		assert.ok(
			capturedPrompt.includes("elegant formal wedding suit"),
			"Sem descrição, o prompt usa o traje genérico"
		);

		console.log("✅ test_waifu_marriage_photo_reference.js: todos os cenários passaram!");
	} finally {
		LLMService.prototype.getCompletion = origGetCompletion;
		bonsaiModule.generateImage = origBonsai;
		waifuHelper.describeCharacter = origDescribeCharacter;
		waifuHelper.getMarriagesDir = origGetMarriagesDir;
		storageService.upload = origStorageUpload;
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha em test_waifu_marriage_photo_reference.js:", err);
		process.exit(1);
	});
