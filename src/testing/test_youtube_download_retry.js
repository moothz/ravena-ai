// src/testing/test_youtube_download_retry.js
// Cobre a correção da #241 e o follow-up do Node 20 / SABR:
// - Clients fixos (ios/android/mweb/tv) mortos pelo SABR-only (yt-dlp#12482)
//   e DRM (#12563): só o client default é tentado, com backoff em erro
//   recuperável — repetir em 3s não resolve 429/bot-wall.
// - Cada download usa índice local (delays/tentativas), sem estado global.
// - Diagnósticos vindos apenas em error.stderr (com error.message genérico do execa)
//   são classificados corretamente.
// - Age gate ("Sign in to confirm your age") falha na hora, sem queimar tentativas.
// - Cookies (YT_USE_COOKIES + arquivo presente) vão em info E download:
//   sem cookie o IP toma bot-wall/429; com cookie fresco baixa 3/3.
// - Node >= 22 é exigido pelo yt-dlp nightly (MIN_SUPPORTED_VERSION) e o
//   solver EJS vai via remoteComponent em info e download.

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
// Determinístico: sem cookies nos fakes, independentemente do .env do container.
process.env.YT_USE_COOKIES = "false";

require("./guard").unit();

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const YoutubeDownloader = require("../functions/YoutubeDownloader");
const {
	downloadWithRetry,
	isRetryableDownloadError,
	isAgeGateError,
	cookiesOption,
	YT_CLIENTS,
	YT_MAX_ATTEMPTS,
	YT_RETRY_DELAYS_MS,
	YT_REMOTE_COMPONENT
} = YoutubeDownloader.__testables;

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
	assert.ok(
		isRetryableDownloadError(new Error("n challenge solving failed: Some formats may be missing"))
	);
	assert.ok(isRetryableDownloadError(new Error("No supported JavaScript runtime could be found")));
	assert.deepStrictEqual(YT_CLIENTS, ["default"]);
	assert.strictEqual(YT_MAX_ATTEMPTS, 3);
	assert.deepStrictEqual(YT_RETRY_DELAYS_MS, [5000, 15000]);
	assert.strictEqual(YT_REMOTE_COMPONENT, "ejs:github");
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

async function testRetryDefaultWithBackoff() {
	const dl = fakeDownloader((n) => {
		if (n < 3) throw new Error("ERROR: Requested format is not available");
		return { outputPath: "/tmp/ok.mp3" };
	});
	const out = await downloadWithRetry(
		"https://www.youtube.com/watch?v=x",
		{ f: "ba" },
		"audio",
		dl,
		[0, 0]
	);
	assert.strictEqual(out.outputPath, "/tmp/ok.mp3");
	assert.strictEqual(dl.calls.length, 3);
	assert.deepStrictEqual(
		dl.calls.map((c) => c.options.extractorArgs),
		[undefined, undefined, undefined],
		"só client default, sem player_client fixo"
	);
	assert.deepStrictEqual(
		dl.calls.map((c) => c.options.remoteComponent),
		["ejs:github", "ejs:github", "ejs:github"]
	);
	console.log("✔ retry no default com backoff (sem clients fixos SABR)");
}

async function testConcurrentDownloadsDoNotInterfere() {
	const dlA = fakeDownloader(async (n) => {
		await new Promise((r) => setTimeout(r, 10));
		if (n < 3) throw new Error("ERROR: Requested format is not available");
		return { outputPath: "/tmp/a.mp3" };
	});
	const dlB = fakeDownloader(async (n) => {
		await new Promise((r) => setTimeout(r, 5));
		if (n < 2) throw new Error("HTTP Error 403: Forbidden");
		return { outputPath: "/tmp/b.mp3" };
	});

	const [outA, outB] = await Promise.all([
		downloadWithRetry("https://www.youtube.com/watch?v=a", { f: "ba" }, "audio", dlA, [0, 0]),
		downloadWithRetry("https://www.youtube.com/watch?v=b", { f: "ba" }, "audio", dlB, [0, 0])
	]);

	assert.strictEqual(outA.outputPath, "/tmp/a.mp3");
	assert.strictEqual(outB.outputPath, "/tmp/b.mp3");
	assert.strictEqual(dlA.calls.length, 3);
	assert.strictEqual(dlB.calls.length, 2);
	assert.ok(dlA.calls.every((c) => c.options.extractorArgs === undefined));
	assert.ok(dlB.calls.every((c) => c.options.extractorArgs === undefined));
	console.log("✔ downloads concorrentes tentam de forma independente");
}

async function testAgeGateFailsFast() {
	const dl = fakeDownloader(() => {
		throw new Error("ERROR: Sign in to confirm your age.");
	});
	await assert.rejects(
		() => downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "ba" }, "audio", dl),
		/Sign in to confirm your age/
	);
	assert.strictEqual(dl.calls.length, 1, "age gate não deve queimar as tentativas");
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
		() => downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "ba" }, "audio", dl, [0, 0]),
		/Requested format is not available/
	);
	assert.strictEqual(dl.calls.length, 3);
	console.log("✔ exaustão das tentativas lança o último erro");
}

async function testVideoPathUsesVideoDownloader() {
	const dl = fakeDownloader(() => ({ outputPath: "/tmp/ok.mp4" }));
	await downloadWithRetry("https://www.youtube.com/watch?v=x", { f: "b" }, "video", dl);
	assert.strictEqual(dl.calls.length, 1);
	assert.strictEqual(dl.calls[0].method, "video");
	console.log("✔ type=video chama downloadVideoWithCache");
}

function testCookiesOption() {
	const prev = process.env.YT_USE_COOKIES;
	try {
		process.env.YT_USE_COOKIES = "false";
		assert.deepStrictEqual(cookiesOption(), {}, "flag desligada -> sem cookies");
		process.env.YT_USE_COOKIES = "true";
		const opt = cookiesOption();
		// Em CI não há arquivo de cookies; no container de prod há. Só exige
		// que, quando vier, seja o caminho do arquivo — nunca vazio por engano.
		if (Object.keys(opt).length > 0) {
			assert.ok(opt.cookies.endsWith("www.youtube.com_cookies.txt"));
		}
	} finally {
		process.env.YT_USE_COOKIES = prev;
	}
	const src = fs.readFileSync(path.join(__dirname, "../functions/YoutubeDownloader.js"), "utf8");
	assert.strictEqual(
		(src.match(/\.\.\.cookiesOption\(\)/g) || []).length,
		3,
		"cookiesOption deve ir nas 2 buscas de info e no downloadWithRetry"
	);
	console.log("✔ cookiesOption: info + download, gated por flag e arquivo");
	const remoteOccurrences = src.match(/remoteComponent:/g) || [];
	assert.strictEqual(
		remoteOccurrences.length,
		3,
		`remoteComponent (EJS) deve ir nas 2 buscas de info e no downloadWithRetry`
	);
	console.log("✔ remoteComponent ejs:github em info e download");
}

async function runTests() {
	console.log("=== Testes do retry/rotação de download do YouTube (#241) ===\n");
	testRetryableClassification();
	await testRetryDefaultWithBackoff();
	await testConcurrentDownloadsDoNotInterfere();
	await testAgeGateFailsFast();
	await testFatalErrorFailsFast();
	await testExhaustionThrows();
	await testVideoPathUsesVideoDownloader();
	testCookiesOption();
	console.log("\n=== TODOS OS TESTES PASSARAM ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
