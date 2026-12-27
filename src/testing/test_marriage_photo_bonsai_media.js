process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const { extractBonsaiMedia } = require("../utils/WaifuMarriagePhotoHelper");

console.log("=== Testando extractBonsaiMedia (retorno único vs array de generateImage) ===");

const media = { data: "aGVsbG8=", mimetype: "image/jpeg" };
const textMsg = { content: "🎨 *Prompt:* ...", delay: 500 };

// 1. Retorno único (legenda <= 1000 chars): comportamento atual preservado
assert.strictEqual(extractBonsaiMedia({ content: media }), media);
console.log("✓ Retorno único devolve a mídia");

// 2. Retorno array [mídia, texto] (legenda > 1000 chars): a mídia vem primeiro
assert.strictEqual(extractBonsaiMedia([{ content: media }, textMsg]), media);
console.log("✓ Retorno array [mídia, texto] devolve a mídia");

// 3. Array com texto antes da mídia: localiza pela presença de content.data
assert.strictEqual(extractBonsaiMedia([textMsg, { content: media }]), media);
console.log("✓ Array [texto, mídia] também localiza a mídia");

// 4. Retorno de erro (ReturnMessage com content string): sem mídia
assert.strictEqual(extractBonsaiMedia({ content: "❌ Deu ruim ao gerar a imagem." }), null);
assert.strictEqual(extractBonsaiMedia([{ content: "❌ Falha na geração" }]), null);
console.log("✓ Mensagem de erro devolve null");

// 5. Ausências
assert.strictEqual(extractBonsaiMedia(null), null);
assert.strictEqual(extractBonsaiMedia(undefined), null);
assert.strictEqual(extractBonsaiMedia([]), null);
assert.strictEqual(extractBonsaiMedia({ content: { mimetype: "image/jpeg" } }), null);
assert.strictEqual(extractBonsaiMedia({ content: { data: "" } }), null);
console.log("✓ null/undefined/array vazio/mídia sem data devolvem null");

console.log("🎉 TODOS OS TESTES PASSARAM!");
process.exit(0);
