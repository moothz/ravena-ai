/*
 * Sugestões & Bugs (#/feedback e #/feedback/<id>): gestão do feedback.db no painel /admin.
 * Permite filtrar por status/tipo/busca, editar texto, status, comentário/motivo, PR
 * (com preenchimento automático de título/descrição a partir da URL do GitHub), notificar
 * o usuário no WhatsApp opcionalmente e remover registros.
 */

import {
	h,
	api,
	send,
	card,
	pill,
	empty,
	errorNotice,
	confirmInline,
	toast,
	dateFmt,
	buildHash
} from "../core.js";

const STATUS_META = {
	aberta: { label: "Em análise", tone: "warn", icon: "⏳" },
	atendida: { label: "Atendida", tone: "ok", icon: "✅" },
	recusada: { label: "Recusada", tone: "bad", icon: "❌" }
};

const filter = { status: "", tipo: "", q: "" };

function statusPill(status) {
	const meta = STATUS_META[status] || STATUS_META.aberta;
	return pill(`${meta.icon} ${meta.label}`, meta.tone);
}

function buildEditor(item, { onSaved, onCancel }) {
	const tipoSel = h(
		"select",
		{ id: "fb-tipo" },
		h("option", { value: "sugestao", text: "💡 Sugestão" }),
		h("option", { value: "bug", text: "🐞 Bug" })
	);
	tipoSel.value = item.tipo || "sugestao";

	const statusSel = h(
		"select",
		{ id: "fb-status" },
		h("option", { value: "aberta", text: "⏳ Em análise (aberta)" }),
		h("option", { value: "atendida", text: "✅ Atendida" }),
		h("option", { value: "recusada", text: "❌ Recusada" })
	);
	statusSel.value = item.status || "aberta";

	const textoTa = h("textarea", { id: "fb-texto", rows: 3 });
	textoTa.value = item.texto || "";

	const comentarioTa = h("textarea", {
		id: "fb-comentario",
		rows: 2,
		placeholder: "ex.: Já existe o comando !g-semPrefixo para isso."
	});
	comentarioTa.value = item.comentario || "";

	const prUrlInput = h("input", {
		id: "fb-pr-url",
		type: "url",
		placeholder: "https://github.com/moothz/ravena-ai/pull/123"
	});
	prUrlInput.value = item.prUrl || "";

	const prTituloInput = h("input", {
		id: "fb-pr-titulo",
		type: "text",
		placeholder: "Deixe vazio para puxar automaticamente do GitHub"
	});
	prTituloInput.value = item.prTitulo || "";

	const prDescTa = h("textarea", {
		id: "fb-pr-desc",
		rows: 3,
		placeholder: "Deixe vazio para puxar automaticamente do GitHub"
	});
	prDescTa.value = item.prDescricao || "";

	const notifyChk = h("input", { id: "fb-notify", type: "checkbox" });
	notifyChk.checked = false;

	const fetchPrChk = h("input", { id: "fb-fetch-pr", type: "checkbox" });
	fetchPrChk.checked = false;

	const errBox = h("p", { class: "faint", role: "alert", style: "color: var(--bad, #dc2626);" });

	const saveBtn = h("button", {
		type: "submit",
		class: "btn btn-primary",
		text: "Salvar alterações"
	});
	const cancelBtn = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Cancelar",
		onclick: onCancel
	});

	const form = h(
		"form",
		{
			style: "display: grid; gap: 12px;",
			onsubmit: async (ev) => {
				ev.preventDefault();
				errBox.textContent = "";
				saveBtn.disabled = true;
				try {
					const res = await send("PUT", `/api/admin/feedback/${item.id}`, {
						tipo: tipoSel.value,
						status: statusSel.value,
						texto: textoTa.value,
						comentario: comentarioTa.value,
						prUrl: prUrlInput.value,
						prTitulo: prTituloInput.value,
						prDescricao: prDescTa.value,
						fetchPr: fetchPrChk.checked,
						notifyUser: notifyChk.checked
					});
					toast(
						res?.notified
							? `Feedback #${item.id} salvo e usuário notificado!`
							: `Feedback #${item.id} salvo.`
					);
					onSaved();
				} catch (err) {
					errBox.textContent = err?.message || "Erro ao salvar.";
					saveBtn.disabled = false;
				}
			}
		},
		h(
			"div",
			{ style: "display: grid; grid-template-columns: 1fr 1fr; gap: 10px;" },
			h("label", null, h("span", { class: "label", text: "Tipo" }), tipoSel),
			h("label", null, h("span", { class: "label", text: "Status" }), statusSel)
		),
		h("label", null, h("span", { class: "label", text: "Mensagem do usuário" }), textoTa),
		h(
			"label",
			null,
			h("span", { class: "label", text: "Comentário / motivo da equipe" }),
			comentarioTa
		),
		h("label", null, h("span", { class: "label", text: "Link do PR (GitHub)" }), prUrlInput),
		h("label", null, h("span", { class: "label", text: "Título do PR" }), prTituloInput),
		h("label", null, h("span", { class: "label", text: "Descrição do PR" }), prDescTa),
		h(
			"div",
			{ style: "display: flex; flex-wrap: wrap; gap: 16px; align-items: center;" },
			h(
				"label",
				{ style: "display: inline-flex; gap: 6px; align-items: center; cursor: pointer;" },
				fetchPrChk,
				h("span", { text: "Recarregar título/descrição do GitHub" })
			),
			h(
				"label",
				{ style: "display: inline-flex; gap: 6px; align-items: center; cursor: pointer;" },
				notifyChk,
				h("span", {
					text: item.userNotified
						? "Notificar usuário no WhatsApp novamente"
						: "Notificar usuário no WhatsApp ao salvar"
				})
			)
		),
		errBox,
		h("div", { style: "display: flex; gap: 8px; flex-wrap: wrap;" }, saveBtn, cancelBtn)
	);

	const meta = [
		item.userName || "Sem nome",
		item.grupoTitulo ? `Grupo: ${item.grupoTitulo}` : "PV",
		item.botId ? `Bot: ${item.botId}` : null,
		item.criadoEm ? dateFmt(item.criadoEm) : null
	]
		.filter(Boolean)
		.join(" · ");

	return card({
		title: `Editar #${item.id}`,
		pill: pill(meta),
		padded: true,
		body: form
	});
}

function buildRow(item, { onRefresh }) {
	const icone = item.tipo === "bug" ? "🐞" : "💡";
	const meta = [
		item.userName || "Sem nome",
		item.grupoTitulo ? item.grupoTitulo : "PV",
		item.botId || null,
		item.criadoEm ? dateFmt(item.criadoEm) : null
	]
		.filter(Boolean)
		.join(" · ");

	const quickStatus = async (newStatus) => {
		try {
			await send("PUT", `/api/admin/feedback/${item.id}`, { status: newStatus });
			toast(`#${item.id} marcado como ${newStatus}.`);
			onRefresh();
		} catch (err) {
			toast(err?.message || "Erro ao atualizar status.", { kind: "error" });
		}
	};

	const delBtn = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Excluir"
	});
	confirmInline(delBtn, {
		question: `Remover #${item.id}?`,
		confirmLabel: "Remover",
		onConfirm: async () => {
			await send("DELETE", `/api/admin/feedback/${item.id}`);
			toast(`Feedback #${item.id} removido.`);
			onRefresh();
		}
	});

	const actions = h(
		"div",
		{ style: "display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 8px;" },
		h("a", {
			class: "btn btn-quiet",
			href: buildHash("feedback", [String(item.id)]),
			text: "Editar"
		}),
		item.status !== "atendida"
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "✅ Atendida",
					onclick: () => quickStatus("atendida")
				})
			: null,
		item.status !== "recusada"
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "❌ Recusada",
					onclick: () => quickStatus("recusada")
				})
			: null,
		item.status !== "aberta"
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "⏳ Reabrir",
					onclick: () => quickStatus("aberta")
				})
			: null,
		delBtn
	);

	return h(
		"div",
		{
			style:
				"padding: 12px 0; border-bottom: 1px solid var(--border, rgba(127,127,127,.2)); display: grid; gap: 6px;"
		},
		h(
			"div",
			{ style: "display: flex; gap: 8px; align-items: center; flex-wrap: wrap;" },
			h("strong", { text: `#${item.id} ${icone} ${item.tipo === "bug" ? "Bug" : "Sugestão"}` }),
			statusPill(item.status),
			item.userNotified ? pill("Avisado", "muted") : null,
			h("span", { class: "faint", style: "font-size: .85em;", text: meta })
		),
		h("p", { style: "margin: 0; white-space: pre-wrap;", text: item.texto }),
		item.comentario
			? h("p", {
					class: "faint",
					style: "margin: 0;",
					text: `💬 ${item.comentario}`
				})
			: null,
		item.prUrl
			? h(
					"p",
					{ style: "margin: 0; font-size: .9em;" },
					"🔗 ",
					h("a", {
						href: item.prUrl,
						target: "_blank",
						rel: "noopener noreferrer",
						text: item.prTitulo || item.prUrl
					})
				)
			: null,
		actions
	);
}

export default {
	id: "feedback",
	icon: "avisos",
	group: "Pessoas",
	title: "Sugestões & Bugs",
	desc: "Acompanhe, edite status, comentários e PRs dos feedbacks enviados pelos usuários.",
	async render(root, ctx) {
		const editId = ctx.segs[0] ? Number(ctx.segs[0]) : null;
		const qs = new URLSearchParams();
		if (filter.status) qs.set("status", filter.status);
		if (filter.tipo) qs.set("tipo", filter.tipo);
		if (filter.q.trim()) qs.set("q", filter.q.trim());

		let data = null;
		let loadErr = null;
		try {
			data = await api(`/api/admin/feedback${qs.toString() ? `?${qs}` : ""}`, { fresh: true });
		} catch (err) {
			loadErr = err;
		}

		const refresh = () => {
			if (location.hash === buildHash("feedback")) {
				ctx.refresh();
			} else {
				location.hash = buildHash("feedback");
			}
		};

		if (loadErr) {
			root.append(errorNotice(loadErr, "sugestões e bugs"));
			return;
		}

		const items = Array.isArray(data?.items) ? data.items : [];
		const counts = data?.counts || { total: 0, aberta: 0, atendida: 0, recusada: 0 };

		// Se está editando um item específico (#/feedback/<id>)
		if (editId && Number.isInteger(editId)) {
			let editItem = items.find((i) => i.id === editId) || null;
			if (!editItem) {
				try {
					const single = await api(`/api/admin/feedback/${editId}`, { fresh: true });
					editItem = single?.item || null;
				} catch {
					editItem = null;
				}
			}
			if (editItem) {
				root.append(
					buildEditor(editItem, {
						onSaved: () => {
							location.hash = buildHash("feedback");
						},
						onCancel: () => {
							location.hash = buildHash("feedback");
						}
					})
				);
			} else {
				root.append(errorNotice(new Error(`Feedback #${editId} não encontrado.`), "edição"));
			}
		}

		// Barra de filtros
		const statusButtons = [
			{ val: "", label: `Todas (${counts.total})` },
			{ val: "aberta", label: `⏳ Abertas (${counts.aberta})` },
			{ val: "atendida", label: `✅ Atendidas (${counts.atendida})` },
			{ val: "recusada", label: `❌ Recusadas (${counts.recusada})` }
		].map((b) =>
			h("button", {
				type: "button",
				class: filter.status === b.val ? "btn btn-primary" : "btn btn-quiet",
				text: b.label,
				onclick: () => {
					filter.status = b.val;
					ctx.refresh();
				}
			})
		);

		const tipoSel = h(
			"select",
			{
				"aria-label": "Filtrar por tipo",
				onchange: (ev) => {
					filter.tipo = ev.target.value;
					ctx.refresh();
				}
			},
			h("option", { value: "", text: "Todos os tipos" }),
			h("option", { value: "sugestao", text: "💡 Sugestões" }),
			h("option", { value: "bug", text: "🐞 Bugs" })
		);
		tipoSel.value = filter.tipo;

		const searchInput = h("input", {
			type: "search",
			placeholder: "Buscar por texto, autor, PR ou #id...",
			value: filter.q,
			style: "min-width: 220px; flex: 1;"
		});
		const searchForm = h(
			"form",
			{
				style: "display: flex; gap: 8px; flex-wrap: wrap; align-items: center;",
				onsubmit: (ev) => {
					ev.preventDefault();
					filter.q = searchInput.value;
					ctx.refresh();
				}
			},
			tipoSel,
			searchInput,
			h("button", { type: "submit", class: "btn btn-quiet", text: "Buscar" }),
			filter.q
				? h("button", {
						type: "button",
						class: "btn btn-quiet",
						text: "Limpar",
						onclick: () => {
							filter.q = "";
							ctx.refresh();
						}
					})
				: null
		);

		root.append(
			card({
				title: "Filtros",
				padded: true,
				body: h(
					"div",
					{ style: "display: grid; gap: 10px;" },
					h("div", { style: "display: flex; gap: 6px; flex-wrap: wrap;" }, statusButtons),
					searchForm
				)
			})
		);

		const listBody = items.length
			? h(
					"div",
					null,
					items.map((item) => buildRow(item, { onRefresh: refresh }))
				)
			: empty("Nenhum feedback encontrado com esses filtros.");

		root.append(card({ title: `Registros (${items.length})`, padded: true, body: listBody }));
	}
};
