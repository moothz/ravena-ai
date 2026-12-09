process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const LLMDailyReportService = require("../services/LLMDailyReportService");

async function runTests() {
	console.log("--- Starting LLMDailyReportService tests ---");

	// 1. Instanciação e Singleton
	const reportService = new LLMDailyReportService({
		telegramToken: "fake-token",
		telegramChatId: "fake-chat-id",
		targetHour: 22,
		targetMinute: 0
	});
	assert.ok(reportService, "LLMDailyReportService deve ser instanciado");
	assert.strictEqual(reportService.targetHour, 22, "targetHour deve ser 22");
	assert.strictEqual(reportService.targetMinute, 0, "targetMinute deve ser 0");

	// 2. formatNumber
	assert.strictEqual(reportService.formatNumber(1500000), "1.5M");
	assert.strictEqual(reportService.formatNumber(25000), "25.0k");
	assert.strictEqual(reportService.formatNumber(850), "850");
	assert.strictEqual(reportService.formatNumber(0), "0");
	console.log("✓ formatNumber passou");

	// 3. buildReportMessage com dados sintéticos
	const mockData = {
		stats: {
			total_requests: 100,
			total_failures: 5,
			total_input_tokens: 150000,
			total_output_tokens: 50000,
			by_type: {
				text: { requests: 80, failures: 3 },
				image: { requests: 15, failures: 2 }
			},
			by_provider: {
				"gemini-2.5-flash": { requests: 80, failures: 3 },
				"dall-e-3": { requests: 15, failures: 2 }
			}
		},
		queueStatus: {
			"gemini-2.5-flash": { pending: 2, processing: 1, fulfilled: 77, failed: 3 }
		},
		summary: {
			totalRequests: 100,
			successfulRequests: 95,
			totalFailures: 5,
			failureRate: "5.00",
			totalInputTokens: 150000,
			totalOutputTokens: 50000,
			queuePending: 2,
			queueProcessing: 1,
			queueFulfilled: 77,
			queueFailed: 3
		}
	};

	const message = reportService.buildReportMessage(mockData);
	assert.ok(message.includes("Relatório Diário de IA"), "Deve conter título padrão");
	assert.ok(message.includes("100"), "Deve conter total de 100 requisições");
	assert.ok(message.includes("95"), "Deve conter 95 atendidas");
	assert.ok(message.includes("5.00%"), "Deve conter 5.00% de taxa de falha");
	assert.ok(message.includes("150.0k"), "Deve conter tokens de entrada formatados");
	assert.ok(message.includes("50.0k"), "Deve conter tokens de saída formatados");
	assert.ok(message.includes("gemini-2.5-flash"), "Deve conter provedor");
	assert.ok(message.includes("Status Atual da Fila"), "Deve conter status da fila");
	console.log("✓ buildReportMessage com dados sintéticos passou");

	// 4. buildReportMessage com customTitle
	const customTitleMsg = reportService.buildReportMessage(mockData, "<b>Título Customizado</b>");
	assert.ok(
		customTitleMsg.includes("Título Customizado"),
		"Deve usar customTitle quando informado"
	);
	console.log("✓ customTitle passou");

	// 5. Teste de checkSchedule e deduplicação
	let sendCalled = 0;
	reportService.sendReportNow = async () => {
		sendCalled++;
		return { success: true };
	};

	// Simula hora alvo
	reportService.targetHour = 10;
	reportService.targetMinute = 30;

	// Mock de DateTimeFormat para simular exatamente 10:30 na primeira checagem
	const originalDateTimeFormat = Intl.DateTimeFormat;
	try {
		const simulatedTime = "10:30";
		let simulatedDate = "27/09/2026";

		global.Intl.DateTimeFormat = function (locale, options) {
			return {
				format: () => {
					if (options && options.hour !== undefined) {
						return simulatedTime;
					}
					return simulatedDate;
				}
			};
		};

		// 1ª checagem às 10:30: deve disparar
		reportService.checkSchedule();
		assert.strictEqual(sendCalled, 1, "Deve disparar relatório na primeira checagem às 10:30");

		// 2ª checagem no mesmo dia e minuto: não deve disparar novamente (deduplicação)
		reportService.checkSchedule();
		assert.strictEqual(sendCalled, 1, "Não deve disparar repetidamente no mesmo dia");

		// Simula novo dia: deve poder disparar de novo
		simulatedDate = "28/09/2026";
		reportService.checkSchedule();
		assert.strictEqual(sendCalled, 2, "Deve disparar no dia seguinte");
	} finally {
		global.Intl.DateTimeFormat = originalDateTimeFormat;
	}
	console.log("✓ checkSchedule e deduplicação passaram");

	// 6. Teste de collectReportData e buildReportMessage com outcomes (fallback recuperado vs falha real)
	const origGetStats = reportService.llmService.getStats.bind(reportService.llmService);
	try {
		reportService.llmService.getStats = async () => ({
			total_requests: 98,
			total_failures: 10,
			total_input_tokens: 10000,
			total_output_tokens: 5000,
			outcomes: {
				total: 100,
				direct_success: 90,
				recovered: 8,
				failed: 2,
				by_type: {
					image: { total: 100, direct_success: 90, recovered: 8, failed: 2 }
				}
			},
			by_type: { image: { requests: 98, failures: 10 } },
			by_provider: {
				"hyperion-ai": { requests: 90, failures: 10 },
				"ctg-gemma12b": { requests: 8, failures: 0 }
			}
		});

		const outcomeData = await reportService.collectReportData();
		assert.strictEqual(outcomeData.summary.hasOutcomeBreakdown, true);
		assert.strictEqual(outcomeData.summary.totalRequests, 100);
		assert.strictEqual(outcomeData.summary.successfulRequests, 98);
		assert.strictEqual(outcomeData.summary.recoveredRequests, 8);
		assert.strictEqual(outcomeData.summary.totalFailures, 2);
		assert.strictEqual(outcomeData.summary.failureRate, "2.00");
		assert.strictEqual(outcomeData.summary.recoveredRate, "8.00");
		assert.strictEqual(outcomeData.summary.anyFailureRate, "10.00");

		const outcomeMsg = reportService.buildReportMessage(outcomeData);
		assert.ok(outcomeMsg.includes("98 (98.00%)"), "Deve exibir 98 atendidas (98.00%)");
		assert.ok(
			outcomeMsg.includes("Recuperadas via Fallback"),
			"Deve exibir linha de recuperadas via fallback"
		);
		assert.ok(outcomeMsg.includes("8 (8.00%)"), "Deve exibir 8 recuperadas (8.00%)");
		assert.ok(outcomeMsg.includes("Falhas Reais"), "Deve exibir linha de falhas reais");
		assert.ok(outcomeMsg.includes("2 (2.00%)"), "Deve exibir 2 falhas reais (2.00%)");
		assert.ok(outcomeMsg.includes("10.00% c/ fallbacks"), "Deve exibir 10.00% c/ fallbacks");
		console.log("✓ collectReportData e buildReportMessage com outcomes passaram");

		// 7. Fallback legado (sem outcomes): não subtrair falhas de stats.total_requests
		reportService.llmService.getStats = async () => ({
			total_requests: 95,
			total_failures: 5,
			total_input_tokens: 1000,
			total_output_tokens: 500,
			outcomes: { total: 0, direct_success: 0, recovered: 0, failed: 0, by_type: {} },
			by_type: {},
			by_provider: {}
		});
		const legacyData = await reportService.collectReportData();
		assert.strictEqual(legacyData.summary.hasOutcomeBreakdown, false);
		assert.strictEqual(legacyData.summary.totalRequests, 100);
		assert.strictEqual(legacyData.summary.successfulRequests, 95);
		assert.strictEqual(legacyData.summary.totalFailures, 5);
		assert.strictEqual(legacyData.summary.failureRate, "5.00");
		console.log("✓ fallback legado de collectReportData passou");

		// 7b. collectReportData passa a lista de provedores ignorados para getStats
		let capturedStatsOptions = null;
		reportService.llmService.getStats = async (timeframeArg, opts) => {
			capturedStatsOptions = opts;
			return {
				total_requests: 1,
				total_failures: 0,
				total_input_tokens: 0,
				total_output_tokens: 0,
				outcomes: { total: 0, direct_success: 0, recovered: 0, failed: 0, by_type: {} },
				by_type: {},
				by_provider: {}
			};
		};
		await reportService.collectReportData();
		assert.ok(capturedStatsOptions, "getStats deve receber options");
		assert.ok(
			Array.isArray(capturedStatsOptions.excludeProviders) &&
				capturedStatsOptions.excludeProviders.includes("OpenAI") &&
				capturedStatsOptions.excludeProviders.includes("OpenRouter"),
			"getStats deve receber excludeProviders com OpenAI e OpenRouter"
		);
		console.log("✓ collectReportData repassa excludeProviders passou");
	} finally {
		reportService.llmService.getStats = origGetStats;
	}

	// 7c. isIgnoredProvider e filtragem de provedores mock/ignorados no relatório
	assert.strictEqual(reportService.isIgnoredProvider("mock-primary"), true);
	assert.strictEqual(reportService.isIgnoredProvider("mock-always-failing"), true);
	assert.strictEqual(reportService.isIgnoredProvider("OpenAI"), true);
	assert.strictEqual(reportService.isIgnoredProvider("openrouter"), true);
	assert.strictEqual(reportService.isIgnoredProvider("hyperion-ai"), false);
	assert.strictEqual(reportService.isIgnoredProvider("Bonsai"), false);
	assert.strictEqual(reportService.isIgnoredProvider(null), false);
	console.log("✓ isIgnoredProvider passou");

	const ignoreData = {
		stats: {
			total_requests: 100,
			total_failures: 12,
			total_input_tokens: 1000,
			total_output_tokens: 500,
			by_type: {},
			by_provider: {
				"mock-primary": { requests: 4, failures: 4 },
				"mock-always-failing": { requests: 0, failures: 6 },
				OpenAI: { requests: 6, failures: 0 },
				OpenRouter: { requests: 2, failures: 0 },
				"hyperion-ai": { requests: 100, failures: 2 }
			}
		},
		queueStatus: {},
		summary: {
			hasOutcomeBreakdown: false,
			totalRequests: 100,
			successfulRequests: 100,
			recoveredRequests: 0,
			totalFailures: 12,
			failureRate: "12.00",
			recoveredRate: "0.00",
			anyFailureRate: "12.00",
			totalInputTokens: 1000,
			totalOutputTokens: 500,
			queuePending: 0,
			queueProcessing: 0,
			queueFulfilled: 0,
			queueFailed: 0
		}
	};
	const ignoreMsg = reportService.buildReportMessage(ignoreData);
	assert.ok(!ignoreMsg.includes("mock-primary"), "Não deve exibir mock-primary");
	assert.ok(!ignoreMsg.includes("mock-always-failing"), "Não deve exibir mock-always-failing");
	assert.ok(!ignoreMsg.includes("OpenAI"), "Não deve exibir OpenAI");
	assert.ok(!ignoreMsg.includes("OpenRouter"), "Não deve exibir OpenRouter");
	assert.ok(ignoreMsg.includes("hyperion-ai"), "Deve exibir provedor real hyperion-ai");
	console.log("✓ buildReportMessage ignora mocks e provedores ignorados passou");

	// 8. Teste de collectReportData real
	const realData = await reportService.collectReportData();
	assert.ok(realData, "collectReportData deve retornar um objeto");
	assert.ok(realData.summary, "summary deve existir no retorno");
	assert.strictEqual(typeof realData.summary.totalRequests, "number");
	console.log("✓ collectReportData real passou");

	console.log("--- All LLMDailyReportService tests passed successfully! ---");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("Test failed:", err);
		process.exit(1);
	});
