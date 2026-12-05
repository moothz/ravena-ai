/*
 * Avisos & Textos › Novidades (#/textos/novidades e #/textos/novidades/<id> para editar):
 * textos curtos que aparecem no menu (!cmd e derivados) logo abaixo do cmd_header.txt,
 * até a expiração (padrão: 7 dias). Guardados em data/novidades.json via
 * /api/admin/novidades. O texto em andamento fica guardado ao trocar de tela.
 */

import {
	h,
	api,
	send,
	card,
	pill,
	empty,
	note,
	errorNotice,
	confirmInline,
	toast,
	dateFmt,
	buildHash,
	plural
} from "../../core.js";
import { toDatetimeLocal, insertAround } from "../instancias/modelo.js";
import { NOVIDADE_PRESETS, validateNovidade } from "./modelo.js";
import { explain, waMarkup } from "../instancias/comum.js";

const BASE = buildHash("textos", ["novidades"]);
const editHref = (id) => buildHash("textos", ["novidades", String(id)]);
const H = 3600 * 1000;
const later = (hours) => toDatetimeLocal(Date.now() + hours * H);

const FORMAT = [
	{ tag: "bold", label: "Negrito", show: "*B*", before: "*", after: "*", hint: "*texto*" },
	{ tag: "italic", label: "Itálico", show: "_I_", before: "_", after: "_", hint: "_texto_" },
	{ tag: "strike", label: "Tachado", show: "~S~", before: "~", after: "~", hint: "~texto~" },
	{
		tag: "mono",
		label: "Monoespaçado",
		show: "```",
		before: "```",
		after: "```",
		hint: "```texto```"
	}
];

/** Formulário em andamento (sobrevive ao redesenho). editing: id da novidade em edição. */
const draft = { text: "", expires: "", editing: null };

export async function renderNovidades(root, ctx) {
	const editId = ctx.segs[1] ? Number(ctx.segs[1]) : null;
	let list = [];
	let loadErr = null;
	try {
		const d = await api("/api/admin/novidades", { fresh: true });
		list = Array.isArray(d && d.novidades) ? d.novidades : [];
	} catch (err) {
		loadErr = err;
	}

	// Entrar em edição pelo endereço.
	if (editId !== null && draft.editing !== editId) {
		const item = list.find((n) => Number(n.id) === editId);
		if (item) {
			draft.editing = editId;
			draft.text = item.text || "";
			const exp = Number(item.expiresAt);
			draft.expires = exp <= Date.now() + 10 * 60000 ? later(168) : toDatetimeLocal(exp);
			toast(`Novidade #${editId} carregada para edição`);
		} else if (!loadErr) {
			root.append(
				h(
					"div",
					{ class: "notice error", role: "alert" },
					h("span", {
						text: `A novidade #${editId} não existe (pode ter sido removida em outra aba).`
					})
				)
			);
		}
	}
	if (editId === null && draft.editing !== null) {
		draft.editing = null;
		draft.text = "";
		draft.expires = "";
	}
	if (!draft.expires) draft.expires = later(168); // padrão: 7 dias
	const editing =
		draft.editing !== null && list.some((n) => Number(n.id) === draft.editing)
			? draft.editing
			: null;
	const orphan = !loadErr && draft.editing !== null && editing === null ? draft.editing : null;

	/* Formulário */
	const msgId = "novidade-texto";
	const expId = "novidade-expira";
	const ta = h("textarea", {
		id: msgId,
		rows: 4,
		"data-key": "novidade-texto",
		placeholder:
			"ex.: 🔥 *Novos*:\n- _!bicho_: Jogo do *bixo*, aposte e ganhe\n- _!sugestao_: Envie uma sugestão",
		"aria-describedby": "novidade-texto-hint"
	});
	ta.value = draft.text;
	const preview = h("div", { class: "inst-preview", "aria-live": "polite" });
	const drawPreview = () =>
		preview.replaceChildren(
			ta.value.trim()
				? waMarkup(ta.value)
				: h("span", {
						class: "faint",
						text: "A prévia aparece no menu, logo abaixo do cabeçalho."
					})
		);
	ta.addEventListener("input", () => {
		draft.text = ta.value;
		drawPreview();
	});
	const insert = (before, after = "") => {
		const r = insertAround(ta.value, ta.selectionStart, ta.selectionEnd, before, after);
		ta.value = r.value;
		draft.text = r.value;
		ta.focus();
		ta.setSelectionRange(r.cursor, r.cursor);
		drawPreview();
	};
	const tools = h(
		"div",
		{ class: "inst-markup", role: "toolbar", "aria-label": "Formatação do WhatsApp" },
		h("span", { class: "label", text: "Formatar" }),
		FORMAT.map((f) =>
			h("button", {
				type: "button",
				class: "btn btn-quiet inst-mk",
				"data-tag": f.tag,
				title: `${f.label} (${f.hint})`,
				"aria-label": `${f.label} (${f.hint})`,
				text: f.show,
				onclick: () => insert(f.before, f.after)
			})
		)
	);

	const exp = h("input", {
		id: expId,
		type: "datetime-local",
		required: true,
		"data-key": "novidade-expira"
	});
	exp.value = draft.expires;
	exp.addEventListener("input", () => {
		draft.expires = exp.value;
	});
	const presets = h(
		"div",
		{ class: "inst-presets", role: "group", "aria-label": "Atalhos de expiração" },
		NOVIDADE_PRESETS.map((p) =>
			h("button", {
				type: "button",
				class: "btn btn-quiet",
				text: p.label,
				onclick: () => {
					exp.value = later(p.hours);
					draft.expires = exp.value;
				}
			})
		)
	);

	const err = h("p", { class: "inst-inline-err", role: "alert" });
	const submit = h("button", {
		type: "submit",
		class: "btn btn-primary",
		"data-key": "novidade-enviar",
		text: editing ? "Salvar alterações" : "Publicar novidade"
	});
	const discard =
		orphan !== null
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					"data-key": "novidade-descartar",
					text: "Descartar o texto",
					onclick: () => {
						draft.text = "";
						draft.expires = "";
						draft.editing = null;
						if (location.hash !== BASE) ctx.navigate(BASE, { replace: true });
						else ctx.refresh();
					}
				})
			: null;
	const cancelEdit = editing
		? h("a", {
				class: "btn btn-quiet",
				href: BASE,
				"data-key": "novidade-cancelar",
				text: "Cancelar edição"
			})
		: null;

	const formEl = h(
		"form",
		{ class: "stack inst-aviso-form", novalidate: true },
		editing
			? h(
					"div",
					{ class: "notice", role: "status" },
					h(
						"span",
						null,
						"Editando a novidade ",
						h("b", { text: `#${editing}` }),
						": altere o texto ou o prazo e salve."
					)
				)
			: orphan !== null
				? h(
						"div",
						{ class: "notice error", role: "alert" },
						h(
							"span",
							null,
							"A novidade ",
							h("b", { text: `#${orphan}` }),
							" que você editava não existe mais (removida em outro lugar). Nada foi salvo nela. O texto ficou aqui: publique como novidade nova ou descarte."
						)
					)
				: null,
		tools,
		h(
			"label",
			{ class: "fld", for: msgId },
			h("span", { class: "fld-label", text: "Texto da novidade" }),
			ta,
			h("span", {
				class: "fld-hint",
				id: "novidade-texto-hint",
				text: "Aparece no menu logo abaixo do cabeçalho (cmd_header). Use *negrito*, _itálico_ e quebras de linha à vontade."
			})
		),
		h("div", { class: "fld" }, h("span", { class: "fld-label", text: "Prévia" }), preview),
		h(
			"div",
			{ class: "fld" },
			h("label", { class: "fld-label", for: expId, text: "Expira em" }),
			h("div", { class: "inst-expiry" }, exp, presets),
			h("span", {
				class: "fld-hint",
				text: "Depois disso a novidade sai do menu sozinha. Padrão: 7 dias."
			})
		),
		err,
		h("div", { class: "form-actions" }, submit, cancelEdit, discard)
	);
	formEl.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		err.textContent = "";
		const v = validateNovidade(ta.value, exp.value);
		if (v.error) {
			err.textContent = v.error;
			(v.field === "text" ? ta : exp).focus();
			return;
		}
		const label = submit.textContent;
		submit.disabled = true;
		submit.textContent = editing ? "Salvando…" : "Publicando…";
		try {
			const body = { text: ta.value.trim(), expiresAt: v.expiresAt };
			const res = editing
				? await send("PUT", `/api/admin/novidades/${editing}`, body)
				: await send("POST", "/api/admin/novidades", body);
			if (res && res.status && res.status !== "ok")
				throw new Error(res.message || "o servidor recusou");
			toast(editing ? "Novidade atualizada" : "Novidade publicada", { kind: "ok" });
			draft.text = "";
			draft.expires = "";
			draft.editing = null;
			if ((editing || orphan !== null) && location.hash !== BASE)
				ctx.navigate(BASE, { replace: true });
			else ctx.refresh();
		} catch (e) {
			if (editing && e.status === 404) {
				toast(`A novidade #${editing} não existe mais; nada foi salvo`, { kind: "error" });
				ctx.refresh();
				return;
			}
			err.textContent =
				e.status !== undefined
					? explain(e, editing ? "salvar a novidade" : "publicar a novidade")
					: e.message;
			submit.disabled = false;
			submit.textContent = label;
		}
	});
	drawPreview();

	/* Lista */
	let listBody;
	if (loadErr) listBody = errorNotice(loadErr, "as novidades");
	else if (!list.length)
		listBody = empty(
			"Nenhuma novidade publicada.",
			"Crie comandos novos? Divulgue aqui: o texto aparece no menu por alguns dias e some sozinho."
		);
	else
		listBody = h(
			"div",
			{ class: "inst-avisos" },
			list.map((n) => {
				const expired = Date.now() > Number(n.expiresAt);
				const isEd = editing === Number(n.id);
				const reuse = h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "Reutilizar",
					onclick: () => {
						draft.editing = null;
						draft.text = n.text || "";
						draft.expires = later(168);
						toast("Texto copiado para o formulário: ajuste e publique");
						if (ctx.segs[1]) ctx.navigate(BASE, { replace: true });
						else ctx.refresh();
					}
				});
				const del = h("button", {
					type: "button",
					class: "btn btn-quiet btn-danger",
					text: "Remover"
				});
				confirmInline(del, {
					question: `Remover a novidade #${n.id} do menu agora?`,
					confirmLabel: "Remover",
					onConfirm: async () => {
						try {
							await send("DELETE", `/api/admin/novidades/${n.id}`);
						} catch (e) {
							throw new Error(explain(e, `remover a novidade #${n.id}`));
						}
						const refill = !draft.text.trim() || draft.editing === Number(n.id);
						if (draft.editing === Number(n.id)) draft.editing = null;
						if (refill) {
							draft.text = n.text || "";
							draft.expires = later(168);
							toast("Novidade removida. O texto voltou ao formulário, se quiser recadastrar.", {
								kind: "ok"
							});
						} else toast("Novidade removida", { kind: "ok" });
						if (ctx.segs[1]) ctx.navigate(BASE, { replace: true });
						else ctx.refresh();
					}
				});
				return h(
					"article",
					{ class: `inst-aviso${isEd ? " is-editing" : ""}`, "aria-label": `Novidade #${n.id}` },
					h(
						"div",
						{ class: "inst-aviso-meta" },
						h("b", { class: "mono", text: `#${n.id}` }),
						pill(
							`${expired ? "expirada" : "expira"} ${dateFmt(Number(n.expiresAt))}`,
							expired ? "bad" : "ok"
						),
						h("span", {
							class: "faint",
							text: `publicada em ${dateFmt(Number(n.publishedAt)).split(",")[0]}`
						}),
						isEd ? pill("em edição", "att") : null
					),
					waMarkup(n.text),
					h(
						"div",
						{ class: "inst-actions" },
						h("a", { class: "btn btn-quiet", href: editHref(n.id), text: "Editar" }),
						reuse,
						h("span", { class: "spacer" }),
						del
					)
				);
			})
		);

	root.append(
		card({ title: editing ? `Editando novidade #${editing}` : "Nova novidade", body: formEl }),
		card({
			title: "Publicadas",
			pill: pill(loadErr ? "—" : plural(list.length, "novidade", "novidades")),
			body: listBody
		}),
		note(
			"As novidades saem no menu (!cmd e derivados) logo abaixo do cabeçalho, em um bloco ",
			h("b", { text: "🆕 Novidades" }),
			", e somem sozinha quando expiram."
		)
	);
}
