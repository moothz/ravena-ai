const exemptByDefault = (bot) => Boolean(bot?.vip || bot?.privado);

function blocksRemovers(bot) {
	return typeof bot?.blockRemovedores === "boolean" ? bot.blockRemovedores : !exemptByDefault(bot);
}

function removalPunishment(bot) {
	if (blocksRemovers(bot)) return "full";
	return exemptByDefault(bot) ? "none" : "invites";
}

module.exports = { blocksRemovers, removalPunishment };
