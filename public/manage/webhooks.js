import { h, icon, toast, sheet, confirmInline, clone } from "./kit.js";
import { read, write, store } from "./store.js";

export const WEBHOOKS = {
	maxWebhooks: 10,
	maxNameLength: 50,
	maxHeaderNameLength: 100,
	maxHeaderValueLength: 500,
	maxTemplateLength: 4000
};

const PATH = "webhooks";
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const MODES = { match: "Igual ao valor", include: "Contém o valor" };

const hooks = () => (Array.isArray(read(PATH)) ? read(PATH) : []);

function checkWebhook(hook, list, index) {
	if (!hook.name || hook.name.length > WEBHOOKS.maxNameLength)
		return `Dê um nome de até ${WEBHOOKS.maxNameLength} letras.`;
	if (list.some((w, i) => i !== index && w.name === hook.name))
		return `Já existe um webhook chamado ${hook.name}.`;
	if (!HEADER_NAME.test(hook.header.name) || hook.header.name.length > WEBHOOKS.maxHeaderNameLength)
		return "O nome do cabeçalho não pode ter espaço nem acento.";
	if (!hook.header.value || hook.header.value.length > WEBHOOKS.maxHeaderValueLength)
		return `O valor secreto vai de 1 a ${WEBHOOKS.maxHeaderValueLength} letras.`;
	if (!hook.template || hook.template.length > WEBHOOKS.maxTemplateLength)
		return `A mensagem vai de 1 a ${WEBHOOKS.maxTemplateLength} letras.`;
	if (index === null && list.length >= WEBHOOKS.maxWebhooks)
		return `O grupo já tem ${WEBHOOKS.maxWebhooks} webhooks, o máximo.`;
	return null;
}

function secret() {
	const bytes = crypto.getRandomValues(new Uint8Array(18));
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_");
}

async function copy(text, input) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		input.select();
		document.execCommand("copy");
	}
	toast("Copiado.", "ok");
}

function field(id, label, control, hint) {
	return h(
		"div",
		{ class: "field" },
		h("label", { for: id, text: label }),
		control,
		hint ? h("p", { class: "field-hint", text: hint }) : null
	);
}

function openEditor(index, onDone) {
	const existing = index === null ? null : hooks()[index];
	const input = (id, value, extra = {}) =>
		h("input", {
			id,
			class: "input",
			value,
			autocapitalize: "off",
			autocomplete: "off",
			spellcheck: "false",
			...extra
		});
	const name = input("wh-name", existing?.name || "", {
		placeholder: "vendas",
		maxLength: WEBHOOKS.maxNameLength,
		autofocus: true
	});
	const headerName = input("wh-header", existing?.header?.name || "x-token", {
		maxLength: WEBHOOKS.maxHeaderNameLength
	});
	const headerValue = input("wh-secret", existing?.header?.value || "", {
		maxLength: WEBHOOKS.maxHeaderValueLength
	});
	const mode = h(
		"select",
		{ id: "wh-mode", class: "select" },
		Object.entries(MODES).map(([value, text]) =>
			h("option", { value, text, selected: (existing?.headerValue || "match") === value })
		)
	);
	const template = h("textarea", {
		id: "wh-template",
		class: "textarea",
		rows: 3,
		maxLength: WEBHOOKS.maxTemplateLength,
		value: existing?.template || "",
		placeholder: "Venda nova de {{cliente.nome}}: R$ {{valor}}"
	});
	const error = h("p", { class: "setting-error", role: "alert" });
	const apply = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("check"),
		existing ? "Aplicar" : "Adicionar"
	);
	const removeHost = h("div", {});
	if (existing) {
		removeHost.append(
			h(
				"button",
				{
					type: "button",
					class: "btn btn-danger",
					onClick: () =>
						confirmInline(removeHost, {
							message: `Apagar o webhook ${existing.name}?`,
							confirmLabel: "Apagar",
							onConfirm: async () => {
								const next = clone(hooks());
								next.splice(index, 1);
								write(PATH, next);
								ui.close("removed");
								onDone();
							}
						})
				},
				icon("trash"),
				h("span", { class: "sr-only", text: "Apagar webhook" })
			)
		);
	}

	const ui = sheet({
		title: existing ? `Webhook ${existing.name}` : "Novo webhook",
		compact: true,
		body: h(
			"div",
			{},
			field("wh-name", "Nome", name, "Só para você reconhecer. Não aparece no grupo."),
			h(
				"div",
				{ class: "two" },
				field("wh-header", "Cabeçalho secreto", headerName),
				field("wh-mode", "Aceitar quando", mode)
			),
			field(
				"wh-secret",
				"Valor secreto",
				h(
					"div",
					{ class: "input-row" },
					headerValue,
					h(
						"button",
						{
							type: "button",
							class: "btn",
							onClick: () => {
								headerValue.value = secret();
								error.textContent = "";
							}
						},
						"Gerar"
					)
				),
				"O outro sistema manda este valor no cabeçalho. Sem ele, a Ravena ignora o aviso."
			),
			field(
				"wh-template",
				"Mensagem no grupo",
				template,
				"Use {{campo}} para pôr um dado do aviso, como {{cliente.nome}}."
			),
			error
		),
		foot: [removeHost, apply]
	});

	ui.body.addEventListener("input", () => (error.textContent = ""));
	ui.body.addEventListener("change", () => (error.textContent = ""));
	apply.addEventListener("click", () => {
		const hook = {
			...(existing || {}),
			name: name.value.trim(),
			header: { name: headerName.value.trim(), value: headerValue.value.trim() },
			headerValue: mode.value,
			template: template.value.trim()
		};
		if (!existing) hook.createdAt = Date.now();
		const list = hooks();
		const problem = checkWebhook(hook, list, index);
		if (problem) {
			error.textContent = problem;
			return;
		}
		const next = clone(list);
		if (index === null) next.push(hook);
		else next[index] = hook;
		write(PATH, next);
		ui.close("applied");
		onDone();
	});
}

function address() {
	const url = store.session?.webhookUrl;
	if (!url)
		return h(
			"div",
			{ class: "banner" },
			icon("info"),
			h(
				"span",
				{},
				"Os webhooks estão desligados nesta Ravena. Dá para deixar tudo pronto, mas os avisos só chegam quando o moothz ligar."
			)
		);
	const box = h("input", {
		id: "wh-url",
		class: "input mono",
		readOnly: true,
		value: url
	});
	return field(
		"wh-url",
		"Endereço para o outro sistema",
		h(
			"div",
			{ class: "input-row" },
			box,
			h(
				"button",
				{ type: "button", class: "btn", onClick: () => copy(url, box) },
				icon("copy"),
				"Copiar"
			)
		),
		"Mande um POST com JSON para este endereço, com o cabeçalho secreto."
	);
}

export function webhooksWidget() {
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });
	const add = h(
		"button",
		{ type: "button", class: "btn btn-primary", onClick: () => openEditor(null, paint) },
		icon("plus"),
		"Novo webhook"
	);

	function paint() {
		const all = hooks();
		count.textContent = `${all.length}`;
		add.disabled = all.length >= WEBHOOKS.maxWebhooks;
		list.replaceChildren(
			...(all.length
				? all.map((hook, i) =>
						h(
							"button",
							{ type: "button", class: "cmd-item", onClick: () => openEditor(i, paint) },
							h("span", { class: "cmd-trigger", text: hook.name }),
							h(
								"span",
								{ class: "cmd-meta" },
								h("span", { class: "badge", text: hook.header?.name || "" })
							),
							h("span", { class: "cmd-preview", text: hook.template || "" })
						)
					)
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: "Nenhum webhook" }),
							"Outro sistema, como uma loja ou o GitHub, pode mandar avisos para o grupo."
						)
					])
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Webhooks" },
		h("div", { class: "card-head" }, h("h2", { text: "Webhooks" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Avisos de outros sistemas viram mensagem no grupo, no máximo uma a cada 2 minutos. O que chegar no meio vai junto. Salve na barra de baixo."
			}),
			address(),
			h("div", { class: "toolbar" }, add),
			list
		)
	);
}
