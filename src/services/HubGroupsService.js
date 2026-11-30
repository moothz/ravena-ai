"use strict";

const crypto = require("crypto");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

const CHECK_TIMEOUT_MS = 4000;
const MAX_GROUPS = 60;

function withTimeout(promise, ms) {
	let timer;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("timeout")), ms);
		})
	]).finally(() => clearTimeout(timer));
}

function randomToken(length = 32) {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let out = "";
	for (let i = 0; i < length; i++) out += chars[crypto.randomInt(chars.length)];
	return out;
}

/**
 * "Meus grupos" do hub: grupos onde a pessoa já abriu o !g-painel e onde ela
 * ainda é admin. O admin é revalidado a cada listagem e a cada abertura.
 */
class HubGroupsService {
	constructor({ store, database, adminUtils, tokenMinutes } = {}) {
		this.logger = new Logger("hub-groups");
		this.store = store || null;
		this.database = database || null;
		this.adminUtils = adminUtils || null;
		this.tokenMinutes = tokenMinutes;
	}

	static getInstance() {
		if (!HubGroupsService.instance) HubGroupsService.instance = new HubGroupsService();
		return HubGroupsService.instance;
	}

	deps() {
		if (!this.store) this.store = require("../utils/WebManagement").getInstance();
		if (!this.database) this.database = require("../utils/Database").getInstance();
		if (!this.adminUtils) this.adminUtils = require("../utils/AdminUtils").getInstance();
		return this;
	}

	/**
	 * Busca os participantes do grupo ao vivo no bot que está nele (o mesmo caminho do !g-painel).
	 * Sem o chat, o AdminUtils cairia no cache de 12 h e quem perdeu o admin ainda passaria.
	 */
	async liveChat(group) {
		const bots = this.database.botInstances || [];
		const preferredId = await this.database.getActiveBotIdForGroup?.(group.id).catch(() => null);
		const ordered = [
			...bots.filter((b) => b && (b.id === preferredId || b.name === preferredId)),
			...bots.filter((b) => b && b.id !== preferredId && b.name !== preferredId)
		].filter(
			(b) =>
				b.isConnected !== false &&
				!(b.useTelegram || b.useDiscord) &&
				(typeof b.isParticipating !== "function" || b.isParticipating(group.id))
		);
		for (const bot of ordered) {
			try {
				const client = bot.client || bot;
				if (typeof client.getChatById !== "function") continue;
				const chat = await client.getChatById(group.id);
				if (chat?.isGroup && !chat.notInGroup && chat.participants?.length) return { chat, bot };
			} catch (err) {
				this.logger.warn(`[hub] Bot ${bot.id} não leu o grupo: ${err.message}`);
			}
		}
		return { chat: null, bot: null };
	}

	async stillAdmin(userIds, group) {
		let live;
		try {
			live = await withTimeout(this.liveChat(group), CHECK_TIMEOUT_MS);
		} catch (err) {
			this.logger.warn(`[hub] Não consegui ler o grupo ${group?.id}: ${err.message}`);
			live = { chat: null, bot: null };
		}
		for (const userId of userIds) {
			try {
				const ok = await withTimeout(
					this.adminUtils.isAdmin(userId, group, live.chat, live.bot),
					CHECK_TIMEOUT_MS
				);
				if (ok) return userId;
			} catch (err) {
				this.logger.warn(`[hub] Não consegui validar admin de ${group?.id}: ${err.message}`);
			}
		}
		return null;
	}

	async list(userIds) {
		return telemetry.withSpan("hub groups.list", {}, async (span) => {
			this.deps();
			const rows = (await this.store.groupsForUsers(userIds)).slice(0, MAX_GROUPS);
			const seen = new Set();
			const groups = [];
			await Promise.all(
				rows.map(async (row) => {
					if (seen.has(row.group_id)) return;
					seen.add(row.group_id);
					const group = await this.database.getGroup(row.group_id).catch(() => null);
					if (!group) return;
					if (!(await this.stillAdmin(userIds, group))) return;
					groups.push({
						id: row.group_id,
						name: group.name || row.group_name || "Grupo sem nome",
						lastUsedAt: row.last_used_at
					});
				})
			);
			groups.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
			telemetry.setAttrs({ "app.outcome": "ok", "ravena.hub.groups_listed": groups.length }, span);
			return groups;
		});
	}

	/** Cria o link do painel (mesmo token do !g-painel), se a pessoa ainda for admin. */
	async open(userIds, groupId, authorName) {
		return telemetry.withSpan("hub groups.open", {}, async (span) => {
			this.deps();
			const known = (await this.store.groupsForUsers(userIds)).find((r) => r.group_id === groupId);
			const group = known ? await this.database.getGroup(groupId).catch(() => null) : null;
			if (!group) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_listed" }, span);
				return { error: "not_found" };
			}
			const adminUser = await this.stillAdmin(userIds, group);
			if (!adminUser) {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": "not_admin" }, span);
				return { error: "not_admin" };
			}
			const minutes =
				this.tokenMinutes ?? parseInt(process.env.MANAGEMENT_TOKEN_DURATION ?? "30", 10);
			const now = new Date();
			const token = randomToken(32);
			const botId =
				(Array.isArray(group.botsInGroup) && group.botsInGroup[0]) ||
				(await this.database.getActiveBotIdForGroup?.(groupId)) ||
				null;
			const saved = await this.store.saveToken({
				token,
				requestNumber: adminUser,
				authorName: authorName || "Hub",
				groupName: group.name,
				groupId,
				botId,
				createdAt: now.toISOString(),
				expiresAt: new Date(now.getTime() + minutes * 60000).toISOString()
			});
			if (!saved) return { error: "failed" };
			telemetry.setAttrs({ "app.outcome": "ok" }, span);
			return { url: `/manage/${token}` };
		});
	}
}

module.exports = { HubGroupsService, getInstance: () => HubGroupsService.getInstance() };
