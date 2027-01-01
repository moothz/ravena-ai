"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const Module = require("node:module");
const digest = (x) => createHash("sha256").update(x).digest("hex");
// Transport fixtures: only test the presentation contract; actual media in separate QA.
const W = Buffer.from("RIFF0000WEBPsynthetic-transport-fixture");
const O = Buffer.from("OggS" + ".".repeat(22) + "OpusHead" + ".".repeat(12));
let world;
const original = Module._load;
const log = { debug() {}, info() {}, warn() {}, error() {} };
const safeRequest = async (p) => {
	world.calls.push(p);
	if (world.httpFail) throw Error("mock network");
	const id = p.headers["idempotency-key"];
	const duplicate = world.seen.has(id);
	if (!duplicate) world.seen.add(id);
	const body = {
		texto: world.texto,
		receipt: {
			id: "demo-001",
			requestId: id,
			status: "committed",
			delivery: duplicate ? "in_flight" : "claim_granted"
		},
		presentation: { mode: "sticker-sound", assetKey: "pearl.rare" }
	};
	if (world.modify) world.modify(body);
	return { response: { data: world.asString ? JSON.stringify(body) : body, status: 200 } };
};
const storage = {
	async get(name, opts) {
		world.reads.push([name, opts]);
		if (world.audioFail && name === "sound.opus") throw Error("no audio");
		return { buffer: name === "art.webp" ? (world.webp ?? W) : (world.opus ?? O) };
	}
};
Module._load = function (s, p, m) {
	if (/\/(CommandHandler|CustomVariableProcessor)\.js$/.test(p?.filename || "")) {
		if (
			s.endsWith("CustomVariableProcessor") ||
			s.endsWith("ReceiptSticker") ||
			s.endsWith("ReturnMessage") ||
			Module.isBuiltin(s)
		)
			return original.apply(this, arguments);
		if (s.endsWith("SafeHttpClient"))
			return { safeAxiosRequest: safeRequest, DEFAULT_TIMEOUT_MS: 15000 };
		if (s.endsWith("StorageService")) return storage;
		if (s.endsWith("telemetry")) return { setAttrs() {}, withSpan: async (_n, _o, f) => f({}) };
		return {};
	}
	return original.apply(this, arguments);
};
const CommandHandler = require("../CommandHandler");
const Processor = require("../utils/CustomVariableProcessor");
const target = "https://game.example.invalid/play";
const token = (url = target) =>
	"{API#POST#JSON#" + url + "?cmd=gachapk&n=arg1\n@receipt-sticker-v1}";
const defaultRule = () => ({
	enabled: true,
	command: "gachapk",
	scope: "qa-group",
	endpoint: target,
	stickerTransportVerified: true,
	textHistoryVerified: true,
	assets: {
		"pearl.rare": {
			webp: "art.webp",
			opus: "sound.opus",
			webpSha256: digest(W),
			opusSha256: digest(O)
		}
	}
});
const call = async ({
	response = token(),
	args = ["1"],
	scope = "qa-group",
	inbound = "demo-msg-1",
	extra = {}
} = {}) => {
	const h = Object.create(CommandHandler.prototype),
		p = Object.create(Processor.prototype);
	h.logger = log;
	h.variableProcessor = p;
	p.logger = log;
	p.cache = { variables: {}, lastFetch: Date.now() };
	p.getMessageVariables = async () => ({});
	const bot = {
		sendMessage() {
			throw Error("must never dispatch from presentation");
		}
	};
	return h.processCustomCommandResponse(
		bot,
		{ group: scope, author: "demo-user", origin: { id: { _serialized: inbound } } },
		response,
		{ startsWith: "gachapk", responses: [response], ...extra },
		{ id: scope },
		args
	);
};
const reset = () => {
	world = {
		calls: [],
		reads: [],
		seen: new Set(),
		texto: "Resultado confirmado: dez entradas disponíveis no histórico."
	};
	process.env.RAVENA_RECEIPT_STICKER_RULES = JSON.stringify([defaultRule()]);
};
const live = test;
test.beforeEach(reset);
live("uma requisição de jogo, duas leituras locais e UMA ReturnMessage sonora", async () => {
	const out = await call();
	assert.equal(world.calls.length, 1);
	assert.equal(out.chatId, "qa-group");
	assert.deepEqual(
		world.reads.map((x) => x[0]),
		["art.webp", "sound.opus"]
	);
	assert.ok(
		world.reads.every((x) => x[1].groupId === "qa-group" && x[1].category === "custom-commands")
	);
	assert.ok(out.options.sendMediaAsSticker);
	assert.equal(out.content.mimetype, "image/webp");
	assert.equal(out.options.stickerAudio.data, O.toString("base64"));
	assert.equal(out.options.caption, undefined);
	assert.equal(world.calls[0].data.n, "1");
	assert.equal(world.calls[0].maxRedirects, 0);
	assert.ok(!world.calls[0].headers["idempotency-key"].includes("demo-msg"));
});
live(
	"retry após claim em voo: mesma chave, sem segunda resposta nem segundo prêmio na fixture",
	async () => {
		const a = await call(),
			b = await call();
		assert.ok(a.options.stickerAudio);
		assert.equal(b, null);
		assert.equal(world.seen.size, 1);
		assert.equal(world.reads.length, 2);
		assert.equal(
			world.calls[0].headers["idempotency-key"],
			world.calls[1].headers["idempotency-key"]
		);
	}
);
live("novas ações independentes têm chaves diferentes", async () => {
	await call();
	await call({ inbound: "demo-msg-2" });
	assert.equal(world.seen.size, 2);
});
live("multi real sem apresentação cadastrada mantém todos os slots em texto", async () => {
	world.texto = Array.from({ length: 10 }, (_, i) => "#" + (i + 1) + " DEMO").join("\n");
	world.modify = (b) => {
		b.presentation = { mode: "sticker-sound", assetKey: "multi.unknown" };
	};
	const out = await call({ args: ["10"] });
	assert.equal(out.content, world.texto);
	assert.equal(world.calls[0].data.n, "10");
	assert.equal(world.reads.length, 0);
});
live("URL https:// como assetKey nunca é dividida por ':' ou enviada para download", async () => {
	world.modify = (b) => {
		b.presentation.assetKey = "https://media.example.invalid/art.webp";
	};
	const out = await call();
	assert.equal(out.content, world.texto);
	assert.equal(world.reads.length, 0);
	assert.equal(world.calls.length, 1);
});
live("origem ou caminho do jogo não aprovados: zero POST", async () => {
	for (const u of [
		"https://other.example.invalid/play",
		"https://game.example.invalid/other",
		"http://game.example.invalid/play",
		"https://admin@game.example.invalid/play"
	]) {
		const o = await call({ response: token(u) });
		assert.match(o.content, /não enviado/);
	}
	assert.equal(world.calls.length, 0);
});
live("configuração desligada ou grupo divergente: zero POST", async () => {
	await call({ scope: "other" });
	delete process.env.RAVENA_RECEIPT_STICKER_RULES;
	const o = await call();
	assert.match(o.content, /não enviado/);
	assert.equal(world.calls.length, 0);
});
live("comando composto ou sendAll não dispara compra", async () => {
	for (const val of [token() + " " + token(), token() + " texto"]) {
		const o = await call({ response: val });
		assert.match(o.content, /não enviado/);
	}
	await call({ extra: { sendAllResponses: true } });
	await call({ extra: { category: "stickers" } });
	await call({ extra: { replyInPvivate: true } });
	assert.equal(world.calls.length, 0);
});
live("áudio faltante: texto literal, sem voz, mídia adicional ou reexecução", async () => {
	world.audioFail = true;
	world.texto = "Resultado: {img-nao-executar}";
	const o = await call();
	assert.equal(o.content, world.texto);
	assert.equal(o.options.stickerAudio, undefined);
	assert.equal(world.calls.length, 1);
});
live("arquivo alterado/corrompido/maior que teto: texto", async () => {
	world.opus = Buffer.alloc(256001);
	assert.equal((await call()).content, world.texto);
	reset();
	world.webp = Buffer.concat([W, Buffer.from("a")]);
	assert.equal((await call()).content, world.texto);
});
live("ID trocado, estado incerto ou HTTP falho não geram falso sucesso", async () => {
	for (const fn of [
		(b) => {
			b.receipt.requestId = "outro";
		},
		(b) => {
			b.receipt.status = "pending";
		},
		(b) => {
			delete b.receipt;
		},
		(b) => {
			b.receipt.delivery = "unexpected";
		}
	]) {
		reset();
		world.modify = fn;
		assert.match((await call()).content, /Não foi possível confirmar/);
		assert.equal(world.reads.length, 0);
	}
	reset();
	world.httpFail = true;
	assert.match((await call()).content, /Não foi possível confirmar/);
	assert.equal(world.calls.length, 1);
});
live("entregue ou aceitação incerta: nenhum reenvio", async () => {
	for (const d of ["acknowledged", "unknown"]) {
		reset();
		world.modify = (b) => {
			b.receipt.delivery = d;
		};
		assert.equal(await call(), null);
		assert.equal(world.reads.length, 0);
	}
});
live("rejeição do jogo devolve o fato, nunca figurinha de sucesso", async () => {
	world.modify = (b) => {
		b.receipt.status = "rejected";
		b.texto = "Saldo insuficiente.";
	};
	assert.equal((await call()).content, "Saldo insuficiente.");
	assert.equal(world.reads.length, 0);
});
live("sem histórico de texto ou transporte homologado, só recibo em texto", async () => {
	for (const flag of ["textHistoryVerified", "stickerTransportVerified"]) {
		reset();
		const rule = defaultRule();
		rule[flag] = false;
		process.env.RAVENA_RECEIPT_STICKER_RULES = JSON.stringify([rule]);
		world.asString = true;
		assert.equal((await call()).content, world.texto);
		assert.equal(world.reads.length, 0);
	}
});
live("nome fora do manifesto ou tentativa de path no arquivo mapeado => texto", async () => {
	const rule = defaultRule();
	rule.assets["pearl.rare"].webp = "../nao.webp";
	process.env.RAVENA_RECEIPT_STICKER_RULES = JSON.stringify([rule]);
	assert.equal((await call()).content, world.texto);
	assert.equal(world.reads.length, 0);
});

live("modo texto, reduzido ou ausente não carrega nenhum arquivo de mídia", async () => {
	for (const mode of ["text", "reduced", undefined]) {
		reset();
		world.modify = (b) => {
			b.presentation.mode = mode;
		};
		assert.equal((await call()).content, world.texto);
		assert.equal(world.reads.length, 0);
	}
});

live("grupo @g.us anexa metadados GameReceiptDelivery (mídia e fallback textual)", async () => {
	const GameReceiptDelivery = require("../utils/GameReceiptDelivery");
	const groupScope = "120363000000000099@g.us";
	const rule = defaultRule();
	rule.scope = groupScope;
	process.env.RAVENA_RECEIPT_STICKER_RULES = JSON.stringify([rule]);

	const mediaOut = await call({ scope: groupScope, inbound: "msg-wa-1" });
	const mediaMeta = GameReceiptDelivery.meta(mediaOut.options);
	assert.ok(mediaMeta, "sticker deve carregar marcador GameReceiptDelivery");
	assert.equal(GameReceiptDelivery.canSend(mediaOut.options, groupScope), true);
	assert.equal(mediaOut.options.skipDedup, false);
	assert.equal(mediaOut.options.linkPreview, false);
	assert.equal(mediaOut.options.quotedMessageId, "msg-wa-1");

	reset();
	process.env.RAVENA_RECEIPT_STICKER_RULES = JSON.stringify([rule]);
	world.modify = (b) => {
		b.presentation.mode = "text";
	};
	const textOut = await call({ scope: groupScope, inbound: "msg-wa-2" });
	assert.ok(GameReceiptDelivery.meta(textOut.options), "fallback textual também deve ter marcador");
	assert.equal(GameReceiptDelivery.canSend(textOut.options, groupScope), true);
	assert.equal(GameReceiptDelivery.canSend(textOut.options, "120363000000000000@g.us"), false);
	assert.equal(
		GameReceiptDelivery.acceptance(
			{
				id: { _serialized: "wamid-ok" },
				_data: { data: { Info: { ID: "wamid-ok", Chat: groupScope } } }
			},
			groupScope
		),
		"wamid-ok"
	);
	assert.equal(
		GameReceiptDelivery.acceptance(
			{
				id: { _serialized: "dedup_123" },
				deduplicated: true,
				_data: { data: { Info: { ID: "dedup_123", Chat: groupScope } } }
			},
			groupScope
		),
		null
	);
});

test.after(() => {
	Module._load = original;
});
