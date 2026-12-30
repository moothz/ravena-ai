process.env.DISABLE_ACTIVITY = "true";
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
const assert = require("node:assert/strict");
const Processor = require("../utils/CustomVariableProcessor");

async function check(name, fields, tokens, selected, expectedCalls, notices = []) {
	const calls = [];
	const processor = Object.create(Processor.prototype);
	processor.fetchMediaWithTelemetry = async ({ kind, url }) => {
		calls.push(kind);
		return url.endsWith("/ok") ? { mimetype: kind === "video" ? "video/mp4" : "image/png" } : null;
	};
	const context = { options: {} };
	const slot = { media: null };
	const receipt = "Captura confirmada! [vídeo indisponível] é uma anotação literal.";
	const rendered = await processor.processJsonTemplate(
		["[texto]", ...tokens].join("\n"),
		{ ...fields, texto: receipt },
		context,
		slot
	);
	const expectedText = [receipt, ...notices].join("\n");
	assert.equal(rendered, expectedText);
	assert.deepEqual(calls, expectedCalls);
	assert.equal(slot.media?.mimetype ?? null, selected);
	if (slot.media) {
		assert.equal(
			await processor.finalizeApiImageResponse(rendered, slot.media, context),
			slot.media
		);
		assert.equal(context.options.caption, expectedText);
	}
	console.log("OK mídia: " + name);
}

(async () => {
	const vid = "${VID#video}",
		img = "${IMG#imagem}";
	const ok = "https://example.invalid/ok",
		no = "https://example.invalid/no";
	await check(
		"vídeo baixa; imagem não consultada",
		{ video: ok, imagem: ok },
		[vid, img],
		"video/mp4",
		["video"]
	);
	await check("vídeo ausente", { imagem: ok }, [vid, img], "image/png", ["image"]);
	await check("vídeo falha; PNG funciona", { video: no, imagem: ok }, [vid, img], "image/png", [
		"video",
		"image"
	]);
	await check("vídeo funciona; imagem ausente", { video: ok }, [vid, img], "video/mp4", ["video"]);
	await check(
		"nenhuma disponível",
		{ video: no, imagem: no },
		[vid, img],
		null,
		["video", "image"],
		["[vídeo indisponível]", "[imagem indisponível]"]
	);
	await check("único wrapper falha", {}, [img], null, [], ["[imagem indisponível]"]);
	await check("texto sem mídia", {}, [], null, []);
})().then(
	() => process.exit(0),
	(error) => {
		console.error(error);
		process.exit(1);
	}
);
