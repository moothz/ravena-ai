// src/BotAPI/routes/textosRoutes.js
//
// Rotas do painel /admin — área "Avisos & Textos" (public/admin/areas/textos.js).
//
// Textos (arquivos em data/textos, lidos pelo bot via readTexto):
// - GET    /api/admin/textos            lista os .txt existentes (nome, tamanho, tem exemplo)
// - GET    /api/admin/textos/:name      conteúdo (cai no .example.txt quando não há .txt)
// - PUT    /api/admin/textos/:name      { content } grava <name>.txt
// - GET    /api/admin/textos/:name?example=1  conteúdo do .example.txt (referência)
//
// Novidades do menu (data/novidades.json, via NovidadesStore; aparecem no !cmd logo após o
// cmd_header.txt até expirar — padrão 7 dias):
// - GET    /api/admin/novidades            todas (inclusive expiradas)
// - POST   /api/admin/novidades            { text, expiresAt?, days? } publica
// - PUT    /api/admin/novidades/:id        { text?, expiresAt? } atualiza
// - DELETE /api/admin/novidades/:id        remove
//
// Leitura exige sessão de admin (authenticateBasic); escrita exige sessão + JSON same-origin
// (requireSameOriginJson) + limitador estrito, igual às rotas de apoio do admin.
//
// @param {Object} api - Instância da BotAPI

"use strict";

const fs = require("fs").promises;
const path = require("path");
const { requireSameOriginJson } = require("../middleware/security");
const { NovidadesStore, MAX_TEXT } = require("../../services/NovidadesStore");

const MAX_TEXTO_CHARS = 200 * 1024;

/** Caminho do diretório de textos (mesmo usado pelo readTexto nos comandos). */
function textosDir() {
	return path.join(process.cwd(), "data", "textos");
}

/**
 * Normaliza o nome de um texto vindo da URL: aceita "cmd_header", "cmd_header.txt" e
 * "cmd_header.example.txt" e devolve "cmd_header"; null quando não é um nome seguro
 * (sem traversal, sem caminhos — só letras, números, hífen e sublinhado).
 * @param {unknown} raw
 * @returns {string|null}
 */
function sanitizeTextosName(raw) {
	const name = String(raw ?? "")
		.trim()
		.replace(/\.(example\.txt|txt)$/i, "");
	return /^[A-Za-z0-9_-]{1,80}$/.test(name) ? name : null;
}

/** Lista os textos de data/textos (um item por nome base, ordenado). */
async function listTextos(dir) {
	let files = [];
	try {
		files = await fs.readdir(dir);
	} catch (err) {
		if (err.code === "ENOENT") return [];
		throw err;
	}
	const names = new Set();
	for (const file of files) {
		const m = /^([A-Za-z0-9_-]{1,80})\.(example\.txt|txt)$/.exec(file);
		if (m) names.add(m[1]);
	}
	const out = [];
	for (const name of [...names].sort()) {
		let size = null;
		try {
			size = (await fs.stat(path.join(dir, `${name}.txt`))).size;
		} catch {
			/* sem .txt: só o exemplo existe */
		}
		let hasExample = false;
		try {
			await fs.access(path.join(dir, `${name}.example.txt`));
			hasExample = true;
		} catch {
			/* sem exemplo */
		}
		out.push({ name, size, hasExample });
	}
	return out;
}

/**
 * @param {Object} api - Instância da BotAPI
 * @param {{ store?: InstanceType<typeof NovidadesStore>, textosDir?: string }} [opts]
 *        - store/textosDir: injeção para testes; em produção vêm de data/.
 */
function registerTextosRoutes(api, opts = {}) {
	const store = opts.store || new NovidadesStore();
	const dir = typeof opts.textosDir === "string" ? () => opts.textosDir : textosDir;
	const write = [api.authenticateBasic, api.strictLimiter, requireSameOriginJson];

	/* ── Textos (data/textos) ─────────────────────────────────────── */

	api.app.get("/api/admin/textos", api.authenticateBasic, async (req, res) => {
		try {
			const files = await listTextos(dir());
			res.json({ status: "ok", files });
		} catch (error) {
			api.logger.error("Erro ao listar textos:", error);
			res.status(500).json({ status: "error", message: "Erro ao listar os textos." });
		}
	});

	api.app.get("/api/admin/textos/:name", api.authenticateBasic, async (req, res) => {
		const name = sanitizeTextosName(req.params.name);
		if (!name) {
			return res.status(400).json({ status: "error", message: "Nome de texto inválido." });
		}
		try {
			const baseDir = dir();
			if (req.query.example === "1") {
				try {
					const content = await fs.readFile(path.join(baseDir, `${name}.example.txt`), "utf8");
					return res.json({ status: "ok", name, content, fromExample: true });
				} catch (err) {
					if (err.code === "ENOENT") {
						return res
							.status(404)
							.json({ status: "error", message: `Não há exemplo para "${name}".` });
					}
					throw err;
				}
			}
			// Mesma ordem do readTexto: <name>.txt e, se não existe, <name>.example.txt.
			try {
				const content = await fs.readFile(path.join(baseDir, `${name}.txt`), "utf8");
				return res.json({ status: "ok", name, content, fromExample: false });
			} catch (err) {
				if (err.code !== "ENOENT") throw err;
			}
			try {
				const content = await fs.readFile(path.join(baseDir, `${name}.example.txt`), "utf8");
				return res.json({ status: "ok", name, content, fromExample: true });
			} catch (err) {
				if (err.code === "ENOENT") {
					return res
						.status(404)
						.json({ status: "error", message: `O texto "${name}" não existe.` });
				}
				throw err;
			}
		} catch (error) {
			api.logger.error(`Erro ao ler o texto ${name}:`, error);
			res.status(500).json({ status: "error", message: "Erro ao ler o texto." });
		}
	});

	api.app.put("/api/admin/textos/:name", write, async (req, res) => {
		const name = sanitizeTextosName(req.params.name);
		if (!name) {
			return res.status(400).json({ status: "error", message: "Nome de texto inválido." });
		}
		const { content } = req.body || {};
		if (typeof content !== "string") {
			return res.status(400).json({
				status: "error",
				message: 'O campo "content" é obrigatório e deve ser texto.'
			});
		}
		if (content.length > MAX_TEXTO_CHARS) {
			return res.status(400).json({
				status: "error",
				message: `O texto tem no máximo ${MAX_TEXTO_CHARS} caracteres.`
			});
		}
		try {
			const baseDir = dir();
			await fs.mkdir(baseDir, { recursive: true });
			await fs.writeFile(path.join(baseDir, `${name}.txt`), content, "utf8");
			api.logger.info(`Texto ${name}.txt salvo pelo painel.`);
			res.json({
				status: "ok",
				message: `${name}.txt salvo. O bot passa a usar o novo texto na próxima leitura.`,
				name,
				size: Buffer.byteLength(content, "utf8")
			});
		} catch (error) {
			api.logger.error(`Erro ao salvar o texto ${name}:`, error);
			res.status(500).json({ status: "error", message: "Erro ao salvar o texto." });
		}
	});

	/* ── Novidades do menu (data/novidades.json) ──────────────────── */

	api.app.get("/api/admin/novidades", api.authenticateBasic, async (req, res) => {
		try {
			const novidades = await store.listAll();
			res.json({ status: "ok", novidades });
		} catch (error) {
			api.logger.error("Erro ao listar novidades:", error);
			res.status(500).json({ status: "error", message: "Erro ao listar as novidades." });
		}
	});

	api.app.post("/api/admin/novidades", write, async (req, res) => {
		const { text, expiresAt, days } = req.body || {};
		try {
			const novidade = await store.create({
				text,
				expiresAt,
				days,
				createdBy: req.user?.username || "admin"
			});
			res.status(201).json({
				status: "ok",
				message: "Novidade publicada. Ela aparece no menu até expirar.",
				novidade
			});
		} catch (error) {
			const msg = String(error?.message || "");
			if (/obrigat|inválid|máximo|deve ser|inteiro/.test(msg)) {
				return res.status(400).json({ status: "error", message: msg });
			}
			api.logger.error("Erro ao publicar novidade:", error);
			res.status(500).json({ status: "error", message: "Erro ao publicar a novidade." });
		}
	});

	api.app.put("/api/admin/novidades/:id", write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id < 1) {
			return res.status(400).json({ status: "error", message: "Id de novidade inválido." });
		}
		const { text, expiresAt } = req.body || {};
		if (text === undefined && expiresAt === undefined) {
			return res.status(400).json({
				status: "error",
				message: 'Envie "text" e/ou "expiresAt" para atualizar.'
			});
		}
		try {
			const updated = await store.update(id, { text, expiresAt });
			if (!updated) {
				return res.status(404).json({ status: "error", message: "Novidade não encontrada." });
			}
			res.json({ status: "ok", message: "Novidade atualizada.", novidade: updated });
		} catch (error) {
			const msg = String(error?.message || "");
			if (/obrigat|inválid|máximo/.test(msg)) {
				return res.status(400).json({ status: "error", message: msg });
			}
			api.logger.error(`Erro ao atualizar a novidade #${id}:`, error);
			res.status(500).json({ status: "error", message: "Erro ao atualizar a novidade." });
		}
	});

	api.app.delete("/api/admin/novidades/:id", write, async (req, res) => {
		const id = Number(req.params.id);
		if (!Number.isInteger(id) || id < 1) {
			return res.status(400).json({ status: "error", message: "Id de novidade inválido." });
		}
		try {
			const removed = await store.remove(id);
			if (!removed) {
				return res.status(404).json({ status: "error", message: "Novidade não encontrada." });
			}
			res.json({ status: "ok", message: "Novidade removida.", id });
		} catch (error) {
			api.logger.error(`Erro ao remover a novidade #${id}:`, error);
			res.status(500).json({ status: "error", message: "Erro ao remover a novidade." });
		}
	});
}

module.exports = {
	registerTextosRoutes,
	sanitizeTextosName,
	listTextos,
	MAX_NOVIDADE_TEXT: MAX_TEXT
};
