// src/services/AdminIgnoredStore.js
// Lista de serviços/seções de Provedores e Instâncias ignorados nos avisos do painel /admin
// ("Precisa de você", contadores do menu e destaques). Persistência simples em JSON
// (data/admin-ignored.json), escrita atômica (tmp + rename).

"use strict";

const fs = require("fs").promises;
const path = require("path");
const Logger = require("../utils/Logger");

const logger = new Logger("admin-ignored-store");

const VALID_KINDS = new Set(["service", "instance"]);
const MAX_ID_LEN = 120;
const MAX_ENTRIES = 200;

function defaultFile() {
	return path.join(process.cwd(), "data", "admin-ignored.json");
}

function cleanList(value) {
	if (!Array.isArray(value)) return [];
	const seen = new Set();
	const out = [];
	for (const raw of value) {
		const id = String(raw ?? "").trim();
		if (!id || id.length > MAX_ID_LEN || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
		if (out.length >= MAX_ENTRIES) break;
	}
	return out;
}

class AdminIgnoredStore {
	/**
	 * @param {{ file?: string }} [opts] - file: caminho alternativo (testes)
	 */
	constructor(opts = {}) {
		this.file = opts.file || defaultFile();
	}

	async read() {
		try {
			const raw = await fs.readFile(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				logger.warn(`${this.file} não contém um objeto; usando listas vazias.`);
				return { services: [], instances: [] };
			}
			return {
				services: cleanList(parsed.services),
				instances: cleanList(parsed.instances)
			};
		} catch (err) {
			if (err.code === "ENOENT") return { services: [], instances: [] };
			throw new Error(`Falha ao ler ${this.file}: ${err.message}`);
		}
	}

	async _write(data) {
		const dir = path.dirname(this.file);
		await fs.mkdir(dir, { recursive: true });
		const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
		await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
		await fs.rename(tmp, this.file);
	}

	/**
	 * Marca ou desmarca um serviço ou instância como ignorado.
	 * @param {"service"|"instance"} kind
	 * @param {string} id
	 * @param {boolean} ignored
	 * @returns {Promise<{ services: string[], instances: string[] }>}
	 */
	async setIgnored(kind, id, ignored) {
		if (!VALID_KINDS.has(kind)) {
			throw new Error('Tipo inválido: use "service" ou "instance".');
		}
		const cleanId = String(id ?? "").trim();
		if (!cleanId || cleanId.length > MAX_ID_LEN) {
			throw new Error("Identificador inválido.");
		}
		const current = await this.read();
		const key = kind === "service" ? "services" : "instances";
		const list = current[key].filter((item) => item !== cleanId);
		if (ignored) {
			if (list.length >= MAX_ENTRIES) {
				throw new Error(`Limite máximo de ${MAX_ENTRIES} itens ignorados atingido.`);
			}
			list.push(cleanId);
		}
		const next = { ...current, [key]: list };
		await this._write(next);
		return next;
	}
}

module.exports = {
	AdminIgnoredStore,
	defaultFile,
	cleanList,
	VALID_KINDS,
	MAX_ID_LEN,
	MAX_ENTRIES
};
