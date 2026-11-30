const Database = require("./Database");
const Logger = require("./Logger");

const SCHEMA = `
      CREATE TABLE IF NOT EXISTS tokens (
        token TEXT PRIMARY KEY,
        group_id TEXT,
        json_data TEXT
      );
      CREATE TABLE IF NOT EXISTS user_groups (
        user_key TEXT NOT NULL,
        group_id TEXT NOT NULL,
        group_name TEXT,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (user_key, group_id)
      );
    `;

class WebManagement {
	constructor() {
		this.logger = new Logger("web-management");
		this.database = Database.getInstance();
		this.DB_NAME = "web_management";

		// Initialize Database
		this.database.getSQLiteDb(this.DB_NAME, SCHEMA);

		// Cleanup expired tokens periodically (every hour)
		this.cleanupInterval = setInterval(() => this.cleanupExpiredTokens(), 60 * 60 * 1000);
		// Initial cleanup after a short delay
		setTimeout(() => this.cleanupExpiredTokens(), 5000);
	}

	async cleanupExpiredTokens() {
		try {
			const now = new Date().toISOString();
			const allTokens = await this.database.dbAll(
				this.DB_NAME,
				"SELECT token, json_data FROM tokens"
			);

			let deletedCount = 0;
			for (const row of allTokens) {
				const data = JSON.parse(row.json_data);
				if (data.expiresAt && data.expiresAt < now) {
					await this.database.dbRun(this.DB_NAME, "DELETE FROM tokens WHERE token = ?", [
						row.token
					]);
					deletedCount++;
				}
			}

			if (deletedCount > 0) {
				this.logger.info(`Cleaned up ${deletedCount} expired tokens.`);
			}
		} catch (error) {
			this.logger.error("Error cleaning up expired tokens:", error);
		}
	}

	static getInstance() {
		if (!WebManagement.instance) {
			WebManagement.instance = new WebManagement();
		}
		return WebManagement.instance;
	}

	async getToken(token) {
		try {
			const row = await this.database.dbGet(
				this.DB_NAME,
				"SELECT json_data FROM tokens WHERE token = ?",
				[token]
			);
			return row ? JSON.parse(row.json_data) : null;
		} catch (error) {
			this.logger.error("Error reading token:", error);
			return null;
		}
	}

	async saveToken(tokenData) {
		try {
			await this.database.dbRun(
				this.DB_NAME,
				"INSERT OR REPLACE INTO tokens (token, group_id, json_data) VALUES (?, ?, ?)",
				[tokenData.token, tokenData.groupId, JSON.stringify(tokenData)]
			);
			await this.recordUserGroup(tokenData.requestNumber, tokenData.groupId, tokenData.groupName);
			return true;
		} catch (error) {
			this.logger.error("Error saving token:", error);
			return false;
		}
	}

	/** Chave estável do usuário: só o número/ID antes de "@" ou ":". */
	static userKey(userId) {
		return String(userId || "")
			.split("@")[0]
			.split(":")[0]
			.trim();
	}

	/** Guarda que a pessoa abriu o painel desse grupo (alimenta "Meus grupos" no hub). */
	async recordUserGroup(userId, groupId, groupName) {
		const key = WebManagement.userKey(userId);
		if (!key || !groupId) return;
		try {
			await this.database.dbRun(
				this.DB_NAME,
				`INSERT INTO user_groups (user_key, group_id, group_name, last_used_at) VALUES (?, ?, ?, ?)
				 ON CONFLICT(user_key, group_id) DO UPDATE SET group_name = excluded.group_name, last_used_at = excluded.last_used_at`,
				[key, groupId, groupName || null, Date.now()]
			);
		} catch (error) {
			this.logger.error("Error recording user group:", error);
		}
	}

	/** Um registro por grupo (o uso mais recente entre as identidades da pessoa), do mais recente ao mais antigo. */
	async groupsForUsers(userIds, limit = -1) {
		const keys = [...new Set((userIds || []).map(WebManagement.userKey).filter(Boolean))];
		if (!keys.length) return [];
		// Com MAX() no SELECT, o SQLite tira group_name da mesma linha do maior last_used_at.
		return this.database.dbAll(
			this.DB_NAME,
			`SELECT group_id, group_name, MAX(last_used_at) AS last_used_at FROM user_groups
			 WHERE user_key IN (${keys.map(() => "?").join(",")})
			 GROUP BY group_id ORDER BY last_used_at DESC LIMIT ?`,
			[...keys, limit]
		);
	}
}

module.exports = WebManagement;
module.exports.SCHEMA = SCHEMA;
