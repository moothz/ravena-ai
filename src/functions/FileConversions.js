const ReturnMessage = require("../models/ReturnMessage");

const { toOpus, toMp3 } = require("../utils/Conversions");
const { parseTimeRangeArgs } = require("../utils/mediaTimeRange");
const storageService = require("../services/StorageService");
const telemetry = require("../telemetry");
const { spawn } = require("child_process");
const Command = require("../models/Command");
const Logger = require("../utils/Logger");
const ffmpeg = require("fluent-ffmpeg");
const fs = require("fs").promises;
const crypto = require("crypto");
const axios = require("axios");
const path = require("path");

const logger = new Logger("file-conversions");
const tempDir = path.join(__dirname, "../../temp");

/**
 * Gera um nome de arquivo temporário único
 * @param {string} extension - Extensão do arquivo
 * @returns {string} - Caminho completo para o arquivo temporário
 */
function generateTempFilePath(extension) {
	const timestamp = Date.now();
	const random = Math.floor(Math.random() * 10000);
	return path.join(tempDir, `temp-${timestamp}-${random}.${extension}`);
}

/**
 * Garante que o diretório temporário exista
 */
async function ensureTempDir() {
	try {
		await fs.access(tempDir);
	} catch (error) {
		await fs.mkdir(tempDir, { recursive: true });
	}
}

/**
 * Salva mídia em um arquivo temporário
 * @param {Object} media - Objeto de mídia da mensagem
 * @param {string} extension - Extensão do arquivo
 * @returns {Promise<string>} - Caminho para o arquivo temporário
 */
async function saveMediaToTemp(media, extension) {
	await ensureTempDir();

	const tempFilePath = generateTempFilePath(extension);
	const mediaBuffer = Buffer.from(media.data, "base64");

	await fs.writeFile(tempFilePath, mediaBuffer);
	logger.info(`[saveMediaToTemp] -> ${tempFilePath}`);
	return tempFilePath;
}

/**
 * Ajusta o volume de uma mídia
 * @param {string} inputPath - Caminho do arquivo de entrada
 * @param {number} volumeLevel - Nível de volume (0-1000)
 * @param {string} extension - Extensão do arquivo de saída
 * @returns {Promise<string>} - Caminho do arquivo de saída
 */
async function adjustVolume(inputPath, volumeLevel, extension) {
	const outputPath = generateTempFilePath(extension);

	// Converte o nível de volume (0-1000) para um multiplicador de ffmpeg (0-10)
	const volumeMultiplier = volumeLevel / 100;

	return new Promise((resolve, reject) => {
		ffmpeg(inputPath)
			.output(outputPath)
			.audioFilters(`volume=${volumeMultiplier}`)
			.on("end", () => resolve(outputPath))
			.on("error", (err) => reject(err))
			.run();
	});
}

/**
 * Remove o áudio de um vídeo, copiando a trilha de vídeo sem recodificar
 * @param {string} inputPath - Caminho do vídeo de entrada
 * @returns {Promise<string>} - Caminho do vídeo mudo (mp4)
 */
function muteVideoFile(inputPath) {
	const outputPath = generateTempFilePath("mp4");

	return new Promise((resolve, reject) => {
		ffmpeg(inputPath)
			.output(outputPath)
			.noAudio()
			.videoCodec("copy")
			.outputOptions(["-movflags", "+faststart"])
			.on("end", () => resolve(outputPath))
			.on("error", (err) => reject(err))
			.run();
	});
}

/**
 * Cria um objeto MessageMedia a partir de um arquivo
 * @param {string} filePath - Caminho do arquivo
 * @param {string} mimetype - Tipo MIME
 * @returns {Promise<MessageMedia>} - Objeto MessageMedia
 */
async function createMediaFromFile(filePath, mimetype) {
	const fileData = await fs.readFile(filePath);
	const base64Data = fileData.toString("base64");

	logger.info(`[createMediaFromFile] ${mimetype} -> ${filePath}`);

	return { mimetype, data: base64Data, filename: path.basename(filePath), isMessageMedia: true };
}

/**
 * Limpa arquivos temporários
 * @param {Array<string>} filePaths - Caminhos de arquivos a serem excluídos
 */
async function cleanupTempFiles(filePaths) {
	for (const filePath of filePaths) {
		try {
			await fs.unlink(filePath);
		} catch (error) {
			logger.error(`Erro ao excluir arquivo temporário ${filePath}:`, error);
		}
	}
}

/**
 * Extrai mídia diretamente da mensagem (legenda) ou da mensagem citada.
 * @param {Object} message - Objeto da mensagem recebida
 * @returns {Promise<{media: Object|null, status: "ok"|"no_media"|"download_failed"}>}
 */
async function getMediaFromMessageOrQuote(message) {
	if (message.type !== "text" && message.hasMedia && typeof message.downloadMedia === "function") {
		const directMedia = await message.downloadMedia();
		if (directMedia?.data && directMedia?.mimetype) {
			return { media: directMedia, status: "ok" };
		}
		return { media: null, status: "download_failed" };
	}

	const quotedMsg = await message.origin?.getQuotedMessage();
	if (!quotedMsg?.hasMedia) {
		return { media: null, status: "no_media" };
	}

	const quotedMedia = await quotedMsg.downloadMedia();
	if (!quotedMedia?.data || !quotedMedia?.mimetype) {
		return { media: null, status: "download_failed" };
	}

	return { media: quotedMedia, status: "ok" };
}

/**
 * Implementação do comando getaudio
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function handleGetAudio(bot, message, args, group) {
	const chatId = message.group ?? message.author;

	const parsedRange = parseTimeRangeArgs(args || []);
	if (!parsedRange.ok) {
		return new ReturnMessage({ chatId, content: parsedRange.error });
	}

	try {
		const { media: quotedMedia, status } = await getMediaFromMessageOrQuote(message);
		if (status === "no_media") {
			return new ReturnMessage({
				chatId,
				content:
					"Responde a um vídeo ou mensagem de voz (ou manda na legenda) pra extrair o áudio em MP3! 🎵"
			});
		}
		if (status === "download_failed") {
			return new ReturnMessage({
				chatId,
				content:
					"❌ Não consegui baixar essa mídia (pode ter expirado ou ser visualização única protegida)."
			});
		}

		// Verifica tipo de mídia
		const supportedTypes = ["audio", "voice", "video"];
		const mediaType = quotedMedia.mimetype.split("/")[0];

		if (!supportedTypes.includes(mediaType)) {
			return new ReturnMessage({
				chatId,
				content: `❌ Esse tipo de arquivo não é suportado (${mediaType}). Usa o comando em áudio, voz ou vídeo!`
			});
		}

		const rangeOpts = parsedRange.range
			? { start: parsedRange.range.start, duration: parsedRange.range.duration ?? undefined }
			: {};
		const outputBase64 = await toMp3(quotedMedia.data, { b64: true, ...rangeOpts });

		const outputMedia = {
			mimetype: "audio/mp3",
			data: outputBase64,
			filename: "audio.mp3",
			isMessageMedia: true
		};

		return new ReturnMessage({
			chatId,
			content: outputMedia,
			options: {
				sendAudioAsVoice: false,
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro ao processar comando getaudio:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao converter o áudio. Tenta de novo em instantes!"
		});
	}
}

/**
 * Implementação do comando getvoice
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function handleGetVoice(bot, message, args, group) {
	const chatId = message.group ?? message.author;

	const parsedRange = parseTimeRangeArgs(args || []);
	if (!parsedRange.ok) {
		return new ReturnMessage({ chatId, content: parsedRange.error });
	}

	try {
		const { media: quotedMedia, status } = await getMediaFromMessageOrQuote(message);
		if (status === "no_media") {
			return new ReturnMessage({
				chatId,
				content:
					"Responde a um vídeo ou áudio (ou manda na legenda) pra converter em mensagem de voz! 🎙️"
			});
		}
		if (status === "download_failed") {
			return new ReturnMessage({
				chatId,
				content:
					"❌ Não consegui baixar essa mídia (pode ter expirado ou ser visualização única protegida)."
			});
		}

		// Verifica tipo de mídia
		const supportedTypes = ["audio", "voice", "video"];
		const mediaType = quotedMedia.mimetype.split("/")[0];

		if (!supportedTypes.includes(mediaType)) {
			return new ReturnMessage({
				chatId,
				content: `❌ Esse tipo de arquivo não é suportado (${mediaType}). Usa o comando em áudio, voz ou vídeo!`
			});
		}

		const rangeOpts = parsedRange.range
			? { start: parsedRange.range.start, duration: parsedRange.range.duration ?? undefined }
			: {};
		const outputBase64 = await toOpus(quotedMedia.data, { b64: true, ...rangeOpts });

		const outputMedia = {
			mimetype: "audio/ogg; codecs=opus",
			data: outputBase64,
			filename: "voice.ogg",
			isMessageMedia: true
		};

		return new ReturnMessage({
			chatId,
			content: outputMedia,
			options: {
				sendAudioAsVoice: true,
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro ao processar comando getvoice:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao gerar a mensagem de voz. Tenta de novo em instantes!"
		});
	}
}

/**
 * Implementação do comando extractvideo
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function handleExtractVideo(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	const tempFiles = [];

	try {
		const { media: quotedMedia, status } = await getMediaFromMessageOrQuote(message);
		if (status === "no_media") {
			return new ReturnMessage({
				chatId,
				content: "Responde a um vídeo (ou manda na legenda) pra tirar o som dele! 🔇"
			});
		}
		if (status === "download_failed") {
			return new ReturnMessage({
				chatId,
				content:
					"❌ Não consegui baixar essa mídia (pode ter expirado ou ser visualização única protegida)."
			});
		}

		const mediaType = quotedMedia.mimetype.split("/")[0];
		if (mediaType !== "video") {
			return new ReturnMessage({
				chatId,
				content: `❌ Esse tipo de arquivo não é suportado (${mediaType}). Usa o comando em um vídeo!`
			});
		}

		const inputExt = quotedMedia.mimetype.split("/")[1].split(";")[0] || "mp4";
		const inputPath = await saveMediaToTemp(quotedMedia, inputExt);
		tempFiles.push(inputPath);

		const outputPath = await muteVideoFile(inputPath);
		tempFiles.push(outputPath);

		const outputMedia = await createMediaFromFile(outputPath, "video/mp4");
		outputMedia.filename = "video-mudo.mp4";

		return new ReturnMessage({
			chatId,
			content: outputMedia,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro ao processar comando extractvideo:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao tirar o som do vídeo. Tenta de novo em instantes!"
		});
	} finally {
		cleanupTempFiles(tempFiles).catch((error) => {
			logger.error("Erro ao limpar arquivos temporários:", error);
		});
	}
}

/**
 * Implementação do comando volume
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function handleVolumeAdjust(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	const returnMessages = [];

	try {
		// Verifica argumentos
		if (args.length === 0) {
			return new ReturnMessage({
				chatId,
				content: "Manda o nível de volume que você quer (0 a 1000). Exemplo: *!volume 200*"
			});
		}

		// Obtém nível de volume
		const volumeLevel = parseInt(args[0]);

		if (isNaN(volumeLevel) || volumeLevel < 0 || volumeLevel > 1000) {
			return new ReturnMessage({
				chatId,
				content: "Nível de volume inválido! Escolhe um valor entre 0 e 1000."
			});
		}

		const { media: quotedMedia, status } = await getMediaFromMessageOrQuote(message);
		if (status === "no_media") {
			return new ReturnMessage({
				chatId,
				content: "A mensagem marcada não tem áudio nem vídeo (ou manda na legenda da mídia)."
			});
		}
		if (status === "download_failed") {
			return new ReturnMessage({
				chatId,
				content:
					"❌ Não consegui baixar essa mídia (pode ter expirado ou ser visualização única protegida)."
			});
		}

		// Verifica tipo de mídia
		const supportedTypes = ["audio", "voice", "video"];
		const mediaType = quotedMedia.mimetype.split("/")[0];

		if (!supportedTypes.includes(mediaType)) {
			return new ReturnMessage({
				chatId,
				content: `❌ Esse tipo de arquivo não é suportado (${mediaType}). Usa o comando em áudio, voz ou vídeo!`
			});
		}

		// Envia indicador de processamento
		returnMessages.push(
			new ReturnMessage({
				chatId,
				content: `⌛️ Ajustando volume para ${volumeLevel}%...`
			})
		);

		// Salva mídia em arquivo temporário
		const tempFiles = [];

		let inputExt = quotedMedia.mimetype.split("/")[1].split(";")[0];
		const inputPath = await saveMediaToTemp(quotedMedia, inputExt);
		tempFiles.push(inputPath);

		// Ajusta volume
		if (quotedMedia.mimetype.includes("audio")) {
			inputExt = "mp3"; // Força Mp3 pq mpeg e outros dá bug pra gerar MessageMedia
		}
		const outputPath = await adjustVolume(inputPath, volumeLevel, inputExt);
		tempFiles.push(outputPath);

		// Cria objeto de mídia
		const outputMedia = await createMediaFromFile(outputPath, quotedMedia.mimetype);

		// Limpa arquivos temporários
		cleanupTempFiles(tempFiles).catch((error) => {
			logger.error("Erro ao limpar arquivos temporários:", error);
		});

		// Adiciona a mensagem de mídia ao retorno
		returnMessages.push(
			new ReturnMessage({
				chatId,
				content: outputMedia,
				options: {
					sendAudioAsVoice: mediaType === "voice",
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			})
		);

		// Se só tiver uma mensagem, retorna só ela ao invés do array
		return returnMessages.length === 1 ? returnMessages[0] : returnMessages;
	} catch (error) {
		logger.error("Erro ao processar comando volume:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao ajustar o volume. Tenta de novo em instantes!"
		});
	}
}

const FFMPEG_VALUE_FLAGS = new Set([
	"-ss",
	"-t",
	"-to",
	"-vf",
	"-af",
	"-map",
	"-c",
	"-c:v",
	"-c:a",
	"-crf",
	"-b:v",
	"-b:a",
	"-r",
	"-s",
	"-ar",
	"-ac",
	"-preset",
	"-movflags",
	"-quality",
	"-aspect",
	"-start_number"
]);

const FFMPEG_BOOL_FLAGS = new Set(["-an", "-vn", "-y", "-shortest", "-copyts"]);

// Bloqueia filtros/expressões que podem ler arquivos locais ou acessar rede via -vf/-af.
const FFMPEG_DANGEROUS_FILTER_RE =
	/(?:\b(?:movie|amovie|subtitles|ass|sendcmd|asendcmd|zmq|azmq|lavfi|textfile|filename)\b|(?:https?|ftp|file|pipe|concat|data):|[\\/]|(?:\.\.))/i;

const FFMPEG_OUTPUT_TYPES = {
	mp4: { mimetype: "video/mp4", kind: "video" },
	webm: { mimetype: "video/webm", kind: "video" },
	mkv: { mimetype: "video/x-matroska", kind: "video" },
	mov: { mimetype: "video/quicktime", kind: "video" },
	mp3: { mimetype: "audio/mpeg", kind: "audio" },
	wav: { mimetype: "audio/wav", kind: "audio" },
	ogg: { mimetype: "audio/ogg", kind: "audio" },
	m4a: { mimetype: "audio/mp4", kind: "audio" },
	opus: { mimetype: "audio/opus", kind: "audio" },
	flac: { mimetype: "audio/flac", kind: "audio" }
};

function parseFfmpegArgs(args) {
	if (!Array.isArray(args) || args.length < 2) {
		return {
			ok: false,
			error:
				"❌ Uso: responda a uma mídia com *!ffmpeg <flags> <saida.ext>*\nEx.: *!ffmpeg -ss 1:00 -t 10 -an clip.mp4* ou *!ffmpeg -vf scale=320:-1 -ss 0:30 -t 10 audio.mp3*"
		};
	}

	const outputNameRaw = String(args[args.length - 1]).trim();
	const safeName = path.basename(outputNameRaw);
	const ext = safeName.includes(".") ? safeName.split(".").pop().toLowerCase() : "";
	const outputType = FFMPEG_OUTPUT_TYPES[ext];
	if (
		!safeName ||
		safeName.includes("..") ||
		!/^[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/.test(safeName) ||
		!outputType
	) {
		return {
			ok: false,
			error: `❌ Saída inválida: "${outputNameRaw}". Use um nome como *clip.mp4*, *audio.mp3* ou *som.wav*.`
		};
	}

	const ffmpegArgs = [];
	for (let i = 0; i < args.length - 1; i++) {
		const token = String(args[i]);
		if (FFMPEG_BOOL_FLAGS.has(token)) {
			ffmpegArgs.push(token);
			continue;
		}
		if (FFMPEG_VALUE_FLAGS.has(token)) {
			const value = args[i + 1];
			if (i + 1 >= args.length - 1 || value === undefined || String(value).startsWith("-")) {
				return { ok: false, error: `❌ A flag ${token} precisa de um valor.` };
			}
			const strValue = String(value);
			if ((token === "-vf" || token === "-af") && FFMPEG_DANGEROUS_FILTER_RE.test(strValue)) {
				return {
					ok: false,
					error: `❌ Filtro não permitido em ${token}: evite referências a arquivos ou URLs.`
				};
			}
			ffmpegArgs.push(token, strValue);
			i++;
			continue;
		}
		return {
			ok: false,
			error: `❌ Flag não permitida: "${token}". Use só controles de mídia como -ss, -t, -an, -vn, -vf, -af, -c:v, -crf.`
		};
	}

	// -an força vídeo sem áudio; -vn força só áudio (mesmo com extensão de vídeo).
	let kind = outputType.kind;
	if (ffmpegArgs.includes("-an")) kind = "video";
	if (ffmpegArgs.includes("-vn")) kind = "audio";

	return { ok: true, ffmpegArgs, outputName: safeName, ext, mimetype: outputType.mimetype, kind };
}

function runFfmpeg(inputPath, ffmpegArgs, outputPath, timeoutMs = 120000) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", "-i", inputPath, ...ffmpegArgs, outputPath], {
			stdio: ["ignore", "ignore", "pipe"]
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-2000);
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("O ffmpeg estourou o tempo limite (120s)."));
		}, timeoutMs);
		timer.unref?.();
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) return resolve(outputPath);
			reject(
				new Error(
					`ffmpeg saiu com código ${code}${stderr ? `: ${stderr.trim().split("\n").pop()}` : ""}`
				)
			);
		});
	});
}

async function handleFfmpeg(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	const parsed = parseFfmpegArgs(args || []);
	if (!parsed.ok) {
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_ffmpeg_args" });
		return new ReturnMessage({ chatId, content: parsed.error });
	}
	const tempFiles = [];

	try {
		const { media: quotedMedia, status } = await getMediaFromMessageOrQuote(message);
		if (status === "no_media") {
			return new ReturnMessage({
				chatId,
				content: "Responde a um vídeo ou áudio (ou manda na legenda) pra aplicar o ffmpeg! 🎬"
			});
		}
		if (status === "download_failed") {
			return new ReturnMessage({
				chatId,
				content:
					"❌ Não consegui baixar essa mídia (pode ter expirado ou ser visualização única protegida)."
			});
		}
		const mediaType = quotedMedia.mimetype.split("/")[0];
		if (!["audio", "voice", "video", "image"].includes(mediaType)) {
			return new ReturnMessage({
				chatId,
				content: `❌ Esse tipo de arquivo não é suportado (${mediaType}). Usa o comando em áudio, voz, vídeo ou imagem!`
			});
		}

		const inputExt = quotedMedia.mimetype.split("/")[1]?.split(";")[0] || "tmp";
		const inputPath = await saveMediaToTemp(quotedMedia, inputExt);
		tempFiles.push(inputPath);
		await ensureTempDir();
		const outputPath = path.join(
			tempDir,
			`${parsed.outputName.replace(/\.[^.]+$/, "")}-${Date.now()}.${parsed.ext}`
		);
		tempFiles.push(outputPath);
		await telemetry.withSpan(
			"ffmpeg exec",
			{
				attributes: {
					"ravena.ffmpeg.output.kind": parsed.kind,
					"ravena.ffmpeg.output.ext": parsed.ext
				}
			},
			() => runFfmpeg(inputPath, parsed.ffmpegArgs, outputPath)
		);
		telemetry.setAttrs({
			"ravena.ffmpeg.output.kind": parsed.kind,
			"ravena.ffmpeg.output.ext": parsed.ext
		});

		const outputMedia = await createMediaFromFile(outputPath, parsed.mimetype);
		outputMedia.filename = parsed.outputName;

		// Link S3 (mesmo padrão do !yt): sempre tenta subir; se falhar, ainda
		// envia a mídia com aviso, em vez de perder o resultado.
		let caption = `🎬 ffmpeg: \`${parsed.ffmpegArgs.join(" ")}\` → \`${parsed.outputName}\``;
		try {
			const s3Key = `ffmpeg/${Date.now()}-${parsed.outputName}`;
			await storageService.upload(fs.createReadStream(outputPath), s3Key, {
				bucket: storageService.bucketDownloads,
				mimetype: parsed.mimetype
			});
			const s3Url = await storageService.getPresignedUrl(s3Key, {
				bucket: storageService.bucketDownloads,
				shorten: true
			});
			if (s3Url) caption += `\n\n📥 *Baixar:* ${s3Url}`;
		} catch (s3Err) {
			logger.warn("Falha ao subir resultado do ffmpeg para S3:", s3Err.message);
			caption += "\n\n⚠️ Não consegui gerar o link S3, mas a mídia vai em anexo.";
		}

		return new ReturnMessage({
			chatId,
			content: outputMedia,
			options: {
				caption,
				quotedMessageId: message.origin?.id?._serialized,
				goReply: message.origin
			}
		});
	} catch (error) {
		logger.error("Erro ao processar comando ffmpeg:", error);
		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao rodar o ffmpeg. Confere as flags e tenta de novo em instantes!"
		});
	} finally {
		cleanupTempFiles(tempFiles).catch((error) => {
			logger.error("Erro ao limpar arquivos temporários:", error);
		});
	}
}

// Comandos usando a classe Command
const commands = [
	new Command({
		name: "extractaudio",
		cooldown: 20,
		description: "Extrai audio do arquivo especificado, em mp3",
		category: "audio",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🎵",
			error: "❌"
		},
		needsMedia: true,
		method: handleGetAudio
	}),

	new Command({
		name: "extractvoice",
		cooldown: 20,
		description: "Extrai audio do arquivo especificado, como mensagem de voz",
		category: "audio",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🎤",
			error: "❌"
		},
		needsMedia: true,
		method: handleGetVoice
	}),

	new Command({
		name: "extractvideo",
		aliases: ["mutevideo"],
		cooldown: 20,
		description: "Devolve o vídeo especificado sem o áudio",
		category: "audio",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔇",
			error: "❌"
		},
		needsMedia: true,
		method: handleExtractVideo
	}),

	new Command({
		name: "volume",
		cooldown: 20,
		description: "Ajusta o volume da mídia (0-1000)",
		category: "audio",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔊",
			error: "❌"
		},
		needsMedia: true,
		method: handleVolumeAdjust
	}),

	new Command({
		name: "ffmpeg",
		cooldown: 20,
		description: "Aplica flags de ffmpeg a uma mídia citada e devolve o resultado",
		category: "audio",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🎬",
			error: "❌"
		},
		needsMedia: true,
		method: handleFfmpeg
	})
];

// Registra os comandos sendo exportados
//logger.debug(`Exportando ${commands.length} comandos:`, commands.map(cmd => cmd.name));

const helper = {
	about: "Conversão entre diversos formatos de arquivos de mídia (áudio, vídeo, imagem)",
	implementation:
		"Utiliza ffmpeg e sharp para processar formatos de mensagens citadas, extraindo áudios ou convertendo vídeos",
	tags: "conversao,converter,audio,video,mp3,mp4,ffmpeg",
	cmds: [
		{
			cmd: "!tomp3",
			desc: "Converte um vídeo ou áudio citado para o formato MP3",
			usage: ["!tomp3 (em resposta a um áudio ou vídeo)"],
			category: "midia"
		},
		{
			cmd: "!tomp4",
			desc: "Converte uma figurinha animada ou GIF para o formato de vídeo MP4",
			usage: ["!tomp4 (em resposta a uma figurinha ou gif)"],
			category: "midia"
		},
		{
			cmd: "!extractaudio",
			desc: "Extrai o áudio de um vídeo/áudio citado em MP3, com recorte opcional",
			usage: [
				"!extractaudio (em resposta a um vídeo ou áudio)",
				"!extractaudio 1:00 (do 1 min até o fim)",
				"!extractaudio 1:00 2:00 (de 1 min a 2 min)",
				"!extractaudio 0:30 10 (de 30s por 10s)"
			],
			category: "midia"
		},
		{
			cmd: "!extractvoice",
			desc: "Converte um vídeo/áudio citado em mensagem de voz, com recorte opcional",
			usage: ["!extractvoice (em resposta a um vídeo ou áudio)", "!extractvoice 0:50 0:59"],
			category: "midia"
		},
		{
			cmd: "!extractvideo",
			desc: "Devolve um vídeo citado sem o áudio (alias: !mutevideo)",
			usage: ["!extractvideo (em resposta a um vídeo)", "!mutevideo (na legenda de um vídeo)"],
			category: "midia"
		},
		{
			cmd: "!ffmpeg",
			desc: "Aplica flags de ffmpeg (ex.: -ss, -t, -an, -vf) a uma mídia citada",
			usage: [
				"!ffmpeg -ss 1:00 -t 10 -an clip.mp4 (em resposta a um vídeo)",
				"!ffmpeg -vf scale=320:-1 -ss 0:30 -t 10 audio.mp3 (em resposta a um vídeo)"
			],
			category: "midia"
		}
	]
};

module.exports = {
	helper,
	commands,
	__testables: { parseFfmpegArgs, runFfmpeg, handleFfmpeg, handleGetAudio, handleGetVoice }
};
