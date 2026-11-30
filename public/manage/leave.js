import { h, icon, sheet, busy, sendJson } from "./kit.js";
import { store } from "./store.js";

function goodbye() {
	document.getElementById("savebar").hidden = true;
	document.getElementById("nav").replaceChildren();
	document.getElementById("main").replaceChildren(
		h(
			"div",
			{ class: "state" },
			icon("hand"),
			h("h2", { text: "Até a próxima!" }),
			h("p", {
				text: "A Ravena saiu do grupo. Para trazer de volta ou falar com o moothz, use o !grupao."
			})
		)
	);
}

function confirmLeave() {
	const error = h("p", { class: "setting-error", role: "alert" });
	const go = h(
		"button",
		{ type: "button", class: "btn btn-danger" },
		icon("logout"),
		"Sair do grupo"
	);
	const ui = sheet({
		title: "Tirar a Ravena do grupo?",
		compact: true,
		body: h(
			"div",
			{},
			h(
				"div",
				{ class: "banner banner-danger" },
				icon("alert"),
				h(
					"span",
					{},
					"Ela se despede no grupo e sai na hora. Este link do painel deixa de valer, e as configurações ficam guardadas para quando ela voltar."
				)
			),
			error
		),
		foot: [
			h(
				"button",
				{ type: "button", class: "btn btn-ghost", onClick: () => ui.close("cancel") },
				"Cancelar"
			),
			go
		]
	});
	go.addEventListener("click", () =>
		busy(go, "Saindo…", async () => {
			try {
				await sendJson("POST", "/api/group/leave-friendly", { groupId: store.draft.id });
				ui.close("left");
				goodbye();
			} catch (err) {
				error.textContent = err.message;
			}
		})
	);
}

export function leaveWidget() {
	return h(
		"section",
		{ class: "card", "aria-label": "Tirar a Ravena do grupo" },
		h("div", { class: "card-head" }, h("h2", { text: "Tirar a Ravena do grupo" })),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Saída amigável. Ela se despede e sai, sem precisar remover pelo WhatsApp."
			}),
			h(
				"button",
				{ type: "button", class: "btn btn-danger", onClick: confirmLeave },
				icon("logout"),
				"Tirar do grupo"
			)
		)
	);
}
