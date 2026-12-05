/*
 * Avisos & Textos › Textos (#/textos/txt e #/textos/txt/<nome>): editor dos arquivos de
 * data/textos que o bot lê nos comandos (readTexto). Um arquivo por aba; o conteúdo em
 * andamento fica guardado ao trocar de tela. Salvar grava <nome>.txt — quando só o
 * .example.txt existia, salvar cria o definitivo (antes, o bot usava o exemplo).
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
	toast,
	rows,
	rowItem
} from "../../core.js";
import { explain } from "../instancias/comum.js";

const fmtBytes = (n) =>
	n === null || n === undefined ? "—" : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;

/** Rascunho por arquivo (sobrevive à troca de aba). */
const drafts = new Map();

/** Lista de arquivos: um link para o editor de cada um. */
export function renderTextosLista(root, ctx, files, loadErr) {
	if (loadErr) {
		root.append(errorNotice(loadErr, "a lista de textos"));
		return;
	}
	if (!files.length) {
		root.append(empty("Nenhum texto em data/textos.", "Os comandos leem os textos dessa pasta."));
		return;
	}
	root.append(
		card({
			title: "Textos",
			pill: pill(`${files.length}`),
			body: rows(
				files.map((f) =>
					rowItem({
						title: f.name,
						status: `${fmtBytes(f.size)}${f.hasExample ? " · tem exemplo" : ""}`,
						href: `#/textos/txt/${encodeURIComponent(f.name)}`,
						key: `texto-${f.name}`
					})
				),
				{ label: "Textos" }
			)
		})
	);
}

export async function renderTexto(root, ctx, name, files, loadErr) {
	const known = files.some((f) => f.name === name);
	if (loadErr) {
		root.append(errorNotice(loadErr, "a lista de textos"));
		return;
	}
	if (!known) {
		root.append(
			h(
				"div",
				{ class: "notice error", role: "alert" },
				h("span", { text: `O texto "${name}" não existe em data/textos.` })
			)
		);
		return;
	}

	let data = null;
	let loadTextErr = null;
	try {
		data = await api(`/api/admin/textos/${encodeURIComponent(name)}`);
	} catch (err) {
		loadTextErr = err;
	}
	if (loadTextErr) {
		root.append(errorNotice(loadTextErr, `o texto ${name}`));
		return;
	}

	const d = drafts.get(name) || { content: null, saved: data.content };
	if (d.content === null) d.content = data.content;
	drafts.set(name, d);
	const dirty = d.content !== d.saved;

	const taId = `texto-${name}`;
	const ta = h("textarea", {
		id: taId,
		rows: 18,
		class: "mono ta-texto",
		"data-key": `texto-edit-${name}`,
		spellcheck: "false",
		"aria-describedby": `${taId}-hint`
	});
	ta.value = d.content;
	ta.addEventListener("input", () => {
		d.content = ta.value;
		drawState();
	});

	const state = h("span", { class: "faint" });
	const drawState = () => {
		state.textContent = dirty
			? "Alterações não salvas"
			: data.fromExample
				? "Salvo (o bot ainda usa o .example.txt)"
				: "Salvo";
		state.className = dirty ? "inst-inline-err" : "faint";
	};
	drawState();

	const err = h("p", { class: "inst-inline-err", role: "alert" });
	const save = h("button", {
		type: "button",
		class: "btn btn-primary",
		"data-key": `texto-salvar-${name}`,
		text: "Salvar",
		onclick: async () => {
			err.textContent = "";
			save.disabled = true;
			save.textContent = "Salvando…";
			try {
				const res = await send("PUT", `/api/admin/textos/${encodeURIComponent(name)}`, {
					content: ta.value
				});
				if (res && res.status && res.status !== "ok")
					throw new Error(res.message || "o servidor recusou");
				d.saved = ta.value;
				toast(`${name}.txt salvo`, { kind: "ok" });
				ctx.refresh();
			} catch (e) {
				err.textContent = e.status !== undefined ? explain(e, `salvar ${name}`) : e.message;
				save.disabled = false;
				save.textContent = "Salvar";
			}
		}
	});
	const discard = h("button", {
		type: "button",
		class: "btn btn-quiet",
		"data-key": `texto-descartar-${name}`,
		text: "Descartar alterações",
		disabled: !dirty,
		onclick: () => {
			d.content = d.saved;
			ta.value = d.saved;
			err.textContent = "";
			drawState();
			toast("Alterações descartadas");
		}
	});
	const reload = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Recarregar do arquivo",
		onclick: async () => {
			try {
				const fresh = await api(`/api/admin/textos/${encodeURIComponent(name)}`, { fresh: true });
				d.content = fresh.content;
				d.saved = fresh.content;
				toast("Conteúdo recarregado");
				ctx.refresh();
			} catch (e) {
				err.textContent = explain(e, "recarregar o texto");
			}
		}
	});

	const exampleBox = h("div", { class: "fld" });
	let exampleOpen = false;
	const exampleBtn = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Ver exemplo (.example.txt)",
		onclick: async () => {
			exampleOpen = !exampleOpen;
			if (exampleOpen && !exampleBox.childElementCount) {
				exampleBox.replaceChildren(
					h("span", { class: "fld-label", text: "Exemplo (somente leitura)" }),
					h("p", { class: "loading", text: "Carregando…" })
				);
				try {
					const ex = await api(`/api/admin/textos/${encodeURIComponent(name)}?example=1`, {
						fresh: true
					});
					exampleBox.replaceChildren(
						h("span", { class: "fld-label", text: "Exemplo (somente leitura)" }),
						h("pre", { class: "mono ta-texto pre-exemplo", text: ex.content })
					);
				} catch (e) {
					exampleBox.replaceChildren(
						h("span", {
							class: "faint",
							text: `Sem exemplo: ${e.status === 404 ? "o arquivo .example.txt não existe." : e.message}`
						})
					);
				}
			}
			exampleBox.hidden = !exampleOpen;
			exampleBtn.textContent = exampleOpen ? "Ocultar exemplo" : "Ver exemplo (.example.txt)";
		}
	});

	const hints = [];
	if (data.fromExample)
		hints.push(
			`${name}.txt ainda não existe — o bot está usando ${name}.example.txt. Salvar cria o ${name}.txt definitivo.`
		);
	hints.push(
		"O bot relê os arquivos a cada uso: a mudança vale na próxima mensagem, sem reiniciar nada."
	);

	root.append(
		card({
			title: name,
			pill: pill(
				fmtBytes(data.fromExample ? null : (files.find((f) => f.name === name) || {}).size)
			),
			body: h(
				"div",
				{ class: "stack" },
				h(
					"label",
					{ class: "fld", for: taId },
					h("span", { class: "fld-label", text: `Conteúdo de ${name}.txt` }),
					ta,
					h("span", {
						class: "fld-hint",
						id: `${taId}-hint`,
						text: hints.join(" ")
					})
				),
				exampleBox,
				err,
				h(
					"div",
					{ class: "form-actions" },
					save,
					discard,
					reload,
					exampleBtn,
					h("span", { class: "spacer" }),
					state
				)
			)
		}),
		note(
			"Esses textos alimentam os comandos do bot (menu, doações, convites etc.). Antes de mexer, ",
			h("b", { text: "veja o exemplo" }),
			" ao lado do botão salvar: ele mostra o formato que o comando espera."
		)
	);
}
