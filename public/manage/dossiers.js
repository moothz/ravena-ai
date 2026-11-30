import { h, getJson } from "./kit.js";
import { store } from "./store.js";

const score = (item) => {
	const n = Number(item?.problematic_score);
	return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n))) : null;
};

const tone = (n) => (n === null ? "" : n >= 7 ? "high" : n >= 4 ? "medium" : "low");

function when(value) {
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? "Data desconhecida"
		: date.toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
}

function entry(item, latest) {
	const n = score(item);
	return h(
		"details",
		{ class: "dossier", open: latest },
		h(
			"summary",
			{},
			h("span", { class: "dossier-date", text: when(item?.created_at) }),
			h("span", {
				class: "dossier-score",
				"data-tone": tone(n),
				text: n === null ? "Sem nota" : `Nota ${n}/10`
			})
		),
		item?.type ? h("p", { class: "dossier-type", text: String(item.type) }) : null,
		h("p", { class: "dossier-summary", text: item?.summary ? String(item.summary) : "Sem resumo." })
	);
}

export function dossiersWidget() {
	const list = h("div", { class: "dossier-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });

	async function paint() {
		list.replaceChildren(h("div", { class: "empty" }, "Carregando…"));
		let all;
		try {
			all = await getJson("/api/group-dossier-history", { groupId: store.draft.id });
		} catch (err) {
			list.replaceChildren(h("div", { class: "empty", role: "alert" }, err.message));
			return;
		}
		all = Array.isArray(all) ? all : [];
		count.textContent = `${all.length}`;
		list.replaceChildren(
			...(all.length
				? all.map((item, i) => entry(item, i === 0))
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Nenhum dossiê ainda" }),
							"A Ravena analisa a conversa do grupo sozinha, de tempos em tempos."
						)
					])
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Dossiês" },
		h("div", { class: "card-head" }, h("h2", { text: "Dossiês" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Análises que a Ravena faz da conversa, com nota de 0 a 10. Quanto maior a nota, mais preocupante o conteúdo e maior a chance de a Ravena sair do grupo se houver denúncia. Mostra as 15 mais recentes."
			}),
			list
		)
	);
}
