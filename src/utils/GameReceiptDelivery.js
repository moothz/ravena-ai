"use strict";
// Deliberately unforgeable through custom-command JSON or chat input. Use only after durable claim.
const MARKER = Symbol("ravena.game-receipt.delivery.v2");
const validReceipt = (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
const validBounded = (s) =>
	typeof s === "string" && s.length > 0 && s.length <= 512 && !/[\x00-\x1f\x7f]/.test(s);
function makeOptions(base, { receiptId, chatId, inboundId }) {
	if (
		!validReceipt(receiptId) ||
		!validBounded(chatId) ||
		!chatId.endsWith("@g.us") ||
		!validBounded(inboundId)
	)
		throw Error("GAME_RECEIPT_SCOPE_INVALID");
	return {
		...base,
		quotedMessageId: inboundId,
		linkPreview: false,
		skipDedup: false,
		[MARKER]: Object.freeze({ receiptId, chatId, inboundId })
	};
}
const meta = (options) => options?.[MARKER] ?? null;
function canSend(options, chatId) {
	const m = meta(options);
	return (
		!m ||
		(m.chatId === chatId && m.inboundId === options.quotedMessageId && options.skipDedup === false)
	);
}
function acceptance(result, chatId) {
	const id = result?.id?._serialized;
	const provider = result?._data?.data?.Info;
	if (
		result?.error ||
		result?.deduplicated ||
		!validBounded(id) ||
		/^(unknown|dedup_)/i.test(id) ||
		!provider ||
		provider.ID !== id ||
		(provider.Chat && provider.Chat !== chatId)
	)
		return null;
	// Evidence of adapter acceptance. This is NOT delivery/read proof.
	return id;
}
module.exports = { makeOptions, meta, canSend, acceptance };
