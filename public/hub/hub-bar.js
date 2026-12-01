(function () {
	const KEY = "ravena-hub-bar";
	const script = document.currentScript;
	const target = (script && script.getAttribute("data-hub")) || "/hub";
	const params = new URLSearchParams(location.search);
	if (params.get("hub") === "1") {
		try {
			sessionStorage.setItem(KEY, "1");
		} catch (e) {}
		params.delete("hub");
		const query = params.toString();
		history.replaceState(
			history.state,
			"",
			location.pathname + (query ? "?" + query : "") + location.hash
		);
	}
	let on = false;
	try {
		on = sessionStorage.getItem(KEY) === "1";
	} catch (e) {}
	if (!on) return;

	function mount() {
		if (document.getElementById("ravena-hub-bar")) return;
		const bar = document.createElement("div");
		bar.id = "ravena-hub-bar";
		bar.setAttribute("role", "navigation");
		bar.setAttribute("aria-label", "Hub da Ravena-AI");
		bar.style.cssText =
			"position:relative;z-index:2147483000;display:flex;box-sizing:border-box;align-self:stretch;flex:none;align-items:center;gap:8px;height:44px;padding:0 12px;" +
			"background:#05060d;border-bottom:1px solid rgba(122,112,190,.35);font:600 14px/1 Roboto,system-ui,sans-serif;";
		const link = document.createElement("a");
		link.href = target;
		link.textContent = "\u2190 Voltar ao hub";
		link.style.cssText =
			"display:inline-flex;align-items:center;min-height:44px;padding:0 4px;color:#04a9f0;text-decoration:none;";
		const close = document.createElement("button");
		close.type = "button";
		close.textContent = "\u00d7";
		close.setAttribute("aria-label", "Esconder a barra do hub");
		close.style.cssText =
			"margin-left:auto;width:44px;height:44px;border:0;background:none;color:#a3a1bd;font-size:22px;cursor:pointer;";
		close.addEventListener("click", function () {
			try {
				sessionStorage.removeItem(KEY);
			} catch (e) {}
			bar.remove();
			document.documentElement.style.removeProperty("--hub-bar-h");
			document.documentElement.classList.remove("has-hub-bar");
		});
		const cs = window.getComputedStyle(document.body);
		const px = function (a, b) {
			return (parseFloat(cs[a]) || 0) + (parseFloat(cs[b]) || 0);
		};
		const top = px("marginTop", "paddingTop");
		const left = px("marginLeft", "paddingLeft");
		const right = px("marginRight", "paddingRight");
		bar.style.margin = "-" + top + "px -" + right + "px " + top + "px -" + left + "px";
		bar.style.width = "calc(100% + " + (left + right) + "px)";
		bar.appendChild(link);
		bar.appendChild(close);
		document.body.insertBefore(bar, document.body.firstChild);
		document.documentElement.style.setProperty("--hub-bar-h", "44px");
		document.documentElement.classList.add("has-hub-bar");
	}

	if (document.body) mount();
	else document.addEventListener("DOMContentLoaded", mount);
})();
