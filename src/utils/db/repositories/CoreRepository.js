/**
 * CoreRepository.js
 *
 * Implements all core.db operations using the synchronous DatabaseMappers
 * (better-sqlite3). Each method preserves the exact same return type and
 * behaviour as the corresponding method in Database.js so no callers change.
 *
 * Database.js delegates to this class; it does not call it directly anywhere else.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const Logger = require("../../Logger");
const GroupMapper = require("../mappers/GroupMapper");
const CommandMapper = require("../mappers/CommandMapper");
const DonationMapper = require("../mappers/DonationMapper");
const PendingJoinMapper = require("../mappers/PendingJoinMapper");
const SoftBlockMapper = require("../mappers/SoftBlockMapper");
const LoadReportMapper = require("../mappers/LoadReportMapper");
const PhoneUtils = require("../../PhoneUtils");
const telemetry = require("../../../telemetry");

const BUSY_PAUSE_MS = 60_000;

const BOT_LIST_OR_NULL = `CASE WHEN json_valid(groups.bots_in_group)
	THEN CASE json_type(groups.bots_in_group) WHEN 'array' THEN groups.bots_in_group END
	END`;

const ADD_BOT_TO_GROUP = `UPDATE groups
	SET bots_in_group = json_insert(COALESCE(${BOT_LIST_OR_NULL}, '[]'), '$[#]', @botId)
	WHERE id = @groupId
		AND NOT EXISTS (SELECT 1 FROM json_each(${BOT_LIST_OR_NULL}) WHERE value = @botId)`;

const REMOVE_BOT_FROM_GROUP = `UPDATE groups
	SET bots_in_group = (
		SELECT json_group_array(value) FROM json_each(${BOT_LIST_OR_NULL}) WHERE value <> @botId
	)
	WHERE id = @groupId`;

class CoreRepository {
	/**
	 * @param {import('../DatabaseMappers')} mappers - DatabaseMappers instance
	 */
	constructor(mappers) {
		this.mappers = mappers;
		this.logger = new Logger("core-repository");

		/** core.db — groups, donations, pending_joins, soft_blocks, blocked_invites */
		this.DB = "core";
		/** custom_commands.db — dedicated file for group commands */
		this.CMD_DB = "custom_commands";
		/** load_reports.db — dedicated file for bot load reports */
		this.REPORTS_DB = "load_reports";

		this.botPresencePausedUntil = 0;

		this._initSchemas();
	}

	/** Ensure schema exists on first open for all databases */
	_initSchemas() {
		// core.db — groups, donations, pending_joins, soft_blocks, blocked_invites
		const coreTables = {
			groups: `CREATE TABLE IF NOT EXISTS groups (
				id TEXT PRIMARY KEY,
				name TEXT,
				titulo TEXT,
				descricao TEXT,
				regras TEXT,
				added_by TEXT,
				removed_by TEXT,
				prefix TEXT,
				custom_ignores_prefix INTEGER,
				invite_code TEXT,
				paused INTEGER,
				additional_admins TEXT,
				filters TEXT,
				twitch TEXT,
				kick TEXT,
				youtube TEXT,
				tiktok TEXT,
				bot_not_in_group TEXT,
				webhooks TEXT,
				greetings TEXT,
				farewells TEXT,
				interact TEXT,
				auto_translate_to TEXT,
				auto_stt INTEGER,
				ignored_numbers TEXT,
				ignored_users TEXT,
				muted_commands TEXT,
				muted_categories TEXT,
				command_limits TEXT,
				nicks TEXT,
				warnings TEXT,
				custom_ai_prompt TEXT,
				dinamic_personality INTEGER DEFAULT 1,
				notifica_grupo_fechado INTEGER DEFAULT 0,
				notifica_grupo_aberto INTEGER DEFAULT 0,
				banir_spammers INTEGER DEFAULT 0,
				spammer_whitelist TEXT,
				banned_users TEXT,
				minecraft_server TEXT,
				members TEXT,
				admins TEXT,
				bots_in_group TEXT,
				created_at INTEGER,
				updated_at INTEGER,
				json_data TEXT
			)`,
			donations: `CREATE TABLE IF NOT EXISTS donations (
				name TEXT PRIMARY KEY,
				valor REAL,
				numero TEXT,
				timestamp INTEGER,
				historico TEXT,
				json_data TEXT
			)`,
			pending_joins: `CREATE TABLE IF NOT EXISTS pending_joins (
				code TEXT PRIMARY KEY,
				author_id TEXT,
				author_name TEXT,
				timestamp INTEGER,
				json_data TEXT
			)`,
			soft_blocks: `CREATE TABLE IF NOT EXISTS soft_blocks (
				number TEXT PRIMARY KEY,
				block_invites INTEGER,
				json_data TEXT
			)`,
			blocked_invites: `CREATE TABLE IF NOT EXISTS blocked_invites (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				code TEXT,
				jid TEXT,
				timestamp INTEGER,
				json_data TEXT
			)`,
			local_blocks: `CREATE TABLE IF NOT EXISTS local_blocks (
				number TEXT PRIMARY KEY,
				timestamp INTEGER
			)`,
			block_records: `CREATE TABLE IF NOT EXISTS block_records (
				number TEXT PRIMARY KEY,
				reason TEXT,
				source TEXT,
				created_at INTEGER,
				updated_at INTEGER
			)`,
			block_audit: `CREATE TABLE IF NOT EXISTS block_audit (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				action TEXT,
				number TEXT,
				instance_id TEXT,
				mode TEXT,
				reason TEXT,
				detail TEXT,
				created_at INTEGER
			)`,
			instance_block_lists: `CREATE TABLE IF NOT EXISTS instance_block_lists (
				instance_id TEXT,
				number TEXT,
				jid TEXT,
				synced_at INTEGER,
				PRIMARY KEY (instance_id, number)
			)`,
			block_person_groups: `CREATE TABLE IF NOT EXISTS block_person_groups (
				number TEXT,
				instance_id TEXT,
				group_jid TEXT,
				group_name TEXT,
				captured_at INTEGER,
				PRIMARY KEY (number, instance_id, group_jid)
			)`,
			block_group_members: `CREATE TABLE IF NOT EXISTS block_group_members (
				number TEXT,
				instance_id TEXT,
				group_jid TEXT,
				member_number TEXT,
				is_admin INTEGER DEFAULT 0,
				captured_at INTEGER,
				PRIMARY KEY (number, instance_id, group_jid, member_number)
			)`,
			known_spammers: `CREATE TABLE IF NOT EXISTS known_spammers (
				number TEXT PRIMARY KEY,
				reason TEXT,
				added_by TEXT,
				timestamp INTEGER
			)`,
			global_ignored_users: `CREATE TABLE IF NOT EXISTS global_ignored_users (
				identifier TEXT PRIMARY KEY,
				user_id TEXT,
				group_jid TEXT,
				created_at INTEGER
			)`,
			invite_history: `CREATE TABLE IF NOT EXISTS invite_history (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				invite_code TEXT,
				group_jid TEXT,
				author_id TEXT,
				author_name TEXT,
				timestamp INTEGER,
				reason TEXT,
				json_data TEXT
			)`,
			group_membership_periods: `CREATE TABLE IF NOT EXISTS group_membership_periods (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				group_jid TEXT,
				group_name TEXT,
				join_timestamp INTEGER,
				leave_timestamp INTEGER,
				duration INTEGER,
				join_responsible TEXT,
				leave_responsible TEXT,
				bot_id TEXT,
				json_data TEXT
			)`,
			game_events: `CREATE TABLE IF NOT EXISTS game_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				game TEXT NOT NULL,
				type TEXT NOT NULL,
				value REAL NOT NULL,
				start_time INTEGER NOT NULL,
				end_time INTEGER NOT NULL,
				created_by TEXT,
				UNIQUE(game, type)
			)`,
			global_nicks: `CREATE TABLE IF NOT EXISTS global_nicks (
				user_id TEXT PRIMARY KEY,
				nickname TEXT NOT NULL,
				updated_at INTEGER
			)`
		};

		for (const [tableName, createSql] of Object.entries(coreTables)) {
			this.mappers.exec(this.DB, createSql);
			this._ensureTableSchema(this.DB, tableName, createSql);
		}
		try {
			this.mappers.exec(
				this.DB,
				"UPDATE groups SET dinamic_personality = 1 WHERE dinamic_personality IS NULL"
			);
		} catch (e) {}
		this._ensureUniqueGroupNames();
		this.mappers.exec(
			this.DB,
			"CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_name_nocase ON groups(name COLLATE NOCASE)"
		);

		// Create indexes for performance
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_invite_history_author ON invite_history(author_id)"
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_invite_history_code ON invite_history(invite_code)"
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_invite_history_jid ON invite_history(group_jid)"
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_group_periods_jid ON group_membership_periods(group_jid)"
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_global_ignored_user_id ON global_ignored_users(user_id)"
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_global_nicks_user_id ON global_nicks(user_id)"
		);
		this.mappers.exec(
			this.DB,
			`CREATE TABLE IF NOT EXISTS scheduled_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				start_time INTEGER NOT NULL,
				end_time INTEGER NOT NULL,
				start_grants TEXT NOT NULL DEFAULT '{}',
				ongoing_buffs TEXT NOT NULL DEFAULT '{}',
				message TEXT NOT NULL DEFAULT '',
				started_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_scheduled_events_times ON scheduled_events(start_time, end_time)"
		);
		this.mappers.exec(
			this.DB,
			`CREATE TABLE IF NOT EXISTS status_announcements (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				message TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				created_by TEXT DEFAULT 'admin'
			)`
		);
		this.mappers.exec(
			this.DB,
			"CREATE INDEX IF NOT EXISTS idx_status_announcements_expires ON status_announcements(expires_at)"
		);
		this._migrateLegacyGlobalNicks();
		this._loadGlobalIgnoredCache();

		// custom_commands.db
		this.mappers.exec(
			this.CMD_DB,
			`CREATE TABLE IF NOT EXISTS custom_commands (
				group_id    TEXT,
				trigger     TEXT,
				responses   TEXT,
				admin_only  INTEGER DEFAULT 0,
				active      INTEGER DEFAULT 1,
				deleted     INTEGER DEFAULT 0,
				count       INTEGER DEFAULT 0,
				last_used   INTEGER,
				created_by  TEXT,
				created_at  INTEGER,
				metadata    TEXT,
				json_data   TEXT,
				PRIMARY KEY (group_id, trigger)
			)`
		);
		this._ensureTableSchema(
			this.CMD_DB,
			"custom_commands",
			`(group_id TEXT, trigger TEXT, responses TEXT, admin_only INTEGER, active INTEGER, deleted INTEGER, count INTEGER, last_used INTEGER, created_by TEXT, created_at INTEGER, metadata TEXT, json_data TEXT)`
		);

		// Pastas de comandos personalizados (agrupamento de exibição no !cmd-grupo e no painel)
		this.mappers.exec(
			this.CMD_DB,
			`CREATE TABLE IF NOT EXISTS custom_command_folders (
				group_id   TEXT NOT NULL,
				name       TEXT NOT NULL,
				created_by TEXT,
				created_at INTEGER,
				PRIMARY KEY (group_id, name)
			)`
		);

		// load_reports.db
		this.mappers.exec(
			this.REPORTS_DB,
			`CREATE TABLE IF NOT EXISTS load_reports (
				id              INTEGER PRIMARY KEY AUTOINCREMENT,
				bot_id          TEXT,
				timestamp_start INTEGER,
				timestamp_end   INTEGER,
				duration        REAL,
				recv_private    INTEGER DEFAULT 0,
				recv_group      INTEGER DEFAULT 0,
				sent_private    INTEGER DEFAULT 0,
				sent_group      INTEGER DEFAULT 0,
				msgs_per_hour   REAL,
				resp_avg        REAL,
				resp_max        REAL,
				resp_count      INTEGER,
				json_data       TEXT
			)`
		);
		this._ensureTableSchema(
			this.REPORTS_DB,
			"load_reports",
			`(id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, timestamp_start INTEGER, timestamp_end INTEGER, duration REAL, recv_private INTEGER, recv_group INTEGER, sent_private INTEGER, sent_group INTEGER, msgs_per_hour REAL, resp_avg REAL, resp_max REAL, resp_count INTEGER, json_data TEXT)`
		);
		this.mappers.exec(
			this.REPORTS_DB,
			`CREATE INDEX IF NOT EXISTS idx_load_reports_end ON load_reports(timestamp_end);
			CREATE INDEX IF NOT EXISTS idx_load_reports_start ON load_reports(timestamp_start);
			CREATE INDEX IF NOT EXISTS idx_load_reports_bot ON load_reports(bot_id);`
		);
	}

	/**
	 * Renomeia registros legados com nomes repetidos antes de criar a restrição
	 * case-insensitive. O primeiro registro por ordem de criação mantém o nome.
	 */
	_ensureUniqueGroupNames() {
		const rows = this.mappers.all(
			this.DB,
			"SELECT id, name FROM groups WHERE name IS NOT NULL AND TRIM(name) != '' ORDER BY rowid"
		);
		const used = new Set();

		for (const row of rows) {
			const original = String(row.name).trim();
			const key = original.toLowerCase();
			if (!used.has(key)) {
				used.add(key);
				continue;
			}

			const suffixBase = original.replace(/\d+$/, "");
			let sequence = 1;
			let candidate;
			do {
				const suffix = String(sequence++);
				candidate = `${suffixBase.slice(0, 30 - suffix.length)}${suffix}`;
			} while (used.has(candidate.toLowerCase()));

			this.mappers.run(this.DB, "UPDATE groups SET name = ?, updated_at = ? WHERE id = ?", [
				candidate,
				Date.now(),
				row.id
			]);
			used.add(candidate.toLowerCase());
			this.logger.info(`Nome de grupo duplicado renomeado: ${original} -> ${candidate}`);
		}
	}

	/**
	 * Detect and add missing columns to an existing table (synchronous)
	 */
	_ensureTableSchema(dbName, tableName, schemaSql) {
		const columnMatches = schemaSql.match(/\(([\s\S]*)\)/);
		if (!columnMatches) return;

		// Remove table-level constraints like UNIQUE(...), PRIMARY KEY(...), FOREIGN KEY(...)
		const cleanedSql = columnMatches[1].replace(
			/\b(UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|CHECK|CONSTRAINT)\s*\([^)]*\)/gi,
			""
		);

		const columns = cleanedSql
			.split(",")
			.map((c) =>
				c
					.trim()
					.split(/\s+/)[0]
					.replace(/[^a-zA-Z0-9_]/g, "")
			)
			.filter((c) => c && !/^(PRIMARY|FOREIGN|CHECK|UNIQUE|CONSTRAINT)/i.test(c));

		try {
			const rows = this.mappers.all(dbName, `PRAGMA table_info(${tableName})`);
			const existingColumns = rows.map((r) => r.name);
			const missingColumns = columns.filter((c) => !existingColumns.includes(c));

			if (missingColumns.length > 0) {
				this.logger.info(
					`Adding missing columns to ${tableName} in ${dbName}: ${missingColumns.join(", ")}`
				);
				for (const col of missingColumns) {
					// Extract full column definition
					const colDefMatch = schemaSql.match(new RegExp(`${col}\\s+([^,)]+)`, "i"));
					const colDef = colDefMatch ? colDefMatch[1] : "TEXT";
					try {
						this.mappers.exec(dbName, `ALTER TABLE ${tableName} ADD COLUMN ${col} ${colDef}`);
					} catch (e) {
						this.logger.error(`Error adding column ${col} to ${tableName} in ${dbName}:`, e);
					}
				}
			}
		} catch (error) {
			this.logger.error(`Error in _ensureTableSchema for ${tableName} in ${dbName}:`, error);
		}
	}

	// ===========================================================================
	// Groups
	// ===========================================================================

	async getGroups() {
		try {
			const rows = this.mappers.all(this.DB, "SELECT * FROM groups");
			return rows.map(GroupMapper.fromRow);
		} catch (error) {
			this.logger.error("Error in getGroups:", error);
			return [];
		}
	}

	async getGroup(groupId) {
		try {
			const row = this.mappers.get(this.DB, "SELECT * FROM groups WHERE id = ?", [groupId]);
			return row ? GroupMapper.fromRow(row) : null;
		} catch (error) {
			this.logger.error("Error in getGroup:", error);
			return null;
		}
	}

	async getGroupByName(groupName) {
		try {
			const row = this.mappers.get(this.DB, "SELECT * FROM groups WHERE LOWER(name) = LOWER(?)", [
				groupName
			]);
			return row ? GroupMapper.fromRow(row) : null;
		} catch (error) {
			this.logger.error("Error in getGroupByName:", error);
			return null;
		}
	}

	async saveGroup(group) {
		try {
			const row = GroupMapper.toRow(group);
			// Keep json_data in sync as safety net until Phase 4
			const jsonData = JSON.stringify(group);

			this.mappers.run(
				this.DB,
				`INSERT INTO groups (
          id, name, titulo, descricao, regras, added_by, removed_by, prefix,
          custom_ignores_prefix, invite_code, paused, additional_admins,
          filters, twitch, kick, youtube, tiktok, bot_not_in_group, webhooks,
          greetings, farewells, interact, auto_translate_to, auto_stt,
          ignored_numbers, ignored_users, muted_commands, muted_categories, command_limits,
          nicks, warnings, custom_ai_prompt, dinamic_personality, notifica_grupo_fechado, notifica_grupo_aberto, banir_spammers, spammer_whitelist, banned_users, minecraft_server, members, admins, created_at, updated_at, json_data
        ) VALUES (
          @id, @name, @titulo, @descricao, @regras, @added_by, @removed_by, @prefix,
          @custom_ignores_prefix, @invite_code, @paused, @additional_admins,
          @filters, @twitch, @kick, @youtube, @tiktok, @bot_not_in_group, @webhooks,
          @greetings, @farewells, @interact, @auto_translate_to, @auto_stt,
          @ignored_numbers, @ignored_users, @muted_commands, @muted_categories, @command_limits,
          @nicks, @warnings, @custom_ai_prompt, @dinamic_personality, @notifica_grupo_fechado, @notifica_grupo_aberto, @banir_spammers, @spammer_whitelist, @banned_users, @minecraft_server, @members, @admins, @created_at, @updated_at, @json_data
        )
        ON CONFLICT(id) DO UPDATE SET
          name                  = excluded.name,
          titulo                = excluded.titulo,
          descricao             = excluded.descricao,
          regras                = excluded.regras,
          added_by              = excluded.added_by,
          removed_by            = excluded.removed_by,
          prefix                = excluded.prefix,
          custom_ignores_prefix = excluded.custom_ignores_prefix,
          invite_code           = excluded.invite_code,
          paused                = excluded.paused,
          additional_admins     = excluded.additional_admins,
          filters               = excluded.filters,
          twitch                = excluded.twitch,
          kick                  = excluded.kick,
          youtube               = excluded.youtube,
          tiktok                = excluded.tiktok,
          bot_not_in_group      = excluded.bot_not_in_group,
          webhooks              = excluded.webhooks,
          greetings             = excluded.greetings,
          farewells             = excluded.farewells,
          interact              = excluded.interact,
          auto_translate_to     = excluded.auto_translate_to,
          auto_stt              = excluded.auto_stt,
          ignored_numbers       = excluded.ignored_numbers,
          ignored_users         = excluded.ignored_users,
          muted_commands        = excluded.muted_commands,
          muted_categories      = excluded.muted_categories,
          command_limits        = excluded.command_limits,
          nicks                 = excluded.nicks,
          warnings              = excluded.warnings,
          custom_ai_prompt      = excluded.custom_ai_prompt,
          dinamic_personality   = excluded.dinamic_personality,
          notifica_grupo_fechado = excluded.notifica_grupo_fechado,
          notifica_grupo_aberto  = excluded.notifica_grupo_aberto,
          banir_spammers         = excluded.banir_spammers,
          spammer_whitelist      = excluded.spammer_whitelist,
          banned_users           = excluded.banned_users,
          minecraft_server       = excluded.minecraft_server,
          members               = excluded.members,
          admins                = excluded.admins,
          updated_at            = excluded.updated_at,
          json_data             = excluded.json_data`,
				{ ...row, json_data: jsonData }
			);
			return true;
		} catch (error) {
			this.logger.error("Error saving group:", error);
			return false;
		}
	}

	/**
	 * Persists only the `interact` field of a group (lightweight update).
	 * Used to save lastInteraction timestamp without writing the whole group.
	 * @param {string} groupId
	 * @param {Object} interact - The interact object to persist
	 */
	updateGroupInteract(groupId, interact) {
		try {
			this.mappers.run(this.DB, "UPDATE groups SET interact = ?, updated_at = ? WHERE id = ?", [
				JSON.stringify(interact),
				Date.now(),
				groupId
			]);
			return true;
		} catch (error) {
			this.logger.error("Error in updateGroupInteract:", error);
			return false;
		}
	}

	setBotInGroup(groupId, botId, present) {
		if (present && Date.now() < this.botPresencePausedUntil) return false;
		try {
			const known = this.mappers.get(
				this.DB,
				`SELECT 1 FROM groups, json_each(${BOT_LIST_OR_NULL}) AS bot WHERE groups.id = ? AND bot.value = ?`,
				[groupId, botId]
			);
			if (Boolean(known) === present) return false;

			return telemetry.withSpan(
				"group bots_in_group.update",
				{
					attributes: {
						"ravena.chat.id": telemetry.chatIdAttr(groupId),
						"ravena.bot.id": botId,
						"ravena.group.bot_present": present
					}
				},
				() =>
					this.mappers.run(this.DB, present ? ADD_BOT_TO_GROUP : REMOVE_BOT_FROM_GROUP, {
						groupId,
						botId
					}).changes > 0
			);
		} catch (error) {
			if (error.code === "SQLITE_BUSY") this.botPresencePausedUntil = Date.now() + BUSY_PAUSE_MS;
			this.logger.error("Error in setBotInGroup:", error);
			return false;
		}
	}

	getGroupIdsByBot() {
		const byBot = {};
		try {
			const rows = this.mappers.all(
				this.DB,
				`SELECT groups.id AS groupId, bot.value AS botId FROM groups, json_each(${BOT_LIST_OR_NULL}) AS bot`
			);
			for (const { groupId, botId } of rows) (byBot[botId] ??= []).push(groupId);
		} catch (error) {
			this.logger.error("Error in getGroupIdsByBot:", error);
		}
		return byBot;
	}

	// ===========================================================================
	// Custom Commands
	// ===========================================================================

	async getCustomCommands(groupId) {
		try {
			const rows = this.mappers.all(
				this.CMD_DB,
				"SELECT * FROM custom_commands WHERE group_id = ?",
				[groupId]
			);
			return rows.map(CommandMapper.fromRow);
		} catch (error) {
			this.logger.error("Error in getCustomCommands:", error);
			return [];
		}
	}

	async saveCustomCommand(groupId, command) {
		try {
			const row = CommandMapper.toRow(groupId, command);
			const jsonData = JSON.stringify(command);

			this.mappers.run(
				this.CMD_DB,
				`INSERT INTO custom_commands
          (group_id, trigger, responses, admin_only, active, deleted, count,
           last_used, created_by, created_at, metadata, json_data)
         VALUES
          (@group_id, @trigger, @responses, @admin_only, @active, @deleted, @count,
           @last_used, @created_by, @created_at, @metadata, @json_data)
         ON CONFLICT(group_id, trigger) DO UPDATE SET
          responses  = excluded.responses,
          admin_only = excluded.admin_only,
          active     = excluded.active,
          deleted    = excluded.deleted,
          count      = excluded.count,
          last_used  = excluded.last_used,
          metadata   = excluded.metadata,
          json_data  = excluded.json_data`,
				{ ...row, json_data: jsonData }
			);
			return true;
		} catch (error) {
			this.logger.error("Error saving custom command:", error);
			return false;
		}
	}

	async updateCustomCommand(groupId, command) {
		return this.saveCustomCommand(groupId, command);
	}

	async getCmdFolders(groupId) {
		try {
			const rows = this.mappers.all(
				this.CMD_DB,
				"SELECT name, created_by AS createdBy, created_at AS createdAt FROM custom_command_folders WHERE group_id = ? ORDER BY created_at ASC, name ASC",
				[groupId]
			);
			return rows ?? [];
		} catch (error) {
			this.logger.error("Error in getCmdFolders:", error);
			return [];
		}
	}

	async addCmdFolder(groupId, name, createdBy = null) {
		try {
			const result = this.mappers.run(
				this.CMD_DB,
				"INSERT OR IGNORE INTO custom_command_folders (group_id, name, created_by, created_at) VALUES (?, ?, ?, ?)",
				[groupId, name, createdBy, Date.now()]
			);
			return (result?.changes ?? 0) > 0;
		} catch (error) {
			this.logger.error("Error in addCmdFolder:", error);
			return false;
		}
	}

	async deleteCmdFolder(groupId, name) {
		try {
			const result = this.mappers.run(
				this.CMD_DB,
				"DELETE FROM custom_command_folders WHERE group_id = ? AND name = ?",
				[groupId, name]
			);
			return (result?.changes ?? 0) > 0;
		} catch (error) {
			this.logger.error("Error in deleteCmdFolder:", error);
			return false;
		}
	}

	async deleteCustomCommand(groupId, commandStart) {
		try {
			const row = this.mappers.get(
				this.CMD_DB,
				"SELECT * FROM custom_commands WHERE group_id = ? AND trigger = ?",
				[groupId, commandStart]
			);
			if (row) {
				const command = CommandMapper.fromRow(row);
				command.deleted = true;
				command.active = false;
				await this.saveCustomCommand(groupId, command);
				return true;
			}
			return false;
		} catch (error) {
			this.logger.error("Error deleting custom command:", error);
			return false;
		}
	}

	// ===========================================================================
	// Donations
	// ===========================================================================

	async getDonations() {
		try {
			const rows = this.mappers.all(this.DB, "SELECT * FROM donations");
			return rows.map(DonationMapper.fromRow);
		} catch (error) {
			this.logger.error("Error getting donations:", error);
			return [];
		}
	}

	async getDonorByName(name) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			return row ? DonationMapper.fromRow(row) : null;
		} catch (error) {
			this.logger.error("Error getting donor by name:", error);
			return null;
		}
	}

	getDonorByNumberSync(numero) {
		try {
			if (!numero) return null;
			const clean = PhoneUtils.cleanPhone(numero);
			if (!clean) return null;
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM donations WHERE numero IS NOT NULL AND numero != ''"
			);
			for (const r of rows) {
				const donor = DonationMapper.fromRow(r);
				const donorClean = PhoneUtils.cleanPhone(donor.numero);
				if (
					donorClean &&
					(donorClean === clean ||
						PhoneUtils.isSamePhone(donorClean, clean) ||
						donorClean.includes(clean) ||
						clean.includes(donorClean))
				) {
					return donor;
				}
			}
			return null;
		} catch (error) {
			this.logger.error("Error getting donor by number:", error);
			return null;
		}
	}

	async getDonorByNumber(numero) {
		return this.getDonorByNumberSync(numero);
	}

	async saveDonations(donations) {
		try {
			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				conn.prepare("DELETE FROM donations").run();
				const stmt = conn.prepare(
					"INSERT INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)"
				);
				for (const d of donations) {
					const row = DonationMapper.toRow(d);
					stmt.run({ ...row, json_data: JSON.stringify(d) });
				}
			});

			if (Array.isArray(donations)) {
				try {
					const MemoryService = require("../../../services/MemoryService");
					const ms = MemoryService.getInstance();
					for (const d of donations) {
						const num = d.numero || d.phone;
						if (num) {
							ms.syncDonor(d.name || d.nome, num);
						}
					}
				} catch (e) {}
			}

			return true;
		} catch (error) {
			this.logger.error("Error saving donations:", error);
			return false;
		}
	}

	async addDonation(name, amount, numero = undefined, message = "") {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);

			let donor;
			const now = Date.now();
			const historyEntry = { ts: now, valor: amount, msg: message || "" };
			let donationTotal;

			if (row) {
				donor = DonationMapper.fromRow(row);
				donor.valor += amount;
				donor.timestamp = now;
				if (!donor.historico) donor.historico = [];
				donor.historico.push(historyEntry);
				if (numero) donor.numero = numero;
				donationTotal = donor.valor;
			} else {
				donor = {
					nome: name,
					valor: amount,
					numero,
					timestamp: now,
					historico: [historyEntry]
				};
				donationTotal = amount;
			}

			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);

			if (numero) {
				try {
					const MemoryService = require("../../../services/MemoryService");
					MemoryService.getInstance().syncDonor(name, numero);
				} catch (e) {}
			}

			return donationTotal === 0 ? true : donationTotal;
		} catch (error) {
			this.logger.error("Error adding donation:", error);
			return false;
		}
	}

	async updateDonorNumber(name, numero) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.numero = numero;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);

			if (numero) {
				try {
					const MemoryService = require("../../../services/MemoryService");
					MemoryService.getInstance().syncDonor(name, numero);
				} catch (e) {}
			}

			return true;
		} catch (error) {
			this.logger.error("Error updating donor number:", error);
			return false;
		}
	}

	async updateDonorBonusProcessed(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found to update bonus processed`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.bonusesProcessedAmount = amount;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating donor bonus processed:", error);
			return false;
		}
	}

	async updateDonorZinthosProcessed(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found to update zinthos processed`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.zinthosProcessedAmount = amount;
			donor.runasProcessedAmount = amount;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating donor zinthos processed:", error);
			return false;
		}
	}

	async updateDonorRunasProcessed(name, amount) {
		return this.updateDonorZinthosProcessed(name, amount);
	}

	async updateDonorRollsProcessed(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found to update rolls processed`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.rollsProcessedAmount = amount;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating donor rolls processed:", error);
			return false;
		}
	}

	async updateDonorDailyMarryProcessed(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found to update daily marry processed`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.dailyMarryProcessedAmount = amount;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating donor daily marry processed:", error);
			return false;
		}
	}

	async updateDonorCosmeticsProcessed(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			if (!row) {
				this.logger.warn(`Donor "${name}" not found to update cosmetics processed`);
				return false;
			}
			const donor = DonationMapper.fromRow(row);
			donor.cosmeticsProcessedAmount = amount;
			const r = DonationMapper.toRow(donor);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
				{ ...r, json_data: JSON.stringify(donor) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating donor cosmetics processed:", error);
			return false;
		}
	}

	async updateDonationAmount(name, amount) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[name]
			);
			let donor;
			const now = Date.now();
			const historyEntry = { ts: now, valor: amount };

			if (!row) {
				if (amount > 0) {
					donor = { nome: name, valor: amount, timestamp: now, historico: [historyEntry] };
				} else {
					return false;
				}
			} else {
				donor = DonationMapper.fromRow(row);
				donor.valor += amount;
				donor.timestamp = now;
				if (!donor.historico) donor.historico = [];
				donor.historico.push(historyEntry);
			}

			if (donor.valor <= 0) {
				this.mappers.run(this.DB, "DELETE FROM donations WHERE name = ?", [donor.nome]);
				this.logger.warn(`Donor "${name}" removed.`);
			} else {
				const r = DonationMapper.toRow(donor);
				this.mappers.run(
					this.DB,
					"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)",
					{ ...r, json_data: JSON.stringify(donor) }
				);
			}
			return true;
		} catch (error) {
			this.logger.error("Error updating donation amount:", error);
			return false;
		}
	}

	async mergeDonors(targetName, sourceName) {
		try {
			const targetRow = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[targetName]
			);
			const sourceRow = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[sourceName]
			);
			if (!targetRow || !sourceRow) return false;

			const target = DonationMapper.fromRow(targetRow);
			const source = DonationMapper.fromRow(sourceRow);

			target.valor += source.valor;
			const srcHistory = source.historico || [];
			const tgtHistory = target.historico || [];
			target.historico = [...tgtHistory, ...srcHistory].sort((a, b) => a.ts - b.ts);
			if (!target.numero && source.numero) target.numero = source.numero;
			if (target.historico.length > 0) {
				target.timestamp = target.historico[target.historico.length - 1].ts;
			}

			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				conn.prepare("DELETE FROM donations WHERE name = ?").run(source.nome);
				const r = DonationMapper.toRow(target);
				conn
					.prepare(
						"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)"
					)
					.run({ ...r, json_data: JSON.stringify(target) });
			});
			return true;
		} catch (error) {
			this.logger.error("Error merging donors:", error);
			return false;
		}
	}

	async renameDonor(oldName, newName) {
		try {
			const sourceRow = this.mappers.get(
				this.DB,
				"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
				[oldName]
			);
			if (!sourceRow) {
				return {
					success: false,
					error: `Doador "${oldName}" não encontrado no banco de dados de doações.`
				};
			}

			const isSameCaseInsensitive = oldName.toLowerCase() === newName.toLowerCase();
			if (!isSameCaseInsensitive) {
				const targetRow = this.mappers.get(
					this.DB,
					"SELECT * FROM donations WHERE name = ? COLLATE NOCASE",
					[newName]
				);
				if (targetRow) {
					return {
						success: false,
						error: `Já existe um doador cadastrado com o nome "${newName}". Use !sa-mergeDonates para unir os dois se for o caso.`
					};
				}
			}

			const donor = DonationMapper.fromRow(sourceRow);
			donor.nome = newName;

			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				conn.prepare("DELETE FROM donations WHERE name = ? COLLATE NOCASE").run(oldName);
				const r = DonationMapper.toRow(donor);
				conn
					.prepare(
						"INSERT OR REPLACE INTO donations (name, valor, numero, timestamp, historico, json_data) VALUES (@name, @valor, @numero, @timestamp, @historico, @json_data)"
					)
					.run({ ...r, json_data: JSON.stringify(donor) });
			});

			if (donor.numero) {
				try {
					const MemoryService = require("../../../services/MemoryService");
					MemoryService.getInstance().syncDonor(newName, donor.numero);
				} catch (e) {}
			}

			return { success: true, donor };
		} catch (error) {
			this.logger.error("Error renaming donor:", error);
			return { success: false, error: "Erro interno no banco de dados ao renomear doador." };
		}
	}

	// ===========================================================================
	// Pending Joins
	// ===========================================================================

	async getPendingJoins() {
		try {
			const rows = this.mappers.all(this.DB, "SELECT * FROM pending_joins");
			return rows.map(PendingJoinMapper.fromRow);
		} catch (error) {
			this.logger.error("Error getting pending joins:", error);
			return [];
		}
	}

	async savePendingJoin(inviteCode, data) {
		try {
			const joinData = {
				code: inviteCode,
				authorId: data.authorId,
				authorName: data.authorName,
				groupJid: data.groupJid || null,
				timestamp: Date.now()
			};
			const row = PendingJoinMapper.toRow(joinData);
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO pending_joins (code, author_id, author_name, timestamp, json_data) VALUES (@code, @author_id, @author_name, @timestamp, @json_data)",
				{ ...row, json_data: JSON.stringify(joinData) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error saving pending join:", error);
			return false;
		}
	}

	async savePendingJoins(joins) {
		try {
			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				conn.prepare("DELETE FROM pending_joins").run();
				const stmt = conn.prepare(
					"INSERT INTO pending_joins (code, author_id, author_name, timestamp, json_data) VALUES (@code, @author_id, @author_name, @timestamp, @json_data)"
				);
				for (const j of joins) {
					const row = PendingJoinMapper.toRow(j);
					stmt.run({ ...row, json_data: JSON.stringify(j) });
				}
			});
			return true;
		} catch (error) {
			this.logger.error("Error saving pending joins:", error);
			return false;
		}
	}

	async removePendingJoin(inviteCode) {
		try {
			this.mappers.run(this.DB, "DELETE FROM pending_joins WHERE code = ?", [inviteCode]);
			return true;
		} catch (error) {
			this.logger.error("Error removing pending join:", error);
			return false;
		}
	}

	// ===========================================================================
	// Soft Blocks
	// ===========================================================================

	async getSoftblocks() {
		try {
			const rows = this.mappers.all(this.DB, "SELECT * FROM soft_blocks");
			return rows.map(SoftBlockMapper.fromRow);
		} catch (error) {
			this.logger.error("Error getting softblocks:", error);
			return [];
		}
	}

	async toggleUserInvites(phoneNumber, block) {
		try {
			if (block) {
				const user = { numero: phoneNumber, invites: true };
				const row = SoftBlockMapper.toRow(user);
				this.mappers.run(
					this.DB,
					"INSERT OR REPLACE INTO soft_blocks (number, block_invites, json_data) VALUES (@number, @block_invites, @json_data)",
					{ ...row, json_data: JSON.stringify(user) }
				);
			} else {
				this.mappers.run(this.DB, "DELETE FROM soft_blocks WHERE number = ?", [phoneNumber]);
			}
			return true;
		} catch (error) {
			this.logger.error("Error toggling user invites:", error);
			return false;
		}
	}

	async isUserInviteBlocked(phoneNumber) {
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT block_invites FROM soft_blocks WHERE number = ?",
				[phoneNumber]
			);
			return row ? !!row.block_invites : false;
		} catch (error) {
			this.logger.error("Error checking user invite block:", error);
			return false;
		}
	}

	// ===========================================================================
	// Blocked Invites
	// ===========================================================================

	async saveBlockedInvite(code, jid) {
		try {
			const existing = this.mappers.get(
				this.DB,
				"SELECT id FROM blocked_invites WHERE (code = ? AND code IS NOT NULL) OR (jid = ? AND jid IS NOT NULL)",
				[code, jid]
			);
			if (existing) {
				this.mappers.run(
					this.DB,
					"UPDATE blocked_invites SET code = COALESCE(?, code), jid = COALESCE(?, jid) WHERE id = ?",
					[code, jid, existing.id]
				);
			} else {
				this.mappers.run(
					this.DB,
					"INSERT INTO blocked_invites (code, jid, timestamp, json_data) VALUES (?, ?, ?, ?)",
					[code, jid, Date.now(), JSON.stringify({ timestamp: Date.now() })]
				);
			}
			return true;
		} catch (error) {
			this.logger.error("Error saving blocked invite:", error);
			return false;
		}
	}

	async isInviteBlocked(code, jid) {
		try {
			if (code) {
				const row = this.mappers.get(this.DB, "SELECT 1 FROM blocked_invites WHERE code = ?", [
					code
				]);
				if (row) return true;
			}
			if (jid) {
				const row = this.mappers.get(this.DB, "SELECT 1 FROM blocked_invites WHERE jid = ?", [jid]);
				if (row) return true;
			}
			return false;
		} catch (error) {
			this.logger.error("Error checking if invite is blocked:", error);
			return false;
		}
	}

	// ===========================================================================
	// Load Reports
	// ===========================================================================

	async getLoadReports(since = 0) {
		try {
			const rows = this.mappers.all(
				this.REPORTS_DB,
				"SELECT * FROM load_reports WHERE timestamp_end > ?",
				[since]
			);
			return rows.map(LoadReportMapper.fromRow);
		} catch (error) {
			this.logger.error("Error getting load reports:", error);
			return [];
		}
	}

	/**
	 * Obtém dados agregados de relatórios de carga para analytics
	 * @param {number} since - Timestamp inicial
	 * @returns {Promise<Array>} - Dados agregados por bot e dia
	 */
	async getAggregatedLoadReports(since = 0) {
		try {
			const sql = `
				SELECT 
					bot_id as botId,
					strftime('%Y-%m-%dT%H:00:00.000Z', datetime(timestamp_start/1000, 'unixepoch')) as hourKey,
					strftime('%Y-%m-%d', datetime(timestamp_start/1000, 'unixepoch')) as dateKey,
					strftime('%w', datetime(timestamp_start/1000, 'unixepoch')) as dayOfWeek,
					strftime('%d', datetime(timestamp_start/1000, 'unixepoch')) as dayOfMonth,
					SUM(recv_private + recv_group + sent_private + sent_group) as totalMessages
				FROM load_reports 
				WHERE timestamp_start > ?
				GROUP BY botId, hourKey
			`;
			return this.mappers.all(this.REPORTS_DB, sql, [since]);
		} catch (error) {
			this.logger.error("Error getting aggregated load reports:", error);
			return [];
		}
	}

	/**
	 * Arquiva relatórios antigos com mais de X dias para load_reports_archive.db
	 * Mantém o load_reports.db leve e preserva 100% dos dados históricos.
	 */
	async archiveOldLoadReports(retentionDays = 30) {
		try {
			const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
			const archivePath = path.join(
				this.mappers.databasePath,
				"sqlites",
				"load_reports_archive.db"
			);
			const conn = this.mappers.getConnection(this.REPORTS_DB);

			conn.exec(`
				ATTACH DATABASE '${archivePath}' AS archive;
				CREATE TABLE IF NOT EXISTS archive.load_reports (
					id              INTEGER PRIMARY KEY AUTOINCREMENT,
					bot_id          TEXT,
					timestamp_start INTEGER,
					timestamp_end   INTEGER,
					duration        REAL,
					recv_private    INTEGER DEFAULT 0,
					recv_group      INTEGER DEFAULT 0,
					sent_private    INTEGER DEFAULT 0,
					sent_group      INTEGER DEFAULT 0,
					msgs_per_hour   REAL,
					resp_avg        REAL,
					resp_max        REAL,
					resp_count      INTEGER,
					json_data       TEXT
				);
				CREATE INDEX IF NOT EXISTS archive.idx_archive_reports_end ON load_reports(timestamp_end);
				CREATE INDEX IF NOT EXISTS archive.idx_archive_reports_start ON load_reports(timestamp_start);

				INSERT INTO archive.load_reports (
					bot_id, timestamp_start, timestamp_end, duration,
					recv_private, recv_group, sent_private, sent_group,
					msgs_per_hour, resp_avg, resp_max, resp_count, json_data
				)
				SELECT 
					bot_id, timestamp_start, timestamp_end, duration,
					recv_private, recv_group, sent_private, sent_group,
					msgs_per_hour, resp_avg, resp_max, resp_count, json_data
				FROM main.load_reports
				WHERE timestamp_end < ${cutoff};

				DELETE FROM main.load_reports WHERE timestamp_end < ${cutoff};
				DETACH DATABASE archive;
			`);
			this.logger.info(
				`[load_reports] Arquivamento concluído com sucesso (> ${retentionDays} dias).`
			);
			return true;
		} catch (error) {
			this.logger.error("Erro ao arquivar relatórios antigos:", error);
			return false;
		}
	}

	/**
	 * Obtém o total de mensagens por bot desde um timestamp (padrão: últimos 3 dias)
	 * @param {number} [since] - Timestamp inicial em milissegundos (padrão: 3 dias atrás)
	 * @param {Object} [options]
	 * @param {boolean} [options.onlyGroup=false] - Se true, soma apenas mensagens de grupo
	 * @returns {Promise<Map<string, number>>} - Mapa botId -> total de mensagens
	 */
	async getBotsMessageTotals(since = Date.now() - 3 * 24 * 60 * 60 * 1000, options = {}) {
		try {
			const sumExpr = options.onlyGroup
				? "SUM(recv_group + sent_group)"
				: "SUM(recv_private + recv_group + sent_private + sent_group)";

			const rows = this.mappers.all(
				this.REPORTS_DB,
				`SELECT bot_id as botId, ${sumExpr} as totalMessages
				 FROM load_reports
				 WHERE timestamp_start > ?
				 GROUP BY bot_id`,
				[since]
			);
			const map = new Map();
			for (const r of rows) {
				map.set(r.botId, Number(r.totalMessages) || 0);
			}
			return map;
		} catch (error) {
			this.logger.error("Error getting bot message totals:", error);
			return new Map();
		}
	}

	/**
	 * Obtém o total de mensagens por bot desde um timestamp (ex: últimos 7 dias)
	 * Mantido para compatibilidade retroativa.
	 * @param {number} since - Timestamp inicial em milissegundos
	 * @returns {Promise<Map<string, number>>} - Mapa botId -> total de mensagens
	 */
	async getBotsWeeklyMessageTotals(since = Date.now() - 7 * 24 * 60 * 60 * 1000) {
		return this.getBotsMessageTotals(since);
	}

	async addLoadReport(report) {
		try {
			const row = LoadReportMapper.toRow(report);
			this.mappers.run(
				this.REPORTS_DB,
				`INSERT INTO load_reports
          (bot_id, timestamp_start, timestamp_end, duration,
           recv_private, recv_group, sent_private, sent_group, msgs_per_hour,
           resp_avg, resp_max, resp_count, json_data)
         VALUES
          (@bot_id, @timestamp_start, @timestamp_end, @duration,
           @recv_private, @recv_group, @sent_private, @sent_group, @msgs_per_hour,
           @resp_avg, @resp_max, @resp_count, @json_data)`,
				{ ...row, json_data: JSON.stringify(report) }
			);
			return true;
		} catch (error) {
			this.logger.error("Error adding load report:", error);
			return false;
		}
	}

	async saveLoadReports(reports) {
		try {
			this.mappers.transaction(this.REPORTS_DB, () => {
				const conn = this.mappers.getConnection(this.REPORTS_DB);
				conn.prepare("DELETE FROM load_reports").run();
				const stmt = conn.prepare(
					`INSERT INTO load_reports
            (bot_id, timestamp_start, timestamp_end, duration,
             recv_private, recv_group, sent_private, sent_group, msgs_per_hour,
             resp_avg, resp_max, resp_count, json_data)
           VALUES
            (@bot_id, @timestamp_start, @timestamp_end, @duration,
             @recv_private, @recv_group, @sent_private, @sent_group, @msgs_per_hour,
             @resp_avg, @resp_max, @resp_count, @json_data)`
				);
				for (const report of reports) {
					const row = LoadReportMapper.toRow(report);
					stmt.run({ ...row, json_data: JSON.stringify(report) });
				}
			});
			return true;
		} catch (error) {
			this.logger.error("Error saving load reports:", error);
			return false;
		}
	}

	// --- Local Blocks ---

	async addLocalBlock(phoneNumber) {
		try {
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO local_blocks (number, timestamp) VALUES (?, ?)",
				[phoneNumber, Date.now()]
			);
			return true;
		} catch (error) {
			this.logger.error("Error adding local block:", error);
			return false;
		}
	}

	async removeLocalBlock(phoneNumber) {
		try {
			this.mappers.run(this.DB, "DELETE FROM local_blocks WHERE number = ?", [phoneNumber]);
			return true;
		} catch (error) {
			this.logger.error("Error removing local block:", error);
			return false;
		}
	}

	async isLocalBlocked(phoneNumber) {
		try {
			const row = this.mappers.get(this.DB, "SELECT number FROM local_blocks WHERE number = ?", [
				phoneNumber
			]);
			return !!row;
		} catch (error) {
			this.logger.error("Error checking local block:", error);
			return false;
		}
	}

	async getLocalBlocks() {
		try {
			const rows = this.mappers.all(this.DB, "SELECT * FROM local_blocks");
			return rows;
		} catch (error) {
			this.logger.error("Error getting local blocks:", error);
			return [];
		}
	}

	// --- Known Spammers ---

	async addKnownSpammer(phoneNumber, reason = "Manual", addedBy = null) {
		try {
			const clean = String(phoneNumber).replace(/\D/g, "");
			if (!clean) return false;
			this.mappers.run(
				this.DB,
				"INSERT OR REPLACE INTO known_spammers (number, reason, added_by, timestamp) VALUES (?, ?, ?, ?)",
				[clean, reason, addedBy, Date.now()]
			);
			return true;
		} catch (error) {
			this.logger.error("Error adding known spammer:", error);
			return false;
		}
	}

	async removeKnownSpammer(phoneNumber) {
		try {
			const clean = String(phoneNumber).replace(/\D/g, "");
			if (!clean) return false;
			this.mappers.run(this.DB, "DELETE FROM known_spammers WHERE number = ?", [clean]);
			return true;
		} catch (error) {
			this.logger.error("Error removing known spammer:", error);
			return false;
		}
	}

	async isKnownSpammer(phoneNumber) {
		try {
			const clean = String(phoneNumber).replace(/\D/g, "");
			if (!clean) return false;
			const row = this.mappers.get(this.DB, "SELECT number FROM known_spammers WHERE number = ?", [
				clean
			]);
			return !!row;
		} catch (error) {
			this.logger.error("Error checking known spammer:", error);
			return false;
		}
	}

	async getKnownSpammers() {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM known_spammers ORDER BY timestamp DESC"
			);
			return rows;
		} catch (error) {
			this.logger.error("Error getting known spammers:", error);
			return [];
		}
	}

	// --- Global Ignored Users ---

	_loadGlobalIgnoredCache() {
		this.globalIgnoredSet = new Set();
		try {
			const rows = this.mappers.all(this.DB, "SELECT identifier FROM global_ignored_users");
			if (Array.isArray(rows)) {
				for (const row of rows) {
					if (row.identifier) {
						this.globalIgnoredSet.add(row.identifier);
					}
				}
			}
			this.logger.info(
				`Cache de usuários ignorados globais carregado com ${this.globalIgnoredSet.size} registros.`
			);
		} catch (e) {
			this.logger.error("Erro ao carregar global_ignored_users para memória:", e);
		}
	}

	async addGlobalIgnored(identifiers, { userId = null, groupJid = null } = {}) {
		if (!this.globalIgnoredSet) this.globalIgnoredSet = new Set();
		const list = Array.isArray(identifiers) ? identifiers : identifiers ? [identifiers] : [];
		const now = Date.now();
		for (const raw of list) {
			if (!raw) continue;
			const idStr = String(raw).trim();
			if (!idStr) continue;
			const clean = PhoneUtils.cleanPhone(idStr);
			const toAdd = [idStr];
			if (clean && clean !== idStr) toAdd.push(clean);
			if (clean && !idStr.includes("@")) {
				toAdd.push(`${clean}@s.whatsapp.net`);
			}

			for (const item of toAdd) {
				try {
					this.mappers.run(
						this.DB,
						"INSERT OR REPLACE INTO global_ignored_users (identifier, user_id, group_jid, created_at) VALUES (?, ?, ?, ?)",
						[item, userId ? String(userId) : null, groupJid ? String(groupJid) : null, now]
					);
					this.globalIgnoredSet.add(item);
				} catch (err) {
					this.logger.error(`Erro ao adicionar usuário ignorado global ${item}:`, err);
				}
			}
		}
		return true;
	}

	async removeGlobalIgnored(identifiers, userId = null) {
		if (!this.globalIgnoredSet) this.globalIgnoredSet = new Set();
		const list = Array.isArray(identifiers) ? identifiers : identifiers ? [identifiers] : [];
		const itemsToRemove = new Set();

		for (const raw of list) {
			if (!raw) continue;
			const idStr = String(raw).trim();
			if (!idStr) continue;
			itemsToRemove.add(idStr);
			const clean = PhoneUtils.cleanPhone(idStr);
			if (clean) {
				itemsToRemove.add(clean);
				itemsToRemove.add(`${clean}@s.whatsapp.net`);
				itemsToRemove.add(`${clean}@lid`);
			}
		}

		if (userId) {
			const uStr = String(userId).trim();
			const uClean = PhoneUtils.cleanPhone(uStr);
			try {
				const rows = this.mappers.all(
					this.DB,
					"SELECT identifier FROM global_ignored_users WHERE user_id = ? OR user_id = ?",
					[uStr, uClean]
				);
				if (Array.isArray(rows)) {
					rows.forEach((r) => itemsToRemove.add(r.identifier));
				}
				this.mappers.run(
					this.DB,
					"DELETE FROM global_ignored_users WHERE user_id = ? OR user_id = ?",
					[uStr, uClean]
				);
			} catch (err) {
				this.logger.error("Erro ao deletar por userId em global_ignored_users:", err);
			}
		}

		for (const item of itemsToRemove) {
			try {
				this.mappers.run(this.DB, "DELETE FROM global_ignored_users WHERE identifier = ?", [item]);
				this.globalIgnoredSet.delete(item);
			} catch (err) {
				this.logger.error(`Erro ao remover identifier ${item} de global_ignored_users:`, err);
			}
		}
		return true;
	}

	isGlobalIgnored(identifier) {
		if (!identifier) return false;
		const str = String(identifier).trim();
		if (!str) return false;
		if (!this.globalIgnoredSet) this.globalIgnoredSet = new Set();

		if (this.globalIgnoredSet.has(str)) return true;
		const clean = PhoneUtils.cleanPhone(str);
		if (clean && this.globalIgnoredSet.has(clean)) return true;
		if (clean && this.globalIgnoredSet.has(`${clean}@s.whatsapp.net`)) return true;
		if (clean && this.globalIgnoredSet.has(`${clean}@lid`)) return true;
		return false;
	}

	async getGlobalIgnoredUsers() {
		try {
			return this.mappers.all(this.DB, "SELECT * FROM global_ignored_users");
		} catch (e) {
			this.logger.error("Erro ao listar global_ignored_users:", e);
			return [];
		}
	}

	// --- Invite History ---

	async addInviteHistory(invite) {
		try {
			const row = {
				invite_code: invite.code || null,
				group_jid: invite.groupJid || null,
				author_id: invite.authorId || null,
				author_name: invite.authorName || null,
				timestamp: invite.timestamp || Date.now(),
				reason: invite.reason || null,
				json_data: JSON.stringify(invite)
			};
			this.mappers.run(
				this.DB,
				"INSERT INTO invite_history (invite_code, group_jid, author_id, author_name, timestamp, reason, json_data) VALUES (@invite_code, @group_jid, @author_id, @author_name, @timestamp, @reason, @json_data)",
				row
			);
			return true;
		} catch (error) {
			this.logger.error("Error adding invite history:", error);
			return false;
		}
	}

	async getInviteHistoryByAuthor(authorId) {
		try {
			const cleanAuthorId = authorId.replace(/[^0-9]/g, "");
			return this.mappers.all(
				this.DB,
				"SELECT * FROM invite_history WHERE REPLACE(REPLACE(author_id, '@c.us', ''), '@s.whatsapp.net', '') = ?",
				[cleanAuthorId]
			);
		} catch (error) {
			this.logger.error("Error getting invite history by author:", error);
			return [];
		}
	}

	async getInviteHistoryByGroup(groupJid, inviteCode) {
		try {
			let query = "SELECT * FROM invite_history WHERE 1=0";
			const params = [];
			if (groupJid && inviteCode) {
				query =
					"SELECT * FROM invite_history WHERE group_jid = ? OR invite_code = ? ORDER BY timestamp DESC, id DESC";
				params.push(groupJid, inviteCode);
			} else if (groupJid) {
				query = "SELECT * FROM invite_history WHERE group_jid = ? ORDER BY timestamp DESC, id DESC";
				params.push(groupJid);
			} else if (inviteCode) {
				query =
					"SELECT * FROM invite_history WHERE invite_code = ? ORDER BY timestamp DESC, id DESC";
				params.push(inviteCode);
			}
			return this.mappers.all(this.DB, query, params);
		} catch (error) {
			this.logger.error("Error getting invite history by group:", error);
			return [];
		}
	}

	async updateInviteHistoryGroupJid(inviteCode, groupJid) {
		try {
			if (!inviteCode || !groupJid) return false;
			this.mappers.run(
				this.DB,
				"UPDATE invite_history SET group_jid = ? WHERE invite_code = ? AND (group_jid IS NULL OR group_jid = '')",
				[groupJid, inviteCode]
			);
			return true;
		} catch (error) {
			this.logger.error("Error updating invite history group JID:", error);
			return false;
		}
	}

	async saveInviteHistories(invites) {
		try {
			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				const stmt = conn.prepare(
					"INSERT INTO invite_history (invite_code, group_jid, author_id, author_name, timestamp, reason, json_data) VALUES (@invite_code, @group_jid, @author_id, @author_name, @timestamp, @reason, @json_data)"
				);
				for (const invite of invites) {
					const row = {
						invite_code: invite.code || null,
						group_jid: invite.groupJid || null,
						author_id: invite.authorId || null,
						author_name: invite.authorName || null,
						timestamp: invite.timestamp || Date.now(),
						reason: invite.reason || null,
						json_data: JSON.stringify(invite)
					};
					stmt.run(row);
				}
			});
			return true;
		} catch (error) {
			this.logger.error("Error saving invite histories in bulk:", error);
			return false;
		}
	}

	// --- Group Membership Periods ---

	async recordGroupJoin(groupJid, groupName, timestamp, responsible, botId = null) {
		try {
			const ts = timestamp || Date.now();
			const respStr = responsible
				? typeof responsible === "object"
					? JSON.stringify(responsible)
					: String(responsible)
				: null;

			// Close any existing open periods
			this.mappers.run(
				this.DB,
				"UPDATE group_membership_periods SET leave_timestamp = ?, duration = ? - join_timestamp WHERE group_jid = ? AND leave_timestamp IS NULL",
				[ts, ts, groupJid]
			);

			// Insert new period
			this.mappers.run(
				this.DB,
				"INSERT INTO group_membership_periods (group_jid, group_name, join_timestamp, join_responsible, bot_id, json_data) VALUES (?, ?, ?, ?, ?, ?)",
				[
					groupJid,
					groupName,
					ts,
					respStr,
					botId,
					JSON.stringify({
						groupJid,
						groupName,
						join_timestamp: ts,
						join_responsible: responsible,
						bot_id: botId
					})
				]
			);
			return true;
		} catch (error) {
			this.logger.error("Error recording group join:", error);
			return false;
		}
	}

	async recordGroupLeave(groupJid, timestamp, responsible, botId = null) {
		try {
			const ts = timestamp || Date.now();
			const respStr = responsible
				? typeof responsible === "object"
					? JSON.stringify(responsible)
					: String(responsible)
				: null;

			// Find open period
			const openPeriod = this.mappers.get(
				this.DB,
				"SELECT id, join_timestamp FROM group_membership_periods WHERE group_jid = ? AND leave_timestamp IS NULL ORDER BY join_timestamp DESC LIMIT 1",
				[groupJid]
			);

			if (openPeriod) {
				const duration = ts - openPeriod.join_timestamp;
				this.mappers.run(
					this.DB,
					"UPDATE group_membership_periods SET leave_timestamp = ?, duration = ?, leave_responsible = ?, bot_id = COALESCE(bot_id, ?) WHERE id = ?",
					[ts, duration, respStr, botId, openPeriod.id]
				);
			} else {
				// No open period, insert a leave-only period
				this.mappers.run(
					this.DB,
					"INSERT INTO group_membership_periods (group_jid, leave_timestamp, leave_responsible, bot_id, json_data) VALUES (?, ?, ?, ?, ?)",
					[
						groupJid,
						ts,
						respStr,
						botId,
						JSON.stringify({
							groupJid,
							leave_timestamp: ts,
							leave_responsible: responsible,
							bot_id: botId
						})
					]
				);
			}
			return true;
		} catch (error) {
			this.logger.error("Error recording group leave:", error);
			return false;
		}
	}

	async getGroupMembershipPeriods(groupJid) {
		try {
			return this.mappers.all(
				this.DB,
				"SELECT * FROM group_membership_periods WHERE group_jid = ? ORDER BY join_timestamp ASC, leave_timestamp ASC",
				[groupJid]
			);
		} catch (error) {
			this.logger.error("Error getting group membership periods:", error);
			return [];
		}
	}

	async getActiveBotIdForGroup(groupJid) {
		try {
			if (!groupJid) return null;
			const row = this.mappers.get(
				this.DB,
				"SELECT bot_id FROM group_membership_periods WHERE group_jid = ? AND leave_timestamp IS NULL ORDER BY join_timestamp DESC LIMIT 1",
				[groupJid]
			);
			return row?.bot_id || null;
		} catch (error) {
			this.logger.error("Error getting active bot for group:", error);
			return null;
		}
	}

	async saveGroupMembershipPeriods(periods) {
		try {
			this.mappers.transaction(this.DB, () => {
				const conn = this.mappers.getConnection(this.DB);
				const stmt = conn.prepare(
					"INSERT INTO group_membership_periods (group_jid, group_name, join_timestamp, leave_timestamp, duration, join_responsible, leave_responsible, bot_id, json_data) VALUES (@group_jid, @group_name, @join_timestamp, @leave_timestamp, @duration, @join_responsible, @leave_responsible, @bot_id, @json_data)"
				);
				for (const p of periods) {
					const row = {
						group_jid: p.groupJid || null,
						group_name: p.groupName || null,
						join_timestamp: p.joinTimestamp || null,
						leave_timestamp: p.leaveTimestamp || null,
						duration: p.duration || null,
						join_responsible: p.joinResponsible
							? typeof p.joinResponsible === "object"
								? JSON.stringify(p.joinResponsible)
								: String(p.joinResponsible)
							: null,
						leave_responsible: p.leaveResponsible
							? typeof p.leaveResponsible === "object"
								? JSON.stringify(p.leaveResponsible)
								: String(p.leaveResponsible)
							: null,
						bot_id: p.botId || p.bot_id || null,
						json_data: JSON.stringify(p)
					};
					stmt.run(row);
				}
			});
			return true;
		} catch (error) {
			this.logger.error("Error saving group membership periods in bulk:", error);
			return false;
		}
	}

	// ===========================================================================
	// Game Events
	// ===========================================================================

	async saveGameEvent(event) {
		try {
			this.mappers.run(
				this.DB,
				`INSERT INTO game_events (game, type, value, start_time, end_time, created_by)
				VALUES (@game, @type, @value, @start_time, @end_time, @created_by)
				ON CONFLICT(game, type) DO UPDATE SET
					value = excluded.value,
					start_time = excluded.start_time,
					end_time = excluded.end_time,
					created_by = excluded.created_by`,
				{
					game: String(event.game).toLowerCase(),
					type: String(event.type).toLowerCase(),
					value: Number(event.value),
					start_time: Number(event.startTime || event.start_time || Date.now()),
					end_time: Number(event.endTime || event.end_time),
					created_by: event.createdBy || event.created_by || null
				}
			);
			return true;
		} catch (error) {
			this.logger.error("Error saving game event:", error);
			return false;
		}
	}

	async deleteGameEvent(game, type) {
		try {
			this.mappers.run(this.DB, "DELETE FROM game_events WHERE game = ? AND type = ?", [
				String(game).toLowerCase(),
				String(type).toLowerCase()
			]);
			return true;
		} catch (error) {
			this.logger.error("Error deleting game event:", error);
			return false;
		}
	}

	async getActiveGameEvents() {
		try {
			const now = Date.now();
			return this.mappers.all(
				this.DB,
				"SELECT * FROM game_events WHERE end_time > ? ORDER BY end_time ASC",
				[now]
			);
		} catch (error) {
			this.logger.error("Error getting active game events:", error);
			return [];
		}
	}

	// ===========================================================================
	// Global Nicks
	// ===========================================================================

	_migrateLegacyGlobalNicks() {
		const legacyJsonPath = path.join(__dirname, "../../../../data/global-nicks.json");
		try {
			if (fs.existsSync(legacyJsonPath)) {
				const raw = fs.readFileSync(legacyJsonPath, "utf8");
				const data = JSON.parse(raw);
				if (data && typeof data === "object") {
					const now = Math.floor(Date.now() / 1000);
					for (const [userId, nick] of Object.entries(data)) {
						if (userId && nick) {
							const clean = String(userId).trim();
							const rawPhone = clean.replace(/\D/g, "");
							const primaryId = rawPhone || clean;
							this.mappers.run(
								this.DB,
								"INSERT OR IGNORE INTO global_nicks (user_id, nickname, updated_at) VALUES (?, ?, ?)",
								[primaryId, String(nick).trim(), now]
							);
						}
					}
				}
				fs.unlinkSync(legacyJsonPath);
				this.logger.info(
					"Migração de data/global-nicks.json para SQLite concluída e arquivo legado removido."
				);
			}
		} catch (e) {
			this.logger.error("Erro ao migrar global-nicks.json para SQLite:", e);
		}
	}

	async getGlobalNick(userId) {
		if (!userId) return null;
		const cleanUser = String(userId).trim();
		const rawPhone = cleanUser.replace(/\D/g, "");
		try {
			const row = this.mappers.get(
				this.DB,
				"SELECT nickname FROM global_nicks WHERE user_id = ? OR (user_id = ? AND ? != '')",
				[cleanUser, rawPhone, rawPhone]
			);
			return row ? row.nickname : null;
		} catch (error) {
			this.logger.error("Error getting global nick:", error);
			return null;
		}
	}

	async saveGlobalNick(userId, nickname) {
		if (!userId) return false;
		const cleanUser = String(userId).trim();
		const rawPhone = cleanUser.replace(/\D/g, "");
		const primaryId = rawPhone || cleanUser;
		const now = Math.floor(Date.now() / 1000);

		try {
			if (nickname) {
				this.mappers.run(
					this.DB,
					"INSERT INTO global_nicks (user_id, nickname, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET nickname = excluded.nickname, updated_at = excluded.updated_at",
					[primaryId, String(nickname).trim(), now]
				);
			} else {
				this.mappers.run(
					this.DB,
					"DELETE FROM global_nicks WHERE user_id = ? OR (user_id = ? AND ? != '')",
					[cleanUser, rawPhone, rawPhone]
				);
			}
			return true;
		} catch (error) {
			this.logger.error("Error saving global nick:", error);
			return false;
		}
	}

	async getAllGlobalNicks() {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT user_id, nickname, updated_at FROM global_nicks"
			);
			const map = {};
			for (const row of rows) {
				map[row.user_id] = row.nickname;
			}
			return map;
		} catch (error) {
			this.logger.error("Error getting all global nicks:", error);
			return {};
		}
	}

	// --- Scheduled Events ---

	_parseScheduledEventRow(row) {
		if (!row) return null;
		let startGrants = {};
		let ongoingBuffs = {};
		try {
			startGrants = row.start_grants ? JSON.parse(row.start_grants) : {};
		} catch (_e) {
			startGrants = {};
		}
		try {
			ongoingBuffs = row.ongoing_buffs ? JSON.parse(row.ongoing_buffs) : {};
		} catch (_e) {
			ongoingBuffs = {};
		}
		return {
			id: row.id,
			name: row.name,
			startTime: Number(row.start_time),
			endTime: Number(row.end_time),
			startGrants: startGrants && typeof startGrants === "object" ? startGrants : {},
			ongoingBuffs: ongoingBuffs && typeof ongoingBuffs === "object" ? ongoingBuffs : {},
			message: row.message || "",
			startedAt: row.started_at ? Number(row.started_at) : null,
			createdAt: Number(row.created_at),
			updatedAt: Number(row.updated_at)
		};
	}

	async getScheduledEvents({ year = null } = {}) {
		try {
			if (year !== null && year !== undefined && /^\d{4}$/.test(String(year))) {
				const y = Number(year);
				const yearStart = Date.parse(`${y}-01-01T00:00:00-03:00`);
				const yearEnd = Date.parse(`${y + 1}-01-01T00:00:00-03:00`);
				const rows = this.mappers.all(
					this.DB,
					"SELECT * FROM scheduled_events WHERE end_time > ? AND start_time < ? ORDER BY start_time ASC, id ASC",
					[yearStart, yearEnd]
				);
				return rows.map((r) => this._parseScheduledEventRow(r));
			}

			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM scheduled_events ORDER BY start_time ASC, id ASC"
			);
			return rows.map((r) => this._parseScheduledEventRow(r));
		} catch (error) {
			this.logger.error("Error getting scheduled events:", error);
			return [];
		}
	}

	async getScheduledEventById(id) {
		try {
			const row = this.mappers.get(this.DB, "SELECT * FROM scheduled_events WHERE id = ?", [
				Number(id)
			]);
			return this._parseScheduledEventRow(row);
		} catch (error) {
			this.logger.error("Error getting scheduled event by id:", error);
			return null;
		}
	}

	async createScheduledEvent(data) {
		try {
			const now = Date.now();
			const res = this.mappers.run(
				this.DB,
				`INSERT INTO scheduled_events
					(name, start_time, end_time, start_grants, ongoing_buffs, message, started_at, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
				[
					String(data.name || "").trim(),
					Number(data.startTime),
					Number(data.endTime),
					JSON.stringify(data.startGrants || {}),
					JSON.stringify(data.ongoingBuffs || {}),
					String(data.message || ""),
					now,
					now
				]
			);
			return this.getScheduledEventById(res.lastInsertRowid);
		} catch (error) {
			this.logger.error("Error creating scheduled event:", error);
			throw error;
		}
	}

	async updateScheduledEvent(id, data, { resetStartedAt = false } = {}) {
		try {
			const now = Date.now();
			const sql = resetStartedAt
				? `UPDATE scheduled_events
				   SET name = ?, start_time = ?, end_time = ?, start_grants = ?, ongoing_buffs = ?, message = ?, started_at = NULL, updated_at = ?
				   WHERE id = ?`
				: `UPDATE scheduled_events
				   SET name = ?, start_time = ?, end_time = ?, start_grants = ?, ongoing_buffs = ?, message = ?, updated_at = ?
				   WHERE id = ?`;

			const res = this.mappers.run(this.DB, sql, [
				String(data.name || "").trim(),
				Number(data.startTime),
				Number(data.endTime),
				JSON.stringify(data.startGrants || {}),
				JSON.stringify(data.ongoingBuffs || {}),
				String(data.message || ""),
				now,
				Number(id)
			]);
			if (!res || res.changes === 0) return null;
			return this.getScheduledEventById(id);
		} catch (error) {
			this.logger.error("Error updating scheduled event:", error);
			throw error;
		}
	}

	async deleteScheduledEvent(id) {
		try {
			const res = this.mappers.run(this.DB, "DELETE FROM scheduled_events WHERE id = ?", [
				Number(id)
			]);
			return Boolean(res && res.changes > 0);
		} catch (error) {
			this.logger.error("Error deleting scheduled event:", error);
			return false;
		}
	}

	async getActiveScheduledEvents(now = Date.now()) {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM scheduled_events WHERE start_time <= ? AND end_time > ? ORDER BY start_time ASC, id ASC",
				[now, now]
			);
			return rows.map((r) => this._parseScheduledEventRow(r));
		} catch (error) {
			this.logger.error("Error getting active scheduled events:", error);
			return [];
		}
	}

	async getPendingStartScheduledEvents(now = Date.now()) {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM scheduled_events WHERE start_time <= ? AND end_time > ? AND started_at IS NULL ORDER BY start_time ASC, id ASC",
				[now, now]
			);
			return rows.map((r) => this._parseScheduledEventRow(r));
		} catch (error) {
			this.logger.error("Error getting pending start scheduled events:", error);
			return [];
		}
	}

	async claimScheduledEventStart(id, startedAt = Date.now()) {
		try {
			const res = this.mappers.run(
				this.DB,
				"UPDATE scheduled_events SET started_at = ?, updated_at = ? WHERE id = ? AND started_at IS NULL",
				[startedAt, startedAt, Number(id)]
			);
			return Boolean(res && res.changes === 1);
		} catch (error) {
			this.logger.error("Error claiming scheduled event start:", error);
			return false;
		}
	}

	// --- Status Announcements ---

	async createStatusAnnouncement(data) {
		try {
			const now = Date.now();
			const message = String(data.message || "").trim();
			const expiresAt = Number(data.expiresAt || data.expires_at);
			const createdBy = String(data.createdBy || data.created_by || "admin");

			const res = this.mappers.run(
				this.DB,
				`INSERT INTO status_announcements (message, created_at, expires_at, created_by)
				 VALUES (?, ?, ?, ?)`,
				[message, now, expiresAt, createdBy]
			);
			return this.getStatusAnnouncementById(res.lastInsertRowid);
		} catch (error) {
			this.logger.error("Error creating status announcement:", error);
			throw error;
		}
	}

	async getStatusAnnouncementById(id) {
		try {
			const row = this.mappers.get(this.DB, "SELECT * FROM status_announcements WHERE id = ?", [
				Number(id)
			]);
			return row || null;
		} catch (error) {
			this.logger.error("Error getting status announcement by id:", error);
			return null;
		}
	}

	async getActiveStatusAnnouncements(now = Date.now()) {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM status_announcements WHERE expires_at > ? ORDER BY created_at DESC",
				[now]
			);
			return rows || [];
		} catch (error) {
			this.logger.error("Error getting active status announcements:", error);
			return [];
		}
	}

	async getAllStatusAnnouncements(limit = 50) {
		try {
			const rows = this.mappers.all(
				this.DB,
				"SELECT * FROM status_announcements ORDER BY created_at DESC LIMIT ?",
				[Number(limit)]
			);
			return rows || [];
		} catch (error) {
			this.logger.error("Error getting all status announcements:", error);
			return [];
		}
	}

	async updateStatusAnnouncement(id, data) {
		try {
			const existing = await this.getStatusAnnouncementById(id);
			if (!existing) return null;

			const message = data.message !== undefined ? String(data.message).trim() : existing.message;
			const expiresAt =
				data.expiresAt !== undefined || data.expires_at !== undefined
					? Number(data.expiresAt ?? data.expires_at)
					: existing.expires_at;
			const updatedBy = String(
				data.updatedBy || data.updated_by || data.createdBy || existing.created_by
			);

			this.mappers.run(
				this.DB,
				`UPDATE status_announcements 
				 SET message = ?, expires_at = ?, created_by = ?
				 WHERE id = ?`,
				[message, expiresAt, updatedBy, Number(id)]
			);

			return this.getStatusAnnouncementById(id);
		} catch (error) {
			this.logger.error("Error updating status announcement:", error);
			throw error;
		}
	}

	async deleteStatusAnnouncement(id) {
		try {
			const res = this.mappers.run(this.DB, "DELETE FROM status_announcements WHERE id = ?", [
				Number(id)
			]);
			return Boolean(res && res.changes > 0);
		} catch (error) {
			this.logger.error("Error deleting status announcement:", error);
			return false;
		}
	}
}

module.exports = CoreRepository;
