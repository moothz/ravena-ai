const path = require("path");
const { botUrl } = require("../utils/botDomain");
const fs = require("fs").promises;
const { exec } = require("child_process");
const util = require("util");
const { v4: uuidv4 } = require("uuid");
const os = require("os");
const axios = require("axios");
const FormData = require("form-data");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const crypto = require("crypto");
const LLMService = require("../services/LLMService");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const CmdUsage = require("../utils/CmdUsage");
const ServiceProviderService = require("../services/ServiceProviderService");

const execPromise = util.promisify(exec);
const logger = new Logger("speech-commands");
const database = Database.getInstance();
const cmdUsage = CmdUsage.getInstance();
const serviceProviderService = ServiceProviderService.getInstance();

// Initialize Media Stats Database
database.getSQLiteDb(
	"media_stats",
	`
    CREATE TABLE IF NOT EXISTS speech_transcription_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER,
        duration_sec REAL,
        char_count INTEGER,
        word_count INTEGER,
        processing_time_ms INTEGER,
        api_user TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_transcr_ts ON speech_transcription_stats(timestamp);

    CREATE TABLE IF NOT EXISTS speech_generation_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER,
        char_count INTEGER,
        word_count INTEGER,
        duration_sec REAL,
        processing_time_ms INTEGER,
        api_user TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_gen_ts ON speech_generation_stats(timestamp);
`
);

// Migrations for api_user column
database
	.dbRun("media_stats", `ALTER TABLE speech_transcription_stats ADD COLUMN api_user TEXT`)
	.catch(() => {});
database
	.dbRun("media_stats", `ALTER TABLE speech_generation_stats ADD COLUMN api_user TEXT`)
	.catch(() => {});

const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";

// Limite de tamanho de mídia aceita para transcrição (proteção de memória/GPU)
const MAX_STT_MEDIA_BYTES = 25 * 1024 * 1024;

/**
 * Tipos de mensagem considerados "mensagem de voz" para transcrição automática.
 * Inclui o "video note" (vídeo redondo) do Telegram, mas NÃO vídeos normais.
 * @param {string} type - Tipo da mensagem de origem da mídia
 * @returns {boolean}
 */
function isVoiceLikeType(type) {
	return ["voice", "ptt", "audio", "video_note"].includes(type);
}

/**
 * Escolhe a extensão de arquivo adequada ao mimetype da mídia baixada.
 * @param {string} mimetype - Mime type da mídia
 * @returns {string} - Extensão sem ponto
 */
function getExtensionForMimetype(mimetype = "") {
	const base = String(mimetype).split(";")[0].trim().toLowerCase();
	const map = {
		"audio/ogg": "ogg",
		"application/ogg": "ogg",
		"audio/opus": "ogg",
		"audio/mpeg": "mp3",
		"audio/mp3": "mp3",
		"audio/mp4": "m4a",
		"audio/aac": "m4a",
		"audio/x-m4a": "m4a",
		"audio/amr": "amr",
		"audio/webm": "webm",
		"audio/wav": "wav",
		"audio/x-wav": "wav",
		"video/mp4": "mp4",
		"video/webm": "webm",
		"video/quicktime": "mov"
	};
	return map[base] || "ogg";
}

/**
 * Verifica se a mídia pode ser transcrita (áudio, voz ou vídeo redondo do Telegram).
 * @param {Object} media - Objeto de mídia (mimetype)
 * @param {string} sourceType - Tipo da mensagem que originou a mídia
 * @returns {boolean}
 */
function isTranscribableMedia(media, sourceType) {
	if (!media?.mimetype) return false;
	const base = String(media.mimetype).split(";")[0].trim().toLowerCase();

	if (base.startsWith("audio/") || base === "application/ogg") return true;

	// "Video note" do Telegram (mensagem de voz em vídeo redondo), não vídeos comuns
	return base.startsWith("video/") && isVoiceLikeType(sourceType);
}

// Definição dos personagens para TTS (Kokoro-TTS)
const ttsCharacters = [
	{ name: "mulher", emoji: "👩", voice: "pf_dora" },
	{ name: "homem", emoji: "👨", voice: "pm_alex" },
	{ name: "narrador", emoji: "🎙", voice: "pm_santa" }
];

// Cria diretório temporário para arquivos de áudio
const tempDir = path.join(__dirname, "../../temp", "whatsapp-bot-speech");
fs.mkdir(tempDir, { recursive: true })
	.then(() => {
		logger.info(`Diretório temporário criado: ${tempDir}`);
	})
	.catch((error) => {
		logger.error("Erro ao criar diretório temporário:", error);
	});

logger.info(`Módulo SpeechCommands carregado`);

/**
 * Helper to get audio duration using ffmpeg
 * @param {string} filePath - Path to audio file
 * @returns {Promise<number>} - Duration in seconds
 */
async function getAudioDuration(filePath) {
	try {
		// Uses stderr because ffmpeg outputs file info to stderr
		const { stdout, stderr } = await execPromise(
			`"${ffmpegPath}" -i "${filePath}" 2>&1 | grep "Duration"`
		);
		const output = stdout || stderr;
		const durationMatch = output.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d{2})/);
		if (durationMatch) {
			const hours = parseFloat(durationMatch[1]);
			const minutes = parseFloat(durationMatch[2]);
			const seconds = parseFloat(durationMatch[3]);
			return hours * 3600 + minutes * 60 + seconds;
		}
	} catch (e) {
		// ffmpeg exits with code 1 if no output file, but still prints info to stderr
		if (e.stderr) {
			const durationMatch = e.stderr.match(/Duration: (\d{2}):(\d{2}):(\d{2}\.\d{2})/);
			if (durationMatch) {
				const hours = parseFloat(durationMatch[1]);
				const minutes = parseFloat(durationMatch[2]);
				const seconds = parseFloat(durationMatch[3]);
				return hours * 3600 + minutes * 60 + seconds;
			}
		}
		logger.warn(`Could not determine duration for ${filePath}:`, e.message);
	}
	return 0;
}

/**
 * Obtém mídia da mensagem.
 * Retorna { media, hadQuoted, quotedHadMedia, sourceType } para distinguir erros.
 * @param {Object} message - O objeto da mensagem
 * @returns {Promise<{media: MessageMedia|null, hadQuoted: boolean, quotedHadMedia: boolean|null, sourceType: string}>}
 */
async function getMediaFromMessage(message) {
	// Se a mensagem tem mídia direta
	if (message.type !== "text") {
		// Lazy loading: só usa content direto se já tiver .data (base64)
		if (message.content && message.content.data) {
			return {
				media: message.content,
				hadQuoted: false,
				quotedHadMedia: false,
				sourceType: message.type
			};
		}
		if (typeof message.downloadMedia === "function") {
			try {
				const media = await message.downloadMedia();
				return { media, hadQuoted: false, quotedHadMedia: false, sourceType: message.type };
			} catch (e) {
				logger.error("[getMediaFromMessage] Erro ao baixar mídia:", e);
				return { media: null, hadQuoted: false, quotedHadMedia: false, sourceType: message.type };
			}
		}
		return {
			media: message.content ?? null,
			hadQuoted: false,
			quotedHadMedia: false,
			sourceType: message.type
		};
	}

	const hadQuoted = !!message.hasQuotedMsg;

	// Tenta obter mídia da mensagem citada
	try {
		const quotedMsg = await message.origin.getQuotedMessage();
		if (quotedMsg && quotedMsg.hasMedia) {
			const media = await quotedMsg.downloadMedia();
			return {
				media,
				hadQuoted,
				quotedHadMedia: true,
				sourceType: quotedMsg.type ?? "unknown"
			};
		}
		return { media: null, hadQuoted, quotedHadMedia: quotedMsg ? false : null, sourceType: "text" };
	} catch (error) {
		logger.error("Erro ao obter mídia da mensagem citada:", error);
	}

	return { media: null, hadQuoted, quotedHadMedia: null, sourceType: "text" };
}

/**
 * Salva mídia em arquivo temporário
 * @param {MessageMedia} media - O objeto de mídia
 * @param {string} extension - Extensão do arquivo
 * @returns {Promise<string>} - Caminho para o arquivo salvo
 */
async function saveMediaToTemp(media, extension = "ogg") {
	const filename = `${uuidv4()}.${extension}`;
	const filepath = path.join(tempDir, filename);

	await fs.writeFile(filepath, Buffer.from(media.data, "base64"));
	logger.debug(`Mídia salva em arquivo temporário: ${filepath}`);

	return filepath;
}

/**
 * Remove marcações do WhatsApp do texto
 * @param {string} text - Texto a ser limpo
 * @returns {string} - Texto limpo
 */
function removeWhatsAppMarkup(text) {
	if (!text) return "";

	// Remove marcações de negrito
	text = text.replace(/\*/g, "");

	// Remove marcações de itálico
	text = text.replace(/_/g, "");

	// Remove marcações de riscado
	text = text.replace(/~/g, "");

	// Remove marcações de monospace
	text = text.replace(/`/g, "");

	// Remove marcações de citação (>)
	text = text.replace(/^\s*>\s*/gm, "");

	// Remove qualquer outra marcação especial que possa afetar a síntese de voz
	text = text.replace(/[[\]()]/g, " ");

	// Remove caracteres de formatação especiais
	text = text.replace(/[\x00-\x1F\x7F-\x9F\u2000-\u200F\u2028-\u202F]/g, " ");

	// Remove múltiplos espaços em branco
	text = text.replace(/\s+/g, " ");

	// Preserva quebras de linha
	text = text.replace(/\\n/g, "\n");

	return text.trim();
}

/**
 * Converte texto para voz usando Kokoro-TTS API (OpenAI-compatible)
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @param {string|null} char - Personagem a ser usado (opcional; quando nulo sorteia e aplica blend aleatório)
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function textToSpeech(bot, message, args, group, char = null) {
	try {
		const chatId = message.group ?? message.author;

		if (process.env.DISABLE_TTS_COMMAND === "true") {
			return new ReturnMessage({
				chatId,
				content:
					"🚫 *Os comandos de áudio (TTS) estão desabilitados temporariamente devido a problemas no servidor.* 🛠️\n\nAcesse o grupo de avisos/comunidade para saber mais! 📢✨",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		const startProcess = Date.now();

		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
		let text = args.join(" ");

		if (quotedMsg) {
			const quotedText = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body;
			text += " " + quotedText;
		}

		if (text.length < 1) {
			return new ReturnMessage({
				chatId,
				content: "Manda o texto que você quer que eu fale em voz! 🗣️",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Limpa as marcações do WhatsApp antes de processar com Kokoro-TTS
		text = removeWhatsAppMarkup(text);

		const isRandom = !char;
		const character =
			(char && ttsCharacters.find((ttsC) => ttsC.name === char)) ||
			ttsCharacters[Math.floor(Math.random() * ttsCharacters.length)];
		if (text.length > 250) {
			await bot.sendReturnMessages(
				new ReturnMessage({
					chatId,
					content: "🔉 Sintetizando áudio, isso pode levar alguns segundos...",
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				}),
				group
			);
		}

		logger.debug(
			`Convertendo texto para voz (${JSON.stringify(character)}, random_blend=${isRandom}): ${text}`
		);
		const EventHandler = require("../EventHandler");
		EventHandler.getInstance().emit("activity", { type: "kokorotts" });

		// Nome do arquivo temporário
		const hash = crypto.randomBytes(2).toString("hex");
		const tempFilename = `tts_audio_${hash}.mp3`;
		const tempFilePath = path.join(tempDir, tempFilename);

		// Monta a URL para a API do Kokoro-TTS
		const kokoroProviders = serviceProviderService.getProviders("kokorotts");
		const kokoroUrl = kokoroProviders[0]?.url || "http://localhost:5050";
		const kokoroApiKey = kokoroProviders[0]?.apiKey || "";
		const apiUrl = `${kokoroUrl}/v1/audio/speech`;

		// Faz a requisição para a API Kokoro-TTS (OpenAI-compatible)
		const audioResponse = await axios({
			method: "post",
			url: apiUrl,
			data: {
				model: "kokoro-tts",
				input: text,
				voice: character.name,
				random_blend: isRandom,
				response_format: "mp3"
			},
			headers: {
				"Content-Type": "application/json",
				...(kokoroApiKey ? { Authorization: `Bearer ${kokoroApiKey}` } : {})
			},
			responseType: "arraybuffer"
		});

		// Salvar o arquivo localmente (temporariamente)
		await fs.writeFile(tempFilePath, Buffer.from(audioResponse.data));

		const processingTime = Date.now() - startProcess;

		// Track Stats
		try {
			const duration = await getAudioDuration(tempFilePath);
			const words = text.trim().split(/\s+/).length;
			const chars = text.length;

			await database.dbRun(
				"media_stats",
				`INSERT INTO speech_generation_stats (timestamp, char_count, word_count, duration_sec, processing_time_ms) VALUES (?, ?, ?, ?, ?)`,
				[Date.now(), chars, words, duration, processingTime]
			);
		} catch (statErr) {
			logger.error("Error tracking TTS stats:", statErr);
		}

		logger.info(`Criando mídia de '${tempFilePath}'`);
		const media = await bot.createMedia(tempFilePath);

		// Retorna a ReturnMessage com o áudio
		const returnMessage = new ReturnMessage({
			chatId,
			content: media,
			options: {
				sendAudioAsVoice: true,
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});

		logger.info(`Áudio TTS gerado com sucesso usando personagem ${character.name}`);

		// Log detailed usage
		cmdUsage.logFixedCommandUsage({
			timestamp: Date.now(),
			command: "tts",
			user: message.author,
			groupId: chatId,
			args: args.join(" "),
			info: {
				character: character.name,
				textLength: text.length
			}
		});

		// Limpa arquivos temporários
		try {
			await fs.unlink(tempFilePath);
			logger.debug("Arquivos temporários limpos");
		} catch (cleanupError) {
			logger.error("Erro ao limpar arquivos temporários:", cleanupError);
		}

		return returnMessage;
	} catch (error) {
		logger.error("Erro na conversão de texto para voz:", error);
		const chatId = message.group ?? message.author;

		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim ao gerar o áudio de voz. Tenta de novo em instantes!",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Helper to transcribe audio via Whisper API with failover
 * @param {string} audioPath - Path to audio file
 * @param {function} onEstimation - Callback for estimation (duration, estimatedTime)
 * @param {function} onStatus - Callback for status updates (status, executionId, url)
 * @returns {Promise<{text: string, duration: number}>}
 */
async function transcribeViaAPI(audioPath, onEstimation, onStatus) {
	const whisperProviders = serviceProviderService.getProviders("whisper");

	if (whisperProviders.length === 0) {
		throw new Error("WHISPER_API_URL not configured");
	}

	let lastError = null;

	for (const provider of whisperProviders) {
		const url = provider.url;
		const apiKey = provider.apiKey || "";
		const headers = {
			...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
		};

		try {
			logger.debug(`[transcribe] Trying URL: ${url}`);
			const audioBuffer = await fs.readFile(audioPath);
			const requestBody = {
				audioData: audioBuffer.toString("base64"),
				language: "pt"
			};

			const postResponse = await axios.post(`${url}/transcribe`, requestBody, {
				headers,
				timeout: 30000 // 30s timeout for initial request
			});

			const {
				executionId,
				audioDuration: apiDuration,
				estimatedTranscriptionTime
			} = postResponse.data;

			if (!executionId) {
				throw new Error("A API não retornou um executionId.");
			}

			if (onEstimation) {
				onEstimation(apiDuration, estimatedTranscriptionTime);
			}

			if (onStatus) {
				onStatus("queued", executionId, url);
			}

			let finalResult = null;
			let firstCheck = true;
			// Loop waiting for completion
			while (!finalResult) {
				const sleepTime = firstCheck ? estimatedTranscriptionTime * 1000 : 2000;
				await new Promise((resolve) => setTimeout(resolve, sleepTime));
				firstCheck = false;

				const statusResponse = await axios.get(`${url}/status/${executionId}`, {
					headers,
					timeout: 10000
				});
				const result = statusResponse.data;

				if (onStatus) {
					onStatus(result.status, executionId, url);
				}

				if (result.status === "complete") {
					finalResult = result;
					return { text: result.text, duration: apiDuration };
				} else if (result.status === "error") {
					throw new Error(`API Error: ${result.error || result.message || "Erro desconhecido"}`);
				}
				// If processing or queued, continue loop
			}
		} catch (e) {
			logger.warn(`[transcribe] Failed with URL ${url}: ${e.message}`);
			lastError = e;
			// Continue to next URL
		}
	}

	throw lastError || new Error("All Whisper API URLs failed.");
}

/**
 * Cleans up a string by removing time formatting in square brackets and trimming whitespace
 * @param {string} text - The input text to clean
 * @returns {string} - The cleaned text
 */
function cleanupString(text) {
	// Split the input into lines
	const lines = text.split("\n");

	// Process each line
	const cleanedLines = lines.map((line) => {
		// Remove everything inside square brackets at the start of the line
		const cleanedLine = line.replace(/^\s*\[.*?\]\s*/, "");
		// Trim any remaining whitespace
		return `_${cleanedLine.trim()}_`;
	});

	// Filter out empty lines and join the result
	return cleanedLines.filter((line) => line.length > 2).join("\n");
}

/**
 * Converte voz para texto usando o executável Whisper diretamente ou via API
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @param {boolean} optimizeWithLLM - Se deve otimizar o texto com LLM
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function speechToText(bot, message, args, group, optimizeWithLLM = true) {
	const startProcess = Date.now();
	const chatId = message.group ?? message.author;
	let audioPath = null;
	const wavPath = null;
	const whisperOutputPath = null;

	try {
		// Obtém mídia da mensagem
		const { media, hadQuoted, quotedHadMedia, sourceType } = await getMediaFromMessage(message);
		if (!media) {
			if (hadQuoted && quotedHadMedia !== false) {
				return new ReturnMessage({
					chatId,
					content:
						"⚠️ Não consegui baixar o áudio da mensagem marcada. O arquivo pode ter expirado ou falhado no download.",
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});
			}
			return new ReturnMessage({
				chatId,
				content: "Manda ou marca um áudio ou mensagem de voz pra transcrever! 🎙️",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		// Verifica se a mídia é transcrevível (áudio, voz ou "video note" do Telegram)
		if (!isTranscribableMedia(media, sourceType)) {
			return new ReturnMessage({
				chatId,
				content: "Manda ou marca um áudio ou mensagem de voz pra transcrever! 🎙️",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}

		logger.debug("[speechToText] Convertendo voz para texto");

		// Salva áudio em arquivo temporário
		audioPath = await saveMediaToTemp(media, getExtensionForMimetype(media.mimetype));

		// Bloqueia arquivos excessivamente grandes (ex: vídeos longos)
		try {
			const stat = await fs.stat(audioPath);
			if (stat.size > MAX_STT_MEDIA_BYTES) {
				return new ReturnMessage({
					chatId,
					content: `⚠️ Esse áudio é pesado demais (${(stat.size / 1024 / 1024).toFixed(1)} MB) pra transcrever! O limite é ${Math.floor(MAX_STT_MEDIA_BYTES / 1024 / 1024)} MB.`,
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});
			}
		} catch (statErr) {
			logger.warn(
				`[speechToText] Não foi possível verificar o tamanho da mídia: ${statErr.message}`
			);
		}

		// Get Duration
		let audioDuration = await getAudioDuration(audioPath);

		let transcribedText = "";

		const whisperProviders = serviceProviderService.getProviders("whisper");
		if (whisperProviders.length > 0) {
			// Use Whisper API
			logger.debug(`[speechToText] Usando Whisper API (Multi-URL)`);
			const EventHandler = require("../EventHandler");
			EventHandler.getInstance().emit("activity", { type: "whisper" });

			try {
				const result = await transcribeViaAPI(audioPath, (duration, estimatedTime) => {
					// Update duration
					if (duration) audioDuration = duration;
					logger.info(`[stt] ETA ${estimatedTime}s.`);

					// Avisa só se for demorar um pouquinho a mais
					if (estimatedTime > 15 || audioDuration > 900) {
						let etaContent = `🔉 Transcrevendo áudio com _${audioDuration}s_, estimativa de _${estimatedTime}s_ até concluir.`;
						if (audioDuration > 900) {
							etaContent += `\n\n> Ps.: Você pode transcrever diretamente no site da ravena! Útil pra áudios grandes assim: ${botUrl()}/?app=stt`;
						}
						bot.sendReturnMessages(
							new ReturnMessage({
								chatId,
								content: etaContent,
								options: {
									quotedMessageId: message.origin.id._serialized,
									goReply: message.origin
								}
							}),
							group
						);
					}
				});

				transcribedText = result.text;
				if (result.duration) audioDuration = result.duration;
				logger.info("\n✅ Transcrição Concluída!\n");
			} catch (apiError) {
				logger.error("[speechToText] Erro ao usar Whisper API:", apiError);
				const isNetworkError =
					apiError.code === "ETIMEDOUT" ||
					apiError.code === "EHOSTUNREACH" ||
					apiError.code === "ECONNREFUSED" ||
					apiError.code === "ENOTFOUND" ||
					apiError.message?.toLowerCase().includes("timeout") ||
					apiError.message?.toLowerCase().includes("unreach") ||
					apiError.message?.toLowerCase().includes("connect");

				transcribedText = isNetworkError
					? "Erro no servidor de transcrição"
					: `Erro ao transcrever áudio via API: ${apiError.message || apiError}`;
			}
		} else {
			// Whisper API not configured in service-providers.json
			logger.warn(
				"[speechToText] Nenhum provider de Whisper configurado em service-providers.json"
			);
			transcribedText =
				"Serviço de transcrição não configurado. Adicione um provider de Whisper em service-providers.json.";
		}

		logger.debug(`[speechToText] LIDO arquivo de saida: '${transcribedText}'`);

		if (!transcribedText || transcribedText.startsWith("Erro")) {
			if (transcribedText !== "Erro no servidor de transcrição") {
				transcribedText =
					"Não consegui entender esse áudio. O som pode estar muito baixo ou com ruído demais.";
			}

			const errorMessage = new ReturnMessage({
				chatId,
				content: transcribedText,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});

			return errorMessage;
		}

		const processingTime = Date.now() - startProcess;

		// Track Stats
		try {
			const words = transcribedText.trim().split(/\s+/).length;
			const chars = transcribedText.length;

			await database.dbRun(
				"media_stats",
				`INSERT INTO speech_transcription_stats (timestamp, duration_sec, char_count, word_count, processing_time_ms) VALUES (?, ?, ?, ?, ?)`,
				[Date.now(), audioDuration, chars, words, processingTime]
			);
		} catch (statErr) {
			logger.error("Error tracking STT stats:", statErr);
		}

		const returnMessage = new ReturnMessage({
			chatId,
			content: cleanupString(transcribedText?.trim() ?? ""),
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});

		logger.info(`[speechToText] Resultado STT gerado com sucesso: ${transcribedText}`);

		// Log detailed usage
		cmdUsage.logFixedCommandUsage({
			timestamp: Date.now(),
			command: "stt",
			user: message.author,
			groupId: chatId,
			args: args.join(" "),
			info: {
				textLength: transcribedText ? transcribedText.length : 0
				// Duration might be available if API was used, but variable scope is tricky here without major refactor
				// Just logging text length for now
			}
		});

		return returnMessage;
	} catch (error) {
		logger.error("Erro na conversão de voz para texto:", error);
		const chatId = message.group ?? message.author;

		return new ReturnMessage({
			chatId,
			content: "❌ Deu ruim na transcrição do áudio. Tenta de novo em instantes!"
		});
	} finally {
		// Clean up temporary files in finally block to ensure they are always removed
		try {
			if (audioPath) await fs.unlink(audioPath);
			if (wavPath) await fs.unlink(wavPath);
			if (
				whisperOutputPath &&
				(await fs
					.access(whisperOutputPath)
					.then(() => true)
					.catch(() => false))
			) {
				await fs.unlink(whisperOutputPath);
			}
		} catch (cleanupError) {
			logger.error("Erro ao limpar arquivos temporários no finally:", cleanupError);
		}
	}
}

/**
 * Processa STT automático para mensagens de voz
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Object} group - Dados do grupo
 * @returns {Promise<boolean>} - Se a mensagem foi processada
 */
async function processAutoSTT(bot, message, group, opts = {}) {
	const startProcess = Date.now();
	const chatId = message.group ?? message.author;
	let audioPath = null;
	const wavPath = null;
	const whisperOutputPath = null;

	try {
		if (!message.group && bot.ignorePV) {
			return false;
		}

		// Pula se não for mensagem de voz/áudio.
		// Aceita também o "video note" (vídeo redondo) do Telegram; vídeos comuns ficam de fora.
		if (!isVoiceLikeType(message.type)) {
			return false;
		}

		// Áudio de visualização única não é transcrito automaticamente: a transcrição viraria
		// conteúdo permanente no chat sem o autor pedir
		if (message.isViewOnce || message.origin?.isViewOnce) {
			return false;
		}

		// Verifica se o auto-STT está habilitado para este grupo
		if (group && !group.autoStt) {
			return false;
		}

		/* O bot não deve reagir a interações automáticas
		try {
			await message.origin.react(process.env.LOADING_EMOJI ?? "⌛️");
		} catch (e) {
			logger.error(`[processAutoSTT] Erro enviando notificação inicial`);
		}
		*/

		logger.debug(
			`[processAutoSTT] Processamento Auto-STT (${message.type}) para mensagem no chat ${chatId}`
		);

		// Salva áudio em arquivo temporário
		const media = await message.downloadMedia();
		if (!media || !media.data) {
			logger.warn(`[processAutoSTT] Nenhuma mídia disponível para o chat ${chatId}`);
			return false;
		}

		if (!isTranscribableMedia(media, message.type)) {
			logger.debug(
				`[processAutoSTT] Mídia não transcrevível (${media.mimetype}/${message.type}) no chat ${chatId}`
			);
			return false;
		}

		audioPath = await saveMediaToTemp(media, getExtensionForMimetype(media.mimetype));

		// Evita transcrever arquivos excessivamente grandes no fluxo automático
		try {
			const stat = await fs.stat(audioPath);
			if (stat.size > MAX_STT_MEDIA_BYTES) {
				logger.warn(
					`[processAutoSTT] Mídia ignorada por tamanho (${(stat.size / 1024 / 1024).toFixed(1)} MB) no chat ${chatId}`
				);
				return false;
			}
		} catch (statErr) {
			logger.warn(`[processAutoSTT] Falha ao verificar tamanho da mídia: ${statErr.message}`);
		}

		// Get Duration
		let audioDuration = await getAudioDuration(audioPath);

		let transcribedText = "";

		const autoWhisperProviders = serviceProviderService.getProviders("whisper");
		if (autoWhisperProviders.length > 0) {
			// Use Whisper API
			logger.debug(`[processAutoSTT] Usando Whisper API (Multi-URL)`);
			const EventHandler = require("../EventHandler");
			EventHandler.getInstance().emit("activity", { type: "whisper" });

			try {
				const result = await transcribeViaAPI(audioPath, (duration, estimatedTime) => {
					// Log info
					logger.info(`[stt][auto] ETA ${estimatedTime}s.`);
					if (duration) audioDuration = duration;
				});

				transcribedText = result.text;
				if (result.duration) audioDuration = result.duration;
				logger.info("✅ Transcrição Concluída!");
			} catch (apiError) {
				logger.error("[processAutoSTT] Erro ao usar Whisper API:", apiError);
				const isNetworkError =
					apiError.code === "ETIMEDOUT" ||
					apiError.code === "EHOSTUNREACH" ||
					apiError.code === "ECONNREFUSED" ||
					apiError.code === "ENOTFOUND" ||
					apiError.message?.toLowerCase().includes("timeout") ||
					apiError.message?.toLowerCase().includes("unreach") ||
					apiError.message?.toLowerCase().includes("connect");

				transcribedText = isNetworkError
					? "Erro no servidor de transcrição"
					: `Erro ao transcrever áudio via API: ${apiError.message || apiError}`;
			}
		} else {
			// Whisper API not configured in service-providers.json
			logger.warn(
				"[processAutoSTT] Nenhum provider de Whisper configurado em service-providers.json"
			);
			transcribedText = "";
		}

		// Se a transcrição for bem-sucedida, envia-a
		let contentRetorno = "";
		if (transcribedText && !transcribedText.startsWith("Erro")) {
			// Cria ReturnMessage com a transcrição
			contentRetorno = cleanupString(transcribedText?.trim() ?? "");

			const processingTime = Date.now() - startProcess;

			// Track Stats
			try {
				const words = transcribedText.trim().split(/\s+/).length;
				const chars = transcribedText.length;

				await database.dbRun(
					"media_stats",
					`INSERT INTO speech_transcription_stats (timestamp, duration_sec, char_count, word_count, processing_time_ms) VALUES (?, ?, ?, ?, ?)`,
					[Date.now(), audioDuration, chars, words, processingTime]
				);
			} catch (statErr) {
				logger.error("Error tracking Auto-STT stats:", statErr);
			}

			const returnMessage = new ReturnMessage({
				chatId,
				content: contentRetorno,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});

			logger.info(`[processAutoSTT] Resultado STT enviado: ${transcribedText}`);

			await bot.sendReturnMessages(returnMessage, group);

			// Log detailed usage
			cmdUsage.logFixedCommandUsage({
				timestamp: Date.now(),
				command: "auto-stt",
				user: message.author,
				groupId: chatId,
				args: "",
				info: {
					textLength: transcribedText ? transcribedText.length : 0
				}
			});
		} else {
			logger.warn(`[processAutoSTT] Transcrição vazia ou com erro para o chat ${chatId}`);
			// Se for no PV (sem grupo), envia a mensagem de erro correspondente ao !stt
			if (!group) {
				let errorText = transcribedText;
				if (
					!errorText ||
					(errorText.startsWith("Erro") && errorText !== "Erro no servidor de transcrição")
				) {
					errorText =
						"Não consegui entender esse áudio. O som pode estar muito baixo ou com ruído demais.";
				}
				const errorMessage = new ReturnMessage({
					chatId,
					content: errorText,
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});
				await bot.sendReturnMessages(errorMessage, group);
			}
		}

		if (opts.returnResult) {
			return contentRetorno;
		} else {
			return true;
		}
	} catch (error) {
		logger.error("Erro no auto-STT:", error);
		return false;
	} finally {
		// Clean up temporary files in finally block to ensure they are always removed
		try {
			if (audioPath) await fs.unlink(audioPath);
			if (wavPath) await fs.unlink(wavPath);
			if (
				whisperOutputPath &&
				(await fs
					.access(whisperOutputPath)
					.then(() => true)
					.catch(() => false))
			) {
				await fs.unlink(whisperOutputPath);
			}
			//logger.debug('Arquivos temporários limpos no finally');
		} catch (cleanupError) {
			logger.error("Erro ao limpar arquivos temporários no finally:", cleanupError);
		}
	}
}

// Define os comandos usando a classe Command
const commands = [
	new Command({
		name: "stt",
		cooldown: 20,
		description: "Converte voz para texto",
		category: "voz",
		group: "transcr",
		needsMedia: true, // Verificará mídia direta ou mídia de mensagem citada
		reactions: {
			trigger: "👂",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "👂"
		},
		method: speechToText
	}),
	new Command({
		name: "transcrever",
		cooldown: 20,
		description: "Converte voz para texto",
		category: "voz",
		group: "transcr",
		needsMedia: true, // Verificará mídia direta ou mídia de mensagem citada
		reactions: {
			trigger: "👂",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "👂"
		},
		method: speechToText
	}),
	new Command({
		name: "tts",
		cooldown: 30,
		description: `Converte texto para voz com personagem e blend aleatórios`,
		category: "voz",
		reactions: {
			trigger: ["🗣️", "🦇"],
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔊"
		},
		method: (bot, message, args, group) => textToSpeech(bot, message, args, group)
	}),
	new Command({
		name: "tts-mulher",
		cooldown: 30,
		description: `Converte texto para voz usando personagem feminina`,
		group: "ttsMulher",
		category: "voz",
		reactions: {
			trigger: "👩",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔊"
		},
		method: (bot, message, args, group) => textToSpeech(bot, message, args, group, "mulher")
	}),
	new Command({
		name: "tts-homem",
		cooldown: 30,
		description: `Converte texto para voz usando personagem masculino`,
		category: "voz",
		group: "ttsHomem",
		reactions: {
			trigger: "👨",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔊"
		},
		method: (bot, message, args, group) => textToSpeech(bot, message, args, group, "homem")
	}),
	new Command({
		name: "tts-narrador",
		cooldown: 30,
		description: `Converte texto para voz usando narrador grave`,
		group: "ttsHomem",
		category: "voz",
		reactions: {
			trigger: "🎙️",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🔊"
		},
		method: (bot, message, args, group) => textToSpeech(bot, message, args, group, "narrador")
	})
];

// Exporta função para ser usada em EventHandler
const helper = {
	about: "Síntese de voz (Kokoro-TTS) e transcrição de áudio (Whisper STT)",
	implementation:
		"Executa TTS com Kokoro ONNX (vozes e blends) e modelos Whisper para Speech-To-Text com estatísticas em SQLite",
	tags: "tts,stt,voz,falar,transcrever,audio,narrador,mulher,homem",
	cmds: [
		{
			cmd: "!stt",
			desc: "Transcreve áudio, mensagem de voz ou vídeo redondo (Telegram) para texto",
			usage: ["!stt (no próprio áudio/voz ou respondendo a ele)"],
			category: "voz"
		},
		{
			cmd: "!tts",
			desc: "Converte texto em áudio falado (sorteia voz com blend sutil)",
			usage: ["!tts Olá pessoal do grupo!"],
			category: "voz"
		},
		{
			cmd: "!tts-mulher",
			desc: "Converte texto em áudio com voz feminina",
			usage: ["!tts-mulher Bom dia a todos!"],
			category: "voz"
		},
		{
			cmd: "!tts-homem",
			desc: "Converte texto em áudio com voz masculina",
			usage: ["!tts-homem Atenção para o recado!"],
			category: "voz"
		},
		{
			cmd: "!tts-narrador",
			desc: "Converte texto em áudio com voz de narrador grave",
			usage: ["!tts-narrador E assim a história começou..."],
			category: "voz"
		}
	]
};

module.exports.helper = helper;
module.exports.commands = commands;
module.exports.ttsCharacters = ttsCharacters;
module.exports.processAutoSTT = processAutoSTT;
module.exports.transcribeViaAPI = transcribeViaAPI;
module.exports.getAudioDuration = getAudioDuration;
module.exports.isVoiceLikeType = isVoiceLikeType;
module.exports.isTranscribableMedia = isTranscribableMedia;
module.exports.getExtensionForMimetype = getExtensionForMimetype;
