(function () {
	const yearSelect = document.getElementById("year-select");
	const eventsList = document.getElementById("events-list");
	const btnRefresh = document.getElementById("btn-refresh");
	const statActive = document.getElementById("stat-active");
	const statNext = document.getElementById("stat-next");
	const statNextDate = document.getElementById("stat-next-date");
	const statTotal = document.getElementById("stat-total");
	const statYearLabel = document.getElementById("stat-year-label");
	const filterButtons = Array.from(document.querySelectorAll(".filter-btn"));

	const countAll = document.getElementById("count-all");
	const countAtivo = document.getElementById("count-ativo");
	const countFuturos = document.getElementById("count-futuros");
	const countPassado = document.getElementById("count-passado");

	let selectedYear = null;
	let currentFilter = "all";
	let cachedEvents = [];

	function escapeHtml(str) {
		return String(str ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#039;");
	}

	function compactBrtDate(formatted) {
		return String(formatted || "-")
			.replace(/\s*\(BRT\)\s*/i, "")
			.replace(/\s+às\s+/i, " ");
	}

	function statusIcon(status) {
		if (status === "ativo") return '<i class="fas fa-play-circle"></i>';
		if (status === "proximo") return '<i class="fas fa-clock"></i>';
		if (status === "passado") return '<i class="fas fa-check-double"></i>';
		return '<i class="fas fa-calendar"></i>';
	}

	function renderBonusRows(list, isGrant) {
		if (!Array.isArray(list) || list.length === 0) {
			return '<div class="bonus-empty">Nenhum bônus nesta categoria</div>';
		}

		return `<div class="bonus-list">${list
			.map((item) => {
				const valStr = Number(item.value).toLocaleString("pt-BR");
				const suffix = item.unit === "%" ? "%" : ` ${escapeHtml(item.unit)}`;
				const prefix = isGrant ? "+" : "+";
				return `
					<div class="bonus-row" title="${escapeHtml(item.description || "")}">
						<div class="bonus-row-left">
							<span class="bonus-emoji">${escapeHtml(item.emoji)}</span>
							<span class="bonus-name">${escapeHtml(item.label)}</span>
							<span class="bonus-game">${escapeHtml(item.gameLabel)}</span>
						</div>
						<span class="bonus-value">${prefix}${valStr}${suffix}</span>
					</div>
				`;
			})
			.join("")}</div>`;
	}

	function updateSummary(events, year) {
		const activeCount = events.filter((e) => e.status === "ativo").length;
		const futureCount = events.filter((e) => e.status === "proximo" || e.status === "normal").length;
		const pastCount = events.filter((e) => e.status === "passado").length;
		const nextEvent = events.find((e) => e.status === "proximo");

		statYearLabel.textContent = String(year);
		statTotal.textContent = String(events.length);
		statActive.textContent = activeCount > 0 ? `${activeCount} ativo(s)` : "Nenhum no momento";

		if (nextEvent) {
			statNext.textContent = nextEvent.name;
			statNext.style.fontSize = "16px";
			statNextDate.textContent = nextEvent.startFormatted || "";
		} else {
			statNext.textContent = "—";
			statNext.style.fontSize = "19px";
			statNextDate.textContent = "";
		}

		if (countAll) countAll.textContent = String(events.length);
		if (countAtivo) countAtivo.textContent = String(activeCount);
		if (countFuturos) countFuturos.textContent = String(futureCount);
		if (countPassado) countPassado.textContent = String(pastCount);
	}

	function filterEvents(events) {
		if (currentFilter === "ativo") {
			return events.filter((e) => e.status === "ativo");
		}
		if (currentFilter === "futuros") {
			return events.filter((e) => e.status === "proximo" || e.status === "normal");
		}
		if (currentFilter === "passado") {
			return events.filter((e) => e.status === "passado");
		}
		return events;
	}

	function renderEvents(events) {
		const filtered = filterEvents(events || []);

		if (filtered.length === 0) {
			eventsList.innerHTML = `
				<div class="empty-state">
					<i class="fas fa-calendar-times"></i>
					<div>Nenhum evento encontrado para este filtro.</div>
				</div>
			`;
			return;
		}

		eventsList.innerHTML = filtered
			.map((ev) => {
				const status = escapeHtml(ev.status || "normal");
				const hasGrants = Array.isArray(ev.grantsList) && ev.grantsList.length > 0;
				const hasBuffs = Array.isArray(ev.buffsList) && ev.buffsList.length > 0;
				const singleCol = !hasGrants || !hasBuffs ? "single-col" : "";

				const grantsPanel = hasGrants
					? `
						<div class="bonus-panel grants-panel">
							<div class="bonus-panel-title"><i class="fas fa-gift"></i> Ganho ao Iniciar</div>
							${renderBonusRows(ev.grantsList, true)}
						</div>
					`
					: "";

				const buffsPanel = hasBuffs
					? `
						<div class="bonus-panel buffs-panel">
							<div class="bonus-panel-title"><i class="fas fa-bolt"></i> Buffs Durante o Evento</div>
							${renderBonusRows(ev.buffsList, false)}
						</div>
					`
					: "";

				const bodyHtml =
					hasGrants || hasBuffs
						? `<div class="event-card-body ${singleCol}">${grantsPanel}${buffsPanel}</div>`
						: `<div class="bonus-empty">Evento especial da comunidade sem bônus automáticos configurados.</div>`;

				return `
					<article class="event-card status-${status}">
						<div class="event-card-header">
							<div class="event-title-group">
								<span class="status-badge ${status}">
									${statusIcon(ev.status)} ${escapeHtml(ev.statusLabel || ev.status)}
								</span>
								<h2 class="event-title">${escapeHtml(ev.name)}</h2>
							</div>
							<div class="event-schedule">
								<span class="schedule-item" title="Início (BRT)">
									<i class="fas fa-play"></i> ${escapeHtml(compactBrtDate(ev.startFormatted))}
								</span>
								<span class="schedule-sep">→</span>
								<span class="schedule-item" title="Término (BRT)">
									<i class="fas fa-flag-checkered"></i> ${escapeHtml(compactBrtDate(ev.endFormatted))}
								</span>
								<span class="duration-pill" title="Duração">
									<i class="fas fa-hourglass-half"></i> ${escapeHtml(ev.durationLabel)}
								</span>
							</div>
						</div>
						${bodyHtml}
					</article>
				`;
			})
			.join("");
	}

	async function loadEvents(year = null) {
		btnRefresh.disabled = true;
		btnRefresh.querySelector("i").classList.add("fa-spin");
		try {
			const query = year ? `?year=${encodeURIComponent(year)}` : "";
			const res = await fetch(`/api/events/public${query}`);
			const data = await res.json();
			if (!res.ok || !data.ok) {
				throw new Error(data.error || "Erro ao carregar eventos.");
			}

			selectedYear = data.year;
			cachedEvents = data.events || [];
			const years = Array.isArray(data.availableYears) ? data.availableYears : [data.year];
			yearSelect.innerHTML = years
				.map(
					(y) =>
						`<option value="${y}" ${Number(y) === Number(data.year) ? "selected" : ""}>${y}</option>`
				)
				.join("");

			updateSummary(cachedEvents, data.year);
			renderEvents(cachedEvents);
		} catch (err) {
			eventsList.innerHTML = `
				<div class="empty-state" style="color: #f87171;">
					<i class="fas fa-exclamation-triangle"></i>
					<div>Falha ao carregar eventos: ${escapeHtml(err.message)}</div>
				</div>
			`;
		} finally {
			btnRefresh.disabled = false;
			btnRefresh.querySelector("i").classList.remove("fa-spin");
		}
	}

	filterButtons.forEach((btn) => {
		btn.addEventListener("click", () => {
			currentFilter = btn.dataset.filter || "all";
			filterButtons.forEach((b) => b.classList.toggle("is-active", b === btn));
			renderEvents(cachedEvents);
		});
	});

	yearSelect.addEventListener("change", () => {
		loadEvents(yearSelect.value);
	});

	btnRefresh.addEventListener("click", () => {
		loadEvents(selectedYear || yearSelect.value);
	});

	loadEvents();
	setInterval(() => loadEvents(selectedYear), 60000);
})();
