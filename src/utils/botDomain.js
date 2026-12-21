/**
 * Endereço público da ravena (BOT_DOMAIN), sem barra no fim.
 * Sem a variável, cai no endereço local, como o DiscordBot já fazia.
 */
function botUrl() {
	return (process.env.BOT_DOMAIN || "http://localhost:5000").replace(/\/+$/, "");
}

/** Só o host, para texto (ex.: assinatura da figurinha). */
function botHost() {
	return botUrl().replace(/^https?:\/\//, "");
}

module.exports = { botUrl, botHost };
