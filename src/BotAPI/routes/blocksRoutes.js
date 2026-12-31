/**
 * blocksRoutes.js
 *
 * Painel /admin → Bloqueios (todas com authenticateBasic):
 * - GET    /api/admin/blocks                        lista geral (?q= dígitos)
 * - POST   /api/admin/blocks                        bloqueia normal { numbers, instanceIds, general, reason }
 * - POST   /api/admin/blocks/unblock                desbloqueia { numbers, instanceIds, general }
 * - DELETE /api/admin/blocks/:number                desbloqueia um (geral + instâncias do snapshot)
 * - PATCH  /api/admin/blocks/:number/reason         { reason } (vazio remove o motivo)
 * - GET    /api/admin/blocks/instances              instâncias (não-privadas primeiro)
 * - GET    /api/admin/blocks/:instanceId/list       snapshot salvo da instância
 * - POST   /api/admin/blocks/:instanceId/refresh    busca a blocklist viva e grava o snapshot
 * - POST   /api/admin/blocks/tudo/preview           grupos em comum + membros (sem executar)
 * - POST   /api/admin/blocks/tudo/confirm           executa saídas e bloqueios marcados
 * - GET    /api/admin/blocks/audit                  auditoria (?q=&limit=&offset=)
 */
"use strict";

const { requireSameOriginJson } = require("../middleware/security");
const {
	BlocksService,
	createBlocksRepo,
	normalizePhoneInput
} = require("../../services/BlocksService");
const { readBotsConfig } = require("../services/botsConfig");
const AdminUtils = require("../../utils/AdminUtils");
const telemetry = require("../../telemetry");

function registerBlocksRoutes(api, { service } = {}) {
	const read = [api.authenticateBasic, api.generalLimiter].filter(Boolean);
	const write = [api.authenticateBasic, api.strictLimiter, requireSameOriginJson].filter(Boolean);

	const blocksService =
		service ||
		new BlocksService({
			repo: createBlocksRepo(api.database),
			getBots: () => api.bots || [],
			readBotsConfig,
			isSuperAdmin: (id) => AdminUtils.getInstance().isSuperAdmin(id),
			setGeneralBlock: (number) => api.database.addLocalBlock(number),
			clearGeneralBlock: (number) => api.database.removeLocalBlock(number),
			addKnownSpammer: (number, reason, addedBy) =>
				api.database.addKnownSpammer(number, reason, addedBy),
			removeKnownSpammer: (number) => api.database.removeKnownSpammer(number),
			logger: api.logger
		});

	const reject = (res, reason, message, status = 400) => {
		telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason });
		return res.status(status).json({ status: "error", reason, message });
	};

	const parseNumbers = (body) => {
		const raw = Array.isArray(body?.numbers) ? body.numbers : [];
		const numbers = [];
		const seen = new Set();
		for (const item of raw) {
			const digits = normalizePhoneInput(String(item));
			if (digits && !seen.has(digits)) {
				seen.add(digits);
				numbers.push(digits);
			}
		}
		return numbers;
	};

	api.app.get("/api/admin/blocks", ...read, (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.json({ status: "ok", data: blocksService.listGeneral(req.query.q || "") });
	});

	api.app.get("/api/admin/blocks/instances", ...read, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.json({ status: "ok", data: await blocksService.listInstances() });
	});

	api.app.get("/api/admin/blocks/audit", ...read, (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.json({
			status: "ok",
			data: blocksService.listAudit({
				q: req.query.q || "",
				limit: Math.min(Number(req.query.limit) || 50, 200),
				offset: Math.max(Number(req.query.offset) || 0, 0)
			})
		});
	});

	api.app.post("/api/admin/blocks", ...write, async (req, res) => {
		const numbers = parseNumbers(req.body);
		if (!numbers.length)
			return reject(res, "invalid_numbers", "Nenhum número válido (dígitos, com DDI).");
		const results = await telemetry.withSpan(
			"blocks block",
			{ attributes: { "ravena.blocks.count": numbers.length } },
			() =>
				blocksService.block({
					numbers,
					instanceIds: Array.isArray(req.body.instanceIds) ? req.body.instanceIds : [],
					general: Boolean(req.body.general),
					knownSpammer: Boolean(req.body.knownSpammer),
					reason:
						typeof req.body.reason === "string" && req.body.reason.trim()
							? req.body.reason.trim()
							: null
				})
		);
		res.json({ status: "ok", data: results });
	});

	api.app.post("/api/admin/blocks/unblock", ...write, async (req, res) => {
		const numbers = parseNumbers(req.body);
		if (!numbers.length)
			return reject(res, "invalid_numbers", "Nenhum número válido (dígitos, com DDI).");
		const results = await telemetry.withSpan("blocks unblock", () =>
			blocksService.unblock({
				numbers,
				instanceIds: Array.isArray(req.body.instanceIds) ? req.body.instanceIds : [],
				general: Boolean(req.body.general),
				knownSpammer: Boolean(req.body.knownSpammer)
			})
		);
		res.json({ status: "ok", data: results });
	});

	api.app.delete("/api/admin/blocks/:number", ...write, async (req, res) => {
		const digits = normalizePhoneInput(req.params.number);
		if (!digits) return reject(res, "invalid_numbers", "Número inválido.");
		const instanceIds = (await blocksService.listInstances())
			.filter((inst) =>
				blocksService.listInstance(inst.id).entries.some((e) => e.number === digits)
			)
			.map((inst) => inst.id);
		const results = await blocksService.unblock({ numbers: [digits], instanceIds, general: true });
		res.json({ status: "ok", data: results });
	});

	api.app.patch("/api/admin/blocks/:number/reason", ...write, (req, res) => {
		const digits = normalizePhoneInput(req.params.number);
		if (!digits) return reject(res, "invalid_numbers", "Número inválido.");
		if (typeof req.body?.reason !== "string")
			return reject(res, "invalid_reason", "Motivo ausente.");
		const updated = blocksService.setReason(digits, req.body.reason.trim() || null);
		if (!updated) return reject(res, "not_found", "Bloqueio geral não encontrado.", 404);
		res.json({ status: "ok", data: { number: digits, reason: req.body.reason.trim() || null } });
	});

	api.app.get("/api/admin/blocks/:instanceId/list", ...read, (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		res.json({ status: "ok", data: blocksService.listInstance(req.params.instanceId) });
	});

	api.app.post("/api/admin/blocks/:instanceId/refresh", ...write, async (req, res) => {
		try {
			const data = await telemetry.withSpan("blocks refresh", () =>
				blocksService.refreshInstance(req.params.instanceId)
			);
			res.json({ status: "ok", data });
		} catch (err) {
			res.status(err.status || 500).json({ status: "error", message: err.message });
		}
	});

	api.app.post("/api/admin/blocks/tudo/preview", ...write, async (req, res) => {
		const digits = normalizePhoneInput(String(req.body?.number || ""));
		if (!digits) return reject(res, "invalid_numbers", "Número inválido.");
		const data = await telemetry.withSpan("blocks tudo.preview", () =>
			blocksService.previewTudo({
				number: digits,
				instanceIds: Array.isArray(req.body.instanceIds) ? req.body.instanceIds : []
			})
		);
		res.json({ status: "ok", data });
	});

	api.app.post("/api/admin/blocks/tudo/confirm", ...write, async (req, res) => {
		const digits = normalizePhoneInput(String(req.body?.number || ""));
		if (!digits) return reject(res, "invalid_numbers", "Número inválido.");
		const groups = (Array.isArray(req.body.groups) ? req.body.groups : [])
			.filter((g) => g && g.instanceId && g.groupId)
			.map((g) => ({
				instanceId: g.instanceId,
				groupId: String(g.groupId),
				leave: Boolean(g.leave),
				memberNumbers: (Array.isArray(g.memberNumbers) ? g.memberNumbers : [])
					.map((m) => normalizePhoneInput(String(m)))
					.filter(Boolean)
			}));
		const instanceIds = (Array.isArray(req.body.instanceIds) ? req.body.instanceIds : [])
			.map((id) => String(id || "").trim())
			.filter(Boolean);
		const data = await telemetry.withSpan("blocks tudo.confirm", () =>
			blocksService.confirmTudo({
				number: digits,
				instanceIds,
				general: Boolean(req.body.general),
				knownSpammer: Boolean(req.body.knownSpammer),
				reason:
					typeof req.body.reason === "string" && req.body.reason.trim()
						? req.body.reason.trim()
						: null,
				groups
			})
		);
		res.json({ status: "ok", data });
	});

	return { service: blocksService };
}

module.exports = { registerBlocksRoutes };
