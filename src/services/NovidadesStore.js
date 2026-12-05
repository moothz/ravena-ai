// src/services/NovidadesStore.js
// Novidades do menu (!cmd, !ajuda etc.): textos curtos publicados no /admin (aba Avisos &
// Textos → Novidades) que aparecem logo abaixo do cabeçalho (cmd_header.txt) até expirar.
// Persistência simples em JSON (data/novidades.json), escrita atômica (tmp + rename).
//
// Estrutura de cada novidade:
//   { id: number, text: string, publishedAt: number, expiresAt: number, createdBy: string }

"use strict";

const fs = require("fs").promises;
const path = require("path");
const Logger = require("../utils/Logger");

const logger = new Logger("novidades-store");

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 90;
const MAX_TEXT = 2000;

/** Caminho padrão do arquivo de novidades. */
function defaultFile() {
	return path.join(process.cwd(), "data", "novidades.json");
}

/**
 * Valida o texto de uma novidade. Lança Error com mensagem amigável quando inválido.
 * @param {unknown} text
 * @returns {string} texto aparado
 */
function normalizeText(text) {
	const clean = String(text ?? "").trim();
	if (!clean) throw new Error("O texto da novidade é obrigatório.");
	if (clean.length > MAX_TEXT)
		throw new Error(`O texto da novidade tem no máximo ${MAX_TEXT} caracteres.`);
	return clean;
}

/**
 * Converte um valor de expiração (epoch em ms ou data ISO) em timestamp.
 * @param {unknown} value
 * @returns {number|null} null quando ausente/sem formato
 */
function toTimestamp(value) {
	if (value === undefined || value === null || value === "") return null;
	const ts = typeof value === "number" ? value : new Date(value).getTime();
	return Number.isFinite(ts) ? Math.round(ts) : null;
}

class NovidadesStore {
	/**
	 * @param {{ file?: string }} [opts] - file: caminho alternativo (testes)
	 */
	constructor(opts = {}) {
		this.file = opts.file || defaultFile();
	}

	async readAll() {
		try {
			const raw = await fs.readFile(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) {
				logger.warn(`${this.file} não contém uma lista; ignorando.`);
				return [];
			}
			return parsed.filter((n) => n && typeof n === "object" && Number.isFinite(Number(n.id)));
		} catch (err) {
			if (err.code === "ENOENT") return [];
			// Arquivo corrompido: não sobrescreve em silêncio; quem lê decide o que fazer.
			throw new Error(`Falha ao ler ${this.file}: ${err.message}`);
		}
	}

	async listAll() {
		const list = await this.readAll();
		return [...list].sort(
			(a, b) => Number(a.publishedAt || 0) - Number(b.publishedAt || 0) || a.id - b.id
		);
	}

	/** Ativas agora (expiração no futuro), em ordem de publicação. */
	async listActive(now = Date.now()) {
		const list = await this.readAll();
		return list
			.filter((n) => Number(n.expiresAt) > now)
			.sort((a, b) => Number(a.publishedAt || 0) - Number(b.publishedAt || 0) || a.id - b.id);
	}

	async _write(entries) {
		const dir = path.dirname(this.file);
		await fs.mkdir(dir, { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		await fs.writeFile(tmp, JSON.stringify(entries, null, 2), "utf8");
		await fs.rename(tmp, this.file);
	}

	/**
	 * Publica uma novidade. Sem expiresAt, vale DEFAULT_DAYS dias (7).
	 * @param {{ text?: unknown, expiresAt?: unknown, days?: unknown, createdBy?: string }} input
	 */
	async create({ text, expiresAt, days, createdBy = "admin" } = {}) {
		const clean = normalizeText(text);
		let expires = toTimestamp(expiresAt);
		if (expires === null) {
			let spanDays = DEFAULT_DAYS;
			if (days !== undefined && days !== null && days !== "") {
				spanDays = Number(days);
				if (!Number.isInteger(spanDays) || spanDays < 1 || spanDays > MAX_DAYS)
					throw new Error(`"dias" deve ser um inteiro entre 1 e ${MAX_DAYS}.`);
			}
			expires = Date.now() + spanDays * DAY_MS;
		} else if (expires <= Date.now()) {
			throw new Error("A expiração precisa ser depois de agora.");
		}
		const entries = await this.readAll();
		const id = entries.reduce((max, n) => Math.max(max, Number(n.id) || 0), 0) + 1;
		const entry = {
			id,
			text: clean,
			publishedAt: Date.now(),
			expiresAt: expires,
			createdBy: String(createdBy || "admin").slice(0, 64)
		};
		entries.push(entry);
		await this._write(entries);
		logger.info(`Novidade #${id} publicada por ${entry.createdBy}.`);
		return entry;
	}

	/**
	 * Atualiza texto e/ou expiração. No PUT, expiração no passado é aceita (encerra a novidade).
	 * @param {number} id
	 * @param {{ text?: unknown, expiresAt?: unknown }} patch
	 */
	async update(id, { text, expiresAt } = {}) {
		const target = Number(id);
		if (!Number.isInteger(target) || target < 1) throw new Error("Id de novidade inválido.");
		const entries = await this.readAll();
		const entry = entries.find((n) => Number(n.id) === target);
		if (!entry) return null;
		if (text !== undefined) entry.text = normalizeText(text);
		if (expiresAt !== undefined) {
			const expires = toTimestamp(expiresAt);
			if (expires === null) throw new Error("Data de expiração inválida.");
			entry.expiresAt = expires;
		}
		await this._write(entries);
		return entry;
	}

	/** Remove uma novidade pelo id. true quando Removeu alguma. */
	async remove(id) {
		const target = Number(id);
		if (!Number.isInteger(target) || target < 1) return false;
		const entries = await this.readAll();
		const rest = entries.filter((n) => Number(n.id) !== target);
		if (rest.length === entries.length) return false;
		await this._write(rest);
		logger.info(`Novidade #${target} removida.`);
		return true;
	}
}

module.exports = {
	NovidadesStore,
	defaultFile,
	normalizeText,
	toTimestamp,
	DEFAULT_DAYS,
	MAX_DAYS,
	MAX_TEXT,
	DAY_MS
};
