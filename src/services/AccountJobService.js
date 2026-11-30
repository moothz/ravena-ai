"use strict";

const crypto = require("crypto");
const Logger = require("../utils/Logger");
const Database = require("../utils/Database");
const telemetry = require("../telemetry");
const AccountModule = require("./AccountService");
const UserDataModule = require("./UserDataService");

const { AccountError } = AccountModule;
const DB = "accounts";
const ERASE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 12;
const ERASE_PHRASE = "Eu tenho certeza que quero apagar todos meus dados, agora!";
const PLATFORM_NAMES = { whatsapp: "WhatsApp", telegram: "Telegram", discord: "Discord" };

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS account_jobs (
		id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		payload TEXT NOT NULL,
		status TEXT NOT NULL,
		steps_done TEXT NOT NULL DEFAULT '[]',
		run_after INTEGER NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0,
		last_error TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_account_jobs_due ON account_jobs(status, run_after);
	CREATE INDEX IF NOT EXISTS idx_account_jobs_account ON account_jobs(account_id);
`;

function joinNames(names) {
	if (names.length <= 1) return names.join("");
	return `${names.slice(0, -1).join(", ")} e ${names[names.length - 1]}`;
}

function principalPhrase(keep, drop) {
	return `Apagar os dados de ${joinNames(drop.map((p) => PLATFORM_NAMES[p]))} e usar ${PLATFORM_NAMES[keep]} como principal`;
}

const same = (a, b) =>
	String(a || "")
		.trim()
		.replace(/\s+/g, " ") === b;

class AccountJobService {
	constructor({ database, accounts, userData, now = () => Date.now() } = {}) {
		this.logger = new Logger("account-jobs");
		this.database = database || Database.getInstance();
		this.accounts = accounts || null;
		this.userData = userData || null;
		this.now = now;
		this.running = false;
		this.database.getSQLiteDb(DB, SCHEMA);
	}

	static getInstance() {
		if (!AccountJobService.instance) AccountJobService.instance = new AccountJobService();
		return AccountJobService.instance;
	}

	acc() {
		return this.accounts || AccountModule.getInstance();
	}

	data() {
		return this.userData || UserDataModule.getInstance();
	}

	async pending(accountId) {
		const row = await this.database.dbGet(
			DB,
			"SELECT * FROM account_jobs WHERE account_id = ? AND status IN ('scheduled', 'running', 'failed', 'stuck') ORDER BY created_at DESC LIMIT 1",
			[accountId]
		);
		return row ? this.view(row) : null;
	}

	view(row) {
		return {
			id: row.id,
			kind: row.kind,
			status: row.status,
			runAfter: Number(row.run_after),
			createdAt: Number(row.created_at),
			attempts: Number(row.attempts)
		};
	}

	async ensureNoPending(accountId) {
		const job = await this.pending(accountId);
		if (job)
			throw new AccountError(
				"job_pending",
				job.kind === "erase"
					? "Já existe um pedido para apagar tudo. Cancele antes de fazer outra coisa."
					: "A troca da conta principal ainda está em andamento.",
				409
			);
	}

	async principalOptions(accountId) {
		const identities = await this.acc().identities(accountId);
		const platforms = identities.map((i) => i.platform);
		if (!platforms.includes("whatsapp") || identities.length < 2)
			return { available: false, options: [] };
		return {
			available: true,
			options: identities.map((i) => ({
				platform: i.platform,
				platformId: i.platformId,
				phrase: principalPhrase(
					i.platform,
					platforms.filter((p) => p !== i.platform)
				)
			}))
		};
	}

	async requestPrincipal(accountId, { platform, password, phrase }) {
		return telemetry.withSpan("account principal.request", {}, async (span) => {
			await this.acc().checkPassword(accountId, password);
			await this.ensureNoPending(accountId);
			const { available, options } = await this.principalOptions(accountId);
			const keep = options.find((o) => o.platform === platform);
			if (!available || !keep)
				throw new AccountError(
					"invalid_choice",
					"Escolha uma plataforma da conta. É preciso ter o WhatsApp e mais uma vinculados.",
					400
				);
			if (!same(phrase, keep.phrase))
				throw new AccountError(
					"wrong_phrase",
					"A frase não confere. Digite exatamente como aparece.",
					400
				);
			const wa = options.find((o) => o.platform === "whatsapp").platformId;
			const drop = options.filter((o) => o.platform !== platform).map((o) => o.platformId);
			const steps = [
				...drop.map((id) => ({ op: "erase", from: id })),
				...(platform === "whatsapp" ? [] : [{ op: "move", from: keep.platformId, to: wa }])
			];
			telemetry.setAttrs(
				{ "ravena.account.principal": platform, "ravena.account.job_steps": steps.length },
				span
			);
			const job = await this.create(accountId, "principal", { platform, steps }, this.now());
			return this.run(job.id);
		});
	}

	async requestErase(accountId, { password, code, phrase }) {
		return telemetry.withSpan("account erase.request", {}, async (span) => {
			await this.acc().checkPassword(accountId, password);
			if (!same(phrase, ERASE_PHRASE))
				throw new AccountError(
					"wrong_phrase",
					"A frase não confere. Digite exatamente como aparece.",
					400
				);
			const claim = await this.acc().peekCode(String(code || ""));
			if (!claim || claim.account?.id !== accountId)
				throw new AccountError(
					"proof_required",
					"Mande !hub no privado de uma plataforma da conta e abra o link neste navegador para confirmar.",
					403
				);
			await this.ensureNoPending(accountId);
			await this.acc().consumeCode(code);
			const job = await this.create(accountId, "erase", {}, this.now() + ERASE_GRACE_MS);
			telemetry.setAttrs({ "app.outcome": "ok" }, span);
			return job;
		});
	}

	async cancel(accountId) {
		const res = await this.database.dbRun(
			DB,
			"UPDATE account_jobs SET status = 'cancelled', updated_at = ? WHERE account_id = ? AND kind = 'erase' AND status = 'scheduled'",
			[this.now(), accountId]
		);
		return Boolean(res?.changes);
	}

	async create(accountId, kind, payload, runAfter) {
		const id = crypto.randomUUID();
		const now = this.now();
		await this.database.dbRun(
			DB,
			"INSERT INTO account_jobs (id, account_id, kind, payload, status, run_after, created_at, updated_at) VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?)",
			[id, accountId, kind, JSON.stringify(payload), runAfter, now, now]
		);
		return this.view({
			id,
			kind,
			status: "scheduled",
			run_after: runAfter,
			created_at: now,
			attempts: 0
		});
	}

	async eraseSteps(accountId) {
		const ids = (await this.acc().identities(accountId)).map((i) => i.platformId);
		return [...ids.map((id) => ({ op: "erase", from: id })), { op: "account" }];
	}

	async run(jobId) {
		const row = await this.database.dbGet(DB, "SELECT * FROM account_jobs WHERE id = ?", [jobId]);
		if (!row || !["scheduled", "failed"].includes(row.status)) return row ? this.view(row) : null;
		return telemetry.withCommandSpan(`account job.${row.kind}`, { root: true }, async (span) => {
			const payload = JSON.parse(row.payload);
			const steps = row.kind === "erase" ? await this.eraseSteps(row.account_id) : payload.steps;
			const done = new Set(JSON.parse(row.steps_done || "[]"));
			const save = (status, extra = {}) =>
				this.database.dbRun(
					DB,
					"UPDATE account_jobs SET status = ?, steps_done = ?, attempts = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?",
					[
						status,
						JSON.stringify([...done]),
						Number(row.attempts) + 1,
						extra.error ?? null,
						extra.runAfter ?? Number(row.run_after),
						this.now(),
						jobId
					]
				);
			await save("running");
			try {
				for (const step of steps) {
					if (step.op === "account") {
						if (!done.has("account")) await this.acc().deleteAccount(row.account_id);
						done.add("account");
						continue;
					}
					for (const [system, fn] of this.data().steps(step.op, step.from, step.to)) {
						const key = `${step.op}:${step.from}:${system}`;
						if (done.has(key)) continue;
						await telemetry.withSpan(
							"account job.step",
							{ attributes: { "ravena.userdata.op": step.op, "ravena.userdata.system": system } },
							() => fn()
						);
						done.add(key);
						await save("running");
					}
				}
				await save("done");
				telemetry.setAttrs({ "app.outcome": "ok", "ravena.account.job_steps": done.size }, span);
				return { ...this.view(row), status: "done" };
			} catch (err) {
				const attempts = Number(row.attempts) + 1;
				const status = attempts >= MAX_ATTEMPTS ? "stuck" : "failed";
				await save(status, {
					error: String(err?.message || err).slice(0, 300),
					runAfter: this.now() + RETRY_MS
				});
				telemetry.recordError(span, err);
				this.logger.error(
					`[account-jobs] Job ${row.kind} parou (tentativa ${attempts}):`,
					err?.message || err
				);
				return { ...this.view(row), status };
			}
		});
	}

	async runDue() {
		if (this.running) return 0;
		this.running = true;
		try {
			const rows = await this.database.dbAll(
				DB,
				"SELECT id FROM account_jobs WHERE status IN ('scheduled', 'failed') AND run_after <= ? ORDER BY run_after LIMIT 20",
				[this.now()]
			);
			for (const r of rows || []) await this.run(r.id);
			return (rows || []).length;
		} finally {
			this.running = false;
		}
	}

	start(intervalMs = RETRY_MS) {
		if (this.timer) return;
		this.timer = setInterval(() => {
			this.runDue().catch((err) => this.logger.error("[account-jobs] Falha ao rodar jobs:", err));
		}, intervalMs);
		this.timer.unref?.();
	}
}

module.exports = {
	AccountJobService,
	ERASE_PHRASE,
	ERASE_GRACE_MS,
	principalPhrase,
	getInstance: () => AccountJobService.getInstance()
};
