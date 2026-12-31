process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const FakeBot = require("./FakeBot");
const { createMessage } = require("./FakeMessage");
const WaifuCommands = require("../functions/WaifuCommands");

/**
 * Feedback #200: timer de casamento agendado falhava em silêncio com 400
 * genérico do axios. O catch agora extrai err.response.data.error:
 * CLAIM_COOLDOWN_ACTIVE com espera dentro da janela re-agenda; códigos
 * terminais avisam o grupo via handleApiError, sem /marry duplicado.
 */
async function waitFor(predicate, timeoutMs, label) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`Timeout aguardando: ${label}`);
}

function axiosError(code, extra = {}) {
	const err = new Error("Request failed with status code 400");
	err.response = {
		status: 400,
		data: { success: false, error: { code, message: `msg-${code}`, ...extra } }
	};
	return err;
}

async function runTests() {
	console.log("=== Teste: casamento agendado — retry em cooldown / aviso terminal (#200) ===");
	const bot = new FakeBot({ id: "teste", grupoLogs: "123@g.us" });
	const groupId = "grupo-200@g.us";
	const userId = "5511999990001";
	const message = createMessage({
		content: "!mu-casar char-teste",
		group: groupId,
		author: `${userId}@s.whatsapp.net`
	});

	const marryCalls = [];
	const originalPost = WaifuCommands.api.post;
	WaifuCommands.api.post = async (endpoint, data) => {
		if (endpoint === "/marry") {
			marryCalls.push(data.characterId);
			if (
				data.characterId === "char-cooldown" &&
				marryCalls.filter((c) => c === "char-cooldown").length === 1
			) {
				throw axiosError("CLAIM_COOLDOWN_ACTIVE", {
					remainingSeconds: 1,
					retryAfter: new Date(Date.now() + 1000).toISOString(),
					rarity: "COMMON"
				});
			}
			if (data.characterId === "char-terminal") {
				throw axiosError("LOCK_EXPIRED");
			}
			return {
				data: {
					success: true,
					data: {
						character: { id: data.characterId, name: "Char Teste" },
						keys: 1,
						isSoulmate: false,
						kakeraBalance: 0
					}
				}
			};
		}
		return originalPost.call(WaifuCommands.api, endpoint, data);
	};

	try {
		// 1. Cooldown ativo na 1ª tentativa -> re-agenda (1s+500ms) e casa na 2ª.
		bot.resetCapture();
		const scheduled = WaifuCommands.scheduleMarriageTimer({
			bot,
			message,
			userId,
			groupId,
			characterId: "char-cooldown",
			name: "Tester",
			matchedRoll: {
				characterId: "char-cooldown",
				characterName: "Char Cooldown",
				expiresAt: Date.now() + 60000
			},
			waitMs: 10,
			reasonText: "teste de cooldown"
		});
		assert.ok(scheduled.content.includes("Casamento agendado!"), scheduled.content);
		await waitFor(
			() => marryCalls.filter((c) => c === "char-cooldown").length >= 2,
			6000,
			"segunda tentativa de /marry após re-agendamento"
		);
		assert.ok(
			bot.capturedMessages.some((m) => String(m.content || "").includes("será tentado novamente")),
			"Usuário deve ser avisado do re-agendamento: " +
				JSON.stringify(bot.capturedMessages.map((m) => m.content))
		);
		assert.ok(
			bot.capturedMessages.some((m) => String(m.content || "").includes("Char Teste")),
			"Casamento deve ser concluído após o cooldown: " +
				JSON.stringify(bot.capturedMessages.map((m) => m.content))
		);
		console.log(
			"✓ 1. CLAIM_COOLDOWN_ACTIVE re-agendou e casou na segunda tentativa (sem perda silenciosa)."
		);

		// 2. Terminal (LOCK_EXPIRED) -> aviso ao grupo, sem /marry duplicado.
		bot.resetCapture();
		marryCalls.length = 0;
		WaifuCommands.scheduleMarriageTimer({
			bot,
			message,
			userId,
			groupId,
			characterId: "char-terminal",
			name: "Tester",
			matchedRoll: {
				characterId: "char-terminal",
				characterName: "Char Terminal",
				expiresAt: Date.now() + 60000
			},
			waitMs: 10,
			reasonText: "teste terminal"
		});
		await waitFor(
			() =>
				bot.capturedMessages.some((m) =>
					String(m.content || "").includes("janela de 300 segundos")
				),
			4000,
			"aviso LOCK_EXPIRED via handleApiError"
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.strictEqual(
			marryCalls.filter((c) => c === "char-terminal").length,
			1,
			"Código terminal não deve re-agendar /marry"
		);
		console.log("✓ 2. LOCK_EXPIRED avisou o grupo e encerrou (uma única chamada /marry).");
	} finally {
		WaifuCommands.api.post = originalPost;
		for (const item of WaifuCommands.scheduledMarryTimers.values()) {
			clearTimeout(item.timer);
		}
		WaifuCommands.scheduledMarryTimers.clear();
	}

	console.log("\n=== Todos os testes de casamento agendado (#200) passaram! ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Falha nos testes #200:", err);
	process.exit(1);
});
