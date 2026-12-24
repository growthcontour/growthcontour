/**
 * Блок "Додаткові поля" в картці запису (views/partials/custom-fields.ejs).
 *   gcFieldCard(card, { entity, id, api, body, edit, L, lang })
 * api — адреса полів запису (збереження — api + "save/"), body — що додати до запитів (спільні маршрути: { entity, id }).
 * Умови показу й зміни, маски — custom-fields-rules.js (ті самі правила перевіряє сервер).
 * gcFieldLink(input, { entity, field, onPick }) — вибір запису для поля-посилання; використовує й фільтр списку.
 */
(function () {
	"use strict";
	const R = window.gcFieldRules;
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const sm = "form-control form-control-sm rounded-0";
	const sel = "form-select form-select-sm rounded-0";

	async function post(url, data, failText) {
		const form = data instanceof FormData;
		const r = await fetch(url, { method: "POST", credentials: "same-origin", headers: form ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" }, body: form ? data : JSON.stringify(data || {}) });
		const d = await r.json().catch(() => ({}));
		if (!r.ok || !d.ok) throw new Error(d.error || d.message || failText);
		return d;
	}

	/** Поле пошуку запису зі списком збігів під ним */
	window.gcFieldLink = function (input, { entity, field, onPick }) {
		const box = document.createElement("div");
		box.className = "list-group rounded-0 position-absolute w-100 shadow-sm d-none";
		box.style.cssText = "z-index: 20; max-height: 240px; overflow: auto; top: 100%";
		input.parentElement.classList.add("position-relative");
		input.after(box);
		let timer = null;
		let seq = 0;
		const close = () => box.classList.add("d-none");
		function search() {
			clearTimeout(timer);
			timer = setTimeout(async () => {
				const n = ++seq;
				try {
					const d = await post("/api/fields/links/", { entity, field, q: input.value.trim() });
					if (n !== seq) return;
					box.innerHTML = d.rows.map((x) => `<button type="button" class="list-group-item list-group-item-action py-1 px-2 small" data-id="${x.id}">${esc(x.name)}</button>`).join("");
					box.classList.toggle("d-none", !d.rows.length);
				} catch (e) {
					window.gcDialog.alert(e.message);
				}
			}, 250);
		}
		input.addEventListener("input", () => {
			onPick(null, "");
			search();
		});
		input.addEventListener("focus", search);
		input.addEventListener("blur", () => setTimeout(close, 150));
		box.addEventListener("mousedown", (e) => e.preventDefault());
		box.addEventListener("click", (e) => {
			const b = e.target.closest("[data-id]");
			if (!b) return;
			input.value = b.textContent;
			onPick(Number(b.dataset.id), b.textContent);
			close();
		});
	};

	window.gcFieldCard = function (card, cfg) {
		const L = cfg.L;
		const body = card.querySelector("[data-cf-body]");
		const btn = card.querySelector("[data-cf-edit]");
		const send = (path, data) => post(cfg.api + path, { ...(cfg.body || {}), ...(data || {}) }, L.server);
		const fileUrl = (code) => `/fields/files/${encodeURIComponent(code)}/`;
		let FIELDS = [];
		// Стан редагування: посилання й файли живуть поза полями введення
		let edit = null;

		/* ─── Перегляд ─── */
		const size = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
		function shown(f) {
			if (f.text == null) return '<span class="text-muted">—</span>';
			const v = f.value;
			switch (f.type) {
				case "url":
					return `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v)}</a>`;
				case "email":
					return `<a href="mailto:${esc(v)}">${esc(v)}</a>`;
				case "phone":
					return `<a href="tel:${esc(String(v).replace(/[^+0-9]/g, ""))}">${esc(v)}</a>`;
				case "select":
				case "multiselect":
					return f.options
						.filter((o) => (f.type === "select" ? o.id === v : v.includes(o.id)))
						.map((o) => `<span class="badge rounded-0" style="background:${esc(o.color)}">${esc(o.name)}</span>`)
						.join(" ");
				case "textarea":
					return esc(f.text).replace(/\n/g, "<br>");
				case "link":
					return f.url ? `<a href="${esc(f.url)}">${esc(f.text)}</a>` : esc(f.text);
				case "color":
					return `<span class="d-inline-block border align-middle me-1" style="width:18px;height:18px;background:${esc(v)}"></span><code>${esc(v)}</code>`;
				case "barcode":
					return `<code>${esc(v)}</code>`;
				case "address": {
					const q = v.lat != null ? `${v.lat},${v.lon}` : v.text;
					return `${esc(f.text)} <a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}" target="_blank" rel="noopener noreferrer" title="${esc(L.map)}"><i class="fa-solid fa-location-dot"></i></a>`;
				}
				case "image":
					return `<div class="d-flex flex-wrap gap-2">${v.map((x) => `<a href="${fileUrl(x.code)}" target="_blank" rel="noopener" title="${esc(x.name)}"><img src="${fileUrl(x.code)}" alt="${esc(x.name)}" class="border" style="width:72px;height:72px;object-fit:cover" loading="lazy"></a>`).join("")}</div>`;
				case "file":
					return v.map((x) => `<div><a href="${fileUrl(x.code)}" target="_blank" rel="noopener"><i class="fa-solid fa-paperclip me-1"></i>${esc(x.name)}</a> <span class="text-muted">${size(x.size)}</span></div>`).join("");
				default:
					return esc(f.text);
			}
		}
		const right = (t) => ["number", "money", "formula"].includes(t);
		const head = (f, extra) => `<table class="table table-sm table-bordered mb-0"><thead><tr>${f.settings.columns.map((c) => `<th${right(c.type) ? ' class="text-end"' : ""}>${esc(c.name)}${extra && c.required ? " *" : ""}</th>`).join("")}${extra ? '<th style="width: 46px"></th>' : ""}</tr></thead><tbody data-cf-rows="${f.id}"></tbody></table>`;
		function view() {
			edit = null;
			const list = FIELDS.filter((f) => f.visible);
			if (btn) btn.classList.toggle("d-none", !FIELDS.some((f) => f.can_edit));
			body.innerHTML = `<dl class="row mb-0 small">${list
				.map((f) => {
					const hint = f.hint ? ` <i class="fa-regular fa-circle-question text-muted" title="${esc(f.hint)}"></i>` : "";
					// Таблиця займає всю ширину картки
					if (f.type === "table" && f.text != null) return `<dt class="col-12 fw-normal text-muted">${esc(f.name)}${hint}</dt><dd class="col-12 mb-2">${head(f)}</dd>`;
					return `<dt class="col-sm-5 fw-normal text-muted">${esc(f.name)}${f.required ? " *" : ""}${hint}</dt><dd class="col-sm-7 mb-1">${shown(f)}</dd>`;
				})
				.join("")}</dl>`;
			for (const f of list) {
				const box = body.querySelector(`[data-cf-rows="${f.id}"]`);
				if (!box) continue;
				window.gcGrid(box).set(f.value.map((r) => `<tr>${f.settings.columns.map((c) => `<td${right(c.type) ? ' class="text-end"' : ""}>${c.type === "boolean" ? (r[c.code] ? esc(L.yes) : r[c.code] === false ? esc(L.no) : "") : esc(r[c.code])}</td>`).join("")}</tr>`).join(""));
			}
		}

		/* ─── Редагування ─── */
		const yesNo = (v, attr) => `<select class="${sel}" ${attr}><option value=""></option><option value="1"${v === true ? " selected" : ""}>${esc(L.yes)}</option><option value="0"${v === false ? " selected" : ""}>${esc(L.no)}</option></select>`;
		const tableRow = (f, r) =>
			`<tr>${f.settings.columns
				.map((c) => {
					const v = r[c.code];
					const at = `data-col="${esc(c.code)}"`;
					if (c.type === "formula") return `<td class="text-end text-muted">${esc(v)}</td>`;
					if (c.type === "boolean") return `<td>${yesNo(v, at)}</td>`;
					return `<td><input type="${c.type === "date" ? "date" : "text"}"${right(c.type) ? ' inputmode="decimal"' : ""} class="${sm}${right(c.type) ? " text-end" : ""}" ${at} value="${esc(v)}"></td>`;
				})
				.join("")}<td class="text-center"><button type="button" class="btn btn-sm btn-danger rounded-0 py-0 px-1" data-cf-row-del title="${esc(L.remove)}"><i class="fa-solid fa-xmark"></i></button></td></tr>`;

		function control(f) {
			const st = f.settings || {};
			// Значення за замовчуванням — лише коли поле ще порожнє
			let v = f.value;
			if ((v == null || (Array.isArray(v) && !v.length)) && st.default != null) {
				const now = new Date();
				const local = new Date(now - now.getTimezoneOffset() * 60000).toISOString();
				v = st.default;
				if (v === "today") v = f.type === "datetime" ? local.slice(0, 16).replace("T", " ") : local.slice(0, 10);
				if (f.type === "boolean") v = v === "1";
				if (f.type === "money") v = { amount: v, currency: st.currency };
			}
			if (st.default_options && (v == null || !v.length) && f.type === "multiselect") v = st.default_options;
			if (st.default_options && v == null && f.type === "select") v = st.default_options[0];
			const a = `data-cf="${f.id}"`;
			const ph = `placeholder="${esc(f.placeholder || (st.mask ? st.mask : ""))}"`;
			switch (f.type) {
				case "textarea":
					return `<textarea class="${sm}" rows="3" ${a} ${ph}${st.max_length ? ` maxlength="${st.max_length}"` : ""}>${esc(v || "")}</textarea>`;
				case "number":
					return `<input type="text" inputmode="decimal" class="${sm}" ${a} value="${esc(v)}" ${ph}>`;
				case "percent":
					return `<div class="input-group input-group-sm"><input type="text" inputmode="decimal" class="${sm}" ${a} value="${esc(v)}" ${ph}><span class="input-group-text rounded-0">%</span></div>`;
				case "money":
					return `<div class="input-group input-group-sm"><input type="text" inputmode="decimal" class="${sm}" ${a} value="${esc(v ? v.amount : "")}" ${ph}><input type="text" class="${sm} text-uppercase" style="max-width: 70px" maxlength="3" data-cf-currency="${f.id}" value="${esc((v && v.currency) || st.currency)}" aria-label="${esc(L.currency)}"></div>`;
				case "date":
					return `<input type="date" class="${sm}" ${a} value="${esc(v || "")}"${st.min ? ` min="${esc(st.min)}"` : ""}${st.max ? ` max="${esc(st.max)}"` : ""}>`;
				case "datetime":
					return `<input type="datetime-local" class="${sm}" ${a} value="${esc(v ? v.replace(" ", "T") : "")}">`;
				case "boolean":
					return yesNo(v, a);
				case "select":
					return `<select class="${sel}" ${a}><option value=""></option>${f.options.filter((o) => o.active || o.id === v).map((o) => `<option value="${o.id}"${o.id === v ? " selected" : ""}>${esc(o.name)}</option>`).join("")}</select>`;
				case "multiselect":
					return `<select multiple class="${sel}" size="${Math.min(6, Math.max(2, f.options.length))}" ${a}>${f.options.filter((o) => o.active || (v || []).includes(o.id)).map((o) => `<option value="${o.id}"${(v || []).includes(o.id) ? " selected" : ""}>${esc(o.name)}</option>`).join("")}</select>`;
				case "link":
					return `<div><input type="text" class="${sm}" data-cf-link="${f.id}" value="${esc(f.value ? f.text : "")}" placeholder="${esc(f.placeholder || L.search)}" autocomplete="off"></div>`;
				case "color":
					return `<div class="d-flex gap-2"><input type="color" class="form-control form-control-color form-control-sm rounded-0" data-cf-color="${f.id}" value="${esc(v || "#6c757d")}"><input type="text" class="${sm}" ${a} maxlength="7" value="${esc(v || "")}" placeholder="#rrggbb"></div>`;
				case "address":
					return `<input type="text" class="${sm} mb-1" ${a} maxlength="1000" value="${esc(v ? v.text : "")}" ${ph}><div class="d-flex gap-2"><input type="text" inputmode="decimal" class="${sm}" data-cf-lat="${f.id}" value="${esc(v ? v.lat : "")}" placeholder="${esc(L.lat)}"><input type="text" inputmode="decimal" class="${sm}" data-cf-lon="${f.id}" value="${esc(v ? v.lon : "")}" placeholder="${esc(L.lon)}"></div>`;
				case "file":
				case "image":
					return `<div data-cf-files="${f.id}"></div><input type="file" class="${sm}" data-cf-upload="${f.id}"${f.type === "image" ? ' accept="image/jpeg,image/png,image/webp,image/gif,image/avif"' : ""}${st.multiple ? " multiple" : ""}>`;
				case "table":
					return `${head(f, true)}<button type="button" class="btn btn-sm btn-secondary rounded-0 mt-1" data-cf-row-add="${f.id}"><i class="fa-solid fa-plus me-1"></i>${esc(L.row_add)}</button>`;
				default:
					return `<input type="${{ email: "email", url: "url", phone: "tel" }[f.type] || "text"}" class="${sm}" ${a}${st.mask ? ` data-cf-mask="${esc(st.mask)}"` : ""}${st.max_length ? ` maxlength="${st.max_length}"` : ""} value="${esc(v || "")}" ${ph}>`;
			}
		}
		const by = (id) => FIELDS.find((f) => f.id === Number(id));
		const q = (s) => body.querySelector(s);

		/** Введене значення поля у вигляді, який приймає сервер */
		function read(f) {
			const el = q(`[data-cf="${f.id}"]`);
			switch (f.type) {
				case "link":
					return edit.links[f.id];
				case "file":
				case "image":
					return edit.files[f.id].map((x) => x.code);
				case "table": {
					const g = window.gcGrid(q(`[data-cf-rows="${f.id}"]`));
					return [...g.rows].map((tr) => Object.fromEntries([...tr.querySelectorAll("[data-col]")].map((x) => [x.dataset.col, x.value])));
				}
				case "money":
					return el.value.trim() ? { amount: el.value, currency: q(`[data-cf-currency="${f.id}"]`).value } : "";
				case "address":
					return { text: el.value, lat: q(`[data-cf-lat="${f.id}"]`).value, lon: q(`[data-cf-lon="${f.id}"]`).value };
				case "multiselect":
					return [...el.selectedOptions].map((o) => Number(o.value));
				default:
					return el.value;
			}
		}
		/** Значення всіх полів для умов: введені зараз, решта — збережені */
		const current = () => Object.fromEntries(FIELDS.map((f) => [f.code, f.can_edit ? read(f) : f.value]));
		const opened = (f, values) => f.can_edit && R.check(f.settings.visible, values) && R.check(f.settings.editable, values);
		function refresh() {
			const values = current();
			for (const f of FIELDS) {
				const box = q(`[data-cf-box="${f.id}"]`);
				if (!box) continue;
				box.classList.toggle("d-none", !R.check(f.settings.visible, values));
				const lock = !R.check(f.settings.editable, values);
				box.querySelectorAll("input, select, textarea, button").forEach((x) => (x.disabled = lock));
			}
		}
		function drawFiles(f) {
			q(`[data-cf-files="${f.id}"]`).innerHTML = edit.files[f.id]
				.map((x) => `<div class="d-flex align-items-center gap-2 mb-1 small">${f.type === "image" ? `<img src="${fileUrl(x.code)}" alt="" class="border" style="width:40px;height:40px;object-fit:cover">` : '<i class="fa-solid fa-paperclip"></i>'}<span class="text-truncate">${esc(x.name)}</span><button type="button" class="btn btn-sm btn-danger rounded-0 py-0 px-1 ms-auto" data-cf-file-del="${esc(x.code)}" data-field="${f.id}" title="${esc(L.remove)}"><i class="fa-solid fa-xmark"></i></button></div>`)
				.join("");
		}

		function start() {
			edit = { links: {}, files: {} };
			if (btn) btn.classList.add("d-none");
			const list = FIELDS.filter((f) => f.can_edit);
			body.innerHTML =
				list.map((f) => `<div class="mb-2" data-cf-box="${f.id}"><label class="form-label small mb-1">${esc(f.name)}${f.required ? " *" : ""}</label>${control(f)}${f.hint ? `<div class="form-text mt-0">${esc(f.hint)}</div>` : ""}</div>`).join("") +
				`<div class="d-flex gap-2"><button type="button" class="btn btn-sm btn-primary rounded-0" data-cf-save>${esc(L.save)}</button><button type="button" class="btn btn-sm btn-light rounded-0" data-cf-cancel>${esc(L.cancel)}</button></div>`;
			for (const f of list) {
				if (f.type === "link") {
					edit.links[f.id] = f.value || null;
					window.gcFieldLink(q(`[data-cf-link="${f.id}"]`), {
						entity: cfg.entity,
						field: f.id,
						onPick: (id) => {
							edit.links[f.id] = id;
							refresh();
						},
					});
				}
				if (f.type === "file" || f.type === "image") {
					edit.files[f.id] = [...(f.value || [])];
					drawFiles(f);
				}
				if (f.type === "table") window.gcGrid(q(`[data-cf-rows="${f.id}"]`)).set((f.value && f.value.length ? f.value : [{}]).map((r) => tableRow(f, r)).join(""));
			}
			refresh();
		}

		async function save() {
			const now = current();
			const values = {};
			for (const f of FIELDS) {
				if (!opened(f, now)) continue;
				// Текст у полі посилання є, а запис не вибрано — підказуємо, а не стираємо мовчки
				if (f.type === "link" && !now[f.code] && q(`[data-cf-link="${f.id}"]`).value.trim()) return window.gcDialog.alert(L.link_pick.replace("%s", f.name));
				values[f.id] = now[f.code];
			}
			const b = q("[data-cf-save]");
			b.disabled = true;
			try {
				const d = await send("save/", { values });
				FIELDS = d.fields;
				view();
				window.gcDialog.success(d.changed ? L.saved : L.unchanged);
			} catch (e) {
				b.disabled = false;
				window.gcDialog.alert(e.message);
			}
		}

		body.addEventListener("click", (e) => {
			const t = e.target;
			if (t.closest("[data-cf-cancel]")) return view();
			if (t.closest("[data-cf-save]")) return save();
			const add = t.closest("[data-cf-row-add]");
			if (add) return void window.gcGrid(q(`[data-cf-rows="${add.dataset.cfRowAdd}"]`)).add(tableRow(by(add.dataset.cfRowAdd), {}));
			const del = t.closest("[data-cf-row-del]");
			if (del) return void (window.gcGrid.remove(del), refresh());
			const fd = t.closest("[data-cf-file-del]");
			if (fd) {
				const f = by(fd.dataset.field);
				edit.files[f.id] = edit.files[f.id].filter((x) => x.code !== fd.dataset.cfFileDel);
				drawFiles(f);
				refresh();
			}
		});
		body.addEventListener("input", (e) => {
			const t = e.target;
			if (!edit) return;
			if (t.dataset.cfMask && t.selectionStart === t.value.length) t.value = R.maskFormat(t.dataset.cfMask, t.value);
			if (t.dataset.cfColor) q(`[data-cf="${t.dataset.cfColor}"]`).value = t.value;
			if (!t.dataset.cfLink) refresh();
		});
		body.addEventListener("change", async (e) => {
			const t = e.target;
			if (!edit) return;
			if (!t.dataset.cfUpload) return refresh();
			const f = by(t.dataset.cfUpload);
			const picked = [...t.files];
			t.value = "";
			for (const file of picked) {
				const form = new FormData();
				form.append("file", file);
				try {
					const d = await post(`/api/fields/upload/${cfg.entity}/${cfg.id}/${f.id}/`, form, L.server);
					if (!edit) return;
					edit.files[f.id] = f.settings.multiple ? [...edit.files[f.id], d.file] : [d.file];
					drawFiles(f);
					refresh();
					window.gcDialog.success(L.uploaded.replace("%s", d.file.name));
				} catch (err) {
					window.gcDialog.alert(err.message);
				}
			}
		});
		// Картка може стояти всередині іншої форми (договір): Enter зберігає поля, а не ту форму
		body.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" || !edit || !e.target.matches("input")) return;
			e.preventDefault();
			e.stopPropagation();
			save();
		});
		if (btn) btn.addEventListener("click", start);

		send("")
			.then((d) => {
				FIELDS = d.fields || [];
				if (!FIELDS.length) return void (cfg.empty && cfg.empty());
				card.classList.remove("d-none");
				view();
			})
			.catch((e) => window.gcDialog.alert(e.message));
	};
})();
