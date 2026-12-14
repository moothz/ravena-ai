import { h, icon, toast, busy, getJson, sendJson, token } from "./kit.js";
import { store, load, changes, commit, discard, subscribe, isChanged, write } from "./store.js";
import { SECTIONS, renderCards, allFields, beforeSave } from "./sections.js";
import { resetScope, validateField } from "./fields.js";
import { loadVariables } from "./preview.js";
import { commandsWidget, loadCommands } from "./commands.js";
import { greetingsWidget } from "./greetings.js?v=20261214-boas-vindas-fix";
import { mountSearch, foundSections, search, targetElement } from "./search.js";

const WIDGET_PATHS = { greetings: ["greetings", "farewells"] };

const main = document.getElementById("main");
const nav = document.getElementById("nav");
const savebar = document.getElementById("savebar");
const savebarText = document.getElementById("savebar-text");

const sectionPaths = (section) => [
	...section.cards.flatMap((c) => c.fields.map((f) => f.path)),
	...(WIDGET_PATHS[section.widget] || []),
	...(section.paths || [])
];

const childrenOf = (section) => SECTIONS.filter((s) => s.parent === section.id);

const sectionChanged = (section) =>
	sectionPaths(section).some((p) => isChanged(p)) || childrenOf(section).some(sectionChanged);

let query = "";
let found = new Set();
let pending = null;

function current() {
	const id = location.hash.replace(/^#\/?/, "");
	return SECTIONS.find((s) => s.id === id) || SECTIONS[0];
}

function dot(section) {
	if (found.has(section.id))
		return h("span", { class: "nav-dot", "data-found": "", title: "Tem resultado da busca" });
	if (sectionChanged(section))
		return h("span", { class: "nav-dot", title: "Alterações não salvas" });
	return null;
}

function navLink(section, active, extra = {}) {
	return h(
		"a",
		{ href: `#/${section.id}`, "aria-current": section === active ? "page" : undefined, ...extra },
		icon(section.icon),
		h("span", { text: section.title }),
		dot(section)
	);
}

function paintHub(box, section) {
	box.replaceChildren(
		...childrenOf(section).map((k) =>
			h(
				"a",
				{ class: "subnav-item", href: `#/${k.id}` },
				icon(k.icon),
				h(
					"span",
					{ class: "subnav-text" },
					h("strong", { text: k.title }),
					h("span", { text: typeof k.blurb === "function" ? k.blurb() : k.blurb || "" })
				),
				dot(k)
			)
		)
	);
}

function paintNav() {
	const active = current();
	nav.replaceChildren(
		...SECTIONS.filter((s) => !s.parent).flatMap((s) => {
			const kids = childrenOf(s);
			const link = navLink(s, active, {
				"data-parent-active": active.parent === s.id ? "" : undefined
			});
			if (!kids.length) return [link];
			return [
				link,
				h(
					"div",
					{ class: "nav-sub", role: "group", "aria-label": `Itens de ${s.title}` },
					kids.map((k) => navLink(k, active, { class: "nav-child" }))
				)
			];
		})
	);
	const hub = main.querySelector(".subnav");
	if (hub) paintHub(hub, active);
}

function markFound() {
	for (const el of main.querySelectorAll("[data-found]")) el.removeAttribute("data-found");
	const section = current();
	for (const hit of search(query)) {
		if (hit.section !== section) continue;
		targetElement(main, hit.target)?.setAttribute("data-found", "");
	}
}

function reveal(target) {
	let el = targetElement(main, target);
	if (!el) return;
	if (el.hidden || !el.offsetParent) el = el.closest(".card") || el;
	el.scrollIntoView({ block: "center", behavior: "smooth" });
	el.classList.remove("flash");
	void el.offsetWidth;
	el.classList.add("flash");
	setTimeout(() => el.classList.remove("flash"), 1800);
}

function onQuery(value) {
	query = value;
	found = foundSections(value);
	paintNav();
	markFound();
}

function onPick(hit) {
	if (current() === hit.section) return reveal(hit.target);
	pending = hit.target;
	location.hash = `#/${hit.section.id}`;
}

function hero() {
	const box = h("div", { class: "hero" });
	const paint = () => {
		const paused = Boolean(store.draft.paused);
		box.toggleAttribute("data-paused", paused);
		const input = h("input", {
			type: "checkbox",
			role: "switch",
			id: "bot-on",
			checked: !paused,
			onChange: (e) => {
				const paused = !e.target.checked;
				write("paused", paused === Boolean(store.original.paused) ? store.original.paused : paused);
				paint();
				document.getElementById("bot-on").focus();
			}
		});
		box.replaceChildren(
			h(
				"div",
				{ class: "hero-text" },
				h(
					"label",
					{ for: "bot-on" },
					h("strong", { text: paused ? "Ravena pausada" : "Ravena ativa" })
				),
				h("span", {
					text: paused
						? "Ela não responde a nenhum comando neste grupo."
						: "Respondendo normalmente neste grupo."
				})
			),
			h("span", { class: "switch" }, input, h("span", { class: "switch-track" }))
		);
	};
	paint();
	return box;
}

function render() {
	resetScope();
	const section = current();
	const parent = section.parent ? SECTIONS.find((s) => s.id === section.parent) : null;
	const parts = [
		h(
			"header",
			{ class: "page-head" },
			parent
				? h("a", { class: "page-back", href: `#/${parent.id}` }, icon("left"), parent.title)
				: null,
			h("h1", { text: section.title }),
			h("p", { text: section.intro })
		)
	];
	if (section.id === "inicio") parts.push(hero());
	if (childrenOf(section).length)
		parts.push(h("nav", { class: "subnav", "aria-label": `Itens de ${section.title}` }));
	const widgets = [];
	if (section.widget === "commands") widgets.push(commandsWidget());
	if (section.widget === "greetings") widgets.push(...greetingsWidget());
	widgets.forEach((el, i) => el.setAttribute("data-widget", String(i)));
	parts.push(...widgets);
	parts.push(...renderCards(section));
	(section.tools || []).forEach((tool, i) => {
		const el = tool({ refresh: render });
		el.setAttribute("data-tool", String(i));
		parts.push(el);
	});
	main.replaceChildren(...parts);
	paintNav();
	markFound();
	document.title = `${section.title} · ${store.draft.name || "Grupo"} · Ravena`;
	if (pending) {
		const target = pending;
		pending = null;
		requestAnimationFrame(() => reveal(target));
	}
}

function paintSavebar() {
	const count = Object.keys(changes()).length;
	savebar.hidden = count === 0;
	savebarText.textContent = count === 1 ? "1 alteração" : `${count} alterações`;
	paintNav();
}

async function save(btn) {
	const invalid = allFields().find((f) => validateField(f));
	if (invalid) {
		toast(`${invalid.label}: ${validateField(invalid)}`, "error");
		if (current() !== invalid.section) location.hash = `#/${invalid.section.id}`;
		return;
	}
	beforeSave();
	const diff = changes();
	if (!Object.keys(diff).length) return paintSavebar();
	await busy(btn, "Salvando…", async () => {
		try {
			await sendJson("POST", "/api/update-group", { groupId: store.draft.id, changes: diff });
			commit();
			document.getElementById("group-name").textContent = store.draft.name || "Grupo";
			toast("Alterações salvas.", "ok");
		} catch (err) {
			toast(err.message, "error");
		}
	});
}

function startTimer(expiresAt) {
	const el = document.getElementById("session");
	el.hidden = false;
	const tick = () => {
		const left = expiresAt - Date.now();
		if (left <= 0) {
			el.textContent = "expirou";
			el.setAttribute("data-low", "");
			clearInterval(timer);
			toast("O link expirou. Peça outro com !g-painel para continuar salvando.", "error");
			return;
		}
		const m = Math.floor(left / 60000);
		const s = Math.floor((left % 60000) / 1000);
		el.textContent =
			m >= 60
				? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`
				: `${m}:${String(s).padStart(2, "0")}`;
		el.toggleAttribute("data-low", left < 5 * 60000);
		el.setAttribute("aria-label", `O link expira em ${m} minutos`);
	};
	const timer = setInterval(tick, 1000);
	tick();
}

function fail(title, message) {
	main.replaceChildren(
		h(
			"div",
			{ class: "state" },
			icon("alert"),
			h("h2", { text: title }),
			h("p", { text: message }),
			h("a", { class: "btn", href: `${location.pathname}?classic=1` }, "Abrir o painel clássico")
		)
	);
}

async function boot() {
	if (!token) return fail("Link incompleto", "Peça um novo link com !g-painel no grupo.");
	let session;
	try {
		session = await getJson("/api/validate-token");
	} catch (err) {
		return fail("Não deu para abrir", err.message);
	}
	if (!session?.valid) return fail("Link expirado", "Peça um novo link com !g-painel no grupo.");
	store.session = session;
	try {
		const [group] = await Promise.all([
			getJson("/api/group", { id: session.groupId }),
			loadVariables()
		]);
		load(group);
		await loadCommands().catch(() => (store.commands = []));
	} catch (err) {
		return fail("Não deu para carregar o grupo", err.message);
	}

	document.getElementById("group-name").textContent = store.draft.name || "Grupo";
	startTimer(new Date(session.expiresAt).getTime());

	subscribe(paintSavebar);
	mountSearch(document.getElementById("search"), document.querySelector(".topbar"), {
		onPick,
		onQuery
	});

	document.getElementById("btn-save").addEventListener("click", (e) => save(e.currentTarget));
	document.getElementById("btn-discard").addEventListener("click", () => {
		discard();
		render();
		toast("Alterações descartadas.");
	});
	window.addEventListener("hashchange", () => {
		const target = pending;
		render();
		if (target) return;
		main.focus({ preventScroll: true });
		window.scrollTo(0, 0);
	});
	window.addEventListener("beforeunload", (e) => {
		if (Object.keys(changes()).length) {
			e.preventDefault();
			e.returnValue = "";
		}
	});
	render();
}

boot();
