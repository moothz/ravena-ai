import { h, icon, toast, confirmInline, sendJson, clone } from "./kit.js";
import { read, write, store } from "./store.js";
import { nickForId } from "./members.js";

const PATH = "warnings";

const warnings = () => (Array.isArray(read(PATH)) ? read(PATH) : []);
const numberOf = (w) => String(w?.numero || "").trim() || String(w?.jid || "").split("@")[0];
const countOf = (w) => (Number.isFinite(Number(w?.count)) ? Math.max(1, Number(w.count)) : 1);
const level = (n) => (n <= 1 ? "⚠️" : n === 2 ? "🚨" : "🚨🚔");

async function remove(body) {
	const result = await sendJson("POST", "/api/group-warnings/remove", {
		groupId: store.draft.id,
		...body
	});
	const next = Array.isArray(result.warnings) ? result.warnings : [];
	store.original.warnings = clone(next);
	write(PATH, next);
	return result;
}

function row(w, paint) {
	const number = numberOf(w);
	const count = countOf(w);
	const nick = nickForId(w.jid || number);
	const actions = h("div", {});
	actions.append(
		h(
			"button",
			{
				type: "button",
				class: "btn btn-icon",
				"aria-label": `Tirar advertências de ${number}`,
				onClick: () =>
					confirmInline(actions, {
						message: `Tirar as advertências de ${nick || number}?`,
						confirmLabel: "Tirar",
						onConfirm: async () => {
							try {
								await remove({ numero: number });
								toast("Advertências tiradas.", "ok");
								paint();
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
		{ class: "warn-row" },
		h(
			"div",
			{ class: "warn-who" },
			h("span", { class: "member-number", text: number }),
			nick ? h("span", { class: "cmd-preview", text: nick }) : null
		),
		h("span", { class: "badge", text: `${level(count)} ${count} aviso${count > 1 ? "s" : ""}` }),
		actions
	);
}

export function warningsWidget() {
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });
	const clearHost = h("div", { class: "toolbar" });

	function paint() {
		const all = [...warnings()].sort((a, b) => countOf(b) - countOf(a));
		count.textContent = `${all.length}`;
		list.replaceChildren(
			...(all.length
				? all.map((w) => row(w, paint))
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Ninguém advertido" }),
							"Admins dão advertência com ",
							h("code", { class: "nowrap", text: "!g-advertir" }),
							" marcando a pessoa."
						)
					])
		);
		clearHost.replaceChildren(
			all.length > 1
				? h(
						"button",
						{
							type: "button",
							class: "btn btn-danger",
							onClick: () =>
								confirmInline(clearHost, {
									message: `Tirar as advertências de ${all.length} pessoas?`,
									confirmLabel: "Tirar todas",
									onConfirm: async () => {
										try {
											await remove({ all: true });
											toast("Advertências zeradas.", "ok");
											paint();
										} catch (err) {
											toast(err.message, "error");
										}
									}
								})
						},
						icon("trash"),
						"Tirar todas"
					)
				: ""
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Advertências" },
		h("div", { class: "card-head" }, h("h2", { text: "Advertências" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Tirar vale na hora, sem a barra de salvar."
			}),
			list,
			clearHost
		)
	);
}
