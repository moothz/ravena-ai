// src/testing/test_youtube_download_retry.js
// Cobre a correção da #241: rotação de client do yt-dlp no download de mídia.
// - Clients fixos quebrados pelo SABR-only (yt-dlp#12482) devem ser tratados
//   como erro recuperável e rotacionar, não derrubar o download na tentativa 1.
// - Cada download percorre YT_CLIENTS a partir de "default" com índice local,
//   sem race condition entre downloads concorrentes.
// - Diagnósticos vindos apenas em error.stderr (com error.message genérico do execa)
//   são classificados corretamente.
// - Age gate ("Sign in to confirm your age") falha na hora, sem queimar tentativas.
// - Cookies não participam mais do download da mídia (só da busca de info).

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

require("./guard").unit();

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const YoutubeDownloader = require("../functions/YoutubeDownloader");
const { downloadWithRetry, isRetryableDownloadError, isAgeGateError } =
	YoutubeDownloader.__testables;

function fakeDownloader(script) {
	const calls = [];
	return {
		calls,
		async downloadMusicWithCache(url, options) {
			calls.push({ method: "audio", url, options });
			return script(calls.length, options);
		},
		async downloadVideoWithCache(url, options) {
			calls.push({ method: "video", url, options });
			return script(calls.length, options);
		}
	};
}

function testRetryableClassification() {
	assert.ok(isRetryableDownloadError(new Error("ERROR: Requested format is not available")));
	assert.ok(isRetryableDownloadError(new Error("WARNING: Only images are available for download")));
	assert.ok(
		isRetryableDownloadError(new Error("SABR-only streaming experiment for the current session"))
	);
	assert.ok(isRetryableDownloadError(new Error("HTTP Error 403: Forbidden")));
	assert.ok(isRetryableDownloadError(new Error("429 Too Many Requests")));
	assert.ok(isRetryableDownloadError(new Error("Sign in to confirm you're not a bot")));
	assert.ok(!isRetryableDownloadError(new Error("ffmpeg not found")));
	assert.ok(!isAgeGateError(new Error("Sign in to confirm you're not a bot")));
	assert.ok(
		isAgeGateError(new Error("Sign in to confirm your age. This video may be inappropriate"))
	);
	assert.ok(isAgeGateError(new Error("This video is age-restricted")));

	// Erro estilo execa/youtube-dl-exec: message genérica + diagnóstico no stderr
	const stderrRetryable = Object.assign(new Error("Command failed with exit code 1"), {
		stderr: "ERROR: Requested format is not available"
	});
	assert.ok(isRetryableDownloadError(stderrRetryable));

	const stderrAgeGate = Object.assign(new Error("Command failed with exit code 1"), {
		stderr: "ERROR: [youtube] Sign in to confirm your age."
	});
	assert.ok(isAgeGateError(stderrAgeGate));

	console.log("✔ classificação de erros (retryable vs age gate vs fatal, incluindo stderr)");
}

async function testRotationOnRetryableErrors() {
	const dl = fakeDownloader((n) => {
		if (n < 4) throw new Error("ERROR: Requested format is not available");
		return { outputPath: "/tmp/ok.mp3" };
	});
	const out = await downloadWithRetry(
		"https://www.youtube.com/watch?v=x",
		{ f: "ba" },
		"audio",
		dl
	);
	assert.strictEqual(out.outputPath, "/tmp/ok.mp3");
	assert.strictEqual(dl.calls.length, 4);
	const clients = dl.calls.map((c) => c.options.extractorArgs);
	assert.deepStrictEqual(clients, [
		undefined,
		"youtube:player_client=ios",
		"youtube:player_client=android",
		"youtube:player_client=mweb"
	]);
	console.log("✔ rotação default→ios→android→mweb em erro de formato");
}

async function testConcurrentDownloadsDoNotInterfere() {
	const dlA = fakeDownloader(async (n) => {
		await new Promise((r) => setTimeout(r, 10));
		if (n < 4) throw new Error("ERROR: Requested format is not available");
		return { outputPath: "/tmp/a.mp3" };
	});
	const dlB = fakeDownloader(async (n) => {
		await new Promise((r) => setTimeout(r, 5));
		if (n < 3) throw new Error("HTTP Error 403: Forbidden");
		return { outputPath: "/tmp/b.mp3" };
	});

	const [outA, outB] = await Promise.all([
		downloadWithRetry("https://www.youtube.com/watch?v=a", { f: "ba" }, "audio", dlA),
		downloadWithRetry("https://www.youtube.com/watch?v=b", { f: "ba" }, "audio", dlB)
	]);

	assert.strictEqual(outA.outputPath, "/tmp/a.mp3");
	assert.strictEqual(outB.outputPath, "/tmp/b.mp3");
	assert.deepStrictEqual(
		dlA.calls.map((c) => c.options.extractorArgs),
		[
			undefined,
			"youtube:player_client=ios",
			"youtube:player_client=android",
			"youtube:player_client=mweb"
		]
	);
	assert.deepStrictEqual(
		dlB.calls.map((c) => c.options.extractorArgs),
		[undefined, "youtube:player_client=ios", "youtube:player_client=android"]
	);
	console.log("✔ downloads concorrentes rotacionam de forma independente");
}

async function testAgeGateFailsFast() {
	const dl = fakeDownloader(() => {
		throw new Error("ERROR: Sign in to confirm your age.");
	});
	await assert.rejects(
		() => downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "ba" }, "audio", dl),
		/Sign in to confirm your age/
	);
	assert.strictEqual(dl.calls.length, 1, "age gate não deve queimar as 4 tentativas");
	console.log("✔ age gate falha na tentativa 1");
}

async function testFatalErrorFailsFast() {
	const dl = fakeDownloader(() => {
		throw new Error("ffmpeg not found");
	});
	await assert.rejects(
		() => downloadWithRetry("https://www.youtube.com/watch?v=x", {}, "audio", dl),
		/ffmpeg/
	);
	assert.strictEqual(dl.calls.length, 1);
	console.log("✔ erro não recuperável falha na tentativa 1");
}

async function testExhaustionThrows() {
	const dl = fakeDownloader(() => {
		throw new Error("ERROR: Requested format is not available");
	});
	await assert.rejects(
		() => downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "ba" }, "audio", dl),
		/Requested format is not available/
	);
	assert.strictEqual(dl.calls.length, 4);
	console.log("✔ exaustão das tentativas lança o último erro");
}

async function testVideoPathUsesVideoDownloader() {
	const dl = fakeDownloader(() => ({ outputPath: "/tmp/ok.mp4" }));
	await downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "b" }, "video", dl);
	assert.strictEqual(dl.calls.length, 1);
	assert.strictEqual(dl.calls[0].method, "video");
	console.log("✔ type=video chama downloadVideoWithCache");
}

function testCookiesOnlyOnInfoFetch() {
	const src = fs.readFileSync(path.join(__dirname, "../functions/YoutubeDownloader.js"), "utf8");
	const occurrences = src.match(/YT_USE_COOKIES/g) || [];
	assert.strictEqual(
		occurrences.length,
		2,
		`YT_USE_COOKIES deve aparecer só nas 2 buscas de info (áudio e vídeo), não no download`
	);
	console.log("✔ cookies fora do caminho de download (só busca de info)");
}

async function runTests() {
	console.log("=== Testes do retry/rotação de download do YouTube (#241) ===\n");
	testRetryableClassification();
	await testRotationOnRetryableErrors();
	await testConcurrentDownloadsDoNotInterfere();
	await testAgeGateFailsFast();
	await testFatalErrorFailsFast();
	await testExhaustionThrows();
	await testVideoPathUsesVideoDownloader();
	testCookiesOnlyOnInfoFetch();
	console.log("\n=== TODOS OS TESTES PASSARAM ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
