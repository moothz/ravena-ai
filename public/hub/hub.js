import { h, icon, toast, busy, confirmInline } from "/manage/kit.js";

const main = document.getElementById("main");
const PLATFORM = { whatsapp: "WhatsApp", telegram: "Telegram", discord: "Discord" };
const DONE_URL = "/hub/conta";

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
		h("h1", { text: title }),
		lead ? h("p", { class: "lead", text: lead }) : null,
		...content
	);
	document.title = `${title} · Ravena`;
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
		if (claim.username === session.username) return finish(`${where} já está na sua conta.`);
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
			"Sua conta na Ravena",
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
			? "Este link expirou ou já foi usado. Entre com usuário e senha, ou mande !hub no privado da Ravena para receber outro."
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
					h("li", {}, "Abra o privado da Ravena no WhatsApp, Telegram ou Discord."),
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

async function conta() {
	const flash = sessionStorage.getItem("hub-flash");
	if (flash) {
		sessionStorage.removeItem("hub-flash");
		toast(flash, "ok");
	}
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
										"No privado da Ravena nessa plataforma, mande ",
										h("code", { text: "!hub" }),
										"."
									),
									h("li", {}, "Abra o link aqui e toque em Vincular.")
								)
							)
						: null
				)
			),
			passwordCard(),
			logout
		);
	}

	paint();
}

window.addEventListener("hashchange", () => {
	if (new URLSearchParams(location.hash.slice(1)).get("c")) location.reload();
});

const pages = { entrar, conta };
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
