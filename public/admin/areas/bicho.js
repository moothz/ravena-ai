/*
 * Painel administrativo do Jogo do Bicho (/admin#/bicho)
 * Permite configurar variáveis do jogo, horários de sorteio/corte, limites de aposta e
 * exibe em tempo real a tabela de cálculos (probabilidades reais, RTP, margem da banca, teto).
 * Rotas: GET /api/admin/bicho e PUT /api/admin/bicho/config.
 */

import { h, api, send, card, dataTable, tiles, toast, field, form, fmt } from "../core.js";

const BASE = "/api/admin/bicho";

const pad2 = (n) => String(n ?? 0).padStart(2, "0");

const MODALITIES = [
	{ key: "grupo", label: "Grupo", chance: 1 / 25 },
	{ key: "dezena", label: "Dezena", chance: 1 / 100 },
	{ key: "centena", label: "Centena", chance: 1 / 1000 },
	{ key: "milhar", label: "Milhar", chance: 1 / 10000 }
];

const NUMBER_FIELDS = [
	{ name: "minBet", label: "Aposta Mínima (ᚱ)", hint: "Mínimo permitido por bilhete" },
	{ name: "maxBet", label: "Aposta Máxima (ᚱ)", hint: "Máximo permitido por bilhete" },
	{
		name: "maxPayoutMultiplier",
		label: "Multiplicador do Teto",
		hint: "Ex: 10 = prêmio máximo é 10x a aposta máxima"
	},
	{
		name: "maxBetsPerDraw",
		label: "Máximo de Apostas / Extração",
		hint: "Limite por usuário em cada extração"
	},
	{ name: "drawHour", label: "Horário da Extração (Hora BRT)", min: 0, max: 23 },
	{ name: "drawMinute", label: "Horário da Extração (Minuto)", min: 0, max: 59 },
	{ name: "cutoffHour", label: "Horário de Corte (Hora BRT)", min: 0, max: 23 },
	{ name: "cutoffMinute", label: "Horário de Corte (Minuto)", min: 0, max: 59 },
	{ name: "grupo", label: "Cotação: Grupo (Cabeça)", mult: true },
	{ name: "dezena", label: "Cotação: Dezena (Cabeça)", mult: true },
	{ name: "centena", label: "Cotação: Centena (Cabeça)", mult: true },
	{ name: "milhar", label: "Cotação: Milhar (Cabeça)", mult: true },
	{
		name: "cercadoDivisor",
		label: "Divisor do Cercado",
		hint: "Divisor para cálculo do 1º ao 5º prêmio (padrão 5)",
		mult: true
	}
];

export default {
	id: "bicho",
	group: "Jogos",
	title: "Jogo do Bicho",
	desc: "Configurações, limites e matemática do Jogo do Bicho em Runas.",
	summary() {
		return { text: "Extração diária em Runas", attention: false };
	},

	async render(root) {
		const res = await api(BASE, { fresh: true });
		root.append(...buildContent(res?.data || {}));
	}
};

/** Valores do formulário (strings) para o formato da rota PUT. */
function toPayload(values) {
	const num = (k) => Number(values[k]);
	return {
		active: values.active === true,
		minBet: num("minBet"),
		maxBet: num("maxBet"),
		maxPayoutMultiplier: num("maxPayoutMultiplier"),
		maxBetsPerDraw: num("maxBetsPerDraw"),
		drawHour: num("drawHour"),
		drawMinute: num("drawMinute"),
		cutoffHour: num("cutoffHour"),
		cutoffMinute: num("cutoffMinute"),
		multipliers: {
			grupo: num("grupo"),
			dezena: num("dezena"),
			centena: num("centena"),
			milhar: num("milhar"),
			cercadoDivisor: num("cercadoDivisor")
		}
	};
}

function calcRows(cfg) {
	const maxPayout = cfg.maxBet * cfg.maxPayoutMultiplier;
	const divisor = cfg.multipliers.cercadoDivisor || 5;
	const pct = (v) => `${(v * 100).toFixed(2)}%`;
	const out = [];
	for (const m of MODALITIES) {
		const mult = cfg.multipliers[m.key] || 0;
		const rtp = m.chance * mult;
		const cercadoMult = mult / divisor;
		out.push(
			{
				mod: `${m.label} (Cabeça)`,
				chance: pct(m.chance),
				mult: `${fmt(mult)}x`,
				rtp: pct(rtp),
				margin: pct(1 - rtp),
				teto: `${fmt(maxPayout)} ᚱ`,
				betLimit: mult > 0 ? `${fmt(Math.floor(maxPayout / mult))} ᚱ` : "—"
			},
			{
				mod: `${m.label} (Cercado 1-5)`,
				chance: pct(m.chance * 5),
				mult: `${cercadoMult.toFixed(1)}x por acerto`,
				rtp: pct(m.chance * 5 * cercadoMult),
				margin: pct(1 - m.chance * 5 * cercadoMult),
				teto: `${fmt(maxPayout)} ᚱ`,
				betLimit: cercadoMult > 0 ? `${fmt(Math.floor(maxPayout / cercadoMult))} ᚱ` : "—"
			}
		);
	}
	return out;
}

function calcTable(cfg) {
	return dataTable(
		[
			{ label: "Modalidade", value: (r) => r.mod, primary: true },
			{ label: "Chance Real", value: (r) => r.chance, num: true },
			{ label: "Cotação Paga", value: (r) => r.mult, num: true },
			{ label: "RTP Esperado", value: (r) => r.rtp, num: true },
			{ label: "Margem da Casa", value: (r) => r.margin, num: true },
			{ label: "Teto de Pagamento", value: (r) => r.teto, num: true },
			{ label: "Aposta Efetiva Máxima", value: (r) => r.betLimit, num: true }
		],
		calcRows(cfg),
		{ caption: "Tabela matemática do Jogo do Bicho" }
	);
}

function buildContent(data) {
	const config = data.config || {};
	const multipliers = config.multipliers || {};
	const stats = data.stats || {};
	const lastDraw = data.lastDraw;
	const pending = Array.isArray(data.pendingBets) ? data.pendingBets : [];
	const profit = Number(stats.houseProfit || 0);

	const summary = tiles([
		{
			label: "Próxima Extração",
			value: `${data.nextDrawDate || "—"} às ${pad2(config.drawHour)}:${pad2(config.drawMinute)}`,
			detail: `Corte: ${pad2(config.cutoffHour)}:${pad2(config.cutoffMinute)} BRT · ${fmt(pending.length)} bilhetes abertos`
		},
		{
			label: "Total Apostado",
			value: `${fmt(stats.totalAmount || 0)} ᚱ`,
			detail: `${fmt(stats.totalBets || 0)} bilhetes`
		},
		{
			label: "Total Pago",
			value: `${fmt(stats.totalPayout || 0)} ᚱ`,
			detail: `${fmt(stats.totalWins || 0)} bilhetes premiados`
		},
		{
			label: "Resultado da Banca",
			value: `${fmt(profit)} ᚱ`,
			detail: profit >= 0 ? "Lucro retido" : "Prejuízo",
			attention: profit < 0
		}
	]);

	const values = {
		minBet: config.minBet,
		maxBet: config.maxBet,
		maxPayoutMultiplier: config.maxPayoutMultiplier,
		maxBetsPerDraw: config.maxBetsPerDraw,
		drawHour: config.drawHour,
		drawMinute: config.drawMinute,
		cutoffHour: config.cutoffHour,
		cutoffMinute: config.cutoffMinute,
		...multipliers
	};

	const tableSlot = h("div", null, calcTable({ ...config, multipliers }));

	const fields = [
		field({
			label: "Apostas abertas (desligado recusa novas apostas)",
			name: "active",
			type: "checkbox",
			value: config.active !== false,
			wide: true
		}),
		...NUMBER_FIELDS.map((f) =>
			field({
				label: f.label,
				name: f.name,
				type: "number",
				value: values[f.name],
				hint: f.hint,
				required: true,
				attrs: { min: f.min ?? (f.mult ? "0.01" : "1"), max: f.max ?? null, step: "any" }
			})
		)
	];

	const formEl = form({
		fields,
		submitLabel: "Salvar Configurações",
		async onSubmit(formValues) {
			const res = await send("PUT", `${BASE}/config`, toPayload(formValues));
			toast("Configurações do Jogo do Bicho salvas.", { kind: "ok" });
			if (res?.data) tableSlot.replaceChildren(calcTable(res.data));
		}
	});

	// Recalcula a tabela enquanto o admin digita (sem salvar)
	formEl.addEventListener("input", () => {
		const v = {};
		for (const c of formEl.elements) {
			if (c.name) v[c.name] = c.type === "checkbox" ? c.checked : c.value;
		}
		const cfg = toPayload(v);
		if ([cfg.maxBet, cfg.maxPayoutMultiplier].every((n) => Number.isFinite(n) && n > 0)) {
			tableSlot.replaceChildren(calcTable(cfg));
		}
	});

	const out = [
		summary,
		card({ title: "Configurações do Jogo", body: formEl }),
		card({ title: "Tabela Matemática & Cálculos em Tempo Real", body: tableSlot })
	];

	if (lastDraw && Array.isArray(lastDraw.prizes)) {
		out.push(
			card({
				title: `Última Extração (${lastDraw.drawDate || lastDraw.draw_date || "—"})`,
				body: dataTable(
					[
						{ label: "Prêmio", value: (p) => (p.prize === 1 ? "1º (Cabeça)" : `${p.prize}º`) },
						{ label: "Milhar", value: (p) => p.number, num: true },
						{
							label: "Bicho",
							value: (p) => `Gr. ${pad2(p.group)} ${p.animalEmoji || ""} ${p.animalName || ""}`
						}
					],
					lastDraw.prizes
				)
			})
		);
	}

	return out;
}
