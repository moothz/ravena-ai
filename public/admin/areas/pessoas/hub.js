/*
 * Hub (menu Pessoas): contas cadastradas no Hub (/hub). Números, cadastros por dia, tabela com
 * busca e ficha de cada conta (renomear, definir/gerar senha, encerrar sessões, desvincular).
 *
 * Rotas do painel:
 *   #/hub               números + tabela   (GET /api/admin/hub/stats e /accounts?q=)
 *   #/hub/<accountId>   ficha da conta     (GET /api/admin/hub/accounts/:id)
 * Escritas: PATCH /accounts/:id, POST /accounts/:id/password, POST /accounts/:id/sessions/revoke,
 * DELETE /accounts/:id/identities/:platform.
 */

import {
	h,
	api,
	send,
	settle,
	searchBox,
	card,
	secLabel,
	kv,
	tiles,
	crumbs,
	pill,
	empty,
	icon,
	errorNotice,
	buildHash,
	dateFmt,
	fmt,
	plural,
	dataTable,
	field,
	form,
	confirmInline,
	copyText,
	toast,
	note
} from "../../core.js";

const AREA = "hub";
const PAGE = 50;
const enc = encodeURIComponent;

const PLATFORM_NAMES = { whatsapp: "WhatsApp", telegram: "Telegram", discord: "Discord" };
const platformLabel = (p) => PLATFORM_NAMES[p] || String(p || "—");
const when = (v) => (Number(v) > 0 ? dateFmt(Number(v)) : "—");
const mono = (text) => h("span", { class: "mono", text: String(text ?? "—") });
const listHash = (q) => buildHash(AREA, [], q ? { q } : null);
const accountHash = (id) => buildHash(AREA, [id]);

function retry(ctx) {
	return h(
		"button",
		{ type: "button", class: "btn", "data-key": "tentar", onclick: () => ctx.refresh() },
		icon("recarregar"),
		"Tentar novamente"
	);
}

const failure = (err, what, ctx) =>
	h("div", { class: "stack" }, errorNotice(err, what), h("div", null, retry(ctx)));

/** "2026-11-03" → "03/11". */
const shortDay = (key) => `${key.slice(8, 10)}/${key.slice(5, 7)}`;

/**
 * Barras de cadastros por dia (CSS puro; cada barra tem o número no title e no texto
 * para leitores de tela).
 * @param {{ day: string, count: number }[]} daily
 */
export function signupBars(daily) {
	const max = Math.max(1, ...daily.map((d) => d.count));
	const total = daily.reduce((s, d) => s + d.count, 0);
	const bars = h(
		"div",
		{
			class: "hub-bars",
			role: "img",
			"aria-label": `${plural(total, "cadastro", "cadastros")} em ${daily.length} dias`
		},
		daily.map((d) =>
			h(
				"div",
				{
					class: "hub-bar-col",
					title: `${shortDay(d.day)}: ${plural(d.count, "cadastro", "cadastros")}`
				},
				h("span", { class: "hub-bar-n", text: d.count ? String(d.count) : "" }),
				h("span", {
					class: `hub-bar-fill${d.count ? "" : " zero"}`,
					style: `height:${Math.round((d.count / max) * 100)}%`
				})
			)
		)
	);
	const first = daily[0];
	const last = daily[daily.length - 1];
	return h(
		"div",
		{ class: "hub-chart" },
		bars,
		h(
			"div",
			{ class: "hub-bar-axis" },
			h("span", { text: first ? shortDay(first.day) : "" }),
			h("span", { text: last ? shortDay(last.day) : "" })
		)
	);
}

/**
 * Vínculos da conta e, quando algum IP dela também foi usado por outra conta, o selo
 * "Multiaccount": clicar busca pelo IP (mostra todas as contas que o usaram).
 */
function identityPills(account, onSearchIp) {
	const list = account.identities;
	const shared = account.sharedIps || [];
	const pills = list.length
		? list.map((i) => pill(platformLabel(i.platform)))
		: [pill("sem vínculo", "att")];
	if (shared.length) {
		const top = shared[0];
		pills.push(
			h("button", {
				type: "button",
				class: "pill bad pz-multi",
				"data-key": `multi-${account.id}`,
				text: "Multiaccount",
				title: `IP ${top.ip} usado por ${plural(top.accounts, "conta", "contas")}. Clique para listar.`,
				"aria-label": `Multiaccount: o IP ${top.ip} é usado por ${plural(top.accounts, "conta", "contas")}. Listar essas contas.`,
				onclick: () => onSearchIp(top.ip)
			})
		);
	}
	return h("span", { class: "pz-pills" }, pills);
}

/* ── Lista ─────────────────────────────────────────────────────── */

async function renderList(root, ctx, q) {
	root.append(
		searchBox({
			label: "Buscar conta do Hub",
			placeholder: "Buscar por usuário, número/ID vinculado ou IP",
			value: q,
			delay: 300,
			onSearch: (v) => ctx.navigate(listHash(v), { replace: true })
		})
	);
	const data = await settle({
		stats: api("/api/admin/hub/stats?days=30"),
		list: api(`/api/admin/hub/accounts?q=${enc(q)}&limit=${PAGE}`)
	});
	if (data.statsError && data.listError) {
		root.append(failure(data.listError, "as contas do Hub", ctx));
		return;
	}
	if (data.stats) root.append(statsBlock(data.stats));
	else root.append(errorNotice(data.statsError, "os números do Hub"));

	root.append(secLabel(q ? `Contas com “${q}”` : "Contas"));
	if (data.listError) {
		root.append(failure(data.listError, "a lista de contas", ctx));
		return;
	}
	const { items, total } = data.list;
	const holder = h("div", { class: "stack" });
	root.append(holder);
	const append = (rowsData) =>
		holder.append(
			dataTable(
				[
					{ label: "Usuário", primary: true, value: (a) => `@${a.username}` },
					{ label: "Cadastro", value: (a) => when(a.createdAt) },
					{ label: "Último login", value: (a) => when(a.lastLoginAt) },
					{
						label: "Contas vinculadas",
						value: (a) => identityPills(a, (ip) => ctx.navigate(listHash(ip)))
					},
					{ label: "Sessões", num: true, value: (a) => String(a.activeSessions) }
				],
				rowsData,
				{
					empty: q ? `Nenhuma conta com “${q}”.` : "Ninguém se cadastrou no Hub ainda.",
					caption: "Contas do Hub",
					rowHref: (a) => accountHash(a.id)
				}
			)
		);
	if (!items.length) {
		append([]);
		return;
	}
	append(items);
	let shown = items.length;
	const more = h("button", { type: "button", class: "btn", "data-key": "mais" });
	const label = () => `Carregar mais (${fmt(shown)} de ${fmt(total)})`;
	const sync = () => {
		more.textContent = label();
		more.hidden = shown >= total;
	};
	more.addEventListener("click", async () => {
		more.disabled = true;
		try {
			const next = await api(`/api/admin/hub/accounts?q=${enc(q)}&limit=${PAGE}&offset=${shown}`);
			shown += next.items.length;
			append(next.items);
			if (!next.items.length) shown = total;
		} catch (err) {
			toast(err && err.message ? err.message : "Não deu certo", { kind: "error" });
		} finally {
			more.disabled = false;
			sync();
		}
	});
	sync();
	root.append(
		h("p", {
			class: "note-in",
			text: `${plural(total, "conta", "contas")} no total${q ? " nesta busca" : ""}.`
		}),
		more
	);
}

function statsBlock(s) {
	const p = s.perPlatform || {};
	return h(
		"div",
		{ class: "stack" },
		tiles([
			{
				label: "Contas",
				value: fmt(s.total),
				detail: `${fmt(s.multiPlatform)} com 2+ plataformas`
			},
			{ label: "Hoje", value: fmt(s.createdLast24h), detail: "cadastros em 24 h" },
			{ label: "7 dias", value: fmt(s.createdLast7d), detail: "novos cadastros" },
			{ label: "30 dias", value: fmt(s.createdLast30d), detail: "novos cadastros" },
			{
				label: "Ativas (7 dias)",
				value: fmt(s.activeLast7d),
				detail: `${fmt(s.activeLast30d)} em 30 dias`
			},
			{ label: "Com sessão aberta", value: fmt(s.withSession) }
		]),
		tiles([
			{ label: "WhatsApp", value: fmt(p.whatsapp) },
			{ label: "Telegram", value: fmt(p.telegram) },
			{ label: "Discord", value: fmt(p.discord) }
		]),
		card({
			title: `Cadastros por dia (${s.days} dias)`,
			body: signupBars(s.daily || [])
		})
	);
}

/* ── Ficha ─────────────────────────────────────────────────────── */

function tempPasswordBox(password) {
	return h(
		"div",
		{ class: "hub-temp", role: "status" },
		h("span", { class: "fld-label", text: "Senha temporária (aparece só agora)" }),
		h(
			"span",
			{ class: "hub-temp-row" },
			h("code", { class: "mono", text: password }),
			h("button", {
				type: "button",
				class: "btn btn-quiet",
				text: "Copiar",
				onclick: () => copyText(password, { ok: "Senha copiada" })
			})
		),
		note(
			"Todas as sessões dessa conta foram encerradas. Passe a senha à pessoa e peça para trocá-la em /hub/conta."
		)
	);
}

async function renderAccount(root, ctx, id) {
	let acc;
	try {
		acc = await api(`/api/admin/hub/accounts/${enc(id)}`, { fresh: true });
	} catch (err) {
		root.append(
			crumbs([{ label: "Hub", href: listHash("") }, { label: "Conta" }]),
			failure(err, "a conta", ctx)
		);
		return;
	}
	root.append(
		crumbs([{ label: "Hub", href: listHash("") }, { label: `@${acc.username}` }]),
		card({
			title: `@${acc.username}`,
			body: kv([
				["ID da conta", mono(acc.id)],
				["Cadastro", when(acc.createdAt)],
				["Último login", when(acc.lastLoginAt)],
				["Última alteração", when(acc.updatedAt)],
				["Sessões ativas", String(acc.sessions.length)]
			])
		})
	);

	// Vínculos
	const idList = h("div", { class: "stack" });
	if (!acc.identities.length) idList.append(empty("Nenhuma plataforma vinculada."));
	for (const i of acc.identities) {
		const unlink = confirmInline(
			h("button", { type: "button", class: "btn btn-quiet", text: "Desvincular" }),
			{
				question: `Desvincular ${platformLabel(i.platform)}?`,
				confirmLabel: "Desvincular",
				onConfirm: async () => {
					await send(
						"DELETE",
						`/api/admin/hub/accounts/${enc(acc.id)}/identities/${enc(i.platform)}`
					);
					toast("Plataforma desvinculada", { kind: "ok" });
					ctx.refresh();
				}
			}
		);
		idList.append(
			h(
				"div",
				{ class: "hub-ident confirm-bar" },
				h("span", { class: "hub-ident-name", text: platformLabel(i.platform) }),
				mono(i.platformId),
				h("span", { class: "rw-sub", text: `vinculada em ${when(i.linkedAt)}` }),
				unlink
			)
		);
	}
	root.append(card({ title: "Contas vinculadas", body: idList }));

	// Ações
	const tempSlot = h("div");
	const rename = form({
		fields: [
			field({
				label: "Usuário",
				name: "username",
				value: acc.username,
				required: true,
				hint: "3 a 20 caracteres: letras minúsculas, números e _.",
				attrs: { autocomplete: "off", maxlength: "20" }
			})
		],
		submitLabel: "Renomear",
		onSubmit: async (v) => {
			await send("PATCH", `/api/admin/hub/accounts/${enc(acc.id)}`, { username: v.username });
			toast("Usuário alterado", { kind: "ok" });
			ctx.refresh();
		}
	});

	const pwInput = () =>
		field({
			label: "Nova senha (opcional)",
			name: "password",
			type: "text",
			hint: "Em branco gera uma senha temporária. Mínimo de 8 caracteres.",
			attrs: { autocomplete: "off", maxlength: "128" }
		});
	let pwField;
	const resetBtn = confirmInline(
		h("button", { type: "button", class: "btn", text: "Redefinir senha" }),
		{
			question: "Redefinir a senha e encerrar as sessões dessa conta?",
			confirmLabel: "Redefinir",
			danger: false,
			content: () => {
				pwField = pwInput();
				return pwField;
			},
			onConfirm: async () => {
				const typed = pwField.querySelector("input").value;
				const r = await send("POST", `/api/admin/hub/accounts/${enc(acc.id)}/password`, {
					password: typed || undefined
				});
				tempSlot.replaceChildren(
					r.temporary
						? tempPasswordBox(r.temporary)
						: note("Senha definida. As sessões foram encerradas.")
				);
			}
		}
	);
	const revokeBtn = confirmInline(
		h("button", { type: "button", class: "btn", text: "Encerrar sessões" }),
		{
			question: "Deslogar essa conta de todos os aparelhos?",
			confirmLabel: "Encerrar",
			onConfirm: async () => {
				const r = await send("POST", `/api/admin/hub/accounts/${enc(acc.id)}/sessions/revoke`);
				toast(`${plural(r.revoked, "sessão encerrada", "sessões encerradas")}`, { kind: "ok" });
				ctx.refresh();
			}
		}
	);
	root.append(
		card({ title: "Editar", body: h("div", { class: "stack" }, rename) }),
		card({
			title: "Senha e sessões",
			body: h(
				"div",
				{ class: "stack" },
				h("div", { class: "confirm-bar" }, resetBtn, revokeBtn),
				tempSlot
			)
		})
	);

	// Sessões e IPs
	root.append(
		card({
			title: "Sessões ativas",
			body: dataTable(
				[
					{ label: "Aberta em", primary: true, value: (s) => when(s.createdAt) },
					{ label: "Visto por último", value: (s) => when(s.lastSeenAt) },
					{ label: "Expira em", value: (s) => when(s.expiresAt) }
				],
				acc.sessions,
				{ empty: "Nenhuma sessão ativa.", caption: "Sessões ativas da conta" }
			)
		}),
		card({
			title: "IPs recentes",
			body: dataTable(
				[
					{ label: "IP", primary: true, value: (i) => mono(i.ip) },
					{ label: "Primeiro acesso", value: (i) => when(i.firstSeenAt) },
					{ label: "Último acesso", value: (i) => when(i.lastSeenAt) },
					{ label: "Acessos", num: true, value: (i) => fmt(i.hits) }
				],
				acc.ips,
				{ empty: "Nenhum IP registrado.", caption: "IPs da conta" }
			)
		})
	);
}

/** Entrada da área #/hub: segs = [] (lista) ou [id] (ficha). */
export async function renderHub(root, ctx, q) {
	const id = ctx.segs[0];
	if (id) return renderAccount(root, ctx, id);
	return renderList(root, ctx, q);
}
