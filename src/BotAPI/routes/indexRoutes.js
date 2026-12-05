const path = require("path");
const fs = require("fs").promises;
const express = require("express");
const storageService = require("../../services/StorageService");
const { getCommunityLinks } = require("../../utils/communityLinks");
const { ADMIN_CSP, isCrossOrigin } = require("../middleware/security");
const telemetry = require("../../telemetry");
const { isMainBot } = require("../../utils/mainBot");

function isPlainFileName(name) {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= 255 &&
		name !== "." &&
		name !== ".." &&
		!/[\\/\0]/.test(name) &&
		path.basename(name) === name
	);
}

/**
 * Registra rotas de páginas web estáticas, interfaces e dashboards da BotAPI
 * Arquivo: src/BotAPI/routes/indexRoutes.js
 *
 * Rotas registradas:
 * - GET  /classic, /legado            - Dashboard clássico/legado
 * - GET  /dashboard, /dashboard.html  - Redireciona para /instances
 * - GET  /logout                      - Página com o botão para encerrar a sessão de admin
 * - POST /logout                      - Encerra a sessão de admin (só da própria origem)
 * - GET  /, /os, /index.html          - Homepage desktop OS com suporte a ?admin
 * - GET  /health                      - Verificação de saúde em tempo real dos bots
 * - GET  /502                         - Pré-visualização da página de erro 502/manutenção
 * - GET  /manage/:token               - Painel web de gerenciamento de grupo por token
 * - GET  /discord                     - Redirecionamento para convite do Discord
 * - GET  /telegram                    - Redirecionamento para convite do Telegram
 * - GET  /cmd                         - Visualizador de comandos públicos do bot
 * - GET  /docs, /api/docs             - Documentação visual da API
 * - GET  /ajuda                       - Chat interativo web de ajuda com IA
 * - GET  /stt, /transcrever           - Interface web de transcrição de áudio
 * - GET  /imagine                     - Interface web de geração de imagens
 * - GET  /tts, /falar                 - Interface web de síntese de voz (TTS)
 * - GET  /pesca, /fishing             - Interface web do jogo de pesca
 * - GET  /status                      - Página pública de status das instâncias e canais de aviso
 * - GET  /admin, /admin.html          - Painel de admin unificado (experimental, Basic Auth)
 * - (middleware) telas antigas de admin  - 302 para /admin#/<área> quando estão em
 *                                          LEGACY_ADMIN_REDIRECTS (?legado=1 mantém a antiga)
 * - GET  /waifuletes, /waifus         - Atalho para o app de Waifuletes na OS
 * - GET  /groups-dossier              - Visualizador HTML de dossiês de grupos
 * - GET  /service-providers           - Interface de gerenciamento de provedores de IA
 * - GET  /ciclo-ravena                - Redirecionamento do ciclo de vida da Ravena
 * - GET  /getData/:groupId/:variable  - Leitura pública de variáveis temporárias de grupos
 * - GET  /media-direct/:fileName      - Entrega direta e autenticada de mídia de grupo
 *
 * @param {Object} api - Instância da BotAPI
 */
const PUBLIC_DIR = path.join(__dirname, "../../../public");
const ONE_WEEK_SECONDS = 7 * 24 * 60 * 60;
/** HTML do painel /admin, fora de public/ para só sair pela rota autenticada */
const ADMIN_VIEW = path.join(__dirname, "../views/admin.html");

/**
 * Política de cache dos arquivos estáticos (express.static):
 * - HTML: "no-cache" (sempre revalida via ETag), para que referências novas com ?v= sejam vistas
 *   imediatamente após um deploy em vez de servir a página antiga por até 1 dia;
 * - assets versionados (URL com ?v=...): 7 dias, já que qualquer mudança troca a URL;
 * - demais assets: mantém o maxAge padrão (1 dia) definido nas opções.
 * @param {import("express").Response} res
 * @param {string} filePath
 */
function setStaticCacheHeaders(res, filePath) {
	if (filePath.endsWith(".html")) {
		res.setHeader("Cache-Control", "no-cache");
		return;
	}
	// Módulos dos painéis /admin e /manage são importados sem ?v=: revalidam sempre (ETag),
	// senão um deploy misturaria app.js novo com módulos antigos por até 1 dia.
	if (isPanelModule(filePath)) {
		res.setHeader("Cache-Control", "no-cache");
		return;
	}
	const query = (res.req?.originalUrl || res.req?.url || "").split("?")[1] || "";
	if (/(^|&)v=/.test(query)) {
		res.setHeader("Cache-Control", `public, max-age=${ONE_WEEK_SECONDS}`);
	}
}

const STATIC_OPTIONS = { maxAge: "1d", etag: true, setHeaders: setStaticCacheHeaders };

/** Arquivo .js/.css/.json de public/admin/, public/manage/ ou public/hub/ (inclusive subpastas)? */
const isPanelModule = (filePath) =>
	/^(admin|manage|hub)[\\/].+\.(js|css|json)$/.test(path.relative(PUBLIC_DIR, filePath));

/**
 * Telas antigas de admin que já têm área nativa no /admin: caminho canônico → rota interna
 * do painel (o que vem depois de "#/"). COMEÇA VAZIO; cada área nativa acrescenta a sua
 * entrada quando ficar pronta, por exemplo:
 *   "/banco/admin": "banco",
 *   "/dossies": "pessoas",
 *   "/groups-dossier": "pessoas/grupos",
 * Os apelidos de cada tela (LEGACY_ADMIN_ALIASES) seguem a entrada do caminho canônico.
 * Saída de emergência: ?legado=1 continua servindo a tela antiga.
 * @type {Object<string, string>}
 */
const LEGACY_ADMIN_REDIRECTS = {
	"/instances": "instancias",
	"/banco/admin": "banco",
	"/eventos/admin": "eventos",
	"/service-providers": "provedores",
	"/dossies": "pessoas",
	"/groups-dossier": "pessoas/grupos"
};

/** Outros endereços da mesma tela antiga → caminho canônico usado em LEGACY_ADMIN_REDIRECTS. */
const LEGACY_ADMIN_ALIASES = {
	"/instances.html": "/instances",
	"/banco-admin.html": "/banco/admin",
	"/ravenabank/admin": "/banco/admin",
	"/eventos-admin.html": "/eventos/admin",
	"/events/admin": "/eventos/admin",
	"/service-providers.html": "/service-providers",
	"/dossies.html": "/dossies",
	"/dossier": "/dossies",
	"/dossie": "/dossies",
	"/groups-dossier.html": "/groups-dossier"
};

const LOGOUT_PAGE = `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sair</title></head>
<body style="font-family:sans-serif;display:flex;justify-content:center;padding-top:15vh">
<form method="post" action="/logout"><button type="submit" style="font-size:1.1rem;padding:.6rem 1.4rem">Encerrar sessão de administrador</button></form>
</body>
</html>`;

/**
 * Middleware: GET/HEAD numa tela antiga do mapa → 302 para /admin#/<área>. A credencial de
 * ?auth= nunca vai para o Location: se for válida, a sessão é criada aqui mesmo no cookie.
 * @param {Object<string, string>} [map] - padrão: LEGACY_ADMIN_REDIRECTS (lido a cada pedido)
 * @param {{ isAdmin?: Function, setAdminSessionCookie?: Function }} [api]
 * @returns {import("express").RequestHandler}
 */
function createLegacyAdminRedirect(map = LEGACY_ADMIN_REDIRECTS, api = {}) {
	return (req, res, next) => {
		if (req.method !== "GET" && req.method !== "HEAD") return next();
		const raw = req.path.length > 1 ? req.path.replace(/\/+$/, "") : req.path;
		const canonical = LEGACY_ADMIN_ALIASES[raw] || raw;
		if (!Object.prototype.hasOwnProperty.call(map, canonical)) return next();
		const q = req.query || {};
		if (q.legado === "1") return next();
		const target = String(map[canonical]).replace(/^#?\/?/, "");
		if (q.auth && typeof api.isAdmin === "function" && api.isAdmin(req)) {
			api.setAdminSessionCookie?.(res);
		}
		res.setHeader("Cache-Control", "no-store");
		return res.redirect(302, `/admin#/${target}`);
	};
}

/**
 * Versão de cache-busting baseada no mtime do arquivo em public/.
 * Muda somente quando o arquivo muda (deploy), permitindo que o navegador reutilize o cache
 * entre visitas — ao contrário de Date.now(), que forçava novo download a cada acesso.
 * @param {string} relPath - Caminho relativo a public/
 * @returns {Promise<string>}
 */
async function assetVersion(relPath) {
	try {
		const stat = await fs.stat(path.join(PUBLIC_DIR, relPath));
		return Math.floor(stat.mtimeMs).toString(36);
	} catch {
		return Date.now().toString(36);
	}
}

let cachedCemiterio = null;
let lastCemiterioCheck = 0;

function parseDateForSort(val) {
	if (!val) return 0;
	if (typeof val === "number") return val;
	const s = String(val).trim();
	const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
	if (dmy) {
		const t = new Date(
			parseInt(dmy[3], 10),
			parseInt(dmy[2], 10) - 1,
			parseInt(dmy[1], 10)
		).getTime();
		return isNaN(t) ? 0 : t;
	}
	const t = new Date(s).getTime();
	return isNaN(t) ? 0 : t;
}

async function getCemiterioBots() {
	const now = Date.now();
	if (cachedCemiterio && now - lastCemiterioCheck < 15000) {
		return cachedCemiterio;
	}
	try {
		const botsJsonPath = path.join(__dirname, "../../../bots.json");
		const raw = await fs.readFile(botsJsonPath, "utf8");
		const all = JSON.parse(raw) || [];
		cachedCemiterio = all
			.filter((b) => b && b.banido === true && b.enabled === false)
			.map((b) => ({
				id: b.nome,
				nomeExibir: b.nomeExibir || b.nome,
				dataNascimento: b.dataNascimento || null,
				dataMorte: b.dataMorte || null
			}))
			.sort((a, b) => {
				const timeA = parseDateForSort(a.dataMorte);
				const timeB = parseDateForSort(b.dataMorte);
				if (timeB !== timeA) return timeB - timeA;
				return parseDateForSort(b.dataNascimento) - parseDateForSort(a.dataNascimento);
			});
		lastCemiterioCheck = now;
		return cachedCemiterio;
	} catch {
		return cachedCemiterio || [];
	}
}

function registerIndexRoutes(api) {
	const app = api.app;

	api.invalidateCemiterioCache = () => {
		cachedCemiterio = null;
		lastCemiterioCheck = 0;
	};

	// Telas antigas que já viraram área nativa do /admin (ver LEGACY_ADMIN_REDIRECTS). Antes de
	// tudo: as rotas explícitas abaixo e o express.static de public/ também servem essas telas.
	app.use(createLegacyAdminRedirect(LEGACY_ADMIN_REDIRECTS, api));

	// Rota para o dashboard clássico legado
	app.get(["/classic", "/legado"], (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/classic.html"));
	});

	// Redireciona /dashboard e /dashboard.html para o novo /instances moderno
	app.get(["/dashboard", "/dashboard.html"], (req, res) => {
		res.redirect("/instances");
	});

	// Painel moderno de gestão de instâncias
	app.get(["/instances", "/instances.html"], (req, res) => {
		if (api.isAdmin(req)) {
			api.setAdminSessionCookie(res);
		}
		res.sendFile(path.join(__dirname, "../../../public/instances.html"));
	});

	// Encerrar a sessão de admin só por POST da própria origem: um link de outro site não desloga.
	app.get("/logout", (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.type("html").send(LOGOUT_PAGE);
	});

	app.post("/logout", (req, res) => {
		if (isCrossOrigin(req)) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "cross_origin" });
			return res.status(403).json({ status: "error", message: "Origem recusada" });
		}
		api.clearAdminSessionCookie(res);
		res.setHeader("Cache-Control", "no-store");
		return res.redirect(303, "/");
	});

	// Handler para index com suporte a parâmetro ?admin e manutenção de sessão
	const handleIndex = (req, res, next) => {
		const wantsAdmin = req.query && "admin" in req.query;

		if (wantsAdmin) {
			if (!api.isAdmin(req)) {
				res.set("WWW-Authenticate", 'Basic realm="RavenaBot API"');
				return res.status(401).send("Autenticação requerida");
			}

			api.setAdminSessionCookie(res);
			res.set("Cache-Control", "no-cache");
			return res.sendFile(path.join(__dirname, "../../../public/os/index.html"));
		}

		if (api.isAdmin(req)) {
			api.setAdminSessionCookie(res);
		}

		return next();
	};

	app.get(["/", "/os", "/os/", "/index.html", "/os/index.html"], handleIndex);

	// Serve página de Status das Ravenas. Registrada ANTES do express.static para que o
	// alias /status.html também passe por aqui (renovação da sessão de admin e no-cache).
	app.get(["/status", "/status.html"], (req, res) => {
		if (api.isAdmin(req)) {
			api.setAdminSessionCookie(res);
		}
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(path.join(__dirname, "../../../public/status.html"));
	});

	// Painel de admin unificado (experimental). O HTML fica fora de public/ (em
	// src/BotAPI/views), então só esta rota autenticada o entrega: caminhos codificados como
	// /%61dmin.html ou //admin.html não chegam a ele pelo express.static. Os assets em
	// public/admin/ continuam estáticos (não têm dados). As telas antigas seguem como estão.
	app.get(["/admin", "/admin/", "/admin.html"], api.authenticateBasic, async (req, res) => {
		if (api.isAdmin(req)) {
			api.setAdminSessionCookie(res);
			// Entrada por ?auth=: a sessão já está no cookie; a credencial sai da URL (barra de
			// endereço, histórico, Referer) antes de qualquer script. O #/área segue o redirect.
			if (req.query && "auth" in req.query) {
				const rest = new URLSearchParams(req.originalUrl.split("?")[1] || "");
				rest.delete("auth");
				const qs = rest.toString();
				res.setHeader("Cache-Control", "no-store");
				return res.redirect(302, `/admin${qs ? `?${qs}` : ""}`);
			}
		}
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Content-Security-Policy", ADMIN_CSP);
		try {
			const rawHtml = await fs.readFile(ADMIN_VIEW, "utf-8");
			const [vTokens, vCss, vJs] = await Promise.all([
				assetVersion("admin/tokens.css"),
				assetVersion("admin/admin.css"),
				assetVersion("admin/app.js")
			]);
			const html = rawHtml
				.replace(/tokens\.css\?v=[^"']+/g, `tokens.css?v=${vTokens}`)
				.replace(/admin\.css\?v=[^"']+/g, `admin.css?v=${vCss}`)
				.replace(/app\.js\?v=[^"']+/g, `app.js?v=${vJs}`);
			return res.type("html").send(html);
		} catch {
			return res.sendFile(ADMIN_VIEW);
		}
	});

	// Fotos de perfil das ravenas (public/os/img/profiles): revalida via ETag em vez de cachear
	// por 1 dia como os demais assets, para que "Atualizar fotos" do /admin apareça na hora.
	// Registrada ANTES do express.static de public/os para ter precedência.
	app.get("/img/profiles/:file", (req, res) => {
		const file = path.basename(req.params.file || "");
		if (!/^[A-Za-z0-9._-]+\.(jpe?g|png|webp|gif)$/i.test(file)) {
			return res.status(400).end();
		}
		res.setHeader("Cache-Control", "no-cache");
		return res.sendFile(path.join(PUBLIC_DIR, "os", "img", "profiles", file), (err) => {
			if (err && !res.headersSent) res.status(404).end();
		});
	});

	// Entrega da interface Desktop OS como homepage principal (/)
	app.use(express.static(path.join(PUBLIC_DIR, "os"), STATIC_OPTIONS));

	// Mantém compatibilidade com a rota /os
	app.use("/os", express.static(path.join(PUBLIC_DIR, "os"), STATIC_OPTIONS));

	// Entrega de arquivos estáticos gerais (HTML revalida; assets com cache de 1 dia, ou 7 com ?v=)
	app.use(express.static(PUBLIC_DIR, STATIC_OPTIONS));

	// Endpoint de verificação de saúde (100% em memória, ultra-rápido)
	app.get("/health", async (req, res) => {
		try {
			const isAdmin = api.isAdmin(req);
			let announcements = [];
			try {
				if (api.database?.getActiveStatusAnnouncements) {
					announcements = await api.database.getActiveStatusAnnouncements();
				}
			} catch (annErr) {
				api.logger.warn("Erro ao buscar avisos de status no /health:", annErr);
			}

			const cemiterio = await getCemiterioBots();

			res.json({
				status: "ok",
				timestamp: Date.now(),
				isAdmin,
				announcements,
				cemiterio,
				communityLinks: getCommunityLinks(),
				bots: api.bots
					.filter((bot) => (!bot.privado || isAdmin) && !bot.useTelegram && !bot.useDiscord)
					.map((bot) => {
						const metrics = bot.loadReport
							? bot.loadReport.getLiveMetrics()
							: { msgsHr: 0, responseTime: { avg: 0, max: 0 } };

						return {
							id: bot.id,
							nomeExibir: bot.nomeExibir || bot.id,
							phoneNumber: bot.phoneNumber,
							supportNumber: bot.supportNumber,
							connected: bot.isConnected,
							lastMessageReceived: bot.lastMessageReceived ?? null,
							msgsHr: metrics.msgsHr,
							responseTime: metrics.responseTime,
							semPV: bot.ignorePV ?? false,
							ignorePV: bot.ignorePV ?? false,
							semConvites: bot.ignoreInvites ?? false,
							ignoreInvites: bot.ignoreInvites ?? false,
							banido: bot.banido ?? false,
							comunitario: bot.comunitario ?? false,
							numberoResponsavel: bot.numeroResponsavel ?? false,
							supportMsg: bot.supportMsg ?? false,
							sobre: bot.sobre ?? "",
							vip: bot.vip ?? false,
							privado: bot.privado ?? false,
							throttle: bot.throttler
								? bot.throttler.getMetrics()
								: { loadPercent: 0, delayMs: 0, queueSize: 0, rateLimit: 0, windowCost: 0 }
						};
					})
			});
		} catch (error) {
			api.logger.error("Erro ao processar dados de health:", error);
			const isAdmin = api.isAdmin(req);
			res.json({
				status: "error",
				timestamp: Date.now(),
				isAdmin,
				message: "Erro ao processar dados",
				cemiterio: [],
				bots: []
			});
		}
	});

	// Endpoint para solicitação ativa de convite via mini app "Quero Uma!"
	const limiter = api.strictLimiter || ((req, res, next) => next());
	app.post("/api/invite", limiter, async (req, res) => {
		try {
			const { link, contato, motivo } = req.body || {};
			if (!link || !contato || !motivo) {
				return res.status(400).json({
					status: "error",
					message: "Todos os campos (link, contato e motivo) são obrigatórios."
				});
			}

			const cleanLink = String(link).trim();
			const cleanContact = String(contato).trim();
			const cleanReason = String(motivo).trim();

			const match = cleanLink.match(/(?:https?:\/\/)?chat\.whatsapp\.com\/([0-9A-Za-z_-]{20,26})/i);
			if (!match) {
				return res.status(400).json({
					status: "error",
					message:
						"Link de grupo do WhatsApp inválido. Formato esperado: https://chat.whatsapp.com/..."
				});
			}
			const inviteCode = match[1];

			if (cleanReason.length < 5) {
				return res.status(400).json({
					status: "error",
					message: "O motivo é muito curto. Por favor, descreva melhor o propósito do seu grupo."
				});
			}

			const cleanPhone = cleanContact.replace(/\D/g, "");
			const formattedContact = cleanPhone ? `${cleanContact} (${cleanPhone})` : cleanContact;

			// 1. Verificação prévia de bloqueio de número do usuário
			if (cleanPhone && api.database && typeof api.database.isUserInviteBlocked === "function") {
				const isUserBlocked = await api.database.isUserInviteBlocked(cleanPhone);
				if (isUserBlocked) {
					api.logger.info(`[BotAPI] Convite recusado pelo site: número ${cleanPhone} bloqueado.`);
					return res.status(403).json({
						status: "blocked",
						blocked: true,
						blockType: "user",
						message:
							"🛑 A RavenaBot não está mais recebendo convites de seu número, pois você foi bloqueado."
					});
				}
			}

			// 2. Verificação prévia de código de convite bloqueado
			if (api.database && typeof api.database.isInviteBlocked === "function") {
				const isCodeBlocked = await api.database.isInviteBlocked(inviteCode, null);
				if (isCodeBlocked) {
					api.logger.info(
						`[BotAPI] Convite recusado pelo site: código de convite ${inviteCode} bloqueado.`
					);
					return res.status(403).json({
						status: "blocked",
						blocked: true,
						blockType: "group",
						message: "🛑 A RavenaBot não recebe mais convite deste grupo, pois ele foi bloqueado."
					});
				}
			}

			// 3. Busca de informações do convite em até 3 instâncias online do WhatsApp
			const isWhatsApp = (b) => !b.useTelegram && !b.useDiscord && b.isConnected;
			const waBots = (api.bots || []).filter(isWhatsApp);

			const candidateBots = waBots
				.filter(
					(b) =>
						(b.client && typeof b.client.getInviteInfo === "function") ||
						typeof b.inviteInfo === "function"
				)
				.slice(0, 3);

			let inviteInfoData = null;
			let successfulBot = null;

			for (const botCandidate of candidateBots) {
				try {
					if (botCandidate.client && typeof botCandidate.client.getInviteInfo === "function") {
						inviteInfoData = await botCandidate.client.getInviteInfo(inviteCode);
					} else if (typeof botCandidate.inviteInfo === "function") {
						inviteInfoData = await botCandidate.inviteInfo(inviteCode);
					}
					if (inviteInfoData) {
						successfulBot = botCandidate;
						break;
					}
				} catch (e) {
					api.logger.debug(
						`[BotAPI] Tentativa de getInviteInfo falhou no bot ${botCandidate.id}: ${e.message}`
					);
				}
			}

			if (
				inviteInfoData?.JID &&
				api.database &&
				typeof api.database.isInviteBlocked === "function"
			) {
				const isJidBlocked = await api.database.isInviteBlocked(null, inviteInfoData.JID);
				if (isJidBlocked) {
					api.logger.info(
						`[BotAPI] Convite recusado pelo site: JID de grupo ${inviteInfoData.JID} bloqueado.`
					);
					return res.status(403).json({
						status: "blocked",
						blocked: true,
						blockType: "group",
						message: "🛑 A RavenaBot não recebe mais convite deste grupo, pois ele foi bloqueado."
					});
				}
			}

			// 4. Enriquecimento de metadados para notificação similar à do WhatsApp
			let groupPhotoUrl = null;
			if (inviteInfoData?.JID && successfulBot) {
				try {
					if (typeof successfulBot.getProfilePictureUrl === "function") {
						groupPhotoUrl = await successfulBot.getProfilePictureUrl(inviteInfoData.JID);
					} else if (
						successfulBot.client &&
						typeof successfulBot.client.getProfilePictureUrl === "function"
					) {
						groupPhotoUrl = await successfulBot.client.getProfilePictureUrl(inviteInfoData.JID);
					}
				} catch (photoErr) {
					api.logger.debug(`[BotAPI] Não foi possível obter foto do grupo: ${photoErr.message}`);
				}
			}

			let wasInGroupBefore = false;
			let membershipHistoryText = "";
			if (inviteInfoData?.JID && api.database) {
				try {
					if (typeof api.database.wasInGroupBefore === "function") {
						wasInGroupBefore = await api.database.wasInGroupBefore(inviteInfoData.JID);
					}
				} catch (e) {}

				try {
					if (typeof api.database.getGroupMembershipPeriods === "function") {
						const periods = await api.database.getGroupMembershipPeriods(inviteInfoData.JID);
						if (periods && periods.length > 0) {
							membershipHistoryText = `\n🚪 <b>Histórico de Estadia no Grupo:</b>\n`;
							periods.forEach((p, idx) => {
								const joinDate = p.join_timestamp
									? new Date(p.join_timestamp).toLocaleString("pt-BR")
									: "Desconhecido";
								const leaveDate = p.leave_timestamp
									? new Date(p.leave_timestamp).toLocaleString("pt-BR")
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
								} else if (p.join_timestamp && p.leave_timestamp) {
									durationText = " (tempo desconhecido)";
								}

								const botTag = p.bot_id ? ` [🤖 ${p.bot_id}]` : "";
								membershipHistoryText += `${idx + 1}.${botTag} 🟢 ${joinDate} até 🔴 ${leaveDate}${durationText}\n`;
							});
						}
					}
				} catch (e) {}
			}

			let isDonator = false;
			let donateValue = 0;
			if (cleanPhone && api.database && typeof api.database.getDonations === "function") {
				try {
					const donations = await api.database.getDonations();
					if (donations && donations.length > 0) {
						isDonator = donations.some((donation) => {
							if (donation.numero) {
								const cleanDonorNumber = String(donation.numero).replace(/[^0-9]/g, "");
								if (cleanDonorNumber.length > 10) {
									if (
										cleanDonorNumber.includes(cleanPhone) ||
										cleanPhone.includes(cleanDonorNumber)
									) {
										donateValue = Number(donation.valor) || 0;
										return true;
									}
								}
							}
							return false;
						});
					}
				} catch (e) {}
			}

			let authorInvitesCount = 0;
			let groupInvitesCount = 0;
			let otherInvitersText = "";
			if (api.database) {
				if (cleanPhone && typeof api.database.getInviteHistoryByAuthor === "function") {
					try {
						const authorInvites = await api.database.getInviteHistoryByAuthor(
							`${cleanPhone}@s.whatsapp.net`
						);
						authorInvitesCount = authorInvites?.length || 0;
					} catch (e) {}
				}
				if (typeof api.database.getInviteHistoryByGroup === "function") {
					try {
						const groupInvites = await api.database.getInviteHistoryByGroup(
							inviteInfoData?.JID || null,
							inviteCode
						);
						groupInvitesCount = groupInvites?.length || 0;

						const otherInvitersMap = new Map();
						for (const gi of groupInvites || []) {
							if (gi.author_id) {
								const cleanGiAuthor = String(gi.author_id).replace(/[^0-9]/g, "");
								if (cleanGiAuthor && cleanGiAuthor !== cleanPhone) {
									otherInvitersMap.set(cleanGiAuthor, gi.author_name || "Pessoa");
								}
							}
						}
						if (otherInvitersMap.size > 0) {
							const list = Array.from(otherInvitersMap.entries()).map(
								([num, name]) => `${name} (${num})`
							);
							otherInvitersText = `- 👥 <b>Outros que já indicaram:</b> ${list.join(", ")}\n`;
						}
					} catch (e) {}
				}
			}

			const otherBotsInGroup = [];
			if (inviteInfoData?.Participants && Array.isArray(inviteInfoData.Participants)) {
				const groupUserIds = inviteInfoData.Participants.map((p) =>
					String(p.JID || p.id || "")
						.split("@")[0]
						.replace(/\D/g, "")
				);
				for (const b of api.bots || []) {
					const botNum = String(b.numero || "").replace(/\D/g, "");
					if (botNum && groupUserIds.includes(botNum)) {
						otherBotsInGroup.push(b.nomeExibir || b.nome || b.id);
					}
				}
			}

			// 5. Roteamento: Enviar exclusivamente para o Telegram (ou fallback WhatsApp)
			const TelegramNotificationService = require("../../services/TelegramNotificationService");
			const telegramNotifier = TelegramNotificationService.getInstance({
				bots: api.bots,
				database: api.database
			});

			const telegramInvitesGroup = process.env.GRUPO_INVITES_TELEGRAM;

			if (telegramInvitesGroup) {
				const tgResult = await telegramNotifier.sendInviteNotification({
					inviteCode,
					cleanPhone,
					formattedContact,
					cleanReason,
					chatId: telegramInvitesGroup,
					inviteInfoData,
					isDonator,
					donateValue,
					wasInGroupBefore,
					membershipHistoryText,
					authorInvitesCount,
					groupInvitesCount,
					otherInvitersText,
					otherBotsInGroup,
					photoUrl: groupPhotoUrl
				});

				if (!tgResult || !tgResult.success) {
					api.logger.error(
						`[BotAPI] Falha ao encaminhar convite para o Telegram (${telegramInvitesGroup}): ${tgResult?.error}`
					);
					return res.status(503).json({
						status: "error",
						message:
							"Serviço temporariamente indisponível para entrega da solicitação no canal de moderação. Tente novamente mais tarde."
					});
				}

				api.logger.info(
					`[BotAPI] Convite recebido pelo site encaminhado com sucesso para o Telegram (${telegramInvitesGroup}) com botões interativos (código: ${inviteCode})`
				);

				return res.json({
					status: "ok",
					message:
						"Sua solicitação foi enviada com sucesso! Ela foi encaminhada para a equipe de moderação."
				});
			}

			// Fallback: Envio para WhatsApp priorizando: normais > vips > comunitárias
			const isNormal = (b) => !b.comunitario && !b.vip && !b.privado;
			const isVip = (b) => b.vip || isMainBot(b);
			const isComunitario = (b) => Boolean(b.comunitario);

			const findBotInTier = (filterFn) => {
				const tierBots = waBots.filter(filterFn);
				return tierBots.find((b) => b.grupoInvites) || tierBots[0] || null;
			};

			const onlineBot =
				findBotInTier(isNormal) ||
				findBotInTier(isVip) ||
				findBotInTier(isComunitario) ||
				api.bots.find((b) => b.isConnected && b.grupoInvites) ||
				api.bots.find((b) => b.isConnected);

			const targetGroup =
				onlineBot?.grupoInvites || api.bots.find((b) => b.grupoInvites)?.grupoInvites;

			if (!onlineBot || !targetGroup) {
				api.logger.warn(
					"Tentativa de envio de convite via site, mas nenhum bot conectado ou grupoInvites configurado."
				);
				return res.status(503).json({
					status: "error",
					message:
						"Serviço temporariamente indisponível. Nenhuma instância conectada para entregar o convite. Tente novamente mais tarde."
				});
			}

			const infoMsg =
				`🌐 *[Recebido pelo Site - Quero Uma!]*\n\n` +
				`🔗 *Link:* https://chat.whatsapp.com/${inviteCode}\n` +
				`👤 *Solicitante / Contato:* ${formattedContact}\n` +
				`💬 *Motivo:*\n${cleanReason}\n\n` +
				`🤖 *Entregue por:* ${onlineBot.nomeExibir || onlineBot.id}`;

			await onlineBot.sendMessage(targetGroup, infoMsg);

			// Comandos rápidos para SuperAdmin
			const joinCmd = `!sa-joinGrupo ${inviteCode} ${cleanPhone || "site"} Site`;
			await onlineBot.sendMessage(targetGroup, joinCmd);

			const inspectCmd = `!sa-inviteInfo ${inviteCode}`;
			await onlineBot.sendMessage(targetGroup, inspectCmd);

			if (cleanPhone) {
				const blockCmd = `!sa-blockInvites ${cleanPhone} ${inviteCode}`;
				await onlineBot.sendMessage(targetGroup, blockCmd);
			}

			api.logger.info(
				`[BotAPI] Convite recebido pelo site encaminhado para ${targetGroup} pelo bot ${onlineBot.id} (código: ${inviteCode})`
			);

			return res.json({
				status: "ok",
				message:
					"Sua solicitação foi enviada com sucesso! Ela foi encaminhada para a equipe de moderação."
			});
		} catch (err) {
			api.logger.error("Erro ao processar convite via site:", err);
			return res.status(500).json({
				status: "error",
				message: "Erro interno ao processar sua solicitação."
			});
		}
	});

	// Webhook opcional do Telegram para processar botões interativos diretamente via HTTP
	app.post("/api/telegram/webhook", async (req, res) => {
		try {
			const update = req.body;
			if (update?.callback_query) {
				const TelegramNotificationService = require("../../services/TelegramNotificationService");
				const telegramNotifier = TelegramNotificationService.getInstance({
					bots: api.bots,
					database: api.database
				});
				await telegramNotifier.handleCallbackQuery(update.callback_query);
			}
			return res.status(200).json({ ok: true });
		} catch (err) {
			api.logger.error("[BotAPI] Erro ao processar webhook do Telegram:", err);
			return res.status(200).json({ ok: true });
		}
	});

	// Endpoint para testar o layout da página 502
	app.get("/502", async (req, res) => {
		try {
			const fallbackPath = path.join(__dirname, "../../../fallback-proxy/fallback.html");
			let html = await fs.readFile(fallbackPath, "utf8");

			const reasonHtml = `<div class="reason-box">
				<span class="reason-title"><i class="fas fa-info-circle"></i> Modo de Teste:</span>
				<p class="reason-text">Esta é uma demonstração do layout da página de indisponibilidade (Erro 502) acionada para testes pelo administrador.</p>
			</div>`;

			html = html.replace("{{MOTIVO}}", reasonHtml);
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.status(200).send(html);
		} catch (error) {
			api.logger.error("Erro ao carregar página de teste 502:", error);
			res.status(500).send("Erro interno ao carregar a página de teste 502.");
		}
	});

	// Página de gerenciamento por token
	app.get("/manage/:token", (req, res) => {
		const { token } = req.params;
		const page = req.query.classic === "1" ? "management.html" : "manage/index.html";
		const filePath = path.join(__dirname, "../../../public", page);
		api.logger.info(`[management] => '${token}'`);
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
		res.setHeader("Pragma", "no-cache");
		res.setHeader("Expires", "0");
		res.sendFile(filePath);
	});

	// ── Rotas de Redirecionamento de Redes Sociais e Comunidade ──
	app.get(["/comunidade", "/community"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.community);
	});

	app.get(["/grupao", "/interacao"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.grupao);
	});

	app.get(["/canal", "/canal-avisos", "/avisos"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.channel);
	});

	// Redireciona para o convite do Discord
	app.get("/discord", (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.discordBot);
	});

	app.get(["/discord-server", "/discord-comunidade"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.discordCommunity);
	});

	// Redireciona para o convite do Telegram
	app.get("/telegram", (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.telegramBot);
	});

	app.get(["/telegram-grupo", "/telegram-comunidade"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.telegramCommunity);
	});

	app.get(["/criador", "/suporte"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.creator);
	});

	app.get("/github", (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.github);
	});

	app.get(["/doar", "/doacao", "/donate"], (req, res) => {
		const links = getCommunityLinks();
		res.redirect(links.donation);
	});

	// API pública com os links de redes/comunidade
	app.get("/api/community-links", (req, res) => {
		res.json(getCommunityLinks());
	});

	// Serve página de comandos públicos
	app.get(["/cmd", "/comandos"], (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/cmd.html"));
	});

	// Serve API Docs
	const serveDocs = (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/api-docs.html"));
	};
	app.get("/api/docs", serveDocs);
	app.get("/docs", serveDocs);

	// Serve página de chat de ajuda
	app.get("/ajuda", (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/ajuda.html"));
	});

	// Serve página de STT
	const serveSTT = (req, res) => {
		const providers = api.serviceProviderService.getProviders("whisper");
		if (providers.length === 0) {
			return res
				.status(503)
				.send("Serviço de transcrição não disponível (nenhum provider configurado).");
		}
		res.sendFile(path.join(__dirname, "../../../public/stt.html"));
	};
	app.get("/stt", serveSTT);
	app.get("/transcrever", serveSTT);

	// Serve página de Imagine
	const serveImagine = (req, res) => {
		const providers = api.serviceProviderService.getProviders("bonsai");
		if (providers.length === 0) {
			return res
				.status(503)
				.send("Serviço de geração de imagens não disponível (nenhum provider configurado).");
		}
		res.sendFile(path.join(__dirname, "../../../public/imagine.html"));
	};
	app.get("/imagine", serveImagine);

	// Serve página de TTS
	const serveTTS = (req, res) => {
		const providers = api.serviceProviderService.getProviders("kokorotts");
		if (providers.length === 0) {
			return res.status(503).send("Serviço de TTS não disponível (nenhum provider configurado).");
		}
		res.sendFile(path.join(__dirname, "../../../public/tts.html"));
	};
	app.get("/tts", serveTTS);
	app.get("/falar", serveTTS);

	// Serve página de Pesca
	const servePesca = (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/pesca.html"));
	};
	app.get("/pesca", servePesca);
	app.get("/fishing", servePesca);

	// Atalho para o aplicativo Waifuletes na OS
	app.get(["/waifuletes", "/waifus"], (req, res) => {
		res.redirect("/?app=waifuletes");
	});

	// Página do RavenaBank (HTML e Web App com cache buster ativo)
	const serveBanco = async (req, res) => {
		res.set({
			"Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
			Pragma: "no-cache",
			Expires: "0",
			"Surrogate-Control": "no-store"
		});
		try {
			const htmlPath = path.join(__dirname, "../../../public/banco.html");
			let html = await fs.readFile(htmlPath, "utf-8");
			const [vJs, vCmd, vAjuda] = await Promise.all([
				assetVersion("banco.js"),
				assetVersion("cmd.css"),
				assetVersion("ajuda.css")
			]);
			html = html.replace(/banco\.js\?v=[^"']+/g, `banco.js?v=${vJs}`);
			html = html.replace(/cmd\.css\?v=[^"']+/g, `cmd.css?v=${vCmd}`);
			html = html.replace(/ajuda\.css\?v=[^"']+/g, `ajuda.css?v=${vAjuda}`);
			return res.type("html").send(html);
		} catch (_) {
			return res.sendFile(path.join(__dirname, "../../../public/banco.html"));
		}
	};
	app.get(["/ravenabank", "/banco"], serveBanco);

	// Painel Administrativo do RavenaBank (HTML)
	const serveBancoAdmin = async (req, res) => {
		if (api.isAdmin(req)) {
			api.setAdminSessionCookie(res);
		}
		res.set({
			"Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
			Pragma: "no-cache",
			Expires: "0",
			"Surrogate-Control": "no-store"
		});
		try {
			const htmlPath = path.join(__dirname, "../../../public/banco-admin.html");
			let html = await fs.readFile(htmlPath, "utf-8");
			const [vJs, vCmd, vAjuda] = await Promise.all([
				assetVersion("banco-admin.js"),
				assetVersion("cmd.css"),
				assetVersion("ajuda.css")
			]);
			html = html.replace(/banco-admin\.js\?v=[^"']+/g, `banco-admin.js?v=${vJs}`);
			html = html.replace(/cmd\.css\?v=[^"']+/g, `cmd.css?v=${vCmd}`);
			html = html.replace(/ajuda\.css\?v=[^"']+/g, `ajuda.css?v=${vAjuda}`);
			return res.type("html").send(html);
		} catch (_) {
			return res.sendFile(path.join(__dirname, "../../../public/banco-admin.html"));
		}
	};
	app.get(["/ravenabank/admin", "/banco/admin"], api.authenticateBasic, serveBancoAdmin);

	// Eventos Programados (Público e Admin)
	app.get(["/eventos", "/events"], async (req, res) => {
		try {
			const htmlPath = path.join(__dirname, "../../../public/eventos.html");
			const [rawHtml, vJs] = await Promise.all([
				fs.readFile(htmlPath, "utf-8"),
				assetVersion("eventos.js")
			]);
			const html = rawHtml.replace(/eventos\.js\?v=[^"']+/g, `eventos.js?v=${vJs}`);
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			return res.send(html);
		} catch (err) {
			return res.sendFile(path.join(__dirname, "../../../public/eventos.html"));
		}
	});

	app.get(["/eventos/admin", "/events/admin"], api.authenticateBasic, async (req, res) => {
		if (api.isAdmin(req)) api.setAdminSessionCookie(res);
		try {
			const htmlPath = path.join(__dirname, "../../../public/eventos-admin.html");
			const [rawHtml, vJs] = await Promise.all([
				fs.readFile(htmlPath, "utf-8"),
				assetVersion("eventos-admin.js")
			]);
			const html = rawHtml.replace(/eventos-admin\.js\?v=[^"']+/g, `eventos-admin.js?v=${vJs}`);
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			return res.send(html);
		} catch (err) {
			return res.sendFile(path.join(__dirname, "../../../public/eventos-admin.html"));
		}
	});

	// Página de Dossier dos Grupos (HTML)
	app.get("/groups-dossier", api.authenticateBasic, (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/groups-dossier.html"));
	});

	// Painel Completo de Dossiês e Inteligência (Grupos & Usuários - RME)
	app.get(["/dossies", "/dossier", "/dossie"], api.authenticateBasic, (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/dossies.html"));
	});

	// Página de Provedores de Serviço (HTML)
	app.get("/service-providers", api.authenticateBasic, (req, res) => {
		res.sendFile(path.join(__dirname, "../../../public/service-providers.html"));
	});

	// Ciclo de vida da Ravena
	app.get("/ciclo-ravena", async (req, res) => {
		res.redirect("https://gemini.google.com/share/a03e1fe297de");
	});

	// Leitura de dados temporários de grupos (!enviar)
	app.get("/getData/:groupId/:variable", (req, res) => {
		const { groupId, variable } = req.params;

		res.setHeader("Content-Type", "application/json");
		api.logger.info(`[getData] => '${variable}'@'${groupId}'`);

		if (groupId.length > 10 && groupId.endsWith("@g.us")) {
			const filePath = path.join(api.database.databasePath, `data-share`, `${groupId}.json`);

			fs.access(filePath)
				.then(async () => {
					fs.readFile(filePath, "utf8").then((data) => {
						const groupDataShare = JSON.parse(data);

						if (groupDataShare[variable]) {
							const dados = groupDataShare[variable][0];

							if (dados) {
								setTimeout(
									(gds, vari, fP) => {
										gds[vari].shift();
										if (gds[vari].length === 0) {
											delete gds[vari];
										}
										fs.writeFile(fP, JSON.stringify(gds ?? {}, null, "\t"), "utf8");
									},
									30000,
									groupDataShare,
									variable,
									filePath
								);

								return res
									.status(200)
									.send(
										JSON.stringify({ restantes: groupDataShare[variable]?.length ?? 0, dados })
									);
							} else {
								return res.status(200).send(JSON.stringify({ restantes: 0, dados: null }));
							}
						} else {
							return res
								.status(404)
								.send(JSON.stringify({ erro: `'${variable}' indisponivel para '${groupId}'` }));
						}
					});
				})
				.catch(() =>
					res.status(404).send(JSON.stringify({ erro: `Nenhum dado disponível para '${groupId}'` }))
				);
		} else {
			return res.status(400).send(JSON.stringify({ erro: `'${groupId}' não é válido` }));
		}
	});

	// Entrega autenticada de mídia direta para o painel de gerenciamento
	app.get("/media-direct/:fileName", async (req, res) => {
		const { fileName } = req.params;
		const token = req.query.token;

		if (!isPlainFileName(fileName)) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "invalid_file_name" });
			return res.status(400).send("Invalid file name");
		}

		if (!token) {
			return res.status(400).send("Token not provided");
		}

		try {
			const webManagementData = await api.readWebManagementToken(token);

			if (!webManagementData) {
				return res.status(401).send("Unauthorized");
			}

			if (new Date() > new Date(webManagementData.expiresAt)) {
				return res.status(401).send("Token expired");
			}

			const groupData = await api.database.getGroup(webManagementData.groupId);
			if (!groupData) {
				return res.status(404).send("Group not found");
			}

			const groupStr = JSON.stringify(groupData);
			let found = groupStr.includes(fileName);

			if (!found) {
				const commands = await api.database.getCustomCommands(webManagementData.groupId);
				const commandsStr = JSON.stringify(commands);
				found = commandsStr.includes(fileName);
			}

			if (!found) {
				api.logger.warn(
					`[security] Unauthenticated access attempt to file ${fileName} by group ${groupData.id}`
				);
				return res.status(403).send("Forbidden");
			}

			let mediaBuffer = null;
			let contentType = "application/octet-stream";

			try {
				const storageItem = await storageService.get(fileName, {
					groupId: webManagementData.groupId
				});
				mediaBuffer = storageItem.buffer;
				contentType = storageItem.mimetype || contentType;
			} catch (storageErr) {
				const mediaDir = path.resolve(api.database.databasePath, "media");
				const filePath = path.resolve(mediaDir, fileName);
				if (path.dirname(filePath) !== mediaDir) {
					return res.status(400).send("Invalid file name");
				}
				try {
					await fs.access(filePath);
					return res.sendFile(filePath);
				} catch {
					return res.status(404).send("File not found");
				}
			}

			res.setHeader("Content-Type", contentType);
			res.setHeader("Cache-Control", "public, max-age=86400, immutable");
			return res.send(mediaBuffer);
		} catch (error) {
			api.logger.error("Error serving direct media:", error);
			return res.status(500).send("Server error");
		}
	});
}

module.exports = {
	registerIndexRoutes,
	createLegacyAdminRedirect,
	LEGACY_ADMIN_REDIRECTS,
	LEGACY_ADMIN_ALIASES
};
