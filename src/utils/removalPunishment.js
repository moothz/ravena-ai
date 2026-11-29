const isVip = (bot) => Boolean(bot?.vip);

function blocksRemovers(bot) {
	return typeof bot?.blockRemovedores === "boolean" ? bot.blockRemovedores : !isVip(bot);
}

function removalPunishment(bot) {
	if (blocksRemovers(bot)) return "full";
	return isVip(bot) ? "none" : "invites";
}

module.exports = { blocksRemovers, removalPunishment };
