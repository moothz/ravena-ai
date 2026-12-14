import { h, icon, confirmInline, clone } from "./kit.js";
import { read, write, isChanged, subscribe } from "./store.js";
import { track } from "./fields.js";
import { bubble } from "./preview.js";
import { pickVariable, pickEmoji, pickMedia, insertAtCursor, rememberCursor } from "./pickers.js";

const KIND_LABEL = {
	text: "Texto",
	image: "Imagem",
	video: "Vídeo",
	gif: "GIF",
	audio: "Áudio",
	sticker: "Figurinha",
	stickerGif: "Figurinha animada"
};

const asResponse = (kind, value) =>
	kind === "text"
		? String(value || "")
		: `{${kind}-${value.file}}${value.caption ? ` ${value.caption}` : ""}`;

function block(path, title, hint) {
	const box = h("div", { class: "responses" });
	const local = {};
	const now = () => {
		const d = new Date();
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	};
	const entries = () =>
		Object.entries(read(path) || {}).filter(([k, v]) =>
			k === "text" ? typeof v === "string" : Boolean(v)
		);
	const update = (fn) => {
		const next = clone(read(path) || {});
		fn(next);
		write(path, next);
		paint();
	};

	function editor(kind, value) {
		const isText = kind === "text";
		const caption = isText ? String(value || "") : value.caption || "";
		const withCaption = !["audio", "sticker", "stickerGif"].includes(kind);
		const preview = h("div", { class: "wa-chat", style: "min-height:0;padding:10px" });
		const paintPreview = (text) =>
			preview.replaceChildren(
				bubble(asResponse(kind, isText ? text : { ...value, caption: text }), {
					time: now(),
					scope: "greetings",
					sourceUrl: (file) => local[file]
				})
			);
		const area = withCaption
			? h("textarea", {
					class: "textarea",
					rows: 3,
					value: caption,
					dataset: { kind },
					"aria-label": `${title}: ${isText ? "texto" : "legenda"}`,
					placeholder: isText ? "Seja bem-vindo{plural_s}, {pessoa}! 👋" : "Legenda (opcional)",
					onInput: (e) => {
						paintPreview(e.target.value);
						const text = e.target.value;
						const next = clone(read(path) || {});
						next[kind] = isText ? text : { ...next[kind], caption: text };
						write(path, next);
					}
				})
			: null;
		if (area) rememberCursor(area);
		const del = h("div", {});
		del.append(
			h(
				"button",
				{
					type: "button",
					class: "btn",
					"aria-label": `Remover ${KIND_LABEL[kind]}`,
					onClick: () =>
						confirmInline(del, {
							message: `Remover ${KIND_LABEL[kind].toLowerCase()}?`,
							confirmLabel: "Remover",
							onConfirm: async () => update((obj) => delete obj[kind])
						})
				},
				icon("trash")
			)
		);
		paintPreview(caption);
		return h(
			"div",
			{ class: "resp" },
			h("div", { class: "resp-head" }, h("span", { class: "grow", text: KIND_LABEL[kind] }), del),
			h(
				"div",
				{ class: "resp-body" },
				area,
				area
					? h(
							"div",
							{ class: "resp-tools" },
							h(
								"button",
								{
									type: "button",
									class: "btn btn-sm",
									onClick: async () => {
										const code = await pickVariable({ scope: "greetings" });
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
					: null,
				h("div", { class: "wa", style: "border:0" }, preview)
			)
		);
	}

	function paint() {
		const list = entries();
		const hasText = list.some(([k]) => k === "text");
		box.replaceChildren(
			...(list.length
				? list.map(([kind, value]) => editor(kind, value))
				: [h("p", { class: "empty", text: "Nada configurado. A Ravena fica quieta." })]),
			h(
				"div",
				{ class: "add-resp" },
				hasText
					? null
					: h(
							"button",
							{
								type: "button",
								class: "btn",
								onClick: () => {
									update((obj) => (obj.text = ""));
									box.querySelector('textarea[data-kind="text"]')?.focus();
								}
							},
							icon("text"),
							"Texto"
						),
				h(
					"button",
					{
						type: "button",
						class: "btn",
						onClick: async () => {
							const media = await pickMedia({
								context: "command",
								title: `Mídia: ${title.toLowerCase()}`
							});
							if (!media) return;
							local[media.file] = media.localUrl;
							update(
								(obj) =>
									(obj[media.kind] = { file: media.file, caption: obj[media.kind]?.caption || "" })
							);
						}
					},
					icon("image"),
					"Mídia"
				)
			)
		);
	}

	paint();
	const head = h("div", { class: "card-head" }, h("h2", { text: title }));
	const mark = () => head.toggleAttribute("data-changed", isChanged(path));
	track(subscribe(mark));
	return h(
		"section",
		{ class: "card", "aria-label": title },
		head,
		h(
			"div",
			{ class: "card-body" },
			h("p", { class: "field-hint", style: "margin:0 0 12px", text: hint }),
			box
		)
	);
}

export function greetingsWidget() {
	return [
		block(
			"greetings",
			"Quando alguém entra",
			"Pode ter um texto e uma mídia de cada tipo. Tudo vai junto."
		),
		block("farewells", "Quando alguém sai", "Deixe vazio para não avisar.")
	];
}
