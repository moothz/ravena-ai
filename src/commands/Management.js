const fs = require("fs").promises;
const path = require("path");
const axios = require("axios");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const AdminUtils = require("../utils/AdminUtils");
const NSFWPredict = require("../utils/NSFWPredict");
const ReturnMessage = require("../models/ReturnMessage");
const Command = require("../models/Command");
const WebManagement = require("../utils/WebManagement");
const StreamSystem = require("../StreamSystem");
const GrupoAgendamentos = require("./modules/GrupoAgendamentos");
const { validateRegexFilter } = require("../utils/RegexFilterValidator");
const GroupMonitoringService = require("../services/GroupMonitoringService");
const PvSafetyService = require("../services/PvSafetyService");
const storageService = require("../services/StorageService");
const AdminAuditService = require("../services/AdminAuditService");
const telemetry = require("../telemetry");
const { normalizeCmdFolderName } = require("../utils/cmdFolders");
const {
	MIN_INTERACT_COOLDOWN,
	MAX_INTERACT_COOLDOWN,
	clampInteractCooldown
} = require("../utils/interactCooldown");

// Plataformas com vídeos gravados além de lives (aceitam o modo "video" em !g-<plataforma>-midia)
const VIDEO_PLATFORMS = new Set(["youtube", "tiktok"]);
const STREAM_PLATFORM_LABELS = {
	twitch: "Twitch",
	kick: "Kick",
	youtube: "YouTube",
	tiktok: "TikTok"
};

class Management {
	constructor() {
		this.logger = new Logger("management");
		this.database = Database.getInstance();
		this.nsfwPredict = NSFWPredict.getInstance();
		this.dataPath = this.database.databasePath;
		this.adminUtils = AdminUtils.getInstance();
		this.pvSafetyService = PvSafetyService.getInstance();

		// Mapeamento de comando para método
		this.commandMap = {
			setNome: {
				method: "setGroupName",
				description: "ID/Nome do grupo (nome stickers, gerenciamento)"
			},
			setPrefixo: {
				method: "setCustomPrefix",
				description: "Altera o prefixo de comandos do *grupo* (padrão !)"
			},

			setCustomSemPrefixo: {
				method: "setCustomSemPrefixo",
				description: "Faz com que comandos personalizados não precisem de prefixo"
			},

			setBoasvindas: {
				method: "setWelcomeMessage",
				description:
					"Mensagem quando alguém entra no grupo. Você pode usar as variáveis {pessoa} e {tituloGrupo}, além de todas as variáveis disponíveis em !g-variaveis, assim como no !g-addCmd"
			},
			delBoasvindas: {
				method: "deleteWelcomeMessage",
				description:
					"Remove um tipo de mídia específico da mensagem de boas-vindas (text, image, audio, video, sticker)"
			},
			setDespedida: {
				method: "setFarewellMessage",
				description: "Mensagem quando alguém sai do grupo"
			},
			acumularSaudacoes: {
				method: "toggleGreetingAccumulation",
				description: "Ativa/desativa o acúmulo de boas-vindas e despedidas por intervalo"
			},
			delDespedida: {
				method: "deleteFarewellMessage",
				description:
					"Remove um tipo de mídia específico da mensagem de despedida (text, image, audio, video, sticker)"
			},
			autoStt: {
				method: "toggleAutoStt",
				description: "Ativa/desativa conversão automática de voz para texto"
			},
			info: {
				method: "showGroupInfo",
				description: "Mostra informações detalhadas do grupo (debug)"
			},
			manage: {
				method: "manageCommand",
				description: "Ativa o gerenciamento do grupo pelo PV do bot"
			},
			setAutoTranslate: {
				method: "setAutoTranslate",
				description:
					"Define o idioma para tradução automática de todas as respostas do bot (Ex: Spanish (ES))"
			},

			// Controles de comandos personalizados
			addCmd: {
				method: "addCustomCommand",
				description: "Cria um comando personalizado"
			},
			addCmdReply: {
				method: "addCustomCommandReply",
				description: "Adiciona outra resposta a um comando existente"
			},
			delCmd: {
				method: "deleteCustomCommand",
				description: "Exclui um comando personalizado"
			},
			addPasta: {
				method: "addCmdFolder",
				description:
					"Cria uma pasta para organizar os comandos personalizados (Ex.: !g-addPasta jogos)"
			},
			delPasta: {
				method: "deleteCmdFolder",
				description:
					"Apaga uma pasta de comandos personalizados (os comandos dela voltam para a lista geral)"
			},
			"cmd-setPasta": {
				method: "setCmdFolder",
				description:
					"Move um comando personalizado para uma pasta (Ex.: !g-cmd-setPasta bomdia jogos; use - para tirar da pasta)"
			},

			"cmd-enable": {
				method: "enableCustomCommand",
				description: "Habilita comando (comandos personalizados)"
			},
			"cmd-disable": {
				method: "disableCustomCommand",
				description: "Desabilita comando (comandos personalizados)"
			},
			"cmd-setPV": {
				method: "setCustomCommandInPv",
				description: "A resposta do comando será enviada no PV (comandos personalizados)"
			},
			"cmd-enviarTudo": {
				method: "toggleSendAllResponses",
				description: "Envia todas as respostas do comando (se houver mais de uma)"
			},
			"cmd-argPick": {
				method: "toggleArgPick",
				description:
					"Permite escolher a resposta com argumento (ex.: !comando 3 envia a 3ª resposta)"
			},
			"cmd-responder": {
				method: "toggleReply",
				description: "Ativa/Desativa se o comando deve responder citando a mensagem"
			},
			"cmd-react": {
				method: "setReaction",
				description: "Reaçao quando usar o comando"
			},
			"cmd-startReact": {
				method: "setStartReaction",
				description: "Reaçao pré-comando (útil para APIs, como loading)"
			},
			"cmd-setAdm": {
				method: "setCmdAdmin",
				description: "Define que apenas admins podem usar um comando"
			},
			"cmd-setInteragir": {
				method: "setCmdInteragir",
				description: "Define que comando seja usado nas interações aleatórias"
			},
			"cmd-cd": {
				method: "setCmdCooldown",
				description:
					"Define o cooldown (em segundos) de um comando personalizado. Uso: !g-cmd-cd <comando> <segundos>"
			},
			"cmd-setHoras": {
				method: "setCmdAllowedHours",
				description: "Define horários permitidos para um comando"
			},
			"cmd-setDias": {
				method: "setCmdAllowedDays",
				description: "Define dias permitidos para um comando"
			},
			"filtro-palavra": {
				method: "filterWord",
				description: "Detecta e Apaga mensagens com a palavra/frase especificada"
			},
			"filtro-regex": {
				method: "filterRegex",
				description:
					"Detecta e Apaga mensagens que correspondam à expressão regular (regex) especificada"
			},
			monitorar: {
				method: "monitorarWord",
				description: "Configura ou lista palavras/frases monitoradas no grupo"
			},
			"monitorar-regex": {
				method: "monitorarRegex",
				description: "Configura expressões regulares (regex) monitoradas no grupo"
			},
			"monitorar-del": {
				method: "monitorarDelete",
				description: "Remove uma regra de monitoramento por ID"
			},
			"monitorar-ver": {
				method: "monitorarVer",
				description: "Lista ocorrências de monitoramento capturadas ou marca como lidas"
			},
			"filtro-links": {
				method: "filterLinks",
				description: "Detecta e Apaga mensagens com links"
			},
			"filtro-permitirAdm": {
				method: "filterAllowAdmins",
				description: "Habilita/desabilita a filtragem de mensagens de administradores do grupo"
			},
			"filtro-permitirLink": {
				method: "filterAllowLink",
				description: "Adiciona/remove ou lista domínios e padrões de links permitidos no grupo"
			},
			"filtro-linksConfiaveis": {
				method: "filterTrustedLinks",
				description:
					"Adiciona ou remove os principais sites confiáveis da lista de links permitidos"
			},
			"filtro-pessoa": {
				method: "filterPerson",
				description: "Detecta e Apaga mensagens desta pessoa (Marcar com @)"
			},
			"filtro-nsfw": {
				method: "filterNSFW",
				description: "Ativa/desativa ou define a intensidade (0-100) do filtro NSFW"
			},
			// 'apelido': {
			//   method: 'setUserNickname',
			//   description: 'Define apelido de *outro membro* no grupo'
			// },
			ignorar: {
				method: "ignoreUser",
				description: "O bot irá ignorar as mensagens desta pessoa"
			},
			mute: {
				method: "muteCommand",
				description: "Desativa/ativa comando com a palavra especificada"
			},
			muteCategoria: {
				method: "toggleMuteCategory",
				description: "Desativa/ativa todos os comandos da categoria especificada"
			},
			customAdmin: {
				method: "customAdmin",
				description: "Adiciona pessoas como administradoras fixas do bot no grupo"
			},
			pausar: {
				method: "pauseGroup",
				description: "Pausa/retoma a atividade do bot no grupo"
			},
			audit: {
				method: "showAdminAudit",
				description: "Mostra os comandos de admin recentes do grupo (auditoria dos últimos 60 dias)"
			},
			interagir: {
				method: "toggleInteraction",
				description: "Ativa/desativa interações automáticas do bot"
			},
			"interagir-cmd": {
				method: "toggleCmdInteraction",
				description: "Ativa/desativa interações automáticas do bot usando comandos do grupo"
			},
			"interagir-poll": {
				method: "togglePollInteraction",
				description: "Ativa/desativa votos automáticos do bot em enquetes"
			},
			"interagir-cd": {
				method: "setInteractionCooldown",
				description: "Define o tempo de espera entre interações automáticas"
			},
			"interagir-chance": {
				method: "setInteractionChance",
				description: "Define a chance de ocorrer interações automáticas"
			},
			"interagir-proporcao": {
				method: "setInteractionProportion",
				description: "Define a proporção entre comandos e IA para interações automáticas"
			},
			pin: {
				method: "pinMessage",
				description: "Fixa a mensagem marcada (em resposta)"
			},
			promover: {
				method: "promoteMembers",
				description: "Transforma membros mencionados em administradores do grupo (máx 10)"
			},
			rebaixar: {
				method: "demoteMembers",
				description: "Remove privilégios de administrador dos membros mencionados (máx 10)"
			},
			banir: {
				method: "banGroupMembers",
				description:
					"Remove pessoas mencionadas do grupo e comunidade, impedindo reentrada (máx 5)",
				hidden: true
			},
			ban: {
				method: "banGroupMembers",
				description: "Alias de banir",
				hidden: true
			},
			block: {
				method: "banGroupMembers",
				description: "Alias de banir",
				hidden: true
			},
			bloquear: {
				method: "banGroupMembers",
				description: "Alias de banir",
				hidden: true
			},
			desbanir: {
				method: "unbanGroupMembers",
				description: "Remove o ban da pessoa, permitindo que entre no grupo novamente",
				hidden: true
			},
			desblock: {
				method: "unbanGroupMembers",
				description: "Alias de desbanir",
				hidden: true
			},
			unban: {
				method: "unbanGroupMembers",
				description: "Alias de desbanir",
				hidden: true
			},
			unblock: {
				method: "unbanGroupMembers",
				description: "Alias de desbanir",
				hidden: true
			},
			fechar: {
				method: "closeGroup",
				description: "Fecha o grupo (apenas admins enviam msgs) ou agenda horário"
			},
			"fechar-lista": {
				method: "listGroupSchedulesClose",
				description: "Lista horários agendados para fechar o grupo"
			},
			"fechar-del": {
				method: "deleteGroupScheduleClose",
				description: "Remove um agendamento de fechamento do grupo"
			},
			abrir: {
				method: "openGroup",
				description: "Abre o grupo (todos podem enviar msgs) ou agenda horário"
			},
			"abrir-lista": {
				method: "listGroupSchedulesOpen",
				description: "Lista horários agendados para abrir o grupo"
			},
			"abrir-del": {
				method: "deleteGroupScheduleOpen",
				description: "Remove um agendamento de abertura do grupo"
			},
			"notificar-grupoFechado": {
				method: "toggleNotificaGrupoFechado",
				description: "Ativa/desativa a notificação quando o grupo é fechado"
			},
			"notificar-grupoAberto": {
				method: "toggleNotificaGrupoAberto",
				description: "Ativa/desativa a notificação quando o grupo é aberto"
			},
			banirSpammers: {
				method: "toggleBanirSpammers",
				description:
					"Ativa/desativa o monitoramento e banimento de spammers (DDI 62/63/380 ou padrão MI###) neste grupo"
			},
			permitirSpammer: {
				method: "togglePermitirSpammer",
				description: "Adiciona/remove número da lista de spammers permitidos no grupo",
				hidden: true
			},
			permitirSpamer: {
				method: "togglePermitirSpammer",
				description: "Adiciona/remove número da lista de spammers permitidos no grupo",
				hidden: true
			},
			setPersonalidade: {
				method: "setPersonalidadeIA",
				description: "Define uma personalidade para os comandos de IA (max. 1500 caracteres)"
			},
			personalidadeDinamica: {
				method: "togglePersonalidadeDinamica",
				description:
					"Ativa/desativa a personalidade dinâmica da IA (adaptação contínua conforme o grupo)"
			},
			setApelido: {
				method: "setUserNicknameAdmin",
				description: "Define apelido de *outro membro* no grupo (@marcar_pessoa)"
			},
			"twitch-canal": {
				method: "toggleTwitchChannel",
				description: "Adiciona/remove canal da Twitch para monitoramento"
			},
			"twitch-mudarTitulo": {
				method: "toggleTwitchTitleChange",
				description: "Ativa/desativa mudança de título do grupo para eventos da Twitch"
			},
			"twitch-mudarFoto": {
				method: "toggleTwitchPhotoChange",
				description: "Ativa/desativa mudança de foto do grupo para eventos da Twitch"
			},
			"twitch-titulo": {
				method: "setTwitchTitle",
				description: "Define título do grupo para eventos de canal da Twitch"
			},
			"twitch-fotoGrupo": {
				method: "setTwitchGroupPhoto",
				description: "Define foto do grupo para eventos de canal da Twitch"
			},
			"twitch-midia": {
				method: "setTwitchMedia",
				description: "Define mídia para notificação de canal da Twitch"
			},
			"twitch-midia-del": {
				method: "deleteTwitchMedia",
				description: "Remove mídia específica da notificação de canal da Twitch"
			},
			"twitch-usarIA": {
				method: "toggleTwitchAI",
				description: "Ativa/desativa uso de IA para gerar mensagens de notificação"
			},
			"twitch-usarThumbnail": {
				method: "toggleTwitchThumbnail",
				description: "Ativa/desativa o envio da thumbnail da stream junto com o texto"
			},
			"twitch-marcar": {
				method: "toggleTwitchMentions",
				description: "Ativa/desativa menção a todos os membros nas notificações de canal da Twitch"
			},
			"twitch-encaminharCanal": {
				method: "setTwitchForwardChannel",
				description:
					"Ativa/desativa encaminhamento de notificações da Twitch para canal do WhatsApp"
			},
			"twitch-fecharGrupo": {
				method: "toggleTwitchCloseGroup",
				description: "Fecha o grupo durante lives da Twitch [tempo opcional] [canal opcional]"
			},
			"kick-canal": {
				method: "toggleKickChannel",
				description: "Adiciona/remove canal do Kick para monitoramento"
			},
			"kick-mudarTitulo": {
				method: "toggleKickTitleChange",
				description: "Ativa/desativa mudança de título do grupo para eventos do Kick"
			},
			"kick-mudarFoto": {
				method: "toggleKickPhotoChange",
				description: "Ativa/desativa mudança de foto do grupo para eventos do Kick"
			},
			"kick-titulo": {
				method: "setKickTitle",
				description: "Define título do grupo para eventos de canal do Kick"
			},
			"kick-fotoGrupo": {
				method: "setKickGroupPhoto",
				description: "Define foto do grupo para eventos de canal do Kick"
			},
			"kick-midia": {
				method: "setKickMedia",
				description: "Define mídia para notificação de canal do Kick"
			},
			"kick-midia-del": {
				method: "deleteKickMedia",
				description: "Remove mídia específica da notificação de canal do Kick"
			},
			"kick-usarIA": {
				method: "toggleKickAI",
				description: "Ativa/desativa uso de IA para gerar mensagens de notificação"
			},
			"kick-usarThumbnail": {
				method: "toggleKickThumbnail",
				description: "Ativa/desativa o envio da thumbnail da stream junto com o texto"
			},
			"kick-marcar": {
				method: "toggleKickMentions",
				description: "Ativa/desativa menção a todos os membros nas notificações de canal do Kick"
			},
			"kick-encaminharCanal": {
				method: "setKickForwardChannel",
				description: "Ativa/desativa encaminhamento de notificações do Kick para canal do WhatsApp"
			},
			"kick-fecharGrupo": {
				method: "toggleKickCloseGroup",
				description: "Fecha o grupo durante lives do Kick [tempo opcional] [canal opcional]"
			},
			"youtube-canal": {
				method: "toggleYoutubeChannel",
				description: "Adiciona/remove canal do YouTube para monitoramento"
			},
			"youtube-mudarTitulo": {
				method: "toggleYoutubeTitleChange",
				description: "Ativa/desativa mudança de título do grupo para eventos do YouTube"
			},
			"youtube-mudarFoto": {
				method: "toggleYoutubePhotoChange",
				description: "Ativa/desativa mudança de foto do grupo para eventos do YouTube"
			},
			"youtube-titulo": {
				method: "setYoutubeTitle",
				description: "Define título do grupo para eventos de canal do YouTube"
			},
			"youtube-fotoGrupo": {
				method: "setYoutubeGroupPhoto",
				description: "Define foto do grupo para eventos de canal do YouTube"
			},
			"youtube-midia": {
				method: "setYoutubeMedia",
				description: "Define mídia para notificação de canal do YouTube"
			},
			"youtube-midia-del": {
				method: "deleteYoutubeMedia",
				description: "Remove mídia específica da notificação de canal do YouTube"
			},
			"youtube-usarIA": {
				method: "toggleYoutubeAI",
				description: "Ativa/desativa uso de IA para gerar mensagens de notificação"
			},
			"youtube-usarThumbnail": {
				method: "toggleYoutubeThumbnail",
				description: "Ativa/desativa o envio da thumbnail da stream junto com o texto"
			},
			"youtube-marcar": {
				method: "toggleYoutubeMentions",
				description: "Ativa/desativa menção a todos os membros nas notificações de canal do YouTube"
			},
			"youtube-encaminharCanal": {
				method: "setYoutubeForwardChannel",
				description:
					"Ativa/desativa encaminhamento de notificações do YouTube para canal do WhatsApp"
			},
			"youtube-fecharGrupo": {
				method: "toggleYoutubeCloseGroup",
				description: "Fecha o grupo durante lives do YouTube [tempo opcional] [canal opcional]"
			},
			"yt-fecharGrupo": {
				method: "toggleYoutubeCloseGroup",
				description: "Alias de youtube-fecharGrupo"
			},
			"tiktok-canal": {
				method: "toggleTiktokChannel",
				description: "Adiciona/remove perfil do TikTok para monitoramento de lives e vídeos"
			},
			"tiktok-mudarTitulo": {
				method: "toggleTiktokTitleChange",
				description: "Ativa/desativa mudança de título do grupo para lives do TikTok"
			},
			"tiktok-mudarFoto": {
				method: "toggleTiktokPhotoChange",
				description: "Ativa/desativa mudança de foto do grupo para lives do TikTok"
			},
			"tiktok-titulo": {
				method: "setTiktokTitle",
				description: "Define título do grupo para lives de perfil do TikTok"
			},
			"tiktok-fotoGrupo": {
				method: "setTiktokGroupPhoto",
				description: "Define foto do grupo para lives de perfil do TikTok"
			},
			"tiktok-midia": {
				method: "setTiktokMedia",
				description: "Define mídia para notificação de vídeo novo ou live do TikTok"
			},
			"tiktok-midia-del": {
				method: "deleteTiktokMedia",
				description: "Remove mídia específica da notificação de perfil do TikTok"
			},
			"tiktok-usarIA": {
				method: "toggleTiktokAI",
				description: "Ativa/desativa uso de IA para gerar mensagens de notificação"
			},
			"tiktok-usarThumbnail": {
				method: "toggleTiktokThumbnail",
				description: "Ativa/desativa o envio da capa da live/vídeo junto com o texto"
			},
			"tiktok-marcar": {
				method: "toggleTiktokMentions",
				description: "Ativa/desativa menção a todos os membros nas notificações do TikTok"
			},
			"tiktok-encaminharCanal": {
				method: "setTiktokForwardChannel",
				description:
					"Ativa/desativa encaminhamento de notificações do TikTok para canal do WhatsApp"
			},
			"tiktok-fecharGrupo": {
				method: "toggleTiktokCloseGroup",
				description: "Fecha o grupo durante lives do TikTok [tempo opcional] [canal opcional]"
			},
			variaveis: {
				method: "listVariables",
				description: "Lista todas as variáveis disponíveis para comandos personalizados"
			},
			painel: {
				method: "generatePainelCommand",
				description: "Gera um link para gerenciar o bot via web"
			},
			setWebhook: {
				method: "setWebhook",
				description: "Cria ou atualiza um webhook para este grupo"
			},
			delWebhook: {
				method: "delWebhook",
				description: "Apaga um webhook deste grupo"
			},
			advertir: {
				method: "advertirUser",
				description: "Adiciona uma advertência aos membros mencionados"
			},
			advertencias: {
				method: "listWarnings",
				description: "Lista as advertências atuais do grupo"
			},
			"limpar-advertencias": {
				method: "clearWarnings",
				description: "Remove as advertências dos membros mencionados"
			},
			streamRefresh: {
				method: "streamRefresh",
				description: "Reseta a lista de bots ativos/ignorados para as notificações de stream"
			},
			dossie: {
				method: "runDossieAnalysis",
				description: "Exibe o histórico de dossiês deste grupo"
			},
			copiarCmds: {
				method: "copyCommands",
				description: "Copia os comandos do grupoOrigem pro grupoDestino"
			},
			regras: {
				method: "handleGroupRules",
				description: "Define, exibe ou remove as regras do grupo"
			},
			sair: {
				method: "sairGrupo",
				description: "Solicita a saída amigável da Ravena do grupo (requer confirmação em 60s)"
			}
		};

		this.pendingSairConfirmations = new Map();

		this.help = {
			naoEncontrado:
				"\n\n> Dica: Você só pode alterar comandos *criados* neste grupo, não os fixos do bot. Você pode silenciar o comando original (!g-mute pesca) e criar um atalho com nome diferente para o seu (Ex.: !g-addCmd peska {cmd-pesca})"
		};
	}

	/**
	 * Obtém a lista de comandos de gerenciamento e suas descrições
	 * @returns {Object} - Objeto com comandos e descrições
	 */
	getCommandMethod(command) {
		if (!command) return undefined;
		if (this.commandMap[command]) return this.commandMap[command].method;
		const lower = command.toLowerCase();
		if (this.commandMap[lower]) return this.commandMap[lower].method;
		const match = Object.entries(this.commandMap).find(([k]) => k.toLowerCase() === lower);
		return match ? match[1].method : undefined;
	}

	/**
	 * Obtém a lista de comandos de gerenciamento e suas descrições
	 * @returns {Object} - Objeto com comandos e descrições
	 */
	getManagementCommands() {
		const commands = {};

		// Constrói objeto de comandos a partir do commandMap
		for (const [cmdName, cmdData] of Object.entries(this.commandMap)) {
			if (cmdData.hidden) continue;
			commands[cmdName] = {
				description: cmdData.description ?? "Sem descrição disponível",
				method: cmdData.method
			};
		}

		return commands;
	}

	async setAutoTranslate(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			group.autoTranslateTo = false;
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content: "Tradução automática desativada."
			});
		}

		const targetLanguage = args.join(" ");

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

		if (!SUPPORTED_LANGUAGES.some((lang) => lang.toLowerCase() === targetLanguage.toLowerCase())) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Idioma não suportado ou formato inválido.\n\nEscolha um da lista: ${SUPPORTED_LANGUAGES.join(", ")}`
			});
		}

		// Normaliza para o nome correto (com caps do array)
		const normalizedLang = SUPPORTED_LANGUAGES.find(
			(lang) => lang.toLowerCase() === targetLanguage.toLowerCase()
		);

		group.autoTranslateTo = normalizedLang;
		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `O bot agora irá tentar traduzir todas as mensagens para '${normalizedLang}'.`
		});
	}

	/**
	 * Substituto para hasMedia
	 * @param {Message} message - Objeto msg do wwebjs
	 * @returns {bool|null} - Tem ou não
	 */
	isMediaMsg(message) {
		return ["audio", "voice", "image", "video", "document", "sticker"].some(
			(t) => message.type.toLowerCase() == t
		);
	}

	/**
	 * Define nome do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setGroupName(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça um novo nome para o grupo. Exemplo: !g-setName NovoNomeGrupo"
			});
		}

		const rawName = args[0].trim(); // Apenas o primeiro argumento (sem espaços) trimmed

		// Valida: apenas letras, números, _, - e . ; entre 1 e 30 caracteres
		if (!/^[a-zA-Z0-9_\-.]{1,30}$/.test(rawName)) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Nome inválido. O nome deve conter apenas letras, números, _, - e ., sem espaços, com no máximo 30 caracteres. Exemplo: !g-setName meuGrupo_01`
			});
		}

		const newName = rawName.toLowerCase();

		const grupoExistente = await this.database.getGroupByName(newName);

		if (grupoExistente && grupoExistente.id !== group.id) {
			this.logger.info(
				`[setGroupName] ${message.author} tentou renomear grupo '${group.name}' para '${newName}', mas já existe um!`,
				[group, grupoExistente]
			);
			return new ReturnMessage({
				chatId: group.id,
				content: `Já existe um grupo chamado '${newName}', por favor, escolha outro nome.`
			});
		}

		// Atualiza nome do grupo no banco de dados
		group.name = newName;
		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Nome do grupo atualizado para: ${group.name}`
		});
	}

	/**
	 * Extrai o texto de resposta após "<prefixo><comando> <gatilho>" no body da mensagem,
	 * preservando quebras de linha em chamadas diretas (case-insensitive e tolerante a espaços)
	 * e caindo no fallback dos args quando o comando é executado via alias.
	 */
	extractCommandBodyText(message, commandName, commandTrigger, args, group, logTag) {
		const fallback = args.slice(1).join(" ");
		if (
			message.origin &&
			typeof message.origin.body === "string" &&
			message.origin.body.length > 0
		) {
			const prefixo = group.prefix ?? "!";
			const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			// Ancorado no início para não casar menções ao comando no meio do texto
			// (ex.: alias criando um comando cuja resposta cita "!g-addCmd <gatilho>").
			const pattern = new RegExp(
				`^\\s*${escapeRegex(prefixo)}\\s*${escapeRegex(commandName)}\\s+${escapeRegex(commandTrigger)}(?:\\s+|$)`,
				"i"
			);
			const match = message.origin.body.match(pattern);
			if (match) {
				const extracted = message.origin.body.substring(match[0].length).trim();
				if (extracted) {
					return extracted;
				}
			}
			// Comando executado via alias (ex.: {cmd-g-addCmd}): o body é a
			// mensagem original do alias e não começa com o comando real.
			this.logger.info(
				`[${logTag}] Comando não encontrado no início do body (execução via alias?); usando os args mesmo.`
			);
			return fallback;
		}
		this.logger.info(`[${logTag}] Não consegui pegar o body de mensagem, vou usar os args mesmo.`);
		return fallback;
	}

	/**
	 * Adiciona um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async addCustomCommand(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça um gatilho para o comando personalizado. Exemplo: !g-addCmd saudação"
			});
		}

		let commandTrigger = args.join(" ").trim().toLowerCase();

		// Verifica se a mensagem é uma resposta
		const quotedMsg = await message.origin.getQuotedMessage();

		let bodyTexto;
		if (!quotedMsg) {
			if (args.length > 1) {
				// Tem argumentos, tenta pegar o body pra incluir quebras de linha
				commandTrigger = args[0].trim();
				bodyTexto = this.extractCommandBodyText(
					message,
					"g-addCmd",
					commandTrigger,
					args,
					group,
					"addCmd"
				);
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: "Este comando deve ser usado como resposta a uma mensagem."
				});
			}
		} else {
			bodyTexto = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body ?? quotedMsg._data.body;
		}

		const prefix = (group.prefix || "!").trim();
		if (commandTrigger.startsWith(prefix)) {
			commandTrigger = commandTrigger.substring(prefix.length).trim();
		} else if (prefix !== "!" && commandTrigger.startsWith("!")) {
			commandTrigger = commandTrigger.substring(1).trim();
		}

		if (!commandTrigger) {
			return new ReturnMessage({
				chatId: group.id,
				content: "⚠️ Por favor, forneça um gatilho de comando válido."
			});
		}

		if (commandTrigger.split(/\s+/).length > 10) {
			return new ReturnMessage({
				chatId: group.id,
				content: "O gatilho do comando não pode ter mais de 10 palavras."
			});
		}

		// Verifica se já existe um comando fixo do bot com esse nome
		const fixedCommandsHandler = bot?.eventHandler?.commandHandler?.fixedCommands;
		let targetFixedCmd = fixedCommandsHandler?.getCommand(commandTrigger);

		// Se não encontrou pelo nome, tenta verificar por reação mapeada
		if (!targetFixedCmd && bot?.eventHandler?.reactionsHandler) {
			const reactionMap = bot.eventHandler.reactionsHandler.reactionCommands;
			if (reactionMap && reactionMap[commandTrigger]) {
				const mappedName = reactionMap[commandTrigger];
				targetFixedCmd = fixedCommandsHandler?.getCommand(mappedName);
			}
		}

		if (targetFixedCmd) {
			const isMuted =
				Array.isArray(group.mutedCommands) && group.mutedCommands.includes(targetFixedCmd.name);
			if (!isMuted) {
				return new ReturnMessage({
					chatId: group.id,
					content: `⚠️ Já existe um comando fixo do bot com o mesmo nome ('${targetFixedCmd.name}').\n\nPor favor, escolha outro nome para o seu comando ou silencie o comando fixo com '${prefix}g-mute ${targetFixedCmd.name}' antes de criá-lo.`
				});
			}
		}

		// Verifica se já existe um comando personalizado com esse gatilho no grupo
		const existingCommands = await this.database.getCustomCommands(group.id);
		const existingCustom = existingCommands?.find(
			(cmd) => cmd.startsWith?.trim().toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (existingCustom) {
			return new ReturnMessage({
				chatId: group.id,
				content: `⚠️ Já existe um comando personalizado com o nome '${commandTrigger}' neste grupo.\n\nPor favor, escolha outro nome ou use '${prefix}g-addCmdReply ${commandTrigger}' para adicionar mais respostas a ele.`
			});
		}

		// Obtém o conteúdo da mensagem citada
		let responseContent = false;

		// Trata mensagens de mídia
		if (quotedMsg?.hasMedia) {
			this.logger.info(`tem mídia, baixando...`);
			const caption = quotedMsg.caption ?? quotedMsg._data?.caption;
			try {
				const media = await quotedMsg.downloadMedia({ keep: true });
				let mediaType = media.mimetype.split("/")[0]; // 'image', 'audio', 'video', etc.

				if (quotedMsg.type.toLowerCase() == "sticker") {
					mediaType = "sticker";
				}

				if (quotedMsg.type.toLowerCase() == "voice") {
					mediaType = "voice";
				}

				const isGif =
					quotedMsg.content?._mediaDetails?.gifPlayback === true ||
					quotedMsg._mediaDetails?.gifPlayback === true ||
					quotedMsg.isGif === true ||
					media.mimetype === "image/gif";

				if (isGif) {
					mediaType = "gif";
				}

				// 2 casos: sticker animado ou resto
				// Sticker animado preciso salvar o gif na pasta public pra poder ser enviado

				// Sticker com áudio: detectar áudio embutido para salvar junto
				let stickerAudioMedia = null;
				if (quotedMsg.type.toLowerCase() == "sticker" && !media.stickerGif) {
					const hasEmbeddedAudio = Boolean(
						quotedMsg?.content?.audioMessage ||
						quotedMsg?.content?._mediaDetails?.Audio?.AudioMessage ||
						quotedMsg?.content?._mediaDetails?.audioMessage
					);
					if (hasEmbeddedAudio && typeof quotedMsg.downloadStickerAudio === "function") {
						stickerAudioMedia = await quotedMsg.downloadStickerAudio().catch(() => null);
					}
				}

				if (media.stickerGif) {
					this.logger.info(`Arquivo de mídia já existia como stickerGIF: ${media.stickerGif}`);
					responseContent = `{stickerGif-${media.stickerGif}}`;
				} else {
					// Gera nome de arquivo com extensão apropriada
					let fileExt = media.mimetype.split("/")[1];
					if (fileExt.includes(";")) {
						fileExt = fileExt.split(";")[0];
					}
					const fileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "custom-commands",
						mimetype: media.mimetype
					});

					this.logger.info(
						`Arquivo de mídia salvo no storage para comando: ${fileName} (${group.id})`
					);

					// Sticker com áudio: salvar o áudio e usar o formato {stickeraudio-sticker:audio}
					let stickerAudioFileName = null;
					if (stickerAudioMedia && (stickerAudioMedia.data || stickerAudioMedia.url)) {
						const audioBuffer = Buffer.from(
							String(stickerAudioMedia.data).replace(/^data:[^;]+;base64,/, ""),
							"base64"
						);
						stickerAudioFileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.ogg`;
						await storageService.upload(audioBuffer, stickerAudioFileName, {
							groupId: group.id,
							category: "custom-commands",
							mimetype: "audio/ogg; codecs=opus"
						});
					}

					// Formata a resposta adequadamente para sendCustomCommandResponse
					// Este é o formato: {mediaType-fileName} Caption
					responseContent = stickerAudioFileName
						? `{stickeraudio-${fileName}:${stickerAudioFileName}}${caption ? " " + caption : ""}`
						: `{${mediaType}-${fileName}}${caption ? " " + caption : ""}`;
				}
			} catch (error) {
				this.logger.error("Erro ao salvar mídia para comando personalizado:", error);
				return new ReturnMessage({
					chatId: group.id,
					content: "Erro ao salvar mídia para comando personalizado."
				});
			}
		} else {
			responseContent = bodyTexto;
		}

		// Obtém menções da mensagem citada
		const mentions = quotedMsg ? quotedMsg.mentions || [] : [];

		// Cria o comando personalizado
		const customCommand = {
			startsWith: commandTrigger,
			responses: [responseContent],
			adminOnly: false,
			ignoreInteract: false,
			sendAllResponses: false,
			mentions,
			cooldown: 0,
			react: null,
			reply: true,
			count: 0,
			metadata: {
				createdBy: message.author,
				createdAt: Date.now()
			},
			active: true,
			deleted: false
		};

		// Não anuncie a criação nem invalide o cache sem uma confirmação da persistência.
		let saved = false;
		try {
			saved = await this.database.saveCustomCommand(group.id, customCommand);
		} catch {
			this.logger.error("[addCmd] Falha ao confirmar a gravação do comando.");
		}
		if (saved !== true) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Não foi possível confirmar o cadastro do comando. Confira a lista de comandos do grupo."
			});
		}

		// Limpa cache de comandos para garantir que o novo comando seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		let content = `Comando personalizado '${commandTrigger}' adicionado com sucesso.`;

		if (mentions.length > 0) {
			content += `\n\nEstes membros serão mencionados na mensagem:\n`;
			mentions.forEach((m) => {
				// Formata para mostrar apenas o número, se possível
				const num = m.split("@")[0];
				content += `- @${num}\n`;
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content,
			options: {
				mentions // Menciona eles na mensagem de confirmação também
			}
		});
	}

	/**
	 * Cria uma pasta para agrupar comandos personalizados do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async addCmdFolder(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, informe o nome da pasta. Exemplo: !g-addPasta jogos\n\nDepois mova um comando com !g-cmd-setPasta <comando> <pasta> (e veja tudo com !cmd-grupo)."
			});
		}

		const name = normalizeCmdFolderName(args.join(" "));
		if (!name) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_folder_name" });
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ Nome de pasta inválido. Use letras, números, _ ou -, sem espaços (até 30 caracteres). Exemplo: !g-addPasta jogos"
			});
		}

		const folders = await this.database.getCmdFolders(group.id);
		if (folders.some((f) => f.name === name)) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "folder_exists" });
			return new ReturnMessage({
				chatId: group.id,
				content: `⚠️ Já existe uma pasta chamada '${name}'.

Pastas atuais:
${folders.map((f) => `• ${f.name}`).join("\n")}`
			});
		}

		const added = await this.database.addCmdFolder(group.id, name, message.author);
		if (!added) {
			return new ReturnMessage({
				chatId: group.id,
				content: "❌ Não consegui criar a pasta agora. Tenta de novo daqui a pouco."
			});
		}

		telemetry.setAttrs({ "ravena.cmdFolder.op": "created" });
		return new ReturnMessage({
			chatId: group.id,
			content:
				`✅ Pasta *${name}* criada!\n\n` +
				`Para colocar um comando nela: \`${(group.prefix || "!").trim()}g-cmd-setPasta <comando> ${name}\`\n` +
				`Para ver os comandos da pasta: \`${(group.prefix || "!").trim()}cmd-grupo ${name}\``
		});
	}

	/**
	 * Apaga uma pasta de comandos personalizados (os comandos voltam para a lista geral)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async deleteCmdFolder(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, informe a pasta a apagar. Exemplo: !g-delPasta jogos"
			});
		}

		const name = normalizeCmdFolderName(args.join(" "));
		if (!name) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_folder_name" });
			return new ReturnMessage({
				chatId: group.id,
				content: "⚠️ Nome de pasta inválido. Exemplo: !g-delPasta jogos"
			});
		}

		const removed = await this.database.deleteCmdFolder(group.id, name);
		if (!removed) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "folder_not_found" });
			const folders = await this.database.getCmdFolders(group.id);
			const content = folders.length
				? `Pasta '${name}' não encontrada.\n\nPastas atuais:\n${folders
						.map((f) => `• ${f.name}`)
						.join("\n")}`
				: `Pasta '${name}' não encontrada. Este grupo ainda não tem pastas. Crie uma com !g-addPasta <nome>.`;
			return new ReturnMessage({
				chatId: group.id,
				content
			});
		}

		telemetry.setAttrs({ "ravena.cmdFolder.op": "deleted" });
		return new ReturnMessage({
			chatId: group.id,
			content: `✅ Pasta *${name}* apagada. Os comandos dela voltaram para a lista geral (veja com !cmd-grupo).`
		});
	}

	/**
	 * Move um comando personalizado para uma pasta (ou tira da pasta com "-")
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdFolder(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 2) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, informe o comando e a pasta. Exemplo: !g-cmd-setPasta bomdia jogos\n\nPara tirar um comando da pasta, use - no lugar do nome: !g-cmd-setPasta bomdia -"
			});
		}

		let commandTrigger = args[0].trim().toLowerCase();
		const prefix = (group.prefix || "!").trim().toLowerCase();
		if (prefix && commandTrigger.startsWith(prefix)) {
			commandTrigger = commandTrigger.substring(prefix.length).trim();
		} else if (prefix !== "!" && commandTrigger.startsWith("!")) {
			commandTrigger = commandTrigger.substring(1).trim();
		}
		const folderArg = args.slice(1).join(" ").trim().toLowerCase();

		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim().toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "command_not_found" });
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		let folderName = null;
		let op = "cleared";

		if (folderArg !== "-" && folderArg !== "sem" && folderArg !== "nenhuma") {
			const normalized = normalizeCmdFolderName(folderArg);
			if (!normalized) {
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "invalid_folder_name"
				});
				return new ReturnMessage({
					chatId: group.id,
					content:
						"⚠️ Nome de pasta inválido. Use letras, números, _ ou -, sem espaços (até 30 caracteres). Para tirar da pasta, use - : !g-cmd-setPasta <comando> -"
				});
			}

			const folders = await this.database.getCmdFolders(group.id);
			if (!folders.some((f) => f.name === normalized)) {
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "folder_not_found"
				});
				return new ReturnMessage({
					chatId: group.id,
					content: `Pasta '${normalized}' não encontrada. Crie antes com !g-addPasta ${normalized}.`
				});
			}

			// Se a pasta já existia em outro lugar com caixa diferente, alinha
			folderName = normalized;
			op = "moved";
		}

		command.folder = folderName;
		await this.database.updateCustomCommand(group.id, command);

		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		telemetry.setAttrs({ "ravena.cmdFolder.op": op });
		return new ReturnMessage({
			chatId: group.id,
			content: folderName
				? `✅ Comando *${command.startsWith}* agora aparece na pasta *${folderName}* (veja com !cmd-grupo ${folderName}).`
				: `✅ Comando *${command.startsWith}* voltou para a lista geral (sem pasta).`
		});
	}

	/**
	 * Adiciona uma resposta a um comando personalizado existente
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async addCustomCommandReply(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o comando para adicionar uma resposta. Exemplo: !g-addCmdReply saudação"
			});
		}

		let commandTrigger = args.join(" ").trim().toLowerCase();

		const quotedMsg = await message.origin.getQuotedMessage();

		let bodyTexto;
		if (!quotedMsg) {
			if (args.length > 1) {
				// Tem argumentos, tenta pegar o body pra incluir quebras de linha
				commandTrigger = args[0].trim();
				bodyTexto = this.extractCommandBodyText(
					message,
					"g-addCmdReply",
					commandTrigger,
					args,
					group,
					"addCmdReply"
				);
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: "Este comando deve ser usado como resposta a uma mensagem."
				});
			}
		} else {
			bodyTexto = quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body ?? quotedMsg._data.body;
		}
		const prefix = (group.prefix || "!").trim();
		if (commandTrigger.startsWith(prefix)) {
			commandTrigger = commandTrigger.substring(prefix.length).trim();
		} else if (prefix !== "!" && commandTrigger.startsWith("!")) {
			commandTrigger = commandTrigger.substring(1).trim();
		}

		if (!commandTrigger) {
			return new ReturnMessage({
				chatId: group.id,
				content: "⚠️ Por favor, forneça um gatilho de comando válido."
			});
		}

		// MELHORIA: Usa o comando completo como gatilho em vez de apenas a primeira palavra

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Obtém o conteúdo da mensagem citada
		let responseContent = bodyTexto;

		// Trata mensagens de mídia
		if (quotedMsg?.hasMedia) {
			try {
				const media = await quotedMsg.downloadMedia({ keep: true });
				let mediaType = media.mimetype.split("/")[0]; // 'image', 'audio', 'video', etc.

				if (quotedMsg.type.toLowerCase() == "sticker") {
					mediaType = "sticker";
				}
				if (quotedMsg.type.toLowerCase() == "voice") {
					mediaType = "voice";
				}

				const isGif =
					quotedMsg.content?._mediaDetails?.gifPlayback === true ||
					quotedMsg._mediaDetails?.gifPlayback === true ||
					quotedMsg.isGif === true ||
					media.mimetype === "image/gif";

				if (isGif) {
					mediaType = "gif";
				}

				// Sticker com áudio: detectar áudio embutido para salvar junto
				let stickerAudioMedia = null;
				if (quotedMsg.type.toLowerCase() == "sticker" && !media.stickerGif) {
					const hasEmbeddedAudio = Boolean(
						quotedMsg?.content?.audioMessage ||
						quotedMsg?.content?._mediaDetails?.Audio?.AudioMessage ||
						quotedMsg?.content?._mediaDetails?.audioMessage
					);
					if (hasEmbeddedAudio && typeof quotedMsg.downloadStickerAudio === "function") {
						stickerAudioMedia = await quotedMsg.downloadStickerAudio().catch(() => null);
					}
				}

				if (media.stickerGif) {
					this.logger.info(`Arquivo de mídia já existia como stickerGIF: ${media.stickerGif}`);
					responseContent = `{stickerGif-${media.stickerGif}}`;
				} else {
					// Gera nome de arquivo com extensão apropriada
					let fileExt = media.mimetype.split("/")[1];
					if (fileExt.includes(";")) {
						fileExt = fileExt.split(";")[0];
					}
					const fileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "custom-commands",
						mimetype: media.mimetype
					});

					this.logger.info(
						`Arquivo de mídia salvo no storage para resposta de comando: ${fileName} (${group.id})`
					);

					// Sticker com áudio: salvar o áudio e usar o formato {stickeraudio-sticker:audio}
					let stickerAudioFileName = null;
					if (stickerAudioMedia && (stickerAudioMedia.data || stickerAudioMedia.url)) {
						const audioBuffer = Buffer.from(
							String(stickerAudioMedia.data).replace(/^data:[^;]+;base64,/, ""),
							"base64"
						);
						stickerAudioFileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.ogg`;
						await storageService.upload(audioBuffer, stickerAudioFileName, {
							groupId: group.id,
							category: "custom-commands",
							mimetype: "audio/ogg; codecs=opus"
						});
					}

					// Formata a resposta adequadamente para sendCustomCommandResponse
					responseContent = stickerAudioFileName
						? `{stickeraudio-${fileName}:${stickerAudioFileName}}${quotedMsg.caption ? " " + quotedMsg.caption : ""}`
						: `{${mediaType}-${fileName}}${quotedMsg.caption ? " " + quotedMsg.caption : ""}`;
				}
			} catch (error) {
				this.logger.error("Erro ao salvar mídia para resposta de comando personalizado:", error);
				return new ReturnMessage({
					chatId: group.id,
					content: "Erro ao salvar mídia para resposta de comando personalizado."
				});
			}
		}

		// Adiciona a nova resposta
		if (!command.responses) {
			command.responses = [];
		}
		command.responses.push(responseContent);

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos para garantir que o comando atualizado seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Adicionada nova resposta ao comando personalizado '${commandTrigger}'.`
		});
	}

	/**
	 * Exclui um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async deleteCustomCommand(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o comando personalizado a ser excluído. Exemplo: !g-delCmd saudação"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Marca comando como excluído
		command.deleted = true;
		command.active = false;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos para garantir que o comando atualizado seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' excluído.`
		});
	}

	/**
	 * Habilita um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async enableCustomCommand(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Habilita comando
		command.active = true;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos para garantir que o comando atualizado seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' habilitado.`
		});
	}

	/**
	 * Faz com que a resposta do comando personalizado seja enviada no PV da pessoa
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCustomCommandInPv(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o comando personalizado a ser modificado. Exemplo: !g-cmd-setPV saudação"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Toggle entre ser no PV ou não
		command.replyInPvivate = !(command.replyInPvivate ?? false);

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos para garantir que o comando atualizado seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' ${command.replyInPvivate ? " agora é respondido no PV da pessoa que solicitou" : " agora é respondido dentro do grupo (padrão)"}.`
		});
	}

	/**
	 * Alterna a opção de enviar todas as respostas do comando
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleSendAllResponses(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça o comando personalizado. Exemplo: !g-cmd-enviarTudo saudação"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Toggle
		command.sendAllResponses = !command.sendAllResponses;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);
		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' agora ${command.sendAllResponses ? "envia TODAS as respostas" : "envia UMA resposta aleatória"}.`
		});
	}

	async toggleArgPick(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça o comando personalizado. Exemplo: !g-cmd-argPick frases"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		command.argPick = !command.argPick;

		await this.database.updateCustomCommand(group.id, command);
		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		if (!command.argPick) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não escolhe mais a resposta por número.`
			});
		}

		const prefix = group.prefix ?? "!";
		const total = command.responses?.length ?? 0;
		return new ReturnMessage({
			chatId: group.id,
			content:
				`Comando personalizado '${commandTrigger}' agora permite escolher a resposta com um número.\n\n` +
				`Exemplo: *${prefix}${command.startsWith} 3* envia a 3ª resposta (este comando tem ${total}).\n` +
				`Sem número, ou com um número fora de 1 a ${total}, ele continua como antes.\n` +
				"A ordem das respostas pode ser mudada no `!g-painel`."
		});
	}

	/**
	 * Alterna a opção de responder (reply/quote)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleReply(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça o comando personalizado. Exemplo: !g-cmd-responder saudação"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Toggle (default is true usually, so undefined = true)
		if (command.reply === undefined) command.reply = true;
		command.reply = !command.reply;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);
		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' agora ${command.reply ? "responde citando a mensagem" : "apenas envia a mensagem (sem quote)"}.`
		});
	}

	/**
	 * Desabilita um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async disableCustomCommand(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o comando personalizado a ser desabilitado. Exemplo: !g-cmd-disable saudação"
			});
		}

		const commandTrigger = args.join(" ").trim().toLowerCase();

		// Obtém comandos personalizados para este grupo
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find(
			(cmd) => cmd.startsWith?.trim()?.toLowerCase() === commandTrigger && !cmd.deleted
		);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandTrigger}' não encontrado.`
			});
		}

		// Desabilita comando
		command.active = false;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos para garantir que o comando atualizado seja carregado
		this.database.clearCache(`commands:${group.id}`);

		// Recarrega comandos
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandTrigger}' desabilitado.`
		});
	}

	async setCustomSemPrefixo(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Alterna a configuração de auto-STT
		group.customIgnoresPrefix = !group.customIgnoresPrefix;

		// Atualiza grupo no banco de dados
		await this.database.saveGroup(group);

		// Envia mensagem de confirmação
		const statusMsg = group.customIgnoresPrefix
			? "Os comandos personalizados do grupo agora *não precisam* mais do prefixo pra serem ativados."
			: "Os comandos personalizados do grupo agora *precisam* do prefixo para serm ativados _(funcionamento normal)_.";

		return new ReturnMessage({
			chatId: group.id,
			content: statusMsg
		});
	}

	/**
	 * Define prefixo personalizado para um grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCustomPrefix(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// MELHORIA: Permite definir prefixo vazio quando não há argumentos
		let newPrefix = "";
		if (args.length > 0) {
			newPrefix = args[0];
		}

		// Atualiza prefixo do grupo
		group.prefix = newPrefix;
		await this.database.saveGroup(group);

		// Mensagem especial para prefixo vazio
		if (newPrefix === "") {
			return new ReturnMessage({
				chatId: group.id,
				content: `Prefixo de comando removido. Qualquer mensagem agora pode ser um comando.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Prefixo de comando atualizado para: ${newPrefix}`
			});
		}
	}

	/**
	 * Define mensagem de boas-vindas para um grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setWelcomeMessage(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se a mensagem é uma resposta a outra mensagem
		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);

		// Inicializa objeto de greetings se não existir
		if (!group.greetings) {
			group.greetings = {};
		}

		// Se tiver mensagem citada
		if (quotedMsg) {
			const prefixo = group.prefix ?? "!";
			const comandoCompleto = `${prefixo}g-setBoasvindas`;
			let commandText = "";
			if (message.origin && message.origin.body) {
				const bodyStr = message.origin.body;
				const idx = bodyStr.toLowerCase().indexOf("g-setboasvindas");
				if (idx !== -1) {
					commandText = bodyStr.substring(idx + "g-setboasvindas".length).trim();
				}
			}

			let content = commandText;
			if (!content) {
				if (typeof quotedMsg.caption === "string" && quotedMsg.caption.trim()) {
					content = quotedMsg.caption.trim();
				} else if (typeof quotedMsg.body === "string" && quotedMsg.body.trim()) {
					content = quotedMsg.body.trim();
				} else if (typeof quotedMsg.content === "string" && quotedMsg.content.trim()) {
					content = quotedMsg.content.trim();
				} else if (
					quotedMsg._data &&
					typeof quotedMsg._data.body === "string" &&
					quotedMsg._data.body.trim()
				) {
					content = quotedMsg._data.body.trim();
				}
			}

			if (quotedMsg.hasMedia) {
				try {
					const media = await quotedMsg.downloadMedia({ keep: true });
					let mediaType = media.mimetype.split("/")[0]; // 'image', 'audio', 'video', etc.

					if (quotedMsg.type.toLowerCase() == "sticker") {
						mediaType = "sticker";
					}
					if (quotedMsg.type.toLowerCase() == "voice") {
						mediaType = "audio";
					}

					const isGif =
						quotedMsg.content?._mediaDetails?.gifPlayback === true ||
						quotedMsg._mediaDetails?.gifPlayback === true ||
						quotedMsg.isGif === true ||
						media.mimetype === "image/gif";

					if (isGif) {
						mediaType = "gif";
					}

					// Gera nome de arquivo com extensão apropriada
					let fileExt = media.mimetype.split("/")[1];
					if (fileExt.includes(";")) {
						fileExt = fileExt.split(";")[0];
					}
					const fileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "greetings",
						mimetype: media.mimetype
					});

					this.logger.info(
						`[setWelcome] Mídia salva no storage: ${fileName} (${mediaType}, ${group.id})`
					);

					// Define o objeto de mídia
					group.greetings[mediaType] = {
						file: fileName,
						caption: content // legenda original ou texto enviado no comando
					};

					// Se a legenda tiver texto, atualiza também o texto principal?
					// A lógica do usuário pede para usar variáveis na caption.
					// Vamos manter o texto separado do objeto de mídia para flexibilidade,
					// mas o handler de envio deve decidir qual texto usar.
					// Se definirmos group.greetings.text aqui, sobrescreve o anterior.
					// Se a caption não for vazia, vamos definir como texto principal também?
					// Ou vamos manter separado?
					// "images, videos: make sure to get the caption too, variables such as {pessoa} should be replaced in the caption just like text greetings"
					// Então a caption da imagem É o greeting de texto associado à imagem.
				} catch (error) {
					this.logger.error("Erro ao salvar mídia para boas-vindas:", error);
					return new ReturnMessage({
						chatId: group.id,
						content: "Erro ao salvar mídia para boas-vindas."
					});
				}
			} else {
				// É apenas texto citado
				group.greetings.text = content;
			}

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `Mensagem/Mídia de boas-vindas atualizada!`
			});
		}
		// Se tiver argumentos (e não for resposta), assume que é texto
		else if (message.origin && message.origin.body) {
			// Extrai o texto após o comando
			const prefixo = group.prefix ?? "!";
			const comandoCompleto = `${prefixo}g-setBoasvindas`;
			let texto = "";

			if (message.origin.body.includes(comandoCompleto)) {
				texto = message.origin.body
					.substring(message.origin.body.indexOf(comandoCompleto) + comandoCompleto.length)
					.trim();
			} else {
				texto = args.join(" ");
			}

			// Se não tem texto, avisa
			if (!texto) {
				const activeTypes = Object.keys(group.greetings).filter((k) => group.greetings[k]);
				return new ReturnMessage({
					chatId: group.id,
					content: `Mídias ativas: ${activeTypes.join(", ")}\n\nPara definir texto: !g-setBoasvindas <texto>\nPara mídia: Responda a uma mídia com o comando.`
				});
			}

			group.greetings.text = texto;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `Texto de boas-vindas atualizado para: ${texto}`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: "Use !g-setBoasvindas <texto> ou responda a uma mídia com o comando."
			});
		}
	}

	/**
	 * Remove um tipo de mídia da mensagem de boas-vindas
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async deleteWelcomeMessage(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.greetings) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Nenhuma mensagem de boas-vindas configurada."
			});
		}

		const type = args[0]?.toLowerCase();
		const allowedTypes = ["text", "image", "video", "audio", "sticker"];

		if (!type || !allowedTypes.includes(type)) {
			const activeTypes = Object.keys(group.greetings).filter((k) => group.greetings[k]);
			return new ReturnMessage({
				chatId: group.id,
				content: `Especifique o tipo para remover: ${allowedTypes.join(", ")}\n\nTipos ativos atualmente: ${activeTypes.join(", ") || "Nenhum"}`
			});
		}

		if (group.greetings[type]) {
			delete group.greetings[type];
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content: `Boas-vindas do tipo '${type}' removido com sucesso.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Não há boas-vindas do tipo '${type}' configurado.`
			});
		}
	}

	/**
	 * Define mensagem de despedida para um grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setFarewellMessage(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se a mensagem é uma resposta a outra mensagem
		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);

		// Inicializa objeto de farewells se não existir
		if (!group.farewells) {
			group.farewells = {};
		}

		// Se tiver mensagem citada
		if (quotedMsg) {
			let content = "";
			if (typeof quotedMsg.caption === "string") {
				content = quotedMsg.caption;
			} else if (typeof quotedMsg.body === "string") {
				content = quotedMsg.body;
			} else if (typeof quotedMsg.content === "string") {
				content = quotedMsg.content;
			} else if (quotedMsg._data && typeof quotedMsg._data.body === "string") {
				content = quotedMsg._data.body;
			}

			if (quotedMsg.hasMedia) {
				try {
					const media = await quotedMsg.downloadMedia({ keep: true });
					let mediaType = media.mimetype.split("/")[0]; // 'image', 'audio', 'video', etc.

					if (quotedMsg.type.toLowerCase() == "sticker") {
						mediaType = "sticker";
					}
					if (quotedMsg.type.toLowerCase() == "voice") {
						mediaType = "audio";
					}

					const isGif =
						quotedMsg.content?._mediaDetails?.gifPlayback === true ||
						quotedMsg._mediaDetails?.gifPlayback === true ||
						quotedMsg.isGif === true ||
						media.mimetype === "image/gif";

					if (isGif) {
						mediaType = "gif";
					}

					// Gera nome de arquivo com extensão apropriada
					let fileExt = media.mimetype.split("/")[1];
					if (fileExt.includes(";")) {
						fileExt = fileExt.split(";")[0];
					}
					const fileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "farewells",
						mimetype: media.mimetype
					});

					this.logger.info(
						`[setFarewell] Mídia salva no storage: ${fileName} (${mediaType}, ${group.id})`
					);

					// Define o objeto de mídia
					group.farewells[mediaType] = {
						file: fileName,
						caption: content // legenda original
					};
				} catch (error) {
					this.logger.error("Erro ao salvar mídia para despedida:", error);
					return new ReturnMessage({
						chatId: group.id,
						content: "Erro ao salvar mídia para despedida."
					});
				}
			} else {
				// É apenas texto citado
				group.farewells.text = content;
			}

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `Mensagem/Mídia de despedida atualizada!`
			});
		}
		// Se tiver argumentos (e não for resposta), assume que é texto
		else if (message.origin && message.origin.body) {
			// Extrai o texto após o comando
			const prefixo = group.prefix ?? "!";
			const comandoCompleto = `${prefixo}g-setDespedida`;
			let texto = "";

			if (message.origin.body.includes(comandoCompleto)) {
				texto = message.origin.body
					.substring(message.origin.body.indexOf(comandoCompleto) + comandoCompleto.length)
					.trim();
			} else {
				texto = args.join(" ");
			}

			// Se não tem texto, avisa
			if (!texto) {
				const activeTypes = Object.keys(group.farewells).filter((k) => group.farewells[k]);
				return new ReturnMessage({
					chatId: group.id,
					content: `Mídias ativas: ${activeTypes.join(", ")}\n\nPara definir texto: !g-setDespedida <texto>\nPara mídia: Responda a uma mídia com o comando.`
				});
			}

			group.farewells.text = texto;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `Texto de despedida atualizado para: ${texto}`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: "Use !g-setDespedida <texto> ou responda a uma mídia com o comando."
			});
		}
	}

	/**
	 * Remove um tipo de mídia da mensagem de despedida
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	/**
	 * Alterna o acúmulo de saudações e define o intervalo em minutos.
	 */
	async toggleGreetingAccumulation(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.greetingAccumulation) {
			group.greetingAccumulation = {
				enabled: false,
				intervalMinutes: 30
			};
		}

		let targetEnabled = !group.greetingAccumulation.enabled;
		let targetMinutes = group.greetingAccumulation.intervalMinutes || 30;

		if (args && args.length > 0) {
			const argStr = args.join(" ").toLowerCase();
			const hasEnable = /\b(on|ativar|liga|ligar|true|habilitar|sim)\b/i.test(argStr);
			const hasDisable = /\b(off|desativar|desliga|desligar|false|desabilitar|nao|não)\b/i.test(
				argStr
			);
			const numMatch = argStr.match(/\b\d+\b/);

			if (numMatch) {
				const parsed = Number.parseInt(numMatch[0], 10);
				if (parsed > 0) targetMinutes = parsed;
			}

			if (hasEnable) {
				targetEnabled = true;
			} else if (hasDisable) {
				targetEnabled = false;
			} else if (numMatch && !hasEnable && !hasDisable) {
				targetEnabled = true;
			}
		}

		group.greetingAccumulation = {
			enabled: targetEnabled,
			intervalMinutes: targetMinutes
		};

		await this.database.saveGroup(group);

		const EventHandler = require("../EventHandler");
		if (EventHandler.instance) {
			EventHandler.instance.handleGreetingAccumulationConfigChange(group);
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Acúmulo de saudações ${group.greetingAccumulation.enabled ? "*ativado*" : "*desativado*"} (intervalo: ${targetMinutes} minuto(s)).`
		});
	}

	async deleteFarewellMessage(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.farewells) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Nenhuma mensagem de despedida configurada."
			});
		}

		const type = args[0]?.toLowerCase();
		const allowedTypes = ["text", "image", "video", "audio", "sticker"];

		if (!type || !allowedTypes.includes(type)) {
			const activeTypes = Object.keys(group.farewells).filter((k) => group.farewells[k]);
			return new ReturnMessage({
				chatId: group.id,
				content: `Especifique o tipo para remover: ${allowedTypes.join(", ")}\n\nTipos ativos atualmente: ${activeTypes.join(", ") || "Nenhum"}`
			});
		}

		if (group.farewells[type]) {
			delete group.farewells[type];
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content: `Despedida do tipo '${type}' removido com sucesso.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Não há despedida do tipo '${type}' configurado.`
			});
		}
	}

	/**
	 * Mostra mensagem de ajuda de gerenciamento
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async showManagementHelp(bot, message, args, group) {
		const chatId = group ? group.id : message.author;

		const helpText = `*Comandos de Gerenciamento de Grupo:*

  *!g-setName* <nome> - Define um nome personalizado para o grupo
  *!g-addCmd* <gatilho> - Adiciona um comando personalizado (deve ser usado como resposta)
  *!g-addCmdReply* <comando> - Adiciona outra resposta a um comando existente
  *!g-delCmd* <comando> - Exclui um comando personalizado
  *!g-enableCmd* <comando> - Habilita um comando desabilitado
  *!g-disableCmd* <comando> - Desabilita um comando
  *!g-setPrefixo* <prefixo> - Altera o prefixo de comando
  *!g-setBoasvindas* <mensagem> - Define mensagem de boas-vindas para novos membros
  *!g-setDespedida* <mensagem> - Define mensagem de despedida para membros que saem
  *!g-info* - Mostra informações detalhadas do grupo
  *!g-manage* <nomeGrupo> - Gerencia um grupo a partir de chat privado
  *!g-copiarCmds* <grupoOrigem> <grupoDestino> - Copia comandos personalizados de um grupo para outro (estilo rsync)

  *Comandos de Filtro:*
  *!g-filtro-palavra* <palavra> - Adiciona/remove palavra do filtro
  *!g-filtro-regex* <expressão> - Adiciona/remove regex do filtro
  *!g-filtro-links* - Ativa/desativa filtro de links
  *!g-filtro-permitirLink* <dominio> - Adiciona/remove ou lista domínios e padrões de links permitidos
  *!g-filtro-linksConfiaveis* - Adiciona ou remove principais sites confiáveis dos links permitidos
  *!g-filtro-permitirAdm* - Ativa/desativa isenção de filtros para administradores
  *!g-filtro-pessoa* @MarcarPessoa - Adiciona/remove número do filtro
  *!g-filtro-nsfw* [0-100] - Ativa/desativa ou ajusta a intensidade do filtro NSFW

  *Variáveis em mensagens:*
  {pessoa} - Nome da pessoa que entrou/saiu do grupo
  {day} - Dia atual
  {date} - Data atual
  {time} - Hora atual
  {cmd-!comando arg} - Executa outro comando (criando um alias)`;

		return new ReturnMessage({
			chatId,
			content: helpText
		});
	}

	/**
	 * Mostra informações detalhadas do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async showGroupInfo(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		try {
			// Obtém comandos personalizados para este grupo
			const customCommands = await this.database.getCustomCommands(group.id);
			const activeCommands = customCommands.filter((cmd) => cmd.active && !cmd.deleted);

			// Formata mensagem de boas-vindas e despedida
			const welcomeMessage =
				group.greetings && group.greetings.text ? group.greetings.text : "Não definida";

			const farewellMessage =
				group.farewells && group.farewells.text ? group.farewells.text : "Não definida";

			// Formata informações de filtro
			const wordFilters =
				group.filters && group.filters.words && group.filters.words.length > 0
					? group.filters.words.join(", ")
					: "Nenhuma palavra filtrada";

			const regexFilters =
				group.filters && group.filters.regexes && group.filters.regexes.length > 0
					? group.filters.regexes.map((r) => `\`${r}\``).join(", ")
					: "Nenhum regex filtrado";

			const linkFiltering = group.filters && group.filters.links ? "Sim" : "Não";

			const personFilters =
				group.filters && group.filters.people && group.filters.people.length > 0
					? group.filters.people.join(", ")
					: "Nenhuma pessoa filtrada";

			const nsfwFiltering = group.filters && group.filters.nsfw ? "Sim" : "Não";

			// Formata data de criação
			const creationDate = new Date(group.createdAt).toLocaleString("pt-BR");

			// Obtém informações do sistema de arquivos para o grupo
			const filesInfo = {
				totalFiles: 0,
				totalSize: 0
			};

			try {
				// Carrega informações do banco de dados de arquivos
				const filesDb = await this.loadFilesDB();

				if (filesDb && filesDb.chats && filesDb.chats[group.id]) {
					const groupStorage = filesDb.chats[group.id];

					// Conta o número de arquivos (não pastas)
					const files = Object.values(groupStorage.files ?? {}).filter((file) => !file.isFolder);

					filesInfo.totalFiles = files.length;
					filesInfo.totalSize = groupStorage.totalSize ?? 0;
				}
			} catch (filesError) {
				this.logger.error("Erro ao obter informações de arquivos:", filesError);
			}

			// Formata tamanho do armazenamento
			const formatSize = (bytes) => {
				if (bytes < 1024) return `${bytes} B`;
				if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
				if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
				return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
			};

			// Formata informações de streams configurados
			const twitchChannels = Array.isArray(group.twitch) ? group.twitch : [];
			const kickChannels = Array.isArray(group.kick) ? group.kick : [];
			const youtubeChannels = Array.isArray(group.youtube) ? group.youtube : [];
			const tiktokChannels = Array.isArray(group.tiktok) ? group.tiktok : [];

			// Função auxiliar para formatar as configurações de mídia
			const formatMediaConfig = (config) => {
				if (!config || !config.media || config.media.length === 0) {
					return "Nenhuma mídia configurada";
				}

				const mediaTypes = config.media.reduce((types, media) => {
					if (!types.includes(media.type)) {
						types.push(media.type);
					}
					return types;
				}, []);

				return mediaTypes.join(", ");
			};

			// Constrói mensagem informativa
			let infoMessage = `*📊 Informações do Grupo*\n\n`;
			infoMessage += `*Nome:* ${group.name}\n`;
			if (group.titulo) {
				infoMessage += `*Título:* ${group.titulo}\n`;
			}
			infoMessage += `*ID:* ${group.id}\n`;
			infoMessage += `*Prefixo:* "${group.prefix}"\n`;
			infoMessage += `*Comandos Sem Prefixo:* ${group.customIgnoresPrefix ? "Sim" : "Não"}\n`;
			infoMessage += `*Data de Criação:* ${creationDate}\n`;
			infoMessage += `*Pausado:* ${group.paused ? "Sim" : "Não"}\n`;
			if (group.paused) {
				infoMessage += `> ⚠️ *Grupo pausado:* o bot ignora todos os comandos e interações aqui, exceto \`${group.prefix || "!"}g-pausar\`.\n`;
			}
			if (group.inviteCode) {
				infoMessage += `*Link do Grupo:* https://chat.whatsapp.com/${group.inviteCode}\n`;
			}
			if (group.minecraftServer && group.minecraftServer.host) {
				infoMessage += `*Servidor Minecraft:* ${group.minecraftServer.host}${group.minecraftServer.port ? `:${group.minecraftServer.port}` : ""}\n`;
			}
			infoMessage += "\n";

			// Adiciona informações de admins adicionais
			const admins = group.additionalAdmins ?? [];
			if (admins.length > 0) {
				infoMessage += `*Administradores:* ${admins.length}\n`;
				for (let i = 0; i < Math.min(3, admins.length); i++) {
					infoMessage += `- ${this.formatPhoneNumber(admins[i])}\n`;
				}
				if (admins.length > 3) {
					infoMessage += `... e mais ${admins.length - 3} administradores\n`;
				}
				infoMessage += "\n";
			}

			// Regras do grupo
			if (group.regras && group.regras.trim()) {
				infoMessage += `*Regras do Grupo:*\n`;
				infoMessage += `> ${group.regras.replace(/\n/g, "\n> ")}\n\n`;
			}

			// Inteligência Artificial
			infoMessage += `*Inteligência Artificial:*\n`;
			if (group.customAIPrompt && group.customAIPrompt.length > 0) {
				infoMessage += `- *Personalidade:* \`${group.customAIPrompt}\`\n`;
			}
			infoMessage += `- *Personalidade Dinâmica:* ${group.dinamicPersonality ? "Sim" : "Não"}\n`;
			infoMessage += `- *Auto-STT:* ${group.autoStt ? "Sim" : "Não"}\n`;
			infoMessage += `- *Auto-Tradução:* ${group.autoTranslateTo || "Desativada"}\n\n`;

			infoMessage += `*Respostas Automáticas:*\n`;
			const welcomeMedia = formatMediaConfig(group.greetings);
			const farewellMedia = formatMediaConfig(group.farewells);
			infoMessage += `- *Boas-vindas:* \`\`\`${welcomeMessage}\`\`\`${welcomeMedia !== "Nenhuma mídia configurada" ? ` _(Mídias: ${welcomeMedia})_` : ""}\n`;
			infoMessage += `- *Despedidas:* \`\`\`${farewellMessage}\`\`\`${farewellMedia !== "Nenhuma mídia configurada" ? ` _(Mídias: ${farewellMedia})_` : ""}\n`;
			infoMessage += `- *Acumular Saudações:* ${group.greetingAccumulation?.enabled ? `Sim (${group.greetingAccumulation.intervalMinutes || 30} min)` : "Não"}\n`;
			infoMessage += `- *Notificar Fechado:* ${group.notificaGrupoFechado ? "Sim" : "Não"}\n`;
			infoMessage += `- *Notificar Aberto:* ${group.notificaGrupoAberto ? "Sim" : "Não"}\n\n`;

			if (group.interact) {
				infoMessage += `*Interações Automáticas:*\n`;
				infoMessage += `- *Ativado:* ${group.interact.enabled ? "Sim" : "Não"}\n`;
				infoMessage += `- *Chance:* ${group.interact.chance / 100}% (${group.interact.chance}/10000)\n`;
				infoMessage += `- *Cooldown:* ${group.interact.cooldown} minutos\n`;
				const proporcao = group.interact.proporcao !== undefined ? group.interact.proporcao : 50;
				infoMessage += `- *Proporção:* ${proporcao}% IA, ${100 - proporcao}% comandos\n`;
				infoMessage += `- *Usar Comandos:* ${group.interact.useCmds !== false ? "Sim" : "Não"}\n`;
				infoMessage += `- *Votar em Enquetes:* ${group.interact.voteInPolls !== false ? "Sim" : "Não"}\n\n`;
			}

			infoMessage += `*Filtros:*\n`;
			infoMessage += `- *Palavras:* ${wordFilters}\n`;
			infoMessage += `- *Regexes:* ${regexFilters}\n`;
			infoMessage += `- *Links:* ${linkFiltering}\n`;
			infoMessage += `- *Permitir Admins:* ${group.filters?.allowAdmins ? "Sim" : "Não"}\n`;
			if (group.filters?.allowedLinks && group.filters.allowedLinks.length > 0) {
				infoMessage += `- *Links Permitidos:* ${group.filters.allowedLinks.join(", ")}\n`;
			}
			infoMessage += `- *Pessoas:* ${personFilters}\n`;
			infoMessage += `- *NSFW:* ${nsfwFiltering}\n`;
			infoMessage += `- *Banir Spammers:* ${group.banirSpammers ? "Sim" : "Não"}\n`;
			if (group.spammerWhitelist && group.spammerWhitelist.length > 0) {
				infoMessage += `- *Spammers Permitidos:* ${group.spammerWhitelist.join(", ")}\n`;
			}
			if (group.bannedUsers && group.bannedUsers.length > 0) {
				infoMessage += `- *Banidos:* ${group.bannedUsers.length}\n`;
			}

			// Buscar Dossiês
			let dossierInfo = "";
			try {
				const dossiers = await this.database.dbAll(
					"summaries",
					"SELECT dossier_json FROM group_dossiers WHERE group_id = ? ORDER BY created_at DESC LIMIT 15",
					[group.id]
				);

				if (dossiers && dossiers.length > 0) {
					const latest = JSON.parse(dossiers[0].dossier_json);
					const totalScore = dossiers.reduce((acc, d) => {
						try {
							return acc + JSON.parse(d.dossier_json).problematic_score;
						} catch (e) {
							return acc;
						}
					}, 0);
					const avgScore = (totalScore / dossiers.length).toFixed(1);

					dossierInfo += `\n*📋 Dossiê do Grupo:*\n`;
					const underageTag = latest.is_underage ? " 👶 [Menores]" : "";
					dossierInfo += `- *Último:* [${latest.type}] ${latest.summary}${underageTag}\n`;
					dossierInfo += `- *Nota Média:* ${avgScore}/10 (baseado em ${dossiers.length} análises)\n`;
				}
			} catch (e) {
				this.logger.error("Erro ao buscar dossiês para info:", e);
			}

			infoMessage += dossierInfo;

			// Silenciamentos e Restrições
			if (group.mutedCategories && group.mutedCategories.length > 0) {
				infoMessage += `\n*Categorias Silenciadas:* ${group.mutedCategories.join(", ")}\n`;
			}

			if (group.mutedCommands && group.mutedCommands.length > 0) {
				infoMessage += `*Comandos Silenciados:* ${group.mutedCommands.join(", ")}\n`;
			}

			if (group.commandLimits && group.commandLimits.length > 0) {
				infoMessage += `*Limites de Comandos:*\n`;
				for (const cl of group.commandLimits) {
					infoMessage += `- *${cl.command}:* máx ${cl.maxUses}x a cada ${cl.hours}h (${cl.scope || "global"})\n`;
				}
			}

			if (group.ignoredNumbers && group.ignoredNumbers.length > 0) {
				infoMessage += `*Números Ignorados:* ${group.ignoredNumbers.join(", ")}\n`;
			}

			if (group.ignoredUsers && group.ignoredUsers.length > 0) {
				infoMessage += `*Usuários Ignorados:* ${group.ignoredUsers.join(", ")}\n`;
			}

			if (group.warnings && group.warnings.length > 0) {
				infoMessage += `*Membros com Advertências:* ${group.warnings.length}\n`;
			}

			if (group.webhooks && group.webhooks.length > 0) {
				infoMessage += `*Webhooks Ativos:* ${group.webhooks.length}\n`;
			}

			// Apelidos configurados
			if (group.nicks && group.nicks.length > 0) {
				infoMessage += `\n*Apelidos Configurados:* ${group.nicks.map((n) => `${n.apelido} (${n.numero})`).join(", ")}\n`;
			}

			infoMessage += "\n";

			infoMessage += `*Canais Monitorados:*\n`;

			// Twitch
			if (twitchChannels.length > 0) {
				infoMessage += `*Twitch (${twitchChannels.length}):*\n`;

				for (const channel of twitchChannels) {
					infoMessage += `- *${channel.channel}*:\n`;

					if (channel.pausedUntil && new Date(channel.pausedUntil) > new Date()) {
						infoMessage += `  • Status: ⏸️ *PAUSADO* (até ${new Date(channel.pausedUntil).toLocaleString("pt-BR")})\n`;
					}

					// Tipos de mídia configurados para online/offline
					const onlineMedia = formatMediaConfig(channel.onConfig);
					const offlineMedia = formatMediaConfig(channel.offConfig);

					infoMessage += `  • Mídias Online: ${onlineMedia}\n`;
					infoMessage += `  • Mídias Offline: ${offlineMedia}\n`;

					// Configurações adicionais
					infoMessage += `  • Mudar título do grupo: ${channel.changeTitleOnEvent ? "Sim" : "Não"}\n`;

					if (channel.changeTitleOnEvent) {
						if (channel.onlineTitle) {
							infoMessage += `  • Título Online: "${channel.onlineTitle}"\n`;
						}
						if (channel.offlineTitle) {
							infoMessage += `  • Título Offline: "${channel.offlineTitle}"\n`;
						}
					}

					infoMessage += `  • Marcar Todos: ${channel.mentionAllMembers ? "Sim" : "Não"}\n`;
					infoMessage += `  • Usar Thumbnail: ${channel.useThumbnail ? "Sim" : "Não"}\n`;
					infoMessage += `  • Usar IA: ${channel.useAI ? "Sim" : "Não"}\n`;
					infoMessage += `  • Mudar foto do grupo: ${channel.changePhotoOnEvent ? "Sim" : "Não"}\n`;

					if (channel.groupPhotoOnline) {
						infoMessage += `  • Foto de grupo Online: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Online: Thumbnail da live\n`;
					}

					if (channel.groupPhotoOffline) {
						infoMessage += `  • Foto de grupo Offline: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Offline: Restaurar foto anterior\n`;
					}

					infoMessage += `  • Fechar grupo na live: ${channel.closeGroupOnLive ? (channel.closeGroupDuration ? `Sim (${channel.closeGroupDuration}m)` : "Sim") : "Não"}\n`;

					infoMessage += "\n";
				}
			}

			// Kick
			if (kickChannels.length > 0) {
				infoMessage += `*Kick (${kickChannels.length}):*\n`;

				for (const channel of kickChannels) {
					infoMessage += `- *${channel.channel}*:\n`;

					if (channel.pausedUntil && new Date(channel.pausedUntil) > new Date()) {
						infoMessage += `  • Status: ⏸️ *PAUSADO* (até ${new Date(channel.pausedUntil).toLocaleString("pt-BR")})\n`;
					}

					// Tipos de mídia configurados para online/offline
					const onlineMedia = formatMediaConfig(channel.onConfig);
					const offlineMedia = formatMediaConfig(channel.offConfig);

					infoMessage += `  • Mídias Online: ${onlineMedia}\n`;
					infoMessage += `  • Mídias Offline: ${offlineMedia}\n`;

					// Configurações adicionais
					infoMessage += `  • Mudar título do grupo: ${channel.changeTitleOnEvent ? "Sim" : "Não"}\n`;

					if (channel.changeTitleOnEvent) {
						if (channel.onlineTitle) {
							infoMessage += `  • Título Online: "${channel.onlineTitle}"\n`;
						}
						if (channel.offlineTitle) {
							infoMessage += `  • Título Offline: "${channel.offlineTitle}"\n`;
						}
					}

					infoMessage += `  • Usar IA: ${channel.useAI ? "Sim" : "Não"}\n`;
					infoMessage += `  • Mudar foto do grupo: ${channel.changePhotoOnEvent ? "Sim" : "Não"}\n`;

					if (channel.groupPhotoOnline) {
						infoMessage += `  • Foto de grupo Online: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Online: Thumbnail da live\n`;
					}

					if (channel.groupPhotoOffline) {
						infoMessage += `  • Foto de grupo Offline: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Offline: Restaurar foto anterior\n`;
					}

					infoMessage += `  • Fechar grupo na live: ${channel.closeGroupOnLive ? (channel.closeGroupDuration ? `Sim (${channel.closeGroupDuration}m)` : "Sim") : "Não"}\n`;

					infoMessage += "\n";
				}
			}

			// YouTube
			if (youtubeChannels.length > 0) {
				infoMessage += `*YouTube (${youtubeChannels.length}):*\n`;

				for (const channel of youtubeChannels) {
					infoMessage += `- *${channel.channel}*:\n`;

					if (channel.pausedUntil && new Date(channel.pausedUntil) > new Date()) {
						infoMessage += `  • Status: ⏸️ *PAUSADO* (até ${new Date(channel.pausedUntil).toLocaleString("pt-BR")})\n`;
					}

					// Tipos de mídia configurados
					const mediaConfig = formatMediaConfig(channel.onConfig);

					infoMessage += `  • Mídias Notificação: ${mediaConfig}\n`;

					// Configurações adicionais
					infoMessage += `  • Mudar título do grupo: ${channel.changeTitleOnEvent ? "Sim" : "Não"}\n`;

					if (channel.changeTitleOnEvent && channel.onlineTitle) {
						infoMessage += `  • Título Novo Vídeo: "${channel.onlineTitle}"\n`;
					}

					infoMessage += `  • Usar IA: ${channel.useAI ? "Sim" : "Não"}\n`;
					infoMessage += `  • Mudar foto do grupo: ${channel.changePhotoOnEvent ? "Sim" : "Não"}\n`;

					if (channel.groupPhotoOnline) {
						infoMessage += `  • Foto de grupo Online: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Online: Thumbnail da live\n`;
					}

					if (channel.groupPhotoOffline) {
						infoMessage += `  • Foto de grupo Offline: Configurada\n`;
					} else if (channel.changePhotoOnEvent) {
						infoMessage += `  • Foto de grupo Offline: Restaurar foto anterior\n`;
					}

					infoMessage += `  • Fechar grupo na live: ${channel.closeGroupOnLive ? (channel.closeGroupDuration ? `Sim (${channel.closeGroupDuration}m)` : "Sim") : "Não"}\n`;

					infoMessage += "\n";
				}
			}

			// TikTok
			if (tiktokChannels.length > 0) {
				infoMessage += `*TikTok (${tiktokChannels.length}):*\n`;

				for (const channel of tiktokChannels) {
					infoMessage += `- *${channel.channel}*:\n`;

					if (channel.pausedUntil && new Date(channel.pausedUntil) > new Date()) {
						infoMessage += `  • Status: ⏸️ *PAUSADO* (até ${new Date(channel.pausedUntil).toLocaleString("pt-BR")})\n`;
					}

					infoMessage += `  • Notificar vídeos: ${channel.notifyVideos !== false ? "Sim" : "Não"}\n`;
					infoMessage += `  • Notificar lives: ${channel.notifyLives !== false ? "Sim" : "Não"}\n`;
					infoMessage += `  • Mídias Vídeo Novo: ${formatMediaConfig(channel.videoConfig)}\n`;
					infoMessage += `  • Mídias Online: ${formatMediaConfig(channel.onConfig)}\n`;
					infoMessage += `  • Mídias Offline: ${formatMediaConfig(channel.offConfig)}\n`;
					infoMessage += `  • Mudar título do grupo: ${channel.changeTitleOnEvent ? "Sim" : "Não"}\n`;

					if (channel.changeTitleOnEvent) {
						if (channel.onlineTitle) {
							infoMessage += `  • Título Online: "${channel.onlineTitle}"\n`;
						}
						if (channel.offlineTitle) {
							infoMessage += `  • Título Offline: "${channel.offlineTitle}"\n`;
						}
					}

					infoMessage += `  • Usar IA: ${channel.useAI ? "Sim" : "Não"}\n`;
					infoMessage += `  • Mudar foto do grupo: ${channel.changePhotoOnEvent ? "Sim" : "Não"}\n`;
					infoMessage += `  • Fechar grupo na live: ${channel.closeGroupOnLive ? (channel.closeGroupDuration ? `Sim (${channel.closeGroupDuration}m)` : "Sim") : "Não"}\n`;
					infoMessage += "\n";
				}
			}

			if (
				twitchChannels.length === 0 &&
				kickChannels.length === 0 &&
				youtubeChannels.length === 0 &&
				tiktokChannels.length === 0
			) {
				infoMessage += `Nenhum canal configurado. Use !g-twitch-canal, !g-kick-canal, !g-youtube-canal ou !g-tiktok-canal para adicionar.\n\n`;
			}

			// Adiciona informação sobre comandos personalizados
			infoMessage += `*Comandos Personalizados (${activeCommands.length}):*\n`;

			// Lista comandos personalizados com suas informações detalhadas e código das respostas
			const maxCommands = Math.min(1000, activeCommands.length);
			for (let i = 0; i < maxCommands; i++) {
				if (infoMessage.length > 25000) {
					infoMessage += `\n_... e mais ${activeCommands.length - i} comandos (omitidos por limite de tamanho)_\n`;
					break;
				}

				const cmd = activeCommands[i];
				const trigger = `${group.prefix}${cmd.startsWith}`;

				// Monta flags do comando
				const flags = [];
				if (cmd.count) flags.push(`usado ${cmd.count}x`);
				if (cmd.adminOnly) flags.push("admin");
				if (cmd.replyInPvivate || cmd.replyInPrivate) flags.push("PV");
				if (cmd.sendAll) flags.push("envia todas");
				if (cmd.reply === false) flags.push("sem citação");
				if (cmd.cooldown) flags.push(`cd: ${cmd.cooldown}s`);
				if (cmd.reactions?.before || cmd.reactions?.after) {
					flags.push(`reações: ${cmd.reactions.before || "-"}/${cmd.reactions.after || "-"}`);
				}
				if (cmd.allowedTimes?.start && cmd.allowedTimes?.end) {
					flags.push(`horário: ${cmd.allowedTimes.start}-${cmd.allowedTimes.end}`);
				}
				if (cmd.allowedTimes?.daysOfWeek && cmd.allowedTimes.daysOfWeek.length > 0) {
					flags.push(`dias: [${cmd.allowedTimes.daysOfWeek.join(", ")}]`);
				}

				const flagsStr = flags.length > 0 ? ` _(${flags.join(", ")})_` : "";
				infoMessage += `- *${trigger}*${flagsStr}:\n`;

				if (cmd.responses && cmd.responses.length > 0) {
					for (let rIdx = 0; rIdx < cmd.responses.length; rIdx++) {
						const resp = cmd.responses[rIdx];
						const respLabel = cmd.responses.length > 1 ? `  _Resposta ${rIdx + 1}:_\n` : "";
						// Envolve em bloco de código para exibir exatamente o código/variáveis do comando
						infoMessage += `${respLabel}\`\`\`\n${resp}\n\`\`\`\n`;
					}
				} else {
					infoMessage += `  _Sem respostas configuradas_\n`;
				}
			}

			// Indica se existem mais comandos
			if (activeCommands.length > maxCommands) {
				infoMessage += `_... e mais ${activeCommands.length - maxCommands} comandos_\n`;
			}

			infoMessage += `\n*Armazenamento:*\n`;
			infoMessage += `- *Arquivos:* ${filesInfo.totalFiles} arquivos\n`;
			infoMessage += `- *Espaço usado:* ${formatSize(filesInfo.totalSize)}\n\n`;

			return new ReturnMessage({
				chatId: group.id,
				content: infoMessage
			});
		} catch (error) {
			this.logger.error("Erro ao mostrar informações do grupo:", error);
			return new ReturnMessage({
				chatId: group.id,
				content: "Erro ao recuperar informações do grupo. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Carrega o banco de dados de arquivos
	 * @returns {Promise<Object>} Banco de dados de arquivos
	 */
	async loadFilesDB() {
		try {
			const FILES_DB_FILE = "files-db.json";
			return await this.database.loadJSON(path.join(this.database.databasePath, FILES_DB_FILE));
		} catch (error) {
			this.logger.error("Erro ao carregar banco de dados de arquivos:", error);
			return null;
		}
	}

	/**
	 * Verifica se o bot é admin no grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Objet} group - grupo
	 * @returns {Promise<boolean>} - Se o bot é admin
	 */
	async isBotAdmin(bot, group) {
		try {
			const chat = await bot.client.getChatById(group.id);

			return await this.adminUtils.isAdmin(bot.phoneNumber, group, chat, bot, false);
		} catch (error) {
			this.logger.warn(
				`Erro ao verificar se o bot é admin em ${group?.id}: ${error?.message || error}. Tentando fallback...`
			);
			try {
				return await this.adminUtils.isAdmin(bot.phoneNumber, group, null, bot, false);
			} catch (fallbackError) {
				return false;
			}
		}
	}

	/**
	 * Adiciona ou remove uma palavra do filtro
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterWord(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é admin para filtros efetivos
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		if (args.length === 0) {
			// Mostra lista de palavras filtradas atual
			const wordFilters =
				group.filters && group.filters.words && group.filters.words.length > 0
					? group.filters.words.join(", ")
					: "Nenhuma palavra filtrada";

			return new ReturnMessage({
				chatId: group.id,
				content: `*Palavras filtradas atualmente:*\n${wordFilters}\n\nPara adicionar ou remover uma palavra do filtro, use: !g-filtro-palavra <palavra ou frase>`
			});
		}

		// Inicializa filtros se não existirem
		if (!group.filters) {
			group.filters = {};
		}

		if (!group.filters.words || !Array.isArray(group.filters.words)) {
			group.filters.words = [];
		}

		// Junta todos os argumentos como uma única frase
		const word = args.join(" ").toLowerCase();

		// Verifica se a palavra já está no filtro
		const index = group.filters.words.findIndex((w) => w.toLowerCase() === word);

		if (index !== -1) {
			// Remove a palavra
			group.filters.words.splice(index, 1);
			await this.database.saveGroup(group);

			// Mostra lista atualizada
			const wordFilters =
				group.filters.words.length > 0
					? group.filters.words.join(", ")
					: "Nenhuma palavra filtrada";

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Palavra removida do filtro: "${word}"\n\n*Palavras filtradas atualmente:*\n${wordFilters}`
			});
		} else {
			// Adiciona a palavra
			group.filters.words.push(word);
			await this.database.saveGroup(group);

			// Mostra lista atualizada
			const wordFilters =
				group.filters.words.length > 0
					? group.filters.words.join(", ")
					: "Nenhuma palavra filtrada";

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Palavra adicionada ao filtro: "${word}"\n\n*Palavras filtradas atualmente:*\n${wordFilters}`
			});
		}
	}

	/**
	 * Adiciona ou remove uma expressão regular (regex) do filtro
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterRegex(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.group,
				content: "❌ Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é admin para filtros efetivos
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		// Inicializa filtros se não existirem
		if (!group.filters) {
			group.filters = {};
		}

		if (!group.filters.regexes || !Array.isArray(group.filters.regexes)) {
			group.filters.regexes = [];
		}

		if (args.length === 0) {
			// Mostra lista de regexes filtrados atualmente
			const regexFilters =
				group.filters.regexes.length > 0
					? group.filters.regexes.map((r) => `• \`${r}\``).join("\n")
					: "Nenhum regex filtrado";

			return new ReturnMessage({
				chatId: group.id,
				content: `*Expressões regulares (regex) filtradas atualmente:*\n${regexFilters}\n\nPara adicionar ou remover um regex do filtro, use: !g-filtro-regex <expressão regular>\nExemplo: \`!g-filtro-regex \\b(palavra1|palavra2)\\b\` ou \`!g-filtro-regex /padrão/i\``
			});
		}

		const pattern = args.join(" ").trim();

		// Verifica se o regex já está no filtro (para remoção)
		const index = group.filters.regexes.findIndex((r) => r === pattern);

		if (index !== -1) {
			// Remove o regex
			group.filters.regexes.splice(index, 1);
			await this.database.saveGroup(group);

			const regexFilters =
				group.filters.regexes.length > 0
					? group.filters.regexes.map((r) => `• \`${r}\``).join("\n")
					: "Nenhum regex filtrado";

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Regex removido do filtro: \`${pattern}\`\n\n*Regex filtrados atualmente:*\n${regexFilters}`
			});
		} else {
			// Valida o regex antes de adicionar
			const validation = validateRegexFilter(pattern);
			if (!validation.valid) {
				return new ReturnMessage({
					chatId: group.id,
					content: `⚠️ Não foi possível adicionar o regex:\n${validation.error}`
				});
			}

			// Adiciona o regex
			group.filters.regexes.push(pattern);
			await this.database.saveGroup(group);

			const regexFilters =
				group.filters.regexes.length > 0
					? group.filters.regexes.map((r) => `• \`${r}\``).join("\n")
					: "Nenhum regex filtrado";

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Regex adicionado ao filtro: \`${pattern}\`\n\n*Regex filtrados atualmente:*\n${regexFilters}`
			});
		}
	}

	/**
	 * Configura ou lista palavras/frases monitoradas no grupo
	 */
	async monitorarWord(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const service = GroupMonitoringService.getInstance();
		const targetChat = message.group ?? group.id;

		if (args.length === 0) {
			const rules = await service.getRules(group.id);
			return new ReturnMessage({
				chatId: targetChat,
				content: `ℹ️ *Monitoramento de Palavras e Frases*\nPermite monitorar palavras ou frases nas mensagens do grupo. Quando detectado, o bot grava a mensagem, 5 mensagens antes e 5 mensagens depois para conferência.\n\n*Uso:*\n• \`!g-monitorar <palavra ou frase>\`: Adiciona palavra/frase (mínimo 5 caracteres)\n• \`!g-monitorar-regex <regex>\`: Adiciona expressão regular\n• \`!g-monitorar-del <id>\`: Remove uma regra pelo número\n• \`!g-monitorar-ver\`: Visualiza ocorrências capturadas\n\n📌 *Regras ativas no grupo (${rules.length}/15):*\n${service.formatRuleList(rules)}`
			});
		}

		const word = args.join(" ").trim();
		try {
			const updatedRules = await service.addWordRule(group.id, word, message.author);
			return new ReturnMessage({
				chatId: targetChat,
				content: `✅ Palavra/frase adicionada ao monitoramento: "${word}"\n\n📌 *Regras ativas no grupo (${updatedRules.length}/15):*\n${service.formatRuleList(updatedRules)}`
			});
		} catch (error) {
			const currentRules = await service.getRules(group.id);
			return new ReturnMessage({
				chatId: targetChat,
				content: `⚠️ Não foi possível adicionar a regra:\n${error.message}\n\n📌 *Regras ativas no grupo (${currentRules.length}/15):*\n${service.formatRuleList(currentRules)}`
			});
		}
	}

	/**
	 * Configura ou lista expressões regulares (regex) monitoradas no grupo
	 */
	async monitorarRegex(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const service = GroupMonitoringService.getInstance();
		const targetChat = message.group ?? group.id;

		if (args.length === 0) {
			const rules = await service.getRules(group.id);
			return new ReturnMessage({
				chatId: targetChat,
				content: `ℹ️ *Monitoramento por Expressão Regular (Regex)*\nPermite monitorar padrões regex nas mensagens do grupo. Quando detectado, o bot grava a mensagem, 5 mensagens antes e 5 depois.\n\n*Uso:*\n• \`!g-monitorar-regex <regex>\`: Adiciona regex (ex: \`\\b(cassino|aposta)\\b\` ou \`/padrão/i\`)\n• \`!g-monitorar-del <id>\`: Remove uma regra pelo número\n• \`!g-monitorar-ver\`: Visualiza ocorrências capturadas\n\n📌 *Regras ativas no grupo (${rules.length}/15):*\n${service.formatRuleList(rules)}`
			});
		}

		const pattern = args.join(" ").trim();
		try {
			const updatedRules = await service.addRegexRule(group.id, pattern, message.author);
			return new ReturnMessage({
				chatId: targetChat,
				content: `✅ Expressão regular (regex) adicionada ao monitoramento: \`${pattern}\`\n\n📌 *Regras ativas no grupo (${updatedRules.length}/15):*\n${service.formatRuleList(updatedRules)}`
			});
		} catch (error) {
			const currentRules = await service.getRules(group.id);
			return new ReturnMessage({
				chatId: targetChat,
				content: `⚠️ Não foi possível adicionar o regex:\n${error.message}\n\n📌 *Regras ativas no grupo (${currentRules.length}/15):*\n${service.formatRuleList(currentRules)}`
			});
		}
	}

	/**
	 * Remove regra de monitoramento por ID
	 */
	async monitorarDelete(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const service = GroupMonitoringService.getInstance();
		const targetChat = message.group ?? group.id;
		const rules = await service.getRules(group.id);

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: targetChat,
				content: `ℹ️ *Remover Regra de Monitoramento*\nEnvie \`!g-monitorar-del <número>\` com o número da regra que deseja remover.\n\n📌 *Regras ativas no grupo (${rules.length}/15):*\n${service.formatRuleList(rules)}`
			});
		}

		try {
			const { deletedRule, updatedRules } = await service.deleteRule(group.id, args[0]);
			const typeLabel = deletedRule.type === "regex" ? "Regex" : "Palavra";
			const displayPattern =
				deletedRule.type === "regex" ? `\`${deletedRule.pattern}\`` : `"${deletedRule.pattern}"`;
			return new ReturnMessage({
				chatId: targetChat,
				content: `✅ Regra removida com sucesso: [${typeLabel}] ${displayPattern}\n\n📌 *Regras ativas no grupo (${updatedRules.length}/15):*\n${service.formatRuleList(updatedRules)}`
			});
		} catch (error) {
			return new ReturnMessage({
				chatId: targetChat,
				content: `⚠️ Não foi possível remover a regra:\n${error.message}\n\n📌 *Regras ativas no grupo (${rules.length}/15):*\n${service.formatRuleList(rules)}`
			});
		}
	}

	/**
	 * Lista ocorrências de monitoramento capturadas ou marca como lidas
	 */
	async monitorarVer(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const service = GroupMonitoringService.getInstance();
		const targetChat = message.group ?? group.id;

		const header =
			"📋 *Ocorrências de Monitoramento:*\nPara marcar todos como lido, envie:\n!g-monitorar-ver lidos\n\nOu para marcar apenas um específico:\n!g-monitorar-ver 3";

		const firstArg = (args[0] || "").toLowerCase().trim();

		// Marcar todos como lidos
		if (firstArg === "lidos" || firstArg === "lido" || firstArg === "todos") {
			const count = await service.markAllAsRead(group.id);
			return new ReturnMessage({
				chatId: targetChat,
				content: `${header}\n────────────────────────────\n✅ Todas as ocorrências (${count}) foram marcadas como lidas!`
			});
		}

		// Marcar um específico
		if (args.length > 0 && !isNaN(parseInt(firstArg, 10))) {
			try {
				const marked = await service.markAsRead(group.id, firstArg);
				const typeLabel = marked.rule_type === "regex" ? "Regex" : "Palavra";
				return new ReturnMessage({
					chatId: targetChat,
					content: `${header}\n────────────────────────────\n✅ Ocorrência #${firstArg} ([${typeLabel}] "${marked.pattern}") marcada como lida!`
				});
			} catch (error) {
				return new ReturnMessage({
					chatId: targetChat,
					content: `${header}\n────────────────────────────\n⚠️ ${error.message}`
				});
			}
		}

		// Listagem das ocorrências não lidas
		const occurrences = await service.getOccurrences(group.id, { unreadOnly: true, limit: 10 });
		if (occurrences.length === 0) {
			return new ReturnMessage({
				chatId: targetChat,
				content: `${header}\n────────────────────────────\n✅ Nenhuma ocorrência não lida no momento.`
			});
		}

		const formattedList = occurrences
			.map((occ, idx) => {
				const typeLabel = occ.rule_type === "regex" ? "Regex" : "Palavra";
				const lines = [];
				lines.push(`📌 *Ocorrência #${idx + 1}* ([${typeLabel}] "${occ.pattern}"):`);
				if (occ.before_messages && occ.before_messages.length > 0) {
					lines.push(occ.before_messages.join("\n"));
				}
				lines.push(`👉 *${occ.trigger_message}*`);
				if (occ.after_messages && occ.after_messages.length > 0) {
					lines.push(occ.after_messages.join("\n"));
				}
				return lines.join("\n");
			})
			.join("\n\n────────────────────────────\n\n");

		return new ReturnMessage({
			chatId: targetChat,
			content: `${header}\n────────────────────────────\n\n${formattedList}`
		});
	}

	/**
	 * Ativa ou desativa filtro de links
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterLinks(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é admin para filtros efetivos
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		// Inicializa filtros se não existirem
		if (!group.filters) {
			group.filters = {};
		}

		// Alterna estado do filtro
		group.filters.links = !group.filters.links;
		await this.database.saveGroup(group);

		if (group.filters.links) {
			let content =
				"✅ *Filtro de links ativado!* Mensagens contendo links serão apagadas automaticamente.\n\n";
			content += "💡 *Deseja personalizar quais links são permitidos?*\n";
			content +=
				"• *!g-filtro-permitirLink <dominio>* - Permite domínios específicos (ex: `!g-filtro-permitirLink *youtube*` ou `terra.com.br`)\n";
			content +=
				"• *!g-filtro-linksConfiaveis* - Libera sites confiáveis (YouTube, Google, OLX, Mercado Livre, Facebook, Instagram)\n";
			content +=
				"• *!g-filtro-permitirAdm* - Permite que administradores enviem links livremente sem serem filtrados";

			if (group.filters.allowedLinks && group.filters.allowedLinks.length > 0) {
				content += `\n\n📌 *Links permitidos atualmente (${group.filters.allowedLinks.length}):*\n${group.filters.allowedLinks.join(", ")}`;
			}

			return new ReturnMessage({
				chatId: group.id,
				content
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: "❌ Filtro de links desativado. Mensagens contendo links não serão mais filtradas."
			});
		}
	}

	/**
	 * Habilita ou desabilita a filtragem de mensagens enviadas por administradores do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterAllowAdmins(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		if (!group.filters) {
			group.filters = {};
		}

		group.filters.allowAdmins = !group.filters.allowAdmins;
		await this.database.saveGroup(group);

		if (group.filters.allowAdmins) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"✅ *Isenção para administradores ativada!*\n\nMensagens enviadas por administradores do grupo ou admins adicionais *não serão mais apagadas* por filtros (palavras, links, pessoas ou NSFW)."
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"❌ *Isenção para administradores desativada!*\n\nMensagens de todos os membros, inclusive administradores, serão filtradas normalmente."
			});
		}
	}

	/**
	 * Normaliza de forma inteligente um domínio ou padrão para links permitidos
	 * @param {string} input - Domínio, URL ou wildcard
	 * @returns {{ pattern: string, extractedFromUrl: boolean }}
	 */
	_normalizeLinkPattern(input) {
		if (!input) return { pattern: "", extractedFromUrl: false };
		let raw = input.trim();

		// Se contém wildcard '*', mantém o padrão
		if (raw.includes("*")) {
			return { pattern: raw.toLowerCase(), extractedFromUrl: false };
		}

		const extractedFromUrl = false;
		if (/^(https?:\/\/|www\.)/i.test(raw)) {
			try {
				const formatted = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw) ? raw : `http://${raw}`;
				const parsed = new URL(formatted);
				let host = parsed.hostname.toLowerCase();
				if (host.startsWith("www.")) {
					host = host.substring(4);
				}
				return { pattern: host, extractedFromUrl: true };
			} catch {
				// Fallback
			}
		}

		// Remove protocolo se houver
		raw = raw.replace(/^https?:\/\//i, "");
		// Remove query string e hash
		raw = raw.split(/[?#]/)[0];
		if (raw.toLowerCase().startsWith("www.")) {
			raw = raw.substring(4);
		}
		raw = raw.replace(/\/+$/, "");

		return { pattern: raw.toLowerCase(), extractedFromUrl };
	}

	/**
	 * Permite ao usuário adicionar, remover ou listar domínios/padrões permitidos no filtro de links
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterAllowLink(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		if (!group.filters) {
			group.filters = {};
		}
		if (!Array.isArray(group.filters.allowedLinks)) {
			group.filters.allowedLinks = [];
		}

		// Se usado sem argumentos: exibe a lista atual e ajuda
		if (args.length === 0) {
			const linksList =
				group.filters.allowedLinks.length > 0
					? group.filters.allowedLinks.map((l) => `• ${l}`).join("\n")
					: "_Nenhum link ou domínio permitido cadastrado_";

			let helpContent = `🔗 *Links e Domínios Permitidos Atualmente:*\n${linksList}\n\n`;
			helpContent += `*Como usar este comando:*\n`;
			helpContent += `• *!g-filtro-permitirLink <dominio>* - Adiciona ou remove um domínio (Ex: \`!g-filtro-permitirLink terra.com.br\`)\n`;
			helpContent += `• *!g-filtro-permitirLink *palavra** - Suporta wildcard (Ex: \`!g-filtro-permitirLink *youtube*\` ou \`*.google.com\`)\n`;
			helpContent += `• *!g-filtro-linksConfiaveis* - Adiciona os principais sites confiáveis automaticamente\n`;
			helpContent += `• *!g-filtro-permitirLink limpar* - Remove todos os links permitidos da lista`;

			if (!group.filters.links) {
				helpContent += `\n\n💡 *Aviso:* O filtro de links está desativado no momento. Use *!g-filtro-links* para ativá-lo.`;
			}

			return new ReturnMessage({
				chatId: group.id,
				content: helpContent
			});
		}

		const actionOrDomain = args.join(" ").trim();

		// Ação limpar / reset
		if (actionOrDomain.toLowerCase() === "limpar" || actionOrDomain.toLowerCase() === "reset") {
			group.filters.allowedLinks = [];
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					"🗑️ *Lista de links permitidos limpa com sucesso!*\n\nAgora todas as mensagens com links serão bloqueadas se o filtro de links estiver ativo."
			});
		}

		const { pattern, extractedFromUrl } = this._normalizeLinkPattern(actionOrDomain);

		if (!pattern) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ Domínio ou padrão inválido. Exemplo de uso: *!g-filtro-permitirLink terra.com.br*"
			});
		}

		const existingIndex = group.filters.allowedLinks.findIndex(
			(l) => l.toLowerCase() === pattern.toLowerCase()
		);

		let retornoMsg = "";
		if (existingIndex !== -1) {
			// Remove
			group.filters.allowedLinks.splice(existingIndex, 1);
			await this.database.saveGroup(group);
			retornoMsg = `➖ *Domínio/padrão removido dos permitidos:* \`${pattern}\``;
		} else {
			// Adiciona
			group.filters.allowedLinks.push(pattern);
			await this.database.saveGroup(group);
			retornoMsg = `➕ *Domínio/padrão adicionado aos permitidos:* \`${pattern}\``;
			if (extractedFromUrl) {
				retornoMsg += ` _(extraído automaticamente da URL informada)_`;
			}
		}

		const updatedList =
			group.filters.allowedLinks.length > 0
				? group.filters.allowedLinks.join(", ")
				: "_Nenhum link permitido no momento_";

		retornoMsg += `\n\n📌 *Links permitidos atualmente (${group.filters.allowedLinks.length}):*\n${updatedList}`;

		if (!group.filters.links) {
			retornoMsg += `\n\n💡 *Dica:* O filtro de links está desligado. Ative-o com *!g-filtro-links* para começar a filtrar.`;
		}

		return new ReturnMessage({
			chatId: group.id,
			content: retornoMsg
		});
	}

	/**
	 * Adiciona ou remove os principais sites confiáveis à lista de links permitidos
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterTrustedLinks(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		if (!group.filters) {
			group.filters = {};
		}
		if (!Array.isArray(group.filters.allowedLinks)) {
			group.filters.allowedLinks = [];
		}

		const TRUSTED_DOMAINS = [
			"youtube.com",
			"youtu.be",
			"google.com",
			"google.com.br",
			"goo.gl",
			"olx.com.br",
			"mercadolivre.com.br",
			"mercadolivre.com",
			"mercadopago.com.br",
			"mercadopago.com",
			"facebook.com",
			"fb.watch",
			"fb.me",
			"instagram.com",
			"x.com",
			"twitter.com",
			"t.co",
			"tiktok.com",
			"vm.tiktok.com",
			"amazon.com.br",
			"amazon.com",
			"amzn.to",
			"shopee.com.br",
			"shopee.com",
			"pinterest.com",
			"pin.it",
			"reddit.com",
			"redd.it",
			"linkedin.com",
			"lnkd.in",
			"github.com",
			"twitch.tv",
			"spotify.com",
			"spoti.fi"
		];

		const isRemove = args.length > 0 && args[0].toLowerCase() === "remover";

		if (isRemove) {
			const initialCount = group.filters.allowedLinks.length;
			group.filters.allowedLinks = group.filters.allowedLinks.filter(
				(link) => !TRUSTED_DOMAINS.includes(link.toLowerCase())
			);
			await this.database.saveGroup(group);

			const removedCount = initialCount - group.filters.allowedLinks.length;
			const updatedList =
				group.filters.allowedLinks.length > 0
					? group.filters.allowedLinks.join(", ")
					: "_Nenhum link permitido no momento_";

			return new ReturnMessage({
				chatId: group.id,
				content: `🗑️ *${removedCount} sites confiáveis foram removidos dos links permitidos.*\n\n📌 *Links permitidos atualmente (${group.filters.allowedLinks.length}):*\n${updatedList}`
			});
		}

		// Adiciona os que ainda não estiverem na lista
		const newlyAdded = [];
		for (const domain of TRUSTED_DOMAINS) {
			if (!group.filters.allowedLinks.some((l) => l.toLowerCase() === domain.toLowerCase())) {
				group.filters.allowedLinks.push(domain);
				newlyAdded.push(domain);
			}
		}

		await this.database.saveGroup(group);

		let retorno = "";
		if (newlyAdded.length > 0) {
			retorno += `✅ *Sites confiáveis adicionados aos links permitidos:*\n`;
			retorno += `• YouTube (\`youtube.com\`, \`youtu.be\`)\n`;
			retorno += `• Google (\`google.com\`, \`google.com.br\`, \`goo.gl\`)\n`;
			retorno += `• Twitter / X (\`x.com\`, \`twitter.com\`, \`t.co\`)\n`;
			retorno += `• Instagram (\`instagram.com\`) & Facebook (\`facebook.com\`, \`fb.watch\`)\n`;
			retorno += `• TikTok (\`tiktok.com\`, \`vm.tiktok.com\`)\n`;
			retorno += `• Mercado Livre / Pago (\`mercadolivre.com.br\`, \`mercadopago.com.br\`)\n`;
			retorno += `• OLX (\`olx.com.br\`), Amazon (\`amazon.com.br\`), Shopee (\`shopee.com.br\`)\n`;
			retorno += `• GitHub, Reddit, LinkedIn, Twitch, Spotify, Pinterest`;
		} else {
			retorno += `ℹ️ *Todos os sites confiáveis já estavam na lista de links permitidos!*`;
		}

		retorno += `\n\n📌 *Total de links permitidos:* ${group.filters.allowedLinks.length} domínios/padrões`;
		retorno += `\n\n💡 Para remover os sites confiáveis da lista, use: *!g-filtro-linksConfiaveis remover*`;

		if (!group.filters.links) {
			retorno += `\n\n💡 *Aviso:* O filtro de links está desativado no momento. Use *!g-filtro-links* para ativá-lo.`;
		}

		return new ReturnMessage({
			chatId: group.id,
			content: retorno
		});
	}

	/**
	 * Adiciona ou remove uma pessoa do filtro
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterPerson(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é admin para filtros efetivos
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		// Inicializa filtros se não existirem
		if (!group.filters) {
			group.filters = {};
		}

		if (!group.filters.people || !Array.isArray(group.filters.people)) {
			group.filters.people = [];
		}

		// this.logger.debug(`[filtroPesosa] `, { message });

		const pessoasIgnorar = message.mentions ?? [];

		if (pessoasIgnorar.length === 0) {
			// Mostra lista de pessoas filtradas
			const personFilters =
				group.filters.people.length > 0
					? group.filters.people.join(", ")
					: "Nenhuma pessoa filtrada";

			return new ReturnMessage({
				chatId: group.id,
				content: `*Pessoas filtradas atualmente:*\n${personFilters}\n\nPara adicionar ou remover uma pessoa do filtro, use: !g-filtro-pessoa @MarcarPessoa`
			});
		}

		let msgRetorno = "";
		for (let numero of pessoasIgnorar) {
			numero = numero.split("@")[0];
			// Verifica se o número já está no filtro
			const index = group.filters.people.indexOf(numero);

			if (index !== -1) {
				// Remove o número
				group.filters.people.splice(index, 1);
				msgRetorno += `➖ Pessoa removida ao filtro: ${numero}`;
			} else {
				group.filters.people.push(numero);
				msgRetorno += `➕ Pessoa adicionada ao filtro: ${numero}`;
			}
		}

		await this.database.saveGroup(group);
		// Mostra lista atualizada
		const personFilters =
			group.filters.people.length > 0 ? group.filters.people.join(", ") : "Nenhuma pessoa filtrada";

		return new ReturnMessage({
			chatId: group.id,
			content: `${msgRetorno}\n*Pessoas filtradas atualmente:*\n${personFilters}`
		});
	}

	/**
	 * Ativa/desativa ou define a intensidade (0-100) do filtro de conteúdo NSFW
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async filterNSFW(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é admin para filtros efetivos
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			await bot.sendMessage(
				group.id,
				"⚠️ Atenção: O bot não é administrador do grupo. Ele não poderá apagar mensagens filtradas. Para usar filtros efetivamente, adicione o bot como administrador."
			);
		}

		// Inicializa filtros se não existirem
		if (!group.filters) {
			group.filters = {};
		}

		const defaultThreshold = NSFWPredict.getInstance().getThreshold();
		const calcIntensityFromThreshold = (t) => {
			const intensity = Math.round(((0.95 - t) / 0.75) * 100);
			return Math.max(0, Math.min(100, intensity));
		};
		const calcThresholdFromIntensity = (intensity) => {
			const clamped = Math.max(0, Math.min(100, intensity));
			return parseFloat((0.95 - (clamped / 100) * 0.75).toFixed(4));
		};

		const defaultIntensity = calcIntensityFromThreshold(defaultThreshold);
		const firstArg = args && args[0] ? String(args[0]).trim() : "";

		// Se o argumento for para desativar explicitamente
		if (firstArg.toLowerCase() === "off" || firstArg.toLowerCase() === "desativar") {
			group.filters.nsfw = false;
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content:
					"❌ Filtro de conteúdo NSFW desativado. Imagens e vídeos não serão filtrados para conteúdo adulto."
			});
		}

		// Se foi fornecido um valor numérico de intensidade (0 a 100)
		if (firstArg !== "") {
			const num = parseFloat(firstArg);
			if (isNaN(num) || num < 0 || num > 100) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						"⚠️ Valor inválido! Por favor, informe um número de 0 a 100 para a intensidade de detecção (Ex: *!g-filtro-nsfw 30*)."
				});
			}

			const intensity = Math.round(num);
			const threshold = calcThresholdFromIntensity(intensity);

			group.filters.nsfw = true;
			group.filters.nsfwIntensity = intensity;
			group.filters.nsfwThreshold = threshold;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Intensidade de detecção ${intensity}%\n` +
					"> Se estiver apagando coisas que não são NSFW, diminua o valor. Se não estiver apagando NSFW o suficiente, aumente o valor"
			});
		}

		// Sem argumentos: ativa/desativa alternadamente
		group.filters.nsfw = !group.filters.nsfw;

		if (group.filters.nsfw) {
			if (
				group.filters.nsfwThreshold === undefined ||
				group.filters.nsfwThreshold === null ||
				isNaN(group.filters.nsfwThreshold)
			) {
				group.filters.nsfwThreshold = defaultThreshold;
				group.filters.nsfwIntensity = defaultIntensity;
			}
			await this.database.saveGroup(group);

			const currentIntensity =
				group.filters.nsfwIntensity !== undefined
					? group.filters.nsfwIntensity
					: calcIntensityFromThreshold(group.filters.nsfwThreshold);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`✅ Filtro de conteúdo NSFW ativado.\n\n` +
					`Intensidade de detecção ${currentIntensity}%\n` +
					"> Se estiver apagando coisas que não são NSFW, diminua o valor. Se não estiver apagando NSFW o suficiente, aumente o valor"
			});
		} else {
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content:
					"❌ Filtro de conteúdo NSFW desativado. Imagens e vídeos não serão filtrados para conteúdo adulto."
			});
		}
	}

	/**
	 * Define uma personalidade customizada para os comandos de IA
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setPersonalidadeIA(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.customAIPrompt) {
			group.customAIPrompt = "";
		}

		if (args.length === 0) {
			// Zera mensagem
			group.customAIPrompt = "";
		} else {
			let newPrompt = args.join(" ").slice(0, 1500);
			if (typeof newPrompt.isWellFormed === "function" && !newPrompt.isWellFormed()) {
				newPrompt = newPrompt
					.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "")
					.toWellFormed();
			}
			group.customAIPrompt = newPrompt;
		}

		// Desativa personalidade dinâmica ao definir manualmente
		group.dinamicPersonality = false;
		await this.database.saveGroup(group);

		const avisoDinamica =
			"\n\n🔒 _Personalidade dinâmica desativada para manter sua configuração manual. Use !g-personalidadeDinamica para reativar._";

		if (group.customAIPrompt.length > 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: `✅🤖 Personalidade IA definida como: \`${group.customAIPrompt}\`${avisoDinamica}`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌🤖 A personalidade IA foi removida, usando padrão.${avisoDinamica}`
			});
		}
	}

	/**
	 * Alterna a personalidade dinâmica da IA no grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async togglePersonalidadeDinamica(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		group.dinamicPersonality =
			group.dinamicPersonality === undefined ? false : !group.dinamicPersonality;
		await this.database.saveGroup(group);

		if (group.dinamicPersonality) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"✅🤖 *Personalidade Dinâmica ATIVADA!*\nA Ravena agora irá atualizar e adaptar sua personalidade periodicamente com base nas conversas, gírias e cultura observadas no grupo."
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"🔒🤖 *Personalidade Dinâmica DESATIVADA!*\nA personalidade atual da Ravena neste grupo foi congelada e não mudará mais automaticamente."
			});
		}
	}

	/**
	 * Define reação 'depois' personalizada para um comando
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setReaction(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 2) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça um nome de comando e emoji. Exemplo: !g-cmd-react sticker 🎯"
			});
		}

		const commandName = args[0];
		const emoji = args[1];

		// Verifica se é um comando personalizado
		const customCommands = await this.database.getCustomCommands(group.id);
		const customCommand = customCommands.find(
			(cmd) => cmd.startsWith === commandName && !cmd.deleted
		);

		if (customCommand) {
			// Inicializa reações se necessário
			if (!customCommand.reactions) {
				customCommand.reactions = {
					after: emoji,
					error: "❌"
				};
			} else {
				customCommand.reactions.after = emoji;
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, customCommand);

			// Limpa cache de comandos para garantir que o comando atualizado seja carregado
			this.database.clearCache(`commands:${group.id}`);

			// Recarrega comandos
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Definida reação 'depois' de '${commandName}' para ${emoji}`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
		});
	}

	/**
	 * Define reação 'antes' personalizada para um comando
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setStartReaction(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 2) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça um nome de comando e emoji. Exemplo: !g-cmd-startReact sticker 🎯"
			});
		}

		const commandName = args[0];
		const emoji = args[1];

		// Verifica se é um comando personalizado
		const customCommands = await this.database.getCustomCommands(group.id);
		const customCommand = customCommands.find(
			(cmd) => cmd.startsWith === commandName && !cmd.deleted
		);

		if (customCommand) {
			// Inicializa reações se necessário
			if (!customCommand.reactions) {
				customCommand.reactions = {
					before: emoji,
					error: "❌"
				};
			} else {
				customCommand.reactions.before = emoji;
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, customCommand);

			// Limpa cache de comandos para garantir que o comando atualizado seja carregado
			this.database.clearCache(`commands:${group.id}`);

			// Recarrega comandos
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Definida reação 'antes' de '${commandName}' para ${emoji}`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
		});
	}

	/**
	 * Define o cooldown personalizado de um comando
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdCooldown(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 2) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça um nome de comando e o cooldown em segundos. Exemplo: !g-cmd-cd sticker 30"
			});
		}

		const commandName = args[0];
		const cooldownRaw = parseInt(args[1]);

		if (isNaN(cooldownRaw)) {
			return new ReturnMessage({
				chatId: group.id,
				content: "O cooldown deve ser um número (em segundos). Exemplo: !g-cmd-cd sticker 30"
			});
		}

		// Respeita o mínimo (1 segundo) e o máximo (60000 segundos ~16,6h)
		const MIN_COOLDOWN = 1;
		const MAX_COOLDOWN = 60000;
		let cooldown = cooldownRaw;
		let textoAjuste = "";

		if (cooldown <= 0) {
			cooldown = 0;
			textoAjuste = " (cooldown removido)";
		} else if (cooldown < MIN_COOLDOWN) {
			cooldown = MIN_COOLDOWN;
			textoAjuste = ` (mínimo: ${MIN_COOLDOWN}s)`;
		} else if (cooldown > MAX_COOLDOWN) {
			cooldown = MAX_COOLDOWN;
			textoAjuste = ` (máximo: ${MAX_COOLDOWN}s)`;
		}

		// Verifica se é um comando personalizado
		const customCommands = await this.database.getCustomCommands(group.id);
		const customCommand = customCommands.find(
			(cmd) => cmd.startsWith === commandName && !cmd.deleted
		);

		if (customCommand) {
			customCommand.cooldown = cooldown;

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, customCommand);

			// Limpa cache de comandos para garantir que o comando atualizado seja carregado
			this.database.clearCache(`commands:${group.id}`);

			// Recarrega comandos
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			const msgCooldown =
				cooldown === 0
					? `Cooldown do comando '${commandName}' removido${textoAjuste}.`
					: `Cooldown do comando '${commandName}' definido para ${cooldown} segundo(s)${textoAjuste}.`;

			return new ReturnMessage({
				chatId: group.id,
				content: `🕐 ${msgCooldown}`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
		});
	}

	/**
	 * Alterna conversão automática de voz para texto em mensagens de voz em um grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleAutoStt(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Alterna a configuração de auto-STT
		group.autoStt = !group.autoStt;

		// Atualiza grupo no banco de dados
		await this.database.saveGroup(group);

		// Envia mensagem de confirmação
		const statusMsg = group.autoStt
			? "Conversão automática de voz para texto agora está *ativada* para este grupo."
			: "Conversão automática de voz para texto agora está *desativada* para este grupo.";

		return new ReturnMessage({
			chatId: group.id,
			content: statusMsg
		});
	}

	/**
	 * Alterna a notificação automática quando o grupo é fechado
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem recebida
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<ReturnMessage>}
	 */
	async toggleNotificaGrupoFechado(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		group.notificaGrupoFechado = !group.notificaGrupoFechado;
		await this.database.saveGroup(group);

		const statusMsg = group.notificaGrupoFechado
			? "🔔 Notificação automática de *grupo fechado* agora está *ativada*."
			: "🔕 Notificação automática de *grupo fechado* agora está *desativada*.";

		return new ReturnMessage({
			chatId: group.id,
			content: statusMsg
		});
	}

	/**
	 * Alterna a notificação automática quando o grupo é aberto
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem recebida
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<ReturnMessage>}
	 */
	async toggleNotificaGrupoAberto(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		group.notificaGrupoAberto = !group.notificaGrupoAberto;
		await this.database.saveGroup(group);

		const statusMsg = group.notificaGrupoAberto
			? "🔔 Notificação automática de *grupo aberto* agora está *ativada*."
			: "🔕 Notificação automática de *grupo aberto* agora está *desativada*.";

		return new ReturnMessage({
			chatId: group.id,
			content: statusMsg
		});
	}

	/**
	 * Alterna o monitoramento e banimento automático de spammers no grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem recebida
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<ReturnMessage>}
	 */
	async toggleBanirSpammers(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		group.banirSpammers = !group.banirSpammers;
		await this.database.saveGroup(group);

		const statusMsg = group.banirSpammers
			? "🛡️ Monitoramento de *spammers* agora está *ativado* neste grupo.\nO bot removerá automaticamente números com DDI 62/63/380 ou padrão de nome MI### ao entrarem."
			: "⚪ Monitoramento de *spammers* agora está *desativado* neste grupo.";

		return new ReturnMessage({
			chatId: group.id,
			content: statusMsg
		});
	}

	/**
	 * Adiciona ou remove um número de telefone da lista de spammers permitidos do grupo
	 * @param {WhatsAppBot} bot - A instância do bot
	 * @param {Object} message - A mensagem recebida
	 * @param {Array} args - Argumentos do comando
	 * @param {Group} group - O objeto do grupo
	 * @returns {Promise<ReturnMessage>}
	 */
	async togglePermitirSpammer(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!Array.isArray(group.spammerWhitelist)) {
			group.spammerWhitelist = [];
		}

		let targetPhone = "";
		if (args && args.length > 0) {
			targetPhone = args.join("").replace(/\D/g, "");
		} else if (message.mentions && message.mentions.length > 0) {
			targetPhone = message.mentions[0].split("@")[0].replace(/\D/g, "");
		} else if (message.quotedMsg?.author) {
			targetPhone = message.quotedMsg.author.split("@")[0].replace(/\D/g, "");
		}

		if (!targetPhone) {
			const prefix = group.prefix || bot.prefix || "!";
			return new ReturnMessage({
				chatId: group.id,
				content: `⚠️ Informe o número de telefone do spammer ou mencione o usuário.\n*Exemplo:* \`${prefix}g-permitirSpammer 62812345678\``
			});
		}

		const mentionJid = `${targetPhone}@s.whatsapp.net`;
		const index = group.spammerWhitelist.indexOf(targetPhone);

		if (index !== -1) {
			group.spammerWhitelist.splice(index, 1);
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `🚫 Número @${targetPhone} *removido* da lista de spammers permitidos. O bot voltará a removê-lo caso entre no grupo.`,
				options: {
					mentions: [mentionJid]
				}
			});
		} else {
			group.spammerWhitelist.push(targetPhone);
			await this.database.saveGroup(group);

			// Remove do Set activeSpammers se estiver em memória
			if (bot.eventHandler?.activeSpammers) {
				bot.eventHandler.activeSpammers.delete(targetPhone);
				bot.eventHandler.activeSpammers.delete(mentionJid);
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Número @${targetPhone} *adicionado* à lista de spammers permitidos neste grupo. O bot não o removerá ao entrar.`,
				options: {
					mentions: [mentionJid]
				}
			});
		}
	}

	/**
	 * Gets the platform-specific channel configuration from the group
	 * @param {Object} group - The group object
	 * @param {string} platform - The platform ('twitch', 'kick', 'youtube')
	 * @returns {Array} - Array of channel configurations for the platform
	 */
	getChannelConfig(group, platform) {
		if (!group[platform]) {
			group[platform] = [];
		}
		return group[platform];
	}

	/**
	 * Finds a channel configuration in the group
	 * @param {Object} group - The group object
	 * @param {string} platform - The platform ('twitch', 'kick', 'youtube')
	 * @param {string} channelName - The channel name to find
	 * @returns {Object|null} - The channel configuration or null if not found
	 */
	findChannelConfig(group, platform, channelName) {
		const channels = this.getChannelConfig(group, platform);
		return channels.find((c) => c.channel.toLowerCase() === channelName.toLowerCase());
	}

	/**
	 * Validates and gets the channel name for commands
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @param {string} platform - The platform ('twitch', 'kick', 'youtube')
	 * @returns {Promise<string|null>} - The validated channel name or null if invalid
	 */
	async validateChannelName(bot, message, args, group, platform) {
		// If a channel name is provided, use it
		if (args.length > 0) {
			return args[0].toLowerCase();
		}

		// If no channel name provided, check if there's only one configured channel
		const channels = this.getChannelConfig(group, platform);

		if (channels.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Nenhum canal de ${platform} configurado. Use !g-${platform}-canal <nome do canal> para configurar.`
			});
		}

		if (channels.length === 1) {
			return channels[0].channel;
		}

		// If multiple channels, show list and instructions
		const channelsList = channels.map((c) => c.channel).join(", ");

		return new ReturnMessage({
			chatId: group.id,
			content:
				`Múltiplos canais de ${platform} configurados. Especifique o canal:\n` +
				`!g-${platform}-midia on <canal>\n\n` +
				`Canais configurados: ${channelsList}`
		});
	}

	/**
	 * Creates default notification configuration
	 * @param {string} platform - The platform ('twitch', 'kick', 'youtube')
	 * @param {string} channelName - The channel name
	 * @returns {Object} - Default notification configuration
	 */
	createDefaultNotificationConfig(platform, channelName, eventType = "on") {
		let defaultText = "";

		if (platform === "twitch" || platform === "kick") {
			const domain = platform === "twitch" ? "tv" : "com";
			defaultText =
				`⚠️ ATENÇÃO!⚠️\n\n🌟 *${channelName}* ✨ está *online* streamando *{jogo}*!\n_{titulo}_\n\n` +
				`https://${platform}.${domain}/${channelName}`;
		} else if (platform === "youtube") {
			if (eventType === "video") {
				defaultText = `*⚠️ Vídeo novo! ⚠️*\n\n*{author}:* *{title}*\n{link}`;
			} else if (eventType === "on") {
				defaultText = `🔴 *{canal}* está AO VIVO no YouTube!\n\n*{titulo}*\nVenha assistir: {link}`;
			} else {
				defaultText = `⚫ A live de *{canal}* no YouTube foi finalizada.`;
			}
		} else if (platform === "tiktok") {
			if (eventType === "video") {
				defaultText = `*⚠️ Vídeo novo no TikTok! ⚠️*\n\n*{author}:* {title}\n{link}`;
			} else if (eventType === "on") {
				defaultText = `🔴 *{canal}* está AO VIVO no TikTok!\n\n*{titulo}*\nVenha assistir: {link}`;
			} else {
				defaultText = `⚫ A live de *{canal}* no TikTok foi finalizada.`;
			}
		}

		return {
			media: [
				{
					type: "text",
					content: defaultText
				}
			]
		};
	}

	/**
	 * Processes a string to extract and sanitize a Twitch channel name.
	 *
	 * @param {string} inputString - The raw input string, potentially a URL or just a name.
	 * @returns {string} The sanitized Twitch channel name, or an empty string if input is invalid.
	 */
	sanitizeTwitchChannelName(inputString) {
		// Check if inputString is actually a string and not null/undefined
		if (typeof inputString !== "string") {
			return "";
		}

		// 1. Remove common Twitch URL prefixes (http, https, www) case-insensitively.
		//    The regex ^(https?:\/\/)?(www\.)?twitch\.tv\/ matches:
		//    - ^             : asserts position at start of the string
		//    - (https?:\/\/)? : optionally matches "http://" or "https://"
		//    - (www\.)?      : optionally matches "www."
		//    - twitch\.tv\/  : matches "twitch.tv/"
		//    - i             : flag for case-insensitive matching of the URL part
		const withoutUrl = inputString.replace(/^(https?:\/\/)?(www\.)?twitch\.tv\//i, "");

		// 2. Convert the result to lowercase, as Twitch names are case-insensitive in practice
		//    and often normalized to lowercase.
		const lowercased = withoutUrl.toLowerCase();

		// 3. Sanitize the name to keep only characters allowed in Twitch usernames:
		//    - a-z (lowercase letters)
		//    - 0-9 (numbers)
		//    - _   (underscore)
		//    The regex /[^a-z0-9_]/g matches any character that is NOT in the allowed set.
		//    - [^...] : is a negated character set
		//    - g      : flag for global match (replaces all occurrences)
		const sanitized = lowercased.replace(/[^a-z0-9_]/g, "");

		// Note: Twitch usernames also have length constraints (typically 4-25 characters).
		// This sanitization step focuses on character validity.
		// Length validation should be performed separately if needed.
		// e.g., if (sanitized.length >= 4 && sanitized.length <= 25) { ... }

		return sanitized ?? "";
	}

	/**
	 * Processes a string to extract and sanitize a Kick channel name.
	 *
	 * @param {string} inputString - The raw input string, potentially a URL or just a name.
	 * @returns {string} The sanitized Kick channel name, or an empty string if input is invalid.
	 */
	sanitizeKickChannelName(inputString) {
		if (typeof inputString !== "string") {
			return "";
		}

		// 1. Remove common Kick URL prefixes
		const withoutUrl = inputString.replace(/^(https?:\/\/)?(www\.)?kick\.com\//i, "");

		// 2. Convert to lowercase
		const lowercased = withoutUrl.toLowerCase().trim();

		// 3. Keep alphanumeric and underscores
		const sanitized = lowercased.replace(/[^a-z0-9_]/g, "");

		return sanitized ?? "";
	}

	/**
	 * Toggles monitoring of a Twitch channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleTwitchChannel(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		args = args.filter((a) => !["on", "off"].includes(a.toLowerCase()));

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do canal da Twitch. Exemplo: !g-twitch-canal nomeDoCanal"
			});
		}

		const channelName = this.sanitizeTwitchChannelName(args[0] ?? "") ?? "";

		// Get current channels
		const channels = this.getChannelConfig(group, "twitch");

		// Check if channel is already configured
		const existingChannel = this.findChannelConfig(group, "twitch", channelName);

		if (existingChannel) {
			// Remove channel
			const updatedChannels = channels.filter(
				(c) => c.channel.toLowerCase() !== channelName.toLowerCase()
			);
			group.twitch = updatedChannels;

			await this.database.saveGroup(group);

			// Unsubscribe from StreamMonitor if it exists
			if (bot.streamMonitor) {
				bot.streamMonitor.unsubscribe(channelName, "twitch");
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch removido: ${channelName}`
			});
		} else {
			// Check if the channel exists on Twitch before adding
			if (bot.streamMonitor) {
				if (channelName.length > 3 && channelName.length < 25) {
					const charsValidos = /^(#)?[a-zA-Z0-9_]{4,25}$/;
					let channelExists = charsValidos.test(channelName);
					if (channelExists) {
						// só verifica se for um nome válido
						channelExists = await bot.streamMonitor.twitchChannelExists(channelName);
					}

					if (!channelExists) {
						return new ReturnMessage({
							chatId: group.id,
							content: `❌ Erro: O canal "${channelName}" não existe na Twitch. Use apenas o nome do seu canal, sem caracteres extras.`
						});
					}

					// Add channel with default configuration
					const newChannel = {
						channel: channelName,
						onConfig: this.createDefaultNotificationConfig("twitch", channelName),
						offConfig: {
							media: []
						},
						changeTitleOnEvent: true,
						useThumbnail: true,
						useAI: false,
						mentionAllMembers: false,
						closeGroupOnLive: false,
						closeGroupDuration: null
					};

					channels.push(newChannel);
					await this.database.saveGroup(group);

					// Atualiza bots ignorados etc (cleanup)
					await this._refreshStreamBots(group);

					// Subscribe to the channel in StreamMonitor
					bot.streamMonitor.subscribe(channelName, "twitch");

					if (bot.grupoLogs) {
						bot.sendMessage(
							bot.grupoLogs,
							`Novo canal da twitch adicionado em '${group.name ?? "grupo"}' (${group.id}):\n- twitch.tv/${channelName}`
						);
					}

					return new ReturnMessage({
						chatId: group.id,
						content:
							`Canal da Twitch adicionado: ${channelName}\n\n` +
							`Configuração padrão de notificação "online" definida. Use !g-twitch-midia on ${channelName} para personalizar.`
					});
				} else {
					return new ReturnMessage({
						chatId: group.id,
						content: `❌ Erro: O canal "${channelName}" não parece ser válido. Os canais da twitch precisam ter entre _4 e 25 caracteres_.`
					});
				}
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Erro: O monitoramento de streams não está inicializado no bot.`
				});
			}
		}
	}

	/**
	 * Toggles title change on stream events
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleTwitchTitleChange(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "twitch");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "twitch", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch não configurado: ${channelName}. Use !g-twitch-canal ${channelName} para configurar.`
			});
		}

		// Check if bot is admin in the group
		const isAdmin = await this.isBotAdmin(bot, group);

		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar o título do grupo, o bot precisa ser um administrador. " +
					"Por favor, adicione o bot como administrador e tente novamente."
			});
		}

		// Toggle the setting
		channelConfig.changeTitleOnEvent = !channelConfig.changeTitleOnEvent;

		await this.database.saveGroup(group);

		const status = channelConfig.changeTitleOnEvent ? "ativada" : "desativada";

		if (channelConfig.changeTitleOnEvent) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Alteração de título para eventos do canal ${channelName} ${status}.\n\n` +
					`Você pode definir títulos personalizados com:\n` +
					`!g-twitch-titulo on ${channelName} [título]\n` +
					`!g-twitch-titulo off ${channelName} [título]`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Alteração de título para eventos do canal ${channelName} ${status}.`
			});
		}
	}

	/**
	 * Sets the custom "online" title for a Twitch channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setTwitchOnlineTitle(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do canal ou título personalizado. Exemplo: !g-twitch-titulo on nomeDoCanal Título Personalizado"
			});
		}

		// Get channel name (first arg) and title (remaining args)
		let channelName, customTitle;

		// Check if first argument is a configured channel
		const firstArg = args[0].toLowerCase();
		const channels = this.getChannelConfig(group, "twitch");
		const isChannelArg = channels.some((c) => c.channel.toLowerCase() === firstArg);

		if (isChannelArg) {
			channelName = firstArg;
			customTitle = args.slice(1).join(" ");
		} else if (channels.length === 1) {
			// If only one channel is configured, use it
			channelName = channels[0].channel;
			customTitle = args.join(" ");
		} else {
			// Multiple channels, none specified
			const channelsList = channels.map((c) => c.channel).join(", ");

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Múltiplos canais da Twitch configurados. Especifique o canal:\n` +
					`!g-twitch-titulo on <canal> <título>\n\n` +
					`Canais configurados: ${channelsList}`
			});
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "twitch", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch não configurado: ${channelName}. Use !g-twitch-canal ${channelName} para configurar.`
			});
		}

		// If no title provided, remove custom title
		if (!customTitle) {
			delete channelConfig.onlineTitle;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "online" do canal ${channelName} removido.\n` +
					`O bot irá substituir automaticamente "OFF" por "ON" no título do grupo quando o canal ficar online.`
			});
		}

		// Set custom title
		channelConfig.onlineTitle = customTitle;

		// Make sure title change is enabled
		if (!channelConfig.changeTitleOnEvent) {
			channelConfig.changeTitleOnEvent = true;

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "online" do canal ${channelName} definido: "${customTitle}"\n` +
					`Alteração de título para eventos foi automaticamente ativada.`
			});
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Título personalizado para eventos "online" do canal ${channelName} definido: "${customTitle}"`
		});
	}

	/**
	 * Sets the custom "offline" title for a Twitch channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setTwitchOfflineTitle(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do canal ou título personalizado. Exemplo: !g-twitch-titulo off nomeDoCanal Título Personalizado"
			});
		}

		// Get channel name (first arg) and title (remaining args)
		let channelName, customTitle;

		// Check if first argument is a configured channel
		const firstArg = args[0].toLowerCase();
		const channels = this.getChannelConfig(group, "twitch");
		const isChannelArg = channels.some((c) => c.channel.toLowerCase() === firstArg);

		if (isChannelArg) {
			channelName = firstArg;
			customTitle = args.slice(1).join(" ");
		} else if (channels.length === 1) {
			// If only one channel is configured, use it
			channelName = channels[0].channel;
			customTitle = args.join(" ");
		} else {
			// Multiple channels, none specified
			const channelsList = channels.map((c) => c.channel).join(", ");

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Múltiplos canais da Twitch configurados. Especifique o canal:\n` +
					`!g-twitch-titulo off <canal> <título>\n\n` +
					`Canais configurados: ${channelsList}`
			});
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "twitch", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch não configurado: ${channelName}. Use !g-twitch-canal ${channelName} para configurar.`
			});
		}

		// If no title provided, remove custom title
		if (!customTitle) {
			delete channelConfig.offlineTitle;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "offline" do canal ${channelName} removido.\n` +
					`O bot irá substituir automaticamente "ON" por "OFF" no título do grupo quando o canal ficar offline.`
			});
		}

		// Set custom title
		channelConfig.offlineTitle = customTitle;

		// Make sure title change is enabled
		if (!channelConfig.changeTitleOnEvent) {
			channelConfig.changeTitleOnEvent = true;

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "offline" do canal ${channelName} definido: "${customTitle}"\n` +
					`Alteração de título para eventos foi automaticamente ativada.`
			});
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Título personalizado para eventos "offline" do canal ${channelName} definido: "${customTitle}"`
		});
	}

	async toggleTwitchThumbnail(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "twitch");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "twitch", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch não configurado: ${channelName}. Use !g-twitch-canal ${channelName} para configurar.`
			});
		}

		// Toggle the setting
		if (!channelConfig.useThumbnail) {
			channelConfig.useThumbnail = true;
		} else {
			channelConfig.useThumbnail = false;
		}

		await this.database.saveGroup(group);

		const status = channelConfig.useThumbnail ? "irá enviar" : "não irá enviar";

		return new ReturnMessage({
			chatId: group.id,
			content: `O bot agora ${status} junto a thumbnail da stream do canal ${channelName}.\n\n`
		});
	}
	async toggleKickThumbnail(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "kick");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "kick", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Kick não configurado: ${channelName}. Use !g-kick-canal ${channelName} para configurar.`
			});
		}

		// Toggle the setting
		if (!channelConfig.useThumbnail) {
			channelConfig.useThumbnail = true;
		} else {
			channelConfig.useThumbnail = false;
		}

		await this.database.saveGroup(group);

		const status = channelConfig.useThumbnail ? "irá enviar" : "não irá enviar";

		return new ReturnMessage({
			chatId: group.id,
			content: `O bot agora ${status} junto a thumbnail da stream do canal ${channelName}.\n\n`
		});
	}
	async toggleYoutubeThumbnail(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "youtube");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "youtube", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Youtube não configurado: ${channelName}. Use !g-youtube-canal ${channelName} para configurar.`
			});
		}

		// Toggle the setting
		if (!channelConfig.useThumbnail) {
			channelConfig.useThumbnail = true;
		} else {
			channelConfig.useThumbnail = false;
		}

		await this.database.saveGroup(group);

		const status = channelConfig.useThumbnail ? "irá enviar" : "não irá enviar";

		return new ReturnMessage({
			chatId: group.id,
			content: `O bot agora ${status} junto a thumbnail da stream/video do canal ${channelName}.\n\n`
		});
	}

	/**
	 * Toggles AI generated messages for stream events
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleTwitchAI(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "twitch");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "twitch", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal da Twitch não configurado: ${channelName}. Use !g-twitch-canal ${channelName} para configurar.`
			});
		}

		// Toggle the setting
		channelConfig.useAI = !channelConfig.useAI;

		await this.database.saveGroup(group);

		const status = channelConfig.useAI ? "ativadas" : "desativadas";

		if (channelConfig.useAI) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Mensagens geradas por IA para eventos do canal ${channelName} ${status}.\n\n` +
					`O bot usará IA para gerar mensagens personalizadas quando o canal ficar online.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Mensagens geradas por IA para eventos do canal ${channelName} ${status}.`
			});
		}
	}

	/**
	 * Toggles monitoring of a Kick channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleKickChannel(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		args = args.filter((a) => !["on", "off"].includes(a.toLowerCase()));

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça o nome do canal do Kick. Exemplo: !g-kick-canal nomeDoCanal"
			});
		}

		const channelName = this.sanitizeKickChannelName(args[0] ?? "");

		if (!channelName) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Nome de canal inválido para o Kick. Por favor, forneça um nome válido."
			});
		}

		// Get current channels
		const channels = this.getChannelConfig(group, "kick");

		// Check if channel is already configured
		const existingChannel = this.findChannelConfig(group, "kick", channelName);

		if (existingChannel) {
			// Remove channel
			const updatedChannels = channels.filter(
				(c) => c.channel.toLowerCase() !== channelName.toLowerCase()
			);
			group.kick = updatedChannels;

			await this.database.saveGroup(group);

			// Unsubscribe from StreamMonitor if it exists
			if (bot.streamMonitor) {
				bot.streamMonitor.unsubscribe(channelName, "kick");
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Kick removido: ${channelName}`
			});
		} else {
			// Check if the channel exists on Kick before adding
			if (bot.streamMonitor) {
				const channelExists = await bot.streamMonitor.kickChannelExists(channelName);
				if (!channelExists) {
					return new ReturnMessage({
						chatId: group.id,
						content: `❌ Erro: O canal "${channelName}" não existe na Kick. Verifique se o nome ou link está correto.`
					});
				}
			}

			// Add channel with default configuration
			const newChannel = {
				channel: channelName,
				onConfig: this.createDefaultNotificationConfig("kick", channelName),
				offConfig: {
					media: []
				},
				changeTitleOnEvent: true,
				useAI: false,
				mentionAllMembers: false,
				closeGroupOnLive: false,
				closeGroupDuration: null
			};

			channels.push(newChannel);
			await this.database.saveGroup(group);

			// Atualiza bots ignorados etc (cleanup)
			await this._refreshStreamBots(group);

			// Subscribe to the channel in StreamMonitor
			if (bot.streamMonitor) {
				bot.streamMonitor.subscribe(channelName, "kick");

				if (bot.grupoLogs) {
					bot.sendMessage(
						bot.grupoLogs,
						`Novo canal da kick adicionado em '${group.name ?? "grupo"}' (${group.id}):\n- kick.com/${channelName}`
					);
				}

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Canal do Kick adicionado: ${channelName}\n\n` +
						`Configuração padrão de notificação "online" definida. Use !g-kick-midia on ${channelName} para personalizar.`
				});
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content:
						`Canal do Kick adicionado: ${channelName}\n\n` +
						`⚠️ Aviso: O monitoramento de streams não está inicializado no bot. Entre em contato com o administrador.`
				});
			}
		}
	}

	/**
	 * Toggles title change on Kick stream events
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleKickTitleChange(bot, message, args, group) {
		// Identical to Twitch version with platform name differences
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "kick");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		const channelConfig = this.findChannelConfig(group, "kick", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Kick não configurado: ${channelName}. Use !g-kick-canal ${channelName} para configurar.`
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);

		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar o título do grupo, o bot precisa ser um administrador. " +
					"Por favor, adicione o bot como administrador e tente novamente."
			});
		}

		// Toggle the setting
		channelConfig.changeTitleOnEvent = !channelConfig.changeTitleOnEvent;

		await this.database.saveGroup(group);

		const status = channelConfig.changeTitleOnEvent ? "ativada" : "desativada";

		if (channelConfig.changeTitleOnEvent) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Alteração de título para eventos do canal ${channelName} ${status}.\n\n` +
					`Você pode definir títulos personalizados com:\n` +
					`!g-kick-titulo on ${channelName} [título]\n` +
					`!g-kick-titulo off ${channelName} [título]`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Alteração de título para eventos do canal ${channelName} ${status}.`
			});
		}
	}

	/**
	 * Sets the custom "online" title for a Kick channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setKickOnlineTitle(bot, message, args, group) {
		// Identical to Twitch version with platform name differences
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do canal ou título personalizado. Exemplo: !g-kick-titulo on nomeDoCanal Título Personalizado"
			});
		}

		// Get channel name (first arg) and title (remaining args)
		let channelName, customTitle;

		// Check if first argument is a configured channel
		const firstArg = args[0].toLowerCase();
		const channels = this.getChannelConfig(group, "kick");
		const isChannelArg = channels.some((c) => c.channel.toLowerCase() === firstArg);

		if (isChannelArg) {
			channelName = firstArg;
			customTitle = args.slice(1).join(" ");
		} else if (channels.length === 1) {
			// If only one channel is configured, use it
			channelName = channels[0].channel;
			customTitle = args.join(" ");
		} else {
			// Multiple channels, none specified
			const channelsList = channels.map((c) => c.channel).join(", ");

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Múltiplos canais do Kick configurados. Especifique o canal:\n` +
					`!g-kick-titulo on <canal> <título>\n\n` +
					`Canais configurados: ${channelsList}`
			});
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "kick", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Kick não configurado: ${channelName}. Use !g-kick-canal ${channelName} para configurar.`
			});
		}

		// If no title provided, remove custom title
		if (!customTitle) {
			delete channelConfig.onlineTitle;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "online" do canal ${channelName} removido.\n` +
					`O bot irá substituir automaticamente "OFF" por "ON" no título do grupo quando o canal ficar online.`
			});
		}

		// Set custom title
		channelConfig.onlineTitle = customTitle;

		// Make sure title change is enabled
		if (!channelConfig.changeTitleOnEvent) {
			channelConfig.changeTitleOnEvent = true;

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "online" do canal ${channelName} definido: "${customTitle}"\n` +
					`Alteração de título para eventos foi automaticamente ativada.`
			});
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Título personalizado para eventos "online" do canal ${channelName} definido: "${customTitle}"`
		});
	}

	/**
	 * Sets the custom "offline" title for a Kick channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setKickOfflineTitle(bot, message, args, group) {
		// Identical to Twitch version with platform name differences
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do canal ou título personalizado. Exemplo: !g-kick-titulo off nomeDoCanal Título Personalizado"
			});
		}

		// Get channel name (first arg) and title (remaining args)
		let channelName, customTitle;

		// Check if first argument is a configured channel
		const firstArg = args[0].toLowerCase();
		const channels = this.getChannelConfig(group, "kick");
		const isChannelArg = channels.some((c) => c.channel.toLowerCase() === firstArg);

		if (isChannelArg) {
			channelName = firstArg;
			customTitle = args.slice(1).join(" ");
		} else if (channels.length === 1) {
			// If only one channel is configured, use it
			channelName = channels[0].channel;
			customTitle = args.join(" ");
		} else {
			// Multiple channels, none specified
			const channelsList = channels.map((c) => c.channel).join(", ");

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Múltiplos canais do Kick configurados. Especifique o canal:\n` +
					`!g-kick-titulo off <canal> <título>\n\n` +
					`Canais configurados: ${channelsList}`
			});
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "kick", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Kick não configurado: ${channelName}. Use !g-kick-canal ${channelName} para configurar.`
			});
		}

		// If no title provided, remove custom title
		if (!customTitle) {
			delete channelConfig.offlineTitle;
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "offline" do canal ${channelName} removido.\n` +
					`O bot irá substituir automaticamente "ON" por "OFF" no título do grupo quando o canal ficar offline.`
			});
		}

		// Set custom title
		channelConfig.offlineTitle = customTitle;

		// Make sure title change is enabled
		if (!channelConfig.changeTitleOnEvent) {
			channelConfig.changeTitleOnEvent = true;

			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Título personalizado para eventos "offline" do canal ${channelName} definido: "${customTitle}"\n` +
					`Alteração de título para eventos foi automaticamente ativada.`
			});
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Título personalizado para eventos "offline" do canal ${channelName} definido: "${customTitle}"`
		});
	}

	/**
	 * Toggles AI generated messages for Kick stream events
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleKickAI(bot, message, args, group) {
		// Identical to Twitch version with platform name differences
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, "kick");

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, "kick", channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do Kick não configurado: ${channelName}. Use !g-kick-canal ${channelName} para configurar.`
			});
		}

		// Toggle the setting
		channelConfig.useAI = !channelConfig.useAI;

		await this.database.saveGroup(group);

		const status = channelConfig.useAI ? "ativadas" : "desativadas";

		if (channelConfig.useAI) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Mensagens geradas por IA para eventos do canal ${channelName} ${status}.\n\n` +
					`O bot usará IA para gerar mensagens personalizadas quando o canal ficar online.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Mensagens geradas por IA para eventos do canal ${channelName} ${status}.`
			});
		}
	}

	/**
	 * Toggles monitoring of a YouTube channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleYoutubeChannel(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome ou ID do canal do YouTube. Exemplo: !g-youtube-canal nomeDoCanal"
			});
		}

		let channelName = args[0].includes("/") ? args[0].split("/").at(-1) : args[0];
		channelName = channelName.replace("@", "");

		// Get current channels
		const channels = this.getChannelConfig(group, "youtube");

		// Check if channel is already configured
		const existingChannel = this.findChannelConfig(group, "youtube", channelName);

		if (existingChannel) {
			// Remove channel
			const updatedChannels = channels.filter(
				(c) => c.channel.toLowerCase() !== channelName.toLowerCase()
			);
			group.youtube = updatedChannels;

			await this.database.saveGroup(group);

			// Unsubscribe from StreamMonitor if it exists
			if (bot.streamMonitor) {
				bot.streamMonitor.unsubscribe(channelName, "youtube");
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do YouTube removido: ${channelName}`
			});
		} else {
			// Add channel with default configuration (separando videoConfig e onConfig para lives)
			const newChannel = {
				channel: channelName,
				notifyVideos: true,
				notifyLives: true,
				videoConfig: this.createDefaultNotificationConfig("youtube", channelName, "video"),
				onConfig: this.createDefaultNotificationConfig("youtube", channelName, "on"),
				offConfig: {
					media: []
				},
				changeTitleOnEvent: true,
				useAI: false,
				useThumbnail: true,
				mentionAllMembers: false,
				closeGroupOnLive: false,
				closeGroupDuration: null
			};

			channels.push(newChannel);
			await this.database.saveGroup(group);

			// Atualiza bots ignorados etc (cleanup)
			await this._refreshStreamBots(group);

			// Subscribe to the channel in StreamMonitor
			if (bot.streamMonitor) {
				bot.streamMonitor.subscribe(channelName, "youtube");

				if (bot.grupoLogs) {
					bot.sendMessage(
						bot.grupoLogs,
						`Novo canal do youtube adicionado em '${group.name ?? "grupo"}' (${group.id}):\n- youtube.com/${channelName}`
					);
				}

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Canal do YouTube adicionado: ${channelName}\n\n` +
						`Configurações padrão definidas para Novos Vídeos e Lives. Use !g-youtube-midia [video|on|off] ${channelName} para personalizar.`
				});
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content:
						`Canal do YouTube adicionado: ${channelName}\n\n` +
						`⚠️ Aviso: O monitoramento de canais não está inicializado no bot. Entre em contato com o administrador.`
				});
			}
		}
	}

	/**
	 * Processes a string to extract and sanitize a TikTok username.
	 * Accepts "usuario", "@usuario" or profile/live URLs (tiktok.com/@usuario/live).
	 * @param {string} inputString - The raw input string
	 * @returns {string} The sanitized TikTok username, or an empty string if input is invalid.
	 */
	sanitizeTiktokChannelName(inputString) {
		if (typeof inputString !== "string") {
			return "";
		}

		const withoutUrl = inputString
			.trim()
			.replace(/^((https?:\/\/)?(www\.|m\.)?tiktok\.com\/)?@?/i, "")
			.split(/[/?#]/)[0];

		return withoutUrl.toLowerCase().replace(/[^a-z0-9_.]/g, "");
	}

	/**
	 * Toggles monitoring of a TikTok profile (lives and new videos)
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleTiktokChannel(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o usuário do TikTok. Exemplo: !g-tiktok-canal usuario (ou o link do perfil)"
			});
		}

		const channelName = this.sanitizeTiktokChannelName(args[0]);

		if (!channelName) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Usuário inválido para o TikTok. Por favor, forneça um usuário válido."
			});
		}

		const channels = this.getChannelConfig(group, "tiktok");
		const existingChannel = this.findChannelConfig(group, "tiktok", channelName);

		if (existingChannel) {
			group.tiktok = channels.filter((c) => c.channel.toLowerCase() !== channelName.toLowerCase());

			await this.database.saveGroup(group);

			if (bot.streamMonitor) {
				bot.streamMonitor.unsubscribe(channelName, "tiktok");
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `Perfil do TikTok removido: ${channelName}`
			});
		}

		if (bot.streamMonitor) {
			const channelExists = await bot.streamMonitor.tiktokChannelExists(channelName);
			if (!channelExists) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Erro: O perfil "${channelName}" não existe no TikTok. Verifique se o usuário ou link está correto.`
				});
			}
		}

		const newChannel = {
			channel: channelName,
			notifyVideos: true,
			notifyLives: true,
			videoConfig: this.createDefaultNotificationConfig("tiktok", channelName, "video"),
			onConfig: this.createDefaultNotificationConfig("tiktok", channelName, "on"),
			offConfig: {
				media: []
			},
			changeTitleOnEvent: true,
			useAI: false,
			useThumbnail: true,
			mentionAllMembers: false,
			closeGroupOnLive: false,
			closeGroupDuration: null
		};

		channels.push(newChannel);
		await this.database.saveGroup(group);

		await this._refreshStreamBots(group);

		if (!bot.streamMonitor) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Perfil do TikTok adicionado: ${channelName}\n\n` +
					`⚠️ Aviso: O monitoramento de canais não está inicializado no bot. Entre em contato com o administrador.`
			});
		}

		bot.streamMonitor.subscribe(channelName, "tiktok");

		if (bot.grupoLogs) {
			bot.sendMessage(
				bot.grupoLogs,
				`Novo perfil do tiktok adicionado em '${group.name ?? "grupo"}' (${group.id}):\n- tiktok.com/@${channelName}`
			);
		}

		return new ReturnMessage({
			chatId: group.id,
			content:
				`Perfil do TikTok adicionado: ${channelName}\n\n` +
				`Configurações padrão definidas para Vídeos Novos e Lives. Use !g-tiktok-midia [video|on|off] ${channelName} para personalizar.`
		});
	}

	/**
	 * Resolve o canal informado (ou único configurado) para comandos de toggle de stream.
	 * @returns {Promise<Object|ReturnMessage>} channelConfig ou mensagem de erro
	 * @private
	 */
	async _resolveStreamChannelConfig(bot, message, args, group, platform) {
		const channelName = await this.validateChannelName(bot, message, args, group, platform);
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		const channelConfig = this.findChannelConfig(group, platform, channelName);
		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do ${STREAM_PLATFORM_LABELS[platform] ?? platform} não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}
		return channelConfig;
	}

	/**
	 * Ativa/desativa a alteração de título do grupo em eventos de live
	 * @param {string} platform - Plataforma (twitch, kick, youtube, tiktok)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleStreamTitleChange(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const channelConfig = await this._resolveStreamChannelConfig(
			bot,
			message,
			args,
			group,
			platform
		);
		if (channelConfig instanceof ReturnMessage) {
			return channelConfig;
		}

		if (!channelConfig.changeTitleOnEvent && !(await this.isBotAdmin(bot, group))) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar o título do grupo, o bot precisa ser um administrador. " +
					"Por favor, adicione o bot como administrador e tente novamente."
			});
		}

		channelConfig.changeTitleOnEvent = !channelConfig.changeTitleOnEvent;
		await this.database.saveGroup(group);

		const channelName = channelConfig.channel;
		const status = channelConfig.changeTitleOnEvent ? "ativada" : "desativada";

		if (!channelConfig.changeTitleOnEvent) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Alteração de título para eventos do canal ${channelName} ${status}.`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content:
				`Alteração de título para eventos do canal ${channelName} ${status}.\n\n` +
				`Você pode definir títulos personalizados com:\n` +
				`!g-${platform}-titulo on ${channelName} [título]\n` +
				`!g-${platform}-titulo off ${channelName} [título]`
		});
	}

	/**
	 * Ativa/desativa mensagens geradas por IA nas notificações
	 * @param {string} platform - Plataforma (twitch, kick, youtube, tiktok)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleStreamAI(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const channelConfig = await this._resolveStreamChannelConfig(
			bot,
			message,
			args,
			group,
			platform
		);
		if (channelConfig instanceof ReturnMessage) {
			return channelConfig;
		}

		channelConfig.useAI = !channelConfig.useAI;
		await this.database.saveGroup(group);

		const status = channelConfig.useAI ? "ativadas" : "desativadas";
		const eventsDesc = VIDEO_PLATFORMS.has(platform)
			? "quando o canal ficar online ou postar vídeo novo"
			: "quando o canal ficar online";

		return new ReturnMessage({
			chatId: group.id,
			content: channelConfig.useAI
				? `Mensagens geradas por IA para eventos do canal ${channelConfig.channel} ${status}.\n\n` +
					`O bot usará IA para gerar mensagens personalizadas ${eventsDesc}.`
				: `Mensagens geradas por IA para eventos do canal ${channelConfig.channel} ${status}.`
		});
	}

	/**
	 * Ativa/desativa o envio da thumbnail/capa junto ao texto da notificação
	 * @param {string} platform - Plataforma (twitch, kick, youtube, tiktok)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleStreamThumbnail(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const channelConfig = await this._resolveStreamChannelConfig(
			bot,
			message,
			args,
			group,
			platform
		);
		if (channelConfig instanceof ReturnMessage) {
			return channelConfig;
		}

		channelConfig.useThumbnail = !channelConfig.useThumbnail;
		await this.database.saveGroup(group);

		const status = channelConfig.useThumbnail ? "irá enviar" : "não irá enviar";
		return new ReturnMessage({
			chatId: group.id,
			content: `O bot agora ${status} junto a thumbnail da stream/vídeo do canal ${channelConfig.channel}.`
		});
	}

	async toggleTiktokTitleChange(bot, message, args, group) {
		return this.toggleStreamTitleChange(bot, message, args, group, "tiktok");
	}

	async toggleTiktokAI(bot, message, args, group) {
		return this.toggleStreamAI(bot, message, args, group, "tiktok");
	}

	async toggleTiktokThumbnail(bot, message, args, group) {
		return this.toggleStreamThumbnail(bot, message, args, group, "tiktok");
	}

	async setTiktokMedia(bot, message, args, group) {
		return this.setStreamMedia(bot, message, args, group, "tiktok");
	}

	async deleteTiktokMedia(bot, message, args, group) {
		return this.deleteStreamMedia(bot, message, args, group, "tiktok");
	}

	async setTiktokTitle(bot, message, args, group) {
		return this.setStreamTitle(bot, message, args, group, "tiktok");
	}

	async setTiktokGroupPhoto(bot, message, args, group) {
		return this.setStreamGroupPhoto(bot, message, args, group, "tiktok");
	}

	async toggleTiktokPhotoChange(bot, message, args, group) {
		return this.toggleStreamPhotoChange(bot, message, args, group, "tiktok");
	}

	async toggleTiktokMentions(bot, message, args, group) {
		return this.toggleStreamMentions(bot, message, args, group, "tiktok");
	}

	async setTiktokForwardChannel(bot, message, args, group) {
		return this.setStreamForwardChannel(bot, message, args, group, "tiktok");
	}

	async toggleYoutubeTitleChange(bot, message, args, group) {
		return this.toggleStreamTitleChange(bot, message, args, group, "youtube");
	}

	async toggleYoutubeAI(bot, message, args, group) {
		return this.toggleStreamAI(bot, message, args, group, "youtube");
	}

	/**
	 * Sets a nickname for a user in a group
	 * @param {WhatsAppBot} bot - Bot instance
	 * @param {Object} message - Message data
	 * @param {Array} args - Command arguments
	 * @param {Object} group - Group data
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setUserNickname(bot, message, args, group) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			// If no args, show current nickname if exists
			if (args.length === 0) {
				const userNick = this.getUserNickname(group, message.author);
				if (userNick) {
					return new ReturnMessage({
						chatId: group.id,
						content: `Seu apelido atual é: ${userNick}`
					});
				} else {
					return new ReturnMessage({
						chatId: group.id,
						content: "Você não tem um apelido definido. Use !g-apelido [apelido] para definir um."
					});
				}
			}

			// Get nickname from arguments
			let nickname = args.join(" ");

			// Limit to 20 characters
			if (nickname.length > 20) {
				nickname = nickname.substring(0, 20);

				return new ReturnMessage({
					chatId: group.id,
					content: `O apelido foi limitado a 20 caracteres: ${nickname}`
				});
			}

			// Initialize nicks array if it doesn't exist
			if (!group.nicks) {
				group.nicks = [];
			}

			// Check if user already has a nickname
			const existingIndex = group.nicks.findIndex((nick) => nick.numero === message.author);

			if (existingIndex !== -1) {
				// Update existing nickname
				group.nicks[existingIndex].apelido = nickname;
			} else {
				// Add new nickname
				group.nicks.push({
					numero: message.author,
					apelido: nickname
				});
			}

			// Save group data
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `Apelido definido: ${nickname}`
			});
		} catch (error) {
			this.logger.error("Erro ao definir apelido:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao definir apelido. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Gets a user's nickname from the group
	 * @param {Object} group - Group data
	 * @param {string} userId - User ID
	 * @returns {string|null} - User's nickname or null if not set
	 */
	getUserNickname(group, userId) {
		if (!group || !group.nicks || !Array.isArray(group.nicks)) {
			return null;
		}

		const nickData = group.nicks.find((nick) => nick.numero === userId);
		return nickData ? nickData.apelido : null;
	}

	/**
	 * Ignores messages from a specific number
	 * @param {WhatsAppBot} bot - Bot instance
	 * @param {Object} message - Message data
	 * @param {Array} args - Command arguments
	 * @param {Object} group - Group data
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async ignoreUser(bot, message, args, group) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			if (args.length === 0) {
				// Show currently ignored users
				if (
					!group.ignoredNumbers ||
					!Array.isArray(group.ignoredNumbers) ||
					group.ignoredNumbers.length === 0
				) {
					return new ReturnMessage({
						chatId: group.id,
						content: "Nenhum número está sendo ignorado neste grupo."
					});
				} else {
					let ignoredList = "*Números ignorados:*\n";
					group.ignoredNumbers.forEach((number) => {
						ignoredList += `- ${number}\n`;
					});

					return new ReturnMessage({
						chatId: group.id,
						content: ignoredList
					});
				}
			}

			// Get number from argument and clean it (keep only digits)
			const number = args[0].replace(/\D/g, "");

			// Check if number has at least 8 digits
			if (number.length < 8) {
				return new ReturnMessage({
					chatId: group.id,
					content: "O número deve ter pelo menos 8 dígitos."
				});
			}

			// Initialize ignoredNumbers array if it doesn't exist
			if (!group.ignoredNumbers) {
				group.ignoredNumbers = [];
			}

			// Check if number is already in the list
			const index = group.ignoredNumbers.indexOf(number);

			if (index !== -1) {
				// Remove number from ignored list
				group.ignoredNumbers.splice(index, 1);
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content: `O número ${number} não será mais ignorado.`
				});
			} else {
				// Add number to ignored list
				group.ignoredNumbers.push(number);
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content: `O número ${number} será ignorado.`
				});
			}
		} catch (error) {
			this.logger.error("Erro ao ignorar usuário:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao processar comando. Por favor, tente novamente."
			});
		}
	}

	async toggleMuteCategory(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			// Show current muted categories
			const mutedCategories = group.mutedCategories ?? [];

			if (mutedCategories.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						"Não há categorias silenciadas neste grupo. Use !g-muteCategoria [categoria] para silenciar uma categoria inteira de comandos (ex: canais, outros, jogos, downloaders, ia, midia, zoeira)."
				});
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `*Categorias silenciadas:*\n${mutedCategories.join(", ")}`
			});
		}

		const category = args[0].toLowerCase();

		// Initialize mutedCategories if it doesn't exist
		if (!group.mutedCategories) {
			group.mutedCategories = [];
		}

		// Check if category is already muted
		const index = group.mutedCategories.indexOf(category);

		if (index !== -1) {
			// Remove category from muted list
			group.mutedCategories.splice(index, 1);
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Categoria '${category}' foi reativada.`
			});
		} else {
			// Add category to muted list
			group.mutedCategories.push(category);
			await this.database.saveGroup(group);

			return new ReturnMessage({
				chatId: group.id,
				content: `🔇 Categoria '${category}' foi silenciada.`
			});
		}
	}

	/**
	 * Mutes a fixed command
	 * @param {WhatsAppBot} bot - Bot instance
	 * @param {Object} message - Message data
	 * @param {Array} args - Command arguments
	 * @param {Object} group - Group data
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async muteCommand(bot, message, args, group) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			if (args.length === 0) {
				// Show currently muted commands
				if (
					!group.mutedCommands ||
					!Array.isArray(group.mutedCommands) ||
					group.mutedCommands.length === 0
				) {
					return new ReturnMessage({
						chatId: group.id,
						content: "Nenhum comando está silenciado neste grupo."
					});
				} else {
					let mutedList = "*Comandos silenciados:*\n";
					group.mutedCommands.sort().forEach((cmd) => {
						mutedList += `- ${cmd}\n`;
					});

					return new ReturnMessage({
						chatId: group.id,
						content: mutedList
					});
				}
			}

			// Normalize command name (remove prefix if present)
			let cmdName = args[0].trim();
			if (group.prefix && cmdName.startsWith(group.prefix)) {
				cmdName = cmdName.slice(group.prefix.length);
			} else if (cmdName.startsWith("!")) {
				// Also handle standard '!' prefix just in case
				cmdName = cmdName.slice(1);
			}

			// Check if command exists in fixed commands
			const fixedCommandsHandler = bot.eventHandler.commandHandler.fixedCommands;
			const targetCommands = [];
			const directCommand = fixedCommandsHandler.getCommand(cmdName);
			if (directCommand) targetCommands.push(directCommand);

			// If not found by name, try to find by reaction emoji (um emoji pode acionar vários comandos)
			const reactionsHandler = bot.reactionHandler ?? bot.eventHandler?.reactionsHandler;
			let mutedByEmoji = false;
			if (targetCommands.length === 0 && reactionsHandler) {
				const reactionMap = reactionsHandler.reactionCommands;
				// reactionMap is { "🎣": ["pescar"], "🔍": ["ocr", "buscar"], ... }
				const mapped = reactionMap?.[cmdName];
				const mappedNames = (Array.isArray(mapped) ? mapped : [mapped]).filter(Boolean);
				const mappedCommands = mappedNames
					.map((name) => fixedCommandsHandler.getCommand(name))
					.filter(Boolean);
				// Helpers ocultos compartilhados por vários emojis (ex.: reactionMenuHelper) só entram
				// quando o emoji não aciona nenhum comando visível
				const visibleCommands = mappedCommands.filter((cmd) => !cmd.hidden);
				targetCommands.push(...(visibleCommands.length > 0 ? visibleCommands : mappedCommands));
				mutedByEmoji = targetCommands.length > 0;
			}

			if (targetCommands.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Comando '${cmdName}' não encontrado entre os comandos fixos do bot.\nPara ver todos os comandos, use !cmd.`
				});
			}

			// Initialize mutedCommands array if it doesn't exist
			if (!group.mutedCommands) {
				group.mutedCommands = [];
			}

			// Find all commands that share the same method (aliases/siblings) of every target
			const allCommands = fixedCommandsHandler.getAllCommands();
			const relatedCommands = [];
			for (const targetCommand of targetCommands) {
				for (const cmd of allCommands) {
					const isRelated = targetCommand.method
						? cmd.method === targetCommand.method
						: cmd.name === targetCommand.name;
					if (isRelated && !relatedCommands.includes(cmd)) {
						relatedCommands.push(cmd);
					}
				}
				if (!relatedCommands.includes(targetCommand)) relatedCommands.push(targetCommand);
			}

			const commandNames = Array.from(new Set(relatedCommands.map((c) => c.name)));
			const isNameMuted = (name) =>
				group.mutedCommands.some(
					(muted) => typeof muted === "string" && muted.toLowerCase() === name.toLowerCase()
				);
			// Alterna: se todos os comandos-alvo já estão silenciados, reativa; senão silencia todos
			const isMuted = targetCommands.every((cmd) => isNameMuted(cmd.name));
			const action = isMuted ? "reativado" : "silenciado";
			const emoji = isMuted ? "✅" : "🔇";

			let changedCount = 0;

			if (isMuted) {
				// Unmute all related commands
				const namesLower = commandNames.map((name) => name.toLowerCase());
				const before = group.mutedCommands.length;
				group.mutedCommands = group.mutedCommands.filter(
					(muted) => !(typeof muted === "string" && namesLower.includes(muted.toLowerCase()))
				);
				changedCount = before - group.mutedCommands.length;
			} else {
				// Mute all related commands
				commandNames.forEach((name) => {
					if (!isNameMuted(name)) {
						group.mutedCommands.push(name);
						changedCount++;
					}
				});
			}

			await this.database.saveGroup(group);

			const commandsList = commandNames.join(", ");
			return new ReturnMessage({
				chatId: group.id,
				content: `${emoji} Comando(s) ${action}(s)${mutedByEmoji ? ` pelo emoji ${cmdName}` : ""}: ${commandsList}`
			});
		} catch (error) {
			this.logger.error("Erro ao configurar mute:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao processar comando. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Add custom admin
	 * @param {WhatsAppBot} bot - Bot instance
	 * @param {Object} message - Message data
	 * @param {Array} args - Command arguments
	 * @param {Object} group - Group data
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async customAdmin(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			// Mostra lista atual de admins adicionais
			const admins = group.additionalAdmins ?? [];
			if (admins.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content: "Não há administradores adicionais configurados para este grupo."
				});
			} else {
				let adminList = "*Administradores adicionais:*\n";
				for (const admin of admins) {
					// Formata o número para exibição
					const formattedNumber = this.formatPhoneNumber(admin);
					adminList += `- ${formattedNumber}\n`;
				}

				return new ReturnMessage({
					chatId: group.id,
					content: adminList
				});
			}
		}

		// Obtém e formata o número do argumento
		let numero = args[0].replace(/\D/g, "");

		// Verifica se o número tem pelo menos 8 dígitos
		if (numero.length < 8) {
			return new ReturnMessage({
				chatId: group.id,
				content: "O número deve ter pelo menos 8 dígitos."
			});
		}

		// Formata o número como 123456789012@c.us
		if (!numero.includes("@")) {
			numero = `${numero}@c.us`;
		}

		// Inicializa additionalAdmins se não existir
		if (!group.additionalAdmins) {
			group.additionalAdmins = [];
		}

		// Verifica se o número já está na lista
		const index = group.additionalAdmins.indexOf(numero);

		if (index !== -1) {
			// Remove o número
			group.additionalAdmins.splice(index, 1);
			await this.database.saveGroup(group);

			// Exibe a lista atualizada
			const admins = group.additionalAdmins ?? [];
			if (admins.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						`Número removido da lista de administradores adicionais: ${this.formatPhoneNumber(numero)}\n\n` +
						`Lista de administradores adicionais está vazia agora.`
				});
			} else {
				let adminList = "*Administradores adicionais:*\n";
				for (const admin of admins) {
					const formattedNumber = this.formatPhoneNumber(admin);
					adminList += `- ${formattedNumber}\n`;
				}

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Número removido da lista de administradores adicionais: ${this.formatPhoneNumber(numero)}\n\n` +
						adminList
				});
			}
		} else {
			// Adiciona o número
			group.additionalAdmins.push(numero);
			await this.database.saveGroup(group);

			// Exibe a lista atualizada
			let adminList = "*Administradores adicionais:*\n";
			for (const admin of group.additionalAdmins) {
				const formattedNumber = this.formatPhoneNumber(admin);
				adminList += `- ${formattedNumber}\n`;
			}

			return new ReturnMessage({
				chatId: group.id,
				content:
					`Número adicionado à lista de administradores adicionais: ${this.formatPhoneNumber(numero)}\n\n` +
					adminList
			});
		}
	}

	// Método auxiliar para formatar números de telefone
	formatPhoneNumber(phoneNumber) {
		// Remove a parte @c.us
		const number = phoneNumber.replace("@c.us", "");

		// Formata como +XX (XX) 9XXXX-XXXX se tiver comprimento suficiente
		if (number.length >= 12) {
			return `+${number.substring(0, 2)} (${number.substring(2, 4)}) ${number.substring(4, 9)}-${number.substring(9)}`;
		} else {
			return number;
		}
	}

	/**
	 * Pausa ou retoma a atividade do bot no grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async pauseGroup(bot, message, args, group) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			// Alterna o estado de pausa do grupo
			group.paused = !group.paused;

			// Salva a configuração atualizada
			await this.database.saveGroup(group);

			if (group.paused) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						"⏸️ Bot pausado neste grupo. Somente o comando `!g-pausar` será processado até que seja reativado."
				});
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: "▶️ Bot reativado neste grupo. Todos os comandos estão disponíveis novamente."
				});
			}
		} catch (error) {
			this.logger.error("Erro ao pausar/retomar grupo:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao processar comando. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Aviso destacado de grupo pausado, usado nas respostas de !g-manage e !g-painel.
	 * @param {Object} group - Dados do grupo
	 * @returns {string} aviso (vazio se o grupo não estiver pausado)
	 */
	buildPausedNotice(group) {
		if (!group?.paused) return "";
		const prefix = group.prefix || "!";
		return `\n\n⚠️ *Atenção: este grupo está pausado.* O bot ignora todos os comandos e interações, exceto \`${prefix}g-pausar\`. Use esse comando para reativar.`;
	}

	/**
	 * Mostra os comandos de admin registrados na auditoria do grupo (últimos 60 dias).
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando (opcional: filtra por comando)
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async showAdminAudit(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const filters = { groupId: group.id, limit: 20 };
		if (args.length > 0) filters.command = args[0].replace(/^g-/, "").toLowerCase();

		const logs = await AdminAuditService.getInstance().getRecentLogs(filters);

		if (!logs || logs.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: filters.command
					? `Nenhum registro de auditoria para \`${filters.command}\` neste grupo nos últimos 60 dias.`
					: "Nenhum comando de admin registrado neste grupo nos últimos 60 dias."
			});
		}

		const lines = logs.map((log) => {
			const when = new Date(log.timestamp).toLocaleString("pt-BR", {
				timeZone: "America/Sao_Paulo",
				day: "2-digit",
				month: "2-digit",
				hour: "2-digit",
				minute: "2-digit"
			});
			const status = log.outcome === "allowed" ? "✅" : "⛔";
			const argsPart = log.args ? ` ${log.args}` : "";
			const reason = log.reject_reason ? ` (${log.reject_reason})` : "";
			const origin = log.origin === "pv" ? " [pv]" : "";
			return `${status} ${when} — \`${log.command}${argsPart}\` por ${log.user_id}${reason}${origin}`;
		});

		const header = filters.command
			? `*📋 Auditoria de admin — ${filters.command}* (últimos 60 dias)`
			: "*📋 Auditoria de comandos de admin* (últimos 60 dias)";

		return new ReturnMessage({
			chatId: group.id,
			content: `${header}:\n${lines.join("\n")}\n\n_Filtro por comando: \`${group.prefix || "!"}g-audit <comando>\`_`
		});
	}

	/**
	 * Alterna interações automáticas para um grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleInteraction(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Inicializa objeto de interação se não existir
		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				chance: 100, // Padrão: 1%
				cooldown: 30, // Padrão: 30 minutos
				lastInteraction: 0,
				proporcao: 50
			};
		}

		// Alterna estado de habilitado
		group.interact.enabled = !group.interact.enabled;

		// Salva mudanças
		await this.database.saveGroup(group);

		// Constrói mensagem de resposta
		let response = group.interact.enabled
			? "Interações automáticas **ativadas** para este grupo.\n\n"
			: "Interações automáticas **desativadas** para este grupo.\n\n";

		if (group.interact.enabled) {
			response += `📊 Chance atual: ${group.interact.chance / 100}%\n`;
			response += `🕐 Cooldown atual: ${group.interact.cooldown} minutos\n`;
			const proporcao = group.interact.proporcao !== undefined ? group.interact.proporcao : 50;
			response += `⚖️ Proporção atual: ${proporcao}% IA, ${100 - proporcao}% comandos\n\n`;
			response +=
				"Use `!g-interagir-chance`, `!g-interagir-cd` e `!g-interagir-proporcao` para ajustar estes valores.";
		}

		return new ReturnMessage({
			chatId: group.id,
			content: response
		});
	}

	/**
	 * Define que o bot use os comandos personalizados do grupo pra interagir
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleCmdInteraction(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Inicializa objeto de interação se não existir
		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				chance: 100, // Padrão: 1%
				cooldown: 30, // Padrão: 30 minutos
				lastInteraction: 0,
				proporcao: 50
			};
		}

		// Atualiza cooldown
		group.interact.useCmds = !group.interact.useCmds;

		// Salva mudanças
		await this.database.saveGroup(group);

		// Constrói mensagem de resposta
		const response = group.interact.useCmds
			? "🛠 Interações automáticas com comandos personalizados **ativadas** para este grupo.\n\n"
			: "🛠 Interações automáticas com comandos personalizados **desativadas** para este grupo.\n\n";

		return new ReturnMessage({
			chatId: group.id,
			content: response
		});
	}

	/**
	 * Ativa/desativa votos automáticos do bot em enquetes no grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async togglePollInteraction(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				voteInPolls: true,
				chance: 100,
				cooldown: 30,
				lastInteraction: 0,
				proporcao: 50
			};
		}

		if (group.interact.voteInPolls === undefined) {
			group.interact.voteInPolls = true;
		}

		group.interact.voteInPolls = !group.interact.voteInPolls;
		await this.database.saveGroup(group);

		const response = group.interact.voteInPolls
			? "📊 Votação automática em enquetes **ativada** para este grupo.\n\nO bot escolherá uma opção e votará nas enquetes recebidas."
			: "📊 Votação automática em enquetes **desativada** para este grupo.";

		return new ReturnMessage({
			chatId: group.id,
			content: response
		});
	}

	/**
	 * Define o cooldown para interações automáticas
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setInteractionCooldown(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Inicializa objeto de interação se não existir
		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				chance: 100, // Padrão: 1%
				cooldown: 30, // Padrão: 30 minutos
				lastInteraction: 0,
				proporcao: 50
			};
		}

		// Verifica se valor de cooldown foi fornecido
		if (args.length === 0 || isNaN(parseInt(args[0]))) {
			return new ReturnMessage({
				chatId: group.id,
				content: `🕐 Cooldown atual: ${group.interact.cooldown} minutos\n\nUse !g-interagir-cd [minutos] para alterar. Valores entre ${MIN_INTERACT_COOLDOWN} minutos e 12 horas (${MAX_INTERACT_COOLDOWN} minutos).`
			});
		}

		// Analisa e valida o cooldown
		let textoMinimo = "";
		let textoMaximo = "";

		const pedido = parseInt(args[0]);
		const cooldown = clampInteractCooldown(pedido);
		if (pedido < MIN_INTERACT_COOLDOWN) {
			textoMinimo = ` (mínimo de ${MIN_INTERACT_COOLDOWN} minutos)`;
		}

		if (pedido > MAX_INTERACT_COOLDOWN) {
			textoMaximo = ` (máximo de 12 horas / ${MAX_INTERACT_COOLDOWN} minutos)`;
		}

		telemetry.setAttrs({
			"ravena.interact.cooldown_min": cooldown,
			"ravena.interact.cooldown_clamped": cooldown !== pedido
		});

		// Atualiza cooldown
		group.interact.cooldown = cooldown;

		// Salva mudanças
		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `🕐 Cooldown de interações definido para ${cooldown} minutos${textoMinimo}${textoMaximo}.`
		});
	}

	/**
	 * Define a chance para interações automáticas
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setInteractionChance(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Inicializa objeto de interação se não existir
		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				chance: 100, // Padrão: 1%
				cooldown: 30, // Padrão: 30 minutos
				lastInteraction: 0,
				proporcao: 50
			};
		}

		if (group.interact.proporcao === undefined) {
			group.interact.proporcao = 50;
		}

		// Verifica se valor de chance foi fornecido
		if (args.length === 0 || isNaN(parseInt(args[0]))) {
			const chanceExibida =
				group.interact.chance >= 100
					? Math.round(group.interact.chance / 100)
					: group.interact.chance;
			return new ReturnMessage({
				chatId: group.id,
				content: `📊 Chance atual: ${chanceExibida}%\n\nUse !g-interagir-chance [1-100] para alterar. Valores entre 1% e 100%.`
			});
		}

		let textoMaximo = "";
		let textoMinimo = "";
		// Analisa e valida a chance
		const rawChance = parseInt(args[0]);
		let chancePercent = rawChance;
		if (rawChance > 100) {
			// Suporte ao formato antigo em basis points (ex: 500 para 5%)
			chancePercent = Math.round(rawChance / 100);
		}
		if (chancePercent < 1) {
			chancePercent = 1;
			textoMinimo = " (mínimo de 1%)";
		}
		if (chancePercent > 100) {
			chancePercent = 100;
			textoMaximo = " (máximo de 100%)";
		}

		// Atualiza chance em base 10000 (1% = 100, 100% = 10000)
		group.interact.chance = chancePercent * 100;

		// Salva mudanças
		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `📊 Chance de interações definida para ${chancePercent}%${textoMinimo}${textoMaximo}.`
		});
	}

	/**
	 * Define a proporção de interação automática (chance para IA vs comandos)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setInteractionProportion(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Inicializa objeto de interação se não existir
		if (!group.interact) {
			group.interact = {
				enabled: false,
				useCmds: true,
				chance: 100, // Padrão: 1%
				cooldown: 30, // Padrão: 30 minutos
				lastInteraction: 0,
				proporcao: 50
			};
		}

		if (group.interact.proporcao === undefined) {
			group.interact.proporcao = 50;
		}

		const helperText = `Para usar apenas *IA* na interação, envie:\n!g-interagir-proporcao 100\n\nPara usar apenas *comandos* na interação, envie:\n!g-interagir-proporcao 0`;

		// Verifica se valor da proporção foi fornecido
		if (args.length === 0 || isNaN(parseInt(args[0]))) {
			return new ReturnMessage({
				chatId: group.id,
				content: `📊 Proporção de interação atual: ${group.interact.proporcao}% para IA e ${100 - group.interact.proporcao}% para comandos.\n\nUse !g-interagir-proporcao [0-100] para alterar.\n\n${helperText}`
			});
		}

		// Analisa e valida a proporção
		let proporcao = parseInt(args[0]);
		if (proporcao < 0) proporcao = 0;
		if (proporcao > 100) proporcao = 100;

		// Atualiza proporção
		group.interact.proporcao = proporcao;

		// Salva mudanças
		await this.database.saveGroup(group);

		let fraseSimples = "";
		if (proporcao === 100) {
			fraseSimples = "Usando apenas *IA* para interagir";
		} else if (proporcao === 0) {
			fraseSimples = "Usando apenas *comandos* para interagir";
		} else {
			fraseSimples = `${100 - proporcao}% de chance de usar algum comando, ${proporcao}% de chance de usar IA para interagir`;
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `📊 Proporção de interação definida para ${proporcao}% IA e ${100 - proporcao}% comandos.\n\n_${fraseSimples}_\n\n${helperText}`
		});
	}

	/**
	 * Comando !g-manage sem argumentos para usar no grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async manageCommand(bot, message, args, group, privateManagement) {
		try {
			// Verifica se está em um grupo
			if (!message.group) {
				return new ReturnMessage({
					chatId: message.author,
					content:
						"Você já está em um chat privado comigo. Para gerenciar um grupo, use: !g-manage [nomeDoGrupo] (teste também: !g-painel)"
				});
			}

			const pvCheck = await this.pvSafetyService.ensureGroupPvAllowed(bot, message);
			if (!pvCheck.allowed) {
				return pvCheck.returnMessage;
			}

			// Configura o gerenciamento do grupo pelo PV
			privateManagement[message.author] = group.id;
			WebManagement.getInstance()
				.recordUserGroup(message.author, group.id, group.name)
				.catch(() => {});
			this.logger.info(
				`Usuário ${message.author} ativou gerenciamento do grupo ${group.name} (${group.id}) via comando direto no grupo`
			);

			// Envia mensagem para o autor no PV
			const returnMessagePV = new ReturnMessage({
				chatId: message.author,
				content: `🔧 Você agora está gerenciando o grupo: *${group.name}*${this.buildPausedNotice(group)}\nVocê pode usar os comandos de administração aqui no privado para configurar o grupo sem poluí-lo com mensagens de configuração.\n\n🔥Teste também a administração web enviando: \`!g-painel\``
			});

			// Envia mensagem no grupo
			const returnMessageGroup = new ReturnMessage({
				chatId: group.id,
				content: `✅ ${message.authorName ?? "Administrador"} agora está gerenciando o grupo pelo chat privado.`
			});

			return [returnMessageGroup, returnMessagePV];
		} catch (error) {
			this.logger.error("Erro ao configurar gerenciamento de grupo:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "❌ Erro ao configurar gerenciamento de grupo. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Sets the "online" or "offline" media notification for a platform channel
	 * @param {WhatsAppBot} bot - The bot instance
	 * @param {Object} message - The message object
	 * @param {Array} args - Command arguments
	 * @param {Object} group - The group object
	 * @param {string} platform - The platform name (twitch, kick, youtube)
	 * @param {string} mode - The mode (on or off)
	 * @returns {Promise<ReturnMessage>} Return message
	 */
	async setStreamMedia(bot, message, args, group, platform, mode = null) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		this.logger.debug(`[setStreamMedia] Recebido pedido para: ${args.join("|")}, modo ${mode}`);

		// Determina o modo (vídeo, online ou offline) a partir dos argumentos
		if (args.length > 0) {
			const modeArg = args[0].toLowerCase();
			if (modeArg === "on" || modeArg === "online") {
				mode = "on";
				args = args.slice(1);
			} else if (modeArg === "off" || modeArg === "offline") {
				mode = "off";
				args = args.slice(1);
			} else if (VIDEO_PLATFORMS.has(platform) && (modeArg === "video" || modeArg === "videos")) {
				mode = "video";
				args = args.slice(1);
			}
		}

		if (!mode) {
			mode = VIDEO_PLATFORMS.has(platform) ? "video" : "on";
		}

		// Validate and get channel name
		const channelName = await this.validateChannelName(bot, message, args, group, platform);

		// If validateChannelName returned a ReturnMessage, return it
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Find the channel configuration
		const channelConfig = this.findChannelConfig(group, platform, channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do ${platform} não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}

		// Verify if this is a reply to a message
		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);

		let configKey = "onConfig";
		if (mode === "video") {
			configKey = "videoConfig";
		} else if (mode === "off") {
			configKey = "offConfig";
		}

		const modeDesc =
			mode === "video" ? "novo vídeo" : mode === "on" ? "live online" : "live offline";

		if (!quotedMsg && args.length <= 1) {
			this.logger.debug(`[stream media] no quoted`, { quotedMsg, message });

			if (message.isQuoted) {
				return new ReturnMessage({
					chatId: group.id,
					content: `Ocorreu um erro e não consegui buscar a mensagem que você marcou.`
				});
			} else {
				// Reset to default if no quoted message and no additional args
				if (mode === "video") {
					channelConfig.videoConfig = this.createDefaultNotificationConfig(
						platform,
						channelName,
						"video"
					);
				} else if (mode === "on") {
					channelConfig.onConfig = this.createDefaultNotificationConfig(
						platform,
						channelName,
						"on"
					);
				} else {
					channelConfig.offConfig = { media: [] };
				}
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content: `Configuração de notificação "${modeDesc}" para o canal ${channelName} redefinida para o padrão.`
				});
			}
		}

		if (!quotedMsg) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Este comando deve ser usado como resposta a uma mensagem ou mídia para definir a notificação."
			});
		}

		// Handle media message
		try {
			// Create media configuration
			const mediaConfig = {
				type: "text",
				content:
					quotedMsg.caption ?? quotedMsg.content ?? quotedMsg.body ?? quotedMsg._data.body ?? ""
			};

			// For media messages, add the media type
			let mediaType = "text";
			if (quotedMsg.hasMedia) {
				this.logger.debug(`[stream] hasMedia`, quotedMsg);
				const media = await quotedMsg.downloadMedia({ keep: true });
				mediaType = media.mimetype.split("/")[0]; // 'image', 'audio', 'video', etc.
				let fileExt = media.mimetype.split("/")[1];

				// Sticker animado ou GIF PRECISAM ser uma url
				let mediaUrl = false;

				// GIF transformar em sticker animado
				if (quotedMsg.type.toLowerCase() === "gif") {
					mediaType = "sticker";
					mediaUrl = await bot.convertToSquareAnimatedGif(media.data, true);
				}

				if (media.stickerGif) {
					// Caso especial: sticker animado é URL
					mediaType = "sticker";
					mediaUrl = media.stickerGif;
				}

				if (quotedMsg.type.toLowerCase() === "voice") {
					mediaType = "voice";
				}

				// Sticker tem mimetype image, corrige
				if (quotedMsg.type.toLowerCase() === "sticker") {
					mediaType = "sticker";
				}

				// Save media file
				if (fileExt.includes(";")) {
					fileExt = fileExt.split(";")[0];
				}

				mediaConfig.type = mediaType;

				if (mediaUrl) {
					mediaConfig.content = mediaUrl;
				} else {
					const fileName = `${Date.now()}-${Math.floor(Math.random() * 1000)}.${fileExt}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "livestream",
						mimetype: media.mimetype
					});

					this.logger.info(`[channelConfig] Mídia salva no storage: ${fileName} (${group.id})`);

					mediaConfig.content = fileName;
					mediaConfig.caption = quotedMsg.caption ?? "";
				}
			}

			// Initialize the config if it doesn't exist
			if (!channelConfig[configKey]) {
				channelConfig[configKey] = { media: [] };
			}

			// Make sure media array exists
			if (!channelConfig[configKey].media) {
				channelConfig[configKey].media = [];
			}

			// FIX: Check if we already have a media of this type
			const existingMediaIndex = channelConfig[configKey].media.findIndex(
				(m) => m.type === mediaConfig.type
			);

			if (existingMediaIndex !== -1) {
				// Replace just this media type entry
				channelConfig[configKey].media[existingMediaIndex] = mediaConfig;
			} else {
				// Add the new media entry
				channelConfig[configKey].media.push(mediaConfig);
			}

			await this.database.saveGroup(group);

			const mediaTypeDesc = {
				text: "texto",
				image: "imagem",
				audio: "áudio",
				video: "vídeo",
				voice: "audio de voz",
				sticker: "sticker"
			};

			return new ReturnMessage({
				chatId: group.id,
				content: `Configuração de notificação "${modeDesc}" para o canal ${channelName} atualizada com sucesso.\n\nAdicionado conteúdo do tipo: ${mediaTypeDesc[mediaType] || mediaType}\n\nPara remover este tipo de conteúdo, use:\n!g-${platform}-midia-del ${mode} ${mediaType} ${channelName}`
			});
		} catch (error) {
			this.logger.error(
				`Erro ao configurar notificação "${mode}" para o canal ${channelName}:`,
				error
			);

			return new ReturnMessage({
				chatId: group.id,
				content: `Erro ao configurar notificação: ${error.message}`
			});
		}
	}
	/**
	 * Remove um tipo específico de mídia da configuração de stream
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @param {string} platform - Plataforma (twitch, kick, youtube)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async deleteStreamMedia(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se todos os argumentos necessários foram fornecidos
		if (args.length < 2) {
			const modesAllowed = VIDEO_PLATFORMS.has(platform) ? "[video/on/off]" : "[on/off]";
			return new ReturnMessage({
				chatId: group.id,
				content: `Argumentos insuficientes. Uso: !g-${platform}-midia-del ${modesAllowed} [tipo] <canal>\n\nOnde:\n- ${modesAllowed}: Especifica o tipo de notificação\n- [tipo]: Tipo de mídia (text, image, audio, video, sticker)`
			});
		}

		// Determina o modo
		const mode = args[0].toLowerCase();
		if (VIDEO_PLATFORMS.has(platform)) {
			if (!["video", "on", "off"].includes(mode)) {
				return new ReturnMessage({
					chatId: group.id,
					content: `Modo inválido: ${mode}. Para ${STREAM_PLATFORM_LABELS[platform]}, use "video", "on" ou "off".`
				});
			}
		} else {
			if (mode !== "on" && mode !== "off") {
				return new ReturnMessage({
					chatId: group.id,
					content: `Modo inválido: ${mode}. Use "on" ou "off".`
				});
			}
		}

		// Determina o tipo de mídia
		const mediaType = args[1].toLowerCase();
		if (!["text", "image", "audio", "video", "sticker"].includes(mediaType)) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Tipo de mídia inválido: ${mediaType}. Tipos válidos: text, image, audio, video, sticker`
			});
		}

		// Valida e obtém o nome do canal
		const channelName = await this.validateChannelName(
			bot,
			message,
			args.slice(2),
			group,
			platform
		);

		// Se validateChannelName retornou um ReturnMessage, retorna-o
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Encontra a configuração do canal
		const channelConfig = this.findChannelConfig(group, platform, channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}

		// Seleciona a configuração correta com base no modo
		const configKey = mode === "video" ? "videoConfig" : mode === "on" ? "onConfig" : "offConfig";

		// Verifica se a configuração e o array de mídia existem
		if (!channelConfig[configKey] || !channelConfig[configKey].media) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Nenhuma mídia configurada para ${mode} no canal ${channelName}.`
			});
		}

		// Filtra para remover o tipo de mídia especificado
		const originalLength = channelConfig[configKey].media.length;
		channelConfig[configKey].media = channelConfig[configKey].media.filter(
			(item) => item.type !== mediaType
		);

		// Verifica se algo foi removido
		if (channelConfig[configKey].media.length === originalLength) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Nenhuma mídia do tipo "${mediaType}" encontrada para ${mode} no canal ${channelName}.`
			});
		}

		// Salva a configuração atualizada
		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: `Mídia do tipo "${mediaType}" removida com sucesso da configuração ${mode} para o canal ${channelName}.`
		});
	}

	/**
	 * Define a foto do grupo para quando uma stream ficar online/offline
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @param {string} platform - Plataforma (twitch, kick, youtube)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setStreamGroupPhoto(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se o bot é administrador do grupo
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar a foto do grupo, o bot precisa ser um administrador."
			});
		}

		// Determina o modo (on/off) e se é comando de remoção
		let mode = "on";
		let isDelete = false;

		const delIdx = args.findIndex((a) =>
			["del", "delete", "remover", "remove", "limpar"].includes(a.toLowerCase())
		);
		if (delIdx !== -1) {
			isDelete = true;
			args.splice(delIdx, 1);
		}

		const modeIdx = args.findIndex((a) =>
			["on", "online", "off", "offline"].includes(a.toLowerCase())
		);
		if (modeIdx !== -1) {
			const modeVal = args[modeIdx].toLowerCase();
			mode = modeVal === "off" || modeVal === "offline" ? "off" : "on";
			args.splice(modeIdx, 1);
		}

		// Valida e obtém o nome do canal
		const channelName = await this.validateChannelName(bot, message, args, group, platform);

		// Se validateChannelName retornou um ReturnMessage, retorna-o
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Encontra a configuração do canal
		const channelConfig = this.findChannelConfig(group, platform, channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}

		if (isDelete) {
			if (mode === "on") {
				delete channelConfig.groupPhotoOnline;
			} else {
				delete channelConfig.groupPhotoOffline;
			}
			await this.database.saveGroup(group);
			return new ReturnMessage({
				chatId: group.id,
				content: `🗑️ Configuração de foto do grupo para eventos ${mode === "on" ? "online" : "offline"} do canal ${channelName} removida.`
			});
		}

		let mediaData = null;
		let capturedFromCurrentGroup = false;

		// 1. Tenta obter da mensagem citada
		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
		if (quotedMsg && quotedMsg.hasMedia) {
			try {
				const media = await quotedMsg.downloadMedia();
				if (media && media.mimetype && media.mimetype.startsWith("image/")) {
					// Salva arquivo no disco em vez de base64 no banco
					const ext = media.mimetype.split("/")[1].split(";")[0] || "jpg";
					const fileName = `group-photo-${Date.now()}-${Math.floor(Math.random() * 1000)}.${ext}`;

					await storageService.upload(media.data, fileName, {
						groupId: group.id,
						category: "group-photos",
						mimetype: media.mimetype
					});
					mediaData = fileName;
				}
			} catch (error) {
				this.logger.error("Erro ao baixar mídia da mensagem citada:", error);
			}
		}

		// 2. Se não encontrou na mensagem citada, verifica a mensagem atual
		if (!mediaData && message.type === "image" && message.content) {
			let imageData = message.content.data;
			if (!imageData && typeof message.downloadMedia === "function") {
				try {
					const media = await message.downloadMedia();
					imageData = media?.data;
				} catch (e) {
					this.logger.error("Erro ao baixar imagem da mensagem atual:", e);
				}
			}

			if (imageData) {
				const ext =
					(message.content.mimetype || "image/jpeg").split("/")[1]?.split(";")[0] || "jpg";
				const fileName = `group-photo-${Date.now()}-${Math.floor(Math.random() * 1000)}.${ext}`;

				await storageService.upload(imageData, fileName, {
					groupId: group.id,
					category: "group-photos",
					mimetype: message.content.mimetype || "image/jpeg"
				});
				mediaData = fileName;
			}
		}

		// 3. Se usado sem foto anexada/citada, captura a foto atual do grupo no WhatsApp
		if (!mediaData) {
			try {
				let currentPhotoUrl = null;
				if (typeof bot.getProfilePictureUrl === "function") {
					currentPhotoUrl = await bot.getProfilePictureUrl(group.id);
				}
				if (currentPhotoUrl) {
					const response = await axios.get(currentPhotoUrl, {
						responseType: "arraybuffer",
						timeout: 10000
					});
					if (response.data && response.data.length > 0) {
						const fileName = `group-photo-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`;

						await storageService.upload(response.data, fileName, {
							groupId: group.id,
							category: "group-photos",
							mimetype: "image/jpeg"
						});
						mediaData = fileName;
						capturedFromCurrentGroup = true;
					}
				}
			} catch (photoErr) {
				this.logger.warn(
					`Erro ao capturar foto atual do grupo ${group.id}:`,
					photoErr.message || photoErr
				);
			}
		}

		// Se não há mídia obtida nem capturada, instrui o usuário
		if (!mediaData) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`⚠️ Não foi possível capturar a foto atual do grupo (ou o grupo não possui foto definida no WhatsApp).\n\n` +
					`Para definir a foto do grupo para eventos ${mode === "on" ? "online" : "offline"} do canal ${channelName}, envie uma imagem junto com o comando na legenda ou responda a uma imagem.`
			});
		}

		// Salva a configuração de foto
		if (mode === "on") {
			channelConfig.groupPhotoOnline = mediaData;
		} else {
			channelConfig.groupPhotoOffline = mediaData;
		}

		// Ativa mudança de foto se não estiver ativa
		if (!channelConfig.changePhotoOnEvent) {
			channelConfig.changePhotoOnEvent = true;
		}

		await this.database.saveGroup(group);

		const originMsg = capturedFromCurrentGroup
			? "📸 Foto atual do grupo capturada e configurada com sucesso"
			: "✅ Foto enviada configurada com sucesso";

		return new ReturnMessage({
			chatId: group.id,
			content: `${originMsg} para eventos ${mode === "on" ? "online" : "offline"} do canal ${channelName}.\n\nA alteração de foto do grupo para eventos deste canal foi automaticamente ativada.`
		});
	}

	/**
	 * Manipulador unificado para comandos de título de stream
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @param {string} platform - Plataforma (twitch, kick, youtube)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setStreamTitle(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Determina o modo (online/offline) a partir dos argumentos
		let mode = "on";
		let titleArgs = [...args];

		if (args.length > 0) {
			const modeArg = args[0].toLowerCase();
			if (modeArg === "on" || modeArg === "online") {
				mode = "on";
				titleArgs = args.slice(1); // Remove o primeiro argumento
			} else if (modeArg === "off" || modeArg === "offline") {
				mode = "off";
				titleArgs = args.slice(1); // Remove o primeiro argumento
			}
		}

		// Separa o primeiro argumento como possível nome de canal e o resto como título
		let channelArg = null;
		let customTitle = null;

		if (titleArgs.length > 0) {
			// Verifica se o primeiro argumento é um canal configurado
			const firstArg = titleArgs[0].toLowerCase();
			const channels = this.getChannelConfig(group, platform);
			const isChannelArg = channels.some((c) => c.channel.toLowerCase() === firstArg);

			if (isChannelArg) {
				channelArg = firstArg;
				customTitle = titleArgs.slice(1).join(" ");
			} else if (channels.length === 1) {
				// Se há apenas um canal configurado, usa ele
				channelArg = channels[0].channel;
				customTitle = titleArgs.join(" ");
			} else if (channels.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content: `Nenhum canal de ${platform} configurado. Use !g-${platform}-canal <nome do canal> para configurar.`
				});
			} else {
				// Múltiplos canais, nenhum especificado
				const channelsList = channels.map((c) => c.channel).join(", ");

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Múltiplos canais de ${platform} configurados. Especifique o canal:\n` +
						`!g-${platform}-titulo ${mode} <canal> <título>\n\n` +
						`Canais configurados: ${channelsList}`
				});
			}
		} else if (
			args.length === 0 ||
			(args.length === 1 && (args[0] === "on" || args[0] === "off"))
		) {
			// Sem argumentos além do modo, verifica se há apenas um canal
			const channels = this.getChannelConfig(group, platform);

			if (channels.length === 1) {
				channelArg = channels[0].channel;
				customTitle = null; // Removerá o título personalizado
			} else if (channels.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content: `Nenhum canal de ${platform} configurado. Use !g-${platform}-canal <nome do canal> para configurar.`
				});
			} else {
				// Múltiplos canais, nenhum especificado
				const channelsList = channels.map((c) => c.channel).join(", ");

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Múltiplos canais de ${platform} configurados. Especifique o canal:\n` +
						`!g-${platform}-titulo ${mode} <canal>\n\n` +
						`Canais configurados: ${channelsList}`
				});
			}
		}

		// Encontra a configuração do canal
		const channelConfig = this.findChannelConfig(group, platform, channelArg);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal de ${platform} não configurado: ${channelArg}. Use !g-${platform}-canal ${channelArg} para configurar.`
			});
		}

		// Verifica se o bot é administrador para alterar título
		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar o título do grupo, o bot precisa ser um administrador."
			});
		}

		// Atualiza ou remove título personalizado com base no modo
		if (mode === "on") {
			if (customTitle === null || customTitle === "") {
				delete channelConfig.onlineTitle;
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Título personalizado para eventos "online" do canal ${channelArg} removido.\n` +
						`O bot irá substituir automaticamente "OFF" por "ON" no título do grupo quando o canal ficar online.`
				});
			} else {
				channelConfig.onlineTitle = customTitle;
			}
		} else {
			if (customTitle === null || customTitle === "") {
				delete channelConfig.offlineTitle;
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content:
						`Título personalizado para eventos "offline" do canal ${channelArg} removido.\n` +
						`O bot irá substituir automaticamente "ON" por "OFF" no título do grupo quando o canal ficar offline.`
				});
			} else {
				channelConfig.offlineTitle = customTitle;
			}
		}

		// Ativa mudança de título se não estiver ativa
		if (!channelConfig.changeTitleOnEvent) {
			channelConfig.changeTitleOnEvent = true;
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content:
				`Título personalizado para eventos "${mode}" do canal ${channelArg} definido: "${customTitle}"\n` +
				`Alteração de título para eventos foi ativada.`
		});
	}

	/**
	 * Lista todas as variáveis disponíveis para uso em comandos personalizados
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async listVariables(bot, message, args, group) {
		try {
			const chatId = message.group ?? message.author;

			// Obtém variáveis personalizadas do banco de dados
			const customVariables = await this.database.getCustomVariables();

			// Lista de variáveis de sistema
			const systemVariables = [
				{ name: "{day}", description: "Nome do dia atual (ex: Segunda-feira)" },
				{ name: "{date}", description: "Data atual" },
				{ name: "{time}", description: "Hora atual" },
				{ name: "{data-hora}", description: "Hora atual (apenas o número)" },
				{ name: "{data-minuto}", description: "Minuto atual (apenas o número)" },
				{ name: "{data-segundo}", description: "Segundo atual (apenas o número)" },
				{ name: "{data-dia}", description: "Dia atual (apenas o número)" },
				{ name: "{data-mes}", description: "Mês atual (apenas o número)" },
				{ name: "{data-ano}", description: "Ano atual (apenas o número)" }
			];

			// Lista de variáveis de números aleatórios
			const randomVariables = [
				{ name: "{randomPequeno}", description: "Número aleatório de 1 a 10" },
				{ name: "{randomMedio}", description: "Número aleatório de 1 a 100" },
				{ name: "{randomGrande}", description: "Número aleatório de 1 a 1000" },
				{ name: "{randomMuitoGrande}", description: "Número aleatório de 1 a 10000" },
				{ name: "{rndDado-X}", description: "Simula dado de X lados (substitua X pelo número)" },
				{
					name: "{rndDadoRange-X-Y}",
					description: "Número aleatório entre X e Y (substitua X e Y)"
				},
				{ name: "{somaRandoms}", description: "Soma dos números aleatórios anteriores na mensagem" }
			];

			// Lista de variáveis de contexto
			const contextVariables = [
				{ name: "{pessoa}", description: "Nome do autor da mensagem" },
				{ name: "{nomeAutor}", description: "Nome do autor da mensagem (mesmo que {pessoa})" },
				{ name: "{group}", description: "Nome do grupo" },
				{ name: "{nomeCanal}", description: "Nome do grupo (mesmo que {group})" },
				{ name: "{nomeGrupo}", description: "Nome do grupo (mesmo que {group})" },
				{ name: "{contador}", description: "Número de vezes que o comando foi executado" },
				{
					name: "{mention}",
					description:
						"Marca a pessoa mencionada (na própria mensage, na mensagem resposta ou alguém aleatório). A cada ocorrência pega um mention diferente"
				},
				{
					name: "{singleMention}",
					description:
						"Igual ao {mention}, mas troca todas as ocorrências da variável pra mesma ao invés de escolher outro membro aleatório"
				},
				{
					name: "{mentionOuEu}",
					description:
						"Igual ao {singleMention}, mas ao invés de escolher um membro aleatório caso não exista mention, marca quem enviou a mensagem"
				},
				{
					name: "{mentionAll}",
					description:
						"Marca silenciosamente todos os membros do grupo (exceto quem usou !ignorar), sem adicionar texto na mensagem"
				},
				{ name: "{mention-5511999999999@c.us}", description: "Menciona usuário específico" }
			];

			// Lista de variáveis de API
			const apiVariables = [
				{ name: "{reddit-XXXX}", description: "Busca mídia em um subreddit" },
				{ name: "{API#GET#TEXT#url}", description: "Faz uma requisição GET e retorna o texto" },
				{
					name: "{API#GET#JSON#url\ntemplate}",
					description:
						"Faz uma requisição GET e formata o JSON com [campo.subcampo] e/ou ${IMG#dados.variavel} para enviar a URL de um campo como imagem"
				},
				{
					name: "{API#POST#TEXT#url?param=valor}",
					description: "Faz uma requisição POST com parâmetros (também aceita JSON e FORM)"
				},
				{
					name: "{API#GET#IMAGE#url}",
					description:
						"Baixa e envia uma imagem de uma URL (também aceita POST e FORM, headers #HEADER#Nome=valor, ou caminho JSON na linha seguinte; o texto ao redor vira legenda). GIF animado e WebP animado são convertidos para MP4 com gifPlayback (animam no celular); imagem parada vai como imagem"
				},
				{
					name: "{API#GET#VIDEO#url} / {API#GET#AUDIO#url}",
					description:
						"Baixa e envia um vídeo (MP4/WebM) ou um áudio (MP3/Ogg/WAV) de uma URL — mesma sintaxe de {API#...#IMAGE#url}, incluindo template JSON com ${VID#caminho}/${AUD#caminho}"
				},
				{
					name: "{img-https://...} / {vid-https://...} / {aud-https://...}",
					description:
						"Baixa e envia imagem, vídeo ou áudio diretamente a partir de uma URL pública"
				}
			];

			// Lista de variáveis de arquivo
			const fileVariables = [
				{ name: "{file-nomeArquivo}", description: "Envia arquivo da pasta 'data/media/'" },
				{ name: "{file-pasta/}", description: "Envia até 5 arquivos da pasta 'data/media/pasta/'" }
			];

			// Lista de variáveis de comando
			const commandVariables = [
				{
					name: "{cmd-!comando arg1 arg2}",
					description: "Executa outro comando (criando um alias)"
				}
			];

			// Lista de variáveis de Boas Vindas/despedidas
			const welcomeVaribles = [
				{ name: "{pessoa}", description: "Nome(s) da(s) pessoa(s) adicionada(s) no grupo" },
				{ name: "{tituloGrupo}", description: "Título do grupo no whatsApp" },
				{ name: "{nomeGrupo}", description: "ID do grupo na ravena" }
			];

			// Constrói a mensagem de resposta
			let response = `*📝 Variáveis Disponíveis para Comandos Personalizados*\n\n> Quando você colocar {estas} {coisas} na resposta de um comando, o bot irár substituir por um texto conforme a tabela apresentada abaixo.\n\n`;

			// Adiciona variáveis de boas vindas/despedida
			response += `🚪 *Boas vindas/despedidas*:\n`;
			for (const variable of welcomeVaribles) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de sistema
			response += `🕐 *Variáveis de Sistema*:\n`;
			for (const variable of systemVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de números aleatórios
			response += `🎲 *Variáveis de Números Aleatórios*:\n`;
			for (const variable of randomVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de contexto
			response += `👤 *Variáveis de Contexto*:\n`;
			for (const variable of contextVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de API
			response += `🌐 *Variáveis de API*:\n`;
			for (const variable of apiVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de arquivo
			response += `📁 *Variáveis de Arquivo*:\n`;
			for (const variable of fileVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis de comando
			response += `⚙️ *Variáveis de Comando*:\n`;
			for (const variable of commandVariables) {
				response += `• ${variable.name} - ${variable.description}\n`;
			}
			response += "\n";

			// Adiciona variáveis personalizadas
			if (customVariables && Object.keys(customVariables).length > 0) {
				response += `🔍 *Variáveis Personalizadas*:\n`;
				for (const [key, value] of Object.entries(customVariables)) {
					const valueType = Array.isArray(value)
						? `Array com ${value.length} items`
						: typeof value === "string"
							? "Texto"
							: typeof value;

					response += `• {${key}} - ${valueType}\n`;
				}
			}

			return new ReturnMessage({
				chatId,
				content: response
			});
		} catch (error) {
			this.logger.error("Erro ao listar variáveis:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao listar variáveis disponíveis. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Métodos auxiliares para encaminhar comandos unificados para cada plataforma específica
	 */

	// Métodos para mídia
	async setTwitchMedia(bot, message, args, group) {
		return this.setStreamMedia(bot, message, args, group, "twitch");
	}

	async setKickMedia(bot, message, args, group) {
		return this.setStreamMedia(bot, message, args, group, "kick");
	}

	async setYoutubeMedia(bot, message, args, group) {
		return this.setStreamMedia(bot, message, args, group, "youtube");
	}

	// Métodos para excluir mídia
	async deleteTwitchMedia(bot, message, args, group) {
		return this.deleteStreamMedia(bot, message, args, group, "twitch");
	}

	async deleteKickMedia(bot, message, args, group) {
		return this.deleteStreamMedia(bot, message, args, group, "kick");
	}

	async deleteYoutubeMedia(bot, message, args, group) {
		return this.deleteStreamMedia(bot, message, args, group, "youtube");
	}

	// Métodos para título
	async setTwitchTitle(bot, message, args, group) {
		return this.setStreamTitle(bot, message, args, group, "twitch");
	}

	async setKickTitle(bot, message, args, group) {
		return this.setStreamTitle(bot, message, args, group, "kick");
	}

	async setYoutubeTitle(bot, message, args, group) {
		return this.setStreamTitle(bot, message, args, group, "youtube");
	}

	// Métodos para foto do grupo
	async setTwitchGroupPhoto(bot, message, args, group) {
		return this.setStreamGroupPhoto(bot, message, args, group, "twitch");
	}

	async setKickGroupPhoto(bot, message, args, group) {
		return this.setStreamGroupPhoto(bot, message, args, group, "kick");
	}

	async setYoutubeGroupPhoto(bot, message, args, group) {
		return this.setStreamGroupPhoto(bot, message, args, group, "youtube");
	}

	async toggleStreamPhotoChange(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const channelName = await this.validateChannelName(bot, message, args, group, platform);
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		const channelConfig = this.findChannelConfig(group, platform, channelName);
		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para alterar a foto do grupo, o bot precisa ser um administrador. " +
					"Por favor, adicione o bot como administrador e tente novamente."
			});
		}

		channelConfig.changePhotoOnEvent = !channelConfig.changePhotoOnEvent;
		await this.database.saveGroup(group);

		const status = channelConfig.changePhotoOnEvent ? "ativada" : "desativada";
		if (channelConfig.changePhotoOnEvent) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					`Alteração de foto do grupo para eventos do canal ${channelName} ${status}.\n\n` +
					`• Ao ficar online: usa foto online configurada ou thumbnail da stream\n` +
					`• Ao ficar offline: usa foto offline configurada ou restaura foto anterior\n\n` +
					`Para configurar fotos personalizadas:\n` +
					`!g-${platform}-fotoGrupo on ${channelName}\n` +
					`!g-${platform}-fotoGrupo off ${channelName}`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `Alteração de foto do grupo para eventos do canal ${channelName} ${status}.`
			});
		}
	}

	async toggleTwitchPhotoChange(bot, message, args, group) {
		return this.toggleStreamPhotoChange(bot, message, args, group, "twitch");
	}

	async toggleKickPhotoChange(bot, message, args, group) {
		return this.toggleStreamPhotoChange(bot, message, args, group, "kick");
	}

	async toggleYoutubePhotoChange(bot, message, args, group) {
		return this.toggleStreamPhotoChange(bot, message, args, group, "youtube");
	}

	/**
	 * Define horários permitidos para um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdInteragir(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 1) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça um nome de comando. Exemplo: !g-cmd-setInteragir comando"
			});
		}

		const commandName = args[0];
		const emoji = args[1];

		// Verifica se é um comando personalizado
		const customCommands = await this.database.getCustomCommands(group.id);
		const customCommand = customCommands.find(
			(cmd) => cmd.startsWith === commandName && !cmd.deleted
		);

		if (customCommand) {
			if (customCommand.ignoreInteract) {
				customCommand.ignoreInteract = false;
			} else {
				customCommand.ignoreInteract = true;
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, customCommand);

			// Limpa cache de comandos para garantir que o comando atualizado seja carregado
			this.database.clearCache(`commands:${group.id}`);

			// Recarrega comandos
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Definido '${commandName}' para ${customCommand.ignoreInteract ? "*não*" : ""}ser usado nas interações aleatórias`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
		});
	}

	/**
	 * Define horários permitidos para um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdAdmin(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 1) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça um nome de comando. Exemplo: !g-cmd-setAdm comando"
			});
		}

		const commandName = args[0];
		const emoji = args[1];

		// Verifica se é um comando personalizado
		const customCommands = await this.database.getCustomCommands(group.id);
		const customCommand = customCommands.find(
			(cmd) => cmd.startsWith === commandName && !cmd.deleted
		);

		if (customCommand) {
			if (!customCommand.adminOnly) {
				customCommand.adminOnly = true;
			} else {
				customCommand.adminOnly = false;
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, customCommand);

			// Limpa cache de comandos para garantir que o comando atualizado seja carregado
			this.database.clearCache(`commands:${group.id}`);

			// Recarrega comandos
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Definido '${commandName}' para ${customCommand.adminOnly ? "apenas administradores" : "sem restrição de adm"}`
			});
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
		});
	}
	/**
	 * Define horários permitidos para um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdAllowedHours(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do comando e, opcionalmente, os horários permitidos. Exemplo: !g-cmd-setHoras comando 08:00 20:00"
			});
		}

		// Obtém o nome do comando
		const commandName = args[0];

		// Obtém os horários (start e end)
		let startTime = null;
		let endTime = null;

		if (args.length >= 3) {
			startTime = args[1];
			endTime = args[2];

			// Valida o formato das horas (HH:MM)
			const timeRegex = /^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$/;
			if (!timeRegex.test(startTime) || !timeRegex.test(endTime)) {
				return new ReturnMessage({
					chatId: group.id,
					content: "Formato de hora inválido. Use o formato HH:MM, por exemplo: 08:00 20:00"
				});
			}
		}

		// Busca o comando personalizado
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find((cmd) => cmd.startsWith === commandName && !cmd.deleted);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
			});
		}

		// Inicializa ou atualiza a propriedade allowedTimes
		if (!command.allowedTimes) {
			command.allowedTimes = {};
		}

		// Se não forneceu horários, remove a restrição
		if (!startTime || !endTime) {
			if (command.allowedTimes) {
				delete command.allowedTimes.start;
				delete command.allowedTimes.end;

				// Se não houver mais restrições, remove a propriedade inteira
				if (!command.allowedTimes.daysOfWeek || command.allowedTimes.daysOfWeek.length === 0) {
					delete command.allowedTimes;
				}
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, command);

			// Limpa cache de comandos
			this.database.clearCache(`commands:${group.id}`);
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Restrição de horário removida para o comando '${commandName}'.`
			});
		}

		// Atualiza os horários permitidos
		command.allowedTimes.start = startTime;
		command.allowedTimes.end = endTime;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos
		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `🕰️ Horários para o comando _${commandName}_:
* 🟢 *Habilitado*: ${startTime} às ${endTime}
* 🔴 *Desabilitado*: ${endTime} às ${startTime}`
		});
	}

	/**
	 * Define dias permitidos para um comando personalizado
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setCmdAllowedDays(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Por favor, forneça o nome do comando e, opcionalmente, os dias permitidos. Exemplo: !g-cmd-setDias comando seg ter qua"
			});
		}

		// Obtém o nome do comando
		const commandName = args[0];

		// Obtém os dias
		const days = args.slice(1).map((day) => day.toLowerCase());

		// Valida os dias (deve ser seg, ter, qua, qui, sex, sab, dom)
		const validDays = [
			"dom",
			"seg",
			"ter",
			"qua",
			"qui",
			"sex",
			"sab",
			"domingo",
			"segunda",
			"terca",
			"quarta",
			"quinta",
			"sexta",
			"sabado"
		];

		const invalidDays = days.filter((day) => !validDays.includes(day));
		if (invalidDays.length > 0 && days.length > 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Dias inválidos: ${invalidDays.join(", ")}. Use abreviações de três letras (seg, ter, qua, qui, sex, sab, dom).`
			});
		}

		// Busca o comando personalizado
		const commands = await this.database.getCustomCommands(group.id);
		const command = commands.find((cmd) => cmd.startsWith === commandName && !cmd.deleted);

		if (!command) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Comando personalizado '${commandName}' não encontrado.${this.help.naoEncontrado}`
			});
		}

		// Inicializa ou atualiza a propriedade allowedTimes
		if (!command.allowedTimes) {
			command.allowedTimes = {};
		}

		// Se não forneceu dias, remove a restrição
		if (days.length === 0) {
			if (command.allowedTimes) {
				delete command.allowedTimes.daysOfWeek;

				// Se não houver mais restrições, remove a propriedade inteira
				if (!command.allowedTimes.start || !command.allowedTimes.end) {
					delete command.allowedTimes;
				}
			}

			// Atualiza o comando
			await this.database.updateCustomCommand(group.id, command);

			// Limpa cache de comandos
			this.database.clearCache(`commands:${group.id}`);
			await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

			return new ReturnMessage({
				chatId: group.id,
				content: `Restrição de dias removida para o comando '${commandName}'.`
			});
		}

		// Atualiza os dias permitidos
		command.allowedTimes.daysOfWeek = days;

		// Atualiza o comando
		await this.database.updateCustomCommand(group.id, command);

		// Limpa cache de comandos
		this.database.clearCache(`commands:${group.id}`);
		await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(group.id);

		return new ReturnMessage({
			chatId: group.id,
			content: `Dias permitidos para o comando '${commandName}' definidos: ${days.join(", ")}.`
		});
	}

	/**
	 * Abre ou fecha o grupo para que apenas admins possam enviar mensagens
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @param {boolean} setAdminsOnly - Se true, apenas admins podem enviar mensagens
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleGroupMessagesAdminsOnly(bot, message, args, group, setAdminsOnly) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			// Verifica se o bot é administrador do grupo (necessário para esta operação)
			const isAdmin = await this.isBotAdmin(bot, group);

			if (!isAdmin) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						"⚠️ O bot precisa ser administrador do grupo para poder alterar as configurações do grupo."
				});
			}

			// Obtém o chat do grupo
			try {
				const chat = await bot.client.getChatById(group.id);

				// Define configuração de apenas admins para mensagens
				await chat.setMessagesAdminsOnly(setAdminsOnly);

				const statusMsg = setAdminsOnly
					? "🔒 Grupo fechado. Apenas administradores podem enviar mensagens agora."
					: "🔓 Grupo aberto. Todos os participantes podem enviar mensagens agora.";

				return new ReturnMessage({
					chatId: group.id,
					content: statusMsg
				});
			} catch (error) {
				this.logger.error(`Erro ao ${setAdminsOnly ? "fechar" : "abrir"} grupo:`, error);

				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Erro ao ${setAdminsOnly ? "fechar" : "abrir"} grupo: ${error.message}`
				});
			}
		} catch (error) {
			this.logger.error(
				`Erro ao executar comando de ${setAdminsOnly ? "fechar" : "abrir"} grupo:`,
				error
			);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: `❌ Erro ao executar o comando. Por favor, tente novamente.`
			});
		}
	}

	/**
	 * Fecha o grupo para que apenas admins possam enviar mensagens
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	/**
	 * Fecha o grupo para que apenas admins possam enviar mensagens ou agenda fechamento
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async closeGroup(bot, message, args, group) {
		if (!args || args.length === 0) {
			const ret = await this.toggleGroupMessagesAdminsOnly(bot, message, args, group, true);
			if (ret && ret.content && ret.content.startsWith("🔒")) {
				ret.content +=
					"\n\n💡 *Dica:* Você pode agendar o fechamento automático!\n" +
					"• `!g-fechar 13:30` — fecha hoje às 13h30 (ou amanhã se já passou)\n" +
					"• `!g-fechar 13:30 sex` — toda sexta às 13h30\n" +
					"• `!g-fechar 13:30 sex 🔒 Boa noite, pessoal!` — com mensagem personalizada\n" +
					"📋 Use `!g-fechar-lista` para ver os agendamentos e `!g-fechar-del <id>` para remover.\n" +
					"Também é possível configurar pelo `!g-painel`.";
			}
			return ret;
		}

		return this.handleScheduleGroupAction(bot, message, args, group, "fechar");
	}

	/**
	 * Abre o grupo para que todos possam enviar mensagens ou agenda abertura
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async openGroup(bot, message, args, group) {
		if (!args || args.length === 0) {
			const ret = await this.toggleGroupMessagesAdminsOnly(bot, message, args, group, false);
			if (ret && ret.content && ret.content.startsWith("🔓")) {
				ret.content +=
					"\n\n💡 *Dica:* Você pode agendar a abertura automática!\n" +
					"• `!g-abrir 07:30` — abre hoje às 07h30 (ou amanhã se já passou)\n" +
					"• `!g-abrir 07:30 seg` — toda segunda às 07h30\n" +
					"• `!g-abrir 07:30 seg 🔓 Bom dia, pessoal!` — com mensagem personalizada\n" +
					"📋 Use `!g-abrir-lista` para ver os agendamentos e `!g-abrir-del <id>` para remover.\n" +
					"Também é possível configurar pelo `!g-painel`.";
			}
			return ret;
		}

		return this.handleScheduleGroupAction(bot, message, args, group, "abrir");
	}

	/**
	 * Manipula a criação de agendamento de fechar ou abrir o grupo
	 */
	async handleScheduleGroupAction(bot, message, args, group, tipo) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot precisa ser administrador do grupo para poder alterar as configurações do grupo."
			});
		}

		const parsedHora = GrupoAgendamentos.parseHora(args[0]);
		if (!parsedHora) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Horário inválido! Use formatos como "13:30", "13h30", "7:30" ou "07h30".\nExemplo: !g-${tipo} 13:30`
			});
		}

		// 1 argumento: agendamento único para hoje ou amanhã
		if (args.length === 1) {
			try {
				const result = await GrupoAgendamentos.criarAgendamento(
					bot,
					group.id,
					tipo,
					parsedHora.hora,
					parsedHora.minuto,
					null,
					null
				);
				const horaStr = GrupoAgendamentos.formatarHora(parsedHora.hora, parsedHora.minuto);
				const tempoStr = GrupoAgendamentos.formatarTempoRestante(result.diffMs);
				const quando = result.isTomorrow ? "amanhã" : "hoje";
				const acao = tipo === "fechar" ? "fechado" : "aberto";

				return new ReturnMessage({
					chatId: group.id,
					content: `✅ Grupo será *${acao}* ${quando} às *${horaStr}* (${tempoStr}).\n📋 Use \`!g-${tipo}-lista\` para ver todos os agendamentos e \`!g-${tipo}-del ${result.agendamento.id}\` para remover.`
				});
			} catch (error) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ ${error.message}`
				});
			}
		}

		// 2 ou mais argumentos: agendamento semanal recorrente
		const parsedDia = GrupoAgendamentos.parseDiaSemana(args[1]);
		if (parsedDia === null) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Dia da semana inválido! Use abreviações ou nomes como "seg", "ter", "qua", "qui", "sex", "sab", "dom".\nExemplo: !g-${tipo} 13:30 sex`
			});
		}

		let fraseRaw = null;
		if (args.length >= 3) {
			fraseRaw = args.slice(2).join(" ");
			if (fraseRaw.trim().length < 5) {
				return new ReturnMessage({
					chatId: group.id,
					content: "❌ A frase personalizada deve conter no mínimo 5 caracteres."
				});
			}
		}

		try {
			const result = await GrupoAgendamentos.criarAgendamento(
				bot,
				group.id,
				tipo,
				parsedHora.hora,
				parsedHora.minuto,
				parsedDia,
				fraseRaw
			);
			const horaStr = GrupoAgendamentos.formatarHora(parsedHora.hora, parsedHora.minuto);
			const nomeDia = GrupoAgendamentos.DIAS_SEMANA_NOMES[parsedDia];
			const acao = tipo === "fechar" ? "fechado" : "aberto";

			if (result.agendamento.frase) {
				return new ReturnMessage({
					chatId: group.id,
					content: `✅ Todo(a) *${nomeDia}* às *${horaStr}* o grupo será *${acao}* com a mensagem:\n${result.agendamento.frase}\n📋 Use \`!g-${tipo}-lista\` para ver todos os agendamentos e \`!g-${tipo}-del ${result.agendamento.id}\` para remover.`
				});
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: `✅ Todo(a) *${nomeDia}* às *${horaStr}* o grupo será *${acao}* automaticamente.\n📋 Use \`!g-${tipo}-lista\` para ver todos os agendamentos e \`!g-${tipo}-del ${result.agendamento.id}\` para remover.`
				});
			}
		} catch (error) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ ${error.message}`
			});
		}
	}

	/**
	 * Lista agendamentos de fechamento do grupo
	 */
	async listGroupSchedulesClose(bot, message, args, group) {
		return this.listGroupSchedules(bot, message, args, group, "fechar");
	}

	/**
	 * Lista agendamentos de abertura do grupo
	 */
	async listGroupSchedulesOpen(bot, message, args, group) {
		return this.listGroupSchedules(bot, message, args, group, "abrir");
	}

	/**
	 * Método compartilhado para listagem de agendamentos
	 */
	async listGroupSchedules(bot, message, args, group, tipo) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const agendamentos = await GrupoAgendamentos.listarAgendamentos(group.id, tipo);
		const tipoNome = tipo === "fechar" ? "fechamento" : "abertura";
		const tipoTitulo = tipo === "fechar" ? "Fechamento" : "Abertura";
		const emoji = tipo === "fechar" ? "🔒" : "🔓";

		if (!agendamentos || agendamentos.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: `📋 Nenhum agendamento de *${tipoNome}* configurado para este grupo.\nUse \`!g-${tipo} 22:00\` ou \`!g-${tipo} 22:00 sex\` para criar um.`
			});
		}

		const unicos = agendamentos.filter((a) => a.dia_semana === null || a.dia_semana === undefined);
		const semanais = agendamentos.filter(
			(a) => a.dia_semana !== null && a.dia_semana !== undefined
		);

		let msg = `📋 *Agendamentos de ${tipoTitulo} — ${group.name || group.titulo || "Grupo"}*\n`;

		if (unicos.length > 0) {
			msg += `\n${emoji} *Únicos (executar uma vez)*\n`;
			const agora = Date.now();
			for (const u of unicos) {
				const horaStr = GrupoAgendamentos.formatarHora(u.hora, u.minuto);
				const diff = (u.timestamp_unico || 0) - agora;
				const tempoStr = GrupoAgendamentos.formatarTempoRestante(diff);

				let diaStr = "";
				if (u.timestamp_unico) {
					const d = new Date(u.timestamp_unico);
					const dtf = new Intl.DateTimeFormat("pt-BR", {
						timeZone: "America/Sao_Paulo",
						weekday: "short"
					});
					diaStr = ` (${dtf.format(d)})`;
				}

				msg += `[${u.id}] ${horaStr}${diaStr} — ${tempoStr}`;
				if (u.frase) msg += ` — "${u.frase}"`;
				msg += "\n";
			}
		}

		if (semanais.length > 0) {
			msg += `\n${emoji} *Semanais (recorrentes)*\n`;
			for (const s of semanais) {
				const horaStr = GrupoAgendamentos.formatarHora(s.hora, s.minuto);
				const nomeDia = GrupoAgendamentos.DIAS_SEMANA_NOMES[s.dia_semana] || "Dia";
				msg += `[${s.id}] Todo(a) ${nomeDia} às ${horaStr}`;
				if (s.frase) msg += ` — "${s.frase}"`;
				msg += "\n";
			}
		}

		msg += `\nUse \`!g-${tipo}-del <id>\` para remover um agendamento.`;

		return new ReturnMessage({
			chatId: group.id,
			content: msg.trim()
		});
	}

	/**
	 * Deleta agendamento de fechamento do grupo
	 */
	async deleteGroupScheduleClose(bot, message, args, group) {
		return this.deleteGroupSchedule(bot, message, args, group, "fechar");
	}

	/**
	 * Deleta agendamento de abertura do grupo
	 */
	async deleteGroupScheduleOpen(bot, message, args, group) {
		return this.deleteGroupSchedule(bot, message, args, group, "abrir");
	}

	/**
	 * Método compartilhado para remoção de agendamentos
	 */
	async deleteGroupSchedule(bot, message, args, group, tipo) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!args || args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Por favor, informe o ID do agendamento que deseja remover. Exemplo: !g-${tipo}-del A\nUse \`!g-${tipo}-lista\` para ver os IDs disponíveis.`
			});
		}

		const id = args[0].trim().toUpperCase();
		const deleted = await GrupoAgendamentos.deletarAgendamento(group.id, id, tipo);

		if (!deleted) {
			return new ReturnMessage({
				chatId: group.id,
				content: `❌ Agendamento *[${id}]* não encontrado. Use \`!g-${tipo}-lista\` para ver os IDs disponíveis.`
			});
		}

		const horaStr = GrupoAgendamentos.formatarHora(deleted.hora, deleted.minuto);
		let detalhe = "";
		if (deleted.dia_semana !== null && deleted.dia_semana !== undefined) {
			detalhe = ` (todo(a) ${GrupoAgendamentos.DIAS_SEMANA_NOMES[deleted.dia_semana]} às ${horaStr})`;
		} else {
			detalhe = ` (às ${horaStr})`;
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `✅ Agendamento *[${deleted.id}]*${detalhe} removido com sucesso.`
		});
	}

	/**
	 * Define um apelido para um usuário específico (para admins)
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async setUserNicknameAdmin(bot, message, args, group) {
		try {
			if (!group) {
				return new ReturnMessage({
					chatId: message.author,
					content: "Este comando só pode ser usado em grupos."
				});
			}

			// 1. A mensagem deve possuir mentions.length === 1
			if (!message.mentions || message.mentions.length !== 1) {
				return new ReturnMessage({
					chatId: group.id,
					content: "⚠️ Você precisa mencionar exatamente uma pessoa para definir o apelido."
				});
			}

			const mentionJid = message.mentions[0];
			const mentionUserPart = mentionJid.split("@")[0];

			// Resolve phone number from LID if possible
			let pnUserPart = mentionUserPart;
			if (bot.getPnFromLid) {
				const resolvedPn = bot.getPnFromLid(mentionUserPart, message.origin?.groupData);
				if (resolvedPn) {
					pnUserPart = resolvedPn.split("@")[0];
				}
			}

			// 2. Parse na string para remover o mention da mensagem e pegar a string de texto restante
			let nickname = args.join(" ");
			nickname = nickname.replace("@" + mentionUserPart, "");
			if (pnUserPart !== mentionUserPart) {
				nickname = nickname.replace("@" + pnUserPart, "");
			}
			nickname = nickname.trim();

			if (!nickname) {
				return new ReturnMessage({
					chatId: group.id,
					content:
						"⚠️ Por favor, forneça o apelido para a pessoa mencionada. Exemplo:\n!g-setApelido Apelido @pessoa\nou\n!g-setApelido @pessoa Apelido"
				});
			}

			// Limita o apelido a 20 caracteres
			const trimmedNickname = nickname.length > 20 ? nickname.substring(0, 20) : nickname;

			// A chave numero em group.nicks é o número de telefone (sem JID)
			const userNumber = pnUserPart;

			// Inicializa o array de apelidos se não existir
			if (!group.nicks) {
				group.nicks = [];
			}

			// Verifica se o usuário já tem um apelido
			const existingIndex = group.nicks.findIndex((nick) => nick.numero === userNumber);

			if (existingIndex !== -1) {
				// Atualiza o apelido existente
				group.nicks[existingIndex].apelido = trimmedNickname;
			} else {
				// Adiciona novo apelido
				group.nicks.push({
					numero: userNumber,
					apelido: trimmedNickname
				});
			}

			// Salva o grupo atualizado
			await this.database.saveGroup(group);

			// Tenta obter o nome do contato do target
			let contactName = "usuário";
			try {
				const contact = await bot.client.getContactById(mentionJid);
				this.logger.debug(`[setNickAdmin] `, { contact });
				contactName = contact.name?.pushName ?? contact.pushname ?? contact.name ?? userNumber;
			} catch (contactError) {
				this.logger.debug(
					`Não foi possível obter informações do contato ${userNumber}:`,
					contactError
				);
			}

			return new ReturnMessage({
				chatId: group.id,
				content: `✅ Apelido definido para ${contactName} (${userNumber}): "${trimmedNickname}"`
			});
		} catch (error) {
			this.logger.error("Erro ao definir apelido para usuário:", error);

			return new ReturnMessage({
				chatId: message.group ?? message.author,
				content: "Erro ao definir apelido. Por favor, tente novamente."
			});
		}
	}

	/**
	 * Alterna a funcionalidade de mencionar todos os membros nas notificações de stream
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @param {string} platform - Plataforma (twitch, kick, youtube)
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async toggleStreamMentions(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Valida e obtém o nome do canal
		const channelName = await this.validateChannelName(bot, message, args, group, platform);

		// Se validateChannelName retornou um ReturnMessage, retorna-o
		if (channelName instanceof ReturnMessage) {
			return channelName;
		}

		// Encontra a configuração do canal
		const channelConfig = this.findChannelConfig(group, platform, channelName);

		if (!channelConfig) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Canal do ${platform} não configurado: ${channelName}. Use !g-${platform}-canal ${channelName} para configurar.`
			});
		}

		// Inicializa a propriedade mentionAllMembers se não existir
		if (channelConfig.mentionAllMembers === undefined) {
			channelConfig.mentionAllMembers = false;
		}

		// Alterna o valor
		channelConfig.mentionAllMembers = !channelConfig.mentionAllMembers;

		// Salva a configuração atualizada
		await this.database.saveGroup(group);

		// Retorna uma mensagem informando o novo estado
		const novoEstado = channelConfig.mentionAllMembers ? "ativada" : "desativada";

		return new ReturnMessage({
			chatId: group.id,
			content: `✅ Função de mencionar todos os membros ${novoEstado} para notificações do canal ${channelName} da ${platform}.`
		});
	}

	// Métodos para cada plataforma
	async toggleTwitchMentions(bot, message, args, group) {
		return this.toggleStreamMentions(bot, message, args, group, "twitch");
	}

	async toggleKickMentions(bot, message, args, group) {
		return this.toggleStreamMentions(bot, message, args, group, "kick");
	}

	async toggleYoutubeMentions(bot, message, args, group) {
		return this.toggleStreamMentions(bot, message, args, group, "youtube");
	}

	async toggleTwitchCloseGroup(bot, message, args, group) {
		return this.toggleStreamCloseGroup(bot, message, args, group, "twitch");
	}

	async toggleKickCloseGroup(bot, message, args, group) {
		return this.toggleStreamCloseGroup(bot, message, args, group, "kick");
	}

	async toggleYoutubeCloseGroup(bot, message, args, group) {
		return this.toggleStreamCloseGroup(bot, message, args, group, "youtube");
	}

	async toggleTiktokCloseGroup(bot, message, args, group) {
		return this.toggleStreamCloseGroup(bot, message, args, group, "tiktok");
	}

	/**
	 * Ativa/desativa ou define tempo para fechar grupo em lives
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @param {string} platform
	 * @returns {Promise<ReturnMessage>}
	 */
	async toggleStreamCloseGroup(bot, message, args, group, platform) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isAdmin = await this.isBotAdmin(bot, group);
		if (!isAdmin) {
			telemetry.setAttrs({
				"app.outcome": "rejected",
				"app.reject.reason": "bot_not_admin"
			});
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ O bot não é administrador do grupo. Para fechar/abrir o grupo automaticamente durante transmissões, o bot precisa ser um administrador. " +
					"Por favor, adicione o bot como administrador e tente novamente."
			});
		}

		const channels = this.getChannelConfig(group, platform);
		if (!channels || channels.length === 0) {
			const platName = STREAM_PLATFORM_LABELS[platform] ?? platform;
			telemetry.setAttrs({
				"app.outcome": "rejected",
				"app.reject.reason": "channel_not_found"
			});
			return new ReturnMessage({
				chatId: group.id,
				content: `Nenhum canal de ${platName} configurado neste grupo. Use !g-${platform === "youtube" ? "youtube" : platform}-canal <nomeCanal> para adicionar.`
			});
		}

		let parsedDuration = undefined;
		let explicitDisable = false;
		let channelArg = null;

		const disableKeywords = ["off", "desativar", "desligar", "false", "nao", "não"];

		for (const arg of args) {
			const argLower = arg.toLowerCase().trim();
			if (/^\d+$/.test(argLower)) {
				const val = parseInt(argLower, 10);
				if (val === 0) {
					explicitDisable = true;
				} else {
					parsedDuration = val;
				}
			} else if (disableKeywords.includes(argLower)) {
				explicitDisable = true;
			} else if (!channelArg) {
				channelArg = argLower;
			}
		}

		let targetChannel = null;
		if (channelArg) {
			targetChannel = channels.find(
				(c) => c.channel && c.channel.toLowerCase() === channelArg.toLowerCase()
			);
			if (!targetChannel) {
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "channel_not_found"
				});
				return new ReturnMessage({
					chatId: group.id,
					content: `Canal não encontrado na lista de ${STREAM_PLATFORM_LABELS[platform] ?? platform}: "${channelArg}". Canais configurados: ${channels.map((c) => c.channel).join(", ")}`
				});
			}
		} else {
			if (channels.length === 1) {
				targetChannel = channels[0];
			} else {
				const channelsList = channels.map((c) => c.channel).join(", ");
				const cmdPrefix = platform === "youtube" ? "youtube" : platform;
				telemetry.setAttrs({
					"app.outcome": "rejected",
					"app.reject.reason": "channel_not_specified"
				});
				return new ReturnMessage({
					chatId: group.id,
					content:
						`Múltiplos canais de ${STREAM_PLATFORM_LABELS[platform] ?? platform} configurados. Especifique o canal:\n` +
						`• \`!g-${cmdPrefix}-fecharGrupo [tempo] <canal>\`\n\n` +
						`Canais configurados: ${channelsList}`
				});
			}
		}

		// Aplica a alteração
		if (explicitDisable) {
			targetChannel.closeGroupOnLive = false;
			targetChannel.closeGroupDuration = null;
		} else if (parsedDuration !== undefined) {
			targetChannel.closeGroupOnLive = true;
			targetChannel.closeGroupDuration = parsedDuration;
		} else {
			// Sem tempo e sem disable explícito: alterna estado
			targetChannel.closeGroupOnLive = !targetChannel.closeGroupOnLive;
			if (!targetChannel.closeGroupOnLive) {
				targetChannel.closeGroupDuration = null;
			}
		}

		await this.database.saveGroup(group);

		telemetry.setAttrs({
			"ravena.stream.platform": platform,
			"ravena.stream.close_group": Boolean(targetChannel.closeGroupOnLive),
			"ravena.stream.close_duration": targetChannel.closeGroupDuration ?? 0
		});

		const platName = STREAM_PLATFORM_LABELS[platform] ?? platform;
		if (targetChannel.closeGroupOnLive) {
			const tempoMsg = targetChannel.closeGroupDuration
				? `por *${targetChannel.closeGroupDuration} minutos* (reabrindo em seguida)`
				: `enquanto a live estiver *ao vivo* (reabrindo ao encerrar)`;
			return new ReturnMessage({
				chatId: group.id,
				content:
					`🔒 *Fechamento automático de grupo ativado!*\n\n` +
					`Quando o canal *${targetChannel.channel}* (${platName}) entrar ao vivo, o grupo será fechado ${tempoMsg}.`
			});
		} else {
			return new ReturnMessage({
				chatId: group.id,
				content: `🔓 *Fechamento automático de grupo desativado* para transmissões de *${targetChannel.channel}* (${platName}).`
			});
		}
	}

	async setStreamForwardChannel(bot, message, args, group, platform) {
		const groupId = group.id;

		// 1. Busca os canais do WhatsApp seguidos pelo grupo em canais.db
		const followedChannels = await this.database.dbAll(
			"canais",
			"SELECT canal_jid, apelido, apelido_normalizado FROM canal_grupos WHERE group_id = ?",
			[groupId]
		);

		if (!followedChannels || followedChannels.length === 0) {
			return new ReturnMessage({
				chatId: groupId,
				content:
					"❌ Este grupo não segue nenhum canal ainda para poder encaminhar mensagens.\n\n" +
					"Use `!canal-seguir <nome> <link>` para começar a seguir um canal."
			});
		}

		// 2. Verifica se há canais de stream configurados no grupo para a plataforma
		const streamChannels = this.getChannelConfig(group, platform);
		if (!streamChannels || streamChannels.length === 0) {
			return new ReturnMessage({
				chatId: groupId,
				content: `Nenhum canal de ${platform} configurado neste grupo. Use !g-${platform}-canal <nomeCanal> para adicionar.`
			});
		}

		let streamChannelName = null;
		let followedChannelQuery = null;

		const firstArg = args[0] ? args[0].toLowerCase() : "";

		// Tenta identificar se o primeiro argumento é o nome de um canal de stream configurado
		const matchedStream = streamChannels.find(
			(c) => c.channel && c.channel.toLowerCase() === firstArg
		);

		if (matchedStream) {
			streamChannelName = matchedStream.channel;
			followedChannelQuery = args.slice(1).join(" ").trim();
		} else if (streamChannels.length === 1) {
			streamChannelName = streamChannels[0].channel;
			followedChannelQuery = args.join(" ").trim();
		} else if (args.length === 0) {
			const channelsList = streamChannels.map((c) => c.channel).join(", ");
			const followedList = followedChannels.map((c) => c.apelido).join(", ");
			return new ReturnMessage({
				chatId: groupId,
				content:
					`Múltiplos canais de ${platform} configurados neste grupo.\n\n` +
					`*Uso:* \`!g-${platform}-encaminharCanal <canalStream> <nomeCanalSeguido>\`\n\n` +
					`*Streams configuradas:* ${channelsList}\n` +
					`*Canais seguidos disponíveis:* ${followedList}`
			});
		} else {
			const channelsList = streamChannels.map((c) => c.channel).join(", ");
			return new ReturnMessage({
				chatId: groupId,
				content:
					`Múltiplos canais de ${platform} configurados. Especifique o canal da stream:\n` +
					`\`!g-${platform}-encaminharCanal <canalStream> <nomeCanalSeguido>\`\n\n` +
					`*Streams configuradas:* ${channelsList}`
			});
		}

		if (!followedChannelQuery) {
			const followedList = followedChannels.map((c) => c.apelido).join(", ");
			return new ReturnMessage({
				chatId: groupId,
				content:
					`Por favor, informe o nome do canal do WhatsApp seguido.\n\n` +
					`*Exemplo:* \`!g-${platform}-encaminharCanal ${streamChannelName} ${followedChannels[0].apelido}\`\n\n` +
					`*Canais seguidos no grupo:* ${followedList}`
			});
		}

		const streamConfig = this.findChannelConfig(group, platform, streamChannelName);
		if (!streamConfig) {
			return new ReturnMessage({
				chatId: groupId,
				content: `Canal de ${platform} não encontrado: ${streamChannelName}`
			});
		}

		// Procura o canal do WhatsApp pelo apelido ou apelido normalizado
		const normQuery = followedChannelQuery
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.toLowerCase();

		const matchedFollowed = followedChannels.find(
			(ch) =>
				ch.apelido.toLowerCase() === followedChannelQuery.toLowerCase() ||
				ch.apelido_normalizado === normQuery ||
				ch.canal_jid === followedChannelQuery
		);

		if (!matchedFollowed) {
			const followedList = followedChannels.map((c) => c.apelido).join(", ");
			return new ReturnMessage({
				chatId: groupId,
				content:
					`❌ Canal do WhatsApp "${followedChannelQuery}" não encontrado entre os canais seguidos neste grupo.\n\n` +
					`*Canais disponíveis:* ${followedList}`
			});
		}

		// Inicializa a lista forwardToChannels
		if (!Array.isArray(streamConfig.forwardToChannels)) {
			streamConfig.forwardToChannels = [];
		}

		const targetJid = matchedFollowed.canal_jid;
		const existsIndex = streamConfig.forwardToChannels.indexOf(targetJid);
		let isAdded = false;

		if (existsIndex !== -1) {
			streamConfig.forwardToChannels.splice(existsIndex, 1);
			isAdded = false;
		} else {
			streamConfig.forwardToChannels.push(targetJid);
			isAdded = true;
		}

		await this.database.saveGroup(group);

		const statusStr = isAdded ? "ativado" : "desativado";
		return new ReturnMessage({
			chatId: groupId,
			content:
				`✅ Encaminhamento de notificações da stream *${streamConfig.channel}* (${platform}) para o canal do WhatsApp *${matchedFollowed.apelido}* foi *${statusStr}*.\n\n` +
				`⚠️ *Lembre-se:* O bot deve ser **administrador** do canal no WhatsApp para conseguir enviar as mensagens!`
		});
	}

	async setTwitchForwardChannel(bot, message, args, group) {
		return this.setStreamForwardChannel(bot, message, args, group, "twitch");
	}

	async setKickForwardChannel(bot, message, args, group) {
		return this.setStreamForwardChannel(bot, message, args, group, "kick");
	}

	async setYoutubeForwardChannel(bot, message, args, group) {
		return this.setStreamForwardChannel(bot, message, args, group, "youtube");
	}

	async generatePainelCommand(bot, message, args, group, privateManagement) {
		let targetGroup = group;

		// Se veio no PV, não há grupo ativo ou o usuário quer acessar outro grupo diretamente por g-painel nomegrupo
		if (!targetGroup && !message.group && args.length > 0) {
			const groupQuery = args.join(" ").trim().toLowerCase();
			const groups = await this.database.getGroups();
			targetGroup =
				groups.find((g) => (g.id || "").toLowerCase() === groupQuery) ||
				groups.find((g) => (g.name || "").trim().toLowerCase() === groupQuery) ||
				(groupQuery.length >= 3
					? groups.find((g) => (g.name || "").toLowerCase().includes(groupQuery))
					: null);

			if (targetGroup) {
				const isUserAdminInTarget = await this.adminUtils.isAdmin(
					message.author,
					targetGroup,
					false,
					bot
				);
				if (isUserAdminInTarget) {
					if (privateManagement) {
						privateManagement[message.author] = targetGroup.id;
					}
				} else {
					return new ReturnMessage({
						chatId: message.author,
						content: `Você *NÃO É* administrador do grupo '${targetGroup.name}'.`,
						reaction: "🙅‍♂️"
					});
				}
			} else {
				return new ReturnMessage({
					chatId: message.author,
					content: `Grupo não encontrado: ${groupQuery}`,
					reaction: "🙅‍♂️"
				});
			}
		}

		if (!targetGroup) {
			return new ReturnMessage({
				chatId: message.author,
				content:
					"Você precisa especificar um grupo ou estar em um grupo gerenciado. Exemplo: !g-painel [nomeDoGrupo]"
			});
		}

		const pvCheck = await this.pvSafetyService.ensureGroupPvAllowed(bot, message);
		if (!pvCheck.allowed) {
			return pvCheck.returnMessage;
		}

		// Generate token
		const token = this.generateRandomToken(32);
		const now = new Date();
		const expirationMinutes = parseInt(process.env.MANAGEMENT_TOKEN_DURATION ?? "30");
		const expiration = new Date(now.getTime() + expirationMinutes * 60000);

		// Format for display
		const formattedExpiration = expiration.toLocaleString("pt-BR", {
			timeZone: "America/Sao_Paulo",
			day: "2-digit",
			month: "2-digit",
			year: "numeric",
			hour: "2-digit",
			minute: "2-digit"
		});

		// Save token data
		const webManagementData = {
			token,
			requestNumber: message.author,
			authorName: message.authorName ?? "Unknown",
			groupName: targetGroup.name,
			groupId: targetGroup.id,
			botId: bot.id,
			createdAt: now.toISOString(),
			expiresAt: expiration.toISOString()
		};

		await this.saveWebManagementToken(webManagementData);
		const managementLink = `${process.env.BOT_DOMAIN}/manage/${token}`;

		const returnMessages = [
			new ReturnMessage({
				chatId: message.author,
				content: `Link para gerenciamento do grupo *${targetGroup.name}* criado com sucesso!${this.buildPausedNotice(targetGroup)}\n\nAcesse: ${managementLink}\n\nEste link é válido até ${formattedExpiration}.`
			})
		];

		const isFromPrivate =
			!message.group ||
			Boolean(message.managementResponseChatId) ||
			Boolean(message.isManagingFromPrivate);

		if (!isFromPrivate && message.group) {
			returnMessages.push(
				new ReturnMessage({
					chatId: message.group,
					content: `🔗 O link do painel de administração foi enviado no seu chat privado!`,
					reaction: "📩"
				})
			);
		}

		return returnMessages;
	}

	generateRandomToken(length) {
		const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
		let result = "";
		for (let i = 0; i < length; i++) {
			result += characters.charAt(Math.floor(Math.random() * characters.length));
		}
		return result;
	}

	async saveWebManagementToken(tokenData) {
		try {
			await WebManagement.getInstance().saveToken(tokenData);
		} catch (error) {
			this.logger.error("Error saving web management token:", error);
		}
	}
	async delWebhook(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Por favor, forneça o nome do webhook para remover. Ex: !g-delWebhook meuhook"
			});
		}

		const name = args[0].trim();

		if (!group.webhooks) group.webhooks = [];

		const index = group.webhooks.findIndex((w) => w.name === name);

		if (index === -1) {
			return new ReturnMessage({
				chatId: group.id,
				content: `Webhook '${name}' não encontrado.`
			});
		}

		const removed = group.webhooks.splice(index, 1)[0];
		await this.database.saveGroup(group);

		// Reload webhooks in API memory
		if (bot.botApi) {
			bot.botApi.reloadWebhooks();
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Webhook '${name}' removido.\n\nBackup da configuração:\n\`\`\`${JSON.stringify(removed, null, 2)}\`\`\``
		});
	}

	async setWebhook(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const usage =
			"Você pode configurar até *10* webhooks no grupo.\n" +
			"Seu webhook deve apontar para:\n" +
			`> ${process.env.GROUP_WEBHOOKS_DOMAIN || "https://webhooks.example.com"}/${bot.id}/${group.id.split("@")[0]}\n\n` +
			"Você deve enviar uma mensagem com o JSON de configuração a seguir e responder/marcar a mesma com este comando.\n\n" +
			"```{\n" +
			'  "name": "seuWebhook1",\n' +
			'  "header": {"name": "x-token-secreto", "value": "abc123!@#"},\n' +
			'  "headerValue": "match|include",\n' +
			'  "template": "Recebi um webhook, de {{cliente.nome}} com o valor de R${{valor}}",\n' +
			'  "bot": "' +
			bot.id +
			'"\n' +
			"}\n\n" +
			"- name: Usado pra identificar o webhook (caso queira editar, envie com o mesmo nome)\n" +
			"- header: Informe o nome e o valor do header secreto que seu webhook terá. Ambos precisam estar definidos.\n" +
			"- headerValue: pode ser 'match' ou 'include'. match aceita apenas valores identicos e include apenas verifica se o valor está contido dentro do valor.\n" +
			"- template: Uma string que representará a mensagem que o bot vai enviar no grupo quando receber o webhook.\n\n" +
			"O bot envia no máximo 1 mensagem a cada 120 segundos, se ele receber mais de um webhook durante o período de 'cooldown', elas serão concatenadas.\n" +
			"```";

		const quotedMsg = await message.origin.getQuotedMessage().catch(() => null);
		let jsonContent = "";

		if (quotedMsg) {
			jsonContent = quotedMsg.body ?? quotedMsg.content ?? "";
		} else {
			// Try to find JSON in args if user pasted it directly (less reliable due to formatting)
			// Better to just show usage if no quoted message
			return new ReturnMessage({
				chatId: group.id,
				content: usage
			});
		}

		// Try to parse JSON
		// Clean up potential markdown code blocks
		jsonContent = jsonContent
			.replace(/```json/g, "")
			.replace(/```/g, "")
			.trim();

		let webhookConfig;
		try {
			webhookConfig = JSON.parse(jsonContent);
		} catch (e) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Erro ao ler JSON. Verifique a formatação.\n" + e.message
			});
		}

		// Validation
		if (!webhookConfig.name || typeof webhookConfig.name !== "string") {
			return new ReturnMessage({
				chatId: group.id,
				content: "Erro: 'name' é obrigatório e deve ser texto."
			});
		}
		if (!webhookConfig.header || !webhookConfig.header.name || !webhookConfig.header.value) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Erro: 'header' deve conter 'name' e 'value'."
			});
		}
		if (!webhookConfig.template || typeof webhookConfig.template !== "string") {
			return new ReturnMessage({
				chatId: group.id,
				content: "Erro: 'template' é obrigatório e deve ser texto."
			});
		}

		if (!group.webhooks) group.webhooks = [];

		// Check limit (unless updating existing)
		const existingIndex = group.webhooks.findIndex((w) => w.name === webhookConfig.name);
		if (existingIndex === -1 && group.webhooks.length >= 10) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Limite de 10 webhooks por grupo atingido."
			});
		}

		// Save
		const newWebhook = {
			name: webhookConfig.name,
			header: webhookConfig.header,
			headerValue: webhookConfig.headerValue === "include" ? "include" : "match",
			template: webhookConfig.template,
			botId: webhookConfig.bot || bot.id, // Optional validation against current bot?
			createdAt: Date.now()
		};

		if (existingIndex !== -1) {
			group.webhooks[existingIndex] = newWebhook;
		} else {
			group.webhooks.push(newWebhook);
		}

		await this.database.saveGroup(group);

		// Reload webhooks in API memory
		if (bot.botApi) {
			bot.botApi.reloadWebhooks();
		}

		return new ReturnMessage({
			chatId: group.id,
			content: `Webhook '${newWebhook.name}' configurado com sucesso!`
		});
	}

	/**
	 * Adiciona advertência aos membros mencionados
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	/**
	 * Gera os emojis de advertência baseados na contagem
	 * @param {number} count - Número de advertências
	 * @returns {string} - String formatada com emojis, ex: [🟢🟢🟢]
	 */
	getWarningEmojis(count) {
		const colors = ["🟢", "🟡", "🟠", "🔴", "⚫️"];

		if (count >= 12) return "[⚫️⚫️⚫️]";

		const level = Math.floor((count - 1) / 3);
		const higherCount = ((count - 1) % 3) + 1;
		const higherColor = colors[level + 1] || "⚫️";
		const lowerColor = colors[level] || "🟢";

		let emojis = "";
		for (let i = 0; i < higherCount; i++) emojis += higherColor;
		for (let i = 0; i < 3 - higherCount; i++) emojis += lowerColor;

		return `[${emojis}]`;
	}

	/**
	 * Adiciona advertência aos membros mencionados
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async advertirUser(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const mentions = message.mentions ?? [];

		if (mentions.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"Para advertir um membro, marque o mesmo com @. Para ver as advertencias do grupo, envie !g-advertencias"
			});
		}

		if (!group.warnings) {
			group.warnings = [];
		}

		let response = "🚨 *Advertência*\n";

		for (const jid of mentions) {
			const number = jid.split("@")[0];
			const existingIndex = group.warnings.findIndex((w) => w.jid === jid || w.numero === number);

			let currentCount = 1;
			if (existingIndex !== -1) {
				group.warnings[existingIndex].count += 1;
				currentCount = group.warnings[existingIndex].count;
				// Atualiza para o JID completo caso estivesse apenas o número
				group.warnings[existingIndex].jid = jid;
			} else {
				group.warnings.push({ jid, numero: number, count: 1 });
			}

			const emojis = this.getWarningEmojis(currentCount);
			response += `- ${emojis} @${number} (${currentCount}) ❗️\n`;
		}

		if (group.regras && group.regras.trim().length > 0) {
			response += `\n📜 *Regras do Grupo:*\n${group.regras}`;
		} else {
			const prefixo = group.prefix ?? "!";
			response += `\n⚠️ _Respeitem as regras do grupo!_ 🚔\n> Os administradores podem cadastrar as regras usando ${prefixo}g-regras`;
		}

		//this.logger.debug(`[advertencias] `, { response, mentions });

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: response,
			options: {
				mentions
			}
		});
	}

	/**
	 * Lista as advertências atuais do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async listWarnings(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (!group.warnings || group.warnings.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Não há advertências registradas neste grupo. 😇"
			});
		}

		// Ordena por maior número de advertências
		const sortedWarnings = [...group.warnings].sort((a, b) => b.count - a.count);

		let response = "🚓 *Advertências Atuais* 🚨\n";
		const mentions = [];

		for (const warn of sortedWarnings) {
			const emojis = this.getWarningEmojis(warn.count);
			const jid = warn.jid || `${warn.numero}@lid`;
			const number = jid.split("@")[0];

			response += `- ${emojis} @${number} (${warn.count})\n`;
			mentions.push(jid);
		}

		response += "\n_Respeitem sempre as regras do grupo!_ ⚠️";

		//this.logger.debug(`[advertencias] `, { response, mentions });
		return new ReturnMessage({
			chatId: group.id,
			content: response,
			options: {
				mentions
			}
		});
	}
	/**
	 * Remove as advertências das pessoas mencionadas
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async clearWarnings(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const mentions = message.mentions ?? [];

		if (mentions.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Para limpar advertências, marque os membros com @."
			});
		}

		if (!group.warnings) {
			group.warnings = [];
		}

		let response = "✅ *Advertências Removidas*\n";
		const removedMentions = [];

		for (const jid of mentions) {
			const number = jid.split("@")[0];
			const existingIndex = group.warnings.findIndex((w) => w.jid === jid || w.numero === number);

			if (existingIndex !== -1) {
				const count = group.warnings[existingIndex].count;
				group.warnings.splice(existingIndex, 1);
				response += `- @${number} (${count}) 🍀\n`;
				removedMentions.push(jid);
			}
		}

		if (removedMentions.length === 0) {
			return new ReturnMessage({
				chatId: group.id,
				content: "Nenhum dos membros mencionados possui advertências."
			});
		}

		response += "\n_Da próxima vez, respeite as regras do grupo!_ 🚔";

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: group.id,
			content: response,
			options: {
				mentions: removedMentions
			}
		});
	}

	/**
	 * Define, exibe ou remove as regras do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async handleGroupRules(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		// Verifica se a mensagem é uma resposta a outra mensagem
		const quotedMsg = await message.origin?.getQuotedMessage?.().catch(() => null);

		// Extrai o texto após o comando preservando quebras de linha e formatação
		let texto = "";
		if (message.origin && message.origin.body) {
			const bodyStr = message.origin.body;
			const lower = bodyStr.toLowerCase();
			const idx = lower.indexOf("g-regras");
			if (idx !== -1) {
				texto = bodyStr.substring(idx + "g-regras".length).trim();
			}
		}

		if (!texto && args && args.length > 0) {
			texto = args.join(" ").trim();
		}

		// Se não foi passado texto no comando mas marcou uma mensagem
		if (!texto && quotedMsg) {
			let quotedText = "";
			if (typeof quotedMsg.body === "string" && quotedMsg.body.trim()) {
				quotedText = quotedMsg.body.trim();
			} else if (typeof quotedMsg.caption === "string" && quotedMsg.caption.trim()) {
				quotedText = quotedMsg.caption.trim();
			} else if (typeof quotedMsg.content === "string" && quotedMsg.content.trim()) {
				quotedText = quotedMsg.content.trim();
			} else if (
				quotedMsg._data &&
				typeof quotedMsg._data.body === "string" &&
				quotedMsg._data.body.trim()
			) {
				quotedText = quotedMsg._data.body.trim();
			}

			if (quotedText) {
				texto = quotedText;
			} else {
				return new ReturnMessage({
					chatId: group.id,
					content: "A mensagem marcada precisa conter texto para ser definida como regras."
				});
			}
		}

		// Se após checar argumentos e reply não houver texto
		if (!texto) {
			if (group.regras && group.regras.trim().length > 0) {
				const regrasAnteriores = group.regras;
				group.regras = null;
				await this.database.saveGroup(group);

				return new ReturnMessage({
					chatId: group.id,
					content: `📜 *Regras anteriores do grupo:*\n\n${regrasAnteriores}\n\n🗑️ _As regras foram removidas do grupo._`
				});
			} else {
				const prefixo = group.prefix ?? "!";
				return new ReturnMessage({
					chatId: group.id,
					content: `Este grupo não possui regras cadastradas.\n\nPara definir regras:\n- ${prefixo}g-regras <texto das regras>\n- Ou responda a uma mensagem de texto com ${prefixo}g-regras`
				});
			}
		}

		// Há texto: define as regras
		let foiCortado = false;
		if (texto.length > 5000) {
			texto = texto.slice(0, 5000);
			foiCortado = true;
		}

		if (typeof texto.isWellFormed === "function" && !texto.isWellFormed()) {
			texto = texto
				.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "")
				.toWellFormed();
		}

		group.regras = texto;
		await this.database.saveGroup(group);

		let response = "✅ *Regras do grupo atualizadas com sucesso!*";
		if (foiCortado) {
			response +=
				"\n\n⚠️ *Aviso:* O texto ultrapassou o limite máximo de 5000 caracteres e foi cortado.";
		}
		response += `\n\n📜 *Regras:*\n${texto}`;

		return new ReturnMessage({
			chatId: group.id,
			content: response
		});
	}

	/**
	 * Remove o ID do grupo de todos os bots ignorados e limpa blacklist local
	 * @param {Object} group - Dados do grupo
	 */
	async _refreshStreamBots(group) {
		await StreamSystem.getInstance().refreshGroup(group);
	}

	async streamRefresh(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		await this._refreshStreamBots(group);

		return new ReturnMessage({
			chatId: group.id,
			content: "✅ Lista de bots ativos e ignorados para este grupo foi resetada com sucesso."
		});
	}

	/**
	 * Exibe o histórico de dossiês do grupo
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async runDossieAnalysis(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		try {
			const dossiers = await this.database.dbAll(
				"summaries",
				"SELECT dossier_json, created_at FROM group_dossiers WHERE group_id = ? ORDER BY created_at DESC LIMIT 15",
				[group.id]
			);

			if (!dossiers || dossiers.length === 0) {
				return new ReturnMessage({
					chatId: group.id,
					content: "Nenhum dossiê encontrado para este grupo."
				});
			}

			let response = `*📋 Histórico de Dossiês - ${group.name}*\n> Histórico de análises automáticas realizadas pela IA sobre o comportamento do grupo - quanto maior a nota, mais preocupado é o conteúdo e maior a possibilidade da ravena ser removida em caso de conteúdo problemático/denúncias por membros. As análises são realizadas de forma automática, de tempos em tempos.\n\n`;

			dossiers.forEach((d, i) => {
				try {
					const p = JSON.parse(d.dossier_json);
					const date = new Date(d.created_at).toLocaleString("pt-BR");
					const underageTag = p.is_underage ? " 👶 [Menores]" : "";
					response += `*${i + 1}. [${date}]* (Nota: ${p.problematic_score}/10)${underageTag}\n`;
					response += `> *Tipo:* ${p.type}\n`;
					response += `> *Resumo:* ${p.summary}\n\n`;
				} catch (e) {
					// Ignora
				}
			});

			return new ReturnMessage({
				chatId: group.id,
				content: response
			});
		} catch (error) {
			this.logger.error("Erro ao listar dossiês:", error);
			return new ReturnMessage({
				chatId: group.id,
				content: "❌ Erro ao buscar histórico de dossiês."
			});
		}
	}

	/**
	 * Copia comandos personalizados de um grupo para outro
	 * @param {WhatsAppBot} bot - Instância do bot
	 * @param {Object} message - Dados da mensagem
	 * @param {Array} args - Argumentos do comando
	 * @param {Object} group - Dados do grupo
	 * @returns {Promise<ReturnMessage>} Mensagem de retorno
	 */
	async copyCommands(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		if (args.length < 2) {
			return new ReturnMessage({
				chatId: group.id,
				content:
					"⚠️ *Uso incorreto.* Como usar:\n\n*!g-copiarCmds <grupoOrigem> <grupoDestino>*\n\nExemplo: !g-copiarCmds grupoA grupoB"
			});
		}

		const fromGroupName = args[0].trim();
		const toGroupName = args[1].trim();

		try {
			// Busca os grupos
			const groups = await this.database.getGroups();
			const fromGroup = groups.find(
				(g) => g.name.trim().toLowerCase() === fromGroupName.toLowerCase() || g.id === fromGroupName
			);
			const toGroup = groups.find(
				(g) => g.name.trim().toLowerCase() === toGroupName.toLowerCase() || g.id === toGroupName
			);

			if (!fromGroup) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Grupo de origem '${fromGroupName}' não foi encontrado.`
				});
			}

			if (!toGroup) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Grupo de destino '${toGroupName}' não foi encontrado.`
				});
			}

			if (fromGroup.id === toGroup.id) {
				return new ReturnMessage({
					chatId: group.id,
					content: `⚠️ O grupo de origem e o de destino são o mesmo grupo (${fromGroup.name}).`
				});
			}

			// Verifica se o remetente é administrador nos 2 grupos
			const isAdminInFrom = await this.adminUtils.isAdmin(message.author, fromGroup, null, bot);
			if (!isAdminInFrom) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Você não é administrador no grupo de origem '${fromGroup.name}'.`
				});
			}

			const isAdminInTo = await this.adminUtils.isAdmin(message.author, toGroup, null, bot);
			if (!isAdminInTo) {
				return new ReturnMessage({
					chatId: group.id,
					content: `❌ Você não é administrador no grupo de destino '${toGroup.name}'.`
				});
			}

			// Carrega os comandos de ambos os grupos
			const fromCmds = await this.database.getCustomCommands(fromGroup.id);
			const toCmds = await this.database.getCustomCommands(toGroup.id);

			const originActiveCmds = fromCmds.filter((cmd) => !cmd.deleted);
			const destMap = new Map(toCmds.map((cmd) => [cmd.startsWith.toLowerCase(), cmd]));

			const newCmdsList = [];
			const updatedCmdsList = [];
			let copiedCount = 0;
			let overwrittenCount = 0;

			const isDifferent = (cmdA, cmdB) => {
				if (cmdA.active !== cmdB.active) return true;
				if (cmdA.adminOnly !== cmdB.adminOnly) return true;
				if (cmdA.cooldown !== cmdB.cooldown) return true;
				if (cmdA.react !== cmdB.react) return true;
				if (cmdA.reply !== cmdB.reply) return true;
				if (cmdA.sendAllResponses !== cmdB.sendAllResponses) return true;
				if (!!cmdA.argPick !== !!cmdB.argPick) return true;
				if (cmdA.ignoreInteract !== cmdB.ignoreInteract) return true;

				// Compara respostas
				const respA = cmdA.responses || [];
				const respB = cmdB.responses || [];
				if (respA.length !== respB.length) return true;
				for (let i = 0; i < respA.length; i++) {
					if (respA[i] !== respB[i]) return true;
				}

				// Compara menções
				const mentA = cmdA.mentions || [];
				const mentB = cmdB.mentions || [];
				if (mentA.length !== mentB.length) return true;
				for (let i = 0; i < mentA.length; i++) {
					if (mentA[i] !== mentB[i]) return true;
				}

				return false;
			};

			for (const origCmd of originActiveCmds) {
				const trigger = origCmd.startsWith.toLowerCase();
				const destCmd = destMap.get(trigger);

				if (!destCmd || destCmd.deleted) {
					// Não existe no destino, ou existia e foi deletado
					const newCmd = {
						...origCmd,
						groupId: toGroup.id,
						metadata: {
							createdBy: message.author,
							createdAt: Date.now()
						}
					};
					await this.database.saveCustomCommand(toGroup.id, newCmd);
					newCmdsList.push(origCmd.startsWith);
					copiedCount++;
				} else if (isDifferent(origCmd, destCmd)) {
					// Existe mas é diferente
					const updatedCmd = {
						...origCmd,
						groupId: toGroup.id,
						metadata: {
							createdBy:
								destCmd.metadata?.createdBy || origCmd.metadata?.createdBy || message.author,
							createdAt: destCmd.metadata?.createdAt || origCmd.metadata?.createdAt || Date.now(),
							updatedBy: message.author,
							updatedAt: Date.now()
						}
					};
					await this.database.saveCustomCommand(toGroup.id, updatedCmd);
					updatedCmdsList.push(origCmd.startsWith);
					overwrittenCount++;
				}
			}

			if (copiedCount > 0 || overwrittenCount > 0) {
				this.database.clearCache(`commands:${toGroup.id}`);
				await bot.eventHandler.commandHandler.loadCustomCommandsForGroup(toGroup.id);
			}

			const prefix = toGroup.prefix ?? "!";
			let responseContent = `*Sincronização de comandos concluída com sucesso! (Estilo rsync)*\n\n`;
			responseContent += `• Origem: *${fromGroup.name}*\n`;
			responseContent += `• Destino: *${toGroup.name}*\n\n`;

			if (copiedCount > 0) {
				responseContent += `*Novos comandos copiados (${copiedCount}):*\n`;
				responseContent += newCmdsList.map((cmd) => `  - ${prefix}${cmd}`).join("\n") + `\n\n`;
			}

			if (overwrittenCount > 0) {
				responseContent += `*Comandos atualizados (${overwrittenCount}):*\n`;
				responseContent += updatedCmdsList.map((cmd) => `  - ${prefix}${cmd}`).join("\n") + `\n\n`;
			}

			if (copiedCount === 0 && overwrittenCount === 0) {
				responseContent += `✅ Todos os comandos do grupo destino já estão idênticos aos do grupo de origem (nada a fazer).`;
			} else {
				responseContent += `✨ Total analisado: ${originActiveCmds.length} comandos.`;
			}

			return new ReturnMessage({
				chatId: group.id,
				content: responseContent
			});
		} catch (error) {
			this.logger.error("Erro ao copiar comandos entre grupos:", error);
			return new ReturnMessage({
				chatId: group.id,
				content: "❌ Erro inesperado ao sincronizar os comandos."
			});
		}
	}

	/**
	 * Alias de banir (banGroupMembers)
	 */
	async banUser(bot, message, args, group) {
		return this.banGroupMembers(bot, message, args, group);
	}

	/**
	 * Alias de banir/bloquear (banGroupMembers)
	 */
	async blockGroupUser(bot, message, args, group) {
		return this.banGroupMembers(bot, message, args, group);
	}

	/**
	 * Verifica se o bot é privado. Retorna ReturnMessage de erro caso não seja.
	 * @param {WhatsAppBot} bot
	 * @param {Object} group
	 * @param {Object} message
	 * @returns {ReturnMessage|null}
	 */
	requirePrivateBot(bot, group, message) {
		if (!bot.privado) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content:
					"Este comando gera muito risco de ban no chip (add/remover pessoas de grupo), então é restrito às ravenas privadas, onde o dono é responsável pelo chip."
			});
		}
		return null;
	}

	/**
	 * Fixa a mensagem marcada (em reply)
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async pinMessage(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isBotAdmin = await this.isBotAdmin(bot, group);
		if (!isBotAdmin) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ O bot precisa ser administrador do grupo para fixar mensagens."
			});
		}

		let quotedMsg = null;
		try {
			quotedMsg = await message.origin?.getQuotedMessage?.();
		} catch (e) {
			// Sem mensagem citada
		}

		const quotedId = message.quotedMessageId || quotedMsg?.id?._serialized || quotedMsg?.id;
		if (!quotedId) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Responda (em reply) à mensagem que você deseja fixar com `!g-pin`."
			});
		}

		const participant = quotedMsg?.author || quotedMsg?.from || null;
		const fromMe = Boolean(quotedMsg?.fromMe);

		try {
			if (typeof bot.pinMessage === "function") {
				await bot.pinMessage(group.id, quotedId, participant, fromMe, "pin");
			}

			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				reaction: "📌",
				content: "📌 Mensagem fixada com sucesso!"
			});
		} catch (err) {
			this.logger.error(`Erro ao fixar mensagem ${quotedId} no grupo ${group.id}:`, err);
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "❌ Falha ao fixar mensagem. Verifique se o bot possui permissão no grupo."
			});
		}
	}

	/**
	 * Promove pessoas mencionadas a administradores do grupo (máx 10)
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async promoteMembers(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isBotAdmin = await this.isBotAdmin(bot, group);
		if (!isBotAdmin) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ O bot precisa ser administrador do grupo para promover membros."
			});
		}

		const mentions = message.mentions ?? [];
		if (mentions.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content:
					"⚠️ Por favor, mencione as pessoas que deseja promover a administrador (máximo 10). Exemplo: `!g-promover @usuario`"
			});
		}

		if (mentions.length > 10) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Você só pode promover no máximo 10 pessoas por comando."
			});
		}

		const botPhoneClean = this.adminUtils._normalizeId(bot.phoneNumber);
		const authorClean = this.adminUtils._normalizeId(message.author);

		const validTargets = [];
		const ignored = [];

		for (const target of mentions) {
			const targetClean = this.adminUtils._normalizeId(target);
			if (targetClean === botPhoneClean || targetClean === authorClean) {
				ignored.push(targetClean);
				continue;
			}
			validTargets.push(target);
		}

		if (validTargets.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Nenhum alvo válido para promover."
			});
		}

		try {
			if (typeof bot.promoteInGroup === "function") {
				await bot.promoteInGroup(group.id, validTargets);
			}

			const promotedMentions = validTargets.map((t) => `@${this.adminUtils._normalizeId(t)}`);
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: `👑 *Promovido(s) a Administrador:* ${promotedMentions.join(", ")}`,
				options: {
					mentions: validTargets
				}
			});
		} catch (err) {
			this.logger.error(`Erro ao promover membros no grupo ${group.id}:`, err);
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "❌ Falha ao promover os membros. Verifique se o bot é administrador do grupo."
			});
		}
	}

	/**
	 * Remove admin dos membros mencionados no grupo (máx 10)
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async demoteMembers(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const isBotAdmin = await this.isBotAdmin(bot, group);
		if (!isBotAdmin) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ O bot precisa ser administrador do grupo para rebaixar administradores."
			});
		}

		const mentions = message.mentions ?? [];
		if (mentions.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content:
					"⚠️ Por favor, mencione as pessoas que deseja rebaixar de administrador (máximo 10). Exemplo: `!g-rebaixar @usuario`"
			});
		}

		if (mentions.length > 10) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Você só pode rebaixar no máximo 10 pessoas por comando."
			});
		}

		const botPhoneClean = this.adminUtils._normalizeId(bot.phoneNumber);
		const authorClean = this.adminUtils._normalizeId(message.author);

		const validTargets = [];
		const protectedTargets = [];

		for (const target of mentions) {
			const targetClean = this.adminUtils._normalizeId(target);
			if (
				targetClean === botPhoneClean ||
				targetClean === authorClean ||
				this.adminUtils.isSuperAdmin(targetClean)
			) {
				protectedTargets.push(targetClean);
				continue;
			}
			validTargets.push(target);
		}

		if (validTargets.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Não é permitido rebaixar o próprio bot, o autor do comando ou super admins."
			});
		}

		try {
			if (typeof bot.demoteInGroup === "function") {
				await bot.demoteInGroup(group.id, validTargets);
			}

			const demotedMentions = validTargets.map((t) => `@${this.adminUtils._normalizeId(t)}`);
			let replyText = `👤 *Rebaixado(s) de Administrador:* ${demotedMentions.join(", ")}`;
			if (protectedTargets.length > 0) {
				replyText += `\n_(${protectedTargets.length} protegido(s) e ignorado(s))_`;
			}

			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: replyText,
				options: {
					mentions: validTargets
				}
			});
		} catch (err) {
			this.logger.error(`Erro ao rebaixar membros no grupo ${group.id}:`, err);
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "❌ Falha ao rebaixar os membros. Verifique se o bot é administrador do grupo."
			});
		}
	}

	/**
	 * Remove pessoas mencionadas do grupo e da comunidade, impedindo reentrada (máx 5, cooldown 30m) ou lista banidos
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async banGroupMembers(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const privCheck = this.requirePrivateBot(bot, group, message);
		if (privCheck) return privCheck;

		const mentions = message.mentions ?? [];

		// Se não houver mentions, listar os banidos
		if (mentions.length === 0) {
			if (
				!group.bannedUsers ||
				!Array.isArray(group.bannedUsers) ||
				group.bannedUsers.length === 0
			) {
				return new ReturnMessage({
					chatId: message.managementResponseChatId || group.id,
					content:
						"📋 Não há usuários banidos neste grupo.\nPara banir alguém: `!g-banir @usuario` (máx 5 mentions)."
				});
			}

			let listText = `📋 *Usuários banidos deste grupo (${group.bannedUsers.length}):*\n`;
			group.bannedUsers.forEach((b, idx) => {
				const id = typeof b === "string" ? b : b.phone || b.id || b.lid;
				const dateStr = b.date ? ` _(${new Date(b.date).toLocaleDateString("pt-BR")})_` : "";
				listText += `${idx + 1}. \`${id}\`${dateStr}\n`;
			});
			listText += `\nPara desbanir: \`!g-desbanir <numero/LID>\``;
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: listText.trim()
			});
		}

		// Cooldown de 5 segundos por grupo (anti-flood)
		const now = Date.now();
		const COOLDOWN_MS = 5 * 1000;
		if (group.lastBanAt && now - group.lastBanAt < COOLDOWN_MS) {
			const remainingSec = Math.ceil((COOLDOWN_MS - (now - group.lastBanAt)) / 1000);
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: `⏳ Aguarde ${remainingSec} segundo(s) para usar o comando de banir novamente.`
			});
		}

		if (mentions.length > 5) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Você só pode banir no máximo 5 pessoas por comando."
			});
		}

		const isBotAdmin = await this.isBotAdmin(bot, group);
		if (!isBotAdmin) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ O bot precisa ser administrador do grupo para remover e banir membros."
			});
		}

		const botPhoneClean = this.adminUtils._normalizeId(bot.phoneNumber);
		const authorClean = this.adminUtils._normalizeId(message.author);

		const validTargets = [];
		const protectedTargets = [];

		for (const target of mentions) {
			const targetClean = this.adminUtils._normalizeId(target);
			if (
				targetClean === botPhoneClean ||
				targetClean === authorClean ||
				this.adminUtils.isSuperAdmin(targetClean)
			) {
				protectedTargets.push(targetClean);
				continue;
			}
			validTargets.push(target);
		}

		if (validTargets.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "⚠️ Não é permitido banir o próprio bot, o autor do comando ou super admins."
			});
		}

		if (!group.bannedUsers || !Array.isArray(group.bannedUsers)) {
			group.bannedUsers = [];
		}

		let chat = null;
		try {
			chat = await bot.client?.getChatById?.(group.id);
		} catch (e) {
			// Ignora erro ao obter chat
		}

		const bannedMentions = [];

		for (const target of validTargets) {
			let pn = this.adminUtils._normalizeId(target);
			let lid = null;

			try {
				const contact = await bot.client?.getContactById?.(target);
				if (contact) {
					if (contact.id?._serialized) {
						pn = this.adminUtils._normalizeId(contact.id._serialized);
					}
					if (contact.lid) {
						lid = contact.lid.split("@")[0];
					}
				}
			} catch (contactErr) {
				// Ignora erro de contato
			}

			// Evita duplicatas em group.bannedUsers
			const alreadyBanned = group.bannedUsers.some((b) => {
				if (!b) return false;
				if (typeof b === "string") {
					const cleanB = b.split("@")[0].replace(/\D/g, "");
					return cleanB === pn || (lid && b.split("@")[0] === lid);
				}
				const bPhone = b.phone ? String(b.phone).split("@")[0].replace(/\D/g, "") : null;
				const bLid = b.lid ? String(b.lid).split("@")[0] : null;
				return (bPhone && bPhone === pn) || (bLid && lid && bLid === lid);
			});

			if (!alreadyBanned) {
				group.bannedUsers.push({
					phone: pn,
					lid,
					id: target,
					bannedBy: message.author,
					date: now
				});
			}

			// Remove do grupo
			try {
				await bot.removeFromGroup(group.id, [target]);
			} catch (remErr) {
				this.logger.error(`Erro ao remover banido ${target} do grupo ${group.id}:`, remErr);
			}

			// Remove da comunidade se houver
			if (chat?.linkedParentJid) {
				try {
					await bot.removeFromCommunity(chat.linkedParentJid, [target]);
				} catch (commErr) {
					this.logger.error(
						`Erro ao remover banido ${target} da comunidade ${chat.linkedParentJid}:`,
						commErr
					);
				}
			}

			bannedMentions.push(`@${pn}`);
		}

		group.lastBanAt = now;
		await this.database.saveGroup(group);

		let replyText = `🔨 *Usuário(s) banido(s) do grupo e comunidade:*\n${bannedMentions.join("\n")}\n\nSe tentarem entrar novamente, serão removidos imediatamente.\nPara desbanir: \`!g-desbanir <numero>\``;
		if (protectedTargets.length > 0) {
			replyText += `\n\n_(${protectedTargets.length} protegido(s) e ignorado(s))_`;
		}

		return new ReturnMessage({
			chatId: message.managementResponseChatId || group.id,
			content: replyText,
			options: {
				mentions: validTargets
			}
		});
	}

	/**
	 * Remove o ban de uma pessoa permitindo que entre no grupo novamente
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage>}
	 */
	async unbanGroupMembers(bot, message, args, group) {
		if (!group) {
			return new ReturnMessage({
				chatId: message.author,
				content: "Este comando só pode ser usado em grupos."
			});
		}

		const privCheck = this.requirePrivateBot(bot, group, message);
		if (privCheck) return privCheck;

		const mentions = message.mentions ?? [];
		const targetsToUnban = [];

		if (mentions.length > 0) {
			for (const m of mentions) {
				targetsToUnban.push(this.adminUtils._normalizeId(m));
			}
		}

		if (args.length > 0) {
			for (const arg of args) {
				const cleanArg = arg.replace(/[@<>\s]/g, "").trim();
				if (cleanArg) {
					targetsToUnban.push(this.adminUtils._normalizeId(cleanArg) || cleanArg.split("@")[0]);
				}
			}
		}

		if (targetsToUnban.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content:
					"⚠️ Especifique quem deseja desbanir (mencione @usuario, ou digite o número/LID).\nExemplo: `!g-desbanir 5511999999999` ou `!g-desbanir @usuario`."
			});
		}

		if (!group.bannedUsers || !Array.isArray(group.bannedUsers) || group.bannedUsers.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "📋 Não há usuários banidos neste grupo."
			});
		}

		const unbanned = [];
		group.bannedUsers = group.bannedUsers.filter((b) => {
			if (!b) return false;
			let bPhone = null;
			let bLid = null;
			let bId = null;

			if (typeof b === "string") {
				bPhone = b.split("@")[0].replace(/\D/g, "");
				bLid = b.split("@")[0];
			} else {
				bPhone = b.phone ? String(b.phone).split("@")[0].replace(/\D/g, "") : null;
				bLid = b.lid ? String(b.lid).split("@")[0] : null;
				bId = b.id ? String(b.id).split("@")[0].replace(/\D/g, "") : null;
			}

			const shouldRemove = targetsToUnban.some((target) => {
				const targetClean = target.replace(/\D/g, "");
				return (
					(targetClean && bPhone && targetClean === bPhone) ||
					(targetClean && bId && targetClean === bId) ||
					(target && bLid && target === bLid) ||
					(target && bPhone && target === bPhone)
				);
			});

			if (shouldRemove) {
				unbanned.push(bPhone || bLid || bId || JSON.stringify(b));
				return false;
			}
			return true;
		});

		if (unbanned.length === 0) {
			return new ReturnMessage({
				chatId: message.managementResponseChatId || group.id,
				content: "❌ Usuário(s) não encontrado(s) na lista de banidos deste grupo."
			});
		}

		await this.database.saveGroup(group);

		return new ReturnMessage({
			chatId: message.managementResponseChatId || group.id,
			content: `✅ Usuário(s) desbanido(s) com sucesso: ${unbanned.join(", ")}.\nAgora ele(a) pode entrar no grupo novamente.`
		});
	}

	/**
	 * Solicita a saída amigável da Ravena do grupo com confirmação de 60 segundos
	 * @param {WhatsAppBot} bot
	 * @param {Object} message
	 * @param {Array} args
	 * @param {Object} group
	 * @returns {Promise<ReturnMessage|null>}
	 */
	async sairGrupo(bot, message, args, group) {
		const chatId = message.group ?? group?.id;
		if (!chatId) {
			return new ReturnMessage({
				chatId: message.author,
				content: "❌ Este comando só pode ser utilizado dentro de um grupo."
			});
		}

		const now = Date.now();
		const pending = this.pendingSairConfirmations.get(chatId);
		const isConfirmed = pending && now - pending.timestamp <= 60000;

		if (!isConfirmed) {
			this.pendingSairConfirmations.set(chatId, {
				timestamp: now,
				author: message.author
			});

			const msgConfirmacao =
				`🥺 *Poxa! A Ravena fica triste, mas é uma opção do grupo.* 💔\n\n` +
				`Saindo desta maneira amigável, sem me remover ou bloquear, sou livre para voltar no futuro caso queiram me convidar de novo — *sem ressentimentos*! 💜✨\n\n` +
				`Agradeço de coração pelo tempo e momentos que passamos juntos! Se tiverem qualquer dificuldade ou dúvidas, chame meu criador *moothz* no *!grupao*.\n\n` +
				`⚠️ *Para confirmar a minha saída, envie novamente:*\n` +
				`👉 \`!g-sair\` _(dentro de 60 segundos)_`;

			return new ReturnMessage({
				chatId,
				content: msgConfirmacao
			});
		}

		// Confirmação validada
		this.pendingSairConfirmations.delete(chatId);

		try {
			// Marca a flag amigável no banco de dados
			const groupData = (await this.database.getGroup(chatId)) || group || { id: chatId };
			groupData.removidoAmigavel = true;
			groupData.saidaAmigavel = {
				timestamp: now,
				author: message.author || message.from || null,
				authorName: message.authorName || message.name || null,
				via: "comando"
			};
			await this.database.saveGroup(groupData);

			const msgDespedida =
				`👋 *Despedida da Ravena* 💜\n\n` +
				`Agradeço a todos pela convivência e pelas conversas até aqui! Saindo de cabeça erguida e com portas abertas para nos reencontrarmos um dia.\n\n` +
				`Fiquem bem e até a próxima! Se precisarem de suporte, falem com meu criador *moothz* no *!grupao*. 🌸🕊️`;

			// Envia a mensagem antes de sair
			await bot.sendMessage(chatId, msgDespedida).catch((err) => {
				this.logger.error(
					`[sairGrupo] Erro ao enviar mensagem de despedida no grupo ${chatId}:`,
					err
				);
			});

			// Notifica o grupo de logs (legionlog) sobre a saída amigável solicitada
			if (bot.grupoLogs) {
				const userClean = (message.author || message.from || "").replace(/\D/g, "").split("@")[0];
				const groupName = groupData.name || groupData.titulo || chatId;
				const botTag = bot.id ? ` (*${bot.id}*)` : "";
				const logMsg = `🕊️ Usuário (${userClean}) solicitou a saída amigável do bot${botTag} do grupo '${chatId}' (${groupName}).`;
				await bot.sendMessage(bot.grupoLogs, logMsg).catch((err) => {
					this.logger.error(
						`[sairGrupo] Erro ao enviar notificação de saída amigável para grupoLogs (${bot.grupoLogs}):`,
						err
					);
				});
			}

			// Pequeno delay para garantir entrega da mensagem via WebSocket/API
			setTimeout(async () => {
				try {
					if (typeof bot.leaveGroup === "function") {
						await bot.leaveGroup(chatId);
					} else if (typeof bot.client?.leaveGroup === "function") {
						await bot.client.leaveGroup(chatId);
					}
					this.logger.info(`[sairGrupo] Bot saiu amigavelmente do grupo ${chatId}`);
				} catch (leaveErr) {
					this.logger.error(
						`[sairGrupo] Erro ao executar leaveGroup no grupo ${chatId}:`,
						leaveErr
					);
				}
			}, 1500);

			return null;
		} catch (error) {
			this.logger.error(`[sairGrupo] Erro ao processar saída amigável do grupo ${chatId}:`, error);
			return new ReturnMessage({
				chatId,
				content: `❌ Ocorreu um erro ao tentar sair do grupo: ${error.message}`
			});
		}
	}
}

const helper = {
	about: "Sistema completo de gerenciamento administrativo e configuração de grupos do bot",
	implementation:
		"Classe Management com mapeamento de comandos de controle, persistência em SQLite e interface de administração",
	tags: "gerenciamento,admin,grupo,configuracao,moderação,filtros,streams,customizacao",
	cmds: [
		{
			cmd: "!g-pin",
			desc: "Fixa a mensagem marcada (em resposta)",
			usage: ["!g-pin"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-promover",
			desc: "Transforma pessoas mencionadas em administradores do grupo (máx 10)",
			usage: ["!g-promover @usuario"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-rebaixar",
			desc: "Remove privilégios de administrador das pessoas mencionadas (máx 10)",
			usage: ["!g-rebaixar @usuario"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-banir",
			desc: "Remove pessoas mencionadas do grupo e comunidade, impedindo reentrada (máx 5) ou lista banidos",
			usage: ["!g-banir @usuario", "!g-banir"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-desbanir",
			desc: "Remove o ban de uma pessoa pelo mention, número ou LID",
			usage: ["!g-desbanir 5511999999999", "!g-desbanir @usuario"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setNome",
			desc: "ID/Nome do grupo (nome stickers, gerenciamento)",
			usage: ["!g-setNome"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setPrefixo",
			desc: "Altera o prefixo de comandos do *grupo* (padrão !)",
			usage: ["!g-setPrefixo"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setCustomSemPrefixo",
			desc: "Faz com que comandos personalizados não precisem de prefixo",
			usage: ["!g-setCustomSemPrefixo"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setBoasvindas",
			desc: "Mensagem quando alguém entra no grupo. Você pode usar as variáveis {pessoa",
			usage: ["!g-setBoasvindas"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-delBoasvindas",
			desc: "Remove um tipo de mídia específico da mensagem de boas-vindas (text, image, audio, video, sticker)",
			usage: ["!g-delBoasvindas"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setDespedida",
			desc: "Mensagem quando alguém sai do grupo",
			usage: ["!g-setDespedida"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-delDespedida",
			desc: "Remove um tipo de mídia específico da mensagem de despedida (text, image, audio, video, sticker)",
			usage: ["!g-delDespedida"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-autoStt",
			desc: "Ativa/desativa conversão automática de voz para texto (áudios, voz e vídeo redondo do Telegram)",
			usage: ["!g-autoStt"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-info",
			desc: "Mostra informações detalhadas do grupo (debug)",
			usage: ["!g-info"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-manage",
			desc: "Ativa o gerenciamento do grupo pelo PV do bot",
			usage: ["!g-manage"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setAutoTranslate",
			desc: "Define o idioma para tradução automática de todas as respostas do bot (Ex: Spanish (ES))",
			usage: ["!g-setAutoTranslate"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-addCmd",
			desc: "Cria um comando personalizado",
			usage: ["!g-addCmd"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-addCmdReply",
			desc: "Adiciona outra resposta a um comando existente",
			usage: ["!g-addCmdReply"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-delCmd",
			desc: "Exclui um comando personalizado",
			usage: ["!g-delCmd"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-addPasta",
			desc: "Cria uma pasta para organizar os comandos personalizados do grupo",
			usage: ["!g-addPasta jogos"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-delPasta",
			desc: "Apaga uma pasta de comandos personalizados (os comandos voltam para a lista geral)",
			usage: ["!g-delPasta jogos"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setPasta",
			desc: "Move um comando personalizado para uma pasta (use - para tirar da pasta)",
			usage: ["!g-cmd-setPasta bomdia jogos", "!g-cmd-setPasta bomdia -"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-enable",
			desc: "Habilita comando (comandos personalizados)",
			usage: ["!g-cmd-enable"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-disable",
			desc: "Desabilita comando (comandos personalizados)",
			usage: ["!g-cmd-disable"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setPV",
			desc: "A resposta do comando será enviada no PV (comandos personalizados)",
			usage: ["!g-cmd-setPV"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-enviarTudo",
			desc: "Envia todas as respostas do comando (se houver mais de uma)",
			usage: ["!g-cmd-enviarTudo"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-argPick",
			desc: "Permite escolher a resposta com argumento (ex.: !comando 3 envia a 3ª resposta)",
			usage: ["!g-cmd-argPick"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-responder",
			desc: "Ativa/Desativa se o comando deve responder citando a mensagem",
			usage: ["!g-cmd-responder"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-react",
			desc: "Reaçao quando usar o comando",
			usage: ["!g-cmd-react"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-startReact",
			desc: "Reaçao pré-comando (útil para APIs, como loading)",
			usage: ["!g-cmd-startReact"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setAdm",
			desc: "Define que apenas admins podem usar um comando",
			usage: ["!g-cmd-setAdm"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setInteragir",
			desc: "Define que comando seja usado nas interações aleatórias",
			usage: ["!g-cmd-setInteragir"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-cd",
			desc: "Define o cooldown (em segundos) de um comando personalizado. Uso: !g-cmd-cd <comando> <segundos>",
			usage: ["!g-cmd-cd"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setHoras",
			desc: "Define horários permitidos para um comando",
			usage: ["!g-cmd-setHoras"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-cmd-setDias",
			desc: "Define dias permitidos para um comando",
			usage: ["!g-cmd-setDias"],
			category: "custom-cmds"
		},
		{
			cmd: "!g-filtro-palavra",
			desc: "Detecta e Apaga mensagens com a palavra/frase especificada",
			usage: ["!g-filtro-palavra"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-regex",
			desc: "Detecta e Apaga mensagens que correspondam à expressão regular (regex) especificada",
			usage: ["!g-filtro-regex \\b(palavra1|palavra2)\\b", "!g-filtro-regex /padrão/i"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-links",
			desc: "Detecta e Apaga mensagens com links",
			usage: ["!g-filtro-links"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-permitirLink",
			desc: "Adiciona/remove ou lista domínios e padrões de links permitidos",
			usage: [
				"!g-filtro-permitirLink",
				"!g-filtro-permitirLink terra.com.br",
				"!g-filtro-permitirLink *youtube*"
			],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-linksConfiaveis",
			desc: "Adiciona ou remove principais sites confiáveis da lista de links permitidos",
			usage: ["!g-filtro-linksConfiaveis", "!g-filtro-linksConfiaveis remover"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-permitirAdm",
			desc: "Habilita/desabilita a filtragem de mensagens de administradores do grupo",
			usage: ["!g-filtro-permitirAdm"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-pessoa",
			desc: "Detecta e Apaga mensagens desta pessoa (Marcar com @)",
			usage: ["!g-filtro-pessoa"],
			category: "filtros"
		},
		{
			cmd: "!g-filtro-nsfw",
			desc: "Ativa/desativa ou define a intensidade (0-100) do filtro NSFW",
			usage: ["!g-filtro-nsfw", "!g-filtro-nsfw 30"],
			category: "filtros"
		},
		{
			cmd: "!g-banirSpammers",
			desc: "Ativa/desativa o monitoramento e banimento de spammers (DDI 62/63/380) no grupo",
			usage: ["!g-banirSpammers"],
			category: "filtros"
		},
		{
			cmd: "!g-apelido",
			desc: "Define apelido de *outro membro* no grupo",
			usage: ["!g-apelido"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-ignorar",
			desc: "O bot irá ignorar as mensagens desta pessoa",
			usage: ["!g-ignorar"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-mute",
			desc: "Desativa/ativa comando com a palavra especificada",
			usage: ["!g-mute"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-muteCategoria [categoria]",
			desc: "Desativa/ativa todos os comandos da categoria especificada (ex: canais, outros, jogos, downloaders, ia, etc)",
			usage: ["!g-muteCategoria canais", "!g-muteCategoria outros"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-customAdmin",
			desc: "Adiciona pessoas como administradoras fixas do bot no grupo",
			usage: ["!g-customAdmin"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-pausar",
			desc: "Pausa/retoma a atividade do bot no grupo",
			usage: ["!g-pausar"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-audit",
			desc: "Mostra os comandos de admin recentes do grupo (auditoria dos últimos 60 dias)",
			usage: ["!g-audit", "!g-audit pausar"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-interagir",
			desc: "Ativa/desativa interações automáticas do bot",
			usage: ["!g-interagir"],
			category: "interacao"
		},
		{
			cmd: "!g-interagir-cmd",
			desc: "Ativa/desativa interações automáticas do bot usando comandos do grupo",
			usage: ["!g-interagir-cmd"],
			category: "interacao"
		},
		{
			cmd: "!g-interagir-poll",
			desc: "Ativa/desativa votos automáticos do bot em enquetes recebidas",
			usage: ["!g-interagir-poll"],
			category: "interacao"
		},
		{
			cmd: "!g-interagir-cd",
			desc: "Define o tempo de espera entre interações automáticas",
			usage: ["!g-interagir-cd"],
			category: "interacao"
		},
		{
			cmd: "!g-interagir-chance",
			desc: "Define a chance de ocorrer interações automáticas",
			usage: ["!g-interagir-chance"],
			category: "interacao"
		},
		{
			cmd: "!g-interagir-proporcao",
			desc: "Define a proporção entre comandos e IA para interações automáticas",
			usage: ["!g-interagir-proporcao"],
			category: "interacao"
		},
		{
			cmd: "!g-fechar",
			desc: "Fecha o grupo ou agenda fechamento automático",
			usage: [
				"!g-fechar",
				"!g-fechar 13:30",
				"!g-fechar 13:30 sex",
				"!g-fechar 13:30 sex 🔒 Boa noite!"
			],
			category: "gerenciamento"
		},
		{
			cmd: "!g-fechar-lista",
			desc: "Lista agendamentos de fechamento do grupo",
			usage: ["!g-fechar-lista"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-fechar-del",
			desc: "Remove agendamento de fechamento pelo ID",
			usage: ["!g-fechar-del A"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-abrir",
			desc: "Abre o grupo ou agenda abertura automática",
			usage: ["!g-abrir", "!g-abrir 07:30", "!g-abrir 07:30 seg", "!g-abrir 07:30 seg 🔓 Bom dia!"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-abrir-lista",
			desc: "Lista agendamentos de abertura do grupo",
			usage: ["!g-abrir-lista"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-abrir-del",
			desc: "Remove agendamento de abertura pelo ID",
			usage: ["!g-abrir-del A"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-notificar-grupoFechado",
			desc: "Ativa/desativa a notificação quando o grupo é fechado",
			usage: ["!g-notificar-grupoFechado"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-notificar-grupoAberto",
			desc: "Ativa/desativa a notificação quando o grupo é aberto",
			usage: ["!g-notificar-grupoAberto"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setPersonalidade",
			desc: "Define uma personalidade para os comandos de IA (max. 1500 caracteres)",
			usage: ["!g-setPersonalidade"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-personalidadeDinamica",
			desc: "Ativa/desativa a personalidade dinâmica da IA (adaptação contínua ao grupo)",
			usage: ["!g-personalidadeDinamica"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setApelido",
			desc: "Define apelido de *outro membro* no grupo (@marcar_pessoa)",
			usage: ["!g-setApelido"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-twitch-canal",
			desc: "Adiciona/remove canal da Twitch para monitoramento",
			usage: ["!g-twitch-canal"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-mudarTitulo",
			desc: "Ativa/desativa mudança de título do grupo para eventos da Twitch",
			usage: ["!g-twitch-mudarTitulo"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-titulo",
			desc: "Define título do grupo para eventos de canal da Twitch",
			usage: ["!g-twitch-titulo"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-fotoGrupo",
			desc: "Define foto do grupo para eventos de canal da Twitch",
			usage: ["!g-twitch-fotoGrupo"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-midia",
			desc: "Define mídia para notificação de canal da Twitch",
			usage: ["!g-twitch-midia"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-midia-del",
			desc: "Remove mídia específica da notificação de canal da Twitch",
			usage: ["!g-twitch-midia-del"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-usarIA",
			desc: "Ativa/desativa uso de IA para gerar mensagens de notificação",
			usage: ["!g-twitch-usarIA"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-usarThumbnail",
			desc: "Ativa/desativa o envio da thumbnail da stream junto com o texto",
			usage: ["!g-twitch-usarThumbnail"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-marcar",
			desc: "Ativa/desativa menção a todos os membros nas notificações de canal da Twitch",
			usage: ["!g-twitch-marcar"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-encaminharCanal",
			desc: "Ativa/desativa encaminhamento de notificações da Twitch para canal do WhatsApp seguido",
			usage: ["!g-twitch-encaminharCanal <canalStream> <nomeCanalSeguido>"],
			category: "streams"
		},
		{
			cmd: "!g-twitch-fecharGrupo",
			desc: "Fecha o grupo durante lives da Twitch [tempo opcional] [canal opcional]",
			usage: [
				"!g-twitch-fecharGrupo",
				"!g-twitch-fecharGrupo 30",
				"!g-twitch-fecharGrupo <canal>",
				"!g-twitch-fecharGrupo 30 <canal>"
			],
			category: "streams"
		},
		{
			cmd: "!g-kick-canal",
			desc: "Adiciona/remove canal do Kick para monitoramento",
			usage: ["!g-kick-canal"],
			category: "streams"
		},
		{
			cmd: "!g-kick-mudarTitulo",
			desc: "Ativa/desativa mudança de título do grupo para eventos do Kick",
			usage: ["!g-kick-mudarTitulo"],
			category: "streams"
		},
		{
			cmd: "!g-kick-titulo",
			desc: "Define título do grupo para eventos de canal do Kick",
			usage: ["!g-kick-titulo"],
			category: "streams"
		},
		{
			cmd: "!g-kick-fotoGrupo",
			desc: "Define foto do grupo para eventos de canal do Kick",
			usage: ["!g-kick-fotoGrupo"],
			category: "streams"
		},
		{
			cmd: "!g-kick-midia",
			desc: "Define mídia para notificação de canal do Kick",
			usage: ["!g-kick-midia"],
			category: "streams"
		},
		{
			cmd: "!g-kick-midia-del",
			desc: "Remove mídia específica da notificação de canal do Kick",
			usage: ["!g-kick-midia-del"],
			category: "streams"
		},
		{
			cmd: "!g-kick-usarIA",
			desc: "Ativa/desativa uso de IA para gerar mensagens de notificação",
			usage: ["!g-kick-usarIA"],
			category: "streams"
		},
		{
			cmd: "!g-kick-usarThumbnail",
			desc: "Ativa/desativa o envio da thumbnail da stream junto com o texto",
			usage: ["!g-kick-usarThumbnail"],
			category: "streams"
		},
		{
			cmd: "!g-kick-marcar",
			desc: "Ativa/desativa menção a todos os membros nas notificações de canal do Kick",
			usage: ["!g-kick-marcar"],
			category: "streams"
		},
		{
			cmd: "!g-kick-encaminharCanal",
			desc: "Ativa/desativa encaminhamento de notificações do Kick para canal do WhatsApp seguido",
			usage: ["!g-kick-encaminharCanal <canalStream> <nomeCanalSeguido>"],
			category: "streams"
		},
		{
			cmd: "!g-kick-fecharGrupo",
			desc: "Fecha o grupo durante lives do Kick [tempo opcional] [canal opcional]",
			usage: [
				"!g-kick-fecharGrupo",
				"!g-kick-fecharGrupo 30",
				"!g-kick-fecharGrupo <canal>",
				"!g-kick-fecharGrupo 30 <canal>"
			],
			category: "streams"
		},
		{
			cmd: "!g-youtube-canal",
			desc: "Adiciona/remove canal do YouTube para monitoramento",
			usage: ["!g-youtube-canal"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-mudarTitulo",
			desc: "Ativa/desativa mudança de título do grupo para eventos do YouTube",
			usage: ["!g-youtube-mudarTitulo"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-titulo",
			desc: "Define título do grupo para eventos de canal do YouTube",
			usage: ["!g-youtube-titulo"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-fotoGrupo",
			desc: "Define foto do grupo para eventos de canal do YouTube",
			usage: ["!g-youtube-fotoGrupo"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-midia",
			desc: "Define mídia para notificações de novos vídeos ou lives do YouTube",
			usage: [
				"!g-youtube-midia [video|on|off] <canal>",
				"!g-youtube-midia <canal> (padrão: novos vídeos)",
				"!g-youtube-midia on <canal> (lives online)",
				"!g-youtube-midia off <canal> (lives offline)"
			],
			category: "streams"
		},
		{
			cmd: "!g-youtube-midia-del",
			desc: "Remove mídia específica de vídeo ou live do YouTube",
			usage: ["!g-youtube-midia-del [video|on|off] <tipo> <canal>"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-usarIA",
			desc: "Ativa/desativa uso de IA para gerar mensagens de notificação",
			usage: ["!g-youtube-usarIA"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-usarThumbnail",
			desc: "Ativa/desativa o envio da thumbnail da stream junto com o texto",
			usage: ["!g-youtube-usarThumbnail"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-marcar",
			desc: "Ativa/desativa menção a todos os membros nas notificações de canal do YouTube",
			usage: ["!g-youtube-marcar"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-encaminharCanal",
			desc: "Ativa/desativa encaminhamento de notificações do YouTube para canal do WhatsApp seguido",
			usage: ["!g-youtube-encaminharCanal <canalStream> <nomeCanalSeguido>"],
			category: "streams"
		},
		{
			cmd: "!g-youtube-fecharGrupo",
			desc: "Fecha o grupo durante lives do YouTube [tempo opcional] [canal opcional]",
			usage: [
				"!g-youtube-fecharGrupo",
				"!g-youtube-fecharGrupo 30",
				"!g-youtube-fecharGrupo <canal>",
				"!g-youtube-fecharGrupo 30 <canal>",
				"!g-yt-fecharGrupo"
			],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-canal",
			desc: "Adiciona/remove perfil do TikTok para monitoramento de lives e vídeos",
			usage: ["!g-tiktok-canal <usuario>"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-mudarTitulo",
			desc: "Ativa/desativa mudança de título do grupo para lives do TikTok",
			usage: ["!g-tiktok-mudarTitulo"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-titulo",
			desc: "Define título do grupo para lives de perfil do TikTok",
			usage: ["!g-tiktok-titulo"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-fotoGrupo",
			desc: "Define foto do grupo para lives de perfil do TikTok",
			usage: ["!g-tiktok-fotoGrupo"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-midia",
			desc: "Define mídia para notificações de vídeos novos ou lives do TikTok",
			usage: [
				"!g-tiktok-midia [video|on|off] <usuario>",
				"!g-tiktok-midia <usuario> (padrão: vídeos novos)",
				"!g-tiktok-midia on <usuario> (lives online)",
				"!g-tiktok-midia off <usuario> (lives offline)"
			],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-midia-del",
			desc: "Remove mídia específica de vídeo ou live do TikTok",
			usage: ["!g-tiktok-midia-del [video|on|off] <tipo> <usuario>"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-usarIA",
			desc: "Ativa/desativa uso de IA para gerar mensagens de notificação",
			usage: ["!g-tiktok-usarIA"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-usarThumbnail",
			desc: "Ativa/desativa o envio da capa da live/vídeo junto com o texto",
			usage: ["!g-tiktok-usarThumbnail"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-marcar",
			desc: "Ativa/desativa menção a todos os membros nas notificações do TikTok",
			usage: ["!g-tiktok-marcar"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-encaminharCanal",
			desc: "Ativa/desativa encaminhamento de notificações do TikTok para canal do WhatsApp seguido",
			usage: ["!g-tiktok-encaminharCanal <usuario> <nomeCanalSeguido>"],
			category: "streams"
		},
		{
			cmd: "!g-tiktok-fecharGrupo",
			desc: "Fecha o grupo durante lives do TikTok [tempo opcional] [canal opcional]",
			usage: [
				"!g-tiktok-fecharGrupo",
				"!g-tiktok-fecharGrupo 30",
				"!g-tiktok-fecharGrupo <usuario>",
				"!g-tiktok-fecharGrupo 30 <usuario>"
			],
			category: "streams"
		},
		{
			cmd: "!g-variaveis",
			desc: "Lista todas as variáveis disponíveis para comandos personalizados",
			usage: ["!g-variaveis"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-painel",
			desc: "Gera um link para gerenciar o bot via web",
			usage: ["!g-painel"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-setWebhook",
			desc: "Cria ou atualiza um webhook para este grupo",
			usage: ["!g-setWebhook"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-delWebhook",
			desc: "Apaga um webhook deste grupo",
			usage: ["!g-delWebhook"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-advertir",
			desc: "Adiciona uma advertência aos membros mencionados",
			usage: ["!g-advertir"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-advertencias",
			desc: "Lista as advertências atuais do grupo",
			usage: ["!g-advertencias"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-limpar-advertencias",
			desc: "Remove as advertências dos membros mencionados",
			usage: ["!g-limpar-advertencias"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-streamRefresh",
			desc: "Reseta a lista de bots ativos/ignorados para as notificações de stream",
			usage: ["!g-streamRefresh"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-dossie",
			desc: "Exibe o histórico de dossiês deste grupo",
			usage: ["!g-dossie"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-copiarCmds",
			desc: "Copia os comandos do grupoOrigem pro grupoDestino",
			usage: ["!g-copiarCmds"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-monitorar",
			desc: "Configura ou lista palavras/frases monitoradas no grupo",
			usage: ["!g-monitorar <palavra ou frase>"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-monitorar-regex",
			desc: "Configura expressões regulares (regex) monitoradas no grupo",
			usage: ["!g-monitorar-regex <regex>"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-monitorar-del",
			desc: "Remove uma regra de monitoramento pelo número",
			usage: ["!g-monitorar-del <id>"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-monitorar-ver",
			desc: "Lista ocorrências de monitoramento capturadas ou marca como lidas",
			usage: ["!g-monitorar-ver", "!g-monitorar-ver <id>", "!g-monitorar-ver lidos"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-regras",
			desc: "Define, exibe ou remove as regras deste grupo",
			usage: ["!g-regras", "!g-regras <texto>", "!g-regras (em resposta a uma mensagem)"],
			category: "gerenciamento"
		},
		{
			cmd: "!g-sair",
			desc: "Solicita a saída amigável da Ravena do grupo (requer confirmação em 60s)",
			usage: ["!g-sair"],
			category: "gerenciamento"
		}
	]
};

Management.helper = helper;

module.exports = Management;
module.exports.helper = helper;
