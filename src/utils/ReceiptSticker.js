"use strict";

const { createHash } = require("node:crypto");
const telemetry = require("../telemetry");
const GameReceiptDelivery = require("./GameReceiptDelivery");
const RECEIPT = Symbol("ravena.sticker-result.v1");
const SELECTOR = "@receipt-sticker-v1";
const DISABLED = "Pedido não enviado: apresentação de recibo não habilitada neste comando.";
const UNKNOWN =
	"Não foi possível confirmar o resultado. Consulte o histórico antes de tentar novamente.";
const receipt = (content, options = {}) => ({ [RECEIPT]: true, content, options });
const isResult = (value) => Boolean(value && value[RECEIPT] === true);
const hash = (data) => createHash("sha256").update(data).digest("hex");
const key = (x) => typeof x === "string" && /^[a-z0-9][a-z0-9. _-]{0,95}$/i.test(x);
const file = (x) =>
	typeof x === "string" && /^[a-z0-9][a-z0-9._-]{0,126}$/i.test(x) && !x.includes("..");
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);
const smallText = (x) => typeof x === "string" && x.trim() && x.length <= 3800;

// Purely opt-in. Trusted origin, group, command, filenames and digests are configured
// by the operator, never by the API or a chat member. FAIL CLOSED before the POST.
function selectRule(ctx, params, configJson) {
	if (
		!configJson ||
		ctx?.isEmbedded ||
		ctx?.command?.category === "stickers" ||
		ctx?.command?.replyInPvivate ||
		ctx?.command?.replyInPrivate ||
		ctx?.command?.sendAllResponses ||
		ctx?.command?.responses?.length !== 1 ||
		!Array.isArray(ctx?.command?.args) ||
		params.requestMethod !== "POST"
	)
		return;
	const u = new URL(params.requestUrl);
	if (u.protocol !== "https:" || u.username || u.password || u.hash) return;
	const scope = ctx.group?.id || ctx.message?.group || ctx.message?.author;
	const command = ctx.command.startsWith;
	const inbound = ctx.message?.origin?.id?._serialized;
	if (typeof inbound !== "string" || !inbound || inbound.length > 512 || !scope) return;
	const config = JSON.parse(configJson);
	const policy =
		Array.isArray(config) &&
		config.find(
			(p) =>
				p &&
				p.command === command &&
				p.scope === scope &&
				p.endpoint === u.origin + u.pathname &&
				p.enabled === true
		);
	if (!policy) return;
	// Does not send a phone number or a raw inbound message ID as the retry key.
	const requestId = hash(JSON.stringify(["v1", scope, command, inbound]));
	return { policy, scope, requestId, inbound };
}

async function run({ context, params, configJson, safeRequest, storage }) {
	let selected;
	try {
		selected = selectRule(context, params, configJson);
	} catch {
		/* disabled */
	}
	const rawScope =
		selected?.scope || context?.group?.id || context?.message?.group || context?.message?.author;
	return telemetry.withSpan(
		"receipt_sticker run",
		{
			attributes: {
				...(rawScope ? { "ravena.chat.id": telemetry.chatIdAttr(rawScope) } : {})
			}
		},
		async (span) => {
			const finish = (mode, result, rejectReason = null) => {
				telemetry.setAttrs(
					{
						"ravena.receipt_sticker.mode": mode,
						"app.outcome": rejectReason ? "rejected" : "ok",
						...(rejectReason ? { "app.reject.reason": rejectReason } : {})
					},
					span
				);
				return result;
			};

			if (!selected) return finish("disabled", receipt(DISABLED), "disabled");
			const { policy, scope, requestId, inbound } = selected;
			let body;
			try {
				const headers = { ...params.requestHeaders, "idempotency-key": requestId };
				// Fixed single request, no redirect/retry, and don't log IDs or bodies.
				const { response } = await safeRequest({
					method: "POST",
					url: params.requestUrl,
					data: params.requestData,
					headers,
					timeout: 4500,
					maxRedirects: 0,
					maxContentLength: 65536
				});
				body = typeof response?.data === "string" ? JSON.parse(response.data) : response?.data;
			} catch {
				return finish("unknown", receipt(UNKNOWN), "request_failed");
			}
			const state = body?.receipt;
			if (!state || state.requestId !== requestId || !smallText(body.texto)) {
				return finish("unknown", receipt(UNKNOWN), "invalid_receipt");
			}
			if (["acknowledged", "in_flight", "unknown"].includes(state.delivery)) {
				return finish("suppressed", { [RECEIPT]: true, suppress: true });
			}
			if (state.delivery !== "claim_granted") {
				return finish("unknown", receipt(UNKNOWN), "unexpected_delivery");
			}
			if (state.status === "rejected") {
				return finish("rejected", receipt(body.texto), "game_rejected");
			}
			if (state.status !== "committed" || !key(state.id)) {
				return finish("unknown", receipt(UNKNOWN), "uncommitted");
			}
			const attachDelivery = (opts = {}) => {
				if (!scope.endsWith("@g.us")) return opts;
				try {
					return GameReceiptDelivery.makeOptions(opts, {
						receiptId: hash(JSON.stringify(["v1", scope, state.id])),
						chatId: scope,
						inboundId: inbound
					});
				} catch {
					return opts;
				}
			};
			const fallback = receipt(body.texto, attachDelivery());
			// No caption guarantee for stickers. Only use media after independent text-history
			// and actual transport support have been verified for this particular installation.
			if (
				policy.stickerTransportVerified !== true ||
				policy.textHistoryVerified !== true ||
				body.presentation?.mode !== "sticker-sound" ||
				!key(body.presentation?.assetKey)
			) {
				return finish("text_fallback", fallback);
			}
			const asset = own(policy.assets, body.presentation.assetKey);
			if (
				!asset ||
				!file(asset.webp) ||
				!file(asset.opus) ||
				!/\.webp$/i.test(asset.webp) ||
				!/(?:\.opus|\.ogg)$/i.test(asset.opus) ||
				!/^[a-f0-9]{64}$/.test(asset.webpSha256) ||
				!/^[a-f0-9]{64}$/.test(asset.opusSha256)
			) {
				return finish("text_fallback", fallback);
			}
			try {
				const opts = { groupId: scope, category: "custom-commands" };
				const [w, o] = await Promise.all([
					storage.get(asset.webp, opts),
					storage.get(asset.opus, opts)
				]);
				const wb = w?.buffer,
					ob = o?.buffer;
				if (
					!Buffer.isBuffer(wb) ||
					wb.length < 12 ||
					wb.length > 500000 ||
					wb.toString("ascii", 0, 4) !== "RIFF" ||
					wb.toString("ascii", 8, 12) !== "WEBP" ||
					!Buffer.isBuffer(ob) ||
					ob.length < 32 ||
					ob.length > 256000 ||
					ob.toString("ascii", 0, 4) !== "OggS" ||
					!ob.subarray(0, 256).includes(Buffer.from("OpusHead")) ||
					hash(wb) !== asset.webpSha256 ||
					hash(ob) !== asset.opusSha256
				) {
					return finish("text_fallback", fallback);
				}
				return finish(
					"sticker_sound",
					receipt(
						{
							mimetype: "image/webp",
							data: wb.toString("base64"),
							filename: asset.webp,
							isMessageMedia: true
						},
						attachDelivery({
							sendMediaAsSticker: true,
							stickerAudio: {
								mimetype: "audio/ogg; codecs=opus",
								data: ob.toString("base64"),
								filename: asset.opus
							}
						})
					)
				);
			} catch {
				return finish("text_fallback", fallback);
			}
		}
	);
}

module.exports = { SELECTOR, isResult, run, unavailable: () => receipt(DISABLED) };
