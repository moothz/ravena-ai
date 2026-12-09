const assert = require("assert");
const {
	normalizarNome,
	traduzirTipos,
	capitalizar,
	formatarAltura,
	formatarPeso,
	formatarNumeroPokedex,
	montarMensagemPokedex,
	fetchPokemon,
	TIPOS_PT
} = require("../functions/PokedexCommands");

// Pokemon fake no formato da PokéAPI (sem rede)
const PIKACHU_FAKE = {
	id: 25,
	name: "pikachu",
	height: 4,
	weight: 60,
	types: [{ type: { name: "electric" } }],
	abilities: [
		{ ability: { name: "static" }, is_hidden: false },
		{ ability: { name: "lightning-rod" }, is_hidden: true }
	],
	sprites: {
		other: { "official-artwork": { front_default: "https://example.com/pikachu.png" } },
		front_default: "https://example.com/pikachu-front.png"
	}
};

async function runTests() {
	console.log("--- Starting pokedexCommands tests ---");

	// 1. normalizarNome
	assert.strictEqual(normalizarNome("Pikachu"), "pikachu");
	assert.strictEqual(normalizarNome("Mr. Mime"), "mr-mime");
	assert.strictEqual(normalizarNome("Farfetch'd"), "farfetchd");
	assert.strictEqual(normalizarNome("Zapdos"), "zapdos");
	assert.strictEqual(normalizarNome("  Pikachu  "), "pikachu");
	assert.strictEqual(normalizarNome(null), "");

	// 2. traduzirTipos: PT-BR + emoji
	const tipos = traduzirTipos([{ type: { name: "electric" } }, { type: { name: "fairy" } }]);
	assert.deepStrictEqual(tipos, ["⚡ Elétrico", "✨ Fada"]);

	// 3. traduzirTipos: todos os 18 tipos têm tradução
	const esperado18 = [
		"normal",
		"fire",
		"water",
		"electric",
		"grass",
		"ice",
		"fighting",
		"poison",
		"ground",
		"flying",
		"psychic",
		"bug",
		"rock",
		"ghost",
		"dragon",
		"dark",
		"steel",
		"fairy"
	];
	for (const t of esperado18) {
		assert.ok(TIPOS_PT[t], `Tipo ${t} sem tradução`);
	}
	assert.deepStrictEqual(traduzirTipos(null), []);
	assert.deepStrictEqual(traduzirTipos([{ type: { name: "desconhecido" } }]), ["❔ desconhecido"]);

	// 4. capitalizar
	assert.strictEqual(capitalizar("pikachu"), "Pikachu");
	assert.strictEqual(capitalizar("mr-mime"), "Mr-mime");
	assert.strictEqual(capitalizar(""), "");

	// 5. formatadores numéricos (decímetros → m, hectogramas → kg)
	assert.strictEqual(formatarAltura(4), "0,4 m");
	assert.strictEqual(formatarAltura(22), "2,2 m");
	assert.strictEqual(formatarAltura(undefined), "?");
	assert.strictEqual(formatarPeso(60), "6,0 kg");
	assert.strictEqual(formatarPeso(6000), "600,0 kg");
	assert.strictEqual(formatarPeso(null), "?");
	assert.strictEqual(formatarNumeroPokedex(25), "#0025");
	assert.strictEqual(formatarNumeroPokedex(1025), "#1025");

	// 6. montarMensagemPokedex: ficha completa
	const msg = montarMensagemPokedex(PIKACHU_FAKE);
	assert.ok(msg.includes("Pikachu #0025"), "Deve ter nome e número");
	assert.ok(msg.includes("⚡ Elétrico"), "Deve traduzir o tipo");
	assert.ok(msg.includes("0,4 m"), "Deve formatar altura em metros");
	assert.ok(msg.includes("6,0 kg"), "Deve formatar peso em kg");
	assert.ok(msg.includes("Static"), "Deve listar habilidade");
	assert.ok(msg.includes("Lightning rod (oculta)"), "Deve marcar habilidade oculta");
	assert.ok(!msg.includes("aleatório"), "Ficha normal sem marca de aleatório");

	// 7. montarMensagemPokedex: modo aleatório
	const msgRandom = montarMensagemPokedex(PIKACHU_FAKE, true);
	assert.ok(msgRandom.includes("Pokémon aleatório"), "Título de sorteio");

	// 8. montarMensagemPokedex: pokemon incompleto não quebra e ignora habilidade sem nome
	const msgVazia = montarMensagemPokedex({
		abilities: [{ ability: { name: "" }, is_hidden: true }]
	});
	assert.ok(msgVazia.includes("?"), "Campos faltantes viram ?");
	assert.ok(!msgVazia.includes("(oculta)"), "Habilidade sem nome não deve aparecer");

	// 9. fetchPokemon: consultas vazias ou id <= 0 retornam null sem chamar a API
	assert.strictEqual(await fetchPokemon(""), null);
	assert.strictEqual(await fetchPokemon("   "), null);
	assert.strictEqual(await fetchPokemon(0), null);
	assert.strictEqual(await fetchPokemon("000"), null);

	console.log("--- pokedexCommands tests: OK ---");
	process.exit(0);
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
