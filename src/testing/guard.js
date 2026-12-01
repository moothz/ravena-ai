const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const REAL_CORE_DB_BYTES = 5 * 1024 * 1024;

const REAL_ENVIRONMENT_SIGNS = [
	{ file: "bots.json", minBytes: 0, reason: "bots.json existe (configuração real dos bots)" },
	{ file: ".env", minBytes: 0, reason: ".env existe (credenciais reais)" },
	{
		file: "data/sqlites/core.db",
		minBytes: REAL_CORE_DB_BYTES,
		reason: "data/sqlites/core.db tem dados reais"
	}
];

function fileSize(relativePath) {
	try {
		return fs.statSync(path.join(ROOT, relativePath)).size;
	} catch {
		return -1;
	}
}

function skip(reason, howToRun) {
	console.log(`[testes] pulado: ${reason}. ${howToRun}`);
	process.exit(0);
}

function refuseRealEnvironment() {
	if (process.env.RAVENA_TESTS_ALLOW_REAL_DATA === "1") return;
	const sign = REAL_ENVIRONMENT_SIGNS.find(({ file, minBytes }) => fileSize(file) >= minBytes);
	if (sign) {
		skip(
			`parece o ambiente de produção, ${sign.reason}`,
			"Rode num worktree limpo, ou defina RAVENA_TESTS_ALLOW_REAL_DATA=1 se for de propósito."
		);
	}
}

const DEAD_ADDRESS = "127.0.0.1:9";

const SERVICE_ENDPOINTS = [
	{ names: ["WAIFULETES_API_URL"], value: `http://${DEAD_ADDRESS}` },
	{ names: ["JARDIM_API_URL"], value: `http://${DEAD_ADDRESS}` },
	{ names: ["WHATS_GO_API_URL"], value: `http://${DEAD_ADDRESS}` },
	{ names: ["S3_ENDPOINT", "MINIO_ENDPOINT"], value: DEAD_ADDRESS }
];

function isolateServiceEndpoints(env = process.env) {
	for (const { names, value } of SERVICE_ENDPOINTS) {
		if (names.every((name) => !env[name])) env[names[0]] = value;
	}
}

function unit() {
	refuseRealEnvironment();
	isolateServiceEndpoints();
}

function integration() {
	if (process.env.RAVENA_INTEGRATION_TESTS !== "1") {
		skip(
			"teste de integração fala com serviços reais",
			"Defina RAVENA_INTEGRATION_TESTS=1 para rodar."
		);
	}
	refuseRealEnvironment();
}

module.exports = { unit, integration, isolateServiceEndpoints, SERVICE_ENDPOINTS, DEAD_ADDRESS };
