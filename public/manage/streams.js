import { h, icon, sheet, confirmInline, clone } from "./kit.js";
import { read, write, store } from "./store.js";
import { bubble, lookup } from "./preview.js";
import { pickEmoji, pickMedia, insertAtCursor, rememberCursor } from "./pickers.js";

export const STREAMS = { defaultLimit: 20, maxTitleLength: 100 };

const URL_LIKE = /\/|https?:/i;

export const PLATFORMS = {
	twitch: {
		label: "Twitch",
		videos: false,
		hint: "Só o usuário, sem o link.",
		placeholder: "canaldaana",
		normalize: (v) => v.trim().replace(/^@/, ""),
		check: (v) =>
			URL_LIKE.test(v)
				? "Digite só o usuário, sem o link."
				: /^[A-Za-z0-9_]{2,50}$/.test(v)
					? null
					: "Use de 2 a 50 letras, números ou _.",
		link: (c) => `https://twitch.tv/${c}`
	},
	kick: {
		label: "Kick",
		videos: false,
		hint: "Só o usuário, sem o link.",
		placeholder: "canaldaana",
		normalize: (v) => v.trim().replace(/^@/, ""),
		check: (v) =>
			URL_LIKE.test(v)
				? "Digite só o usuário, sem o link."
				: /^[A-Za-z0-9_]{2,50}$/.test(v)
					? null
					: "Use de 2 a 50 letras, números ou _.",
		link: (c) => `https://kick.com/${c}`
	},
	youtube: {
		label: "YouTube",
		videos: true,
		hint: "O @nome ou o ID do canal (começa com UC). Pode colar o link do canal.",
		placeholder: "@canaldaana",
		normalize: (v) => {
			const s = v.trim().split(/[?#]/)[0];
			const last = s.includes("/") ? s.split("/").filter(Boolean).at(-1) || "" : s;
			return last.replace(/^@/, "");
		},
		check: (v) =>
			/^[A-Za-z0-9_.-]{2,100}$/.test(v) ? null : "Esse não parece um canal do YouTube.",
		link: (c, kind) =>
			kind === "video" ? "https://youtube.com/watch?v=exemplo" : `https://youtube.com/@${c}/live`
	},
	tiktok: {
		label: "TikTok",
		videos: true,
		hint: "O usuário, com ou sem @, sem o link.",
		placeholder: "@canaldaana",
		normalize: (v) => v.trim().replace(/^@/, "").toLowerCase(),
		check: (v) =>
			URL_LIKE.test(v)
				? "Digite só o usuário, sem o link."
				: /^[a-z0-9_.]{2,24}$/.test(v)
					? null
					: "Use de 2 a 24 letras, números, _ ou ponto.",
		link: (c, kind) =>
			kind === "video"
				? `https://www.tiktok.com/@${c}/video/exemplo`
				: `https://www.tiktok.com/@${c}/live`
	}
};

const DEFAULT_TEXT = {
	twitch:
		"⚠️ ATENÇÃO! ⚠️\n\n🌟 *{canal}* está online jogando *{jogo}*!\n_{titulo}_\n\nAssista: {link}",
	kick: "⚠️ ATENÇÃO! ⚠️\n\n🌟 *{canal}* está ao vivo na Kick!\n_{titulo}_\n\nAssista: {link}",
	youtube_video: "🎬 Vídeo novo no canal *{author}*!\n*{title}*\nAssista: {link}",
	youtube_live: "🔴 *{canal}* está AO VIVO no YouTube!\n*{titulo}*\nAssista: {link}",
	tiktok_video: "🎵 Vídeo novo no TikTok de *{author}*!\n{title}\nAssista: {link}",
	tiktok_live: "🔴 *{canal}* está AO VIVO no TikTok!\n*{titulo}*\nAssista: {link}"
};

const VARIABLES = {
	video: ["{author}", "{title}", "{link}", "{canal}"],
	live: ["{canal}", "{titulo}", "{link}"],
	gameLive: ["{canal}", "{titulo}", "{jogo}", "{link}"]
};

const KIND_LABEL = {
	image: "Imagem",
	video: "Vídeo",
	gif: "GIF",
	audio: "Áudio",
	sticker: "Figurinha"
};

const ORDER = Object.keys(PLATFORMS);

export const limit = () => Number(store.session?.streamLimit) || STREAMS.defaultLimit;

const channels = (platform) => (Array.isArray(read(platform)) ? read(platform) : []);

export const total = () => ORDER.reduce((sum, p) => sum + channels(p).length, 0);

const watchesVideos = (platform, entry) =>
	PLATFORMS[platform].videos && entry.notifyVideos !== false;
const watchesLives = (platform, entry) =>
	!PLATFORMS[platform].videos || entry.notifyLives !== false;

function defaults(platform) {
	const videos = PLATFORMS[platform].videos;
	return {
		channel: "",
		notifyVideos: true,
		notifyLives: true,
		mentionAllMembers: false,
		useThumbnail: true,
		useAI: false,
		changeTitleOnEvent: !videos,
		changePhotoOnEvent: false,
		onlineTitle: "",
		offlineTitle: "",
		closeGroupOnLive: false,
		closeGroupDuration: null,
		videoConfig: videos
			? { media: [{ type: "text", content: DEFAULT_TEXT[`${platform}_video`] }] }
			: undefined,
		onConfig: {
			media: [{ type: "text", content: DEFAULT_TEXT[platform] || DEFAULT_TEXT[`${platform}_live`] }]
		},
		offConfig: { media: [] }
	};
}

function sample(platform, channel, kind) {
	const name = channel || "canaldaana";
	const values = {
		"{canal}": name,
		"{nomeCanal}": name,
		"{author}": name,
		"{title}": lookup("{title}", "stream")?.example || "Vlog de domingo",
		"{titulo}": lookup("{titulo}", "stream")?.example || "Jogando até zerar",
		"{jogo}": lookup("{jogo}", "stream")?.example || "Minecraft",
		"{link}": PLATFORMS[platform].link(name, kind)
	};
	return (text) => String(text || "").replace(/\{[^{}\s]+\}/g, (code) => values[code] ?? code);
}

export function checkEntry(platform, entry, { index, list, count, max }) {
	const spec = PLATFORMS[platform];
	if (!entry.channel) return "Escreva o canal.";
	const problem = spec.check(entry.channel);
	if (problem) return problem;
	if (
		list.some(
			(c, i) => i !== index && String(c.channel).toLowerCase() === entry.channel.toLowerCase()
		)
	)
		return `O canal ${entry.channel} já está na lista do ${spec.label}.`;
	if (index === null && count >= max)
		return `O grupo já acompanha ${max} canais, o máximo. Tire um para pôr outro.`;
	const videos = watchesVideos(platform, entry);
	const lives = watchesLives(platform, entry);
	if (!videos && !lives) return "Escolha avisar vídeos novos, lives ou os dois.";
	if (videos && !entry.useAI && !entry.videoConfig?.media?.length)
		return "Escreva a mensagem de vídeo novo ou ligue a mensagem da IA.";
	if (
		lives &&
		!entry.useAI &&
		!entry.onConfig?.media?.length &&
		!entry.changeTitleOnEvent &&
		!entry.changePhotoOnEvent &&
		!entry.closeGroupOnLive
	)
		return "Quando a live começar, a Ravena não faria nada. Escreva a mensagem ou ligue alguma opção.";
	if (lives && entry.changeTitleOnEvent) {
		for (const title of [entry.onlineTitle, entry.offlineTitle])
			if (String(title || "").length > STREAMS.maxTitleLength)
				return `O nome do grupo tem no máximo ${STREAMS.maxTitleLength} letras.`;
	}
	if (lives && entry.closeGroupOnLive && entry.closeGroupDuration !== null) {
		const n = Number(entry.closeGroupDuration);
		if (!Number.isInteger(n) || n < 1)
			return "O tempo com o grupo fechado é um número inteiro de minutos.";
	}
	return null;
}

function toggleRow(id, label, checked, hint, onChange) {
	const input = h("input", { id, type: "checkbox", role: "switch", checked, onChange });
	return h(
		"div",
		{ class: "setting inline" },
		h("label", { class: "setting-label", for: id, text: label }),
		h(
			"div",
			{ class: "setting-control" },
			h("span", { class: "switch" }, input, h("span", { class: "switch-track" }))
		),
		hint ? h("p", { class: "setting-hint", text: hint }) : null
	);
}

function field(id, label, control, hint) {
	return h(
		"div",
		{ class: "field" },
		h("label", { for: id, text: label }),
		control,
		hint ? h("p", { class: "field-hint", text: hint }) : null
	);
}

function messageEditor({ id, title, hint, config, codes, render, ctx }) {
	const local = {};
	const box = h("div", { class: "responses" });
	const preview = h("div", { class: "wa-chat", style: "min-height:0;padding:10px" });
	const textIndex = () => config.media.findIndex((m) => m.type === "text");
	const now = () => {
		const d = new Date();
		return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	};

	const paintPreview = () => {
		const fill = render();
		const bubbles = config.media.map((m) => {
			if (m.type === "text") {
				const node = bubble(fill(m.content), { time: now(), scope: "stream" });
				if (ctx.thumb())
					node.prepend(h("div", { class: "wa-placeholder", text: "Imagem da live ou do vídeo" }));
				return node;
			}
			return bubble(`{${m.type}-${m.content}}${m.caption ? ` ${fill(m.caption)}` : ""}`, {
				time: now(),
				scope: "stream",
				sourceUrl: (file) => local[file]
			});
		});
		preview.replaceChildren(
			...(bubbles.length
				? bubbles
				: [h("p", { class: "field-hint", style: "margin:0", text: "Sem mensagem neste momento." })])
		);
	};

	const text = h("textarea", {
		id,
		class: "textarea",
		rows: 4,
		value: textIndex() >= 0 ? String(config.media[textIndex()].content || "") : "",
		"aria-label": `${title}: texto`,
		onInput: (e) => {
			const value = e.target.value;
			const i = textIndex();
			if (!value.trim()) {
				if (i >= 0) config.media.splice(i, 1);
			} else if (i >= 0) config.media[i].content = value;
			else config.media.unshift({ type: "text", content: value });
			paintPreview();
		}
	});
	rememberCursor(text);

	const chips = h(
		"div",
		{ class: "resp-tools" },
		codes.map((code) =>
			h(
				"button",
				{
					type: "button",
					class: "btn btn-sm mono",
					title: lookup(code, "stream")?.label || code,
					onClick: () => insertAtCursor(text, code)
				},
				code
			)
		),
		h(
			"button",
			{
				type: "button",
				class: "btn btn-sm",
				onClick: async () => {
					const e = await pickEmoji();
					if (e) insertAtCursor(text, e);
				}
			},
			icon("smile"),
			"Emoji"
		)
	);

	function paintMedia() {
		const items = config.media
			.map((m, i) => [m, i])
			.filter(([m]) => m.type !== "text")
			.map(([m, i]) => {
				const withCaption = !["audio", "sticker"].includes(m.type);
				const del = h("div", {});
				del.append(
					h(
						"button",
						{
							type: "button",
							class: "btn",
							"aria-label": `Remover ${KIND_LABEL[m.type] || "mídia"}`,
							onClick: () =>
								confirmInline(del, {
									message: `Remover ${(KIND_LABEL[m.type] || "mídia").toLowerCase()}?`,
									confirmLabel: "Remover",
									onConfirm: async () => {
										config.media.splice(i, 1);
										paintMedia();
										paintPreview();
									}
								})
						},
						icon("trash")
					)
				);
				return h(
					"div",
					{ class: "resp" },
					h(
						"div",
						{ class: "resp-head" },
						h("span", { class: "grow", text: KIND_LABEL[m.type] || m.type }),
						del
					),
					withCaption
						? h(
								"div",
								{ class: "resp-body" },
								h("input", {
									class: "input",
									value: m.caption || "",
									placeholder: "Legenda (opcional)",
									"aria-label": `${title}: legenda de ${(KIND_LABEL[m.type] || "mídia").toLowerCase()}`,
									onInput: (e) => {
										m.caption = e.target.value;
										paintPreview();
									}
								})
							)
						: null
				);
			});
		box.replaceChildren(
			...items,
			h(
				"div",
				{ class: "add-resp" },
				h(
					"button",
					{
						type: "button",
						class: "btn",
						onClick: async () => {
							const media = await pickMedia({
								context: "command",
								allowSticker: false,
								title: `Mídia: ${title.toLowerCase()}`
							});
							if (!media) return;
							local[media.file] = media.localUrl;
							config.media.push({ type: media.kind, content: media.file, caption: "" });
							paintMedia();
							paintPreview();
						}
					},
					icon("image"),
					"Mídia"
				)
			)
		);
	}

	paintMedia();
	paintPreview();
	const section = h(
		"fieldset",
		{ class: "stream-msg" },
		h("legend", { text: title }),
		hint ? h("p", { class: "field-hint", style: "margin:0 0 8px", text: hint }) : null,
		text,
		chips,
		box,
		h("div", { class: "wa", style: "border:0" }, preview)
	);
	section.refresh = paintPreview;
	return section;
}

function openEditor(platformArg, index, onDone, { fixed = false } = {}) {
	let platform = platformArg;
	const existing = index === null ? null : channels(platform)[index];
	const d = existing ? clone(existing) : defaults(platform);
	if (!d.onConfig) d.onConfig = { media: [] };
	if (!Array.isArray(d.onConfig.media)) d.onConfig.media = [];
	if (!d.offConfig) d.offConfig = { media: [] };
	if (!Array.isArray(d.offConfig.media)) d.offConfig.media = [];
	if (PLATFORMS[platform].videos && !Array.isArray(d.videoConfig?.media))
		d.videoConfig = { media: clone(d.onConfig.media) };

	const error = h("p", { class: "setting-error", role: "alert" });
	const body = h("div", {});
	const channel = h("input", {
		id: "st-channel",
		class: "input",
		value: d.channel || "",
		autocomplete: "off",
		autocapitalize: "off",
		spellcheck: "false",
		autofocus: true
	});
	const channelHint = h("p", { class: "field-hint" });
	const platformSelect =
		existing || fixed
			? null
			: h(
					"select",
					{ id: "st-platform", class: "select" },
					ORDER.map((p) =>
						h("option", { value: p, text: PLATFORMS[p].label, selected: p === platform })
					)
				);

	const editors = [];
	const refreshPreviews = () => editors.forEach((e) => e.refresh());
	const ctx = { thumb: () => d.useThumbnail !== false };
	const currentName = () => PLATFORMS[platform].normalize(channel.value);

	function paint() {
		const spec = PLATFORMS[platform];
		channel.placeholder = spec.placeholder;
		channelHint.textContent = spec.hint;
		const videos = watchesVideos(platform, d);
		const lives = watchesLives(platform, d);
		editors.length = 0;
		const parts = [];

		if (spec.videos) {
			parts.push(
				h(
					"div",
					{ class: "two" },
					toggleRow("st-videos", "Avisar vídeos novos", videos, null, (e) => {
						d.notifyVideos = e.target.checked;
						if (d.notifyVideos && !Array.isArray(d.videoConfig?.media))
							d.videoConfig = {
								media: [{ type: "text", content: DEFAULT_TEXT[`${platform}_video`] }]
							};
						paint();
					}),
					toggleRow("st-lives", "Avisar lives", lives, null, (e) => {
						d.notifyLives = e.target.checked;
						paint();
					})
				)
			);
		}

		if (videos) {
			const ed = messageEditor({
				id: "st-video-text",
				title: "Vídeo novo",
				config: d.videoConfig,
				codes: VARIABLES.video,
				render: () => sample(platform, currentName(), "video"),
				ctx
			});
			editors.push(ed);
			parts.push(ed);
		}

		if (lives) {
			const codes = spec.videos ? VARIABLES.live : VARIABLES.gameLive;
			const on = messageEditor({
				id: "st-on-text",
				title: "Quando a live começa",
				config: d.onConfig,
				codes,
				render: () => sample(platform, currentName(), "live"),
				ctx
			});
			const off = messageEditor({
				id: "st-off-text",
				title: "Quando a live acaba",
				hint: "Deixe vazio para não avisar.",
				config: d.offConfig,
				codes,
				render: () => sample(platform, currentName(), "live"),
				ctx: { thumb: () => false }
			});
			editors.push(on, off);
			parts.push(on, off);
		}

		parts.push(
			h(
				"fieldset",
				{ class: "stream-msg" },
				h("legend", { text: "Junto com o aviso" }),
				toggleRow(
					"st-mention",
					"Marcar todo mundo",
					Boolean(d.mentionAllMembers),
					"Todos do grupo recebem notificação, sem aparecer a lista de nomes.",
					(e) => (d.mentionAllMembers = e.target.checked)
				),
				toggleRow(
					"st-thumb",
					"Mandar a imagem da live ou do vídeo",
					d.useThumbnail !== false,
					"A imagem vai junto com o texto, quando a plataforma tiver uma.",
					(e) => {
						d.useThumbnail = e.target.checked;
						refreshPreviews();
					}
				),
				toggleRow(
					"st-ai",
					"Mensagem extra escrita pela IA",
					Boolean(d.useAI),
					"A IA escreve um convite com o jeito da Ravena neste grupo.",
					(e) => (d.useAI = e.target.checked)
				)
			)
		);

		if (lives) {
			const titles = h(
				"div",
				{ class: "two", hidden: !d.changeTitleOnEvent },
				field(
					"st-title-on",
					"Nome na live",
					h("input", {
						id: "st-title-on",
						class: "input",
						value: d.onlineTitle || "",
						maxLength: STREAMS.maxTitleLength,
						placeholder: "Troca OFF por ON no nome",
						onInput: (e) => (d.onlineTitle = e.target.value)
					})
				),
				field(
					"st-title-off",
					"Nome depois da live",
					h("input", {
						id: "st-title-off",
						class: "input",
						value: d.offlineTitle || "",
						maxLength: STREAMS.maxTitleLength,
						placeholder: "Troca ON por OFF no nome",
						onInput: (e) => (d.offlineTitle = e.target.value)
					})
				)
			);
			const duration = field(
				"st-close-min",
				"Por quantos minutos",
				h("input", {
					id: "st-close-min",
					class: "input",
					type: "number",
					min: 1,
					step: 1,
					inputMode: "numeric",
					value: d.closeGroupDuration ?? "",
					placeholder: "Até a live acabar",
					onInput: (e) =>
						(d.closeGroupDuration = e.target.value === "" ? null : Number(e.target.value))
				}),
				"Vazio: o grupo reabre quando a live acaba."
			);
			duration.hidden = !d.closeGroupOnLive;
			parts.push(
				h(
					"fieldset",
					{ class: "stream-msg" },
					h("legend", { text: "Durante a live" }),
					toggleRow(
						"st-title",
						"Mudar o nome do grupo",
						Boolean(d.changeTitleOnEvent),
						"Sem nome escrito, a Ravena troca OFF por ON no nome atual, e volta no fim.",
						(e) => {
							d.changeTitleOnEvent = e.target.checked;
							titles.hidden = !d.changeTitleOnEvent;
						}
					),
					titles,
					toggleRow(
						"st-photo",
						"Mudar a foto do grupo",
						d.changePhotoOnEvent === true,
						"Usa a imagem da live, ou a foto do comando fotoGrupo, e devolve a antiga no fim. A Ravena precisa ser admin.",
						(e) => (d.changePhotoOnEvent = e.target.checked)
					),
					toggleRow(
						"st-close",
						"Fechar o grupo",
						Boolean(d.closeGroupOnLive),
						"Só admins falam enquanto a live roda. A Ravena precisa ser admin.",
						(e) => {
							d.closeGroupOnLive = e.target.checked;
							if (!d.closeGroupOnLive) d.closeGroupDuration = null;
							duration.hidden = !d.closeGroupOnLive;
						}
					),
					duration
				)
			);
		}

		const followed = Array.isArray(store.draft.followedChannels)
			? store.draft.followedChannels
			: [];
		if (followed.length) {
			const chosen = new Set(Array.isArray(d.forwardToChannels) ? d.forwardToChannels : []);
			parts.push(
				h(
					"fieldset",
					{ class: "stream-msg" },
					h("legend", { text: "Repassar para canais do WhatsApp" }),
					followed.map((ch, i) =>
						toggleRow(
							`st-fw-${i}`,
							String(ch.apelido || ch.canal_jid || "Canal"),
							chosen.has(ch.canal_jid),
							null,
							(e) => {
								if (e.target.checked) chosen.add(ch.canal_jid);
								else chosen.delete(ch.canal_jid);
								d.forwardToChannels = [...chosen];
							}
						)
					)
				)
			);
		}

		body.replaceChildren(
			h(
				"div",
				{ class: platformSelect ? "two" : "" },
				platformSelect ? field("st-platform", "Plataforma", platformSelect) : null,
				field("st-channel", "Canal", channel)
			),
			channelHint,
			...parts,
			error
		);
	}

	channel.addEventListener("input", refreshPreviews);
	platformSelect?.addEventListener("change", () => {
		platform = platformSelect.value;
		const fresh = defaults(platform);
		for (const key of ["videoConfig", "onConfig", "offConfig", "changeTitleOnEvent"])
			d[key] = clone(fresh[key]);
		d.notifyVideos = true;
		d.notifyLives = true;
		error.textContent = "";
		paint();
	});

	const apply = h(
		"button",
		{ type: "button", class: "btn btn-primary" },
		icon("check"),
		existing ? "Aplicar" : "Adicionar"
	);
	const removeHost = h("div", {});
	if (existing) {
		removeHost.append(
			h(
				"button",
				{
					type: "button",
					class: "btn btn-danger",
					onClick: () =>
						confirmInline(removeHost, {
							message: `Parar de acompanhar ${existing.channel}?`,
							confirmLabel: "Tirar",
							onConfirm: async () => {
								const next = clone(channels(platform));
								next.splice(index, 1);
								write(platform, next);
								ui.close("removed");
								onDone();
							}
						})
				},
				icon("trash"),
				h("span", { class: "sr-only", text: "Tirar canal" })
			)
		);
	}

	paint();
	const ui = sheet({
		title: existing
			? `${PLATFORMS[platform].label}: ${existing.channel}`
			: fixed
				? `Novo canal do ${PLATFORMS[platform].label}`
				: "Novo canal",
		body,
		foot: [removeHost, apply]
	});
	ui.body.addEventListener("input", () => (error.textContent = ""));
	ui.body.addEventListener("change", () => (error.textContent = ""));

	apply.addEventListener("click", () => {
		const entry = clone(d);
		entry.channel = currentName();
		if (!PLATFORMS[platform].videos && !existing) {
			delete entry.videoConfig;
			delete entry.notifyVideos;
			delete entry.notifyLives;
		}
		if (!entry.closeGroupOnLive) entry.closeGroupDuration = null;
		const list = channels(platform);
		const problem = checkEntry(platform, entry, {
			index,
			list,
			count: total(),
			max: limit()
		});
		if (problem) {
			error.textContent = problem;
			error.scrollIntoView({ block: "nearest" });
			return;
		}
		const next = clone(list);
		if (index === null) next.push(entry);
		else next[index] = entry;
		write(platform, next);
		ui.close("applied");
		onDone();
	});
}

function tags(platform, entry) {
	const out = [];
	if (PLATFORMS[platform].videos) {
		if (watchesVideos(platform, entry)) out.push("Vídeos");
		if (watchesLives(platform, entry)) out.push("Lives");
	}
	if (watchesLives(platform, entry) && entry.closeGroupOnLive)
		out.push(entry.closeGroupDuration ? `Fecha ${entry.closeGroupDuration} min` : "Fecha o grupo");
	if (entry.pausedUntil && new Date(entry.pausedUntil) > new Date()) out.push("Pausado");
	return out;
}

function preview(platform, entry) {
	const config = watchesLives(platform, entry) ? entry.onConfig : entry.videoConfig;
	const text = (config?.media || []).find((m) => m.type === "text")?.content;
	if (text) return String(text).replace(/\s+/g, " ");
	if (entry.useAI) return "Mensagem escrita pela IA";
	return "Sem mensagem";
}

export function streamsWidget(only = null) {
	const platforms = only ? [only] : ORDER;
	const label = only ? PLATFORMS[only].label : null;
	const list = h("div", { class: "cmd-list", "aria-live": "polite" });
	const count = h("span", { class: "badge" });
	const note = h("p", { class: "field-hint", style: "margin:0 0 10px" });
	const add = h(
		"button",
		{
			type: "button",
			class: "btn btn-primary",
			onClick: () => openEditor(only || "twitch", null, paint, { fixed: Boolean(only) })
		},
		icon("plus"),
		"Novo canal"
	);

	function paint() {
		const n = total();
		const max = limit();
		count.textContent = only ? String(channels(only).length) : `${n}/${max}`;
		add.disabled = n >= max;
		note.textContent = only
			? n >= max
				? `O grupo já acompanha ${n} de ${max} canais somando todas as plataformas. Tire um para pôr outro.`
				: `O grupo acompanha ${n} de ${max} canais somando todas as plataformas. Salve na barra de baixo.`
			: "Twitch, Kick, YouTube e TikTok. Salve na barra de baixo.";
		const rows = platforms.flatMap((platform) =>
			channels(platform).map((entry, i) =>
				h(
					"button",
					{ type: "button", class: "cmd-item", onClick: () => openEditor(platform, i, paint) },
					h("span", { class: "cmd-trigger", text: String(entry.channel || "") }),
					h(
						"span",
						{ class: "cmd-meta" },
						only ? null : h("span", { class: "badge", text: PLATFORMS[platform].label }),
						...tags(platform, entry).map((t) => h("span", { class: "badge", text: t }))
					),
					h("span", { class: "cmd-preview", text: preview(platform, entry) })
				)
			)
		);
		list.replaceChildren(
			...(rows.length
				? rows
				: [
						h(
							"div",
							{ class: "empty" },
							h("strong", { text: only ? `Nenhum canal do ${label}` : "Nenhum canal" }),
							PLATFORMS[only || "youtube"].videos || !only
								? "Avise o grupo quando alguém entrar ao vivo ou postar vídeo."
								: "Avise o grupo quando alguém entrar ao vivo."
						)
					])
		);
	}
	paint();

	const title = only ? `Canais do ${label}` : "Avisos de live e vídeos";
	return h(
		"section",
		{ class: "card", "aria-label": title },
		h("div", { class: "card-head" }, h("h2", { text: title }), count),
		h("div", { class: "card-body" }, note, h("div", { class: "toolbar" }, add), list)
	);
}

export const streamsFor = (platform) => () => streamsWidget(platform);
