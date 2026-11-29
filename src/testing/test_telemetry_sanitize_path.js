/**
 * O caminho que vai para os spans não carrega o que o usuário digitou: nick do Fortnite, Riot ID,
 * placa, token do /manage, nome de doador. A segunda parte sobe o SDK de verdade (otel.js) num
 * processo filho, exporta para um coletor falso local e procura o nick nos bytes exportados (o nick
 * vai por variável de ambiente: o código do filho sai no recurso process.command_args).
 * Nicks e tokens 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const http = require("http");
const path = require("path");
const zlib = require("zlib");
const { spawn } = require("child_process");
const { sanitizePath } = require("../telemetry/sanitizePath");

const NICK = "NickFicticioXyz";
const TOKEN = "TokenFicticioDoPainel";

function unidade() {
	const casos = [
		[
			"/api/v1/account/displayName/NickFicticioXyz",
			"prod.api-fortnite.com",
			"/api/v1/account/displayName/{user}"
		],
		[
			"/api/v2/stats/0123abcdef0123abcdef0123abcdef01",
			"prod.api-fortnite.com:443",
			"/api/v2/stats/{id}"
		],
		[
			"/riot/account/v1/accounts/by-riot-id/Nick%20Ficticio/BR1",
			"americas.api.riotgames.com",
			"/riot/account/v1/accounts/by-riot-id/{user}/{tag}"
		],
		[
			"/lol/summoner/v4/summoners/by-puuid/AbC-dEf_123",
			"br1.api.riotgames.com",
			"/lol/summoner/v4/summoners/by-puuid/{id}"
		],
		["/mmr/NickFicticio/BR1/br", "vaccie.pythonanywhere.com", "/mmr/{user}/{tag}/br"],
		["/api/rank/NickFicticio/BR1", "www.reng.ar", "/api/rank/{user}/{tag}"],
		["/consulta/ABC1D23/chave-ficticia", "wdapi2.com.br", "/consulta/{placa}/***"],
		["/manage/TokenFicticioDoPainel", undefined, "/manage/{token}"],
		["/api/donates/detail/Doador%20Ficticio", undefined, "/api/donates/detail/{user}"],
		["/api/v2/shop?lang=pt", "prod.api-fortnite.com", "/api/v2/shop"],
		["/user/5511999990001/rolls/add?x=1", "waifuletes", "/user/{n}/rolls/add"],
		["/chat/5511999990001@s.whatsapp.net", undefined, "/chat/{id}"],
		[
			"/bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/sendMessage",
			"api.telegram.org",
			"/bot***/sendMessage"
		],
		[
			"/account/displayName/NickFicticio",
			"outro.exemplo",
			"/account/displayName/NickFicticio"
		]
	];
	for (const [entrada, host, esperado] of casos) {
		assert.strictEqual(sanitizePath(entrada, host), esperado, `${host || "entrada"} ${entrada}`);
	}
	console.log("✓ sanitizePath tira nick, Riot ID, placa, chave e token do caminho");
}

function escutar(handler) {
	return new Promise((resolve) => {
		const server = http.createServer(handler);
		server.listen(0, "127.0.0.1", () => resolve(server));
	});
}

const FILHO = `
const http = require("http");
const axios = require("axios");
const telemetry = require("./src/telemetry");
const [apiPort] = process.argv.slice(1);
const { TESTE_NICK, TESTE_TOKEN } = process.env;
(async () => {
	const proprio = http.createServer((req, res) => res.end("ok"));
	await new Promise((r) => proprio.listen(0, "127.0.0.1", r));
	const pedir = (porta, caminho, host) =>
		axios.get("http://127.0.0.1:" + porta + caminho, { headers: host ? { Host: host } : {} }).catch(() => {});
	await telemetry.withSpan("teste chamada", {}, async () => {
		await pedir(apiPort, "/api/v1/account/displayName/" + TESTE_NICK, "prod.api-fortnite.com");
		await pedir(apiPort, "/riot/account/v1/accounts/by-riot-id/" + TESTE_NICK + "/BR1", "americas.api.riotgames.com");
	});
	await pedir(proprio.address().port, "/manage/" + TESTE_TOKEN);
	await globalThis.__RAVENA_OTEL_SHUTDOWN();
	process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
`;

async function exportado() {
	const recebidos = [];
	const coletor = await escutar((req, res) => {
		const partes = [];
		req.on("data", (c) => partes.push(c));
		req.on("end", () => {
			let corpo = Buffer.concat(partes);
			if (req.headers["content-encoding"] === "gzip") corpo = zlib.gunzipSync(corpo);
			if (req.url.endsWith("/v1/traces")) recebidos.push(corpo);
			res.writeHead(200, { "Content-Type": "application/x-protobuf" });
			res.end();
		});
	});
	const api = await escutar((req, res) => res.end("{}"));
	try {
		const raiz = path.join(__dirname, "../..");
		const saida = await new Promise((resolve, reject) => {
			const filho = spawn(
				process.execPath,
				["--require", "./src/telemetry/otel.js", "-e", FILHO, String(api.address().port)],
				{
					cwd: raiz,
					env: {
						...process.env,
						OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${coletor.address().port}`,
						OTEL_EXPORTER_OTLP_COMPRESSION: "none",
						OTEL_METRIC_EXPORT_INTERVAL: "600000",
						OTEL_SDK_DISABLED: "false",
						TESTE_NICK: NICK,
						TESTE_TOKEN: TOKEN
					}
				}
			);
			let log = "";
			filho.stdout.on("data", (d) => (log += d));
			filho.stderr.on("data", (d) => (log += d));
			const limite = setTimeout(() => filho.kill("SIGKILL"), 30000);
			filho.on("exit", (code) => {
				clearTimeout(limite);
				if (code === 0) resolve(log);
				else reject(new Error(`processo filho saiu com ${code}: ${log}`));
			});
		});
		const tudo = Buffer.concat(recebidos);
		assert.ok(tudo.length > 0, `nenhum span exportado. Saída do filho: ${saida}`);
		assert.ok(!tudo.includes(NICK), "o nick saiu nos spans exportados");
		assert.ok(!tudo.includes(TOKEN), "o token do /manage saiu nos spans exportados");
		assert.ok(tudo.includes("displayName/{user}"), "a chamada ao Fortnite foi exportada");
		assert.ok(tudo.includes("by-riot-id/{user}/{tag}"), "a chamada à Riot foi exportada");
		assert.ok(tudo.includes("/manage/{token}"), "a rota /manage foi exportada");
		console.log("✓ spans exportados pelo SDK de verdade não levam o nick nem o token");
	} finally {
		coletor.close();
		api.close();
	}
}

async function main() {
	unidade();
	await exportado();
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
