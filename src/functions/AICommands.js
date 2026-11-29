const path = require("path");
const fs = require("fs").promises;
const Logger = require("../utils/Logger");
const { getRecentMessages, formatMessagesForPrompt, storeMessage } = require("./SummaryCommands");
const LLMService = require("../services/LLMService");
const LayaService = require("../services/LayaService");
const ServiceProviderService = require("../services/ServiceProviderService");
const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");
const Database = require("../utils/Database");
const { extractFrames } = require("../utils/Conversions");
const ProfilePictureHelper = require("../utils/ProfilePictureHelper");
const PhoneUtils = require("../utils/PhoneUtils");

const logger = new Logger("ai-commands");

const llmService = LLMService.getInstance();
const database = Database.getInstance();

function getForbiddenPhoneSuffix() {
	const firstAdmin = (process.env.SUPER_ADMINS || "")
		.split(",")[0]
		.replace(/@.*$/, "")
		.replace(/\D/g, "");
	return firstAdmin.length >= 8 ? firstAdmin.slice(-8) : "";
}

const classifyQuestionSchema = {
	type: "json_schema",
	json_schema: {
		name: "classify_schema",
		schema: {
			type: "object",
			properties: {
				classification: {
					type: "string",
					enum: ["general", "group", "bot", "command"]
				},
				command: {
					type: "string"
				},
				args: {
					type: "string"
				}
			},
			required: ["classification"]
		}
	}
};

/**
 * Helper to get command lists formatted for the prompt
 */
async function getCommandLists(bot, group = null) {
	const fixedCommands = bot.eventHandler?.commandHandler?.fixedCommands?.getAllCommands() || [];
	const managementCommands =
		bot.eventHandler?.commandHandler?.management?.getManagementCommands() || {};

	let cmdSimpleList = "";
	let cmdGerenciaSimplesList = "";

	const prefix = group && group.prefix !== undefined ? group.prefix : bot.prefix;
	const mutedCategories =
		group && Array.isArray(group.mutedCategories) ? group.mutedCategories : [];
	const mutedCommands = group && Array.isArray(group.mutedCommands) ? group.mutedCommands : [];

	for (const cmd of fixedCommands) {
		// Filter by category
		if (cmd.category && mutedCategories.includes(cmd.category.toLowerCase())) {
			continue;
		}

		// Filter by muted commands
		if (mutedCommands.includes(cmd.name)) {
			continue;
		}

		if (
			cmd.description &&
			cmd.description.length > 0 &&
			!cmd.description.toLowerCase().includes("alias") &&
			!cmd.hidden
		) {
			const usage = cmd.usage ? ` | Uso: ${cmd.usage}` : "";
			cmdSimpleList += `- ${prefix}${cmd.name}: ${cmd.description}${usage}\n`;
		}
	}
	for (const cmd in managementCommands) {
		const desc = managementCommands[cmd].description;
		cmdGerenciaSimplesList += `- ${prefix}g-${cmd}: ${desc}\n`;
	}

	// Inclui comandos personalizados se for um grupo
	if (group && group.id && bot.eventHandler?.commandHandler) {
		let customCommands = bot.eventHandler.commandHandler.customCommands?.[group.id];
		if (
			!customCommands &&
			typeof bot.eventHandler.commandHandler.loadCustomCommandsForGroup === "function"
		) {
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id).catch(() => {});
			customCommands = bot.eventHandler.commandHandler.customCommands?.[group.id];
		}

		if (Array.isArray(customCommands)) {
			const validCustomCmds = customCommands.filter((cmd) => {
				if (!cmd || !cmd.active || cmd.deleted || !cmd.startsWith || !cmd.startsWith.trim()) {
					return false;
				}
				if (cmd.category && mutedCategories.includes(cmd.category.toLowerCase())) {
					return false;
				}
				if (mutedCommands.includes(cmd.startsWith)) {
					return false;
				}
				return true;
			});

			// Ordena por contagem de uso e último uso (prioriza mais relevantes)
			validCustomCmds.sort(
				(a, b) => (b.count || 0) - (a.count || 0) || (b.lastUsed || 0) - (a.lastUsed || 0)
			);
			const customToInclude = validCustomCmds.slice(0, 150);

			if (customToInclude.length > 0) {
				cmdSimpleList += `\n### Comandos Personalizados do Grupo:\n`;
				for (const cmd of customToInclude) {
					let desc = "";
					if (cmd.description && typeof cmd.description === "string" && cmd.description.trim()) {
						desc = cmd.description.trim();
					} else if (Array.isArray(cmd.responses) && cmd.responses.length > 0) {
						const firstResp = typeof cmd.responses[0] === "string" ? cmd.responses[0] : "";
						const cleanResp = firstResp
							.replace(/\{[^}]+\}/g, "")
							.replace(/\s+/g, " ")
							.trim();
						desc = cleanResp
							? cleanResp.length > 80
								? cleanResp.substring(0, 77) + "..."
								: cleanResp
							: "Comando personalizado do grupo";
					} else {
						desc = "Comando personalizado do grupo";
					}
					cmdSimpleList += `- ${prefix}${cmd.startsWith}: ${desc}\n`;
				}
			}
		}
	}

	return { cmdSimpleList, cmdGerenciaSimplesList };
}

/**
 * Converte o texto da lista de comandos em dicionário de critérios para o Laya
 * @param {string} commandList
 * @returns {Object}
 */
function parseCommandListToCriteria(commandList) {
	const criteria = {};
	if (!commandList || typeof commandList !== "string") return criteria;

	const lines = commandList.split("\n");
	for (const line of lines) {
		const match = line.match(/^-\s*!?(?:g-)?([a-zA-Z0-9_-]+):\s*(.+)$/);
		if (match) {
			const cmdName = match[1].toLowerCase();
			const cmdDesc = match[2].trim();
			criteria[cmdName] = cmdDesc.length > 200 ? cmdDesc.substring(0, 197) + "..." : cmdDesc;
		}
	}
	return criteria;
}

/**
 * Classifies the user's request using Laya (primary) and LLM (fallback)
 */
async function classifyRequest(question, commandList, ctxContent, hasMedia) {
	// 1. CLASSIFICAÇÃO PRIMÁRIA VIA LAYA (System One - sub-10ms)
	const layaService = LayaService.getInstance();
	if (layaService.isEnabled()) {
		try {
			const commandsCriteria = parseCommandListToCriteria(commandList);
			let layaInstructions =
				"Determine se a mensagem é para executar um comando do bot ou apenas conversa geral.";
			if (hasMedia) {
				layaInstructions +=
					" O usuário anexou imagem/vídeo. Se pedir para criar figurinha ou transformar a mídia, classifique o comando de figurinha correspondente (ex: fig, sticker). Se for pergunta sobre a mídia, classifique como conversa.";
			}

			const layaResult = await layaService.classifyIntent(question, commandsCriteria, {
				instructions: layaInstructions,
				minConfidence: 0.45
			});

			if (layaResult && layaResult.classification) {
				logger.info(
					`[classifyRequest][laya] "${question.substring(0, 60)}" -> ${layaResult.classification}${layaResult.command ? ` (!${layaResult.command})` : ""} (${(layaResult.confidence * 100).toFixed(1)}%)`
				);
				return {
					classification: layaResult.classification,
					command: layaResult.command || undefined,
					args: layaResult.args || ""
				};
			}
		} catch (layaErr) {
			logger.warn(`[classifyRequest] Laya falhou, caindo para fallback LLM: ${layaErr.message}`);
		}
	}

	// 2. FALLBACK VIA LLM (Caso Laya esteja desabilitado ou falhe)
	let mediaContext = "";
	if (hasMedia) {
		mediaContext =
			"\n\n[IMPORTANT]: The user HAS ATTACHED an image or video to this message.\nIf the user is asking to modify, stickerize, or perform an action ON the image, classify as 'command' and identify the appropriate command (e.g., sticker).\nIf the user is asking a question ABOUT the image content (e.g., 'what is in this image?'), classify as 'bot' or 'general' so it can be analyzed.";
	}

	const prompt = `Classify the user's intent to determine how the bot should respond.

User Request: "${question}"
${mediaContext}

### Classification Rules:
1. **"general" (DEFAULT/CATCH-ALL)**: 
   - User wants to KNOW something or ANALYZE something.
   - Any question about real-world facts, finance (stocks, funds, banks), news, weather, calculations, or general knowledge.
   - Any request to "analyze", "describe", "explain", "read", or "summarize" an image/video/text.
   - Even if the request contains keywords found in commands (e.g., "gold", "money", "fish"), if the intent is a QUESTION, it is "general".
   - Example: "how much is gold?", "analyze this image", "who is the president?", "o fundo MM Ouro oscilou quanto?".

2. **"command" (FUNCTIONAL TOOLS & GROUP CUSTOM COMMANDS)**:
   - User wants to DO something using a specific bot feature/utility, OR is asking for information covered by a custom command of the group (e.g., group pix, social links, rules, custom responses).
   - The intent must explicitly or closely match the action or information described in "Available Commands".
   - If a custom command of the group directly answers the question (e.g., "qual o pix?", "qual o discord?", "regras do grupo", "link do insta"), classify as 'command' and identify that command.
   - MUST be a functional request or direct match to an available command.
   - Be ((STRICT)): don't trigger game or action tools (like !pescar) for general questions about those topics.
   - If no specific command matches or if you aren't sure, ALWAYS classify as "general". NEVER classify as "command" with command "none" or empty.

3. **"bot"**: 
   - Questions about the bot's identity, status, or how to use it (e.g., "who made you?", "what can you do?", "how to create this command", "how to configure feature", "help").

4. **"group"**: 
   - Questions specifically about the current chat members or group dynamics (e.g., "who talks the most?", "is @user here?").

### Available Commands:
${commandList}

### Context:
${ctxContent.substring(0, 500)}...

Return JSON: {"classification": "...", "command": "...", "args": "..."}
`;

	try {
		const response = await llmService.getCompletion({
			prompt,
			response_format: classifyQuestionSchema,
			temperature: 0.1,
			systemContext: "You are an intent classifier for a WhatsApp bot.",
			priority: 5
		});

		try {
			const parsed = typeof response === "string" ? JSON.parse(response) : response;
			const rawCmd = parsed?.command
				? parsed.command
						.replace(/^[!/.]/, "")
						.replace(/['"]/g, "")
						.trim()
						.toLowerCase()
				: "";
			const isNoneCmd =
				!rawCmd ||
				rawCmd === "none" ||
				rawCmd === "null" ||
				rawCmd === "undefined" ||
				rawCmd === "nenhum" ||
				rawCmd === "nao" ||
				rawCmd === "não" ||
				rawCmd === "n/a";

			if (parsed?.classification === "command" && isNoneCmd) {
				parsed.classification = "general";
				delete parsed.command;
			}
			if (parsed?.classification === "none") {
				parsed.classification = "general";
			}

			if (parsed?.classification === "command") {
				logger.debug(
					`[classifyRequest][command] "${question.substring(0, 100)}" -> "!${parsed.command} ${parsed.args}"`
				);
			}
			return parsed;
		} catch (e) {
			logger.warn("[classifyRequest] Failed to parse JSON, defaulting to general", response);
			return { classification: "general" };
		}
	} catch (e) {
		logger.error("[classifyRequest] Error classifying", e);
		return { classification: "general" };
	}
}

/**
 * Handles the "command" classification
 */
async function handleCommandInvocation(classification, bot, message, group) {
	const cmdName = classification.command
		?.replace(/^[!/.]/, "")
		.replace(/['"]/g, "")
		.trim();
	const argsStr = classification.args || "";
	const args = argsStr.split(" ").filter((a) => a.length > 0);

	const lowerCmdName = cmdName?.toLowerCase();
	if (
		!lowerCmdName ||
		lowerCmdName === "none" ||
		lowerCmdName === "null" ||
		lowerCmdName === "undefined" ||
		lowerCmdName === "nenhum" ||
		lowerCmdName === "nao" ||
		lowerCmdName === "não" ||
		lowerCmdName === "n/a"
	) {
		return null;
	}

	// Try to find the fixed command first
	const fixedCmd = bot.eventHandler?.commandHandler?.fixedCommands?.getCommand(cmdName);

	if (fixedCmd) {
		try {
			logger.info(`[AICommand] Auto-invoking command: ${cmdName} with args: ${args}`);

			// Hijack the message object
			const fullCommandString = `!${cmdName} ${argsStr}`.trim();

			// We need to be careful not to mutate the original message permanently if it's used elsewhere,
			// but for this flow it's likely fine.
			// Check if it's a media message to decide where to put the command string
			if (message.type === "image" || message.type === "video" || message.hasMedia) {
				message.caption = fullCommandString;
			} else {
				message.body = fullCommandString;
				message.content = fullCommandString;
			}

			const result = await fixedCmd.execute(bot, message, args, group);
			const introText = `> 🤖 Usando comando !${cmdName}${argsStr ? " " + argsStr : ""}`;
			const introMessage = new ReturnMessage({
				chatId: message.group ?? message.author,
				content: introText,
				options: { quotedMessageId: message.origin.id._serialized }
			});

			// Case 1: Result is an Array of ReturnMessages

			if (Array.isArray(result)) {
				return [introMessage, ...result];
			}

			// Case 2: Result is a single ReturnMessage
			if (result instanceof ReturnMessage) {
				// Stickers don't show text, so always send separate notification

				if (result.options?.sendMediaAsSticker) {
					return [introMessage, result];
				}

				if (typeof result.options?.caption === "string") {
					const currentCaption = result.options.caption.trim();
					result.options.caption = currentCaption ? `${introText}\n\n${currentCaption}` : introText;
					return result;
				}

				// If it's a text message or we can merge into content
				if (typeof result.content === "string") {
					const currentContent = result.content.trim();
					result.content = currentContent ? `${introText}\n\n${currentContent}` : introText;
					return result;
				}

				// Fallback if content isn't a string or complex object

				return [introMessage, result];
			}

			// Case 3: Result is a string (simple text response)
			if (typeof result === "string") {
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content: `${introText}\n\n${result}`,
					options: { quotedMessageId: message.origin.id._serialized }
				});
			}

			// Case 4: No result or unknown type
			return introMessage;
		} catch (e) {
			logger.error(`[AICommand] Error auto-invoking command ${cmdName}`, e);
			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: `Tentei executar o comando !${cmdName}, mas ocorreu um erro: ${e.message}`,
				options: { quotedMessageId: message.origin.id._serialized }
			});
		}
	}

	// Try to find custom command if this is a group
	if (group && group.id && bot.eventHandler?.commandHandler) {
		const commandHandler = bot.eventHandler.commandHandler;
		const customCommands = commandHandler.customCommands?.[group.id] || [];
		const matchResult = commandHandler.findCustomCommand(cmdName, customCommands, args);

		if (matchResult) {
			const { customCommand, newArgs } = matchResult;
			try {
				logger.info(
					`[AICommand] Auto-invoking custom command: ${customCommand.startsWith} with args: ${newArgs}`
				);

				// Verifica cooldown
				const userKey = commandHandler.getLimitUserKey(bot, message);
				const cooldownCheckCmd = {
					name: customCommand.startsWith,
					cooldown: customCommand.cooldown ?? 0,
					cooldownGrupo: customCommand.cooldownGrupo ?? false
				};
				const cooldownInfo = await commandHandler.checkCooldown(
					cooldownCheckCmd,
					message.group ?? message.author,
					bot,
					userKey
				);
				if (cooldownInfo.inCooldown) {
					return new ReturnMessage({
						chatId: message.group ?? message.author,
						content: `O comando personalizado *!${customCommand.startsWith}* está em cooldown, aguarde ${cooldownInfo.formattedTime} para usar novamente.`,
						options: { quotedMessageId: message.origin.id._serialized }
					});
				}

				// Prepara mensagem para o comando customizado
				const fullCommandString = `!${customCommand.startsWith} ${newArgs.join(" ")}`.trim();
				if (message.type === "image" || message.type === "video" || message.hasMedia) {
					message.caption = fullCommandString;
				} else {
					message.body = fullCommandString;
					message.content = fullCommandString;
				}

				// Executa com silent: true para não disparar mensagens duplicadas no executeCustomCommand
				const result = await commandHandler.executeCustomCommand(
					bot,
					message,
					customCommand,
					newArgs,
					group,
					true
				);

				// Se o comando possui reação definida, aplica à mensagem original
				if (customCommand.react) {
					try {
						await message.origin.react(customCommand.react);
					} catch (reactErr) {
						// Ignora erro de reação
					}
				}

				const introText = `> 🤖 Usando comando !${customCommand.startsWith}${newArgs.length > 0 ? " " + newArgs.join(" ") : ""}`;
				const introMessage = new ReturnMessage({
					chatId: message.group ?? message.author,
					content: introText,
					options: { quotedMessageId: message.origin.id._serialized }
				});

				// Case 1: Result is an Array of ReturnMessages
				if (Array.isArray(result)) {
					return [introMessage, ...result];
				}

				// Case 2: Result is a single ReturnMessage
				if (result instanceof ReturnMessage) {
					if (result.options?.sendMediaAsSticker) {
						return [introMessage, result];
					}

					if (typeof result.options?.caption === "string") {
						const currentCaption = result.options.caption.trim();
						result.options.caption = currentCaption
							? `${introText}\n\n${currentCaption}`
							: introText;
						return result;
					}

					if (typeof result.content === "string") {
						const currentContent = result.content.trim();
						result.content = currentContent ? `${introText}\n\n${currentContent}` : introText;
						return result;
					}

					return [introMessage, result];
				}

				// Case 3: Result is a string
				if (typeof result === "string") {
					return new ReturnMessage({
						chatId: message.group ?? message.author,
						content: `${introText}\n\n${result}`,
						options: { quotedMessageId: message.origin.id._serialized }
					});
				}

				// Case 4: Sem resultado retornado
				return introMessage;
			} catch (e) {
				logger.error(
					`[AICommand] Error auto-invoking custom command ${customCommand.startsWith}`,
					e
				);
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content: `Tentei executar o comando personalizado !${customCommand.startsWith}, mas ocorreu um erro: ${e.message}`,
					options: { quotedMessageId: message.origin.id._serialized }
				});
			}
		}
	}

	return new ReturnMessage({
		chatId: message.group ?? message.author,
		content: `Entendi que você quer usar o comando "${cmdName}", mas não consegui encontrá-lo ou executá-lo.`,
		options: { quotedMessageId: message.origin.id._serialized }
	});
}

/**
 * Main AI Command function
 */
async function aiCommand(bot, message, args, group) {
	const chatId = message.group ?? message.author;
	const database = Database.getInstance();

	// 1. Get Base Context and Lists
	let baseCtxContent;
	if (bot.aiPersonality && bot.aiPersonality.trim().length > 0) {
		baseCtxContent = bot.aiPersonality;
	} else {
		const ctxPath = path.join(database.databasePath, "textos", "llm_context.txt");
		baseCtxContent = (await fs.readFile(ctxPath, "utf8")) || "";
	}
	const botCtxPath = path.join(database.databasePath, "textos", "llm_bot_context.txt");
	let botCtxContent = (await fs.readFile(botCtxPath, "utf8")) || "";
	const activeModel = ServiceProviderService.getInstance()
		.getProviders("llm")
		.find((p) => p?.model)?.model;
	if (activeModel) {
		botCtxContent += `\nModelo de IA atual: ${activeModel}`;
	}

	const { cmdSimpleList, cmdGerenciaSimplesList } = await getCommandLists(bot, group);

	// 2. Prepare Question/Prompt
	let question = args.length > 0 ? args.join(" ") : (message.caption ?? message.content);
	const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
	if (quotedMsg && !message.originReaction) {
		const quotedText = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body;
		if (quotedText && quotedText.length > 10) {
			question += `\n\nContexto da mensagem respondida: ${quotedText}`;
		}
	}

	// 2.1. Identifica os JIDs do bot para não confundi-lo com usuário mencionado
	const botJids = [bot.id, bot.phoneNumber, bot.client?.info?.wid?._serialized].filter(Boolean);
	if (bot.phoneNumber) {
		botJids.push(...PhoneUtils.getPhoneVariants(bot.phoneNumber));
	}
	if (bot.myLid) {
		botJids.push(bot.myLid);
	}

	if (
		message.group &&
		typeof bot.getChatDetails === "function" &&
		typeof bot.getLidFromPn === "function"
	) {
		try {
			const chatInfo = await bot.getChatDetails(message.group);
			const botLid = bot.getLidFromPn(bot.phoneNumber || "", chatInfo);
			if (botLid) botJids.push(botLid);
		} catch (e) {
			// Ignora erro ao obter LID
		}
	}

	// 2.2. Substitui IDs numéricos (@123123...) pelo nome ou apelido configurado da pessoa
	if (question && typeof question === "string") {
		try {
			question = await ProfilePictureHelper.replaceMentionIdsWithNames(
				question,
				message,
				group,
				bot,
				botJids
			);
		} catch (replaceErr) {
			logger.debug(`[aiCommand] Erro ao substituir nomes das menções: ${replaceErr.message}`);
		}
	}

	// 3. Check for Media (direct or from quoted message)
	const { media: extractedMedia, hadQuoted, quotedHadMedia } = await getMediaFromMessage(message);
	let media = extractedMedia;

	// 3.1. Fallback: Se não há mídia, tenta buscar foto de perfil de outro usuário mencionado
	if (!media) {
		try {
			const otherMentions = ProfilePictureHelper.extractMentions(message, botJids);
			if (otherMentions.length > 0) {
				const profileMedia = await ProfilePictureHelper.fetchFirstValidProfilePicture(
					bot,
					otherMentions
				);
				if (profileMedia && profileMedia.data) {
					media = profileMedia;
					logger.debug(
						`[aiCommand] Anexando foto de perfil de usuário mencionado como imagem de entrada para IA`
					);
				}
			}
		} catch (profileErr) {
			logger.debug(
				`[aiCommand] Falha silenciosa ao obter foto de perfil de menção: ${profileErr.message}`
			);
		}
	}

	// Validation: No media and short question
	if (!media && question.length < 5) {
		if (bot.pvAI) {
			const greetingPath = path.join(database.databasePath, "textos", "bot-greeting.txt");
			const greetingContent =
				(await fs.readFile(greetingPath, "utf8")) ?? `Oi, eu sou ${bot.nomeExibir || "ravenabot"}!`;
			return new ReturnMessage({
				chatId,
				content: greetingContent,
				reaction: "👋",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		} else {
			return new ReturnMessage({
				chatId,
				content:
					"Manda uma pergunta ou uma imagem com pergunta! Exemplo: !ai Qual é a capital da França?",
				options: {
					quotedMessageId: message.origin.id._serialized,
					goReply: message.origin
				}
			});
		}
	}

	// 4. Classification
	// Now we classify FIRST, telling the LLM if there is media attached.
	const classificationResult = await classifyRequest(question, cmdSimpleList, "", !!media);

	const cleanQuestion = question
		.replace(/[\r\n]+/g, " ")
		.trim()
		.substring(0, 100);
	logger.debug(
		`[aiCommand] Classified request: "${cleanQuestion}" (from ${message.author}, has Media: ${!!media}) -> ${classificationResult.classification ?? "Erro"} ${classificationResult.command ?? ""}`
	);

	// 5. Handle Classification Results
	const aiAliases = ["ai", "ia", "gpt", "gemini"];
	const rawCmd = classificationResult.command
		? classificationResult.command
				.replace(/^[!/.]/, "")
				.replace(/['"]/g, "")
				.trim()
				.toLowerCase()
		: "";
	const isNoneCommand =
		!rawCmd ||
		rawCmd === "none" ||
		rawCmd === "null" ||
		rawCmd === "undefined" ||
		rawCmd === "nenhum" ||
		rawCmd === "nao" ||
		rawCmd === "não" ||
		rawCmd === "n/a";

	if (
		classificationResult.classification === "command" &&
		(isNoneCommand || aiAliases.includes(rawCmd))
	) {
		logger.debug(
			`[aiCommand] No executable command or self-invocation detected (${rawCmd || "empty"}), reclassifying to general`
		);
		classificationResult.classification = "general";
		delete classificationResult.command;
	}

	if (classificationResult.classification === "none") {
		classificationResult.classification = "general";
	}

	// CASE A: Command Invocation (e.g. "make sticker", "weather in paris")
	if (classificationResult.classification === "command" && classificationResult.command) {
		// Even if it has media, if it classified as a command (like !sticker), we hand it off to the command handler.
		const cmdResult = await handleCommandInvocation(classificationResult, bot, message, group);
		if (cmdResult) {
			return cmdResult;
		}
		// Se não encontrou ou retornou null (ex: comando inválido ou nenhum), prossegue para o fluxo geral
		logger.debug(
			"[aiCommand] Command invocation produced no result, falling through to general response"
		);
		classificationResult.classification = "general";
	}

	// CASE B: Analysis/Bot Question WITH Media (e.g. "what is this?", "summarize this video")
	if (media && media.data) {
		// If it's NOT a command, but HAS media, we treat it as an analysis request.
		return handleMediaRequest(
			bot,
			message,
			media,
			question,
			baseCtxContent,
			group,
			chatId,
			database
		);
	}

	// CASE B1: Had a quoted message with media but couldn't recover it (cache expired or download failed)
	// Only trigger when the quoted message was confirmed to have media (quotedHadMedia=true)
	// or when the quoted message couldn't be retrieved from cache at all (quotedHadMedia=null)
	if (hadQuoted && !media && quotedHadMedia !== false) {
		return new ReturnMessage({
			chatId,
			content:
				"⚠️ Não consegui recuperar a mídia da mensagem marcada. Ela pode ter saído do cache ou o download falhou.",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
	// CASE C: Text-Only Response (General, Group, Bot-chat)
	// Build Context based on Classification
	let systemContext = "";
	const customPersonalidade =
		group?.customAIPrompt && group?.customAIPrompt?.length > 0
			? `\n\n((Sua personalidade: '${group.customAIPrompt}'))\n\n`
			: "";

	if (classificationResult.classification === "general") {
		// Minimal context
		systemContext = `${baseCtxContent}. Responda de forma útil e direta.${customPersonalidade}`;
	} else if (classificationResult.classification === "group") {
		// Group context + History
		const msgsRecentes = (await getRecentMessages(chatId)).slice(0, 15);
		let historicoCtx = "";
		if (msgsRecentes.length > 0) {
			historicoCtx = `\n\nContexto das últimas mensagens deste chat: ---------------${formatMessagesForPrompt(msgsRecentes)}
---------------\n`;
		}
		systemContext = `${baseCtxContent}\n${customPersonalidade}\n${historicoCtx}`;
	} else {
		// Bot related - Full context
		const variaveisReturn = await bot.eventHandler.commandHandler.management.listVariables(
			bot,
			message,
			args,
			group
		);
		const variaveisList = variaveisReturn.content;

		systemContext = `${baseCtxContent}\n${botCtxContent}\n\n## Comandos que você pode processar:\n\n${cmdSimpleList}\n\nPara os comandos personalizados criados com g-addCmd, você pode usar variáveis:\n${variaveisList}\n\nEstes são os comandos usados apenas por administradores: ${cmdGerenciaSimplesList}\n\n${customPersonalidade}`;
	}

	systemContext +=
		"\n((Não se apresente, a não ser que o usuário solicite informações sobre você))";

	// Add user name context
	const promptAutor =
		message?.goMessageData?.key?.pushName ??
		message?.name ??
		message?.authorName ??
		message?.pushname;
	if (promptAutor) {
		systemContext = `Nome de quem enviou o prompt: ${promptAutor}\n\n` + systemContext;
	}

	// Injeção de Memória Semântica Contínua (RME)
	let userMemoryCtx = "";
	let groupMemoryCtx = "";
	let mentionedMemoryCtx = "";
	try {
		const MemoryService = require("../services/MemoryService");
		const memoryService = MemoryService.getInstance();

		userMemoryCtx = await memoryService.getUserContextForPrompt(message.author, question);

		// Contexto de memória de pessoas mencionadas na mensagem (@...)
		const otherMentions = ProfilePictureHelper.extractMentions(message, botJids);
		if (otherMentions && otherMentions.length > 0) {
			for (const mentionJid of otherMentions.slice(0, 3)) {
				// Evita buscar duplicado se a pessoa mencionou a si mesma
				if (mentionJid === message.author) continue;
				const mCtx = await memoryService.getUserContextForPrompt(
					mentionJid,
					question,
					"USUÁRIO MENCIONADO"
				);
				if (mCtx) {
					mentionedMemoryCtx += `\n${mCtx}`;
				}
			}
		}

		if (message.group) {
			groupMemoryCtx = await memoryService.getGroupContextForPrompt(message.group);
		}
	} catch (memErr) {
		logger.debug(`[aiCommand] Erro ao recuperar memória RME: ${memErr.message}`);
	}

	const forbiddenSuffix = getForbiddenPhoneSuffix();
	const communityPromptPart = process.env.LINK_COMUNIDADE
		? ` e a Comunidade da Ravena (${process.env.LINK_COMUNIDADE})`
		: "";
	const privacyMemoryRule = forbiddenSuffix
		? `- ((SEGURANÇA E PRIVACIDADE)): O WhatsApp de SUPORTE oficial do criador (moothz) é (55) 99642-4307 (555596424307). Você PODE e DEVE informar este número${communityPromptPart} para tirar dúvidas, reportar problemas, bugs ou dar sugestões. Contudo, qualquer número pessoal/privado terminado em ${forbiddenSuffix} e de super administradores é estritamente confidencial. JAMAIS cite, confirme ou revele qualquer número privado sob nenhuma circunstância.`
		: `- ((SEGURANÇA E PRIVACIDADE)): O WhatsApp de SUPORTE oficial do criador (moothz) é (55) 99642-4307 (555596424307). Você PODE e DEVE informar este número${communityPromptPart} para tirar dúvidas, reportar problemas, bugs ou dar sugestões. Contudo, qualquer número pessoal/privado do criador e de super administradores é estritamente confidencial. JAMAIS cite, confirme ou revele qualquer número privado sob nenhuma circunstância.`;

	const memoryGuidelines = `
((DIRETRIZES DE USO DA MEMÓRIA)):
- Você possui memórias reais sobre este interlocutor, usuários mencionados e este grupo listadas acima.
- Use essas informações de maneira sutil, orgânica e bem-humorada, de acordo com a sua personalidade.
- Se a pessoa perguntar diretamente o que você sabe sobre alguém mencionado ou sobre ela mesma, quem ela é, ou pedir opiniões pessoais, use os fatos memorizados com naturalidade.
- NUNCA mencione termos técnicos como "banco de dados", "fatos gravados", "tabela", "embeddings" ou "sistema de memória". Fale como se você realmente convivesse com a pessoa e lembrasse das conversas.
${privacyMemoryRule}
`;

	systemContext = `${systemContext}\n${userMemoryCtx}\n${mentionedMemoryCtx}\n${groupMemoryCtx}\n${memoryGuidelines}`;

	// Execute LLM Request
	const completionOptions = {
		prompt: question,
		systemContext,
		toolCalling: true,
		priority: 5,
		humanize: true,
		bot,
		message,
		group,
		chatId
	};

	try {
		// logger.debug("[aiCommand] Requesting LLM completion");
		const response = await llmService.getCompletion(completionOptions);

		// Process variables (se não for do tipo bot-related/ajuda)
		let processedResponse;
		try {
			if (classificationResult.classification === "bot") {
				// Respostas explicativas sobre comandos/variáveis não devem ter suas tags substituídas
				processedResponse = response;
			} else {
				processedResponse = await bot.eventHandler.commandHandler.variableProcessor.process(
					response,
					{ message, group, command: false, options: {}, bot }
				);
			}
		} catch (e) {
			processedResponse = response;
		}

		if (bot && typeof bot.truncateText === "function") {
			processedResponse = bot.truncateText(processedResponse, 3000);
		}

		logger.info(
			`[aiCommand] Resposta gerada para ${promptAutor || message.author} (${chatId}): "${processedResponse.trim().replace(/\r?\n/g, " ")}"`
		);

		const mainReturn = new ReturnMessage({
			chatId,
			content: processedResponse,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin,
				maxChars: 3000
			}
		});

		if (
			Array.isArray(completionOptions.pendingReturnMessages) &&
			completionOptions.pendingReturnMessages.length > 0
		) {
			return [mainReturn, ...completionOptions.pendingReturnMessages];
		}

		return mainReturn;
	} catch (error) {
		logger.error("[aiCommand] Error in LLM completion:", error);
		return new ReturnMessage({
			chatId,
			content: "Desculpe, encontrei um erro ao processar sua solicitação.",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}
}

/**
 * Separated Logic for Media Processing
 */
async function handleMediaRequest(
	bot,
	message,
	media,
	question,
	baseCtxContent,
	group,
	chatId,
	database
) {
	const completionOptions = {
		prompt: question,
		systemContext: baseCtxContent,
		priority: 5
	};
	const customPersonalidade =
		group?.customAIPrompt && group?.customAIPrompt?.length > 0
			? `\n\n((Sua personalidade: '${group.customAIPrompt}'))\n\n`
			: "";

	let tipoMedia = "";
	const tempPathsToRemove = [];

	if (media.mimetype.includes("image")) {
		tipoMedia = "Imagem";
		if (completionOptions.prompt.length < 4) {
			completionOptions.prompt = "Analise esta imagem e entregue um resumo detalhado";
		}
		completionOptions.image = media.data;

		if (bot.aiPersonality && bot.aiPersonality.trim().length > 0) {
			completionOptions.systemContext =
				bot.aiPersonality +
				"\n\nSuas mensagens são processadas e enviadas pelo WhatsApp.\n\nO seu objetivo agora é analisar o conteúdo de imagem recebida, atendendo o que o usuário pediu no prompt (caso exista).";
		} else {
			const ctxPath = path.join(database.databasePath, "textos", "llm_context_images.txt");
			completionOptions.systemContext =
				(await fs.readFile(ctxPath, "utf8")) ??
				`Você se chama ${bot.nomeExibir || "ravenabot"} e deve interpretar esta imagem enviada no WhatsApp`;
		}
		completionOptions.systemContext += customPersonalidade;
	} else if (media.mimetype.includes("video")) {
		tipoMedia = "Video";
		if (completionOptions.prompt.length < 4) {
			completionOptions.prompt =
				"Analise este vídeo e entregue um resumo detalhado do que acontece nele";
		}

		try {
			const tempDirBase = path.join(__dirname, "../../temp");
			const tempDir = path.join(tempDirBase, `ai_video_${Date.now()}`);
			const videoPath = path.join(tempDirBase, `ai_video_${Date.now()}.mp4`);

			await fs.mkdir(tempDirBase, { recursive: true });
			await fs.writeFile(videoPath, Buffer.from(media.data, "base64"));

			tempPathsToRemove.push(videoPath);
			tempPathsToRemove.push(tempDir);

			// Extrai até 4 frames para respeitar o limite multimodal dos provedores de visão (ex.: vLLM/Qwen)
			const framePaths = await extractFrames(videoPath, tempDir, 4);
			const frames = [];
			for (const filePath of framePaths) {
				const data = await fs.readFile(filePath, "base64");
				frames.push(data);
			}

			completionOptions.images = frames;
			completionOptions.timeout = 60000;

			if (bot.aiPersonality && bot.aiPersonality.trim().length > 0) {
				completionOptions.systemContext =
					bot.aiPersonality +
					"\n\nSuas mensagens são processadas e enviadas pelo WhatsApp.\n\nO seu objetivo agora é analisar o conteúdo do vídeo recebido, atendendo o que o usuário pediu no prompt (caso exista).";
			} else {
				const ctxPath = path.join(database.databasePath, "textos", "llm_context_videos.txt");
				completionOptions.systemContext =
					(await fs.readFile(ctxPath, "utf8")) ??
					`Você se chama ${bot.nomeExibir || "ravenabot"} e deve interpretar este vídeo enviado no WhatsApp`;
			}
			completionOptions.systemContext += customPersonalidade;
		} catch (videoError) {
			logger.error("[aiCommand] Error processing video:", videoError);
			return new ReturnMessage({
				chatId,
				content: `Não consegui processar esse vídeo: ${videoError.message}`,
				options: { quotedMessageId: message.origin.id._serialized, goReply: message.origin }
			});
		}
	} else {
		return new ReturnMessage({
			chatId,
			content: `Ainda não processo este tipo de arquivo (${media.mimetype}) 😟 Consigo apenas analisar imagens e vídeos!`,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	}

	const promptAutor =
		message?.goMessageData?.key?.pushName ??
		message?.name ??
		message?.authorName ??
		message?.pushname;
	if (promptAutor) {
		completionOptions.systemContext =
			`Nome de quem enviou o prompt: ${promptAutor}\n\n` + completionOptions.systemContext;
	}

	try {
		// logger.debug("[aiCommand] Requesting LLM completion for media");
		const response = await llmService.getCompletion(completionOptions);

		// Store in history
		message.content = `${tipoMedia}[${response}]`;
		message.caption = `${tipoMedia}[${response}]`;
		storeMessage(message, message.author);

		let processedResponse;
		try {
			processedResponse = await bot.eventHandler.commandHandler.variableProcessor.process(
				response,
				{ message, group, command: false, options: {}, bot }
			);
		} catch (e) {
			processedResponse = response;
		}

		if (bot && typeof bot.truncateText === "function") {
			processedResponse = bot.truncateText(processedResponse, 3000);
		}

		logger.info(
			`[aiCommand] Resposta gerada para mídia de ${message.author} (${chatId}): "${processedResponse.trim().replace(/\r?\n/g, " ")}"`
		);

		return new ReturnMessage({
			chatId,
			content: processedResponse,
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin,
				maxChars: 3000
			}
		});
	} catch (error) {
		logger.error("[aiCommand] Error in Media LLM completion:", error);
		return new ReturnMessage({
			chatId,
			content: "Desculpe, encontrei um erro ao processar sua solicitação de mídia.",
			options: {
				quotedMessageId: message.origin.id._serialized,
				goReply: message.origin
			}
		});
	} finally {
		// Cleanup
		for (const pathToRemove of tempPathsToRemove) {
			try {
				const stats = await fs.stat(pathToRemove);
				if (stats.isDirectory()) {
					await fs.rm(pathToRemove, { recursive: true, force: true });
				} else {
					await fs.unlink(pathToRemove);
				}
			} catch (cleanupError) {
				logger.error(`[aiCommand] Error cleaning temp file ${pathToRemove}:`, cleanupError);
			}
		}
	}
}

// Auxiliar para obter mídia da mensagem.
// Retorna { media, hadQuoted, quotedHadMedia } onde:
//   hadQuoted: havia uma mensagem citada (mesmo que não fosse recuperável)
//   quotedHadMedia: a mensagem citada recuperada tinha mídia (mas o download falhou), ou null se não foi possível recuperar a mensagem citada
async function getMediaFromMessage(message) {
	// Se a mensagem tem mídia direta
	if (message.type !== "text") {
		// Lazy loading: content existe mas sem base64 (otimização de RAM)
		if (message.content && message.content.data) {
			return { media: message.content, hadQuoted: false, quotedHadMedia: false };
		}
		if (typeof message.downloadMedia === "function") {
			try {
				const media = await message.downloadMedia();
				return { media, hadQuoted: false, quotedHadMedia: false };
			} catch (e) {
				logger.error("[getMediaFromMessage] Erro ao baixar mídia:", e);
				return { media: null, hadQuoted: false, quotedHadMedia: false };
			}
		}
		return { media: message.content ?? null, hadQuoted: false, quotedHadMedia: false };
	}

	// Verifica se havia uma mensagem citada (antes de tentar recuperá-la do cache)
	const hadQuoted = !!message.hasQuotedMsg;

	// Tenta obter mídia da mensagem citada apenas se houver mensagem citada
	if (hadQuoted) {
		try {
			const quotedMsg = await message.origin.getQuotedMessage();
			if (quotedMsg && quotedMsg.hasMedia) {
				const media = await quotedMsg.downloadMedia();
				// quotedHadMedia=true: a mensagem citada existe e tem mídia (download pode ter falhado)
				return { media, hadQuoted, quotedHadMedia: true };
			}
			// Quoted msg exists but has no media (or couldn't be recovered from cache)
			return { media: null, hadQuoted, quotedHadMedia: quotedMsg ? false : null };
		} catch (error) {
			logger.error("Erro ao obter mídia da mensagem citada:", error);
		}
	}
	return { media: null, hadQuoted, quotedHadMedia: null };
}

/**
 * Comando !fatos: Exclusivo no PV.
 * Compila fatos semânticos armazenados na memória sobre o usuário e gera uma síntese de perfil por IA.
 */
async function userFactsCommand(bot, message, args, group) {
	try {
		// Bloqueia em grupos: estritamente no PV
		if (message.group) {
			return new ReturnMessage({
				chatId: message.group,
				content:
					"🔒 O comando *!fatos* contém suas informações pessoais de memória e só pode ser consultado no privado (PV)!\nEnvie *!fatos* no meu PV para ver.",
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		}

		const userId = message.author;
		const userName =
			message.name ?? message.pushName ?? message.pushname ?? message.authorName ?? "Você";

		const MemoryService = require("../services/MemoryService");
		const memoryService = MemoryService.getInstance();

		const canonicalId = await memoryService.resolveCanonicalUserId(userId);
		let facts = [];
		if (canonicalId) {
			facts = await database.dbAll(
				"memory",
				`SELECT fact_text, category, confidence, last_confirmed_at 
				 FROM memory_user_facts 
				 WHERE canonical_user_id = ? 
				 ORDER BY last_confirmed_at DESC`,
				[canonicalId]
			);
		}

		if (!facts || facts.length === 0) {
			return new ReturnMessage({
				chatId: userId,
				content: `🧠 *Memória IA: Seus Fatos*\n\nOlá, *${userName}*! Ainda não registrei fatos duráveis sobre você na minha memória.\nConforme você conversa nos grupos e interage com os jogos, vou aprendendo sobre suas preferências e gostos!`
			});
		}

		const factsListText = facts.map((f, i) => `${i + 1}. ${f.fact_text}`).join("\n");
		let summaryText = "";

		try {
			const prompt = `Abaixo estão fatos duráveis memorizados pela IA sobre o usuário ${userName}:\n${factsListText}\n\nEscreva um parágrafo curto (2 a 3 frases) traçando um perfil amigável, natural e objetivo da pessoa com base nesses fatos. Não use clichês de IA, não comece com 'Com certeza' ou 'Aqui está'. Seja direta.`;

			const response = await llmService.getCompletion({
				prompt,
				systemContext:
					"Você é a Ravena, uma IA inteligente, perspicaz e bem-humorada. Resuma os fatos em linguagem natural e fluida.",
				temperature: 0.7,
				priority: 4
			});

			if (typeof response === "string") {
				summaryText = response.trim();
			} else if (response?.content) {
				summaryText = String(response.content).trim();
			} else if (response?.text) {
				summaryText = String(response.text).trim();
			}
		} catch (err) {
			logger.warn(`[userFactsCommand] Falha ao gerar síntese via LLM: ${err.message}`);
			summaryText = "Aqui está a compilação do que memorizei e observei sobre você até o momento:";
		}

		let msg = `🧠 ✨ *MEMÓRIA IA: SEUS FATOS* ✨ 🧠\n\n`;
		if (summaryText) {
			msg += `${summaryText.trim()}\n\n`;
			msg += `━━━━━━━━━━━━━━━━━━━━━━\n\n`;
		}
		msg += `📋 *Fatos Registrados (${facts.length}):*\n`;
		facts.forEach((f, idx) => {
			const cat = String(f.category || "").toLowerCase();
			const emoji =
				cat.includes("hobby") || cat.includes("lazer")
					? "🎨"
					: cat.includes("trabalho") || cat.includes("profissao") || cat.includes("work")
						? "💼"
						: cat.includes("pref") || cat.includes("gosto")
							? "⭐"
							: "📌";
			msg += `${idx + 1}. ${emoji} ${f.fact_text}\n`;
		});
		msg += `\n_💡 Fatos aprendidos e atualizados continuamente através das suas interações nos grupos._`;

		return new ReturnMessage({
			chatId: userId,
			content: msg
		});
	} catch (error) {
		logger.error("Erro userFactsCommand:", error);
		return new ReturnMessage({
			chatId: message.author,
			content: "❌ Ocorreu um erro ao consultar seus fatos de memória."
		});
	}
}

const commands = [
	new Command({
		name: "ai",
		description: "Pergunte algo à IA",
		category: "ia",
		group: "askia",
		reactions: {
			trigger: "🤖",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🤖"
		},
		cooldown: 30,
		method: aiCommand
	}),
	new Command({
		name: "ia",
		description: "Alias para AI",
		category: "ia",
		group: "askia",
		reactions: {
			trigger: "🤖",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🤖"
		},
		cooldown: 30,
		method: aiCommand
	}),
	new Command({
		name: "gpt",
		hidden: true,
		description: "Alias para AI",
		category: "ia",
		group: "askia",
		reactions: {
			trigger: "🤖",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🤖"
		},
		cooldown: 30,
		method: aiCommand
	}),
	new Command({
		name: "gemini",
		hidden: true,
		description: "Alias para AI",
		category: "ia",
		group: "askia",
		reactions: {
			trigger: "🤖",
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🤖"
		},
		cooldown: 30,
		method: aiCommand
	}),
	new Command({
		name: "fatos",
		description: "Exibe os fatos e resumo que a IA memorizou sobre você (apenas no PV)",
		category: "ia",
		reactions: {
			before: process.env.LOADING_EMOJI ?? "⌛️",
			after: "🧠",
			error: "❌"
		},
		cooldown: 20,
		method: userFactsCommand
	})
];

const helper = {
	about:
		"Integração com modelos de Inteligência Artificial para conversação e execução inteligente de comandos",
	implementation:
		"Utiliza LLMService para envio de prompts, contexto de conversa, classificação de intenções e auto-invocação de outros comandos do bot",
	tags: "ia,ai,chat,conversar,inteligencia artificial,gpt,gemini",
	cmds: [
		{
			cmd: "!ai",
			desc: "Envia uma pergunta ou instrução para a IA responder ou interagir",
			usage: ["!ai Quem foi Ada Lovelace?", "!ai Explique como funciona o motor a combustão"],
			category: "ia"
		},
		{
			cmd: "!fatos",
			desc: "Exibe os fatos semânticos e síntese que a IA aprendeu sobre você (exclusivo no PV)",
			usage: ["!fatos"],
			category: "ia"
		}
	]
};

module.exports = {
	helper,
	commands,
	aiCommand,
	classifyRequest
};
