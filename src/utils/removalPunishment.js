const isExempt = (bot) => Boolean(bot && (bot.vip || bot.privado));

function blocksRemovers(bot) {
	return typeof bot?.blockRemovedores === "boolean" ? bot.blockRemovedores : !isExempt(bot);
}

function removalPunishment(bot) {
	if (blocksRemovers(bot)) return "full";
	return isExempt(bot) ? "none" : "invites";
}

module.exports = { blocksRemovers, removalPunishment };
