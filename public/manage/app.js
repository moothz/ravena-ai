import { h, icon, toast, busy, getJson, sendJson, token } from "./kit.js";
import { store, load, changes, commit, discard, subscribe, isChanged, write } from "./store.js";
import { SECTIONS, renderCards, renderClassic, allFields, beforeSave } from "./sections.js";
import { resetScope, validateField } from "./fields.js";
import { loadVariables } from "./preview.js";
import { commandsWidget, loadCommands } from "./commands.js";
import { greetingsWidget } from "./greetings.js";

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

const sectionChanged = (section) => sectionPaths(section).some((p) => isChanged(p));

function current() {
	const id = location.hash.replace(/^#\/?/, "");
	return SECTIONS.find((s) => s.id === id) || SECTIONS[0];
}

function paintNav() {
	const active = current();
	nav.replaceChildren(
		...SECTIONS.map((s) =>
			h(
				"a",
				{ href: `#/${s.id}`, "aria-current": s === active ? "page" : undefined },
				icon(s.icon),
				h("span", { text: s.title }),
				sectionChanged(s) ? h("span", { class: "nav-dot", title: "Alterações não salvas" }) : null
			)
		)
	);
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
	const parts = [
		h(
			"header",
			{ class: "page-head" },
			h("h1", { text: section.title }),
			h("p", { text: section.intro })
		)
	];
	if (section.id === "inicio") parts.push(hero());
	if (section.widget === "commands") parts.push(commandsWidget());
	if (section.widget === "greetings") parts.push(...greetingsWidget());
	parts.push(...renderCards(section));
	const classic = renderClassic(section);
	if (classic) parts.push(classic);
	for (const tool of section.tools || []) parts.push(tool({ refresh: render }));
	main.replaceChildren(...parts);
	paintNav();
	document.title = `${section.title} · ${store.draft.name || "Grupo"} · Ravena`;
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

	document.getElementById("btn-save").addEventListener("click", (e) => save(e.currentTarget));
	document.getElementById("btn-discard").addEventListener("click", () => {
		discard();
		render();
		toast("Alterações descartadas.");
	});
	window.addEventListener("hashchange", () => {
		render();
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
