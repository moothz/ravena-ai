const assert = require("assert");
const {
	parseFipeQuery,
	parsePreco,
	parseReferencia,
	formatarPreco,
	formatarVariacao,
	calcularComparacoes,
	montarMensagemFipe
} = require("../functions/FipeCommands");

async function runTests() {
	console.log("--- Starting fipeCommands tests ---");

	// 1. parseFipeQuery: consulta simples com ano
	const q1 = parseFipeQuery("palio 2005");
	assert.deepStrictEqual(q1.termos, ["palio"], "Deve extrair apenas o termo de modelo");
	assert.strictEqual(q1.ano, 2005, "Deve extrair o ano");
	assert.strictEqual(q1.combustivel, null, "Sem combustível na consulta");

	// 2. parseFipeQuery: consulta específica com versão e combustível
	const q2 = parseFipeQuery("palio elx 2005 fire 1.0 gasolina");
	assert.deepStrictEqual(
		q2.termos,
		["palio", "elx", "fire", "1.0"],
		"Termos restantes viram modelo"
	);
	assert.strictEqual(q2.ano, 2005);
	assert.strictEqual(q2.combustivel, "gasolina", "Combustível extraído");

	// 3. parseFipeQuery: flex e álcool
	assert.strictEqual(parseFipeQuery("palio weekend flex 2010").combustivel, "flex");
	assert.strictEqual(parseFipeQuery("unoalive 2015 etanol").combustivel, "alcool");
	assert.strictEqual(parseFipeQuery("hilux diesel 2020").combustivel, "diesel");

	// 4. parseFipeQuery: sem ano nem combustível
	const q4 = parseFipeQuery("volvo s60 t5 dynamic");
	assert.deepStrictEqual(q4.termos, ["volvo", "s60", "t5", "dynamic"]);
	assert.strictEqual(q4.ano, null);
	assert.strictEqual(q4.combustivel, null);

	// 5. parsePreco
	assert.strictEqual(parsePreco("R$ 15.804,00"), 15804, "Preco com milhar e centavos");
	assert.strictEqual(parsePreco("R$ 999,90"), 999.9);
	assert.strictEqual(parsePreco(null), null);
	assert.strictEqual(parsePreco("abc"), null);

	// 6. parseReferencia
	const ref = parseReferencia("dezembro de 2026");
	assert.strictEqual(ref.monthKey, "2026-12");
	assert.strictEqual(ref.short, "dez/26");
	assert.strictEqual(parseReferencia("inexistente").monthKey, null);

	// 7. formatarPreco e formatarVariacao
	assert.strictEqual(formatarPreco(15804), "R$ 15.804,00");
	assert.strictEqual(formatarVariacao(101, 100), "+1,0%");
	assert.strictEqual(formatarVariacao(97, 100), "-3,0%");
	assert.strictEqual(formatarVariacao(100, 0), null, "Divisão por zero vira null");

	// 8. calcularComparacoes: 1 mês e ano passado
	const historico = [
		{ monthKey: "2027-01", short: "jan/27", priceNum: 105 },
		{ monthKey: "2026-12", short: "dez/26", priceNum: 100 },
		{ monthKey: "2026-11", short: "nov/26", priceNum: 98 },
		{ monthKey: "2026-01", short: "jan/26", priceNum: 90 }
	];
	const comps = calcularComparacoes(historico);
	assert.strictEqual(comps.var1m, "+5,0%", "Variação vs mês anterior");
	assert.strictEqual(comps.varAno, "+16,7%", "Variação vs mesmo mês do ano passado");
	assert.strictEqual(comps.refAno, "jan/26");

	// 9. calcularComparacoes: sem base anual
	const compsSemAno = calcularComparacoes([
		{ monthKey: "2027-01", short: "jan/27", priceNum: 105 },
		{ monthKey: "2026-12", short: "dez/26", priceNum: 100 }
	]);
	assert.strictEqual(compsSemAno.varAno, null, "Sem base do ano passado");

	// 10. montarMensagemFipe: sem resultados
	const vazio = montarMensagemFipe("ferrari testoss", []);
	assert.ok(vazio.includes("Nenhum veículo encontrado"), "Mensagem de vazio");

	// 11. montarMensagemFipe: com resultados e histórico
	const msg = montarMensagemFipe("palio elx 2005", [
		{
			marca: "Fiat",
			modelo: "Palio ELX 1.0 Fire Flex 8V 4p",
			ano: 2005,
			combustivel: "Flex",
			codeFipe: "003445-3",
			preco: "R$ 25.000,00",
			referencia: "janeiro de 2027",
			historico,
			comparacoes: comps
		}
	]);
	assert.ok(msg.includes("Fiat Palio ELX 1.0 Fire Flex 8V 4p"), "Modelo na mensagem");
	assert.ok(msg.includes("R$ 25.000,00"), "Preço na mensagem");
	assert.ok(msg.includes("003445-3"), "Código FIPE na mensagem");
	assert.ok(msg.includes("dez/26 R$ 100,00"), "Histórico mensal na mensagem");
	assert.ok(msg.includes("1 mês: +5,0%"), "Variação mensal na mensagem");
	assert.ok(msg.includes("vs jan/26: +16,7%"), "Variação anual na mensagem");

	console.log("--- fipeCommands tests passed ---");
}

runTests()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
