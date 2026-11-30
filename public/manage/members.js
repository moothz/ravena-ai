import { h, icon, sheet, clone } from "./kit.js";
import { read, write, store } from "./store.js";

export const NICKS = { maxNickLength: 20, shown: 60 };

const PATH = "nicks";

const bare = (id) => String(id || "").split("@")[0];
const members = () =>
	Array.isArray(store.draft?.participants) ? store.draft.participants.filter(memberId) : [];
const nicks = () => (Array.isArray(read(PATH)) ? read(PATH) : []);

export const memberId = (m) => m?.pn || m?.lid || "";
export const memberNumber = (m) => bare(m?.pn) || bare(m?.lid);

function nickIndex(list, member) {
	const ids = [member.pn, member.lid].filter(Boolean);
	const exact = list.findIndex((n) => ids.includes(n.numero));
	if (exact >= 0) return exact;
	const nums = ids.map(bare);
	return list.findIndex((n) => nums.includes(bare(n.numero)));
}

export function nickOf(member) {
	const list = nicks();
	const i = nickIndex(list, member);
	return i >= 0 ? list[i].apelido : "";
}

export function nickForId(id) {
	const list = nicks();
	const exact = list.find((n) => n.numero === id) || list.find((n) => bare(n.numero) === bare(id));
	return exact?.apelido || "";
}

function setNick(member, value) {
	const next = clone(nicks());
	const i = nickIndex(next, member);
	const apelido = value.trim().slice(0, NICKS.maxNickLength);
	if (i >= 0 && apelido) next[i] = { ...next[i], apelido };
	else if (i >= 0) next.splice(i, 1);
	else if (apelido) next.push({ numero: memberId(member), apelido });
	else return;
	write(PATH, next);
}

function matches(member, q) {
	if (!q) return true;
	const digits = q.replace(/\D/g, "");
	return (
		(digits && (bare(member.pn).includes(digits) || bare(member.lid).includes(digits))) ||
		nickOf(member).toLowerCase().includes(q.toLowerCase())
	);
}

function sorted(list) {
	return [...list].sort(
		(a, b) =>
			Number(Boolean(b.admin)) - Number(Boolean(a.admin)) ||
			memberNumber(a).localeCompare(memberNumber(b))
	);
}

function who(member) {
	return h(
		"span",
		{ class: "member-who" },
		h("span", { class: "member-number", text: memberNumber(member) }),
		member.admin ? h("span", { class: "badge", text: "Admin" }) : null
	);
}

function searchBox(id, label, onInput) {
	return h(
		"div",
		{ class: "field" },
		h("label", { for: id, class: "sr-only", text: label }),
		h("input", {
			id,
			class: "input",
			type: "search",
			placeholder: "Buscar pelo número ou apelido",
			autocomplete: "off",
			onInput
		})
	);
}

function moreNote(total) {
	return total > NICKS.shown
		? h("p", {
				class: "field-hint",
				text: `Mostrando ${NICKS.shown} de ${total}. Busque pelo número para achar os outros.`
			})
		: null;
}

const noMembers = () =>
	h(
		"div",
		{ class: "banner" },
		icon("info"),
		h(
			"span",
			{},
			"A Ravena não conseguiu ler a lista de membros agora. Tente de novo daqui a pouco, com o mesmo link."
		)
	);

export function pickMember({ title = "Escolher pessoa", exclude = [] } = {}) {
	return new Promise((resolve) => {
		let picked = null;
		let query = "";
		const list = h("div", { class: "cmd-list" });
		const ui = sheet({
			title,
			body: [
				searchBox("member-pick-search", "Buscar membro", (e) => {
					query = e.target.value.trim();
					paint();
				}),
				list
			],
			onClose: () => resolve(picked)
		});
		function paint() {
			const all = sorted(members()).filter((m) => !exclude.includes(memberId(m)));
			const found = all.filter((m) => matches(m, query));
			list.replaceChildren(
				...(!members().length
					? [noMembers()]
					: found.length
						? found.slice(0, NICKS.shown).map((m) =>
								h(
									"button",
									{
										type: "button",
										class: "cmd-item member-pick",
										onClick: () => {
											picked = m;
											ui.close("picked");
										}
									},
									who(m),
									h("span", { class: "cmd-preview", text: nickOf(m) || "Sem apelido" })
								)
							)
						: [h("div", { class: "empty", text: "Ninguém com esse número ou apelido." })]),
				moreNote(found.length) || ""
			);
		}
		paint();
	});
}

export function membersWidget() {
	const list = h("div", { class: "member-list" });
	const count = h("span", { class: "badge" });
	let query = "";

	function row(member) {
		const id = `nick-${memberNumber(member)}`;
		return h(
			"div",
			{ class: "member-row" },
			h("label", { for: id }, who(member)),
			h("input", {
				id,
				class: "input",
				value: nickOf(member),
				maxLength: NICKS.maxNickLength,
				placeholder: "Apelido",
				autocomplete: "off",
				onChange: (e) => {
					setNick(member, e.target.value);
					e.target.value = nickOf(member);
				}
			})
		);
	}

	function paint() {
		const all = members();
		count.textContent = `${all.length}`;
		if (!all.length) {
			list.replaceChildren(noMembers());
			return;
		}
		const found = sorted(all).filter((m) => matches(m, query));
		list.replaceChildren(
			...(found.length
				? found.slice(0, NICKS.shown).map(row)
				: [h("div", { class: "empty", text: "Ninguém com esse número ou apelido." })]),
			moreNote(found.length) || ""
		);
	}
	paint();

	return h(
		"section",
		{ class: "card", "aria-label": "Membros e apelidos" },
		h("div", { class: "card-head" }, h("h2", { text: "Membros e apelidos" }), count),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: `A Ravena chama a pessoa pelo apelido, com até ${NICKS.maxNickLength} letras. Apague o apelido para voltar ao nome do WhatsApp. Salve na barra de baixo.`
			}),
			members().length
				? searchBox("member-search", "Buscar membro", (e) => {
						query = e.target.value.trim();
						paint();
					})
				: null,
			list
		)
	);
}
