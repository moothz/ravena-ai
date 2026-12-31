"use strict";

const axios = require("axios");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const telemetry = require("../telemetry");

const MOVE = "move";
const ERASE = "erase";

const STORES = [
	["afk", "afk_sessions", "user_id", ERASE],
	["anagrama", "anagram_scores", "user_id", MOVE],
	["anagrama", "anagram_history", "user_id", MOVE],
	["anon_msgs", "anon_msgs", "sender_id", ERASE],
	["bandeira_game", "bandeira_scores", "user_id", MOVE],
	["bandeira_game", "bandeira_history", "user_id", MOVE],
	["bank", "bank_accounts", "user_id", MOVE],
	["bank", "bank_transactions", "user_id", MOVE],
	["bank", "bank_daily_quotas", "user_id", MOVE],
	["bank", "bank_sessions", "user_id", ERASE],
	["bicho", "bicho_bets", "user_id", MOVE],
	["command_limits", "command_limit_usage", "user_id", ERASE],
	["core", "farm_bonus_inventory", "user_id", MOVE],
	["core", "farm_credited_crops", "user_id", MOVE],
	["core", "global_nicks", "user_id", MOVE],
	["correios", "tracks", "user_id", MOVE],
	["fazenda", "fazenda_cart_items", "user_id", MOVE],
	["fazenda", "fazenda_player_snapshots", "player_id", ERASE],
	["feedback", "feedback", "user_key", ERASE],
	["fishing", "fishing_users", "user_id", MOVE],
	["fishing", "fishing_inventory", "user_id", MOVE],
	["fishing", "fishing_group_stats", "user_id", MOVE],
	["fishing", "fishing_legendary_history", "user_id", MOVE],
	["fishing", "fishing_buffs", "user_id", MOVE],
	["fishing", "fishing_users_history", "user_id", MOVE],
	["fishing", "fishing_group_stats_history", "user_id", MOVE],
	["fishing", "fishing_locked_rules", "user_id", MOVE],
	["food_tracker", "food_entries", "user_id", MOVE],
	["greeted_users", "greeted_users", "user_id", ERASE],
	["lembretes", "lembretes", "user_id", MOVE],
	["lists_v2", "list_members", "user_id", MOVE],
	["logic_game", "logic_scores", "user_id", MOVE],
	["msgranking", "ranking", "user_id", MOVE],
	["pinto", "pinto_scores", "user_id", MOVE],
	["pinto", "pinto_history", "user_id", MOVE],
	["pinto", "xereca_scores", "user_id", MOVE],
	["pinto", "xereca_history", "user_id", MOVE],
	["roleta", "roleta_players", "user_id", MOVE],
	["roleta", "roleta_history", "user_id", MOVE],
	["slots", "slots_users", "user_id", MOVE],
	["slots", "slots_prizes", "user_id", MOVE],
	["slots", "slots_group_stats", "user_id", MOVE],
	["slots", "slots_history", "user_id", MOVE],
	["sorteios", "sorteio_participants", "user_id", MOVE],
	["stop_game", "stop_scores", "user_id", MOVE],
	["stop_game", "stop_history", "user_id", MOVE],
	["summaries", "chat_conversations", "author", ERASE],
	["tarot", "tarot_users", "user_id", MOVE],
	["tarot", "tarot_history", "user_id", MOVE],
	["waifu_marriage_photos", "waifu_marriage_photos", "user_id", MOVE]
].map(([db, table, column, mode]) => ({ db, table, column, mode }));

const KEPT = {
	"accounts.*": "contas do hub: o AccountService apaga no fim do pedido",
	"linked_accounts.*": "vínculos: o AccountService desfaz junto com a conta",
	"canais.canais": "canais do WhatsApp, não pessoas",
	"core.groups": "added_by é registro de quem pôs a ravena no grupo",
	"core.donations": "registro financeiro das doações",
	"core.pending_joins": "fila de convites para grupos, some sozinha",
	"core.blocked_invites": "moderação: apagar deixaria o bloqueio ser contornado",
	"core.known_spammers": "moderação: apagar deixaria o bloqueio ser contornado",
	"core.global_ignored_users": "moderação: apagar deixaria o bloqueio ser contornado",
	"core.instance_block_lists": "moderação: snapshot da blocklist de cada instância do WhatsApp",
	"core.invite_history": "histórico de convites dos grupos",
	"sorteios.sorteios": "histórico do sorteio do grupo (criador e vencedor)",
	"lists_v2.list_items": "item de lista compartilhada do grupo",
	"cmd_usage.*": "estatística de uso de comandos",
	"memory.*": "tratada à parte em eraseMemory/moveMemory",
	"analytics.*": "painel da economia, em arquivo próprio e com retenção",
	"admin_audit.admin_audit_log": "auditoria de comandos de admin, com retenção própria de 60 dias"
};

const FORMS = (id) => {
	const raw = String(id || "").trim();
	const base = raw.split("@")[0];
	return [...new Set([raw, base, `${base}@s.whatsapp.net`, `${base}@c.us`].filter(Boolean))];
};

const missingTable = (err) => /no such table|no such column/i.test(String(err?.message || err));

class UserDataService {
	constructor({ database, waifu, jardim, memoryDb = "memory" } = {}) {
		this.logger = new Logger("user-data");
		this.database = database || Database.getInstance();
		this.waifu = waifu || null;
		this.jardim = jardim || null;
		this.memoryDb = memoryDb;
	}

	static getInstance() {
		if (!UserDataService.instance) UserDataService.instance = new UserDataService();
		return UserDataService.instance;
	}

	remote() {
		if (!this.waifu) this.waifu = defaultWaifuClient();
		if (!this.jardim) this.jardim = defaultJardimClient();
		return { waifu: this.waifu, jardim: this.jardim };
	}

	async eachStore(fn) {
		const touched = {};
		for (const store of STORES) {
			try {
				const res = await fn(store);
				if (res?.changes) touched[`${store.db}.${store.table}`] = res.changes;
			} catch (err) {
				if (missingTable(err)) continue;
				throw err;
			}
		}
		return touched;
	}

	async eraseLocal(userId) {
		const forms = FORMS(userId);
		const marks = forms.map(() => "?").join(",");
		const touched = await this.eachStore((s) =>
			this.database.dbRun(s.db, `DELETE FROM ${s.table} WHERE ${s.column} IN (${marks})`, forms)
		);
		const memory = await this.eraseMemory(userId);
		return { touched, memory };
	}

	async moveLocal(from, to) {
		const forms = FORMS(from);
		const marks = forms.map(() => "?").join(",");
		const fromBase = String(from).split("@")[0];
		const toBase = String(to).split("@")[0];
		const touched = await this.eachStore((s) =>
			s.mode === MOVE
				? this.database.dbRun(
						s.db,
						`UPDATE ${s.table} SET ${s.column} = REPLACE(${s.column}, ?, ?) WHERE ${s.column} IN (${marks})`,
						[fromBase, toBase, ...forms]
					)
				: this.database.dbRun(s.db, `DELETE FROM ${s.table} WHERE ${s.column} IN (${marks})`, forms)
		);
		const memory = await this.moveMemory(from, to);
		return { touched, memory };
	}

	async canonicalIds(userId) {
		const forms = FORMS(userId);
		const base = String(userId || "")
			.trim()
			.split("@")[0];
		const ids = new Set([`wa_${base}`, `tg_${base}`, `telegram_${base}`, `discord_${base}`]);
		try {
			const rows = await this.database.dbAll(
				this.memoryDb,
				`SELECT DISTINCT canonical_user_id FROM memory_identities WHERE platform_id IN (${forms.map(() => "?").join(",")})`,
				forms
			);
			for (const r of rows || []) ids.add(r.canonical_user_id);
		} catch (err) {
			if (!missingTable(err)) throw err;
		}
		ids.delete("user_unknown");
		return [...ids];
	}

	async inMemory(sql, params) {
		try {
			return (await this.database.dbRun(this.memoryDb, sql, params))?.changes || 0;
		} catch (err) {
			if (missingTable(err)) return 0;
			throw err;
		}
	}

	async eraseMemory(userId) {
		const ids = await this.canonicalIds(userId);
		const forms = FORMS(userId);
		const m = (list) => list.map(() => "?").join(",");
		return {
			facts: await this.inMemory(
				`DELETE FROM memory_user_facts WHERE canonical_user_id IN (${m(ids)})`,
				ids
			),
			buffer: await this.inMemory(
				`DELETE FROM memory_message_buffer WHERE canonical_user_id IN (${m(ids)}) OR author_id IN (${m(forms)})`,
				[...ids, ...forms]
			),
			identities: await this.inMemory(
				`DELETE FROM memory_identities WHERE canonical_user_id IN (${m(ids)}) OR platform_id IN (${m(forms)})`,
				[...ids, ...forms]
			)
		};
	}

	async moveMemory(from, to) {
		const ids = await this.canonicalIds(from);
		const target = `wa_${String(to).split("@")[0]}`;
		const forms = FORMS(from);
		const m = (list) => list.map(() => "?").join(",");
		return {
			facts: await this.inMemory(
				`UPDATE memory_user_facts SET canonical_user_id = ? WHERE canonical_user_id IN (${m(ids)})`,
				[target, ...ids]
			),
			buffer: await this.inMemory(
				`DELETE FROM memory_message_buffer WHERE canonical_user_id IN (${m(ids)}) OR author_id IN (${m(forms)})`,
				[...ids, ...forms]
			),
			identities: await this.inMemory(
				`DELETE FROM memory_identities WHERE canonical_user_id IN (${m(ids)}) OR platform_id IN (${m(forms)})`,
				[...ids, ...forms]
			)
		};
	}

	steps(kind, from, to) {
		const { waifu, jardim } = this.remote();
		if (kind === "erase")
			return [
				["local", () => this.eraseLocal(from)],
				["waifuletes", () => waifu.erase(from)],
				["jardim", () => jardim.erase(from)]
			];
		return [
			["local", () => this.moveLocal(from, to)],
			["waifuletes", () => waifu.move(from, to)],
			["jardim", () => jardim.move(from, to)]
		];
	}
}

function defaultWaifuClient() {
	const base = () =>
		(process.env.WAIFULETES_API_URL || "http://host.docker.internal:3030").replace(/\/+$/, "");
	const headers = () => ({ Authorization: `Bearer ${process.env.WAIFULETES_API_KEY || ""}` });
	const post = async (path, body) =>
		(await axios.post(`${base()}${path}`, body, { headers: headers(), timeout: 30000 })).data?.data;
	return {
		erase: (userId) => post(`/api/private/users/${encodeURIComponent(userId)}/erase`),
		move: (from, to) => post(`/api/private/users/${encodeURIComponent(from)}/move`, { to })
	};
}

function defaultJardimClient() {
	const ShadowGardenClient = require("./ShadowGardenClient");
	const client = new ShadowGardenClient();
	const post = async (path, body) => {
		const res = await fetch(`${client.baseUrl}${path}`, {
			method: "POST",
			headers: client._headers(),
			body: body ? JSON.stringify(body) : undefined
		});
		return client._handleResponse(res, "Falha ao apagar ou mover dados no Jardim");
	};
	return {
		erase: (userId) => post(`/internal/players/${encodeURIComponent(userId)}/erase`),
		move: (from, to) => post(`/internal/players/${encodeURIComponent(from)}/move`, { to })
	};
}

module.exports = {
	UserDataService,
	STORES,
	KEPT,
	FORMS,
	getInstance: () => UserDataService.getInstance()
};
