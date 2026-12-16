/**
 * GroupMapper.js
 * Converts between DB row columns and the Group JS object shape.
 *
 * fromRow(row) → plain object  (used by getGroup / getGroups)
 * toRow(obj)   → column map    (used by saveGroup)
 */

const { clampInteractCooldown } = require("../../interactCooldown");
const { withoutLeftovers } = require("../../uploadLeftovers");

const GroupMapper = {
	/**
	 * Convert a DB row (real columns) into the JS object shape
	 * that the rest of the code already expects.
	 * @param {Object} row
	 * @returns {Object}
	 */
	fromRow(row) {
		if (!row) return null;

		const parse = (val, fallback) => {
			if (val === null || val === undefined) return fallback;
			if (typeof val === "string") {
				try {
					return JSON.parse(val);
				} catch {
					return fallback;
				}
			}
			return val;
		};

		const botsInGroup = parse(row.bots_in_group, []);
		const rawJsonData = parse(row.json_data, {});
		const jsonData =
			rawJsonData && typeof rawJsonData === "object" && !Array.isArray(rawJsonData)
				? rawJsonData
				: {};

		return {
			id: row.id,
			name: row.name,
			titulo: row.titulo ?? null,
			descricao: row.descricao ?? null,
			regras: row.regras ?? null,
			addedBy: row.added_by ?? null,
			removedBy: row.removed_by ?? false,
			prefix: row.prefix ?? "!",
			customIgnoresPrefix: !!row.custom_ignores_prefix,
			inviteCode: row.invite_code ?? null,
			paused: !!row.paused,
			additionalAdmins: parse(row.additional_admins, []),
			filters: parse(row.filters, {
				nsfw: false,
				links: false,
				words: [],
				regexes: [],
				people: [],
				allowAdmins: false,
				allowedLinks: [],
				waifuRollMarcar: true
			}),
			twitch: parse(row.twitch, []),
			kick: parse(row.kick, []),
			youtube: parse(row.youtube, []),
			tiktok: parse(row.tiktok, []),
			botNotInGroup: parse(row.bot_not_in_group, []),
			botsInGroup: Array.isArray(botsInGroup) ? botsInGroup : [],
			webhooks: parse(row.webhooks, []),
			minecraftServer: parse(row.minecraft_server, null),
			greetings: withoutLeftovers(parse(row.greetings, {})),
			farewells: withoutLeftovers(parse(row.farewells, {})),
			interact: (() => {
				const parsed = parse(row.interact, {
					enabled: true,
					useCmds: true,
					lastInteraction: 0,
					cooldown: 30,
					chance: 100,
					proporcao: 50
				});
				if (parsed && parsed.proporcao === undefined) {
					parsed.proporcao = 50;
				}
				if (parsed && typeof parsed === "object") {
					parsed.cooldown = clampInteractCooldown(parsed.cooldown);
				}
				return parsed;
			})(),
			autoTranslateTo: row.auto_translate_to ?? false,
			autoStt: !!row.auto_stt,
			ignoredNumbers: parse(row.ignored_numbers, []),
			ignoredUsers: parse(row.ignored_users, []),
			mutedCommands: parse(row.muted_commands, []),
			mutedCategories: parse(row.muted_categories, []),
			commandLimits: parse(row.command_limits, []),
			nicks: parse(row.nicks, []),
			warnings: parse(row.warnings, []),
			customAIPrompt: (() => {
				const val = parse(row.custom_ai_prompt, []);
				if (typeof val === "string") {
					if (typeof val.isWellFormed === "function" && val.isWellFormed()) {
						return val;
					}
					const cleaned = val.replace(
						/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
						""
					);
					return typeof cleaned.toWellFormed === "function" ? cleaned.toWellFormed() : cleaned;
				}
				return val;
			})(),
			notificaGrupoFechado: !!row.notifica_grupo_fechado,
			notificaGrupoAberto: !!row.notifica_grupo_aberto,
			dinamicPersonality:
				row.dinamic_personality !== undefined && row.dinamic_personality !== null
					? Boolean(row.dinamic_personality)
					: (jsonData.dinamicPersonality ?? true),
			banirSpammers: !!row.banir_spammers,
			spammerWhitelist: parse(row.spammer_whitelist, []),
			bannedUsers: parse(row.banned_users, jsonData.bannedUsers || []),
			members: parse(row.members, jsonData.members || []),
			admins: parse(row.admins, jsonData.admins || []),
			removidoAmigavel: !!jsonData.removidoAmigavel,
			saidaAmigavel: jsonData.saidaAmigavel ?? null,
			greetingAccumulation: (() => {
				const parsed = jsonData.greetingAccumulation;
				const intervalMinutes = Number(parsed && parsed.intervalMinutes);
				return {
					enabled: Boolean(parsed && parsed.enabled),
					intervalMinutes:
						Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : 30
				};
			})(),
			greetingAccumulationState:
				jsonData.greetingAccumulationState &&
				typeof jsonData.greetingAccumulationState === "object" &&
				!Array.isArray(jsonData.greetingAccumulationState)
					? jsonData.greetingAccumulationState
					: {},
			createdAt: row.created_at ?? Date.now(),
			updatedAt: row.updated_at ?? Date.now()
		};
	},

	/**
	 * Convert a Group JS object into column values for INSERT/UPDATE.
	 * @param {Object} obj
	 * @returns {Object} Named parameter map for better-sqlite3
	 */
	toRow(obj) {
		const s = (val) => JSON.stringify(val ?? null);
		const asString = (val) => {
			if (val === null || val === undefined) return null;
			if (typeof val === "string") return val;
			if (typeof val === "object") {
				return val.id || val.name || JSON.stringify(val);
			}
			return String(val);
		};

		return {
			id: asString(obj.id),
			name: obj.name !== undefined && obj.name !== null ? asString(obj.name) : null,
			titulo: obj.titulo !== undefined && obj.titulo !== null ? asString(obj.titulo) : null,
			descricao:
				obj.descricao !== undefined && obj.descricao !== null ? asString(obj.descricao) : null,
			regras: obj.regras !== undefined && obj.regras !== null ? asString(obj.regras) : null,
			added_by: obj.addedBy !== undefined && obj.addedBy !== null ? asString(obj.addedBy) : null,
			removed_by: obj.removedBy && obj.removedBy !== false ? asString(obj.removedBy) : null,
			prefix: obj.prefix ?? "!",
			custom_ignores_prefix: obj.customIgnoresPrefix ? 1 : 0,
			invite_code:
				obj.inviteCode !== undefined && obj.inviteCode !== null ? asString(obj.inviteCode) : null,
			paused: obj.paused ? 1 : 0,
			additional_admins: s(obj.additionalAdmins),
			filters: s(obj.filters),
			twitch: s(obj.twitch),
			kick: s(obj.kick),
			youtube: s(obj.youtube),
			tiktok: s(obj.tiktok),
			bot_not_in_group: s(obj.botNotInGroup),
			webhooks: s(obj.webhooks),
			minecraft_server: s(obj.minecraftServer),
			greetings: s(obj.greetings),
			farewells: s(obj.farewells),
			interact: s(obj.interact),
			auto_translate_to:
				obj.autoTranslateTo && obj.autoTranslateTo !== false ? asString(obj.autoTranslateTo) : null,
			auto_stt: obj.autoStt ? 1 : 0,
			ignored_numbers: s(obj.ignoredNumbers),
			ignored_users: s(obj.ignoredUsers),
			muted_commands: s(obj.mutedCommands),
			muted_categories: s(obj.mutedCategories),
			command_limits: s(obj.commandLimits || []),
			nicks: s(obj.nicks),
			warnings: s(obj.warnings),
			custom_ai_prompt: (() => {
				if (typeof obj.customAIPrompt === "string") {
					let val = obj.customAIPrompt;
					if (typeof val.isWellFormed === "function" && !val.isWellFormed()) {
						val = val
							.replace(
								/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
								""
							)
							.toWellFormed();
					}
					return s(val);
				}
				return s(obj.customAIPrompt);
			})(),
			notifica_grupo_fechado: obj.notificaGrupoFechado ? 1 : 0,
			notifica_grupo_aberto: obj.notificaGrupoAberto ? 1 : 0,
			dinamic_personality:
				obj.dinamicPersonality !== undefined ? (obj.dinamicPersonality ? 1 : 0) : 1,
			banir_spammers: obj.banirSpammers ? 1 : 0,
			spammer_whitelist: s(obj.spammerWhitelist || obj.allowedSpammers || []),
			banned_users: s(obj.bannedUsers || []),
			members: s(obj.members || []),
			admins: s(obj.admins || []),
			created_at: obj.createdAt ?? Date.now(),
			updated_at: Date.now()
		};
	}
};

module.exports = GroupMapper;
