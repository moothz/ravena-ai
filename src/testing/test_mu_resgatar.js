process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

async function runTests() {
	console.log("=== Teste !mu-resgatar ===");
	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const groupId = "grupoteste@g.us";
	const userId = "5511999999999@s.whatsapp.net";
	const originalGet = WaifuCommands.api.get;
	const originalPost = WaifuCommands.api.post;

	try {
		const investments = [
			{
				id: "inv-1",
				character: { id: "makima", name: "Makima", series: "Chainsaw Man", baseRarity: "EPIC" },
				shares: 3,
				percent: 75,
				totalZinthosInvested: 900000,
				cotaPriceCurrent: 300000,
				totalPriceCurrent: 3120000,
				boostPercent: 2400,
				remainingShares: 1
			}
		];

		// Prévia: sem confirmar, só GET e mostra líquido 50% proporcional
		let postCalls = 0;
		WaifuCommands.api.get = async (url, config) => {
			assert.strictEqual(url, "/market/investments");
			return { data: { success: true, data: investments } };
		};
		WaifuCommands.api.post = async () => {
			postCalls++;
			throw new Error("não deveria postar na prévia");
		};

		const preview = await WaifuCommands.resgatarCotasCmd(
			bot,
			createMessage({ content: "!mu-resgatar makima 1", group: groupId, author: userId }),
			["makima", "1"]
		);
		assert.strictEqual(postCalls, 0, "prévia não altera nada");
		assert(preview.content.includes("PRÉVIA DE RESGATE"), "prévia rotulada");
		assert(preview.content.includes("300.000"), "investido proporcional de 1/3 de 900.000");
		assert(preview.content.includes("150.000"), "líquido = 50% do investido proporcional");
		assert(preview.content.includes("!mu-resgatar makima 1 confirmar"), "instrução de confirmação");
		console.log("✅ prévia sem confirmar");

		// Confirmar: POST /market/withdraw
		WaifuCommands.api.post = async (url, payload) => {
			assert.strictEqual(url, "/market/withdraw");
			assert.strictEqual(payload.characterId, "makima");
			assert.strictEqual(payload.shares, 2);
			return {
				data: {
					success: true,
					data: {
						character: { id: "makima", name: "Makima", series: "Chainsaw Man", baseRarity: "EPIC" },
						sharesWithdrawn: 2,
						investedRemoved: 600000,
						refundAmount: 300000,
						refundRate: 0.5,
						totalShares: 1,
						newBalance: 1300000
					}
				}
			};
		};
		const confirmed = await WaifuCommands.resgatarCotasCmd(
			bot,
			createMessage({ content: "!mu-resgatar makima 2 confirmar", group: groupId, author: userId }),
			["makima", "2", "confirmar"]
		);
		assert(confirmed.content.includes("RESGATE DE COTAS CONFIRMADO"), "confirmação executada");
		assert(confirmed.content.includes("300.000"), "reembolso exibido");
		assert(confirmed.content.includes("1/4"), "cotas restantes exibidas");
		console.log("✅ confirmar executa o resgate");

		// Acima do possuído
		WaifuCommands.api.get = async () => ({ data: { success: true, data: investments } });
		const tooMany = await WaifuCommands.resgatarCotasCmd(
			bot,
			createMessage({ content: "!mu-resgatar makima 4", group: groupId, author: userId }),
			["makima", "4"]
		);
		assert(tooMany.content.includes("apenas *3 cota(s)*"), "bloqueia acima do possuído");
		console.log("✅ acima do possuído bloqueado");

		console.log("\n🎉 TODOS OS TESTES DE !mu-resgatar PASSARAM! 🎉\n");
		process.exit(0);
	} catch (err) {
		console.error("❌ FALHA:", err);
		process.exit(1);
	} finally {
		WaifuCommands.api.get = originalGet;
		WaifuCommands.api.post = originalPost;
	}
}

runTests();
