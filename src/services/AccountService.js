"use strict";

const crypto = require("crypto");
const { promisify } = require("util");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const telemetry = require("../telemetry");

const scrypt = promisify(crypto.scrypt);

const DB = "accounts";
const PLATFORMS = ["whatsapp", "telegram", "discord"];
const USERNAME_RULE = /^[a-z0-9_]{3,20}$/;
const RESERVED = new Set([
	"admin",
	"administrador",
	"ravena",
	"ravenabot",
	"moothz",
	"root",
	"suporte",
	"sistema",
	"hub",
	"conta"
]);
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAILS_PER_USERNAME = 5;
const FAILS_PER_IP = 20;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const IP_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const IP_TOUCH_MS = 10 * 60 * 1000;

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS accounts (
		id TEXT PRIMARY KEY,
		username TEXT NOT NULL UNIQUE,
		password_hash TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		last_login_at INTEGER
	);
	CREATE TABLE IF NOT EXISTS account_identities (
		platform TEXT NOT NULL,
		platform_id TEXT NOT NULL,
		account_id TEXT NOT NULL,
		linked_at INTEGER NOT NULL,
		PRIMARY KEY (platform, platform_id),
		UNIQUE (account_id, platform)
	);
	CREATE INDEX IF NOT EXISTS idx_account_identities_account ON account_identities(account_id);
	CREATE TABLE IF NOT EXISTS account_sessions (
		token_hash TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		last_seen_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
	CREATE TABLE IF NOT EXISTS account_codes (
		code_hash TEXT PRIMARY KEY,
		platform TEXT NOT NULL,
		platform_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS account_ips (
		account_id TEXT NOT NULL,
		ip TEXT NOT NULL,
		first_seen_at INTEGER NOT NULL,
		last_seen_at INTEGER NOT NULL,
		hits INTEGER NOT NULL DEFAULT 1,
		PRIMARY KEY (account_id, ip)
	);
	CREATE INDEX IF NOT EXISTS idx_account_ips_ip ON account_ips(ip);
`;

class AccountError extends Error {
	constructor(reason, message, status = 400) {
		super(message);
		this.reason = reason;
		this.status = status;
	}
}

const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

function normalizeIdentity(platform, platformId) {
	const p = String(platform || "")
		.toLowerCase()
		.trim();
	if (!PLATFORMS.includes(p))
		throw new AccountError("invalid_platform", "Plataforma desconhecida.");
	const raw = String(platformId || "")
		.split("@")[0]
		.trim();
	const id = p === "whatsapp" ? raw.replace(/\D/g, "") : raw;
	if (!id)
		throw new AccountError(
			"invalid_identity",
			"Não consegui identificar sua conta nessa plataforma."
		);
	return { platform: p, platformId: id };
}

function checkUsername(raw) {
	const username = String(raw || "")
		.trim()
		.toLowerCase();
	if (!USERNAME_RULE.test(username))
		throw new AccountError(
			"invalid_username",
			"O usuário tem de 3 a 20 caracteres: letras minúsculas, números e _."
		);
	if (RESERVED.has(username))
		throw new AccountError("reserved_username", "Esse nome de usuário não está disponível.");
	return username;
}

function checkPassword(raw) {
	const password = String(raw ?? "");
	if (password.length < PASSWORD_MIN)
		throw new AccountError(
			"weak_password",
			`A senha precisa de pelo menos ${PASSWORD_MIN} caracteres.`
		);
	if (password.length > PASSWORD_MAX)
		throw new AccountError(
			"weak_password",
			`A senha pode ter no máximo ${PASSWORD_MAX} caracteres.`
		);
	return password;
}

async function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const key = await scrypt(password, salt, SCRYPT.keylen, {
		N: SCRYPT.N,
		r: SCRYPT.r,
		p: SCRYPT.p
	});
	return [
		"scrypt",
		SCRYPT.N,
		SCRYPT.r,
		SCRYPT.p,
		salt.toString("base64"),
		key.toString("base64")
	].join("$");
}

async function verifyPassword(password, stored) {
	const [algo, N, r, p, salt, hash] = String(stored || "").split("$");
	if (algo !== "scrypt" || !salt || !hash) return false;
	const expected = Buffer.from(hash, "base64");
	const key = await scrypt(String(password ?? ""), Buffer.from(salt, "base64"), expected.length, {
		N: Number(N),
		r: Number(r),
		p: Number(p)
	});
	return crypto.timingSafeEqual(key, expected);
}

const DUMMY_HASH =
	"scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$" + Buffer.alloc(64).toString("base64");

class AccountService {
	constructor({ database, linkService, now = () => Date.now() } = {}) {
		this.logger = new Logger("account-service");
		this.database = database || Database.getInstance();
		this.linkService = linkService || null;
		this.now = now;
		this.failures = new Map();
		this.ipTouches = new Map();
		this.database.getSQLiteDb(DB, SCHEMA);
	}

	static getInstance() {
		if (!AccountService.instance) AccountService.instance = new AccountService();
		return AccountService.instance;
	}

	links() {
		if (!this.linkService) this.linkService = require("./AccountLinkService").getInstance();
		return this.linkService;
	}

	run(sql, params) {
		return this.database.dbRun(DB, sql, params);
	}

	get(sql, params) {
		return this.database.dbGet(DB, sql, params);
	}

	all(sql, params) {
		return this.database.dbAll(DB, sql, params);
	}

	async createCode(platform, platformId) {
		const identity = normalizeIdentity(platform, platformId);
		const code = randomToken(18);
		const now = this.now();
		await this.run(
			"DELETE FROM account_codes WHERE expires_at < ? OR (platform = ? AND platform_id = ?)",
			[now, identity.platform, identity.platformId]
		);
		await this.run(
			"INSERT INTO account_codes (code_hash, platform, platform_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
			[sha256(code), identity.platform, identity.platformId, now, now + CODE_TTL_MS]
		);
		const linked = await this.resolveAccount(identity.platform, identity.platformId);
		return { code, expiresAt: now + CODE_TTL_MS, username: linked?.username || null };
	}

	async peekCode(code) {
		if (!code) return null;
		const row = await this.get(
			"SELECT platform, platform_id, expires_at FROM account_codes WHERE code_hash = ?",
			[sha256(code)]
		);
		if (!row || Number(row.expires_at) < this.now()) return null;
		const account = await this.resolveAccount(row.platform, row.platform_id);
		return { platform: row.platform, platformId: row.platform_id, account };
	}

	async consumeCode(code) {
		const found = await this.peekCode(code);
		if (!found)
			throw new AccountError(
				"invalid_code",
				"Este link expirou ou já foi usado. Mande !hub de novo para receber outro.",
				410
			);
		await this.run("DELETE FROM account_codes WHERE code_hash = ?", [sha256(code)]);
		return found;
	}

	async accountForIdentity(platform, platformId) {
		return (
			(await this.get(
				`SELECT a.id, a.username FROM account_identities i JOIN accounts a ON a.id = i.account_id
				 WHERE i.platform = ? AND i.platform_id = ?`,
				[platform, platformId]
			)) || null
		);
	}

	async resolveAccount(platform, platformId) {
		const direct = await this.accountForIdentity(platform, platformId);
		if (direct) return direct;
		if (platform !== "whatsapp") {
			const wa = this.links().getLinkedWhatsApp(platform, platformId);
			return wa ? this.accountForIdentity("whatsapp", wa) : null;
		}
		for (const [other, id] of Object.entries(this.links().getAllLinksForWhatsApp(platformId))) {
			const account = id ? await this.accountForIdentity(other, id) : null;
			if (account) return account;
		}
		return null;
	}

	async register({ username, password, code }) {
		return telemetry.withSpan("account register", {}, async (span) => {
			const name = checkUsername(username);
			const pass = checkPassword(password);
			if (!code)
				throw new AccountError(
					"identity_required",
					"Para criar uma conta, mande !hub para a Ravena no WhatsApp, Telegram ou Discord e abra o link que ela enviar.",
					400
				);
			const claim = await this.peekCode(code);
			if (!claim)
				throw new AccountError(
					"invalid_code",
					"Este link expirou ou já foi usado. Mande !hub de novo para receber outro.",
					410
				);
			if (claim?.account)
				throw new AccountError(
					"identity_taken",
					`Este ${claim.platform} já está na conta @${claim.account.username}. Entre com ela.`,
					409
				);
			if (await this.get("SELECT 1 FROM accounts WHERE username = ?", [name]))
				throw new AccountError("username_taken", "Esse nome de usuário já está em uso.", 409);
			const id = crypto.randomUUID();
			const now = this.now();
			try {
				await this.run(
					"INSERT INTO accounts (id, username, password_hash, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)",
					[id, name, await hashPassword(pass), now, now, now]
				);
			} catch (err) {
				if (/UNIQUE/i.test(err.message))
					throw new AccountError("username_taken", "Esse nome de usuário já está em uso.", 409);
				throw err;
			}
			await this.attachIdentity(id, await this.consumeCode(code));
			telemetry.setAttrs({ "app.outcome": "ok", "ravena.account.platform": claim.platform }, span);
			return { accountId: id, username: name };
		});
	}

	failureKey(kind, value) {
		return `${kind}:${value}`;
	}

	tooManyFailures(username, ip) {
		const now = this.now();
		const count = (key) => {
			const recent = (this.failures.get(key) || []).filter((t) => now - t < FAIL_WINDOW_MS);
			this.failures.set(key, recent);
			return recent.length;
		};
		return (
			count(this.failureKey("u", username)) >= FAILS_PER_USERNAME ||
			count(this.failureKey("ip", ip)) >= FAILS_PER_IP
		);
	}

	noteFailure(username, ip) {
		const now = this.now();
		for (const key of [this.failureKey("u", username), this.failureKey("ip", ip)]) {
			this.failures.set(key, [...(this.failures.get(key) || []), now]);
		}
	}

	async login({ username, password, code, ip = "?" }) {
		return telemetry.withSpan("account login", {}, async (span) => {
			const name = String(username || "")
				.trim()
				.toLowerCase();
			const reject = (reason, message, status) => {
				telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason }, span);
				throw new AccountError(reason, message, status);
			};
			if (this.tooManyFailures(name, ip))
				reject("rate_limit", "Muitas tentativas. Espere 15 minutos e tente de novo.", 429);
			const account = await this.get(
				"SELECT id, username, password_hash FROM accounts WHERE username = ?",
				[name]
			);
			const ok = await verifyPassword(password, account?.password_hash || DUMMY_HASH);
			if (!account || !ok) {
				this.noteFailure(name, ip);
				reject("bad_credentials", "Usuário ou senha incorretos.", 401);
			}
			if (code) {
				const claim = await this.peekCode(code);
				if (!claim)
					reject(
						"invalid_code",
						"Este link expirou ou já foi usado. Mande !hub de novo para receber outro.",
						410
					);
				if (claim.account && claim.account.id !== account.id)
					reject(
						"identity_taken",
						`Este ${claim.platform} já está na conta @${claim.account.username}.`,
						409
					);
				await this.attachIdentity(account.id, await this.consumeCode(code));
			}
			this.failures.delete(this.failureKey("u", name));
			await this.run("UPDATE accounts SET last_login_at = ? WHERE id = ?", [
				this.now(),
				account.id
			]);
			telemetry.setAttrs(
				{ "app.outcome": "ok", "ravena.account.with_identity": Boolean(code) },
				span
			);
			return { accountId: account.id, username: account.username };
		});
	}

	async resetPassword({ code, password }) {
		return telemetry.withSpan("account password.reset", {}, async (span) => {
			const pass = checkPassword(password);
			const claim = await this.peekCode(code);
			if (!claim)
				throw new AccountError(
					"invalid_code",
					"Este link expirou ou já foi usado. Mande !hub de novo para receber outro.",
					410
				);
			if (!claim.account)
				throw new AccountError(
					"no_account",
					"Esta plataforma ainda não está em nenhuma conta. Crie uma.",
					404
				);
			await this.consumeCode(code);
			await this.run("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?", [
				await hashPassword(pass),
				this.now(),
				claim.account.id
			]);
			await this.run("DELETE FROM account_sessions WHERE account_id = ?", [claim.account.id]);
			telemetry.setAttrs({ "app.outcome": "ok" }, span);
			return { accountId: claim.account.id, username: claim.account.username };
		});
	}

	async checkPassword(accountId, password) {
		const account = await this.get("SELECT password_hash FROM accounts WHERE id = ?", [accountId]);
		if (!account || !(await verifyPassword(password, account.password_hash)))
			throw new AccountError("bad_credentials", "A senha não confere.", 401);
	}

	async deleteAccount(accountId) {
		return telemetry.withSpan("account delete", {}, async (span) => {
			const identities = await this.identities(accountId);
			for (const i of identities) {
				if (i.platform === "whatsapp") await this.links().unlinkWhatsApp(i.platformId);
				else await this.links().unlink(i.platform, i.platformId);
				await this.run("DELETE FROM account_codes WHERE platform = ? AND platform_id = ?", [
					i.platform,
					i.platformId
				]);
			}
			for (const table of ["account_identities", "account_sessions", "account_ips"])
				await this.run(`DELETE FROM ${table} WHERE account_id = ?`, [accountId]);
			await this.run("DELETE FROM accounts WHERE id = ?", [accountId]);
			telemetry.setAttrs(
				{ "app.outcome": "ok", "ravena.account.identities": identities.length },
				span
			);
		});
	}

	async changePassword(accountId, { current, next }) {
		const account = await this.get("SELECT password_hash FROM accounts WHERE id = ?", [accountId]);
		if (!account || !(await verifyPassword(current, account.password_hash)))
			throw new AccountError("bad_credentials", "A senha atual não confere.", 401);
		const pass = checkPassword(next);
		await this.run("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?", [
			await hashPassword(pass),
			this.now(),
			accountId
		]);
	}

	async attachIdentity(accountId, { platform, platformId }) {
		const now = this.now();
		const sameKind = await this.get(
			"SELECT platform_id FROM account_identities WHERE account_id = ? AND platform = ?",
			[accountId, platform]
		);
		if (sameKind && sameKind.platform_id !== platformId)
			await this.dropIdentity(accountId, platform, sameKind.platform_id);
		await this.run(
			`INSERT INTO account_identities (platform, platform_id, account_id, linked_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(platform, platform_id) DO NOTHING`,
			[platform, platformId, accountId, now]
		);
		await this.adoptLinks(accountId);
		await this.syncLinks(accountId);
	}

	async claimFree(accountId, platform, platformId) {
		const owner = await this.accountForIdentity(platform, platformId);
		if (owner) return owner.id === accountId;
		await this.run(
			`INSERT INTO account_identities (platform, platform_id, account_id, linked_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(platform, platform_id) DO NOTHING`,
			[platform, platformId, accountId, this.now()]
		);
		return true;
	}

	async adoptLinks(accountId) {
		const owned = async () =>
			new Map((await this.identities(accountId)).map((i) => [i.platform, i.platformId]));
		let mine = await owned();
		if (!mine.has("whatsapp")) {
			for (const platform of ["telegram", "discord"]) {
				const wa = mine.has(platform)
					? this.links().getLinkedWhatsApp(platform, mine.get(platform))
					: null;
				if (wa && (await this.claimFree(accountId, "whatsapp", wa))) break;
			}
			mine = await owned();
		}
		const wa = mine.get("whatsapp");
		if (!wa) return;
		for (const [platform, id] of Object.entries(this.links().getAllLinksForWhatsApp(wa)))
			if (id && !mine.has(platform)) await this.claimFree(accountId, platform, id);
	}

	async onPlatformLinked(platform, platformId, whatsappId) {
		const identity = normalizeIdentity(platform, platformId);
		const wa = normalizeIdentity("whatsapp", whatsappId);
		const current = await this.accountForIdentity(identity.platform, identity.platformId);
		const target = await this.accountForIdentity("whatsapp", wa.platformId);
		if (current && current.id !== target?.id) {
			const currentWa = (await this.identities(current.id)).find((i) => i.platform === "whatsapp");
			if (!target && !currentWa) {
				await this.attachIdentity(current.id, wa);
				return current.username;
			}
			await this.onPlatformUnlinked(identity.platform, identity.platformId);
		}
		if (!target) return null;
		await this.attachIdentity(target.id, identity);
		return target.username;
	}

	async onPlatformUnlinked(platform, platformId) {
		const identity = normalizeIdentity(platform, platformId);
		await this.run("DELETE FROM account_identities WHERE platform = ? AND platform_id = ?", [
			identity.platform,
			identity.platformId
		]);
	}

	async detachIdentity(accountId, platform) {
		const row = await this.get(
			"SELECT platform_id FROM account_identities WHERE account_id = ? AND platform = ?",
			[accountId, platform]
		);
		if (!row) return false;
		if ((await this.identities(accountId)).length <= 1)
			throw new AccountError(
				"last_identity",
				"A conta precisa de pelo menos um vínculo. Vincule outra plataforma antes de tirar esta.",
				409
			);
		await this.dropIdentity(accountId, platform, row.platform_id);
		return true;
	}

	async dropIdentity(accountId, platform, platformId) {
		await this.run("DELETE FROM account_identities WHERE account_id = ? AND platform = ?", [
			accountId,
			platform
		]);
		if (platform !== "whatsapp") return this.links().unlink(platform, platformId);
		for (const other of await this.identities(accountId))
			await this.links().unlink(other.platform, other.platformId);
	}

	async syncLinks(accountId) {
		const list = await this.identities(accountId);
		const wa = list.find((i) => i.platform === "whatsapp");
		if (!wa) return;
		for (const other of list.filter((i) => i.platform !== "whatsapp")) {
			await this.links().linkDirect(other.platform, other.platformId, wa.platformId);
		}
	}

	async identities(accountId) {
		const rows = await this.all(
			"SELECT platform, platform_id, linked_at FROM account_identities WHERE account_id = ? ORDER BY linked_at",
			[accountId]
		);
		return (rows || []).map((r) => ({
			platform: r.platform,
			platformId: r.platform_id,
			linkedAt: r.linked_at
		}));
	}

	async createSession(accountId) {
		const token = randomToken();
		const now = this.now();
		await this.run("DELETE FROM account_sessions WHERE expires_at < ?", [now]);
		await this.run("DELETE FROM account_ips WHERE last_seen_at < ?", [now - IP_RETENTION_MS]);
		await this.run(
			"INSERT INTO account_sessions (token_hash, account_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)",
			[sha256(token), accountId, now, now, now + SESSION_TTL_MS]
		);
		return { token, maxAgeSeconds: Math.floor(SESSION_TTL_MS / 1000) };
	}

	async sessionAccount(token) {
		if (!token) return null;
		const now = this.now();
		const row = await this.get(
			`SELECT s.account_id, s.last_seen_at, a.username, a.created_at FROM account_sessions s
			 JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?`,
			[sha256(token), now]
		);
		if (!row) return null;
		if (now - Number(row.last_seen_at) > 60 * 60 * 1000) {
			await this.run(
				"UPDATE account_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?",
				[now, now + SESSION_TTL_MS, sha256(token)]
			);
		}
		return { accountId: row.account_id, username: row.username, createdAt: row.created_at };
	}

	async noteAccess(accountId, ip) {
		const address = String(ip || "").trim();
		if (!accountId || !address || address === "?") return;
		const now = this.now();
		const key = `${accountId}|${address}`;
		if (now - (this.ipTouches.get(key) || 0) < IP_TOUCH_MS) return;
		this.ipTouches.set(key, now);
		await this.run(
			`INSERT INTO account_ips (account_id, ip, first_seen_at, last_seen_at, hits) VALUES (?, ?, ?, ?, 1)
			 ON CONFLICT(account_id, ip) DO UPDATE SET last_seen_at = excluded.last_seen_at, hits = hits + 1`,
			[accountId, address, now, now]
		);
	}

	async sharedIps() {
		const since = this.now() - IP_RETENTION_MS;
		await this.run("DELETE FROM account_ips WHERE last_seen_at < ?", [since]);
		const rows = await this.all(
			`SELECT i.ip, a.username, i.first_seen_at, i.last_seen_at, i.hits FROM account_ips i
			 JOIN accounts a ON a.id = i.account_id
			 WHERE i.ip IN (SELECT ip FROM account_ips GROUP BY ip HAVING COUNT(DISTINCT account_id) > 1)
			 ORDER BY i.ip, i.last_seen_at DESC`
		);
		const byIp = new Map();
		for (const r of rows || []) {
			if (!byIp.has(r.ip)) byIp.set(r.ip, []);
			byIp.get(r.ip).push({
				username: r.username,
				firstSeenAt: r.first_seen_at,
				lastSeenAt: r.last_seen_at,
				hits: r.hits
			});
		}
		return [...byIp].map(([ip, accounts]) => ({ ip, accounts }));
	}

	async destroySession(token) {
		if (token) await this.run("DELETE FROM account_sessions WHERE token_hash = ?", [sha256(token)]);
	}
}

module.exports = {
	AccountService,
	AccountError,
	normalizeIdentity,
	hashPassword,
	verifyPassword,
	SESSION_TTL_MS,
	CODE_TTL_MS,
	FAILS_PER_USERNAME,
	getInstance: () => AccountService.getInstance()
};
