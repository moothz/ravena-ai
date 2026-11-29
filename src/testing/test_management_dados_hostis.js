/**
 * O painel /manage (public/management.js) roda de verdade num DOM mínimo, com a API devolvendo
 * texto montado para virar HTML em todos os campos que vêm do grupo (comandos, legendas, apelidos,
 * canais, webhooks, advertências, agendamentos, dossiês). Todo HTML que a página escreve é lido
 * com o cheerio: nenhum desses textos pode virar elemento ou atributo de evento. Dados sintéticos.
 */
process.env.DISABLE_STICKER_SCRAPER_TIMER = "true";
process.env.DISABLE_ACTIVITY = "true";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const cheerio = require("cheerio");

const MARCA = "MARCAHOSTIL";
const HOSTIL = `${MARCA}"><img src=x onerror=${MARCA}()>'<svg onload=${MARCA}()>`;
const GRUPO = "120363000000000099@g.us";

const escritas = [];
const elementos = [];
const porId = new Map();

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

class El {
	constructor(tag = "div", attrs = {}) {
		this.tagName = String(tag).toUpperCase();
		this.attrs = { ...attrs };
		this.children = [];
		this.parentElement = null;
		this.style = {};
		this.dataset = {};
		for (const [k, v] of Object.entries(attrs)) {
			if (k.startsWith("data-")) this.dataset[camel(k.slice(5))] = v;
		}
		this._classes = new Set(
			String(attrs.class || "")
				.split(/\s+/)
				.filter(Boolean)
		);
		const classes = this._classes;
		this.classList = {
			add: (...c) => c.forEach((x) => classes.add(x)),
			remove: (...c) => c.forEach((x) => classes.delete(x)),
			toggle: (c, force) => {
				const on = force === undefined ? !classes.has(c) : !!force;
				if (on) classes.add(c);
				else classes.delete(c);
				return on;
			},
			contains: (c) => classes.has(c)
		};
		this.value = attrs.value ?? "";
		this.checked = "checked" in attrs;
		this.disabled = false;
		this.textContent = "";
		this.listeners = {};
		this.options = [];
		if (attrs.id) porId.set(attrs.id, this);
		elementos.push(this);
	}
	get id() {
		return this.attrs.id || "";
	}
	set id(v) {
		this.attrs.id = v;
		porId.set(v, this);
	}
	get className() {
		return [...this._classes].join(" ");
	}
	set className(v) {
		this._classes.clear();
		String(v)
			.split(/\s+/)
			.filter(Boolean)
			.forEach((c) => this._classes.add(c));
	}
	get innerHTML() {
		return "";
	}
	set innerHTML(html) {
		escritas.push(String(html));
		this.children = [];
		const $ = cheerio.load(String(html), null, false);
		const montar = (node) => {
			if (node.type !== "tag" && node.type !== "script" && node.type !== "style") return null;
			const el = new El(node.name, node.attribs);
			el.textContent = $(node).text();
			for (const filho of node.children || []) el.appendChild(montar(filho));
			return el;
		};
		for (const node of $.root().contents().toArray()) this.appendChild(montar(node));
	}
	appendChild(c) {
		if (c instanceof El) {
			c.parentElement = this;
			this.children.push(c);
		}
		return c;
	}
	append(...cs) {
		cs.forEach((c) => this.appendChild(c));
	}
	prepend(c) {
		this.appendChild(c);
	}
	insertBefore(c) {
		return this.appendChild(c);
	}
	replaceChildren(...cs) {
		this.children = [];
		this.append(...cs);
	}
	remove() {
		if (this.parentElement) {
			this.parentElement.children = this.parentElement.children.filter((x) => x !== this);
		}
	}
	setAttribute(k, v) {
		this.attrs[k] = String(v);
	}
	getAttribute(k) {
		return this.attrs[k] ?? null;
	}
	removeAttribute(k) {
		delete this.attrs[k];
	}
	hasAttribute(k) {
		return k in this.attrs;
	}
	addEventListener(type, fn) {
		(this.listeners[type] ||= []).push(fn);
	}
	removeEventListener() {}
	dispatchEvent(e) {
		(this.listeners[e.type] || []).forEach((fn) => fn(e));
		return true;
	}
	focus() {}
	blur() {}
	select() {}
	scrollIntoView() {}
	closest() {
		return null;
	}
	contains() {
		return false;
	}
	descendentes() {
		return this.children.flatMap((c) => [c, ...c.descendentes()]);
	}
	querySelectorAll(sel) {
		return casar(this.descendentes(), sel);
	}
	querySelector(sel) {
		return this.querySelectorAll(sel)[0] || null;
	}
}

/** Seletor simples: tag, #id, .classe, [attr="valor"] e descendência por espaço. */
function casaUm(el, composto) {
	const m = /^([a-z0-9*]*)((?:[#.][\w-]+)*)((?:\[[^\]]+\])*)/i.exec(composto);
	if (!m || m[0] !== composto) return false;
	if (m[1] && m[1] !== "*" && el.tagName !== m[1].toUpperCase()) return false;
	for (const [, tipo, nome] of m[2].matchAll(/([#.])([\w-]+)/g)) {
		if (tipo === "#" ? el.id !== nome : !el._classes.has(nome)) return false;
	}
	for (const [, nome, valor] of m[3].matchAll(/\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
		if (!(nome in el.attrs)) return false;
		if (valor !== undefined && el.attrs[nome] !== valor) return false;
	}
	return true;
}

function casar(lista, seletor) {
	return lista.filter((el) =>
		seletor.split(",").some((parte) => {
			const passos = parte.trim().split(/\s+/);
			if (!casaUm(el, passos[passos.length - 1])) return false;
			let atual = el.parentElement;
			for (let i = passos.length - 2; i >= 0; i--) {
				while (atual && !casaUm(atual, passos[i])) atual = atual.parentElement;
				if (!atual) return false;
				atual = atual.parentElement;
			}
			return true;
		})
	);
}

const respostas = {
	"/api/validate-token": () => ({
		valid: true,
		groupId: GRUPO,
		expiresAt: new Date(Date.now() + 3600000).toISOString(),
		requestNumber: "5511999990001",
		botId: "bot-teste"
	}),
	"/api/group": () => ({
		id: GRUPO,
		name: "grupo teste",
		prefix: "!",
		filters: { words: [HOSTIL], allowedLinks: [HOSTIL], people: [HOSTIL], regexes: [] },
		ignoredNumbers: [HOSTIL],
		mutedCommands: [HOSTIL],
		additionalAdmins: [HOSTIL],
		greetings: { text: HOSTIL, image: { file: HOSTIL, caption: HOSTIL } },
		farewells: { [HOSTIL]: { file: HOSTIL, caption: HOSTIL } },
		twitch: [
			{
				channel: HOSTIL,
				closeGroupOnLive: true,
				closeGroupDuration: HOSTIL,
				onConfig: { media: [{ type: HOSTIL, content: HOSTIL, caption: HOSTIL }] },
				offConfig: { media: [{ type: "text", content: HOSTIL }] }
			}
		],
		followedChannels: [{ apelido: HOSTIL, canal_jid: HOSTIL }],
		nicks: [{ numero: "5511999990001@s.whatsapp.net", apelido: HOSTIL }],
		participants: [{ pn: "5511999990001@s.whatsapp.net", lid: "123456@lid", admin: true }],
		warnings: [{ numero: HOSTIL, count: HOSTIL }],
		webhooks: [
			{
				name: HOSTIL,
				header: { name: HOSTIL, value: HOSTIL },
				headerValue: HOSTIL,
				template: HOSTIL
			}
		],
		commandLimits: [{ command: HOSTIL, maxUses: HOSTIL, hours: HOSTIL, scope: "user" }],
		monitoring: { rules: [{ id: 1, type: "word", pattern: HOSTIL }], occurrences: [] }
	}),
	[`/api/custom-commands/${GRUPO}`]: () => [
		{
			startsWith: HOSTIL,
			active: true,
			responses: [`{image-${HOSTIL}} ${HOSTIL}`, HOSTIL],
			metadata: { createdBy: HOSTIL, createdAt: Date.now() },
			count: HOSTIL,
			mentions: [HOSTIL]
		}
	],
	[`/api/group-schedules/${GRUPO}`]: () => [
		{ id: HOSTIL, tipo: "fechar", hora: 10, minuto: 0, dia_semana: null, frase: HOSTIL }
	],
	"/api/group-dossier-history": () => [
		{ created_at: Date.now(), problematic_score: HOSTIL, type: HOSTIL, summary: HOSTIL }
	]
};

async function fetchFalso(url) {
	const caminho = String(url).split("?")[0];
	const corpo = respostas[caminho] ? respostas[caminho]() : {};
	return {
		ok: true,
		status: 200,
		json: async () => corpo,
		text: async () => JSON.stringify(corpo)
	};
}

const espera = () => new Promise((r) => setTimeout(r, 0));
async function assentar() {
	for (let i = 0; i < 50; i++) await espera();
}

function clicar(seletor) {
	const alvos = casar(elementos, seletor);
	assert.ok(alvos.length > 0, `a página não desenhou ${seletor}`);
	for (const el of alvos) {
		const evento = { type: "click", target: el, preventDefault() {}, stopPropagation() {} };
		if (typeof el.onclick === "function") el.onclick(evento);
		el.dispatchEvent(evento);
	}
}

async function main() {
	const codigo = fs.readFileSync(path.join(__dirname, "../../public/management.js"), "utf8");
	let pronto = null;
	const document = {
		getElementById(id) {
			if (!porId.has(id)) new El("div", { id });
			return porId.get(id);
		},
		querySelector: (sel) =>
			casar(elementos, sel)[0] ||
			new El(
				sel
					.split(/\s+/)
					.pop()
					.replace(/[#.[].*/, "") || "div"
			),
		querySelectorAll: (sel) => casar(elementos, sel),
		createElement: (tag) => new El(tag),
		addEventListener(tipo, fn) {
			if (tipo === "DOMContentLoaded") pronto = fn;
		},
		body: new El("body")
	};
	const global = {
		document,
		location: { pathname: "/manage/token-ficticio", origin: "http://127.0.0.1", reload() {} },
		addEventListener() {},
		open() {},
		navigator: { clipboard: { writeText: async () => {} } },
		fetch: fetchFalso,
		setTimeout,
		clearTimeout,
		setInterval: () => 0,
		clearInterval: () => {},
		console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
		Event: class {
			constructor(type) {
				this.type = type;
			}
		},
		FormData: class {
			append() {}
		},
		alert() {},
		confirm: () => true
	};
	global.window = global;
	const dica = new El("div", { class: "cmd-tip-row" });
	dica.innerHTML = '<button type="button" class="cmd-tip-btn"></button>';
	const ctx = vm.createContext(global);
	vm.runInContext(codigo, ctx, { filename: "management.js" });
	assert.ok(pronto, "management.js não registrou o DOMContentLoaded");
	pronto();
	await assentar();
	assert.strictEqual(porId.get("error-msg")?.textContent || "", "", "a página caiu no erro");

	clicar(".btn-edit-cmd");
	clicar(".btn-edit-stream");
	clicar("#btn-view-members");
	clicar(".btn-del-webhook");
	await assentar();
	clicar(".btn-del-warn");
	await assentar();
	ctx.window.addResponseInput("image", `{image-${HOSTIL}} ${HOSTIL}`);
	await assentar();

	const alcancados = [
		"Ver Mídia",
		"schedule-badge-id",
		"dossie-summary",
		"inline-media-badge",
		"stream-forward-ch-checkbox",
		"input-nickname",
		"btn-del-webhook",
		"btn-del-warn",
		"btn-edit-cmd",
		"Criado por:"
	];
	for (const trecho of alcancados) {
		assert.ok(
			escritas.some((h) => h.includes(trecho)),
			`o teste não chegou no trecho que desenha "${trecho}"`
		);
	}

	const injetados = [];
	for (const html of escritas) {
		const $ = cheerio.load(html, null, false);
		$("*").each((_, node) => {
			for (const [nome, valor] of Object.entries(node.attribs || {})) {
				const evento = nome.startsWith("on") && String(valor).includes(MARCA);
				if (evento || nome.toLowerCase().includes(MARCA.toLowerCase())) {
					injetados.push(`<${node.name} ${nome}="${valor}">`);
				}
			}
		});
	}
	assert.deepStrictEqual(injetados, [], "texto da API virou HTML na página");

	const dialogo = porId.get("dialog-message");
	assert.ok(dialogo.textContent.includes(MARCA), "a confirmação mostra o texto como texto");
	assert.strictEqual(dialogo.children.length, 0, "a confirmação não monta HTML");
	console.log(
		`✓ ${escritas.length} trechos de HTML do /manage conferidos: nada vindo da API virou HTML`
	);
}

main()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("ERRO NO TESTE:", err);
		process.exit(1);
	});
