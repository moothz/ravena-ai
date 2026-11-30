import { h, icon, toast, sendJson, clone, busy } from "./kit.js";
import { store } from "./store.js";

export const MONITORING = { maxRules: 15, minWordLength: 5, minRegexLength: 2 };

const TYPES = { word: "Palavra ou frase", regex: "Regex" };

const data = () => store.draft?.monitoring || {};
const rules = () => (Array.isArray(data().rules) ? data().rules : []);
const occurrences = () => (Array.isArray(data().occurrences) ? data().occurrences : []);
const unread = () => occurrences().filter((o) => !o.is_read);

function keep(patch) {
	const next = { rules: rules(), occurrences: occurrences(), ...patch };
	store.draft.monitoring = next;
	store.original.monitoring = clone(next);
}

function toRegex(input) {
	const match = input.match(/^\/(.+)\/([gimsuyvd]*)$/);
	return match ? new RegExp(match[1], match[2]) : new RegExp(input, "i");
}

function checkRule(type, pattern) {
	if (rules().length >= MONITORING.maxRules)
		return `O grupo já vigia ${MONITORING.maxRules} regras, o máximo. Tire uma para pôr outra.`;
	if (type === "word") {
		if (pattern.length < MONITORING.minWordLength)
			return `A palavra ou frase precisa de pelo menos ${MONITORING.minWordLength} letras.`;
		if (rules().some((r) => r.type === "word" && r.pattern.toLowerCase() === pattern.toLowerCase()))
			return "Essa palavra já está sendo vigiada.";
		return null;
	}
	if (pattern.length < MONITORING.minRegexLength)
		return `O regex precisa de pelo menos ${MONITORING.minRegexLength} caracteres.`;
	try {
		toRegex(pattern);
	} catch (err) {
		return `Regex inválido: ${err.message}`;
	}
	if (rules().some((r) => r.type === "regex" && r.pattern === pattern))
		return "Esse regex já está sendo vigiado.";
	return null;
}

async function removeRule(rule, paint) {
	try {
		const result = await sendJson("DELETE", "/api/group-monitoring/rule", {
			groupId: store.draft.id,
			ruleId: rule.id
		});
		keep({ rules: Array.isArray(result.rules) ? result.rules : [] });
		toast("Regra tirada.", "ok");
		paint();
	} catch (err) {
		toast(err.message, "error");
	}
}

function regexRow(rule, paint) {
	const result = h("span", { class: "mon-test-result", "aria-live": "polite" });
	const id = `mon-test-${rule.id}`;
	const sample = h("input", {
		id,
		class: "input",
		placeholder: "Teste com uma mensagem",
		autocomplete: "off",
		onInput: () => {
			const text = sample.value;
			if (!text) {
				result.textContent = "";
				result.removeAttribute("data-tone");
				return;
			}
			let hit = false;
			try {
				hit = toRegex(rule.pattern).test(text);
			} catch {
				hit = false;
			}
			result.textContent = hit ? "Seria guardada" : "Passaria";
			result.dataset.tone = hit ? "hit" : "miss";
		}
	});
	return h(
		"div",
		{ class: "mon-regex" },
		h(
			"div",
			{ class: "mon-regex-head" },
			h("code", { class: "mon-pattern", text: rule.pattern }),
			h(
				"button",
				{
					type: "button",
					class: "btn btn-ghost btn-icon",
					"aria-label": `Tirar o regex ${rule.pattern}`,
					onClick: () => removeRule(rule, paint)
				},
				icon("trash")
			)
		),
		h("label", { for: id, class: "sr-only", text: `Testar o regex ${rule.pattern}` }),
		h("div", { class: "mon-test" }, sample, result)
	);
}

export function monitoringRulesWidget() {
	const count = h("span", { class: "badge" });
	const words = h("div", { class: "tags" });
	const regexes = h("div", { class: "mon-regex-list" });
	const empty = h("div", { class: "empty" });
	const error = h("p", { class: "setting-error", role: "alert" });
	const type = h(
		"select",
		{ id: "mon-type", class: "select", "aria-label": "Tipo de regra" },
		Object.entries(TYPES).map(([value, text]) => h("option", { value, text }))
	);
	const input = h("input", {
		id: "mon-pattern",
		class: "input",
		autocomplete: "off",
		autocapitalize: "off",
		spellcheck: "false",
		placeholder: "palavra ou frase"
	});
	const add = h("button", { type: "button", class: "btn btn-primary" }, icon("plus"), "Vigiar");

	function paint() {
		const all = rules();
		count.textContent = `${all.length}/${MONITORING.maxRules}`;
		words.replaceChildren(
			...all
				.filter((r) => r.type === "word")
				.map((r) =>
					h(
						"span",
						{ class: "tag" },
						h("span", { text: r.pattern }),
						h(
							"button",
							{
								type: "button",
								"aria-label": `Parar de vigiar ${r.pattern}`,
								onClick: () => removeRule(r, paint)
							},
							icon("x")
						)
					)
				)
		);
		regexes.replaceChildren(
			...all.filter((r) => r.type === "regex").map((r) => regexRow(r, paint))
		);
		empty.replaceChildren(
			...(all.length
				? []
				: [h("strong", { text: "Nada vigiado ainda" }), "Escolha uma palavra ou frase abaixo."])
		);
		empty.hidden = Boolean(all.length);
		add.disabled = all.length >= MONITORING.maxRules;
	}

	async function submit() {
		const pattern = input.value.trim();
		if (!pattern) return;
		const problem = checkRule(type.value, pattern);
		if (problem) {
			error.textContent = problem;
			return;
		}
		await busy(add, "Vigiando…", async () => {
			try {
				const result = await sendJson("POST", "/api/group-monitoring/rule", {
					groupId: store.draft.id,
					type: type.value,
					pattern
				});
				keep({ rules: Array.isArray(result.rules) ? result.rules : [] });
				input.value = "";
				toast("Regra adicionada.", "ok");
			} catch (err) {
				error.textContent = err.message;
			}
		});
		paint();
		input.focus();
	}

	type.addEventListener("change", () => {
		input.placeholder = type.value === "regex" ? "/comprar\\s+seguidores/i" : "palavra ou frase";
		input.classList.toggle("mono", type.value === "regex");
		error.textContent = "";
	});
	input.addEventListener("input", () => (error.textContent = ""));
	input.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			submit();
		}
	});
	add.addEventListener("click", submit);
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Palavras vigiadas" },
		h("div", { class: "card-head" }, h("h2", { text: "Palavras vigiadas" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Quando alguém manda uma destas, a Ravena guarda a mensagem com as 5 de antes e as 5 de depois, sem avisar o grupo e sem apagar nada. Vale na hora, sem a barra de salvar."
			}),
			empty,
			words,
			regexes,
			h(
				"div",
				{ class: "field" },
				h("label", { for: "mon-pattern", text: "Vigiar também" }),
				h("div", { class: "mon-add" }, type, input, add),
				error
			)
		)
	);
}

function when(value) {
	const raw = String(value || "");
	const date = new Date(
		/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw
	);
	return Number.isNaN(date.getTime())
		? "Data desconhecida"
		: date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

const lines = (list, cls) =>
	(Array.isArray(list) ? list : []).map((text) => h("p", { class: cls, text: String(text) }));

function occurrence(occ, paint) {
	const seen = Boolean(occ.is_read);
	const action = seen
		? h("span", { class: "mon-seen" }, icon("check"), "Vista")
		: h(
				"button",
				{
					type: "button",
					class: "btn",
					onClick: async (e) => {
						await busy(e.currentTarget, "Marcando…", async () => {
							try {
								await sendJson("POST", "/api/group-monitoring/mark-read", {
									groupId: store.draft.id,
									occurrenceId: occ.id
								});
								keep({
									occurrences: occurrences().map((o) =>
										o.id === occ.id ? { ...o, is_read: 1 } : o
									)
								});
							} catch (err) {
								toast(err.message, "error");
							}
						});
						paint();
					}
				},
				icon("check"),
				"Marcar como vista"
			);
	const number = String(occ.author_number || "").replace(/\D/g, "");
	return h(
		"article",
		{ class: "mon-occ", "data-seen": seen ? "1" : "0" },
		h(
			"div",
			{ class: "mon-occ-head" },
			h("span", { class: "badge", text: occ.rule_type === "regex" ? "Regex" : "Palavra" }),
			h("code", { class: "mon-pattern", text: String(occ.pattern || "") }),
			h("span", { class: "mon-occ-date", text: when(occ.created_at) })
		),
		h(
			"p",
			{ class: "mon-occ-author" },
			h("strong", { text: String(occ.author_name || "Desconhecido") }),
			number ? h("span", { class: "member-number", text: number }) : null
		),
		h(
			"div",
			{ class: "mon-lines" },
			...lines(occ.before_messages, "mon-line"),
			h("p", { class: "mon-line mon-trigger", text: String(occ.trigger_message || "") }),
			...lines(occ.after_messages, "mon-line")
		),
		h("div", { class: "mon-occ-foot" }, action)
	);
}

export function occurrencesWidget() {
	const count = h("span", { class: "badge" });
	const list = h("div", { class: "mon-occ-list", "aria-live": "polite" });
	const allHost = h("div", { class: "toolbar" });

	function paint() {
		const all = occurrences();
		const pending = unread().length;
		count.textContent = pending ? `${pending} nova${pending > 1 ? "s" : ""}` : `${all.length}`;
		list.replaceChildren(
			...(all.length
				? all.map((o) => occurrence(o, paint))
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Nenhuma ocorrência" }),
							rules().length
								? "Quando alguém mandar uma palavra vigiada, a conversa aparece aqui."
								: "Vigie uma palavra acima para começar."
						)
					])
		);
		allHost.replaceChildren(
			pending > 1
				? h(
						"button",
						{
							type: "button",
							class: "btn",
							onClick: async (e) => {
								await busy(e.currentTarget, "Marcando…", async () => {
									try {
										await sendJson("POST", "/api/group-monitoring/mark-read", {
											groupId: store.draft.id,
											all: true
										});
										keep({ occurrences: occurrences().map((o) => ({ ...o, is_read: 1 })) });
										toast("Todas marcadas como vistas.", "ok");
									} catch (err) {
										toast(err.message, "error");
									}
								});
								paint();
							}
						},
						icon("check"),
						"Marcar todas como vistas"
					)
				: ""
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Ocorrências" },
		h("div", { class: "card-head" }, h("h2", { text: "Ocorrências" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "As 100 mais recentes, da mais nova para a mais antiga. A mensagem que disparou fica em destaque."
			}),
			allHost,
			list
		)
	);
}
