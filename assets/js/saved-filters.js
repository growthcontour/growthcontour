/*
 * Збережені фільтри списків (спільно для замовлень, лідів…): кнопка-меню й збереження поточних умов.
 * gcSavedFilters({ page, root, mount, apply, reset, L })
 *   page  — "orders" | "leads" | "clients" (routes/common/saved-filters.js)
 *   root  — контейнер полів фільтра (input / select з id або data-ext-filter)
 *   mount — куди вставити кнопки
 *   apply — застосувати фільтр (після підстановки значень)
 *   reset — кнопка скидання (знімає позначку активного фільтра)
 *   L     — тексти (header.saved_filters)
 */
(function () {
	"use strict";
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

	window.gcSavedFilters = function (o) {
		const L = o.L || {};
		const API = "/api/saved-filters/" + o.page + "/";
		let LIST = [];
		let ACTIVE = null;
		const toast = (m, ok) => (window.Notyf ? (window.__sfNotyf = window.__sfNotyf || new Notyf({ duration: 4000, position: { x: "right", y: "top" } }))[ok ? "success" : "error"](m) : console.error(m));

		const keyOf = (el) => (el.dataset.extFilter ? "ext:" + el.dataset.extFilter : el.id);
		const fields = () => [...o.root.querySelectorAll("input, select")].filter((el) => (el.id || el.dataset.extFilter) && el.type !== "button" && el.type !== "submit");
		const snapshot = () => {
			const out = {};
			fields().forEach((el) => {
				const v = el.type === "checkbox" ? (el.checked ? "1" : "") : el.value;
				if (v !== "") out[keyOf(el)] = v;
			});
			return out;
		};
		const fill = (f) =>
			fields().forEach((el) => {
				const v = f[keyOf(el)];
				if (el.type === "checkbox") el.checked = v === "1";
				else {
					el.value = v == null ? "" : v;
					el.dispatchEvent(new Event("change", { bubbles: true }));
				}
			});

		async function post(url, data) {
			const r = await fetch(url, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(data || {}) });
			const j = await r.json().catch(() => ({}));
			if (!r.ok || j.ok === false) throw new Error(j.error || L.error || "Error");
			return j;
		}

		o.mount.innerHTML =
			'<div class="d-inline-flex gap-1 align-items-center">' +
			'<div class="dropdown"><button type="button" class="btn btn-primary btn-sm rounded-0 dropdown-toggle" data-bs-toggle="dropdown"><i class="fa-solid fa-bookmark me-1"></i>' + esc(L.saved) + "</button>" +
			'<ul class="dropdown-menu rounded-0 shadow-sm" style="min-width:280px;max-height:360px;overflow-y:auto"></ul></div>' +
			'<button type="button" class="btn btn-primary btn-sm rounded-0" data-sf-save title="' + esc(L.save_current) + '"><i class="fa-solid fa-floppy-disk"></i></button>' +
			'<span class="small text-muted d-none" data-sf-current></span></div>';
		const menu = o.mount.querySelector(".dropdown-menu");
		const current = o.mount.querySelector("[data-sf-current]");

		function render() {
			const row = (f) =>
				'<li class="d-flex align-items-center"><a class="dropdown-item flex-grow-1' + (ACTIVE === f.id ? " active" : "") + '" href="#" data-sf-apply="' + f.id + '">' +
				'<i class="fa-solid ' + (f.is_shared ? "fa-users" : "fa-user") + ' me-2 text-muted"></i>' + esc(f.name) + (!f.is_mine && f.author ? ' <span class="small text-muted">· ' + esc(f.author) + "</span>" : "") + "</a>" +
				(f.is_mine ? '<button type="button" class="btn btn-sm btn-danger rounded-0 py-0 px-1" data-sf-del="' + f.id + '" title="' + esc(L.delete) + '"><i class="fa-solid fa-xmark"></i></button>' : "") + "</li>";
			const mine = LIST.filter((f) => f.is_mine);
			const shared = LIST.filter((f) => !f.is_mine);
			let h = "";
			if (mine.length) h += '<li><h6 class="dropdown-header">' + esc(L.mine) + "</h6></li>" + mine.map(row).join("");
			if (shared.length) h += '<li><h6 class="dropdown-header">' + esc(L.shared_group) + "</h6></li>" + shared.map(row).join("");
			menu.innerHTML = h || '<li><span class="dropdown-item-text small text-muted">' + esc(L.empty) + "</span></li>";
		}
		async function load() {
			try {
				LIST = (await post(API)).rows || [];
				render();
			} catch (e) {
				menu.innerHTML = '<li><span class="dropdown-item-text small text-danger">' + esc(e.message) + "</span></li>";
			}
		}
		function setActive(f) {
			ACTIVE = f ? f.id : null;
			current.textContent = f ? String(L.current || "{name}").replace("{name}", f.name) : "";
			current.classList.toggle("d-none", !f);
			render();
		}

		menu.addEventListener("click", async (ev) => {
			const del = ev.target.closest("[data-sf-del]");
			if (del) {
				ev.preventDefault();
				ev.stopPropagation();
				if (!(await window.gcDialog.confirm(L.confirm_delete))) return;
				try {
					await post(API + "delete/", { id: Number(del.dataset.sfDel) });
					if (ACTIVE === Number(del.dataset.sfDel)) setActive(null);
					load();
				} catch (e) {
					toast(e.message);
				}
				return;
			}
			const a = ev.target.closest("[data-sf-apply]");
			if (!a) return;
			ev.preventDefault();
			const f = LIST.find((x) => x.id === Number(a.dataset.sfApply));
			if (!f) return;
			fill(f.filters || {});
			setActive(f);
			o.apply();
		});
		o.root.addEventListener("change", (e) => {
			if (ACTIVE && e.isTrusted) setActive(null);
		});
		if (o.reset) o.reset.addEventListener("click", () => setActive(null));

		// Збереження: назва, "для всіх", перезапис активного
		let modalEl = null;
		function modal() {
			if (!modalEl) {
				modalEl = document.createElement("div");
				modalEl.className = "modal fade";
				modalEl.tabIndex = -1;
				modalEl.innerHTML =
					'<div class="modal-dialog modal-dialog-centered"><form class="modal-content rounded-0" autocomplete="off">' +
					'<div class="modal-header"><h5 class="modal-title">' + esc(L.save_title) + '</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
					'<div class="modal-body"><input type="text" class="form-control rounded-0 mb-2" data-name maxlength="100" placeholder="' + esc(L.name_ph) + '" required>' +
					'<div class="form-check"><input class="form-check-input rounded-0" type="checkbox" data-shared id="sf-shared-' + o.page + '"><label class="form-check-label" for="sf-shared-' + o.page + '">' + esc(L.shared) + "</label></div>" +
					'<div class="form-check d-none" data-ow-box><input class="form-check-input rounded-0" type="checkbox" data-ow id="sf-ow-' + o.page + '" checked><label class="form-check-label" for="sf-ow-' + o.page + '" data-ow-label></label></div></div>' +
					'<div class="modal-footer"><button type="button" class="btn btn-secondary rounded-0" data-bs-dismiss="modal">' + esc(L.cancel) + '</button><button type="submit" class="btn btn-primary rounded-0">' + esc(L.save) + "</button></div></form></div>";
				document.body.appendChild(modalEl);
				modalEl.querySelector("form").addEventListener("submit", async (e) => {
					e.preventDefault();
					const btn = modalEl.querySelector('[type="submit"]');
					const act = LIST.find((x) => x.id === ACTIVE && x.is_mine);
					const overwrite = act && modalEl.querySelector("[data-ow]").checked;
					btn.disabled = true;
					try {
						const r = await post(API + "save/", { id: overwrite ? act.id : null, name: modalEl.querySelector("[data-name]").value, is_shared: modalEl.querySelector("[data-shared]").checked, filters: snapshot() });
						bootstrap.Modal.getOrCreateInstance(modalEl).hide();
						await load();
						setActive(LIST.find((x) => x.id === r.id) || null);
						toast(L.saved_ok, true);
					} catch (err) {
						toast(err.message);
					} finally {
						btn.disabled = false;
					}
				});
				modalEl.addEventListener("shown.bs.modal", () => modalEl.querySelector("[data-name]").focus());
			}
			return modalEl;
		}
		o.mount.querySelector("[data-sf-save]").addEventListener("click", () => {
			if (!Object.keys(snapshot()).length) return toast(L.need_condition);
			const m = modal();
			const act = LIST.find((x) => x.id === ACTIVE && x.is_mine);
			m.querySelector("[data-name]").value = act ? act.name : "";
			m.querySelector("[data-shared]").checked = act ? !!act.is_shared : false;
			m.querySelector("[data-ow-box]").classList.toggle("d-none", !act);
			m.querySelector("[data-ow-label]").textContent = act ? String(L.overwrite || "{name}").replace("{name}", act.name) : "";
			bootstrap.Modal.getOrCreateInstance(m).show();
		});

		load();
	};
})();
