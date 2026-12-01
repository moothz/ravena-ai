/**
 * Bot principal do WhatsApp, definido por MAIN_BOT_ID no .env. Tem prioridade sobre os bots vip
 * para anúncios, digest, doações e relatórios. Sem a variável, nenhum bot é o principal e a
 * escolha segue a regra dos vip.
 *
 * @param {Object} bot
 * @returns {boolean}
 */
function isMainBot(bot) {
	const mainBotId = process.env.MAIN_BOT_ID;
	return Boolean(mainBotId && bot && bot.id === mainBotId);
}

module.exports = { isMainBot };
