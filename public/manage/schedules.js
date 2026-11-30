import { h, icon, toast, sheet, confirmInline, busy, getJson, sendJson, token } from "./kit.js";
import { store } from "./store.js";

const DAYS = [
	"Domingo",
	"Segunda-feira",
	"Terça-feira",
	"Quarta-feira",
	"Quinta-feira",
	"Sexta-feira",
	"Sábado"
];

const ACTION = { fechar: "Fechar o grupo", abrir: "Abrir o grupo" };

const weekly = (s) => s.dia_semana !== null && s.dia_semana !== undefined;
const every = (day) => `${day === 0 || day === 6 ? "Todo" : "Toda"} ${DAYS[day].toLowerCase()}`;
const clock = (s) => `${String(s.hora).padStart(2, "0")}:${String(s.minuto).padStart(2, "0")}`;
const base = () => `/api/group-schedules/${encodeURIComponent(store.draft.id)}`;

const asBody = (s) => ({
	tipo: s.tipo,
	hora: s.hora,
	minuto: s.minuto,
	diaSemana: weekly(s) ? s.dia_semana : null,
	frase: s.frase || null
});

async function remove(id) {
	const res = await fetch(
		`${base()}/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`,
		{ method: "DELETE" }
	);
	if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Falha ao apagar.");
}

async function saveSchedule(next, previous) {
	if (!previous) return sendJson("POST", base(), asBody(next));
	await remove(previous.id);
	try {
		return await sendJson("POST", base(), asBody(next));
	} catch (err) {
		const back = await sendJson("POST", base(), asBody(previous)).catch(() => null);
		err.restored = back?.agendamento || null;
		if (!err.restored) err.message += " O agendamento antigo não pôde ser recriado.";
		throw err;
	}
}

function checkSchedule(s) {
	if (!Number.isInteger(s.hora) || !Number.isInteger(s.minuto)) return "Escolha o horário.";
	if (s.frase && s.frase.length < 5) return "A frase precisa de pelo menos 5 letras.";
	return null;
}

function select(id, label, options, value) {
	const el = h(
		"select",
		{ id, class: "select" },
		options.map(([v, text]) =>
			h("option", { value: v, text, selected: String(v) === String(value) })
		)
	);
	return { el, field: h("div", { class: "field" }, h("label", { for: id, text: label }), el) };
}

function openEditor(existing, onDone) {
	const tipo = select(
		"sched-tipo",
		"O que fazer",
		Object.entries(ACTION),
		existing?.tipo || "fechar"
	);
	const time = h("input", {
		id: "sched-time",
		class: "input",
		type: "time",
		required: true,
		value: existing ? clock(existing) : "22:00",
		autofocus: true
	});
	const day = select(
		"sched-dia",
		"Quando",
		[["", "Só uma vez, no próximo horário"], ...DAYS.map((_, i) => [i, every(i)])],
		existing && weekly(existing) ? existing.dia_semana : ""
	);
	const phrase = h("textarea", {
		id: "sched-frase",
		class: "textarea",
		rows: 2,
		maxLength: 500,
		value: existing?.frase || "",
		placeholder: "Boa noite, pessoal! O grupo abre de novo às 8h."
	});
	const error = h("p", { class: "setting-error", role: "alert" });
	const apply = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("check"),
		existing ? "Salvar" : "Agendar"
	);

	const ui = sheet({
		title: existing ? `Agendamento ${existing.id}` : "Novo agendamento",
		compact: true,
		body: h(
			"div",
			{},
			h(
				"div",
				{ class: "two" },
				tipo.field,
				h("div", { class: "field" }, h("label", { for: "sched-time", text: "Horário" }), time)
			),
			day.field,
			h(
				"div",
				{ class: "field" },
				h("label", { for: "sched-frase", text: "Frase (opcional)" }),
				phrase,
				h("p", {
					class: "field-hint",
					text: "A Ravena manda no grupo na hora. Sem frase, vai o aviso padrão."
				})
			),
			error
		),
		foot: [apply]
	});

	ui.body.addEventListener("input", () => (error.textContent = ""));
	ui.body.addEventListener("change", () => (error.textContent = ""));
	apply.addEventListener("click", () =>
		busy(apply, "Salvando…", async () => {
			const [hh, mm] = time.value.split(":").map((n) => parseInt(n, 10));
			const next = {
				tipo: tipo.el.value,
				hora: hh,
				minuto: mm,
				dia_semana: day.el.value === "" ? null : Number(day.el.value),
				frase: phrase.value.trim() || null
			};
			const problem = checkSchedule(next);
			if (problem) {
				error.textContent = problem;
				return;
			}
			try {
				await saveSchedule(next, existing);
				toast("Agendamento salvo.", "ok");
				ui.close("saved");
				onDone();
			} catch (err) {
				error.textContent = err.message;
				if (existing && "restored" in err) {
					existing = err.restored;
					onDone();
				}
			}
		})
	);
}

function row(s, onOpen, onDeleted) {
	const actions = h("div", {});
	actions.append(
		h(
			"button",
			{
				type: "button",
				class: "btn btn-icon",
				"aria-label": `Apagar agendamento ${s.id}`,
				onClick: () =>
					confirmInline(actions, {
						message: `Apagar o ${s.id}?`,
						confirmLabel: "Apagar",
						onConfirm: async () => {
							try {
								await remove(s.id);
								toast("Agendamento apagado.", "ok");
								onDeleted();
							} catch (err) {
								toast(err.message, "error");
							}
						}
					})
			},
			icon("trash")
		)
	);
	return h(
		"div",
		{ class: "sched-row", "data-tipo": s.tipo },
		h(
			"button",
			{ type: "button", class: "cmd-item", onClick: () => onOpen(s) },
			h("span", { class: "cmd-trigger", text: `${clock(s)} · ${ACTION[s.tipo] || s.tipo}` }),
			h("span", { class: "cmd-meta" }, h("span", { class: "badge", text: `#${s.id}` })),
			h("span", {
				class: "cmd-preview",
				text: `${weekly(s) ? every(s.dia_semana) : "Uma vez"}${s.frase ? ` · “${s.frase}”` : ""}`
			})
		),
		actions
	);
}

export function schedulesWidget() {
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });

	async function paint() {
		list.replaceChildren(h("div", { class: "empty" }, "Carregando…"));
		let all;
		try {
			all = await getJson(base());
		} catch (err) {
			list.replaceChildren(h("div", { class: "empty", role: "alert" }, err.message));
			return;
		}
		all = (Array.isArray(all) ? all : []).sort(
			(a, b) =>
				(weekly(a) ? a.dia_semana : -1) - (weekly(b) ? b.dia_semana : -1) ||
				a.hora * 60 + a.minuto - (b.hora * 60 + b.minuto)
		);
		count.textContent = `${all.length}`;
		const open = (s) => openEditor(s, paint);
		list.replaceChildren(
			...(all.length
				? all.map((s) => row(s, open, paint))
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Nenhum agendamento" }),
							"A Ravena pode fechar e abrir o grupo sozinha, uma vez ou toda semana."
						)
					])
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Agendamentos" },
		h("div", { class: "card-head" }, h("h2", { text: "Abrir e fechar o grupo" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Vale na hora, sem a barra de salvar. Até 4 agendamentos por dia."
			}),
			h(
				"div",
				{ class: "toolbar" },
				h(
					"button",
					{ type: "button", class: "btn btn-primary", onClick: () => openEditor(null, paint) },
					icon("plus"),
					"Novo agendamento"
				)
			),
			list
		)
	);
}
