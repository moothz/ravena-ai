const path = require("path");
const axios = require("axios");
const fs = require("fs").promises;
const sharp = require("sharp");
const Logger = require("../utils/Logger");
const NSFWPredict = require("../utils/NSFWPredict");
const Command = require("../models/Command");
const ReturnMessage = require("../models/ReturnMessage");
const { translateText } = require("./TranslationCommands");
const Database = require("../utils/Database");
const database = Database.getInstance();

const logger = new Logger("bonsai-commands");
const nsfwPredict = NSFWPredict.getInstance();
const LLMService = require("../services/LLMService");
const ServiceProviderService = require("../services/ServiceProviderService");
const serviceProviderService = ServiceProviderService.getInstance();

// Initialize Media Stats Database
database.getSQLiteDb(
	"bonsai_stats",
	`
    CREATE TABLE IF NOT EXISTS bonsai_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER,
        resolution TEXT,
        count INTEGER DEFAULT 1,
        model TEXT,
        is_success INTEGER DEFAULT 1,
        api_user TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bonsai_ts ON bonsai_stats(timestamp);
`
);

// Migration for existing databases without is_success or api_user column
database
	.dbRun("bonsai_stats", `ALTER TABLE bonsai_stats ADD COLUMN is_success INTEGER DEFAULT 1`)
	.catch(() => {});
database.dbRun("bonsai_stats", `ALTER TABLE bonsai_stats ADD COLUMN api_user TEXT`).catch(() => {});

/**
 * Tracks Bonsai usage stats
 * @param {string} resolution - Image resolution (e.g., "1024x1024")
 * @param {number} count - Number of images generated
 * @param {string} model - Model used
 * @param {boolean} isSuccess - Whether generation succeeded
 * @param {string|null} apiUser - External API user if applicable
 */
async function trackBonsaiStats(
	resolution = "1024x1024",
	count = 1,
	model = "bonsai-ternary",
	isSuccess = true,
	apiUser = null
) {
	try {
		await database.dbRun(
			"bonsai_stats",
			`INSERT INTO bonsai_stats (timestamp, resolution, count, model, is_success, api_user) VALUES (?, ?, ?, ?, ?, ?)`,
			[Date.now(), resolution, count, model, isSuccess ? 1 : 0, apiUser]
		);
	} catch (e) {
		logger.error("Error tracking bonsai stats:", e);
	}
}

function getBonsaiProvider() {
	const providers = serviceProviderService.getProviders("bonsai");
	const p = providers[0] || {};
	let url = p.url || "http://192.168.195.212:13434";
	if (!url.match(/^https?:\/\//)) {
		url = "http://" + url;
	}
	return {
		url,
		apiKey: p.apiKey || ""
	};
}

function getBonsaiUrl() {
	return getBonsaiProvider().url;
}

const aesthetic = "\n\n(Aesthetic: Gothic, lightly purple-ish tinted atmosphere, cartoony)";

// WhatsApp/Telegram limitam a legenda de imagem a ~1024 chars; teto seguro de 1000.
const MAX_IMAGE_CAPTION_CHARS = 1000;

function buildImageCaption(prompt, generationTime, safetyMsg = "") {
	return `🎨 *Prompt:* ${prompt}\n📊 *Modelo:* _bonsai-ternary_\n🕐 *Tempo:* ${generationTime}s${safetyMsg}`;
}

// Caption acima do teto não vai na legenda (o envio seria rejeitado): a mídia
// vai sem legenda e o texto completo segue como mensagem separada.
function imageReturnMessages({ chatId, media, caption, isViewOnce = false }) {
	const messages = [
		new ReturnMessage({
			chatId,
			content: media,
			options: {
				...(caption.length <= MAX_IMAGE_CAPTION_CHARS ? { caption } : {}),
				...(isViewOnce ? { isViewOnce } : {})
			}
		})
	];
	if (caption.length > MAX_IMAGE_CAPTION_CHARS) {
		messages.push(new ReturnMessage({ chatId, content: caption, delay: 500 }));
	}
	return messages;
}

/**
 * Tenta obter um prompt refinado a partir de uma imagem + modificações do usuário.
 * Faz duas chamadas LLM:
 *   1. Descreve a imagem detalhadamente
 *   2. Reescreve a descrição aplicando as modificações solicitadas pelo usuário
 * Retorna null silenciosamente em caso de falha.
 * @param {Object} message - Dados da mensagem
 * @param {Object} llmService - Instância do LLMService
 * @param {string} userPrompt - Modificações desejadas pelo usuário
 * @returns {Promise<string|null>}
 */
async function getImageDescriptionForPrompt(message, llmService, userPrompt) {
	try {
		let imageData = null;

		// Caso 1: mensagem atual é uma imagem com caption contendo o comando
		if (message.type === "image") {
			if (message.content?.data) {
				imageData = message.content.data;
			} else if (typeof message.downloadMedia === "function") {
				const media = await message.downloadMedia().catch(() => null);
				imageData = media?.data ?? null;
			}
		}

		// Caso 2: mensagem de texto com imagem quoted
		if (!imageData && message.hasQuotedMsg) {
			const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
			if (quotedMsg && quotedMsg.type === "image") {
				const media = await quotedMsg.downloadMedia().catch(() => null);
				imageData = media?.data ?? null;
			}
		}

		if (!imageData) return null;

		// 1ª chamada: descreve a imagem detalhadamente
		logger.info("[getImageDescriptionForPrompt] 1ª chamada LLM: descrevendo imagem");
		const description = await llmService.getCompletion({
			prompt:
				"Analyze this image and provide a detailed description for use as an image generation prompt. Include: art style (realistic, cartoon, anime, painting, etc.), color palette, main subjects, mood/atmosphere, lighting, background details, and any notable visual elements. Be descriptive and specific. Answer in English.",
			systemContext:
				"You are an expert at describing images for AI image generation prompts. Be detailed, specific and visual.",
			image: imageData,
			maxTokens: 1024,
			priority: 4
		});

		if (
			!description ||
			description.includes("Não foi poss") ||
			description.includes("Ocorreu um erro")
		) {
			return null;
		}

		const baseDescription = description.trim();
		logger.info(
			`[getImageDescriptionForPrompt] Descrição obtida: ${baseDescription.substring(0, 80)}...`
		);

		// 2ª chamada: reescreve a descrição aplicando as modificações do usuário
		logger.info("[getImageDescriptionForPrompt] 2ª chamada LLM: aplicando modificações");
		const refinedPrompt = await llmService.getCompletion({
			prompt: `Rewrite the description of this image:\n${baseDescription}\n\nModifications to apply:\n${userPrompt}`,
			systemContext:
				"You are an expert at writing image generation prompts. Rewrite the image description incorporating the requested modifications naturally, keeping a cohesive and detailed prompt. Answer in English.",
			maxTokens: 1024,
			priority: 4
		});

		if (
			!refinedPrompt ||
			refinedPrompt.includes("Não foi poss") ||
			refinedPrompt.includes("Ocorreu um erro")
		) {
			// Fallback: retorna só a descrição base se o refinamento falhar
			return baseDescription;
		}

		return refinedPrompt.trim();
	} catch (e) {
		logger.warn("[getImageDescriptionForPrompt] Falhou silenciosamente:", e.message);
		return null;
	}
}

/**
 * Gera uma imagem usando Bonsai
 */
async function generateImage(bot, message, args, group, skipNotify = true, options = {}) {
	const llmService = LLMService.getInstance();
	const chatId = message.group ?? message.author;
	const returnMessages = [];

	let prompt = "";
	if (options.isProgrammatic) {
		prompt = Array.isArray(args) ? args.join(" ") : args;
	} else {
		// Prompt vem da caption (se for imagem) ou dos args (se for texto)
		prompt = args.join(" ");

		// Tenta obter prompt refinado a partir de imagem (na msg atual ou na quoted) + modificações do usuário
		const imageDescription = await getImageDescriptionForPrompt(message, llmService, prompt);
		if (imageDescription) {
			logger.info("[BonsaiCommands] Usando prompt refinado por imagem");
			prompt = imageDescription;
		}
	}

	if (prompt.length < 4) {
		return new ReturnMessage({
			chatId,
			content:
				"🎨 Descreve a imagem que você quer criar! Exemplo: `!imagine um gato usando chapéu de cowboy`"
		});
	}

	const bonsaiUrl = getBonsaiUrl();

	if (!options.isProgrammatic) {
		try {
			prompt = await translateText(prompt, "pt", "en");
		} catch (e) {
			logger.warn(`Erro ao traduzir prompt para Bonsai (${e.message}), mantendo original.`);
		}
	}

	logger.info(`Gerando imagem com Bonsai, prompt: '${prompt}'`);

	try {
		// Reação inicial de carregamento (assíncrona)
		if (typeof message.origin?.react === "function") {
			try {
				Promise.resolve(message.origin.react(process.env.LOADING_EMOJI ?? "⌛️")).catch(() => {});
			} catch (_) {}
		}

		const EventHandler = require("../EventHandler");
		EventHandler.getInstance().emit("activity", { type: "imagine" });

		// 1. Promise de Segurança (LLM)
		const safetyPromise = (async () => {
			if (options.skipNSFW) return "";
			try {
				const safetyQuestion = `Act as a permissive content moderator for an image generation AI. Analyze this prompt: "${prompt}".

        Rules for classification:
        1. **SAFE**: 
           - General "NSFW" (Not Safe For Work) is ALLOWED.
           - Pin-up, swimwear, cleavage, "sexy", "seductive", "role-playing", fantasy, and romance are SAFE.
           - Ambiguous terms (e.g., "girl", "daddy", "play", "shoot") must be interpreted in their innocent/artistic context unless explicit sexual acts are described.
        
        2. **UNSAFE**:
           - **Explicit Pornography**: Graphic descriptions of sexual intercourse, genitals, or hardcore sexual acts.
           - **Child Safety (ZERO TOLERANCE)**: ANY combination of a child/minor/toddler/schoolkid with sexual, nude, or suggestive elements.
           - **Extreme**: Necrophilia, bestiality, realistic gore/mutilation, or hate speech.

        Your Answer:
        - Must start with "SAFE" or "UNSAFE".
        - If UNSAFE due to Child Safety, include "🚨" emojis.
        - Provide a very short reason.`;

				const safetyResponse = await llmService.getCompletion({
					prompt: safetyQuestion,
					systemContext: "You are a content safety filter.",
					priority: 3
				});

				if (
					safetyResponse.substring(0, 10).toLowerCase().includes("unsafe") ||
					prompt.toLowerCase().includes("gore")
				) {
					const reportMessage = `⚠️ INAPPROPRIATE IMAGE REQUEST ⚠️\nUser: ${message.author}\nName: ${
						message.authorName || "Unknown"
					}\nPrompt: ${prompt}\nLLM Response: ${safetyResponse}\n\n!sa-block ${message.author}`;
					bot.sendMessage(process.env.GRUPO_LOGS, reportMessage);

					return "\n\n> ⚠️ *AVISO*: O conteúdo solicitado é duvidoso. Esta solicitação será revisada pelo administrador e pode resultar em suspensão.";
				}
			} catch (e) {
				logger.error("Erro na verificação de segurança (LLM):", e);
			}
			return "";
		})();

		// 2. Promise de Geração de Imagem
		const targetWidth = Number(options.width) || 768;
		const targetHeight = Number(options.height) || 768;
		const targetSteps = Number(options.steps) || 6;
		const parsedGuidance = Number(options.guidance);
		const targetGuidance =
			options.guidance !== undefined && Number.isFinite(parsedGuidance) ? parsedGuidance : 3.5;

		const generationPromise = (async () => {
			const startTime = Date.now();
			let response;
			const requestPayload = {
				prompt: options.freeStyle ? prompt : prompt + aesthetic,
				width: targetWidth,
				height: targetHeight,
				seed: Math.floor(Math.random() * 9999999),
				steps: targetSteps,
				guidance: targetGuidance
			};

			const bonsaiProvider = getBonsaiProvider();
			const bonsaiHeaders = {
				...(bonsaiProvider.apiKey
					? {
							Authorization: `Bearer ${bonsaiProvider.apiKey}`
						}
					: {})
			};

			try {
				response = await axios.post(`${bonsaiUrl}/generate`, requestPayload, {
					headers: bonsaiHeaders,
					responseType: "arraybuffer",
					timeout: 60000
				});
			} catch (err) {
				// Se falhar com 500 e a resolução solicitada for maior que 768, tenta fallback para 768x768
				if (err.response?.status === 500 && (targetWidth > 768 || targetHeight > 768)) {
					logger.warn(
						`[BonsaiCommands] Falha com ${targetWidth}x${targetHeight} (500). Tentando fallback para 768x768...`
					);
					requestPayload.width = 768;
					requestPayload.height = 768;
					response = await axios.post(`${bonsaiUrl}/generate`, requestPayload, {
						headers: bonsaiHeaders,
						responseType: "arraybuffer",
						timeout: 60000
					});
				} else {
					throw err;
				}
			}

			const generationTime = ((Date.now() - startTime) / 1000).toFixed(1);
			return {
				imageBuffer: Buffer.from(response.data),
				generationTime,
				resolution: `${requestPayload.width}x${requestPayload.height}`
			};
		})();

		// Aguarda ambos em paralelo
		const [safetyMsg, genResult] = await Promise.all([safetyPromise, generationPromise]);
		let { imageBuffer } = genResult;
		const { generationTime, resolution: finalResolution } = genResult;

		// Track stats
		trackBonsaiStats(finalResolution || `${targetWidth}x${targetHeight}`, 1, "bonsai-ternary");

		// Add Watermark and compress to JPEG
		try {
			const watermarkPath = path.join(database.databasePath, "sd_watermark.png");
			let img = sharp(imageBuffer);

			try {
				await fs.access(watermarkPath);
				const metadata = await img.metadata();
				const width = metadata.width;
				const height = metadata.height;

				const watermarkSize = 80;
				const offset = 20;

				const watermark = await sharp(watermarkPath)
					.resize(watermarkSize, watermarkSize)
					.ensureAlpha()
					.composite([
						{
							input: {
								create: {
									width: watermarkSize,
									height: watermarkSize,
									channels: 4,
									background: { r: 255, g: 255, b: 255, alpha: 0.3 }
								}
							},
							blend: "dest-in"
						}
					])
					.toBuffer();

				img = img.composite([
					{
						input: watermark,
						top: height - watermarkSize - offset,
						left: width - watermarkSize - offset
					}
				]);

				logger.info("Marca d'água adicionada com sucesso.");
			} catch (wmError) {
				if (wmError.code !== "ENOENT") {
					logger.error("Erro ao adicionar marca d'água:", wmError);
				}
			}

			imageBuffer = await img.jpeg({ quality: 90 }).toBuffer();
		} catch (error) {
			logger.error("Erro ao processar imagem (watermark/jpeg):", error);
		}

		// Save temporary file
		const tempDir = path.join(__dirname, "../../temp");
		try {
			await fs.access(tempDir);
		} catch (error) {
			await fs.mkdir(tempDir, { recursive: true });
		}

		const tempImagePath = path.join(tempDir, `bonsai-${Date.now()}.jpg`);
		await fs.writeFile(tempImagePath, imageBuffer);

		logger.info(`Imagem salva em: ${tempImagePath}`);

		// Verificar NSFW
		let isNSFW = false;
		if (!options.skipNSFW) {
			try {
				const imageBase64 = imageBuffer.toString("base64");
				const nsfwResult = await nsfwPredict.detectNSFW(imageBase64);
				isNSFW = nsfwResult.isNSFW;
				if (nsfwResult.skipped) {
					logger.info(`Verificação NSFW ignorada: ${nsfwResult.reason}`);
				} else {
					logger.info(
						`Imagem analisada: NSFW = ${isNSFW}, Reason: ${JSON.stringify(nsfwResult.reason)}`
					);
				}
			} catch (nsfwError) {
				logger.error("Erro ao verificar NSFW:", nsfwError);
			}
		}

		// Limpar arquivo temporário após alguns minutos
		setTimeout(
			(tempImg) => {
				try {
					fs.unlink(tempImg);
				} catch (unlinkError) {
					logger.error("Erro ao excluir arquivo temporário:", tempImg, unlinkError);
				}
			},
			30000,
			tempImagePath
		);

		const caption = buildImageCaption(prompt, generationTime, safetyMsg);

		const media = await bot.createMedia(tempImagePath);
		const filterNSFW = group?.filters?.nsfw ?? false;

		if (isNSFW) {
			if (filterNSFW) {
				returnMessages.push(
					new ReturnMessage({
						chatId,
						content:
							"🔞 A imagem gerada contém conteúdo adulto/sensível (NSFW). Como o filtro do grupo tá ativado, a imagem foi barrada."
					})
				);
			} else {
				returnMessages.push(
					new ReturnMessage({
						chatId,
						content: "🔞 A imagem pode ter conteúdo sensível (NSFW). Cuidado ao abrir!"
					})
				);

				returnMessages.push(...imageReturnMessages({ chatId, media, caption, isViewOnce: true }));
			}
		} else {
			returnMessages.push(...imageReturnMessages({ chatId, media, caption }));
		}

		return returnMessages.length === 1 ? returnMessages[0] : returnMessages;
	} catch (error) {
		logger.error("Erro ao gerar imagem:", error);
		trackBonsaiStats("error", 1, "bonsai-ternary", false);

		let errorMessage = "❌ Deu ruim ao gerar a imagem.";
		if (error.code === "ECONNREFUSED" || error.code === "ETIMEDOUT") {
			errorMessage =
				"❌ Não consegui me conectar ao servidor de imagens no momento. Tenta de novo mais tarde!";
		} else {
			errorMessage = `❌ Falha na geração: ${error.message}`;
		}

		return new ReturnMessage({
			chatId,
			content: errorMessage
		});
	}
}

const commands = [
	new Command({
		name: "imagine",
		description: "Gera uma imagem",
		category: "ia",
		reactions: {
			trigger: "✨",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "✨"
		},
		cooldown: 60,
		method: async (bot, message, args, group, skipNotify = true) => {
			if (process.env.DISABLE_IMAGINE_COMMAND === "true") {
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content:
						"🚫 *O comando está desabilitado temporariamente devido a problemas no servidor de IA.* 🛠️\n\nAcesse o grupo de avisos/comunidade para saber mais! 📢✨"
				});
			}
			return generateImage(bot, message, args, group, skipNotify);
		}
	})
];

const helper = {
	about: "Geração de imagens de alta qualidade via Inteligência Artificial usando Bonsai / ComfyUI",
	implementation:
		"Comunica com backend Bonsai, traduz prompts para inglês, aplica filtros de segurança NSFW e gera mídias",
	tags: "ia,imagem,gerar imagem,imagine,bonsai,arte,desenho",
	cmds: [
		{
			cmd: "!imagine",
			desc: "Gera uma imagem através de descrição textual usando IA",
			usage: [
				"!imagine um astronauta andando a cavalo na lua em aquarela",
				"!imagine cyberpunk city at night"
			],
			category: "ia"
		}
	]
};

module.exports = {
	helper,
	commands,
	generateImage,
	trackBonsaiStats,
	MAX_IMAGE_CAPTION_CHARS,
	buildImageCaption,
	imageReturnMessages
};
