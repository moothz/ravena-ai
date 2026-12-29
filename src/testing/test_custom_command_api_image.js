process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const axios = require("axios").default;
const FakeBot = require("./FakeBot");
const CommandHandler = require("../CommandHandler");
const { msgTexto } = require("./helpers");
const {
	MAX_IMAGE_BYTES,
	SafeHttpError,
	isPrivateOrReservedIp,
	validatePublicUrl,
	createSafeDnsLookup
} = require("../utils/SafeHttpClient");

const SAMPLE_PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
	"hex"
);
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SAMPLE_WEBP = Buffer.from("52494646100000005745425056503820", "hex");
const SAMPLE_GIF = Buffer.from("4749463839610100010080000000ff", "hex");
const SAMPLE_MP4 = Buffer.from([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d
]);
const SAMPLE_MP3 = Buffer.from("49443304000000000021654e", "hex");

async function runTests() {
	console.log("--- Iniciando testes de variáveis de imagem por URL e API ---");

	// 1. Testes unitários dos guards de IP / URL / DNS (SSRF)
	const blockedIps = [
		"0.0.0.0",
		"10.0.0.1",
		"100.64.0.1",
		"127.0.0.1",
		"127.255.255.254",
		"169.254.169.254",
		"172.16.0.1",
		"172.31.255.255",
		"192.168.0.1",
		"192.0.2.1",
		"224.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.5",
		"::ffff:169.254.169.254",
		"fc00::1",
		"fd12:3456:789a::1",
		"fe80::1",
		"ff02::1",
		"64:ff9b::127.0.0.1",
		"2001:db8::1",
		"2002:7f00:0001::1"
	];
	for (const ip of blockedIps) {
		assert.strictEqual(
			isPrivateOrReservedIp(ip),
			true,
			`IP privado/reservado deve bloquear: ${ip}`
		);
	}

	const allowedIps = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"];
	for (const ip of allowedIps) {
		assert.strictEqual(isPrivateOrReservedIp(ip), false, `IP público deve ser permitido: ${ip}`);
	}

	for (const badUrl of [
		"",
		"not-a-url",
		"file:///etc/passwd",
		"ftp://example.com/card.png",
		"javascript:alert(1)",
		"http://localhost/card.png",
		"http://sub.localhost/card.png",
		"http://127.0.0.1/card.png",
		"http://10.0.0.5/card.png",
		"http://172.18.0.2/card.png",
		"http://192.168.1.10/card.png",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]/card.png",
		"http://[::ffff:127.0.0.1]/card.png",
		"http://[fc00::1]/card.png",
		"http://[fe80::1]/card.png",
		"http://service.internal/card.png",
		"http://printer.local/card.png"
	]) {
		assert.throws(
			() => validatePublicUrl(badUrl),
			(err) => err instanceof SafeHttpError,
			`URL deve ser rejeitada: ${badUrl}`
		);
	}

	// Teste do lookup DNS seguro (bloqueia DNS que resolve para IP privado ou misto)
	const lookupPrivate = createSafeDnsLookup((host, opts, cb) => {
		cb(null, [{ address: "127.0.0.1", family: 4 }]);
	});
	await assert.rejects(
		() =>
			new Promise((resolve, reject) =>
				lookupPrivate("rebind.example.com", { all: false }, (err, addr) =>
					err ? reject(err) : resolve(addr)
				)
			),
		(err) => err instanceof SafeHttpError && err.code === "SSRF_BLOCKED"
	);

	const lookupMixed = createSafeDnsLookup((host, opts, cb) => {
		cb(null, [
			{ address: "93.184.216.34", family: 4 },
			{ address: "169.254.169.254", family: 4 }
		]);
	});
	await assert.rejects(
		() =>
			new Promise((resolve, reject) =>
				lookupMixed("mixed.example.com", { all: true }, (err, list) =>
					err ? reject(err) : resolve(list)
				)
			),
		(err) => err instanceof SafeHttpError && err.code === "SSRF_BLOCKED"
	);

	const lookupPublic = createSafeDnsLookup((host, opts, cb) => {
		cb(null, [{ address: "93.184.216.34", family: 4 }]);
	});
	const resolvedPublic = await new Promise((resolve, reject) =>
		lookupPublic("cdn.example.com", { all: false }, (err, addr, family) =>
			err ? reject(err) : resolve({ addr, family })
		)
	);
	assert.deepStrictEqual(resolvedPublic, { addr: "93.184.216.34", family: 4 });
	console.log("OK: guards de SSRF (IPv4, IPv6, hostnames internos, protocolos e DNS lookup)");

	// 2. Testes integrados com CustomVariableProcessor + CommandHandler + FakeBot
	const originalGet = axios.get;
	const originalPost = axios.post;
	const calls = [];

	const routeHandler = async (method, url, data, config) => {
		calls.push({ method, url, data, headers: config?.headers, config });

		// Endpoint GET direto de imagem PNG
		if (method === "GET" && url.startsWith("https://cards.example.com/profile")) {
			return {
				status: 200,
				headers: { "content-type": "image/png; charset=binary" },
				data: SAMPLE_PNG
			};
		}

		// Endpoint GET retornando URL em text/plain
		if (method === "GET" && url === "https://api.example.com/plain-card-link") {
			return {
				status: 200,
				headers: { "content-type": "text/plain; charset=utf-8" },
				data: Buffer.from("https://cards.example.com/profile?from=plain\n", "utf8")
			};
		}

		// Endpoint POST retornando imagem JPEG diretamente
		if (method === "POST" && url === "https://api.example.com/render-card") {
			return {
				status: 200,
				headers: { "content-type": "image/jpeg" },
				data: SAMPLE_JPEG
			};
		}

		// Endpoint FORM retornando imagem WebP diretamente
		if (method === "POST" && url === "https://api.example.com/form-card") {
			return {
				status: 200,
				headers: { "content-type": "image/webp" },
				data: SAMPLE_WEBP
			};
		}

		// Endpoint GET direto de GIF animado
		if (method === "GET" && url === "https://media.example.com/anim.gif") {
			return {
				status: 200,
				headers: { "content-type": "image/gif" },
				data: SAMPLE_GIF
			};
		}

		// Endpoint GET direto de vídeo MP4
		if (method === "GET" && url === "https://media.example.com/clip.mp4") {
			return {
				status: 200,
				headers: { "content-type": "video/mp4" },
				data: SAMPLE_MP4
			};
		}

		// Endpoint GET direto de áudio MP3
		if (method === "GET" && url === "https://media.example.com/sound.mp3") {
			return {
				status: 200,
				headers: { "content-type": "audio/mpeg" },
				data: SAMPLE_MP3
			};
		}

		// Endpoint JSON (GET ou POST) para ${IMG#...} e {API#...#IMAGE#url\n...}
		if (url.startsWith("https://api.example.com/rank")) {
			return {
				status: 200,
				headers: { "content-type": "application/json" },
				data: {
					dados: {
						jogador: "JogadorTeste",
						elo: "Diamante II",
						card: {
							imagemUrl: "https://cards.example.com/profile?id=42"
						},
						numero: 123,
						vazio: "   ",
						ssrfUrl: "http://127.0.0.1/segredo.png",
						urlInvalida: "nao-eh-uma-url",
						videoUrl: "https://media.example.com/clip.mp4",
						audioUrl: "https://media.example.com/sound.mp3"
					},
					resultados: [{ imagem: "https://cards.example.com/profile?idx=0" }]
				}
			};
		}

		// Endpoint TEXT que retorna URL da imagem para {img-{API#GET#TEXT#...}}
		if (method === "GET" && url === "https://api.example.com/card-url-text") {
			return {
				status: 200,
				headers: { "content-type": "text/plain" },
				data: "https://cards.example.com/profile?name=arg1literal"
			};
		}

		// Redirect público cross-origin -> deve remover Authorization e baixar imagem
		if (method === "GET" && url === "https://redirect.example.com/public") {
			return {
				status: 302,
				headers: { location: "https://cards.example.com/profile?redirected=1" },
				data: Buffer.alloc(0)
			};
		}

		// Redirect para IP privado (SSRF via redirect)
		if (method === "GET" && url === "https://redirect.example.com/to-metadata") {
			return {
				status: 302,
				headers: { location: "http://169.254.169.254/latest/meta-data/" },
				data: Buffer.alloc(0)
			};
		}

		// Loop infinito de redirects
		if (method === "GET" && url === "https://redirect.example.com/loop") {
			return {
				status: 302,
				headers: { location: "https://redirect.example.com/loop" },
				data: Buffer.alloc(0)
			};
		}

		// Content-Type inválido (HTML / SVG / JSON)
		if (method === "GET" && url === "https://bad.example.com/html") {
			return {
				status: 200,
				headers: { "content-type": "text/html" },
				data: Buffer.from("<html><body>erro</body></html>")
			};
		}
		if (method === "GET" && url === "https://bad.example.com/svg") {
			return {
				status: 200,
				headers: { "content-type": "image/svg+xml" },
				data: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")
			};
		}
		if (method === "GET" && url === "https://bad.example.com/spoofed-png") {
			return {
				status: 200,
				headers: { "content-type": "image/png" },
				data: Buffer.from("<html>nao sou png</html>")
			};
		}

		// Imagem acima do tamanho máximo (Content-Length declarado e buffer real sem Content-Length)
		if (method === "GET" && url === "https://bad.example.com/huge-header") {
			return {
				status: 200,
				headers: {
					"content-type": "image/png",
					"content-length": String(MAX_IMAGE_BYTES + 1)
				},
				data: SAMPLE_PNG
			};
		}
		if (method === "GET" && url === "https://bad.example.com/huge-body") {
			return {
				status: 200,
				headers: { "content-type": "image/png" },
				data: Buffer.alloc(MAX_IMAGE_BYTES + 1)
			};
		}

		// Timeout simulado
		if (method === "GET" && url === "https://slow.example.com/timeout.png") {
			const err = new Error("timeout of 10000ms exceeded");
			err.code = "ECONNABORTED";
			throw err;
		}

		throw new Error(`Rota não mockada: ${method} ${url}`);
	};

	axios.get = (url, config) => routeHandler("GET", url, undefined, config);
	axios.post = (url, data, config) => routeHandler("POST", url, data, config);

	try {
		const bot = new FakeBot({ id: "teste-api-img", grupoLogs: "120363000000000099@g.us" });
		const handler = new CommandHandler();
		handler.cmdDebounceTime = 0;

		const group = { id: "120363000000000099@g.us", prefix: "!", name: "Grupo Teste" };
		const message = msgTexto("!rankwr JogadorTeste", {
			group: group.id,
			author: "5511999990001@s.whatsapp.net",
			authorName: "Ana"
		});
		const command = { startsWith: "rankwr", count: 1, active: true };
		const run = (text, args = ["JogadorTeste", "BR1"]) =>
			handler.processCustomCommandResponse(bot, message, text, command, group, args);

		// 2.1 {API#GET#IMAGE#url} com arg1, header e legenda
		const getRes = await run(
			"Card de {pessoa}:\n{API#GET#IMAGE#https://cards.example.com/profile?nick=arg1#HEADER#Authorization=Bearer%20tok123}"
		);
		assert.strictEqual(getRes.content.isMessageMedia, true);
		assert.strictEqual(getRes.content.mimetype, "image/png");
		assert.strictEqual(getRes.content.data, SAMPLE_PNG.toString("base64"));
		assert.strictEqual(getRes.options.caption, "Card de Ana:");
		assert.strictEqual(calls.at(-1).method, "GET");
		assert.strictEqual(calls.at(-1).url, "https://cards.example.com/profile?nick=JogadorTeste");
		assert.strictEqual(calls.at(-1).headers.authorization, "Bearer tok123");
		assert.strictEqual(calls.at(-1).config.proxy, false);
		console.log("OK: {API#GET#IMAGE#url} com args, header e legenda");

		// 2.2 {API#GET#IMAGE#url} quando endpoint devolve link da imagem em text/plain (sem vazar Authorization)
		const plainRes = await run(
			"{API#GET#IMAGE#https://api.example.com/plain-card-link#HEADER#Authorization=Secret}"
		);
		assert.strictEqual(plainRes.content.isMessageMedia, true);
		assert.strictEqual(plainRes.content.mimetype, "image/png");
		assert.strictEqual(calls.at(-1).url, "https://cards.example.com/profile?from=plain");
		assert.strictEqual(calls.at(-1).headers.authorization, undefined);
		console.log("OK: {API#GET#IMAGE#url} com link text/plain e isolamento de headers");

		// 2.3 {API#POST#IMAGE#url?param=arg1}
		const postRes = await run(
			"{API#POST#IMAGE#https://api.example.com/render-card?nick=arg1&regiao=arg2}"
		);
		assert.strictEqual(postRes.content.isMessageMedia, true);
		assert.strictEqual(postRes.content.mimetype, "image/jpeg");
		assert.strictEqual(postRes.content.data, SAMPLE_JPEG.toString("base64"));
		assert.strictEqual(calls.at(-1).method, "POST");
		assert.deepStrictEqual(calls.at(-1).data, { nick: "JogadorTeste", regiao: "BR1" });
		console.log("OK: {API#POST#IMAGE#url?param=arg1} envia JSON e retorna imagem");

		// 2.4 {API#FORM#IMAGE#url?param=arg1}
		const formRes = await run("{API#FORM#IMAGE#https://api.example.com/form-card?nick=arg1}");
		assert.strictEqual(formRes.content.isMessageMedia, true);
		assert.strictEqual(formRes.content.mimetype, "image/webp");
		assert.strictEqual(formRes.content.data, SAMPLE_WEBP.toString("base64"));
		assert.strictEqual(calls.at(-1).data.get("nick"), "JogadorTeste");
		assert.strictEqual(calls.at(-1).headers["content-type"], "application/x-www-form-urlencoded");
		console.log("OK: {API#FORM#IMAGE#url?param=arg1} envia form-urlencoded e retorna imagem");

		// 2.5 ${IMG#caminho.pontilhado} dentro de {API#GET#JSON#...} com legenda e caminho aninhado
		const jsonImgRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\n🏆 [dados.jogador] — [dados.elo]\n${IMG#dados.card.imagemUrl}}"
		);
		assert.strictEqual(jsonImgRes.content.isMessageMedia, true);
		assert.strictEqual(jsonImgRes.content.mimetype, "image/png");
		assert.strictEqual(jsonImgRes.options.caption, "🏆 JogadorTeste — Diamante II");
		console.log(
			"OK: ${IMG#dados.card.imagemUrl} em {API#GET#JSON#...} com caminho aninhado e legenda"
		);

		// 2.6 ${IMG#...} com índice de array e método POST
		const postJsonImgRes = await run(
			"{API#POST#JSON#https://api.example.com/rank?nick=arg1\n${IMG#resultados.0.imagem}}"
		);
		assert.strictEqual(postJsonImgRes.content.isMessageMedia, true);
		assert.strictEqual(postJsonImgRes.content.mimetype, "image/png");
		assert.strictEqual(postJsonImgRes.options.caption, undefined);
		assert.strictEqual(calls.at(-2).method, "POST");
		assert.deepStrictEqual(calls.at(-2).data, { nick: "JogadorTeste" });
		console.log("OK: ${IMG#resultados.0.imagem} em {API#POST#JSON#...}");

		// 2.7 {API#GET#IMAGE#url\n[dados.card.imagemUrl]} (forma multi-linha, com e sem legenda)
		const multiLineImgRes = await run(
			"{API#GET#IMAGE#https://api.example.com/rank?nick=arg1\n[dados.card.imagemUrl]}"
		);
		assert.strictEqual(multiLineImgRes.content.isMessageMedia, true);
		assert.strictEqual(multiLineImgRes.content.mimetype, "image/png");

		const multiLineCaptionImgRes = await run(
			"{API#GET#IMAGE#https://api.example.com/rank?nick=arg1\nJogador: [dados.jogador]\n[dados.card.imagemUrl]}"
		);
		assert.strictEqual(multiLineCaptionImgRes.content.isMessageMedia, true);
		assert.strictEqual(multiLineCaptionImgRes.options.caption, "Jogador: JogadorTeste");
		console.log("OK: {API#GET#IMAGE#url\\n[caminho]} multi-linha com e sem legenda");

		// 2.8 ${IMG#caminho.inexistente}: erro gracioso sem quebrar o comando e preservando texto
		const missingPathRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\nJogador: [dados.jogador]\n${IMG#dados.naoExiste.url}}"
		);
		assert.strictEqual(typeof missingPathRes.content, "string");
		assert.ok(missingPathRes.content.includes("Jogador: JogadorTeste"), missingPathRes.content);
		assert.ok(missingPathRes.content.includes("[imagem indisponível]"), missingPathRes.content);

		// Valor não-string / vazio / tentativa de prototype traversal
		const nonStringPathRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\n${IMG#dados.numero} ${IMG#dados.vazio} ${IMG#__proto__.toString}}"
		);
		assert.strictEqual(typeof nonStringPathRes.content, "string");
		assert.ok(nonStringPathRes.content.includes("[imagem indisponível]"), nonStringPathRes.content);
		console.log(
			"OK: ${IMG#...} com caminho inexistente, valor inválido e __proto__ degrada graciosamente"
		);

		// 2.9 ${IMG#...} apontando para URL inválida ou IP privado (SSRF)
		const beforeSsrfCalls = calls.length;
		const ssrfJsonRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\nRank: [dados.elo]\n${IMG#dados.ssrfUrl}}"
		);
		assert.strictEqual(typeof ssrfJsonRes.content, "string");
		assert.ok(ssrfJsonRes.content.includes("Rank: Diamante II"));
		assert.ok(ssrfJsonRes.content.includes("[imagem indisponível]"));
		// Apenas 1 chamada (à API JSON pública); a URL 127.0.0.1 NÃO foi chamada
		assert.strictEqual(calls.length - beforeSsrfCalls, 1);

		const invalidJsonUrlRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\n${IMG#dados.urlInvalida}}"
		);
		assert.strictEqual(invalidJsonUrlRes.content, "[imagem indisponível]");
		console.log("OK: ${IMG#...} bloqueia SSRF e URL inválida sem quebrar comando");

		// 2.10 {img-url} direto e encadeado com {API#GET#TEXT#...}
		const directImgRes = await run(
			"Olha o card:\n{img-https://cards.example.com/profile?user=arg1}"
		);
		assert.strictEqual(directImgRes.content.isMessageMedia, true);
		assert.strictEqual(directImgRes.content.mimetype, "image/png");
		assert.strictEqual(directImgRes.options.caption, "Olha o card:");

		const composedImgRes = await run("{img-{API#GET#TEXT#https://api.example.com/card-url-text}}");
		assert.strictEqual(composedImgRes.content.isMessageMedia, true);
		// Garante que arg1 dentro da URL devolvida pela API não foi sobrescrito
		assert.strictEqual(calls.at(-1).url, "https://cards.example.com/profile?name=arg1literal");
		console.log("OK: {img-url} direto e encadeado com {API#GET#TEXT#...}");

		// 2.11 Guards de segurança em {API#GET#IMAGE#...} e {img-...}
		const beforeBlocked = calls.length;
		for (const blockedResp of [
			"{API#GET#IMAGE#http://127.0.0.1/card.png}",
			"{API#GET#IMAGE#http://169.254.169.254/latest/meta-data/}",
			"{API#GET#IMAGE#file:///etc/passwd}",
			"{API#POST#IMAGE#http://10.0.0.1/render?a=arg1}",
			"{img-http://localhost/secret.png}",
			"{img-nao-e-url}"
		]) {
			const res = await run(blockedResp);
			assert.strictEqual(res.content, "[imagem indisponível]", `Devia degradar: ${blockedResp}`);
		}
		assert.strictEqual(
			calls.length,
			beforeBlocked,
			"Nenhuma chamada HTTP devia sair para alvos bloqueados"
		);

		// Redirect público cross-origin remove Authorization e funciona
		const pubRedirRes = await run(
			"{API#GET#IMAGE#https://redirect.example.com/public#HEADER#Authorization=Segredo}"
		);
		assert.strictEqual(pubRedirRes.content.isMessageMedia, true);
		assert.strictEqual(calls.at(-1).url, "https://cards.example.com/profile?redirected=1");
		assert.strictEqual(calls.at(-1).headers.authorization, undefined);

		// Redirect para IP privado bloqueado antes de tocar no alvo
		const beforeRedirSsrf = calls.length;
		const redirSsrfRes = await run("{API#GET#IMAGE#https://redirect.example.com/to-metadata}");
		assert.strictEqual(redirSsrfRes.content, "[imagem indisponível]");
		assert.strictEqual(calls.length - beforeRedirSsrf, 1);

		// Loop de redirects, content-type não-imagem, SVG, tamanho máximo e timeout
		for (const badEndpoint of [
			"{API#GET#IMAGE#https://redirect.example.com/loop}",
			"{API#GET#IMAGE#https://bad.example.com/html}",
			"{API#GET#IMAGE#https://bad.example.com/svg}",
			"{API#GET#IMAGE#https://bad.example.com/spoofed-png}",
			"{API#GET#IMAGE#https://bad.example.com/huge-header}",
			"{API#GET#IMAGE#https://bad.example.com/huge-body}",
			"{API#GET#IMAGE#https://slow.example.com/timeout.png}"
		]) {
			const res = await run(badEndpoint);
			assert.strictEqual(res.content, "[imagem indisponível]", `Devia rejeitar: ${badEndpoint}`);
		}
		console.log("OK: redirects, content-type, SVG, tamanho máximo e timeout validados");

		// 2.13 GIF animado via {API#GET#IMAGE} + VIDEO/AUDIO diretos e wrappers ${VID#}/${AUD#}
		const gifRes = await run("{API#GET#IMAGE#https://media.example.com/anim.gif}");
		assert.strictEqual(gifRes.content.isMessageMedia, true);
		assert.strictEqual(gifRes.content.mimetype, "image/gif");
		assert.strictEqual(gifRes.content.data, SAMPLE_GIF.toString("base64"));

		const videoRes = await run("{API#GET#VIDEO#https://media.example.com/clip.mp4}");
		assert.strictEqual(videoRes.content.isMessageMedia, true);
		assert.strictEqual(videoRes.content.mimetype, "video/mp4");
		assert.strictEqual(videoRes.content.data, SAMPLE_MP4.toString("base64"));

		const audioRes = await run("{API#GET#AUDIO#https://media.example.com/sound.mp3}");
		assert.strictEqual(audioRes.content.isMessageMedia, true);
		assert.strictEqual(audioRes.content.mimetype, "audio/mpeg");
		assert.strictEqual(audioRes.content.data, SAMPLE_MP3.toString("base64"));

		const jsonVideoRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\nVídeo de [dados.jogador]\n${VID#dados.videoUrl}}"
		);
		assert.strictEqual(jsonVideoRes.content.isMessageMedia, true);
		assert.strictEqual(jsonVideoRes.content.mimetype, "video/mp4");
		assert.strictEqual(jsonVideoRes.options.caption, "Vídeo de JogadorTeste");

		const jsonAudioRes = await run(
			"{API#GET#JSON#https://api.example.com/rank?nick=arg1\n${AUD#dados.audioUrl}}"
		);
		assert.strictEqual(jsonAudioRes.content.isMessageMedia, true);
		assert.strictEqual(jsonAudioRes.content.mimetype, "audio/mpeg");

		const directVideoRes = await run("Olha o clipe:\n{vid-https://media.example.com/clip.mp4}");
		assert.strictEqual(directVideoRes.content.isMessageMedia, true);
		assert.strictEqual(directVideoRes.content.mimetype, "video/mp4");
		assert.strictEqual(directVideoRes.options.caption, "Olha o clipe:");

		const directAudioRes = await run("{aud-https://media.example.com/sound.mp3}");
		assert.strictEqual(directAudioRes.content.isMessageMedia, true);
		assert.strictEqual(directAudioRes.content.mimetype, "audio/mpeg");

		const badVideoRes = await run("{API#GET#VIDEO#https://bad.example.com/html}");
		assert.strictEqual(badVideoRes.content, "[vídeo indisponível]");
		const badAudioRes = await run("{aud-https://bad.example.com/html}");
		assert.strictEqual(badAudioRes.content, "[áudio indisponível]");
		console.log(
			"OK: GIF animado, {API#GET#VIDEO|AUDIO}, ${VID#}/${AUD#} e {vid-}/{aud-} com indisponível por kind"
		);

		// 2.12 Ponta a ponta via executeCustomCommand + FakeBot (cenário !rankwr)
		bot.resetCapture();
		handler.customCommands[group.id] = [
			{
				startsWith: "rankwr",
				responses: [
					"{API#GET#JSON#https://api.example.com/rank?player=arg1\n🎮 [dados.jogador] ([dados.elo])\n${IMG#dados.card.imagemUrl}}"
				],
				active: true
			}
		];
		await handler.executeCustomCommand(
			bot,
			message,
			handler.customCommands[group.id][0],
			["JogadorTeste"],
			group
		);
		assert.strictEqual(bot.capturedMessages.length, 1);
		assert.strictEqual(bot.capturedMessages[0].content.isMessageMedia, true);
		assert.strictEqual(bot.capturedMessages[0].content.mimetype, "image/png");
		assert.strictEqual(bot.capturedMessages[0].options.caption, "🎮 JogadorTeste (Diamante II)");
		console.log("OK: fluxo ponta a ponta !rankwr capturado pelo FakeBot");

		console.log("--- TODOS OS TESTES DE IMAGEM EM COMANDOS PERSONALIZADOS PASSARAM! ---");
	} finally {
		axios.get = originalGet;
		axios.post = originalPost;
	}
}

runTests()
	.then(() => {
		process.exit(0);
	})
	.catch((error) => {
		console.error("FALHOU:", error);
		process.exit(1);
	});
