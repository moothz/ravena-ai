const SVG_NS = "http://www.w3.org/2000/svg";

export function h(tag, props, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props || {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") el.className = value;
		else if (key === "text") el.textContent = value;
		else if (key === "dataset") Object.assign(el.dataset, value);
		else if (key.startsWith("on") && typeof value === "function")
			el.addEventListener(key.slice(2).toLowerCase(), value);
		else if (key === "value" || (key in el && typeof value !== "string")) el[key] = value;
		else el.setAttribute(key, value === true ? "" : value);
	}
	append(el, children);
	return el;
}

function append(el, children) {
	for (const child of children.flat(Infinity)) {
		if (child === null || child === undefined || child === false) continue;
		el.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
}

const ICONS = {
	home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
	terminal: "M4 17l6-6-6-6M12 19h8",
	hand: "M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8a8 8 0 0 0 8 8h2a8 8 0 0 0 8-8v-3a2 2 0 0 0-4 0",
	shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
	sparkles:
		"M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8zM5 2l.6 1.4L7 4l-1.4.6L5 6l-.6-1.4L3 4l1.4-.6z",
	grid: "M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z",
	plus: "M12 5v14M5 12h14",
	x: "M18 6 6 18M6 6l12 12",
	trash: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6",
	up: "M12 19V5M5 12l7-7 7 7",
	left: "M15 18l-6-6 6-6",
	down: "M12 5v14M19 12l-7 7-7-7",
	braces:
		"M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1M16 3h1a2 2 0 0 1 2 2v5a2 2 0 0 0 2 2 2 2 0 0 0-2 2v5a2 2 0 0 1-2 2h-1",
	smile: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01",
	image: "M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 6M15 9h.01",
	upload: "M12 16V4M7 9l5-5 5 5M4 20h16",
	download: "M12 4v12M7 11l5 5 5-5M4 20h16",
	copy: "M9 9h11v11H9zM5 15H4V4h11v1",
	music: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
	video: "M3 6h13v12H3zM16 10l5-3v10l-5-3",
	sticker:
		"M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9.5L21 14.5V5a2 2 0 0 0-2-2zM14 21v-5a2 2 0 0 1 2-2h5",
	text: "M4 7V4h16v3M9 20h6M12 4v16",
	search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
	external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
	info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01",
	alert:
		"M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
	link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
	tv: "M2 7h20v13H2zM17 2l-5 5-5-5",
	clock: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2",
	gauge: "M12 14l4-4M3.3 19a10 10 0 1 1 17.4 0",
	eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
	archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
	users:
		"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
	logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
	gamepad:
		"M6 12h4M8 10v4M15 13h.01M18 11h.01M17.3 5H6.7a4 4 0 0 0-4 3.6L2 15a3 3 0 0 0 5.4 2.2L9 15h6l1.6 2.2A3 3 0 0 0 22 15l-.7-6.4A4 4 0 0 0 17.3 5z",
	play: "M6 4l14 8-14 8z",
	check: "M20 6 9 17l-5-5",
	file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6",
	folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"
};

export function icon(name) {
	const el = document.createElementNS(SVG_NS, "svg");
	el.setAttribute("viewBox", "0 0 24 24");
	el.setAttribute("fill", "none");
	el.setAttribute("stroke", "currentColor");
	el.setAttribute("stroke-width", "2");
	el.setAttribute("stroke-linecap", "round");
	el.setAttribute("stroke-linejoin", "round");
	el.setAttribute("aria-hidden", "true");
	const path = document.createElementNS(SVG_NS, "path");
	path.setAttribute("d", ICONS[name] || ICONS.info);
	el.append(path);
	return el;
}

export function toast(message, kind = "") {
	const host = document.getElementById("toasts");
	const el = h("div", {
		class: `toast ${kind ? `toast-${kind}` : ""}`,
		role: kind === "error" ? "alert" : "status",
		text: message
	});
	host.append(el);
	setTimeout(() => el.remove(), kind === "error" ? 7000 : 3500);
}

export function debounce(fn, ms = 200) {
	let timer;
	return (...args) => {
		clearTimeout(timer);
		timer = setTimeout(() => fn(...args), ms);
	};
}

const pathParts = location.pathname.split("/").filter(Boolean);
export const token = decodeURIComponent(pathParts[pathParts.length - 1] || "");

export class ApiError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

const REASONS = {
	401: "O link do painel expirou. Peça um novo com !g-painel no grupo.",
	413: "O arquivo é grande demais.",
	429: "Muitas tentativas seguidas. Espere um pouco e tente de novo."
};

async function parse(res) {
	let body = null;
	try {
		body = await res.json();
	} catch {
		body = null;
	}
	if (!res.ok) {
		const message =
			res.status === 401
				? REASONS[401]
				: body?.message || REASONS[res.status] || `Falha no servidor (${res.status}).`;
		throw new ApiError(res.status, message);
	}
	return body;
}

export async function getJson(path, params = {}) {
	const url = new URL(path, location.origin);
	for (const [key, value] of Object.entries({ ...params, token })) url.searchParams.set(key, value);
	return parse(await fetch(url, { headers: { Accept: "application/json" } }));
}

export async function sendJson(method, path, body = {}) {
	return parse(
		await fetch(path, {
			method,
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ token, ...body })
		})
	);
}

export function uploadFile(form, onProgress, path = "/api/upload-media") {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("POST", path);
		xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
		xhr.onload = () => {
			let body = null;
			try {
				body = JSON.parse(xhr.responseText);
			} catch {
				body = null;
			}
			if (xhr.status >= 200 && xhr.status < 300 && body?.success) resolve(body);
			else
				reject(new ApiError(xhr.status, REASONS[xhr.status] || body?.message || "Falha no envio."));
		};
		xhr.onerror = () => reject(new ApiError(0, "Sem conexão com o servidor."));
		form.append("token", token);
		xhr.send(form);
	});
}

export const mediaUrl = (file) =>
	`/media-direct/${encodeURIComponent(file || "")}?token=${encodeURIComponent(token)}`;

let openSheets = 0;

export function sheet({ title, body, foot, compact = false, onClose, label }) {
	document.getElementById("toasts")?.replaceChildren();
	const previous = document.activeElement;
	const closeBtn = h(
		"button",
		{ type: "button", class: "btn btn-ghost btn-icon", "aria-label": "Fechar" },
		icon("x")
	);
	const panel = h(
		"div",
		{
			class: `sheet ${compact ? "compact" : ""}`,
			role: "dialog",
			"aria-modal": "true",
			"aria-label": label || title
		},
		h("div", { class: "sheet-head" }, h("h2", { text: title }), closeBtn),
		h("div", { class: "sheet-body" }, body),
		foot ? h("div", { class: "sheet-foot" }, foot) : null
	);
	const backdrop = h("div", { class: "sheet-backdrop" }, panel);
	let closed = false;
	const close = async (reason) => {
		if (closed) return;
		if (onClose && (await onClose(reason)) === false) return;
		closed = true;
		backdrop.remove();
		document.removeEventListener("keydown", onKey);
		openSheets -= 1;
		if (!openSheets) document.body.style.overflow = "";
		previous?.focus?.();
	};
	const onKey = (e) => {
		if (e.key === "Escape" && backdrop === document.querySelector(".sheet-backdrop:last-of-type"))
			close("escape");
	};
	closeBtn.addEventListener("click", () => close("button"));
	backdrop.addEventListener("click", (e) => e.target === backdrop && close("backdrop"));
	document.addEventListener("keydown", onKey);
	document.body.append(backdrop);
	document.body.style.overflow = "hidden";
	openSheets += 1;
	requestAnimationFrame(() => (panel.querySelector("[autofocus]") || closeBtn).focus());
	return { close, panel, body: panel.querySelector(".sheet-body") };
}

export function confirmInline(host, { message, confirmLabel, onConfirm }) {
	const original = [...host.childNodes];
	const restore = () => host.replaceChildren(...original);
	const yes = h("button", { type: "button", class: "btn btn-danger" }, confirmLabel);
	const no = h("button", { type: "button", class: "btn btn-ghost", onClick: restore }, "Cancelar");
	yes.addEventListener("click", async () => {
		yes.disabled = true;
		try {
			await onConfirm();
		} finally {
			if (yes.isConnected) restore();
		}
	});
	host.replaceChildren(h("div", { class: "confirm-row" }, h("span", { text: message }), no, yes));
	no.focus();
}

export async function busy(btn, label, fn) {
	const content = [...btn.childNodes];
	btn.disabled = true;
	btn.replaceChildren(
		h("span", { class: "spinner", style: "width:18px;height:18px;border-width:2px" }),
		label
	);
	try {
		return await fn();
	} finally {
		btn.disabled = false;
		btn.replaceChildren(...content);
	}
}

export const clone = (value) =>
	value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		const out = {};
		for (const key of Object.keys(value).sort()) {
			const item = canonical(value[key]);
			if (item !== undefined) out[key] = item;
		}
		return Object.keys(out).length ? out : undefined;
	}
	return value;
}

export const same = (a, b) =>
	JSON.stringify(canonical(a) ?? null) === JSON.stringify(canonical(b) ?? null);
