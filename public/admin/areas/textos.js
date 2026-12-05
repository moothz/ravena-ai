/*
 * Avisos & Textos (#/textos): novidades do menu, avisos de status e os arquivos de texto
 * (data/textos) que os comandos leem.
 *
 * Rotas:
 *   #/textos                    mesmo que #/textos/novidades
 *   #/textos/novidades[/<id>]   novidades do menu (publicar / editar / remover)
 *   #/textos/avisos[/<id>]      avisos de status (movidos das Instâncias)
 *   #/textos/txt                lista dos arquivos
 *   #/textos/txt/<nome>         editor de <nome>.txt (um arquivo por aba)
 * Telas em areas/textos/*.js; regras puras em areas/textos/modelo.js.
 */

import { subnav, buildHash, loadAreaCss, errorNotice, h, api } from "../core.js";
import { renderNovidades } from "./textos/novidades.js";
import { renderAvisos } from "./textos/avisos.js";
import { renderTextosLista, renderTexto } from "./textos/texto.js";
import { textoTabs } from "./textos/modelo.js";

const BASE = buildHash("textos", ["novidades"]);

export default {
	id: "textos",
	icon: "avisos",
	group: "Operação",
	title: "Avisos & Textos",
	desc: "Novidades do menu, avisos de status e textos dos comandos.",
	async render(root, ctx) {
		loadAreaCss("instancias", "/admin/areas/instancias/instancias.css?v=2");
		loadAreaCss("textos", "/admin/areas/textos/textos.css?v=1");

		const first = ctx.segs[0] || "novidades";
		// A barra lateral e a lista precisam da lista de arquivos; o cache de 45 s do api()
		// segura o custo quando a falha é tratada abaixo (abas de texto ficam sem itens).
		let files = [];
		let filesErr = null;
		try {
			const d = await api("/api/admin/textos");
			files = Array.isArray(d && d.files) ? d.files : [];
		} catch (err) {
			filesErr = err;
		}

		const tabs = [
			{ id: "novidades", label: "Novidades", href: BASE },
			{ id: "avisos", label: "Avisos de status", href: buildHash("textos", ["avisos"]) },
			...textoTabs(files)
		];
		const active = first === "txt" ? `txt-${ctx.segs[1] || ""}` : first;
		ctx.head.append(subnav(tabs, active, { label: "Seções de Avisos & Textos" }));

		if (!ctx.segs[0] || first === "novidades") return renderNovidades(root, ctx);
		if (first === "avisos") return renderAvisos(root, ctx);
		if (first === "txt") {
			if (!ctx.segs[1]) return renderTextosLista(root, ctx, files, filesErr);
			return renderTexto(root, ctx, ctx.segs[1], files, filesErr);
		}
		root.append(
			errorNotice(new Error(`seção desconhecida: ${first}`), "esta seção"),
			h("p", { class: "faint" }, h("a", { href: BASE, text: "Ir para as novidades" }))
		);
	}
};
