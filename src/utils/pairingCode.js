const CODE_RE = /^([A-Za-z0-9]{4})-?([A-Za-z0-9]{4})$/;

function pairingCode(value) {
	const match = typeof value === "string" ? CODE_RE.exec(value.trim()) : null;
	return match ? `${match[1]}-${match[2]}` : "";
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
