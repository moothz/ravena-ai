// src/testing/test_sticker_flags.js
// Flags de figurinha só valem no começo; o resto é o nome. hd = hq. Assinatura no pack name.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const Stickers = require("../functions/Stickers");
const WhatsAppBotGo = require("../WhatsAppBotGo");

const p = (s) => Stickers.parseStickerArgs(s.split(" "));

const a = p("q hd MOLE MOLE");
assert.strictEqual(a.cropMode, "center");
assert.strictEqual(a.qualityMode, "hq", "hd vira hq");
assert.deepStrictEqual(a.remainingArgs, ["MOLE", "MOLE"]);

const b = p("hq fh meu nome longo");
assert.strictEqual(b.transforms.flipH, true);
assert.deepStrictEqual(b.remainingArgs, ["meu", "nome", "longo"], "flag depois do nome é nome");

const c = p("meu hq nome");
assert.strictEqual(c.qualityMode, "normal");
assert.deepStrictEqual(c.remainingArgs, ["meu", "hq", "nome"]);

assert.deepStrictEqual(Stickers.parseStickerArgs([]).remainingArgs, []);
assert.deepStrictEqual(p("hq").remainingArgs, []);

const sig = WhatsAppBotGo.withStickerSignature;
process.env.BOT_DOMAIN = "https://ravena.exemplo.com/";
assert.strictEqual(sig("Pack"), "Pack\n\nravena.exemplo.com");
assert.strictEqual(sig(sig("Pack")), "Pack\n\nravena.exemplo.com", "não duplica");
assert.strictEqual(sig(""), "\n\nravena.exemplo.com");
console.log("Todos os testes de flags de figurinha passaram");
process.exit(0);
