const path = require("path");
const telemetry = require("../../telemetry");
const fs = require("fs").promises;
const fsSync = require("fs");
const axios = require("axios");
const FishingGame = require("../../functions/FishingGame");
const ShadowGardenClient = require("../../services/ShadowGardenClient");
const bankService = require("../../services/BankService");
const WaifuCommands = require("../../functions/WaifuCommands");
const DonorBonusService = require("../../services/DonorBonusService");
const ShadowGardenBonusService = require("../../services/ShadowGardenBonusService");
const GameEventService = require("../../services/GameEventService");
const {
	getMarriagePhoto,
	generateAndSaveMarriageImage,
	revertMarriagePhoto,
	getMarriagesDir,
	normalizeReferenceImageBase64
} = require("../../utils/WaifuMarriagePhotoHelper");
const { getWhatsAppBroadcastBot } = require("../../utils/BroadcastHelper");

const marriagePhotoInFlight = new Set();
const { createAuthenticateMarket } = require("../middleware/auth");
const {
	createMarketRateLimiters,
	createWaifuInternalRateLimiters
} = require("../middleware/rateLimiters");
const jardimClient = new ShadowGardenClient();

// Caches locais para Waifuletes (detalhes de personagens e nomes de grupos)
const waifuDetailsCache = new Map();
const WAIFU_DETAILS_CACHE_TTL = 5 * 60 * 1000;
const waifuGroupCache = new Map();

/**
 * Converte uma quantidade do mercado em inteiro seguro e não-negativo.
 * Ausente/vazio vale `defaultValue`; negativos, frações, NaN e tipos estranhos retornam null.
 * @param {*} value
 * @param {Object} [options]
 * @param {number} [options.defaultValue=0] - Valor quando o campo não foi enviado
 * @param {boolean} [options.allowZero=true] - Se 0 é aceito (ex: runas: 0 = "não oferece runas")
 * @returns {number|null}
 */
function parseMarketQuantity(value, { defaultValue = 0, allowZero = true } = {}) {
	if (value === undefined || value === null || value === "") return defaultValue;
	if (typeof value !== "number" && typeof value !== "string") return null;
	const num = typeof value === "number" ? value : Number(value.trim());
	if (!Number.isSafeInteger(num) || num < 0) return null;
	if (num === 0 && !allowZero) return null;
	return num;
}

/**
 * Normaliza a lista de IDs de buffs de pesca (aceita números, strings numéricas ou objetos { id }).
 * @param {*} list
 * @returns {{ ids: number[] } | { error: string }}
 */
function parseMarketBuffIds(list) {
	if (list === undefined || list === null) return { ids: [] };
	if (!Array.isArray(list)) return { error: "Lista de buffs de pesca inválida." };
	const ids = new Set();
	for (const entry of list) {
		const raw = entry && typeof entry === "object" ? entry.id : entry;
		const id = parseMarketQuantity(raw, { defaultValue: null, allowZero: false });
		if (id === null) {
			return { error: `ID de buff de pesca inválido: ${JSON.stringify(raw ?? null)}.` };
		}
		ids.add(id);
	}
	return { ids: [...ids] };
}

/**
 * Valida e agrega os itens da fazenda por itemId (somando quantidades repetidas),
 * para que a checagem de estoque considere o total pedido de cada item.
 * @param {*} list
 * @returns {{ items: Array<{ itemId: string, amount: number, name: string }> } | { error: string }}
 */
function parseMarketFarmItems(list) {
	if (list === undefined || list === null) return { items: [] };
	if (!Array.isArray(list)) return { error: "Lista de itens da fazenda inválida." };
	const byId = new Map();
	for (const entry of list) {
		const itemId = entry && typeof entry === "object" ? entry.itemId : null;
		if (typeof itemId !== "string" || !itemId.trim() || itemId.length > 128) {
			return { error: "Item da fazenda sem itemId válido." };
		}
		const amount = parseMarketQuantity(entry.amount ?? entry.quantity, {
			defaultValue: 1,
			allowZero: false
		});
		if (amount === null) {
			return {
				error: `Quantidade inválida para o item da fazenda ${entry.name || itemId} (use um inteiro positivo).`
			};
		}
		const cur = byId.get(itemId);
		if (cur) {
			cur.amount += amount;
			if (!Number.isSafeInteger(cur.amount)) {
				return { error: `Quantidade inválida para o item da fazenda ${cur.name}.` };
			}
		} else {
			byId.set(itemId, {
				itemId,
				amount,
				name: typeof entry.name === "string" && entry.name ? entry.name : itemId
			});
		}
	}
	return { items: [...byId.values()] };
}

/**
 * Valida um identificador de usuário recebido no corpo da transferência
 * @param {*} value
 * @returns {boolean}
 */
function isValidMarketUserId(value) {
	if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
	return typeof value === "string" && value.trim().length > 0 && value.length <= 64;
}

/**
 * Registra rotas de recursos, jogos e coleções: Waifuletes, Pesca e Analytics
 * Arquivo: src/BotAPI/routes/featuresRoutes.js
 *
 * Rotas registradas:
 * - GET  /api/fishing/legendary              - Histórico e ranking de peixes lendários pescados
 * - GET  /api/fishing/image/:fileName        - Entrega de imagens dos peixes pescados
 * - GET  /api/waifuletes/characters          - Lista personagens do jogo de Waifuletes com filtros e busca
 * - GET  /api/waifuletes/group/:groupId      - Resolução e cache do nome de grupos para o Waifuletes
 * - GET  /api/waifuletes/characters/:id      - Detalhes completos e casamento de um personagem específico
 * - GET  /api/waifuletes/media/*mediaPath    - Proxy de streaming das imagens locais do Waifuletes
 * - GET  /api/waifuletes/marriage-photo/:characterId - Streaming de fotos de casamento geradas
 * - GET  /analytics                          - Gráficos analíticos de tráfego de mensagens por período
 * - GET  /api/market/user-inventory/:userId  - [interna] Inventário ao vivo para o mercado do Waifuletes
 * - POST /api/market/transfer                - [interna] Transferência de itens do mercado (com rollback)
 *
 * As rotas /api/market/* são servidor-a-servidor (somente a API do Waifuletes as chama):
 * exigem o header `X-Market-Secret` igual a MARKET_API_SECRET e têm rate limit dedicado.
 *
 * @param {Object} api - Instância da BotAPI
 */
function registerFeaturesRoutes(api) {
	const app = api.app;

	// Fishing API - Histórico de lendários
	app.get("/api/fishing/legendary", async (req, res) => {
		try {
			// Rota pública: nunca expor user_id (telefone/JID) nem group_id dos pescadores
			const rows = await api.database.dbAll(
				"fishing",
				`SELECT id, fish_name, weight, user_name, group_name, timestamp, image_name, year
				 FROM fishing_legendary_history ORDER BY weight DESC;`
			);
			res.json(rows);
		} catch (error) {
			api.logger.error("Erro ao buscar histórico de pesca:", error);
			res.status(500).json({ error: "Erro ao buscar histórico de pesca" });
		}
	});

	// Fishing API - Imagens de peixes
	app.get("/api/fishing/image/:fileName", async (req, res) => {
		const { fileName } = req.params;
		if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
			return res.status(400).send("Nome de arquivo inválido");
		}
		const filePath = path.join(api.database.databasePath, "media", fileName);
		try {
			await fs.access(filePath);
			res.setHeader("Cache-Control", "public, max-age=86400, immutable");
			res.sendFile(filePath);
		} catch {
			res.status(404).send("Imagem não encontrada");
		}
	});

	// Waifuletes API - Lista de personagens
	app.get("/api/waifuletes/characters", api.generalLimiter, async (req, res) => {
		const waifuletesUrl = process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030";
		const waifuletesKey = process.env.WAIFULETES_API_KEY;

		if (!waifuletesKey) {
			return res
				.status(503)
				.json({ success: false, error: "Serviço Waifuletes não configurado no servidor." });
		}

		try {
			const { search, gender, rarity, page, limit, sortBy, order, maritalStatus, status } =
				req.query;
			const params = {};
			if (search) params.search = search.toString().trim();
			if (gender) params.gender = gender.toString().trim();
			if (rarity) params.rarity = rarity.toString().trim();
			const rawStatus = maritalStatus || status;
			if (
				rawStatus &&
				["single", "married", "all"].includes(rawStatus.toString().toLowerCase().trim())
			) {
				params.maritalStatus = rawStatus.toString().toLowerCase().trim();
			}
			if (page) params.page = parseInt(page, 10) || 1;
			if (limit) params.limit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

			const response = await axios.get(`${waifuletesUrl}/characters`, {
				params,
				headers: {
					Authorization: `Bearer ${waifuletesKey}`,
					"Content-Type": "application/json"
				},
				timeout: 10000
			});

			const resultData = response.data?.data;
			if (!resultData) {
				return res.json(response.data);
			}

			if (Array.isArray(resultData.data)) {
				resultData.data = resultData.data.map((c) => {
					let img = c.imageUrl;
					if (
						img &&
						(img.startsWith("/") ||
							img.includes("localhost:") ||
							img.includes("host.docker.internal:"))
					) {
						const pathPart = img.replace(/^https?:\/\/[^/]+/, "");
						const cleanPath = pathPart.startsWith("/media/")
							? pathPart.slice(7)
							: pathPart.startsWith("/")
								? pathPart.slice(1)
								: pathPart;
						img = `/api/waifuletes/media/${cleanPath}`;
					}
					return { ...c, imageUrl: img };
				});

				await Promise.all(
					resultData.data.map(async (c) => {
						let details = null;
						const now = Date.now();
						const cached = waifuDetailsCache.get(c.id);
						if (cached && now - cached.timestamp < WAIFU_DETAILS_CACHE_TTL) {
							details = cached.data;
						} else {
							try {
								const detailRes = await axios.get(
									`${waifuletesUrl}/characters/${encodeURIComponent(c.id)}`,
									{
										headers: {
											Authorization: `Bearer ${waifuletesKey}`,
											"Content-Type": "application/json"
										},
										timeout: 5000
									}
								);
								if (detailRes.data?.data) {
									details = detailRes.data.data;
									waifuDetailsCache.set(c.id, { timestamp: now, data: details });
									if (waifuDetailsCache.size > 2000) {
										const oldestKey = waifuDetailsCache.keys().next().value;
										waifuDetailsCache.delete(oldestKey);
									}
								}
							} catch {
								/* Silencioso */
							}
						}

						const haremEntry = details?.haremEntries?.[0] || c.haremEntries?.[0];
						const owner = details?.owner || c.owner || haremEntry?.user;
						const groupId =
							haremEntry?.claimedInGroup || details?.claimedInGroup || c.claimedInGroup;
						let marriage = null;
						if (haremEntry || (owner && groupId)) {
							const spouse = haremEntry?.user?.name || owner?.name || "Jogador";
							let groupName = "Grupo";
							if (groupId) {
								const cachedGroupName = waifuGroupCache.get(groupId);
								if (cachedGroupName) {
									groupName = cachedGroupName;
								} else {
									try {
										const g = await api.database.getGroup(groupId);
										groupName = g?.titulo || g?.name || `Grupo ${groupId.replace(/@.*$/, "")}`;
										waifuGroupCache.set(groupId, groupName);
									} catch {
										groupName = `Grupo ${groupId.replace(/@.*$/, "")}`;
									}
								}
							}
							marriage = {
								spouse,
								groupId,
								groupName
							};
						}

						c.isClaimed = !!haremEntry || details?.isClaimed || c.isClaimed || false;
						c.wishlistCount =
							details?._count?.wishlists ?? c._count?.wishlists ?? c.wishlistCount ?? 0;
						c.marriage = marriage;
					})
				);

				if (sortBy === "name") {
					const isDesc = order === "desc";
					resultData.data.sort((a, b) => {
						const comp = (a.name || "").localeCompare(b.name || "", "pt-BR", {
							sensitivity: "base"
						});
						return isDesc ? -comp : comp;
					});
				}
			}

			res.json({ success: true, data: resultData });
		} catch (error) {
			api.logger.error("Erro ao consultar personagens do Waifuletes:", error.message);
			const status = error.response?.status || 500;
			const message =
				error.response?.data?.message || error.message || "Erro ao consultar personagens.";
			res.status(status).json({ success: false, error: message });
		}
	});

	// Waifuletes Group Name Resolution
	app.get(["/api/waifuletes/group/:groupId", "/api/waifuletes/group"], async (req, res) => {
		try {
			const groupId = req.params.groupId || req.query.id;
			if (!groupId) {
				return res.status(400).json({ success: false, error: "ID do grupo não informado" });
			}
			let name = waifuGroupCache.get(groupId);
			if (!name) {
				const g = await api.database.getGroup(groupId);
				name = g?.titulo || g?.name || `Grupo ${groupId.replace(/@.*$/, "")}`;
				waifuGroupCache.set(groupId, name);
			}
			res.json({ success: true, id: groupId, name });
		} catch (err) {
			res.status(500).json({ success: false, error: err.message });
		}
	});

	// Waifuletes Single Character Detail Proxy
	app.get("/api/waifuletes/characters/:id", async (req, res) => {
		const waifuletesUrl = process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030";
		const waifuletesKey = process.env.WAIFULETES_API_KEY;

		if (!waifuletesKey) {
			return res
				.status(503)
				.json({ success: false, error: "Serviço Waifuletes não configurado no servidor." });
		}

		const { id } = req.params;

		try {
			const response = await axios.get(`${waifuletesUrl}/characters/${encodeURIComponent(id)}`, {
				headers: {
					Authorization: `Bearer ${waifuletesKey}`,
					"Content-Type": "application/json"
				},
				timeout: 5000
			});
			const charData = response.data?.data;
			if (charData) {
				const haremEntry = charData.haremEntries?.[0];
				const owner = charData.owner || haremEntry?.user;
				const groupId = haremEntry?.claimedInGroup || charData.claimedInGroup;
				let marriage = null;
				if (haremEntry || (owner && groupId)) {
					const spouse = haremEntry?.user?.name || owner?.name || "Jogador";
					let groupName = "Grupo";
					if (groupId) {
						let name = waifuGroupCache.get(groupId);
						if (!name) {
							const g = await api.database.getGroup(groupId);
							name = g?.titulo || g?.name || `Grupo ${groupId.replace(/@.*$/, "")}`;
							waifuGroupCache.set(groupId, name);
						}
						groupName = name;
					}
					marriage = {
						spouse,
						groupId,
						groupName
					};
				}
				charData.isClaimed = !!haremEntry || charData.isClaimed || false;
				charData.wishlistCount = charData._count?.wishlists || 0;
				charData.marriage = marriage;
			}
			res.json(response.data);
		} catch (err) {
			const status = err.response?.status || 500;
			res.status(status).json({ success: false, error: err.message });
		}
	});

	// Proxy de Mídia do Waifuletes
	app.get("/api/waifuletes/media/*mediaPath", async (req, res) => {
		const waifuletesUrl = process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030";
		const rawPath = req.params.mediaPath;
		const mediaPath = Array.isArray(rawPath) ? rawPath.join("/") : rawPath;
		if (!mediaPath || mediaPath.includes("..")) {
			return res.status(400).send("Caminho de mídia inválido");
		}

		try {
			const targetUrl = `${waifuletesUrl}/media/${mediaPath}`;
			const response = await axios({
				method: "get",
				url: targetUrl,
				responseType: "stream",
				timeout: 10000
			});

			res.setHeader("Content-Type", response.headers["content-type"] || "image/jpeg");
			res.setHeader("Cache-Control", "public, max-age=86400");
			response.data.pipe(res);
		} catch {
			res.status(404).send("Imagem não encontrada");
		}
	});

	// Streaming de foto de casamento gerada
	app.get("/api/waifuletes/marriage-photo/:characterId", async (req, res) => {
		const { characterId } = req.params;
		if (
			!characterId ||
			typeof characterId !== "string" ||
			characterId.includes("..") ||
			characterId.includes("/") ||
			characterId.includes("\\")
		) {
			return res.status(400).send("ID de personagem inválido");
		}

		try {
			const photo = await getMarriagePhoto(characterId);
			if (!photo || !photo.exists) {
				return res.status(404).send("Foto de casamento não encontrada");
			}

			res.setHeader("Content-Type", "image/jpeg");
			res.setHeader("Cache-Control", "public, max-age=3600");

			if (photo.buffer) {
				return res.send(photo.buffer);
			} else if (photo.photoPath) {
				return res.sendFile(photo.photoPath);
			}

			return res.status(404).send("Foto de casamento não encontrada");
		} catch (error) {
			api.logger.error("Erro ao entregar foto de casamento:", error);
			return res.status(500).send("Erro interno ao buscar foto de casamento");
		}
	});

	// Endpoint para obter dados analíticos
	app.get("/analytics", api.generalLimiter, (req, res) => {
		try {
			const period = req.query.period ?? "today";
			let selectedBots = req.query["bots[]"];

			if (!Array.isArray(selectedBots)) {
				selectedBots = selectedBots ? [selectedBots] : [];
			}

			if (selectedBots.length === 0) {
				selectedBots = Object.keys(api.analyticsCache.daily);
			}

			const now = Date.now();
			if (api.analyticsCache.lastUpdate > 0) {
				res.json(api.filterAnalyticsData(period, selectedBots));

				if (
					now - api.analyticsCache.lastUpdate > api.analyticsCache.cacheTime &&
					!api.isUpdatingAnalytics
				) {
					api.updateAnalyticsCache().catch((error) => {
						api.logger.error("Erro ao atualizar cache analítico em background:", error);
					});
				}
				return;
			}

			api
				.updateAnalyticsCache()
				.then(() => {
					res.json(api.filterAnalyticsData(period, selectedBots));
				})
				.catch((error) => {
					api.logger.error("Erro ao atualizar cache para análise:", error);
					res.status(500).json({
						status: "error",
						message: "Erro ao processar dados analíticos"
					});
				});
		} catch (error) {
			api.logger.error("Erro no endpoint de análise:", error);
			res.status(500).json({
				status: "error",
				message: "Erro interno do servidor"
			});
		}
	});

	// Guardas das rotas internas de mercado: limite de falhas de autenticação,
	// teto geral por IP e segredo compartilhado (falha fechada com 503 se não configurado)
	const marketLimiters = createMarketRateLimiters();
	const marketGuards = [
		marketLimiters.authFailureLimiter,
		marketLimiters.limiter,
		createAuthenticateMarket(api)
	];

	// Endpoint de Inventário ao Vivo para o Mercado de Classificados
	app.get(
		"/api/market/user-inventory/:userId",
		telemetry.outcomeMiddleware,
		...marketGuards,
		async (req, res) => {
			try {
				const { userId } = req.params;
				telemetry.setAttrs({ "ravena.user.id": telemetry.userIdAttr(userId) });
				if (!userId) {
					return res.status(400).json({ success: false, error: "userId obrigatório" });
				}

				const cleanUser = String(userId).replace(/\D/g, "") || String(userId);

				// 1. Runas e Cotações do Banco
				let runas = 0;
				let rates = { runasPerZinthos: 0.2857, runasPerJardimCoin: 0.125 };
				try {
					const account = await bankService.getAccount(cleanUser);
					runas = account?.runas || 0;
					const bankRates = await bankService.getRates();
					if (bankRates) {
						rates = {
							runasPerZinthos: bankRates.runasPerZinthos,
							runasPerJardimCoin: bankRates.runasPerJardimCoin
						};
					}
				} catch (bankErr) {
					api.logger.warn(
						`Erro ao carregar saldo de Runas/taxas para ${userId}: ${bankErr.message}`
					);
				}

				// 2. Buffs de Pesca Permanentes (com normalização de JID)
				let fishingBuffs = [];
				try {
					const userIds =
						typeof FishingGame.getAllFishingUserIds === "function"
							? FishingGame.getAllFishingUserIds(userId)
							: [userId, cleanUser, `${cleanUser}@c.us`, `${cleanUser}:54@c.us`];
					const placeholders = userIds.map(() => "?").join(",");

					const rows = await api.database.dbAll(
						"fishing",
						`SELECT id, effect_type as type, original_name as originalName, remaining_uses as remainingUses, value 
					 FROM fishing_buffs 
					 WHERE user_id IN (${placeholders}) 
					   AND is_debuff = 0 
					   AND effect_type IN ('inventory_slot', 'max_baits')
					 ORDER BY id ASC`,
						userIds
					);

					fishingBuffs = (rows || []).map((r) => {
						let desc = "";
						if (r.type === "inventory_slot") {
							desc = `Aumenta capacidade permanente da mochila (+${r.value || 1} inv)`;
						} else if (r.type === "max_baits") {
							desc = `Aumenta limite permanente de iscas (+${r.value || 1} iscas)`;
						}
						return {
							id: r.id,
							type: r.type,
							originalName:
								r.originalName ||
								(r.type === "inventory_slot" ? "Slot de Inventário" : "Iscas Extras"),
							remainingUses: r.remainingUses,
							value: r.value,
							description: desc
						};
					});
				} catch (fishErr) {
					api.logger.warn(`Erro ao buscar buffs de pesca para ${userId}: ${fishErr.message}`);
				}

				// 3. Fazenda (Jardim das Sombras) - Moeda (Petalitas) + Consumíveis / Decorações
				let farm = null;
				let farmUnavailable = false;
				try {
					const [statusRes, invRes] = await Promise.all([
						jardimClient.getStatus(cleanUser),
						jardimClient.getInventory(cleanUser)
					]);

					const coins = Number(statusRes?.coins || 0);
					const rawItems = Array.isArray(invRes?.items) ? invRes.items : [];

					// Inclui consumíveis (elixires), sementes e decorações com quantidade > 0.
					// Sementes podem vir com `category: "seed"` em vez de `type` (mesma regra do FazendaCommands).
					const filteredItems = rawItems
						.map((it) => ({ it, type: it.type || it.category }))
						.filter(
							({ it, type }) =>
								(type === "consumable" || type === "seed" || type === "decoration") &&
								(Number(it.quantity) || 0) > 0
						)
						.map(({ it, type }) => ({
							itemId: it.itemId,
							name: it.name || it.itemId,
							type,
							quantity: Number(it.quantity) || 0
						}));

					farm = {
						coins,
						items: filteredItems
					};
				} catch (farmErr) {
					api.logger.warn(
						`Jardim indisponível para consulta de inventário de ${userId}: ${farmErr.message}`
					);
					farmUnavailable = true;
				}

				return res.json({
					success: true,
					runas,
					rates,
					fishingBuffs,
					farm,
					farmUnavailable
				});
			} catch (error) {
				api.logger.error("Erro geral no endpoint /api/market/user-inventory/:userId:", error);
				return res.status(500).json({ success: false, error: "Erro interno ao buscar inventário" });
			}
		}
	);

	// Transferência de Itens do Mercado (Runas, Buffs & Fazenda com Rollback Atômico)
	app.post(
		"/api/market/transfer",
		telemetry.outcomeMiddleware,
		...marketGuards,
		async (req, res) => {
			try {
				const {
					fromUserId,
					toUserId,
					runas = 0,
					fishingBuffIds = [],
					buffs = [],
					farmItems = [],
					petalitas = 0
				} = req.body && typeof req.body === "object" ? req.body : {};

				if (!fromUserId || !toUserId) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "missing_user" });
					return res
						.status(400)
						.json({ success: false, reason: "fromUserId e toUserId são obrigatórios" });
				}
				if (!isValidMarketUserId(fromUserId) || !isValidMarketUserId(toUserId)) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_user" });
					return res
						.status(400)
						.json({ success: false, reason: "fromUserId/toUserId em formato inválido" });
				}

				telemetry.setAttrs({
					"ravena.from_user.id": telemetry.userIdAttr(fromUserId),
					"ravena.to_user.id": telemetry.userIdAttr(toUserId),
					"ravena.user.id": telemetry.userIdAttr(fromUserId)
				});
				const cleanFrom = String(fromUserId).replace(/\D/g, "") || String(fromUserId);
				const cleanTo = String(toUserId).replace(/\D/g, "") || String(toUserId);
				if (cleanFrom === cleanTo) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "same_user" });
					return res.status(400).json({
						success: false,
						reason: "Origem e destino da transferência não podem ser o mesmo usuário."
					});
				}

				// Quantidades: inteiros positivos (0/ausente = não transfere). Nunca repassa negativos.
				const runasAmount = parseMarketQuantity(runas);
				if (runasAmount === null) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_runas" });
					return res.status(400).json({
						success: false,
						reason: "Quantidade de Runas inválida (use um inteiro positivo)."
					});
				}
				const petalitasAmount = parseMarketQuantity(petalitas);
				if (petalitasAmount === null) {
					telemetry.setAttrs({
						"app.outcome": "rejected",
						"app.reject.reason": "invalid_petalitas"
					});
					return res.status(400).json({
						success: false,
						reason: "Quantidade de Petalitas inválida (use um inteiro positivo)."
					});
				}

				// Coleta lista de IDs de buffs (compatível com fishingBuffIds e buffs [{id}]),
				// exigindo inteiros positivos e removendo duplicatas
				const useFishingBuffIds =
					fishingBuffIds !== null &&
					fishingBuffIds !== undefined &&
					!(Array.isArray(fishingBuffIds) && fishingBuffIds.length === 0);
				const buffParse = parseMarketBuffIds(useFishingBuffIds ? fishingBuffIds : buffs);
				if (buffParse.error) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_buffs" });
					return res.status(400).json({ success: false, reason: buffParse.error });
				}
				const targetBuffIds = buffParse.ids;

				// Itens da fazenda agregados por itemId (checagem de estoque usa o total pedido)
				const farmParse = parseMarketFarmItems(farmItems);
				if (farmParse.error) {
					telemetry.setAttrs({
						"app.outcome": "rejected",
						"app.reject.reason": "invalid_farm_items"
					});
					return res.status(400).json({ success: false, reason: farmParse.error });
				}
				const farmItemsToTransfer = farmParse.items;

				// JIDs normalizados para checagem de pesca
				const fromUserIds =
					typeof FishingGame.getAllFishingUserIds === "function"
						? FishingGame.getAllFishingUserIds(fromUserId)
						: [fromUserId, cleanFrom, `${cleanFrom}@c.us`, `${cleanFrom}:54@c.us`];

				// ==========================================
				// 1. PRÉ-VALIDAÇÃO ESTREITA (NENHUM WRITE ANTES)
				// ==========================================

				// 1.1. Valida Runas
				if (runasAmount > 0) {
					const fromAccount = await bankService.getAccount(cleanFrom);
					if (!fromAccount || fromAccount.runas < runasAmount) {
						telemetry.setAttrs({
							"app.outcome": "rejected",
							"app.reject.reason": "insufficient_runas"
						});
						return res.status(400).json({
							success: false,
							reason: `Saldo insuficiente de Runas do ofertante (${fromAccount?.runas || 0} / ${runasAmount} ᚱ).`
						});
					}
				}

				// 1.2. Valida Buffs no SQLite
				if (targetBuffIds.length > 0) {
					const placeholders = fromUserIds.map(() => "?").join(",");
					for (const buffId of targetBuffIds) {
						const row = await api.database.dbGet(
							"fishing",
							`SELECT id, effect_type FROM fishing_buffs WHERE id = ? AND user_id IN (${placeholders})`,
							[buffId, ...fromUserIds]
						);
						if (!row) {
							telemetry.setAttrs({
								"app.outcome": "rejected",
								"app.reject.reason": "buff_not_owned"
							});
							return res.status(400).json({
								success: false,
								reason: `Buff de pesca (ID: ${buffId}) não encontrado no inventário do ofertante.`
							});
						}
					}

					// Tetos de inventário (500) e iscas (300) do destinatário
					if (typeof FishingGame.checkBuffTransferCapacity === "function") {
						const capCheck = await FishingGame.checkBuffTransferCapacity(toUserId, targetBuffIds);
						if (!capCheck.ok) {
							telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "buff_cap" });
							return res.status(400).json({ success: false, reason: capCheck.reason });
						}
					}
				}

				// 1.3. Valida Farm (Petalitas e Itens) no Jardim
				if (petalitasAmount > 0 || farmItemsToTransfer.length > 0) {
					try {
						if (petalitasAmount > 0) {
							const status = await jardimClient.getStatus(cleanFrom);
							if (!status || Number(status.coins || 0) < petalitasAmount) {
								telemetry.setAttrs({
									"app.outcome": "rejected",
									"app.reject.reason": "insufficient_petalitas"
								});
								return res.status(400).json({
									success: false,
									reason: `Saldo insuficiente de Petalitas do ofertante (${status?.coins || 0} / ${petalitasAmount}).`
								});
							}
						}

						if (farmItemsToTransfer.length > 0) {
							const inv = await jardimClient.getInventory(cleanFrom);
							const itemsMap = new Map();
							for (const it of inv?.items || []) {
								itemsMap.set(
									it.itemId,
									(itemsMap.get(it.itemId) || 0) + (Number(it.quantity) || 0)
								);
							}
							for (const reqItem of farmItemsToTransfer) {
								const currentQty = itemsMap.get(reqItem.itemId) || 0;
								const needQty = reqItem.amount;
								if (currentQty < needQty) {
									telemetry.setAttrs({
										"app.outcome": "rejected",
										"app.reject.reason": "insufficient_farm_item"
									});
									return res.status(400).json({
										success: false,
										reason: `Item da fazenda insuficiente (${reqItem.name}: possui ${currentQty}, requer ${needQty}).`
									});
								}
							}
						}
					} catch (farmValErr) {
						telemetry.setAttrs({
							"app.outcome": "rejected",
							"app.reject.reason": "farm_validation_failed"
						});
						return res.status(400).json({
							success: false,
							reason: `Falha ao validar inventário do Jardim das Sombras: ${farmValErr.message}`
						});
					}
				}

				// ==========================================
				// 2. EXECUÇÃO COM SUPORTE A COMPENSAÇÃO/ROLLBACK
				// ==========================================

				let runasTransferred = false;
				const buffsTransferred = [];
				let farmTransferred = false;

				// Atributos de negócio no span HTTP desta rota (no-op se OTel desligado). Só contagens.
				telemetry.setAttrs({
					"ravena.market.has_runas": runasAmount > 0,
					"ravena.market.buffs_count": targetBuffIds.length,
					"ravena.market.farm_items_count": farmItemsToTransfer.length,
					"ravena.market.has_petalitas": petalitasAmount > 0
				});

				try {
					// 2.1. Transfere Runas
					if (runasAmount > 0) {
						await telemetry.withSpan("market transfer.runas", () =>
							bankService.transferRunas(cleanFrom, cleanTo, runasAmount, "MARKET_OFFER_ACCEPTED")
						);
						runasTransferred = true;
					}

					// 2.2. Transfere Buffs
					if (targetBuffIds.length > 0) {
						for (const buffId of targetBuffIds) {
							const transferRes = await FishingGame.transferBuff(fromUserId, toUserId, buffId);
							if (transferRes && transferRes.success === false) {
								throw new Error(transferRes.reason || `Falha ao transferir buff ${buffId}`);
							}
							buffsTransferred.push(buffId);
						}
					}

					// 2.3. Transfere Fazenda (Petalitas + Itens)
					if (petalitasAmount > 0 || farmItemsToTransfer.length > 0) {
						const itemsToTransfer = farmItemsToTransfer.map((it) => ({
							itemId: it.itemId,
							amount: it.amount
						}));
						await telemetry.withSpan("market transfer.farm", () =>
							jardimClient.transferItems(cleanFrom, cleanTo, itemsToTransfer, petalitasAmount)
						);
						farmTransferred = true;
					}

					return res.json({
						success: true,
						runas: runasAmount,
						buffsCount: targetBuffIds.length,
						farmTransferred
					});
				} catch (execErr) {
					api.logger.error(
						"Erro durante execução da transferência de mercado, iniciando reversão:",
						execErr
					);
					telemetry.recordError(telemetry.activeSpan(), execErr, "market_transfer_failed");
					telemetry.addEvent("market.compensation.started", {
						"ravena.market.revert_runas": runasTransferred,
						"ravena.market.revert_buffs": buffsTransferred.length
					});
					telemetry.setAttrs({ "ravena.market.compensated": true, "app.outcome": "error" });

					// REVERSÃO CASO ALGUM PASSO POSTERIOR TENHA FALHADO
					if (buffsTransferred.length > 0) {
						for (const buffId of buffsTransferred) {
							try {
								await FishingGame.transferBuff(toUserId, fromUserId, buffId, {
									skipCapCheck: true
								});
							} catch (revBuffErr) {
								api.logger.error(`Falha crítica ao reverter buff ${buffId}: ${revBuffErr.message}`);
							}
						}
					}

					if (runasTransferred) {
						try {
							await bankService.transferRunas(
								cleanTo,
								cleanFrom,
								runasAmount,
								"MARKET_TRANSFER_ROLLBACK"
							);
						} catch (revRunasErr) {
							api.logger.error(
								`Falha crítica ao reverter Runas (${runasAmount}): ${revRunasErr.message}`
							);
						}
					}

					return res.status(500).json({
						success: false,
						reason: `Erro na transferência de itens externos: ${execErr.message}. Alterações prévias foram revertidas.`
					});
				}
			} catch (error) {
				api.logger.error("Erro geral na rota /api/market/transfer:", error);
				return res
					.status(500)
					.json({ success: false, reason: error.message || "Erro interno de transferência" });
			}
		}
	);

	// Notificação de Casamento Lendário Adquirido por Cotas
	app.post(
		"/api/market/notify-legendary-marriage",
		telemetry.outcomeMiddleware,
		...marketGuards,
		async (req, res) => {
			try {
				const { character, userName, acquisitionType = "cotas" } = req.body || {};
				if (!character || !character.name) {
					return res
						.status(400)
						.json({ success: false, error: "Dados do personagem obrigatórios" });
				}

				telemetry.setAttrs({
					"waifu.character.id": character.id || "unknown",
					"waifu.acquisition_type": acquisitionType
				});

				const targetBot =
					getWhatsAppBroadcastBot(api.bots) ||
					api.bots?.find((b) => b.isConnected) ||
					api.bots?.[0] ||
					null;

				const sent = await WaifuCommands.notifySpecialMarriage(
					targetBot,
					character,
					userName || "Investidor Anônimo",
					null,
					null,
					null,
					acquisitionType
				);

				return res.json({ success: true, notified: sent });
			} catch (err) {
				api.logger.error("Erro ao processar notificação de casamento por cotas:", err);
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);

	// Notificação de Soulmate Alcançado (ex: Cotas web ou Waifinder)
	app.post(
		"/api/market/notify-soulmate",
		telemetry.outcomeMiddleware,
		...marketGuards,
		async (req, res) => {
			try {
				const { character, userName, dateStr, force } = req.body || {};
				if (!character || !character.name) {
					return res
						.status(400)
						.json({ success: false, error: "Dados do personagem obrigatórios" });
				}
				const cleanDateStr =
					typeof dateStr === "string" && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(dateStr.trim())
						? dateStr.trim()
						: null;

				telemetry.setAttrs({
					"waifu.character.id": character.id || "unknown"
				});

				// Reenvio manual: não duplicar envio já registrado na fila.
				// `force: true` reenvia deliberadamente (ex.: mensagem perdida
				// confirmada pelo autor), com a data real de consagração.
				if (!force && character.id) {
					try {
						const queue = require("../../services/SoulmateNotificationQueueService").getInstance();
						const existing = await queue.findEntry({
							userName: userName || "Jogador",
							characterId: character.id
						});
						if (existing && existing.status === "sent") {
							return res.json({ success: true, notified: false, alreadySent: true });
						}
					} catch (_e) {
						/* fila indisponível: segue para o envio imediato */
					}
				}

				const targetBot =
					getWhatsAppBroadcastBot(api.bots) ||
					api.bots?.find((b) => b.isConnected) ||
					api.bots?.[0] ||
					null;

				const sent = await WaifuCommands.notifySoulmateAchievement(
					targetBot,
					character,
					userName || "Jogador",
					cleanDateStr,
					null,
					null,
					{ force: Boolean(force) }
				);

				return res.json({ success: true, notified: sent });
			} catch (err) {
				api.logger.error("Erro ao processar notificação de Soulmate:", err);
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);

	// Guardas dedicados das rotas internas de rolls/fazenda do Waifinder (/api/waifu/*)
	const waifuInternalLimiters = createWaifuInternalRateLimiters();
	const waifuInternalGuards = [
		waifuInternalLimiters.authFailureLimiter,
		waifuInternalLimiters.limiter,
		createAuthenticateMarket(api)
	];

	// Consulta contexto de bônus de roll do usuário (Doador + Fazenda + Eventos)
	app.get(
		"/api/waifu/user-roll-context/:userId",
		telemetry.outcomeMiddleware,
		...waifuInternalGuards,
		async (req, res) => {
			try {
				const { userId } = req.params;
				if (!isValidMarketUserId(userId)) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_user" });
					return res.status(400).json({ success: false, error: "userId inválido" });
				}
				telemetry.setAttrs({ "ravena.user.id": telemetry.userIdAttr(userId) });

				const [donorBonuses, farmBonus] = await Promise.all([
					DonorBonusService.getWaifuRollBonuses(userId),
					ShadowGardenBonusService.getWaifuBonus(userId, true)
				]);

				const eventRarosMult = GameEventService.getMultiplier("waifu", "raros");
				const eventWishMult = GameEventService.getMultiplier("waifu", "wish");

				const farmRolls = Math.max(0, Number(farmBonus?.rolls) || 0);
				const farmTickets = Math.max(0, Number(farmBonus?.tickets) || 0);
				const extraMaxRolls = Math.max(0, Number(donorBonuses?.extraMaxRolls) || 0);

				return res.json({
					success: true,
					data: {
						donorBonuses: donorBonuses || null,
						extraMaxRolls,
						farmRolls,
						farmTickets,
						eventRarosMult,
						eventWishMult
					}
				});
			} catch (err) {
				api.logger.error("Erro ao consultar contexto de roll do usuário:", err);
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);

	// Reserva atomicamente 1 bônus da fazenda (ticket ou roll) + retorna contexto de bônus/eventos
	app.post(
		"/api/waifu/farm-bonus/reserve",
		telemetry.outcomeMiddleware,
		...waifuInternalGuards,
		async (req, res) => {
			try {
				const { userId } = req.body && typeof req.body === "object" ? req.body : {};
				if (!isValidMarketUserId(userId)) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_user" });
					return res.status(400).json({ success: false, error: "userId inválido" });
				}
				telemetry.setAttrs({ "ravena.user.id": telemetry.userIdAttr(userId) });

				// Sincroniza colheitas pendentes antes de tentar a reserva atômica
				await ShadowGardenBonusService.getWaifuBonus(userId, true);
				const [reservation, donorBonuses] = await Promise.all([
					ShadowGardenBonusService.reserveWaifuBonus(userId),
					DonorBonusService.getWaifuRollBonuses(userId)
				]);
				const remaining = await ShadowGardenBonusService.getWaifuBonus(userId, false);

				const eventRarosMult = GameEventService.getMultiplier("waifu", "raros");
				const eventWishMult = GameEventService.getMultiplier("waifu", "wish");

				telemetry.setAttrs({
					"waifu.farm_bonus.reserved": Boolean(reservation?.reserved),
					"waifu.farm_bonus.type": reservation?.type || "none"
				});

				return res.json({
					success: true,
					data: {
						reserved: Boolean(reservation?.reserved),
						type: reservation?.type || null,
						remainingRolls: Math.max(0, Number(remaining?.rolls) || 0),
						remainingTickets: Math.max(0, Number(remaining?.tickets) || 0),
						donorBonuses: donorBonuses || null,
						extraMaxRolls: Math.max(0, Number(donorBonuses?.extraMaxRolls) || 0),
						eventRarosMult,
						eventWishMult
					}
				});
			} catch (err) {
				api.logger.error("Erro ao reservar bônus da fazenda:", err);
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);

	// Estorna atomicamente 1 bônus da fazenda reservado (falha no /roll ou personagem Mítico)
	app.post(
		"/api/waifu/farm-bonus/refund",
		telemetry.outcomeMiddleware,
		...waifuInternalGuards,
		async (req, res) => {
			try {
				const { userId, type } = req.body && typeof req.body === "object" ? req.body : {};
				if (!isValidMarketUserId(userId)) {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_user" });
					return res.status(400).json({ success: false, error: "userId inválido" });
				}
				if (type !== "ticket" && type !== "roll") {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_type" });
					return res
						.status(400)
						.json({ success: false, error: "type deve ser 'ticket' ou 'roll'" });
				}
				telemetry.setAttrs({
					"ravena.user.id": telemetry.userIdAttr(userId),
					"waifu.farm_bonus.type": type
				});

				const refunded = await ShadowGardenBonusService.refundWaifuBonus(userId, type);
				return res.json({ success: true, refunded: Boolean(refunded) });
			} catch (err) {
				api.logger.error("Erro ao estornar bônus da fazenda:", err);
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);

	// Gera (ou regera) a foto oficial de casamento do casal para o painel Web / Waifinder
	app.post(
		"/api/waifu/marriage-photo/generate",
		telemetry.outcomeMiddleware,
		...waifuInternalGuards,
		async (req, res) => {
			const body = req.body && typeof req.body === "object" ? req.body : {};
			const { userId, userName, character, photoIndex } = body;

			// Foto de referência opcional enviada pelo painel web (data URL ou base64).
			// Ausente = comportamento atual; presente mas inválida = 400 (nunca degrada em silêncio).
			let referenceImageBase64 = null;
			if (
				body.referenceImage !== undefined &&
				body.referenceImage !== null &&
				body.referenceImage !== ""
			) {
				referenceImageBase64 = normalizeReferenceImageBase64(body.referenceImage);
				if (!referenceImageBase64) {
					telemetry.setAttrs({
						"app.outcome": "rejected",
						"app.reject.reason": "invalid_reference_image"
					});
					return res.status(400).json({ success: false, error: "Foto de referência inválida" });
				}
			}

			if (!isValidMarketUserId(userId)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_user" });
				return res.status(400).json({ success: false, error: "userId inválido" });
			}

			const characterId = typeof character?.id === "string" ? character.id.trim() : "";
			if (
				!characterId ||
				characterId.length > 128 ||
				characterId.includes("..") ||
				characterId.includes("/") ||
				characterId.includes("\\") ||
				typeof character?.name !== "string" ||
				!character.name.trim()
			) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_character" });
				return res.status(400).json({ success: false, error: "Dados do personagem inválidos" });
			}

			if (marriagePhotoInFlight.has(characterId)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "in_flight" });
				return res.status(429).json({
					success: false,
					error: "Já existe uma geração de foto em andamento para este personagem."
				});
			}

			telemetry.setAttrs({
				"ravena.user.id": telemetry.userIdAttr(userId),
				"waifu.character.id": characterId,
				"waifu.photo.has_reference_image": Boolean(referenceImageBase64)
			});

			marriagePhotoInFlight.add(characterId);
			try {
				const marriagesDir = getMarriagesDir();
				const currentPath = path.join(marriagesDir, `${characterId}.jpg`);
				const prevPath = path.join(marriagesDir, `${characterId}_prev.jpg`);
				const existedBefore = fsSync.existsSync(currentPath);

				const availablePhotos = Array.isArray(character.imageUrls)
					? character.imageUrls.filter((u) => typeof u === "string" && u.trim())
					: [];
				const requestedIdx = Number.isSafeInteger(photoIndex) ? Number(photoIndex) : null;
				const targetPhotoUrl =
					requestedIdx && requestedIdx >= 1 && requestedIdx <= availablePhotos.length
						? availablePhotos[requestedIdx - 1]
						: character.imageUrl || availablePhotos[0] || null;

				const targetBot =
					api.bots?.find((b) => b.isConnected && !b.useTelegram && !b.useDiscord) ||
					api.bots?.find((b) => b.isConnected) ||
					api.bots?.[0] ||
					null;

				const charForHelper = {
					...character,
					id: characterId,
					imageUrl: targetPhotoUrl
				};

				const photoResult = await telemetry.withSpan("waifu marriage_photo.generate", () =>
					generateAndSaveMarriageImage(
						targetBot,
						null,
						charForHelper,
						userId,
						typeof userName === "string" && userName.trim() ? userName.trim() : "Jogador",
						targetPhotoUrl,
						{ referenceImageBase64: referenceImageBase64 || undefined }
					)
				);

				if (!photoResult || !photoResult.success) {
					telemetry.setAttrs({ "app.outcome": "error", "app.reject.reason": "generation_failed" });
					return res.status(502).json({
						success: false,
						error: "Não foi possível gerar a foto de casamento agora. Tente novamente em instantes."
					});
				}

				const hasPrevious = existedBefore && fsSync.existsSync(prevPath);
				telemetry.setAttrs({
					"waifu.photo.existed_before": existedBefore,
					"waifu.photo.has_previous": hasPrevious
				});

				return res.json({
					success: true,
					data: {
						characterId,
						existedBefore,
						hasPrevious,
						updatedAt: Date.now()
					}
				});
			} catch (err) {
				api.logger.error("Erro ao gerar foto de casamento via rota interna:", err);
				telemetry.recordError(telemetry.activeSpan(), err, "marriage_photo_generate_error");
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			} finally {
				marriagePhotoInFlight.delete(characterId);
			}
		}
	);

	// Reverte a foto oficial de casamento para a versão anterior (_prev.jpg)
	app.post(
		"/api/waifu/marriage-photo/revert",
		telemetry.outcomeMiddleware,
		...waifuInternalGuards,
		async (req, res) => {
			const body = req.body && typeof req.body === "object" ? req.body : {};
			const { characterId } = body;

			if (
				!characterId ||
				typeof characterId !== "string" ||
				characterId.length > 128 ||
				characterId.includes("..") ||
				characterId.includes("/") ||
				characterId.includes("\\")
			) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_character" });
				return res.status(400).json({ success: false, error: "characterId inválido" });
			}

			telemetry.setAttrs({ "waifu.character.id": characterId });

			try {
				const revertRes = await telemetry.withSpan("waifu marriage_photo.revert", () =>
					revertMarriagePhoto(characterId)
				);

				if (!revertRes?.success) {
					telemetry.setAttrs({
						"app.outcome": "rejected",
						"app.reject.reason": "no_previous_photo"
					});
					return res.status(400).json({
						success: false,
						error: revertRes?.message || "Nenhuma foto anterior disponível para desfazer."
					});
				}

				return res.json({
					success: true,
					data: {
						characterId,
						message: revertRes.message,
						updatedAt: Date.now()
					}
				});
			} catch (err) {
				api.logger.error("Erro ao reverter foto de casamento via rota interna:", err);
				telemetry.recordError(telemetry.activeSpan(), err, "marriage_photo_revert_error");
				return res.status(500).json({ success: false, error: err.message || "Erro interno" });
			}
		}
	);
}

module.exports = { registerFeaturesRoutes };
