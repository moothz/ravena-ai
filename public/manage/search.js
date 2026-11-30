import { h, icon } from "./kit.js";
import { SECTIONS } from "./sections.js";

const MAX_HITS = 12;

export const normalize = (value) =>
	String(value || "")
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase();

const byId = (id) => SECTIONS.find((s) => s.id === id);

export function trail(section) {
	const parent = section.parent ? byId(section.parent) : null;
	return parent ? `${parent.title} › ${section.title}` : section.title;
}

// O título do cartão e da seção não entram no texto dos campos: se entrassem, buscar
// "palavras" acenderia todos os campos do cartão "Palavras e pessoas".
function entry(section, { label, hint, keywords, card, target }) {
	const where = card && card !== section.title ? `${trail(section)} › ${card}` : trail(section);
	return {
		section,
		label,
		where,
		target,
		kind: target.card ? 1 : Object.keys(target).length ? 0 : 2,
		title: normalize(label),
		text: normalize([label, hint, ...(keywords || [])].join(" "))
	};
}

let index = null;

function buildIndex() {
	const out = [];
	for (const section of SECTIONS) {
		out.push(entry(section, { label: section.title, hint: section.intro, target: {} }));
		for (const c of section.cards) {
			out.push(entry(section, { label: c.title, target: { card: c.title } }));
			for (const f of c.fields) {
				if (!f.label) continue;
				out.push(entry(section, { ...f, card: c.title, target: { path: f.path } }));
			}
		}
		for (const f of section.find || []) {
			const target = f.tool !== undefined ? { tool: f.tool } : { widget: f.widget };
			out.push(entry(section, { ...f, target }));
		}
	}
	return out;
}

/** Resultados para a busca, os mais parecidos com o nome primeiro. */
export function search(query) {
	const words = normalize(query).split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	index ||= buildIndex();
	const order = (hit) => SECTIONS.indexOf(hit.section);
	return index
		.filter((hit) => words.every((w) => hit.text.includes(w)))
		.map((hit) => {
			const joined = words.join(" ");
			const atWord = hit.title.startsWith(joined) || hit.title.includes(` ${joined}`);
			const score = atWord ? 0 : hit.title.includes(joined) ? 1 : 2;
			return { hit, score };
		})
		.sort((a, b) => a.score - b.score || a.hit.kind - b.hit.kind || order(a.hit) - order(b.hit))
		.map((r) => r.hit);
}

/** Seções com algum resultado. A seção mãe conta quando uma filha tem resultado. */
export function foundSections(query) {
	const ids = new Set();
	for (const hit of search(query)) {
		ids.add(hit.section.id);
		if (hit.section.parent) ids.add(hit.section.parent);
	}
	return ids;
}

/** O elemento da página que corresponde ao resultado, se a seção estiver aberta. */
export function targetElement(root, target) {
	if (target.path) return root.querySelector(`[data-path="${CSS.escape(target.path)}"]`);
	if (target.card) return root.querySelector(`[data-card="${CSS.escape(target.card)}"]`);
	if (target.tool !== undefined) return root.querySelector(`[data-tool="${target.tool}"]`);
	if (target.widget !== undefined) return root.querySelector(`[data-widget="${target.widget}"]`);
	return null;
}

/**
 * Campo de busca da barra do topo. No celular, abre por cima do nome do grupo.
 * `onPick(hit)` leva até o resultado; `onQuery(query)` repinta as bolinhas.
 */
export function mountSearch(host, topbar, { onPick, onQuery }) {
	const listId = "search-results";
	const input = h("input", {
		id: "search-input",
		class: "search-input",
		type: "search",
		placeholder: "Buscar configuração",
		autocomplete: "off",
		spellcheck: "false",
		enterKeyHint: "search",
		role: "combobox",
		"aria-label": "Buscar configuração",
		"aria-expanded": "false",
		"aria-controls": listId,
		"aria-autocomplete": "list"
	});
	const results = h("div", {
		class: "search-results",
		id: listId,
		role: "listbox",
		"aria-label": "Resultados da busca",
		hidden: true
	});
	const status = h("span", { class: "sr-only", role: "status" });
	let hits = [];
	let active = -1;

	const open = h(
		"button",
		{
			type: "button",
			class: "search-open",
			"aria-label": "Buscar configuração",
			onClick: () => {
				topbar.setAttribute("data-searching", "");
				input.focus();
				if (input.value) paint();
			}
		},
		icon("search")
	);
	const close = h(
		"button",
		{
			type: "button",
			class: "search-close",
			"aria-label": "Fechar a busca",
			onClick: () => {
				input.value = "";
				hide();
				topbar.removeAttribute("data-searching");
				onQuery("");
				open.focus();
			}
		},
		icon("x")
	);

	function hide() {
		results.hidden = true;
		input.setAttribute("aria-expanded", "false");
		input.removeAttribute("aria-activedescendant");
		active = -1;
	}

	function setActive(i) {
		active = i;
		[...results.querySelectorAll("[role=option]")].forEach((el, n) =>
			el.setAttribute("aria-selected", n === i ? "true" : "false")
		);
		const el = results.querySelector(`#sr-${i}`);
		if (el) {
			input.setAttribute("aria-activedescendant", el.id);
			el.scrollIntoView({ block: "nearest" });
		} else input.removeAttribute("aria-activedescendant");
	}

	function pick(i) {
		const hit = hits[i];
		if (!hit) return;
		hide();
		input.blur();
		onPick(hit);
	}

	function paint() {
		const query = input.value.trim();
		hits = search(query).slice(0, MAX_HITS);
		if (!query) {
			hide();
			status.textContent = "";
			return;
		}
		results.replaceChildren(
			...(hits.length
				? hits.map((hit, i) =>
						h(
							"div",
							{
								id: `sr-${i}`,
								class: "search-hit",
								role: "option",
								"aria-selected": "false",
								onMousedown: (e) => e.preventDefault(),
								onClick: () => pick(i)
							},
							h("span", { class: "search-hit-label", text: hit.label }),
							h("span", { class: "search-hit-where", text: hit.where })
						)
					)
				: [h("p", { class: "search-empty", text: `Nada encontrado para “${query}”.` })])
		);
		results.hidden = false;
		input.setAttribute("aria-expanded", "true");
		setActive(-1);
		status.textContent = hits.length
			? `${hits.length} resultado${hits.length > 1 ? "s" : ""}`
			: "Nenhum resultado";
	}

	input.addEventListener("input", () => {
		paint();
		onQuery(input.value.trim());
	});
	input.addEventListener("focus", () => input.value.trim() && paint());
	input.addEventListener("blur", () => setTimeout(hide, 120));
	input.addEventListener("keydown", (e) => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			if (results.hidden) paint();
			if (!hits.length) return;
			e.preventDefault();
			const step = e.key === "ArrowDown" ? 1 : -1;
			setActive((active + step + hits.length) % hits.length);
		} else if (e.key === "Enter") {
			e.preventDefault();
			pick(active >= 0 ? active : 0);
		} else if (e.key === "Escape") {
			if (!results.hidden) hide();
			else if (topbar.hasAttribute("data-searching")) close.click();
			else if (input.value) {
				input.value = "";
				onQuery("");
			}
		}
	});

	host.replaceChildren(
		open,
		h("div", { class: "search-box" }, icon("search"), input, close),
		results,
		status
	);
	host.hidden = false;
	return { query: () => input.value.trim() };
}
