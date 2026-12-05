// src/testing/test_admin_textos.js
// Testes da área Avisos & Textos do /admin:
// 1. NovidadesStore (data/novidades.json em arquivo temporário): publicar, expiração padrão
//    de 7 dias, listar ativas, atualizar, remover e validações.
// 2. Rotas /api/admin/textos e /api/admin/novidades (express em porta efêmera, store e
//    diretório de textos injetados — nada em data/ real é tocado).
// 3. Regras puras do painel (public/admin/areas/textos/modelo.js).

process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs").promises;
const os = require("os");
const path = require("path");
const express = require("express");
const { NovidadesStore, DEFAULT_DAYS, DAY_MS } = require("../services/NovidadesStore");
const {
	registerTextosRoutes,
	sanitizeTextosName,
	listTextos
} = require("../BotAPI/routes/textosRoutes");

const DAY = 24 * 60 * 60 * 1000;

async function testStore(tmp) {
	console.log("1. NovidadesStore…");
	const file = path.join(tmp, "novidades.json");
	const store = new NovidadesStore({ file });

	// Vazio no começo
	assert.deepStrictEqual(await store.listAll(), []);
	assert.deepStrictEqual(await store.listActive(), []);

	// Publica com o padrão de 7 dias
	const antes = Date.now();
	const a = await store.create({ text: "🔥 *Novos*:\n- _!bicho_: Jogo do *bixo*" });
	assert.strictEqual(a.id, 1);
	assert.ok(
		a.expiresAt >= antes + (DEFAULT_DAYS - 0.01) * DAY &&
			a.expiresAt <= Date.now() + (DEFAULT_DAYS + 0.01) * DAY,
		"padrão de 7 dias"
	);
	const b = await store.create({ text: "- _!sugestao_: Sugira melhorias", days: 2 });
	assert.strictEqual(b.id, 2);
	assert.ok(Math.abs(b.expiresAt - (Date.now() + 2 * DAY)) < 60000, "dias=2");

	// Expiração explícita
	const alvo = Date.now() + 3 * 60 * 60000;
	const c = await store.create({ text: "curta", expiresAt: alvo });
	assert.strictEqual(c.expiresAt, alvo);

	// listActive respeita a expiração
	const ativas = await store.listActive();
	assert.deepStrictEqual(
		ativas.map((n) => n.id),
		[1, 2, 3]
	);
	const expiradaFake = await store.create({ text: "velha", expiresAt: Date.now() + 50 });
	await new Promise((r) => setTimeout(r, 80));
	assert.ok(
		!(await store.listActive()).some((n) => n.id === expiradaFake.id),
		"expirada sai do menu"
	);

	// Validações
	await assert.rejects(() => store.create({ text: "   " }), /obrigat/i);
	await assert.rejects(() => store.create({ text: "x".repeat(2001) }), /máximo/i);
	await assert.rejects(
		() => store.create({ text: "ok", expiresAt: Date.now() - 1000 }),
		/depois de agora/i
	);
	await assert.rejects(() => store.create({ text: "ok", days: 0 }), /inteiro entre 1 e 90/i);
	await assert.rejects(() => store.create({ text: "ok", days: 500 }), /inteiro entre 1 e 90/i);

	// Atualizar: texto e prazo (prazo no passado = encerrar agora)
	const upd = await store.update(1, { text: "novo texto", expiresAt: Date.now() - 1000 });
	assert.strictEqual(upd.text, "novo texto");
	assert.ok(upd.expiresAt < Date.now());
	assert.strictEqual(await store.update(999, { text: "nada" }), null, "id inexistente → null");

	// Remover
	assert.strictEqual(await store.remove(2), true);
	assert.strictEqual(await store.remove(2), false);
	assert.strictEqual((await store.listAll()).length, 3);

	// Persistência: relê do arquivo
	const store2 = new NovidadesStore({ file });
	const raw = JSON.parse(await fs.readFile(file, "utf8"));
	assert.ok(Array.isArray(raw) && raw.some((n) => n.id === 1));

	// Arquivo corrompido não é sobrescrito em silêncio
	await fs.writeFile(file, "{ isso não é json", "utf8");
	await assert.rejects(() => store2.listAll(), /Falha ao ler/);

	console.log("✓ NovidadesStore (publicar, 7 dias padrão, expiração, validação, update, remove).");
}

async function testRotas(tmp) {
	console.log("2. Rotas /api/admin/textos e /api/admin/novidades…");
	const dir = path.join(tmp, "textos");
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, "cmd_header.txt"), "# header real", "utf8");
	await fs.writeFile(path.join(dir, "so_exemplo.example.txt"), "# só exemplo", "utf8");

	const app = express();
	app.use(express.json({ limit: "1mb" }));
	const apiStub = {
		app,
		authenticateBasic: (req, res, next) => {
			req.user = { username: "teste" };
			next();
		},
		strictLimiter: (req, res, next) => next(),
		logger: { error: () => {}, info: () => {}, warn: () => {} }
	};
	registerTextosRoutes(apiStub, {
		store: new NovidadesStore({ file: path.join(tmp, "novidades-teste.json") }),
		textosDir: dir
	});
	app.use((err, req, res, next) => {
		res.status(500).json({ status: "error", message: err.message });
	});

	const server = app.listen(0);
	await new Promise((r) => server.once("listening", r));
	const base = `http://127.0.0.1:${server.address().port}`;
	// Igual ao send() do painel: toda escrita vai com Content-Type application/json, mesmo sem corpo.
	const json = (method, url, body) =>
		fetch(base + url, {
			method,
			headers:
				method === "GET"
					? { Accept: "application/json" }
					: { Accept: "application/json", "Content-Type": "application/json" },
			body: method === "GET" || body === undefined ? undefined : JSON.stringify(body)
		}).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));

	try {
		// Listagem
		const list = await json("GET", "/api/admin/textos");
		assert.strictEqual(list.status, 200);
		assert.deepStrictEqual(
			list.body.files.map((f) => f.name),
			["cmd_header", "so_exemplo"]
		);
		assert.ok(list.body.files.find((f) => f.name === "cmd_header").hasExample === false);
		assert.ok(list.body.files.find((f) => f.name === "so_exemplo").hasExample === true);

		// Leitura com fallback para o exemplo (mesma ordem do readTexto)
		const real = await json("GET", "/api/admin/textos/cmd_header");
		assert.strictEqual(real.body.content, "# header real");
		assert.strictEqual(real.body.fromExample, false);
		const soExemplo = await json("GET", "/api/admin/textos/so_exemplo");
		assert.strictEqual(soExemplo.body.fromExample, true);
		const exemplo = await json("GET", "/api/admin/textos/so_exemplo?example=1");
		assert.strictEqual(exemplo.body.content, "# só exemplo");
		const semNada = await json("GET", "/api/admin/textos/nada_aqui");
		assert.strictEqual(semNada.status, 404);

		// Nomes inseguros
		const traversal = await json("GET", "/api/admin/textos/..%2F..%2Fetc");
		assert.strictEqual(traversal.status, 400);

		// Escrita
		const salvo = await json("PUT", "/api/admin/textos/novo_texto", { content: "novo conteúdo" });
		assert.strictEqual(salvo.status, 200);
		assert.strictEqual(
			await fs.readFile(path.join(dir, "novo_texto.txt"), "utf8"),
			"novo conteúdo"
		);
		const semContent = await json("PUT", "/api/admin/textos/novo_texto", {});
		assert.strictEqual(semContent.status, 400);
		const semJson = await fetch(base + "/api/admin/textos/novo_texto", {
			method: "PUT",
			headers: { "Content-Type": "text/plain" },
			body: "x"
		});
		assert.strictEqual(semJson.status, 415, "escrita sem JSON leva 415");

		// Novidades via API
		const criada = await json("POST", "/api/admin/novidades", { text: "- _!bicho_: aposte" });
		assert.strictEqual(criada.status, 201);
		assert.ok(criada.body.novidade.expiresAt - Date.now() > 6.9 * DAY, "padrão 7 dias pela API");
		const lista = await json("GET", "/api/admin/novidades");
		assert.strictEqual(lista.body.novidades.length, 1);
		const editada = await json("PUT", `/api/admin/novidades/${criada.body.novidade.id}`, {
			text: "editado"
		});
		assert.strictEqual(editada.body.novidade.text, "editado");
		const invalida = await json("POST", "/api/admin/novidades", { text: "" });
		assert.strictEqual(invalida.status, 400);
		const apagada = await json("DELETE", `/api/admin/novidades/${criada.body.novidade.id}`);
		assert.strictEqual(apagada.status, 200);
		const soma = await json("DELETE", "/api/admin/novidades/9999");
		assert.strictEqual(soma.status, 404);
		const semCorpo = await json("PUT", "/api/admin/novidades/1", {});
		assert.strictEqual(semCorpo.status, 400);

		console.log(
			"✓ rotas (lista, leitura com fallback, validação de nome, escrita 415, CRUD de novidades)."
		);
	} finally {
		server.close();
	}
}

async function testModelo() {
	console.log("3. Regras puras do painel (areas/textos/modelo.js)…");
	const { pathToFileURL } = require("url");
	const m = await import(
		pathToFileURL(path.join(__dirname, "../../public/admin/areas/textos/modelo.js")).href
	);
	const inst = await import(
		pathToFileURL(path.join(__dirname, "../../public/admin/areas/instancias/modelo.js")).href
	);
	const local = (ts) => inst.toDatetimeLocal(ts); // datetime-local no fuso do processo
	const now = Date.now();
	let v = m.validateNovidade("", "", now);
	assert.ok(v.error && v.field === "text", "texto vazio");
	v = m.validateNovidade("x".repeat(2001), "", now);
	assert.ok(v.error && /máximo/.test(v.error), "limite de tamanho");
	v = m.validateNovidade("ok", "", now);
	assert.ok(v.error && v.field === "expires", "sem expiração");
	v = m.validateNovidade("ok", local(now - 10 * 60000), now);
	assert.ok(v.error && v.field === "expires", "expiração no passado");
	v = m.validateNovidade("ok", local(now + 7 * 3600 * 1000), now);
	assert.ok(Number.isFinite(v.expiresAt) && v.expiresAt > now, "válida devolve expiresAt");

	assert.strictEqual(m.novidadeState({ expiresAt: now + 1000 }, now), "ativa");
	assert.strictEqual(m.novidadeState({ expiresAt: now - 1000 }, now), "expirada");
	assert.deepStrictEqual(
		m.textoTabs([{ name: "cmd_header" }, { name: "ajuda" }]).map((t) => t.id),
		["txt-cmd_header", "txt-ajuda"]
	);
	assert.deepStrictEqual(m.textoTabs(null), []);

	// Sanitização de nome compartilhada com a rota
	assert.strictEqual(sanitizeTextosName("cmd_header"), "cmd_header");
	assert.strictEqual(sanitizeTextosName("cmd_header.txt"), "cmd_header");
	assert.strictEqual(sanitizeTextosName("cmd_header.example.txt"), "cmd_header");
	assert.strictEqual(sanitizeTextosName("../segredo"), null);
	assert.strictEqual(sanitizeTextosName("a/b"), null);
	assert.strictEqual(sanitizeTextosName(""), null);

	// listTextos com exemplo
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ravena-textos-"));
	await fs.writeFile(path.join(tmp, "b.txt"), "b", "utf8");
	await fs.writeFile(path.join(tmp, "a.example.txt"), "a", "utf8");
	await fs.writeFile(path.join(tmp, "lixo.json"), "{}", "utf8");
	const nomes = (await listTextos(tmp)).map((f) => f.name);
	assert.deepStrictEqual(nomes, ["a", "b"]);
	await fs.rm(tmp, { recursive: true, force: true });

	console.log("✓ modelo do painel e sanitização de nome.");
}

async function main() {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ravena-admin-textos-"));
	try {
		await testStore(tmp);
		await testRotas(tmp);
		await testModelo();
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
	console.log("=== Todos os testes de Avisos & Textos passaram ===");
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
