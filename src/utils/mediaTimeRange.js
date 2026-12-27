"use strict";

// Parse de intervalos de tempo para comandos de mídia.
//
// Formatos aceitos: `SS`, `M:SS` e `H:MM:SS` (segundos/minutos < 60 nas
// partes com `:`; inteiro puro = segundos). Semântica (feedback #179):
//   0 args        -> arquivo inteiro (null)
//   1 arg         -> do tempo informado até o final ({ start, duration: null })
//   2 args        -> segundo com `:` = fim absoluto; segundo numérico puro
//                    = duração em segundos a partir do início
//                    ("0:50 0:59" -> 50s..59s; "0:30 10" -> 30s..40s)

const TIME_TOKEN_RE = /^(\d+)(?::(\d{1,2}))?(?::(\d{1,2}))?$/;

/**
 * Converte um token de tempo em segundos.
 * @param {string} token
 * @returns {number|null} segundos ou null se inválido
 */
function parseTimeToken(token) {
	if (typeof token !== "string" || !token.trim()) return null;
	const match = TIME_TOKEN_RE.exec(token.trim());
	if (!match) return null;
	const parts = match
		.slice(1)
		.filter((p) => p !== undefined)
		.map(Number);
	// Cada parte além da primeira (segundos/minutos) precisa ser < 60.
	for (const part of parts.slice(1)) {
		if (part >= 60) return null;
	}
	return parts.reduce((acc, part) => acc * 60 + part, 0);
}

function isTimeToken(token) {
	return parseTimeToken(token) !== null;
}

function hasColonTime(token) {
	return typeof token === "string" && token.includes(":") && isTimeToken(token);
}

/**
 * Interpreta os args de um comando de recorte.
 * @param {string[]} args
 * @returns {{ok: true, range: null | {start: number, duration: number|null, end: number|null}} | {ok: false, error: string}}
 */
function parseTimeRangeArgs(args) {
	if (!Array.isArray(args) || args.length === 0) return { ok: true, range: null };
	if (args.length > 2) {
		return { ok: false, error: "Use no máximo 2 tempos: *!extractaudio <início> <fim|duração>*" };
	}

	const start = parseTimeToken(args[0]);
	if (start === null) {
		return {
			ok: false,
			error: `❌ Tempo inválido: "${args[0]}". Use SS, M:SS ou H:MM:SS (ex.: *1:00*, *72*, *0:50*).`
		};
	}

	if (args.length === 1) {
		return { ok: true, range: { start, duration: null, end: null } };
	}

	// Segundo arg com `:` = fim absoluto; numérico puro = duração (segundos).
	if (String(args[1]).includes(":")) {
		const end = parseTimeToken(args[1]);
		if (end === null) {
			return {
				ok: false,
				error: `❌ Tempo inválido: "${args[1]}". Use SS, M:SS ou H:MM:SS (ex.: *2:00*).`
			};
		}
		if (end <= start) {
			return { ok: false, error: "❌ O fim precisa ser maior que o início." };
		}
		return { ok: true, range: { start, duration: end - start, end } };
	}

	const duration = parseTimeToken(args[1]);
	if (duration === null) {
		return {
			ok: false,
			error: `❌ Tempo inválido: "${args[1]}". Use um fim (ex.: *2:00*) ou uma duração em segundos (ex.: *10*).`
		};
	}
	if (duration <= 0) {
		return { ok: false, error: "❌ A duração precisa ser maior que zero." };
	}
	return { ok: true, range: { start, duration, end: null } };
}

/**
 * Extrai 1–2 tokens de tempo (formato com `:`) do fim de `args`, para
 * comandos de busca/URL (`!yt`, `!sr`) onde um número puro pode ser parte
 * do termo buscado (ex.: ano). Devolve os args restantes e o intervalo.
 * @param {string[]} args
 * @returns {{rest: string[], range: null | {start: number, duration: number|null, end: number|null}, error?: string}}
 */
function extractTrailingTimeRange(args) {
	if (!Array.isArray(args) || args.length === 0) return { rest: args || [], range: null };

	let take = 0;
	if (hasColonTime(args[args.length - 1])) {
		take = 1;
		if (args.length >= 2 && hasColonTime(args[args.length - 2])) take = 2;
	}
	if (take === 0) return { rest: args, range: null };

	const parsed = parseTimeRangeArgs(args.slice(-take));
	if (!parsed.ok) {
		return { rest: args.slice(0, -take), range: null, error: parsed.error };
	}
	return { rest: args.slice(0, -take), range: parsed.range };
}

/**
 * Formata segundos como H:MM:SS (ou M:SS) para `--download-sections`.
 * @param {number} seconds
 * @returns {string}
 */
function formatTimeForSection(seconds) {
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/**
 * Resolve o intervalo contra a duração real do vídeo: fim ausente vira a
 * duração do vídeo e o fim é limitado à duração. Devolve null se o início
 * já está no fim ou além.
 * @param {{start: number, duration: number|null, end: number|null}} range
 * @param {number} totalDuration
 * @returns {{start: number, duration: number, end: number} | null}
 */
function resolveRangeAgainstDuration(range, totalDuration) {
	if (!range || !Number.isFinite(totalDuration) || totalDuration <= 0) return null;
	if (range.start >= totalDuration) return null;
	let rawEnd = totalDuration;
	if (range.end != null) {
		rawEnd = range.end;
	} else if (range.duration != null) {
		rawEnd = range.start + range.duration;
	}
	const end = Math.min(rawEnd, totalDuration);
	if (end <= range.start) return null;
	return { start: range.start, duration: end - range.start, end };
}

module.exports = {
	parseTimeToken,
	isTimeToken,
	parseTimeRangeArgs,
	extractTrailingTimeRange,
	formatTimeForSection,
	resolveRangeAgainstDuration
};
