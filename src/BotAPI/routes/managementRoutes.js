const path = require("path");
const fs = require("fs").promises;
const { spawn } = require("child_process");
const { upload } = require("../middleware/upload");
const { clampInteractCooldown } = require("../../utils/interactCooldown");
const GrupoAgendamentos = require("../../commands/modules/GrupoAgendamentos");
const { validateRegexFilter } = require("../../utils/RegexFilterValidator");
const { validateCommandLimits } = require("../../utils/CommandLimits");
const { validateGroupWebhooks, groupWebhookUrl } = require("../../utils/GroupWebhooks");
const { validateGroupNicks, removeWarnings } = require("../../utils/GroupMembers");
const {
	STREAM_PLATFORMS,
	validateGroupStreams,
	addedStreamChannels
} = require("../../utils/GroupStreams");
const telemetry = require("../../telemetry");
const { normalizeCmdFolderName } = require("../../utils/cmdFolders");
const CommandDraftService = require("../../services/CommandDraftService");
const { DraftRejected } = CommandDraftService;
const {
	parseServerAddress,
	formatServerAddress
} = require("../../services/MinecraftServerService");

/**
 * Registra rotas de gerenciamento de grupos, comandos personalizados, agendamentos e dossiês
 * Arquivo: src/BotAPI/routes/managementRoutes.js
 *
 * Rotas registradas:
 * - GET    /api/validate-token                       - Valida o token de gerenciamento web
 * - GET    /api/group-dossier-history                - Histórico recente de dossiês de um grupo
 * - GET    /api/groups-dossier                       - Status e média de dossiê de todos os grupos
 * - GET    /api/group                                - Dados completos de configuração de um grupo
 * - POST   /api/update-group                         - Atualiza parâmetros e regras de um grupo
 * - POST   /api/group-warnings/remove                - Tira as advertências de um membro ou de todos
 * - POST   /api/group-monitoring/rule                - Adiciona palavra ou regex vigiada
 * - DELETE /api/group-monitoring/rule                - Remove uma regra vigiada pelo id
 * - POST   /api/group-monitoring/mark-read           - Marca uma ocorrência (pelo id) ou todas como vistas
 * - POST   /api/upload-media                         - Upload de mídia (áudio/vídeo/imagem) para o grupo
 * - GET    /api/custom-commands/:groupId             - Lista comandos personalizados do grupo
 * - POST   /api/custom-commands/:groupId             - Cria um novo comando personalizado
 * - GET    /api/cmd-folders/:groupId                 - Lista as pastas de comandos personalizados do grupo
 * - POST   /api/cmd-folders/:groupId                 - Cria uma pasta de comandos personalizados
 * - DELETE /api/cmd-folders/:groupId/:name           - Apaga uma pasta de comandos personalizados
 * - PUT    /api/custom-commands/:groupId/:trigger    - Atualiza comando personalizado existente
 * - DELETE /api/custom-commands/:groupId/:trigger    - Remove/desativa comando personalizado
 * - GET    /api/custom-commands/:groupId/export-zip  - Exporta comandos e mídias em arquivo ZIP
 * - POST   /api/custom-commands/:groupId/import-zip  - Importa comandos e mídias a partir de arquivo ZIP
 * - POST   /api/group/check-import-name              - Verifica disponibilidade do nome do grupo
 * - GET    /api/group-schedules/:groupId             - Lista agendamentos (abrir/fechar grupo)
 * - POST   /api/group-schedules/:groupId             - Cria um novo agendamento para o grupo
 * - DELETE /api/group-schedules/:groupId/:id         - Remove um agendamento do grupo
 *
 * @param {Object} api - Instância da BotAPI
 */
function registerManagementRoutes(api) {
	const app = api.app;

	const panelToken = async (token, groupId) => {
		const data = await api.readWebManagementToken(token);
		if (!data || data.groupId !== groupId) return null;
		if (!(new Date(data.expiresAt) > new Date())) return null;
		return data;
	};

	// Helper para recarregar comandos personalizados na memória dos bots
	const reloadGroupCommands = async (groupId) => {
		for (const bot of api.bots) {
			if (bot.eventHandler && bot.eventHandler.commandHandler) {
				await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(groupId).catch(() => {});
			}
		}
	};

	const maxStreams = () => parseInt(process.env.LIMIT_STREAMS, 10) || 20;

	// Helper para verificar limites de grupo (armazenamento, comandos, streams)
	const checkGroupLimits = async (groupId, checkType, data = null) => {
		const MAX_STORAGE = (parseInt(process.env.LIMIT_STORAGE_MB, 10) || 1024) * 1024 * 1024;
		const MAX_COMMANDS = parseInt(process.env.LIMIT_COMMANDS, 10) || 100;
		const MAX_STREAMS = maxStreams();

		if (checkType === "storage") {
			let totalSize = 0;
			const groupData = await api.database.getGroup(groupId);
			const commands = await api.database.getCustomCommands(groupId);
			const mediaPath = path.join(api.database.databasePath, "media");

			const addFileSize = async (filename) => {
				if (!filename) return;
				try {
					const stats = await fs.stat(path.join(mediaPath, filename));
					totalSize += stats.size;
				} catch {
					/* ignore missing files */
				}
			};

			const scanMediaObj = async (obj) => {
				if (!obj) return;
				for (const val of Object.values(obj)) {
					if (val && val.file) await addFileSize(val.file);
				}
			};

			if (groupData) {
				await scanMediaObj(groupData.greetings);
				await scanMediaObj(groupData.farewells);

				["twitch", "kick", "youtube", "tiktok"].forEach((platform) => {
					if (groupData[platform]) {
						groupData[platform].forEach((stream) => {
							if (stream.videoConfig?.media) {
								stream.videoConfig.media.forEach((m) => {
									if (m.type !== "text") addFileSize(m.content);
								});
							}
							if (stream.onConfig?.media) {
								stream.onConfig.media.forEach((m) => {
									if (m.type !== "text") addFileSize(m.content);
								});
							}
							if (stream.offConfig?.media) {
								stream.offConfig.media.forEach((m) => {
									if (m.type !== "text") addFileSize(m.content);
								});
							}
						});
					}
				});
			}

			if (commands) {
				for (const cmd of commands) {
					if (cmd.responses) {
						for (const resp of cmd.responses) {
							if (resp.startsWith("{") && resp.includes("-")) {
								const end = resp.indexOf("}");
								if (end > 1) {
									const firstDash = resp.indexOf("-");
									const filename = resp.substring(firstDash + 1, end);
									await addFileSize(filename);
								}
							}
						}
					}
				}
			}

			if (data && data.fileSize) {
				totalSize += data.fileSize;
			}

			if (totalSize > MAX_STORAGE) {
				throw new Error(
					`Limite de armazenamento excedido (1GB). Uso atual: ${(totalSize / 1024 / 1024).toFixed(2)} MB`
				);
			}
		}

		if (checkType === "commands") {
			const commands = await api.database.getCustomCommands(groupId);
			if (commands && commands.length >= MAX_COMMANDS) {
				if (data && data.isNew) {
					throw new Error(`Limite de comandos excedido (${MAX_COMMANDS}).`);
				}
			}
		}

		if (checkType === "streams") {
			if (data && data.groupData) {
				const count = (g) =>
					STREAM_PLATFORMS.reduce(
						(total, platform) => total + (Array.isArray(g?.[platform]) ? g[platform].length : 0),
						0
					);
				const totalStreams = count(data.groupData);
				if (totalStreams > MAX_STREAMS && totalStreams > count(data.previous)) {
					throw new Error(
						`O grupo pode acompanhar até ${MAX_STREAMS} canais de live e vídeo. Tire um para pôr outro.`
					);
				}
			}
		}
	};

	// Validação de token de gerenciamento web
	app.get("/api/validate-token", async (req, res) => {
		const token = req.query.token;
		if (!token) {
			return res.status(400).json({ valid: false, message: "Token not provided" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData) {
				return res.status(401).json({ valid: false, message: "Invalid token" });
			}

			const expiresAt = new Date(webManagementData.expiresAt);
			const now = new Date();

			if (now > expiresAt) {
				return res.status(401).json({ valid: false, message: "Token expired" });
			}

			return res.json({
				valid: true,
				requestNumber: webManagementData.requestNumber,
				authorName: webManagementData.authorName,
				groupId: webManagementData.groupId,
				groupName: webManagementData.groupName,
				expiresAt: webManagementData.expiresAt,
				webhookUrl: groupWebhookUrl(webManagementData.botId, webManagementData.groupId),
				streamLimit: maxStreams()
			});
		} catch (error) {
			api.logger.error("Error validating token:", error);
			return res.status(500).json({ valid: false, message: "Server error" });
		}
	});

	// Histórico de dossiês de um grupo específico
	app.get("/api/group-dossier-history", async (req, res) => {
		const { groupId, token } = req.query;

		if (!groupId || !token) {
			return res.status(400).json({ message: "Missing required parameters" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ message: "Token expired" });
			}

			const historyList = await api.database.dbAll(
				"summaries",
				"SELECT dossier_json, created_at FROM group_dossiers WHERE group_id = ? ORDER BY created_at DESC LIMIT 15",
				[groupId]
			);

			const parsedHistory = historyList.map((h) => {
				let dossier = {};
				try {
					dossier = JSON.parse(h.dossier_json);
				} catch {
					// Ignora
				}
				return {
					...dossier,
					created_at: h.created_at
				};
			});

			res.json(parsedHistory);
		} catch (error) {
			api.logger.error("Error fetching group dossier history:", error);
			res.status(500).json({ message: "Internal server error" });
		}
	});

	// Endpoint para Dossier dos Grupos (API)
	app.get("/api/groups-dossier", api.authenticateBasic, api.strictLimiter, async (req, res) => {
		try {
			const statusList = await api.database.dbAll(
				"summaries",
				"SELECT group_id, total_length_recorded, pending_text FROM group_dossier_status"
			);

			const historyList = await api.database.dbAll(
				"summaries",
				"SELECT group_id, dossier_json, created_at FROM group_dossiers ORDER BY created_at DESC"
			);

			const allGroupsData = await api.database.getGroups();
			const groupNames = {};
			const groupBots = {};
			allGroupsData.forEach((g) => {
				groupNames[g.id] = g.name;
				groupBots[g.id] = g.botsInGroup;
			});

			const historyMap = {};
			historyList.forEach((h) => {
				if (!historyMap[h.group_id]) historyMap[h.group_id] = [];
				let parsedDossier = null;
				try {
					parsedDossier = JSON.parse(h.dossier_json);
				} catch {
					// Ignorar erro
				}
				if (parsedDossier) {
					historyMap[h.group_id].push({
						...parsedDossier,
						created_at: h.created_at
					});
				}
			});

			const result = statusList.map((s) => {
				const history = historyMap[s.group_id] || [];
				const latestDossier = history[0] || {
					type: "-",
					summary: "Nenhuma análise feita ainda.",
					problematic_score: 0
				};

				const scores = history.map((h) => h.problematic_score);
				const avgScore = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
				const botsInGroup = groupBots[s.group_id] ?? [];

				return {
					id: s.group_id,
					name: groupNames[s.group_id] || "Grupo Desconhecido",
					bot_id: botsInGroup.join(", ") || "-",
					bots_in_group: botsInGroup,
					type: latestDossier.type,
					summary: latestDossier.summary,
					problematic_score: latestDossier.problematic_score,
					avg_score: avgScore,
					total_chars: s.total_length_recorded,
					pending_chars: s.pending_text ? s.pending_text.length : 0,
					hasDossier: history.length > 0,
					history
				};
			});

			const filteredResult = result.filter((r) => r.hasDossier);
			filteredResult.sort((a, b) => b.avg_score - a.avg_score);

			res.json(filteredResult);
		} catch (error) {
			api.logger.error("Erro ao buscar dossiês dos grupos:", error);
			res.status(500).json({ status: "error", message: "Erro interno ao buscar dossiês" });
		}
	});

	// --- NOVAS ROTAS DO RAVENA MEMORY ENGINE (RME) ---

	// Listagem e busca de perfis de grupos com estatísticas
	app.get("/api/dossies/groups", api.authenticateBasic, api.strictLimiter, async (req, res) => {
		try {
			const { q = "", limit = 50, offset = 0 } = req.query;
			const MemoryService = require("../../services/MemoryService");
			const memoryService = MemoryService.getInstance();
			const groups = await memoryService.searchGroups(q, parseInt(limit, 10), parseInt(offset, 10));
			res.json(groups);
		} catch (error) {
			api.logger.error("Erro na rota /api/dossies/groups:", error);
			res.status(500).json({ status: "error", message: "Erro ao buscar grupos" });
		}
	});

	// Listagem e busca de usuários
	app.get("/api/dossies/users", api.authenticateBasic, api.strictLimiter, async (req, res) => {
		try {
			const { q = "", limit = 30, offset = 0 } = req.query;
			const MemoryService = require("../../services/MemoryService");
			const memoryService = MemoryService.getInstance();
			const users = await memoryService.searchUsers(q, parseInt(limit, 10), parseInt(offset, 10));
			res.json(users);
		} catch (error) {
			api.logger.error("Erro na rota /api/dossies/users:", error);
			res.status(500).json({ status: "error", message: "Erro ao buscar usuários" });
		}
	});

	// Dossiê 360 detalhado de um usuário
	app.get("/api/dossies/user/:id", api.authenticateBasic, api.strictLimiter, async (req, res) => {
		try {
			const { id } = req.params;
			const MemoryService = require("../../services/MemoryService");
			const memoryService = MemoryService.getInstance();
			const user360 = await memoryService.getUser360(id);
			if (!user360) {
				return res
					.status(404)
					.json({ status: "error", message: "Usuário não encontrado na memória" });
			}
			res.json(user360);
		} catch (error) {
			api.logger.error(`Erro na rota /api/dossies/user/${req.params.id}:`, error);
			res.status(500).json({ status: "error", message: "Erro ao buscar dossiê do usuário" });
		}
	});

	// Dados de configuração de um grupo
	app.get("/api/group", async (req, res) => {
		const { id, token } = req.query;

		if (!id || !token) {
			return res.status(400).json({ message: "Missing required parameters" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== id) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ message: "Token expired" });
			}

			const groupData = await api.database.getGroup(id);
			if (!groupData) {
				return res.status(404).json({ message: "Group not found" });
			}

			let participants = [];
			try {
				let bot = api.bots.find((b) => b.id === webManagementData.botId && b.isConnected);
				if (!bot) {
					bot = api.bots.find((b) => b.isConnected);
				}

				if (bot) {
					const chat = await bot.client.getChatById(id);
					if (chat && chat.participants) {
						participants = chat.participants.map((p) => {
							const pn =
								p.phoneNumber || (p.id?._serialized ? p.id._serialized.split("@")[0] : "0000");
							const lid = p.lid || (p.id?._serialized ? p.id._serialized : "");
							const name = `Membro ${pn.slice(-4)}`;

							return {
								lid,
								pn,
								name,
								admin: p.isAdmin || p.isSuperAdmin
							};
						});
					}
				}
			} catch (e) {
				api.logger.error("Error fetching participants:", e);
			}
			groupData.participants = participants;

			try {
				const followedChannels = await api.database.dbAll(
					"canais",
					"SELECT canal_jid, apelido, apelido_normalizado FROM canal_grupos WHERE group_id = ?",
					[id]
				);
				groupData.followedChannels = followedChannels || [];
			} catch (e) {
				api.logger.error("Error fetching followed channels for group management:", e);
				groupData.followedChannels = [];
			}

			try {
				const roletaGroup = await api.database.dbGet(
					"roleta",
					"SELECT timeout_time, silenciar FROM roleta_groups WHERE group_id = ?",
					[id]
				);
				groupData.roleta = {
					timeoutTime: roletaGroup?.timeout_time ?? 300,
					silenciar: Boolean(roletaGroup?.silenciar ?? 0)
				};
			} catch (e) {
				api.logger.error("Error fetching roleta group settings:", e);
				groupData.roleta = { timeoutTime: 300, silenciar: false };
			}

			try {
				const GroupMonitoringService = require("../../services/GroupMonitoringService");
				groupData.monitoring = await GroupMonitoringService.getInstance().getGroupData(id);
			} catch (e) {
				api.logger.error("Error fetching group monitoring data:", e);
				groupData.monitoring = { rules: [], occurrences: [] };
			}

			api.logger.info(`[management][${token}][${id}] Group ${groupData.name}`);
			return res.json(groupData);
		} catch (error) {
			api.logger.error("Error getting group data:", error);
			return res.status(500).json({ message: "Server error" });
		}
	});

	// Atualização dos parâmetros do grupo
	app.post("/api/update-group", api.strictLimiter, async (req, res) => {
		const { token, groupId, changes } = req.body;

		if (!token || !groupId || !changes) {
			return res.status(400).json({ success: false, message: "Missing required parameters" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Unauthorized" });
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ success: false, message: "Token expired" });
			}

			const groupData = await api.database.getGroup(groupId);
			if (!groupData) {
				return res.status(404).json({ success: false, message: "Group not found" });
			}

			if (changes.name) {
				changes.name = changes.name.trim().toLowerCase();
				if (!/^[a-zA-Z0-9_\-.]{1,30}$/.test(changes.name)) {
					return res.status(400).json({
						success: false,
						message: `O nome do grupo deve conter apenas letras, números, _, - e ., sem espaços, com no máximo 30 caracteres.`
					});
				}
				const existingGroup = await api.database.getGroupByName(changes.name);
				if (existingGroup && existingGroup.id !== groupId) {
					return res.status(400).json({
						success: false,
						message: `O nome "${changes.name}" já está em uso por outro grupo. Escolha um nome diferente.`
					});
				}
			}

			if (changes.prefix && changes.prefix.length > 1) {
				return res.status(400).json({
					success: false,
					message: "O prefixo deve ter no máximo 1 caractere."
				});
			}

			try {
				if (STREAM_PLATFORMS.some((platform) => changes[platform] !== undefined)) {
					const validation = validateGroupStreams(changes);
					if (!validation.valid) {
						return res.status(400).json({ success: false, message: validation.error });
					}
					await checkGroupLimits(groupId, "streams", {
						groupData: { ...groupData, ...changes },
						previous: groupData
					});
				}
			} catch (limitError) {
				return res.status(400).json({ success: false, message: limitError.message });
			}

			if (changes.autoTranslateTo) {
				const SUPPORTED_LANGUAGES = [
					"English (EN)",
					"Spanish (ES)",
					"Russian (RU)",
					"French (FR)",
					"German (DE)",
					"Italian (IT)",
					"Japanese (JA)",
					"Chinese (ZH)",
					"Korean (KO)",
					"Arabic (AR)",
					"Hindi (HI)",
					"Turkish (TR)",
					"Dutch (NL)",
					"Polish (PL)",
					"Indonesian (ID)",
					"Vietnamese (VI)",
					"Thai (TH)"
				];
				if (!SUPPORTED_LANGUAGES.includes(changes.autoTranslateTo)) {
					return res
						.status(400)
						.json({ success: false, message: "Idioma para tradução não suportado." });
				}
			}

			if (changes.filters?.regexes && Array.isArray(changes.filters.regexes)) {
				for (const pattern of changes.filters.regexes) {
					const validation = validateRegexFilter(pattern);
					if (!validation.valid) {
						return res.status(400).json({
							success: false,
							message: `Regex inválido "${pattern}": ${validation.error}`
						});
					}
				}
			}

			if (changes.regras !== undefined) {
				if (typeof changes.regras === "string") {
					let val = changes.regras;
					if (val.length > 5000) {
						val = val.slice(0, 5000);
					}
					if (typeof val.isWellFormed === "function" && !val.isWellFormed()) {
						val = val
							.replace(
								/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
								""
							)
							.toWellFormed();
					}
					changes.regras = val.trim().length > 0 ? val : null;
				} else {
					changes.regras = null;
				}
			}

			if (changes.minecraftServer !== undefined) {
				if (changes.minecraftServer === null || changes.minecraftServer === "") {
					changes.minecraftServer = null;
				} else {
					try {
						if (typeof changes.minecraftServer === "string") {
							changes.minecraftServer = parseServerAddress(changes.minecraftServer);
						} else if (
							typeof changes.minecraftServer === "object" &&
							changes.minecraftServer.host
						) {
							changes.minecraftServer = parseServerAddress(
								formatServerAddress({
									host: changes.minecraftServer.host,
									port: changes.minecraftServer.port ?? 25565
								})
							);
						} else {
							return res.status(400).json({
								success: false,
								message: "Endereço do servidor de Minecraft inválido. Use ip ou ip:porta."
							});
						}
					} catch {
						return res.status(400).json({
							success: false,
							message: "Endereço do servidor de Minecraft inválido. Use ip ou ip:porta."
						});
					}
				}
			}

			if (changes.commandLimits !== undefined) {
				const validation = validateCommandLimits(changes.commandLimits);
				if (!validation.valid) {
					return res.status(400).json({ success: false, message: validation.error });
				}
				changes.commandLimits = validation.limits;
			}

			if (changes.webhooks !== undefined) {
				const validation = validateGroupWebhooks(changes.webhooks);
				if (!validation.valid) {
					return res.status(400).json({ success: false, message: validation.error });
				}
				changes.webhooks = validation.webhooks;
			}

			if (changes.nicks !== undefined) {
				const validation = validateGroupNicks(changes.nicks);
				if (!validation.valid) {
					return res.status(400).json({ success: false, message: validation.error });
				}
				changes.nicks = validation.nicks;
			}

			if (changes.roleta !== undefined && changes.roleta !== null) {
				try {
					const timeoutTime = Number(changes.roleta.timeoutTime);
					const silenciar = changes.roleta.silenciar ? 1 : 0;
					if (!isNaN(timeoutTime) && timeoutTime >= 10 && timeoutTime <= 259200) {
						await api.database.dbRun(
							"roleta",
							`INSERT INTO roleta_groups (group_id, timeout_time, silenciar, last_updated)
							 VALUES (?, ?, ?, ?)
							 ON CONFLICT(group_id) DO UPDATE SET
								timeout_time = excluded.timeout_time,
								silenciar = excluded.silenciar,
								last_updated = excluded.last_updated`,
							[groupId, timeoutTime, silenciar, Date.now()]
						);
					}
				} catch (err) {
					api.logger.error("Erro ao salvar configurações da roleta:", err);
				}
				delete changes.roleta;
			}

			if (changes.monitoring !== undefined) {
				delete changes.monitoring;
			}

			// Cooldown das interações automáticas: mínimo 20 min, máximo 720 min
			if (changes.interact && typeof changes.interact === "object") {
				changes.interact.cooldown = clampInteractCooldown(changes.interact.cooldown);
			}
			api.logger.info(
				`[management][${token}][${groupId}] UPDATED Group data:\n${JSON.stringify(changes, null, 2)}`
			);

			const addedStreams = addedStreamChannels(groupData, changes);

			Object.entries(changes).forEach(([key, value]) => {
				groupData[key] = value;
			});

			groupData.lastUpdated = new Date().toISOString();
			await api.database.saveGroup(groupData);

			if (api.eventHandler && typeof api.eventHandler.loadGroups === "function") {
				api.eventHandler.loadGroups();
			}

			if (
				changes.greetingAccumulation !== undefined &&
				api.eventHandler &&
				typeof api.eventHandler.handleGreetingAccumulationConfigChange === "function"
			) {
				api.eventHandler.handleGreetingAccumulationConfigChange(groupData);
			}

			if (changes.webhooks !== undefined && typeof api.reloadWebhooks === "function") {
				await api.reloadWebhooks();
			}

			if (addedStreams.length > 0) {
				const monitor = require("../../services/StreamMonitor").instance;
				let subscribed = 0;
				if (monitor?.isMonitoring) {
					for (const { platform, channel } of addedStreams) {
						if (monitor.subscribe(channel, platform)) subscribed += 1;
					}
				}
				telemetry.setAttrs({
					"ravena.streams.added": addedStreams.length,
					"ravena.streams.subscribed": subscribed
				});
			}

			return res.json({ success: true });
		} catch (error) {
			api.logger.error("Error updating group:", error);
			return res.status(500).json({ success: false, message: "Server error" });
		}
	});

	app.post("/api/group-warnings/remove", api.strictLimiter, async (req, res) => {
		const { token, groupId, numero, all } = req.body;

		if (!token || !groupId || (!numero && all !== true)) {
			return res.status(400).json({ success: false, message: "Missing required parameters" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Unauthorized" });
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ success: false, message: "Token expired" });
			}

			const groupData = await api.database.getGroup(groupId);
			if (!groupData) {
				return res.status(404).json({ success: false, message: "Group not found" });
			}

			const result = removeWarnings(groupData.warnings, all === true ? null : String(numero));
			if (result.removed > 0) {
				groupData.warnings = result.warnings;
				groupData.lastUpdated = new Date().toISOString();
				await api.database.saveGroup(groupData);
				if (api.eventHandler && typeof api.eventHandler.loadGroups === "function") {
					api.eventHandler.loadGroups();
				}
			}

			api.logger.info(
				`[management][${groupId}] Advertências removidas pelo painel: ${result.removed}`
			);
			return res.json({ success: true, removed: result.removed, warnings: result.warnings });
		} catch (error) {
			api.logger.error("Error removing group warnings:", error);
			return res.status(500).json({ success: false, message: "Server error" });
		}
	});

	// Saída amigável do bot pelo painel web
	app.post("/api/group/leave-friendly", api.strictLimiter, async (req, res) => {
		const { token, groupId } = req.body;

		if (!token || !groupId) {
			return res.status(400).json({ success: false, message: "Parâmetros obrigatórios ausentes" });
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Não autorizado" });
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ success: false, message: "Token expirado" });
			}

			const groupData = (await api.database.getGroup(groupId)) || { id: groupId };
			groupData.removidoAmigavel = true;
			groupData.saidaAmigavel = {
				timestamp: Date.now(),
				via: "web_panel",
				token
			};
			await api.database.saveGroup(groupData);

			const bot =
				api.bots.find((b) => b.groups && b.groups[groupId]) ||
				api.bots.find((b) => b.isConnected) ||
				api.bots[0];

			const msgDespedida =
				`👋 *Despedida da Ravena* 💜\n\n` +
				`Agradeço a todos pela convivência e pelas conversas até aqui! Saindo de cabeça erguida e com portas abertas para nos reencontrarmos um dia.\n\n` +
				`Fiquem bem e até a próxima! Se precisarem de suporte, falem com meu criador *moothz* no *!grupao*. 🌸🕊️`;

			if (bot) {
				await bot.sendMessage(groupId, msgDespedida).catch((err) => {
					api.logger.error(
						`[leave-friendly] Erro ao enviar mensagem de despedida no grupo ${groupId}:`,
						err
					);
				});

				if (bot.grupoLogs) {
					const groupName = groupData.name || groupData.titulo || groupId;
					const botTag = bot.id ? ` (*${bot.id}*)` : "";
					const logMsg = `🕊️ Saída amigável do bot${botTag} do grupo '${groupId}' (${groupName}) solicitada via painel web.`;
					bot.sendMessage(bot.grupoLogs, logMsg).catch((err) => {
						api.logger.error(
							`[leave-friendly] Erro ao enviar notificação de saída amigável para grupoLogs (${bot.grupoLogs}):`,
							err
						);
					});
				}

				setTimeout(async () => {
					try {
						if (typeof bot.leaveGroup === "function") {
							await bot.leaveGroup(groupId);
						} else if (typeof bot.client?.leaveGroup === "function") {
							await bot.client.leaveGroup(groupId);
						}
						api.logger.info(`[leave-friendly] Bot saiu amigavelmente do grupo ${groupId}`);
					} catch (leaveErr) {
						api.logger.error(`[leave-friendly] Erro ao sair do grupo ${groupId}:`, leaveErr);
					}
				}, 1500);
			}

			// Invalida o token para não permitir novos usos
			try {
				const tokenFilePath = path.join(api.dataPath, "webTokens", `${token}.json`);
				await fs.unlink(tokenFilePath).catch(() => {});
			} catch (_) {}

			return res.json({
				success: true,
				message: "A Ravena foi removida do grupo amigavelmente com sucesso."
			});
		} catch (error) {
			api.logger.error("[leave-friendly] Erro ao processar saída amigável:", error);
			return res.status(500).json({ success: false, message: error.message });
		}
	});

	// Upload de mídia de grupo
	app.post(
		"/api/upload-media",
		api.strictLimiter,
		(req, res, next) => {
			upload.single("file")(req, res, (err) => {
				if (err) {
					api.logger.warn(`[management] Upload multer error: ${err.message}`);
					return res.status(400).json({
						success: false,
						message: `Erro no upload do arquivo: ${err.message}`
					});
				}
				next();
			});
		},
		async (req, res) => {
			const { token, groupId, type } = req.body;
			const file = req.file;

			if (!token || !groupId || !file) {
				api.logger.warn(
					`[management] Upload rejeitado - parâmetros ausentes: token=${!!token}, groupId=${groupId || "none"}, file=${!!file}`
				);
				return res
					.status(400)
					.json({ success: false, message: "Parâmetros obrigatórios ausentes." });
			}

			try {
				const webManagementData = await api.readWebManagementToken(token);
				if (!webManagementData || webManagementData.groupId !== groupId) {
					api.logger.warn(`[management][${token}][${groupId}] Upload rejeitado: Não autorizado`);
					return res.status(401).json({ success: false, message: "Acesso não autorizado." });
				}

				if (new Date() > new Date(webManagementData.expiresAt)) {
					api.logger.warn(
						`[management][${token}][${groupId}] Upload rejeitado: Token expirado (expirou em ${webManagementData.expiresAt})`
					);
					return res.status(401).json({
						success: false,
						message: "Token expirado. Por favor, gere um novo link usando !g-painel no grupo."
					});
				}

				const groupData = await api.database.getGroup(groupId);
				if (!groupData) {
					api.logger.warn(
						`[management][${token}][${groupId}] Upload rejeitado: Grupo não encontrado`
					);
					return res.status(404).json({ success: false, message: "Grupo não encontrado." });
				}

				await checkGroupLimits(groupId, "storage", { fileSize: file.size });

				const fileName = `${Date.now()}-${file.originalname}`;
				const mediaPath = path.join(api.database.databasePath, "media");

				await fs.mkdir(mediaPath, { recursive: true }).catch(() => {});

				const filePath = path.join(mediaPath, fileName);
				await fs.copyFile(file.path, filePath);

				api.logger.info(
					`[management][${token}][${groupId}] Media '${type}' enviada com sucesso: ${fileName} (${(file.size / 1024).toFixed(1)} KB)`
				);

				return res.json({ success: true, fileName });
			} catch (error) {
				api.logger.error(`[management][${token}][${groupId}] Erro no upload de mídia:`, error);
				return res
					.status(500)
					.json({ success: false, message: error.message || "Erro interno do servidor." });
			} finally {
				if (req.file) {
					fs.unlink(req.file.path).catch((error) => {
						api.logger.error("Error removing temp file:", error);
					});
				}
			}
		}
	);

	// GET Custom Commands
	app.get("/api/custom-commands/:groupId", async (req, res) => {
		const { groupId } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}
			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ message: "Token expired" });
			}

			const commands = await api.database.getCustomCommands(groupId);
			res.json(commands || []);
		} catch (e) {
			api.logger.error("Error fetching commands:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	app.post("/api/custom-commands/:groupId/ai-draft", api.strictLimiter, async (req, res) => {
		const { groupId } = req.params;
		const { token, description } = req.body || {};

		try {
			const webManagementData = await api.readWebManagementToken(token);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}
			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).json({ message: "Token expired" });
			}

			const groupData = await api.database.getGroup(groupId);
			const commands = (await api.database.getCustomCommands(groupId)) || [];
			const draft = await CommandDraftService.getInstance().draft({
				groupId,
				description,
				prefix: (groupData?.prefix ?? "!").trim(),
				existingTriggers: commands.filter((c) => !c.deleted).map((c) => c.startsWith)
			});
			res.json({ success: true, draft });
		} catch (e) {
			if (e instanceof DraftRejected) {
				return res.status(e.reason === "rate_limit" ? 429 : 422).json({ message: e.message });
			}
			api.logger.error("Error drafting command with AI:", e);
			res
				.status(502)
				.json({ message: "Não consegui falar com a IA agora. Tente de novo em instantes." });
		}
	});

	// POST New Custom Command
	app.post("/api/custom-commands/:groupId", async (req, res) => {
		const { groupId } = req.params;
		const { token, command } = req.body;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const groupData = await api.database.getGroup(groupId);
			const prefix = (groupData && groupData.prefix ? groupData.prefix : "!").trim();

			if (command && typeof command.startsWith === "string") {
				let triggerClean = command.startsWith.trim().toLowerCase();
				if (triggerClean.startsWith(prefix)) {
					triggerClean = triggerClean.substring(prefix.length).trim();
				} else if (prefix !== "!" && triggerClean.startsWith("!")) {
					triggerClean = triggerClean.substring(1).trim();
				}
				command.startsWith = triggerClean;
			}

			if (!command.startsWith) {
				return res.status(400).json({ message: "Gatilho de comando inválido" });
			}

			// Pasta do comando: valida o nome e garante que a pasta exista
			if (command.folder) {
				const folderName = normalizeCmdFolderName(command.folder);
				if (!folderName) {
					return res.status(400).json({ message: "Nome de pasta inválido." });
				}
				command.folder = folderName;
				await api.database.addCmdFolder(groupId, folderName, "Painel Web");
			} else {
				command.folder = null;
			}

			await checkGroupLimits(groupId, "commands", { isNew: true });
			await api.database.saveCustomCommand(groupId, command);

			api.database.clearCache(`commands:${groupId}`);
			await reloadGroupCommands(groupId);

			res.json({ success: true });
		} catch (e) {
			api.logger.error("Error creating command:", e);
			res.status(500).json({ message: e.message });
		}
	});

	// PUT Update Custom Command
	app.put("/api/custom-commands/:groupId/:trigger", async (req, res) => {
		const { groupId, trigger } = req.params;
		const { token, command } = req.body;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const groupData = await api.database.getGroup(groupId);
			const prefix = (groupData && groupData.prefix ? groupData.prefix : "!").trim();

			if (command && typeof command.startsWith === "string") {
				let triggerClean = command.startsWith.trim().toLowerCase();
				if (triggerClean.startsWith(prefix)) {
					triggerClean = triggerClean.substring(prefix.length).trim();
				} else if (prefix !== "!" && triggerClean.startsWith("!")) {
					triggerClean = triggerClean.substring(1).trim();
				}
				command.startsWith = triggerClean;
			}

			if (!command.startsWith) {
				return res.status(400).json({ message: "Gatilho de comando inválido" });
			}

			const oldTrigger = decodeURIComponent(trigger);
			const newTrigger = command.startsWith;

			// Preserva a pasta quando o payload não traz o campo (ex.: importações antigas)
			if (command.folder === undefined) {
				const cmds = await api.database.getCustomCommands(groupId);
				const oldCmd = cmds.find((c) => c.startsWith === oldTrigger);
				command.folder = oldCmd?.folder ?? null;
			}

			// Pasta do comando: valida o nome e garante que a pasta exista
			if (command.folder) {
				const folderName = normalizeCmdFolderName(command.folder);
				if (!folderName) {
					return res.status(400).json({ message: "Nome de pasta inválido." });
				}
				command.folder = folderName;
				await api.database.addCmdFolder(groupId, folderName, "Painel Web");
			} else {
				command.folder = null;
			}

			if (oldTrigger !== newTrigger) {
				const cmds = await api.database.getCustomCommands(groupId);
				const oldCmd = cmds.find((c) => c.startsWith === oldTrigger);
				if (oldCmd) {
					oldCmd.deleted = true;
					await api.database.updateCustomCommand(groupId, oldCmd);
				}
				await api.database.saveCustomCommand(groupId, command);
			} else {
				await api.database.updateCustomCommand(groupId, command);
			}

			api.database.clearCache(`commands:${groupId}`);
			await reloadGroupCommands(groupId);

			res.json({ success: true });
		} catch (e) {
			api.logger.error("Error updating command:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// DELETE Custom Command
	app.delete("/api/custom-commands/:groupId/:trigger", async (req, res) => {
		const { groupId, trigger } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const targetTrigger = decodeURIComponent(trigger);
			const cmds = await api.database.getCustomCommands(groupId);
			const cmd = cmds.find((c) => c.startsWith === targetTrigger && !c.deleted);

			if (cmd) {
				cmd.deleted = true;
				cmd.active = false;
				await api.database.updateCustomCommand(groupId, cmd);
			}

			api.database.clearCache(`commands:${groupId}`);
			await reloadGroupCommands(groupId);

			res.json({ success: true });
		} catch (e) {
			api.logger.error("Error deleting command:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// ==================== Pastas de comandos personalizados ====================

	// GET Pastas de comandos personalizados do grupo
	app.get("/api/cmd-folders/:groupId", async (req, res) => {
		const { groupId } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const folders = await api.database.getCmdFolders(groupId);
			res.json(folders || []);
		} catch (e) {
			api.logger.error("Error fetching command folders:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// POST Nova pasta de comandos personalizados
	app.post("/api/cmd-folders/:groupId", api.strictLimiter, async (req, res) => {
		const { groupId } = req.params;
		const { token, name } = req.body || {};

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const folderName = normalizeCmdFolderName(name);
			if (!folderName) {
				return res.status(400).json({
					message:
						"Nome de pasta inválido. Use letras, números, _ ou -, sem espaços (até 30 caracteres)."
				});
			}

			const created = await api.database.addCmdFolder(
				groupId,
				folderName,
				webManagementData.authorName ?? "Painel Web"
			);
			res.json({ success: true, created, name: folderName });
		} catch (e) {
			api.logger.error("Error creating command folder:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// DELETE Pasta de comandos personalizados (os comandos voltam para a lista geral)
	app.delete("/api/cmd-folders/:groupId/:name", api.strictLimiter, async (req, res) => {
		const { groupId, name } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const folderName = normalizeCmdFolderName(decodeURIComponent(name));
			if (!folderName) {
				return res.status(400).json({ message: "Nome de pasta inválido." });
			}

			const removed = await api.database.deleteCmdFolder(groupId, folderName);
			res.json({ success: true, removed, name: folderName });
		} catch (e) {
			api.logger.error("Error deleting command folder:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// Export Custom Commands as ZIP
	app.get("/api/custom-commands/:groupId/export-zip", async (req, res) => {
		const { groupId } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const groupData = await api.database.getGroup(groupId);
			const groupName = (groupData?.name || groupId.split("@")[0] || "grupo").replace(
				/[^a-zA-Z0-9_-]/g,
				"_"
			);
			const commands = (await api.database.getCustomCommands(groupId)) || [];

			const tempJsonPath = path.join(__dirname, `../../../temp/cmds_${groupId}_${Date.now()}.json`);
			const tempZipPath = path.join(__dirname, `../../../temp/export_${groupId}_${Date.now()}.zip`);
			const mediaDir = path.join(api.database.databasePath, "media");
			const helperScript = path.join(__dirname, "../../../scripts/zip_commands_helper.py");

			await fs.mkdir(path.join(__dirname, "../../../temp"), { recursive: true }).catch(() => {});
			await fs.writeFile(tempJsonPath, JSON.stringify(commands, null, 2), "utf-8");

			await new Promise((resolve, reject) => {
				const child = spawn("python3", [
					helperScript,
					"export",
					tempJsonPath,
					mediaDir,
					tempZipPath
				]);
				let errOutput = "";
				child.stderr.on("data", (d) => {
					errOutput += d.toString();
				});
				child.on("close", (code) => {
					if (code === 0) resolve();
					else reject(new Error(errOutput || `Python script exited with code ${code}`));
				});
			});

			res.setHeader("Content-Type", "application/zip");
			res.setHeader("Content-Disposition", `attachment; filename="${groupName}_comandos.zip"`);

			const fileData = await fs.readFile(tempZipPath);
			res.send(fileData);

			await fs.unlink(tempJsonPath).catch(() => {});
			await fs.unlink(tempZipPath).catch(() => {});
		} catch (e) {
			api.logger.error("Erro ao exportar comandos em zip:", e);
			res.status(500).json({ message: "Erro ao exportar comandos: " + e.message });
		}
	});

	// GET Group Schedules
	app.get("/api/group-schedules/:groupId", async (req, res) => {
		const { groupId } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const schedules = await GrupoAgendamentos.listarAgendamentos(groupId);
			res.json(schedules || []);
		} catch (e) {
			api.logger.error("Error fetching schedules:", e);
			res.status(500).json({ message: "Server error" });
		}
	});

	// POST New Group Schedule
	app.post("/api/group-schedules/:groupId", async (req, res) => {
		const { groupId } = req.params;
		const { token, tipo, hora, minuto, diaSemana, frase } = req.body;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			if (tipo !== "fechar" && tipo !== "abrir") {
				return res.status(400).json({ message: "Tipo inválido. Escolha 'fechar' ou 'abrir'." });
			}

			const h = parseInt(hora, 10);
			const m = parseInt(minuto, 10);
			if (isNaN(h) || h < 0 || h > 23 || isNaN(m) || m < 0 || m > 59) {
				return res.status(400).json({ message: "Horário inválido." });
			}

			let d = null;
			if (diaSemana !== null && diaSemana !== undefined && diaSemana !== "") {
				d = parseInt(diaSemana, 10);
				if (isNaN(d) || d < 0 || d > 6) {
					return res.status(400).json({ message: "Dia da semana inválido." });
				}
			}

			if (frase && frase.trim().length > 0 && frase.trim().length < 5) {
				return res
					.status(400)
					.json({ message: "A frase personalizada deve ter no mínimo 5 caracteres." });
			}

			let bot = api.bots.find((b) => b.id === webManagementData.botId);
			if (!bot || !bot.isConnected) {
				bot = api.bots.find((b) => b.isConnected);
			}

			const result = await GrupoAgendamentos.criarAgendamento(
				bot,
				groupId,
				tipo,
				h,
				m,
				d,
				frase && frase.trim().length >= 5 ? frase : null
			);

			res.json({ success: true, agendamento: result.agendamento });
		} catch (e) {
			api.logger.error("Error creating schedule:", e);
			res.status(400).json({ message: e.message || "Erro ao criar agendamento" });
		}
	});

	// DELETE Group Schedule
	app.delete("/api/group-schedules/:groupId/:id", async (req, res) => {
		const { groupId, id } = req.params;
		const { token } = req.query;

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ message: "Unauthorized" });
			}

			const deleted = await GrupoAgendamentos.deletarAgendamento(groupId, id);
			if (!deleted) {
				return res.status(404).json({ message: "Agendamento não encontrado ou já inativo." });
			}

			res.json({ success: true, id: deleted.id });
		} catch (e) {
			api.logger.error("Error deleting schedule:", e);
			res.status(500).json({ message: "Erro ao excluir agendamento: " + e.message });
		}
	});

	// Import Custom Commands from ZIP
	const handleZipUpload = (req, res, next) => {
		upload.single("file")(req, res, (err) => {
			if (err) {
				api.logger.warn(`[management] Import ZIP multer error: ${err.message}`);
				return res.status(400).json({
					success: false,
					message: `Erro no upload do arquivo ZIP: ${err.message}`
				});
			}
			next();
		});
	};

	app.post("/api/custom-commands/:groupId/import-zip", handleZipUpload, async (req, res) => {
		const { groupId } = req.params;
		const { token } = req.body;

		if (!req.file) {
			return res.status(400).json({ success: false, message: "Nenhum arquivo zip enviado." });
		}

		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				if (req.file) await fs.unlink(req.file.path).catch(() => {});
				return res.status(401).json({ message: "Unauthorized" });
			}

			const zipFilePath = req.file.path;
			const tempOutJson = path.join(
				__dirname,
				`../../../temp/imported_cmds_${groupId}_${Date.now()}.json`
			);
			const mediaDir = path.join(api.database.databasePath, "media");
			const helperScript = path.join(__dirname, "../../../scripts/zip_commands_helper.py");

			await fs.mkdir(path.join(__dirname, "../../../temp"), { recursive: true }).catch(() => {});

			const pythonResult = await new Promise((resolve, reject) => {
				const child = spawn("python3", [
					helperScript,
					"import",
					zipFilePath,
					mediaDir,
					tempOutJson
				]);
				let stdOutput = "";
				let errOutput = "";
				child.stdout.on("data", (d) => {
					stdOutput += d.toString();
				});
				child.stderr.on("data", (d) => {
					errOutput += d.toString();
				});
				child.on("close", (code) => {
					if (code === 0) {
						try {
							resolve(JSON.parse(stdOutput.trim()));
						} catch {
							resolve({ success: true });
						}
					} else {
						let errorMsg = errOutput.trim();
						if (!errorMsg && stdOutput.trim()) {
							try {
								const parsed = JSON.parse(stdOutput.trim());
								if (parsed && parsed.error) errorMsg = parsed.error;
							} catch {}
						}
						reject(new Error(errorMsg || `Python script exited with code ${code}`));
					}
				});
			});

			const rawCmds = await fs.readFile(tempOutJson, "utf-8");
			const importedCommands = JSON.parse(rawCmds);

			const existingCmds = (await api.database.getCustomCommands(groupId)) || [];
			let importedCount = 0;

			for (const cmd of importedCommands) {
				if (!cmd.startsWith) continue;
				cmd.deleted = false;
				cmd.groupId = groupId;
				const exists = existingCmds.find((c) => c.startsWith === cmd.startsWith);
				if (exists) {
					await api.database.updateCustomCommand(groupId, cmd);
				} else {
					await api.database.saveCustomCommand(groupId, cmd);
				}
				importedCount++;
			}

			api.database.clearCache(`commands:${groupId}`);
			await reloadGroupCommands(groupId);

			await fs.unlink(tempOutJson).catch(() => {});
			await fs.unlink(zipFilePath).catch(() => {});

			res.json({
				success: true,
				importedCount,
				mediaCount: pythonResult.media_count || 0
			});
		} catch (e) {
			api.logger.error("Erro ao importar comandos via zip:", e);
			if (req.file) await fs.unlink(req.file.path).catch(() => {});
			res.status(500).json({ success: false, message: e.message });
		}
	});

	// Checar disponibilidade do nome do grupo
	app.post("/api/group/check-import-name", async (req, res) => {
		const { token, groupId, name } = req.body;
		if (!token || !groupId || !name) {
			return res.status(400).json({ success: false, message: "Parâmetros ausentes." });
		}
		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Unauthorized" });
			}
			const cleanName = name.trim().toLowerCase();
			const existing = await api.database.getGroupByName(cleanName);
			if (existing && existing.id !== groupId) {
				return res.json({
					available: false,
					message: `O nome "${cleanName}" já está em uso por outro grupo.`
				});
			}
			return res.json({ available: true });
		} catch (e) {
			api.logger.error("Erro ao verificar nome do grupo:", e);
			return res.status(500).json({ success: false, message: e.message });
		}
	});

	// Adicionar regra de monitoramento
	app.post("/api/group-monitoring/rule", api.strictLimiter, async (req, res) => {
		const { token, groupId, type, pattern } = req.body;
		if (!token || !groupId || !type || !pattern) {
			return res.status(400).json({ success: false, message: "Parâmetros obrigatórios ausentes." });
		}
		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Não autorizado." });
			}
			const GroupMonitoringService = require("../../services/GroupMonitoringService");
			const service = GroupMonitoringService.getInstance();
			let rules;
			if (type === "word") {
				rules = await service.addWordRule(groupId, pattern, webManagementData.authorName);
			} else if (type === "regex") {
				rules = await service.addRegexRule(groupId, pattern, webManagementData.authorName);
			} else {
				return res.status(400).json({ success: false, message: "Tipo de regra inválido." });
			}
			return res.json({ success: true, rules });
		} catch (error) {
			api.logger.error("Erro ao adicionar regra de monitoramento:", error);
			return res.status(400).json({ success: false, message: error.message });
		}
	});

	// Remover regra de monitoramento
	app.delete("/api/group-monitoring/rule", api.strictLimiter, async (req, res) => {
		const { token, groupId, ruleId } = req.body;
		if (!token || !groupId || !ruleId) {
			return res.status(400).json({ success: false, message: "Parâmetros obrigatórios ausentes." });
		}
		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Não autorizado." });
			}
			const GroupMonitoringService = require("../../services/GroupMonitoringService");
			const service = GroupMonitoringService.getInstance();
			const { updatedRules } = await service.deleteRule(groupId, ruleId, { byId: true });
			return res.json({ success: true, rules: updatedRules });
		} catch (error) {
			api.logger.error("Erro ao remover regra de monitoramento:", error);
			return res.status(400).json({ success: false, message: error.message });
		}
	});

	// Marcar ocorrência(s) de monitoramento como lida(s)
	app.post("/api/group-monitoring/mark-read", api.strictLimiter, async (req, res) => {
		const { token, groupId, occurrenceId, all } = req.body;
		if (!token || !groupId) {
			return res.status(400).json({ success: false, message: "Parâmetros obrigatórios ausentes." });
		}
		try {
			const webManagementData = await panelToken(token, groupId);
			if (!webManagementData || webManagementData.groupId !== groupId) {
				return res.status(401).json({ success: false, message: "Não autorizado." });
			}
			const GroupMonitoringService = require("../../services/GroupMonitoringService");
			const service = GroupMonitoringService.getInstance();
			if (all) {
				const count = await service.markAllAsRead(groupId);
				return res.json({ success: true, count });
			} else if (occurrenceId) {
				const marked = await service.markAsRead(groupId, occurrenceId, { byId: true });
				return res.json({ success: true, occurrence: marked });
			}
			return res
				.status(400)
				.json({ success: false, message: "Informe occurrenceId ou all: true." });
		} catch (error) {
			api.logger.error("Erro ao marcar ocorrência como lida:", error);
			return res.status(400).json({ success: false, message: error.message });
		}
	});
}

module.exports = { registerManagementRoutes };
