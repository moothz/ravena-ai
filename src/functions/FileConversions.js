const ReturnMessage = require("../models/ReturnMessage");

const { toOpus, toMp3 } = require("../utils/Conversions");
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

		const outputBase64 = await toMp3(quotedMedia.data, { b64: true });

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

		const outputBase64 = await toOpus(quotedMedia.data, { b64: true });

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
			cmd: "!extractvideo",
			desc: "Devolve um vídeo citado sem o áudio (alias: !mutevideo)",
			usage: ["!extractvideo (em resposta a um vídeo)", "!mutevideo (na legenda de um vídeo)"],
			category: "midia"
		}
	]
};

module.exports = {
	helper,
	commands
};
