/*
 * Ranking de Colaboradores (#/ranking, grupo Pessoas): aba separada das
 * Sugestões/Bugs & Dúvidas, com os jogadores com mais solicitações atendidas
 * (feedback #92 / issue #257). Read-only e admin-only: consome
 * GET /api/admin/feedback/ranking (FeedbackStore.getContributorsRanking).
 * "Atendida" é proxy de volume, não de utilidade — curadoria manual antes de
 * qualquer prêmio. A coluna PRs conta PRs DISTINTOS vinculados; nem todo
 * atendido gera modificação de código, então atendidos sem PR contam no
 * total, mas não em PRs. Sem user_key (telefone) na tela: só o nome.
 */

import { h, api, card, pill, empty, errorNotice, dateFmt } from "../core.js";

let limit = 25;

function medalha(pos) {
	if (pos === 1) return "🥇";
	if (pos === 2) return "🥈";
	if (pos === 3) return "🥉";
	return `#${pos}`;
}

export default {
	id: "ranking",
	icon: "grafico",
	group: "Pessoas",
	title: "🏆 Ranking de Colaboradores",
	desc: "Jogadores com mais sugestões e bugs atendidos (com a quantidade de PRs distintos gerados). Curadoria manual antes de qualquer prêmio.",
	async render(root, ctx) {
		let data = null;
		let loadErr = null;
		try {
			data = await api(`/api/admin/feedback/ranking?limit=${limit}`, { fresh: true });
		} catch (err) {
			loadErr = err;
		}

		if (loadErr) {
			root.append(errorNotice(loadErr, "ranking de colaboradores"));
			return;
		}

		const ranking = Array.isArray(data?.ranking) ? data.ranking : [];

		const limitSel = h(
			"select",
			{
				"aria-label": "Quantidade de colaboradores",
				onchange: (ev) => {
					limit = Number(ev.target.value) || 25;
					ctx.refresh();
				}
			},
			[10, 25, 50, 100].map((n) => h("option", { value: String(n), text: `Top ${n}` }))
		);
		limitSel.value = String(limit);

		root.append(
			card({
				title: "Ranking",
				pill: pill(`${ranking.length} colaborador${ranking.length === 1 ? "" : "es"}`),
				padded: true,
				body: h(
					"div",
					{ style: "display: grid; gap: 10px;" },
					h(
						"div",
						{ style: "display: flex; gap: 8px; align-items: center; flex-wrap: wrap;" },
						limitSel,
						h("span", {
							class: "faint",
							style: "font-size: .85em;",
							text: "Só feedbacks atendidos de tipo bug/sugestão. Desempate: mais bugs atendidos, depois quem registrou primeiro."
						})
					),
					ranking.length
						? h(
								"div",
								{ class: "dt-wrap" },
								h(
									"table",
									null,
									h(
										"thead",
										null,
										h(
											"tr",
											null,
											[
												"Posição",
												"Jogador",
												"Atendidos",
												"🐞 Bugs",
												"💡 Sugestões",
												"🔗 PRs",
												"Primeiro",
												"Último"
											].map((label) => h("th", { scope: "col", text: label }))
										)
									),
									h(
										"tbody",
										null,
										ranking.map((r, i) =>
											h(
												"tr",
												null,
												h("td", { text: medalha(i + 1) }),
												h("td", { text: r.userName || "Sem nome" }),
												h("td", { text: String(r.total) }),
												h("td", { text: String(r.bugs) }),
												h("td", { text: String(r.sugestoes) }),
												h("td", { text: String(r.prs ?? 0) }),
												h("td", { text: dateFmt(r.firstCreated) }),
												h("td", { text: dateFmt(r.lastCreated) })
											)
										)
									)
								)
							)
						: empty("Nenhum feedback atendido ainda."),
					h("p", {
						class: "faint",
						style: "margin: 0; font-size: .85em;",
						text: "PRs = PRs distintos (link único) vinculados aos atendidos — nem toda solicitação atendida gera modificação de código, por isso o total pode ser maior que os PRs. Curadoria manual obrigatória antes de qualquer recompensa."
					})
				)
			})
		);
	}
};
