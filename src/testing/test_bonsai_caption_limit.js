process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const {
	MAX_IMAGE_CAPTION_CHARS,
	buildImageCaption,
	imageReturnMessages
} = require("../functions/BonsaiCommands");

const chatId = "120363000000000000@g.us";
const media = { url: "data:image/jpeg;base64,AAAA", mimetype: "image/jpeg" };

console.log("=== Testando limite de caption de imagem Bonsai (1000 chars) ===");

// 1. Caption curta: vai como legenda da mídia (comportamento atual preservado)
const shortCaption = buildImageCaption("um gato astronauta", "2.1");
assert.ok(shortCaption.includes("🎨 *Prompt:* um gato astronauta"));
assert.ok(shortCaption.includes("📊 *Modelo:* _bonsai-ternary_"));
assert.ok(shortCaption.includes("🕐 *Tempo:* 2.1s"));
let msgs = imageReturnMessages({ chatId, media, caption: shortCaption });
assert.strictEqual(msgs.length, 1);
assert.strictEqual(msgs[0].content, media);
assert.strictEqual(msgs[0].options.caption, shortCaption);
assert.strictEqual(msgs[0].options.isViewOnce, undefined);
console.log("✓ Caption curta permanece como legenda");

// 2. Caption longa (>1000): mídia sem legenda + texto completo como mensagem separada
const longCaption = buildImageCaption("x".repeat(1200), "3.0");
assert.ok(longCaption.length > MAX_IMAGE_CAPTION_CHARS);
msgs = imageReturnMessages({ chatId, media, caption: longCaption });
assert.strictEqual(msgs.length, 2);
assert.strictEqual(msgs[0].content, media);
assert.strictEqual(
	msgs[0].options.caption,
	undefined,
	"legenda acima do teto não pode ir na mídia"
);
assert.strictEqual(msgs[1].content, longCaption, "texto completo preservado sem truncamento");
assert.strictEqual(msgs[1].delay, 500);
console.log("✓ Caption longa desce para mensagem de texto separada");

// 3. Exatamente no teto: ainda cabe como legenda
const boundary = "y".repeat(MAX_IMAGE_CAPTION_CHARS);
msgs = imageReturnMessages({ chatId, media, caption: boundary });
assert.strictEqual(msgs.length, 1);
assert.strictEqual(msgs[0].options.caption, boundary);
console.log("✓ Fronteira de 1000 chars mantém a legenda");

// 4. isViewOnce preservado nas duas vias
msgs = imageReturnMessages({ chatId, media, caption: shortCaption, isViewOnce: true });
assert.strictEqual(msgs[0].options.isViewOnce, true);
msgs = imageReturnMessages({ chatId, media, caption: longCaption, isViewOnce: true });
assert.strictEqual(msgs[0].options.isViewOnce, true);
assert.strictEqual(msgs.length, 2);
console.log("✓ isViewOnce preservado");

console.log("🎉 TODOS OS TESTES PASSARAM!");
process.exit(0);
