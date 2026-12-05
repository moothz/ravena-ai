const path = require("path");
const fs = require("fs").promises;
const { spawn } = require("child_process");
const axios = require("axios");
const telemetry = require("../../telemetry");
const {
	readBotsConfig,
	updateBotsConfig,
	findLiveBot,
	findBotConfig,
	syncLiveBot
} = require("../services/botsConfig");
const { managerView, parseManagerPatch } = require("../services/managerConfig");
const { requireSameOriginJson } = require("../middleware/security");
const { hasManagerCredentials, createInstancePageToken } = require("../middleware/auth");

const REFUSALS = {
	no_instance: {
		instanceExists: false,
		message: "Atualmente nenhuma instância criada, use o botão criar para iniciar"
	},
	instance_exists: {
		instanceExists: true,
		message: "A instância já existe na WhatsGoAPI. Nada foi criado nem apagado."
	},
	instance_unknown: {
		instanceExists: null,
		message:
			"Não foi possível confirmar se a instância existe na WhatsGoAPI. Nada foi criado nem apagado."
	}
};

/** Campos de runtime que o GET /api/bots acrescenta e o POST descarta. */
const RUNTIME_KEYS = [
	"_runtime",
	"connected",
	"msgsHr",
	"responseTime",
	"groupsCount",
	"lastMessageReceived",
	"isLive"
];

function refuse(res, reason) {
	telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason });
	return res.status(409).json({ status: "error", ...REFUSALS[reason] });
}

async function goInstanceExists(bot) {
	try {
		const { data } = await bot.apiClient.get("/instance/all", {}, true);
		if (!Array.isArray(data)) return null;
		if (data.some((instance) => instance.name === bot.instanceName)) return true;
	} catch {
		return null;
	}
	try {
		await bot.apiClient.get("/instance/status");
		return true;
	} catch (err) {
		return err.status === 401 ? false : null;
	}
}

function postponePendingCleanup(bot) {
	if (bot._disconnectTimer) bot._renewInstanceCleanup();
}

/** Pasta das fotos de perfil servidas pelo Desktop OS (./public é volume vivo: sobrevive a rebuilds). */
const PROFILE_DIR = path.join(__dirname, "../../../public/os/img/profiles");

/**
 * Atualiza a foto de perfil de uma instância no site: pede a URL da foto ao whatsgoapi
 * (via bot.getProfilePictureUrl), baixa os bytes e grava public/os/img/profiles/<botId>.jpg.
 * Escrita atômica (.tmp + rename) para não servir foto pela metade.
 */
async function refreshInstancePhoto(bot) {
	const getPhotoUrl =
		typeof bot.getProfilePictureUrl === "function"
			? bot.getProfilePictureUrl.bind(bot)
			: bot.client && typeof bot.client.getProfilePictureUrl === "function"
				? bot.client.getProfilePictureUrl.bind(bot.client)
				: null;
	if (!getPhotoUrl) {
		const err = new Error("O bot não expõe busca de foto de perfil.");
		err.httpStatus = 400;
		throw err;
	}

	const jid = bot.info?.wid?._serialized || bot.phoneNumber;
	const url = await getPhotoUrl(jid);
	if (!url) {
		const err = new Error(
			"A instância não tem foto de perfil no WhatsApp (ou a privacidade bloqueia)."
		);
		err.httpStatus = 409;
		err.rejectReason = "no_photo";
		throw err;
	}

	const photo = await axios.get(url, {
		responseType: "arraybuffer",
		timeout: 20000,
		maxRedirects: 3
	});
	const bytes = Buffer.from(photo.data);
	if (!bytes.length) {
		const err = new Error("Download da foto terminou vazio.");
		err.httpStatus = 502;
		throw err;
	}

	const safeId = String(bot.id).replace(/[^A-Za-z0-9_-]/g, "");
	if (!safeId) {
		const err = new Error("ID da instância não permite um nome de arquivo seguro.");
		err.httpStatus = 400;
		throw err;
	}

	await fs.mkdir(PROFILE_DIR, { recursive: true });
	const finalPath = path.join(PROFILE_DIR, `${safeId}.jpg`);
	const tmpPath = `${finalPath}.tmp`;
	await fs.writeFile(tmpPath, bytes);
	await fs.rename(tmpPath, finalPath);
	return bytes.length;
}

/** Renova o token da página /qrcode (cai junto com a credencial de gerente da instância). */
function pageTokenFor(api, bot) {
	return hasManagerCredentials(bot) ? { pageToken: createInstancePageToken(api, bot) } : {};
}

/** /qrcode/:botId de instância sem usuário e senha de gerente próprios. */
function noManagerPage(botId) {
	return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${botId} — Conexão WhatsApp</title>
  <style>
    body { font-family: -apple-system, 'Segoe UI', sans-serif; background: #0f1117; color: #e8eaf6; margin: 0; padding: 2rem 1rem; display: flex; justify-content: center; }
    .card { max-width: 520px; width: 100%; background: #1a1d27; border: 1px solid #2d3149; border-radius: 1.25rem; padding: 2rem; line-height: 1.5; }
    h1 { font-size: 1.2rem; margin: 0 0 1rem; }
    p { margin: 0 0 0.75rem; color: #c3c8e0; }
    @media (prefers-color-scheme: light) {
      body { background: #f2f4fa; color: #1b2333; }
      .card { background: #ffffff; border-color: #d3dae7; }
      p { color: #3d4657; }
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>${botId}</h1>
    <p>Esta página só abre para instâncias com usuário e senha de gerente próprios, e esta instância não tem.</p>
    <p>Defina o usuário e a senha do painel na ficha da instância em /admin (Instâncias), ou faça o pareamento por lá.</p>
  </div>
</body>
</html>`;
}

/**
 * Registra rotas de gerenciamento de instâncias, bots e QR codes da BotAPI
 * Arquivo: src/BotAPI/routes/instancesRoutes.js
 *
 * Rotas registradas:
 * - POST /restart/:botId             - Reinicia um bot específico
 * - POST /logout/:botId              - Desconecta a sessão de um bot
 * - POST /recreate/:botId            - Recria a instância na WhatsGoAPI (?onlyIfMissing=1 só cria, nunca apaga)
 * - POST /reconnect/:botId           - Tenta reconectar sessão existente da instância
 * - POST /passkey/respond/:botId     - Envia resposta de passkey
 * - POST /passkey/confirm/:botId     - Confirma pareamento de passkey
 * - GET  /api/bot-stats              - Estatísticas agregadas e detalhadas dos bots
 * - GET  /qrimg/:botId               - Imagem PNG estática do QR Code do bot
 * - GET  /qrcode-status/:botId       - Status da conexão e existência de instância
 * - POST /qrcode-initconnect/:botId  - Dispara fluxo de conexão e emparelhamento
 * - GET  /qrcode-stream/:botId       - SSE em tempo real de QR code e pairing code
 * - GET  /qrcode/:botId              - Interface visual HTML de pareamento e conexão
 * - GET  /qrcode-config/:botId       - Configuração da instância para o gerente (allowlist)
 * - POST /qrcode-config/:botId       - Salva a configuração allowlisted e sincroniza ao vivo
 * - GET  /api/bots                   - Lista instâncias do bots.json enriquecidas com runtime
 * - POST /api/bots                   - Atualiza e persiste bots.json com sincronização ao vivo
 * - POST /api/bots/:botId/avatar     - Baixa a foto de perfil da instância e salva em public/os/img/profiles
 * - GET  /api/logs                   - Stream SSE de logs do processo do bot (PM2)
 * - GET  /api/stream                 - Stream SSE de eventos gerais e status de serviços
 *
 * @param {Object} api - Instância da BotAPI
 */
function registerInstancesRoutes(api) {
	const app = api.app;
	// Ações que mudam a instância: só POST, da própria origem e com corpo JSON.
	const stateChange = [api.authenticateBasic, requireSameOriginJson, api.strictLimiter];

	// Endpoint SSE para streaming de eventos gerais e status de serviços
	app.get("/api/stream", async (req, res) => {
		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.flushHeaders();

		if (api.lastServicesStatus) {
			res.write(`event: service-status\n`);
			res.write(`data: ${JSON.stringify(api.lastServicesStatus)}\n\n`);
		}

		try {
			if (api.database?.getActiveStatusAnnouncements) {
				const activeAnnouncements = await api.database.getActiveStatusAnnouncements();
				if (activeAnnouncements && activeAnnouncements.length > 0) {
					res.write(`event: status-announcements\n`);
					res.write(`data: ${JSON.stringify(activeAnnouncements)}\n\n`);
				}
			}
		} catch (_) {}

		api.sseClients.push(res);

		req.on("close", () => {
			api.sseClients = api.sseClients.filter((client) => client !== res);
		});
	});

	// Novo endpoint para reiniciar um bot específico (requer autenticação)
	app.post("/restart/:botId", ...stateChange, async (req, res) => {
		try {
			const { botId } = req.params;
			const { reason } = req.body ?? {};

			if (!botId) {
				return res.status(400).json({
					status: "error",
					message: "ID do bot não especificado"
				});
			}

			const bot = api.bots.find((b) => b.id === botId);
			if (!bot) {
				return res.status(404).json({
					status: "error",
					message: `Bot com ID '${botId}' não encontrado`
				});
			}

			if (typeof bot.restartBot !== "function") {
				return res.status(400).json({
					status: "error",
					message: `Bot '${botId}' não suporta reinicialização`
				});
			}

			const restartReason =
				reason ?? `Reinicialização via API em ${new Date().toLocaleString("pt-BR")}`;

			try {
				api.logger.info(`Reiniciando bot ${botId} via endpoint API`);
				const resp = await bot.restartBot(restartReason);
				res.json({
					status: "ok",
					message: resp,
					timestamp: Date.now()
				});
				api.logger.info(`Bot ${botId} reiniciado com sucesso via API`);
			} catch (error) {
				api.logger.error(`Erro ao reiniciar bot ${botId} via API:`, error);
				res.json({
					status: "error",
					message: error,
					timestamp: Date.now()
				});
			}
		} catch (error) {
			api.logger.error("Erro no endpoint de reinicialização:", error);
			res.status(500).json({
				status: "error",
				message: "Erro interno do servidor"
			});
		}
	});

	// Logout de uma instância
	app.post("/logout/:botId", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			api.logger.info(`[API] Executing logout for bot '${botId}'`);
			const result = await bot.logout();
			res.json({ status: "ok", message: "Logout successful", details: result });
		} catch (e) {
			api.logger.error(`[API] Error during logout for bot '${botId}':`, e);
			res.status(500).json({ status: "error", message: e.message, details: e.stack });
		}
	});

	// Recriar instância
	app.post("/recreate/:botId", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			if ("onlyIfMissing" in req.query) {
				postponePendingCleanup(bot);
				const instanceExists = await goInstanceExists(bot);
				if (instanceExists) return refuse(res, "instance_exists");
				if (instanceExists === null) return refuse(res, "instance_unknown");
				api.logger.info(`[API] Creating missing instance for bot '${botId}'`);
				await bot.createInstance();
				await bot
					.instanceAdvSettings()
					.catch((e) => api.logger.error(`[API] Error setting up new instance '${botId}':`, e));
				return res.json({ status: "ok", message: "Instância criada." });
			}
			api.logger.info(`[API] Executing recreate for bot '${botId}'`);
			const result = await bot.recreateInstance();
			res.json({ status: "ok", message: "Recreation process finished.", details: result });
		} catch (e) {
			api.logger.error(`[API] Error during recreate for bot '${botId}':`, e);
			res
				.status(500)
				.json({ status: "error", message: e.data?.error || e.message, details: e.stack });
		}
	});

	// Tentar reconectar instância (restaura configurações/JID e conecta)
	app.post("/reconnect/:botId", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			postponePendingCleanup(bot);
			if ((await goInstanceExists(bot)) === false) return refuse(res, "no_instance");
			api.logger.info(`[API] Executing tryReconnect for bot '${botId}'`);
			if (typeof bot.tryReconnect === "function") {
				const result = await bot.tryReconnect();
				res.json({ status: "ok", message: "Tentativa de reconexão concluída.", details: result });
			} else if (typeof bot._checkInstanceStatusAndConnect === "function") {
				const result = await bot._checkInstanceStatusAndConnect(true, false);
				res.json({ status: "ok", message: "Status verificado.", details: result });
			} else {
				res.json({ status: "error", message: "Bot não suporta reconexão automática." });
			}
		} catch (e) {
			api.logger.error(`[API] Error during tryReconnect for bot '${botId}':`, e);
			res.status(500).json({ status: "error", message: e.message, details: e.stack });
		}
	});

	// Atualiza a foto de perfil da instância no site (public/os/img/profiles/<botId>.jpg)
	app.post("/api/bots/:botId/avatar", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		if (bot.useTelegram || bot.useDiscord) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "non_whatsapp" });
			return res.status(409).json({
				status: "error",
				message: "Só instâncias de WhatsApp têm foto de perfil no WhatsApp."
			});
		}
		if (!bot.isConnected) {
			telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_connected" });
			return res.status(409).json({
				status: "error",
				message: "A instância precisa estar conectada para buscar a foto."
			});
		}
		try {
			const bytes = await telemetry.withSpan("instancias avatar.refresh", {}, () =>
				refreshInstancePhoto(bot)
			);
			res.json({
				status: "ok",
				message: `Foto de ${bot.id} atualizada (${Math.max(1, Math.round(bytes / 1024))} KB).`,
				bytes,
				timestamp: Date.now()
			});
		} catch (error) {
			api.logger.error(`Erro ao atualizar foto do bot '${botId}':`, error);
			const reason = error.rejectReason || "refresh_failed";
			if (error.rejectReason) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason });
			}
			return res.status(error.httpStatus || 502).json({
				status: "error",
				message: error.message || "Falha ao buscar ou salvar a foto."
			});
		}
	});

	// Responder passkey
	app.post("/passkey/respond/:botId", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			const response = await bot.apiClient.post("/instance/passkey/respond", req.body);
			res.json(response.data || response);
		} catch (e) {
			api.logger.error(`[API] Error during passkey respond for bot '${botId}':`, e);
			res.status(500).json({ status: "error", message: e.message, details: e.stack });
		}
	});

	// Confirmar passkey
	app.post("/passkey/confirm/:botId", ...stateChange, async (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			const response = await bot.apiClient.post("/instance/passkey/confirm", {});
			res.json(response.data || response);
		} catch (e) {
			api.logger.error(`[API] Error during passkey confirm for bot '${botId}':`, e);
			res.status(500).json({ status: "error", message: e.message, details: e.stack });
		}
	});

	// Endpoint para estatísticas detalhadas dos bots (tabela)
	app.get("/api/bot-stats", api.generalLimiter, async (req, res) => {
		try {
			const now = Date.now();
			if (api.botStatsCache.data.length > 0) {
				res.json(api.botStatsCache.data);

				if (
					now - api.botStatsCache.lastUpdate > api.botStatsCache.cacheTime &&
					!api.isUpdatingBotStats
				) {
					api.updateBotStatsCache().catch((error) => {
						api.logger.error("Erro ao atualizar bot stats em background:", error);
					});
				}
				return;
			}

			await api.updateBotStatsCache();
			res.json(api.botStatsCache.data);
		} catch (error) {
			api.logger.error("Erro ao buscar estatísticas dos bots:", error);
			res.status(500).json({ error: "Erro ao buscar estatísticas" });
		}
	});

	// Endpoint para totais de mensagens agregadas por bot em uma janela de dias (padrão: 3 dias)
	app.get("/api/bot-load-totals", api.generalLimiter, async (req, res) => {
		try {
			const days = Math.max(1, Math.min(365, parseInt(req.query.days, 10) || 3));
			const onlyGroup = req.query.onlyGroup === "true" || req.query.onlyGroup === "1";
			const since = Date.now() - days * 24 * 60 * 60 * 1000;
			const totalsMap = await api.database.getBotsMessageTotals(since, { onlyGroup });
			const result = {};
			for (const [botId, count] of totalsMap.entries()) {
				result[botId] = count;
			}
			res.json({
				days,
				since,
				onlyGroup,
				totals: result
			});
		} catch (error) {
			api.logger.error("Erro ao buscar totais de mensagens dos bots:", error);
			res.status(500).json({ error: "Erro ao buscar totais de mensagens" });
		}
	});

	// Imagem do QR Code
	app.get("/qrimg/:botId", api.authenticateBasic, async (req, res) => {
		const { botId } = req.params;
		const filePath = path.join(api.database.databasePath, "qrcodes", `qrcode_${botId}.png`);

		await fs
			.access(filePath)
			.catch(() => res.status(404).send(`QRCode para '${botId}' não disponível.`));

		res.setHeader("Content-Type", "image/png");
		res.sendFile(filePath);
	});

	// Status do QR Code e conexão
	app.get("/qrcode-status/:botId", api.authenticateBasic, async (req, res) => {
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
		res.setHeader("Pragma", "no-cache");
		res.setHeader("Expires", "0");
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res
				.status(404)
				.json({ status: "error", message: `Bot com ID '${botId}' não encontrado` });
		}
		try {
			const instanceStatus = await bot._checkInstanceStatusAndConnect(true, false);
			const instanceExists = await goInstanceExists(bot);
			res.json({
				...instanceStatus,
				instanceExists,
				connected: Boolean(bot.isConnected),
				...pageTokenFor(api, bot)
			});
		} catch (e) {
			api.logger.error("Error checking qrcode status:", e);
			res.status(500).json({ status: "error", message: e.message });
		}
	});

	// Inicia fluxo de conexão
	app.post(
		"/qrcode-initconnect/:botId",
		api.authenticateBasic,
		requireSameOriginJson,
		async (req, res) => {
			res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
			const { botId } = req.params;
			const bot = api.bots.find((b) => b.id === botId);
			if (!bot) {
				return res.status(404).json({ status: "error", message: `Bot '${botId}' não encontrado` });
			}
			try {
				postponePendingCleanup(bot);
				const instanceExists = await goInstanceExists(bot);
				if (instanceExists === false) return refuse(res, "no_instance");
				const instanceStatus = await bot._checkInstanceStatusAndConnect(true, true);
				res.json({ ...instanceStatus, instanceExists, connected: Boolean(bot.isConnected) });
			} catch (e) {
				api.logger.error("Error initiating connect for bot:", e);
				res.status(500).json({ status: "error", message: e.message });
			}
		}
	);

	// SSE stream de QR code / pairing code
	app.get("/qrcode-stream/:botId", api.authenticateBasic, (req, res) => {
		const { botId } = req.params;
		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res.status(404).json({ status: "error", message: `Bot '${botId}' não encontrado` });
		}

		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
		res.flushHeaders();

		if (bot.connectDataCache?.data) {
			const d = bot.connectDataCache.data;
			res.write(
				`data: ${JSON.stringify({ type: "qr_update", qrCode: d.qrCode || "", code: d.code || "", pairingCode: d.pairingCode || "" })}\n\n`
			);
		}

		const heartbeat = setInterval(() => {
			try {
				res.write(`: heartbeat\n\n`);
			} catch {
				/* ignore */
			}
		}, 20000);

		const onClose = () => {
			clearInterval(heartbeat);
			bot.removeQRSseClient(res);
			api.logger.info(`[QR SSE] Cliente desconectou de ${botId}`);
		};
		if (res.destroyed) return onClose();

		bot.addQRSseClient(res);
		res.on("close", onClose);
	});

	// Página interativa de QR Code e Pairing Code
	app.get("/qrcode/:botId", api.authenticateBasic, async (req, res) => {
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
		res.setHeader("Pragma", "no-cache");
		res.setHeader("Expires", "0");
		const { botId } = req.params;

		const bot = api.bots.find((b) => b.id === botId);
		if (!bot) {
			return res.status(404).json({
				status: "error",
				message: `Bot com ID '${botId}' não encontrado`
			});
		}

		const formattedDate = new Date().toLocaleString("pt-BR", {
			timeZone: "America/Sao_Paulo",
			hour12: false,
			year: "numeric",
			month: "long",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit"
		});

		if (!hasManagerCredentials(bot)) {
			telemetry.setAttrs({
				"app.outcome": "rejected",
				"app.reject.reason": "no_manager_credentials"
			});
			return res.status(403).type("html").send(noManagerPage(botId));
		}
		const pageToken = createInstancePageToken(api, bot);
		const isConnected = bot.isConnected;

		const instanceExists = await goInstanceExists(bot);
		const noInstance = instanceExists === false;

		const htmlResponse = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${botId} — Conexão WhatsApp</title>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #0f1117; --surface: #1a1d27; --surface2: #22263a; --border: #2d3149;
      --text: #e8eaf6; --text-muted: #8892b0; --green: #25d366; --green-dark: #1a9e4b;
      --yellow: #f6c90e; --red: #ff4d4d; --blue: #4f8ef7; --orange: #f59e42;
    }
    body { font-family: 'Inter', -apple-system, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: 2rem 1rem; }
    .card { position: relative; background: var(--surface); border: 1px solid var(--border); border-radius: 1.25rem; padding: 2rem; max-width: 520px; width: 100%; box-shadow: 0 8px 32px rgba(0,0,0,0.4); }
    .btn-refresh {
      position: absolute;
      top: 1.5rem;
      right: 1.5rem;
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 0.5rem;
      font-size: 1.15rem;
      width: 36px;
      height: 36px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      color: var(--text);
      transition: all 0.2s ease;
      line-height: 1;
    }
    .btn-refresh:hover {
      background: var(--border);
      transform: scale(1.05);
    }
    .btn-refresh.spinning {
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { 100% { transform: rotate(360deg); } }
    .bot-header { display: flex; align-items: center; gap: 1rem; margin-bottom: 1.5rem; padding-right: 2.75rem; }
    .bot-icon { width: 48px; height: 48px; background: var(--green); border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 1.5rem; flex-shrink: 0; }
    .bot-title h1 { font-size: 1.2rem; font-weight: 700; }
    .bot-title p { font-size: 0.82rem; color: var(--text-muted); margin-top: 0.2rem; }
    .status-badge { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.3rem 0.75rem; border-radius: 9999px; font-size: 0.8rem; font-weight: 600; margin-bottom: 1.25rem; }
    .status-badge.connected { background: rgba(37,211,102,0.15); color: var(--green); border: 1px solid rgba(37,211,102,0.3); }
    .status-badge.disconnected { background: rgba(255,77,77,0.15); color: var(--red); border: 1px solid rgba(255,77,77,0.3); }
    .status-badge.no-instance { background: rgba(245,158,66,0.15); color: var(--orange); border: 1px solid rgba(245,158,66,0.3); }
    .status-badge.connecting { background: rgba(79,142,247,0.15); color: var(--blue); border: 1px solid rgba(79,142,247,0.3); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; display: inline-block; }
    .dot.pulse { animation: pulse 1.5s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }
    .info-row { background: var(--surface2); border: 1px solid var(--border); border-radius: 0.75rem; padding: 0.85rem 1rem; margin-bottom: 1rem; font-size: 0.9rem; color: var(--text-muted); display: flex; align-items: flex-start; gap: 0.6rem; }
    .info-row strong { color: var(--text); }
    .qr-section { text-align: center; margin: 1.5rem 0; }
    .qr-section h2 { font-size: 1rem; font-weight: 600; color: var(--text-muted); margin-bottom: 1rem; text-transform: uppercase; letter-spacing: 0.05em; }
    #qr-img { max-width: 250px; height: auto; border-radius: 0.75rem; border: 3px solid var(--border); background: white; padding: 8px; transition: opacity 0.3s; }
    #qr-img.refreshing { opacity: 0.4; }
    .pairing-section h2 { font-size: 1rem; font-weight: 600; color: var(--text-muted); text-align: center; margin-bottom: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; }
    #pairing-code { font-family: 'Courier New', monospace; font-size: 2.2rem; font-weight: 700; letter-spacing: 0.1em; color: var(--green); text-align: center; padding: 1rem; background: rgba(37,211,102,0.08); border: 1px solid rgba(37,211,102,0.2); border-radius: 0.75rem; min-height: 4rem; display: flex; align-items: center; justify-content: center; }
    #pairing-code.waiting { font-family: inherit; font-size: 0.9rem; font-weight: 500; letter-spacing: 0; color: var(--text-muted); }
    .help-box {
      background: rgba(79, 142, 247, 0.08);
      border: 1px solid rgba(79, 142, 247, 0.2);
      border-radius: 0.75rem;
      padding: 0.85rem 1rem;
      margin: 1.25rem 0 0.5rem 0;
      font-size: 0.85rem;
      color: var(--text-muted);
      line-height: 1.45;
      text-align: left;
    }
    .help-box strong {
      color: var(--text);
    }
    #status-msg { text-align: center; font-size: 0.9rem; color: var(--text-muted); margin: 1rem 0; min-height: 1.5rem; }
    .btn-row { display: flex; gap: 0.75rem; flex-wrap: wrap; justify-content: center; margin-top: 1.5rem; }
    button { padding: 0.6rem 1.2rem; border: none; border-radius: 0.5rem; font-size: 0.88rem; font-weight: 600; cursor: pointer; transition: all 0.2s; }
    .btn-primary { background: var(--green); color: #000; }
    .btn-primary:hover { background: var(--green-dark); color: #fff; }
    .btn-secondary { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
    .btn-secondary:hover { background: var(--border); }
    .btn-warning { background: rgba(245,158,66,0.15); color: var(--orange); border: 1px solid rgba(245,158,66,0.3); }
    .btn-warning:hover { background: var(--orange); color: #000; }
    .btn-danger { background: rgba(255,77,77,0.15); color: var(--red); border: 1px solid rgba(255,77,77,0.3); }
    .btn-danger:hover { background: var(--red); color: #fff; }
    .config-card { margin-top: 1.5rem; }
    .config-title { font-size: 1rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem; }
    .config-note { font-size: 0.82rem; color: var(--text-muted); margin-bottom: 1rem; line-height: 1.4; }
    .config-status { font-size: 0.85rem; min-height: 1.2rem; margin-bottom: 0.5rem; }
    .config-status.ok { color: var(--green); }
    .config-status.error { color: var(--red); }
    .config-section { margin: 1.25rem 0; }
    .config-section h3 { font-size: 0.86rem; font-weight: 700; color: var(--text); margin-bottom: 0.6rem; }
    .config-field { margin-bottom: 0.9rem; }
    .config-field > label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 0.3rem; }
    .config-field input[type="text"], .config-field input[type="tel"], .config-field input[type="number"], .config-field input[type="password"], .config-field textarea {
      width: 100%; padding: 0.55rem 0.7rem; background: var(--surface2); border: 1px solid var(--border);
      border-radius: 0.5rem; color: var(--text); font-family: inherit; font-size: 0.9rem;
    }
    .config-field textarea { min-height: 5.5rem; resize: vertical; }
    .config-check { display: flex; align-items: flex-start; gap: 0.6rem; }
    .config-check input { margin-top: 0.2rem; width: 1.1rem; height: 1.1rem; flex-shrink: 0; accent-color: var(--green); }
    .config-check label { margin-bottom: 0; }
    .config-hint { display: block; font-size: 0.78rem; color: var(--text-muted); margin-top: 0.25rem; line-height: 1.35; }
    @media (max-width: 420px) {
      body { padding: 1rem 0.5rem; }
      .card { padding: 1.5rem 1rem; }
      #pairing-code { font-size: 1.7rem; letter-spacing: 0.06em; }
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f2f4fa; --surface: #ffffff; --surface2: #eaeef7; --border: #d3dae7;
        --text: #1b2333; --text-muted: #566072; --green: #12874a; --green-dark: #0d6b3a;
        --yellow: #a8880a; --red: #c62828; --blue: #2f6bd8; --orange: #b96a17;
      }
      #pairing-code { background: rgba(18,135,74,0.08); border-color: rgba(18,135,74,0.25); }
    }
    .footer { margin-top: 1.5rem; text-align: center; font-size: 0.78rem; color: var(--text-muted); }
    .auth-notice { max-width: 520px; width: 100%; margin-bottom: 1rem; padding: 0.85rem 1rem; border-radius: 0.75rem; background: rgba(245,158,66,0.15); border: 1px solid rgba(245,158,66,0.4); color: var(--text); font-size: 0.9rem; line-height: 1.4; }
  </style>
</head>
<body>
  <div id="auth-notice" class="auth-notice" role="alert" hidden></div>
  <div class="card">
    <button id="btn-refresh" class="btn-refresh" onclick="refreshPage()" title="Atualizar">🔄</button>
    <div class="bot-header">
      <div class="bot-icon">🤖</div>
      <div class="bot-title">
        <h1>${botId}</h1>
        <p>${formattedDate}</p>
      </div>
    </div>
    <div id="badge-container">
      ${
				isConnected
					? '<span class="status-badge connected"><span class="dot"></span> Conectado</span>'
					: noInstance
						? '<span class="status-badge no-instance"><span class="dot"></span> Sem Instância</span>'
						: '<span class="status-badge disconnected"><span class="dot"></span> Desconectado</span>'
			}
    </div>
    ${
			isConnected
				? ""
				: noInstance
					? `
    <div class="info-row">
      <span>ℹ️</span>
      <div>${REFUSALS.no_instance.message}</div>
    </div>`
					: `
    <div class="info-row">
      <span>ℹ️</span>
      <div>
        <strong>Importante:</strong> Se desconectado por mais de <strong>15 minutos</strong>, a instância é apagada automaticamente.
      </div>
    </div>
    <div id="connect-area">
      <div class="qr-section">
        <h2>QR Code</h2>
        <img id="qr-img" src="" alt="Carregando QR Code..." style="display:none;" />
        <div id="qr-placeholder" style="color:var(--text-muted); font-size:0.85rem; padding: 2rem 0;">Aguardando QR Code...</div>
      </div>
      <div class="pairing-section">
        <h2>Código de Pareamento</h2>
        <div id="pairing-code" class="waiting">Aguardando código...</div>
      </div>
    </div>`
		}
    ${
			noInstance
				? ""
				: `<div class="help-box">
      <div>&bull; <strong>Tentar Reconectar:</strong> Tente isto antes de recriar, principalmente quando o bot ficar muitas horas offline.</div>
    </div>`
		}
    <div id="status-msg"></div>
    <div class="btn-row">
      ${
				isConnected
					? `
      <button class="btn-danger" onclick="logoutBot()">Desconectar</button>
      <button class="btn-primary" onclick="tryReconnect()">Tentar Reconectar</button>
      <button class="btn-warning" onclick="recreateBot()">Recriar</button>
      `
					: noInstance
						? `
      <button class="btn-primary" onclick="createBot()">Criar</button>
      `
						: `
      <button class="btn-primary" onclick="tryReconnect()">Tentar Reconectar</button>
      <button class="btn-warning" onclick="recreateBot()">Recriar</button>
      <button class="btn-danger" onclick="logoutBot()">Desconectar</button>
      `
			}
    </div>
  </div>
  <div class="card config-card">
    <h2 class="config-title">Configuração desta ravena</h2>
    <p class="config-note">Estas opções são só desta instância, desta página. O que não aparece aqui é administrado pelo painel.</p>
    <div id="config-status" class="config-status" role="status" aria-live="polite"></div>
    <div id="config-body"><p class="config-note">Carregando configuração...</p></div>
    <div class="btn-row">
      <button class="btn-config btn-secondary" onclick="loadConfig()">Recarregar</button>
      <button class="btn-config btn-primary" id="config-save" onclick="saveConfig()" disabled>Salvar</button>
    </div>
  </div>
  <div class="footer">RavenaBot AI &bull; WhatsApp Connection Manager</div>
  <script>
    const botId = "${botId}";
    let pageToken = "${pageToken}";
    let authLost = false;
    let isConnected = ${isConnected};
    let instanceExists = ${instanceExists};
    let acting = false;
    const statusBox = document.getElementById('status-msg');
    let pairCode = '';

    function loginAgain() {
      if (authLost) return;
      authLost = true;
      const notice = document.getElementById('auth-notice');
      notice.textContent = 'O acesso desta página expirou ou a senha mudou. Entre de novo com o acesso atual.';
      notice.hidden = false;
      setTimeout(function () { window.location.reload(); }, 3000);
    }

    async function call(path, options) {
      const opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options);
      opts.headers = Object.assign({ Authorization: 'Bearer ' + pageToken }, opts.headers);
      const r = await fetch(path, opts);
      if (r.status !== 401) return r;
      loginAgain();
      return new Promise(function () {});
    }

    function post(path) {
      return call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    }

    function applyPairing(d) {
      const pc = document.getElementById('pairing-code');
      if (!pc) return;
      const arrived = d.pairingCode || d.code || '';
      if (arrived) pairCode = arrived;
      pc.textContent = pairCode || 'Aguardando código...';
      pc.classList.toggle('waiting', !pairCode);
    }

    function applyConnectData(d) {
      if (!d) return;
      const qri = document.getElementById('qr-img');
      const qrp = document.getElementById('qr-placeholder');
      if (d.qrCode && qri) {
        qri.src = d.qrCode.startsWith('data:') ? d.qrCode : 'data:image/png;base64,' + d.qrCode;
        qri.style.display = 'inline-block';
        if (qrp) qrp.style.display = 'none';
      }
      applyPairing(d);
    }

    function onStreamEvent(raw) {
      const data = raw.split('\\n').filter(function (l) { return l.indexOf('data:') === 0; })
        .map(function (l) { return l.slice(5).trim(); }).join('\\n');
      if (!data) return;
      try {
        const d = JSON.parse(data);
        if (d.type === 'qr_update') { applyConnectData(d); }
        else if (d.type === 'connected' || d.type === 'instance_deleted') { window.location.reload(); }
      } catch(err){}
    }

    async function startSSE() {
      try {
        const r = await call('/qrcode-stream/' + botId, { headers: { Accept: 'text/event-stream' } });
        if (r.ok && r.body) {
          const reader = r.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buf += decoder.decode(chunk.value, { stream: true }).replace(/\\r/g, '');
            let end;
            while ((end = buf.indexOf('\\n\\n')) !== -1) {
              onStreamEvent(buf.slice(0, end));
              buf = buf.slice(end + 2);
            }
          }
        }
      } catch(err){}
      setTimeout(startSSE, 5000);
    }

    async function checkStatus() {
      if (acting) return;
      try {
        const r = await call('/qrcode-status/' + botId);
        const d = await r.json();
        if (d.pageToken) pageToken = d.pageToken;
        if (acting) return;
        const existsChanged = typeof d.instanceExists === 'boolean' && d.instanceExists !== instanceExists;
        if ((d.connected && !isConnected) || (!d.connected && isConnected) || existsChanged) {
          window.location.reload();
        }
      } catch(e){}
    }

    async function refreshPage() {
      const btn = document.getElementById('btn-refresh');
      if (btn) btn.classList.add('spinning');
      try {
        await checkStatus();
      } catch(e){}
      setTimeout(() => {
        window.location.reload();
      }, 300);
    }

    async function forceConnect() {
      const msg = document.getElementById('status-msg');
      if (msg) msg.textContent = 'Iniciando conexão...';
      try {
        const r = await post('/qrcode-initconnect/' + botId);
        const d = await r.json();
        if (d.connected || (d.extra && d.extra.ok) || d.instanceExists === false) {
          window.location.reload();
          return;
        }
        if (d.extra && d.extra.connectData) { applyConnectData(d.extra.connectData); }
        if (msg) msg.textContent = 'Fluxo de conexão iniciado.';
      } catch(e) { if (msg) msg.textContent = 'Erro ao iniciar conexão: ' + e.message; }
    }

    async function tryReconnect() {
      const msg = document.getElementById('status-msg');
      if (msg) msg.textContent = 'Tentando reconectar sessão existente...';
      try {
        const r = await post('/reconnect/' + botId);
        const d = await r.json();
        if (d.instanceExists === false) { window.location.reload(); return; }
        if (d.status === 'ok') {
          if (msg) msg.textContent = 'Comando de reconexão enviado. Verificando status...';
          setTimeout(async () => {
            await checkStatus();
            window.location.reload();
          }, 3000);
        } else {
          if (msg) msg.textContent = 'Erro ao reconectar: ' + (d.message || 'Erro desconhecido');
        }
      } catch(e) {
        if (msg) msg.textContent = 'Erro de rede: ' + e.message;
      }
    }

    async function createBot() {
      if (acting) return;
      acting = true;
      statusBox.textContent = 'Criando instância na WhatsGoAPI...';
      try {
        const r = await post('/recreate/' + botId + '?onlyIfMissing=1');
        const d = await r.json();
        if (d.status === 'ok') {
          statusBox.textContent = 'Instância criada com sucesso! Atualizando página...';
        } else if (d.instanceExists !== undefined) {
          statusBox.textContent = d.message;
        } else {
          acting = false;
          statusBox.textContent = 'Erro ao criar: ' + (d.message || 'Erro desconhecido');
          return;
        }
        setTimeout(() => window.location.reload(), 1500);
      } catch(e) {
        acting = false;
        statusBox.textContent = 'Erro de rede: ' + e.message;
      }
    }

    async function recreateBot() {
      if (!confirm('Deseja realmente apagar e recriar esta instância? Esta ação apagará a instância atual e criará uma nova.')) return;
      acting = true;
      const msg = document.getElementById('status-msg');
      if (msg) msg.textContent = 'Recriando instância na WhatsGoAPI...';
      try {
        const r = await post('/recreate/' + botId);
        const d = await r.json();
        if (d.status === 'ok') {
          if (msg) msg.textContent = 'Instância recriada com sucesso! Atualizando página...';
          setTimeout(() => window.location.reload(), 1500);
        } else {
          acting = false;
          if (msg) msg.textContent = 'Erro ao recriar: ' + (d.message || 'Erro desconhecido');
        }
      } catch(e) {
        acting = false;
        if (msg) msg.textContent = 'Erro de rede: ' + e.message;
      }
    }

    async function logoutBot() {
      if (!confirm('Deseja realmente desconectar esta sessão?')) return;
      const msg = document.getElementById('status-msg');
      if (msg) msg.textContent = 'Desconectando...';
      try {
        const r = await post('/logout/' + botId);
        const d = await r.json();
        if (d.status === 'ok') { window.location.reload(); }
        else { if (msg) msg.textContent = 'Erro ao desconectar.'; }
      } catch(e) { if (msg) msg.textContent = 'Erro de rede: ' + e.message; }
    }

    let configFields = [];
    const configInputs = new Map();

    function configStatus(text, kind) {
      const el = document.getElementById('config-status');
      if (!el) return;
      el.textContent = text || '';
      el.className = 'config-status' + (kind ? ' ' + kind : '');
    }

    function fieldInput(f, value) {
      if (f.type === 'bool') {
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.checked = Boolean(value);
        return c;
      }
      if (f.type === 'text') {
        const t = document.createElement('textarea');
        t.value = value || '';
        if (f.maxLength) t.maxLength = f.maxLength;
        return t;
      }
      const i = document.createElement('input');
      if (f.type === 'number' || f.type === 'days') {
        i.type = 'number';
        if (f.min !== undefined) i.min = f.min;
        if (f.max !== undefined) i.max = f.max;
        i.step = f.step !== undefined ? f.step : 1;
        i.value = value === undefined || value === null ? '' : value;
      } else if (f.type === 'password') {
        i.type = 'password';
        i.value = '';
        i.autocomplete = 'new-password';
      } else {
        i.type = f.type === 'phone' ? 'tel' : 'text';
        i.value = value || '';
        i.autocomplete = 'off';
      }
      if (f.maxLength) i.maxLength = f.maxLength;
      if (f.placeholder) i.placeholder = f.placeholder;
      return i;
    }

    function renderConfig(d) {
      const body = document.getElementById('config-body');
      if (!body) return;
      body.innerHTML = '';
      configInputs.clear();
      configFields = d.fields || [];
      const values = d.values || {};
      for (const s of d.sections || []) {
        const fields = configFields.filter(function (f) { return f.section === s.id; });
        if (!fields.length) continue;
        const sec = document.createElement('div');
        sec.className = 'config-section';
        const title = document.createElement('h3');
        title.textContent = s.title;
        sec.appendChild(title);
        for (const f of fields) {
          const wrap = document.createElement('div');
          wrap.className = 'config-field' + (f.type === 'bool' ? ' config-check' : '');
          const input = fieldInput(f, values[f.key]);
          input.id = 'cfg-' + f.key;
          const label = document.createElement('label');
          label.setAttribute('for', input.id);
          label.textContent = f.label;
          if (f.type === 'bool') { wrap.appendChild(input); wrap.appendChild(label); }
          else { wrap.appendChild(label); wrap.appendChild(input); }
          if (f.hint) {
            const hint = document.createElement('span');
            hint.className = 'config-hint';
            hint.textContent = f.hint;
            wrap.appendChild(hint);
          }
          configInputs.set(f.key, input);
          sec.appendChild(wrap);
        }
        body.appendChild(sec);
      }
      const save = document.getElementById('config-save');
      if (save) save.disabled = configFields.length === 0;
    }

    function collectConfig() {
      const patch = {};
      for (const f of configFields) {
        const input = configInputs.get(f.key);
        if (!input) continue;
        if (f.type === 'bool') patch[f.key] = input.checked;
        else if (f.type === 'number' || f.type === 'days') {
          if (input.value !== '') patch[f.key] = Number(input.value);
        } else if (f.type === 'password') {
          if (input.value !== '') patch[f.key] = input.value;
        } else patch[f.key] = input.value;
      }
      return patch;
    }

    async function loadConfig() {
      configStatus('');
      try {
        const r = await call('/qrcode-config/' + botId);
        const d = await r.json().catch(function () { return {}; });
        if (!r.ok) {
          configStatus(d.message || 'Não foi possível carregar a configuração.', 'error');
          return;
        }
        renderConfig(d);
      } catch(e) {
        configStatus('Erro de rede ao carregar a configuração.', 'error');
      }
    }

    async function saveConfig() {
      const patch = collectConfig();
      if (!Object.keys(patch).length) {
        configStatus('Nada para salvar.', 'error');
        return;
      }
      const btn = document.getElementById('config-save');
      if (btn) btn.disabled = true;
      configStatus('Salvando...');
      try {
        const r = await call('/qrcode-config/' + botId, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        });
        const d = await r.json().catch(function () { return {}; });
        if (!r.ok) {
          configStatus((d.field ? d.field + ': ' : '') + (d.message || 'Não foi possível salvar.'), 'error');
        } else {
          if (d.pageToken) pageToken = d.pageToken;
          renderConfig(d);
          configStatus(
            patch.managementPW
              ? 'Configuração salva e aplicada. Ao recarregar a página, entre com a senha nova.'
              : 'Configuração salva e aplicada.',
            'ok'
          );
        }
      } catch(e) {
        configStatus('Erro de rede ao salvar.', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    (function init() {
      loadConfig();
      if (isConnected) {
        setInterval(checkStatus, 5000);
        return;
      }
      setInterval(checkStatus, 4000);
      if (!instanceExists) {
        if (instanceExists === null) statusBox.textContent = 'Não foi possível consultar a instância na WhatsGoAPI. Tentando de novo...';
        return;
      }
      startSSE();
      forceConnect();
    })();
  </script>
</body>
</html>`;

		res.send(htmlResponse);
	});

	// ── Configuração da própria instância pela página /qrcode (gerente ou admin) ──
	// A allowlist de campos está em services/managerConfig.js: campo fora da lista é recusado
	// antes de tocar no bots.json. O gerente só chega na instância da própria credencial
	// (api.authenticateBasic compara com managementUser/managementPW do :botId) e o admin geral
	// chega em qualquer uma.
	const refuseConfig = (res, reason, extra = {}) => {
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason });
		return res.status(400).json({ status: "error", reason, ...extra });
	};

	const managerConfigTarget = (botId) => {
		const liveBot = api.bots.find((b) => b.id === botId);
		return { liveBot, phoneNumber: liveBot?.phoneNumber };
	};

	app.get("/qrcode-config/:botId", api.authenticateBasic, async (req, res) => {
		const { liveBot, phoneNumber } = managerConfigTarget(req.params.botId);
		try {
			const config = findBotConfig(await readBotsConfig(), req.params.botId, phoneNumber);
			if (!config) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_in_bots" });
				return res.status(404).json({
					status: "error",
					reason: "not_in_bots",
					message: "Esta instância ainda não está no bots.json."
				});
			}
			res.json({ status: "ok", ...managerView(config) });
		} catch (error) {
			api.logger.error("Erro ao ler a configuração da instância para o gerente:", error);
			res.status(500).json({ status: "error", message: "Falha ao ler a configuração." });
		}
	});

	app.post("/qrcode-config/:botId", api.authenticateBasic, api.strictLimiter, async (req, res) => {
		if (!req.is("application/json")) {
			return refuseConfig(res, "invalid_body", { message: "Envie a configuração em JSON." });
		}
		const { botId } = req.params;
		const { liveBot, phoneNumber } = managerConfigTarget(botId);
		try {
			const current = await readBotsConfig();
			const config = findBotConfig(current, botId, phoneNumber);
			if (!config) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_in_bots" });
				return res.status(404).json({
					status: "error",
					reason: "not_in_bots",
					message: "Esta instância ainda não está no bots.json."
				});
			}

			const parsed = parseManagerPatch(config, req.body);
			if (parsed.reason) {
				return refuseConfig(res, parsed.reason, {
					field: parsed.field,
					message: parsed.message || "Não foi possível aplicar o que foi enviado."
				});
			}

			const saved = await updateBotsConfig("manager", async (bots) => {
				const entry = findBotConfig(bots, botId, phoneNumber);
				if (!entry) return null;
				Object.assign(entry, parsed.patch);
				return bots;
			});
			if (!saved) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_in_bots" });
				return res.status(404).json({
					status: "error",
					reason: "not_in_bots",
					message: "Esta instância ainda não está no bots.json."
				});
			}

			api.invalidateCemiterioCache?.();
			const updated = findBotConfig(saved, botId, phoneNumber);
			if (liveBot) syncLiveBot(liveBot, updated);
			telemetry.setAttrs({ "ravena.instance.config.fields": Object.keys(parsed.patch).length });

			res.json({
				status: "ok",
				message: "Configuração salva e aplicada em tempo real.",
				...managerView(updated),
				...pageTokenFor(api, liveBot)
			});
		} catch (error) {
			api.logger.error("Erro ao salvar a configuração da instância para o gerente:", error);
			res.status(500).json({ status: "error", message: "Falha ao salvar a configuração." });
		}
	});

	// Dashboard / Instances: Get bots configuration enriched with runtime status
	app.get("/api/bots", api.authenticateBasic, async (req, res) => {
		try {
			const data = await readBotsConfig();

			let runtimeStatusMap = new Map();
			try {
				runtimeStatusMap = await api.getBotsRuntimeStatusMap();
			} catch (statusErr) {
				api.logger.warn("Erro ao obter mapa de status de runtime:", statusErr);
			}

			const knownGroups = api.database.getGroupIdsByBot();

			const enrichedBots = data.map((botConfig) => {
				const liveBot = api.bots.find(
					(b) =>
						b.id === botConfig.nome ||
						(botConfig.numero &&
							b.phoneNumber &&
							String(b.phoneNumber) === String(botConfig.numero))
				);

				const runtime =
					liveBot && runtimeStatusMap.has(liveBot.id)
						? runtimeStatusMap.get(liveBot.id)
						: {
								isLive: false,
								connected: false,
								msgsHr: 0,
								responseTime: { avg: 0, max: 0 },
								groupsCount: knownGroups[botConfig.nome]?.length ?? 0,
								lastMessageReceived: null
							};

				return {
					...botConfig,
					_runtime: runtime,
					connected: runtime.connected,
					msgsHr: runtime.msgsHr,
					responseTime: runtime.responseTime,
					groupsCount: runtime.groupsCount,
					lastMessageReceived: runtime.lastMessageReceived,
					isLive: runtime.isLive
				};
			});

			const foundNames = new Set(data.map((b) => b.nome));
			api.bots.forEach((liveBot) => {
				if (!foundNames.has(liveBot.id)) {
					const runtime = runtimeStatusMap.get(liveBot.id) || {
						isLive: true,
						connected: Boolean(liveBot.isConnected),
						msgsHr: 0,
						responseTime: { avg: 0, max: 0 },
						groupsCount: knownGroups[liveBot.id]?.length ?? 0,
						lastMessageReceived: liveBot.lastMessageReceived ?? null
					};
					enrichedBots.push({
						enabled: liveBot.enabled !== false,
						nome: liveBot.id,
						nomeExibir: liveBot.nomeExibir || liveBot.id,
						numero: liveBot.phoneNumber || (liveBot.numero ? String(liveBot.numero) : ""),
						customPrefix: liveBot.prefix || "!",
						privado: Boolean(liveBot.privado),
						vip: Boolean(liveBot.vip),
						comunitario: Boolean(liveBot.comunitario),
						banido: Boolean(liveBot.banido),
						ignorePV: Boolean(liveBot.ignorePV),
						autoDownloadPV: Boolean(liveBot.autoDownloadPV),
						ignoreInvites: Boolean(liveBot.ignoreInvites),
						pvAI: Boolean(liveBot.pvAI),
						extras: liveBot.extras || {},
						_runtime: runtime,
						connected: runtime.connected,
						msgsHr: runtime.msgsHr,
						responseTime: runtime.responseTime,
						groupsCount: runtime.groupsCount,
						lastMessageReceived: runtime.lastMessageReceived,
						isLive: true
					});
				}
			});

			res.json(enrichedBots);
		} catch (error) {
			api.logger.error("Error reading bots.json:", error);
			res.status(500).json({ status: "error", message: "Failed to read bots configuration." });
		}
	});

	// Dashboard / Instances: Save bots configuration and synchronize in real-time
	app.post("/api/bots", api.authenticateBasic, async (req, res) => {
		const botsData = req.body;
		if (!Array.isArray(botsData)) {
			return res
				.status(400)
				.json({ status: "error", message: "Formato inválido. Esperado um array de instâncias." });
		}

		for (const bot of botsData) {
			if (!bot || typeof bot !== "object") {
				return res.status(400).json({
					status: "error",
					message: "Entrada inválida: cada item deve ser um objeto de configuração."
				});
			}

			if (!bot.nome || typeof bot.nome !== "string" || bot.nome.trim().length === 0) {
				return res.status(400).json({
					status: "error",
					message: "Campo 'nome' é obrigatório para todas as instâncias."
				});
			}

			if (typeof bot.enabled !== "boolean") {
				bot.enabled = Boolean(bot.enabled);
			}

			if (!bot.useDiscord && (!bot.numero || String(bot.numero).trim().length === 0)) {
				return res.status(400).json({
					status: "error",
					message: `Campo 'numero' é obrigatório para a instância '${bot.nome}'.`
				});
			}

			if (bot.extras !== undefined && bot.extras !== null) {
				if (typeof bot.extras !== "object" || Array.isArray(bot.extras)) {
					return res.status(400).json({
						status: "error",
						message: `Campo 'extras' da instância '${bot.nome}' deve ser um objeto.`
					});
				}

				for (const [catKey, catVal] of Object.entries(bot.extras)) {
					if (typeof catVal !== "object" || catVal === null || Array.isArray(catVal)) {
						return res.status(400).json({
							status: "error",
							message: `Categoria '${catKey}' em extras da instância '${bot.nome}' deve ser um objeto.`
						});
					}

					for (const [propKey, propVal] of Object.entries(catVal)) {
						if (typeof propVal === "object" && propVal !== null) {
							return res.status(400).json({
								status: "error",
								message: `Profundidade máxima de 3 níveis excedida em extras -> '${catKey}' -> '${propKey}'. Propriedades devem ser valores primitivos (string, número ou booleano).`
							});
						}
					}
				}
			}
		}

		try {
			const cleanBotsData = botsData.map((b) => {
				const copy = { ...b };
				for (const key of RUNTIME_KEYS) delete copy[key];
				return copy;
			});

			const saved = await updateBotsConfig("admin", async (currentBots) => {
				const incomingNames = new Set(cleanBotsData.map((b) => b.nome));
				const list = [...cleanBotsData];
				for (const prevBot of currentBots) {
					if (prevBot && prevBot.nome && !incomingNames.has(prevBot.nome)) {
						list.push({ ...prevBot, enabled: false });
						api.logger.warn(
							`[BotAPI] Instância '${prevBot.nome}' foi preservada e marcada como desativada (deleção não permitida).`
						);
					}
				}
				return list;
			});

			api.invalidateCemiterioCache?.();

			let synchronizedCount = 0;
			for (const botConfig of saved) {
				const liveBot = findLiveBot(api.bots, botConfig);
				if (liveBot) {
					syncLiveBot(liveBot, botConfig);
					synchronizedCount++;
				}
			}

			api.logger.info(
				`[BotAPI] Configuração de ${saved.length} instâncias salva e ${synchronizedCount} atualizadas em tempo real.`
			);

			res.json({
				status: "ok",
				message: "Configurações salvas e sincronizadas em tempo real.",
				synchronizedCount,
				total: saved.length
			});
		} catch (error) {
			api.logger.error("Error writing to bots.json:", error);
			res.status(500).json({ status: "error", message: "Failed to save bots configuration." });
		}
	});

	// Dashboard: Stream logs
	app.get("/api/logs", api.authenticateBasic, (req, res) => {
		api.logger.info("Starting log stream to dashboard.");
		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");

		// Reconexão espaçada: o stream só cai quando o processo do pm2 morre ou a rede falha.
		res.write("retry: 15000\n\n");

		// Um chunk do pm2 pode ter várias linhas; no SSE cada uma precisa do próprio "data:",
		// senão as linhas depois da primeira são descartadas pelo navegador.
		const writeLines = (text, prefix = "") => {
			const lines = text
				.replace(/\r/g, "")
				.split("\n")
				.filter((line) => line.length > 0);
			if (lines.length === 0) return;
			res.write(`${lines.map((line) => `data: ${prefix}${line}`).join("\n")}\n\n`);
		};

		const logStream = spawn("pm2", ["logs", "ravena-ai", "--raw"]);

		logStream.stdout.on("data", (data) => {
			writeLines(data.toString());
		});

		logStream.stderr.on("data", (data) => {
			writeLines(data.toString(), "[ERROR] ");
		});

		// Sem pm2 no ambiente (ex.: imagem Docker), o spawn falha: avisa o cliente e encerra
		// o stream em vez de deixá-lo aberto e mudo. O evento nomeado "unavailable" deixa o
		// painel /admin parar de reconectar; clientes antigos só veem a linha de erro.
		logStream.on("error", (err) => {
			api.logger.warn(`Stream de logs indisponível: ${err.message}`);
			if (res.writableEnded) return;
			res.write(
				`data: [ERROR] Logs do pm2 indisponíveis neste ambiente (${err.code || err.message})\n\n`
			);
			res.write(`event: unavailable\ndata: ${err.code || "error"}\n\n`);
			res.end();
		});

		req.on("close", () => {
			api.logger.info("Closing log stream to dashboard.");
			logStream.kill();
		});
	});

	/* ========================================================================== */
	/* AVISOS DE STATUS (/status E !status)                                       */
	/* ========================================================================== */

	// Lista avisos de status ativos (ou todos se all=true e autenticado)
	app.get("/api/status-announcements", async (req, res) => {
		try {
			const isAdmin = api.isAdmin(req);
			const all = req.query.all === "true" && isAdmin;
			const announcements =
				all && api.database?.getAllStatusAnnouncements
					? await api.database.getAllStatusAnnouncements()
					: api.database?.getActiveStatusAnnouncements
						? await api.database.getActiveStatusAnnouncements()
						: [];

			res.json({
				status: "ok",
				announcements
			});
		} catch (error) {
			api.logger.error("Erro ao listar avisos de status:", error);
			res.status(500).json({ status: "error", message: "Erro ao buscar avisos de status." });
		}
	});

	// Publica um novo aviso de status (requer autenticação básica)
	app.post(
		"/api/status-announcements",
		api.authenticateBasic,
		api.strictLimiter,
		async (req, res) => {
			try {
				const { message, expiresAt } = req.body || {};

				if (!message || typeof message !== "string" || !message.trim()) {
					return res.status(400).json({
						status: "error",
						message: "A mensagem do aviso é obrigatória e não pode ser vazia."
					});
				}

				const expiresTimestamp =
					typeof expiresAt === "number" ? expiresAt : new Date(expiresAt).getTime();

				if (!Number.isFinite(expiresTimestamp) || expiresTimestamp <= Date.now()) {
					return res.status(400).json({
						status: "error",
						message: "A data de expiração deve ser válida e posterior ao momento atual."
					});
				}

				const announcement = await api.database.createStatusAnnouncement({
					message: message.trim(),
					expiresAt: expiresTimestamp,
					createdBy: req.user?.username || "admin"
				});

				// Transmite lista atualizada para clientes SSE conectados
				try {
					if (api.database?.getActiveStatusAnnouncements) {
						const active = await api.database.getActiveStatusAnnouncements();
						api.broadcastSSE("status-announcements", active);
					}
				} catch (sseErr) {
					api.logger.warn("Erro ao emitir SSE de avisos de status:", sseErr);
				}

				res.status(201).json({
					status: "ok",
					message: "Aviso de status publicado com sucesso.",
					announcement
				});
			} catch (error) {
				api.logger.error("Erro ao criar aviso de status:", error);
				res.status(500).json({ status: "error", message: "Falha ao publicar aviso de status." });
			}
		}
	);

	// Atualiza um aviso de status existente por ID (requer autenticação básica)
	app.put(
		"/api/status-announcements/:id",
		api.authenticateBasic,
		api.strictLimiter,
		async (req, res) => {
			try {
				const { id } = req.params;
				const { message, expiresAt } = req.body || {};

				if (!message || typeof message !== "string" || !message.trim()) {
					return res.status(400).json({
						status: "error",
						message: "A mensagem do aviso é obrigatória e não pode ser vazia."
					});
				}

				const expiresTimestamp =
					typeof expiresAt === "number" ? expiresAt : new Date(expiresAt).getTime();

				if (!Number.isFinite(expiresTimestamp) || expiresTimestamp <= Date.now()) {
					return res.status(400).json({
						status: "error",
						message: "A data de expiração deve ser válida e posterior ao momento atual."
					});
				}

				if (!api.database?.updateStatusAnnouncement) {
					return res.status(500).json({
						status: "error",
						message: "Método de atualização de aviso não disponível no banco de dados."
					});
				}

				const updated = await api.database.updateStatusAnnouncement(id, {
					message: message.trim(),
					expiresAt: expiresTimestamp,
					updatedBy: req.user?.username || "admin"
				});

				if (!updated) {
					return res.status(404).json({
						status: "error",
						message: "Aviso de status não encontrado."
					});
				}

				// Transmite lista atualizada para clientes SSE conectados
				try {
					if (api.database?.getActiveStatusAnnouncements) {
						const active = await api.database.getActiveStatusAnnouncements();
						api.broadcastSSE("status-announcements", active);
					}
				} catch (sseErr) {
					api.logger.warn("Erro ao emitir SSE de avisos de status pós-update:", sseErr);
				}

				res.json({
					status: "ok",
					message: "Aviso de status atualizado com sucesso.",
					announcement: updated
				});
			} catch (error) {
				api.logger.error("Erro ao atualizar aviso de status:", error);
				res.status(500).json({ status: "error", message: "Falha ao atualizar aviso de status." });
			}
		}
	);

	// Remove um aviso de status por ID (requer autenticação básica)
	app.delete(
		"/api/status-announcements/:id",
		api.authenticateBasic,
		api.strictLimiter,
		async (req, res) => {
			try {
				const { id } = req.params;
				const deleted = await api.database.deleteStatusAnnouncement(id);

				if (!deleted) {
					return res.status(404).json({
						status: "error",
						message: "Aviso de status não encontrado."
					});
				}

				// Transmite lista atualizada para clientes SSE conectados
				try {
					if (api.database?.getActiveStatusAnnouncements) {
						const active = await api.database.getActiveStatusAnnouncements();
						api.broadcastSSE("status-announcements", active);
					}
				} catch (sseErr) {
					api.logger.warn("Erro ao emitir SSE de avisos de status pós-delete:", sseErr);
				}

				res.json({
					status: "ok",
					message: "Aviso de status removido com sucesso.",
					id: Number(id)
				});
			} catch (error) {
				api.logger.error("Erro ao remover aviso de status:", error);
				res.status(500).json({ status: "error", message: "Falha ao remover aviso de status." });
			}
		}
	);
}

module.exports = { registerInstancesRoutes };
