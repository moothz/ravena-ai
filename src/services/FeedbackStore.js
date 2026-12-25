"use strict";

/**
 * FeedbackStore — persistência de bugs e sugestões da comunidade.
 *
 * SQLite dedicado (`data/sqlites/feedback.db`, tabela `feedback`), no padrão
 * dos stores por banco nomeado (mesmo mecanismo de PvSafetyService/MemoryService).
 *
 * Cada registro guarda o feedback original, o contexto de origem (grupo/PV, bot,
 * plataforma), a mensagem correspondente no grupo de sugestões do Telegram
 * (chat + message_id, para os botões e para casar replies manuais) e o desfecho
 * (status, quem resolveu, link/título/descrição do PR).
 */

const fs = require("fs");
const path = require("path");
const Database = require("../utils/Database");
const Logger = require("../utils/Logger");
const telemetry = require("../telemetry");

const DB_NAME = "feedback";
const MAX_PR_DESCRICAO = 4000;
const MAX_COMENTARIO = 1000;
const MAX_TRIAGEM = 12000;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MB

const MIME_TO_EXT = {
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/png": ".png",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"video/mp4": ".mp4",
	"video/webm": ".webm",
	"video/quicktime": ".mov",
	"video/3gpp": ".3gp",
	"video/x-matroska": ".mkv"
};

/**
 * Classifica o mimetype em "image" ou "video", ou null se não suportado.
 * @param {string} mimetype
 * @returns {"image"|"video"|null}
 */
function classifyMediaMime(mimetype) {
	const clean = String(mimetype || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (clean.startsWith("image/")) return "image";
	if (clean.startsWith("video/")) return "video";
	return null;
}

/**
 * Resolve extensão segura de arquivo a partir do mimetype.
 * @param {string} mimetype
 * @param {"image"|"video"} kind
 * @returns {string}
 */
function resolveMediaExt(mimetype, kind) {
	const clean = String(mimetype || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (MIME_TO_EXT[clean]) return MIME_TO_EXT[clean];
	return kind === "video" ? ".mp4" : ".jpg";
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS feedback (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		tipo TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'aberta',
		user_key TEXT NOT NULL,
		user_alt TEXT,
		user_jid TEXT,
		user_name TEXT,
		platform TEXT,
		bot_id TEXT,
		grupo_jid TEXT,
		grupo_titulo TEXT,
		contexto TEXT,
		texto TEXT NOT NULL,
		telegram_chat_id TEXT,
		telegram_message_id INTEGER,
		telegram_text TEXT,
		user_notified INTEGER NOT NULL DEFAULT 0,
		pr_url TEXT,
		pr_titulo TEXT,
		pr_descricao TEXT,
		comentario TEXT,
		triagem TEXT,
		media_file TEXT,
		media_mimetype TEXT,
		media_kind TEXT,
		media_size INTEGER,
		resolvida_por TEXT,
		resolvida_em INTEGER,
		criado_em INTEGER NOT NULL,
		atualizado_em INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_feedback_user ON feedback(user_key);
	CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status);
	CREATE INDEX IF NOT EXISTS idx_feedback_tg_msg ON feedback(telegram_message_id);
`;

const STATUS = {
	ABERTA: "aberta",
	EM_ANALISE: "em_analise",
	ATENDIDA: "atendida",
	RECUSADA: "recusada",
	CANCELADA: "cancelada"
};

/**
 * Normaliza um id de plataforma para comparação no hub: só dígitos, sem domínio.
 * @param {string} id
 * @returns {string}
 */
function normalizeKey(id) {
	if (!id) return "";
	return String(id).replace(/\D/g, "");
}

/**
 * Trunca a descrição do PR para não estourar a coluna nem o texto enviado ao usuário.
 * @param {string} text
 * @returns {string}
 */
function truncatePrDescricao(text) {
	const clean = String(text || "").trim();
	if (clean.length <= MAX_PR_DESCRICAO) return clean;
	return `${clean.slice(0, MAX_PR_DESCRICAO - 1)}…`;
}

/**
 * Trunca o comentário da equipe para evitar textos gigantes no banco e no WhatsApp.
 * @param {string} text
 * @returns {string}
 */
function truncateComentario(text) {
	const clean = String(text || "").trim();
	if (clean.length <= MAX_COMENTARIO) return clean;
	return `${clean.slice(0, MAX_COMENTARIO - 1)}…`;
}

/**
 * Trunca a triagem automática (texto grande gerado em background) para caber
 * no banco sem estourar a coluna nem a exibição no painel.
 * @param {string} text
 * @returns {string}
 */
function truncateTriagem(text) {
	const clean = String(text || "").trim();
	if (clean.length <= MAX_TRIAGEM) return clean;
	return `${clean.slice(0, MAX_TRIAGEM - 1)}…`;
}

class FeedbackStore {
	constructor(database) {
		this.database = database || Database.getInstance();
		this.logger = new Logger("feedback-store");
		const db = this.database.getSQLiteDb(DB_NAME, SCHEMA);
		if (db && typeof db.run === "function") {
			db.run("ALTER TABLE feedback ADD COLUMN comentario TEXT", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN triagem TEXT", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN media_file TEXT", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN media_mimetype TEXT", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN media_kind TEXT", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN media_size INTEGER", () => {});
			db.run("ALTER TABLE feedback ADD COLUMN telegram_text TEXT", () => {});
		}
	}

	/**
	 * Resolve o diretório onde os anexos de feedback são gravados em disco.
	 * Prioriza `mappers.databasePath` (usado nos testes isolados) antes de `databasePath`.
	 * @returns {string}
	 */
	getMediaDir() {
		const base =
			this.database?.mappers?.databasePath ||
			this.database?.databasePath ||
			path.join(__dirname, "../../data");
		return path.join(base, "feedback-media");
	}

	/**
	 * Salva o buffer de mídia (imagem ou vídeo) em disco e vincula ao registro no feedback.db.
	 * @param {number} id
	 * @param {Object} media
	 * @param {Buffer} media.buffer
	 * @param {string} media.mimetype
	 * @param {"image"|"video"} [media.kind]
	 * @returns {Promise<{file: string, mimetype: string, kind: "image"|"video", size: number, fullPath: string}|null>}
	 */
	async saveMedia(id, { buffer, mimetype, kind } = {}) {
		if (!id || !Buffer.isBuffer(buffer) || buffer.length === 0) return null;
		if (buffer.length > MAX_MEDIA_BYTES) return null;

		const cleanMime = String(mimetype || "")
			.split(";")[0]
			.trim()
			.toLowerCase();
		const resolvedKind = kind || classifyMediaMime(cleanMime);
		if (!resolvedKind) return null;

		const ext = resolveMediaExt(cleanMime, resolvedKind);
		const fileName = `feedback_${id}_${Date.now()}${ext}`;
		const mediaDir = this.getMediaDir();
		const fullPath = path.join(mediaDir, fileName);

		return telemetry.withSpan(
			"feedback media.save",
			{
				attributes: {
					"ravena.feedback.id": id,
					"ravena.feedback.media_kind": resolvedKind,
					"ravena.feedback.media_bytes": buffer.length
				}
			},
			async () => {
				try {
					await fs.promises.mkdir(mediaDir, { recursive: true });
					await fs.promises.writeFile(fullPath, buffer);
					await this.database.dbRun(
						DB_NAME,
						`UPDATE feedback
						 SET media_file = ?, media_mimetype = ?, media_kind = ?, media_size = ?, atualizado_em = ?
						 WHERE id = ?`,
						[
							fileName,
							cleanMime || (resolvedKind === "video" ? "video/mp4" : "image/jpeg"),
							resolvedKind,
							buffer.length,
							Date.now(),
							id
						]
					);
					return {
						file: fileName,
						mimetype: cleanMime || (resolvedKind === "video" ? "video/mp4" : "image/jpeg"),
						kind: resolvedKind,
						size: buffer.length,
						fullPath
					};
				} catch (err) {
					this.logger.error(`[saveMedia] Erro ao salvar anexo do feedback #${id}: ${err.message}`);
					await fs.promises.unlink(fullPath).catch(() => {});
					return null;
				}
			}
		);
	}

	/**
	 * Resolve o caminho absoluto seguro do anexo de um feedback (se existir no disco).
	 * @param {Object|string} rowOrFile
	 * @returns {string|null}
	 */
	getMediaPath(rowOrFile) {
		const raw = typeof rowOrFile === "string" ? rowOrFile : rowOrFile?.media_file;
		if (!raw || typeof raw !== "string") return null;
		const safeName = path.basename(raw);
		if (!safeName || safeName !== raw || safeName.includes("..")) return null;
		const fullPath = path.join(this.getMediaDir(), safeName);
		if (!fs.existsSync(fullPath)) return null;
		return fullPath;
	}

	/**
	 * Cria um registro de feedback e devolve a linha completa (com id).
	 * @param {Object} data
	 * @returns {Promise<Object|null>}
	 */
	async create(data) {
		const now = Date.now();
		return telemetry.withSpan(
			"feedback store.create",
			{ attributes: { "ravena.feedback.tipo": data.tipo || "" } },
			async () => {
				try {
					const result = await this.database.dbRun(
						DB_NAME,
						`INSERT INTO feedback (
							tipo, status, user_key, user_alt, user_jid, user_name, platform, bot_id,
							grupo_jid, grupo_titulo, contexto, texto,
							telegram_chat_id, telegram_message_id, user_notified,
							criado_em, atualizado_em
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
						[
							data.tipo || "sugestao",
							STATUS.ABERTA,
							normalizeKey(data.userKey),
							data.userAlt ? normalizeKey(data.userAlt) : null,
							data.userJid || null,
							data.userName || null,
							data.platform || null,
							data.botId || null,
							data.grupoJid || null,
							data.grupoTitulo || null,
							data.contexto || null,
							data.texto || "",
							data.telegramChatId != null ? String(data.telegramChatId) : null,
							data.telegramMessageId || null,
							now,
							now
						]
					);
					const id = result?.lastID;
					if (!id) return null;
					return await this.getById(id);
				} catch (err) {
					this.logger.error(`[create] Erro ao salvar feedback: ${err.message}`);
					return null;
				}
			}
		);
	}

	/**
	 * Grava chat/message_id da mensagem no grupo de sugestões do Telegram.
	 * @param {number} id
	 * @param {string|number} chatId
	 * @param {number} messageId
	 * @param {string} [text] texto enviado no Telegram (para editar a msg no cancelamento)
	 */
	async setTelegramMessage(id, chatId, messageId, text = null) {
		try {
			await this.database.dbRun(
				DB_NAME,
				"UPDATE feedback SET telegram_chat_id = ?, telegram_message_id = ?, telegram_text = ?, atualizado_em = ? WHERE id = ?",
				[String(chatId), messageId, text, Date.now(), id]
			);
		} catch (err) {
			this.logger.error(
				`[setTelegramMessage] Erro ao gravar msg do Telegram #${id}: ${err.message}`
			);
		}
	}

	/**
	 * Busca um feedback pelo id.
	 * @param {number} id
	 * @returns {Promise<Object|null>}
	 */
	async getById(id) {
		try {
			return (
				(await this.database.dbGet(DB_NAME, "SELECT * FROM feedback WHERE id = ?", [id])) || null
			);
		} catch (err) {
			this.logger.error(`[getById] Erro ao buscar feedback #${id}: ${err.message}`);
			return null;
		}
	}

	/**
	 * Busca um feedback pela message_id no Telegram (casa replies manuais do operador).
	 * @param {number} messageId
	 * @returns {Promise<Object|null>}
	 */
	async getByTelegramMessageId(messageId) {
		try {
			return (
				(await this.database.dbGet(
					DB_NAME,
					"SELECT * FROM feedback WHERE telegram_message_id = ? ORDER BY id DESC LIMIT 1",
					[messageId]
				)) || null
			);
		} catch (err) {
			this.logger.error(
				`[getByTelegramMessageId] Erro ao buscar feedback pela msg ${messageId}: ${err.message}`
			);
			return null;
		}
	}

	/**
	 * Lista feedbacks de um usuário, casando user_key ou user_alt com as chaves
	 * informadas (o hub e o !sugestoes passam os ids de todas as plataformas da conta).
	 * @param {Array<string>} keys chaves já normalizadas (só dígitos)
	 * @param {number} [limit]
	 * @returns {Promise<Array<Object>>}
	 */
	async listByUserKeys(keys, limit = 20) {
		const clean = (Array.isArray(keys) ? keys : []).map((k) => normalizeKey(k)).filter(Boolean);
		if (clean.length === 0) return [];
		const placeholders = clean.map(() => "?").join(", ");
		try {
			return (
				(await this.database.dbAll(
					DB_NAME,
					`SELECT * FROM feedback
					 WHERE user_key IN (${placeholders}) OR user_alt IN (${placeholders})
					 ORDER BY id DESC LIMIT ?`,
					[...clean, ...clean, limit]
				)) || []
			);
		} catch (err) {
			this.logger.error(`[listByUserKeys] Erro ao listar feedbacks: ${err.message}`);
			return [];
		}
	}

	/**
	 * Marca como atendida ou recusada, com desfecho opcional de PR.
	 * @param {number} id
	 * @param {"atendida"|"recusada"} status
	 * @param {Object} [extra]
	 * @param {string} [extra.resolvidaPor]
	 * @param {string} [extra.prUrl]
	 * @param {string} [extra.prTitulo]
	 * @param {string} [extra.prDescricao]
	 * @returns {Promise<Object|null>} linha atualizada
	 */
	async resolve(id, status, extra = {}) {
		const now = Date.now();
		const sets = ["status = ?", "resolvida_por = ?", "resolvida_em = ?", "atualizado_em = ?"];
		const params = [status, extra.resolvidaPor || null, now, now];
		if (extra.prUrl) {
			sets.push("pr_url = ?", "pr_titulo = ?", "pr_descricao = ?");
			params.push(
				extra.prUrl,
				extra.prTitulo || null,
				extra.prDescricao ? truncatePrDescricao(extra.prDescricao) : null
			);
		}
		if (extra.comentario && String(extra.comentario).trim()) {
			sets.push("comentario = ?");
			params.push(truncateComentario(extra.comentario));
		}
		params.push(id);
		try {
			await this.database.dbRun(
				DB_NAME,
				`UPDATE feedback SET ${sets.join(", ")} WHERE id = ?`,
				params
			);
		} catch (err) {
			this.logger.error(`[resolve] Erro ao resolver feedback #${id}: ${err.message}`);
		}
		return await this.getById(id);
	}

	/**
	 * Cancela um feedback pelo próprio usuário (hub/!hub): só dono e só enquanto
	 * estiver "aberta". Marca status "cancelada" com resolvida_por "usuario" —
	 * o registro permanece no banco (cancelamento suave, não apaga a linha).
	 * @param {number} id
	 * @param {Array<string>} keys chaves do usuário (todas as plataformas da conta)
	 * @returns {Promise<{ok: boolean, reason?: string, row?: Object}>}
	 */
	async cancelByUser(id, keys) {
		const row = await this.getById(id);
		if (!row) return { ok: false, reason: "not_found" };
		const clean = (Array.isArray(keys) ? keys : [keys]).map((k) => normalizeKey(k)).filter(Boolean);
		const owns =
			clean.includes(normalizeKey(row.user_key)) ||
			(row.user_alt && clean.includes(normalizeKey(row.user_alt)));
		if (!owns) return { ok: false, reason: "forbidden" };
		if (row.status !== STATUS.ABERTA) {
			return { ok: false, reason: "nao_aberta", status: row.status };
		}
		const now = Date.now();
		try {
			const res = await this.database.dbRun(
				DB_NAME,
				"UPDATE feedback SET status = ?, resolvida_por = ?, resolvida_em = ?, atualizado_em = ? WHERE id = ? AND status = ?",
				[STATUS.CANCELADA, "usuario", now, now, id, STATUS.ABERTA]
			);
			if (res && res.changes === 0) {
				const latest = await this.getById(id);
				return { ok: false, reason: "nao_aberta", status: latest ? latest.status : row.status };
			}
		} catch (err) {
			this.logger.error(`[cancelByUser] Erro ao cancelar feedback #${id}: ${err.message}`);
			return { ok: false, reason: "erro" };
		}
		return { ok: true, row: await this.getById(id) };
	}

	/**
	 * Grava a triagem automática (texto grande) de um feedback, gerada em background
	 * pelo FeedbackTriageService. Não altera status nem campos de desfecho.
	 * @param {number} id
	 * @param {string} texto
	 * @returns {Promise<Object|null>} linha atualizada
	 */
	async setTriagem(id, texto) {
		const clean = String(texto || "").trim();
		if (!id || !clean) return null;
		try {
			await this.database.dbRun(
				DB_NAME,
				"UPDATE feedback SET triagem = ?, atualizado_em = ? WHERE id = ?",
				[truncateTriagem(clean), Date.now(), id]
			);
		} catch (err) {
			this.logger.error(`[setTriagem] Erro ao gravar triagem do feedback #${id}: ${err.message}`);
			return null;
		}
		return await this.getById(id);
	}

	/**
	 * Marca que o usuário já foi avisado do desfecho (evita duplicar notificação
	 * quando o desfecho chega por botão e depois por reply manual com o PR).
	 * @param {number} id
	 */
	async markUserNotified(id) {
		try {
			await this.database.dbRun(
				DB_NAME,
				"UPDATE feedback SET user_notified = 1, atualizado_em = ? WHERE id = ?",
				[Date.now(), id]
			);
		} catch (err) {
			this.logger.error(`[markUserNotified] Erro ao marcar aviso #${id}: ${err.message}`);
		}
	}

	/**
	 * Lista feedbacks para o painel /admin com filtros opcionais e contadores por status.
	 * @param {Object} [opts]
	 * @param {string} [opts.status] aberta | em_analise | atendida | recusada | cancelada
	 * @param {string} [opts.tipo] bug | sugestao | duvida
	 * @param {string} [opts.search] busca livre em texto, autor, grupo, comentário, PR ou #id
	 * @param {number} [opts.limit]
	 * @param {number} [opts.offset]
	 * @returns {Promise<{items: Array<Object>, counts: {total: number, aberta: number, atendida: number, recusada: number}}>}
	 */
	async listAll({ status, tipo, search, limit = 100, offset = 0 } = {}) {
		const where = [];
		const params = [];

		if (status && Object.values(STATUS).includes(status)) {
			where.push("status = ?");
			params.push(status);
		}
		if (tipo === "bug" || tipo === "sugestao" || tipo === "duvida") {
			where.push("tipo = ?");
			params.push(tipo);
		}
		const q = String(search || "").trim();
		if (q) {
			const idNum = /^#?(\d+)$/.exec(q);
			if (idNum) {
				where.push("id = ?");
				params.push(Number(idNum[1]));
			} else {
				const like = `%${q.toLowerCase()}%`;
				where.push(
					`(LOWER(COALESCE(texto, '')) LIKE ? OR LOWER(COALESCE(user_name, '')) LIKE ? OR LOWER(COALESCE(grupo_titulo, '')) LIKE ? OR LOWER(COALESCE(comentario, '')) LIKE ? OR LOWER(COALESCE(pr_url, '')) LIKE ? OR LOWER(COALESCE(pr_titulo, '')) LIKE ?)`
				);
				params.push(like, like, like, like, like, like);
			}
		}

		const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
		const safeOffset = Math.max(Number(offset) || 0, 0);

		try {
			const [items, countRows] = await Promise.all([
				this.database.dbAll(
					DB_NAME,
					`SELECT * FROM feedback ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
					[...params, safeLimit, safeOffset]
				),
				this.database.dbAll(
					DB_NAME,
					"SELECT status, COUNT(*) AS n FROM feedback GROUP BY status",
					[]
				)
			]);
			const counts = { total: 0, aberta: 0, em_analise: 0, atendida: 0, recusada: 0, cancelada: 0 };
			for (const row of countRows || []) {
				const n = Number(row.n) || 0;
				counts.total += n;
				if (row.status in counts) counts[row.status] = n;
			}
			return { items: items || [], counts };
		} catch (err) {
			this.logger.error(`[listAll] Erro ao listar feedbacks: ${err.message}`);
			return {
				items: [],
				counts: { total: 0, aberta: 0, em_analise: 0, atendida: 0, recusada: 0, cancelada: 0 }
			};
		}
	}

	/**
	 * Ranking read-only de colaboradores (feedback #92): agrega por user_key
	 * apenas feedbacks atendidos de tipo bug/sugestao. É uma proxy de volume,
	 * não de utilidade — a curadoria manual continua obrigatória antes de
	 * qualquer prêmio. Desempate: mais bugs atendidos, depois primeiro
	 * registro mais antigo.
	 * @param {Object} [opts]
	 * @param {number} [opts.limit] máximo de colaboradores (1..100, padrão 10)
	 * @param {number} [opts.since] criado_em mínimo (ms epoch) para recorte por season
	 * @returns {Promise<Array<{userKey: string, userName: string|null, total: number, bugs: number, sugestoes: number, prs: number, firstCreated: number, lastCreated: number}>>}
	 * `prs` conta PRs DISTINTOS vinculados (pr_url não vazio) aos atendidos do
	 * jogador — nem todo atendido gera modificação de código, então atendidos
	 * sem PR contam no `total`, mas não em `prs`.
	 */
	async getContributorsRanking({ limit = 10, since } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
		const where = ["status = ?", "tipo IN ('bug', 'sugestao')"];
		const params = [STATUS.ATENDIDA];
		if (Number.isFinite(Number(since)) && Number(since) > 0) {
			where.push("criado_em >= ?");
			params.push(Number(since));
		}
		try {
			const rows =
				(await this.database.dbAll(
					DB_NAME,
					`SELECT user_key, user_name, tipo, criado_em, pr_url FROM feedback
					 WHERE ${where.join(" AND ")} ORDER BY criado_em ASC`,
					params
				)) || [];
			const byUser = new Map();
			for (const row of rows) {
				const key = normalizeKey(row.user_key);
				if (!key) continue;
				let entry = byUser.get(key);
				if (!entry) {
					entry = {
						userKey: key,
						userName: row.user_name || null,
						total: 0,
						bugs: 0,
						sugestoes: 0,
						prUrls: new Set(),
						firstCreated: row.criado_em,
						lastCreated: row.criado_em
					};
					byUser.set(key, entry);
				}
				entry.total += 1;
				if (row.tipo === "bug") entry.bugs += 1;
				else if (row.tipo === "sugestao") entry.sugestoes += 1;
				if (row.pr_url && String(row.pr_url).trim()) entry.prUrls.add(String(row.pr_url).trim());
				if (row.user_name) entry.userName = row.user_name;
				entry.lastCreated = Math.max(entry.lastCreated, row.criado_em);
			}
			return [...byUser.values()]
				.map(({ prUrls, ...entry }) => ({ ...entry, prs: prUrls.size }))
				.sort((a, b) => b.total - a.total || b.bugs - a.bugs || a.firstCreated - b.firstCreated)
				.slice(0, safeLimit);
		} catch (err) {
			this.logger.error(`[getContributorsRanking] Erro: ${err.message}`);
			return [];
		}
	}

	/**
	 * Atualiza campos editáveis de um feedback pelo painel /admin.
	 * Campos omitidos (undefined) não são alterados; string vazia limpa campos opcionais.
	 * @param {number} id
	 * @param {Object} patch
	 * @returns {Promise<Object|null>}
	 */
	async updateAdmin(id, patch = {}) {
		const current = await this.getById(id);
		if (!current) return null;

		const now = Date.now();
		const sets = ["atualizado_em = ?"];
		const params = [now];

		if (patch.tipo === "bug" || patch.tipo === "sugestao" || patch.tipo === "duvida") {
			sets.push("tipo = ?");
			params.push(patch.tipo);
		}
		if (patch.status && Object.values(STATUS).includes(patch.status)) {
			sets.push("status = ?");
			params.push(patch.status);
			if (patch.status === STATUS.ABERTA || patch.status === STATUS.EM_ANALISE) {
				sets.push("resolvida_por = NULL", "resolvida_em = NULL");
			} else if (
				current.status === STATUS.ABERTA ||
				current.status === STATUS.EM_ANALISE ||
				!current.resolvida_em
			) {
				sets.push("resolvida_por = ?", "resolvida_em = ?");
				params.push(patch.resolvidaPor || "admin", now);
			}
		}
		if (patch.texto !== undefined) {
			const cleanText = String(patch.texto || "").trim();
			if (cleanText) {
				sets.push("texto = ?");
				params.push(cleanText);
			}
		}
		if (patch.comentario !== undefined) {
			const clean = String(patch.comentario || "").trim();
			sets.push("comentario = ?");
			params.push(clean ? truncateComentario(clean) : null);
		}
		if (patch.triagem !== undefined) {
			const clean = String(patch.triagem || "").trim();
			sets.push("triagem = ?");
			params.push(clean ? truncateTriagem(clean) : null);
		}
		if (patch.prUrl !== undefined) {
			const clean = String(patch.prUrl || "").trim();
			sets.push("pr_url = ?");
			params.push(clean || null);
		}
		if (patch.prTitulo !== undefined) {
			const clean = String(patch.prTitulo || "").trim();
			sets.push("pr_titulo = ?");
			params.push(clean || null);
		}
		if (patch.prDescricao !== undefined) {
			const clean = String(patch.prDescricao || "").trim();
			sets.push("pr_descricao = ?");
			params.push(clean ? truncatePrDescricao(clean) : null);
		}

		params.push(id);
		try {
			await this.database.dbRun(
				DB_NAME,
				`UPDATE feedback SET ${sets.join(", ")} WHERE id = ?`,
				params
			);
		} catch (err) {
			this.logger.error(`[updateAdmin] Erro ao atualizar feedback #${id}: ${err.message}`);
		}
		return await this.getById(id);
	}

	/**
	 * Remove um feedback pelo id.
	 * @param {number} id
	 * @returns {Promise<boolean>}
	 */
	async deleteById(id) {
		try {
			const existing = await this.getById(id);
			const res = await this.database.dbRun(DB_NAME, "DELETE FROM feedback WHERE id = ?", [id]);
			const deleted = Boolean(res?.changes > 0);
			if (deleted && existing?.media_file) {
				const mediaPath = this.getMediaPath(existing);
				if (mediaPath) {
					await fs.promises.unlink(mediaPath).catch(() => {});
				}
			}
			return deleted;
		} catch (err) {
			this.logger.error(`[deleteById] Erro ao remover feedback #${id}: ${err.message}`);
			return false;
		}
	}
}

let instance = null;

/**
 * Singleton do store (o schema é aplicado na primeira instanciação).
 * @param {Object} [database]
 * @returns {FeedbackStore}
 */
function getInstance(database) {
	if (!instance) instance = new FeedbackStore(database);
	return instance;
}

module.exports = {
	getInstance,
	FeedbackStore,
	STATUS,
	normalizeKey,
	MAX_MEDIA_BYTES,
	MAX_TRIAGEM,
	classifyMediaMime,
	resolveMediaExt
};
