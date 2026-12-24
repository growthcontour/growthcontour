/**
 * Колонки додаткових полів у таблицях Tabulator (Налаштування → Додаткові поля, позначка "Показувати в списку").
 *   gcFieldColumns(table, "order" | "lead" | "product")
 * Додає колонки після побудови таблиці й підвантажує значення для рядків поточної сторінки.
 */
(function () {
	"use strict";
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
	const post = (url, body) =>
		fetch(url, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }).then((r) =>
			r.json().then((d) => {
				if (!r.ok || !d.ok) throw new Error(d.message || d.error || "fields");
				return d;
			})
		);

	window.gcFieldColumns = function (table, entity) {
		if (!table || !entity) return;
		let fields = [];
		let built = false;
		let seq = 0;

		function fill() {
			if (!fields.length) return;
			const rows = table.getRows();
			const ids = rows.map((r) => Number(r.getData().id)).filter((x) => x > 0);
			if (!ids.length) return;
			const n = ++seq;
			post("/api/fields/values/", { entity, ids })
				.then((d) => {
					if (n !== seq) return;
					rows.forEach((r) => {
						const v = d.values[r.getData().id] || {};
						const upd = {};
						fields.forEach((f) => (upd["cf_" + f.id] = v[f.id] == null ? "" : v[f.id]));
						r.update(upd);
					});
				})
				.catch(() => {});
		}

		function addColumns() {
			if (!built || !fields.length) return;
			fields.forEach((f) => {
				if (table.getColumn("cf_" + f.id)) return;
				table.addColumn({
					title: f.name,
					field: "cf_" + f.id,
					headerSort: false,
					minWidth: 120,
					hozAlign: ["number", "money", "percent"].includes(f.type) || (f.type === "formula" && f.result !== "text") ? "right" : "left",
					formatter: (c) => {
						const v = c.getValue();
						if (v === "" || v == null) return '<span class="text-muted">—</span>';
						if (f.type === "color") return '<span class="d-inline-block border align-middle me-1" style="width:16px;height:16px;background:' + esc(v) + '"></span>' + esc(v);
						if (f.type === "url") return '<a href="' + esc(v) + '" target="_blank" rel="noopener noreferrer">' + esc(v) + "</a>";
						return esc(v);
					},
				});
			});
			fill();
		}

		post("/api/fields/columns/", { entity })
			.then((d) => {
				fields = d.fields || [];
				addColumns();
			})
			.catch(() => {});
		const onBuilt = () => {
			built = true;
			addColumns();
		};
		if (table.initialized) onBuilt();
		else table.on("tableBuilt", onBuilt);
		table.on("dataProcessed", fill);
	};
})();
