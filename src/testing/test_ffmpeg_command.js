process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";
process.env.YT_USE_COOKIES = "false";
require("./guard").unit();

const assert = require("assert");
const FileConversions = require("../functions/FileConversions");
const YoutubeDownloader = require("../functions/YoutubeDownloader");
const { parseFfmpegArgs } = FileConversions.__testables;
const { downloadWithRetry } = YoutubeDownloader.__testables;

let passed = 0;
function check(name, fn) {
	fn();
	passed++;
	console.log(`✓ ${name}`);
}
async function checkAsync(name, fn) {
	await fn();
	passed++;
	console.log(`✓ ${name}`);
}

(async () => {
	check("ffmpeg: flags normais + saída mp4", () =>
		assert.deepStrictEqual(parseFfmpegArgs(["-ss", "1:00", "-t", "10", "-an", "clip.mp4"]), {
			ok: true,
			ffmpegArgs: ["-ss", "1:00", "-t", "10", "-an"],
			outputName: "clip.mp4",
			ext: "mp4",
			mimetype: "video/mp4",
			kind: "video"
		})
	);
	check("ffmpeg: saída mp3 inferida como áudio", () => {
		const r = parseFfmpegArgs(["-ss", "0:30", "-t", "10", "audio.mp3"]);
		assert.strictEqual(r.ok, true);
		assert.strictEqual(r.mimetype, "audio/mpeg");
		assert.strictEqual(r.kind, "audio");
	});
	check("ffmpeg: -vf com valor", () => {
		const r = parseFfmpegArgs(["-vf", "scale=320:-1", "clip.mp4"]);
		assert.deepStrictEqual(r.ffmpegArgs, ["-vf", "scale=320:-1"]);
	});
	check("ffmpeg: -vf/-af com filtros de leitura de arquivo/rede rejeitados", () => {
		assert.strictEqual(parseFfmpegArgs(["-vf", "movie=/etc/passwd", "clip.mp4"]).ok, false);
		assert.strictEqual(parseFfmpegArgs(["-vf", "subtitles=/app/.env", "clip.mp4"]).ok, false);
		assert.strictEqual(
			parseFfmpegArgs(["-vf", "drawtext=textfile=/app/.env", "clip.mp4"]).ok,
			false
		);
		assert.strictEqual(parseFfmpegArgs(["-af", "amovie=/app/bots.json", "audio.mp3"]).ok, false);
		assert.strictEqual(parseFfmpegArgs(["-vf", "movie=http://127.0.0.1/x", "clip.mp4"]).ok, false);
	});
	check("ffmpeg: -vn força áudio mesmo em .mp4", () => {
		const r = parseFfmpegArgs(["-vn", "som.mp4"]);
		assert.strictEqual(r.kind, "audio");
	});
	check("ffmpeg: -i rejeitado", () =>
		assert.strictEqual(parseFfmpegArgs(["-i", "/etc/passwd", "x.mp4"]).ok, false)
	);
	check("ffmpeg: -o rejeitado", () =>
		assert.strictEqual(parseFfmpegArgs(["-ss", "1", "-o", "x.mp4", "y.mp4"]).ok, false)
	);
	check("ffmpeg: flag desconhecida rejeitada", () =>
		assert.strictEqual(parseFfmpegArgs(["--dangerous", "x.mp4"]).ok, false)
	);
	check("ffmpeg: flag sem valor rejeitada", () =>
		assert.strictEqual(parseFfmpegArgs(["-ss", "x.mp4"]).ok, false)
	);
	check("ffmpeg: saída sem extensão conhecida rejeitada", () => {
		assert.strictEqual(parseFfmpegArgs(["-ss", "1", "out.xyz"]).ok, false);
		assert.strictEqual(parseFfmpegArgs(["-ss", "1", "sem-extensao"]).ok, false);
	});
	check("ffmpeg: sem flags rejeitado", () =>
		assert.strictEqual(parseFfmpegArgs(["clip.mp4"]).ok, false)
	);
	check("ffmpeg: caminho na saída é reduzido ao basename", () => {
		const r = parseFfmpegArgs(["-ss", "1", "../clip.mp4"]);
		assert.strictEqual(r.outputName, "clip.mp4");
	});

	// downloadWithRetry: recorte bypassa cache e usa download direto
	await checkAsync("yt recortado: usa download direto, sem cache", async () => {
		const calls = [];
		const fake = {
			downloadVideoWithCache: async () => {
				calls.push("cache");
				return { fromCache: true, lastDownloadLocation: "/cached.mp4" };
			},
			downloadVideo: async (url, options) => {
				calls.push({ method: "direct", options });
				return "/tmp/section.mp4";
			},
			downloadAudio: async () => {
				calls.push("audio");
				return "/tmp/section.mp3";
			}
		};
		const out = await downloadWithRetry(
			"https://www.youtube.com/watch?v=abc",
			{ o: "/tmp/out.mp4", downloadSections: "*1:00-2:00" },
			"video",
			fake,
			[0, 0]
		);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].method, "direct");
		assert.strictEqual(calls[0].options.downloadSections, "*1:00-2:00");
		assert.strictEqual(out.fromCache, false);
		assert.strictEqual(out.lastDownloadLocation, "/tmp/section.mp4");
	});

	await checkAsync("yt recortado: falha de seção cai no fallback completo", async () => {
		let directAttempts = 0;
		const fake = {
			downloadVideoWithCache: async () => ({
				fromCache: false,
				lastDownloadLocation: "/tmp/full.mp4"
			}),
			downloadVideo: async (url, options) => {
				if (options.downloadSections) {
					directAttempts++;
					throw new Error("seção inválida");
				}
				return "/tmp/full.mp4";
			}
		};
		const out = await downloadWithRetry(
			"https://www.youtube.com/watch?v=abc",
			{ o: "/tmp/out.mp4", downloadSections: "*1:00-2:00" },
			"video",
			fake,
			[0, 0]
		);
		assert.strictEqual(directAttempts, 1);
		assert.strictEqual(out.fallbackFull, true);
		assert.strictEqual(out.lastDownloadLocation, "/tmp/full.mp4");
	});

	console.log(`\n${passed} testes OK`);
	process.exit(0);
})().catch((err) => {
	console.error(err);
	process.exit(1);
});
