/**
 * GET /api/donates/detail/:name é público: a mensagem de uma doação marcada como privada
 * (#ravenaprivate e variações) não sai na resposta; as outras mensagens continuam.
 * Doador e mensagens 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const { EventEmitter } = require("events");
const Database = require("../utils/Database");
const BotAPI = require("../BotAPI");

const PORT = 5984;

const DOADOR = {
	nome: "Doador Ficticio",
	valor: 50,
	timestamp: 1700000000000,
	historico: [
		{ ts: 1700000000000, valor: 10, msg: "parabens pelo bot" },
		{ ts: 1700000100000, valor: 10, msg: "segredo um #ravenaprivate" },
		{ ts: 1700000200000, valor: 10, msg: "segredo dois #ravprivada" },
		{ ts: 1700000300000, valor: 10, msg: "segredo tres # Ravena Privada" },
		{ ts: 1700000400000, valor: 10, msg: "" }
	]
};

async function main() {
	Database.getInstance({ disableBackup: true, testMode: true });
	const botApi = new BotAPI({ port: PORT, bots: [], eventHandler: new EventEmitter() });
	botApi.database.getDonorByName = async (name) => (name === DOADOR.nome ? DOADOR : null);
	await botApi.start();

	try {
		const res = await fetch(
			`http://127.0.0.1:${PORT}/api/donates/detail/${encodeURIComponent(DOADOR.nome)}`
		);
		assert.strictEqual(res.status, 200);
		const texto = await res.text();
		assert.ok(!/segredo/.test(texto), "mensagem privada saiu na rota pública");

		const corpo = JSON.parse(texto);
		assert.deepStrictEqual(
			corpo.historico.map((h) => h.msg),
			["parabens pelo bot", "", "", "", ""]
		);
		assert.deepStrictEqual(
			corpo.historico.map((h) => h.valor),
			[10, 10, 10, 10, 10],
			"a doação privada continua contando, só a mensagem some"
		);
		console.log("✓ mensagem de doação privada não sai em /api/donates/detail; as outras sim");
	} finally {
		await botApi.stop();
	}
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
