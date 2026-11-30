import { h, icon, sheet, confirmInline, clone } from "./kit.js";
import { read, write } from "./store.js";

export const LIMITS = {
	defaultHours: 24,
	maxHours: 720,
	maxUses: 1000,
	maxRules: 50,
	maxCommandLength: 50
};

const PATH = "commandLimits";

const rules = () => (Array.isArray(read(PATH)) ? read(PATH) : []);

const cleanCommand = (name) =>
	String(name || "")
		.trim()
		.toLowerCase()
		.replace(/^[!/.#]+/, "");

function checkLimit(rule, list, index) {
	if (!rule.command || /\s/.test(rule.command)) return "Informe o nome do comando, sem espaços.";
	if (rule.command.length > LIMITS.maxCommandLength)
		return `O nome do comando vai até ${LIMITS.maxCommandLength} letras.`;
	if (!Number.isInteger(rule.maxUses) || rule.maxUses < 1 || rule.maxUses > LIMITS.maxUses)
		return `O limite de usos vai de 1 a ${LIMITS.maxUses}.`;
	if (!Number.isInteger(rule.hours) || rule.hours < 1 || rule.hours > LIMITS.maxHours)
		return `O intervalo vai de 1 a ${LIMITS.maxHours} horas.`;
	if (list.some((r, i) => i !== index && r.command === rule.command))
		return `O comando ${rule.command} já tem um limite. Edite o que existe.`;
	if (index === null && list.length >= LIMITS.maxRules)
		return `O grupo já tem ${LIMITS.maxRules} comandos com frequência, o máximo.`;
	return null;
}

const describe = (rule) =>
	`${rule.maxUses}x a cada ${rule.hours}h · ${rule.scope === "user" ? "por pessoa" : "no grupo todo"}`;

function numberField(id, label, hint, value, max) {
	const input = h("input", {
		id,
		class: "input",
		type: "number",
		inputMode: "numeric",
		min: 1,
		max,
		step: 1,
		value
	});
	return {
		input,
		el: h(
			"div",
			{ class: "field" },
			h("label", { for: id, text: label }),
			input,
			h("p", { class: "field-hint", text: hint })
		)
	};
}

function switchRow(id, label, hint, checked) {
	const input = h("input", { id, type: "checkbox", role: "switch", checked });
	const hintEl = h("p", { class: "setting-hint", text: hint });
	return {
		input,
		hintEl,
		el: h(
			"div",
			{ class: "setting inline" },
			h("label", { class: "setting-label", for: id, text: label }),
			h(
				"div",
				{ class: "setting-control" },
				h("span", { class: "switch" }, input, h("span", { class: "switch-track" }))
			),
			hintEl
		)
	};
}

const scopeHint = (perUser) =>
	perUser
		? "Cada pessoa pode usar o comando até o limite dentro do intervalo."
		: "O limite é dividido entre todos do grupo.";

function openEditor(index, onDone) {
	const existing = index === null ? null : rules()[index];
	const command = h("input", {
		id: "limit-command",
		class: "input",
		value: existing?.command || "",
		placeholder: "sticker",
		autocapitalize: "off",
		autocomplete: "off",
		spellcheck: "false",
		maxLength: LIMITS.maxCommandLength + 1,
		autofocus: true
	});
	const uses = numberField(
		"limit-uses",
		"Quantas vezes",
		`De 1 a ${LIMITS.maxUses}.`,
		existing?.maxUses ?? "",
		LIMITS.maxUses
	);
	const hours = numberField(
		"limit-hours",
		"A cada quantas horas",
		`De 1 a ${LIMITS.maxHours}. Sem valor, vale ${LIMITS.defaultHours} horas.`,
		existing?.hours ?? LIMITS.defaultHours,
		LIMITS.maxHours
	);
	const perUser = switchRow(
		"limit-per-user",
		"Contar por pessoa",
		scopeHint(existing?.scope === "user"),
		existing?.scope === "user"
	);
	perUser.input.addEventListener("change", (e) => {
		perUser.hintEl.textContent = scopeHint(e.target.checked);
	});
	const admins = switchRow(
		"limit-ignore-admins",
		"Admins fora do limite",
		"Admins do grupo usam o comando sem contar.",
		existing?.ignoreAdmins === true
	);
	const error = h("p", { class: "setting-error", role: "alert" });

	const apply = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("check"),
		existing ? "Aplicar" : "Adicionar"
	);
	const removeHost = h("div", {});
	if (existing) {
		removeHost.append(
			h(
				"button",
				{
					type: "button",
					class: "btn btn-danger",
					onClick: () =>
						confirmInline(removeHost, {
							message: `Tirar o limite de ${existing.command}?`,
							confirmLabel: "Tirar",
							onConfirm: async () => {
								const next = clone(rules());
								next.splice(index, 1);
								write(PATH, next);
								ui.close("removed");
								onDone();
							}
						})
				},
				icon("trash"),
				h("span", { class: "sr-only", text: "Tirar limite" })
			)
		);
	}

	const ui = sheet({
		title: existing ? `Frequência de ${existing.command}` : "Nova frequência",
		compact: true,
		body: h(
			"div",
			{},
			h(
				"div",
				{ class: "field" },
				h("label", { for: "limit-command", text: "Comando" }),
				command,
				h("p", { class: "field-hint", text: "O nome sem o prefixo, como sticker." })
			),
			h("div", { class: "two" }, uses.el, hours.el),
			perUser.el,
			admins.el,
			error
		),
		foot: [removeHost, apply]
	});

	ui.body.addEventListener("input", () => (error.textContent = ""));
	ui.body.addEventListener("change", () => (error.textContent = ""));
	apply.addEventListener("click", () => {
		const hoursRaw = hours.input.value.trim();
		const rule = {
			command: cleanCommand(command.value),
			maxUses: Number(uses.input.value),
			hours: hoursRaw === "" ? LIMITS.defaultHours : Number(hoursRaw),
			scope: perUser.input.checked ? "user" : "global",
			ignoreAdmins: admins.input.checked
		};
		const list = rules();
		const problem = checkLimit(rule, list, index);
		if (problem) {
			error.textContent = problem;
			return;
		}
		const next = clone(list);
		if (index === null) next.push(rule);
		else next[index] = rule;
		write(PATH, next);
		ui.close("applied");
		onDone();
	});
}

export function limitsWidget() {
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });
	const add = h(
		"button",
		{ type: "button", class: "btn btn-primary", onClick: () => openEditor(null, paint) },
		icon("plus"),
		"Nova frequência"
	);

	function paint() {
		const all = rules();
		count.textContent = `${all.length}`;
		add.disabled = all.length >= LIMITS.maxRules;
		list.replaceChildren(
			...(all.length
				? all.map((rule, i) =>
						h(
							"button",
							{ type: "button", class: "cmd-item", onClick: () => openEditor(i, paint) },
							h("span", { class: "cmd-trigger", text: rule.command }),
							h(
								"span",
								{ class: "cmd-meta" },
								rule.ignoreAdmins ? h("span", { class: "badge", text: "admins livres" }) : null
							),
							h("span", { class: "cmd-preview", text: describe(rule) })
						)
					)
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Nenhum limite" }),
							"Todo comando pode ser usado sem contar vezes."
						)
					])
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Frequência de comandos" },
		h("div", { class: "card-head" }, h("h2", { text: "Frequência de comandos" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Limita quantas vezes um comando pode ser usado num intervalo. Salve na barra de baixo."
			}),
			h("div", { class: "toolbar" }, add),
			list
		)
	);
}
