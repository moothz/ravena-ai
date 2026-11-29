/*
 * Instâncias › ficha › Pareamento (#/instancias/<nome>/pareamento), só WhatsApp.
 * É a página /qrcode/<nome> dentro do painel: estado da conexão, QR code e código de pareamento
 * ao vivo (SSE /qrcode-stream), início automático do fluxo (/qrcode-initconnect) e as ações
 * Tentar reconectar, Recriar e Desconectar. Mesmas rotas e o mesmo comportamento da página
 * antiga.
 *
 * Enquanto há cliente no /qrcode-stream, o servidor adia a limpeza da instância desconectada e sem
 * sessão; quando um cliente sai, a contagem de 15 min recomeça (WhatsAppBotGo.js).
 * "Atualizar" e trocar de aba dentro da mesma instância não fecham o EventSource: ele
 * fica guardado (parked) e a próxima tela de pareamento da mesma instância o reaproveita. Só
 * sair da instância (outra instância, outra área, fechar a aba) fecha o stream.
 * A credencial é o cookie do painel (as rotas :botId aceitam a sessão do admin); nada de ?auth=.
 */

import { h, lamp, card, note, busy, confirmInline, toast, parseHash } from "../../core.js";
import { botAction, botFetch, explain, outcomeBox } from "./comum.js";

/** Stream guardado entre redesenhos da mesma instância (ver o cabeçalho). */
let parked = { nome: null, es: null };

/** O endereço está dentro da ficha da instância `nome` (qualquer aba)? */
const inInstance = (nome, hash) => {
	const p = parseHash(hash || "");
	return p.areaId === "instancias" && p.segs[0] === nome;
};

function closeParked() {
	if (parked.es) parked.es.close();
	parked = { nome: null, es: null };
}

/** Pega o stream guardado da instância, se ainda estiver aberto. */
function takeParked(nome) {
	const es = parked.nome === nome ? parked.es : null;
	parked = { nome: null, es: null };
	if (es && es.readyState !== EventSource.CLOSED) return es;
	if (es) es.close();
	return null;
}

// Saiu da instância (outra instância ou outra área): agora sim fecha o stream guardado.
window.addEventListener("hashchange", () => {
	if (parked.es && !inInstance(parked.nome, location.hash)) closeParked();
});

/** src seguro para o QR (data:image/… ou base64 puro). */
export function qrSrc(code) {
	const s = String(code || "");
	if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/.test(s)) return s;
	if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 20) return `data:image/png;base64,${s}`;
	return null;
}

const noInstance = (err) => err.body?.instanceExists === false;

export async function renderPareamento(root, ctx, bot) {
	const id = encodeURIComponent(bot.nome);
	const name = bot.nomeExibir || bot.nome;
	const out = outcomeBox();
	const msg = h("p", { class: "inst-pair-msg", role: "status", "aria-live": "polite" });
	const say = (text) => {
		msg.textContent = text || "";
	};
	const timers = [];
	let es = null;
	let closed = false;

	// Ações (as mesmas da página antiga).
	const reconnect = h("button", {
		type: "button",
		class: "btn btn-primary",
		"data-key": "reconectar",
		text: "Tentar reconectar",
		onclick: async () => {
			reconnect.disabled = true;
			say("Tentando reconectar a sessão existente…");
			try {
				const m = await botAction(bot, `/reconnect/${id}`, `reconectar ${name}`);
				say(`Comando de reconexão enviado${m ? ` (${m})` : ""}. Verificando o estado…`);
				timers.push(setTimeout(() => ctx.refresh(), 3000));
			} catch (err) {
				if (noInstance(err)) return ctx.refresh();
				say("");
				out.set("error", err.message);
			} finally {
				reconnect.disabled = false;
			}
		}
	});
	const recreate = h("button", {
		type: "button",
		class: "btn",
		"data-key": "recriar",
		text: "Recriar instância"
	});
	confirmInline(recreate, {
		question:
			"Apagar e recriar esta instância na WhatsGoAPI? A atual é apagada e uma nova é criada.",
		confirmLabel: "Recriar",
		onConfirm: async () => {
			say("Recriando a instância na WhatsGoAPI…");
			try {
				await botAction(bot, `/recreate/${id}`, `recriar ${name}`);
			} catch (err) {
				say("");
				out.set("error", err.message);
				return; // o motivo fica escrito na caixa; a confirmação fecha
			}
			toast("Instância recriada", { kind: "ok" });
			say("Instância recriada. Atualizando…");
			timers.push(setTimeout(() => ctx.refresh(), 1500));
		}
	});
	const create = h("button", {
		type: "button",
		class: "btn btn-primary",
		"data-key": "criar",
		text: "Criar",
		onclick: () =>
			busy(create, "Criando…", async () => {
				out.clear();
				say("Criando a instância na WhatsGoAPI…");
				try {
					await botAction(bot, `/recreate/${id}?onlyIfMissing=1`, `criar a instância de ${name}`);
				} catch (err) {
					if (err.body?.instanceExists !== undefined) {
						toast(err.body.message, { kind: "error" });
						return ctx.refresh();
					}
					say("");
					out.set("error", err.message);
					return;
				}
				toast("Instância criada", { kind: "ok" });
				ctx.refresh();
			})
	});
	const logout = h("button", {
		type: "button",
		class: "btn btn-danger btn-quiet",
		"data-key": "desconectar",
		text: "Desconectar"
	});
	confirmInline(logout, {
		question: `Desconectar a sessão de ${name}?`,
		confirmLabel: "Desconectar",
		onConfirm: async () => {
			say("Desconectando…");
			try {
				await botAction(bot, `/logout/${id}`, `desconectar ${name}`);
			} catch (err) {
				say("");
				out.set("error", err.message);
				return; // o motivo fica escrito na caixa; a confirmação fecha
			}
			toast(`${name} desconectada`, { kind: "ok" });
			ctx.refresh();
		}
	});
	const refresh = h("button", {
		type: "button",
		class: "btn btn-quiet",
		text: "Atualizar",
		onclick: () => ctx.refresh()
	});
	const actions = h(
		"div",
		{ class: "inst-actions" },
		reconnect,
		recreate,
		refresh,
		h("span", { class: "spacer" }),
		logout
	);
	const tip = note(
		"Tentar reconectar: use antes de recriar, principalmente quando o bot ficou muitas horas fora do ar."
	);
	const legacy = h(
		"p",
		{ class: "faint inst-legacy" },
		"Página antiga de pareamento: ",
		h("a", {
			href: `/qrcode/${id}`,
			target: "_blank",
			rel: "noopener",
			text: `/qrcode/${bot.nome} ↗`
		})
	);

	// Sem o bot carregado neste processo, as rotas respondem 404: explica antes de tentar.
	if (!bot.isLive) {
		root.append(
			h(
				"div",
				{ class: "notice", role: "note" },
				lamp("off"),
				h("span", {
					text: "O processo desta instância não está carregado neste servidor (ela foi criada ou reativada depois da subida, ou está desativada). O pareamento só funciona com o bot de pé: reinicie a Ravena e volte aqui."
				})
			),
			out.el,
			card({ title: "Ações", body: [actions, msg] }),
			tip,
			legacy
		);
		return () => timers.forEach(clearTimeout);
	}

	// Estado da conexão.
	let st;
	try {
		st = await botFetch(bot, `/qrcode-status/${id}`);
	} catch (err) {
		root.append(
			h(
				"div",
				{ class: "notice error", role: "alert" },
				lamp("down"),
				h("span", { text: explain(err, "consultar a conexão desta instância na WhatsGoAPI") })
			),
			out.el,
			card({ title: "Ações", body: [actions, msg] }),
			tip,
			legacy
		);
		return () => timers.forEach(clearTimeout);
	}
	const connected = !!st.connected;
	const exists = !!st.instanceExists;
	const missing = !connected && st.instanceExists === false;
	const badge = connected
		? lamp("ok", "conectado")
		: missing
			? lamp("attention", "sem instância na WhatsGoAPI")
			: lamp("down", "desconectado");

	const qrImg = h("img", { class: "inst-qr", alt: `QR code para parear ${name}` });
	qrImg.hidden = true;
	const qrWait = h("p", { class: "muted", text: "Aguardando o QR code…" });
	const pairCode = h("output", {
		class: "inst-pair-code mono waiting",
		"aria-label": "Código de pareamento",
		text: "Aguardando código…"
	});
	let shownPairCode = "";
	const apply = (d) => {
		if (!d) return;
		const src = qrSrc(d.qrCode);
		if (src) {
			qrImg.src = src;
			qrImg.hidden = false;
			qrWait.hidden = true;
		}
		const arrived = String(d.pairingCode || d.code || "");
		if (/^(?:[A-Za-z0-9]{6}|[A-Za-z0-9]{4}-?[A-Za-z0-9]{4})$/.test(arrived))
			shownPairCode = arrived;
		pairCode.textContent = shownPairCode || "Aguardando código…";
		pairCode.classList.toggle("waiting", !shownPairCode);
	};

	const body = [missing ? h("div", { class: "inst-actions" }, create, refresh) : actions, msg];
	const parts = [out.el, card({ title: "Conexão", pill: badge, body })];
	if (missing) {
		parts.unshift(
			h(
				"div",
				{ class: "notice", role: "note" },
				lamp("attention"),
				h("span", {
					text: "Atualmente nenhuma instância criada, use o botão criar para iniciar"
				})
			)
		);
	} else if (!connected) {
		parts.push(
			h(
				"div",
				{ class: "notice", role: "note" },
				lamp("attention"),
				h("span", {
					text: "Desconectada e sem sessão por mais de 15 minutos, a instância é apagada automaticamente. Enquanto esta ficha está aberta o servidor espera; ao sair dela, a contagem de 15 minutos recomeça."
				})
			)
		);
		if (exists) {
			parts.push(
				h(
					"div",
					{ class: "inst-pair-grid" },
					card({ title: "QR code", body: h("div", { class: "inst-qr-box" }, qrImg, qrWait) }),
					card({
						title: "Código de pareamento",
						body: [
							pairCode,
							h("p", {
								class: "fld-hint",
								text: "No WhatsApp: Aparelhos conectados › Conectar com número de telefone."
							})
						]
					})
				)
			);
		}
	}
	if (!missing) parts.push(tip);
	parts.push(legacy);
	root.append(...parts);

	// Verificação periódica: muda de estado → redesenha (4 s desconectado, 5 s conectado).
	const check = async () => {
		const acting = () => closed || root.querySelector('.confirm, [aria-busy="true"]');
		if (acting()) return;
		try {
			const d = await botFetch(bot, `/qrcode-status/${id}`);
			const existsChanged =
				typeof d.instanceExists === "boolean" && d.instanceExists !== st.instanceExists;
			if ((!!d.connected !== connected || existsChanged) && !acting()) ctx.refresh();
		} catch {
			/* a próxima volta tenta de novo */
		}
	};
	const iv = setInterval(check, connected ? 5000 : 4000);

	if (!connected && !exists && !missing) {
		say("Não foi possível consultar a instância na WhatsGoAPI. Tentando de novo…");
	}
	if (!connected && exists) {
		const start = () => {
			if (closed) return;
			// O cookie do painel basta (as rotas :botId aceitam a sessão do admin).
			es = takeParked(bot.nome) || new EventSource(`/qrcode-stream/${id}`);
			es.onmessage = (e) => {
				let d;
				try {
					d = JSON.parse(e.data);
				} catch {
					return;
				}
				if (d.type === "qr_update") apply(d);
				else if (d.type === "connected") {
					toast(`${name} conectada`, { kind: "ok" });
					ctx.refresh();
				} else if (d.type === "instance_deleted") {
					toast("A instância foi apagada no servidor (ficou desconectada tempo demais)");
					ctx.refresh();
				}
			};
			// Erro passageiro: o EventSource reconecta sozinho (sem fechar, para o servidor não
			// contar zero clientes). Só quando ele desiste (CLOSED) abrimos outro em 5 s.
			es.onerror = () => {
				if (!es || es.readyState !== EventSource.CLOSED) return;
				es = null;
				if (!closed) timers.push(setTimeout(start, 5000));
			};
		};
		start();
		say("Iniciando conexão…");
		// Sem await: a tela aparece já, e o QR chega pelo SSE ou pela resposta.
		botFetch(bot, `/qrcode-initconnect/${id}`).then(
			(d) => {
				if (closed) return;
				if (d.connected || (d.extra && d.extra.ok)) ctx.refresh();
				else {
					if (d.extra && d.extra.connectData) apply(d.extra.connectData);
					say("Fluxo de conexão iniciado. Leia o QR code ou use o código no celular.");
				}
			},
			(err) => {
				if (closed) return;
				if (noInstance(err)) return ctx.refresh();
				say("");
				out.set("error", explain(err, "iniciar a conexão"));
			}
		);
	}

	return () => {
		closed = true;
		clearInterval(iv);
		timers.forEach(clearTimeout);
		if (!es) return;
		// Atualizar / outra aba da mesma instância: guarda o stream aberto (ver o cabeçalho).
		if (inInstance(bot.nome, location.hash) && es.readyState !== EventSource.CLOSED) {
			es.onmessage = null;
			es.onerror = null;
			closeParked();
			parked = { nome: bot.nome, es };
		} else es.close();
		es = null;
	};
}
