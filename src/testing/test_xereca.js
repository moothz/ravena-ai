const assert = require("assert");
const Database = require("../utils/Database");
const DonorBonusService = require("../services/DonorBonusService");
const {
	commands,
	calculateXerecaScore,
	getXerecaComment,
	generateXerecaFormato,
	XERECA_MIN_PROF,
	XERECA_MAX_PROF,
	XERECA_MIN_ABERTURA,
	XERECA_MAX_ABERTURA,
	XERECA_MAX_UMIDADE,
	XERECA_MAX_FORMATO,
	XERECA_MAX_SCORE,
	XERECA_FORMATOS,
	XERECA_CORES
} = require("../functions/PintoGame");

async function runTests() {
	console.log("=== INICIANDO TESTES DO XERECA ===");

	// 1. Constantes
	console.log("\n--- 1. Validando constantes ---");
	assert.strictEqual(XERECA_MIN_PROF, 2.0, "Profundidade mínima deve ser 2cm");
	assert.strictEqual(XERECA_MAX_PROF, 20.0, "Profundidade máxima deve ser 20cm");
	assert.strictEqual(XERECA_MIN_ABERTURA, 20, "Abertura mínima deve ser 20mm");
	assert.strictEqual(XERECA_MAX_ABERTURA, 50, "Abertura máxima deve ser 50mm");
	assert.strictEqual(XERECA_MAX_UMIDADE, 100, "Umidade máxima deve ser 100%");
	assert.strictEqual(XERECA_MAX_FORMATO, 10, "Formato deve ter níveis 1 a 10");
	assert.strictEqual(XERECA_MAX_SCORE, 1000, "Score máximo deve ser 1000");
	assert.ok(XERECA_FORMATOS.length >= 15, "Lista de formatos deve ter variedade");
	assert.ok(XERECA_CORES.length >= 8, "Lista de cores deve ter variedade");
	console.log("✓ Constantes OK");

	// 2. Cálculo de Score
	console.log("\n--- 2. Validando cálculo de score ---");
	const perfect = calculateXerecaScore(20.0, 20, 100, 10);
	assert.strictEqual(perfect, 1000, "Valores perfeitos devem render exatamente 1000 pontos");

	const worst = calculateXerecaScore(2.0, 50, 0, 1);
	assert.strictEqual(worst, 0, "Valores piores devem render 0 pontos");

	// Profundidade: maior = mais ponto
	assert.ok(
		calculateXerecaScore(20.0, 20, 50, 5) > calculateXerecaScore(2.0, 20, 50, 5),
		"Maior profundidade deve render mais pontos"
	);
	// Abertura: menor = mais ponto
	assert.ok(
		calculateXerecaScore(10.0, 20, 50, 5) > calculateXerecaScore(10.0, 50, 50, 5),
		"Menor abertura deve render mais pontos"
	);
	// Umidade: maior = mais ponto
	assert.ok(
		calculateXerecaScore(10.0, 30, 100, 5) > calculateXerecaScore(10.0, 30, 0, 5),
		"Maior umidade deve render mais pontos"
	);
	// Formato: maior nível = mais ponto
	assert.ok(
		calculateXerecaScore(10.0, 30, 50, 10) > calculateXerecaScore(10.0, 30, 50, 1),
		"Maior nível de formato deve render mais pontos"
	);
	console.log("✓ Cálculo de Score OK (perfeito=1000, pior=0, direções corretas)");

	// 3. Comentários
	console.log("\n--- 3. Validando comentários de score ---");
	const topComment = getXerecaComment(1000, "Dra. Teste");
	assert.ok(topComment.includes("SUPERNOVA"), "Score 1000 deve ter comentário de supernova");
	assert.ok(
		topComment.includes("Dra. Teste") && !topComment.includes("{doutor"),
		`Score 1000 deve interpolar o nome da doutora, obtido: ${topComment}`
	);
	const comment800 = getXerecaComment(800, "Dra. Teste");
	assert.ok(
		comment800.includes("Dra. Teste") && !comment800.includes("{doutor"),
		`Score 800 deve interpolar o nome da doutora, obtido: ${comment800}`
	);
	assert.ok(getXerecaComment(0).length > 0, "Score 0 deve ter comentário");
	assert.ok(
		getXerecaComment(850, "Dra. Teste").includes("LENDÁRIA"),
		"Score 850 deve ter comentário lendário"
	);
	console.log("✓ Comentários OK");

	// 4. Sorteio de formato
	console.log("\n--- 4. Validando sorteio de formato (nível + palavras) ---");
	const iterations = 5000;
	let comCor = 0;
	for (let i = 0; i < iterations; i++) {
		const f = generateXerecaFormato();
		assert.ok(
			Number.isInteger(f.nivel) && f.nivel >= 1 && f.nivel <= XERECA_MAX_FORMATO,
			`Nível de formato deve ser inteiro entre 1 e 10, obtido: ${f.nivel}`
		);
		const semCor = f.texto.split(", ")[0];
		assert.ok(
			XERECA_FORMATOS.includes(semCor),
			`Primeira palavra deve ser um formato válido, obtido: ${semCor}`
		);
		if (f.texto.includes(", ")) {
			comCor++;
			const cor = f.texto.split(", ")[1];
			assert.ok(XERECA_CORES.includes(cor), `Cor deve ser válida, obtida: ${cor}`);
		}
	}
	const ratioCor = comCor / iterations;
	assert.ok(
		Math.abs(ratioCor - 0.5) < 0.05,
		`Cor deve aparecer ~50% das vezes, obtido ${(ratioCor * 100).toFixed(1)}%`
	);
	console.log(`✓ Sorteio OK (cor aparece em ${(ratioCor * 100).toFixed(1)}% dos casos)`);

	// 5. Fluxo completo do comando !xereca (doador R$100 = 2.0x, tudo travado nos tetos)
	console.log("\n--- 5. Validando fluxo completo do comando !xereca com bônus ---");
	const xerecaCmd = commands.find((c) => c.name === "xereca");
	assert.ok(xerecaCmd, "Comando xereca deve existir");
	assert.ok(
		commands.find((c) => c.name === "xereca-ranking"),
		"Comando xereca-ranking deve existir"
	);
	assert.ok(
		commands.find((c) => c.name === "xereca-reset"),
		"Comando xereca-reset deve existir"
	);

	const db = Database.getInstance();
	const origDbGet = db.dbGet.bind(db);
	const origDbRun = db.dbRun.bind(db);
	const origGetDonorTotal = DonorBonusService.getDonorTotal;
	const origRandom = Math.random;

	let savedParams = null;
	try {
		db.dbGet = async () => null; // sem cooldown
		db.dbRun = async (_dbName, sql, params) => {
			if (sql.includes("INSERT INTO xereca_scores")) {
				savedParams = params;
			}
			return { changes: 1 };
		};
		DonorBonusService.getDonorTotal = async () => 100; // +100% (2.0x)

		// Sequência determinística de Math.random():
		// 1) profundidade r=0.5 -> 2 + 0.5*18 = 11.0 (x2 -> trava em 20.0)
		// 2) abertura r=0.0 -> 20mm (x1/2 -> trava em 20mm)
		// 3) umidade r=0.995 -> floor(0.995*101) = 100% (x2 -> trava em 100)
		// 4) nível formato r=0.95 -> 10
		// 5) índice de formato r=0.0 -> "Discreto"
		// 6) checagem de cor r=0.4 -> append cor
		// 7) índice de cor r=0.0 -> "rosado"
		// 8,9,10) intros A, B, C
		const randomSeq = [0.5, 0.0, 0.995, 0.95, 0.0, 0.4, 0.0, 0.5, 0.5, 0.5];
		let idx = 0;
		Math.random = () => randomSeq[idx++] ?? 0.5;

		const msg = {
			group: "120363000000000001@g.us",
			author: "user1@c.us",
			name: "Tester",
			origin: { id: { _serialized: "msg-1" } }
		};

		const result = await xerecaCmd.method({}, msg, [], { id: msg.group });
		assert.ok(result, "Comando deve retornar mensagem");
		assert.ok(savedParams, "Deve salvar em xereca_scores");

		// params: [groupId, userId, userName, profundidade, abertura, umidade, formatoNivel, formatoTexto, score, lastUpdated]
		assert.strictEqual(savedParams[3], 20.0, "Profundidade com doador deve travar em 20.0cm");
		assert.strictEqual(savedParams[4], 20, "Abertura com doador deve travar em 20mm");
		assert.strictEqual(savedParams[5], 100, "Umidade com doador deve travar em 100%");
		assert.strictEqual(savedParams[6], 10, "Nível de formato deve ser 10");
		assert.strictEqual(savedParams[7], "Discreto, rosado", "Formato deve combinar shape + cor");
		assert.strictEqual(savedParams[8], 1000, "Score perfeito com bônus deve ser 1000");
		assert.ok(
			result.content.includes("20.0 cm") &&
				result.content.includes("20 mm") &&
				result.content.includes("100%") &&
				result.content.includes("1000 pontos"),
			"Resposta deve exibir os valores finais e o score"
		);
		console.log("✓ !xereca com doador: valores travados nos tetos e score 1000");
	} finally {
		db.dbGet = origDbGet;
		db.dbRun = origDbRun;
		DonorBonusService.getDonorTotal = origGetDonorTotal;
		Math.random = origRandom;
	}

	// 6. Sem doador: score intermediário coerente
	console.log("\n--- 6. Validando fluxo sem bônus de doador ---");
	try {
		db.dbGet = async () => null;
		db.dbRun = async (_dbName, sql, params) => {
			if (sql.includes("INSERT INTO xereca_scores")) {
				savedParams = params;
			}
			return { changes: 1 };
		};
		DonorBonusService.getDonorTotal = async () => 0;
		savedParams = null;

		// Mesma sequência, sem cor desta vez (checagem r=0.9)
		const randomSeq = [0.5, 0.0, 0.995, 0.95, 0.0, 0.9, 0.5, 0.5, 0.5, 0.5];
		let idx = 0;
		Math.random = () => randomSeq[idx++] ?? 0.5;

		const msg = {
			group: "120363000000000001@g.us",
			author: "user1@c.us",
			name: "Tester",
			origin: { id: { _serialized: "msg-2" } }
		};

		const result = await xerecaCmd.method({}, msg, [], { id: msg.group });
		assert.ok(result, "Comando deve retornar mensagem");
		assert.ok(savedParams, "Deve salvar em xereca_scores");
		// prof 11.0, ab 20mm, um 100%, nível 10 -> normProf=0.5 -> 0.5*0.35+0.25+0.2+0.2 = 0.825 -> 825
		assert.strictEqual(savedParams[3], 11.0, "Sem doador, profundidade não muda");
		assert.strictEqual(savedParams[8], 825, "Score esperado sem bônus é 825");
		assert.ok(!result.content.includes("Apoiador"), "Sem doador não deve ter texto de bônus");
		console.log("✓ !xereca sem doador: score 825 e sem texto de bônus");
	} finally {
		db.dbGet = origDbGet;
		db.dbRun = origDbRun;
		DonorBonusService.getDonorTotal = origGetDonorTotal;
		Math.random = origRandom;
	}

	// 7. Cooldown
	console.log("\n--- 7. Validando cooldown de 3 dias ---");
	try {
		const lastUpdated = Date.now() - 24 * 60 * 60 * 1000; // 1 dia atrás
		db.dbGet = async () => ({ last_updated: lastUpdated });
		db.dbRun = async () => ({ changes: 1 });

		const msg = {
			group: "120363000000000001@g.us",
			author: "user1@c.us",
			name: "Tester",
			origin: { id: { _serialized: "msg-3" } }
		};

		const result = await xerecaCmd.method({}, msg, [], { id: msg.group });
		assert.ok(result.content.includes("Calma"), "Em cooldown deve avisar o usuário");
		assert.ok(result.content.includes("2 dia"), "Deve informar dias restantes");
		console.log("✓ Cooldown OK");
	} finally {
		db.dbGet = origDbGet;
		db.dbRun = origDbRun;
		Math.random = origRandom;
	}

	console.log("\n=== TODOS OS TESTES DO XERECA PASSARAM COM SUCESSO! ===");
	process.exit(0);
}

runTests().catch((err) => {
	console.error("❌ Falha nos testes:", err);
	process.exit(1);
});
