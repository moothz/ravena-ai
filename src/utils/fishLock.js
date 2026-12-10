/**
 * Helpers de bloqueio de peixe (fishing_locked_rules / fishing_inventory.is_locked).
 *
 * O nome do peixe pode ser digitado com markdown do WhatsApp (*, _, ~, crase) ou com
 * espacos sobrando, e regras antigas foram gravadas exatamente como digitadas
 * (ex.: "*piracanjuba*"). Normalizar os dois lados antes de comparar evita que uma
 * regra exista mas o peixe continue vendavel.
 */
"use strict";

function normalizeFishName(name) {
	// Remove markdown do WhatsApp e espaços sobrando, mas preserva o casing original
	// (o nome volta para a mensagem de resposta e para a regra gravada).
	return String(name || "")
		.replace(/[*_`~]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * @param {{ name: string, weight: number }} fish peixe do inventario
 * @param {{ fish_name: string, weight: number | null }} rule regra de bloqueio
 * @returns {boolean} true quando a regra cobre o peixe
 */
function fishMatchesLockRule(fish, rule) {
	if (!fish || !rule) return false;
	if (
		normalizeFishName(fish.name).toLowerCase() !== normalizeFishName(rule.fish_name).toLowerCase()
	)
		return false;
	if (rule.weight === null || rule.weight === undefined) return true;
	return Math.abs(Number(fish.weight) - Number(rule.weight)) < 0.05;
}

function fishMatchesAnyLockRule(fish, rules) {
	return (rules || []).some((rule) => fishMatchesLockRule(fish, rule));
}

module.exports = { normalizeFishName, fishMatchesLockRule, fishMatchesAnyLockRule };
