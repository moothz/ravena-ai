/*
 * Instâncias: bots do bots.json, estado ao vivo e pareamento.
 * Substitui a tela antiga /instances (continua em /instances?legado=1) e a página /qrcode/<id>.
 *
 * Rotas:
 *   #/instancias[?filtro=online|paradas|desativadas|ativas|offline&plataforma=…&q=…]  lista
 *   #/instancias/nova                       cria um rascunho e vai para a configuração dele
 *   #/instancias/<nome>                     ficha: resumo e ações
 *   #/instancias/<nome>/config|extras|pareamento
 * Os avisos de status (#/instancias/avisos) mudaram para a área Avisos & Textos (#/textos/avisos).
 * Telas em areas/instancias/*.js; regras puras em areas/instancias/modelo.js.
 */

import { subnav, fmt, loadAreaCss, ignoredSets, isBotIgnored } from "../core.js";
import { renderLista } from "./instancias/lista.js";
import { renderFicha, renderNova } from "./instancias/ficha.js";

export default {
	id: "instancias",
	group: "Operação",
	title: "Instâncias",
	desc: "Bots do bots.json, estado ao vivo e pareamento.",
	summary(p) {
		if (!Array.isArray(p.bots)) return null;
		const ign = ignoredSets(p.ignored);
		const bots = p.bots.filter((b) => b.enabled !== false && !isBotIgnored(b, ign.instances));
		const off = bots.filter((b) => !b.connected).length;
		return off
			? { text: `${fmt(off)} de ${fmt(bots.length)} fora do ar`, attention: true, count: off }
			: { text: `${fmt(bots.length)} conectadas` };
	},
	async render(root, ctx) {
		loadAreaCss("instancias", "/admin/areas/instancias/instancias.css?v=3");
		const first = ctx.segs[0];
		if (first === "avisos") {
			// Aba antiga: os avisos de status mudaram para Avisos & Textos.
			ctx.navigate("#/textos/avisos", { replace: true });
			return;
		}
		ctx.head.append(
			subnav([{ id: "lista", label: "Instâncias", href: "#/instancias" }], "lista", {
				label: "Seções de Instâncias"
			})
		);
		if (!first) return renderLista(root, ctx);
		if (first === "nova") return renderNova(root, ctx);
		return renderFicha(root, ctx);
	}
};
