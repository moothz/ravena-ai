"use strict";

const fs = require("fs");
const path = require("path");
const telemetry = require("../telemetry");

const VARIABLES_FILE = path.join(__dirname, "../../public/manage/variables.json");
const MEDIA_TOKEN = /\{(?:image|video|audio|sticker|stickerGif|gif)-[^}]*\}/g;
const LIMIT_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;

const DRAFT_SCHEMA = {
	type: "json_schema",
	json_schema: {
		name: "custom_command_draft",
		schema: {
			type: "object",
			properties: {
				trigger: { type: "string", description: "Gatilho curto, sem prefixo, em minúsculas." },
				responses: {
					type: "array",
					items: { type: "string" },
					description:
						"De 1 a 10 respostas. Com mais de uma, a Ravena sorteia uma (ou manda todas)."
				},
				sendAllResponses: { type: "boolean" },
				adminOnly: { type: "boolean" },
				reply: { type: "boolean" },
				cooldown: { type: "integer", description: "Segundos entre usos, 0 para sem limite." },
				note: { type: "string", description: "Uma frase curta para o admin sobre o que revisar." }
			},
			required: [
				"trigger",
				"responses",
				"sendAllResponses",
				"adminOnly",
				"reply",
				"cooldown",
				"note"
			],
			additionalProperties: false
		}
	}
};

class DraftRejected extends Error {
	constructor(reason, message) {
		super(message);
		this.reason = reason;
	}
}

function loadVariables() {
	const data = JSON.parse(fs.readFileSync(VARIABLES_FILE, "utf8"));
	const hidden = new Set(data.categories.filter((c) => c.commands === false).map((c) => c.id));
	return data.variables.filter((v) => !hidden.has(v.category));
}

function cleanTrigger(raw, prefix) {
	let trigger = String(raw || "")
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ");
	if (prefix && trigger.startsWith(prefix)) trigger = trigger.slice(prefix.length).trim();
	trigger = trigger.replace(/^[!/.#]+/, "").trim();
	return trigger.slice(0, 40);
}

function freeTrigger(trigger, existing) {
	if (!existing.has(trigger)) return trigger;
	for (let n = 2; n < 100; n++) if (!existing.has(`${trigger}${n}`)) return `${trigger}${n}`;
	return `${trigger}${Date.now() % 1000}`;
}

function normalizeDraft(raw, { prefix = "!", existingTriggers = [] } = {}) {
	if (!raw || typeof raw !== "object")
		throw new DraftRejected("invalid_output", "A IA não devolveu um rascunho válido.");
	const existing = new Set(existingTriggers.map((t) => String(t).toLowerCase()));
	const wanted = cleanTrigger(raw.trigger, prefix);
	if (!wanted)
		throw new DraftRejected(
			"invalid_output",
			"A IA não sugeriu um gatilho. Tente descrever de outro jeito."
		);
	const trigger = freeTrigger(wanted, existing);

	const responses = (Array.isArray(raw.responses) ? raw.responses : [])
		.filter((r) => typeof r === "string")
		.map((r) => r.replace(MEDIA_TOKEN, "").trim().slice(0, 2000))
		.filter(Boolean)
		.slice(0, 10);
	if (!responses.length)
		throw new DraftRejected("invalid_output", "A IA não escreveu nenhuma resposta. Tente de novo.");

	const cooldown = Math.max(0, Math.min(3600, parseInt(raw.cooldown, 10) || 0));
	const notes = [];
	if (trigger !== wanted)
		notes.push(`Já existia ${prefix}${wanted}, então o gatilho virou ${prefix}${trigger}.`);
	if (typeof raw.note === "string" && raw.note.trim()) notes.push(raw.note.trim().slice(0, 240));

	return {
		command: {
			startsWith: trigger,
			responses,
			sendAllResponses: raw.sendAllResponses === true && responses.length > 1,
			adminOnly: raw.adminOnly === true,
			reply: raw.reply !== false,
			cooldown
		},
		note: notes.join(" ") || null
	};
}

function systemPrompt(prefix, variables) {
	const list = variables.map((v) => `- ${v.code}: ${v.label}`).join("\n");
	return `Você monta comandos personalizados para a Ravena, um bot de WhatsApp. O admin do grupo descreve o que quer e você devolve um rascunho em JSON.

Regras:
- O gatilho é curto, sem espaços se der, sem o prefixo "${prefix}", em minúsculas.
- Escreva em português do Brasil, no tom que o admin pedir. Use a formatação do WhatsApp (*negrito*, _itálico_) só quando ajudar.
- Use variáveis apenas desta lista, escritas exatamente assim. Elas são trocadas na hora em que o comando roda:
${list}
- {rndDado-N} aceita qualquer N de lados e {rndDadoRange-A-B} qualquer intervalo.
- Não invente variáveis, links, nomes de pessoas reais nem mídia (imagem, áudio, figurinha). Se o pedido precisar de mídia, escreva só o texto e diga na nota que a mídia deve ser enviada pelo painel.
- Para variedade, crie várias respostas (a Ravena sorteia uma). Use sendAllResponses só se o admin quiser várias mensagens seguidas.
- adminOnly só se o admin pedir. reply true, a não ser que ele peça o contrário. cooldown 0, a não ser que ele peça limite.
- A nota é uma frase curta para o admin: o que conferir ou completar.
- Recuse conteúdo ofensivo, de assédio ou ilegal: devolva um gatilho "revisar" com uma resposta neutra e explique na nota.`;
}

class CommandDraftService {
	constructor({ llm, now = () => Date.now() } = {}) {
		this.llm = llm || null;
		this.now = now;
		this.usage = new Map();
		this.variables = null;
	}

	getLlm() {
		if (!this.llm) this.llm = require("./LLMService").getInstance();
		return this.llm;
	}

	takeQuota(groupId) {
		const now = this.now();
		const recent = (this.usage.get(groupId) || []).filter((t) => now - t < HOUR_MS);
		if (recent.length >= LIMIT_PER_HOUR) {
			this.usage.set(groupId, recent);
			return false;
		}
		recent.push(now);
		this.usage.set(groupId, recent);
		return true;
	}

	draft({ groupId, description, prefix, existingTriggers }) {
		return telemetry.withSpan(
			"management command.ai_draft",
			{ attributes: { "ravena.chat.id": telemetry.chatIdAttr(groupId) } },
			async (span) => {
				const text = String(description || "").trim();
				const reject = (reason, message) => {
					telemetry.setAttrs({ "app.outcome": "rejected", "app.reject.reason": reason }, span);
					throw new DraftRejected(reason, message);
				};
				if (text.length < 8) reject("too_short", "Conte um pouco mais sobre o comando.");
				if (text.length > 600) reject("too_long", "Descreva em até 600 caracteres.");
				if (!this.takeQuota(groupId))
					reject(
						"rate_limit",
						`Você já pediu ${LIMIT_PER_HOUR} rascunhos nesta hora. Tente de novo mais tarde.`
					);

				if (!this.variables) this.variables = loadVariables();
				const answer = await this.getLlm().getCompletion({
					prompt: text,
					systemContext: systemPrompt(prefix, this.variables),
					response_format: DRAFT_SCHEMA,
					temperature: 0.7,
					priority: 4,
					timeout: 45000
				});

				let parsed;
				try {
					parsed = JSON.parse(
						String(answer || "")
							.replace(/```json|```/g, "")
							.trim()
					);
				} catch {
					reject("invalid_output", "A IA não respondeu direito. Tente de novo.");
				}
				try {
					const draft = normalizeDraft(parsed, { prefix, existingTriggers });
					telemetry.setAttrs(
						{
							"app.outcome": "ok",
							"ravena.management.draft_responses": draft.command.responses.length,
							"ravena.management.draft_renamed":
								draft.command.startsWith !== cleanTrigger(parsed.trigger, prefix)
						},
						span
					);
					return draft;
				} catch (err) {
					if (err instanceof DraftRejected)
						telemetry.setAttrs(
							{ "app.outcome": "rejected", "app.reject.reason": err.reason },
							span
						);
					throw err;
				}
			}
		);
	}
}

let instance = null;

module.exports = {
	CommandDraftService,
	DraftRejected,
	normalizeDraft,
	LIMIT_PER_HOUR,
	getInstance: () => (instance ||= new CommandDraftService())
};
