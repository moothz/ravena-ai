import { h, icon, mediaUrl } from "./kit.js";

let catalog = null;

export async function loadVariables() {
	if (!catalog) {
		const res = await fetch("/manage/variables.json?v=20261130-membros");
		catalog = await res.json();
		for (const v of catalog.variables) v.regex = v.pattern ? new RegExp(v.pattern) : null;
	}
	return catalog;
}

export const variables = () => catalog;

export function lookup(code, scope = "commands") {
	if (!catalog) return null;
	const matches = catalog.variables.filter(
		(v) => v.code === code || (v.regex && v.regex.test(code))
	);
	return matches.find((v) => (v.scope || "commands") === scope) || matches[0] || null;
}

const MEDIA_RE = /^\{(image|video|audio|sticker|stickerGif|gif)-([^}]+)\}\s*/;

export function parseResponse(text) {
	const match = String(text || "").match(MEDIA_RE);
	if (!match) return { kind: "text", caption: String(text || "") };
	return { kind: match[1], file: match[2], caption: String(text).slice(match[0].length) };
}

export const joinResponse = ({ kind, file, caption }) =>
	kind === "text" ? caption : `{${kind}-${file}}${caption ? ` ${caption}` : ""}`;

const MARKS = [
	["```", "code"],
	["*", "strong"],
	["_", "em"],
	["~", "s"]
];

function formatted(text) {
	const out = [];
	let rest = text;
	while (rest) {
		let best = null;
		for (const [mark, tag] of MARKS) {
			const start = rest.indexOf(mark);
			if (start < 0) continue;
			const end = rest.indexOf(mark, start + mark.length + 1);
			if (end < 0) continue;
			const inner = rest.slice(start + mark.length, end);
			if (!inner.trim() || (mark !== "```" && inner.includes("\n"))) continue;
			if (!best || start < best.start) best = { start, end, mark, tag, inner };
		}
		if (!best) {
			out.push(rest);
			break;
		}
		if (best.start) out.push(rest.slice(0, best.start));
		out.push(h(best.tag, {}, formatted(best.inner)));
		rest = rest.slice(best.end + best.mark.length);
	}
	return out;
}

export function renderText(text, scope = "commands") {
	const parts = [];
	let last = 0;
	for (const match of text.matchAll(/\{[^{}\s]+\}/g)) {
		if (match.index > last) parts.push(...formatted(text.slice(last, match.index)));
		const known = lookup(match[0], scope);
		const label = known ? known.label : "Variável que este painel não conhece";
		const value = known ? known.example || "" : match[0];
		if (known?.media && !value) {
			last = match.index + match[0].length;
			continue;
		}
		parts.push(
			h(
				"span",
				{ class: `wa-var ${known ? "" : "wa-var-unknown"}`, title: `${match[0]}: ${label}` },
				value || " "
			)
		);
		last = match.index + match[0].length;
	}
	if (last < text.length) parts.push(...formatted(text.slice(last)));
	return parts;
}

function mediaNode(kind, src) {
	if (!src) return h("div", { class: "wa-placeholder", text: "Mídia que a Ravena busca na hora" });
	if (kind === "image") return h("img", { class: "wa-media", src, alt: "" });
	if (kind === "video" || kind === "gif")
		return h("video", {
			class: "wa-media",
			src,
			muted: true,
			playsInline: true,
			loop: kind === "gif",
			controls: kind === "video",
			autoplay: kind === "gif"
		});
	if (kind === "audio")
		return h(
			"div",
			{ class: "wa-audio" },
			icon("play"),
			h("audio", { src, controls: true, preload: "none", style: "max-width:100%" })
		);
	return null;
}

export function bubble(response, { time, sourceUrl, scope } = {}) {
	const parsed = parseResponse(response);
	const src = parsed.file ? sourceUrl?.(parsed.file) || mediaUrl(parsed.file) : null;
	const dynamicMedia =
		!parsed.file && [...parsed.caption.matchAll(/\{[^{}\s]+\}/g)].some((m) => lookup(m[0])?.media);
	if (parsed.kind === "sticker" || parsed.kind === "stickerGif") {
		return h("img", { class: "wa-sticker", src, alt: "Figurinha" });
	}
	const stamp = h("span", { class: "wa-time", text: `${time} ✓✓` });
	const media = parsed.file
		? mediaNode(parsed.kind, src)
		: dynamicMedia
			? mediaNode("image", null)
			: null;
	const caption = parsed.caption.trim();
	if (parsed.kind === "audio") return h("div", { class: "wa-msg wa-out" }, media, stamp);
	return h(
		"div",
		{ class: "wa-msg wa-out" },
		media,
		caption ? renderText(caption, scope) : null,
		stamp
	);
}

export function chat({ trigger, prefix, responses, index, sendAll, reply, react, sourceUrl }) {
	const now = new Date();
	const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
	const command = `${prefix || ""}${trigger || "comando"}`;
	const ask = h(
		"div",
		{ class: "wa-msg wa-in" },
		command,
		h("span", { class: "wa-time", text: time })
	);
	const nodes = [ask];
	if (react) nodes.push(h("span", { class: "wa-react", text: react }));
	const shown = sendAll ? responses : responses.slice(index, index + 1);
	for (const response of shown) {
		const node = bubble(response, { time, sourceUrl });
		if (reply && node.classList.contains("wa-msg"))
			node.prepend(h("div", { class: "wa-quote" }, h("b", { text: "Você" }), h("br"), command));
		nodes.push(node);
	}
	if (!shown.length)
		nodes.push(
			h(
				"div",
				{ class: "wa-msg wa-out", style: "opacity:.6" },
				"Escreva uma resposta para ver aqui."
			)
		);
	return h("div", { class: "wa-chat" }, nodes);
}
