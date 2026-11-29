/**
 * Limites do cooldown das interações automáticas (group.interact.cooldown), em minutos.
 * Valores antigos fora da faixa (ex.: 1 minuto) são corrigidos na leitura do banco
 * (GroupMapper.fromRow) e em toda escrita (comando, painel web).
 */
const MIN_INTERACT_COOLDOWN = 20;
const MAX_INTERACT_COOLDOWN = 720;
const DEFAULT_INTERACT_COOLDOWN = 30;

/**
 * Normaliza um cooldown para a faixa permitida.
 * @param {*} value - minutos (número ou string)
 * @returns {number}
 */
function clampInteractCooldown(value) {
	const n = parseInt(value, 10);
	if (!Number.isFinite(n)) return DEFAULT_INTERACT_COOLDOWN;
	return Math.min(MAX_INTERACT_COOLDOWN, Math.max(MIN_INTERACT_COOLDOWN, n));
}

module.exports = {
	MIN_INTERACT_COOLDOWN,
	MAX_INTERACT_COOLDOWN,
	DEFAULT_INTERACT_COOLDOWN,
	clampInteractCooldown
};
