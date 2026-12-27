"use strict";

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.WAIFULETES_API_KEY = "test-key";

const assert = require("assert");
const http = require("http");
const { createMessage } = require("./FakeMessage");

let scenarioListings = [];

const server = http.createServer((req, res) => {
	if (req.url.startsWith("/market/listings")) {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ success: true, data: { listings: scenarioListings } }));
		return;
	}
	res.writeHead(404).end();
});

async function main() {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	process.env.WAIFULETES_API_URL = `http://127.0.0.1:${port}`;

	const WaifuCommands = require("../functions/WaifuCommands");
	const run = () =>
		WaifuCommands.listarClassificadosCmd({}, createMessage({ content: "!mu-classificados", author: "5511999999999" }), []);

	// Anúncio com divorcePrice (referência 100%): linha formatada pt-BR + chaves do vendedor
	scenarioListings = [
		{
			id: "listing_1",
			keys: 3,
			divorcePrice: 86298,
			interest: "Troco por lendário",
			user: { name: "Vendedor" },
			character: { name: "Asuna", series: "SAO", baseRarity: "EPIC" }
		}
	];
	let res = await run();
	assert.ok(
		res.content.includes("💔 *Divórcio (referência 100%):* 86.298 Zinthos · 🔑 3"),
		`linha de divórcio ausente: ${res.content}`
	);
	assert.ok(res.content.includes("#1"), res.content);

	// Anúncio sem divorcePrice (mítico/legado): sem a linha, sem quebra
	scenarioListings = [
		{
			id: "listing_2",
			interest: "Troco por qualquer",
			user: { name: "Outro" },
			character: { name: "Mítico X", series: "Teste", baseRarity: "LEGENDARY" }
		}
	];
	res = await run();
	assert.ok(!res.content.includes("Divórcio (referência"), res.content);
	assert.ok(res.content.includes("Mítico X"), res.content);

	// Lista vazia: mensagem original preservada
	scenarioListings = [];
	res = await run();
	assert.ok(res.content.includes("Nenhum personagem anunciado"), res.content);

	server.close();
	console.log("✓ !mu-classificados mostra divórcio de referência e degrada sem o campo");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Falha no teste:", err);
		process.exit(1);
	});
