const NICK_BOUNDS = Object.freeze({ maxNicks: 2000, maxNickLength: 20, maxIdLength: 100 });

const text = (value) => (typeof value === "string" ? value.trim() : "");

function validateGroupNicks(list) {
	if (!Array.isArray(list)) return { valid: false, error: "A lista de apelidos é inválida." };
	if (list.length > NICK_BOUNDS.maxNicks)
		return { valid: false, error: `O grupo pode ter até ${NICK_BOUNDS.maxNicks} apelidos.` };

	const byId = new Map();
	for (const item of list) {
		const numero = text(item?.numero);
		const apelido = text(item?.apelido).slice(0, NICK_BOUNDS.maxNickLength);
		if (!numero || numero.length > NICK_BOUNDS.maxIdLength)
			return { valid: false, error: "Um dos apelidos não tem o número da pessoa." };
		if (!apelido) continue;
		byId.set(numero, { ...item, numero, apelido });
	}
	return { valid: true, nicks: [...byId.values()] };
}

const warningKey = (w) => text(w?.numero) || text(w?.jid).split("@")[0];

function removeWarnings(list, numero) {
	const current = Array.isArray(list) ? list : [];
	if (numero === null) return { warnings: [], removed: current.length };
	const target = text(numero).split("@")[0];
	const warnings = current.filter((w) => warningKey(w) !== target);
	return { warnings, removed: current.length - warnings.length };
}

module.exports = { NICK_BOUNDS, validateGroupNicks, removeWarnings, warningKey };
