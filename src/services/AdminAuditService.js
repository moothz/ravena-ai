"use strict";

const Logger = require("../utils/Logger");
const Database = require("../utils/Database");

// Registros de auditoria mais velhos que isso são apagados pelo purge diário.
const RETENTION_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ARGS_CHARS = 200;

/**
 * Auditoria de comandos de admin (gerenciamento `g-*` e super admin `sa-*`).
 *
 * Regra de ouro: gravar auditoria nunca pode quebrar o comando. Todos os
 * métodos públicos engolem os próprios erros e só logam.
 *
 * Banco próprio (`admin_audit.db`), com retenção de 60 dias por grupo:
 * o purge roda no startup e depois uma vez por dia.
 */
class AdminAuditService {
	/**
	 * @param {object} [database] - instância de Database (injetável para testes)
	 */
	constructor(database = null) {
		this.logger = new Logger("admin-audit");
		this.database = database ?? Database.getInstance();
		this.dbName = "admin_audit";

		this.database.getSQLiteDb(
			this.dbName,
			`
			CREATE TABLE IF NOT EXISTS admin_audit_log (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				timestamp INTEGER NOT NULL,
				bot_id TEXT,
				group_id TEXT,
				command TEXT NOT NULL,
				args TEXT,
				user_id TEXT NOT NULL,
				outcome TEXT NOT NULL,
				reject_reason TEXT,
				origin TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_admin_audit_group_time ON admin_audit_log (group_id, timestamp);
		`,
			true
		);

		this._startRetentionTimer();
	}

	static getInstance() {
		if (!AdminAuditService.instance) {
			AdminAuditService.instance = new AdminAuditService();
		}
		return AdminAuditService.instance;
	}

	_truncate(value, limit = MAX_ARGS_CHARS) {
		if (value === null || value === undefined) return "";
		const str = typeof value === "string" ? value : String(value);
		return str.length > limit ? `${str.slice(0, limit)}…` : str;
	}

	/**
	 * Registra uma tentativa de comando de admin (permitida ou bloqueada).
	 * @param {object} data
	 * @param {string} [data.botId]
	 * @param {string} [data.groupId]
	 * @param {string} data.command - nome do comando sem o prefixo `g-`/`sa-`
	 * @param {string} [data.args] - argumentos crus (truncados em 200 chars)
	 * @param {string} data.userId - autor da tentativa
	 * @param {"allowed"|"rejected"} data.outcome
	 * @param {string} [data.rejectReason] - motivo curto quando `outcome` é `rejected`
	 * @param {"group"|"pv"} [data.origin="group"] - onde o comando foi digitado
	 */
	async logAdminCommand(data) {
		try {
			const {
				botId = null,
				groupId = null,
				command,
				args,
				userId,
				outcome,
				rejectReason = null,
				origin = "group"
			} = data ?? {};

			if (!command || !userId || !outcome) return;

			await this.database.dbRun(
				this.dbName,
				`INSERT INTO admin_audit_log (timestamp, bot_id, group_id, command, args, user_id, outcome, reject_reason, origin)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					Date.now(),
					botId,
					groupId,
					this._truncate(command),
					this._truncate(args),
					userId,
					outcome,
					rejectReason,
					origin
				]
			);
		} catch (error) {
			this.logger.error("Erro ao registrar auditoria de comando admin:", error?.message ?? error);
		}
	}

	/**
	 * Últimos registros de auditoria, do mais recente para o mais antigo.
	 * @param {object} [filters]
	 * @param {string} [filters.groupId]
	 * @param {string} [filters.command]
	 * @param {string} [filters.userId]
	 * @param {number} [filters.limit=20]
	 * @returns {Promise<Array>}
	 */
	async getRecentLogs(filters = {}) {
		try {
			let sql = "SELECT * FROM admin_audit_log";
			const params = [];
			const conditions = [];

			if (filters.groupId) {
				conditions.push("group_id = ?");
				params.push(filters.groupId);
			}
			if (filters.command) {
				conditions.push("command = ?");
				params.push(filters.command);
			}
			if (filters.userId) {
				conditions.push("user_id = ?");
				params.push(filters.userId);
			}

			if (conditions.length > 0) {
				sql += " WHERE " + conditions.join(" AND ");
			}

			sql += " ORDER BY timestamp DESC LIMIT ?";
			params.push(Math.min(Math.max(parseInt(filters.limit, 10) || 20, 1), 100));

			return await this.database.dbAll(this.dbName, sql, params);
		} catch (error) {
			this.logger.error("Erro ao consultar auditoria de comandos admin:", error?.message ?? error);
			return [];
		}
	}

	/**
	 * Apaga registros com mais de RETENTION_DAYS dias.
	 * @returns {Promise<number>} registros apagados
	 */
	async pruneExpired() {
		try {
			const cutoff = Date.now() - RETENTION_DAYS * DAY_MS;
			const result = await this.database.dbRun(
				this.dbName,
				"DELETE FROM admin_audit_log WHERE timestamp < ?",
				[cutoff]
			);
			const changes = result?.changes ?? 0;
			if (changes > 0) {
				this.logger.debug(
					`Purge de auditoria: ${changes} registro(s) com mais de ${RETENTION_DAYS} dias apagados.`
				);
			}
			return changes;
		} catch (error) {
			this.logger.error("Erro no purge de auditoria:", error?.message ?? error);
			return 0;
		}
	}

	_startRetentionTimer() {
		// Purge no startup (fire-and-forget) e depois uma vez por dia.
		this.pruneExpired().catch(() => {});
		const timer = setInterval(() => {
			this.pruneExpired().catch(() => {});
		}, DAY_MS);
		if (typeof timer.unref === "function") timer.unref();
	}
}

module.exports = AdminAuditService;
module.exports.RETENTION_DAYS = RETENTION_DAYS;
