/*
 * Hub (#/hub, grupo Pessoas): contas cadastradas no Hub, com números, cadastros por dia,
 * tabela com busca e ficha de cada conta. A tela fica em pessoas/hub.js.
 */

import { h, icon, loadAreaCss } from "../core.js";
import { renderHub } from "./pessoas/hub.js";

export default {
	id: "hub",
	icon: "pessoas",
	group: "Pessoas",
	title: "Hub",
	desc: "Contas cadastradas no Hub: quantas são, quando entraram, o que vincularam. Dá para renomear, redefinir a senha e encerrar sessões.",
	summary: () => ({ text: "contas e cadastros do Hub" }),
	async render(root, ctx) {
		loadAreaCss("pessoas", "/admin/areas/pessoas.css?v=3");
		ctx.head.append(
			h(
				"button",
				{
					type: "button",
					class: "btn btn-quiet",
					"data-key": "atualizar",
					onclick: () => ctx.refresh()
				},
				icon("recarregar"),
				h("span", { class: "btn-label", text: "Atualizar" })
			)
		);
		root.classList.add("stack", "pz");
		const q = (ctx.params.get("q") || "").trim();
		await renderHub(root, ctx, q);
	}
};
