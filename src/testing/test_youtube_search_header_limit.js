// src/testing/test_youtube_search_header_limit.js
// Garante que o limite de header HTTP do runtime suporta respostas >16KB do YouTube (HPE_HEADER_OVERFLOW)
// e valida o fluxo de busca do YouTube com mock sem acesso à rede externa.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

const rootDir = path.resolve(__dirname, "../..");

function testRuntimeConfig() {
	const dockerfile = fs.readFileSync(path.join(rootDir, "Dockerfile"), "utf8");
	assert.ok(
		/ENV\s+NODE_OPTIONS="[^"]*--max-http-header-size=65536/.test(dockerfile),
		"Dockerfile deve definir --max-http-header-size=65536 em ENV NODE_OPTIONS"
	);
	assert.ok(
		dockerfile.includes('"--max-http-header-size=65536"'),
		"Dockerfile CMD deve incluir --max-http-header-size=65536"
	);

	const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
	assert.ok(
		typeof pkg.scripts?.start === "string" &&
			pkg.scripts.start.includes("--max-http-header-size=65536"),
		"package.json scripts.start deve incluir --max-http-header-size=65536"
	);
}

function requestWithHeaderLimit(port, maxHeaderSize) {
	return new Promise((resolve, reject) => {
		const req = http.get({ host: "127.0.0.1", port, path: "/results", maxHeaderSize }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => resolve({ statusCode: res.statusCode, body }));
		});
		req.on("error", reject);
	});
}

async function testLargeYoutubeHeaderBehavior() {
	const bigHeaderValue = "x".repeat(18 * 1024);
	const server = http.createServer((_req, res) => {
		res.setHeader("connection-allowlist-report-only", bigHeaderValue);
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end("ok");
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();

	try {
		await assert.rejects(
			() => requestWithHeaderLimit(port, 16384),
			(err) => err && err.code === "HPE_HEADER_OVERFLOW",
			"Limite padrão de 16KB deve disparar HPE_HEADER_OVERFLOW com headers de 18KB"
		);

		const res = await requestWithHeaderLimit(port, 65536);
		assert.strictEqual(res.statusCode, 200);
		assert.strictEqual(res.body, "ok");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

async function testYoutubeSearchWrapper() {
	const Database = require("../utils/Database");
	Database.getInstance().testMode = true;

	const ytSearch = require("youtube-search-api");
	const originalGetList = ytSearch.GetListByKeyword;

	try {
		ytSearch.GetListByKeyword = async () => ({
			items: [{ id: "dQw4w9WgXcQ", type: "video", title: "Video Teste" }]
		});
		const { searchYoutubeVideo } = require("../functions/YoutubeDownloader");

		const foundId = await searchYoutubeVideo("termo teste");
		assert.strictEqual(foundId, "dQw4w9WgXcQ");

		ytSearch.GetListByKeyword = async () => ({ items: [] });
		const emptyId = await searchYoutubeVideo("termo sem resultado");
		assert.strictEqual(emptyId, null);
	} finally {
		ytSearch.GetListByKeyword = originalGetList;
	}
}

async function main() {
	testRuntimeConfig();
	await testLargeYoutubeHeaderBehavior();
	await testYoutubeSearchWrapper();
	console.log("Todos os testes de limite de header HTTP na busca do YouTube passaram!");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
