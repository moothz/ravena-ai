// src/testing/test_admin_bicho.js
// Área Jogo do Bicho do /admin (public/admin/areas/bicho.js) com um DOM mínimo e fetch falso:
// desenha no root que o roteador entrega, preenche o formulário com a configuração da rota
// e salva com PUT /api/admin/bicho/config em JSON.

const assert = require("assert");
const path = require("path");
const { pathToFileURL } = require("url");

class FakeNode {}
class FakeEl extends FakeNode {
	constructor(tag) {
		super();
		this.tagName = String(tag).toUpperCase();
		this.children = [];
		this.attrs = {};
		this.dataset = {};
		this.style = {};
		this.listeners = {};
		this.value = "";
		this.checked = false;
		this.parent = null;
	}
	get textContent() {
		return this.text ?? this.children.map((c) => c.textContent).join("");
	}
	set textContent(v) {
		this.text = String(v);
		this.children = [];
	}
	get name() {
		return this.attrs.name || "";
	}
	get type() {
		return this.attrs.type || "";
	}
	get isConnected() {
		return true;
	}
	get elements() {
		const out = [];
		const walk = (n) => {
			for (const c of n.children || []) {
				if (["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(c.tagName)) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}
	setAttribute(k, v) {
		this.attrs[k] = String(v);
	}
	addEventListener(type, fn) {
		(this.listeners[type] ||= []).push(fn);
	}
	append(...nodes) {
		for (const n of nodes) {
			if (n && typeof n === "object") n.parent = this;
			this.children.push(n);
		}
	}
	replaceChildren(...nodes) {
		this.children = [];
		this.append(...nodes);
	}
	remove() {}
	matches() {
		return false;
	}
	reportValidity() {
		return true;
	}
	querySelector() {
		return null;
	}
	async dispatch(type) {
		for (const fn of this.listeners[type] || []) await fn({ preventDefault() {} });
	}
}
class FakeText extends FakeNode {
	constructor(t) {
		super();
		this.textContent = String(t);
	}
}

function findAll(node, pred, out = []) {
	for (const c of node.children || []) {
		if (pred(c)) out.push(c);
		findAll(c, pred, out);
	}
	return out;
}

async function runTests() {
	console.log("=== Teste da área Jogo do Bicho do /admin ===");
	global.Node = FakeNode;
	global.Element = FakeEl;
	global.document = {
		createElement: (t) => new FakeEl(t),
		createElementNS: (_ns, t) => new FakeEl(t),
		createTextNode: (t) => new FakeText(t),
		getElementById: () => null,
		addEventListener: () => {},
		body: new FakeEl("body")
	};

	const config = {
		active: true,
		minBet: 1000,
		maxBet: 500000,
		maxPayoutMultiplier: 10,
		maxBetsPerDraw: 10,
		drawHour: 19,
		drawMinute: 0,
		cutoffHour: 18,
		cutoffMinute: 45,
		multipliers: { grupo: 18, dezena: 60, centena: 600, milhar: 4000, cercadoDivisor: 5 }
	};
	const calls = [];
	global.fetch = async (url, opts = {}) => {
		calls.push({ url, method: opts.method || "GET", body: opts.body, headers: opts.headers });
		const payload =
			opts.method === "PUT"
				? { ok: true, data: { ...config, ...JSON.parse(opts.body) } }
				: {
						ok: true,
						data: {
							config,
							nextDrawDate: "2026-11-28",
							isToday: true,
							lastDraw: null,
							stats: { totalBets: 2, totalAmount: 3000, totalPayout: 0, totalWins: 0 },
							pendingBets: []
						}
					};
		return {
			ok: true,
			status: 200,
			json: async () => payload,
			text: async () => JSON.stringify(payload)
		};
	};

	const area = (
		await import(pathToFileURL(path.join(__dirname, "../../public/admin/areas/bicho.js")).href)
	).default;
	const root = new FakeEl("div");
	await area.render(root, {});

	assert.ok(root.children.length >= 3, "a área desenha no root que o roteador entrega");
	assert.strictEqual(calls[0].url, "/api/admin/bicho");
	console.log("✓ render(root) preenche o root com a rota GET.");

	const formEl = findAll(root, (n) => n.tagName === "FORM")[0];
	assert.ok(formEl, "tem formulário");
	const byName = Object.fromEntries(formEl.elements.filter((c) => c.name).map((c) => [c.name, c]));
	assert.strictEqual(byName.minBet.value, "1000");
	assert.strictEqual(byName.drawMinute.value, "0", "minuto 0 não vira outro valor");
	assert.strictEqual(byName.milhar.value, "4000");
	assert.strictEqual(byName.active.checked, true);
	const rowsBefore = findAll(root, (n) => n.tagName === "TR").length;
	assert.ok(rowsBefore >= 9, "tabela de cálculo com 8 modalidades + cabeçalho");
	console.log("✓ formulário com os valores da configuração e tabela de cálculo.");

	byName.cutoffMinute.value = "0";
	byName.active.checked = false;
	await formEl.dispatch("submit");
	const put = calls.find((c) => c.method === "PUT");
	assert.ok(put, "salvar faz PUT");
	assert.strictEqual(put.url, "/api/admin/bicho/config");
	assert.strictEqual(put.headers["Content-Type"], "application/json");
	const body = JSON.parse(put.body);
	assert.strictEqual(body.cutoffMinute, 0, "minuto de corte 0 é enviado como 0");
	assert.strictEqual(body.active, false);
	assert.strictEqual(body.multipliers.grupo, 18);
	console.log("✓ salvar envia PUT JSON com números e o liga/desliga.");
}

runTests()
	.then(() => {
		console.log("=== Testes da área Jogo do Bicho passaram ===");
		process.exit(0);
	})
	.catch((err) => {
		console.error("FALHA:", err);
		process.exit(1);
	});
