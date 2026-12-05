/*
 * Regras puras da área Avisos & Textos (#/textos), sem DOM — testadas em
 * src/testing/test_admin_textos.js. A validação de novidades segue a de avisos de status
 * (instancias/modelo.js), com limite próprio de tamanho.
 */

export const NOVIDADE_MAX = 2000;

/** Atalhos de expiração da novidade (o padrão do produto é 7 dias). */
export const NOVIDADE_PRESETS = [
	{ hours: 72, label: "+3 dias" },
	{ hours: 168, label: "+1 semana (padrão)" },
	{ hours: 336, label: "+2 semanas" },
	{ hours: 720, label: "+30 dias" }
];

/**
 * Validação da novidade antes de publicar. Devolve { error, field } ou { expiresAt }.
 * @param {string} text
 * @param {string} expiryValue valor de <input type="datetime-local">
 * @param {number} [now]
 */
export function validateNovidade(text, expiryValue, now = Date.now()) {
	const clean = String(text || "").trim();
	if (!clean) return { error: "Digite o texto da novidade antes de salvar.", field: "text" };
	if (clean.length > NOVIDADE_MAX)
		return { error: `A novidade tem no máximo ${NOVIDADE_MAX} caracteres.`, field: "text" };
	if (!expiryValue) return { error: "Escolha a data e a hora de expiração.", field: "expires" };
	const ts = new Date(expiryValue).getTime();
	if (!Number.isFinite(ts) || ts <= now)
		return { error: "A expiração precisa ser depois de agora.", field: "expires" };
	return { expiresAt: ts };
}

/**
 * Estado de uma novidade para a lista: "ativa" ou "expirada".
 * @param {{ expiresAt?: unknown }} entry
 * @param {number} [now]
 */
export function novidadeState(entry, now = Date.now()) {
	return Number(entry?.expiresAt) > now ? "ativa" : "expirada";
}

/**
 * Abas de texto: um item por arquivo (ordenado pelo servidor), id estável para o subnav.
 * @param {Array<{name: string}>} files
 */
export function textoTabs(files) {
	return (Array.isArray(files) ? files : []).map((f) => ({
		id: `txt-${f.name}`,
		label: f.name,
		href: `#/textos/txt/${encodeURIComponent(f.name)}`
	}));
}
