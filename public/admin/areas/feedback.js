/*
 * Sugestões, Bugs & Dúvidas (#/feedback e #/feedback/<id>): gestão do feedback.db no painel /admin.
 * Permite filtrar por status/tipo/busca, editar texto, status, comentário/motivo, triagem
 * (análise em background gerada por LLM/Hermes e editável pela equipe), PR (com
 * preenchimento automático de título/descrição a partir da URL do GitHub), notificar o
 * usuário no WhatsApp opcionalmente e remover registros.
 * Ao entrar na página, o filtro volta para "Abertas" (refresh interno preserva a escolha).
 */

import {
	h,
	api,
	send,
	card,
	field,
	pill,
	empty,
	errorNotice,
	confirmInline,
	toast,
	dateFmt,
	buildHash
} from "../core.js";

const STATUS_META = {
	aberta: { label: "Aguardando", tone: "warn", icon: "🕐" },
	em_analise: { label: "Em análise", tone: "warn", icon: "⏳" },
	atendida: { label: "Atendida", tone: "ok", icon: "✅" },
	recusada: { label: "Recusada", tone: "bad", icon: "❌" },
	cancelada: { label: "Cancelada", tone: "muted", icon: "🚫" }
};

const filter = { status: "aberta", tipo: "", q: "" };

/**
 * Decide se o hash atual representa ENTRAR na área vindo de fora dela
 * (outro hash que não era #/feedback...). Usado pelo listener de hashchange
 * para marcar o reset do filtro. Pura e exportada para teste em Node
 * (src/testing/test_feedback_triagem.js).
 */
export function entrouNaArea(hashAnterior, hashAtual) {
	const ehFeedback = String(hashAtual || "").startsWith("#/feedback");
	const eraFeedback = hashAnterior !== null && String(hashAnterior).startsWith("#/feedback");
	return ehFeedback && !eraFeedback;
}

/** Hash visto pelo último hashchange (inicializado com o hash atual no boot). */
let ultimoHashVisto = (typeof location !== "undefined" && location.hash) || null;
/** Mark de reset: a primeira render é sempre "entrada"; depois só hashchange marca. */
let pendenteReset = true;

function aoMudarHash() {
	const hashAtual = (typeof location !== "undefined" && location.hash) || "";
	pendenteReset = entrouNaArea(ultimoHashVisto, hashAtual);
	ultimoHashVisto = hashAtual;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
	window.addEventListener("hashchange", aoMudarHash);
}

function resetarFiltro() {
	filter.status = "aberta";
	filter.tipo = "";
	filter.q = "";
}

function statusPill(status) {
	const meta = STATUS_META[status] || STATUS_META.aberta;
	return pill(`${meta.icon} ${meta.label}`, meta.tone);
}

function formatBytes(bytes) {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildMediaBlock(item, { compact = false } = {}) {
	if (!item?.hasMedia || !item?.mediaUrl) return null;
	const isVideo = item.mediaKind === "video";
	const maxH = compact ? "220px" : "360px";
	const sizeTxt = formatBytes(item.mediaSize);
	const label = `${isVideo ? "🎬 Vídeo" : "🖼️ Imagem"}${sizeTxt ? ` (${sizeTxt})` : ""}`;

	const preview = isVideo
		? h("video", {
				src: item.mediaUrl,
				controls: true,
				preload: "metadata",
				style: `max-width: 100%; max-height: ${maxH}; border-radius: 8px; background: #000; display: block;`
			})
		: h(
				"a",
				{ href: item.mediaUrl, target: "_blank", rel: "noopener noreferrer" },
				h("img", {
					src: item.mediaUrl,
					alt: `Anexo do feedback #${item.id}`,
					loading: "lazy",
					style: `max-width: 100%; max-height: ${maxH}; border-radius: 8px; object-fit: contain; display: block;`
				})
			);

	return h(
		"div",
		{ style: "display: grid; gap: 6px; margin-top: 4px;" },
		preview,
		h(
			"div",
			{ style: "display: flex; gap: 10px; align-items: center; font-size: .85em;" },
			h("span", { class: "faint", text: label }),
			h("a", {
				href: item.mediaUrl,
				target: "_blank",
				rel: "noopener noreferrer",
				text: "Abrir / baixar"
			})
		)
	);
}

/**
 * Modal de preview da notificação de desfecho: mostra o destino (usuário/origem)
 * e o texto que será enviado, editável antes do envio real (POST /notify).
 */
function abrirModalNotificacao({ item, preview, onConfirm }) {
	const destino = preview.destino || {};
	const usuario = destino.usuario || {};
	const destinoTxt = [
		usuario.nome || "Sem nome",
		usuario.numero ? `(${usuario.numero})` : null,
		destino.plataforma ? `— ${destino.plataforma}` : null
	]
		.filter(Boolean)
		.join(" ");

	const ta = h("textarea", {
		rows: 12,
		style:
			"width: 100%; box-sizing: border-box; font-family: inherit; font-size: var(--text-sm); line-height: 1.5; color: var(--fg); background: var(--work, rgba(127,127,127,.08)); border: 1px solid var(--control-border); border-radius: 8px; padding: 10px 12px;"
	});
	ta.value = preview.mensagem || "";

	// A triagem é interna da equipe (o usuário não a vê). Este botão anexa ao
	// texto editável apenas as seções úteis ao usuário (ENTENDIMENTO + SOLUÇÃO +
	// PRÓXIMOS PASSOS); o operador corta/edita antes de enviar.
	const triagemBtn = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: item.triagem ? "Incluir triagem" : "Sem triagem",
		disabled: item.triagem ? null : true,
		onclick: () => {
			if (!item.triagem) return;
			if (ta.value.includes("Triagem da equipe:")) {
				ta.value = ta.value.replace(/\n\n💬 Triagem da equipe:[\s\S]*$/, "").replace(/\s+$/, "");
				triagemBtn.textContent = "Incluir triagem";
				return;
			}
			const idx = item.triagem.search(/🔎\s*ENTENDIMENTO/);
			const corpo = idx >= 0 ? item.triagem.slice(idx).trim() : item.triagem.trim();
			ta.value = `${ta.value.replace(/\s+$/, "")}\n\n💬 Triagem da equipe:\n${corpo}`;
			triagemBtn.textContent = "Remover triagem";
			ta.focus();
		}
	});

	const errBox = h("p", {
		role: "alert",
		style: "margin: 0; color: var(--bad, #dc2626); font-size: .85em;"
	});
	const confirmBtn = h("button", {
		type: "button",
		class: "btn btn-primary",
		text: "Enviar notificação"
	});
	const closeBtn = h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar" });

	const overlay = h(
		"div",
		{
			style:
				"position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 1000; padding: 24px;"
		},
		h(
			"div",
			{
				style:
					"background: var(--card, #17171f); border: 1px solid var(--border, rgba(127,127,127,.25)); border-radius: 12px; width: 100%; max-width: 760px; max-height: 88vh; overflow: auto; padding: 18px 20px; display: grid; gap: 12px;"
			},
			h(
				"div",
				{ style: "display: grid; gap: 4px;" },
				h("strong", { text: `Notificar usuário — feedback #${item.id}` }),
				h("span", {
					class: "faint",
					style: "font-size: .85em;",
					text: `Destino: ${destinoTxt} · ${destino.canal || "mensagem privada"}${
						destino.grupoTitulo ? ` · origem: grupo ${destino.grupoTitulo}` : ""
					}${destino.botId ? ` · bot ${destino.botId}` : ""}`
				}),
				h("span", {
					class: "faint",
					style: "font-size: .8em;",
					text: "Edite o texto se algo estiver estranho — o que estiver aqui é o que será enviado."
				})
			),
			h(
				"div",
				{ style: "display: flex; gap: 8px; justify-content: flex-end; align-items: center;" },
				h("span", {
					class: "faint",
					style: "font-size: .8em; margin-right: auto;",
					text: "A triagem é interna — anexe ao texto se o usuário precisa dela."
				}),
				triagemBtn
			),
			ta,
			errBox,
			h(
				"div",
				{ style: "display: flex; gap: 8px; justify-content: flex-end;" },
				closeBtn,
				confirmBtn
			)
		)
	);

	const fechar = () => overlay.remove();
	closeBtn.addEventListener("click", fechar);
	overlay.addEventListener("click", (ev) => {
		if (ev.target === overlay) fechar();
	});
	confirmBtn.addEventListener("click", async () => {
		confirmBtn.disabled = true;
		errBox.textContent = "";
		try {
			await onConfirm(ta.value);
			fechar();
		} catch (err) {
			errBox.textContent = err?.message || "Erro ao enviar notificação.";
			confirmBtn.disabled = false;
		}
	});
	document.body.appendChild(overlay);
	ta.focus();
}

/**
 * Corpo do POST /implementar: só as instruções extras (trim). Pura e exportada
 * para teste em Node (src/testing/test_feedback_implementar.js).
 * @param {string} instrucoes texto digitado no popup
 */
export function montarPayloadImplementar(instrucoes) {
	return { instrucoes: String(instrucoes || "").trim() };
}

/**
 * Popup "Implementar": instruções extras (detalhes, o que ignorar, restrições)
 * enviadas ao Hermes junto do feedback. O Hermes implementa com a skill /code
 * e abre PR para review — sem merge, rebuild ou notificação ao usuário.
 */
function abrirModalImplementar({ item, onConfirm }) {
	const ta = h("textarea", {
		rows: 8,
		placeholder:
			"Ex.: implementar só no ravena-ai; ignorar o caso do Discord; manter o texto do erro atual; sem tocar na economia.",
		style:
			"width: 100%; box-sizing: border-box; font-family: inherit; font-size: var(--text-sm); line-height: 1.5; color: var(--fg); background: var(--work, rgba(127,127,127,.08)); border: 1px solid var(--control-border); border-radius: 8px; padding: 10px 12px;"
	});
	const errBox = h("p", {
		role: "alert",
		style: "margin: 0; color: var(--bad, #dc2626); font-size: .85em;"
	});
	const confirmBtn = h("button", {
		type: "button",
		class: "btn btn-primary",
		text: "Enviar para implementação"
	});
	const closeBtn = h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar" });

	const overlay = h(
		"div",
		{
			style:
				"position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 1000; padding: 24px;"
		},
		h(
			"div",
			{
				style:
					"background: var(--card, #17171f); border: 1px solid var(--border, rgba(127,127,127,.25)); border-radius: 12px; width: 100%; max-width: 760px; max-height: 88vh; overflow: auto; padding: 18px 20px; display: grid; gap: 12px;"
			},
			h(
				"div",
				{ style: "display: grid; gap: 4px;" },
				h("strong", { text: `Implementar feedback #${item.id}` }),
				h("span", {
					class: "faint",
					style: "font-size: .85em;",
					text: "Vai para o Hermes usando a skill /code: worktree, implementação, testes e PR para review."
				}),
				h("span", {
					class: "faint",
					style: "font-size: .85em;",
					text: "Sem merge, rebuild ou notificação ao usuário — isso fica com você após o review."
				})
			),
			h(
				"label",
				{ class: "fld", style: "display: grid; gap: 6px;" },
				h("span", { class: "fld-label", text: "Instruções extras (opcional)" }),
				ta
			),
			errBox,
			h(
				"div",
				{ style: "display: flex; gap: 8px; justify-content: flex-end;" },
				closeBtn,
				confirmBtn
			)
		)
	);

	const fechar = () => overlay.remove();
	closeBtn.addEventListener("click", fechar);
	overlay.addEventListener("click", (ev) => {
		if (ev.target === overlay) fechar();
	});
	confirmBtn.addEventListener("click", async () => {
		confirmBtn.disabled = true;
		errBox.textContent = "";
		try {
			await onConfirm(montarPayloadImplementar(ta.value));
			fechar();
		} catch (err) {
			errBox.textContent = err?.message || "Erro ao enviar para implementação.";
			confirmBtn.disabled = false;
		}
	});
	document.body.appendChild(overlay);
	ta.focus();
}

/**
 * Corpo do PUT "Analisar": status em_analise + texto livre no campo
 * Comentário. Pura e exportada para teste em Node.
 * @param {string} comentario texto digitado no popup
 */
export function montarPayloadAnalisar(comentario) {
	return { status: "em_analise", comentario: String(comentario || "").trim() };
}

/**
 * Popup "Analisar": texto livre gravado no campo Comentário, com o status
 * virando "em análise" (o usuário passa a ver "Em análise" no !sugestoes/hub
 * em vez de "Aguardando"). Pré-preenchido com o comentário atual.
 */
function abrirModalAnalisar({ item, onConfirm }) {
	const ta = h("textarea", {
		rows: 6,
		placeholder:
			"Ex.: Estou olhando isso com calma — sugestão grande, vou pensar no melhor formato.",
		style:
			"width: 100%; box-sizing: border-box; font-family: inherit; font-size: var(--text-sm); line-height: 1.5; color: var(--fg); background: var(--work, rgba(127,127,127,.08)); border: 1px solid var(--control-border); border-radius: 8px; padding: 10px 12px;"
	});
	ta.value = item.comentario || "";
	const errBox = h("p", {
		role: "alert",
		style: "margin: 0; color: var(--bad, #dc2626); font-size: .85em;"
	});
	const confirmBtn = h("button", {
		type: "button",
		class: "btn btn-primary",
		text: "Marcar em análise"
	});
	const closeBtn = h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar" });

	const overlay = h(
		"div",
		{
			style:
				"position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 1000; padding: 24px;"
		},
		h(
			"div",
			{
				style:
					"background: var(--card, #17171f); border: 1px solid var(--border, rgba(127,127,127,.25)); border-radius: 12px; width: 100%; max-width: 760px; max-height: 88vh; overflow: auto; padding: 18px 20px; display: grid; gap: 12px;"
			},
			h(
				"div",
				{ style: "display: grid; gap: 4px;" },
				h("strong", { text: `Analisar feedback #${item.id}` }),
				h("span", {
					class: "faint",
					style: "font-size: .85em;",
					text: 'O status vira "Em análise" e o texto fica no campo Comentário — o usuário vê os dois no !sugestoes/hub.'
				})
			),
			h(
				"label",
				{ class: "fld", style: "display: grid; gap: 6px;" },
				h("span", { class: "fld-label", text: "Comentário (o usuário vê)" }),
				ta
			),
			errBox,
			h(
				"div",
				{ style: "display: flex; gap: 8px; justify-content: flex-end;" },
				closeBtn,
				confirmBtn
			)
		)
	);

	const fechar = () => overlay.remove();
	closeBtn.addEventListener("click", fechar);
	overlay.addEventListener("click", (ev) => {
		if (ev.target === overlay) fechar();
	});
	confirmBtn.addEventListener("click", async () => {
		if (!ta.value.trim()) {
			errBox.textContent = "Escreva um comentário antes de marcar em análise.";
			ta.focus();
			return;
		}
		confirmBtn.disabled = true;
		errBox.textContent = "";
		try {
			await onConfirm(montarPayloadAnalisar(ta.value));
			fechar();
		} catch (err) {
			errBox.textContent = err?.message || "Erro ao marcar em análise.";
			confirmBtn.disabled = false;
		}
	});
	document.body.appendChild(overlay);
	ta.focus();
}

function buildEditor(item, { onSaved, onCancel }) {
	const tipoField = field({
		label: "Tipo",
		type: "select",
		name: "tipo",
		options: [
			{ value: "sugestao", label: "💡 Sugestão" },
			{ value: "bug", label: "🐞 Bug" },
			{ value: "duvida", label: "❓ Dúvida" }
		],
		value: item.tipo || "sugestao"
	});
	const statusField = field({
		label: "Status",
		type: "select",
		name: "status",
		options: [
			{ value: "aberta", label: "🕐 Aguardando (aberta)" },
			{ value: "em_analise", label: "⏳ Em análise" },
			{ value: "atendida", label: "✅ Atendida" },
			{ value: "recusada", label: "❌ Recusada" },
			{ value: "cancelada", label: "🚫 Cancelada (pelo usuário)" }
		],
		value: item.status || "aberta"
	});
	const textoField = field({
		label: "Mensagem do usuário",
		type: "textarea",
		name: "texto",
		value: item.texto || "",
		rows: 4,
		wide: true
	});
	const mediaField = item.hasMedia
		? h(
				"div",
				{ class: "fld wide" },
				h("span", { class: "fld-label", text: "Anexo enviado pelo usuário" }),
				buildMediaBlock(item)
			)
		: null;
	const comentarioField = field({
		label: "Comentário / motivo da equipe",
		type: "textarea",
		name: "comentario",
		value: item.comentario || "",
		rows: 3,
		wide: true,
		placeholder: "ex.: Já existe o comando !g-semPrefixo para isso."
	});
	const triagemField = field({
		label: "🧠 Triagem (análise em background — editável)",
		type: "textarea",
		name: "triagem",
		value: item.triagem || "",
		rows: 18,
		wide: true,
		placeholder:
			"Triagem em background (LLM/Hermes): resumo, classificação, causa provável, solução pré-encaminhada e próximos passos. Edite à vontade — a equipe pode corrigir."
	});
	const prUrlField = field({
		label: "Link do PR (GitHub)",
		type: "url",
		name: "prUrl",
		value: item.prUrl || "",
		placeholder: "https://github.com/moothz/ravena-ai/pull/123"
	});
	const prTituloField = field({
		label: "Título do PR",
		type: "text",
		name: "prTitulo",
		value: item.prTitulo || "",
		placeholder: "Deixe vazio para puxar auto"
	});
	const prDescField = field({
		label: "Descrição do PR",
		type: "textarea",
		name: "prDescricao",
		value: item.prDescricao || "",
		rows: 3,
		wide: true,
		placeholder: "Deixe vazio para puxar automaticamente do GitHub"
	});
	const fetchPrField = field({
		label: "Recarregar título/descrição do GitHub",
		type: "checkbox",
		name: "fetchPr",
		value: true
	});

	const errBox = h("p", {
		class: "faint",
		role: "alert",
		style: "color: var(--bad, #dc2626); grid-column: 1 / -1; margin: 0;"
	});

	const saveBtn = h("button", { type: "submit", class: "btn btn-primary", text: "Salvar" });
	const notifyBtn = h("button", { type: "button", class: "btn", text: "Salvar + Notificar" });
	const cancelBtn = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Cancelar",
		onclick: onCancel
	});

	const formEl = h(
		"form",
		{ class: "form", novalidate: null },
		tipoField,
		statusField,
		textoField,
		mediaField,
		comentarioField,
		triagemField,
		prUrlField,
		prTituloField,
		prDescField,
		errBox,
		h("div", { class: "form-actions" }, fetchPrField, saveBtn, notifyBtn, cancelBtn)
	);

	const collect = () => ({
		tipo: formEl.elements.tipo.value,
		status: formEl.elements.status.value,
		texto: formEl.elements.texto.value,
		comentario: formEl.elements.comentario.value,
		triagem: formEl.elements.triagem.value,
		prUrl: formEl.elements.prUrl.value,
		prTitulo: formEl.elements.prTitulo.value,
		prDescricao: formEl.elements.prDescricao.value,
		fetchPr: formEl.elements.fetchPr.checked
	});

	const saveFields = async () => {
		errBox.textContent = "";
		saveBtn.disabled = true;
		notifyBtn.disabled = true;
		try {
			return await send("PUT", `/api/admin/feedback/${item.id}`, collect());
		} finally {
			saveBtn.disabled = false;
			notifyBtn.disabled = false;
		}
	};

	formEl.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		try {
			await saveFields();
			toast(`Feedback #${item.id} salvo.`);
			onSaved();
		} catch (err) {
			errBox.textContent = err?.message || "Erro ao salvar.";
		}
	});

	// Salva os campos editados primeiro (o preview reflete o estado atual) e abre
	// o modal com destino + mensagem editável; o envio real é POST /notify.
	notifyBtn.addEventListener("click", async () => {
		try {
			await saveFields();
			const preview = await api(`/api/admin/feedback/${item.id}/notification-preview`, {
				fresh: true
			});
			if (!preview?.notificavel) {
				toast(preview?.motivo || "Não é possível notificar este registro.", {
					kind: "error"
				});
				onSaved();
				return;
			}
			abrirModalNotificacao({
				item,
				preview,
				onConfirm: async (mensagem) => {
					const res = await send("POST", `/api/admin/feedback/${item.id}/notify`, {
						mensagem
					});
					const dest = res?.destino?.usuario || {};
					const quem = dest.nome || dest.numero || "usuário";
					toast(`Notificação enviada para ${quem}.`);
					onSaved();
				}
			});
		} catch (err) {
			errBox.textContent = err?.message || "Erro ao salvar/notificar.";
		}
	});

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
		body: formEl
	});
}

function buildRow(item, { onRefresh, implementarDisponivel = false }) {
	const icone = item.tipo === "bug" ? "🐞" : item.tipo === "duvida" ? "❓" : "💡";
	const tipoLabel = item.tipo === "bug" ? "Bug" : item.tipo === "duvida" ? "Dúvida" : "Sugestão";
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
		item.status === "aberta" || item.status === "em_analise"
			? h("button", {
					type: "button",
					class: "btn btn-primary",
					text: "🔍 Analisar",
					onclick: () =>
						abrirModalAnalisar({
							item,
							onConfirm: async (payload) => {
								await send("PUT", `/api/admin/feedback/${item.id}`, payload);
								toast(`#${item.id} marcado como em análise.`);
								onRefresh();
							}
						})
				})
			: null,
		implementarDisponivel && (item.status === "aberta" || item.status === "em_analise")
			? h("button", {
					type: "button",
					class: "btn btn-primary",
					text: "🛠️ Implementar",
					onclick: () =>
						abrirModalImplementar({
							item,
							onConfirm: async (payload) => {
								await send("POST", `/api/admin/feedback/${item.id}/implementar`, payload);
								toast(`#${item.id} enviado ao Hermes — o PR abre para review.`, { kind: "ok" });
								onRefresh();
							}
						})
				})
			: null,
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
		item.status !== "aberta" && item.status !== "em_analise"
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "⏳ Reabrir",
					onclick: () => quickStatus("aberta")
				})
			: null,
		item.status === "em_analise"
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "🕐 Voltar p/ aguardando",
					onclick: () => quickStatus("aberta")
				})
			: null,
		implementarDisponivel && (item.status === "aberta" || item.status === "em_analise")
			? h("button", {
					type: "button",
					class: "btn btn-quiet",
					text: "🚫 Cancelar",
					onclick: () => quickStatus("cancelada")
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
			h("strong", { text: `#${item.id} ${icone} ${tipoLabel}` }),
			statusPill(item.status),
			item.hasMedia ? pill(item.mediaKind === "video" ? "🎬 Vídeo" : "🖼️ Imagem", "muted") : null,
			item.userNotified ? pill("Avisado", "muted") : null,
			h("span", { class: "faint", style: "font-size: .85em;", text: meta })
		),
		h("p", { style: "margin: 0; white-space: pre-wrap;", text: item.texto }),
		buildMediaBlock(item, { compact: true }),
		item.comentario
			? h("p", {
					class: "faint",
					style: "margin: 0;",
					text: `💬 ${item.comentario}`
				})
			: null,
		item.triagem
			? (() => {
					const txt = h("div", {
						style:
							"white-space: pre-wrap; font-size: .92em; line-height: 1.5; max-height: 300px; overflow: hidden; position: relative;",
						text: item.triagem
					});
					const toggle = h("button", {
						type: "button",
						class: "btn btn-quiet",
						text: "Ver completa",
						onclick: () => {
							const colapsada = txt.style.maxHeight === "300px";
							if (colapsada) {
								txt.style.maxHeight = "none";
								txt.style.overflow = "visible";
								txt.style.position = "static";
								toggle.textContent = "Recolher";
							} else {
								txt.style.maxHeight = "300px";
								txt.style.overflow = "hidden";
								txt.style.position = "relative";
								toggle.textContent = "Ver completa";
							}
						}
					});
					return h(
						"div",
						{
							style:
								"margin-top: 2px; border-left: 3px solid var(--accent, #6366f1); padding: 8px 12px; background: rgba(127,127,127,.06); border-radius: 6px;"
						},
						h(
							"div",
							{
								style:
									"display: flex; gap: 8px; align-items: center; margin-bottom: 6px; flex-wrap: wrap;"
							},
							pill("🧠 Triagem", "muted"),
							h("span", {
								class: "faint",
								style: "font-size: .8em;",
								text: `${item.triagem.length} chars — análise em background, editável em Editar`
							}),
							toggle
						),
						txt
					);
				})()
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
	title: "Sugestões, Bugs & Dúvidas",
	desc: "Acompanhe, edite status, comentários e PRs dos feedbacks (sugestões, bugs e dúvidas) enviados pelos usuários.",
	async render(root, ctx) {
		// Entrada na página (vinda de outra área ou do load inicial): volta o
		// filtro para "Abertas". Refresh interno (mesmo hash) preserva a escolha.
		if (pendenteReset) {
			resetarFiltro();
			pendenteReset = false;
		}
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
			root.append(errorNotice(loadErr, "feedbacks (sugestões, bugs e dúvidas)"));
			return;
		}

		const items = Array.isArray(data?.items) ? data.items : [];
		const counts = data?.counts || {
			total: 0,
			aberta: 0,
			em_analise: 0,
			atendida: 0,
			recusada: 0,
			cancelada: 0
		};
		const implementarDisponivel = Boolean(data?.implementarDisponivel);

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
			{ val: "", label: `Todos (${counts.total})` },
			{ val: "aberta", label: `🕐 Abertas (${counts.aberta})` },
			{ val: "em_analise", label: `⏳ Análise (${counts.em_analise})` },
			{ val: "atendida", label: `✅ Atendidas (${counts.atendida})` },
			{ val: "recusada", label: `❌ Recusadas (${counts.recusada})` },
			{ val: "cancelada", label: `🚫 Canceladas (${counts.cancelada})` }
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
			h("option", { value: "bug", text: "🐞 Bugs" }),
			h("option", { value: "duvida", text: "❓ Dúvidas" })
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
					items.map((item) => buildRow(item, { onRefresh: refresh, implementarDisponivel }))
				)
			: empty("Nenhum feedback encontrado com esses filtros.");

		root.append(card({ title: `Registros (${items.length})`, padded: true, body: listBody }));
	}
};
