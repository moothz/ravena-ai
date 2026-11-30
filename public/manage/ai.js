import { h, icon, sheet, busy, sendJson } from "./kit.js";
import { store } from "./store.js";

const EXAMPLES = [
	"Um !bomdia que deseja bom dia com o nome da pessoa e o dia da semana",
	"Um !dado que rola um dado de 20 lados e diz se foi crítico",
	"Um !elogio com 5 elogios engraçados diferentes, sorteando um"
];

export function askAi() {
	return new Promise((resolve) => {
		let result = null;
		let waiting = false;
		const area = h("textarea", {
			id: "ai-desc",
			class: "textarea",
			rows: 4,
			maxLength: 600,
			autofocus: true,
			placeholder: "Ex.: um comando que sorteia quem paga o café, marcando a pessoa."
		});
		const error = h("p", { class: "setting-error", role: "alert", hidden: true });
		const examples = h(
			"div",
			{ class: "resp-tools", style: "margin-top:8px" },
			EXAMPLES.map((text) =>
				h("button", {
					type: "button",
					class: "btn btn-sm",
					text: text.length > 34 ? `${text.slice(0, 32)}…` : text,
					title: text,
					onClick: () => {
						area.value = text;
						area.focus();
					}
				})
			)
		);
		const go = h(
			"button",
			{ type: "button", class: "btn btn-accent" },
			icon("sparkles"),
			"Montar rascunho"
		);
		const ui = sheet({
			title: "Criar comando com IA",
			compact: true,
			body: [
				h(
					"div",
					{ class: "field" },
					h("label", { for: "ai-desc", text: "Descreva o comando" }),
					area,
					h("p", {
						class: "field-hint",
						text: "Diga o que ele faz e como deve responder. Nada é salvo antes de você revisar."
					}),
					error
				),
				h("span", { class: "field-label", text: "Ideias" }),
				examples
			],
			foot: [go],
			onClose: () => {
				if (waiting) return false;
				resolve(result);
			}
		});
		go.addEventListener("click", () =>
			busy(go, "Pensando…", async () => {
				const description = area.value.trim();
				if (description.length < 8) {
					error.textContent = "Conte um pouco mais sobre o comando.";
					error.hidden = false;
					return;
				}
				error.hidden = true;
				waiting = true;
				try {
					const body = await sendJson(
						"POST",
						`/api/custom-commands/${encodeURIComponent(store.draft.id)}/ai-draft`,
						{
							description
						}
					);
					result = body.draft;
					waiting = false;
					ui.close("done");
				} catch (err) {
					waiting = false;
					error.textContent = err.message;
					error.hidden = false;
				}
			})
		);
	});
}
