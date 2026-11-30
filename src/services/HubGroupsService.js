"use strict";

const crypto = require("crypto");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

const CHECK_TIMEOUT_MS = 4000;
const MAX_GROUPS = 60;
const LIVE_CONCURRENCY = 4;
const CHAT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Grupo que nenhum bot conseguiu ler: espera um pouco antes de tentar de novo, em vez de a cada listagem.
const CHAT_MISS_TTL_MS = 15 * 60 * 1000;
const CHAT_CACHE_MAX = 600;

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
	constructor({ store, database, adminUtils, tokenMinutes, now = Date.now } = {}) {
		this.now = now;
		// group.id -> { chat, bot, at }: evita ir ao whatsgoapi a cada abertura da lista.
		this.chatCache = new Map();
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

	/** Participantes do grupo: do cache de 24 h, ou ao vivo (fresh ignora o cache e o renova). */
	async chatFor(group, { fresh = false } = {}) {
		const hit = this.chatCache.get(group.id);
		const ttl = hit?.chat ? CHAT_CACHE_TTL_MS : CHAT_MISS_TTL_MS;
		if (!fresh && hit && this.now() - hit.at < ttl) return hit;
		let live;
		try {
			live = await withTimeout(this.liveChat(group), CHECK_TIMEOUT_MS);
		} catch (err) {
			this.logger.warn(`[hub] Não consegui ler o grupo ${group?.id}: ${err.message}`);
			live = { chat: null, bot: null };
		}
		const entry = { ...live, at: this.now() };
		this.chatCache.delete(group.id);
		this.chatCache.set(group.id, entry);
		while (this.chatCache.size > CHAT_CACHE_MAX)
			this.chatCache.delete(this.chatCache.keys().next().value);
		return entry;
	}

	/**
	 * Primeira identidade da pessoa que ainda é admin, ou null. O chat já veio de todos os bots
	 * possíveis (liveChat), então o AdminUtils não repete a consulta aos outros bots: sem isso, cada
	 * recusa (ex-admin, ou a identidade que não está no grupo) iria ao whatsgoapi uma vez por bot,
	 * furando o cache. Sem chat lido, valem dono, admins adicionais e o cache de 12 h do AdminUtils.
	 */
	async stillAdmin(userIds, group, options) {
		const live = await this.chatFor(group, options);
		for (const userId of userIds) {
			try {
				const ok = await withTimeout(
					this.adminUtils.isAdmin(userId, group, live.chat, live.bot, false, { crossBot: false }),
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
			const queue = await this.store.groupsForUsers(userIds, MAX_GROUPS);
			const groups = [];
			const worker = async () => {
				for (let row = queue.shift(); row; row = queue.shift()) {
					const group = await this.database.getGroup(row.group_id).catch(() => null);
					if (!group) continue;
					if (!(await this.stillAdmin(userIds, group))) continue;
					groups.push({
						id: row.group_id,
						name: group.name || row.group_name || "Grupo sem nome",
						lastUsedAt: row.last_used_at
					});
				}
			};
			await Promise.all(Array.from({ length: LIVE_CONCURRENCY }, worker));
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
			// Abrir o painel dá acesso: aqui lê ao vivo (1 chamada por clique) e renova o cache.
			const adminUser = await this.stillAdmin(userIds, group, { fresh: true });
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
			if (!saved) {
				telemetry.setAttrs({ "app.outcome": "error" }, span);
				return { error: "failed" };
			}
			telemetry.setAttrs({ "app.outcome": "ok" }, span);
			return { url: `/manage/${token}` };
		});
	}
}

module.exports = { HubGroupsService, getInstance: () => HubGroupsService.getInstance() };
