/**
 * Фільтр списку за додатковими полями (Налаштування → Додаткові поля).
 *   const cfFilter = gcFieldFilter("order" | "lead" | "product", onChange);
 *   … у параметрах запиту списку: cf: cfFilter.json()
 * Кнопка з панеллю з'являється поруч із полем пошуку (#f-search), лише якщо поля налаштовані.
 */
(function () {
	"use strict";
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

	window.gcFieldFilter = function (entity, onChange) {
		let value = [];
		const api = {
			value: () => value,
			json: () => (value.length ? JSON.stringify(value) : ""),
		};
		const search = document.getElementById("f-search");
		const anchor = search && (search.closest("[class*='col']") || search.parentElement);
		if (!anchor) return api;

		fetch("/api/fields/columns/", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ entity, all: true }) })
			.then((r) => r.json())
			.then((d) => {
				if (!d || !d.ok || !d.fields || !d.fields.length) return;
				build(d.fields, d.labels || {});
			})
			.catch(() => {});

		function control(f, L) {
			const sm = "form-control form-control-sm rounded-0";
			switch (f.type) {
				case "number":
					return `<div class="d-flex gap-1"><input type="number" step="any" class="${sm}" data-op="min" placeholder="${esc(L.from)}"><input type="number" step="any" class="${sm}" data-op="max" placeholder="${esc(L.to)}"></div>`;
				case "date":
					return `<div class="d-flex gap-1"><input type="date" class="${sm}" data-op="from" title="${esc(L.from)}"><input type="date" class="${sm}" data-op="to" title="${esc(L.to)}"></div>`;
				case "boolean":
					return `<select class="form-select form-select-sm rounded-0" data-op="is"><option value=""></option><option value="1">${esc(L.yes)}</option><option value="0">${esc(L.no)}</option></select>`;
				case "select":
				case "multiselect":
					return `<select multiple class="form-select form-select-sm rounded-0" size="${Math.min(5, Math.max(2, f.options.length))}" data-op="in">${f.options.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join("")}</select>`;
				default:
					return `<input type="text" class="${sm}" data-op="like" placeholder="${esc(L.contains)}">`;
			}
		}

		function build(fields, L) {
			const wrap = document.createElement("div");
			wrap.className = "col-auto";
			wrap.innerHTML = `<div class="dropdown">
				<button type="button" class="btn btn-sm btn-light rounded-0 dropdown-toggle w-100" data-bs-toggle="dropdown" data-bs-auto-close="outside"><i class="fa-solid fa-sliders"></i> ${esc(L.title)} <span class="badge text-bg-primary rounded-0 d-none" data-cf-count></span></button>
				<div class="dropdown-menu rounded-0 p-3" style="width: 340px; max-height: 70vh; overflow: auto">
					${fields
						.map(
							(f) => `<div class="mb-2" data-cf-id="${f.id}">
							<div class="d-flex align-items-center gap-1 mb-1"><span class="small fw-semibold me-auto">${esc(f.name)}</span>
								<select class="form-select form-select-sm rounded-0 w-auto" data-presence><option value="">${esc(L.any)}</option><option value="set">${esc(L.set)}</option><option value="empty">${esc(L.empty)}</option></select></div>
							${control(f, L)}
						</div>`
						)
						.join("")}
					<div class="d-flex gap-2 mt-2"><button type="button" class="btn btn-sm btn-primary rounded-0" data-cf-apply>${esc(L.apply)}</button><button type="button" class="btn btn-sm btn-light rounded-0" data-cf-reset>${esc(L.reset)}</button></div>
				</div></div>`;
			anchor.after(wrap);
			const menu = wrap.querySelector(".dropdown-menu");
			const count = wrap.querySelector("[data-cf-count]");

			function collect() {
				const out = [];
				menu.querySelectorAll("[data-cf-id]").forEach((box) => {
					const id = Number(box.dataset.cfId);
					const pres = box.querySelector("[data-presence]").value;
					if (pres) return out.push({ id, op: pres });
					box.querySelectorAll("[data-op]").forEach((el) => {
						const op = el.dataset.op;
						const v = el.multiple ? [...el.selectedOptions].map((o) => Number(o.value)) : el.value.trim();
						if ((Array.isArray(v) && v.length) || (!Array.isArray(v) && v !== "")) out.push({ id, op, v });
					});
				});
				return out;
			}
			function apply() {
				value = collect();
				const n = new Set(value.map((x) => x.id)).size;
				count.textContent = n;
				count.classList.toggle("d-none", !n);
				if (typeof onChange === "function") onChange(value);
			}
			menu.addEventListener("click", (e) => {
				if (e.target.closest("[data-cf-apply]")) {
					apply();
					bootstrap.Dropdown.getOrCreateInstance(wrap.querySelector("[data-bs-toggle]")).hide();
				}
				if (e.target.closest("[data-cf-reset]")) {
					menu.querySelectorAll("input").forEach((i) => (i.value = ""));
					menu.querySelectorAll("select").forEach((s) => (s.multiple ? [...s.options].forEach((o) => (o.selected = false)) : (s.value = "")));
					apply();
				}
			});
			menu.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && e.target.matches("input")) {
					e.preventDefault();
					apply();
				}
			});
		}
		return api;
	};
})();
