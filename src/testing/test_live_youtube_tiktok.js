process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

require("./guard").unit();

const assert = require("assert");
const StreamCommands = require("../functions/StreamCommands");
const StreamSystem = require("../StreamSystem");
const StreamMonitor = require("../services/StreamMonitor");

async function runTests() {
	// 1. Verifica registro de comandos e aliases
	const ytCmd = StreamCommands.commands.find((c) => c.name === "live-youtube");
	const tkCmd = StreamCommands.commands.find((c) => c.name === "live-tiktok");

	assert(ytCmd, "Comando live-youtube deve existir em StreamCommands");
	assert(ytCmd.aliases.includes("live-yt"), "live-youtube deve ter alias live-yt");
	assert(tkCmd, "Comando live-tiktok deve existir em StreamCommands");
	assert(tkCmd.aliases.includes("live-tk"), "live-tiktok deve ter alias live-tk");

	// Stub de StreamSystem.getInstance().refreshGroup
	const originalGetInstance = StreamSystem.getInstance;
	StreamSystem.getInstance = () => ({
		refreshGroup: async () => {}
	});

	try {
		const groupId = "120363000000000099@g.us";
		const userId = "5511999990001@s.whatsapp.net";
		const titleUpdates = [];

		const mockBot = {
			streamMonitor: {
				sanitizePlatformChannelName: StreamMonitor.prototype.sanitizePlatformChannelName,
				getYoutubeLiveStatus: async (channel) => {
					if (channel === "canalonline") {
						return {
							platform: "youtube",
							channelName: "canalonline",
							displayName: "Canal Online",
							isLive: true,
							videoId: "abc123XYZ00",
							title: "Live de Teste YT",
							url: "https://www.youtube.com/watch?v=abc123XYZ00",
							thumbnail: null
						};
					}
					if (channel === "canaloffline") {
						return {
							platform: "youtube",
							channelName: "canaloffline",
							displayName: "Canal Offline",
							isLive: false,
							lastVideo: {
								id: "vid999",
								title: "Video Anterior",
								publishedAt: "2026-01-10T12:00:00.000Z"
							}
						};
					}
					return null;
				},
				getTiktokLiveStatus: async (channel) => {
					if (channel === "criador_ao_vivo") {
						return {
							platform: "tiktok",
							channelName: "criador_ao_vivo",
							displayName: "criador_ao_vivo",
							isLive: true,
							title: "Live no TikTok",
							viewerCount: 420,
							startedAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
							url: "https://www.tiktok.com/@criador_ao_vivo/live",
							thumbnail: null
						};
					}
					if (channel === "criador_off") {
						return {
							platform: "tiktok",
							channelName: "criador_off",
							displayName: "criador_off",
							isLive: false
						};
					}
					return null;
				}
			},
			streamSystem: {
				changeGroupTitleForStream: async (_bot, _group, cfg, eventData, state) => {
					titleUpdates.push({ platform: eventData.platform, channel: cfg.channel, state });
				}
			}
		};

		// 2. YouTube online com argumento (@handle / URL)
		const ytOnlineRes = await ytCmd.method(
			mockBot,
			{ group: groupId, author: userId },
			["https://youtube.com/@canalonline"],
			null
		);
		assert(
			ytOnlineRes.content.includes("LIVE: Canal Online"),
			"Deve exibir título LIVE do YouTube"
		);
		assert(
			ytOnlineRes.content.includes("https://www.youtube.com/watch?v=abc123XYZ00"),
			"Deve incluir link da live do YouTube"
		);

		// 3. YouTube offline com último vídeo
		const ytOfflineRes = await ytCmd.method(
			mockBot,
			{ group: groupId, author: userId },
			["canaloffline"],
			null
		);
		assert(ytOfflineRes.content.includes("está offline"), "Deve informar canal YouTube offline");
		assert(
			ytOfflineRes.content.includes("Video Anterior"),
			"Deve incluir último vídeo quando offline"
		);

		// 4. YouTube sem args em grupo configurado (e atualiza título)
		const ytGroupRes = await ytCmd.method(mockBot, { group: groupId, author: userId }, [], {
			id: groupId,
			youtube: [{ channel: "canalonline", changeTitleOnEvent: true }]
		});
		assert(
			Array.isArray(ytGroupRes) && ytGroupRes.length === 1,
			"Deve retornar array para canais do grupo"
		);
		assert.strictEqual(
			titleUpdates.length,
			1,
			"Deve atualizar título do grupo quando changeTitleOnEvent=true"
		);
		assert.strictEqual(titleUpdates[0].state, "online");

		// 5. YouTube sem args em PV
		const ytPvRes = await ytCmd.method(mockBot, { author: userId }, [], null);
		assert(
			ytPvRes.content.includes("!live-youtube"),
			"Em PV sem args deve instruir uso do comando"
		);

		// 6. TikTok online com @username
		const tkOnlineRes = await tkCmd.method(
			mockBot,
			{ group: groupId, author: userId },
			["@criador_ao_vivo"],
			null
		);
		assert(
			tkOnlineRes.content.includes("LIVE: criador_ao_vivo"),
			"Deve exibir título LIVE do TikTok"
		);
		assert(tkOnlineRes.content.includes("420"), "Deve exibir contagem de viewers do TikTok");
		assert(
			tkOnlineRes.content.includes("https://www.tiktok.com/@criador_ao_vivo/live"),
			"Deve incluir link da live do TikTok"
		);

		// 7. TikTok offline
		const tkOfflineRes = await tkCmd.method(
			mockBot,
			{ group: groupId, author: userId },
			["criador_off"],
			null
		);
		assert(tkOfflineRes.content.includes("está offline"), "Deve informar perfil TikTok offline");

		// 8. TikTok sem args em grupo sem canais
		const tkEmptyGroupRes = await tkCmd.method(mockBot, { group: groupId, author: userId }, [], {
			id: groupId,
			tiktok: []
		});
		assert(
			tkEmptyGroupRes.content.includes("!g-tiktok-canal"),
			"Grupo sem TikTok configurado deve instruir uso de !g-tiktok-canal"
		);

		// 9. StreamMonitor.getTiktokLiveStatus limpa conexão efêmera não monitorada
		const fakeMonitor = {
			sanitizePlatformChannelName: StreamMonitor.prototype.sanitizePlatformChannelName,
			tiktokConnections: new Map(),
			logger: { debug: () => {}, error: () => {} },
			_isTiktokUserNotFoundError: () => false,
			_checkTiktokLiveStatus: async (username) => {
				fakeMonitor.tiktokConnections.set(username, { temp: true });
				return { isLive: false };
			}
		};
		const tkStatus = await StreamMonitor.prototype.getTiktokLiveStatus.call(
			fakeMonitor,
			"@usuario_efemero"
		);
		assert.strictEqual(tkStatus.isLive, false);
		assert.strictEqual(
			fakeMonitor.tiktokConnections.has("usuario_efemero"),
			false,
			"Conexão TikTok ad-hoc não deve vazar no cache tiktokConnections"
		);

		console.log("✅ Todos os testes de live-youtube e live-tiktok passaram!");
	} finally {
		StreamSystem.getInstance = originalGetInstance;
	}
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Falha nos testes:", err);
		process.exit(1);
	});
