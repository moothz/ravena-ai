"use strict";

const assert = require("assert");
const { isolateServiceEndpoints, SERVICE_ENDPOINTS, DEAD_ADDRESS } = require("./guard");

function main() {
	const vazio = {};
	isolateServiceEndpoints(vazio);
	assert.strictEqual(vazio.WAIFULETES_API_URL, `http://${DEAD_ADDRESS}`);
	assert.strictEqual(vazio.JARDIM_API_URL, `http://${DEAD_ADDRESS}`);
	assert.strictEqual(vazio.WHATS_GO_API_URL, `http://${DEAD_ADDRESS}`);
	assert.strictEqual(vazio.S3_ENDPOINT, DEAD_ADDRESS);

	const definido = {
		WAIFULETES_API_URL: "http://waifuletes.exemplo:3030",
		MINIO_ENDPOINT: "minio.exemplo:9000"
	};
	isolateServiceEndpoints(definido);
	assert.strictEqual(definido.WAIFULETES_API_URL, "http://waifuletes.exemplo:3030");
	assert.strictEqual(definido.MINIO_ENDPOINT, "minio.exemplo:9000");
	assert.strictEqual(definido.S3_ENDPOINT, undefined);
	assert.strictEqual(definido.JARDIM_API_URL, `http://${DEAD_ADDRESS}`);

	assert.ok(SERVICE_ENDPOINTS.length >= 4);
	for (const name of ["WAIFULETES_API_URL", "JARDIM_API_URL", "WHATS_GO_API_URL", "S3_ENDPOINT"]) {
		assert.ok(process.env[name], `${name} deveria estar definido pelo guard-unit`);
		assert.ok(
			process.env[name].includes(DEAD_ADDRESS),
			`${name} deveria apontar para ${DEAD_ADDRESS}`
		);
	}
	console.log("test_guard_unit_endpoints: ok");
}

main();
process.exit(0);
