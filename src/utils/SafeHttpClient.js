const dns = require("dns");
const net = require("net");
const path = require("path");
const axios = require("axios").default;
const mime = require("mime-types");

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 5;
const MAX_API_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const ALLOWED_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/bmp",
	"image/avif"
]);

const ALLOWED_VIDEO_MIMES = new Set(["video/mp4", "video/webm"]);

const ALLOWED_AUDIO_MIMES = new Set(["audio/mpeg", "audio/ogg", "audio/opus", "audio/wav"]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
	"authorization",
	"cookie",
	"proxy-authorization",
	"x-api-key"
]);

class SafeHttpError extends Error {
	constructor(code, message) {
		super(message || code);
		this.name = "SafeHttpError";
		this.code = code;
	}
}

/**
 * Verifica se um endereço IPv4 pertence a faixa privada, loopback, link-local ou reservada.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIpv4(ip) {
	const parts = String(ip)
		.split(".")
		.map((part) => Number(part));
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b, c] = parts;

	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
	if (a === 127) return true; // 127.0.0.0/8 (loopback)
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918 / Docker)
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
	if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
	if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
	if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
	if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
	if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
	if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reservado

	return false;
}

/**
 * Expande um endereço IPv6 para 8 grupos inteiros de 16 bits.
 * @param {string} rawIp
 * @returns {number[]|null}
 */
function expandIpv6(rawIp) {
	let ip = String(rawIp || "").toLowerCase();
	if (!ip || ip.includes("%")) return null;

	if (ip.includes(".")) {
		const lastColon = ip.lastIndexOf(":");
		if (lastColon === -1) return null;
		const v4Tail = ip.slice(lastColon + 1);
		if (net.isIP(v4Tail) !== 4) return null;
		const [a, b, c, d] = v4Tail.split(".").map((n) => Number(n));
		const hi = ((a << 8) | b).toString(16);
		const lo = ((c << 8) | d).toString(16);
		ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	let groups;
	if (ip.includes("::")) {
		const halves = ip.split("::");
		if (halves.length !== 2) return null;
		const left = halves[0] ? halves[0].split(":") : [];
		const right = halves[1] ? halves[1].split(":") : [];
		const missing = 8 - (left.length + right.length);
		if (missing < 0) return null;
		groups = [...left, ...Array(missing).fill("0"), ...right];
	} else {
		groups = ip.split(":");
		if (groups.length !== 8) return null;
	}

	const parsed = [];
	for (const g of groups) {
		if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
		parsed.push(parseInt(g, 16));
	}
	return parsed;
}

function ipv4FromTwoGroups(hi, lo) {
	return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Verifica se um endereço IPv6 pertence a faixa privada, loopback, link-local ou reservada.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIpv6(ip) {
	const g = expandIpv6(ip);
	if (!g) return true;

	const firstFiveZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
	const firstSixZero = firstFiveZero && g[5] === 0;

	// :: (unspecified) e ::1 (loopback)
	if (firstSixZero && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

	// ::ffff:0:0/96 (IPv4-mapped) e ::/96 (IPv4-compatible)
	if (firstFiveZero && (g[5] === 0xffff || g[5] === 0)) {
		return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g[6], g[7]));
	}

	// NAT64: 64:ff9b::/96 e 64:ff9b:1::/48
	if (g[0] === 0x0064 && g[1] === 0xff9b) return true;

	// Discard-Only: 0100::/64
	if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

	// Teredo: 2001:0000::/32
	if (g[0] === 0x2001 && g[1] === 0x0000) return true;

	// Documentação: 2001:db8::/32
	if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

	// 6to4: 2002::/16 (valida IPv4 embutido)
	if (g[0] === 0x2002) {
		return isPrivateOrReservedIpv4(ipv4FromTwoGroups(g[1], g[2]));
	}

	// Unique Local Address: fc00::/7
	if ((g[0] & 0xfe00) === 0xfc00) return true;

	// Link-Local: fe80::/10
	if ((g[0] & 0xffc0) === 0xfe80) return true;

	// Site-Local (obsoleto): fec0::/10
	if ((g[0] & 0xffc0) === 0xfec0) return true;

	// Multicast: ff00::/8
	if ((g[0] & 0xff00) === 0xff00) return true;

	return false;
}

/**
 * Verifica se um IP (v4 ou v6) é privado, loopback, link-local ou reservado.
 * @param {string} rawIp
 * @returns {boolean}
 */
function isPrivateOrReservedIp(rawIp) {
	if (typeof rawIp !== "string") return true;
	const clean = rawIp.trim().replace(/^\[|\]$/g, "");
	if (!clean || clean.includes("%")) return true;

	const family = net.isIP(clean);
	if (family === 4) return isPrivateOrReservedIpv4(clean);
	if (family === 6) return isPrivateOrReservedIpv6(clean);
	return true;
}

/**
 * Valida sintaxe, protocolo (http/https), hostname e IPs literais de uma URL pública.
 * @param {string} rawUrl
 * @returns {URL}
 */
function validatePublicUrl(rawUrl) {
	if (typeof rawUrl !== "string" || !rawUrl.trim()) {
		throw new SafeHttpError("INVALID_URL", "URL vazia ou inválida");
	}

	let parsed;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new SafeHttpError("INVALID_URL", "URL malformada");
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new SafeHttpError("INVALID_URL", "Apenas protocolos http e https são permitidos");
	}

	const rawHost = parsed.hostname || "";
	if (!rawHost || rawHost.includes("%")) {
		throw new SafeHttpError("INVALID_URL", "Hostname inválido");
	}

	const host = rawHost
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "")
		.toLowerCase();
	if (!host) {
		throw new SafeHttpError("INVALID_URL", "Hostname vazio");
	}

	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host === "metadata"
	) {
		throw new SafeHttpError("SSRF_BLOCKED", "Destino interno bloqueado");
	}

	if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
		throw new SafeHttpError("SSRF_BLOCKED", "IP privado ou reservado bloqueado");
	}

	return parsed;
}

/**
 * Cria função de lookup DNS compatível com Node/axios que rejeita qualquer IP privado/reservado.
 * Evita DNS rebinding ao validar no momento da conexão.
 * @param {Function} [dnsLookupFn]
 * @returns {Function}
 */
function createSafeDnsLookup(dnsLookupFn = dns.lookup) {
	return function safeDnsLookup(hostname, options, callback) {
		let opts = options;
		let cb = callback;
		if (typeof opts === "function") {
			cb = opts;
			opts = {};
		}
		const wantAll = Boolean(opts && opts.all);

		dnsLookupFn(hostname, { all: true, verbatim: true }, (err, addresses) => {
			if (err) {
				cb(err);
				return;
			}

			const list = Array.isArray(addresses) ? addresses : [];
			if (list.length === 0) {
				cb(new SafeHttpError("SSRF_BLOCKED", "Nenhum endereço retornado pelo DNS"));
				return;
			}

			for (const entry of list) {
				if (!entry || isPrivateOrReservedIp(entry.address)) {
					cb(new SafeHttpError("SSRF_BLOCKED", "DNS resolveu para IP privado ou reservado"));
					return;
				}
			}

			if (wantAll) {
				cb(null, list);
			} else {
				cb(null, list[0].address, list[0].family);
			}
		});
	};
}

const defaultSafeDnsLookup = createSafeDnsLookup();

/**
 * Normaliza e valida um Content-Type de imagem raster suportado.
 * @param {string} contentTypeHeader
 * @returns {string|null}
 */
function normalizeImageMime(contentTypeHeader) {
	return normalizeMediaMime(contentTypeHeader, "image");
}

/**
 * Normaliza e valida um Content-Type de mídia raster/vídeo/áudio suportado.
 * @param {string} contentTypeHeader
 * @param {"image"|"video"|"audio"} [kind]
 * @returns {string|null}
 */
function normalizeMediaMime(contentTypeHeader, kind = "image") {
	if (typeof contentTypeHeader !== "string" || !contentTypeHeader.trim()) {
		return null;
	}
	let raw = contentTypeHeader.split(";")[0].trim().toLowerCase();
	if (raw === "image/jpg") raw = "image/jpeg";
	if (raw === "audio/mp3" || raw === "audio/x-mpeg") raw = "audio/mpeg";
	if (raw === "audio/x-wav") raw = "audio/wav";
	const allowed =
		kind === "video"
			? ALLOWED_VIDEO_MIMES
			: kind === "audio"
				? ALLOWED_AUDIO_MIMES
				: ALLOWED_IMAGE_MIMES;
	return allowed.has(raw) ? raw : null;
}

/**
 * Extrai nome de arquivo seguro a partir da URL e do mimetype.
 * @param {string} urlString
 * @param {string} mimetype
 * @returns {string}
 */
function extractSafeFilename(urlString, mimetype) {
	const ext = mime.extension(mimetype) || "png";
	try {
		const pathname = new URL(urlString).pathname || "";
		const base = path.basename(pathname).replace(/[^A-Za-z0-9._-]/g, "");
		if (base && base !== "." && base !== "..") {
			if (/\.[A-Za-z0-9]{2,5}$/.test(base)) {
				return base.slice(0, 80);
			}
			return `${base.slice(0, 70)}.${ext}`;
		}
	} catch {
		// fallback abaixo
	}
	return `api_image.${ext}`;
}

function normalizeAxiosError(err) {
	if (err instanceof SafeHttpError) return err;
	if (err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT") {
		return new SafeHttpError("TIMEOUT", "Tempo limite excedido na requisição");
	}
	if (
		err?.code === "ERR_BAD_RESPONSE" &&
		typeof err?.message === "string" &&
		/maxContentLength|maxBodyLength/i.test(err.message)
	) {
		return new SafeHttpError("IMAGE_TOO_LARGE", "Conteúdo excede o tamanho máximo permitido");
	}
	if (err?.response?.status >= 400) {
		return new SafeHttpError("HTTP_ERROR", `HTTP ${err.response.status}`);
	}
	return err;
}

function stripSensitiveHeaders(headers) {
	const clean = Object.create(null);
	if (!headers || typeof headers !== "object") return clean;
	for (const [k, v] of Object.entries(headers)) {
		if (!SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) {
			clean[k] = v;
		}
	}
	return clean;
}

function getHeaderCaseInsensitive(headers, name) {
	if (!headers || typeof headers !== "object") return undefined;
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target) return v;
	}
	return undefined;
}

/**
 * Executa requisição HTTP via axios.get/axios.post com validação SSRF em URL inicial,
 * DNS lookup e redirects manuais.
 */
async function safeAxiosRequest({
	method = "GET",
	url,
	data,
	headers = {},
	timeout = DEFAULT_TIMEOUT_MS,
	responseType,
	maxContentLength = MAX_API_BODY_BYTES,
	maxRedirects = MAX_REDIRECTS,
	lookup = defaultSafeDnsLookup
}) {
	let currentMethod = String(method || "GET").toUpperCase();
	let currentUrl = validatePublicUrl(url).toString();
	let currentData = data;
	let currentHeaders = { ...headers };

	for (let hop = 0; hop <= maxRedirects; hop++) {
		const config = {
			headers: currentHeaders,
			timeout,
			proxy: false,
			maxRedirects: 0,
			maxContentLength,
			maxBodyLength: maxContentLength,
			lookup,
			validateStatus: (status) => status >= 200 && status < 400
		};
		if (responseType) {
			config.responseType = responseType;
		}

		let response;
		try {
			if (currentMethod === "POST") {
				response = await axios.post(currentUrl, currentData, config);
			} else {
				response = await axios.get(currentUrl, config);
			}
		} catch (err) {
			throw normalizeAxiosError(err);
		}

		const status = response?.status;
		if (status && REDIRECT_STATUSES.has(status)) {
			if (hop >= maxRedirects) {
				throw new SafeHttpError("REDIRECT_LIMIT", "Limite de redirecionamentos excedido");
			}
			const location = getHeaderCaseInsensitive(response.headers, "location");
			if (!location || typeof location !== "string") {
				throw new SafeHttpError("HTTP_ERROR", "Redirecionamento sem cabeçalho Location");
			}

			let nextUrlObj;
			try {
				nextUrlObj = new URL(location, currentUrl);
			} catch {
				throw new SafeHttpError("INVALID_URL", "URL de redirecionamento inválida");
			}
			const validatedNext = validatePublicUrl(nextUrlObj.toString());

			if (validatedNext.origin !== new URL(currentUrl).origin) {
				currentHeaders = stripSensitiveHeaders(currentHeaders);
			}

			if (currentMethod === "POST" && (status === 301 || status === 302 || status === 303)) {
				currentMethod = "GET";
				currentData = undefined;
				for (const key of Object.keys(currentHeaders)) {
					if (key.toLowerCase() === "content-type" || key.toLowerCase() === "content-length") {
						delete currentHeaders[key];
					}
				}
			}

			currentUrl = validatedNext.toString();
			continue;
		}

		if (status && status >= 400) {
			throw new SafeHttpError("HTTP_ERROR", `HTTP ${status}`);
		}

		return { response, finalUrl: currentUrl };
	}

	throw new SafeHttpError("REDIRECT_LIMIT", "Limite de redirecionamentos excedido");
}

function toBuffer(data) {
	if (Buffer.isBuffer(data)) return data;
	if (data instanceof ArrayBuffer) return Buffer.from(data);
	if (ArrayBuffer.isView(data)) {
		return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	}
	if (typeof data === "string") return Buffer.from(data, "utf8");
	return null;
}

function hasValidImageMagicBytes(buffer, mimetype) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
	switch (mimetype) {
		case "image/png":
			return (
				buffer.length >= 8 &&
				buffer[0] === 0x89 &&
				buffer[1] === 0x50 &&
				buffer[2] === 0x4e &&
				buffer[3] === 0x47 &&
				buffer[4] === 0x0d &&
				buffer[5] === 0x0a &&
				buffer[6] === 0x1a &&
				buffer[7] === 0x0a
			);
		case "image/jpeg":
			return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
		case "image/gif":
			return (
				buffer.length >= 6 &&
				(buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
					buffer.subarray(0, 6).toString("ascii") === "GIF89a")
			);
		case "image/webp":
			return (
				buffer.length >= 12 &&
				buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
				buffer.subarray(8, 12).toString("ascii") === "WEBP"
			);
		case "image/bmp":
			return buffer[0] === 0x42 && buffer[1] === 0x4d;
		case "image/avif":
			return buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
		case "video/mp4":
			return buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
		case "video/webm":
			return (
				buffer.length >= 4 &&
				buffer[0] === 0x1a &&
				buffer[1] === 0x45 &&
				buffer[2] === 0xdf &&
				buffer[3] === 0xa3
			);
		case "audio/mpeg":
			return (
				(buffer.length >= 3 && buffer.subarray(0, 3).toString("ascii") === "ID3") ||
				(buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)
			);
		case "audio/ogg":
		case "audio/opus":
			return buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "OggS";
		case "audio/wav":
			return (
				buffer.length >= 12 &&
				buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
				buffer.subarray(8, 12).toString("ascii") === "WAVE"
			);
		default:
			return false;
	}
}

/**
 * Valida Content-Type, tamanho, assinatura de bytes e converte resposta para payload base64.
 */
function validateAndBuildMediaPayload(
	response,
	urlString,
	maxBytes = MAX_IMAGE_BYTES,
	kind = "image"
) {
	const contentType = getHeaderCaseInsensitive(response?.headers, "content-type");
	const mimetype = normalizeMediaMime(contentType, kind);
	if (!mimetype) {
		throw new SafeHttpError(
			"INVALID_CONTENT_TYPE",
			kind === "image"
				? "Resposta não é uma imagem suportada"
				: `Resposta não é uma mídia ${kind} suportada`
		);
	}

	const rawLength = getHeaderCaseInsensitive(response?.headers, "content-length");
	if (rawLength !== undefined) {
		const declaredBytes = Number(rawLength);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			throw new SafeHttpError("IMAGE_TOO_LARGE", "Mídia excede o tamanho máximo permitido");
		}
	}

	const buffer = toBuffer(response?.data);
	if (!buffer || buffer.length === 0) {
		throw new SafeHttpError("EMPTY_IMAGE", "Resposta de mídia vazia");
	}
	if (buffer.length > maxBytes) {
		throw new SafeHttpError("IMAGE_TOO_LARGE", "Mídia excede o tamanho máximo permitido");
	}
	if (!hasValidImageMagicBytes(buffer, mimetype)) {
		throw new SafeHttpError(
			"INVALID_CONTENT_TYPE",
			"Conteúdo binário não corresponde a uma mídia válida"
		);
	}

	return {
		buffer,
		base64: buffer.toString("base64"),
		mimetype,
		filename: extractSafeFilename(urlString, mimetype),
		size: buffer.length
	};
}

function validateAndBuildImagePayload(response, urlString, maxBytes = MAX_IMAGE_BYTES) {
	return validateAndBuildMediaPayload(response, urlString, maxBytes, "image");
}

/**
 * Baixa e valida uma mídia (imagem, vídeo ou áudio) a partir de uma URL (GET ou POST/FORM),
 * com proteção SSRF, validação de Content-Type, limite de tamanho, timeout e controle de redirects.
 */
async function fetchSafeMedia({
	method = "GET",
	url,
	data,
	headers = {},
	timeout = DEFAULT_TIMEOUT_MS,
	maxBytes = MAX_IMAGE_BYTES,
	maxRedirects = MAX_REDIRECTS,
	lookup = defaultSafeDnsLookup,
	allowPlainTextUrlRedirect = false,
	kind = "image"
}) {
	const { response, finalUrl } = await safeAxiosRequest({
		method,
		url,
		data,
		headers,
		timeout,
		responseType: "arraybuffer",
		maxContentLength: maxBytes,
		maxRedirects,
		lookup
	});

	if (allowPlainTextUrlRedirect) {
		const rawContentType = String(getHeaderCaseInsensitive(response?.headers, "content-type") || "")
			.split(";")[0]
			.trim()
			.toLowerCase();
		if (rawContentType === "text/plain") {
			const buf = toBuffer(response?.data);
			if (buf && buf.length > 0 && buf.length <= 2048) {
				const candidate = buf.toString("utf8").trim();
				if (/^https?:\/\/\S+$/i.test(candidate)) {
					return fetchSafeMedia({
						method: "GET",
						url: candidate,
						headers: {},
						timeout,
						maxBytes,
						maxRedirects,
						lookup,
						allowPlainTextUrlRedirect: false,
						kind
					});
				}
			}
		}
	}

	return validateAndBuildMediaPayload(response, finalUrl, maxBytes, kind);
}

async function fetchSafeImage(options) {
	return fetchSafeMedia({ ...options, kind: "image" });
}

module.exports = {
	DEFAULT_TIMEOUT_MS,
	MAX_REDIRECTS,
	MAX_API_BODY_BYTES,
	MAX_IMAGE_BYTES,
	ALLOWED_IMAGE_MIMES,
	ALLOWED_VIDEO_MIMES,
	ALLOWED_AUDIO_MIMES,
	SafeHttpError,
	isPrivateOrReservedIpv4,
	isPrivateOrReservedIpv6,
	isPrivateOrReservedIp,
	validatePublicUrl,
	createSafeDnsLookup,
	normalizeImageMime,
	normalizeMediaMime,
	extractSafeFilename,
	validateAndBuildImagePayload,
	validateAndBuildMediaPayload,
	safeAxiosRequest,
	fetchSafeImage,
	fetchSafeMedia
};
