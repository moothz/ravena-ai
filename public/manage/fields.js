import { h, icon, clone, same } from "./kit.js";
import { read, write, isChanged, subscribe, store as state } from "./store.js";

let uid = 0;
let scope = [];

export function track(off) {
	scope.push(off);
}

export function resetScope() {
	for (const off of scope) off();
	scope = [];
}

const nextId = () => `f${++uid}`;

const shown = (spec, root) => {
	const raw = read(spec.path, root);
	return spec.fromModel ? spec.fromModel(raw, root) : raw;
};

const valueOf = (spec) => shown(spec, state.draft);

function store(spec, value) {
	if (same(shown(spec, state.original), value)) {
		write(spec.path, clone(read(spec.path, state.original)));
		return;
	}
	write(spec.path, spec.toModel ? spec.toModel(value) : value);
}

export function validateField(spec) {
	if (!spec.validate || (spec.when && !spec.when())) return null;
	return spec.validate(valueOf(spec)) || null;
}

function shell(spec, control, { inline = false } = {}) {
	const id = control.id || control.querySelector?.("input,textarea,select")?.id;
	const hintId = spec.hint ? `${id}-hint` : null;
	const error = h("p", { class: "setting-error", role: "alert", hidden: true });
	const row = h(
		"div",
		{ class: `setting ${inline ? "inline" : "stack"}`, "data-path": spec.path },
		h("label", { class: "setting-label", for: id, text: spec.label }),
		h("div", { class: "setting-control" }, control),
		spec.hint ? h("p", { class: "setting-hint", id: hintId, text: spec.hint }) : null,
		error
	);
	if (hintId)
		control.querySelector?.("input,textarea,select")?.setAttribute("aria-describedby", hintId);
	const refresh = () => {
		row.hidden = spec.when ? !spec.when() : false;
		row.toggleAttribute("data-changed", isChanged(spec.path));
		const message = validateField(spec);
		error.hidden = !message;
		error.textContent = message || "";
		control
			.querySelector?.("input,textarea")
			?.setAttribute("aria-invalid", message ? "true" : "false");
	};
	refresh();
	track(subscribe(refresh));
	return row;
}

const RENDER = {
	toggle(spec) {
		const id = nextId();
		const input = h("input", {
			id,
			type: "checkbox",
			role: "switch",
			checked: Boolean(valueOf(spec)),
			onChange: (e) => store(spec, e.target.checked)
		});
		return shell(
			spec,
			h("span", { class: "switch" }, input, h("span", { class: "switch-track" })),
			{ inline: true }
		);
	},

	text(spec) {
		const id = nextId();
		const input = h("input", {
			id,
			class: "input",
			type: spec.inputType || "text",
			value: valueOf(spec) ?? "",
			placeholder: spec.placeholder || "",
			maxLength: spec.maxLength,
			autocomplete: "off",
			spellcheck: spec.spellcheck ?? false,
			inputMode: spec.inputMode,
			onInput: (e) => store(spec, e.target.value)
		});
		const control = spec.prefix
			? h("div", { class: "affix" }, h("span", { class: "affix-pre", text: spec.prefix }), input)
			: input;
		return shell(spec, control);
	},

	textarea(spec) {
		const id = nextId();
		const counter = h("span", { class: "counter" });
		const update = (v) =>
			(counter.textContent = spec.maxLength ? `${v.length} / ${spec.maxLength}` : "");
		const input = h("textarea", {
			id,
			class: "textarea",
			rows: spec.rows || 4,
			maxLength: spec.maxLength,
			placeholder: spec.placeholder || "",
			value: valueOf(spec) ?? "",
			onInput: (e) => {
				update(e.target.value);
				store(spec, e.target.value);
			}
		});
		update(input.value);
		return shell(spec, h("div", {}, input, counter));
	},

	number(spec) {
		return RENDER.text({ ...spec, inputType: "number", inputMode: "numeric" });
	},

	range(spec) {
		const id = nextId();
		const out = h("output", { for: id });
		const show = (v) => (out.textContent = spec.format ? spec.format(Number(v)) : String(v));
		const input = h("input", {
			id,
			type: "range",
			min: spec.min,
			max: spec.max,
			step: spec.step || 1,
			value: valueOf(spec),
			onInput: (e) => {
				show(e.target.value);
				store(spec, Number(e.target.value));
			}
		});
		show(input.value);
		return shell(spec, h("div", { class: "range" }, input, out));
	},

	select(spec) {
		const id = nextId();
		const current = valueOf(spec);
		const input = h(
			"select",
			{ id, class: "select", onChange: (e) => store(spec, e.target.value) },
			spec.options.map((opt) =>
				h("option", { value: opt.value, selected: opt.value === current, text: opt.label })
			)
		);
		return shell(spec, input);
	},

	tags(spec) {
		const id = nextId();
		const list = h("div", { class: "tags", role: "list" });
		const input = h("input", {
			id,
			class: "input",
			placeholder: spec.placeholder || "Adicionar…",
			autocomplete: "off",
			inputMode: spec.inputMode,
			enterKeyHint: "done"
		});
		const items = () => [...(valueOf(spec) || [])];
		const paint = () =>
			list.replaceChildren(
				...items().map((item, index) =>
					h(
						"span",
						{ class: "tag", role: "listitem" },
						h("span", { text: item }),
						h(
							"button",
							{
								type: "button",
								"aria-label": `Remover ${item}`,
								onClick: () => {
									const next = items();
									next.splice(index, 1);
									store(spec, next);
									paint();
									input.focus();
								}
							},
							icon("x")
						)
					)
				)
			);
		const add = () => {
			const parts = spec.splitComma === false ? [input.value] : input.value.split(/[,\n]/);
			const next = items();
			let rejected = null;
			for (const part of parts) {
				const value = spec.normalize ? spec.normalize(part) : part.trim();
				if (!value) continue;
				const problem = spec.validateItem?.(value);
				if (problem) {
					rejected = problem;
					continue;
				}
				if (!next.includes(value)) next.push(value);
			}
			input.value = rejected ? input.value : "";
			input.setCustomValidity(rejected || "");
			if (rejected) input.reportValidity();
			store(spec, next);
			paint();
		};
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				add();
			}
		});
		input.addEventListener("input", () => input.setCustomValidity(""));
		paint();
		const addBtn = h(
			"button",
			{ type: "button", class: "btn btn-icon", "aria-label": "Adicionar", onClick: add },
			icon("plus")
		);
		return shell(spec, h("div", {}, list, h("div", { class: "tag-add" }, input, addBtn)));
	},

	custom(spec) {
		const el = spec.render();
		el.setAttribute("data-path", spec.path);
		return el;
	}
};

export function renderField(spec) {
	return RENDER[spec.type](spec);
}

export function card(title, fields, extra) {
	return h(
		"section",
		{ class: "card", "aria-label": title, "data-card": title || undefined },
		title ? h("div", { class: "card-head" }, h("h2", { text: title })) : null,
		h("div", { class: "card-body" }, fields.map(renderField), extra || null)
	);
}
