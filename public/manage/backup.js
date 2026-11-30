import { h, icon, toast, sheet, busy, token, uploadFile, ApiError } from "./kit.js";
import { store } from "./store.js";
import { loadCommands } from "./commands.js";

const base = () => `/api/custom-commands/${encodeURIComponent(store.draft.id)}`;

async function download(btn) {
	await busy(btn, "Preparando…", async () => {
		try {
			const res = await fetch(`${base()}/export-zip?token=${encodeURIComponent(token)}`);
			if (!res.ok) {
				const body = await res.json().catch(() => ({}));
				throw new ApiError(
					res.status,
					res.status === 401
						? "O link do painel expirou. Peça um novo com !g-painel no grupo."
						: body.message || "Não deu para gerar o arquivo."
				);
			}
			const name =
				/filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] ||
				"comandos.zip";
			const url = URL.createObjectURL(await res.blob());
			const link = h("a", { href: url, download: name, hidden: true });
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			toast("Arquivo baixado.", "ok");
		} catch (err) {
			toast(err.message, "error");
		}
	});
}

function confirmImport(file, picker, refresh) {
	const bar = h("span", { style: "width:0%" });
	const progress = h(
		"div",
		{ class: "progress", role: "progressbar", "aria-label": "Progresso do envio", hidden: true },
		bar
	);
	const error = h("p", { class: "setting-error", role: "alert" });
	const go = h("button", { type: "button", class: "btn btn-primary" }, icon("upload"), "Importar");
	const ui = sheet({
		title: "Importar comandos?",
		compact: true,
		onClose: () => (picker.value = ""),
		body: h(
			"div",
			{},
			h("p", { text: `Arquivo: ${file.name}` }),
			h(
				"div",
				{ class: "banner" },
				icon("info"),
				h(
					"span",
					{},
					"Vale na hora, sem a barra de salvar. Comando com o mesmo gatilho é trocado pelo do arquivo, e os outros ficam como estão."
				)
			),
			progress,
			error
		),
		foot: [
			h(
				"button",
				{ type: "button", class: "btn btn-ghost", onClick: () => ui.close("cancel") },
				"Cancelar"
			),
			go
		]
	});
	go.addEventListener("click", () =>
		busy(go, "Importando…", async () => {
			error.textContent = "";
			progress.hidden = false;
			const form = new FormData();
			form.append("file", file);
			try {
				const result = await uploadFile(
					form,
					(p) => (bar.style.width = `${Math.round(p * 100)}%`),
					`${base()}/import-zip`
				);
				await loadCommands().catch(() => null);
				ui.close("imported");
				toast(
					`${result.importedCount ?? 0} comando(s) e ${result.mediaCount ?? 0} mídia(s) importados.`,
					"ok"
				);
				refresh();
			} catch (err) {
				progress.hidden = true;
				bar.style.width = "0%";
				error.textContent = err.message;
			}
		})
	);
}

export function backupWidget({ refresh } = {}) {
	const picker = h("input", {
		id: "backup-file",
		type: "file",
		accept: ".zip,application/zip",
		hidden: true
	});
	picker.addEventListener("change", () => {
		const file = picker.files?.[0];
		if (file) confirmImport(file, picker, refresh || (() => {}));
	});
	const exportBtn = h(
		"button",
		{ type: "button", class: "btn", onClick: (e) => download(e.currentTarget) },
		icon("download"),
		"Baixar ZIP"
	);

	return h(
		"section",
		{ class: "card", "aria-label": "Backup dos comandos" },
		h("div", { class: "card-head" }, h("h2", { text: "Backup dos comandos" })),
		h(
			"div",
			{ class: "card-body" },
			h("p", {
				class: "field-hint",
				style: "margin:0 0 10px",
				text: "Um arquivo ZIP com os comandos do grupo e as imagens, áudios e vídeos deles. Serve para guardar ou levar para outro grupo."
			}),
			h(
				"div",
				{ class: "backup-actions" },
				exportBtn,
				h(
					"button",
					{ type: "button", class: "btn", onClick: () => picker.click() },
					icon("upload"),
					"Importar ZIP"
				),
				picker
			)
		)
	);
}
