/*
 * Bloqueios: bloqueio geral da Ravena, blocklist do WhatsApp por instância,
 * "bloquear tudo" interativo (grupos em comum → sair + bloquear membros) e auditoria.
 * Rotas: #/bloqueios (lista) e #/bloqueios/auditoria.
 */

import {
	h,
	api,
	invalidate,
	subnav,
	card,
	dataTable,
	pill,
	note,
	empty,
	loading,
	toast,
	field,
	dateFmt,
	buildHash,
	loadAreaCss
} from "../core.js";

const AREA = "bloqueios";
const enc = encodeURIComponent;

/** Espelho client-side de BlocksService.parsePhoneList (dígitos, dedupe). */
function parsePhones(text) {
	const seen = new Set();
	const out = [];
	for (const token of String(text || "").split(/[,;\n\r]+/)) {
		const digits = token.split("@")[0].replace(/\D/g, "");
		if (digits.length >= 10 && digits.length <= 15 && !seen.has(digits)) {
			seen.add(digits);
			out.push(digits);
		}
	}
	return out;
}

async function writeJson(path, method, body) {
	const res = await fetch(path, {
		method,
		credentials: "same-origin",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const json = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(json.message || `HTTP ${res.status}`);
	return json;
}

const mono = (text) => h("span", { class: "mono", text: String(text ?? "—") });
const when = (v) => (v ? dateFmt(v) : "—");

function actionLabel(action) {
	return {
		block: "Bloqueou",
		unblock: "Desbloqueou",
		refresh: "Atualizou lista",
		block_tudo: "Bloqueou tudo",
		leave_group: "Saiu do grupo",
		block_member: "Bloqueou membro",
		known_spammer: "Known spammer",
		known_spammer_remove: "Saiu dos known spammers",
		reason: "Motivo"
	}[action] || action;
}

/* ── Modal de confirmação de instâncias ─────────────────────────── */

function openInstanceConfirm({ root, title, numbers, mode, onConfirm }) {
	const overlay = h("div", { class: "bl-overlay" });
	const panel = h("div", { class: "bl-modal", role: "dialog", "aria-modal": "true", "aria-label": title });
	overlay.append(panel);
	document.body.append(overlay);

	const close = () => overlay.remove();
	overlay.addEventListener("mousedown", (ev) => {
		if (ev.target === overlay) close();
	});
	panel.addEventListener("keydown", (ev) => {
		if (ev.key === "Escape") close();
	});

	const instances = [];
	let generalChecked = mode !== "tudo";
	let reason = "";

	const instanceBox = h("div", { class: "bl-instances" }, loading("Carregando instâncias…"));
	const body = h(
		"div",
		{ class: "bl-modal-body stack" },
		h("p", { class: "note-in", text: `${numbers.length} número(s): ${numbers.join(", ")}` }),
		instanceBox,
		field({
			label: "Também no bloqueio geral da Ravena",
			name: "general",
			type: "checkbox",
			value: generalChecked,
			attrs: { id: "bl-general" }
		}),
		field({
			label: "Também adicionar na lista de known spammers",
			name: "knownSpammer",
			type: "checkbox",
			attrs: { id: "bl-known-spammer" }
		}),
		field({
			label: "Motivo (opcional)",
			name: "reason",
			type: "text",
			placeholder: "ex.: spam, flood, ofensa…",
			hint: "Sem motivo, o bloqueio fica sem motivo (padrão)."
		})
	);
	const cancel = h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar", onclick: close });
	const go = h("button", {
		type: "button",
		class: "btn btn-danger",
		text: mode === "tudo" ? "Continuar" : "Bloquear",
		onclick: async () => {
			go.disabled = true;
			try {
				const selected = [...instanceBox.querySelectorAll("input[data-instance]:checked")].map((c) => c.dataset.instance);
				const generalEl = panel.querySelector("#bl-general");
				generalChecked = Boolean(generalEl?.checked);
				const knownSpammer = Boolean(panel.querySelector("#bl-known-spammer")?.checked);
				reason = panel.querySelector('input[name="reason"]')?.value.trim() || null;
				close();
				await onConfirm({ instanceIds: selected, general: generalChecked, knownSpammer, reason });
			} catch (err) {
				toast(err.message || "Não deu certo", { kind: "error" });
			} finally {
				go.disabled = false;
			}
		}
	});
	panel.append(
		h("div", { class: "bl-modal-hd" }, h("h2", { class: "bl-modal-title", text: title }), cancel),
		body,
		h("div", { class: "form-actions" }, h("span"), go)
	);

	api("/api/admin/blocks/instances", { fresh: true })
		.then((res) => {
			const list = res?.data || [];
			if (!list.length) {
				instanceBox.replaceChildren(empty("Nenhuma instância disponível."));
				return;
			}
			const group = (label, items) => {
				if (!items.length) return null;
				return h(
					"fieldset",
					{ class: "bl-inst-group" },
					h("legend", { text: label }),
					items.map((inst) =>
						h(
							"label",
							{ class: "fld fld-check bl-inst" },
							h("input", {
								type: "checkbox",
								"data-instance": inst.id,
								checked: !inst.privado
							}),
							h(
								"span",
								null,
								inst.name,
								inst.privado ? pill("privada") : null,
								!inst.enabled ? pill("desativada") : null
							)
						)
					)
				);
			};
			instanceBox.replaceChildren(
				h(
					"div",
					{ class: "stack" },
					group("Instâncias públicas", list.filter((i) => !i.privado)),
					group("Instâncias privadas", list.filter((i) => i.privado)),
					note("Não-privadas marcadas por padrão; privadas, por último.")
				)
			);
			instances.push(...list);
			const first = instanceBox.querySelector("input[data-instance]");
			if (first) first.focus();
		})
		.catch((err) => instanceBox.replaceChildren(h("p", { class: "note-in", text: `Erro: ${err.message}` })));
	return { instances, close };
}

/* ── Card superior: novo bloqueio ───────────────────────────────── */

function renderActionCard(root, ctx) {
	const textarea = h("textarea", {
		class: "bl-phones",
		rows: 3,
		placeholder: "+55 55 9999-8888, 5511999991111, 55 8888-7777@s.whatsapp.net…",
		"aria-label": "Números para bloquear"
	});
	const invalid = h("p", { class: "bl-invalid", hidden: true, text: "" });
	const hint = h("p", { class: "note-in", text: "Um ou mais números, separados por vírgula ou quebra de linha. Aceita +55, espaços, hífens e sufixos @c.us/@s.whatsapp.net/@lid." });

	const submit = async (mode) => {
		const numbers = parsePhones(textarea.value);
		if (!numbers.length) {
			invalid.hidden = false;
			invalid.textContent = "Nenhum número válido encontrado (mínimo 10 dígitos, com DDI).";
			textarea.focus();
			return;
		}
		invalid.hidden = true;
		const title = mode === "tudo" ? `Bloquear tudo — ${numbers.length} número(s)` : `Bloquear — ${numbers.length} número(s)`;
		openInstanceConfirm({
			root,
			title,
			numbers,
			mode,
			onConfirm: async ({ instanceIds, general, knownSpammer, reason }) => {
				if (mode === "tudo") {
					if (numbers.length !== 1) {
						toast("Bloquear tudo é feito pessoa por pessoa: confira os grupos em comum.", { kind: "error" });
						return;
					}
					const res = await writeJson("/api/admin/blocks/tudo/preview", "POST", {
						number: numbers[0],
						instanceIds
					});
					textarea.value = "";
					renderTudoStep(root, ctx, numbers[0], res.data, { general, knownSpammer, reason });
					return;
				}
				await writeJson("/api/admin/blocks", "POST", { numbers, instanceIds, general, knownSpammer, reason });
				textarea.value = "";
				toast("Bloqueio aplicado.");
				invalidate("/api/admin/blocks");
				ctx.refresh();
			}
		});
	};

	root.append(
		card({
			title: "Novo bloqueio",
			body: h(
				"div",
				{ class: "stack" },
				h("div", null, textarea),
				invalid,
				hint,
				h(
					"div",
					{ class: "form-actions bl-actions" },
					h("button", { type: "button", class: "btn btn-danger", text: "Bloquear", onclick: () => submit("normal") }),
					h(
						"button",
						{ type: "button", class: "btn", text: "Bloquear tudo…", onclick: () => submit("tudo") }
					)
				)
			)
		})
	);
}

/* ── Passo interativo do "bloquear tudo" ────────────────────────── */

function renderTudoStep(root, ctx, number, preview, { general, knownSpammer, reason }) {
	const host = h("div", { class: "stack bl-tudo" });
	root.prepend(host);
	host.scrollIntoView({ block: "start" });

	const state = preview.instances.map((inst) => ({
		instanceId: inst.instanceId,
		error: inst.error || null,
		groups: (inst.groups || []).map((g) => ({
			groupId: g.groupId,
			name: g.name,
			leave: false,
			members: (g.members || []).map((m) => ({ number: m.number, isAdmin: m.isAdmin, checked: false }))
		}))
	}));

	const groupBlock = (entry) => {
		const memberList = h("div", { class: "bl-members" });
		const renderMembers = () => {
			memberList.replaceChildren(
				entry.members.length
					? entry.members.map((m) =>
							h(
								"label",
								{ class: "fld fld-check bl-member" },
								h("input", { type: "checkbox", checked: m.checked, onchange: (ev) => (m.checked = ev.target.checked) }),
								h("span", null, mono(m.number), m.isAdmin ? pill("admin", "warn") : null)
							)
						)
					: h("p", { class: "note-in", text: "Sem outros membros." })
			);
		};
		renderMembers();
		const setAll = (value, onlyAdmins) => {
			entry.members.forEach((m) => {
				if (!onlyAdmins || m.isAdmin) m.checked = value;
			});
			renderMembers();
		};
		return h(
			"fieldset",
			{ class: "bl-group" },
			h(
				"legend",
				null,
				h("span", { text: entry.name || entry.groupId }),
				h("span", { class: "faint", text: ` · ${entry.members.length} membro(s)` })
			),
			h(
				"label",
				{ class: "fld fld-check" },
				h("input", {
					type: "checkbox",
					checked: entry.leave,
					onchange: (ev) => (entry.leave = ev.target.checked)
				}),
				h("span", { text: "Sair deste grupo" })
			),
			h(
				"div",
				{ class: "bl-quick" },
				h("span", { class: "faint", text: "Membros:" }),
				h("button", { type: "button", class: "btn btn-quiet btn-sm", text: "marcar todos", onclick: () => setAll(true) }),
				h("button", { type: "button", class: "btn btn-quiet btn-sm", text: "desmarcar", onclick: () => setAll(false) }),
				h("button", { type: "button", class: "btn btn-quiet btn-sm", text: "só admins", onclick: () => setAll(true, true) })
			),
			memberList
		);
	};

	host.append(
		h(
			"div",
			{ class: "stack bl-tudo-head" },
			h("h2", { text: `Bloquear tudo — ${number}` }),
			h("p", { class: "note-in", text: "A pessoa já será bloqueada nas instâncias abaixo. Marque em quais grupos o bot deve sair e quais membros bloquear, depois confirme." })
		),
		...state.map((inst) =>
			h(
				"section",
				{ class: "stack" },
				h("h3", { text: `Instância: ${inst.instanceId}` }),
				inst.error
					? h("p", { class: "note-in", text: `Erro: ${inst.error}` })
					: inst.groups.length
						? inst.groups.map(groupBlock)
						: h("p", { class: "note-in", text: "Nenhum grupo em comum." })
			)
		),
		h(
			"div",
			{ class: "form-actions" },
			h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar", onclick: () => ctx.refresh() }),
			h(
				"button",
				{
					type: "button",
					class: "btn btn-danger",
					text: "Confirmar bloqueio tudo",
					onclick: async (ev) => {
						ev.target.disabled = true;
						try {
							const groups = [];
							for (const inst of state) {
								for (const g of inst.groups) {
									if (!g.leave && !g.members.some((m) => m.checked)) continue;
									groups.push({
										instanceId: inst.instanceId,
										groupId: g.groupId,
										leave: g.leave,
										memberNumbers: g.members.filter((m) => m.checked).map((m) => m.number)
									});
								}
							}
							await writeJson("/api/admin/blocks/tudo/confirm", "POST", {
								number,
								instanceIds: state.map((inst) => inst.instanceId),
								general,
								knownSpammer,
								reason,
								groups
							});
							toast("Bloqueio tudo aplicado.");
							invalidate("/api/admin/blocks");
							ctx.refresh();
						} catch (err) {
							toast(err.message || "Não deu certo", { kind: "error" });
							ev.target.disabled = false;
						}
					}
				})
		)
	);
}

/* ── Lista geral ────────────────────────────────────────────────── */

async function renderGeneral(root, ctx, q) {
	let rows;
	try {
		rows = (await api(`/api/admin/blocks${q ? `?q=${enc(q)}` : ""}`, { fresh: true }))?.data || [];
	} catch (err) {
		root.append(h("p", { class: "note-in", text: `Erro ao carregar bloqueios: ${err.message}` }));
		return;
	}

	const selected = new Set();
	const rowCheckboxes = new Map();
	let selectAll = null;
	let bulkBtn = null;
	const syncBulk = () => {
		if (bulkBtn) {
			bulkBtn.disabled = selected.size === 0;
			bulkBtn.textContent = selected.size
				? `Desbloquear selecionados (${selected.size})`
				: "Desbloquear selecionados";
		}
		if (selectAll) {
			selectAll.checked = rows.length > 0 && selected.size === rows.length;
			selectAll.indeterminate = selected.size > 0 && selected.size < rows.length;
		}
	};
	const unblockOne = async (number, { general = true, instanceIds = [] } = {}) => {
		try {
			await writeJson("/api/admin/blocks/unblock", "POST", {
				numbers: [number],
				instanceIds,
				general
			});
			toast(`Desbloqueado ${number}.`);
			invalidate("/api/admin/blocks");
			ctx.refresh();
		} catch (err) {
			toast(err.message || "Não deu certo", { kind: "error" });
		}
	};

	const editReason = (row) => {
		const overlay = h("div", { class: "bl-overlay" });
		const panel = h("div", { class: "bl-modal", role: "dialog", "aria-modal": "true" });
		overlay.append(panel);
		document.body.append(overlay);
		const close = () => overlay.remove();
		overlay.addEventListener("mousedown", (ev) => {
			if (ev.target === overlay) close();
		});
		panel.addEventListener("keydown", (ev) => {
			if (ev.key === "Escape") close();
		});
		const reasonField = field({
			label: "Motivo do bloqueio",
			name: "reason",
			type: "text",
			value: row.reason || "",
			placeholder: "ex.: spam, flood…",
			hint: "Deixe vazio para remover o motivo."
		});
		panel.append(
			h(
				"div",
				{ class: "bl-modal-hd" },
				h("h2", { class: "bl-modal-title", text: `Motivo — ${row.number}` })
			),
			h("div", { class: "bl-modal-body" }, reasonField),
			h(
				"div",
				{ class: "form-actions" },
				h("button", { type: "button", class: "btn btn-quiet", text: "Cancelar", onclick: close }),
				h("button", {
					type: "button",
					class: "btn btn-primary",
					text: "Salvar motivo",
					onclick: async (ev) => {
						ev.target.disabled = true;
						try {
							const value = panel.querySelector('input[name="reason"]')?.value ?? "";
							await writeJson(`/api/admin/blocks/${enc(row.number)}/reason`, "PATCH", {
								reason: value
							});
							close();
							toast("Motivo salvo.");
							invalidate("/api/admin/blocks");
							ctx.refresh();
						} catch (err) {
							toast(err.message || "Não deu certo", { kind: "error" });
							ev.target.disabled = false;
						}
					}
				})
			)
		);
	};

	const table = dataTable(
		[
			{
				label: "Número",
				primary: true,
				value: (row) => {
					const cb = h("input", {
						type: "checkbox",
						checked: selected.has(row.number),
						"aria-label": `Selecionar ${row.number}`,
						onchange: (ev) => {
							if (ev.target.checked) selected.add(row.number);
							else selected.delete(row.number);
							syncBulk();
						}
					});
					rowCheckboxes.set(row.number, cb);
					return h("label", { class: "fld fld-check" }, cb, mono(row.number));
				}
			},
			{
				label: "Motivo",
				value: (row) =>
					h(
						"span",
						{ class: "bl-reason" },
						row.reason ? mono(row.reason) : pill("sem motivo"),
						h("button", {
							type: "button",
							class: "btn btn-quiet btn-sm",
							text: "Editar",
							onclick: () => editReason(row)
						})
					)
			},
			{ label: "Bloqueado em", value: (row) => when(row.updatedAt) },
			{
				label: "Ações",
				value: (row) =>
					h(
						"span",
						{ class: "bl-row-actions" },
						h("button", {
							type: "button",
							class: "btn btn-quiet btn-sm",
							text: "Desbloquear",
							onclick: () => unblockOne(row.number)
						}),
						h("button", {
							type: "button",
							class: "btn btn-quiet btn-sm",
							text: "Bloquear tudo…",
							onclick: async () => {
								try {
									const instances =
										(await api("/api/admin/blocks/instances", { fresh: true }))?.data || [];
									const instanceIds = instances.filter((i) => !i.privado).map((i) => i.id);
									const res = await writeJson("/api/admin/blocks/tudo/preview", "POST", {
										number: row.number,
										instanceIds
									});
									renderTudoStep(root, ctx, row.number, res.data, {
										general: true,
										reason: row.reason || null
									});
								} catch (err) {
									toast(err.message || "Não deu certo", { kind: "error" });
								}
							}
						})
					)
			}
		],
		rows,
		{ empty: "Nenhum bloqueio geral.", caption: "Bloqueios gerais da Ravena" }
	);

	const bulkBar = h(
		"div",
		{ class: "bl-bulk" },
		h(
			"label",
			{ class: "fld fld-check" },
			h("input", { type: "checkbox", id: "bl-select-all" }),
			h("span", { text: "Selecionar todos" })
		),
		h("button", {
			type: "button",
			class: "btn btn-quiet",
			text: "Desbloquear selecionados",
			disabled: true,
			onclick: async () => {
				try {
					const nums = [...selected];
					await writeJson("/api/admin/blocks/unblock", "POST", { numbers: nums, general: true });
					toast(`${nums.length} desbloqueado(s).`);
					invalidate("/api/admin/blocks");
					ctx.refresh();
				} catch (err) {
					toast(err.message || "Não deu certo", { kind: "error" });
				}
			}
		})
	);
	const cardEl = card({
		title: "Bloqueados na Ravena (geral)",
		actions: bulkBar,
		body: table
	});
	root.append(cardEl);
	selectAll = cardEl.querySelector("#bl-select-all");
	bulkBtn = bulkBar.querySelector("button");
	if (selectAll) {
		selectAll.addEventListener("change", () => {
			rows.forEach((row) => {
				if (selectAll.checked) selected.add(row.number);
				else selected.delete(row.number);
				const cb = rowCheckboxes.get(row.number);
				if (cb) cb.checked = selectAll.checked;
			});
			syncBulk();
		});
	}
}

/* ── Instâncias: snapshot por instância ─────────────────────────── */

async function renderInstances(root, ctx) {
	let instances = [];
	try {
		instances = (await api("/api/admin/blocks/instances", { fresh: true }))?.data || [];
	} catch (err) {
		root.append(h("p", { class: "note-in", text: `Erro ao carregar instâncias: ${err.message}` }));
		return;
	}
	if (!instances.length) {
		root.append(card({ body: empty("Nenhuma instância.") }));
		return;
	}
	const host = h("div", { class: "stack" });
	root.append(host);

	for (const inst of instances) {
		const slot = h("div", { class: "stack" });
		const bodyHost = h("div", { class: "stack" });
		const renderList = async () => {
			try {
				const snap = (await api(`/api/admin/blocks/${enc(inst.id)}/list`, { fresh: true }))?.data;
				if (!snap || !snap.entries.length) {
					bodyHost.replaceChildren(h("p", { class: "note-in", text: snap?.syncedAt ? "Nenhum bloqueado nesta instância." : "Lista ainda não sincronizada — clique em “Ver bloqueados”." }));
					return;
				}
				bodyHost.replaceChildren(
					h(
						"p",
						{ class: "note-in", text: `${snap.entries.length} bloqueado(s) · atualizado em ${when(snap.syncedAt)}` }
					),
					dataTable(
						[
							{ label: "Número", primary: true, value: (e) => mono(e.number) },
							{ label: "JID", value: (e) => mono(e.jid || "—") },
							{
								label: "Ações",
								value: (e) =>
									h(
										"button",
										{
											type: "button",
											class: "btn btn-quiet btn-sm",
											text: "Desbloquear aqui",
											onclick: async () => {
												try {
													await writeJson("/api/admin/blocks/unblock", "POST", {
														numbers: [e.number],
														instanceIds: [inst.id],
														general: false
													});
													toast(`Desbloqueado em ${inst.name}.`);
													renderList();
												} catch (err) {
													toast(err.message || "Não deu certo", { kind: "error" });
												}
											}
										})
							}
						],
						snap.entries,
						{ empty: "Nenhum bloqueado.", caption: `Bloqueados de ${inst.name}` }
					)
				);
			} catch (err) {
				bodyHost.replaceChildren(h("p", { class: "note-in", text: `Erro: ${err.message}` }));
			}
		};
		const refreshBtn = h(
			"button",
			{
				type: "button",
				class: "btn btn-quiet",
				text: "Ver bloqueados",
				onclick: async () => {
					refreshBtn.disabled = true;
					refreshBtn.textContent = "Atualizando…";
					try {
						await writeJson(`/api/admin/blocks/${enc(inst.id)}/refresh`, "POST", {});
						await renderList();
					} catch (err) {
						toast(err.message || "Não deu certo", { kind: "error" });
					} finally {
						refreshBtn.disabled = false;
						refreshBtn.textContent = "Ver bloqueados";
					}
				}
			});
		slot.append(
			card({
				title: inst.name,
				actions: refreshBtn,
				body: h(
					"div",
					{ class: "stack" },
					h(
						"p",
						null,
						inst.privado ? pill("privada") : pill("pública"),
						!inst.enabled ? pill("desativada") : null,
						!inst.online ? pill("offline") : null
					),
					bodyHost
				)
			})
		);
		host.append(slot);
		renderList();
	}
}

/* ── Auditoria ──────────────────────────────────────────────────── */

async function renderAudit(root, ctx, q) {
	let rows;
	try {
		rows = (await api(`/api/admin/blocks/audit?limit=100${q ? `&q=${enc(q)}` : ""}`, { fresh: true }))?.data || [];
	} catch (err) {
		root.append(h("p", { class: "note-in", text: `Erro ao carregar auditoria: ${err.message}` }));
		return;
	}
	root.append(
		card({
			title: "Auditoria de bloqueios",
			body: dataTable(
				[
					{ label: "Ação", primary: true, value: (r) => actionLabel(r.action) },
					{ label: "Número", value: (r) => mono(r.number || "—") },
					{ label: "Instância", value: (r) => mono(r.instanceId || "geral") },
					{ label: "Modo", value: (r) => r.mode || "normal" },
					{ label: "Motivo", value: (r) => r.reason || "—" },
					{ label: "Quando", value: (r) => when(r.createdAt) }
				],
				rows,
				{ empty: "Nenhuma ação registrada.", caption: "Auditoria de bloqueios" }
			)
		})
	);
}

export default {
	id: AREA,
	group: "Pessoas",
	title: "Bloqueios",
	desc: "Bloqueios gerais da Ravena e das instâncias do WhatsApp, com motivo e auditoria.",
	summary: () => ({ text: "bloqueios gerais e por instância" }),
	async render(root, ctx) {
		loadAreaCss("bloqueios", "/admin/areas/bloqueios.css?v=20261231-bloqueios");
		const tab = ctx.segs[0] === "auditoria" ? "auditoria" : "bloqueados";
		const q = (ctx.params.get("q") || "").trim();
		ctx.head.append(
			subnav(
				[
					{ id: "bloqueados", label: "Bloqueados", href: buildHash(AREA, [], q ? { q } : null) },
					{ id: "auditoria", label: "Auditoria", href: buildHash(AREA, ["auditoria"], q ? { q } : null) }
				],
				tab,
				{ label: "Seções de Bloqueios" }
			)
		);
		root.classList.add("stack", "pz");
		if (tab === "auditoria") return void (await renderAudit(root, ctx, q));
		renderActionCard(root, ctx);
		await renderGeneral(root, ctx, q);
		await renderInstances(root, ctx);
	}
};
