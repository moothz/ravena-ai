import {
	h,
	icon,
	sheet,
	toast,
	busy,
	confirmInline,
	getJson,
	sendJson,
	token,
	clone,
	mediaUrl
} from "./kit.js";
import { store } from "./store.js";
import { parseResponse, joinResponse, chat, renderText, lookup } from "./preview.js";
import { pickVariable, pickEmoji, pickMedia, insertAtCursor, rememberCursor } from "./pickers.js";
import { askAi } from "./ai.js";
import { pickMember, memberId, memberNumber, nickForId } from "./members.js";
import { groupCustomCommandsByFolder, normalizeCmdFolderName } from "./cmdFolders.js";

const KIND_LABEL = {
	text: "Texto",
	image: "Imagem",
	video: "Vídeo",
	gif: "GIF",
	audio: "Áudio",
	sticker: "Figurinha",
	stickerGif: "Figurinha animada"
};

const KIND_ICON = {
	text: "text",
	image: "image",
	video: "video",
	gif: "video",
	audio: "music",
	sticker: "sticker",
	stickerGif: "sticker"
};

const DAYS = [
	["dom", "Dom"],
	["seg", "Seg"],
	["ter", "Ter"],
	["qua", "Qua"],
	["qui", "Qui"],
	["sex", "Sex"],
	["sab", "Sáb"]
];

const DEFAULTS = {
	active: true,
	ignoreInteract: false,
	reply: true,
	sendAllResponses: false,
	argPick: false,
	adminOnly: false,
	replyInPvivate: false,
	react: null,
	reactions: null,
	cooldown: 0,
	allowedTimes: null,
	allowedDays: null,
	mentions: [],
	count: 0
};

const prefix = () => (store.draft.prefix ?? "!").trim();

function cleanTrigger(raw) {
	let trigger = raw.trim().toLowerCase();
	const p = prefix();
	if (p && trigger.startsWith(p)) trigger = trigger.slice(p.length).trim();
	else if (p !== "!" && trigger.startsWith("!")) trigger = trigger.slice(1).trim();
	return trigger;
}

export async function loadCommands() {
	const gid = encodeURIComponent(store.draft.id);
	const [commands, folders] = await Promise.all([
		getJson(`/api/custom-commands/${gid}`),
		getJson(`/api/cmd-folders/${gid}`).catch(() => [])
	]);
	store.commands = commands;
	store.folders = folders;
	return store.commands;
}

const visible = () => store.commands.filter((c) => !c.deleted);

function summary(cmd) {
	const first = parseResponse((cmd.responses || [])[0] || "");
	const text = first.caption.trim();
	if (first.kind !== "text")
		return [
			h("span", { class: "badge" }, icon(KIND_ICON[first.kind]), KIND_LABEL[first.kind]),
			text ? ` ${text}` : ""
		];
	return text
		? renderText(text)
				.map((n) => (n instanceof Node ? n.textContent : n))
				.join("")
		: "Sem resposta";
}

function folderHead(label, count) {
	return h(
		"div",
		{ class: "cmd-folder-head" },
		icon("folder"),
		h("span", { text: label ?? "Sem pasta" }),
		h("span", { class: "badge", text: `${count}` })
	);
}

function item(cmd, onOpen) {
	const count = (cmd.responses || []).length;
	return h(
		"button",
		{
			type: "button",
			class: "cmd-item",
			"data-inactive": cmd.active === false || undefined,
			onClick: () => onOpen(cmd)
		},
		h("span", { class: "cmd-trigger", text: `${prefix()}${cmd.startsWith}` }),
		h(
			"span",
			{ class: "cmd-meta" },
			cmd.active === false ? h("span", { class: "badge badge-warn", text: "desligado" }) : null,
			cmd.adminOnly ? h("span", { class: "badge", text: "só admins" }) : null,
			count > 1 ? h("span", { class: "badge badge-accent", text: `${count} respostas` }) : null
		),
		h("span", { class: "cmd-preview" }, summary(cmd))
	);
}

export function commandsWidget() {
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const search = h("input", {
		class: "input",
		type: "search",
		placeholder: "Buscar comando ou resposta",
		"aria-label": "Buscar comando"
	});
	const count = h("span", { class: "badge" });

	const paint = () => {
		const q = search.value.trim().toLowerCase();
		const all = visible().sort((a, b) => a.startsWith.localeCompare(b.startsWith));
		const shown = all.filter(
			(c) => !q || `${c.startsWith} ${(c.responses || []).join(" ")}`.toLowerCase().includes(q)
		);
		count.textContent = `${all.length}`;
		if (!all.length) {
			list.replaceChildren(
				h(
					"div",
					{ class: "empty" },
					h("strong", { text: "Nenhum comando ainda" }),
					"Crie um do zero ou descreva o que quer e deixe a IA montar."
				)
			);
			return;
		}
		if (!shown.length) {
			list.replaceChildren(h("p", { class: "empty", text: "Nenhum comando encontrado." }));
			return;
		}

		const folderNames = (store.folders ?? []).map((f) => f.name);
		const hasFolders = folderNames.length > 0;
		if (!hasFolders) {
			list.replaceChildren(...shown.map((c) => item(c, open)));
			return;
		}

		const { groups, root } = groupCustomCommandsByFolder(shown, folderNames);
		const nodes = [];
		for (const [name, cmds] of groups) {
			if (!cmds.length) continue;
			nodes.push(folderHead(name, cmds.length));
			nodes.push(...cmds.map((c) => item(c, open)));
		}
		if (root.length) {
			nodes.push(folderHead(null, root.length));
			nodes.push(...root.map((c) => item(c, open)));
		}
		list.replaceChildren(...nodes);
	};

	const open = (cmd, draft) =>
		openEditor(cmd, draft, async () => {
			await loadCommands();
			paint();
		});

	search.addEventListener("input", paint);
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Comandos do grupo" },
		h("div", { class: "card-head" }, h("h2", { text: "Comandos do grupo" }), count),
		h(
			"div",
			{ class: "card-body" },
			h(
				"div",
				{ class: "toolbar" },
				h(
					"button",
					{ type: "button", class: "btn btn-primary", onClick: () => open(null) },
					icon("plus"),
					"Novo comando"
				),
				h(
					"button",
					{
						type: "button",
						class: "btn",
						onClick: () =>
							foldersSheet(() => {
								loadCommands().then(paint);
							})
					},
					icon("folder"),
					"Pastas"
				),
				h(
					"button",
					{
						type: "button",
						class: "btn btn-accent",
						onClick: async () => {
							const draft = await askAi();
							if (draft) open(null, draft);
						}
					},
					icon("sparkles"),
					"Criar com IA"
				)
			),
			visible().length > 4 ? h("div", { class: "toolbar" }, search) : null,
			list
		)
	);
}

function foldersSheet(onChange) {
	const gid = encodeURIComponent(store.draft.id);
	const listBox = h("div", { class: "cmd-list", "aria-live": "polite" });

	const paintList = () => {
		const folders = store.folders ?? [];
		if (!folders.length) {
			listBox.replaceChildren(
				h("p", {
					class: "empty",
					text: "Nenhuma pasta ainda. Crie a primeira abaixo — depois é só escolher a pasta ao salvar um comando."
				})
			);
			return;
		}
		listBox.replaceChildren(
			...folders.map((folder) => {
				const delHost = h("div", {});
				delHost.append(
					h(
						"button",
						{
							type: "button",
							class: "btn btn-danger btn-icon",
							"aria-label": `Apagar pasta ${folder.name}`,
							onClick: () =>
								confirmInline(delHost, {
									message: `Apagar a pasta ${folder.name}? Os comandos dela voltam para a lista geral ("Sem pasta").`,
									confirmLabel: "Apagar",
									onConfirm: async () => {
										try {
											await sendJson(
												"DELETE",
												`/api/cmd-folders/${gid}/${encodeURIComponent(folder.name)}`
											);
											toast("Pasta apagada. Os comandos voltaram para a lista geral.", "ok");
											await loadCommands();
											paintList();
											onChange();
										} catch (err) {
											toast(err.message, "error");
										}
									}
								})
						},
						icon("trash")
					)
				);
				return h(
					"div",
					{ class: "cmd-item" },
					h("span", { class: "cmd-trigger", text: folder.name }),
					delHost
				);
			})
		);
	};

	const input = h("input", {
		class: "input",
		type: "text",
		maxlength: 30,
		placeholder: "jogos",
		autocomplete: "off",
		"aria-label": "Nome da nova pasta",
		onKeyDown: (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				createBtn.click();
			}
		}
	});
	const createBtn = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("plus"),
		"Criar pasta"
	);
	createBtn.addEventListener("click", async () => {
		const name = normalizeCmdFolderName(input.value);
		if (!name) {
			toast("Nome inválido: use letras, números, _ ou -, sem espaços.", "error");
			input.focus();
			return;
		}
		try {
			const res = await sendJson("POST", `/api/cmd-folders/${gid}`, { name });
			toast(
				res?.created === false ? `Pasta ${name} já existe.` : `Pasta ${name} criada.`,
				res?.created === false ? "info" : "ok"
			);
			input.value = "";
			await loadCommands();
			paintList();
			onChange();
		} catch (err) {
			toast(err.message, "error");
		}
	});

	const body = h(
		"div",
		{},
		h("p", {
			class: "field-hint",
			text: "Pastas agrupam os comandos no !cmd-grupo. Escolha a pasta ao criar ou editar um comando."
		}),
		listBox,
		h(
			"div",
			{ class: "field" },
			h("label", { text: "Nova pasta" }),
			input,
			h("p", {
				class: "field-hint",
				text: "Letras, números, _ ou -, sem espaços (até 30 caracteres)."
			}),
			createBtn
		)
	);

	const ui = sheet({
		title: "Pastas de comandos",
		label: "Pastas de comandos",
		body,
		compact: true
	});
	paintList();
	return ui;
}

function responseCard(state, index, rerender) {
	const resp = state.responses[index];
	const total = state.responses.length;
	const move = (delta) => {
		const [it] = state.responses.splice(index, 1);
		state.responses.splice(index + delta, 0, it);
		rerender();
	};
	const head = h(
		"div",
		{ class: "resp-head" },
		h(
			"span",
			{ class: "grow" },
			`Resposta ${index + 1}`,
			resp.kind !== "text" ? ` · ${KIND_LABEL[resp.kind]}` : ""
		),
		total > 1 && index > 0
			? h(
					"button",
					{
						type: "button",
						class: "btn",
						"aria-label": `Subir resposta ${index + 1}`,
						onClick: () => move(-1)
					},
					icon("up")
				)
			: null,
		total > 1 && index < total - 1
			? h(
					"button",
					{
						type: "button",
						class: "btn",
						"aria-label": `Descer resposta ${index + 1}`,
						onClick: () => move(1)
					},
					icon("down")
				)
			: null,
		h(
			"button",
			{
				type: "button",
				class: "btn",
				"aria-label": `Apagar resposta ${index + 1}`,
				onClick: () => {
					state.responses.splice(index, 1);
					if (!state.responses.length) state.responses.push({ kind: "text", caption: "" });
					rerender();
				}
			},
			icon("trash")
		)
	);

	const body = h("div", { class: "resp-body" });
	if (resp.kind !== "text") {
		const src = resp.localUrl || mediaUrl(resp.file);
		const thumb =
			resp.kind === "image" || resp.kind === "sticker"
				? h("img", { src, alt: "" })
				: resp.kind === "video" || resp.kind === "gif" || resp.kind === "stickerGif"
					? h("video", { src, muted: true, playsInline: true, preload: "metadata" })
					: h("span", { class: "media-icon" }, icon("music"));
		body.append(
			h(
				"div",
				{ class: "media-thumb" },
				thumb,
				h(
					"div",
					{ class: "media-info" },
					h("strong", { text: KIND_LABEL[resp.kind] }),
					resp.kind === "audio"
						? h("audio", { src, controls: true, preload: "none" })
						: "Arquivo enviado"
				)
			)
		);
	}
	const hasCaption = !["audio", "sticker", "stickerGif"].includes(resp.kind);
	if (hasCaption) {
		const area = h("textarea", {
			class: "textarea",
			rows: 3,
			value: resp.caption,
			placeholder:
				resp.kind === "text"
					? "O que a Ravena responde. Ex.: Bom dia, {pessoa}! ☀️"
					: "Legenda (opcional)",
			"aria-label": `Texto da resposta ${index + 1}`,
			onInput: (e) => {
				resp.caption = e.target.value;
				paintUsed();
				state.onChange();
			}
		});
		const used = h("div", { class: "used-vars", "aria-live": "polite" });
		const paintUsed = () => {
			const codes = [...new Set([...area.value.matchAll(/\{[^{}\s]+\}/g)].map((m) => m[0]))];
			used.replaceChildren(
				...codes.map((code) => {
					const known = lookup(code);
					return h("span", {
						class: known ? "" : "unknown",
						title: code,
						text: known ? known.label : `${code} (não reconhecida)`
					});
				})
			);
		};
		paintUsed();
		rememberCursor(area);
		body.append(
			area,
			used,
			h(
				"div",
				{ class: "resp-tools" },
				h(
					"button",
					{
						type: "button",
						class: "btn btn-sm",
						onClick: async () => {
							const code = await pickVariable();
							if (code) insertAtCursor(area, code);
						}
					},
					icon("braces"),
					"Variável"
				),
				h(
					"button",
					{
						type: "button",
						class: "btn btn-sm",
						onClick: async () => {
							const e = await pickEmoji();
							if (e) insertAtCursor(area, e);
						}
					},
					icon("smile"),
					"Emoji"
				)
			)
		);
	}
	return h("div", { class: "resp" }, head, body);
}

function toggleRow(label, hint, get, set) {
	const id = `opt-${label.replace(/\W+/g, "-").toLowerCase()}`;
	return h(
		"div",
		{ class: "setting inline" },
		h("label", { class: "setting-label", for: id, text: label }),
		h(
			"div",
			{ class: "setting-control" },
			h(
				"span",
				{ class: "switch" },
				h("input", {
					id,
					type: "checkbox",
					role: "switch",
					checked: get(),
					onChange: (e) => set(e.target.checked)
				}),
				h("span", { class: "switch-track" })
			)
		),
		hint ? h("p", { class: "setting-hint", text: hint }) : null
	);
}

function emojiField(label, hint, get, set) {
	const id = `opt-${label.replace(/\W+/g, "-").toLowerCase()}`;
	const input = h("input", {
		id,
		class: "input",
		value: get() || "",
		maxLength: 8,
		placeholder: "nenhuma",
		onInput: (e) => set(e.target.value.trim() || null)
	});
	return h(
		"div",
		{ class: "field" },
		h("label", { for: id, text: label }),
		h(
			"div",
			{ class: "row" },
			h("div", { class: "grow" }, input),
			h(
				"button",
				{
					type: "button",
					class: "btn btn-icon",
					"aria-label": `Escolher emoji para ${label.toLowerCase()}`,
					onClick: async () => {
						const e = await pickEmoji(label);
						if (e) {
							input.value = e;
							set(e);
						}
					}
				},
				icon("smile")
			)
		),
		h("p", { class: "field-hint", text: hint })
	);
}

function mentionsField(cmd, onMentions) {
	const list = h("div", { class: "tags", role: "list" });
	const paint = () =>
		list.replaceChildren(
			...(cmd.mentions || []).map((id) => {
				const number = String(id).split("@")[0];
				const nick = nickForId(id);
				return h(
					"span",
					{ class: "tag", role: "listitem" },
					h("span", { text: nick ? `${nick} · ${number}` : number }),
					h(
						"button",
						{
							type: "button",
							"aria-label": `Não marcar ${nick || number}`,
							onClick: () => {
								cmd.mentions = cmd.mentions.filter((m) => m !== id);
								paint();
								onMentions(number, false);
							}
						},
						icon("x")
					)
				);
			})
		);
	paint();
	return h(
		"div",
		{ class: "field" },
		h("span", { class: "field-label", text: "Marcar pessoas" }),
		list,
		h(
			"button",
			{
				type: "button",
				class: "btn",
				onClick: async () => {
					const member = await pickMember({
						title: "Quem o comando marca",
						exclude: cmd.mentions || []
					});
					if (!member) return;
					cmd.mentions = [...(cmd.mentions || []), memberId(member)];
					paint();
					onMentions(memberNumber(member), true);
				}
			},
			icon("plus"),
			"Escolher pessoa"
		),
		h("p", {
			class: "field-hint",
			text: "A pessoa é marcada toda vez que o comando roda. O painel põe a marcação no fim da primeira resposta, e você pode mudar ela de lugar."
		})
	);
}

function optionsPanel(cmd, onChange, onMentions) {
	const set = (key) => (value) => {
		cmd[key] = value;
		onChange();
	};
	const days = h(
		"div",
		{ class: "days", role: "group", "aria-label": "Dias permitidos" },
		DAYS.map(([key, label]) =>
			h("button", {
				type: "button",
				class: "day",
				text: label,
				"aria-pressed": (cmd.allowedDays || []).includes(key) ? "true" : "false",
				onClick: (e) => {
					const current = new Set(cmd.allowedDays || []);
					current.has(key) ? current.delete(key) : current.add(key);
					cmd.allowedDays = current.size
						? DAYS.map(([k]) => k).filter((k) => current.has(k))
						: null;
					e.currentTarget.setAttribute("aria-pressed", current.has(key) ? "true" : "false");
					onChange();
				}
			})
		)
	);
	const time = (which) =>
		h("input", {
			class: "input",
			type: "time",
			"aria-label": which === "start" ? "Começa às" : "Termina às",
			value: cmd.allowedTimes?.[which] || "",
			onChange: (e) => {
				const next = { ...(cmd.allowedTimes || {}), [which]: e.target.value };
				cmd.allowedTimes = next.start && next.end ? next : next.start || next.end ? next : null;
				onChange();
			}
		});
	const active = [
		cmd.adminOnly && "só admins",
		cmd.cooldown > 0 && "intervalo",
		cmd.allowedDays && "dias",
		cmd.allowedTimes && "horário",
		cmd.react && "reação",
		cmd.mentions?.length && "marca pessoas"
	].filter(Boolean);
	return h(
		"details",
		{ class: "more" },
		h(
			"summary",
			{},
			"Mais opções",
			active.length ? h("small", { text: active.join(" · ") }) : null
		),
		h(
			"div",
			{ class: "more-body" },
			toggleRow("Comando ligado", null, () => cmd.active !== false, set("active")),
			toggleRow(
				"Responder citando",
				"A resposta aparece como resposta à mensagem do comando.",
				() => cmd.reply !== false,
				set("reply")
			),
			toggleRow(
				"Mandar todas as respostas",
				"Sem isso, a Ravena sorteia uma das respostas.",
				() => Boolean(cmd.sendAllResponses),
				set("sendAllResponses")
			),
			toggleRow(
				"Escolher a resposta pelo número",
				`Com ${prefix()}${cmd.startsWith || "comando"} 2, vem a resposta 2.`,
				() => Boolean(cmd.argPick),
				set("argPick")
			),
			toggleRow("Só admins podem usar", null, () => Boolean(cmd.adminOnly), set("adminOnly")),
			toggleRow(
				"Responder no privado",
				null,
				() => Boolean(cmd.replyInPvivate),
				set("replyInPvivate")
			),
			toggleRow(
				"Usar nas interações espontâneas",
				"A Ravena pode mandar este comando sozinha.",
				() => !cmd.ignoreInteract,
				(v) => set("ignoreInteract")(!v)
			),
			h(
				"div",
				{ class: "two", style: "margin-top:14px" },
				emojiField(
					"Reação ao terminar",
					"Emoji na mensagem de quem pediu.",
					() => cmd.react,
					set("react")
				),
				emojiField(
					"Reação enquanto prepara",
					"Bom para respostas demoradas.",
					() => cmd.reactions?.before,
					(v) => set("reactions")(v ? { ...(cmd.reactions || {}), before: v, error: "❌" } : null)
				)
			),
			h(
				"div",
				{ class: "field" },
				h("label", { for: "opt-cooldown", text: "Intervalo entre usos (segundos)" }),
				h("input", {
					id: "opt-cooldown",
					class: "input",
					type: "number",
					inputMode: "numeric",
					min: 0,
					max: 60000,
					value: cmd.cooldown || 0,
					onInput: (e) => {
						const n = parseInt(e.target.value, 10);
						set("cooldown")(isNaN(n) || n < 0 ? 0 : Math.min(n, 60000));
					}
				}),
				h("p", { class: "field-hint", text: "0 deixa sem limite." })
			),
			h(
				"div",
				{ class: "field" },
				h("span", { class: "field-label", text: "Só funciona nos dias" }),
				days,
				h("p", { class: "field-hint", text: "Nenhum marcado: todos os dias." })
			),
			h(
				"div",
				{ class: "field" },
				h("span", { class: "field-label", text: "Só funciona entre" }),
				h("div", { class: "two" }, time("start"), time("end")),
				h("p", { class: "field-hint", text: "Deixe vazio para qualquer hora." })
			),
			mentionsField(cmd, onMentions)
		)
	);
}

function openEditor(existing, aiDraft, onSaved) {
	const base = existing
		? clone(existing)
		: { ...clone(DEFAULTS), ...(aiDraft ? clone(aiDraft.command) : {}) };
	const cmd = { ...clone(DEFAULTS), ...base };
	const startResponses = (cmd.responses?.length ? cmd.responses : [""]).map(parseResponse);
	const state = { responses: startResponses, onChange: () => paintPreview() };
	let previewIndex = 0;
	let saving = false;

	const trigger = h("input", {
		id: "cmd-trigger",
		class: "input",
		value: cmd.startsWith || "",
		placeholder: "bomdia",
		autocomplete: "off",
		autocapitalize: "off",
		spellcheck: false,
		autofocus: !existing,
		onInput: (e) => {
			cmd.startsWith = cleanTrigger(e.target.value);
			triggerError.hidden = true;
			paintPreview();
		}
	});
	const triggerError = h("p", { class: "setting-error", role: "alert", hidden: true });

	const folderInput = h("input", {
		id: "cmd-folder",
		class: "input",
		type: "text",
		list: "cmd-folder-options",
		value: cmd.folder || "",
		maxlength: 30,
		placeholder: "sem pasta",
		autocomplete: "off"
	});
	const folderOptions = h(
		"datalist",
		{ id: "cmd-folder-options" },
		...(store.folders ?? []).map((f) => h("option", { value: f.name }))
	);
	const snapshot = () =>
		JSON.stringify([cmd, folderInput.value, state.responses.map(joinResponse)]);
	const initial = snapshot();

	const responsesBox = h("div", { class: "responses" });
	const previewBox = h("div", { class: "wa", "aria-label": "Prévia no WhatsApp" });

	function paintResponses() {
		responsesBox.replaceChildren(
			...state.responses.map((_, i) =>
				responseCard(state, i, () => {
					paintResponses();
					paintPreview();
				})
			)
		);
	}

	function paintPreview() {
		const texts = state.responses.map(joinResponse).filter((r) => r.trim());
		previewIndex = Math.min(previewIndex, Math.max(0, texts.length - 1));
		const seg =
			texts.length > 1 && !cmd.sendAllResponses
				? h(
						"span",
						{ class: "seg", role: "group", "aria-label": "Qual resposta mostrar" },
						texts.map((_, i) =>
							h("button", {
								type: "button",
								text: String(i + 1),
								"aria-pressed": i === previewIndex ? "true" : "false",
								onClick: () => {
									previewIndex = i;
									paintPreview();
								}
							})
						)
					)
				: null;
		const local = Object.fromEntries(
			state.responses.filter((r) => r.localUrl).map((r) => [r.file, r.localUrl])
		);
		previewBox.replaceChildren(
			h(
				"div",
				{ class: "wa-head" },
				h("span", {
					text: seg ? `Prévia · resposta ${previewIndex + 1} de ${texts.length}` : "Prévia"
				}),
				seg
			),
			chat({
				trigger: cmd.startsWith,
				prefix: prefix(),
				responses: texts,
				index: previewIndex,
				sendAll: cmd.sendAllResponses,
				reply: cmd.reply !== false,
				react: cmd.react,
				sourceUrl: (file) => local[file]
			}),
			h(
				"div",
				{ class: "wa-note" },
				"Os trechos ",
				h("span", { class: "wa-var", text: "destacados" }),
				" mudam a cada uso. ",
				texts.length > 1
					? cmd.sendAllResponses
						? h("b", { text: "Manda todas as respostas, em ordem." })
						: h("b", { text: `Sorteia 1 de ${texts.length} respostas.` })
					: null
			)
		);
	}

	const addText = h(
		"button",
		{
			type: "button",
			class: "btn",
			onClick: () => {
				state.responses.push({ kind: "text", caption: "" });
				paintResponses();
				responsesBox.lastElementChild?.querySelector("textarea")?.focus();
			}
		},
		icon("text"),
		"Texto"
	);
	const addMedia = h(
		"button",
		{
			type: "button",
			class: "btn",
			onClick: async () => {
				const media = await pickMedia({ context: "command" });
				if (!media) return;
				const emptyIndex = state.responses.findIndex((r) => r.kind === "text" && !r.caption.trim());
				const entry = { kind: media.kind, file: media.file, caption: "", localUrl: media.localUrl };
				if (emptyIndex >= 0) state.responses.splice(emptyIndex, 1, entry);
				else state.responses.push(entry);
				paintResponses();
				paintPreview();
			}
		},
		icon("image"),
		"Mídia"
	);

	const deleteHost = h("div", {});
	if (existing) {
		deleteHost.append(
			h(
				"button",
				{
					type: "button",
					class: "btn btn-danger",
					onClick: () =>
						confirmInline(deleteHost, {
							message: `Apagar ${prefix()}${existing.startsWith}? Isso não tem volta pelo painel.`,
							confirmLabel: "Apagar",
							onConfirm: async () => {
								try {
									const res = await fetch(
										`/api/custom-commands/${encodeURIComponent(store.draft.id)}/${encodeURIComponent(existing.startsWith)}?token=${encodeURIComponent(token)}`,
										{ method: "DELETE" }
									);
									if (!res.ok)
										throw new Error(
											(await res.json().catch(() => ({}))).message || "Falha ao apagar."
										);
									toast("Comando apagado.", "ok");
									saving = true;
									ui.close("deleted");
									await onSaved();
								} catch (err) {
									toast(err.message, "error");
								}
							}
						})
				},
				icon("trash"),
				h("span", { class: "sr-only", text: "Apagar comando" })
			)
		);
	}

	const saveBtn = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("check"),
		existing ? "Salvar" : "Criar comando"
	);
	saveBtn.addEventListener("click", () =>
		busy(saveBtn, "Salvando…", async () => {
			const startsWith = cleanTrigger(trigger.value);
			const responses = state.responses.map(joinResponse).filter((r) => r.trim());
			const clash = visible().some(
				(c) => c.startsWith === startsWith && c.startsWith !== existing?.startsWith
			);
			const problem = !startsWith
				? "Dê um nome ao comando."
				: /\s/.test(startsWith) && startsWith.split(/\s+/).length > 4
					? "Use um gatilho curto."
					: clash
						? `Já existe ${prefix()}${startsWith}. Escolha outro nome ou edite o existente.`
						: null;
			if (problem) {
				triggerError.textContent = problem;
				triggerError.hidden = false;
				trigger.focus();
				return;
			}
			if (!responses.length) {
				toast("Escreva pelo menos uma resposta.", "error");
				responsesBox.querySelector("textarea")?.focus();
				return;
			}
			const folderRaw = (folderInput.value || "").trim();
			let folder = null;
			if (folderRaw) {
				folder = normalizeCmdFolderName(folderRaw);
				if (!folder) {
					toast("Nome de pasta inválido: use letras, números, _ ou -, sem espaços.", "error");
					folderInput.focus();
					return;
				}
			}
			const payload = {
				...cmd,
				startsWith,
				responses,
				folder,
				metadata: existing
					? existing.metadata
					: { createdBy: aiDraft ? "Painel Web (IA)" : "Painel Web", createdAt: Date.now() }
			};
			try {
				const base = `/api/custom-commands/${encodeURIComponent(store.draft.id)}`;
				if (existing)
					await sendJson("PUT", `${base}/${encodeURIComponent(existing.startsWith)}`, {
						command: payload
					});
				else await sendJson("POST", base, { command: payload });
				saving = true;
				toast(existing ? "Comando salvo." : `${prefix()}${startsWith} criado.`, "ok");
				ui.close("saved");
				await onSaved();
			} catch (err) {
				toast(err.message, "error");
			}
		})
	);

	const createdBy = existing?.metadata?.createdBy;
	const createdAt = existing?.metadata?.createdAt;
	const body = h(
		"div",
		{ class: "editor" },
		h(
			"div",
			{ class: "editor-a" },
			aiDraft
				? h(
						"div",
						{ class: "banner" },
						icon("sparkles"),
						h(
							"span",
							{},
							h("b", { text: "Rascunho da IA. " }),
							aiDraft.note || "Revise o texto e a prévia antes de criar."
						)
					)
				: null,
			h(
				"div",
				{ class: "field", style: "margin:0" },
				h("label", { for: "cmd-trigger", text: "Gatilho" }),
				h(
					"div",
					{ class: "affix" },
					h("span", { class: "affix-pre", text: prefix() || "·" }),
					trigger
				),
				h("p", { class: "field-hint", text: "O que as pessoas digitam para chamar o comando." }),
				triggerError,
				folderOptions,
				h(
					"div",
					{ class: "field", style: "margin:12px 0 0" },
					h("label", { for: "cmd-folder", text: "Pasta" }),
					folderInput,
					h("p", {
						class: "field-hint",
						text: "Onde o comando aparece no !cmd-grupo. Digite um nome novo para criar a pasta."
					})
				)
			)
		),
		h(
			"div",
			{ class: "editor-b" },
			h(
				"div",
				{ class: "field", style: "margin-bottom:12px" },
				h("span", { class: "field-label", text: "Respostas" }),
				responsesBox
			),
			h("div", { class: "add-resp" }, addText, addMedia)
		),
		h("div", { class: "editor-preview" }, previewBox),
		h(
			"div",
			{ class: "editor-c" },
			optionsPanel(cmd, paintPreview, (number, added) => {
				const tag = `{mention-${number}}`;
				if (added) {
					const first = state.responses[0];
					if (!first.caption.includes(tag)) first.caption = `${first.caption} ${tag}`.trim();
				} else {
					for (const r of state.responses)
						r.caption = r.caption.split(` ${tag}`).join("").split(tag).join("");
				}
				paintResponses();
				paintPreview();
			}),
			existing
				? h("p", {
						class: "field-hint",
						style: "margin-top:12px",
						text: [
							createdBy ? `Criado por ${createdBy}` : null,
							createdAt ? `em ${new Date(createdAt).toLocaleDateString("pt-BR")}` : null,
							`Usado ${existing.count || 0} ${existing.count === 1 ? "vez" : "vezes"}.`
						]
							.filter(Boolean)
							.join(" ")
					})
				: null
		)
	);

	const ui = sheet({
		title: existing
			? `${prefix()}${existing.startsWith}`
			: aiDraft
				? "Novo comando (IA)"
				: "Novo comando",
		label: existing ? "Editar comando" : "Novo comando",
		body,
		foot: [deleteHost, saveBtn],
		onClose: (reason) => {
			if (saving || snapshot() === initial || reason === "deleted") return true;
			return window.confirm("Sair sem salvar este comando?");
		}
	});

	paintResponses();
	paintPreview();
}
