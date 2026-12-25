/**
 * test_fazenda_ranking_networth.js
 *
 * Formatação da linha de riqueza do !faz-ranking: netWorth preferido
 * sobre coins, fallback para respostas antigas sem netWorth e detalhe
 * de caixa quando o líquido difere do saldo em caixa.
 * Puro (sem API viva) — roda no host do worktree.
 */

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FazendaCommands = require("../functions/FazendaCommands");

const { formatWealthRankingLine } = FazendaCommands;

assert.strictEqual(
	typeof formatWealthRankingLine,
	"function",
	"formatWealthRankingLine deve ser exportado"
);

// Líquido preferido sobre o caixa, com detalhe de caixa.
assert.strictEqual(
	formatWealthRankingLine({ coins: 100, netWorth: 1180 }, 0, "Ana"),
	"🥇 *Ana* — 💰 *1.180 Ptl* (caixa: 100 Ptl)"
);

// Líquido igual ao caixa: sem detalhe redundante.
assert.strictEqual(
	formatWealthRankingLine({ coins: 1000, netWorth: 1000 }, 1, "Beto"),
	"🥈 *Beto* — 💰 *1.000 Ptl*"
);

// Resposta antiga sem netWorth: comportamento idêntico ao anterior (só coins).
assert.strictEqual(formatWealthRankingLine({ coins: 500 }, 2, "Cida"), "🥉 *Cida* — 💰 *500 Ptl*");
assert.strictEqual(
	formatWealthRankingLine({ coins: 500, netWorth: null }, 3, "Duda"),
	"4º. *Duda* — 💰 *500 Ptl*"
);

// Entrada sem coins/netWorth não quebra.
assert.strictEqual(formatWealthRankingLine({}, 4, "Eva"), "5º. *Eva* — 💰 *0 Ptl*");

console.log("✓ formatWealthRankingLine: netWorth, fallback e detalhe de caixa OK");
process.exit(0);
