import { h, icon, toast, busy, confirmInline } from "/manage/kit.js";

const main = document.getElementById("main");
const PLATFORM = { whatsapp: "WhatsApp", telegram: "Telegram", discord: "Discord" };
const DONE_URL = "/hub";
const PROOF_KEY = "hub-proof";
const WANT_PROOF_KEY = "hub-want-proof";
const PROOF_TTL_MS = 9 * 60 * 1000;

async function call(method, path, body) {
	const res = await fetch(path, {
		method,
		credentials: "same-origin",
		headers: {
			Accept: "application/json",
			...(body ? { "Content-Type": "application/json" } : {})
		},
		body: body ? JSON.stringify(body) : undefined
	});
	let data = null;
	try {
		data = await res.json();
	} catch {
		data = null;
	}
	if (!res.ok) {
		const err = new Error(data?.message || `Falha no servidor (${res.status}).`);
		err.status = res.status;
		err.reason = data?.reason;
		throw err;
	}
	return data;
}

const me = () =>
	call("GET", "/api/account/me").catch((err) => (err.status === 401 ? null : Promise.reject(err)));

function takeCode() {
	const fromHash = new URLSearchParams(location.hash.slice(1)).get("c");
	if (fromHash) {
		sessionStorage.setItem("hub-code", fromHash);
		history.replaceState(null, "", location.pathname);
	}
	return fromHash || sessionStorage.getItem("hub-code");
}

const forgetCode = () => sessionStorage.removeItem("hub-code");

function passwordField(id, label, autocomplete, hint) {
	const input = h("input", {
		id,
		class: "input",
		type: "password",
		autocomplete,
		minLength: 8,
		maxLength: 128,
		required: true
	});
	const toggle = h(
		"button",
		{
			type: "button",
			"aria-label": "Mostrar senha",
			onClick: () => {
				const show = input.type === "password";
				input.type = show ? "text" : "password";
				toggle.setAttribute("aria-label", show ? "Esconder senha" : "Mostrar senha");
			}
		},
		icon("eye")
	);
	return {
		input,
		el: h(
			"div",
			{ class: "field" },
			h("label", { for: id, text: label }),
			h("div", { class: "pass-wrap" }, input, toggle),
			hint ? h("p", { class: "field-hint", text: hint }) : null
		)
	};
}

function usernameField(value = "", { readOnly = false, isNew = false } = {}) {
	const input = h("input", {
		id: "username",
		class: "input",
		value,
		readOnly,
		autocomplete: "username",
		autocapitalize: "off",
		spellcheck: false,
		required: true,
		maxLength: 20,
		pattern: "[a-z0-9_]{3,20}",
		onInput: (e) => {
			const clean = e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "");
			if (clean !== e.target.value) e.target.value = clean;
		}
	});
	return {
		input,
		el: h(
			"div",
			{ class: "field" },
			h("label", { for: "username", text: "Usuário" }),
			input,
			isNew
				? h("p", {
						class: "field-hint",
						text: "De 3 a 20 caracteres: letras minúsculas, números e _. Os outros não veem seu telefone."
					})
				: null
		)
	};
}

function authForm({ submitLabel, fields, onSubmit }) {
	const error = h("p", { class: "setting-error", role: "alert", hidden: true });
	const submit = h("button", { type: "submit", class: "btn btn-primary" }, submitLabel);
	const form = h(
		"form",
		{ class: "auth-form", novalidate: true },
		fields.map((f) => f.el),
		error,
		submit
	);
	form.addEventListener("submit", (e) => {
		e.preventDefault();
		error.hidden = true;
		busy(submit, "Aguarde…", async () => {
			try {
				await onSubmit();
			} catch (err) {
				error.textContent = err.message;
				error.hidden = false;
			}
		});
	});
	return form;
}

function page(title, lead, ...content) {
	main.replaceChildren(
		...[
			h("h1", { text: title }),
			lead ? h("p", { class: "lead", text: lead }) : null,
			...content
		].filter(Boolean)
	);
	document.title = `${title} · Ravena-AI`;
	main.focus({ preventScroll: true });
}

const finish = (message) => {
	forgetCode();
	sessionStorage.setItem("hub-flash", message);
	location.assign(DONE_URL);
};

function loginForm(code, username = "") {
	const user = usernameField(username, { readOnly: Boolean(username) });
	const pass = passwordField("password", "Senha", "current-password");
	return authForm({
		submitLabel: "Entrar",
		fields: [user, pass],
		onSubmit: async () => {
			const res = await call("POST", "/api/account/login", {
				username: user.input.value,
				password: pass.input.value,
				code: code || undefined
			});
			finish(
				code ? `Bem-vindo, @${res.username}! Plataforma vinculada.` : `Bem-vindo, @${res.username}!`
			);
		}
	});
}

function registerForm(code) {
	const user = usernameField("", { isNew: true });
	const pass = passwordField("password", "Senha", "new-password", "Pelo menos 8 caracteres.");
	const again = passwordField("password2", "Repita a senha", "new-password");
	return authForm({
		submitLabel: "Criar conta",
		fields: [
			user,
			pass,
			again,
			{
				el: h("p", {
					class: "field-hint",
					text: "Para evitar contas falsas, guardamos o IP de onde você acessa a conta."
				})
			}
		],
		onSubmit: async () => {
			if (pass.input.value !== again.input.value) throw new Error("As duas senhas não são iguais.");
			const res = await call("POST", "/api/account/register", {
				username: user.input.value,
				password: pass.input.value,
				code: code || undefined
			});
			finish(`Conta @${res.username} criada!`);
		}
	});
}

function resetForm(code, username) {
	const pass = passwordField(
		"password",
		"Nova senha",
		"new-password",
		"Pelo menos 8 caracteres. Você sai das outras sessões abertas."
	);
	const again = passwordField("password2", "Repita a nova senha", "new-password");
	return authForm({
		submitLabel: "Trocar senha e entrar",
		fields: [usernameField(username, { readOnly: true }), pass, again],
		onSubmit: async () => {
			if (pass.input.value !== again.input.value) throw new Error("As duas senhas não são iguais.");
			await call("POST", "/api/account/reset", { code, password: pass.input.value });
			finish("Senha trocada. Você já está dentro.");
		}
	});
}

function tabs(options, initial) {
	const body = h("div", {});
	const buttons = options.map(([label, render], i) =>
		h("button", {
			type: "button",
			role: "tab",
			text: label,
			"aria-selected": i === initial ? "true" : "false",
			onClick: () => select(i)
		})
	);
	const select = (index) => {
		buttons.forEach((b, i) => b.setAttribute("aria-selected", i === index ? "true" : "false"));
		body.replaceChildren(options[index][1]());
		body.querySelector("input:not([readonly])")?.focus();
	};
	select(initial);
	return [h("div", { class: "tabs", role: "tablist" }, buttons), body];
}

async function entrar() {
	const code = takeCode();
	const [session, claim] = await Promise.all([
		me(),
		code ? call("POST", "/api/account/claim", { code }).catch(() => ({ valid: false })) : null
	]);
	const where = claim?.valid ? PLATFORM[claim.platform] : null;

	if (code && !claim?.valid) forgetCode();

	if (session && claim?.valid) {
		if (claim.username === session.username) {
			sessionStorage.setItem(PROOF_KEY, JSON.stringify({ code, at: Date.now() }));
			const wanted = sessionStorage.getItem(WANT_PROOF_KEY);
			sessionStorage.removeItem(WANT_PROOF_KEY);
			if (wanted) {
				forgetCode();
				sessionStorage.setItem("hub-flash", "Confirmação recebida. Continue abaixo.");
				return location.assign(`/hub/conta#${wanted}`);
			}
			return finish(`${where} já está na sua conta.`);
		}
		if (claim.username)
			return page(
				"Este link é de outra conta",
				`Esse ${where} está na conta @${claim.username}, e você está como @${session.username}. Saia e entre com @${claim.username}.`,
				h("a", { class: "btn btn-block", href: DONE_URL }, "Voltar para minha conta")
			);
		const btn = h(
			"button",
			{ type: "button", class: "btn btn-primary btn-block" },
			`Vincular ${where} a @${session.username}`
		);
		btn.addEventListener("click", () =>
			busy(btn, "Vinculando…", async () => {
				try {
					await call("POST", "/api/account/link", { code });
					finish(`${where} vinculado.`);
				} catch (err) {
					toast(err.message, "error");
				}
			})
		);
		return page(
			`Vincular ${where}`,
			`Você está como @${session.username}. Os jogos passam a reconhecer você por aqui também.`,
			btn
		);
	}

	if (session) return location.assign(DONE_URL);

	if (claim?.valid && claim.username) {
		return page(
			`Olá, @${claim.username}`,
			`Esse ${where} já está na sua conta.`,
			...tabs(
				[
					["Entrar", () => loginForm(code, claim.username)],
					["Esqueci a senha", () => resetForm(code, claim.username)]
				],
				0
			)
		);
	}

	if (claim?.valid) {
		return page(
			"Sua conta na Ravena-AI",
			`Crie uma conta ou entre numa que já tem. Seu ${where} fica vinculado a ela.`,
			...tabs(
				[
					["Criar conta", () => registerForm(code)],
					["Já tenho conta", () => loginForm(code)]
				],
				0
			)
		);
	}

	return page(
		"Entrar no hub",
		code
			? "Este link expirou ou já foi usado. Entre com usuário e senha, ou mande !hub no privado da Ravena-AI para receber outro."
			: null,
		loginForm(null),
		h(
			"details",
			{ class: "more" },
			h("summary", {}, "Ainda não tenho conta"),
			h(
				"div",
				{ class: "more-body" },
				h(
					"ol",
					{ class: "steps" },
					h("li", {}, "Abra o privado da Ravena-AI no WhatsApp, Telegram ou Discord."),
					h("li", {}, "Mande ", h("code", { text: "!hub" }), "."),
					h("li", {}, "Abra o link que ela mandar e crie a conta.")
				)
			)
		)
	);
}

function identityRow(identity, onRemove) {
	const actions = h("div", {});
	if (onRemove)
		actions.append(
			h("button", {
				type: "button",
				class: "btn btn-ghost btn-sm",
				text: "Desvincular",
				onClick: () =>
					confirmInline(actions, {
						message: `Tirar ${PLATFORM[identity.platform]} da conta?`,
						confirmLabel: "Desvincular",
						onConfirm: () => onRemove(identity.platform)
					})
			})
		);
	return h(
		"div",
		{ class: "identity" },
		h("span", {
			class: "platform-dot",
			"data-p": identity.platform,
			"aria-hidden": "true",
			text: PLATFORM[identity.platform][0]
		}),
		h(
			"div",
			{ class: "grow" },
			h("strong", { text: PLATFORM[identity.platform] }),
			h("small", {
				text: `${identity.label} · desde ${new Date(identity.linkedAt).toLocaleDateString("pt-BR")}`
			})
		),
		actions
	);
}

function showFlash() {
	const flash = sessionStorage.getItem("hub-flash");
	if (flash) {
		sessionStorage.removeItem("hub-flash");
		toast(flash, "ok");
	}
}

const when = (ms) =>
	new Date(ms).toLocaleString("pt-BR", {
		day: "2-digit",
		month: "2-digit",
		hour: "2-digit",
		minute: "2-digit"
	});

function readProof() {
	try {
		const proof = JSON.parse(sessionStorage.getItem(PROOF_KEY) || "null");
		if (proof && Date.now() - proof.at < PROOF_TTL_MS) return proof.code;
	} catch {
		/* prova corrompida vale como ausente */
	}
	sessionStorage.removeItem(PROOF_KEY);
	return null;
}

function phraseField(id, phrase, onMatch) {
	const input = h("input", {
		id,
		class: "input",
		type: "text",
		autocomplete: "off",
		spellcheck: false,
		autocapitalize: "off"
	});
	input.addEventListener("input", () =>
		onMatch(input.value.trim().replace(/\s+/g, " ") === phrase)
	);
	input.addEventListener("paste", (e) => e.preventDefault());
	return {
		input,
		el: h(
			"div",
			{ class: "field" },
			h(
				"label",
				{ for: id },
				"Digite exatamente: ",
				h("strong", { class: "phrase", text: phrase })
			),
			input,
			h("p", { class: "field-hint", text: "Colar está desligado de propósito." })
		)
	};
}

function summaryLine(o) {
	const parts = [];
	if (o.bank?.runas) parts.push(`${short(o.bank.runas)} runas`);
	if (o.waifuletes?.harem) parts.push(`${short(o.waifuletes.harem)} no harém`);
	if (o.waifuletes?.zinthos) parts.push(`${short(o.waifuletes.zinthos)} zinthos`);
	if (o.jardim?.coins) parts.push(`${short(o.jardim.coins)} petalitas`);
	if (o.pesca?.count) parts.push(plural(o.pesca.count, "peixe", "peixes"));
	if (o.slots?.coins) parts.push(`${short(o.slots.coins)} fichas`);
	return parts.length ? parts.join(" · ") : "Nada nos jogos";
}

function principalCard(actions, reload) {
	const { principal, pending } = actions;
	if (!principal.available) return null;
	const body = h("div", { class: "card-body" });
	const card = h(
		"section",
		{ class: "card danger-card", id: "principal", "aria-labelledby": "principal-title" },
		h("div", { class: "card-head" }, h("h2", { id: "principal-title", text: "Conta principal" })),
		body
	);
	if (pending?.kind === "principal") {
		body.append(
			h("p", {
				class: "notice",
				role: "status",
				text:
					pending.status === "stuck"
						? "A troca parou no meio e precisa de ajuda. Fale com o suporte da Ravena-AI."
						: "A troca da conta principal está em andamento. Tentamos de novo sozinhos a cada 10 minutos."
			})
		);
		return card;
	}
	body.append(
		h("p", {
			class: "field-hint",
			text: "Os jogos usam o WhatsApp como conta principal. Se você jogava antes pelo Telegram ou Discord, escolha de qual plataforma ficam os dados. Eles passam para o WhatsApp, e os das outras são apagados, sem reembolso."
		})
	);
	const choices = h("div", {
		class: "choices",
		role: "radiogroup",
		"aria-label": "Plataforma principal"
	});
	const confirmHost = h("div", {});
	for (const option of principal.options) {
		const radio = h("input", {
			type: "radio",
			name: "principal",
			value: option.platform,
			id: `p-${option.platform}`
		});
		radio.addEventListener("change", () => showConfirm(option));
		choices.append(
			h(
				"label",
				{ class: "choice", for: `p-${option.platform}` },
				radio,
				h(
					"span",
					{},
					h("strong", { text: `${PLATFORM[option.platform]} (${option.label})` }),
					h("small", { text: summaryLine(option.summary) })
				)
			)
		);
	}
	function showConfirm(option) {
		const pass = passwordField("principal-pass", "Sua senha", "current-password");
		const submit = h(
			"button",
			{ type: "submit", class: "btn btn-danger", disabled: true },
			`Usar ${PLATFORM[option.platform]} como principal`
		);
		const phrase = phraseField("principal-phrase", option.phrase, (ok) => {
			submit.disabled = !ok;
		});
		const error = h("p", { class: "setting-error", role: "alert", hidden: true });
		const form = h(
			"form",
			{ class: "auth-form", novalidate: true },
			phrase.el,
			pass.el,
			error,
			submit
		);
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			error.hidden = true;
			busy(submit, "Trocando…", async () => {
				try {
					const { job } = await call("POST", "/api/hub/principal", {
						platform: option.platform,
						password: pass.input.value,
						phrase: phrase.input.value
					});
					toast(
						job.status === "done"
							? `${PLATFORM[option.platform]} agora é a conta principal.`
							: "Parte da troca ficou para depois. Tentamos de novo sozinhos.",
						job.status === "done" ? "ok" : "error"
					);
					reload();
				} catch (err) {
					error.textContent = err.message;
					error.hidden = false;
				}
			});
		});
		confirmHost.replaceChildren(form);
	}
	body.append(choices, confirmHost);
	return card;
}

function eraseCard(actions, reload) {
	const { erase, pending } = actions;
	const body = h("div", { class: "card-body" });
	const card = h(
		"section",
		{ class: "card danger-card", id: "apagar", "aria-labelledby": "apagar-title" },
		h("div", { class: "card-head" }, h("h2", { id: "apagar-title", text: "Apagar tudo" })),
		body
	);
	if (pending?.kind === "erase") {
		const cancel = h(
			"button",
			{ type: "button", class: "btn btn-ghost" },
			"Desistir e manter meus dados"
		);
		cancel.addEventListener("click", () =>
			busy(cancel, "Cancelando…", async () => {
				try {
					await call("POST", "/api/hub/erase/cancel", {});
					toast("Pedido cancelado. Nada foi apagado.", "ok");
					reload();
				} catch (err) {
					toast(err.message, "error");
				}
			})
		);
		body.append(
			h("p", {
				class: "notice",
				role: "status",
				text:
					pending.status === "scheduled"
						? `Seus dados serão apagados em ${when(pending.runAfter)}. Até lá dá para desistir.`
						: "Estamos apagando seus dados. Se algum jogo estiver fora do ar, tentamos de novo sozinhos."
			}),
			pending.status === "scheduled" ? cancel : null
		);
		return card;
	}
	if (pending) {
		body.append(
			h("p", { class: "field-hint", text: "Espere a troca da conta principal terminar." })
		);
		return card;
	}
	body.append(
		h("p", {
			class: "field-hint",
			text: `Apaga a conta e o que é seu na Ravena-AI, no Waifuletes e no Jardim: saldos, peixes, harém (os personagens voltam a ficar livres), fazenda, lembretes, rankings e o que a Ravena-AI lembra de você. Fica ${erase.graceDays} dias esperando, e dá para desistir nesse tempo. Registros de moderação e de doação ficam.`
		})
	);
	const proof = readProof();
	if (!proof) {
		const start = h("button", { type: "button", class: "btn btn-ghost" }, "Começar");
		start.addEventListener("click", () => {
			sessionStorage.setItem(WANT_PROOF_KEY, "apagar");
			start.replaceWith(
				h(
					"ol",
					{ class: "steps" },
					h("li", {}, "Deixe esta página aberta neste navegador."),
					h("li", {}, "No privado da Ravena-AI, mande ", h("code", { text: "!hub" }), "."),
					h("li", {}, "Abra o link: ele volta para cá já confirmado.")
				)
			);
		});
		body.append(
			h("p", {
				class: "field-hint",
				text: "Primeiro confirme que é você pelo privado de uma plataforma da conta."
			}),
			start
		);
		return card;
	}
	const pass = passwordField("erase-pass", "Sua senha", "current-password");
	const submit = h(
		"button",
		{ type: "submit", class: "btn btn-danger", disabled: true },
		`Apagar tudo em ${erase.graceDays} dias`
	);
	const phrase = phraseField("erase-phrase", erase.phrase, (ok) => {
		submit.disabled = !ok;
	});
	const error = h("p", { class: "setting-error", role: "alert", hidden: true });
	const form = h(
		"form",
		{ class: "auth-form", novalidate: true },
		phrase.el,
		pass.el,
		error,
		submit
	);
	form.addEventListener("submit", (e) => {
		e.preventDefault();
		error.hidden = true;
		busy(submit, "Pedindo…", async () => {
			try {
				await call("POST", "/api/hub/erase", {
					password: pass.input.value,
					code: proof,
					phrase: phrase.input.value
				});
				sessionStorage.removeItem(PROOF_KEY);
				toast(`Pedido feito. Seus dados serão apagados em ${erase.graceDays} dias.`, "ok");
				reload();
			} catch (err) {
				if (err.reason === "proof_required") sessionStorage.removeItem(PROOF_KEY);
				error.textContent = err.message;
				error.hidden = false;
			}
		});
	});
	body.append(
		h("p", { class: "notice-ok", role: "status", text: "Confirmação pelo privado recebida." }),
		form
	);
	return card;
}

function dangerZone() {
	const host = h("div", { class: "danger-zone" });
	const load = async () => {
		try {
			const actions = await call("GET", "/api/hub/actions");
			host.replaceChildren(
				...[principalCard(actions, load), eraseCard(actions, load)].filter(Boolean)
			);
			const target = location.hash.slice(1);
			if (target) document.getElementById(target)?.scrollIntoView({ block: "start" });
		} catch (err) {
			host.replaceChildren(h("p", { class: "field-hint", text: err.message }));
		}
	};
	load();
	return host;
}

async function conta() {
	markNav("conta");
	setupRavenas();
	showFlash();
	const account = await me();
	if (!account) return location.replace("/hub/entrar");

	const render = async () => {
		const fresh = await me();
		if (!fresh) return location.replace("/hub/entrar");
		Object.assign(account, fresh);
		paint();
	};

	const remove = async (platform) => {
		try {
			await call("POST", "/api/account/unlink", { platform });
			toast(`${PLATFORM[platform]} desvinculado.`, "ok");
			await render();
		} catch (err) {
			toast(err.message, "error");
		}
	};

	const passwordCard = () => {
		const current = passwordField("current", "Senha atual", "current-password");
		const next = passwordField("next", "Nova senha", "new-password", "Pelo menos 8 caracteres.");
		const form = authForm({
			submitLabel: "Trocar senha",
			fields: [current, next],
			onSubmit: async () => {
				await call("POST", "/api/account/password", {
					current: current.input.value,
					next: next.input.value
				});
				current.input.value = "";
				next.input.value = "";
				toast("Senha trocada.", "ok");
			}
		});
		return h(
			"details",
			{ class: "more" },
			h("summary", {}, "Trocar senha"),
			h("div", { class: "more-body" }, form)
		);
	};

	const logout = h(
		"button",
		{ type: "button", class: "btn btn-ghost btn-block", style: "margin-top:16px" },
		icon("logout"),
		"Sair da conta"
	);
	logout.addEventListener("click", () =>
		busy(logout, "Saindo…", async () => {
			await call("POST", "/api/account/logout", {});
			location.assign("/hub/entrar");
		})
	);

	const danger = dangerZone();

	function paint() {
		const linked = new Set(account.identities.map((i) => i.platform));
		const missing = Object.keys(PLATFORM).filter((p) => !linked.has(p));
		page(
			`@${account.username}`,
			`Conta criada em ${new Date(account.createdAt).toLocaleDateString("pt-BR")}.`,
			h(
				"section",
				{ class: "card", "aria-label": "Plataformas vinculadas" },
				h("div", { class: "card-head" }, h("h2", { text: "Plataformas" })),
				h(
					"div",
					{ class: "card-body" },
					account.identities.length
						? account.identities.map((i) =>
								identityRow(i, account.identities.length > 1 ? remove : null)
							)
						: h("p", { class: "field-hint", text: "Nenhuma plataforma vinculada ainda." }),
					h("p", {
						class: "field-hint",
						text: "Telegram e Discord da conta apontam para o seu WhatsApp, como no !vincular: jogos, moedas e inventário ficam juntos. A conta precisa de pelo menos um vínculo."
					}),
					missing.length
						? h(
								"div",
								{ style: "margin-top:12px" },
								h("p", {
									class: "field-hint",
									text: `Para vincular ${missing.map((p) => PLATFORM[p]).join(" ou ")}:`
								}),
								h(
									"ol",
									{ class: "steps" },
									h("li", {}, "Deixe esta página aberta neste navegador."),
									h(
										"li",
										{},
										"No privado da Ravena-AI nessa plataforma, mande ",
										h("code", { text: "!hub" }),
										"."
									),
									h("li", {}, "Abra o link aqui e toque em Vincular.")
								)
							)
						: null
				)
			),
			installCard(),
			passwordCard(),
			danger,
			logout
		);
	}

	paint();
}

const NUMBER = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const COMPACT = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
const fmt = (n) => NUMBER.format(Number(n) || 0);
const short = (n) => (Math.abs(Number(n) || 0) >= 1e6 ? COMPACT.format(Number(n)) : fmt(n));
const plural = (n, one, many) => `${fmt(n)} ${Number(n) === 1 ? one : many}`;

function duration(seconds) {
	const s = Math.max(0, Math.round(Number(seconds) || 0));
	if (s < 60) return `${s}s`;
	const m = Math.round(s / 60);
	if (m < 60) return `${m} ${m === 1 ? "minuto" : "minutos"}`;
	const hrs = Math.floor(m / 60);
	const rest = m % 60;
	return rest ? `${hrs}h${String(rest).padStart(2, "0")}` : `${hrs}h`;
}

const RARITY_NAMES = {
	COMMON: "Comum",
	UNCOMMON: "Incomum",
	RARE: "Raro",
	EPIC: "Épico",
	LEGENDARY: "Lendário"
};

function marryText(list) {
	if (!list?.length) return null;
	const ready = list.filter((r) => !r.exhausted && !r.readyInSeconds);
	const waiting = list.filter((r) => !r.exhausted && r.readyInSeconds);
	const spent = list.filter((r) => r.exhausted);
	const parts = [];
	if (ready.length)
		parts.push(`Casar agora: ${ready.map((r) => RARITY_NAMES[r.rarity] || r.rarity).join(", ")}`);
	if (waiting.length)
		parts.push(
			`Esperando: ${waiting.map((r) => `${RARITY_NAMES[r.rarity] || r.rarity} ${duration(r.readyInSeconds)}`).join(", ")}`
		);
	if (spent.length)
		parts.push(`Limite do dia: ${spent.map((r) => RARITY_NAMES[r.rarity] || r.rarity).join(", ")}`);
	return parts.join(" · ");
}

const SOURCE_NAMES = {
	banco: "RavenaBank",
	pesca: "Pesca",
	iscas: "Iscas",
	slots: "Slots",
	waifuletes: "Waifuletes",
	jardim: "Jardim das Sombras",
	fatos: "Fatos"
};

function gardenStatus(j) {
	if (j.ready > 0) return plural(j.ready, "pronta", "prontas");
	if (j.growing > 0) return plural(j.growing, "crescendo", "crescendo");
	if (j.withered > 0) return plural(j.withered, "morta", "mortas");
	return "Sem plantações";
}

const APPS = [
	{
		id: "grupos",
		name: "Meus grupos",
		img: "/os/img/icons/community.png",
		groups: true,
		hint: "Grupos que você administra"
	},
	{
		id: "banco",
		name: "RavenaBank",
		img: "/os/img/icons/ravenabank.svg",
		stat: (o) => (o.bank ? `${short(o.bank.runas)} runas` : null),
		hint: "Saldo, câmbio e extrato"
	},
	{
		id: "waifuletes",
		name: "Waifuletes",
		img: "/os/img/icons/waifuletes.svg",
		stat: (o) =>
			o.waifuletes?.rolls
				? `${fmt(o.waifuletes.rolls.available)}/${fmt(o.waifuletes.rolls.max)} rolls`
				: o.waifuletes
					? `${short(o.waifuletes.harem)} no harém`
					: null,
		hint: "Harém, wishlist e mercado"
	},
	{
		id: "jardim",
		name: "Jardim das Sombras",
		img: "/hub/img/jardim.svg",
		stat: (o) => (o.jardim ? gardenStatus(o.jardim) : null),
		hint: "Sua fazenda e decoração"
	},
	{
		id: "home",
		name: "Ravena-AI",
		img: "/os/img/icons/ravena.png",
		menu: [
			{ label: "App Principal", href: "/?hub=1" },
			{ label: "Status Ravenas", href: "/?app=status&hub=1" },
			{ label: "Comandos", href: "/cmd?hub=1" },
			{ label: "Comunidade", href: "/comunidade", external: true },
			{ label: "Quero Uma!", href: "/?app=invite&hub=1" }
		],
		stat: () => null,
		hint: "Site, comandos e comunidade"
	}
];

function appCard(app, overview) {
	const down = (overview.unavailable || []).includes(app.id);
	const value = app.stat?.(overview) ?? null;
	const noStat = app.menu || app.groups;
	const statText = value || (down ? "Fora do ar agora" : noStat ? null : "Ainda sem dados");
	const stat = statText
		? h("span", { class: `app-stat${value ? "" : " app-stat-empty"}`, text: statText })
		: null;
	const body = [
		h("img", { class: "app-icon", src: app.img, alt: "", width: 48, height: 48 }),
		h(
			"span",
			{ class: "app-text" },
			h("strong", { text: app.name }),
			stat,
			h("small", { text: app.hint })
		)
	];
	if (app.menu) return menuCard(app, body);
	if (app.groups) return groupsCard(app, body);
	const button = h("button", { type: "button", class: "app-card" }, ...body);
	let opening = false;
	const previousStat = stat?.textContent;
	// Voltar pelo navegador/celular restaura a página do cache já com "Abrindo…": desfaz isso.
	window.addEventListener("pageshow", () => {
		if (!opening) return;
		opening = false;
		button.removeAttribute("aria-busy");
		if (stat) stat.textContent = previousStat;
	});
	button.addEventListener("click", async () => {
		if (opening) return;
		opening = true;
		button.setAttribute("aria-busy", "true");
		if (stat) stat.textContent = "Abrindo…";
		try {
			const res = await call("POST", "/api/hub/open", { app: app.id });
			location.assign(res.url);
		} catch (err) {
			if (err.status === 401) return location.replace("/hub/entrar");
			toast(err.message, "error");
			if (stat) stat.textContent = previousStat;
			button.removeAttribute("aria-busy");
			opening = false;
			button.focus();
		}
	});
	return button;
}

function popupSlot(button, menu) {
	const slot = h("div", { class: "app-slot" }, button, menu);
	const set = (open) => {
		menu.hidden = !open;
		button.setAttribute("aria-expanded", String(open));
		return open;
	};
	document.addEventListener("click", (e) => {
		if (!slot.contains(e.target)) set(false);
	});
	slot.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			set(false);
			button.focus();
		}
	});
	window.addEventListener("pageshow", () => set(false));
	return { slot, set };
}

function groupsCard(app, body) {
	const button = h(
		"button",
		{ type: "button", class: "app-card", "aria-expanded": "false", "aria-haspopup": "true" },
		...body
	);
	const menu = h("div", { class: "submenu", hidden: true });
	const { slot, set } = popupSlot(button, menu);
	let loaded = false;
	let opening = false;

	const open = async (group, row) => {
		if (opening) return;
		opening = true;
		row.setAttribute("aria-busy", "true");
		try {
			const res = await call("POST", "/api/hub/groups/open", { groupId: group.id });
			location.assign(res.url);
		} catch (err) {
			if (err.status === 401) return location.replace("/hub/entrar");
			toast(err.message, "error");
			if (err.status === 403) load(true);
			row.removeAttribute("aria-busy");
			opening = false;
		}
	};
	window.addEventListener("pageshow", () => {
		opening = false;
		for (const r of menu.querySelectorAll("[aria-busy]")) r.removeAttribute("aria-busy");
	});

	const paint = (groups) => {
		if (!groups.length) {
			menu.replaceChildren(
				h("p", {
					class: "submenu-note",
					text: "Todos os grupos que você usar !g-painel irão aparecer aqui!"
				})
			);
			return;
		}
		const rows = groups.map((g) => {
			const row = h("button", { type: "button", role: "menuitem", class: "submenu-item" }, g.name);
			row.dataset.name = g.name.toLowerCase();
			row.addEventListener("click", () => open(g, row));
			return row;
		});
		const list = h("div", { class: "submenu-list" }, rows);
		const parts = [];
		if (groups.length > 6) {
			const search = h("input", {
				type: "search",
				class: "input submenu-search",
				placeholder: "Buscar grupo…",
				"aria-label": "Buscar grupo"
			});
			search.addEventListener("input", () => {
				const q = search.value.trim().toLowerCase();
				for (const r of rows) r.hidden = Boolean(q) && !r.dataset.name.includes(q);
			});
			parts.push(search);
		}
		parts.push(list);
		menu.replaceChildren(...parts);
	};

	const load = async (force = false) => {
		if (loaded && !force) return;
		menu.replaceChildren(h("p", { class: "submenu-note", text: "Buscando seus grupos…" }));
		try {
			const res = await call("GET", "/api/hub/groups");
			loaded = true;
			paint(res.groups || []);
		} catch (err) {
			if (err.status === 401) return location.replace("/hub/entrar");
			loaded = false;
			menu.replaceChildren(
				h("p", { class: "submenu-note", text: "Não consegui buscar agora. Tente de novo." })
			);
		}
	};

	button.addEventListener("click", () => {
		if (set(menu.hidden)) load();
	});
	return slot;
}

function menuCard(app, body) {
	const button = h(
		"button",
		{ type: "button", class: "app-card", "aria-expanded": "false", "aria-haspopup": "true" },
		...body
	);
	const menu = h(
		"div",
		{ class: "submenu", role: "menu", hidden: true },
		app.menu.map((item) =>
			h(
				"a",
				{
					role: "menuitem",
					href: item.href,
					...(item.external ? { target: "_blank", rel: "noopener noreferrer" } : {})
				},
				item.label
			)
		)
	);
	const { slot, set } = popupSlot(button, menu);
	button.addEventListener("click", () => set(menu.hidden));
	return slot;
}

const standalone = () =>
	window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
const isIos = () =>
	/iphone|ipad|ipod/i.test(navigator.userAgent) ||
	(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isMobile = () => isIos() || /android|mobile/i.test(navigator.userAgent);
const INSTALL_DISMISSED_KEY = "hub-install-dismissed";
let installEvent = null;
const installListeners = new Set();

window.addEventListener("beforeinstallprompt", (e) => {
	e.preventDefault();
	installEvent = e;
	for (const fn of installListeners) fn();
});
window.addEventListener("appinstalled", () => {
	installEvent = null;
	document.getElementById("install-banner")?.remove();
	for (const fn of installListeners) fn();
});

if ("serviceWorker" in navigator)
	navigator.serviceWorker.register("/hub-sw.js", { scope: "/" }).catch(() => {});

async function installApp() {
	if (installEvent) {
		const ev = installEvent;
		installEvent = null;
		ev.prompt();
		await ev.userChoice.catch(() => {});
		for (const fn of installListeners) fn();
		return true;
	}
	return false;
}

const IOS_HELP = "Toque em Compartilhar e depois em “Adicionar à Tela de Início”.";
const OTHER_HELP = "No menu do navegador, procure “Instalar app” ou “Adicionar à tela inicial”.";

function installBanner() {
	if (standalone() || !isMobile()) return;
	try {
		if (localStorage.getItem(INSTALL_DISMISSED_KEY)) return;
	} catch (e) {
		/* sem storage */
	}
	if (document.getElementById("install-banner")) return;
	const dismiss = h("button", { type: "button", class: "dismiss", "aria-label": "Agora não" }, "×");
	const action = h("button", { type: "button", class: "btn btn-primary" }, "Instalar");
	const hint = h("small", { text: "Abre em tela cheia, como um app." });
	const banner = h(
		"div",
		{ class: "install-banner", id: "install-banner", role: "region", "aria-label": "Instalar app" },
		h("img", { src: "/android-chrome-192x192.png", alt: "", width: 40, height: 40 }),
		h("div", { class: "grow" }, h("strong", { text: "Instalar a Ravena-AI" }), hint),
		action,
		dismiss
	);
	const close = () => {
		try {
			localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
		} catch (e) {
			/* sem storage */
		}
		banner.remove();
	};
	dismiss.addEventListener("click", close);
	action.addEventListener("click", async () => {
		if (await installApp()) return close();
		hint.textContent = isIos() ? IOS_HELP : OTHER_HELP;
		action.remove();
	});
	document.body.append(banner);
}

function installCard() {
	if (standalone() || !isMobile()) return null;
	const hint = h("p", { class: "field-hint", text: "Abre em tela cheia, como um app." });
	const button = h("button", { type: "button", class: "btn btn-block" }, "Instalar como App");
	button.addEventListener("click", async () => {
		if (await installApp()) return;
		hint.textContent = isIos() ? IOS_HELP : OTHER_HELP;
	});
	return h(
		"section",
		{ class: "card", "aria-label": "Instalar como app" },
		h("div", { class: "card-head" }, h("h2", { text: "App" })),
		h("div", { class: "card-body" }, button, hint)
	);
}

function statTile(label, value, sub) {
	return h(
		"div",
		{ class: "stat" },
		h("dt", { class: "stat-label", text: label }),
		h("dd", {
			class: "stat-value",
			text: short(value),
			title: fmt(value),
			"aria-label": fmt(value)
		}),
		sub ? h("dd", { class: "stat-sub", text: sub }) : null
	);
}

function section(id, title, ...content) {
	return h(
		"section",
		{ class: "card", "aria-labelledby": id },
		h("div", { class: "card-head" }, h("h2", { id, text: title })),
		h("div", { class: "card-body" }, ...content)
	);
}

function summaryCard(o) {
	const tiles = [];
	if (o.bank) tiles.push(statTile("Runas", o.bank.runas, "RavenaBank"));
	if (o.waifuletes) tiles.push(statTile("Zinthos", o.waifuletes.zinthos, "Waifuletes"));
	if (o.jardim) tiles.push(statTile("Petalitas", o.jardim.coins, "Jardim"));
	if (o.slots) tiles.push(statTile("Fichas", o.slots.coins, "Slots"));
	if (o.pesca)
		tiles.push(
			statTile(
				"Peixes",
				o.pesca.count,
				`${fmt(o.pesca.weight)} kg${o.pesca.maxBaits ? ` · ${o.pesca.baits}/${o.pesca.maxBaits} iscas` : ""}`
			)
		);
	const card = section(
		"hub-saldo",
		"Seu saldo",
		tiles.length
			? h("dl", { class: "stat-grid" }, tiles)
			: h("p", { class: "field-hint", text: "Ainda não achei nada seu nos jogos." })
	);
	card.classList.add("span-all");
	return card;
}

function gamesContent(o) {
	const rows = [];
	if (o.waifuletes) {
		const w = o.waifuletes;
		const lines = [
			`${plural(w.harem, "personagem", "personagens")} no harém · ${plural(w.soulmates, "alma gêmea", "almas gêmeas")} · ${fmt(w.wishlist)} na wishlist`
		];
		if (w.rolls) {
			lines.push(
				`${fmt(w.rolls.available)}/${fmt(w.rolls.max)} rolls${w.rolls.fullInSeconds ? ` · cheio em ${duration(w.rolls.fullInSeconds)}` : ""}`
			);
		}
		const marry = marryText(w.marry);
		if (marry) lines.push(marry);
		rows.push(
			h(
				"div",
				{ class: "game-row" },
				h("strong", { text: "Waifuletes" }),
				lines.map((text) => h("p", { text }))
			)
		);
	}
	if (o.jardim) {
		const j = o.jardim;
		const lines = [
			`${plural(j.planted, "planta", "plantas")} no chão · ${plural(j.ready, "pronta", "prontas")} para colher · ${plural(j.harvested, "colheita", "colheitas")} no total`
		];
		if (j.nextPlantSeconds) lines.push(`${duration(j.nextPlantSeconds)} até nascer alguma planta`);
		rows.push(
			h(
				"div",
				{ class: "game-row" },
				h("strong", { text: `JDS - ${j.name || "sua fazenda"}` }),
				lines.map((text) => h("p", { text }))
			)
		);
	}
	return rows.length
		? rows
		: [
				h("p", {
					class: "field-hint",
					text: "Ainda nada nos jogos. Toque num app acima para começar a jogar."
				})
			];
}

function factsContent(o) {
	if (!o.fatos)
		return [
			h("p", {
				class: "field-hint",
				text: "Não consegui ler o que a Ravena-AI lembra de você agora. Tente de novo em instantes."
			})
		];
	return [
		o.fatos?.length
			? h(
					"ul",
					{ class: "facts" },
					o.fatos.map((f) => h("li", { text: f.text }))
				)
			: h("p", {
					class: "field-hint",
					text: "Ainda nada. A Ravena-AI aprende conforme você conversa nos grupos."
				}),
		h("p", { class: "field-hint", text: "No privado, !fatos mostra a lista com um resumo." })
	];
}

function apelidoContent() {
	const input = h("input", {
		class: "input",
		type: "text",
		maxLength: 20,
		placeholder: "Seu apelido global",
		"aria-label": "Apelido global",
		autocomplete: "off"
	});
	const button = h("button", { type: "submit", class: "btn btn-primary", text: "Salvar apelido" });
	const submitApelido = (e) => {
		e.preventDefault();
		busy(button, "Salvando…", async () => {
			try {
				const res = await call("POST", "/api/hub/apelido", { apelido: input.value.trim() });
				input.value = res.apelido;
				toast("Apelido global salvo!", "ok");
			} catch (err) {
				toast(err.message, "error");
			}
		});
	};
	// A aba renderiza sincronamente; o valor atual entra quando a resposta volta.
	call("GET", "/api/hub/apelido")
		.then(({ apelido }) => {
			if (apelido && !input.value) input.value = apelido;
		})
		.catch((err) => {
			if (err.status === 401) location.replace("/hub/entrar");
		});
	return [
		h("p", {
			class: "field-hint",
			text: "Apelido global: usado em todos os jogos e nos grupos onde você não definiu um apelido específico (2 a 20 caracteres)."
		}),
		h("form", { class: "apelido-form", onSubmit: submitApelido }, input, button)
	];
}

const ravenaLabel = (n) => (n === null ? "Ravenas" : `Ravenas (${n})`);

const ravenaPhone = (b) => String(b.phoneNumber || "").replace(/\D/g, "");
const INVITE_TEXT = "[link do seu grupo]";

/**
 * Ravenas online (sem as banidas, privadas e VIPs), separadas em:
 * - invite: aceitam convite para grupos (link do WhatsApp com texto pré-preenchido);
 * - pv: aceitam mensagem no privado (precisam de número para o link do WhatsApp).
 * Uma mesma Ravena pode estar nas duas listas.
 */
async function loadOnlineRavenas() {
	const res = await fetch("/health", {
		credentials: "same-origin",
		headers: { Accept: "application/json" }
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const data = await res.json();
	if (!Array.isArray(data?.bots)) throw new Error("resposta inválida");
	const online = data.bots.filter((b) => b.connected && !b.banido && !b.privado && !b.vip);
	return {
		invite: online.filter((b) => !(b.semConvites || b.ignoreInvites) && ravenaPhone(b)),
		pv: online.filter((b) => !(b.semPV || b.ignorePV) && ravenaPhone(b))
	};
}

const ravenaTotal = (list) => new Set([...list.invite, ...list.pv].map((b) => b.id)).size;

/** Ícone que diferencia a Ravena comunitária (👥) da comum (🤖), com texto para leitor de tela. */
function ravenaKind(b) {
	const community = Boolean(b.comunitario);
	return h("span", {
		class: "ravena-kind",
		role: "img",
		"aria-label": community ? "comunitária" : "comum",
		title: community ? "Ravena comunitária" : "Ravena comum",
		text: community ? "👥" : "🤖"
	});
}

function setupRavenas() {
	const button = document.getElementById("ravenas-btn");
	if (!button) return;
	const pop = h("div", { class: "ravenas-pop", role: "menu", hidden: true });
	document.body.append(pop);
	let list = null;

	const section = (title, bots, entry) => [
		h("p", { class: "pop-title", text: `${title} (${bots.length})` }),
		...(bots.length
			? bots.map(entry)
			: [h("p", { class: "submenu-note", text: "Nenhuma Ravena agora." })])
	];
	const entryLink = (b, href, action, external = false) =>
		h(
			"a",
			{
				role: "menuitem",
				href,
				...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})
			},
			ravenaKind(b),
			h("span", { class: "ravena-name", text: b.nomeExibir || b.id }),
			h("small", { text: action })
		);

	const paint = () => {
		button.textContent = ravenaLabel(list ? ravenaTotal(list) : null);
		button.hidden = false;
		if (!list) {
			pop.replaceChildren(h("p", { class: "submenu-note", text: "Não consegui buscar agora." }));
			return;
		}
		pop.replaceChildren(
			...section("Aceitam convite", list.invite, (b) =>
				entryLink(
					b,
					`https://wa.me/${ravenaPhone(b)}?text=${encodeURIComponent(INVITE_TEXT)}`,
					"Convidar",
					true
				)
			),
			...section("Aceitam msg no pv", list.pv, (b) =>
				entryLink(b, `https://wa.me/${ravenaPhone(b)}`, "Chamar", true)
			),
			h("p", { class: "submenu-note", text: "🤖 comum · 👥 comunitária" })
		);
	};
	const refresh = async () => {
		try {
			list = await loadOnlineRavenas();
		} catch {
			if (!list) button.hidden = true;
			return;
		}
		paint();
	};
	const set = (open) => {
		pop.hidden = !open;
		button.setAttribute("aria-expanded", String(open));
	};
	button.addEventListener("click", () => {
		const open = pop.hidden;
		set(open);
		if (open) refresh();
	});
	document.addEventListener("click", (e) => {
		if (!pop.contains(e.target) && !button.contains(e.target)) set(false);
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && !pop.hidden) {
			set(false);
			button.focus();
		}
	});
	window.addEventListener("pageshow", () => set(false));
	refresh();
}

const FEEDBACK_STATUS = {
	aberta: { label: "Aguardando", icon: "🕐" },
	em_analise: { label: "Em análise", icon: "⏳" },
	atendida: { label: "Atendida", icon: "✅" },
	recusada: { label: "Recusada", icon: "❌" },
	cancelada: { label: "Cancelada", icon: "🚫" }
};

function feedbackContent(data) {
	const items = Array.isArray(data?.feedback) ? data.feedback : [];
	const rows = items.map((f) => {
		const st = FEEDBACK_STATUS[f.status] || FEEDBACK_STATUS.aberta;
		const icone = f.tipo === "bug" ? "🐞" : f.tipo === "duvida" ? "❓" : "💡";
		const tipoLabel = f.tipo === "bug" ? "Bug" : f.tipo === "duvida" ? "Dúvida" : "Sugestão";
		const resumo = f.texto.length > 140 ? `${f.texto.slice(0, 140).trim()}…` : f.texto;
		const linhas = [
			h("p", { text: resumo }),
			f.hasMedia
				? h("small", {
						class: "field-hint",
						text: f.mediaKind === "video" ? "🎬 Com vídeo anexo" : "🖼️ Com imagem anexa"
					})
				: null,
			h("small", { text: new Date(f.criadoEm).toLocaleDateString("pt-BR") })
		].filter(Boolean);
		if (f.comentario) {
			linhas.push(h("p", { class: "field-hint", text: `💬 ${f.comentario}` }));
		}
		if (f.prUrl) {
			linhas.push(
				h("a", {
					href: f.prUrl,
					target: "_blank",
					rel: "noopener noreferrer",
					text: f.prTitulo || "Ver PR no GitHub"
				})
			);
		}
		// Cancelamento pelo dono: só enquanto o feedback estiver "aberta".
		// Marca como "cancelada" no feedback.db (cancelamento suave, não apaga).
		const acoes = h("div", { class: "fb-acoes" });
		if (f.status === "aberta") {
			acoes.append(
				h("button", {
					type: "button",
					class: "btn btn-ghost btn-sm",
					text: "🚫 Cancelar",
					onClick: () =>
						confirmInline(acoes, {
							message: `Cancelar ${tipoLabel.toLowerCase()} #${f.id}? O status vira "Cancelada" na base.`,
							confirmLabel: "Sim, cancelar",
							onConfirm: () => {
								const fn = async () => {
									try {
										await call("POST", `/api/hub/feedback/${f.id}/cancel`, {});
										f.status = "cancelada";
										toast(`Feedback #${f.id} cancelado.`, "ok");
										const panel = document.getElementById("hub-tabpanel");
										if (panel) panel.replaceChildren(...feedbackContent(data));
									} catch (err) {
										toast(err.message || "Não deu para cancelar.", "error");
									}
								};
								const yes = acoes.querySelector(".confirm-row .btn-danger");
								return yes ? busy(yes, "Cancelando…", fn) : fn();
							}
						})
				})
			);
		}
		return h(
			"div",
			{ class: "game-row" },
			h("strong", {
				text: `#${f.id} ${icone} ${tipoLabel} · ${st.icon} ${st.label}`
			}),
			linhas,
			acoes
		);
	});
	// Criação pelo Hub (feedback #89): botões abrem o formulário inline;
	// envio via POST /api/hub/feedback e recarrega a lista.
	const TIPOS = [
		{ tipo: "sugestao", label: "💡 Nova sugestão", min: 15, placeholder: "Sua sugestão…" },
		{
			tipo: "bug",
			label: "🐞 Reportar bug",
			min: 30,
			placeholder: "O que aconteceu, onde e como reproduzir…"
		},
		{
			tipo: "duvida",
			label: "❓ Dúvida",
			min: 15,
			placeholder: "Sua dúvida sobre o grupo ou o bot…"
		}
	];
	let tipoSelecionado = null;
	const ta = h("textarea", {
		rows: 4,
		class: "input",
		placeholder: TIPOS[0].placeholder,
		style: "width: 100%; box-sizing: border-box;"
	});
	const hint = h("small", { class: "field-hint", text: "" });
	const sendBtn = h("button", {
		type: "button",
		class: "btn btn-primary btn-sm",
		text: "Enviar",
		onClick: async () => {
			if (!tipoSelecionado) return;
			try {
				await busy(sendBtn, "Enviando…", async () => {
					await call("POST", "/api/hub/feedback", {
						tipo: tipoSelecionado.tipo,
						texto: ta.value.trim()
					});
					toast("Enviado! Você vê o status aqui na aba.", "ok");
					const fresh = await loadFeedback();
					const panel = document.getElementById("hub-tabpanel");
					if (panel && fresh) panel.replaceChildren(...feedbackContent(fresh));
				});
			} catch (err) {
				toast(err.message || "Não deu para enviar.", "error");
			}
		}
	});
	const formBox = h(
		"div",
		{ class: "fb-form", hidden: true, style: "display: none; gap: 8px; margin-bottom: 10px;" },
		ta,
		hint,
		h(
			"div",
			{ style: "display: flex; gap: 6px;" },
			sendBtn,
			h("button", {
				type: "button",
				class: "btn btn-ghost btn-sm",
				text: "Cancelar",
				onClick: () => {
					tipoSelecionado = null;
					formBox.hidden = true;
					formBox.style.display = "none";
					syncTriggerButtons();
				}
			})
		)
	);
	const triggerButtons = TIPOS.map((meta) => {
		const btn = h("button", {
			type: "button",
			class: "btn btn-quiet btn-sm",
			"aria-pressed": "false",
			text: meta.label,
			onClick: () => {
				tipoSelecionado = meta;
				formBox.hidden = false;
				formBox.style.display = "grid";
				ta.placeholder = meta.placeholder;
				hint.textContent = `Mínimo de ${meta.min} caracteres. Sem anexo por aqui — se for preciso imagem/vídeo, mande no WhatsApp com !bug ou !sugestao.`;
				syncTriggerButtons();
				ta.focus();
			}
		});
		return { meta, btn };
	});
	function syncTriggerButtons() {
		for (const { meta, btn } of triggerButtons) {
			const active = tipoSelecionado && tipoSelecionado.tipo === meta.tipo;
			btn.className = active ? "btn btn-primary btn-sm" : "btn btn-quiet btn-sm";
			btn.setAttribute("aria-pressed", active ? "true" : "false");
		}
	}
	const triggerRow = h(
		"div",
		{ style: "display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px;" },
		triggerButtons.map((t) => t.btn)
	);
	return [
		triggerRow,
		formBox,
		...(rows.length
			? rows
			: [
					h("p", {
						class: "field-hint",
						text: "Ainda nada. Use os botões acima para enviar uma sugestão, um bug ou uma dúvida — eles aparecem aqui, com o status de cada um."
					})
				]),
		h("p", { class: "field-hint", text: "No WhatsApp, !sugestoes mostra a mesma lista." })
	];
}

async function loadFeedback() {
	try {
		return await call("GET", "/api/hub/feedback");
	} catch {
		return null;
	}
}

/**
 * Centraliza a aba ativa dentro da barra com rolagem horizontal (mobile).
 * Não faz nada quando a barra cabe inteira na tela (desktop) ou está oculta.
 * Mesmo comportamento do waifuletes (Api.centerActiveTab).
 */
function centerActiveTab(strip, button) {
	if (!strip || !button || strip.scrollWidth <= strip.clientWidth + 1) return;
	const sRect = strip.getBoundingClientRect();
	const bRect = button.getBoundingClientRect();
	const target = strip.scrollLeft + (bRect.left - sRect.left) - (sRect.width - bRect.width) / 2;
	const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	strip.scrollTo({ left: Math.max(0, target), behavior: reduce ? "auto" : "smooth" });
}

/**
 * Card de abas do hub (Seus Jogos · Memória · Feedbacks), abaixo do saldo e
 * com a mesma largura dele. Padrão waifuletes: os botões ficam numa linha
 * única com rolagem horizontal no mobile, e a barra gruda abaixo da topbar
 * ao rolar (sticky no desktop e no mobile).
 */
function hubTabsCard(tabs, initial = 0) {
	const body = h("div", { class: "hub-tab-body", id: "hub-tabpanel", role: "tabpanel" });
	const buttons = tabs.map(([label], i) =>
		h("button", {
			type: "button",
			role: "tab",
			id: `hub-tab-${i}`,
			text: label,
			"aria-selected": i === initial ? "true" : "false",
			"aria-controls": "hub-tabpanel",
			tabindex: i === initial ? 0 : -1,
			onClick: () => select(i)
		})
	);
	const strip = h(
		"div",
		{ class: "hub-tabs", role: "tablist", "aria-label": "Seções do hub" },
		buttons
	);
	const select = (index) => {
		buttons.forEach((b, i) => {
			b.setAttribute("aria-selected", i === index ? "true" : "false");
			b.tabIndex = i === index ? 0 : -1;
		});
		body.setAttribute("aria-labelledby", `hub-tab-${index}`);
		body.replaceChildren(...tabs[index][1]());
		centerActiveTab(strip, buttons[index]);
	};
	strip.addEventListener("keydown", (e) => {
		const current = buttons.findIndex((b) => b.getAttribute("aria-selected") === "true");
		let next = null;
		if (e.key === "ArrowRight") next = (current + 1) % buttons.length;
		else if (e.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
		else if (e.key === "Home") next = 0;
		else if (e.key === "End") next = buttons.length - 1;
		if (next === null) return;
		e.preventDefault();
		select(next);
		buttons[next].focus();
	});
	select(initial);
	// A centralização inicial só funciona com o card já no DOM.
	requestAnimationFrame(() => {
		const active = buttons.find((b) => b.getAttribute("aria-selected") === "true");
		centerActiveTab(strip, active);
	});
	let resizeTimer = null;
	window.addEventListener("resize", () => {
		clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			const active = buttons.find((b) => b.getAttribute("aria-selected") === "true");
			centerActiveTab(strip, active);
		}, 150);
	});
	return h("section", { class: "hub-tabs-card span-all", "aria-label": "Seus dados" }, strip, body);
}

function markNav(current) {
	for (const a of document.querySelectorAll(".topnav a"))
		if (a.dataset.nav === current) a.setAttribute("aria-current", "page");
}

function loadFailed() {
	page(
		"Não deu para carregar",
		"Não consegui ler seus dados agora. Tente de novo em instantes.",
		h(
			"button",
			{ type: "button", class: "btn btn-primary", onClick: () => location.reload() },
			"Tentar de novo"
		)
	);
}

async function hub() {
	markNav("hub");
	setupRavenas();
	showFlash();
	const feedbackPromise = loadFeedback();
	let o;
	try {
		o = await call("GET", "/api/hub/overview");
	} catch (err) {
		if (err.status === 401) return location.replace("/hub/entrar");
		return loadFailed();
	}
	const feedbackData = await feedbackPromise;
	page(
		`Olá, @${o.username}`,
		"Tudo seu na Ravena-AI num lugar só. Toque num jogo para entrar já logado.",
		h(
			"nav",
			{ class: "app-grid", "aria-label": "Jogos e páginas" },
			APPS.map((app) => appCard(app, o))
		),
		o.unavailable?.length
			? h(
					"p",
					{ class: "notice", role: "status" },
					icon("alert"),
					`Não consegui ler agora: ${o.unavailable.map((k) => SOURCE_NAMES[k] || k).join(", ")}. O resto está atualizado.`
				)
			: null,
		summaryCard(o),
		hubTabsCard([
			["Seus Jogos", () => gamesContent(o)],
			["Apelido", () => apelidoContent()],
			["Memória", () => factsContent(o)],
			[
				"Feedbacks",
				() =>
					feedbackData
						? feedbackContent(feedbackData)
						: [
								h("p", {
									class: "field-hint",
									text: "Não consegui buscar seus feedbacks agora. Tente de novo em instantes."
								})
							]
			]
		])
	);
	document.title = "Hub · Ravena-AI";
	installBanner();
}

window.addEventListener("hashchange", () => {
	if (new URLSearchParams(location.hash.slice(1)).get("c")) location.reload();
});

const pages = { entrar, conta, hub };
(pages[document.body.dataset.page] || entrar)().catch((err) => {
	main.replaceChildren(
		h(
			"div",
			{ class: "state" },
			icon("alert"),
			h("h2", { text: "Não deu para abrir" }),
			h("p", { text: err.message })
		)
	);
});
