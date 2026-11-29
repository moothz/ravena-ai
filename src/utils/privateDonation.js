/**
 * Doação marcada como privada pelo doador (#ravenaprivate, #ravenaprivada, #ravprivate...):
 * a mensagem não vai para os grupos públicos nem sai nas rotas públicas.
 * @param {unknown} message
 * @returns {boolean}
 */
function isPrivateDonationMessage(message) {
	return typeof message === "string" && /#\s*rav(?:ena)?\s*priva(?:da|te)/i.test(message);
}

module.exports = { isPrivateDonationMessage };
