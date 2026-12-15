const fs = require("fs").promises;
const path = require("path");
const axios = require("axios");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const ReturnMessage = require("../models/ReturnMessage");
const AdminUtils = require("../utils/AdminUtils");
const LLMService = require("../services/LLMService");
const DonorBonusService = require("../services/DonorBonusService");
const GameEventService = require("../services/GameEventService");
const CacheManager = require("../services/CacheManager");
const telemetry = require("../telemetry");
const { execFile } = require("child_process");
const PhoneUtils = require("../utils/PhoneUtils");
const { validarPlaca } = require("../functions/PlacasCommands");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Manipula comandos super admin (apenas para admins do sistema)
 */
class SuperAdmin {
	constructor() {
		this.logger = new Logger("superadmin");
		this.adminUtils = AdminUtils.getInstance();
		this.database = Database.getInstance();
		this.llmService = LLMService.getInstance();
		this.dataPath = this.database.databasePath;

		// Lista de superadmins do sistema
		this.superAdmins = process.env.SUPER_ADMINS ? process.env.SUPER_ADMINS.split(",") : [];

		this.logger.info(`SuperAdmin inicializado com ${this.superAdmins.length} administradores`);

		// Mapeamento de comando para método
		this.commandMap = {
			evento: { method: "manageGameEvent", description: "Cria ou cancela evento temporário" },
			eventos: { method: "listGameEvents", description: "Lista eventos temporários ativos" },
			comu: {
				method: "comuHelp",
				description:
					"Lista comandos de SuperAdmin permitidos para responsáveis de bots comunitários"
			},
			instantaneo: {
				method: "instantGameEvent",
				description: "Distribui evento instantâneo (recompensas) para a comunidade"
			},
			drop: {
				method: "instantGameEvent",
				description: "Distribui evento instantâneo (recompensas) para a comunidade"
			},
			presente: {
				method: "instantGameEvent",
				description: "Distribui evento instantâneo (recompensas) para a comunidade"
			},
			dropSlots: {
				method: "instantSlotsEvent",
				description: "Distribui evento instantâneo de slots"
			},
			dropFazenda: {
				method: "instantFazendaEvent",
				description: "Distribui evento instantâneo da fazenda"
			},
			dropWaifu: {
				method: "instantWaifuEvent",
				description: "Distribui evento instantâneo de waifus"
			},
			dropPesca: {
				method: "instantPescaEvent",
				description: "Distribui evento instantâneo de pesca"
			},
			retrospectiva: { method: "endYearMsg", description: "Retrospectiva" },
			testeMsg: { method: "testeMsg", description: "Testar Retorno msg" },
			sendMsg: { method: "sendMsg", description: "Envia mensagem para chatId" },
			joinGrupo: { method: "joinGroup", description: "Entra em um grupo via link de convite" },
			joinGrupoSilencioso: {
				method: "joinGroupSilent",
				description: "Entra em um grupo via link de convite SEM enviar mensagem de boas-vindas"
			},
			inviteInfo: {
				method: "inviteInfo",
				description: "Mostra informações de um convite: !sa-inviteInfo <link ou codigo>"
			},
			filaInvites: {
				method: "filaInvites",
				description: "Mostra os últimos 10 aceitos e a fila de invites pendentes com ETA"
			},
			modoSilencioso: {
				method: "toggleSilentMode",
				description: "Toggle do modo silencioso global (sem boas-vindas por 30 min)"
			},
			addDonate: { method: "addNewDonate", description: "Adiciona novo donate" },
			addDonateNumero: { method: "addDonorNumber", description: "Adiciona número de um doador" },
			addDonateValor: { method: "updateDonationAmount", description: "Atualiza valor de doação" },
			mergeDonates: { method: "mergeDonors", description: "Une dois doadores em um" },
			renameDonate: { method: "renameDonor", description: "Renomeia um doador" },
			renameDonor: { method: "renameDonor", description: "Renomeia um doador" },
			block: { method: "blockUser", description: "Bloqueia um usuário" },
			unblock: { method: "unblockUser", description: "Desbloqueia um usuário" },
			leaveGrupo: {
				method: "leaveGroup",
				description: "Sai de um grupo com opção de bloquear membros"
			},
			nuke: {
				method: "nukeGroupMessages",
				description:
					"Apaga as últimas N mensagens enviadas no grupo, ou o máximo que tiver acesso (cache)"
			},
			privacidade: {
				method: "setDefaultPrivacySettings",
				description: "Seta padrões de privacidade"
			},
			foto: { method: "changeProfilePicture", description: "Altera foto de perfil do bot" },
			simular: { method: "simulateStreamEvent", description: "Simula evento de stream" },
			restart: { method: "restartBot", description: "Reinicia o bot" },

			stats: { method: "botStats", description: "Status, grupos" },
			iaStats: { method: "iaStats", description: "Estatísticas de IA (LLM, Comfy, Speech)" },

			getGroupInfo: {
				method: "getGroupInfo",
				description: "Dump de dados de grupo por nome cadastro"
			},
			getMembros: {
				method: "getMembros",
				description: "Lista todos os membros do grupo separados por admin e membros normais"
			},
			blockInvites: { method: "blockInvites", description: "Bloqueia os invites dessa pessoa" },
			unblockInvites: { method: "unblockInvites", description: "Bloqueia os invites dessa pessoa" },
			addSpammer: {
				method: "addSpammer",
				description: "Adiciona um ou mais números à lista de spammers conhecidos"
			},
			addKnownSpammer: {
				method: "addSpammer",
				description: "Alias para addSpammer"
			},
			delSpammer: {
				method: "delSpammer",
				description: "Remove um ou mais números da lista de spammers conhecidos"
			},
			removeSpammer: {
				method: "delSpammer",
				description: "Alias para delSpammer"
			},
			listSpammers: {
				method: "listSpammers",
				description: "Lista todos os spammers conhecidos registrados"
			},
			listKnownSpammers: {
				method: "listSpammers",
				description: "Alias para listSpammers"
			},
			blockList: {
				method: "blockList",
				description: "Bloqueia todos os contatos recebidos separados por vírgula"
			},
			blockTudoList: {
				method: "blockTudoList",
				description:
					"Sai de todos os grupos em comum com uma lista de pessoas e bloqueia todos os membros"
			},
			unblockList: {
				method: "unblockList",
				description: "Desbloqueia todos os contatos recebidos separados por vírgula"
			},
			listaGruposPessoa: {
				method: "listaGruposPessoa",
				description: "Lista todos os grupos em comum com uma pessoa"
			},
			blockTudoPessoa: {
				method: "blockTudoPessoa",
				description: "Sai de todos os grupos em comum com uma pessoa e bloqueia todos os membros"
			},
			reagir: { method: "reagir", description: "Reage com o emoji informado [debug apenas]" },
			status: { method: "setStatus", description: "Define o status do bot" },
			wol: { method: "wakeOnLan", description: "Envia pacote wake-on-lan na rede" },
			globalStreamRefresh: {
				method: "globalStreamRefresh",
				description: "Reseta a lista de bots ativos/ignorados para transmissões em TODOS os grupos"
			},
			dossie: {
				method: "runDossieAnalysis",
				description: "Trigga análise de dossiê para um grupo"
			},
			userdossie: {
				method: "getUserDossier",
				description:
					"Exibe o Dossiê 360º de inteligência de um membro: !sa-userdossie <@alvo|telefone|id>"
			},
			memoryStats: {
				method: "getMemoryStats",
				description: "Estatísticas do banco de memória RME (identidades, fatos, buffer)"
			},
			memoryBackfill: {
				method: "triggerMemoryBackfill",
				description:
					"Dispara o bootstrap/backfill da memória: !sa-memoryBackfill [all|phase1|phase2]"
			},
			addElogio: {
				method: "addElogioSticker",
				description: "Adiciona um sticker de elogio (use em resposta)"
			},
			addXingamento: {
				method: "addXingamentoSticker",
				description: "Adiciona um sticker de xingamento (use em resposta)"
			},
			fixGroupNames: {
				method: "fixGroupNames",
				description: "Escaneia e sugere correção para nomes de grupos (dry run)"
			},
			resumosemanal: {
				method: "handleResumoSemanal",
				description: "Gera o resumo semanal da Ravena (!sa-resumosemanal [enviar])"
			},
			dumpdbs: {
				method: "dumpDbs",
				description:
					"Força o dump em disco (checkpoint WAL) e roda testes de integridade em todos os bancos de dados"
			},
			removeUserGp: {
				method: "removeUserGp",
				description: "Remove um usuário do grupo: !sa-removeUserGp <grupoJid> <contato>"
			},
			addUserGp: {
				method: "addUserGp",
				description: "Adiciona um usuário ao grupo: !sa-addUserGp <grupoJid> <contato>"
			},
			"streams-cleanup": {
				method: "streamsCleanup",
				description:
					"Limpa canais inexistentes de Twitch/Kick e remove canais de grupos sem bots presentes"
			},
			streamsCleanup: {
				method: "streamsCleanup",
				description:
					"Limpa canais inexistentes de Twitch/Kick e remove canais de grupos sem bots presentes"
			},
			cleanOrphanMedia: {
				method: "cleanOrphanMedia",
				description:
					"Limpa mídias S3 e comandos com mídia de grupos sem bots há > 30 dias: !sa-cleanOrphanMedia [--dry-run] [--days=30]"
			},
			"clean-orphan-media": {
				method: "cleanOrphanMedia",
				description:
					"Limpa mídias S3 e comandos com mídia de grupos sem bots há > 30 dias: !sa-cleanOrphanMedia [--dry-run] [--days=30]"
			},
			limparMidiasOrfas: {
				method: "cleanOrphanMedia",
				description:
					"Limpa mídias S3 e comandos com mídia de grupos sem bots há > 30 dias: !sa-cleanOrphanMedia [--dry-run] [--days=30]"
			},
			"streams-rate": {
				method: "streamsRate",
				description: "Exibe métricas de velocidade de busca e rate limit do StreamMonitor"
			},
			streamsRate: {
				method: "streamsRate",
				description: "Exibe métricas de velocidade de busca e rate limit do StreamMonitor"
			},
			removerFig: {
				method: "removerFig",
				description:
					"Remove figurinha(s) do Lovecell do cache, adiciona à blacklist e limpa estatísticas (suporta múltiplos IDs)"
			},
			"remover-fig": {
				method: "removerFig",
				description:
					"Remove figurinha(s) do Lovecell do cache, adiciona à blacklist e limpa estatísticas (suporta múltiplos IDs)"
			},
			waifuCasar: {
				method: "waifuCasar",
				description:
					"Casa administrativamente um usuário com um personagem: !sa-waifuCasar <numero> <personagem>"
			},
			waifucasar: {
				method: "waifuCasar",
				description: "Alias de waifuCasar"
			},
			"waifu-casar": {
				method: "waifuCasar",
				description: "Alias de waifuCasar"
			},
			remudae: {
				method: "removerMudaePersonagem",
				description:
					"Remove personagem problemático do catálogo Waifuletes, desfaz casamentos com reembolso e apaga vínculos: !sa-remudae <id/nome> [motivo]"
			},
			removerMudae: {
				method: "removerMudaePersonagem",
				description: "Alias de remudae"
			},
			"remover-mudae": {
				method: "removerMudaePersonagem",
				description: "Alias de remudae"
			},
			analisaReport: {
				method: "analisaReport",
				description:
					"Coleta e analisa report de erros com OCR, Whisper e IA local: !sa-analisaReport [numero]"
			},
			analisareport: {
				method: "analisaReport",
				description: "Alias de analisaReport"
			},
			"analisa-report": {
				method: "analisaReport",
				description: "Alias de analisaReport"
			},
			setplaca: {
				method: "setPlaca",
				description:
					"Define ou edita os dados de uma placa: !sa-setplaca <placa> <texto> ou citando mensagem"
			},
			setPlaca: {
				method: "setPlaca",
				description: "Alias de setplaca"
			},
			editplaca: {
				method: "setPlaca",
				description: "Alias de setplaca"
			},
			editPlaca: {
				method: "setPlaca",
				description: "Alias de setplaca"
			},
			getplaca: {
				method: "getPlaca",
				description: "Consulta dados salvos de uma placa no cache: !sa-getplaca <placa>"
			},
			getPlaca: {
				method: "getPlaca",
				description: "Alias de getplaca"
			},
			delplaca: {
				method: "delPlaca",
				description: "Remove uma placa do cache local: !sa-delplaca <placa>"
			},
			delPlaca: {
				method: "delPlaca",
				description: "Alias de delplaca"
			}
		};

		// Cache temporário para forçar entrada em grupos bloqueados
		this.forceJoinCache = new Map();

		// Timer do modo silencioso global
		this.silentModeTimer = null;
	}

	/**
	 * Obtém o nome do método para um comando super admin
	 * @param {string} command - Nome do comando
	 * @returns {string|null} - Nome do método ou null se não encontrado
	 */
	getCommandMethod(command) {
		if (this.commandMap[command]) {
			return this.commandMap[command].method;
		}
		const lower = command.toLowerCase();
		const entry = Object.entries(this.commandMap).find(([k]) => k.toLowerCase() === lower);
		return entry ? entry[1].method : null;
	}

	/**
	 * Verifica se um usuário é super admin
	 * @param {string} userId - ID do usuário a verificar
	 * @returns {boolean} - True se o usuário for super admin
	 */
	isSuperAdmin(userId) {
		return this.adminUtils.isSuperAdmin(userId);
	}

	isComuAdmin(bot, userId) {
		return this.adminUtils.isComuAdmin(userId, bot);
	}

	/**
	 * Extrai o código de convite de uma URL do WhatsApp ou retorna o próprio código limpo.
	 * Suporta formatos como:
	 * - https://chat.whatsapp.com/D17CRtfxTCM1bCVYdmVyZs
	 * - http://chat.whatsapp.com/D17CRtfxTCM1bCVYdmVyZs
	 * - chat.whatsapp.com/D17CRtfxTCM1bCVYdmVyZs
	 * - https://chat.whatsapp.com/invite/D17CRtfxTCM1bCVYdmVyZs
	 * - D17CRtfxTCM1bCVYdmVyZs
	 * @param {string} input - URL ou código do convite
	 * @returns {string} - Código de convite extraído
	 */
	extractInviteCode(input) {
		if (!input || typeof input !== "string") return "";
		const trimmed = input.trim();
		const match = trimmed.match(
			/(?:https?:\/\/)?(?:www\.)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/i
		);
		if (match) {
			return match[1];
		}
		return trimmed.replace(/^\/+|\/+$/g, "").split("?")[0];
	}

	async manageGameEvent(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ *Uso do comando:*\n" +
						"`!sa-evento <jogo> <tipo> <valor%> <duracao_em_horas>`\n\n" +
						"📌 *Jogos e Tipos suportados:*\n" +
						"• *pesca*: `peso` (aumenta o peso dos peixes), `lendario` (aumenta chance de lendários)\n" +
						"• *waifu*: `raros` (aumenta chance de raros/épicos/lendários), `wish` (aumenta wishlist)\n" +
						"• *slots*: `vitoria` (aumenta chance de vitória), `moedas` (prêmio em moedas), `iscas` (prêmio em iscas)\n" +
						"• *fazenda*: `apodrecer` (aumenta o tempo que as plantas demoram para apodrecer), `fortuna` (aumenta ganho de moedas em todas as fontes)\n\n" +
						"📌 *Exemplos:*\n" +
						"• `!sa-evento pesca peso 15 4` (+15% peso por 4h)\n" +
						"• `!sa-evento pesca lendario 50 24` (+50% lendários por 24h)\n" +
						"• `!sa-evento waifus raros 50 12` (+50% raros por 12h)\n" +
						"• `!sa-evento waifus wish 25 6` (+25% wishlist por 6h)\n" +
						"• `!sa-evento slots vitoria 30 8` (+30% vitória por 8h)\n" +
						"• `!sa-evento fazenda apodrecer 30 24` (+30% tempo de apodrecimento por 24h)\n" +
						"• `!sa-evento fazenda fortuna 30 12` (+30% moedas por 12h)\n" +
						"• `!sa-evento pesca peso 0` (Cancela o evento)"
				});
			}

			const [gameInput, typeInput, valueInput, durationInput] = args;
			const cleanValue = valueInput ? parseFloat(String(valueInput).replace(",", ".")) : 0;
			const cleanDuration = durationInput ? parseFloat(String(durationInput).replace(",", ".")) : 0;

			const result = await GameEventService.setEvent(
				gameInput,
				typeInput,
				cleanValue,
				cleanDuration,
				message.author
			);

			return new ReturnMessage({
				chatId,
				content: result.message
			});
		} catch (error) {
			this.logger.error("Erro no comando manageGameEvent:", error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao gerenciar evento temporário."
			});
		}
	}

	async listGameEvents(bot, message) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas administradores podem usar este comando."
				});
			}

			const events = GameEventService.getActiveEvents();
			if (!events || events.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "ℹ️ Nenhum evento temporário ativo no momento."
				});
			}

			let reply = "🎉 *EVENTOS TEMPORÁRIOS ATIVOS:*\n\n";
			for (const ev of events) {
				const start = new Date(ev.startTime).toLocaleString("pt-BR", {
					timeZone: "America/Sao_Paulo"
				});
				const end = new Date(ev.endTime).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
				reply += `🎮 *Jogo:* ${ev.game.toUpperCase()}\n`;
				reply += `🏷️ *Tipo:* ${ev.type}\n`;
				reply += `📈 *Bônus:* +${ev.value}% (multiplicador ${ev.multiplier}x)\n`;
				reply += `⏳ *Expira em:* ${ev.remainingText} (${end})\n`;
				reply += `📅 *Início:* ${start}\n\n`;
			}
			reply += `_Para cancelar: \`!sa-evento <jogo> <tipo> 0\`_`;

			return new ReturnMessage({
				chatId,
				content: reply.trim()
			});
		} catch (error) {
			this.logger.error("Erro no comando listGameEvents:", error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao listar eventos temporários."
			});
		}
	}

	async instantGameEvent(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ *Uso do comando de Evento Instantâneo:*\n" +
						"`!sa-instantaneo <jogo> <tipo> <quantidade>`\n\n" +
						"📌 *Jogos e Tipos suportados:*\n" +
						"• *slots*: `moedas` (adiciona moedas do slots para toda a comunidade)\n" +
						"• *fazenda*: `moedas` (adiciona moedas da fazenda para todos), `bags` (distribui sacolas com sementes)\n" +
						"• *waifu*: `zinthos` (adiciona zinthos para toda a comunidade), `rolls` (adiciona rolls extras)\n" +
						"• *pesca*: `iscas` (adiciona iscas para todos os pescadores), `buff` (concede buff aleatório com N usos)\n\n" +
						"📌 *Exemplos:*\n" +
						"• `!sa-instantaneo slots moedas 500`\n" +
						"• `!sa-instantaneo fazenda moedas 1000`\n" +
						"• `!sa-instantaneo fazenda bags 3`\n" +
						"• `!sa-instantaneo waifu zinthos 50`\n" +
						"• `!sa-instantaneo waifu rolls 5`\n" +
						"• `!sa-instantaneo pesca iscas 20`\n" +
						"• `!sa-instantaneo pesca buff 3`"
				});
			}

			const [gameInput, typeInput, amountInput] = args;
			const normGame = GameEventService.normalizeGame(gameInput);
			if (!normGame) {
				return new ReturnMessage({
					chatId,
					content: "❌ Jogo inválido. Jogos suportados: `slots`, `fazenda`, `waifu`, `pesca`."
				});
			}

			const cleanType = String(typeInput).toLowerCase().trim();
			const rawAmount = String(amountInput || "").trim();
			const amount = parseInt(rawAmount, 10);
			if (isNaN(amount) || amount === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"❌ Quantidade inválida. Informe um número inteiro diferente de zero (positivo para conceder ou negativo para remover)."
				});
			}
			const isDeduction = amount < 0;
			const absAmount = Math.abs(amount);
			const actionWord = isDeduction ? `recolhidas *-${absAmount}` : `distribuídas *+${absAmount}`;
			const actionWordMasc = isDeduction
				? `recolhidos *-${absAmount}`
				: `distribuídos *+${absAmount}`;

			// Slots
			if (normGame === "slots") {
				if (cleanType === "moedas" || cleanType === "moeda" || cleanType === "coins") {
					await this.database.dbRun("slots", "UPDATE slots_users SET coins = MAX(0, coins + ?)", [
						amount
					]);
					const count =
						(await this.database.dbGet("slots", "SELECT COUNT(*) as c FROM slots_users"))?.c || 0;
					return new ReturnMessage({
						chatId,
						content: `🎰 *${isDeduction ? "REMOÇÃO DE MOEDAS DE SLOTS" : "EVENTO INSTANTÂNEO DE SLOTS"}!* 🎰\n\n💰 Foram ${actionWord} moedas de slots* para todos os *${count} jogadores* da comunidade!${isDeduction ? "\n_Nenhum saldo foi deixado negativo._" : ""}`
					});
				}
				return new ReturnMessage({
					chatId,
					content: "❌ Tipo inválido para slots. Tipos suportados: `moedas`."
				});
			}

			// Fazenda
			if (normGame === "fazenda") {
				const ShadowGardenClient = require("../services/ShadowGardenClient");
				const jardimClient = new ShadowGardenClient();

				if (
					cleanType === "moedas" ||
					cleanType === "moeda" ||
					cleanType === "coins" ||
					cleanType === "fortuna"
				) {
					const res = await jardimClient.adminGiveAll({
						coins: amount,
						reason: "evento_instantaneo_fazenda"
					});
					const count = res.playersAffected || res.count || "todos os";
					return new ReturnMessage({
						chatId,
						content: `🌱 *EVENTO INSTANTÂNEO DA FAZENDA!* 🌱\n\n💰 Foram distribuídas *+${amount} moedas do Jardim* para *${count} fazendeiros* da comunidade!`
					});
				}

				if (
					cleanType === "bags" ||
					cleanType === "bag" ||
					cleanType === "sacola" ||
					cleanType === "sacolas"
				) {
					const { openSacolasDoCoveiro } = require("../functions/SlotsGame");
					const openedSeeds = openSacolasDoCoveiro(amount);
					const items = Object.entries(openedSeeds).map(([itemId, data]) => ({
						itemId,
						amount: data.count
					}));

					const res = await jardimClient.adminGiveAll({
						items,
						reason: "evento_instantaneo_bags"
					});
					const count = res.playersAffected || res.count || "todos os";
					const seedsSummary = Object.values(openedSeeds)
						.map((s) => `• ${s.name}: *+${s.count}x*`)
						.join("\n");

					return new ReturnMessage({
						chatId,
						content: `🌱 *EVENTO INSTANTÂNEO DA FAZENDA!* 🌱\n\n🎒 Foram distribuídas *${amount} Sacolas do Coveiro* para *${count} fazendeiros* da comunidade!\n\n🌾 *Sementes entregues em cada mochila:*\n${seedsSummary}`
					});
				}

				return new ReturnMessage({
					chatId,
					content: "❌ Tipo inválido para fazenda. Tipos suportados: `moedas`, `bags`."
				});
			}

			// Waifu
			if (normGame === "waifu") {
				const WaifuCommands = require("../functions/WaifuCommands");

				if (
					cleanType === "zinthos" ||
					cleanType === "zintho" ||
					cleanType === "kakera" ||
					cleanType === "moedas"
				) {
					const res = await WaifuCommands.grantZinthosAll(amount, { source: "INSTANT_EVENT" });
					const count = res.count || "todos os";
					return new ReturnMessage({
						chatId,
						content: `🌸 *EVENTO INSTANTÂNEO DE WAIFUS!* 🌸\n\n🪙 Foram distribuídos *+${amount} Zinthos* para *${count} jogadores* da comunidade!`
					});
				}

				if (
					cleanType === "rolls" ||
					cleanType === "roll" ||
					cleanType === "giros" ||
					cleanType === "giro"
				) {
					// Obtém todos os IDs cadastrados na base de Waifus
					const userIds = await WaifuCommands.getAllWaifuUserIds();
					const now = Date.now();

					// Atualiza todos os usuários já existentes em farm_bonus_inventory
					await this.database.dbRun(
						"core",
						"UPDATE farm_bonus_inventory SET rolls = COALESCE(rolls, 0) + ?, updated_at = ?",
						[amount, now]
					);

					// Insere ou incrementa os usuários do Waifuletes que ainda não tinham registro no banco local
					if (userIds && userIds.length > 0) {
						for (const uId of userIds) {
							await this.database.dbRun(
								"core",
								`INSERT INTO farm_bonus_inventory (user_id, rolls, tickets, updated_at)
								 VALUES (?, ?, 0, ?)
								 ON CONFLICT(user_id) DO UPDATE SET rolls = COALESCE(rolls, 0) + excluded.rolls, updated_at = excluded.updated_at`,
								[uId, amount, now]
							);
						}
					}

					const count =
						(await this.database.dbGet("core", "SELECT COUNT(*) as c FROM farm_bonus_inventory"))
							?.c ||
						userIds.length ||
						"todos os";
					return new ReturnMessage({
						chatId,
						content: `🌸 *EVENTO INSTANTÂNEO DE WAIFUS!* 🌸\n\n🎲 Foram distribuídos *+${amount} rolls extras* para *${count} jogadores* da comunidade!\n_Use \`!roll\` para aproveitar seus giros gratuitos!_`
					});
				}

				return new ReturnMessage({
					chatId,
					content: "❌ Tipo inválido para waifus. Tipos suportados: `zinthos`, `rolls`."
				});
			}

			// Pesca
			if (normGame === "pesca") {
				const FishingGame = require("../functions/FishingGame");

				if (
					cleanType === "iscas" ||
					cleanType === "isca" ||
					cleanType === "baits" ||
					cleanType === "bait"
				) {
					await this.database.dbRun(
						"fishing",
						"UPDATE fishing_users SET baits = MAX(0, baits + ?), last_bait_regen = ?",
						[amount, Date.now()]
					);
					const count =
						(await this.database.dbGet("fishing", "SELECT COUNT(*) as c FROM fishing_users"))?.c ||
						0;
					return new ReturnMessage({
						chatId,
						content: `🎣 *${isDeduction ? "REMOÇÃO DE ISCAS" : "EVENTO INSTANTÂNEO DE PESCA"}!* 🎣\n\n🪱 Foram ${actionWord} iscas* para *${count} pescadores* da comunidade!${isDeduction ? "\n_Nenhum saldo foi deixado negativo._" : ""}`
					});
				}

				if (cleanType === "buff" || cleanType === "buffs") {
					if (isDeduction) {
						return new ReturnMessage({
							chatId,
							content: "❌ Concessão de buffs aceita apenas valores positivos (quantidade de usos)."
						});
					}
					// Sorteia um buff positivo da lista UPGRADES do FishingGame
					const validUpgrades = FishingGame.UPGRADES.filter(
						(u) => u.effect !== "slots_coins" && u.effect !== "extra_baits"
					);
					const chosen = validUpgrades[Math.floor(Math.random() * validUpgrades.length)];
					const uses = amount > 0 ? amount : 3;

					// Insere o buff para todos os usuários registrados em fishing_users
					await this.database.dbRun(
						"fishing",
						`INSERT INTO fishing_buffs (user_id, effect_type, is_debuff, value, min_value, max_value, remaining_uses, original_name)
						 SELECT user_id, ?, 0, ?, ?, ?, ?, ? FROM fishing_users`,
						[
							chosen.effect,
							chosen.value ?? 0,
							chosen.minValue ?? 0,
							chosen.maxValue ?? 0,
							uses,
							chosen.name
						]
					);
					const count =
						(await this.database.dbGet("fishing", "SELECT COUNT(*) as c FROM fishing_users"))?.c ||
						0;
					return new ReturnMessage({
						chatId,
						content: `🎣 *EVENTO INSTANTÂNEO DE PESCA!* 🎣\n\n✨ Foi concedido o buff *${chosen.emoji} ${chosen.name}* (${uses} usos) para *${count} pescadores* da comunidade!\n_${chosen.description}_`
					});
				}

				return new ReturnMessage({
					chatId,
					content: "❌ Tipo inválido para pesca. Tipos suportados: `iscas`, `buff`."
				});
			}

			return new ReturnMessage({
				chatId,
				content: "❌ Jogo ou tipo não suportado."
			});
		} catch (error) {
			this.logger.error("Erro no comando instantGameEvent:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao distribuir evento instantâneo: ${error.message}`
			});
		}
	}

	async instantSlotsEvent(bot, message, args) {
		return this.instantGameEvent(bot, message, ["slots", ...args]);
	}

	async instantFazendaEvent(bot, message, args) {
		return this.instantGameEvent(bot, message, ["fazenda", ...args]);
	}

	async instantWaifuEvent(bot, message, args) {
		return this.instantGameEvent(bot, message, ["waifu", ...args]);
	}

	async instantPescaEvent(bot, message, args) {
		return this.instantGameEvent(bot, message, ["pesca", ...args]);
	}

	async wakeOnLan(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;
			if (args[0]) {
				const macAddress = args[0].trim();
				if (/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(macAddress)) {
					execFile("wakeonlan", [macAddress], (err) => {
						if (err) this.logger.error(`Erro ao enviar magic packet para ${macAddress}:`, err);
					});
					return new ReturnMessage({
						chatId: message.group ?? message.author,
						content: `✅ Sending magic packet to 255.255.255.255:9 with ${macAddress}`
					});
				} else {
					return new ReturnMessage({
						chatId: message.group ?? message.author,
						content: `❌ Mac inválido '${macAddress}' (${macAddress.length})`
					});
				}
			}
		} catch (error) {
			this.logger.error("Erro no comando wakeOnLan:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async botStats(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) return;

			const gruposBot = (await bot.listGroups()) ?? [];
			const groups = await this.database.getGroups();

			const now = Date.now();
			const periods = {
				year: now - 365 * 24 * 60 * 60 * 1000,
				threeMonths: now - 91 * 24 * 60 * 60 * 1000,
				twoMonths: now - 61 * 24 * 60 * 60 * 1000,
				month: now - 30 * 24 * 60 * 60 * 1000,
				week: now - 7 * 24 * 60 * 60 * 1000,
				day: now - 24 * 60 * 60 * 1000,
				hour: now - 60 * 60 * 1000
			};

			// Carrega estatísticas para todos os períodos em paralelo
			const statsPromises = Object.entries(periods).map(async ([key, startDate]) => {
				const stats = await bot.loadReport.getStatistics({
					startDate,
					endDate: now,
					botId: bot.id
				});
				return { key, stats };
			});

			const results = await Promise.all(statsPromises);
			const periodStats = results.reduce((acc, { key, stats }) => {
				acc[key] = stats;
				return acc;
			}, {});

			const formatNum = (num) => (num ?? 0).toLocaleString("pt-BR");

			const header =
				`🤖 *${bot.id}* - Estatísticas\n\n` +
				`📊 *Total Mensagens:*\n` +
				`- 1 Hora: ${formatNum(periodStats.hour.totalMessages)}\n` +
				`- 24 Horas: ${formatNum(periodStats.day.totalMessages)}\n` +
				`- 7 Dias: ${formatNum(periodStats.week.totalMessages)}\n` +
				`- 30 Dias: ${formatNum(periodStats.month.totalMessages)}\n` +
				`- 365 Dias: ${formatNum(periodStats.year.totalMessages)}\n`;

			const groupStats = gruposBot.map((grupo) => {
				const group = groups.find((g) => g.id === grupo.JID);
				const name = group?.name ?? "Sem registro";
				const memberCount = grupo.Participants ? grupo.Participants.length : "?";

				// Coleta stats do grupo para cada período
				const sYear = periodStats.year.byGroup[grupo.JID] ?? 0;
				const sThreeMonths = periodStats.threeMonths.byGroup[grupo.JID] ?? 0;
				const sTwoMonths = periodStats.twoMonths.byGroup[grupo.JID] ?? 0;
				const sMonth = periodStats.month.byGroup[grupo.JID] ?? 0;
				const sWeek = periodStats.week.byGroup[grupo.JID] ?? 0;
				const sDay = periodStats.day.byGroup[grupo.JID] ?? 0;
				const sHour = periodStats.hour.byGroup[grupo.JID] ?? 0;

				return {
					grupo,
					name,
					memberCount,
					sYear,
					sThreeMonths,
					sTwoMonths,
					sMonth,
					sWeek,
					sDay,
					sHour
				};
			});

			// Ordena por mensagens: Hoje > Hora > Semana > Mês > Ano
			groupStats.sort((a, b) => {
				if (b.sDay !== a.sDay) return b.sDay - a.sDay;
				if (b.sHour !== a.sHour) return b.sHour - a.sHour;
				if (b.sWeek !== a.sWeek) return b.sWeek - a.sWeek;
				if (b.sMonth !== a.sMonth) return b.sMonth - a.sMonth;
				return b.sYear - a.sYear;
			});

			const listGroups = groupStats
				.map((item) => {
					const { grupo, name, memberCount, sYear, sMonth, sWeek, sDay, sHour } = item;
					return `- [${name}] ${grupo.Name}: _${memberCount} membros_ (${sDay}/hj, ${sHour}/hr, ${sWeek}/s, ${sMonth}/m, ${sYear}/a)`;
				})
				.join("\n");

			// Categoriza inativos
			const inactive = {
				week: [],
				month: [],
				twoMonths: [],
				threeMonths: []
			};

			groupStats.forEach((item) => {
				if (item.sThreeMonths === 0) {
					inactive.threeMonths.push(item);
				} else if (item.sTwoMonths === 0) {
					inactive.twoMonths.push(item);
				} else if (item.sMonth === 0) {
					inactive.month.push(item);
				} else if (item.sWeek === 0) {
					inactive.week.push(item);
				}
			});

			const formatInactiveList = (list) =>
				list.length > 0
					? list.map((item) => `  • ${item.name} (${item.grupo.Name})`).join("\n")
					: "  _(nenhum)_";

			const inactiveSection =
				`🛑 *Grupos Inativos*\n\n` +
				`*Há +3 meses (${inactive.threeMonths.length}):*\n${formatInactiveList(inactive.threeMonths)}\n\n` +
				`*Há +2 meses (${inactive.twoMonths.length}):*\n${formatInactiveList(inactive.twoMonths)}\n\n` +
				`*Há +1 mês (${inactive.month.length}):*\n${formatInactiveList(inactive.month)}\n\n` +
				`*Há +1 semana (${inactive.week.length}):*\n${formatInactiveList(inactive.week)}`;

			const dadosBot = `${header}\n- *${gruposBot.length} grupos:*
${listGroups}\n\n${inactiveSection}`;

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: dadosBot
			});
		} catch (error) {
			this.logger.error("Erro no comando botStats:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async iaStats(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const StatsService = require("../services/StatsService");
			const statsService = new StatsService();
			const stats = await statsService.getAllStats();

			const formatNum = (num) => (num ?? 0).toLocaleString("pt-BR");

			let response = "🤖 *Estatísticas de IA*\n\n";

			// LLM Stats
			response += "🧠 *LLM (Grandes Modelos de Linguagem)*\n";
			response += `- Total Requisições: ${formatNum(stats.llm.total_requests)}\n`;
			response += `- Tokens Entrada: ${formatNum(stats.llm.total_input_tokens)}\n`;
			response += `- Tokens Saída: ${formatNum(stats.llm.total_output_tokens)}\n\n`;

			response += "*Por Tipo:*\n";
			for (const [type, data] of Object.entries(stats.llm.by_type)) {
				if (data.requests > 0) {
					response += `- ${type.toUpperCase()}: ${formatNum(data.requests)} reqs (${formatNum(data.input_tokens)} in / ${formatNum(data.output_tokens)} out)\n`;
				}
			}

			response += "\n*Por Provedor:*\n";
			for (const [provider, data] of Object.entries(stats.llm.by_provider)) {
				response += `- ${provider}: ${formatNum(data.requests)} reqs\n`;
			}

			// ComfyUI Stats
			response += "\n🎨 *ComfyUI (Geração de Imagens)*\n";
			response += `- Total Imagens: ${formatNum(stats.comfyui.total_images)}\n`;
			for (const [res, count] of Object.entries(stats.comfyui.by_resolution)) {
				response += `- ${res}: ${formatNum(count)}\n`;
			}

			// Speech Stats
			response += "\n🎙️ *Speech (Voz e Áudio)*\n";
			response += "*TTS (Texto para Voz):*\n";
			response += `- Requisições: ${formatNum(stats.speech.tts.total_requests)}\n`;
			response += `- Caracteres: ${formatNum(stats.speech.tts.total_chars)}\n`;
			response += `- Duração Total: ${formatNum(Math.round(stats.speech.tts.total_duration_sec))}s\n`;
			response += `- Tempo Médio Proc: ${formatNum(Math.round(stats.speech.tts.avg_processing_time_ms))}ms\n\n`;

			response += "*STT (Voz para Texto):*\n";
			response += `- Requisições: ${formatNum(stats.speech.stt.total_requests)}\n`;
			response += `- Caracteres: ${formatNum(stats.speech.stt.total_chars)}\n`;
			response += `- Duração Áudio Total: ${formatNum(Math.round(stats.speech.stt.total_duration_sec))}s\n`;
			response += `- Tempo Médio Proc: ${formatNum(Math.round(stats.speech.stt.avg_processing_time_ms))}ms\n`;

			// Calculate duration
			const getMinTs = async (dbName, table) => {
				try {
					const rows = await this.database.dbAll(
						dbName,
						`SELECT MIN(timestamp) as ts FROM ${table}`
					);
					return rows[0]?.ts ? parseInt(rows[0].ts) : null;
				} catch (e) {
					return null;
				}
			};

			const minTimestamps = await Promise.all([
				getMinTs("llm_stats", "usage_stats"),
				getMinTs("media_stats", "comfy_stats"),
				getMinTs("bonsai_stats", "bonsai_stats"),
				getMinTs("media_stats", "speech_generation_stats"),
				getMinTs("media_stats", "speech_transcription_stats")
			]);

			const validTs = minTimestamps.filter((ts) => ts !== null && ts > 0);
			let durationText = "unknown period";
			if (validTs.length > 0) {
				const startTs = Math.min(...validTs);
				const now = Date.now();
				const days = Math.max(1, Math.ceil((now - startTs) / (1000 * 60 * 60 * 24)));
				durationText = `${days} days`;
			}

			const prompt = `Please analyze the following AI usage statistics collected over the last ${durationText}:

**LLM Usage:**
- Total Input Tokens: ${stats.llm.total_input_tokens}
- Total Output Tokens: ${stats.llm.total_output_tokens}
- Total Requests: ${stats.llm.total_requests}

**Image Generation:**
- Total Images Generated: ${stats.comfyui.total_images}

**Audio Processing:**
- TTS (Text-to-Speech) Total Duration: ${Math.round(stats.speech.tts.total_duration_sec)} seconds
- STT (Speech-to-Text) Total Duration: ${Math.round(stats.speech.stt.total_duration_sec)} seconds

**Task:**
Provide a cost approximation for this usage if it were billed using the 'gemini-2.5-flash-lite' model pricing for LLM.
For Image and Audio components, please estimate costs based on standard commercial API rates (e.g., typical market rates for image generation and speech processing).
Break down the cost by category and provide a total estimated cost.`;

			return [
				new ReturnMessage({
					chatId,
					content: response
				}),
				new ReturnMessage({
					chatId,
					content: prompt
				})
			];
		} catch (error) {
			this.logger.error("Erro no comando iaStats:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao obter estatísticas de IA."
			});
		}
	}

	async endYearMsg(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const filePath = path.join(this.dataPath, "textos", "end-year.txt");
			const fileContent = await fs.readFile(filePath, "utf8");

			bot.sendReturnMessages(
				new ReturnMessage({
					chatId,
					content: fileContent
				})
			);

			bot.sendReturnMessages(
				new ReturnMessage({
					chatId: bot.grupoAvisos,
					content: fileContent
				})
			);

			bot.sendReturnMessages(
				new ReturnMessage({
					chatId: bot.grupoAnuncios,
					content: fileContent
				})
			);
		} catch (error) {
			this.logger.error("Erro no comando endYearMsg:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async testeMsg(bot, message, args, group) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const resMsgValida = await bot.sendReturnMessages(
				new ReturnMessage({
					chatId,
					content: `\`\`\`\n${JSON.stringify(message, null, "  ")}\`\`\``
				}),
				group
			);
		} catch (error) {
			this.logger.error("Erro no comando testeMsg:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async sendMsg(bot, message, args, group) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um numero e a mensagem. Exemplo: !sa-sendMsg 123456@g.us Mensagem de texto"
				});
			}

			const chatToSend = args[0];
			let msg = "Teste";
			let caption = undefined;

			// Se há mensagem em quote, usa o conteúdo da mensagem quotada
			const hasQuote =
				message.hasQuotedMsg || typeof message.origin?.getQuotedMessage === "function";
			if (hasQuote) {
				try {
					const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
					if (quotedMsg) {
						// Determina se é mídia
						const isMidiaQuote =
							quotedMsg.hasMedia ||
							(quotedMsg.type && quotedMsg.type !== "text" && quotedMsg.type !== "chat");

						if (isMidiaQuote) {
							// Baixa e usa a mídia da mensagem quotada
							let mediaBaixada = null;
							if (typeof quotedMsg.downloadMedia === "function") {
								mediaBaixada = await quotedMsg.downloadMedia();
							} else if (quotedMsg.content && (quotedMsg.content.data || quotedMsg.content.url)) {
								mediaBaixada = quotedMsg.content;
							}
							if (mediaBaixada) {
								msg = mediaBaixada;
								// Usa a legenda da mensagem quotada (se houver); args[1+] sobrescrevem
								const captionQuote =
									(args.length > 1 ? args.slice(1).join(" ") : null) ||
									quotedMsg.caption ||
									quotedMsg.body ||
									null;
								if (captionQuote) {
									caption = captionQuote;
								}
							}
						} else {
							// Mensagem de texto: usa o conteúdo textual
							const textoQuote = quotedMsg.body || quotedMsg.content || quotedMsg.text || "";
							if (textoQuote) {
								msg = textoQuote;
							}
						}
						this.logger.info(
							`[sendMsg] Usando conteúdo de mensagem quotada (tipo: ${quotedMsg.type}) para enviar a ${chatToSend}`
						);
					}
				} catch (err) {
					this.logger.warn("[sendMsg] Erro ao obter mensagem quotada:", err);
				}
			} else if (args.length > 1) {
				msg = args.slice(1).join(" ");
			}

			if (msg === "IMAGEM") {
				msg = await bot.createMedia(path.join(this.dataPath, "ravenavip.png"));
				caption = "Legenda para IMAGEM";
			}

			if (msg === "AUDIO") {
				msg = await bot.createMedia(path.join(this.dataPath, "ravena_sample.mp3"));
				caption = "Legenda para AUDIO";
			}

			if (msg === "VIDEO") {
				msg = await bot.createMedia(path.join(this.dataPath, "example-video.mp4"));
				caption = "Legenda para VIDEO";
			}

			try {
				const resMsgValida = await bot.sendReturnMessages(
					new ReturnMessage({
						chatId: chatToSend,
						content: msg,
						caption
					}),
					group
				);

				return new ReturnMessage({
					chatId,
					content: `✅ Enviada msg '${msg}' com sucesso para ${chatToSend};\n${JSON.stringify(resMsgValida, null, "\t")}`
				});
			} catch (error) {
				this.logger.error("Erro ao enviar msg para chat:", error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao enviar msg para chat: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando sendMsg:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Entra em um grupo via link de convite
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async joinGroup(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, forneça um código de convite. Exemplo: !sa-joinGrupo abcd1234"
				});
			}

			// Obtém código de convite
			const inviteCode = this.extractInviteCode(args[0]);

			if (!inviteCode) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um código de convite válido. Exemplo: !sa-joinGrupo https://chat.whatsapp.com/abcd1234"
				});
			}

			// Verifica se está no cache de force join (tentativa repetida em menos de 1 min)
			const forceJoinKey = `${message.author}:${inviteCode}`;
			const isForced = this.forceJoinCache.has(forceJoinKey);

			if (!isForced) {
				// Verifica se o código está bloqueado no banco de dados
				const isBlocked = await this.database.isInviteBlocked(inviteCode, null);
				if (isBlocked) {
					// Adiciona ao cache por 1 minuto
					this.forceJoinCache.set(forceJoinKey, Date.now());
					setTimeout(() => {
						this.forceJoinCache.delete(forceJoinKey);
					}, 60000);

					return new ReturnMessage({
						chatId,
						content: `⚠️ Este código de convite está bloqueado. Use o comando novamente em menos de 1 minuto para forçar a entrada.`
					});
				}
			} else {
				// Limpa o cache após usar
				this.forceJoinCache.delete(forceJoinKey);
			}

			// Obtém dados do autor, se fornecidos
			let authorId = null;
			let authorName = null;

			if (args.length > 1) {
				authorId = args[1];
				// O nome pode conter espaços, então juntamos o resto dos argumentos
				if (args.length > 2) {
					authorName = args.slice(2).join(" ");
				}
			}

			try {
				let inviteInfoData = null;
				try {
					inviteInfoData = await bot.client.getInviteInfo(inviteCode);
				} catch (e) {}

				// Aceita o convite
				const joinResult = await bot.client.acceptInvite(inviteCode);

				if (joinResult.accepted) {
					try {
						const InviteSystem = require("../InviteSystem");
						InviteSystem.removeFromQueue(inviteCode);
					} catch (e) {}

					const finalGroupJid = inviteInfoData?.JID || null;
					await this.database.addInviteHistory({
						code: inviteCode,
						groupJid: finalGroupJid,
						authorId: authorId || message.author,
						authorName: authorName || "SuperAdmin",
						timestamp: Date.now(),
						reason: "SuperAdmin joinGrupo"
					});

					// Salva os dados do autor que enviou o convite para uso posterior
					await this.database.savePendingJoin(inviteCode, {
						authorId: authorId || message.author,
						authorName: authorName || "SuperAdmin",
						groupJid: finalGroupJid
					});

					return new ReturnMessage({
						chatId,
						content: `✅ Entrou com sucesso no grupo com código de convite ${inviteCode}`
					});
				} else {
					const msgErro = joinResult.error ? `\n> ${joinResult.error}` : "";
					return new ReturnMessage({
						chatId,
						content: `❌ Falha ao entrar no grupo com código de convite ${inviteCode}${msgErro}`
					});
				}
			} catch (error) {
				this.logger.error("Erro ao aceitar convite de grupo:", error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao entrar no grupo: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando joinGroup:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Entra em um grupo via link de convite, SEM enviar mensagem de boas-vindas
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async joinGroupSilent(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um código de convite. Exemplo: !sa-joinGrupoSilencioso abcd1234"
				});
			}

			const inviteCode = this.extractInviteCode(args[0]);
			if (!inviteCode) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um código de convite válido. Exemplo: !sa-joinGrupoSilencioso https://chat.whatsapp.com/abcd1234"
				});
			}

			// Inicializa o set de joins silenciosos no bot (se ainda não existir)
			if (!bot.silentJoinGroups) {
				bot.silentJoinGroups = new Set();
			}

			// Busca as informações do grupo via invite code para obter o JID antes de entrar
			let groupJid = null;
			try {
				const info = await bot.inviteInfo(inviteCode);
				// A resposta tem a estrutura { JID, Name, ... }
				groupJid = info?.JID ?? info?.data?.JID ?? null;
				this.logger.info(
					`[joinGroupSilent] Invite info para '${inviteCode}': JID=${groupJid}, Nome=${info?.Name ?? "?"}`
				);
			} catch (infoError) {
				this.logger.warn(
					`[joinGroupSilent] Não foi possível obter info do invite '${inviteCode}':`,
					infoError
				);
			}

			if (!groupJid) {
				return new ReturnMessage({
					chatId,
					content: `❌ Não foi possível obter o ID do grupo a partir do código de convite '${inviteCode}'. Verifique se o link é válido.`
				});
			}

			// Registra o JID na lista de joins silenciosos ANTES de entrar
			bot.silentJoinGroups.add(groupJid);
			this.logger.info(
				`[joinGroupSilent] Grupo ${groupJid} adicionado à lista de silentJoinGroups. Entrando silenciosamente...`
			);

			try {
				// Aceita o convite
				const joinResult = await bot.client.acceptInvite(inviteCode);

				if (joinResult.accepted) {
					try {
						const InviteSystem = require("../InviteSystem");
						InviteSystem.removeFromQueue(inviteCode);
					} catch (e) {}

					await this.database.addInviteHistory({
						code: inviteCode,
						groupJid,
						authorId: message.author,
						authorName: "SuperAdmin",
						timestamp: Date.now(),
						reason: "SuperAdmin joinGrupoSilencioso"
					});

					await this.database.savePendingJoin(inviteCode, {
						authorId: message.author,
						authorName: "SuperAdmin",
						groupJid
					});

					return new ReturnMessage({
						chatId,
						content: `✅ Entrou silenciosamente no grupo *${groupJid}* com código de convite ${inviteCode}\n🔇 _Nenhuma mensagem de boas-vindas será enviada._`
					});
				} else {
					// Remove do set pois o join falhou
					bot.silentJoinGroups.delete(groupJid);
					const msgErro = joinResult.error ? `\n> ${joinResult.error}` : "";
					return new ReturnMessage({
						chatId,
						content: `❌ Falha ao entrar no grupo com código de convite ${inviteCode}${msgErro}`
					});
				}
			} catch (error) {
				// Remove do set pois o join falhou
				bot.silentJoinGroups.delete(groupJid);
				this.logger.error("Erro ao aceitar convite de grupo (silencioso):", error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao entrar no grupo: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando joinGroupSilent:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Exibe informações de um convite de grupo (histórico, bot, estadias etc)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando [link ou codigo]
	 * @returns {Promise<ReturnMessage>}
	 */
	async inviteInfo(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um link ou código de convite. Exemplo: !sa-inviteInfo https://chat.whatsapp.com/abcd1234"
				});
			}

			const inviteCode = this.extractInviteCode(args[0]);
			if (!inviteCode) {
				return new ReturnMessage({
					chatId,
					content: "Código de convite inválido."
				});
			}

			const lines = [];
			lines.push(`🔗 *Convite:* chat.whatsapp.com/${inviteCode}`);

			// Busca informações do convite via API
			let inviteInfoData = null;
			try {
				inviteInfoData = await bot.client.getInviteInfo(inviteCode);
			} catch (e) {
				this.logger.warn(`[inviteInfo] Erro ao buscar invite info para ${inviteCode}:`, e.message);
			}

			if (inviteInfoData) {
				if (inviteInfoData.Name) lines.push(`🏷️ *Nome:* ${inviteInfoData.Name}`);
				if (inviteInfoData.JID) lines.push(`🫆 *ID:* ${inviteInfoData.JID}`);
				const pc = inviteInfoData.ParticipantCount ?? inviteInfoData.participantCount ?? null;
				if (pc !== null) lines.push(`👥 *Membros:* ${pc}`);
				const desc =
					inviteInfoData.Description || inviteInfoData.Desc || inviteInfoData.Topic || null;
				if (desc) lines.push(`📝 *Descrição:* ${desc}`);
			} else {
				lines.push(
					`⚠️ Não foi possível obter informações do convite via API (link expirado ou API indisponível).`
				);
			}

			// Busca histórico no banco de dados
			const groupJid = inviteInfoData?.JID || null;

			try {
				// Histórico de convites (quem já enviou este link)
				const inviteHistory = await this.database.getInviteHistoryByGroup(groupJid, inviteCode);
				if (inviteHistory && inviteHistory.length > 0) {
					lines.push(`\n📋 *Histórico de solicitações (${inviteHistory.length}):*`);
					inviteHistory.slice(0, 5).forEach((h, i) => {
						const dt = h.timestamp
							? new Date(h.timestamp).toLocaleString("pt-BR", {
									timeZone: "America/Sao_Paulo"
								})
							: "?";
						lines.push(
							`  ${i + 1}. ${h.author_name || "?"} (${(h.author_id || "").split("@")[0]}) - ${dt}`
						);
						if (h.reason) lines.push(`     _Motivo: ${h.reason}_`);
					});
					if (inviteHistory.length > 5) {
						lines.push(`  _(...mais ${inviteHistory.length - 5} registros)_`);
					}
				} else {
					lines.push(`\n📋 *Histórico de solicitações:* Nenhuma solicitação registrada.`);
				}

				// Histórico de estadias do bot no grupo
				if (groupJid) {
					const periods = await this.database.getGroupMembershipPeriods(groupJid);
					if (periods && periods.length > 0) {
						lines.push(`\n🚪 *Histórico de estadias do bot:*`);
						periods.forEach((p, idx) => {
							const joinDate = p.join_timestamp
								? new Date(p.join_timestamp).toLocaleString("pt-BR", {
										timeZone: "America/Sao_Paulo"
									})
								: "Desconhecido";
							const leaveDate = p.leave_timestamp
								? new Date(p.leave_timestamp).toLocaleString("pt-BR", {
										timeZone: "America/Sao_Paulo"
									})
								: "Ainda no grupo";
							let durationText = "";
							if (p.duration) {
								const sec = Math.floor(p.duration / 1000);
								const days = Math.floor(sec / 86400);
								const hours = Math.floor((sec % 86400) / 3600);
								const minutes = Math.floor((sec % 3600) / 60);
								const parts = [];
								if (days > 0) parts.push(`${days}d`);
								if (hours > 0) parts.push(`${hours}h`);
								if (minutes > 0) parts.push(`${minutes}m`);
								if (parts.length === 0) parts.push("menos de 1m");
								durationText = ` (${parts.join(" ")})`;
							}
							const botTag = p.bot_id ? ` [🤖 ${p.bot_id}]` : "";
							lines.push(
								`  ${idx + 1}.${botTag} 🟢 ${joinDate} até 🔴 ${leaveDate}${durationText}`
							);
						});
					} else {
						lines.push(`\n🚪 *Histórico de estadias:* Nenhuma estadia registrada neste grupo.`);
					}

					// Verifica saída manual
					const manualLeave = await this.database.getManualGroupLeave(groupJid).catch(() => null);
					if (manualLeave) {
						lines.push(
							`⚠️ *Saída manual registrada:* ${manualLeave.group_name || "Desconhecido"} [${manualLeave.bot_id || "?"}]`
						);
					}
				} else {
					lines.push(
						`\n🚪 *Histórico de estadias:* JID do grupo desconhecido (não foi possível consultar).`
					);
				}
			} catch (dbErr) {
				this.logger.error("[inviteInfo] Erro ao consultar banco de dados:", dbErr);
				lines.push(`❌ Erro ao consultar banco de dados: ${dbErr.message}`);
			}

			return new ReturnMessage({
				chatId,
				content: lines.join("\n")
			});
		} catch (error) {
			this.logger.error("Erro no comando inviteInfo:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao processar comando: ${error.message}`
			});
		}
	}

	/**
	 * Mostra a lista dos últimos 10 aceitos e toda a fila de invites pendentes com ETA
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>}
	 */
	async filaInvites(bot, message, args) {
		const chatId = message.group ?? message.author;

		if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		const InviteSystem = require("../InviteSystem");
		const accepted = InviteSystem.recentlyAccepted || [];
		const queue = InviteSystem.inviteQueue || [];

		let reply = "📋 *Status da Fila de Invites*\n\n";

		// Últimos 10 aceitos
		const lastAccepted = [...accepted].reverse().slice(0, 10);
		reply += `✅ *Últimos ${lastAccepted.length} Aceitos:*\n`;
		if (lastAccepted.length === 0) {
			reply += "_(nenhum convite aceito recentemente)_\n";
		} else {
			lastAccepted.forEach((a, i) => {
				const dt = new Date(a.acceptedAt).toLocaleString("pt-BR", {
					timeZone: "America/Sao_Paulo"
				});
				const botTag = a.botId ? `🤖 *${a.botId}*` : "";
				const authorTag = (a.authorId || "").split("@")[0];
				reply += `${i + 1}. *${a.authorName || "Desconhecido"}* (${authorTag}) → ${botTag}\n`;
				reply += `   🏷️ ${a.groupName || "Grupo"} • 🔗 \`${a.inviteCode}\` • ⏰ ${dt}\n`;
			});
		}

		reply += "\n";

		// Fila pendente
		reply += `⏳ *Fila Pendente (${queue.length}):*\n`;
		if (queue.length === 0) {
			reply += "_(fila vazia no momento)_\n";
		} else {
			queue.forEach((q, i) => {
				const eta = InviteSystem.getETA(i + 1);
				const enqStr = new Date(q.enqueuedAt).toLocaleString("pt-BR", {
					timeZone: "America/Sao_Paulo"
				});
				const authorTag = (q.authorId || "").split("@")[0];
				reply += `${i + 1}. *${q.authorName || "Desconhecido"}* (${authorTag})\n`;
				reply += `   🏷️ ${q.groupName || "Desconhecido"} • 🔗 \`${q.inviteCode}\`\n`;
				reply += `   ⏰ Previsão (ETA): *${eta.tempo}* (às *${eta.horaPrevista}*)\n`;
				reply += `   📥 Enfileirado: ${enqStr}\n`;
				if ((q.attempts || 0) > 0) {
					reply += `   ⚠️ Tentativas: ${q.attempts}/3\n`;
				}
			});
		}

		return new ReturnMessage({
			chatId,
			content: reply.trim()
		});
	}

	/**
	 * Toggle do modo silencioso global do bot (sem mensagens de boas-vindas por 30 min)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de status
	 */
	async toggleSilentMode(bot, message) {
		const chatId = message.group ?? message.author;

		if (!this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		const SILENT_DURATION_MS = 30 * 60 * 1000; // 30 minutos

		if (bot.joinSilencioso) {
			// Já está ativo — toggle para OFF
			bot.joinSilencioso = false;
			if (this.silentModeTimer) {
				clearTimeout(this.silentModeTimer);
				this.silentModeTimer = null;
			}
			this.logger.info(
				`[toggleSilentMode] Modo silencioso global DESATIVADO para o bot '${bot.id}'.`
			);
			return new ReturnMessage({
				chatId,
				content: `🔊 Modo silencioso *desativado*. O bot voltará a enviar mensagens de boas-vindas normalmente.`
			});
		} else {
			// Estava OFF — ativa por 30 minutos
			bot.joinSilencioso = true;
			this.logger.info(
				`[toggleSilentMode] Modo silencioso global ATIVADO para o bot '${bot.id}' por 30 minutos.`
			);

			// Cancela timer anterior se houver (não deveria, mas por segurança)
			if (this.silentModeTimer) {
				clearTimeout(this.silentModeTimer);
			}

			this.silentModeTimer = setTimeout(() => {
				bot.joinSilencioso = false;
				this.silentModeTimer = null;
				this.logger.info(
					`[toggleSilentMode] Modo silencioso global EXPIROU automaticamente para o bot '${bot.id}'.`
				);
				// Notifica o chat que o modo expirou
				bot
					.sendMessage(
						chatId,
						`🔊 Modo silencioso *expirou* automaticamente. O bot voltará a enviar mensagens de boas-vindas normalmente.`
					)
					.catch(() => {});
			}, SILENT_DURATION_MS);

			const expiraEm = new Date(Date.now() + SILENT_DURATION_MS).toLocaleTimeString("pt-BR", {
				hour: "2-digit",
				minute: "2-digit"
			});

			return new ReturnMessage({
				chatId,
				content: `🔇 Modo silencioso *ativado* por 30 minutos (expira às ${expiraEm}).\n\nO bot *não* enviará mensagens de boas-vindas ao entrar em grupos. Use o comando novamente para desativar antes do tempo.`
			});
		}
	}

	formatPhoneNumber(phone) {
		// Ensure only digits
		const digits = phone.replace(/\D/g, "");

		// Match and format
		const match = digits.match(/^(\d{2})(\d{2})(\d{5})(\d{4})$/);
		if (!match) return "Invalid number";

		const [, country, area, part1, part2] = match;
		return `+${country} (${area}) ${part1}-${part2}`;
	}

	/**
	 * Adiciona novo doador na lista
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async addNewDonate(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um número e nome do doador. Exemplo: !sa-addDonate 5512345678901 João Silva"
				});
			}

			// Extrai número e nome
			const numero = args[0].replace(/\D/g, ""); // Remove não-dígitos
			const donorName = args.slice(1).join(" ");

			if (!numero || numero.length < 10) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, forneça um número válido com código de país. Exemplo: 5512345678901"
				});
			}

			// Atualiza número do doador no banco de dados
			const success = await this.database.addDonation(donorName, 0, numero);

			if (success) {
				const variants = PhoneUtils.getPhoneVariants(numero);
				const allBots = this.database.botInstances || [bot];
				allBots.forEach((b) => {
					if (Array.isArray(b.whitelist)) {
						variants.forEach((v) => {
							if (!b.whitelist.includes(v)) b.whitelist.push(v);
						});
					}
				});

				let bonusMsg = "";
				try {
					const donor = await this.database.getDonorByName(donorName);
					if (donor && donor.valor > 0) {
						const bonusRes = await DonorBonusService.awardDonorBonuses(
							donor,
							donor.valor,
							donor.bonusesProcessedAmount || 0
						);
						const hasCosmeticsRes =
							bonusRes.cosmetics &&
							(bonusRes.cosmetics.backgrounds.length > 0 ||
								bonusRes.cosmetics.borders.length > 0);
						if (
							bonusRes.success &&
							bonusRes.delta &&
							(bonusRes.delta.deltaAmount > 0 || hasCosmeticsRes)
						) {
							bonusMsg = DonorBonusService.formatBonusMessage(bonusRes);
						}
					}
				} catch (errBonus) {
					this.logger.error("Erro ao conceder bônus no addNewDonate:", errBonus);
				}

				return [
					new ReturnMessage({
						chatId,
						content: `✅ ${donorName}, ${numero} adicionado com sucesso à lista!${bonusMsg}`
					})
				];
			} else {
				return new ReturnMessage({
					chatId,
					content: `❌ Falha ao atualizar doador.`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando addNewDonate:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Adiciona ou atualiza o número de WhatsApp de um doador
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async addDonorNumber(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um número e nome do doador. Exemplo: !sa-addDonateNumero 5512345678901 João Silva"
				});
			}

			// Extrai número e nome
			const numero = args[0].replace(/\D/g, ""); // Remove não-dígitos
			const donorName = args.slice(1).join(" ");

			if (!numero || numero.length < 10) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, forneça um número válido com código de país. Exemplo: 5512345678901"
				});
			}

			// Atualiza número do doador no banco de dados
			const success = await this.database.updateDonorNumber(donorName, numero);

			if (success) {
				let bonusMsg = "";
				try {
					const donor = await this.database.getDonorByName(donorName);
					if (donor && donor.valor > 0) {
						const bonusRes = await DonorBonusService.awardDonorBonuses(
							donor,
							donor.valor,
							donor.bonusesProcessedAmount || 0
						);
						const hasCosmeticsRes =
							bonusRes.cosmetics &&
							(bonusRes.cosmetics.backgrounds.length > 0 ||
								bonusRes.cosmetics.borders.length > 0);
						if (
							bonusRes.success &&
							bonusRes.delta &&
							(bonusRes.delta.deltaAmount > 0 || hasCosmeticsRes)
						) {
							bonusMsg = DonorBonusService.formatBonusMessage(bonusRes);
						}
					}
				} catch (errBonus) {
					this.logger.error("Erro ao conceder bônus no addDonorNumber:", errBonus);
				}

				// Pega contato do doador e envia junto pra poder add
				let cttDonate = await bot.createContact(numero);

				if (!cttDonate) {
					cttDonate = `${donorName} apoiador ${bot.nomeExibir || "ravenabot"}`;
				}

				this.logger.debug("[cttDonate]", cttDonate);

				return [
					new ReturnMessage({
						chatId,
						content: `✅ Número ${numero} adicionado com sucesso ao doador ${donorName}.${bonusMsg}`
					}),
					new ReturnMessage({
						chatId,
						content: cttDonate
					})
				];
			} else {
				return new ReturnMessage({
					chatId,
					content: `❌ Falha ao atualizar doador. Certifique-se que ${donorName} existe no banco de dados de doações.`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando addDonorNumber:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Une dois doadores
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async mergeDonors(bot, message, args, group) {
		try {
			if (!this.isSuperAdmin(message.author)) return;
			const chatId = message.group ?? message.author;

			// Obtém o texto completo do argumento
			const fullText = args.join(" ");

			if (!fullText.includes("##")) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, use o formato: !g-mergeDonates PrimeiroDoador##SegundoDoador"
				});
			}

			// Divide os nomes
			const [targetName, sourceName] = fullText.split("##").map((name) => name.trim());

			if (!targetName || !sourceName) {
				return new ReturnMessage({
					chatId,
					content:
						"Ambos os nomes de doadores devem ser fornecidos. Formato: !g-mergeDonates PrimeiroDoador##SegundoDoador"
				});
			}

			// Une doadores no banco de dados
			const success = await this.database.mergeDonors(targetName, sourceName);

			if (success) {
				return new ReturnMessage({
					chatId,
					content: `Doador ${sourceName} unido com sucesso a ${targetName}`
				});
			} else {
				return new ReturnMessage({
					chatId,
					content: `Falha ao unir doadores. Certifique-se que tanto ${targetName} quanto ${sourceName} existem no banco de dados de doações.`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando mergeDonors:", error);
			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao processar comando."
			});
		}
	}

	/**
	 * Renomeia um doador
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async renameDonor(bot, message, args, group) {
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId: message.group ?? message.author,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}
			const chatId = message.group ?? message.author;

			const fullText = args.join(" ");

			if (!fullText.includes("##")) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, use o formato: !sa-renameDonate Nome Original##Novo Nome"
				});
			}

			const [oldName, newName] = fullText.split("##").map((name) => name.trim());

			if (!oldName || !newName) {
				return new ReturnMessage({
					chatId,
					content:
						"Ambos os nomes devem ser fornecidos. Formato: !sa-renameDonate Nome Original##Novo Nome"
				});
			}

			if (oldName === newName) {
				return new ReturnMessage({
					chatId,
					content: "O novo nome é idêntico ao nome original."
				});
			}

			const result = await this.database.renameDonor(oldName, newName);

			if (result.success) {
				return new ReturnMessage({
					chatId,
					content: `✅ Doador "${oldName}" renomeado com sucesso para "${newName}".`
				});
			} else {
				return new ReturnMessage({
					chatId,
					content: `❌ ${result.error || `Falha ao renomear doador "${oldName}".`}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando renameDonor:", error);
			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao processar comando."
			});
		}
	}

	/**
	 * Atualiza valor de doação para um doador
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async updateDonationAmount(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um valor e nome do doador. Exemplo: !sa-addDonateValor 50.5 João Silva"
				});
			}

			// Extrai valor e nome
			const amountStr = args[0].replace(",", "."); // Trata vírgula como separador decimal
			const amount = parseFloat(amountStr);
			const donorName = args.slice(1).join(" ");

			if (isNaN(amount)) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, forneça um valor válido. Exemplo: 50.5"
				});
			}

			// Atualiza valor de doação no banco de dados
			const success = await this.database.updateDonationAmount(donorName, amount);

			if (success) {
				return new ReturnMessage({
					chatId,
					content: `✅ ${amount >= 0 ? "Adicionado" : "Subtraído"} ${Math.abs(amount).toFixed(2)} com sucesso ao doador ${donorName}`
				});
			} else {
				return new ReturnMessage({
					chatId,
					content: `❌ Falha ao atualizar doação. Certifique-se que ${donorName} existe no banco de dados de doações.`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando updateDonationAmount:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async removeFromSpecialGroups(bot, phoneNumber, specialGroups = [], message) {
		if (!this.isSuperAdmin(message.author)) return;

		const targetDigits = String(phoneNumber || "").replace(/\D/g, "");
		const groupsToProcess =
			specialGroups && specialGroups.length > 0 ? specialGroups : this.getSpecialGroups(bot);

		const results = {
			successes: 0,
			failures: 0,
			details: []
		};

		for (const groupId of groupsToProcess) {
			try {
				const chat = await bot.client.getChatById(groupId);

				// Verifica se o contato está no grupo
				if (chat) {
					this.logger.debug(`[removeFromSpecialGroups] `, { phoneNumber, chat });

					const participantToRemove = chat.participants?.find((p) => {
						const pId = p.id?._serialized || p.id || "";
						const pPn = p.PhoneNumber || p.phoneNumber || "";
						const pLid = p.LID || p.lid || "";
						return (
							pId === phoneNumber ||
							pPn === phoneNumber ||
							(targetDigits &&
								((pId && pId.replace(/\D/g, "") === targetDigits) ||
									(pPn && pPn.replace(/\D/g, "") === targetDigits) ||
									(pLid && pLid.replace(/\D/g, "") === targetDigits)))
						);
					});

					if (participantToRemove) {
						const toRemoveId =
							participantToRemove.id?._serialized ||
							participantToRemove.JID ||
							participantToRemove.id ||
							phoneNumber;
						// Remove a pessoa do grupo
						await chat.removeParticipants([toRemoveId]);
						results.successes++;
						results.details.push({
							groupId,
							groupName: chat.name,
							status: "success"
						});
					} else {
						results.details.push({
							groupId,
							groupName: chat.name,
							status: "not_present"
						});
					}
				}
			} catch (error) {
				this.logger.error(`Erro ao remover ${phoneNumber} do grupo especial ${groupId}:`, error);
				results.failures++;
				results.details.push({
					groupId,
					error: error.message,
					status: "error"
				});
			}
		}

		return results;
	}

	/**
	 * Retorna a lista de JIDs de grupos especiais/protegidos (skip ban).
	 * Inclui os grupos definidos em GRUPOS_SKIP_BAN e grupos oficiais do .env / bot.
	 */
	getSpecialGroups(bot) {
		const groups = new Set();

		// 1. Variável de ambiente dedicada GRUPOS_SKIP_BAN / gruposSkipBan
		const envSkipBan = process.env.GRUPOS_SKIP_BAN || process.env.gruposSkipBan;
		if (envSkipBan) {
			envSkipBan
				.split(",")
				.map((g) => g.trim())
				.filter(Boolean)
				.forEach((g) => groups.add(g));
		}

		// 2. Grupos oficiais conhecidos do .env
		if (process.env.GRUPO_LOGS) groups.add(process.env.GRUPO_LOGS.trim());
		if (process.env.GRUPO_PESCA) groups.add(process.env.GRUPO_PESCA.trim());
		if (process.env.GRUPO_INTERACAO) groups.add(process.env.GRUPO_INTERACAO.trim());
		if (process.env.GRUPO_DOWNLOADS) groups.add(process.env.GRUPO_DOWNLOADS.trim());
		if (process.env.GRUPO_STICKERS) groups.add(process.env.GRUPO_STICKERS.trim());
		if (process.env.GRUPO_AVISOS) groups.add(process.env.GRUPO_AVISOS.trim());
		if (process.env.GRUPO_ANUNCIOS) groups.add(process.env.GRUPO_ANUNCIOS.trim());

		// 3. Grupos especiais do próprio bot
		if (bot) {
			if (bot.grupoLogs) groups.add(bot.grupoLogs);
			if (bot.grupoInteracao) groups.add(bot.grupoInteracao);
			if (bot.grupoAvisos) groups.add(bot.grupoAvisos);
			if (bot.grupoAnuncios) groups.add(bot.grupoAnuncios);
		}

		return Array.from(groups);
	}

	/**
	 * Verifica se um grupo é especial/protegido (não deve ser deixado)
	 */
	isSpecialGroup(groupId, groupName, specialGroupsList = []) {
		if (!groupId) return false;
		const cleanGroupId = groupId.split("@")[0] + "@g.us";
		if (
			specialGroupsList &&
			specialGroupsList.some((sg) => sg === groupId || sg === cleanGroupId)
		) {
			return true;
		}

		const nameLower = groupName ? groupName.toLowerCase() : "";
		return (
			nameLower.includes("gpzuera") ||
			nameLower.includes("rapescas") ||
			nameLower.includes("ravdownloads") ||
			nameLower.includes("legionlog") ||
			nameLower.includes("rav-stickers") ||
			nameLower.includes("stickers")
		);
	}

	/**
	 * Coleta todos os identificadores (telefones e LIDs) de membros de grupos oficiais
	 * para que NUNCA sejam bloqueados por engano.
	 */
	async getOfficialGroupMembers(bot, specialGroupsList = []) {
		const protectedMembers = new Set();
		if (!specialGroupsList || specialGroupsList.length === 0) return protectedMembers;

		let enabledBots = [];
		try {
			const fs = require("fs");
			const bots = JSON.parse(fs.readFileSync("bots.json", "utf8")) || [];
			enabledBots = bots.filter((b) => b.enabled && !b.useTelegram && !b.useDiscord);
		} catch (_) {}

		const axios = require("axios");
		const apiUrl = (process.env.WHATS_GO_API_URL || "http://whatsgoapi:8080").replace(/\/$/, "");
		const apiKey = process.env.WHATS_GO_API_KEY;

		for (const groupJid of specialGroupsList) {
			let participants = null;

			// Tenta com o próprio bot primeiro
			try {
				const chat = await bot.client.getChatById(groupJid);
				if (
					chat &&
					Array.isArray(chat.participants) &&
					chat.participants.length > 0 &&
					!chat.notInGroup
				) {
					participants = chat.participants;
				}
			} catch (_) {}

			// Se o bot não estiver no grupo, consulta as outras instâncias habilitadas via WhatsGo
			if (!participants && apiKey && enabledBots.length > 0) {
				for (const b of enabledBots) {
					const instanceName = b.goID ?? b.nome;
					try {
						const res = await axios.post(
							`${apiUrl}/group/info`,
							{ groupJid },
							{
								headers: {
									apikey: apiKey,
									instance: instanceName,
									"Content-Type": "application/json"
								},
								timeout: 3000
							}
						);
						const data = res.data?.data || res.data;
						if (Array.isArray(data?.Participants) && data.Participants.length > 0) {
							participants = data.Participants;
							break;
						}
					} catch (_) {}
				}
			}

			if (participants) {
				for (const p of participants) {
					const fields = [
						p.PhoneNumber,
						p.phoneNumber,
						p.LID,
						p.lid,
						p.JID,
						p.jid,
						p.id?._serialized,
						p.id
					];
					for (const f of fields) {
						if (f && typeof f === "string") {
							const cleanDigits = f.replace(/@.*/, "").replace(/\D/g, "");
							if (cleanDigits) protectedMembers.add(cleanDigits);
							protectedMembers.add(f);
						}
					}
				}
			}
		}

		return protectedMembers;
	}

	/**
	 * Bloqueia convites de um usuário
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async blockInvites(bot, message, args) {
		const chatId = message.group ?? message.author;

		// Verifica se o usuário é um super admin
		if (!message.isSystem && !this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId,
				content:
					"Por favor, forneça um número de telefone para bloquear. Exemplo: !sa-blockInvites +5511999999999 [inviteCode]"
			});
		}

		let phoneNumber = "";
		let inviteCode = null;

		if (args.length === 1) {
			if (args[0].includes("chat.whatsapp.com")) {
				inviteCode = this.extractInviteCode(args[0]);
			} else {
				const cleanArg = args[0].replace(/\D/g, "");
				// Se o argumento for um invite code (20+ chars e poucos dígitos)
				if (args[0].length >= 20 && cleanArg.length < 8) {
					inviteCode = this.extractInviteCode(args[0]);
				} else {
					phoneNumber = cleanArg.split("@")[0];
				}
			}
		} else {
			phoneNumber = args[0].replace(/\D/g, "").split("@")[0];
			inviteCode = this.extractInviteCode(args[1]);
		}

		const blockedList = new Set();
		if (phoneNumber) blockedList.add(phoneNumber);
		let inviteInfoData = null;

		if (inviteCode) {
			try {
				const infoResponse = await bot.client.getInviteInfo(inviteCode);
				if (infoResponse) {
					inviteInfoData = infoResponse;

					const addId = (id) => {
						if (!id) return;
						const cleanId = id.split("@")[0];
						if (cleanId) blockedList.add(cleanId);
					};

					addId(inviteInfoData.JID);
					addId(inviteInfoData.OwnerJID);
					addId(inviteInfoData.OwnerPN);

					if (Array.isArray(inviteInfoData.Participants)) {
						for (const p of inviteInfoData.Participants) {
							addId(p.JID);
							addId(p.PhoneNumber);
							addId(p.LID);
						}
					}
				}
			} catch (error) {
				this.logger.error("Erro ao obter info do invite no blockInvites:", error);
			}
		}

		const results = [];
		for (const id of blockedList) {
			await this.database.toggleUserInvites(id, true);
			results.push(id);
		}

		// Adicionalmente bloqueia o invite code e o JID do grupo se disponíveis
		if (inviteCode) {
			await this.database.saveBlockedInvite(inviteCode, inviteInfoData?.JID || null);
		}

		let response = `✅ Bloqueio de convites realizado para ${results.length} identificadores:\n- ${results.join("\n- ")}`;

		if (inviteInfoData) {
			response += `\n\n📦 *Invite Info:*\n\`\`\`json\n${JSON.stringify(inviteInfoData, null, 2)}\n\`\`\``;
		}

		return new ReturnMessage({
			chatId,
			content: response
		});
	}

	/**
	 * Desbloqueia convites de um usuário
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async unblockInvites(bot, message, args) {
		const chatId = message.group ?? message.author;

		// Verifica se o usuário é um super admin
		if (!this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId,
				content:
					"Por favor, forneça um número de telefone para desbloquear. Exemplo: !sa-unblock +5511999999999"
			});
		}

		// Processa o número para formato padrão (apenas dígitos)
		let phoneNumber = args.join(" ").replace(/\D/g, "");
		phoneNumber = phoneNumber.split("@")[0];

		await this.database.toggleUserInvites(phoneNumber, false);

		return new ReturnMessage({
			chatId,
			content: `✅ Convites do número ${phoneNumber} desbloqueados com sucesso.`
		});
	}

	/**
	 * Adiciona um ou mais números à lista de spammers conhecidos
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @returns {Promise<ReturnMessage>}
	 */
	async addSpammer(bot, message, args) {
		const chatId = message.group ?? message.author;
		if (!message.isSystem && !this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId,
				content:
					"ℹ️ Uso: !sa-addSpammer <numero, numero2...> [motivo]\nExemplo: !sa-addSpammer 5511999999999, 5511888888888 Ataque de Report"
			});
		}

		const fullText = args.join(" ");
		let rawItems = [];
		let reason = "Manual";

		if (fullText.includes(",")) {
			rawItems = fullText
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
			const lastItem = rawItems[rawItems.length - 1];
			const lastParts = lastItem.split(/\s+/);
			if (lastParts.length > 1 && !lastParts[1].match(/^\d+$/)) {
				rawItems[rawItems.length - 1] = lastParts[0];
				reason = lastParts.slice(1).join(" ");
			}
		} else {
			const parts = fullText.split(/\s+/);
			rawItems = [parts[0]];
			if (parts.length > 1) {
				reason = parts.slice(1).join(" ");
			}
		}

		const added = [];
		const skipped = [];

		for (const item of rawItems) {
			const clean = item.replace(/\D/g, "");
			if (!clean || clean.length < 8) {
				skipped.push(`${item} (número inválido)`);
				continue;
			}

			if (this.isSuperAdmin(clean)) {
				skipped.push(`${clean} (SuperAdmin protegido)`);
				continue;
			}

			if (bot.eventHandler && typeof bot.eventHandler.addKnownSpammer === "function") {
				await bot.eventHandler.addKnownSpammer(clean, reason, message.author);
			} else {
				await this.database.addKnownSpammer(clean, reason, message.author);
			}
			added.push(clean);
		}

		let msg = `🛡️ *Known Spammers Atualizados*\n\n`;
		if (added.length > 0) {
			msg += `✅ *Adicionados (${added.length}):*\n${added.map((n) => `• ${n}`).join("\n")}\nMotivo: _${reason}_\n\n`;
		}
		if (skipped.length > 0) {
			msg += `⚠️ *Ignorados (${skipped.length}):*\n${skipped.map((s) => `• ${s}`).join("\n")}\n\n`;
		}
		msg += `> Esses números serão tratados como spammers pelo EventHandler e auto-banidos de grupos monitorados.`;

		return new ReturnMessage({
			chatId,
			content: msg.trim()
		});
	}

	/**
	 * Remove um ou mais números da lista de spammers conhecidos
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @returns {Promise<ReturnMessage>}
	 */
	async delSpammer(bot, message, args) {
		const chatId = message.group ?? message.author;
		if (!message.isSystem && !this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId,
				content:
					"ℹ️ Uso: !sa-delSpammer <numero, numero2...>\nExemplo: !sa-delSpammer 5511999999999, 5511888888888"
			});
		}

		const fullText = args.join(" ");
		const rawItems = fullText
			.split(/[\s,]+/)
			.map((s) => s.trim())
			.filter(Boolean);

		const removed = [];
		for (const item of rawItems) {
			const clean = item.replace(/\D/g, "");
			if (!clean) continue;

			if (bot.eventHandler && typeof bot.eventHandler.removeKnownSpammer === "function") {
				await bot.eventHandler.removeKnownSpammer(clean);
			} else {
				await this.database.removeKnownSpammer(clean);
			}
			removed.push(clean);
		}

		return new ReturnMessage({
			chatId,
			content: `✅ *Known Spammers:* ${removed.length} número(s) removido(s) da lista.`
		});
	}

	/**
	 * Lista todos os spammers conhecidos registrados
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @returns {Promise<ReturnMessage>}
	 */
	async listSpammers(bot, message, args) {
		const chatId = message.group ?? message.author;
		if (!message.isSystem && !this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		const list = await this.database.getKnownSpammers();
		if (!list || list.length === 0) {
			return new ReturnMessage({
				chatId,
				content: "ℹ️ Nenhum spammer conhecido registrado no momento."
			});
		}

		let msg = `🛡️ *Lista de Spammers Conhecidos (${list.length})*\n\n`;
		const display = list.slice(0, 50);
		for (const item of display) {
			const dt = item.timestamp ? new Date(item.timestamp).toLocaleDateString("pt-BR") : "-";
			const reason = item.reason ? ` - _${item.reason}_` : "";
			msg += `• *${item.number}* (${dt})${reason}\n`;
		}

		if (list.length > 50) {
			msg += `\n_...e mais ${list.length - 50} spammers cadastrados._`;
		}

		return new ReturnMessage({
			chatId,
			content: msg.trim()
		});
	}

	/**
	 * Bloqueia um usuário
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async blockUser(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let mode = "both";
			let numberArgs = args;
			if (args[0] === "local" || args[0] === "whats") {
				mode = args[0];
				numberArgs = args.slice(1);
			}

			if (numberArgs.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um número de telefone para bloquear. Exemplo: !sa-block " +
						(mode !== "both" ? mode + " " : "") +
						"+5511999999999"
				});
			}

			// Processa o número para formato padrão (apenas dígitos)
			let phoneNumber = numberArgs.join(" ").replace(/\D/g, "");

			// Se o número não tiver o formato @c.us, adicione
			if (!phoneNumber.includes("@")) {
				phoneNumber = `${phoneNumber}@c.us`;
			}

			const pnDigits = phoneNumber.replace(/\D/g, "");
			if (this.isSuperAdmin(phoneNumber) || this.isSuperAdmin(pnDigits)) {
				return new ReturnMessage({
					chatId,
					content: `⛔ Operação cancelada: ${phoneNumber} é um SuperAdministrador e não pode ser bloqueado.`
				});
			}

			// Grupos especiais que não devem ser deixados, apenas remover a pessoa
			const specialGroups = this.getSpecialGroups(bot);

			try {
				// Tenta remover o contato de grupos especiais primeiro
				let removeResults = {};
				if (specialGroups.length > 0 && (mode === "both" || mode === "whats")) {
					removeResults = await this.removeFromSpecialGroups(
						bot,
						phoneNumber,
						specialGroups,
						message
					);
					this.logger.info(
						`Resultados da remoção de grupos especiais: ${JSON.stringify(removeResults)}`
					);
				}

				let apiStatus = "";
				let localStatus = "";

				// 1. Tenta bloquear o contato na API externa
				if (mode === "both" || mode === "whats") {
					try {
						const contatoBloquear = await bot.client.getContactById(phoneNumber);
						await contatoBloquear.block();
						apiStatus = "✅ API (Sucesso)";
					} catch (blockError) {
						this.logger.error("Erro ao bloquear contato na API:", blockError);
						apiStatus = `❌ API (${blockError.message})`;
					}
				} else {
					apiStatus = "⏭️ API (Ignorado)";
				}

				// 2. Tenta bloquear o contato localmente
				if (mode === "both" || mode === "local") {
					try {
						const pnClean = phoneNumber.split("@")[0];
						await this.database.addLocalBlock(pnClean);
						localStatus = "✅ Local (Sucesso)";
					} catch (localError) {
						this.logger.error("Erro ao bloquear contato localmente:", localError);
						localStatus = `❌ Local (${localError.message})`;
					}
				} else {
					localStatus = "⏭️ Local (Ignorado)";
				}

				// Cria a resposta
				const responseMessage = `*Resultado do Bloqueio:*\n- ${apiStatus}\n- ${localStatus}\n\nContato: ${phoneNumber}\n${Object.keys(removeResults).length > 0 ? `Remoções: ${JSON.stringify(removeResults)}` : ""}`;

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (err) {
				this.logger.error("Erro ao processar bloqueio:", err);
				return new ReturnMessage({
					chatId,
					content: `❌ Erro inesperado ao bloquear contato: ${err.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando blockUser:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Desbloqueia um usuário
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async unblockUser(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let mode = "both";
			let numberArgs = args;
			if (args[0] === "local" || args[0] === "whats") {
				mode = args[0];
				numberArgs = args.slice(1);
			}

			if (numberArgs.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça um número de telefone para desbloquear. Exemplo: !sa-unblock " +
						(mode !== "both" ? mode + " " : "") +
						"+5511999999999"
				});
			}

			// Processa o número para formato padrão (apenas dígitos)
			let phoneNumber = numberArgs.join(" ").replace(/\D/g, "");

			// Se o número não tiver o formato @c.us, adicione
			if (!phoneNumber.includes("@")) {
				phoneNumber = `${phoneNumber}@c.us`;
			}

			try {
				let apiStatus = "";
				let localStatus = "";

				// 1. Tenta desbloquear o contato na API externa
				let contact = null;
				if (mode === "both" || mode === "whats") {
					try {
						contact = await bot.client.getContactById(phoneNumber);
						await contact.unblock();
						apiStatus = "✅ API (Sucesso)";
					} catch (unblockError) {
						this.logger.error("Erro ao desbloquear contato na API:", unblockError);
						apiStatus = `❌ API (${unblockError.message})`;
					}
				} else {
					apiStatus = "⏭️ API (Ignorado)";
				}

				// 2. Tenta desbloquear o contato localmente
				if (mode === "both" || mode === "local") {
					try {
						const pnClean = phoneNumber.split("@")[0];
						await this.database.removeLocalBlock(pnClean);
						if (!contact && (mode === "both" || mode === "local")) {
							try {
								contact = await bot.client.getContactById(phoneNumber);
							} catch (e) {}
						}
						if (contact && contact.lid) {
							const lidClean = contact.lid.split("@")[0];
							if (lidClean && lidClean !== pnClean) {
								await this.database.removeLocalBlock(lidClean);
							}
						}
						localStatus = "✅ Local (Sucesso)";
					} catch (localError) {
						this.logger.error("Erro ao desbloquear contato localmente:", localError);
						localStatus = `❌ Local (${localError.message})`;
					}
				} else {
					localStatus = "⏭️ Local (Ignorado)";
				}

				// Cria a resposta
				const responseMessage = `*Resultado do Desbloqueio:*\n- ${apiStatus}\n- ${localStatus}\n\nContato: ${phoneNumber}`;

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (err) {
				this.logger.error("Erro ao processar desbloqueio:", err);
				return new ReturnMessage({
					chatId,
					content: `❌ Erro inesperado ao desbloquear contato: ${err.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando unblockUser:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Versão melhorada do comando leaveGroup com lista de bloqueio
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async leaveGroup(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0 && !message.group) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça o ID do grupo ou execute o comando dentro de um grupo. Exemplo: !sa-leaveGrupo 123456789@g.us ou !sa-leaveGrupo nomeGrupo"
				});
			}

			const groupIdentifier = args.length > 0 ? args[0] : message.group;
			let groupId;

			// Verifica se o formato é um ID de grupo
			if (groupIdentifier.includes("@g.us")) {
				groupId = groupIdentifier;
			} else if (message.group) {
				groupId = message.group;
			} else {
				// Busca o grupo pelo nome
				const groups = await this.database.getGroups();
				const group = groups.find(
					(g) => g.name.trim().toLowerCase() === groupIdentifier.trim().toLowerCase()
				);

				if (!group) {
					return new ReturnMessage({
						chatId,
						content: `❌ Grupo '${groupIdentifier}' não encontrado no banco de dados.`
					});
				}

				groupId = group.id;
			}

			try {
				// Obtém o chat do grupo
				const chat = await bot.client.getChatById(groupId);

				if (!chat.isGroup) {
					return new ReturnMessage({
						chatId,
						content: `O ID fornecido (${groupId}) não corresponde a um grupo.`
					});
				}

				// Obtém participantes do grupo
				const participants = chat.participants ?? [];

				// Separa administradores e membros normais
				const admins = [];
				const members = [];
				const adminsLid = [];
				const membersLid = [];

				// Prepara verificação do número do bot (últimos 8 dígitos)
				const botPhoneClean = bot.phoneNumber ? bot.phoneNumber.replace(/\D/g, "") : "";
				const botPhoneLast8 = botPhoneClean.length >= 8 ? botPhoneClean.slice(-8) : botPhoneClean;

				for (const participant of participants) {
					const lid = participant.lid ?? participant.id._serialized;
					const pn = participant.phoneNumber;

					// Verifica se é o próprio bot
					if (pn && botPhoneLast8) {
						const pnClean = pn.split("@")[0].replace(/\D/g, "");
						// Se for o bot, pula para não adicionar nas listas de bloqueio
						if (pnClean.endsWith(botPhoneLast8)) {
							this.logger.info(`[leaveGroup] Ignorando bot na lista de bloqueio: ${pn}`);
							continue;
						}
					}

					if (participant.isAdmin || participant.isSuperAdmin) {
						if (pn) admins.push(pn.split("@")[0]);
						adminsLid.push(lid);
					} else {
						if (pn) members.push(pn.split("@")[0]);
						membersLid.push(lid);
					}
				}

				// Constrói os comandos de bloqueio
				const blockAdminsCmd = `!sa-blockList ${admins.join(", ")}\n!sa-blockList ${adminsLid.join(", ")}`;
				const blockMembersCmd = `!sa-blockList ${members.join(", ")}\n!sa-blockList ${membersLid.join(", ")}`;

				// Envia mensagem de despedida para o grupo
				//await bot.sendMessage(groupId, '👋 Saindo do grupo por comando administrativo. Até mais!');

				// Tenta sair do grupo
				await bot.client.leaveGroup(groupId);

				// Registra saída manual do grupo para alertas futuros de convite
				let groupDbName = chat?.name || "Desconhecido";
				try {
					const groupData = await this.database.getGroup(groupId);
					if (groupData?.name) groupDbName = groupData.name;
					await this.database.recordManualGroupLeave(groupId, groupDbName, bot.id);
				} catch (recErr) {
					this.logger.error("Erro ao registrar saída manual no banco:", recErr);
				}

				// Prepara mensagem de retorno com comandos de bloqueio
				let responseMessage = `✅ Bot saiu do grupo ${chat.name} (${groupId}) com sucesso.\n\n`;
				responseMessage += `*Para bloquear administradores:*\n${blockAdminsCmd}\n\n`;
				responseMessage += `*Para bloquear demais membros:*\n${blockMembersCmd}`;

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (leaveError) {
				this.logger.error("Erro ao sair do grupo:", leaveError);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao sair do grupo: ${leaveError.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando leaveGroup:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Apaga as últimas N mensagens enviadas no grupo, ou o máximo que tiver acesso (cache).
	 * Uso: !sa-nuke [N] (em grupo) ou !sa-nuke <groupId@g.us> [N] (no PV)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - Grupo do WhatsApp
	 * @returns {Promise<ReturnMessage>}
	 */
	async nukeGroupMessages(bot, message, args, group) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let targetGroup = message.group;
			let countParam = null;

			if (args && args.length > 0) {
				if (args[0].includes("@g.us")) {
					targetGroup = args[0].trim();
					if (args[1]) countParam = parseInt(args[1], 10);
				} else {
					countParam = parseInt(args[0], 10);
				}
			}

			if (!targetGroup) {
				return new ReturnMessage({
					chatId,
					content:
						"❌ Uso: `!sa-nuke [N]` dentro de um grupo, ou `!sa-nuke <groupId@g.us> [N]` no PV."
				});
			}

			const cacheManager = CacheManager.getInstance();
			const limit = countParam && !isNaN(countParam) && countParam > 0 ? countParam : 100;

			const messages = await cacheManager.getRecentMessagesForChat(targetGroup, limit);

			if (!messages || messages.length === 0) {
				return new ReturnMessage({
					chatId,
					content: `⚠️ Nenhuma mensagem encontrada no cache recente para o grupo \`${targetGroup}\`.`
				});
			}

			let deletedCount = 0;
			let failedCount = 0;

			for (const msg of messages) {
				try {
					if (typeof bot.deleteMessageByKey === "function") {
						await bot.deleteMessageByKey({
							remoteJid: targetGroup,
							id: msg.id,
							fromMe: msg.fromMe,
							participant: msg.participant
						});
						cacheManager.removeMessageFromCache(msg.id);
						deletedCount++;
						await sleep(60);
					}
				} catch (delErr) {
					failedCount++;
					this.logger.debug(`[nuke] Falha ao apagar mensagem ${msg.id}: ${delErr.message}`);
				}
			}

			telemetry.setAttrs({
				"ravena.superadmin.nuke.deleted": deletedCount,
				"ravena.superadmin.nuke.failed": failedCount,
				"ravena.superadmin.nuke.target": targetGroup
			});

			let resultText = `💥 *Nuke concluído!* 💥\n\n`;
			resultText += `🗑️ *${deletedCount}* mensagens apagadas com sucesso.\n`;
			if (failedCount > 0) {
				resultText += `⚠️ *${failedCount}* mensagens não puderam ser apagadas (já excluídas ou sem permissão).\n`;
			}
			resultText += `📊 Total de mensagens no cache do grupo: ${messages.length}.`;

			return new ReturnMessage({
				chatId,
				content: resultText
			});
		} catch (error) {
			this.logger.error("Erro no comando nukeGroupMessages:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao executar nuke: ${error.message}`
			});
		}
	}

	/**
	 * Coloca as configs de privacidade no padrão do bot
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async setDefaultPrivacySettings(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			try {
				// Obtém a mídia da mensagem
				const media = message.content;

				// Altera as configs
				const privacySettings = {
					readreceipts: "all",
					profile: "all",
					status: "all",
					online: "all",
					last: "all",
					groupadd: "contact_blacklist"
				};
				await bot.client.setPrivacySettings(privacySettings);

				return new ReturnMessage({
					chatId,
					content: `✅ Configs de privacidade no defualt!\n${JSON.stringify(privacySettings, null, "\t")}`
				});
			} catch (privacyError) {
				this.logger.error("Erro ao definir configs de privacidade:", privacyError);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao definir configs de privacidade: ${privacyError.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando setDefaultPrivacySettings:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Altera a foto de perfil do bot
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async changeProfilePicture(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let targetBot = bot;
			const cmdArgs = [...(args || [])];

			// Verifica se o primeiro argumento é o ID ou nome de outro bot
			if (cmdArgs.length > 0) {
				const candidateId = cmdArgs[0];
				if (candidateId === bot.id || candidateId === bot.name) {
					targetBot = bot;
					cmdArgs.shift();
				} else if (bot.otherBots && Array.isArray(bot.otherBots)) {
					const found = bot.otherBots.find(
						(b) => b.id === candidateId || b.name === candidateId || b.instanceName === candidateId
					);
					if (found) {
						targetBot = found;
						cmdArgs.shift();
					}
				}
			}

			let media = null;

			// 1. Mensagem enviada diretamente como imagem
			if (message.type === "image") {
				if (typeof message.downloadMedia === "function") {
					media = await message.downloadMedia();
				} else if (message.content && (message.content.data || message.content.url)) {
					media = message.content;
				}
			}

			// 2. Mensagem respondendo/citando uma imagem
			if (
				!media &&
				(message.hasQuotedMsg || typeof message.origin?.getQuotedMessage === "function")
			) {
				try {
					const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
					if (quotedMsg && (quotedMsg.type === "image" || quotedMsg.hasMedia)) {
						if (typeof quotedMsg.downloadMedia === "function") {
							media = await quotedMsg.downloadMedia();
						} else if (quotedMsg.content && (quotedMsg.content.data || quotedMsg.content.url)) {
							media = quotedMsg.content;
						}
					}
				} catch (err) {
					this.logger.warn("Erro ao buscar mídia de mensagem citada:", err);
				}
			}

			// 3. Argumento contendo URL de imagem ou arquivo local
			if (!media && cmdArgs.length > 0) {
				const urlCandidate = cmdArgs[0].trim();
				if (
					urlCandidate.startsWith("http://") ||
					urlCandidate.startsWith("https://") ||
					urlCandidate.startsWith("data:image/") ||
					(urlCandidate.length < 300 && require("fs").existsSync(urlCandidate))
				) {
					media = urlCandidate;
				}
			}

			if (!media) {
				return new ReturnMessage({
					chatId,
					content:
						"❌ Envie este comando como legenda de uma imagem, respondendo a uma imagem ou passando uma URL. Exemplo:\n• `!sa-foto https://exemplo.com/foto.jpg`\n• `!sa-foto [botNome] https://exemplo.com/foto.jpg`"
				});
			}

			try {
				if (typeof targetBot.updateProfilePicture === "function") {
					await targetBot.updateProfilePicture(media);
				} else if (typeof targetBot.setProfilePicture === "function") {
					await targetBot.setProfilePicture(media);
				} else if (targetBot.client && typeof targetBot.client.setProfilePicture === "function") {
					await targetBot.client.setProfilePicture(media);
				} else {
					throw new Error("Bot não suporta alteração de foto de perfil");
				}

				return new ReturnMessage({
					chatId,
					content: `✅ Foto de perfil do bot *${targetBot.id || targetBot.name || "bot"}* alterada com sucesso!`
				});
			} catch (pictureError) {
				this.logger.error("Erro ao alterar foto de perfil:", pictureError);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao alterar foto de perfil: ${pictureError.message || pictureError}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando changeProfilePicture:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Pra testar reacts
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async reagir(bot, message, args) {
		if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) {
			return;
		}

		try {
			const chatId = message.group ?? message.author;

			try {
				const emoji = args[0] ?? "✅";
				await message.origin.react(emoji);
			} catch (e) {
				this.logger.error("Erro ao reagir:", e);
			}
		} catch (error) {
			this.logger.error("Erro no comando reagir:", error);
		}
	}

	/**
	 * Pra testar status
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async setStatus(bot, message, args) {
		if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) {
			return;
		}

		try {
			const chatId = message.group ?? message.author;

			try {
				bot.updateProfileStatus(args.join(" "));
			} catch (e) {
				this.logger.error("Erro ao definir status:", e);
			}
		} catch (error) {
			this.logger.error("Erro no comando status:", error);
		}
	}

	/**
	 * Simula um evento de stream online/offline
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async simulateStreamEvent(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 3) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça a plataforma, o nome do canal e o estado. Exemplo: !sa-simular twitch canal_teste on [vidYoutube]"
				});
			}

			// Extrai argumentos
			const platform = args[0].toLowerCase();
			const channelName = args[1].toLowerCase();
			const state = args[2].toLowerCase();

			// Verifica se a plataforma é válida
			if (!["twitch", "kick", "youtube", "tiktok"].includes(platform)) {
				return new ReturnMessage({
					chatId,
					content: `Plataforma inválida: ${platform}. Use 'twitch', 'kick', 'youtube' ou 'tiktok'.`
				});
			}

			// Verifica se o estado é válido
			if (!["on", "off"].includes(state)) {
				return new ReturnMessage({
					chatId,
					content: `Estado inválido: ${state}. Use 'on' ou 'off'.`
				});
			}

			// Verifica se o StreamMonitor está disponível
			if (!bot.streamMonitor) {
				const StreamSystem = require("../StreamSystem");
				const streamSystem = StreamSystem.getInstance();
				if (!streamSystem.initialized) {
					await streamSystem.initialize(true);
				}
				bot.streamMonitor = streamSystem.streamMonitor;
			}

			if (!bot.streamMonitor) {
				return new ReturnMessage({
					chatId,
					content: "❌ StreamMonitor não está inicializado no bot."
				});
			}

			// Preparar dados do evento
			const now = new Date();
			const eventData = {
				platform,
				channelName,
				title: state === "on" ? `${channelName} fazendo stream simulada em ${platform}` : null,
				game: state === "on" ? "Jogo Simulado Fantástico" : null,
				startedAt: now.toISOString(),
				viewerCount: Math.floor(Math.random() * 1000) + 1
			};

			// Adicionar dados específicos para cada plataforma
			if (platform === "twitch") {
				eventData.title = `${channelName} jogando ao vivo em uma simulação épica!`;
				eventData.game = "Super Simulator 2025";
			} else if (platform === "kick") {
				eventData.title = `LIVE de ${channelName} na maior simulação de todos os tempos!`;
				eventData.game = "Kick Streaming Simulator";
			} else if (platform === "youtube") {
				eventData.title = `Não acredite nos seus olhos! ${channelName} ao vivo agora!`;
				eventData.url = `https://youtube.com/watch?v=simulado${Math.floor(Math.random() * 10000)}`;
				eventData.videoId = args[3] ?? `simulado${Math.floor(Math.random() * 10000)}`;
			} else if (platform === "tiktok") {
				eventData.title = `${channelName} ao vivo no TikTok (simulação)!`;
				eventData.url = `https://www.tiktok.com/@${channelName}/live`;
				eventData.roomId = `simulado${Math.floor(Math.random() * 10000)}`;
			}

			// Adicionar thumbnail simulada
			const mediaPath = path.join(this.database.databasePath, "simulado-live.jpg");
			try {
				if (platform === "youtube") {
					eventData.thumbnail = `https://i.ytimg.com/vi/${eventData.videoId}/maxresdefault.jpg`;
				} else {
					const stats = await fs.stat(mediaPath);
					if (stats.isFile()) {
						//eventData.thumbnail = `data:image/jpeg;base64,simulado`;
						eventData.thumbnail = `https://cdn.m7g.twitch.tv/ba46b4e5e395b11efd34/assets/uploads/generic-email-header-1.jpg?w=1200&h=630&fm=jpg&auto=format`;
					}
				}
			} catch (error) {
				this.logger.warn(`Arquivo simulado-live.jpg não encontrado: ${error.message}`);
				eventData.thumbnail = null;
			}

			// Emitir evento
			this.logger.info(
				`Emitindo evento simulado: ${platform}/${channelName} ${state === "on" ? "online" : "offline"}`
			);

			if (state === "on") {
				bot.streamMonitor.emit("streamOnline", eventData);
			} else {
				bot.streamMonitor.emit("streamOffline", eventData);
			}

			return new ReturnMessage({
				chatId,
				content:
					`✅ Evento ${state === "on" ? "online" : "offline"} simulado com sucesso para ${platform}/${channelName}\n\n` +
					`Título: ${eventData.title ?? "N/A"}\n` +
					`Jogo: ${eventData.game ?? "N/A"}\n` +
					`Thumbnail: ${eventData.thumbnail ? "[Configurado]" : "[Não disponível]"}\n\n` +
					`O evento foi despachado para todos os grupos que monitoram este canal.`
			});
		} catch (error) {
			this.logger.error("Erro no comando simulateStreamEvent:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Reinicia um bot específico
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem de sucesso ou erro
	 */
	async restartBot(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça o ID do bot a reiniciar. Exemplo: !sa-restart ravena-testes Manutenção programada"
				});
			}

			// Obtém ID do bot e motivo
			const targetBotId = args[0];
			const reason =
				args.length > 1 ? args.slice(1).join(" ") : "Reinicialização solicitada por admin";

			// Obtém instância do bot alvo
			let targetBot = null;

			// Verifica se estamos tentando reiniciar o bot atual
			if (targetBotId === bot.id) {
				targetBot = bot;
			} else {
				// Verifica se o bot está na lista de outros bots
				if (bot.otherBots && Array.isArray(bot.otherBots)) {
					targetBot = bot.otherBots.find((b) => b.id === targetBotId);
				}
			}

			if (!targetBot) {
				return new ReturnMessage({
					chatId,
					content: `❌ Bot com ID '${targetBotId}' não encontrado. Verifique se o ID está correto.`
				});
			}

			// Verifica se o bot tem método de reinicialização
			if (typeof targetBot.restartBot !== "function") {
				return new ReturnMessage({
					chatId,
					content: `❌ O bot '${targetBotId}' não possui o método de reinicialização.`
				});
			}

			// Envia mensagem de resposta antes de reiniciar
			this.logger.info(`Reiniciando bot ${targetBotId} por comando de ${message.authorName}`);

			// Iniciar processo de reinicialização em um setTimeout para permitir que a resposta seja enviada primeiro
			setTimeout(async () => {
				try {
					// Tenta reiniciar o bot
					await targetBot.restartBot(reason);
				} catch (restartError) {
					this.logger.error(`Erro ao reiniciar bot ${targetBotId}:`, restartError);

					// Tenta enviar mensagem de erro (se possível)
					try {
						await bot.sendMessage(
							chatId,
							`❌ Erro ao reiniciar bot ${targetBotId}: ${restartError.message}`
						);
					} catch (sendError) {
						this.logger.error("Erro ao enviar mensagem de falha de reinicialização:", sendError);
					}
				}
			}, 1000);

			return new ReturnMessage({
				chatId,
				content: `✅ Iniciando reinicialização do bot '${targetBotId}'...\nMotivo: ${reason}\n\nEste processo pode levar alguns segundos. Você receberá notificações sobre o progresso no grupo de avisos.`
			});
		} catch (error) {
			this.logger.error("Erro no comando restartBot:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Lista os membros de um grupo separando administradores e membros normais
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com a lista de membros
	 */
	async getMembros(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			// Verifica se é um grupo ou se recebeu o ID do grupo
			let groupId = message.group;

			if (!groupId && args.length > 0) {
				groupId = args[0];

				// Verifica se o formato é válido para ID de grupo
				if (!groupId.endsWith("@g.us")) {
					groupId = `${groupId}@g.us`;
				}
			}

			if (!groupId) {
				return new ReturnMessage({
					chatId,
					content: "Por favor, forneça o ID do grupo ou execute o comando dentro de um grupo."
				});
			}

			try {
				// Obtém o chat do grupo
				const chat = await bot.client.getChatById(groupId);

				if (!chat.isGroup) {
					return new ReturnMessage({
						chatId,
						content: `O ID fornecido (${groupId}) não corresponde a um grupo.`
					});
				}

				// Obtém participantes do grupo
				const participants = chat.participants ?? [];

				// Separa administradores e membros normais
				const admins = [];
				const members = [];

				for (const participant of participants) {
					const contactId = participant.id._serialized;
					let contactName = "Desconhecido";

					try {
						// Tenta obter dados do contato
						const contact = await bot.client.getContactById(contactId);
						contactName = contact.pushname ?? contact.name ?? contactId.replace("@c.us", "");
					} catch (contactError) {
						this.logger.debug(
							`Não foi possível obter informações do contato ${contactId}:`,
							contactError
						);
					}

					if (participant.isAdmin || participant.isSuperAdmin) {
						admins.push({ id: contactId, name: contactName });
					} else {
						members.push({ id: contactId, name: contactName });
					}
				}

				// Constrói a mensagem de resposta
				let responseMessage = `*Membros do Grupo:* ${chat.name}\n\n`;

				responseMessage += `*Administradores (${admins.length}):*\n`;
				for (const admin of admins) {
					responseMessage += `• ${admin.id} - ${admin.name}\n`;
				}

				responseMessage += `\n*Membros (${members.length}):*\n`;
				for (const member of members) {
					responseMessage += `• ${member.id} - ${member.name}\n`;
				}

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (error) {
				this.logger.error(`Erro ao obter membros do grupo ${groupId}:`, error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao obter membros do grupo: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando getMembros:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Bloqueia uma lista de contatos de uma vez
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com resultados dos bloqueios
	 */
	async blockList(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let mode = "both";
			let numbersText = args.join(" ");

			if (args[0] === "local" || args[0] === "whats") {
				mode = args[0];
				numbersText = args.slice(1).join(" ");
			}

			if (!numbersText.trim()) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça uma lista de contatos separados por vírgula. Exemplo: !sa-blockList " +
						(mode !== "both" ? mode + " " : "") +
						"5511999999999@c.us, 5511888888888@c.us"
				});
			}

			// Divide a lista de contatos por vírgula
			const contactsList = numbersText.split(",").map((contact) => contact.trim());

			if (contactsList.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "Nenhum contato válido encontrado na lista."
				});
			}

			// Grupos especiais que não devem ser deixados, apenas remover a pessoa
			const specialGroups = this.getSpecialGroups(bot);

			// Resultados do bloqueio
			const results = [];
			const specialGroupResults = {};

			// Processa cada contato
			for (const contactItem of contactsList) {
				// Processa o número para formato padrão
				let phoneNumber = contactItem.replace(/\D/g, "");

				// Se o número estiver vazio, pula para o próximo
				if (!phoneNumber) {
					results.push({ id: contactItem, status: "Erro", message: "Número inválido" });
					continue;
				}

				const pnClean = phoneNumber;
				if (this.isSuperAdmin(contactItem) || this.isSuperAdmin(pnClean)) {
					this.logger.info(`Ignorando bloqueio de ${contactItem}: usuário é SuperAdmin.`);
					results.push({ id: contactItem, status: "Ignorado", message: "SuperAdmin protegido" });
					continue;
				}

				// Se o número não tiver o formato @c.us, adicione
				if (!contactItem.includes("@")) {
					phoneNumber = `${phoneNumber}@c.us`;
				} else {
					phoneNumber = contactItem;
				}

				try {
					// Tenta remover o contato de grupos especiais primeiro
					if (specialGroups.length > 0 && (mode === "both" || mode === "whats")) {
						const removeResults = await this.removeFromSpecialGroups(
							bot,
							phoneNumber,
							specialGroups,
							message
						);
						specialGroupResults[phoneNumber] = removeResults;
					}

					let apiOk = false;
					let localOk = false;
					let apiError = "";
					let localError = "";

					// 1. Tenta bloquear o contato na API externa
					if (mode === "both" || mode === "whats") {
						try {
							const contact = await bot.client.getContactById(phoneNumber);
							await contact.block();
							apiOk = true;
						} catch (blockError) {
							this.logger.error(`Erro ao bloquear contato ${phoneNumber} na API:`, blockError);
							apiError = blockError.message ?? "Erro API";
						}
					} else {
						apiOk = true;
					}

					// 2. Tenta bloquear o contato localmente
					if (mode === "both" || mode === "local") {
						try {
							const pnClean = phoneNumber.split("@")[0];
							await this.database.addLocalBlock(pnClean);
							localOk = true;
						} catch (dbError) {
							this.logger.error(`Erro ao bloquear contato ${phoneNumber} localmente:`, dbError);
							localError = dbError.message ?? "Erro Local";
						}
					} else {
						localOk = true;
					}

					if (apiOk && localOk) {
						let successMsg = "Sucesso";
						if (mode === "local") successMsg += " (Local apenas)";
						else if (mode === "whats") successMsg += " (API apenas)";
						else successMsg += " (API & Local)";

						results.push({
							id: phoneNumber,
							status: "Bloqueado",
							message: successMsg
						});
					} else {
						let statusMsg = "";
						if (apiOk) statusMsg += "API: ✅ ";
						else statusMsg += `API: ❌ (${apiError}) `;

						if (localOk) statusMsg += "Local: ✅";
						else statusMsg += `Local: ❌ (${localError})`;

						results.push({
							id: phoneNumber,
							status: apiOk || localOk ? "Parcial" : "Erro",
							message: statusMsg
						});
					}
				} catch (err) {
					this.logger.error(`Erro ao processar contato ${phoneNumber}:`, err);

					results.push({
						id: phoneNumber,
						status: "Erro",
						message: err.message ?? "Erro desconhecido"
					});
				}
			}

			// Constrói a mensagem de resposta
			let responseMessage = `*Resultados do bloqueio (${results.length} contatos):*\n\n`;

			// Conta bloqueados e erros
			const blocked = results.filter((r) => r.status === "Bloqueado").length;
			const errors = results.filter((r) => r.status === "Erro").length;

			responseMessage += `✅ *Bloqueados com sucesso:* ${blocked}\n`;
			responseMessage += `❌ *Erros:* ${errors}\n\n`;

			// Lista detalhada
			responseMessage += `*Detalhes:*\n`;
			for (const result of results) {
				const statusEmoji = result.status === "Bloqueado" ? "✅" : "❌";
				responseMessage += `${statusEmoji} ${result.id}: ${result.status}\n`;

				// Adiciona informações sobre remoção de grupos especiais se disponível
				if (specialGroupResults[result.id]) {
					const sgr = specialGroupResults[result.id];
					if (sgr.successes > 0) {
						responseMessage += `  └ Removido de ${sgr.successes} grupos especiais\n`;
					}
				}
			}

			return new ReturnMessage({
				chatId,
				content: responseMessage
			});
		} catch (error) {
			this.logger.error("Erro no comando blockList:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	async blockTudoList(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			// Obtém o texto completo de argumentos e divide por vírgulas
			const contactsText = args.join(" ");
			if (!contactsText.trim()) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça uma lista de contatos separados por vírgula. Exemplo: !sa-blockTudoList 5511999999999, 5511888888888"
				});
			}

			// Divide a lista de contatos por vírgula
			const contactsList = contactsText.split(",").map((contact) => contact.trim());

			if (contactsList.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "Nenhum contato válido encontrado na lista."
				});
			}

			// Grupos especiais que não devem ser deixados, apenas remover a pessoa
			const specialGroups = this.getSpecialGroups(bot);
			this.logger.info(`Grupos especiais configurados: ${specialGroups.join(", ")}`);

			// Coleta participantes de grupos oficiais para NUNCA bloqueá-los
			const officialGroupMembers = await this.getOfficialGroupMembers(bot, specialGroups);
			this.logger.info(`Membros oficiais protegidos coletados: ${officialGroupMembers.size}`);

			// Resultados da operação para cada contato
			const contactResults = [];

			// Conjunto para armazenar todos os contatos únicos de todos os grupos
			const allContactsSet = new Set();

			// Conjunto para armazenar todos os grupos processados
			const processedGroups = new Set();

			// Processa cada contato na lista
			for (const contactItem of contactsList) {
				// Processa o número para formato padrão
				let phoneNumber = contactItem.replace(/\D/g, "");

				// Se o número estiver vazio, pula para o próximo
				if (!phoneNumber) {
					contactResults.push({
						phoneNumber: contactItem,
						status: "Erro",
						message: "Número inválido",
						groups: [],
						totalGroups: 0
					});
					continue;
				}

				const targetDigits = phoneNumber;
				if (this.isSuperAdmin(contactItem) || this.isSuperAdmin(targetDigits)) {
					this.logger.info(`Ignorando contato alvo ${contactItem}: é SuperAdmin.`);
					contactResults.push({
						phoneNumber: contactItem,
						contactName: "SuperAdmin Protegido",
						status: "Ignorado",
						message: "SuperAdmin protegido",
						groups: [],
						totalGroups: 0
					});
					continue;
				}

				// Se o número não tiver o formato @c.us, adicione
				if (!phoneNumber.includes("@")) {
					phoneNumber = `${phoneNumber}@c.us`;
				} else {
					phoneNumber = contactItem;
				}

				try {
					// Obtém o contato
					const contact = await bot.client.getContactById(phoneNumber);
					const contactName = contact.pushname ?? contact.name ?? phoneNumber;

					// Obtém grupos em comum
					const commonGroups = await contact.getCommonGroups();

					if (!commonGroups || commonGroups.length === 0) {
						contactResults.push({
							phoneNumber,
							contactName,
							status: "Sem grupos",
							message: "Nenhum grupo em comum encontrado",
							groups: [],
							totalGroups: 0
						});
						continue;
					}

					// Resultados para este contato
					const results = {
						phoneNumber,
						contactName,
						totalGroups: commonGroups.length,
						leftGroups: 0,
						specialGroups: 0,
						errors: 0,
						status: "Processado",
						groups: []
					};

					// Processa cada grupo
					for (const group of commonGroups) {
						const groupId = group.JID || group;
						try {
							// Se já processamos este grupo, pula
							if (processedGroups.has(groupId)) {
								this.logger.debug(`Grupo ${groupId} já foi processado anteriormente, pulando.`);
								results.groups.push({
									id: groupId,
									status: "Já processado"
								});
								continue;
							}

							// Obtém o chat do grupo
							const chat = await bot.client.getChatById(groupId);
							const groupName = chat.name ?? groupId;

							// Verifica se é um grupo especial
							const isSpecialGroup = this.isSpecialGroup(groupId, groupName, specialGroups);

							if (isSpecialGroup) {
								this.logger.info(
									`Grupo especial detectado: ${groupId} (${groupName}). Removendo o contato.`
								);
								results.specialGroups++;

								try {
									const participantToRemove = chat.participants?.find((p) => {
										const pId = p.id?._serialized || p.id || "";
										const pPn = p.PhoneNumber || p.phoneNumber || "";
										const pLid = p.LID || p.lid || "";
										return (
											pId === phoneNumber ||
											pPn === phoneNumber ||
											(targetDigits &&
												((pId && pId.replace(/\D/g, "") === targetDigits) ||
													(pPn && pPn.replace(/\D/g, "") === targetDigits) ||
													(pLid && pLid.replace(/\D/g, "") === targetDigits)))
										);
									});

									if (participantToRemove) {
										const toRemoveId =
											participantToRemove.id?._serialized ||
											participantToRemove.JID ||
											participantToRemove.id ||
											phoneNumber;
										// Remove apenas a pessoa do grupo
										await chat.removeParticipants([toRemoveId]);

										results.groups.push({
											id: groupId,
											name: groupName,
											status: "Especial",
											action: "Removido"
										});
									} else {
										results.groups.push({
											id: groupId,
											name: groupName,
											status: "Especial",
											action: "Não presente"
										});
									}
								} catch (removeError) {
									this.logger.error(
										`Erro ao remover contato do grupo especial ${groupId}:`,
										removeError
									);

									results.errors++;
									results.groups.push({
										id: groupId,
										name: groupName,
										status: "Erro",
										action: "Remover",
										error: removeError.message
									});
								}
							} else {
								// Para grupos normais, obtém participantes e sai do grupo
								const participants = chat.participants ?? [];

								// Adiciona cada participante ao conjunto global e marca o grupo como processado
								if (!processedGroups.has(groupId)) {
									participants.forEach((participant) => {
										const pId =
											participant.id?._serialized ||
											participant.JID ||
											participant.id ||
											participant;
										const pPn = participant.PhoneNumber || participant.phoneNumber || "";
										const pLid = participant.LID || participant.lid || "";
										const pDigits = typeof pId === "string" ? pId.replace(/\D/g, "") : "";
										const pnDigits = typeof pPn === "string" ? pPn.replace(/\D/g, "") : "";

										if (
											pId !== phoneNumber &&
											pDigits !== targetDigits &&
											pnDigits !== targetDigits &&
											!contactsList.includes(pId) &&
											!contactsList.includes(pDigits)
										) {
											allContactsSet.add(
												JSON.stringify({
													id: pId,
													phoneNumber: pPn,
													lid: pLid
												})
											);
										}
									});

									// Marca o grupo como processado
									processedGroups.add(groupId);

									// Sai do grupo
									await bot.client.leaveGroup(groupId);

									results.leftGroups++;
									results.groups.push({
										id: groupId,
										name: groupName,
										status: "Sucesso",
										action: "Saiu",
										members: participants.length
									});
								} else {
									results.groups.push({
										id: groupId,
										name: groupName,
										status: "Já processado"
									});
								}
							}
						} catch (groupError) {
							this.logger.error(`Erro ao processar grupo ${groupId}:`, groupError);

							results.errors++;
							results.groups.push({
								id: groupId,
								status: "Erro",
								error: groupError.message
							});
						}
					}

					// Adiciona os resultados deste contato
					contactResults.push(results);

					// Tenta bloquear este contato alvo (API e Local) se não for SuperAdmin
					if (this.isSuperAdmin(phoneNumber) || this.isSuperAdmin(targetDigits)) {
						this.logger.info(`Ignorando bloqueio do contato alvo ${phoneNumber}: é SuperAdmin.`);
					} else {
						try {
							// API
							try {
								await contact.block();
							} catch (apiError) {
								this.logger.error(`Erro ao bloquear contato ${phoneNumber} na API:`, apiError);
							}
							// Local
							try {
								const pnClean = phoneNumber.split("@")[0];
								await this.database.addLocalBlock(pnClean);
							} catch (localError) {
								this.logger.error(
									`Erro ao bloquear contato ${phoneNumber} localmente:`,
									localError
								);
							}

							this.logger.info(`Contato ${phoneNumber} bloqueado (API/Local).`);
						} catch (blockError) {
							this.logger.error(`Erro ao processar bloqueio de ${phoneNumber}:`, blockError);
							results.status = "Erro ao bloquear";
							results.error = blockError.message;
						}
					}
				} catch (contactError) {
					this.logger.error(`Erro ao processar contato ${phoneNumber}:`, contactError);
					contactResults.push({
						phoneNumber,
						status: "Erro",
						message: contactError.message,
						groups: [],
						totalGroups: 0
					});
				}
			}

			// Converte o conjunto para objetos
			const allContacts = Array.from(allContactsSet).map((c) => {
				try {
					return JSON.parse(c);
				} catch (_) {
					return { id: c, phoneNumber: "", lid: "" };
				}
			});

			// Bloqueia todos os contatos coletados dos grupos normais (API e Local) com filtros de segurança
			let blockedCount = 0;
			let blockErrors = 0;
			let skippedSuperAdmin = 0;
			let skippedOfficial = 0;
			const targetNumbersClean = contactsList.map((c) => c.replace(/\D/g, "")).filter(Boolean);

			for (const contactObj of allContacts) {
				const contactId = contactObj.id;
				const contactPn = contactObj.phoneNumber;
				const contactLid = contactObj.lid;

				const idDigits = contactId ? contactId.replace(/\D/g, "") : "";
				const pnDigits = contactPn ? contactPn.replace(/\D/g, "") : "";
				const lidDigits = contactLid ? contactLid.replace(/\D/g, "") : "";

				try {
					// 1. Verifica se não é o próprio usuário ou um dos contatos da lista
					if (
						contactId === message.author ||
						contactsList.includes(contactId) ||
						contactsList.includes(contactId.replace("@c.us", "")) ||
						(idDigits && targetNumbersClean.includes(idDigits)) ||
						(pnDigits && targetNumbersClean.includes(pnDigits))
					) {
						continue;
					}

					// 2. NUNCA bloquear SuperAdmins
					if (
						this.isSuperAdmin(contactId) ||
						(idDigits && this.isSuperAdmin(idDigits)) ||
						(pnDigits && this.isSuperAdmin(pnDigits)) ||
						(contactPn && this.isSuperAdmin(contactPn))
					) {
						this.logger.info(
							`Ignorando bloqueio de ${contactId} (${contactPn || idDigits}): usuário é SuperAdmin.`
						);
						skippedSuperAdmin++;
						continue;
					}

					// 3. NUNCA bloquear membros de grupos oficiais
					if (
						officialGroupMembers.has(contactId) ||
						(idDigits && officialGroupMembers.has(idDigits)) ||
						(pnDigits && officialGroupMembers.has(pnDigits)) ||
						(lidDigits && officialGroupMembers.has(lidDigits)) ||
						(contactPn && officialGroupMembers.has(contactPn))
					) {
						this.logger.info(
							`Ignorando bloqueio de ${contactId} (${contactPn || idDigits}): membro de grupo oficial protegido.`
						);
						skippedOfficial++;
						continue;
					}

					// Se for LID e não temos o telefone real, tenta consultar detalhes do contato
					let resolvedNumber = null;
					try {
						const contactDetails = await bot.client.getContactById(contactId);
						if (contactDetails?.number) {
							resolvedNumber = contactDetails.number.replace(/\D/g, "");
							if (this.isSuperAdmin(resolvedNumber)) {
								this.logger.info(
									`Ignorando bloqueio de ${contactId} (${resolvedNumber}): usuário é SuperAdmin.`
								);
								skippedSuperAdmin++;
								continue;
							}
							if (officialGroupMembers.has(resolvedNumber)) {
								this.logger.info(
									`Ignorando bloqueio de ${contactId} (${resolvedNumber}): membro de grupo oficial protegido.`
								);
								skippedOfficial++;
								continue;
							}
						}
					} catch (_) {}

					// API
					try {
						const contactToBlock = await bot.client.getContactById(contactId);
						await contactToBlock.block();
					} catch (apiErr) {
						this.logger.error(`Erro ao bloquear membro ${contactId} na API:`, apiErr);
					}

					// Local
					try {
						const pnClean = contactId.split("@")[0];
						await this.database.addLocalBlock(pnClean);
					} catch (localErr) {
						this.logger.error(`Erro ao bloquear membro ${contactId} localmente:`, localErr);
					}

					blockedCount++;
				} catch (blockError) {
					this.logger.error(`Erro ao bloquear contato ${contactId}:`, blockError);
					blockErrors++;
				}
			}

			// Constrói a mensagem de resposta
			let responseMessage = `*Operação de Bloqueio em Massa Concluída*\n\n`;
			responseMessage += `📊 *Resumo Geral:*\n`;
			responseMessage += `• Contatos processados: ${contactResults.length}\n`;
			responseMessage += `• Grupos únicos processados: ${processedGroups.size}\n`;
			responseMessage += `• Contatos únicos encontrados: ${allContacts.length}\n`;
			responseMessage += `• Contatos bloqueados: ${blockedCount}\n`;
			if (skippedSuperAdmin > 0) {
				responseMessage += `• SuperAdmins ignorados: ${skippedSuperAdmin}\n`;
			}
			if (skippedOfficial > 0) {
				responseMessage += `• Membros de grupos oficiais ignorados: ${skippedOfficial}\n`;
			}
			responseMessage += `• Erros de bloqueio: ${blockErrors}\n\n`;

			// Adiciona detalhes para cada contato processado
			responseMessage += `*Detalhes por Contato:*\n`;
			for (const result of contactResults) {
				const statusEmoji =
					result.status === "Processado" ? "✅" : result.status === "Sem grupos" ? "⚠️" : "❌";

				responseMessage += `${statusEmoji} *${result.contactName ?? result.phoneNumber}*: `;

				if (result.status === "Processado") {
					responseMessage += `${result.totalGroups} grupos (${result.leftGroups} saídos, ${result.specialGroups} especiais)\n`;
				} else {
					responseMessage += `${result.status} - ${result.message ?? ""}\n`;
				}
			}

			// Se a mensagem for muito longa, truncar e adicionar nota
			if (responseMessage.length > 4000) {
				responseMessage = responseMessage.substring(0, 4000);
				responseMessage += "\n... (mensagem truncada devido ao tamanho)";
			}

			return new ReturnMessage({
				chatId,
				content: responseMessage
			});
		} catch (error) {
			this.logger.error("Erro no comando blockTudoList:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Desbloqueia uma lista de contatos de uma vez
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com resultados dos desbloqueios
	 */
	async unblockList(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			let mode = "both";
			let numbersText = args.join(" ");

			if (args[0] === "local" || args[0] === "whats") {
				mode = args[0];
				numbersText = args.slice(1).join(" ");
			}

			if (!numbersText.trim()) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça uma lista de contatos separados por vírgula. Exemplo: !sa-unblockList " +
						(mode !== "both" ? mode + " " : "") +
						"5511999999999@c.us, 5511888888888@c.us"
				});
			}

			// Divide a lista de contatos por vírgula
			const contactsList = numbersText.split(",").map((contact) => contact.trim());

			if (contactsList.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "Nenhum contato válido encontrado na lista."
				});
			}

			// Resultados do desbloqueio
			const results = [];

			// Processa cada contato
			for (const contactItem of contactsList) {
				// Processa o número para formato padrão
				let phoneNumber = contactItem.replace(/\D/g, "");

				// Se o número estiver vazio, pula para o próximo
				if (!phoneNumber) {
					results.push({ id: contactItem, status: "Erro", message: "Número inválido" });
					continue;
				}

				// Se o número não tiver o formato @c.us, adicione
				if (!contactItem.includes("@")) {
					phoneNumber = `${phoneNumber}@c.us`;
				} else {
					phoneNumber = contactItem;
				}

				try {
					let apiOk = false;
					let localOk = false;
					let apiError = "";
					let localError = "";

					// 1. Tenta desbloquear o contato na API externa
					let contact = null;
					if (mode === "both" || mode === "whats") {
						try {
							contact = await bot.client.getContactById(phoneNumber);
							await contact.unblock();
							apiOk = true;
						} catch (unblockError) {
							this.logger.error(`Erro ao desbloquear contato ${phoneNumber} na API:`, unblockError);
							apiError = unblockError.message ?? "Erro API";
						}
					} else {
						apiOk = true;
					}

					// 2. Tenta desbloquear o contato localmente
					if (mode === "both" || mode === "local") {
						try {
							const pnClean = phoneNumber.split("@")[0];
							await this.database.removeLocalBlock(pnClean);
							if (!contact && (mode === "both" || mode === "local")) {
								try {
									contact = await bot.client.getContactById(phoneNumber);
								} catch (e) {}
							}
							if (contact && contact.lid) {
								const lidClean = contact.lid.split("@")[0];
								if (lidClean && lidClean !== pnClean) {
									await this.database.removeLocalBlock(lidClean);
								}
							}
							localOk = true;
						} catch (dbError) {
							this.logger.error(`Erro ao desbloquear contato ${phoneNumber} localmente:`, dbError);
							localError = dbError.message ?? "Erro Local";
						}
					} else {
						localOk = true;
					}

					if (apiOk && localOk) {
						results.push({
							id: phoneNumber,
							status: "Desbloqueado",
							message: "Sucesso (API & Local)"
						});
					} else {
						let statusMsg = "";
						if (apiOk) statusMsg += "API: ✅ ";
						else statusMsg += `API: ❌ (${apiError}) `;

						if (localOk) statusMsg += "Local: ✅";
						else statusMsg += `Local: ❌ (${localError})`;

						results.push({
							id: phoneNumber,
							status: apiOk || localOk ? "Parcial" : "Erro",
							message: statusMsg
						});
					}
				} catch (err) {
					this.logger.error(`Erro ao processar contato ${phoneNumber}:`, err);

					results.push({
						id: phoneNumber,
						status: "Erro",
						message: err.message ?? "Erro desconhecido"
					});
				}
			}

			// Constrói a mensagem de resposta
			let responseMessage = `*Resultados do desbloqueio (${results.length} contatos):*\n\n`;

			// Conta desbloqueados e erros
			const unblocked = results.filter((r) => r.status === "Desbloqueado").length;
			const errors = results.filter((r) => r.status === "Erro").length;

			responseMessage += `✅ *Desbloqueados com sucesso:* ${unblocked}\n`;
			responseMessage += `❌ *Erros:* ${errors}\n\n`;

			// Lista detalhada
			responseMessage += `*Detalhes:*\n`;
			for (const result of results) {
				const statusEmoji = result.status === "Desbloqueado" ? "✅" : "❌";
				responseMessage += `${statusEmoji} ${result.id}: ${result.status}\n`;
			}

			return new ReturnMessage({
				chatId,
				content: responseMessage
			});
		} catch (error) {
			this.logger.error("Erro no comando unblockList:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Lista todos os grupos em comum com um contato
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com a lista de grupos
	 */
	async listaGruposPessoa(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça o número do contato. Exemplo: !sa-listaGruposPessoa 5511999999999"
				});
			}

			// Processa o número para formato padrão
			let phoneNumber = args[0].replace(/\D/g, "");

			// Se o número não tiver o formato @c.us, adicione
			if (!phoneNumber.includes("@")) {
				phoneNumber = `${phoneNumber}@c.us`;
			}

			try {
				// Obtém o contato
				const contact = await bot.client.getContactById(phoneNumber);
				const contactName = contact.pushname ?? contact.name ?? phoneNumber;

				// Obtém grupos em comum
				const commonGroups = await contact.getCommonGroups();

				if (!commonGroups || commonGroups.length === 0) {
					return new ReturnMessage({
						chatId,
						content: `Nenhum grupo em comum encontrado com ${contactName} (${phoneNumber}).`
					});
				}

				// Obtém informações dos grupos do banco de dados
				const groups = await this.database.getGroups();

				// Constrói a mensagem de resposta
				let responseMessage = `*Grupos em comum com ${contactName} (${phoneNumber}):*\n\n`;

				// Adiciona cada grupo à resposta
				for (const group of commonGroups) {
					const groupId = group.JID || group;
					// Busca informações do banco de dados
					const groupData = groups.find((g) => g.id === groupId);
					const groupName = groupData ? groupData.name : "Nome desconhecido";

					// Tenta obter nome do chat
					let chatName = groupName;
					try {
						const chat = await bot.client.getChatById(groupId);
						chatName = chat.name ?? groupName;
					} catch (error) {
						this.logger.debug(`Erro ao obter informações do chat ${groupId}:`, error);
					}

					responseMessage += `• ${groupId} - ${chatName}\n`;
				}

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (error) {
				this.logger.error(`Erro ao listar grupos em comum com ${phoneNumber}:`, error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao listar grupos em comum: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando listaGruposPessoa:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Sai de todos os grupos em comum com um contato e bloqueia todos os membros
	 * Comportamento especial: Não sai dos grupos de interação e avisos, apenas remove a pessoa
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com o resultado da operação
	 */
	async blockTudoPessoa(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça o número do contato. Exemplo: !sa-blockTudoPessoa 5511999999999"
				});
			}

			// Processa o número para formato padrão
			let phoneNumber = args[0].replace(/\D/g, "");
			const targetDigits = phoneNumber;

			if (this.isSuperAdmin(args[0]) || this.isSuperAdmin(targetDigits)) {
				return new ReturnMessage({
					chatId,
					content: `⛔ Operação cancelada: ${args[0]} é um SuperAdministrador e não pode ser bloqueado.`
				});
			}

			// Se o número não tiver o formato @c.us, adicione
			if (!phoneNumber.includes("@")) {
				phoneNumber = `${phoneNumber}@c.us`;
			}

			// Grupos especiais que não devem ser deixados, apenas remover a pessoa
			const specialGroups = this.getSpecialGroups(bot);
			this.logger.info(`Grupos especiais configurados: ${specialGroups.join(", ")}`);

			// Coleta participantes de grupos oficiais para NUNCA bloqueá-los
			const officialGroupMembers = await this.getOfficialGroupMembers(bot, specialGroups);
			this.logger.info(`Membros oficiais protegidos coletados: ${officialGroupMembers.size}`);

			try {
				// Obtém o contato
				const contact = await bot.client.getContactById(phoneNumber);
				const contactName = contact.pushname ?? contact.name ?? phoneNumber;

				// Obtém grupos em comum
				const commonGroups = await contact.getCommonGroups();

				if (!commonGroups || commonGroups.length === 0) {
					return new ReturnMessage({
						chatId,
						content: `Nenhum grupo em comum encontrado com ${contactName} (${phoneNumber}).`
					});
				}

				// Resultados da operação
				const results = {
					totalGroups: commonGroups.length,
					leftGroups: 0,
					specialGroups: 0,
					totalContacts: 0,
					blockedContacts: 0,
					errors: 0,
					groupsInfo: []
				};

				// Conjunto para armazenar todos os contatos únicos
				const allContacts = new Set();

				// Processa cada grupo
				for (const group of commonGroups) {
					const groupId = group.JID || group;
					try {
						// Obtém o chat do grupo
						const chat = await bot.client.getChatById(groupId);
						const groupName = chat.name ?? groupId;

						// Verifica se é um grupo especial
						const isSpecialGroup = this.isSpecialGroup(groupId, groupName, specialGroups);

						if (isSpecialGroup) {
							this.logger.info(
								`Grupo especial detectado: ${groupId} (${groupName}). Removendo o contato.`
							);
							results.specialGroups++;

							try {
								const participantToRemove = chat.participants?.find((p) => {
									const pId = p.id?._serialized || p.id || "";
									const pPn = p.PhoneNumber || p.phoneNumber || "";
									const pLid = p.LID || p.lid || "";
									return (
										pId === phoneNumber ||
										pPn === phoneNumber ||
										(targetDigits &&
											((pId && pId.replace(/\D/g, "") === targetDigits) ||
												(pPn && pPn.replace(/\D/g, "") === targetDigits) ||
												(pLid && pLid.replace(/\D/g, "") === targetDigits)))
									);
								});

								if (participantToRemove) {
									const toRemoveId =
										participantToRemove.id?._serialized ||
										participantToRemove.JID ||
										participantToRemove.id ||
										phoneNumber;
									// Remove apenas a pessoa do grupo
									await chat.removeParticipants([toRemoveId]);

									results.groupsInfo.push({
										id: groupId,
										name: groupName,
										status: "Especial",
										action: "Removido",
										members: chat.participants.length
									});

									//await bot.sendMessage(groupId, `👤 Contato ${contactName} removido do grupo por comando administrativo.`);
								} else {
									results.groupsInfo.push({
										id: groupId,
										name: groupName,
										status: "Especial",
										action: "Não presente",
										members: chat.participants.length
									});
								}
							} catch (removeError) {
								this.logger.error(
									`Erro ao remover contato do grupo especial ${groupId}:`,
									removeError
								);

								results.errors++;
								results.groupsInfo.push({
									id: groupId,
									name: groupName,
									status: "Erro",
									action: "Remover",
									error: removeError.message
								});
							}
						} else {
							// Para grupos normais, obtém participantes e sai do grupo
							const participants = chat.participants ?? [];

							// Adiciona cada participante ao conjunto (com dados de telefone/lid se disponíveis)
							participants.forEach((participant) => {
								const pId =
									participant.id?._serialized || participant.JID || participant.id || participant;
								const pPn = participant.PhoneNumber || participant.phoneNumber || "";
								const pLid = participant.LID || participant.lid || "";
								const pDigits = typeof pId === "string" ? pId.replace(/\D/g, "") : "";
								const pnDigits = typeof pPn === "string" ? pPn.replace(/\D/g, "") : "";

								// Não adiciona o próprio contato sendo bloqueado
								if (pId !== phoneNumber && pDigits !== targetDigits && pnDigits !== targetDigits) {
									allContacts.add(
										JSON.stringify({
											id: pId,
											phoneNumber: pPn,
											lid: pLid
										})
									);
								}
							});

							// Sai do grupo
							await bot.client.leaveGroup(groupId);

							results.leftGroups++;
							results.groupsInfo.push({
								id: groupId,
								name: groupName,
								status: "Sucesso",
								action: "Saiu",
								members: participants.length
							});
						}
					} catch (groupError) {
						this.logger.error(`Erro ao processar grupo ${groupId}:`, groupError);

						results.errors++;
						results.groupsInfo.push({
							id: groupId,
							status: "Erro",
							error: groupError.message
						});
					}
				}

				results.totalContacts = allContacts.size;
				let skippedSuperAdmin = 0;
				let skippedOfficial = 0;

				// Bloqueia todos os contatos coletados dos grupos não-especiais (API e Local)
				for (const contactRaw of allContacts) {
					let contactObj;
					try {
						contactObj = JSON.parse(contactRaw);
					} catch (_) {
						contactObj = { id: contactRaw, phoneNumber: "", lid: "" };
					}

					const contactId = contactObj.id;
					const contactPn = contactObj.phoneNumber;
					const contactLid = contactObj.lid;

					const idDigits = contactId ? contactId.replace(/\D/g, "") : "";
					const pnDigits = contactPn ? contactPn.replace(/\D/g, "") : "";
					const lidDigits = contactLid ? contactLid.replace(/\D/g, "") : "";

					try {
						// 1. Verifica se não é o próprio usuário ou o contato alvo
						if (
							contactId === message.author ||
							contactId === phoneNumber ||
							(idDigits && idDigits === targetDigits) ||
							(pnDigits && pnDigits === targetDigits)
						) {
							continue;
						}

						// 2. NUNCA bloquear SuperAdmins
						if (
							this.isSuperAdmin(contactId) ||
							(idDigits && this.isSuperAdmin(idDigits)) ||
							(pnDigits && this.isSuperAdmin(pnDigits)) ||
							(contactPn && this.isSuperAdmin(contactPn))
						) {
							this.logger.info(
								`Ignorando bloqueio de ${contactId} (${contactPn || idDigits}): usuário é SuperAdmin.`
							);
							skippedSuperAdmin++;
							continue;
						}

						// 3. NUNCA bloquear membros de grupos oficiais (gpzuera, rapescas, ravdownloads, legionlog, etc.)
						if (
							officialGroupMembers.has(contactId) ||
							(idDigits && officialGroupMembers.has(idDigits)) ||
							(pnDigits && officialGroupMembers.has(pnDigits)) ||
							(lidDigits && officialGroupMembers.has(lidDigits)) ||
							(contactPn && officialGroupMembers.has(contactPn))
						) {
							this.logger.info(
								`Ignorando bloqueio de ${contactId} (${contactPn || idDigits}): membro de grupo oficial protegido.`
							);
							skippedOfficial++;
							continue;
						}

						// Se for LID e não temos o telefone real, tenta consultar detalhes do contato
						let resolvedNumber = null;
						try {
							const contactDetails = await bot.client.getContactById(contactId);
							if (contactDetails?.number) {
								resolvedNumber = contactDetails.number.replace(/\D/g, "");
								if (this.isSuperAdmin(resolvedNumber)) {
									this.logger.info(
										`Ignorando bloqueio de ${contactId} (${resolvedNumber}): usuário é SuperAdmin.`
									);
									skippedSuperAdmin++;
									continue;
								}
								if (officialGroupMembers.has(resolvedNumber)) {
									this.logger.info(
										`Ignorando bloqueio de ${contactId} (${resolvedNumber}): membro de grupo oficial protegido.`
									);
									skippedOfficial++;
									continue;
								}
							}
						} catch (_) {}

						// API
						try {
							const contactToBlock = await bot.client.getContactById(contactId);
							await contactToBlock.block();
						} catch (apiErr) {
							this.logger.error(`Erro ao bloquear membro ${contactId} na API:`, apiErr);
						}

						// Local
						try {
							const pnClean = contactId.split("@")[0];
							await this.database.addLocalBlock(pnClean);
						} catch (localErr) {
							this.logger.error(`Erro ao bloquear membro ${contactId} localmente:`, localErr);
						}

						results.blockedContacts++;
					} catch (blockError) {
						this.logger.error(`Erro ao bloquear contato ${contactId}:`, blockError);
						results.errors++;
					}
				}

				// Bloqueia o contato alvo por último (API e Local) se não for SuperAdmin
				if (this.isSuperAdmin(phoneNumber) || this.isSuperAdmin(targetDigits)) {
					this.logger.warn(
						`Tentativa de bloquear contato alvo ${phoneNumber} que é SuperAdmin cancelada.`
					);
				} else {
					try {
						// API
						try {
							await contact.block();
						} catch (apiErr) {
							this.logger.error(`Erro ao bloquear contato alvo ${phoneNumber} na API:`, apiErr);
						}

						// Local
						try {
							const pnClean = phoneNumber.split("@")[0];
							await this.database.addLocalBlock(pnClean);
						} catch (localErr) {
							this.logger.error(
								`Erro ao bloquear contato alvo ${phoneNumber} localmente:`,
								localErr
							);
						}

						this.logger.info(`Contato alvo ${phoneNumber} bloqueado (API/Local).`);
					} catch (blockTargetError) {
						this.logger.error(`Erro ao bloquear contato alvo ${phoneNumber}:`, blockTargetError);
						results.errors++;
					}
				}

				// Constrói a mensagem de resposta
				let responseMessage = `*Operação completa para ${contactName} (${phoneNumber}):*\n\n`;
				responseMessage += `📊 *Resumo:*\n`;
				responseMessage += `• Grupos encontrados: ${results.totalGroups}\n`;
				responseMessage += `• Grupos especiais (apenas remoção): ${results.specialGroups}\n`;
				responseMessage += `• Grupos deixados: ${results.leftGroups}\n`;
				responseMessage += `• Contatos únicos: ${results.totalContacts}\n`;
				responseMessage += `• Contatos bloqueados: ${results.blockedContacts}\n`;
				if (skippedSuperAdmin > 0) {
					responseMessage += `• SuperAdmins ignorados: ${skippedSuperAdmin}\n`;
				}
				if (skippedOfficial > 0) {
					responseMessage += `• Membros de grupos oficiais ignorados: ${skippedOfficial}\n`;
				}
				responseMessage += `• Erros: ${results.errors}\n\n`;

				responseMessage += `*Detalhes dos grupos:*\n`;
				for (const group of results.groupsInfo) {
					let statusEmoji;
					if (group.status === "Sucesso") statusEmoji = "✅";
					else if (group.status === "Especial") statusEmoji = "⭐";
					else statusEmoji = "❌";

					// Melhoria na exibição dos detalhes do grupo
					const groupName = group.name ?? "Nome desconhecido";

					// Verifica se o ID é um objeto e exibe adequadamente
					let groupId;
					if (typeof group.id === "object") {
						groupId = group.id?._serialized || JSON.stringify(group.id);
					} else {
						groupId = group.id;
					}

					responseMessage += `${statusEmoji} ${groupId} - ${groupName} (${group.action ?? group.status})`;

					// Adicionar detalhes do erro se houver
					if (group.error) {
						responseMessage += `: ${group.error}`;
					}

					responseMessage += "\n";
				}

				return new ReturnMessage({
					chatId,
					content: responseMessage
				});
			} catch (error) {
				this.logger.error(`Erro ao processar blockTudoPessoa para ${phoneNumber}:`, error);

				return new ReturnMessage({
					chatId,
					content: `❌ Erro ao processar operação: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando blockTudoPessoa:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Escaneia a base de dados e sugere correção para nomes de grupos.
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Objeto da mensagem
	 * @param {Array} args - Argumentos do comando
	 */
	async fixGroupNames(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const groups = await this.database.getGroups();
			const toFixLength = [];
			const toFixNumeric = [];
			const allExistingNames = new Set(groups.map((g) => g.name.toLowerCase()));

			for (const group of groups) {
				const isNumeric = /^\d+$/.test(group.name.trim());
				if (group.name.trim().length > 30) {
					toFixLength.push(group);
				} else if (isNumeric) {
					toFixNumeric.push(group);
				}
			}

			if (toFixLength.length === 0 && toFixNumeric.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "✅ Todos os nomes de grupos estão dentro dos padrões."
				});
			}

			let response = "🔍 *Sugestões de Reorganização de Grupos*\n\n";
			const changes = [];

			const sanitize = (text) => {
				if (!text) return "";
				return text
					.normalize("NFD")
					.replace(/[\u0300-\u036f]/g, "") // Remove accents
					.replace(/[^a-zA-Z0-9\s]/g, "") // Remove special chars but keep spaces for TitleCase
					.trim()
					.split(/\s+/)
					.filter((word) => word.length > 0)
					.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
					.join("");
			};

			// Handle Numeric Names
			for (const group of toFixNumeric) {
				try {
					let currentTitle = "Desconhecido";
					try {
						const chat = await bot.client.getChatById(group.id);
						currentTitle = chat.name || chat.subject || "";
					} catch (e) {
						this.logger.warn(`Não foi possível obter chat para ${group.id}: ${e.message}`);
					}

					let newName = sanitize(currentTitle);

					if (!newName || newName.length < 3) {
						newName = sanitize(group.id.split("@")[0]);
					}

					// Ensure uniqueness
					const baseName = newName.substring(0, 25);
					let counter = 1;
					let finalName = newName.substring(0, 30);
					while (allExistingNames.has(finalName.toLowerCase())) {
						finalName = `${baseName}${counter}`.substring(0, 30);
						counter++;
					}
					allExistingNames.add(finalName.toLowerCase());

					changes.push({
						id: group.id,
						oldName: group.name,
						newName: finalName,
						reason: "Nome numérico",
						currentTitle
					});
				} catch (e) {
					this.logger.error(`Erro ao processar grupo numérico ${group.id}:`, e);
				}
			}

			// Handle Long Names in batch
			if (toFixLength.length > 0) {
				const longNamesList = toFixLength.map((g) => `- ${g.name} (${g.id})`).join("\n");
				const prompt = `Sugira nomes curtos (máximo 30 caracteres) para os seguintes grupos de WhatsApp. 
Use TitleCase, remova acentos e espaços. Os nomes devem ser únicos e descritivos.
Se o nome atual já for descritivo, tente apenas encurtá-lo mantendo o sentido.

Grupos:
${longNamesList}

Retorne no formato JSON rigoroso:
{
  "suggestions": [
    {"id": "group_id", "newName": "Sugestao"}
  ]
}`;

				const schema = {
					type: "json_schema",
					json_schema: {
						name: "fix_group_names",
						schema: {
							type: "object",
							properties: {
								suggestions: {
									type: "array",
									items: {
										type: "object",
										properties: {
											id: { type: "string" },
											newName: { type: "string" }
										},
										required: ["id", "newName"]
									}
								}
							},
							required: ["suggestions"]
						}
					}
				};

				try {
					const llmResponse = await this.llmService.getCompletion({
						prompt,
						response_format: schema,
						temperature: 0.3,
						priority: 4
					});

					const parsed = JSON.parse(llmResponse);
					if (parsed.suggestions) {
						for (const sugg of parsed.suggestions) {
							const group = toFixLength.find((g) => g.id === sugg.id);
							if (group) {
								const suggestedName = sanitize(sugg.newName);

								// Ensure uniqueness and length
								const baseName = suggestedName.substring(0, 25);
								let counter = 1;
								let finalName = suggestedName.substring(0, 30);
								while (allExistingNames.has(finalName.toLowerCase())) {
									finalName = `${baseName}${counter}`.substring(0, 30);
									counter++;
								}
								allExistingNames.add(finalName.toLowerCase());

								changes.push({
									id: group.id,
									oldName: group.name,
									newName: finalName,
									reason: "Nome muito longo"
								});
							}
						}
					}
				} catch (e) {
					this.logger.error("Erro ao obter sugestões do LLM:", e);
					response += "⚠️ _Erro ao obter sugestões do LLM para nomes longos._\n\n";
				}
			}

			if (changes.length === 0) {
				return new ReturnMessage({
					chatId,
					content: response + "Nenhuma alteração sugerida."
				});
			}

			const isCommit = args[0] === "commit";
			const commitResults = [];

			for (const change of changes) {
				response += `🔹 *${change.oldName}* ➔ *${change.newName}*\n`;
				response += `   ID: ${change.id}\n`;
				response += `   Motivo: ${change.reason}\n`;
				if (change.currentTitle && change.currentTitle !== "Desconhecido") {
					response += `   Título Atual: ${change.currentTitle}\n`;
				}
				response += "\n";

				if (isCommit) {
					try {
						const groupData = await this.database.getGroup(change.id);
						if (groupData) {
							groupData.name = change.newName;
							groupData.updatedAt = Date.now();
							const success = await this.database.saveGroup(groupData);
							commitResults.push(success);
						} else {
							commitResults.push(false);
						}
					} catch (e) {
						this.logger.error(`Erro ao persistir mudança para ${change.id}:`, e);
						commitResults.push(false);
					}
				}
			}

			if (isCommit) {
				const successCount = commitResults.filter((r) => r).length;
				response += `✅ *Commit realizado:* ${successCount} de ${commitResults.length} alterações aplicadas.`;
				if (successCount > 0) {
					bot.eventHandler.loadGroups(); // Recarrega os grupos em memória
				}
			} else {
				response +=
					"_Este é um dry run. Nenhuma alteração foi salva no banco de dados. Use '!sa-fixGroupNames commit' para aplicar._";
			}

			return new ReturnMessage({
				chatId,
				content: response
			});
		} catch (error) {
			this.logger.error("Erro no comando fixGroupNames:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao processar comando."
			});
		}
	}

	/**
	 * Exibe informações detalhadas de um grupo pelo nome de cadastro
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @returns {Promise<ReturnMessage>} - Retorna mensagem com as informações do grupo
	 */
	async getGroupInfo(bot, message, args) {
		try {
			const chatId = message.group ?? message.author;

			// Verifica se o usuário é um super admin
			if (
				!message.isSystem &&
				!this.isSuperAdmin(message.author) &&
				!this.isComuAdmin(bot, message.author)
			) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"Por favor, forneça o nome de cadastro do grupo. Exemplo: !sa-getGroupInfo nomeGrupo"
				});
			}

			// Obtém nome do grupo a partir dos argumentos
			const groupName = args.join(" ").trim().toLowerCase();

			// Busca o grupo no banco de dados
			const groups = await this.database.getGroups();
			const group = groups.find((g) => g.name.trim().toLowerCase() === groupName);

			if (!group) {
				return new ReturnMessage({
					chatId,
					content: `❌ Grupo '${groupName}' não encontrado no banco de dados.`
				});
			}

			// Tenta obter informações do chat do grupo
			let chatInfo = null;
			try {
				const chat = await bot.client.getChatById(group.id);
				chatInfo = JSON.stringify(chat, null, 2);
			} catch (chatError) {
				this.logger.error(`Erro ao obter informações do chat ${group.id}:`, chatError);
				chatInfo = `Erro ao obter informações do chat: ${chatError.message}`;
			}

			// Formata os dados do grupo para exibição
			const groupData = JSON.stringify(group, null, 2);

			// Informações resumidas do grupo
			let responseMessage = `*Informações do Grupo: ${group.name}*\n\n`;
			responseMessage += `*ID:* ${group.id}\n`;
			responseMessage += `*Nome de Cadastro:* ${group.name}\n`;
			responseMessage += `*Prefixo:* ${group.prefix ?? "!"}\n`;
			responseMessage += `*Pausado:* ${group.paused ? "Sim" : "Não"}\n`;
			responseMessage += `*Auto STT:* ${group.autoStt ? "Ativado" : "Desativado"}\n`;

			// Informações sobre filtros
			if (group.filters) {
				responseMessage += `\n*Filtros:*\n`;
				responseMessage += `- *NSFW:* ${group.filters.nsfw ? "Ativado" : "Desativado"}\n`;
				responseMessage += `- *Links:* ${group.filters.links ? "Ativado" : "Desativado"}\n`;
				responseMessage += `- *Permitir Admins:* ${group.filters.allowAdmins ? "Ativado" : "Desativado"}\n`;

				if (group.filters.allowedLinks && group.filters.allowedLinks.length > 0) {
					responseMessage += `- *Links Permitidos:* ${group.filters.allowedLinks.join(", ")}\n`;
				}

				if (group.filters.words && group.filters.words.length > 0) {
					responseMessage += `- *Palavras:* ${group.filters.words.join(", ")}\n`;
				}

				if (group.filters.regexes && group.filters.regexes.length > 0) {
					responseMessage += `- *Regexes:* ${group.filters.regexes.length} expressões filtradas\n`;
				}

				if (group.filters.people && group.filters.people.length > 0) {
					responseMessage += `- *Pessoas:* ${group.filters.people.length} pessoas filtradas\n`;
				}
			}

			// Comandos personalizados
			const commands = await this.database.getCustomCommands(group.id);
			const activeCommands = commands.filter((cmd) => cmd.active && !cmd.deleted);
			responseMessage += `\n*Comandos Personalizados:* ${activeCommands.length}\n`;

			// Resposta completa com os dados em formato JSON
			responseMessage += `\n*Detalhes completos do grupo serão enviados como mensagens separadas.*`;

			// Envia mensagem inicial
			await bot.sendMessage(chatId, responseMessage);

			// Envia dados do banco de dados
			await bot.sendMessage(
				chatId,
				`*Dados do Banco de Dados (group):*\n\n\`\`\`json\n${groupData}\n\`\`\``
			);

			// Envia informações do chat
			await bot.sendMessage(
				chatId,
				`*Dados do Chat API (client.getChatById):*\n\n\`\`\`json\n${chatInfo}\n\`\`\``
			);

			return new ReturnMessage({
				content: "Informações enviadas com sucesso.",
				chatId
			});
		} catch (error) {
			this.logger.error("Erro no comando getGroupInfo:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: `❌ Erro ao processar comando: ${error.message}`
			});
		}
	}

	async globalStreamRefresh(bot, message, args) {
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const StreamSystem = require("../StreamSystem");
			const streamSystem = StreamSystem.getInstance();

			await streamSystem.refreshAllGroups();

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "✅ O status de bots para transmissões foi resetado em TODOS os grupos do sistema."
			});
		} catch (error) {
			this.logger.error("Erro no comando globalStreamRefresh:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao realizar o refresh global de streams."
			});
		}
	}

	async runDossieAnalysis(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const targetChatId =
				args[0] || (message.quotedMsg ? message.quotedMsg.group || message.quotedMsg.author : null);

			if (!targetChatId) {
				return new ReturnMessage({
					chatId,
					content:
						"❌ Por favor informado o ID do grupo ou responda a uma mensagem do grupo. Uso: !sa-dossie idGrupo"
				});
			}

			const SummaryCommands = require("../functions/SummaryCommands");

			// Busca o texto pendente no banco de dados (tabela de status)
			const dossierStatus = await this.database.dbGet(
				"summaries",
				"SELECT pending_text FROM group_dossier_status WHERE group_id = ?",
				[targetChatId]
			);

			if (!dossierStatus || !dossierStatus.pending_text) {
				return new ReturnMessage({
					chatId,
					content: `⚠️ Não há texto pendente para análise no grupo ${targetChatId}.`
				});
			}

			// Dispara a análise
			await SummaryCommands.runGroupAnalysis(targetChatId, dossierStatus.pending_text, bot);

			return new ReturnMessage({
				chatId,
				content: `✅ Análise de dossiê disparada com sucesso para o grupo ${targetChatId}. Aguarde alguns segundos para ver o resultado no dashboard.`
			});
		} catch (error) {
			this.logger.error("Erro no comando runDossieAnalysis:", error);

			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao disparar análise: ${error.message}`
			});
		}
	}

	async getUserDossier(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			let target = args[0];
			if (message.mentions && message.mentions.length > 0) {
				target = message.mentions[0];
			} else if (message.origin?.getQuotedMessage) {
				const quoted = await message.origin.getQuotedMessage().catch(() => null);
				if (quoted?.author || quoted?.sender) {
					target = quoted.author || quoted.sender;
				}
			}

			if (!target) {
				return new ReturnMessage({
					chatId,
					content: "❌ Informe o alvo (@mention, número ou ID). Uso: `!sa-userdossie @fulano`"
				});
			}

			const MemoryService = require("../services/MemoryService");
			const memoryService = MemoryService.getInstance();
			const d360 = await memoryService.getUser360(target);

			if (!d360) {
				return new ReturnMessage({
					chatId,
					content: `⚠️ Nenhum dado encontrado na memória para "${target}".`
				});
			}

			let response = `📋 *DOSSIÊ 360º DO MEMBRO (RME)* 📋\n\n`;
			response += `👤 *Nome:* ${d360.display_name}\n`;
			response += `🆔 *ID Canônico:* \`${d360.canonical_user_id}\`\n`;

			if (d360.identities && d360.identities.length > 0) {
				response += `📱 *Identidades Vinculadas:*\n`;
				for (const idn of d360.identities) {
					response += `  • [${idn.platform}] ${idn.id_type}: \`${idn.platform_id}\`\n`;
				}
			}

			// Jogos
			const g = d360.games || {};
			const gamesList = [];
			if (g.fishing) {
				gamesList.push(
					`🎣 *Pesca:* Nv. ${g.fishing.level} (${g.fishing.total_fishes_caught || 0} peixes, Vara: ${g.fishing.equipped_rod || "Básica"})`
				);
			}
			if (g.slots) {
				gamesList.push(
					`🎰 *Slots:* ${g.slots.coins || 0} fichas (${g.slots.total_bets || 0} apostas)`
				);
			}
			if (g.donation && g.donation.valor > 0) {
				gamesList.push(`💎 *Apoiador:* R$ ${g.donation.valor.toFixed(2)} doados`);
			}
			if (g.relationships && g.relationships.length > 0) {
				const rel = g.relationships[0];
				gamesList.push(
					`💍 *Relacionamento:* ${rel.tipo} com \`${rel.user1 === target ? rel.user2 : rel.user1}\` (${rel.coisas_count || 0}x)`
				);
			}

			if (gamesList.length > 0) {
				response +=
					`\n🎮 *Atividades & Jogos Ravena:*\n` +
					gamesList.map((item) => `  • ${item}`).join("\n") +
					"\n";
			}

			// Fatos Semânticos Memorizados
			if (d360.facts && d360.facts.length > 0) {
				response += `\n🧠 *Fatos & Curiosidades Memorizadas (IA):*\n`;
				for (const f of d360.facts.slice(0, 10)) {
					const dateStr = f.last_confirmed_at
						? ` _(${new Date(f.last_confirmed_at).toLocaleDateString("pt-BR")})_`
						: "";
					response += `  • [${f.category}] ${f.fact_text}${dateStr}\n`;
				}
			} else {
				response += `\n🧠 *Fatos Memorizados:* Nenhum fato semântico extraído ainda.\n`;
			}

			// Grupos Ativos
			if (d360.active_groups && d360.active_groups.length > 0) {
				response += `\n👥 *Grupos Mais Ativos:*\n`;
				for (const ag of d360.active_groups) {
					response += `  • \`${ag.target_id}\`: ${ag.msgs_count} msgs no buffer recente\n`;
				}
			}

			return new ReturnMessage({
				chatId,
				content: response
			});
		} catch (error) {
			this.logger.error("Erro no comando getUserDossier:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao buscar dossiê 360: ${error.message}`
			});
		}
	}

	async getMemoryStats(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const idCount = await this.database.dbGet(
				"memory",
				"SELECT COUNT(*) as c FROM memory_identities"
			);
			const factsCount = await this.database.dbGet(
				"memory",
				"SELECT COUNT(*) as c FROM memory_user_facts"
			);
			const profilesCount = await this.database.dbGet(
				"memory",
				"SELECT COUNT(*) as c FROM memory_group_profiles"
			);
			const dossiersCount = await this.database.dbGet(
				"memory",
				"SELECT COUNT(*) as c FROM memory_group_dossiers"
			);
			const bufferCount = await this.database.dbGet(
				"memory",
				"SELECT COUNT(*) as c FROM memory_message_buffer"
			);

			const content = `🧠 *ESTATÍSTICAS DA MEMÓRIA RAVENA (RME)* 🧠

👥 *Identidades Mapeadas:* ${idCount?.c || 0}
💡 *Fatos Semânticos Memorizados:* ${factsCount?.c || 0}
🏢 *Perfis de Grupos:* ${profilesCount?.c || 0}
📋 *Dossiês Históricos:* ${dossiersCount?.c || 0}
📥 *Mensagens no Buffer:* ${bufferCount?.c || 0}

🌐 *Painel Web:* \`/dossies\``;

			return new ReturnMessage({ chatId, content });
		} catch (error) {
			this.logger.error("Erro no comando getMemoryStats:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao buscar estatísticas da memória: ${error.message}`
			});
		}
	}

	async triggerMemoryBackfill(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const mode = (args[0] || "phase1").toLowerCase();
			const MemoryService = require("../services/MemoryService");
			const memoryService = MemoryService.getInstance();

			if (mode === "phase1" || mode === "all") {
				const res = await memoryService.bootstrapPhase1();
				return new ReturnMessage({
					chatId,
					content: `✅ *Bootstrap Fase 1 Concluído!*\n• Identidades: ${res.migratedIdentities}\n• Dossiês: ${res.migratedDossiers}`
				});
			} else {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ Para executar a Fase 2 (destilação de membros via IA), execute no terminal: `node scripts/backfill_memory.js --phase2`"
				});
			}
		} catch (error) {
			this.logger.error("Erro no comando triggerMemoryBackfill:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao disparar backfill: ${error.message}`
			});
		}
	}

	async addElogioSticker(bot, message, args) {
		return await this.saveSillySticker(bot, message, "elogios", "botbom");
	}

	async addXingamentoSticker(bot, message, args) {
		return await this.saveSillySticker(bot, message, "xingamentos", "botruim");
	}

	async saveSillySticker(bot, message, category, prefix) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			const quotedMsg = await message.origin.getQuotedMessage();
			if (!quotedMsg || quotedMsg.type !== "sticker") {
				return new ReturnMessage({
					chatId,
					content: "❌ Por favor, use este comando em resposta a um sticker."
				});
			}

			const media = await quotedMsg.downloadMedia();
			if (!media) {
				return new ReturnMessage({
					chatId,
					content: "❌ Não consegui baixar o sticker."
				});
			}

			const folder = path.join(__dirname, "../../data/sillies", category);
			await fs.mkdir(folder, { recursive: true });

			// Find next index
			const files = await fs.readdir(folder);
			let nextIndex = 0;
			const regex = new RegExp(`^${prefix}_(\\d+)\\.webp$`);

			files.forEach((f) => {
				const match = f.match(regex);
				if (match) {
					const idx = parseInt(match[1]);
					if (idx >= nextIndex) nextIndex = idx + 1;
				}
			});

			const fileName = `${prefix}_${nextIndex}.webp`;
			const filePath = path.join(folder, fileName);

			await fs.writeFile(filePath, Buffer.from(media.data, "base64"));
			this.logger.info(`Sticker salvo: ${filePath}`);

			return new ReturnMessage({
				chatId,
				content: `✅ Sticker adicionado em *${category}* como _${fileName}_`
			});
		} catch (error) {
			this.logger.error(`Erro ao salvar sticker silly (${category}):`, error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro: ${error.message}`
			});
		}
	}

	/**
	 * Força checkpoint de WAL em disco e valida a integridade de todos os bancos de dados
	 */
	async dumpDbs(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) return;

			await bot.sendMessage(
				chatId,
				"⏳ Iniciando checkpoint de WAL e verificação de integridade em todos os bancos de dados..."
			);

			const sqlitesDir = path.join(this.dataPath, "sqlites");
			if (!require("fs").existsSync(sqlitesDir)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Pasta 'sqlites' não existe localmente."
				});
			}

			const files = require("fs").readdirSync(sqlitesDir);
			const dbFiles = files.filter((f) => f.endsWith(".db") && f !== "cooldowns.db");

			const results = [];
			const BetterSQLite = require("better-sqlite3");

			for (const dbFile of dbFiles) {
				const dbName = dbFile.replace(".db", "");
				const dbPath = path.join(sqlitesDir, dbFile);
				let conn = null;
				let wasOpen = false;

				try {
					// 1. Obter ou abrir conexão
					if (this.database.mappers && this.database.mappers.connections[dbName]) {
						conn = this.database.mappers.connections[dbName];
						wasOpen = true;
					} else {
						conn = new BetterSQLite(dbPath);
						wasOpen = false;
					}

					// 2. Executar Checkpoint (forçar mesclagem de WAL em disco)
					conn.pragma("wal_checkpoint(TRUNCATE)");

					// 3. Executar Integrity Check
					const integrityRows = conn.pragma("integrity_check");
					const isOk =
						Array.isArray(integrityRows) &&
						integrityRows.length === 1 &&
						integrityRows[0].integrity_check === "ok";

					results.push({
						name: dbFile,
						checkpoint: "OK",
						integrity: isOk ? "SAUDÁVEL" : `CORROMPIDO (${JSON.stringify(integrityRows)})`
					});

					// Fechar conexão se abrimos temporariamente
					if (!wasOpen) {
						conn.close();
					}
				} catch (err) {
					results.push({
						name: dbFile,
						checkpoint: "ERRO",
						integrity: `FALHA AO ABRIR/EXECUTAR (${err.message})`
					});
				}
			}

			// Formata relatório final
			let response = "📊 *Relatório do Dump de Bancos de Dados*\n\n";
			let hasError = false;

			results.forEach((res) => {
				const statusIcon = res.integrity === "SAUDÁVEL" ? "🟢" : "🔴";
				response += `${statusIcon} *${res.name}*:\n`;
				response += `  - Checkpoint (WAL): ${res.checkpoint}\n`;
				response += `  - Integridade: ${res.integrity}\n\n`;
				if (res.integrity !== "SAUDÁVEL") {
					hasError = true;
				}
			});

			if (hasError) {
				response +=
					"⚠️ *Atenção:* Foram detectados problemas de integridade em alguns bancos de dados!";
			} else {
				response += "✅ Todos os bancos de dados foram gravados em disco e estão saudáveis!";
			}

			return new ReturnMessage({
				chatId,
				content: response
			});
		} catch (error) {
			this.logger.error("Erro no comando dumpDbs:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro geral ao executar dump e verificação: ${error.message}`
			});
		}
	}

	async removeUserGp(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content: "Uso incorreto. Exemplo: !sa-removeUserGp 123456789@g.us 55999999999"
				});
			}

			let groupJid = args[0].trim();
			let targetJid = args[1].trim();

			// Normaliza groupJid se necessário
			if (!groupJid.endsWith("@g.us")) {
				groupJid = `${groupJid.split("@")[0]}@g.us`;
			}

			// Normaliza targetJid
			if (!targetJid.includes("@")) {
				targetJid = `${targetJid.replace(/\D/g, "")}@s.whatsapp.net`;
			}

			// Tenta buscar o chat
			const chat = await bot.client.getChatById(groupJid);
			if (!chat || chat.notInGroup) {
				return new ReturnMessage({
					chatId,
					content: "❌ Grupo não encontrado ou o bot não está nele."
				});
			}

			// Tenta remover
			await chat.removeParticipants([targetJid]);

			return new ReturnMessage({
				chatId,
				content: `✅ Solicitação de remoção de '${targetJid}' do grupo '${groupJid}' enviada com sucesso.`
			});
		} catch (error) {
			this.logger.error("Erro no comando removeUserGp:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao remover usuário: ${error.message || JSON.stringify(error)}`
			});
		}
	}

	async addUserGp(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length < 2) {
				return new ReturnMessage({
					chatId,
					content: "Uso incorreto. Exemplo: !sa-addUserGp 123456789@g.us 55999999999"
				});
			}

			let groupJid = args[0].trim();
			let targetJid = args[1].trim();

			// Normaliza groupJid se necessário
			if (!groupJid.endsWith("@g.us")) {
				groupJid = `${groupJid.split("@")[0]}@g.us`;
			}

			// Normaliza targetJid
			if (!targetJid.includes("@")) {
				targetJid = `${targetJid.replace(/\D/g, "")}@s.whatsapp.net`;
			}

			// Tenta buscar o chat
			const chat = await bot.client.getChatById(groupJid);
			if (!chat || chat.notInGroup) {
				return new ReturnMessage({
					chatId,
					content: "❌ Grupo não encontrado ou o bot não está nele."
				});
			}

			// Tenta adicionar
			await chat.addParticipants([targetJid]);

			return new ReturnMessage({
				chatId,
				content: `✅ Solicitação de adição de '${targetJid}' no grupo '${groupJid}' enviada com sucesso.`
			});
		} catch (error) {
			this.logger.error("Erro no comando addUserGp:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao adicionar usuário: ${error.message || JSON.stringify(error)}`
			});
		}
	}

	/**
	 * Mapeia todos os IDs de grupos nos quais pelo menos uma instância de bot está presente.
	 * Consulta as APIs nativas das instâncias whatsgo e bots em execução (WhatsApp, Discord, Telegram).
	 * @param {Object} currentBot - Instância atual do bot que recebeu o comando
	 * @returns {Promise<{activeGroupIds: Set<string>, botSummary: string[]}>}
	 */
	async getAllActiveBotGroupIds(currentBot) {
		const activeGroupIds = new Set();
		const botSummary = [];

		// 1. Consulta WhatsGo API diretamente para todas as instâncias ativas
		const whatsGoUrl = (process.env.WHATS_GO_API_URL || "http://localhost:9800").replace(/\/$/, "");
		const globalKey = process.env.GLOBAL_API_KEY || "admin";

		try {
			const instRes = await axios.get(`${whatsGoUrl}/instance/all`, {
				headers: { apikey: globalKey },
				timeout: 5000
			});
			const instances = (instRes.data?.data || []).filter((i) => i.connected);
			for (const inst of instances) {
				try {
					const res = await axios.get(`${whatsGoUrl}/group/list`, {
						headers: { apikey: globalKey, instance: inst.name },
						timeout: 10000
					});
					const list = res.data?.data || res.data || [];
					let count = 0;
					list.forEach((g) => {
						if (g.JID) {
							activeGroupIds.add(g.JID);
							count++;
						}
					});
					botSummary.push(`WhatsGo:${inst.name} (${count} grupos)`);
				} catch (err) {
					this.logger.warn(
						`[streamsCleanup] Erro ao listar grupos WhatsGo para ${inst.name}: ${err.message}`
					);
				}
			}
		} catch (err) {
			this.logger.warn(
				`[streamsCleanup] Não foi possível consultar WhatsGo API (/instance/all): ${err.message}`
			);
		}

		// 2. Complementa com bots registrados em memória (WhatsApp, Discord, Telegram)
		const StreamSystem = require("../StreamSystem");
		const streamSystem = StreamSystem.getInstance();
		const allBots =
			streamSystem.bots && streamSystem.bots.length > 0
				? streamSystem.bots
				: this.database.botInstances || [currentBot];

		for (const b of allBots) {
			try {
				if (b.useDiscord && b.discordClient) {
					let dcCount = 0;
					if (b.discordClient.channels?.cache) {
						for (const chId of b.discordClient.channels.cache.keys()) {
							activeGroupIds.add(chId.toString());
							dcCount++;
						}
					}
					if (b.discordClient.guilds?.cache) {
						for (const gId of b.discordClient.guilds.cache.keys()) {
							activeGroupIds.add(gId.toString());
							dcCount++;
						}
					}
					botSummary.push(`Discord:${b.id} (${dcCount} canais/guilds)`);
				} else if (b.useTelegram) {
					botSummary.push(`Telegram:${b.id}`);
				} else if (
					typeof b.listGroups === "function" &&
					!botSummary.some((s) => s.startsWith(`WhatsGo:${b.id}`))
				) {
					const grupos = await b.listGroups();
					if (Array.isArray(grupos)) {
						let count = 0;
						grupos.forEach((g) => {
							if (g.JID) {
								activeGroupIds.add(g.JID);
								count++;
							}
						});
						botSummary.push(`WhatsApp:${b.id} (${count} grupos)`);
					}
				}
			} catch (err) {
				this.logger.warn(
					`[streamsCleanup] Erro ao consultar grupos do bot ${b.id}: ${err.message}`
				);
			}
		}

		return { activeGroupIds, botSummary };
	}

	/**
	 * Comando SuperAdmin: streams-cleanup
	 * 1. Itera todos os grupos que possuem um canal da Twitch/Kick definido
	 * 2. Verifica se o canal existe na plataforma
	 * 3. Verifica se algum dos bots (todas as instâncias, não importa o tipo) está no grupo
	 *
	 * Canal não existe ou nenhum bot no grupo: remove a entrada de stream do grupo.
	 * Verbose no terminal e resposta com relatório completo.
	 *
	 * @param {Object} bot - Instância do bot que recebeu o comando
	 * @param {Object} message - Mensagem recebida
	 * @param {Array} args - Argumentos do comando
	 */
	async streamsCleanup(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Este comando é exclusivo para SuperAdministradores do sistema."
				});
			}

			const startTime = Date.now();
			this.logger.info("=== [streamsCleanup] INICIANDO LIMPEZA DE STREAMS ===");
			console.log("[streamsCleanup] Iniciando varredura e limpeza de streams...");

			// Avisa no chat que o processo começou
			if (typeof bot.sendMessage === "function") {
				await bot.sendMessage(
					chatId,
					"⏳ *Iniciando streams-cleanup...*\nMapeando bots, grupos e checando integridade dos canais na Twitch e Kick. Isso pode levar alguns instantes."
				);
			}

			// 1. Obter StreamMonitor e StreamSystem
			const StreamSystem = require("../StreamSystem");
			const streamSystem = StreamSystem.getInstance();

			if (!streamSystem.initialized) {
				console.log(
					"[streamsCleanup] StreamSystem ainda não inicializado (aguardando timer de 3min pós-boot). Inicializando agora..."
				);
				await streamSystem.initialize(true);
			}

			let streamMonitor = bot.streamMonitor || streamSystem.streamMonitor;
			if (!streamMonitor) {
				const StreamMonitor = require("../services/StreamMonitor");
				streamMonitor = StreamMonitor.getInstance();
			}

			if (!streamMonitor) {
				return new ReturnMessage({
					chatId,
					content: "❌ StreamMonitor não pôde ser inicializado no bot."
				});
			}

			// 2. Mapear grupos ativos com bots
			console.log("[streamsCleanup] Mapeando instâncias de bots e seus grupos ativos...");
			const { activeGroupIds, botSummary } = await this.getAllActiveBotGroupIds(bot);
			console.log(
				`[streamsCleanup] Total de grupos únicos com pelo menos 1 bot: ${activeGroupIds.size}`
			);
			console.log(`[streamsCleanup] Bots mapeados: ${botSummary.join(", ")}`);

			// 3. Obter todos os grupos do banco
			const allGroups = await this.database.getGroups();
			const streamGroups = allGroups.filter(
				(g) =>
					(Array.isArray(g.twitch) && g.twitch.length > 0) ||
					(Array.isArray(g.kick) && g.kick.length > 0)
			);

			console.log(
				`[streamsCleanup] Encontrados ${streamGroups.length} grupos com streams configuradas.`
			);
			this.logger.info(
				`[streamsCleanup] ${streamGroups.length} grupos com streams a serem avaliados.`
			);

			const removedChannels = [];
			const keptChannels = [];
			let groupsModifiedCount = 0;
			let groupsWithBotCount = 0;
			let groupsWithoutBotCount = 0;

			// Cache em memória para não consultar o mesmo canal repetidas vezes nas APIs
			const twitchExistenceCache = new Map();
			const kickExistenceCache = new Map();

			for (let i = 0; i < streamGroups.length; i++) {
				const group = streamGroups[i];
				const groupName = group.name || "Sem nome";
				const groupId = group.id;

				// Verifica se algum bot está no grupo
				let hasBot = false;
				if (groupId.includes("@g.us")) {
					hasBot = activeGroupIds.has(groupId);
				} else if (groupId.startsWith("-")) {
					// Telegram: verifica se algum bot é Telegram ou se está mapeado
					hasBot = streamSystem.bots.some((b) => b.useTelegram) || activeGroupIds.has(groupId);
				} else {
					// Discord ou outros IDs numéricos
					hasBot = activeGroupIds.has(groupId.toString());
				}

				if (hasBot) {
					groupsWithBotCount++;
				} else {
					groupsWithoutBotCount++;
				}

				let groupModified = false;

				// ─── CENÁRIO A: NENHUM BOT NO GRUPO ───────────────────────────────
				if (!hasBot) {
					console.log(
						`[streamsCleanup] [${i + 1}/${streamGroups.length}] GRUPO ÓRFÃO: "${groupName}" (${groupId}) - Nenhum bot presente. Removendo todas as streams.`
					);

					if (Array.isArray(group.twitch) && group.twitch.length > 0) {
						for (const ch of group.twitch) {
							removedChannels.push({
								platform: "Twitch",
								channel: ch.channel,
								groupName,
								groupId,
								reason: "Nenhum bot no grupo"
							});
						}
						group.twitch = [];
						groupModified = true;
					}

					if (Array.isArray(group.kick) && group.kick.length > 0) {
						for (const ch of group.kick) {
							removedChannels.push({
								platform: "Kick",
								channel: ch.channel,
								groupName,
								groupId,
								reason: "Nenhum bot no grupo"
							});
						}
						group.kick = [];
						groupModified = true;
					}
				} else {
					// ─── CENÁRIO B: BOT PRESENTE NO GRUPO ─────────────────────────────
					console.log(
						`[streamsCleanup] [${i + 1}/${streamGroups.length}] GRUPO COM BOT: "${groupName}" (${groupId}) - Validando canais...`
					);

					// 1. Checagem de Canais da Twitch
					if (Array.isArray(group.twitch) && group.twitch.length > 0) {
						const originalTwitch = [...group.twitch];
						const newTwitch = [];

						for (const ch of originalTwitch) {
							const cleanName = streamMonitor.sanitizePlatformChannelName(ch.channel, "twitch");
							if (!cleanName) {
								console.log(`  -> [Twitch] Canal '${ch.channel}' inválido! Removendo.`);
								removedChannels.push({
									platform: "Twitch",
									channel: ch.channel,
									groupName,
									groupId,
									reason: "Nome de canal inválido na Twitch"
								});
								groupModified = true;
								continue;
							}

							let exists = twitchExistenceCache.get(cleanName);
							if (exists === undefined) {
								exists = await streamMonitor.twitchChannelExists(cleanName);
								twitchExistenceCache.set(cleanName, exists);
								await sleep(200); // Respeita rate limit da Twitch
							}

							if (!exists) {
								console.log(`  -> [Twitch] Canal '${ch.channel}' NÃO EXISTE na Twitch! Removendo.`);
								removedChannels.push({
									platform: "Twitch",
									channel: ch.channel,
									groupName,
									groupId,
									reason: "Canal inexistente na Twitch"
								});
								groupModified = true;
							} else {
								console.log(`  -> [Twitch] Canal '${ch.channel}' existe (OK).`);
								newTwitch.push(ch);
								keptChannels.push({
									platform: "Twitch",
									channel: ch.channel,
									groupName,
									groupId
								});
							}
						}
						group.twitch = newTwitch;
					}

					// 2. Checagem de Canais da Kick
					if (Array.isArray(group.kick) && group.kick.length > 0) {
						const originalKick = [...group.kick];
						const newKick = [];

						for (const ch of originalKick) {
							const cleanName = streamMonitor.sanitizePlatformChannelName(ch.channel, "kick");
							if (!cleanName) {
								console.log(`  -> [Kick] Canal '${ch.channel}' inválido! Removendo.`);
								removedChannels.push({
									platform: "Kick",
									channel: ch.channel,
									groupName,
									groupId,
									reason: "Nome de canal inválido na Kick"
								});
								groupModified = true;
								continue;
							}

							let exists = kickExistenceCache.get(cleanName);
							if (exists === undefined) {
								exists = await streamMonitor.kickChannelExists(cleanName);
								kickExistenceCache.set(cleanName, exists);
								await sleep(200);
							}

							if (!exists) {
								console.log(`  -> [Kick] Canal '${ch.channel}' NÃO EXISTE na Kick! Removendo.`);
								removedChannels.push({
									platform: "Kick",
									channel: ch.channel,
									groupName,
									groupId,
									reason: "Canal inexistente na Kick"
								});
								groupModified = true;
							} else {
								console.log(`  -> [Kick] Canal '${ch.channel}' existe (OK).`);
								newKick.push(ch);
								keptChannels.push({
									platform: "Kick",
									channel: ch.channel,
									groupName,
									groupId
								});
							}
						}
						group.kick = newKick;
					}
				}

				if (groupModified) {
					groupsModifiedCount++;
					await this.database.saveGroup(group);
				}
			}

			// 4. Limpeza no StreamMonitor de canais que não estão mais em nenhum grupo
			console.log("[streamsCleanup] Verificando canais no StreamMonitor para desinscrição...");
			const allGroupsAfter = await this.database.getGroups();
			const activeTwitchChannels = new Set();
			const activeKickChannels = new Set();

			for (const g of allGroupsAfter) {
				if (Array.isArray(g.twitch)) {
					g.twitch.forEach((c) => activeTwitchChannels.add(c.channel.toLowerCase()));
				}
				if (Array.isArray(g.kick)) {
					g.kick.forEach((c) => activeKickChannels.add(c.channel.toLowerCase()));
				}
			}

			let unmonitoredCount = 0;
			for (const rem of removedChannels) {
				const chLower = rem.channel.toLowerCase();
				if (rem.platform === "Twitch" && !activeTwitchChannels.has(chLower)) {
					streamMonitor.unsubscribe(rem.channel, "twitch");
					unmonitoredCount++;
				} else if (rem.platform === "Kick" && !activeKickChannels.has(chLower)) {
					streamMonitor.unsubscribe(rem.channel, "kick");
					unmonitoredCount++;
				}
			}

			const durationSeconds = ((Date.now() - startTime) / 1000).toFixed(1);
			console.log(
				`[streamsCleanup] CONCLUÍDO em ${durationSeconds}s! Modificados: ${groupsModifiedCount} grupos, Removidos: ${removedChannels.length} canais, Mantidos: ${keptChannels.length} canais.`
			);
			this.logger.info(
				`[streamsCleanup] Concluído em ${durationSeconds}s. Modificados: ${groupsModifiedCount}, Removidos: ${removedChannels.length}, Mantidos: ${keptChannels.length}, Desinscritos: ${unmonitoredCount}.`
			);

			// 5. Montagem do Relatório
			const twitchRemCount = removedChannels.filter((c) => c.platform === "Twitch").length;
			const kickRemCount = removedChannels.filter((c) => c.platform === "Kick").length;
			const twitchKeptCount = keptChannels.filter((c) => c.platform === "Twitch").length;
			const kickKeptCount = keptChannels.filter((c) => c.platform === "Kick").length;

			const noBotCount = removedChannels.filter((c) => c.reason === "Nenhum bot no grupo").length;
			const notFoundCount = removedChannels.length - noBotCount;

			const summaryMsg =
				`🧹 *RELATÓRIO: STREAMS CLEANUP*\n\n` +
				`⏱️ Duração: *${durationSeconds}s*\n` +
				`📊 *Estatísticas Gerais:*\n` +
				`• Grupos analisados: *${streamGroups.length}*\n` +
				`• Grupos com bots presentes: *${groupsWithBotCount}*\n` +
				`• Grupos órfãos (sem bots): *${groupsWithoutBotCount}*\n` +
				`• Grupos modificados/limpos: *${groupsModifiedCount}*\n\n` +
				`📈 *Canais Mantidos (${keptChannels.length}):*\n` +
				`• Twitch: *${twitchKeptCount}* | Kick: *${kickKeptCount}*\n\n` +
				`📉 *Canais Removidos (${removedChannels.length}):*\n` +
				`• Twitch: *${twitchRemCount}* | Kick: *${kickRemCount}*\n` +
				`  - Sem bots no grupo: *${noBotCount}*\n` +
				`  - Canal inexistente: *${notFoundCount}*\n` +
				`• Canais desinscritos do monitor: *${unmonitoredCount}*`;

			const returnMessages = [
				new ReturnMessage({
					chatId,
					content: summaryMsg
				})
			];

			// Detalhamento dos canais removidos em blocos (máx ~3500 chars por mensagem)
			if (removedChannels.length > 0) {
				let currentChunk = `❌ *DETALHE DOS CANAIS REMOVIDOS (${removedChannels.length}):*\n`;
				for (const item of removedChannels) {
					const line = `• [${item.platform}] *${item.channel}* em "${item.groupName}" (${item.groupId})\n  ↳ Motivo: ${item.reason}\n`;
					if ((currentChunk + line).length > 3500) {
						returnMessages.push(new ReturnMessage({ chatId, content: currentChunk }));
						currentChunk = `❌ *CANAIS REMOVIDOS (cont.):*\n` + line;
					} else {
						currentChunk += line;
					}
				}
				if (currentChunk.trim().length > 0) {
					returnMessages.push(new ReturnMessage({ chatId, content: currentChunk }));
				}
			}

			// Detalhamento dos canais mantidos em blocos
			if (keptChannels.length > 0) {
				let currentChunk = `✅ *DETALHE DOS CANAIS MANTIDOS (${keptChannels.length}):*\n`;
				for (const item of keptChannels) {
					const line = `• [${item.platform}] *${item.channel}* em "${item.groupName}" (${item.groupId})\n`;
					if ((currentChunk + line).length > 3500) {
						returnMessages.push(new ReturnMessage({ chatId, content: currentChunk }));
						currentChunk = `✅ *CANAIS MANTIDOS (cont.):*\n` + line;
					} else {
						currentChunk += line;
					}
				}
				if (currentChunk.trim().length > 0) {
					returnMessages.push(new ReturnMessage({ chatId, content: currentChunk }));
				}
			}

			return returnMessages;
		} catch (error) {
			this.logger.error("[streamsCleanup] Erro fatal:", error);
			console.error("[streamsCleanup] Erro fatal:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao executar streams-cleanup: ${error.message}`
			});
		}
	}

	/**
	 * Exibe métricas detalhadas dos intervalos de polling e status de rate limit das plataformas de streaming
	 * Comando: !sa-streams-rate ou !sa-streamsRate
	 */
	async streamsRate(bot, message, args) {
		const chatId = message.group || message.author;
		if (!this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}

		const StreamSystem = require("../StreamSystem");
		const streamSystem = StreamSystem.getInstance();

		if (!streamSystem.initialized) {
			await streamSystem.initialize(true);
		}

		let streamMonitor = bot.streamMonitor || streamSystem.streamMonitor;
		if (!streamMonitor) {
			const StreamMonitor = require("../services/StreamMonitor");
			streamMonitor = StreamMonitor.getInstance();
		}

		if (!streamMonitor || typeof streamMonitor.getPollingMetrics !== "function") {
			return new ReturnMessage({
				chatId,
				content: "❌ StreamMonitor não está disponível ou atualizado."
			});
		}

		const m = streamMonitor.getPollingMetrics();

		let statusText = `⚡ *MÉTRICAS DE POLLING & RATE LIMIT (STREAMS)*\n\n`;

		statusText += `🟣 *Twitch (Helix API):*\n`;
		statusText += `• Status: ${m.twitch.isRateLimited ? "🔴 *Em pausa (429)*" : "🟢 *Ativo / Saudável*"}\n`;
		statusText += `• Canais monitorados: *${m.twitch.channelCount}*\n`;
		statusText += `• Lotes por ciclo: *${m.twitch.batches}* (${m.twitch.batchSize} canais/lote)\n`;
		statusText += `• Intervalo calculado: *${m.twitch.intervalSec}s* (antes: 180s - ⚡ *${Math.round(180 / m.twitch.intervalSec)}x mais rápido!*)\n`;
		statusText += `• Requisições estimadas: *~${m.twitch.estimatedReqsPerMinute} req/min* (Meta: máx 480 / Limite: 800 req/min)\n`;
		statusText += `• Utilização da cota: *${m.twitch.targetUtilization}*\n`;
		if (m.twitch.liveRateLimit && m.twitch.liveRateLimit.remaining !== undefined) {
			const resetInfo =
				m.twitch.liveRateLimit.resetInSec !== null
					? ` (reset em ${m.twitch.liveRateLimit.resetInSec}s)`
					: "";
			statusText += `• RateLimit ao vivo: *${m.twitch.liveRateLimit.remaining}/${m.twitch.liveRateLimit.limit}* restantes${resetInfo}\n`;
		}

		statusText += `\n🟢 *Kick API:*\n`;
		statusText += `• Status: ${m.kick.isRateLimited ? "🔴 *Em pausa (429)*" : "🟢 *Ativo / Saudável*"}\n`;
		statusText += `• Canais monitorados: *${m.kick.channelCount}*\n`;
		statusText += `• Lotes por ciclo: *${m.kick.batches}* (${m.kick.batchSize} canais/lote)\n`;
		statusText += `• Intervalo calculado: *${m.kick.intervalSec}s* (antes: 180s - ⚡ *${Math.round(180 / m.kick.intervalSec)}x mais rápido!*)\n`;
		statusText += `• Requisições estimadas: *~${m.kick.estimatedReqsPerMinute} req/min* (Limite seguro: 60 req/min)\n`;
		statusText += `• Utilização da cota: *${m.kick.targetUtilization}*\n`;

		statusText += `\n🔴 *YouTube (RSS XML):*\n`;
		statusText += `• Canais monitorados: *${m.youtube.channelCount}*\n`;
		statusText += `• Intervalo de busca: *${m.youtube.intervalSec}s*\n`;

		if (m.tiktok) {
			statusText += `\n🎵 *TikTok (scraping):*\n`;
			statusText += `• Canais monitorados: *${m.tiktok.channelCount}*\n`;
			statusText += `• Intervalo de busca (lives): *${m.tiktok.intervalSec}s*\n`;
			statusText += `• Checagem de vídeos: a cada *${Math.round(m.tiktok.videoCheckIntervalSec / 60)}min* por perfil\n`;
			statusText += `• Chave Euler (fallback): ${m.tiktok.hasSignApiKey ? "✅" : "❌"}\n`;
		}

		statusText += `\n⚙️ *Monitoramento Global:* ${m.isMonitoring ? "🟢 Rodando" : "🟡 Pausado"}`;

		return new ReturnMessage({
			chatId,
			content: statusText
		});
	}

	/**
	 * Remove figurinha(s) do Lovecell do cache, adiciona à blacklist e limpa estatísticas.
	 * Suporta múltiplos IDs separados por espaço ou vírgula, ou extração por mensagem citada.
	 * Ex: !sa-removerFig 12345 67890 112233
	 *
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array<string>} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async removerFig(bot, message, args, group) {
		const chatId = message.group ?? message.author;
		if (!this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}
		const StickerScraper = require("../functions/StickerScraper");
		return await StickerScraper.removerFigCommand(bot, message, args, group, this);
	}

	/**
	 * Comando SuperAdmin: sa-waifuCasar
	 * Casa administrativamente um usuário com um personagem especificado.
	 *
	 * Uso: !sa-waifuCasar <número do usuário> <nome/id do personagem>
	 * Exemplo: !sa-waifuCasar 5511999999999 izumi-blue-archive
	 *          !sa-waifuCasar 5511888888888 casar com yuuki-yoshino-shokugeki-no-souma
	 *
	 * @param {Object} bot
	 * @param {Object} message
	 * @param {Array<string>} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async waifuCasar(bot, message, args, group) {
		const chatId = message.group ?? message.author;

		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Este comando é exclusivo para SuperAdministradores do sistema."
				});
			}

			if (!args || args.length < 2) {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ *Uso correto:* `!sa-waifuCasar <número usuário> <nome/id do personagem>`\n\n*Exemplo:* `!sa-waifuCasar 5511999999999 izumi-blue-archive`"
				});
			}

			// 1. Extrai o número do usuário (limpa caracteres não-numéricos)
			const targetUserRaw = args[0];
			const targetUserId = targetUserRaw.replace(/\D/g, "");

			if (!targetUserId || targetUserId.length < 8) {
				return new ReturnMessage({
					chatId,
					content: `❌ Número de usuário inválido: "${targetUserRaw}". Informe o número com DDI e DDD (ex: 5511999999999).`
				});
			}

			// 2. Extrai o nome ou slug do personagem (remove conectivos se enviados, ex: "casar com")
			let charQuery = args.slice(1).join(" ").trim();
			charQuery = charQuery.replace(/^(casar\s+com\s+|com\s+|casar\s+)/i, "").trim();

			if (!charQuery) {
				return new ReturnMessage({
					chatId,
					content: "❌ Nome ou ID do personagem não informado."
				});
			}

			const { api } = require("../functions/WaifuCommands");
			const groupId = message.group ?? "admin";

			// 3. Efetua a requisição ao endpoint administrativo da API Waifuletes
			const { data } = await api.post("/admin/marry", {
				userId: targetUserId,
				characterId: charQuery,
				groupId,
				name: targetUserId
			});

			if (data.success) {
				const { character, keys, user } = data.data;
				let text = `💍 *Casamento Administrativo Realizado com Sucesso!* 💍\n\n`;
				text += `👤 *Usuário:* ${user?.name || targetUserId} (\`${targetUserId}\`)\n`;
				text += `✨ *Personagem:* *${character.name}* (${character.series})\n`;
				text += `🆔 *ID:* \`${character.id}\`\n`;
				text += `🔑 *Chaves:* ${keys}/10`;

				return new ReturnMessage({
					chatId,
					content: text,
					options: {
						quotedMessageId: message.origin?.id?._serialized,
						goReply: message.origin
					}
				});
			}

			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao casar: ${data.error?.message || "Falha na requisição."}`
			});
		} catch (err) {
			const apiErr = err.response?.data?.error;
			const errorMsg =
				apiErr?.message ||
				err.response?.data?.message ||
				(typeof err.response?.data?.error === "string" ? err.response?.data?.error : null) ||
				err.message;

			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao realizar casamento administrativo: ${errorMsg}`
			});
		}
	}

	/**
	 * Remove um personagem do catálogo Waifuletes, desfaz casamentos com reembolso
	 * proporcional de Zinthos por raridade e remove vínculos.
	 *
	 * Uso: !sa-remudae <id/nome do personagem> [motivo]
	 * Exemplo: !sa-remudae loli-problematica Violação das diretrizes
	 *
	 * @param {Object} bot
	 * @param {Object} message
	 * @param {Array<string>} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async removerMudaePersonagem(bot, message, args, group) {
		const chatId = message.group ?? message.author;

		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Este comando é exclusivo para SuperAdministradores do sistema."
				});
			}

			if (!args || args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ *Uso correto:* `!sa-remudae <id ou nome do personagem> [motivo]`\n\n*Exemplo:* `!sa-remudae loli-problematica Violação das diretrizes`"
				});
			}

			const { api } = require("../functions/WaifuCommands");

			const characterId = args[0];
			let reason = args.slice(1).join(" ").trim() || "Remoção administrativa por moderação";

			let responseData = null;

			// Tenta primeiro com args[0] como characterId e o resto como motivo
			try {
				const { data } = await api.post("/admin/characters/purge-character", {
					characterId,
					reason
				});
				if (data.success) {
					responseData = data.data;
				}
			} catch (firstErr) {
				// Se deu erro e havia múltiplos args, tenta considerar todo o args como nome do personagem
				if (args.length > 1) {
					const fullName = args.join(" ").trim();
					try {
						const { data } = await api.post("/admin/characters/purge-character", {
							characterId: fullName,
							reason: "Remoção administrativa por moderação"
						});
						if (data.success) {
							responseData = data.data;
							reason = "Remoção administrativa por moderação";
						}
					} catch (_) {
						// Repassa o primeiro erro
						throw firstErr;
					}
				} else {
					throw firstErr;
				}
			}

			if (responseData) {
				const { character, marriagesUndone, totalKakeraRefunded } = responseData;
				let text = `🗑️ *Personagem Removido do Waifuletes com Sucesso!* 🗑️\n\n`;
				text += `✨ *Nome:* *${character.name}* (${character.series})\n`;
				text += `🆔 *ID:* \`${character.id}\`\n`;
				text += `⭐ *Raridade:* ${character.rarity}\n`;
				text += `💔 *Casamentos desfeitos:* ${marriagesUndone}\n`;
				text += `💜 *Total reembolsado aos donos:* ${totalKakeraRefunded} Zinthos\n`;
				if (reason) {
					text += `📝 *Motivo:* ${reason}`;
				}

				// Edita as mensagens de confirmação de denúncia ("⛔ *Denúncia Registrada!*...") adicionando o status de remoção
				try {
					const WaifuCommandsModule = require("../functions/WaifuCommands");
					const Database = require("../utils/Database");
					const allBots = Database.getInstance().botInstances || bot?.database?.botInstances || [];
					const charIdsToCheck = [character.id];
					if (characterId && !charIdsToCheck.includes(characterId)) {
						charIdsToCheck.push(characterId);
					}

					for (const cid of charIdsToCheck) {
						const reportMsgs = WaifuCommandsModule.getWaifuReportConfirmations(cid);
						if (Array.isArray(reportMsgs) && reportMsgs.length > 0) {
							for (const repMsg of reportMsgs) {
								if (!repMsg.chatId || !repMsg.messageId) continue;

								let targetBot = bot;
								if (repMsg.botId) {
									const foundBot = allBots.find(
										(b) =>
											b &&
											(b.id === repMsg.botId ||
												b.instanceName === repMsg.botId ||
												b.nomeExibir === repMsg.botId)
									);
									if (foundBot) {
										targetBot = foundBot;
									} else if (bot.otherBots && Array.isArray(bot.otherBots)) {
										const foundInOther = bot.otherBots.find(
											(b) => b && (b.id === repMsg.botId || b.instanceName === repMsg.botId)
										);
										if (foundInOther) targetBot = foundInOther;
									}
								}

								if (targetBot && typeof targetBot.editMessage === "function") {
									try {
										const actualId =
											typeof targetBot.getActualMsgId === "function"
												? targetBot.getActualMsgId(repMsg.messageId)
												: repMsg.messageId;
										const baseText =
											repMsg.text ||
											`⛔ *Denúncia Registrada!*\n\nO personagem *${character.name}* foi encaminhado para a equipe de moderação. Obrigado por ajudar a manter o catálogo seguro!`;
										const updatedText = `${baseText}\n\nConteúdo removido com sucesso! ✅`;
										await targetBot.editMessage(repMsg.chatId, actualId, updatedText);
									} catch (editErr) {
										this.logger.warn(
											`[sa-remudae] Erro ao editar mensagem de denúncia ${repMsg.messageId} em ${repMsg.chatId}: ${editErr.message}`
										);
									}
								}
							}
							WaifuCommandsModule.deleteWaifuReportConfirmations(cid);
						}
					}
				} catch (repErr) {
					this.logger.warn(
						`[sa-remudae] Erro ao processar edição de mensagens de report: ${repErr.message}`
					);
				}

				return new ReturnMessage({
					chatId,
					content: text,
					options: {
						quotedMessageId: message.origin?.id?._serialized,
						goReply: message.origin
					}
				});
			}

			return new ReturnMessage({
				chatId,
				content: "❌ Falha ao remover personagem."
			});
		} catch (err) {
			const apiErr = err.response?.data?.error;
			const errorMsg =
				apiErr?.message ||
				err.response?.data?.message ||
				(typeof err.response?.data?.error === "string" ? err.response?.data?.error : null) ||
				err.message;

			return new ReturnMessage({
				chatId,
				content: `❌ Erro ao remover personagem do Waifuletes: ${errorMsg}`
			});
		}
	}

	/**
	 * Gera ou dispara o resumo semanal da Ravena
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async handleResumoSemanal(bot, message, args, group) {
		const targetChat = message.group || message.author;
		if (!this.isSuperAdmin(message.author)) {
			return new ReturnMessage({
				chatId: targetChat,
				content: "⛔ Apenas super administradores podem usar este comando."
			});
		}
		const action = (args[0] || "").toLowerCase().trim();

		try {
			const WeeklyGameDigestService = require("../services/WeeklyGameDigestService");
			const digestService = WeeklyGameDigestService.getInstance();

			if (action === "enviar" || action === "send") {
				const sent = await digestService.sendDigest();
				return new ReturnMessage({
					chatId: targetChat,
					content: sent
						? "✅ *Resumo semanal disparado com sucesso para os grupos oficiais de anúncios/avisos!*"
						: "⚠️ *Falha ao disparar resumo semanal. Verifique se os grupos de anúncios/avisos estão configurados.*"
				});
			}

			// Gera preview sob demanda
			const digestText = await digestService.generateWeeklyDigest(null, false);
			if (!digestText) {
				return new ReturnMessage({
					chatId: targetChat,
					content: "⚠️ *Nenhum dado registrado na semana para gerar o resumo.*"
				});
			}

			return new ReturnMessage({
				chatId: targetChat,
				content: digestText
			});
		} catch (error) {
			this.logger.error("Erro no comando !sa-resumosemanal:", error);
			return new ReturnMessage({
				chatId: targetChat,
				content: `❌ *Erro ao gerar resumo semanal:* ${error.message}`
			});
		}
	}

	/**
	 * Dispara sob demanda o ciclo de limpeza de mídias de grupos inativos há > 30 dias.
	 * Preserva comandos e configurações de texto intactos.
	 * Uso: !sa-cleanOrphanMedia [--dry-run] [--days=30]
	 */
	async cleanOrphanMedia(bot, message, args = []) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Este comando é exclusivo para SuperAdministradores do sistema."
				});
			}

			const isDryRun = args.includes("--dry-run") || args.includes("--simular");
			const daysArg = args.find((a) => a.startsWith("--days="));
			const retentionDays = daysArg ? parseInt(daysArg.split("=")[1], 10) || 30 : 30;

			if (typeof bot.sendMessage === "function") {
				await bot.sendMessage(
					chatId,
					`⏳ *Iniciando varredura de mídias de grupos órfãos...*\nModo: ${isDryRun ? "Simulação (DRY-RUN)" : "Real (Exclusão definitiva)"}\nCarência: ${retentionDays} dias sem bots no grupo.\nIsso pode levar alguns instantes.`
				);
			}

			const GroupMediaRetentionService = require("../services/GroupMediaRetentionService");
			const retentionService = GroupMediaRetentionService.getInstance();

			// Garante que o bot executor ou lista completa esteja vinculada
			if (!retentionService.bots || retentionService.bots.length === 0) {
				const StreamSystem = require("../StreamSystem");
				const streamSystem = StreamSystem.getInstance();
				retentionService.bots = streamSystem.bots || [bot];
			}

			const summary = await retentionService.runCleanupCycle({
				dryRun: isDryRun,
				retentionDays
			});

			let report = `🧹 *Relatório de Limpeza de Mídias de Grupos Órfãos*\n\n`;
			report += `• *Modo:* ${summary.dryRun ? "Simulação (Dry-Run)" : "Execução Real"}\n`;
			report += `• *Carência considerada:* ${summary.retentionDays} dias\n`;
			report += `• *Grupos com bots ativos:* ${summary.totalActiveGroups}\n`;
			report += `• *Grupos órfãos avaliados:* ${summary.orphanGroupsFound}\n`;
			report += `• *Elegíveis para limpeza:* ${summary.eligibleForCleanup}\n`;
			report += `• *Comandos de mídia removidos:* ${summary.totalMediaCommandsDeleted}\n`;
			report += `• *Objetos S3 (zap-media) excluídos:* ${summary.totalS3ObjectsDeleted}\n`;

			if (summary.errors && summary.errors.length > 0) {
				report += `\n⚠️ *Erros encontrados:* ${summary.errors.length}\n`;
			}

			if (summary.dryRun && summary.eligibleForCleanup > 0) {
				report += `\n💡 Para executar de verdade, rode:\n*!sa-cleanOrphanMedia --days=${retentionDays}*`;
			}

			return new ReturnMessage({
				chatId,
				content: report
			});
		} catch (error) {
			this.logger.error("Erro no comando !sa-cleanOrphanMedia:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ *Erro ao executar limpeza de mídias:* ${error.message || JSON.stringify(error)}`
			});
		}
	}

	/**
	 * Comando SuperAdmin: analisaReport
	 * Inicia ou finaliza coleta e análise de mensagens de report com OCR, Whisper e IA local
	 * Uso: !sa-analisaReport [numero_do_usuario] | !sa-analisaReport cancelar
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage|Array<ReturnMessage>>}
	 */
	async analisaReport(bot, message, args = [], group = null) {
		const chatId = message.group ?? message.author;

		try {
			if (!this.isSuperAdmin(message.author)) {
				return new ReturnMessage({
					chatId,
					content: "❌ Este comando é exclusivo para SuperAdministradores do sistema."
				});
			}

			// Deve ser executado apenas em PV (conversa privada com o bot)
			if (message.group) {
				return new ReturnMessage({
					chatId,
					content:
						"⚠️ O comando *!sa-analisaReport* deve ser executado no privado (PV) com o bot para permitir o encaminhamento das mensagens sem poluir o grupo."
				});
			}

			const ReportAnalyzerService = require("../services/ReportAnalyzerService");
			const reportService = ReportAnalyzerService.getInstance();

			const subCommand = args[0] ? String(args[0]).toLowerCase().trim() : "";

			// Opção de cancelamento
			if (subCommand === "cancelar" || subCommand === "cancel") {
				const existed = reportService.cancelSession(bot.id, message);
				if (existed) {
					return new ReturnMessage({
						chatId,
						content:
							"❌ *Sessão de análise de report cancelada.* As mensagens recebidas foram descartadas."
					});
				}
				return new ReturnMessage({
					chatId,
					content: "ℹ️ Nenhuma sessão de análise de report ativa para cancelar."
				});
			}

			// Verifica se já existe sessão ativa
			if (reportService.hasActiveSession(bot.id, message)) {
				const session = reportService.getSession(bot.id, message);

				if (!session || !session.messages || session.messages.length === 0) {
					return new ReturnMessage({
						chatId,
						content:
							"⚠️ *Aguardando mensagens do report!*\n\nNenhuma mensagem foi encaminhada ainda. Encaminhe mensagens de texto, prints/imagens, áudios ou vídeos.\n\n• Envie *!sa-analisaReport* novamente quando terminar de encaminhar tudo.\n• Ou envie *!sa-analisaReport cancelar* para abortar."
					});
				}

				// Envia aviso preliminar de que o processamento começou
				await bot.sendReturnMessages(
					new ReturnMessage({
						chatId,
						content: `⏳ *Processando ${session.messages.length} mensagem(ns) do report...*\nExecutando OCR, Whisper e análise de vídeo. Isso pode levar alguns segundos.`
					})
				);

				const optionalTarget = reportService.parseTargetUser(args);
				const { promptMessage, aiMessage } = await reportService.finalizeSession(
					bot,
					bot.id,
					message,
					optionalTarget
				);

				return [
					new ReturnMessage({
						chatId,
						content: promptMessage
					}),
					new ReturnMessage({
						chatId,
						content: aiMessage
					})
				];
			}

			// Inicia nova sessão (número do reportante é opcional e vem no primeiro comando)
			const session = reportService.startSession(bot.id, message, args);

			let welcome = "📋 *Modo de Análise de Report Iniciado!*\n\n";
			if (session.targetUser) {
				welcome += `• *Usuário reportante:* ${session.targetUser}\n`;
			} else {
				welcome +=
					"• *Usuário reportante:* não informado (use *!sa-analisaReport 5555999999999* para incluí-lo no prompt)\n";
			}
			welcome +=
				"• Encaminhe para este chat privado todas as mensagens do problema (textos, imagens/prints, áudios e vídeos).\n";
			welcome += "• O bot reagirá com 📥 em cada mensagem recebida.\n";
			welcome +=
				"• Quando terminar de encaminhar tudo, envie *!sa-analisaReport* novamente para gerar o relatório consolidado.\n";
			welcome += "• Para cancelar a qualquer momento, envie *!sa-analisaReport cancelar*.";

			return new ReturnMessage({
				chatId,
				content: welcome
			});
		} catch (error) {
			this.logger.error("Erro no comando !sa-analisaReport:", error);
			return new ReturnMessage({
				chatId,
				content: `❌ *Erro ao processar comando de análise de report:* ${error.message}`
			});
		}
	}

	/**
	 * Lista comandos de SuperAdmin permitidos para o responsável do bot comunitário (ComuAdmin)
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array<string>} args
	 * @returns {Promise<ReturnMessage>}
	 */
	async comuHelp(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!this.isSuperAdmin(message.author) && !this.isComuAdmin(bot, message.author)) {
				return new ReturnMessage({
					chatId,
					content:
						"⛔ Apenas super administradores ou responsáveis pelo bot podem usar este comando."
				});
			}

			let helpText = `👑 *COMANDOS SUPERADMIN PARA RESPONSÁVEIS (ComuAdmin)* 👑\n\n`;
			helpText += `Estes são os comandos administrativos (\`!sa-\`) disponíveis para o número responsável deste bot:\n\n`;

			helpText += `📋 *GERAL & AJUDA*\n`;
			helpText += `• *!sa-comu*\n`;
			helpText += `  └ Exibe esta lista de comandos permitidos e instruções de uso.\n\n`;

			helpText += `🚪 *GESTÃO DE GRUPOS & CONVITES*\n`;
			helpText += `• *!sa-joinGrupo <link>*\n`;
			helpText += `  └ Entra em um grupo pelo link de convite do WhatsApp.\n`;
			helpText += `  _Ex: !sa-joinGrupo https://chat.whatsapp.com/AbCdEf12345_\n\n`;

			helpText += `• *!sa-joinGrupoSilencioso <link>*\n`;
			helpText += `  └ Entra no grupo sem disparar mensagem de boas-vindas.\n`;
			helpText += `  _Ex: !sa-joinGrupoSilencioso https://chat.whatsapp.com/AbCdEf12345_\n\n`;

			helpText += `• *!sa-leaveGrupo [idGrupo]*\n`;
			helpText += `  └ Faz o bot sair de um grupo (especifique o JID ou execute direto no grupo).\n`;
			helpText += `  _Ex: !sa-leaveGrupo 1234567890@g.us_\n\n`;

			helpText += `• *!sa-inviteInfo <link ou código>*\n`;
			helpText += `  └ Mostra diagnóstico detalhado e status de um convite.\n`;
			helpText += `  _Ex: !sa-inviteInfo AbCdEf12345_\n\n`;

			helpText += `• *!sa-filaInvites*\n`;
			helpText += `  └ Mostra os últimos grupos aceitos e a fila de convites pendentes com previsão (ETA).\n\n`;

			helpText += `• *!sa-getGroupInfo <nomeCadastro>*\n`;
			helpText += `  └ Consulta configurações e dados salvos de um grupo pelo nome cadastrado.\n`;
			helpText += `  _Ex: !sa-getGroupInfo MeuGrupo_\n\n`;

			helpText += `• *!sa-getMembros [idGrupo]*\n`;
			helpText += `  └ Lista administradores e participantes comuns do grupo.\n`;
			helpText += `  _Ex: !sa-getMembros_\n\n`;

			helpText += `⚙️ *CONFIGURAÇÃO & OPERAÇÃO*\n`;
			helpText += `• *!sa-stats*\n`;
			helpText += `  └ Exibe status, uptime e estatísticas de grupos do bot.\n\n`;

			helpText += `• *!sa-status <texto>*\n`;
			helpText += `  └ Altera o recado/status do perfil do WhatsApp do bot.\n`;
			helpText += `  _Ex: !sa-status Online 24h_\n\n`;

			helpText += `• *!sa-privacidade*\n`;
			helpText += `  └ Redefine as configurações padrão de privacidade da conta do WhatsApp.\n\n`;

			helpText += `• *!sa-sendMsg <chatId> <mensagem>*\n`;
			helpText += `  └ Envia mensagem administrativa para o chat ou grupo informado.\n`;
			helpText += `  _Ex: !sa-sendMsg 1234567890@g.us Olá grupo_\n\n`;

			helpText += `• *!sa-reagir [emoji] [citando mensagem]*\n`;
			helpText += `  └ Reage à mensagem citada com um emoji (padrão: ✅).`;

			return new ReturnMessage({
				chatId,
				content: helpText
			});
		} catch (error) {
			this.logger.error("Erro no comando comuHelp:", error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao gerar lista de comandos ComuAdmin."
			});
		}
	}

	/**
	 * Define ou edita manualmente os dados de uma placa no cache local
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Objeto da mensagem recebida
	 * @param {Array<string>} args - Argumentos do comando
	 */
	async setPlaca(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_super_admin" });
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content:
						"ℹ️ *Uso do comando !sa-setplaca:*\n\n" +
						"1. Passando o texto direto:\n" +
						"`!sa-setplaca <placa> <mensagem>`\n\n" +
						"2. Citando/respondendo uma mensagem com o texto:\n" +
						"`!sa-setplaca <placa>` (respondendo à mensagem desejada)\n\n" +
						"Opcional: `--react=🏎️` para alterar o emoji da reação (padrão: 🚘)."
				});
			}

			const placaInput = args[0];
			const { valid, placa } = validarPlaca(placaInput);
			if (!valid) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_plate" });
				return new ReturnMessage({
					chatId,
					content: `❌ Placa inválida: "${placaInput}". O formato deve ser ABC1234 ou ABC1D23.`
				});
			}

			let reactEmoji = "🚘";
			const textParts = [];

			for (let i = 1; i < args.length; i++) {
				const arg = args[i];
				if (arg.startsWith("--react=")) {
					reactEmoji = arg.replace("--react=", "").trim() || "🚘";
				} else {
					textParts.push(arg);
				}
			}

			let textoFinal = textParts.join(" ").trim();

			// Se não forneceu texto nos argumentos, tenta obter de mensagem citada
			if (!textoFinal) {
				const hasQuoted =
					message.hasQuotedMsg || typeof message.origin?.getQuotedMessage === "function";
				if (hasQuoted && message.origin?.getQuotedMessage) {
					const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
					textoFinal = (quotedMsg?.body || quotedMsg?.content || quotedMsg?.text || "").trim();
				}
			}

			if (!textoFinal) {
				return new ReturnMessage({
					chatId,
					content:
						`❌ Nenhuma mensagem informada para a placa *${placa.toUpperCase()}*.\n\n` +
						"Envie o texto junto ao comando ou execute o comando citando a mensagem que contém os dados da placa."
				});
			}

			const now = Date.now();
			const cacheEntry = {
				timestamp: now,
				data: {
					msg: textoFinal,
					react: reactEmoji
				},
				fipe_updated: true,
				fipe_updated_ts: now
			};

			const jsonStr = JSON.stringify(cacheEntry);

			await this.database.dbRun(
				"placas",
				"INSERT OR REPLACE INTO placas (placa, json_data) VALUES (?, ?)",
				[`${placa}_false`, jsonStr]
			);
			await this.database.dbRun(
				"placas",
				"INSERT OR REPLACE INTO placas (placa, json_data) VALUES (?, ?)",
				[`${placa}_true`, jsonStr]
			);

			telemetry.setAttrs({
				"ravena.superadmin.placa.action": "set",
				"app.outcome": "ok"
			});

			return new ReturnMessage({
				chatId,
				content:
					`✅ Placa *${placa.toUpperCase()}* salva com sucesso no cache local!\n\n` +
					`⚡ Reação: ${reactEmoji}\n` +
					`📋 *Prévia da resposta:*\n\n${textoFinal}`,
				options: {
					quotedMessageId: message.origin?.id?._serialized,
					goReply: message.origin
				}
			});
		} catch (error) {
			this.logger.error("Erro no comando setPlaca:", error);
			telemetry.recordError(error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao salvar os dados da placa no cache."
			});
		}
	}

	/**
	 * Consulta os dados de uma placa gravados no cache local
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Objeto da mensagem recebida
	 * @param {Array<string>} args - Argumentos do comando
	 */
	async getPlaca(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_super_admin" });
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "ℹ️ Uso: `!sa-getplaca <placa>`"
				});
			}

			const placaInput = args[0];
			const { valid, placa } = validarPlaca(placaInput);
			if (!valid) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_plate" });
				return new ReturnMessage({
					chatId,
					content: `❌ Placa inválida: "${placaInput}". O formato deve ser ABC1234 ou ABC1D23.`
				});
			}

			const row = await this.database.dbGet(
				"placas",
				"SELECT json_data FROM placas WHERE placa = ? OR placa = ?",
				[`${placa}_false`, `${placa}_true`]
			);

			if (!row || !row.json_data) {
				telemetry.setAttrs({
					"ravena.superadmin.placa.action": "get",
					"app.outcome": "ok"
				});
				return new ReturnMessage({
					chatId,
					content: `ℹ️ Placa *${placa.toUpperCase()}* não encontrada no cache local.`
				});
			}

			const parsed = JSON.parse(row.json_data);
			const dataGravada = parsed.timestamp
				? new Date(parsed.timestamp).toLocaleString("pt-BR")
				: "Desconhecida";

			telemetry.setAttrs({
				"ravena.superadmin.placa.action": "get",
				"app.outcome": "ok"
			});

			return new ReturnMessage({
				chatId,
				content:
					`🚗 *Dados em Cache: ${placa.toUpperCase()}*\n\n` +
					`📅 *Data do cache:* ${dataGravada}\n` +
					`⚡ *Reação:* ${parsed.data?.react || "🚘"}\n` +
					`🔄 *FIPE atualizada:* ${parsed.fipe_updated ? "Sim" : "Não"}\n\n` +
					`💬 *Mensagem configurada:*\n${parsed.data?.msg || "(vazio)"}`
			});
		} catch (error) {
			this.logger.error("Erro no comando getPlaca:", error);
			telemetry.recordError(error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao consultar a placa no cache."
			});
		}
	}

	/**
	 * Remove os dados de uma placa do cache local
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Objeto da mensagem recebida
	 * @param {Array<string>} args - Argumentos do comando
	 */
	async delPlaca(bot, message, args) {
		const chatId = message.group ?? message.author;
		try {
			if (!message.isSystem && !this.isSuperAdmin(message.author)) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_super_admin" });
				return new ReturnMessage({
					chatId,
					content: "⛔ Apenas super administradores podem usar este comando."
				});
			}

			if (args.length === 0) {
				return new ReturnMessage({
					chatId,
					content: "ℹ️ Uso: `!sa-delplaca <placa>`"
				});
			}

			const placaInput = args[0];
			const { valid, placa } = validarPlaca(placaInput);
			if (!valid) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_plate" });
				return new ReturnMessage({
					chatId,
					content: `❌ Placa inválida: "${placaInput}". O formato deve ser ABC1234 ou ABC1D23.`
				});
			}

			await this.database.dbRun("placas", "DELETE FROM placas WHERE placa IN (?, ?)", [
				`${placa}_false`,
				`${placa}_true`
			]);

			telemetry.setAttrs({
				"ravena.superadmin.placa.action": "del",
				"app.outcome": "ok"
			});

			return new ReturnMessage({
				chatId,
				content: `🗑️ Placa *${placa.toUpperCase()}* removida do cache local com sucesso. A próxima consulta via \`!placa\` buscará na API novamente.`
			});
		} catch (error) {
			this.logger.error("Erro no comando delPlaca:", error);
			telemetry.recordError(error);
			return new ReturnMessage({
				chatId,
				content: "❌ Erro ao remover a placa do cache."
			});
		}
	}
}

module.exports = SuperAdmin;
