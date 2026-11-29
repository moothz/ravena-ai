/**
 * Ações que mudam uma instância (reiniciar, desconectar, recriar, reconectar, iniciar conexão)
 * só valem por POST com corpo JSON e da própria origem, na BotAPI de verdade. GET com a
 * credencial do navegador não faz nada; outro site recebe 403; formulário recebe 415.
 * GET /llm-stats também não limpa a fila nem manda relatório. Dados 100% sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.BOTAPI_USER = "admin";
process.env.BOTAPI_PASSWORD = "senha-teste";

const assert = require("assert");
const { EventEmitter } = require("events");
const Database = require("../utils/Database");
const BotAPI = require("../BotAPI");
const FakeBot = require("./FakeBot");
const StatsService = require("../services/StatsService");
const LLMDailyReportService = require("../services/LLMDailyReportService");

const PORT = 5983;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = `Basic ${Buffer.from("admin:senha-teste").toString("base64")}`;
const GESTOR = `Basic ${Buffer.from("gestor-teste:senha-gestor-1").toString("base64")}`;
const JSON_BODY = { "content-type": "application/json" };

const chamadas = [];
const espiar = (nome, resposta) => async () => {
	chamadas.push(nome);
	return resposta;
};

function botFalso() {
	const bot = new FakeBot({ id: "rav-acoes", phoneNumber: "5511999990001" });
	bot.managementUser = "gestor-teste";
	bot.managementPW = "senha-gestor-1";
	bot.restartBot = espiar("restart", "reiniciado");
	bot.logout = espiar("logout", { status: "ok" });
	bot.recreateInstance = espiar("recreate", []);
	bot.tryReconnect = espiar("reconnect", { status: "ok" });
	bot._checkInstanceStatusAndConnect = async (_retry, forceConnect) => {
		if (forceConnect) chamadas.push("qrcode-initconnect");
		return {};
	};
	return bot;
}

async function pedir(metodo, rota, headers = {}, body) {
	chamadas.length = 0;
	const res = await fetch(`${BASE}/${rota}/rav-acoes`, { method: metodo, headers, body });
	return { status: res.status, chamadas: [...chamadas] };
}

const ACOES = ["restart", "logout", "recreate", "reconnect", "qrcode-initconnect"];

async function main() {
	Database.getInstance({ disableBackup: true, testMode: true });
	const botApi = new BotAPI({ port: PORT, bots: [botFalso()], eventHandler: new EventEmitter() });
	await botApi.start();

	try {
		for (const acao of ACOES) {
			for (const metodo of ["GET", "HEAD"]) {
				const r = await pedir(metodo, acao, { authorization: ADMIN });
				assert.deepStrictEqual(r.chamadas, [], `${metodo} /${acao} mudou a instância`);
				assert.ok(r.status >= 400, `${metodo} /${acao} respondeu ${r.status}`);
			}
			const recusas = [
				["outro site (Origin)", { ...JSON_BODY, Origin: "https://outro.exemplo" }, 403],
				["outro site (Sec-Fetch-Site)", { ...JSON_BODY, "sec-fetch-site": "cross-site" }, 403],
				["subdomínio (same-site)", { ...JSON_BODY, "sec-fetch-site": "same-site" }, 403],
				["formulário", { "content-type": "application/x-www-form-urlencoded" }, 415, "reason=x"],
				["texto puro", { "content-type": "text/plain" }, 415, "{}"],
				["sem corpo", {}, 415]
			];
			for (const [desc, headers, esperado, body] of recusas) {
				const r = await pedir("POST", acao, { authorization: ADMIN, ...headers }, body ?? "{}");
				assert.strictEqual(r.status, esperado, `POST /${acao} ${desc}: veio ${r.status}`);
				assert.deepStrictEqual(r.chamadas, [], `POST /${acao} ${desc} mudou a instância`);
			}

			const script = await pedir("POST", acao, { authorization: ADMIN, ...JSON_BODY }, "{}");
			assert.strictEqual(script.status, 200, `POST /${acao} com JSON: ${script.status}`);
			assert.deepStrictEqual(script.chamadas, [acao]);

			const tela = await pedir(
				"POST",
				acao,
				{ authorization: GESTOR, ...JSON_BODY, Origin: BASE, "sec-fetch-site": "same-origin" },
				"{}"
			);
			assert.strictEqual(tela.status, 200, `POST /${acao} da própria tela: ${tela.status}`);
			assert.deepStrictEqual(tela.chamadas, [acao]);
		}
		console.log("✓ ações de instância só por POST JSON da própria origem; GET/HEAD não mudam nada");

		const limpezas = [];
		StatsService.prototype.clearQueue = (motivo) => limpezas.push(motivo);
		StatsService.prototype.getStatsByRange = async () => ({});
		const relatorios = [];
		LLMDailyReportService.getInstance = () => ({
			sendReportNow: async () => {
				relatorios.push(1);
				return { success: true };
			}
		});
		for (const query of ["clear", "clearQueue", "sendReport"]) {
			const res = await fetch(`${BASE}/llm-stats?${query}`, { headers: { authorization: ADMIN } });
			assert.strictEqual(res.status, 200);
		}
		assert.deepStrictEqual(limpezas, [], "GET /llm-stats limpou a fila");
		assert.deepStrictEqual(relatorios, [], "GET /llm-stats mandou relatório");
		console.log("✓ GET /llm-stats só lê (limpar e relatório ficam nas rotas POST)");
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
