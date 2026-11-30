import { h, icon, sheet, uploadFile, toast } from "./kit.js";
import { variables } from "./preview.js";
import { store } from "./store.js";

const cursors = new WeakMap();

export function rememberCursor(field) {
	const save = () => cursors.set(field, [field.selectionStart, field.selectionEnd]);
	for (const type of ["keyup", "click", "select", "input", "blur"])
		field.addEventListener(type, save);
}

export function insertAtCursor(field, text) {
	const [start, end] = cursors.get(field) || [field.value.length, field.value.length];
	field.focus();
	field.setRangeText(text, start, end, "end");
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

export function pickVariable({ scope = "commands" } = {}) {
	return new Promise((resolve) => {
		const data = variables();
		const search = h("input", {
			class: "input",
			type: "search",
			placeholder: "Buscar: nome, data, dado…",
			"aria-label": "Buscar variável",
			autofocus: true
		});
		const list = h("div", {});
		let picked = null;
		const ui = sheet({
			title: "Inserir variável",
			body: [h("div", { class: "var-search" }, search), list],
			onClose: () => resolve(picked)
		});
		const paint = () => {
			const q = search.value.trim().toLowerCase();
			const groups = data.categories
				.filter((c) => (scope === "greetings" ? c.greetings : c.commands !== false))
				.map((cat) => {
					const items = data.variables.filter(
						(v) =>
							v.category === cat.id &&
							v.picker !== false &&
							(!q || `${v.code} ${v.label} ${cat.label}`.toLowerCase().includes(q))
					);
					if (!items.length) return null;
					return h(
						"div",
						{ class: "var-group" },
						h("h3", { text: cat.label }),
						items.map((v) =>
							h(
								"button",
								{
									type: "button",
									class: "var-item",
									onClick: () => {
										picked = v.code;
										ui.close("pick");
									}
								},
								h("span", { text: v.label }),
								h("code", { text: v.code }),
								v.example ? h("small", { text: `ex.: ${v.example}` }) : null
							)
						)
					);
				})
				.filter(Boolean);
			list.replaceChildren(
				...(groups.length
					? groups
					: [h("p", { class: "empty", text: "Nenhuma variável com esse nome." })])
			);
		};
		search.addEventListener("input", paint);
		paint();
	});
}

const EMOJIS =
	"👍 ❤️ 😂 😮 😢 🙏 🔥 🎉 ✅ ❌ ⏳ 🤖 👀 💯 ⭐ 🎲 🎵 📸 🎬 🍕 ☕ 🌙 ☀️ 🌧️ 💤 🚀 🏆 🎁 💰 📢 🔔 🧠 🤔 😎 🥳 😡 😴 🤡 💀 👻 🐱 🐶 🦄 🌹 🍀 ⚽ 🎮 📚 ✨ 💬".split(
		" "
	);

export function pickEmoji(title = "Escolher emoji") {
	return new Promise((resolve) => {
		let picked = null;
		const ui = sheet({
			title,
			compact: true,
			body: h(
				"div",
				{ class: "emoji-grid" },
				EMOJIS.map((e) =>
					h("button", {
						type: "button",
						"aria-label": e,
						text: e,
						onClick: () => {
							picked = e;
							ui.close("pick");
						}
					})
				)
			),
			onClose: () => resolve(picked)
		});
	});
}

export function kindOf(file, asSticker) {
	const mime = file.type || "";
	if (mime === "image/webp") return "sticker";
	if (asSticker)
		return mime === "image/gif" || mime.startsWith("video/") ? "stickerGif" : "sticker";
	if (mime === "image/gif") return "gif";
	if (mime.startsWith("image/")) return "image";
	if (mime.startsWith("video/")) return "video";
	if (mime.startsWith("audio/")) return "audio";
	return null;
}

const MAX_BYTES = 50 * 1024 * 1024;

export function pickMedia({ context, allowSticker = true, title = "Adicionar mídia" }) {
	return new Promise((resolve) => {
		let result = null;
		let uploading = false;
		const fileInput = h("input", {
			type: "file",
			accept: "image/*,video/*,audio/*",
			class: "sr-only",
			id: "media-file"
		});
		const asSticker = h("input", { type: "checkbox", role: "switch", id: "as-sticker" });
		const stickerRow = allowSticker
			? h(
					"div",
					{ class: "setting inline" },
					h("label", { class: "setting-label", for: "as-sticker", text: "Mandar como figurinha" }),
					h(
						"div",
						{ class: "setting-control" },
						h("span", { class: "switch" }, asSticker, h("span", { class: "switch-track" }))
					),
					h("p", { class: "setting-hint", text: "Imagens, GIFs e vídeos curtos viram figurinha." })
				)
			: null;
		const status = h("div", { "aria-live": "polite" });
		const drop = h(
			"label",
			{ class: "drop", for: "media-file" },
			icon("upload"),
			h("strong", { text: "Escolher arquivo" }),
			h("span", {
				text: "Foto, vídeo, áudio ou figurinha, até 50 MB. No computador, dá para arrastar até aqui."
			})
		);

		const ui = sheet({
			title,
			compact: true,
			body: [fileInput, drop, stickerRow, status],
			onClose: () => {
				if (uploading) {
					toast("Espere o envio terminar.");
					return false;
				}
				resolve(result);
			}
		});

		const send = async (file) => {
			if (!file || uploading) return;
			const kind = kindOf(file, allowSticker && asSticker.checked);
			if (!kind)
				return toast("Esse tipo de arquivo não é aceito. Use foto, vídeo ou áudio.", "error");
			if (file.size > MAX_BYTES) return toast("O arquivo passa de 50 MB.", "error");
			uploading = true;
			const bar = h("span", { style: "width:0%" });
			status.replaceChildren(
				h("p", { class: "field-hint", text: `Enviando ${file.name}…` }),
				h(
					"div",
					{ class: "progress", role: "progressbar", "aria-label": "Progresso do envio" },
					bar
				)
			);
			const form = new FormData();
			form.append("groupId", store.draft.id);
			form.append("type", context);
			form.append("name", String(Date.now()));
			form.append("caption", "");
			form.append("file", file);
			try {
				const body = await uploadFile(form, (p) => (bar.style.width = `${Math.round(p * 100)}%`));
				result = { kind, file: body.fileName, localUrl: URL.createObjectURL(file) };
				uploading = false;
				ui.close("done");
			} catch (err) {
				uploading = false;
				status.replaceChildren(
					h("p", { class: "setting-error", role: "alert", text: err.message })
				);
			}
		};

		fileInput.addEventListener("change", () => send(fileInput.files[0]));
		for (const type of ["dragenter", "dragover"])
			drop.addEventListener(type, (e) => {
				e.preventDefault();
				drop.setAttribute("data-over", "");
			});
		for (const type of ["dragleave", "drop"])
			drop.addEventListener(type, () => drop.removeAttribute("data-over"));
		drop.addEventListener("drop", (e) => {
			e.preventDefault();
			send(e.dataTransfer.files[0]);
		});
	});
}
