/**
 * BlocksService.js
 *
 * Bloqueios do painel /admin → Bloqueios:
 * - bloqueio geral da Ravena (tabela `block_records` + enforcement em `local_blocks`);
 * - blocklist do WhatsApp por instância (snapshot em `instance_block_lists`,
 *   atualizado por refresh — a fonte é `GET /user/blocklist` da whatsgoapi);
 * - fluxo "bloquear tudo": grupos em comum + membros/admins capturados em
 *   `block_person_groups`/`block_group_members` antes de executar ações;
 * - auditoria append-only em `block_audit`.
 *
 * A camada de dados é um `repo` fino sobre os mappers do core.db
 * (`createBlocksRepo`), injetável em teste com um objeto em memória.
 */
"use strict";

const Logger = require("../utils/Logger");

/**
 * Normaliza um avatar para os dígitos do telefone.
 * Aceita "+55 55 9999-8888", "5555999999999", "55 9999@c.us",
 * "5511...@s.whatsapp.net" e LIDs "@lid". Devolve null se inválido.
 * @param {string} input
 * @returns {string|null}
 */
function normalizePhoneInput(input) {
	if (typeof input !== "string") return null;
	const head = input.split("@")[0];
	const digits = head.replace(/\D/g, "");
	if (digits.length < 10 || digits.length > 15) return null;
	return digits;
}

/**
 * Divide texto por vírgula/quebra de linha/ponto-e-vírgula, normaliza e dedupa
 * preservando a ordem.
 * @param {string} text
 * @returns {string[]}
 */
function parsePhoneList(text) {
	if (!text) return [];
	const seen = new Set();
	const out = [];
	for (const token of String(text).split(/[,;\n\r]+/)) {
		const digits = normalizePhoneInput(token);
		if (digits && !seen.has(digits)) {
			seen.add(digits);
			out.push(digits);
		}
	}
	return out;
}

/** Extrai os dígitos de um participante de grupo (id/JID/telefone/LID). */
function participantDigits(participant) {
	if (!participant || typeof participant !== "object") return null;
	const raw =
		participant.id?._serialized ||
		participant.id ||
		participant.JID ||
		participant.PhoneNumber ||
		participant.phoneNumber ||
		participant.LID ||
		participant.lid ||
		"";
	return normalizePhoneInput(String(raw));
}

function participantIsAdmin(participant) {
	return Boolean(
		participant &&
		(participant.isAdmin || participant.isSuperAdmin || participant.admin === "admin")
	);
}

/**
 * Repo sobre os mappers síncronos do core.db (mesmo padrão de CoreRepository).
 * @param {{ mappers: object }} database - instância de Database (this.mappers)
 */
function createBlocksRepo(database) {
	const mappers = database.mappers;
	const DB = "core";
	return {
		upsertRecord(number, { reason = null, source = "admin" } = {}, now = Date.now()) {
			const existing = mappers.get(DB, "SELECT * FROM block_records WHERE number = ?", [number]);
			if (existing) {
				mappers.run(
					DB,
					"UPDATE block_records SET reason = ?, source = ?, updated_at = ? WHERE number = ?",
					[reason, source, now, number]
				);
			} else {
				mappers.run(
					DB,
					"INSERT INTO block_records (number, reason, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
					[number, reason, source, now, now]
				);
			}
		},
		getRecord(number) {
			return mappers.get(DB, "SELECT * FROM block_records WHERE number = ?", [number]) || null;
		},
		setReason(number, reason, now = Date.now()) {
			const existing = mappers.get(DB, "SELECT * FROM block_records WHERE number = ?", [number]);
			if (!existing) return false;
			mappers.run(DB, "UPDATE block_records SET reason = ?, updated_at = ? WHERE number = ?", [
				reason,
				now,
				number
			]);
			return true;
		},
		deleteRecord(number) {
			mappers.run(DB, "DELETE FROM block_records WHERE number = ?", [number]);
		},
		listLocalBlocks() {
			try {
				return mappers.all(DB, "SELECT * FROM local_blocks") || [];
			} catch {
				return [];
			}
		},
		listRecords() {
			try {
				return mappers.all(DB, "SELECT * FROM block_records ORDER BY updated_at DESC") || [];
			} catch {
				return [];
			}
		},
		addAudit(
			{ action, number = null, instanceId = null, mode = null, reason = null, detail = null },
			now = Date.now()
		) {
			mappers.run(
				DB,
				"INSERT INTO block_audit (action, number, instance_id, mode, reason, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[action, number, instanceId, mode, reason, detail ? JSON.stringify(detail) : null, now]
			);
		},
		listAudit({ q = "", limit = 50, offset = 0 } = {}) {
			try {
				const escaped = String(q).replace(/[\\%_]/g, "\\$&");
				const like = `%${escaped}%`;
				const rows = q.trim()
					? mappers.all(
							DB,
							"SELECT * FROM block_audit WHERE number LIKE ? ESCAPE '\\' OR instance_id LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR reason LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ? OFFSET ?",
							[like, like, like, like, limit, offset]
						)
					: mappers.all(DB, "SELECT * FROM block_audit ORDER BY id DESC LIMIT ? OFFSET ?", [
							limit,
							offset
						]);
				return rows || [];
			} catch {
				return [];
			}
		},
		replaceInstanceList(instanceId, entries, now = Date.now()) {
			mappers.run(DB, "DELETE FROM instance_block_lists WHERE instance_id = ?", [instanceId]);
			for (const entry of entries) {
				mappers.run(
					DB,
					"INSERT OR REPLACE INTO instance_block_lists (instance_id, number, jid, synced_at) VALUES (?, ?, ?, ?)",
					[instanceId, entry.number, entry.jid || null, now]
				);
			}
		},
		listInstance(instanceId) {
			try {
				return (
					mappers.all(
						DB,
						"SELECT * FROM instance_block_lists WHERE instance_id = ? ORDER BY number",
						[instanceId]
					) || []
				);
			} catch {
				return [];
			}
		},
		latestSync(instanceId) {
			const row = mappers.get(
				DB,
				"SELECT MAX(synced_at) AS synced_at FROM instance_block_lists WHERE instance_id = ?",
				[instanceId]
			);
			return row && row.synced_at ? row.synced_at : null;
		},
		savePersonSnapshot(number, instanceId, groups, now = Date.now()) {
			mappers.run(DB, "DELETE FROM block_person_groups WHERE number = ? AND instance_id = ?", [
				number,
				instanceId
			]);
			mappers.run(DB, "DELETE FROM block_group_members WHERE number = ? AND instance_id = ?", [
				number,
				instanceId
			]);
			for (const group of groups) {
				mappers.run(
					DB,
					"INSERT OR REPLACE INTO block_person_groups (number, instance_id, group_jid, group_name, captured_at) VALUES (?, ?, ?, ?, ?)",
					[number, instanceId, group.groupId, group.name || null, now]
				);
				for (const member of group.members || []) {
					mappers.run(
						DB,
						"INSERT OR REPLACE INTO block_group_members (number, instance_id, group_jid, member_number, is_admin, captured_at) VALUES (?, ?, ?, ?, ?, ?)",
						[number, instanceId, group.groupId, member.number, member.isAdmin ? 1 : 0, now]
					);
				}
			}
		}
	};
}

class BlocksService {
	/**
	 * @param {object} deps
	 * @param {ReturnType<typeof createBlocksRepo>} deps.repo
	 * @param {() => Array} deps.getBots - bots vivos (api.bots)
	 * @param {() => Promise<Array>} deps.readBotsConfig - bots.json
	 * @param {(userId: string) => boolean} deps.isSuperAdmin
	 * @param {(number: string) => Promise<any>} deps.setGeneralBlock - addLocalBlock
	 * @param {(number: string) => Promise<any>} deps.clearGeneralBlock - removeLocalBlock
	 * @param {(number: string, reason?: string, addedBy?: string) => Promise<any>} deps.addKnownSpammer
	 * @param {(number: string) => Promise<any>} deps.removeKnownSpammer
	 */
	constructor(deps) {
		this.repo = deps.repo;
		this.getBots = deps.getBots || (() => []);
		this.readBotsConfig = deps.readBotsConfig || (async () => []);
		this.isSuperAdmin = deps.isSuperAdmin || (() => false);
		this.setGeneralBlock = deps.setGeneralBlock || (async () => {});
		this.clearGeneralBlock = deps.clearGeneralBlock || (async () => {});
		this.addKnownSpammer = deps.addKnownSpammer || (async () => {});
		this.removeKnownSpammer = deps.removeKnownSpammer || (async () => {});
		this.logger = deps.logger || new Logger("blocks-service");
	}

	/** Instâncias ordenadas: não-privadas primeiro, privadas por último. */
	async listInstances() {
		let configs = [];
		try {
			configs = await this.readBotsConfig();
		} catch (err) {
			this.logger.warn("[blocks] Erro lendo bots.json:", err.message);
		}
		const byNome = new Map(configs.map((c) => [c.nome, c]));
		const instances = (this.getBots() || []).map((bot) => {
			const cfg = byNome.get(bot.id) || {};
			const privado = Boolean(bot.privado ?? cfg.privado);
			return {
				id: bot.id,
				name: bot.nomeExibir || bot.id,
				privado,
				enabled: bot.enabled !== false && cfg.enabled !== false,
				online: Boolean(bot.client && typeof bot.client.getContactById === "function")
			};
		});
		instances.sort((a, b) => Number(a.privado) - Number(b.privado) || a.name.localeCompare(b.name));
		return instances;
	}

	findBot(instanceId) {
		return (this.getBots() || []).find((b) => b.id === instanceId) || null;
	}

	isProtected(number) {
		return (
			this.isSuperAdmin(number) ||
			this.isSuperAdmin(`${number}@c.us`) ||
			this.isSuperAdmin(`${number}@s.whatsapp.net`)
		);
	}

	/** Lista geral: block_records fundidos com local_blocks (bloqueios antigos sem registro). */
	listGeneral(q = "") {
		const byNumber = new Map();
		for (const row of this.repo.listLocalBlocks()) {
			byNumber.set(row.number, {
				number: row.number,
				reason: null,
				source: "legado",
				createdAt: row.timestamp || null,
				updatedAt: row.timestamp || null
			});
		}
		for (const row of this.repo.listRecords()) {
			byNumber.set(row.number, {
				number: row.number,
				reason: row.reason ?? null,
				source: row.source || "admin",
				createdAt: row.created_at || null,
				updatedAt: row.updated_at || null
			});
		}
		const digits = String(q || "").replace(/\D/g, "");
		return [...byNumber.values()]
			.filter((entry) => !digits || entry.number.includes(digits))
			.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
	}

	listAudit(params) {
		return this.repo.listAudit(params).map((row) => ({
			id: row.id,
			action: row.action,
			number: row.number,
			instanceId: row.instance_id,
			mode: row.mode,
			reason: row.reason,
			detail: row.detail ? safeJson(row.detail) : null,
			createdAt: row.created_at
		}));
	}

	async _blockOnInstance(
		bot,
		digits,
		{ mode = "normal", reason = null, auditAction = "block" } = {}
	) {
		try {
			const contact = await bot.client.getContactById(`${digits}@c.us`);
			await contact.block();
			this.repo.addAudit({ action: auditAction, number: digits, instanceId: bot.id, mode, reason });
			return { number: digits, instanceId: bot.id, ok: true };
		} catch (err) {
			this.repo.addAudit({
				action: auditAction,
				number: digits,
				instanceId: bot.id,
				mode,
				reason,
				detail: { error: err.message }
			});
			return { number: digits, instanceId: bot.id, ok: false, error: err.message };
		}
	}

	async _unblockOnInstance(bot, digits) {
		try {
			const contact = await bot.client.getContactById(`${digits}@c.us`);
			await contact.unblock();
			this.repo.addAudit({ action: "unblock", number: digits, instanceId: bot.id });
			return { number: digits, instanceId: bot.id, ok: true };
		} catch (err) {
			this.repo.addAudit({
				action: "unblock",
				number: digits,
				instanceId: bot.id,
				detail: { error: err.message }
			});
			return { number: digits, instanceId: bot.id, ok: false, error: err.message };
		}
	}

	async block({
		numbers,
		instanceIds = [],
		general = false,
		reason = null,
		mode = "normal",
		knownSpammer = false
	}) {
		const results = [];
		for (const digits of numbers) {
			if (this.isProtected(digits)) {
				results.push({ number: digits, ok: false, skipped: "superadmin" });
				continue;
			}
			if (knownSpammer) {
				try {
					await this.addKnownSpammer(digits, reason || "Manual", "admin-bloqueios");
					this.repo.addAudit({ action: "known_spammer", number: digits, mode, reason });
					results.push({ number: digits, ok: true, knownSpammer: true });
				} catch (err) {
					results.push({ number: digits, ok: false, error: err.message, knownSpammer: true });
				}
			}
			for (const instanceId of instanceIds) {
				const bot = this.findBot(instanceId);
				if (!bot || !bot.client) {
					results.push({ number: digits, instanceId, ok: false, error: "instancia indisponivel" });
					continue;
				}
				results.push(await this._blockOnInstance(bot, digits, { mode, reason }));
			}
			if (general) {
				try {
					await this.setGeneralBlock(digits);
					this.repo.upsertRecord(digits, { reason: reason || null, source: "admin" });
					this.repo.addAudit({ action: "block", number: digits, mode, reason });
					results.push({ number: digits, instanceId: null, ok: true, general: true });
				} catch (err) {
					results.push({
						number: digits,
						instanceId: null,
						ok: false,
						error: err.message,
						general: true
					});
				}
			}
		}
		return results;
	}

	async unblock({ numbers, instanceIds = [], general = false, knownSpammer = false }) {
		const results = [];
		for (const digits of numbers) {
			if (knownSpammer) {
				try {
					await this.removeKnownSpammer(digits);
					this.repo.addAudit({ action: "known_spammer_remove", number: digits });
					results.push({ number: digits, ok: true, knownSpammer: true });
				} catch (err) {
					results.push({ number: digits, ok: false, error: err.message, knownSpammer: true });
				}
			}
			for (const instanceId of instanceIds) {
				const bot = this.findBot(instanceId);
				if (!bot || !bot.client) {
					results.push({ number: digits, instanceId, ok: false, error: "instancia indisponivel" });
					continue;
				}
				results.push(await this._unblockOnInstance(bot, digits));
			}
			if (general) {
				try {
					await this.clearGeneralBlock(digits);
					this.repo.deleteRecord(digits);
					this.repo.addAudit({ action: "unblock", number: digits });
					results.push({ number: digits, instanceId: null, ok: true, general: true });
				} catch (err) {
					results.push({
						number: digits,
						instanceId: null,
						ok: false,
						error: err.message,
						general: true
					});
				}
			}
		}
		return results;
	}

	setReason(number, reason) {
		const normalized = reason || null;
		let updated = this.repo.setReason(number, normalized);
		if (!updated) {
			const isLegacy = this.repo.listLocalBlocks().some((row) => row.number === number);
			if (isLegacy) {
				this.repo.upsertRecord(number, { reason: normalized, source: "legado" });
				updated = true;
			}
		}
		if (updated) this.repo.addAudit({ action: "reason", number, reason: normalized });
		return updated;
	}

	/** Busca a blocklist viva da instância e substitui o snapshot salvo. */
	async refreshInstance(instanceId) {
		const bot = this.findBot(instanceId);
		if (!bot || !bot.apiClient || typeof bot.apiClient.get !== "function") {
			throw Object.assign(new Error("instância sem apiClient"), { status: 404 });
		}
		const blockList = await bot.apiClient.get("/user/blocklist");
		const jids = blockList?.data?.JIDs || blockList?.JIDs || [];
		const entries = [];
		const seen = new Set();
		for (const jid of jids) {
			const digits = normalizePhoneInput(String(jid));
			if (digits && !seen.has(digits)) {
				seen.add(digits);
				entries.push({ number: digits, jid: String(jid) });
			}
		}
		this.repo.replaceInstanceList(instanceId, entries);
		this.repo.addAudit({ action: "refresh", instanceId, detail: { count: entries.length } });
		return { instanceId, count: entries.length, syncedAt: Date.now(), entries };
	}

	listInstance(instanceId) {
		return {
			instanceId,
			syncedAt: this.repo.latestSync(instanceId),
			entries: this.repo
				.listInstance(instanceId)
				.map((row) => ({ number: row.number, jid: row.jid }))
		};
	}

	/**
	 * Fase 1 do "bloquear tudo": captura grupos em comum e membros por instância
	 * (sem executar ação) e grava o snapshot para consulta futura.
	 */
	async previewTudo({ number, instanceIds = [] }) {
		const preview = [];
		for (const instanceId of instanceIds) {
			const bot = this.findBot(instanceId);
			if (!bot || !bot.client) {
				preview.push({ instanceId, groups: [], error: "instancia indisponivel" });
				continue;
			}
			try {
				const contact = await bot.client.getContactById(`${number}@c.us`);
				const common = (await contact.getCommonGroups()) || [];
				const groups = [];
				for (const entry of common) {
					const groupId = typeof entry === "string" ? entry : entry.JID || entry.id || "";
					if (!groupId) continue;
					let name = null;
					let members = [];
					try {
						const chat = await bot.client.getChatById(groupId);
						name = chat?.name || null;
						members = (chat?.participants || [])
							.map((p) => ({ number: participantDigits(p), isAdmin: participantIsAdmin(p) }))
							.filter((m) => m.number && m.number !== number)
							.filter((m, i, arr) => arr.findIndex((x) => x.number === m.number) === i);
					} catch (err) {
						this.logger.warn(`[blocks] previewTudo grupo ${groupId}:`, err.message);
					}
					groups.push({ groupId, name, members });
				}
				this.repo.savePersonSnapshot(number, instanceId, groups);
				preview.push({ instanceId, groups });
			} catch (err) {
				preview.push({ instanceId, groups: [], error: err.message });
			}
		}
		return { number, instances: preview };
	}

	/**
	 * Fase 2 do "bloquear tudo": bloqueia a pessoa, sai dos grupos marcados e
	 * bloqueia os membros marcados (por instância e, se `general`, no geral).
	 * @param {{ number: string, general?: boolean, reason?: string|null,
	 *   groups: Array<{ instanceId: string, groupId: string, leave: boolean, memberNumbers: string[] }> }} input
	 */
	async confirmTudo({
		number,
		instanceIds: explicitInstanceIds = [],
		general = false,
		reason = null,
		knownSpammer = false,
		groups = []
	}) {
		const results = { number, blocked: [], leftGroups: [], blockedMembers: [], errors: [] };
		const instanceIds = [
			...new Set([...(explicitInstanceIds || []), ...groups.map((g) => g.instanceId)])
		];
		// A pessoa em si, nas instâncias do fluxo.
		const personResults = await this.block({
			numbers: [number],
			instanceIds,
			general,
			reason,
			mode: "tudo",
			knownSpammer
		});
		results.blocked = personResults;

		for (const group of groups) {
			const bot = this.findBot(group.instanceId);
			if (!bot || !bot.client) {
				results.errors.push({
					instanceId: group.instanceId,
					groupId: group.groupId,
					error: "instancia indisponivel"
				});
				continue;
			}
			if (group.leave) {
				try {
					await bot.client.leaveGroup(group.groupId);
					this.repo.addAudit({
						action: "leave_group",
						number,
						instanceId: group.instanceId,
						mode: "tudo",
						detail: { groupId: group.groupId }
					});
					results.leftGroups.push({ instanceId: group.instanceId, groupId: group.groupId });
				} catch (err) {
					results.errors.push({
						instanceId: group.instanceId,
						groupId: group.groupId,
						error: err.message
					});
				}
			}
			for (const member of group.memberNumbers || []) {
				if (this.isProtected(member)) continue;
				const res = await this._blockOnInstance(bot, member, {
					mode: "tudo",
					reason,
					auditAction: "block_member"
				});
				results.blockedMembers.push({ ...res, groupId: group.groupId });
				if (general) {
					try {
						await this.setGeneralBlock(member);
						this.repo.upsertRecord(member, { reason: reason || null, source: "admin" });
					} catch (err) {
						results.errors.push({
							instanceId: group.instanceId,
							groupId: group.groupId,
							number: member,
							error: err.message
						});
					}
				}
			}
		}
		return results;
	}
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

module.exports = {
	normalizePhoneInput,
	parsePhoneList,
	participantDigits,
	participantIsAdmin,
	createBlocksRepo,
	BlocksService
};
