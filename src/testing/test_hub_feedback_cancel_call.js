// src/testing/test_hub_feedback_cancel_call.js
// Regressão do feedback #91 (issue #256): cancelar sugestão pelo Hub dava erro
// (toast genérico). Causa: o botão chamava call("POST", url) sem body; o helper
// call() só envia Content-Type: application/json quando há body, e a rota
// POST /api/hub/feedback/:id/cancel passa por requireSameOriginJson, que
// responde 415 sem o header. Os testes de rota mascaram isso porque o helper
// de teste sempre envia header + {}.
// Este teste extrai o helper call() real de public/hub/hub.js e prova o
// contrato do header/body, e trava o call-site do cancelamento com {}.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const hubJs = fs.readFileSync(path.join(__dirname, "../../public/hub/hub.js"), "utf8");
const indexHtml = fs.readFileSync(path.join(__dirname, "../../public/hub/index.html"), "utf8");

function extractCall() {
	const start = hubJs.indexOf("async function call(");
	const end = hubJs.indexOf("\nconst me =", start);
	assert.ok(start > 0 && end > start, "helper call() encontrado em hub.js");
	return hubJs.slice(start, end);
}

async function runCallWithFetch(captured) {
	const sandbox = {
		console,
		fetch: async (url, opts) => {
			captured.push({ url, opts });
			return { ok: true, json: async () => ({ ok: true }) };
		}
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(extractCall(), sandbox);
	return sandbox.call;
}

async function main() {
	// 1) Com {} o helper envia o header JSON e o corpo — é o que a rota exige.
	const captured = [];
	const call = await runCallWithFetch(captured);
	await call("POST", "/api/hub/feedback/42/cancel", {});
	assert.strictEqual(captured.length, 1);
	assert.strictEqual(captured[0].opts.headers["Content-Type"], "application/json");
	assert.strictEqual(captured[0].opts.body, "{}");

	// 2) Sem body (o bug) o header não vai — a rota responderia 415.
	const capturedSemBody = [];
	const callSemBody = await runCallWithFetch(capturedSemBody);
	await callSemBody("POST", "/api/hub/feedback/42/cancel");
	assert.ok(
		!("Content-Type" in capturedSemBody[0].opts.headers),
		"sem body, sem header JSON (causa do 415)"
	);
	assert.strictEqual(capturedSemBody[0].opts.body, undefined);

	// 3) O call-site do cancelamento passa {} (o fix).
	assert.match(
		hubJs,
		/call\("POST", `\/api\/hub\/feedback\/\$\{f\.id\}\/cancel`, \{\}\)/,
		"cancelamento do feedback envia {}"
	);

	// 4) Cachebuster do hub.js bumparia junto com a mudança (aceita versões mais novas).
	assert.match(indexHtml, /\/hub\/hub\.js\?v=\d{8}-[a-z0-9-]+/, "cachebuster versionado presente");
	assert.doesNotMatch(
		indexHtml,
		/hub\.js\?v=20261215-cancel-feedback"/,
		"cachebuster antigo removido"
	);

	console.log("✅ Todos os testes do call() de cancelamento do Hub passaram com sucesso!");
	process.exit(0);
}

main().catch((err) => {
	console.error("❌ Erro nos testes do call() de cancelamento do Hub:", err);
	process.exit(1);
});
