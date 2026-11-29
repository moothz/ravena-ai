const CODE_RE = /^(?:[A-Za-z0-9]{6}|[A-Za-z0-9]{4}-?[A-Za-z0-9]{4})$/;

function pairingCode(value) {
	const code = typeof value === "string" ? value.trim() : "";
	return CODE_RE.test(code) ? code : "";
}

function sanitizePairing(data) {
	if (!data || typeof data !== "object") return data;
	const out = { ...data };
	for (const key of ["code", "pairingCode"]) {
		if (key in out) out[key] = pairingCode(out[key]);
	}
	return out;
}

module.exports = { pairingCode, sanitizePairing };
