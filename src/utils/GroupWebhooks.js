const WEBHOOK_BOUNDS = Object.freeze({
	maxWebhooks: 10,
	maxNameLength: 50,
	maxHeaderNameLength: 100,
	maxHeaderValueLength: 500,
	maxTemplateLength: 4000
});

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const text = (value) => (typeof value === "string" ? value.trim() : "");

function validateGroupWebhooks(list) {
	if (!Array.isArray(list)) return { valid: false, error: "A lista de webhooks é inválida." };
	if (list.length > WEBHOOK_BOUNDS.maxWebhooks)
		return { valid: false, error: `O grupo pode ter até ${WEBHOOK_BOUNDS.maxWebhooks} webhooks.` };

	const webhooks = [];
	const names = new Set();
	for (const item of list) {
		const name = text(item?.name);
		const headerName = text(item?.header?.name);
		const headerValue = text(item?.header?.value);
		const template = text(item?.template);
		if (!name || name.length > WEBHOOK_BOUNDS.maxNameLength)
			return {
				valid: false,
				error: `O nome do webhook vai de 1 a ${WEBHOOK_BOUNDS.maxNameLength} letras.`
			};
		if (names.has(name)) return { valid: false, error: `Já existe um webhook chamado ${name}.` };
		if (!HEADER_NAME.test(headerName) || headerName.length > WEBHOOK_BOUNDS.maxHeaderNameLength)
			return {
				valid: false,
				error: `O cabeçalho do webhook ${name} precisa de um nome sem espaços nem acentos.`
			};
		if (!headerValue || headerValue.length > WEBHOOK_BOUNDS.maxHeaderValueLength)
			return {
				valid: false,
				error: `O valor secreto do webhook ${name} vai de 1 a ${WEBHOOK_BOUNDS.maxHeaderValueLength} letras.`
			};
		if (!template || template.length > WEBHOOK_BOUNDS.maxTemplateLength)
			return {
				valid: false,
				error: `A mensagem do webhook ${name} vai de 1 a ${WEBHOOK_BOUNDS.maxTemplateLength} letras.`
			};
		names.add(name);
		const webhook = {
			name,
			header: { name: headerName, value: headerValue },
			headerValue: item.headerValue === "include" ? "include" : "match",
			template
		};
		if (typeof item.botId === "string" && item.botId) webhook.botId = item.botId;
		if (Number.isFinite(item.createdAt)) webhook.createdAt = item.createdAt;
		webhooks.push(webhook);
	}
	return { valid: true, webhooks };
}

function groupWebhookUrl(botId, groupId) {
	const domain = text(process.env.GROUP_WEBHOOKS_DOMAIN).replace(/\/+$/, "");
	if (!process.env.GROUP_WEBHOOKS || !domain || !botId || !groupId) return null;
	return `${domain}/${botId}/${String(groupId).split("@")[0]}`;
}

module.exports = { WEBHOOK_BOUNDS, validateGroupWebhooks, groupWebhookUrl };
