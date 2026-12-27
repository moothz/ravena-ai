const path = require("path");
const axios = require("axios");
const Logger = require("../utils/Logger");
const ytSearch = require("youtube-search-api");
const youtubedl = require("youtube-dl-exec");
const VideoCacheManager = require("../utils/VideoCacheManager");
const Database = require("../utils/Database");
const crypto = require("crypto");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const { toMp3 } = require("../utils/Conversions");
const ffmpeg = require("fluent-ffmpeg");
const {
	extractTrailingTimeRange,
	formatTimeForSection,
	resolveRangeAgainstDuration
} = require("../utils/mediaTimeRange");
const fs = require("fs").promises;
const fsSync = require("fs");
const storageService = require("../services/StorageService");
const telemetry = require("../telemetry");

const logger = new Logger("youtube-downloader");
const database = Database.getInstance();
const videoCacheManager = new VideoCacheManager(youtubedl, database.databasePath);

// === Tentativas do yt-dlp ===
// Clients fixos (ios/android/mweb/tv) quebrados pelo SABR-only (yt-dlp#12482)
// e DRM (yt-dlp#12563): só devolvem storyboards e nunca baixam mídia.
// Só o client default serve, então cada download tenta de novo nele com
// backoff — repetir em 3s não resolve 429/bot-wall, só queima a cota do IP.
// O runtime JS precisa ser Node >= 22 (MIN_SUPPORTED_VERSION do yt-dlp
// nightly) e o solver de challenge do EJS via remoteComponent; sem isso o
// debug mostra "node-20.x (unsupported)" e "n challenge solving failed".
const YT_CLIENTS = ["default"];
const YT_MAX_ATTEMPTS = 3;
const YT_RETRY_DELAYS_MS = [5000, 15000];
const YT_REMOTE_COMPONENT = "ejs:github";

// Cookies do YouTube: sem eles o IP do container toma bot-wall
// ("Sign in to confirm you're not a bot") e 429. Com cookie fresco o
// download funciona (validado 3/3 no vídeo XXZx-Qpyja4, 31M); sem cookie
// falha 2/2. Só usa se YT_USE_COOKIES=true E o arquivo existir — cookie
// expirado volta com 403 no CDN, tratado pelo retry com backoff.
function cookiesOption() {
	if (process.env.YT_USE_COOKIES !== "true") return {};
	const cookiesPath = path.join(database.databasePath, "www.youtube.com_cookies.txt");
	return fsSync.existsSync(cookiesPath) ? { cookies: cookiesPath } : {};
}

function errorText(error) {
	const parts = [error?.message, error?.stderr].filter(Boolean);
	return (parts.length > 0 ? parts.join("\n") : String(error || "")).toLowerCase();
}

function isAgeGateError(error) {
	const msg = errorText(error);
	return (
		msg.includes("sign in to confirm your age") ||
		msg.includes("age-restricted") ||
		msg.includes("age restricted")
	);
}

function isRetryableDownloadError(error) {
	const msg = errorText(error);
	return (
		msg.includes("429") ||
		msg.includes("too many requests") ||
		msg.includes("sign in to confirm") ||
		msg.includes("not a bot") ||
		msg.includes("403") ||
		msg.includes("requested format is not available") ||
		msg.includes("only images are available") ||
		msg.includes("sabr") ||
		msg.includes("n challenge solving failed") ||
		msg.includes("no supported javascript runtime")
	);
}

async function downloadWithRetry(
	urlSafe,
	baseOptions,
	type = "video",
	downloader = videoCacheManager,
	retryDelaysMs = YT_RETRY_DELAYS_MS,
	isFallback = false
) {
	// Recorte por intervalo não pode reutilizar nem sobrescrever o cache do
	// arquivo completo (chaveado só pelo videoId): baixa direto, sem cache.
	const ranged = Boolean(baseOptions.downloadSections);
	// Só o client default: os fixos estão mortos pelo SABR-only/DRM.
	// Erro recuperável (429, bot-wall, 403, formato) retenta o default com
	// backoff crescente; índice local por download, sem estado global.
	return telemetry.withSpan(
		"youtube download",
		{
			attributes: {
				"ravena.youtube.download.type": type,
				"ravena.youtube.download.ranged": ranged
			}
		},
		async (span) => {
			let lastError;
			for (let attempt = 0; attempt < YT_MAX_ATTEMPTS; attempt++) {
				const clientName = YT_CLIENTS[0];
				const options = {
					...baseOptions,
					remoteComponent: YT_REMOTE_COMPONENT,
					...cookiesOption()
				};
				telemetry.setAttrs(
					{
						"ravena.youtube.download.attempt": attempt + 1,
						"ravena.youtube.download.client": clientName
					},
					span
				);
				try {
					logger.info(
						`[retry] Download com cliente '${clientName}' (tentativa ${attempt + 1}/${YT_MAX_ATTEMPTS})`
					);
					let output;
					if (ranged) {
						const direct =
							type === "audio"
								? await downloader.downloadAudio(urlSafe, options)
								: await downloader.downloadVideo(urlSafe, options);
						output = {
							lastDownloadLocation:
								typeof direct === "string" && direct.trim()
									? direct.trim().split("\n").pop()
									: options.o,
							fromCache: false
						};
					} else {
						output =
							type === "audio"
								? await downloader.downloadMusicWithCache(urlSafe, options)
								: await downloader.downloadVideoWithCache(urlSafe, options);
					}
					telemetry.setAttrs(
						{
							"ravena.youtube.download.attempts": attempt + 1,
							"app.outcome": "ok"
						},
						span
					);
					return output;
				} catch (err) {
					if (isAgeGateError(err)) {
						// Restrição de idade: trocar de client não resolve; falha na hora.
						telemetry.setAttrs(
							{
								"ravena.youtube.download.attempts": attempt + 1,
								"app.outcome": "rejected",
								"app.reject.reason": "age_restricted"
							},
							span
						);
						throw err;
					}
					if (isRetryableDownloadError(err)) {
						lastError = err;
						const delayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
						if (attempt + 1 < YT_MAX_ATTEMPTS) {
							logger.warn(
								`[retry] Erro recuperável no cliente '${clientName}', tentando de novo em ${delayMs}ms`
							);
							if (delayMs > 0) {
								await new Promise((resolve) => setTimeout(resolve, delayMs));
							}
						}
					} else if (ranged && !isFallback) {
						lastError = err;
						break;
					} else {
						telemetry.setAttrs(
							{
								"ravena.youtube.download.attempts": attempt + 1,
								"app.outcome": "error"
							},
							span
						);
						throw err;
					}
				}
			}
			if (ranged && !isFallback && lastError) {
				const { downloadSections: _omit, ...plainOptions } = baseOptions;
				const plain = await downloadWithRetry(
					urlSafe,
					plainOptions,
					type,
					downloader,
					retryDelaysMs,
					true
				);
				return { ...plain, fallbackFull: true };
			}
			telemetry.setAttrs(
				{
					"ravena.youtube.download.attempts": YT_MAX_ATTEMPTS,
					"app.outcome": "error"
				},
				span
			);
			throw lastError;
		}
	);
}

//logger.info('Módulo YoutubeDownloader carregado');

/**
 * Extracts the first URL found in a provided string.
 *
 * @param {string} text - The string to search for a URL.
 * @returns {string|null} - The first URL found, or null if no URL is present or input is invalid.
 */
function extractURLFromString(text) {
	// Failsafe 1: Input validation
	if (typeof text !== "string" || !text) {
		return null;
	}

	// Regex breakdown:
	// (https?:\/\/[^\s]+) -> Matches http or https followed by non-whitespace characters
	// (www\.[^\s]+)       -> Matches www. followed by non-whitespace characters
	// Flags: 'i' for case-insensitive
	const urlRegex = /(https?:\/\/[^\s]+)|(www\.[^\s]+)/i;

	const match = text.match(urlRegex);

	// Failsafe 2: Check if a match exists
	if (match && match[0]) {
		// Optional: clean trailing punctuation often captured by simple regex (like periods or commas at end of sentence)
		return match[0].replace(/[.,;!?)]+$/, "");
	}

	return null;
}

/**
 * Extrai o ID do vídeo de uma URL do YouTube
 * @param {string} url - URL do YouTube
 * @returns {string|null} - ID do vídeo ou null se não for encontrado
 */
function extractYoutubeVideoId(url) {
	if (!url) return null;

	// Padrões de URL do YouTube
	const patterns = [
		/(?:https?:\/\/)?(?:www\.)?youtube\.com\/watch\?v=([^&]+)/i,
		/(?:https?:\/\/)?(?:www\.)?youtu\.be\/([^?]+)/i,
		/(?:https?:\/\/)?(?:www\.)?youtube\.com\/embed\/([^?]+)/i,
		/(?:https?:\/\/)?(?:www\.)?youtube\.com\/v\/([^?]+)/i,
		/(?:https?:\/\/)?(?:www\.)?youtube\.com\/shorts\/([^?]+)/i
	];

	for (const pattern of patterns) {
		const match = url.match(pattern);
		if (match && match[1]) {
			return match[1];
		}
	}

	return null;
}

/**
 * Busca um vídeo no YouTube por termo de pesquisa
 * @param {string} searchTerm - Termo de pesquisa
 * @returns {Promise<string|null>} - ID do vídeo encontrado ou null
 */
async function searchYoutubeVideo(searchTerm) {
	try {
		logger.info(`Buscando vídeo no YouTube: "${searchTerm}"`);
		const searchResults = await telemetry.withSpan(
			"youtube search",
			{
				attributes: {
					"ravena.youtube.search.source": "downloader",
					"ravena.youtube.search.limit": 1
				}
			},
			async (span) => {
				const res = await ytSearch.GetListByKeyword(searchTerm, false, 1);
				const count = res?.items?.length || 0;
				span.setAttribute("ravena.youtube.search.results", count);
				if (count === 0) {
					span.setAttributes({
						"app.outcome": "rejected",
						"app.reject.reason": "not_found"
					});
				}
				return res;
			}
		);

		if (searchResults && searchResults.items && searchResults.items.length > 0) {
			const videoId = searchResults.items[0].id;
			logger.info(`Vídeo encontrado: ${videoId}`);
			return videoId;
		}

		logger.warn("Nenhum vídeo encontrado para a pesquisa");
		return null;
	} catch (error) {
		logger.error("Erro ao buscar vídeo no YouTube:", error);
		return null;
	}
}

/**
 * Processa uma reação para download de vídeo/áudio do YouTube
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Mensagem
 * @param {string} emoji - Emoji da reação
 * @returns {Promise<boolean>} - True se a reação foi processada
 */
async function processYoutubeReaction(bot, message, emoji) {
	try {
		if (emoji !== "⏬" || !message.group) return false;

		// Obtém texto da mensagem original
		const messageText = message.type === "text" ? message.content : message.caption;
		if (!messageText) return false;

		// Verifica se tem URL do YouTube
		const videoId = extractYoutubeVideoId(messageText);
		if (!videoId) return false;

		logger.info(`Processando reação para download de vídeo: ${videoId}`);

		// Envia reação de processamento
		try {
			message.origin.react(process.env.LOADING_EMOJI ?? "⌛️");
		} catch (reactError) {
			logger.error("Erro ao reagir à mensagem:", reactError);
		}

		// Envia mensagem de confirmação
		const chatId = message.group ?? message.author;
		const processingMsg = new ReturnMessage({
			chatId,
			content: "Baixando vídeo do YouTube...",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});

		bot.sendReturnMessages(processingMsg);

		// Baixa como vídeo
		baixarVideoYoutube(videoId, message.author, true, async (error, result) => {
			if (error) {
				logger.error("Erro ao baixar vídeo:", error.message);

				const errorMsg = new ReturnMessage({
					chatId,
					content: `Erro ao baixar vídeo: ${error.message}`,
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});

				await bot.sendReturnMessages(errorMsg);

				// Reage com emoji de erro
				try {
					await message.origin.react("❌");
				} catch (reactError) {
					logger.error("Erro ao reagir à mensagem:", reactError);
				}
				return;
			}

			// Sempre disponibiliza o vídeo em alta qualidade no S3
			let s3Url = null;
			if (result?.arquivo && fsSync.existsSync(result.arquivo)) {
				try {
					const cleanFileName = path.basename(result.arquivo);
					const s3Key = `yt/${cleanFileName}`;
					await storageService.upload(fsSync.createReadStream(result.arquivo), s3Key, {
						bucket: storageService.bucketDownloads,
						mimetype: "video/mp4"
					});
					s3Url = await storageService.getPresignedUrl(s3Key, {
						bucket: storageService.bucketDownloads,
						shorten: true
					});
				} catch (s3Err) {
					logger.warn("Falha ao subir vídeo para S3 na reação do YouTube:", s3Err.message);
				}
			}

			try {
				// Cria objeto de mídia
				const media = await bot.createMedia(result.arquivo, "video/mp4");

				let caption = result.legenda;
				if (s3Url) {
					caption += `\n\n📥 *Vídeo em alta qualidade:* ${s3Url}`;
				}

				// Envia vídeo
				const videoMsg = new ReturnMessage({
					chatId,
					content: media,
					options: {
						caption,
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});

				await bot.sendReturnMessages(videoMsg);

				// Reage com emoji de sucesso
				try {
					await message.origin.react("✅");
				} catch (reactError) {
					logger.error("Erro ao reagir à mensagem:", reactError);
				}
			} catch (sendError) {
				logger.error("Erro ao enviar vídeo diretamente:", sendError);

				if (!s3Url && result?.arquivo && fsSync.existsSync(result.arquivo)) {
					try {
						const cleanFileName = path.basename(result.arquivo);
						const s3Key = `yt/${cleanFileName}`;
						await storageService.upload(fsSync.createReadStream(result.arquivo), s3Key, {
							bucket: storageService.bucketDownloads,
							mimetype: "video/mp4"
						});
						s3Url = await storageService.getPresignedUrl(s3Key, {
							bucket: storageService.bucketDownloads,
							shorten: true
						});
					} catch (s3Err) {
						logger.warn("Falha ao gerar link fallback no S3 para YouTube:", s3Err.message);
					}
				}

				const errorMsgContent = s3Url
					? `⚠️ O vídeo excedeu o limite do WhatsApp para envio direto!\n\n> 📥 *Baixe em alta qualidade aqui (válido por 6h):*\n${s3Url}`
					: "❌ Não consegui enviar o vídeo. Tenta de novo em instantes!";

				const errorMsg = new ReturnMessage({
					chatId,
					content: errorMsgContent,
					options: {
						quotedMessageId: message.origin.id._serialized,
						goReply: message.origin
					}
				});

				await bot.sendReturnMessages(errorMsg);

				// Reage com emoji indicativo
				try {
					await message.origin.react(s3Url ? "🔗" : "❌");
				} catch (reactError) {
					logger.error("Erro ao reagir à mensagem:", reactError);
				}
			}
		});

		return true;
	} catch (error) {
		logger.error("Erro ao processar reação para download de YouTube:", error);
		return false;
	}
}

// Fallback do recorte: quando --download-sections falha, baixa o arquivo
// completo (sem cache) e corta com ffmpeg. Recodifica para precisão no corte.
function cutMediaFile(inputPath, outputPath, resolved, kind) {
	return new Promise((resolve, reject) => {
		const cmd = ffmpeg(inputPath).setStartTime(resolved.start).setDuration(resolved.duration);
		if (kind === "audio") {
			cmd
				.audioCodec("libmp3lame")
				.format("mp3")
				.audioFrequency(44100)
				.audioChannels(2)
				.audioBitrate("128k");
		} else {
			cmd
				.videoCodec("libx264")
				.audioCodec("aac")
				.format("mp4")
				.outputOptions(["-movflags", "+faststart"]);
		}
		cmd
			.on("end", () => resolve(outputPath))
			.on("error", reject)
			.save(outputPath);
	});
}

async function baixarVideoYoutube(
	idVideo,
	dadosSolicitante,
	videoHD = true,
	callback,
	range = null
) {
	try {
		idVideo = idVideo.replace(/[^a-z0-9_-]/gi, "");
		const urlSafe = `https://www.youtube.com/watch?v=${idVideo}`;

		// Baixa video
		const hash = crypto.randomBytes(2).toString("hex");
		const nomeVideoTemp = `ytdlp-${hash}`; // ${dadosSolicitante}
		let destinoVideo = path.join(process.env.DL_FOLDER, `${nomeVideoTemp}_v.mp4`);
		logger.info(`[baixarVideoYoutube][${nomeVideoTemp}] Buscando info do video '${urlSafe}'`);

		// Pega dados primeiro
		videoCacheManager
			.getVideoInfoWithCache(urlSafe, {
				dumpSingleJson: true,
				...cookiesOption(),
				jsRuntimes: "node",
				remoteComponent: YT_REMOTE_COMPONENT
			})
			.then((videoInfo) => {
				const autorVideo = videoInfo.uploader;
				const tituloVideo = videoInfo.title;
				logger.info(
					`[baixarVideoYoutube][${nomeVideoTemp}] Info do video '${videoInfo.id}': ${tituloVideo}, ${autorVideo}, ${videoInfo.duration}s.\nFazendo download para ${destinoVideo}`
				);

				const resolvedRange = range ? resolveRangeAgainstDuration(range, videoInfo.duration) : null;
				if (videoInfo.duration > 60 * 60) {
					callback(
						new Error(`Atualmente, só consigo baixar vídeos/músicas de até 60 minutos.`),
						null
					);
				} else if (range && !resolvedRange) {
					callback(
						new Error("Esse intervalo está fora do vídeo. Tenta um início antes do fim do vídeo."),
						null
					);
				} else {
					const formatSelector = videoHD
						? "(bv*[height>=1080][vcodec~='^(avc|h264)']+ba) / (bv*[height>=1080]+ba) / (bv*[height>=720][vcodec~='^(avc|h264)']+ba) / (bv*[height>=720]+ba) / (bv*+ba/b)"
						: "(bv*[height>=720][vcodec~='^(avc|h264)']+ba) / (bv*[height>=720]+ba) / (bv*[vcodec~='^(avc|h264)']+ba) / (bv*+ba/b)";

					downloadWithRetry(urlSafe, {
						o: destinoVideo,
						f: formatSelector,
						remuxVideo: "mp4",
						audioFormat: "aac",
						ffmpegLocation: process.env.FFMPEG_PATH,
						...(resolvedRange
							? {
									downloadSections: `*${formatTimeForSection(resolvedRange.start)}-${formatTimeForSection(resolvedRange.end)}`
								}
							: {}),
						// Cookies via downloadWithRetry/cookiesOption() (info e mídia):
						// sem cookie o IP toma bot-wall/429.
						jsRuntimes: "node"
					})
						.then(async (output) => {
							if (output.fallbackFull && resolvedRange) {
								const fullPath = output.lastDownloadLocation || destinoVideo;
								if (!output.fromCache) {
									videoCacheManager.setLastDownloadLocation(urlSafe, fullPath, "video");
								}
								const cutPath = path.join(path.dirname(destinoVideo), `${nomeVideoTemp}_cut.mp4`);
								destinoVideo = await cutMediaFile(fullPath, cutPath, resolvedRange, "video");
							} else if (output.fromCache) {
								logger.info(`[baixarVideoYoutube][${nomeVideoTemp}] Estava em cache!`);
								destinoVideo = output.lastDownloadLocation;
							} else if (!resolvedRange) {
								logger.info(`[baixarVideoYoutube][${nomeVideoTemp}] Não tinha cache, setando...`);
								videoCacheManager.setLastDownloadLocation(urlSafe, destinoVideo, "video");
							}
							const resultado = {
								legenda: `[${autorVideo}] ${tituloVideo}`,
								arquivo: destinoVideo
							};
							logger.info(
								`[baixarMusicaYoutube][${nomeVideoTemp}] Resultado: ${JSON.stringify(resultado)}`
							);
							callback(null, resultado);
						})
						.catch((error) => {
							logger.error("Erro ao baixar vídeo do YouTube:", error);
							if (isAgeGateError(error)) {
								callback(
									new Error(
										`Esse vídeo tem restrição de idade (+18) e o YouTube exige login para tocar 😕`
									),
									null
								);
								return;
							}
							callback(new Error(`Não consegui baixar este vídeo 😭`), null);
						});
				}
			})
			.catch((error) => {
				logger.error("Erro ao obter info do vídeo do YouTube:", error);
				callback(error, null);
			});
	} catch (e) {
		callback(e, null);
	}
}

async function baixarMusicaYoutube(idVideo, dadosSolicitante, callback, range = null) {
	const hash = crypto.randomBytes(2).toString("hex");
	const nomeVideoTemp = `ytdlp-${hash}`;

	try {
		idVideo = idVideo.replace(/[^a-z0-9_-]/gi, "");
		const urlSafe = `https://www.youtube.com/watch?v=${idVideo}`;

		logger.info(`[baixarMusicaYoutube][${nomeVideoTemp}] Buscando info do video '${urlSafe}'`);

		videoCacheManager
			.getVideoInfoWithCache(urlSafe, {
				dumpSingleJson: true,
				...cookiesOption(),
				jsRuntimes: "node",
				remoteComponent: YT_REMOTE_COMPONENT
			})
			.then(async (videoInfo) => {
				const autorVideo = videoInfo.uploader;
				const tituloVideo = videoInfo.title;
				logger.info(
					`[baixarMusicaYoutube][${nomeVideoTemp}] Info do video '${videoInfo.id}': ${tituloVideo}, ${autorVideo}, ${videoInfo.duration}s.`
				);

				if (videoInfo.duration > 60 * 60) {
					return callback(
						new Error(`Atualmente, só consigo baixar músicas de até 60 minutos.`),
						null
					);
				}
				const resolvedRange = range ? resolveRangeAgainstDuration(range, videoInfo.duration) : null;
				if (range && !resolvedRange) {
					return callback(
						new Error("Esse intervalo está fora do vídeo. Tenta um início antes do fim do vídeo."),
						null
					);
				}

				const dlFolder = process.env.DL_FOLDER || path.join(__dirname, "..", "..", "downloads");
				const outputDir = path.join(dlFolder, "audios");
				await fs.mkdir(outputDir, { recursive: true });
				const outputFileName = `${crypto.randomUUID()}.mp3`;
				const destinoMp3 = path.join(outputDir, outputFileName);

				logger.info(`[baixarMusicaYoutube][${nomeVideoTemp}] Fazendo download do áudio...`);
				const downloadOptions = {
					o: destinoMp3,
					f: "ba",
					extractAudio: true,
					audioFormat: "mp3",
					ffmpegLocation: process.env.FFMPEG_PATH,
					...(resolvedRange
						? {
								downloadSections: `*${formatTimeForSection(resolvedRange.start)}-${formatTimeForSection(resolvedRange.end)}`
							}
						: {}),
					// Cookies via downloadWithRetry/cookiesOption() (info e mídia):
					// sem cookie o IP toma bot-wall/429.
					jsRuntimes: "node"
				};

				downloadWithRetry(urlSafe, downloadOptions, "audio")
					.then(async (output) => {
						let audioFilePath;

						if (output.fallbackFull && resolvedRange) {
							const fullPath = output.lastDownloadLocation || destinoMp3;
							if (!output.fromCache) {
								await videoCacheManager.setLastDownloadLocation(urlSafe, fullPath, "audio");
							}
							const cutPath = path.join(outputDir, `${crypto.randomUUID()}_cut.mp3`);
							audioFilePath = await cutMediaFile(fullPath, cutPath, resolvedRange, "audio");
						} else if (output.fromCache) {
							logger.info(
								`[baixarMusicaYoutube][${nomeVideoTemp}] Áudio estava em cache: ${output.lastDownloadLocation}`
							);
							audioFilePath = output.lastDownloadLocation;
						} else {
							logger.info(
								`[baixarMusicaYoutube][${nomeVideoTemp}] Áudio baixado e convertido para: ${destinoMp3}`
							);
							audioFilePath = destinoMp3;
							if (!resolvedRange) {
								await videoCacheManager.setLastDownloadLocation(urlSafe, audioFilePath, "audio");
							}
						}

						const resultado = { legenda: `[${autorVideo}] ${tituloVideo}`, arquivo: audioFilePath };
						logger.info(
							`[baixarMusicaYoutube][${nomeVideoTemp}] Resultado: ${JSON.stringify(resultado)}`
						);
						callback(null, resultado);
					})
					.catch((error) => {
						logger.error("Erro ao baixar áudio do YouTube:", error);
						if (isAgeGateError(error)) {
							callback(
								new Error(
									`Esse vídeo tem restrição de idade (+18) e o YouTube exige login para tocar 😕`
								),
								null
							);
							return;
						}
						callback(new Error(`Não consegui baixar este áudio 😭`), null);
					});
			})
			.catch((error) => {
				logger.error("Erro ao buscar informações do vídeo do YouTube:", error);
				callback(new Error(`Não consegui pegar informações sobre este vídeo 😭`), null);
			});
	} catch (e) {
		callback(e, null);
	}
}

/**
 * Comando para baixar vídeo do YouTube
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function ytCommand(bot, message, args, group) {
	// if (!message.group  && !bot.useTelegram) {
	//   try {
	//     await message.origin.react('🤷‍♂️');
	//   } catch (reactError) {
	//     logger.error('Erro ao reagir à mensagem:', reactError);
	//   }
	//   return false;
	// }

	const chatId = message.group ?? message.author;
	const returnMessages = [];

	// Intervalo opcional no fim dos args: !yt <link|busca> 1:00 2:00
	const trailing = extractTrailingTimeRange(args || []);
	if (trailing.error) {
		return new ReturnMessage({ chatId, content: trailing.error });
	}
	const timeRange = trailing.range;
	const effectiveArgs = trailing.rest;

	let input = undefined;
	if (effectiveArgs.length === 0) {
		const quotedMsg = await message.origin.getQuotedMessage();
		if (quotedMsg) {
			input = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body ?? undefined;
		}
	} else {
		input = effectiveArgs.join(" ");
	}

	if (!input) {
		logger.debug("Comando yt chamado sem argumentos e sem quotedMsg");
		return new ReturnMessage({
			chatId,
			content:
				"Manda um link do YouTube ou o que você quer buscar. Exemplo: *!yt https://youtu.be/...* ou *!yt despacito* 🎥",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}

	let videoId = null;
	const url = extractURLFromString(input);

	if (url) {
		videoId = extractYoutubeVideoId(url);
		if (!videoId) {
			return new ReturnMessage({
				chatId,
				content: "Ops! 😅 Esse comando só baixa vídeos do YouTube. 🎥",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}
	}

	// Se não for um link (videoId ainda é null), busca pelo termo
	if (!videoId) {
		logger.debug(`Buscando vídeo no YouTube: "${input}"`);

		bot.sendReturnMessages(
			new ReturnMessage({
				chatId,
				content: `🔍 Buscando: "${input}" no YouTube...`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			}),
			group
		);

		videoId = await searchYoutubeVideo(input);

		if (!videoId) {
			return new ReturnMessage({
				chatId,
				content: `❌ Não achei nenhum vídeo pra: "${input}"`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}
	}

	logger.debug(`Baixando vídeo: ${videoId}`);

	// Retorna as mensagens de processamento e deixa que o callback do baixarVideoYoutube
	// se encarregue de enviar o vídeo final ao usuário
	return new Promise((resolve) => {
		baixarVideoYoutube(
			videoId,
			message.author,
			true,
			async (error, result) => {
				if (error) {
					logger.error("Erro ao baixar vídeo:", error.message);

					const errorMsg = new ReturnMessage({
						chatId,
						content: `❌ Não consegui baixar o vídeo: ${error.message}`,
						options: {
							quotedMessageId: message.origin.id._serialized,
							goReply: message.origin
						}
					});

					await bot.sendReturnMessages(errorMsg, group);
					resolve(returnMessages);
					return;
				}

				// Sempre disponibiliza o vídeo em alta qualidade no S3
				let s3Url = null;
				if (result?.arquivo && fsSync.existsSync(result.arquivo)) {
					try {
						const cleanFileName = path.basename(result.arquivo);
						const s3Key = `yt/${cleanFileName}`;
						await storageService.upload(fsSync.createReadStream(result.arquivo), s3Key, {
							bucket: storageService.bucketDownloads,
							mimetype: "video/mp4"
						});
						s3Url = await storageService.getPresignedUrl(s3Key, {
							bucket: storageService.bucketDownloads,
							shorten: true
						});
					} catch (s3Err) {
						logger.warn("Falha ao subir vídeo para S3 no YoutubeDownloader:", s3Err.message);
					}
				}

				try {
					// Cria objeto de mídia
					const media = await bot.createMedia(result.arquivo, "video/mp4");

					// Envia vídeo
					let caption = result.legenda;
					if (s3Url) {
						caption += `\n\n📥 *Vídeo em alta qualidade:* ${s3Url}`;
					}
					const dicaAudio = `\n\n> *Dica:* Se você quiser apenas o áudio deste vídeo, responda esta mensagem com \`${bot.prefix}extractaudio\` (MP3) ou \`${bot.prefix}extractvoice\``;
					caption += dicaAudio;

					const videoMsg = new ReturnMessage({
						chatId,
						content: media,
						options: {
							caption,
							quotedMessageId: message.origin.id._serialized,
							goReply: message.origin
						}
					});

					await bot.sendReturnMessages(videoMsg, group);
					resolve(returnMessages);
				} catch (sendError) {
					logger.error("Erro ao enviar vídeo diretamente:", sendError);

					if (!s3Url && result?.arquivo && fsSync.existsSync(result.arquivo)) {
						try {
							const cleanFileName = path.basename(result.arquivo);
							const s3Key = `yt/${cleanFileName}`;
							await storageService.upload(fsSync.createReadStream(result.arquivo), s3Key, {
								bucket: storageService.bucketDownloads,
								mimetype: "video/mp4"
							});
							s3Url = await storageService.getPresignedUrl(s3Key, {
								bucket: storageService.bucketDownloads,
								shorten: true
							});
						} catch (s3Err) {
							logger.warn("Falha ao gerar link fallback no S3 para YouTube:", s3Err.message);
						}
					}

					const errorMsgContent = s3Url
						? `⚠️ O vídeo excedeu o limite do WhatsApp para envio direto!\n\n> 📥 *Baixe em alta qualidade aqui (válido por 6h):*\n${s3Url}`
						: "❌ Não consegui enviar o vídeo. Tenta de novo em instantes!";

					const errorMsg = new ReturnMessage({
						chatId,
						content: errorMsgContent,
						options: {
							quotedMessageId: message.origin.id._serialized,
							goReply: message.origin
						}
					});

					await bot.sendReturnMessages(errorMsg, group);
					resolve(returnMessages);
				}
			},
			timeRange
		);
	});
}

/**
 * Busca letras de música via LRCLib
 */
async function searchLyrics(query) {
	try {
		logger.info(`[srCommand] Buscando letra para: ${query}`);
		const response = await axios.get(`https://lrclib.net/api/search`, {
			params: { q: query },
			timeout: 10000
		});
		if (response.data && response.data.length > 0) {
			const bestMatch = response.data[0];
			return {
				title: bestMatch.trackName,
				artist: bestMatch.artistName,
				lyrics: bestMatch.plainLyrics || bestMatch.syncedLyrics
			};
		}
	} catch (error) {
		logger.error("[srCommand] Erro ao buscar letra:", error.message);
	}
	return null;
}

/**
 * Comando para baixar música do YouTube
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function srCommand(bot, message, args, group) {
	// if (!message.group && !bot.useTelegram) {
	//   try {
	//     await message.origin.react('🤷‍♂️');
	//   } catch (reactError) {
	//     logger.error('Erro ao reagir à mensagem:', reactError);
	//   }
	//   return false;
	// }

	const chatId = message.group ?? message.author;
	const returnMessages = [];

	// Intervalo opcional no fim dos args: !sr <link|busca> 1:00 2:00
	const trailing = extractTrailingTimeRange(args || []);
	if (trailing.error) {
		return new ReturnMessage({ chatId, content: trailing.error });
	}
	const timeRange = trailing.range;
	const effectiveArgs = trailing.rest;

	let input = undefined;
	if (effectiveArgs.length === 0) {
		const quotedMsg = await message.origin.getQuotedMessage();
		if (quotedMsg) {
			input = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body ?? undefined;
		}
	} else {
		input = effectiveArgs.join(" ");
	}

	if (!input) {
		logger.debug("Comando sr chamado sem argumentos e sem quotedMsg");
		return new ReturnMessage({
			chatId,
			content:
				"Manda um link do YouTube ou o nome da música pra buscar. Exemplo: *!sr https://youtu.be/...* ou *!sr despacito* 🎵",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}

	let videoId = null;
	const url = extractURLFromString(input);

	if (url) {
		videoId = extractYoutubeVideoId(url);
		if (!videoId) {
			return new ReturnMessage({
				chatId,
				content: "Ops! 😅 Esse comando só baixa áudio de vídeos do YouTube. 🎵",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}
	}

	// Se não for um link (videoId ainda é null), busca pelo termo
	if (!videoId) {
		logger.debug(`Buscando vídeo no YouTube: "${input}"`);

		bot.sendReturnMessages(
			new ReturnMessage({
				chatId,
				content: `🔍 Buscando: "${input}" no YouTube...`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			}),
			group
		);

		videoId = await searchYoutubeVideo(input);

		if (!videoId) {
			return new ReturnMessage({
				chatId,
				content: `❌ Não achei nada no YouTube pra: "${input}"`,
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}
	}

	logger.debug(`Baixando áudio: ${videoId}`);

	// Retorna as mensagens de processamento e deixa que o callback do baixarMusicaYoutube
	// se encarregue de enviar o áudio final ao usuário
	return new Promise((resolve) => {
		baixarMusicaYoutube(
			videoId,
			message.author,
			async (error, result) => {
				if (error) {
					logger.error("Erro ao baixar áudio:", error.message);

					const errorMsg = new ReturnMessage({
						chatId,
						content: `❌ Não consegui baixar o áudio: ${error.message}`,
						options: {
							quotedMessageId: message.origin.id._serialized,
							goReply: message.origin
						}
					});

					await bot.sendReturnMessages(errorMsg, group);
					resolve(returnMessages);
					return;
				}

				try {
					// Cria objeto de mídia
					const media = await bot.createMedia(result.arquivo, "audio/mp3");

					// Envia áudio
					const audioMsg = new ReturnMessage({
						chatId,
						content: media,
						options: {
							caption: result.legenda,
							quotedMessageId: message.origin.id._serialized,
							goReply: message.origin
						}
					});

					await bot.sendReturnMessages(audioMsg, group);

					resolve(returnMessages);
				} catch (sendError) {
					logger.error("Erro ao enviar áudio:", sendError);

					const errorMsg = new ReturnMessage({
						chatId,
						content: "❌ Não consegui enviar o áudio. Tenta de novo em instantes!"
					});

					await bot.sendReturnMessages(errorMsg, group);
					resolve(returnMessages);
				}
			},
			timeRange
		);
	});
}

/**
 * Comando para buscar letra de música
 * @param {WhatsAppBot} bot - Instância do bot
 * @param {Object} message - Dados da mensagem
 * @param {Array} args - Argumentos do comando
 * @param {Object} group - Dados do grupo
 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>} - ReturnMessage ou array de ReturnMessages
 */
async function lyricsCommand(bot, message, args, group) {
	const chatId = message.group ?? message.author;

	if (args.length === 0) {
		return new ReturnMessage({
			chatId,
			content: "Manda o nome da música pra buscar a letra.\nExemplo: `!letra Fear of the Dark` 🎶",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}

	const query = args.join(" ");

	bot.sendReturnMessages(
		new ReturnMessage({
			chatId,
			content: `🔍 Buscando letra para: "${query}"...`
		}),
		group
	);

	const lyricsData = await searchLyrics(query);

	if (!lyricsData) {
		return new ReturnMessage({
			chatId,
			content: `❌ Não achei a letra dessa música: "${query}".`,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}

	return new ReturnMessage({
		chatId,
		content: `🎶 *Letra:* ${lyricsData.title} - ${lyricsData.artist}\n\n${lyricsData.lyrics}`,
		options: {
			quotedMessageId: message.origin.id._serialized,
			goReply: message.origin
		}
	});
}

async function downloadsDisabledCommand(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	return new ReturnMessage({
		chatId,
		content:
			"⚠️ *Downloads temporariamente pausados!* ⚠️\n\nEssa função tá em manutenção rápida e volta já, já! ✨"
	});
}

const disableDownloads = process.env.DISABLE_DOWNLOADS && process.env.DISABLE_DOWNLOADS !== "false";

// Comandos utilizando a classe Command
const commands = [
	new Command({
		name: "yt",
		cooldown: 20,
		caseSensitive: false,
		description: "Baixa um vídeo do YouTube",
		category: "downloaders",
		reactions: disableDownloads
			? {
					before: null,
					after: "⚠️",
					error: "❌"
				}
			: {
					before: process.env.LOADING_EMOJI ?? "⌛️",
					after: "✅",
					error: "❌"
				},
		method: disableDownloads ? downloadsDisabledCommand : ytCommand
	}),

	new Command({
		name: "sr",
		cooldown: 20,
		caseSensitive: false,
		description: "Baixa uma música do YouTube (áudio do vídeo)",
		category: "downloaders",
		reactions: disableDownloads
			? {
					before: null,
					after: "⚠️",
					error: "❌"
				}
			: {
					before: process.env.LOADING_EMOJI ?? "⌛️",
					after: "✅",
					error: "❌"
				},
		method: disableDownloads ? downloadsDisabledCommand : srCommand
	}),

	new Command({
		name: "letra",
		cooldown: 20,
		caseSensitive: false,
		description: "Busca a letra de uma música",
		category: "downloaders",
		reactions: disableDownloads
			? {
					before: null,
					after: "⚠️",
					error: "❌"
				}
			: {
					before: process.env.LOADING_EMOJI ?? "⌛️",
					after: "🎶",
					error: "❌"
				},
		method: disableDownloads ? downloadsDisabledCommand : lyricsCommand
	})
];

// Registra os comandos sendo exportados
//logger.debug(`Exportando ${commands.length} comandos:`, { commands });

const helper = {
	about: "Download de vídeos e extração de áudio do YouTube e busca de letras de músicas",
	implementation:
		"Utiliza youtube-dl-exec, APIs de busca de letras e stream pipeline para processar mídias do YouTube",
	tags: "youtube,yt,musica,video,download,letras,audio",
	cmds: [
		{
			cmd: "!yt",
			desc: "Baixa um vídeo do YouTube em formato MP4",
			usage: [
				"!yt https://youtu.be/...",
				"!yt nome do video",
				"!yt https://youtu.be/... 1:00 2:00 (só o trecho de 1 a 2 min)",
				"!yt nome do video 1:00 (do 1 min até o fim)"
			],
			category: "downloaders"
		},
		{
			cmd: "!sr",
			desc: "Baixa o áudio de um vídeo do YouTube em formato MP3",
			usage: [
				"!sr https://youtu.be/...",
				"!sr nome da musica",
				"!sr https://youtu.be/... 0:50 0:59 (só o trecho de 50s a 59s)"
			],
			category: "downloaders"
		},
		{
			cmd: "!letra",
			desc: "Busca e exibe a letra de uma música",
			usage: ["!letra Bohemian Rhapsody", "!letra Legião Urbana Tempo Perdido"],
			category: "downloaders"
		}
	]
};

module.exports = {
	helper,
	commands,
	processYoutubeReaction,
	baixarVideoYoutube,
	baixarMusicaYoutube,
	extractYoutubeVideoId,
	searchYoutubeVideo,
	extractURLFromString,
	searchLyrics,
	__testables: {
		downloadWithRetry,
		isRetryableDownloadError,
		isAgeGateError,
		cookiesOption,
		cutMediaFile,
		YT_CLIENTS,
		YT_MAX_ATTEMPTS,
		YT_RETRY_DELAYS_MS,
		YT_REMOTE_COMPONENT
	}
};
