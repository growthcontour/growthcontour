"use strict";

/**
 * Каталог звітів: ABC / XYZ, оборотність запасів, прибутковість клієнтів, менеджерів і каналів, закупівлі за постачальниками.
 * Опис полів звіту — controllers/reports/definitions.js. Суми — в основній валюті системи.
 *
 *   ABC — за накопиченою часткою обраного показника (виручка, прибуток, кількість); межі A і B — параметри.
 *   XYZ — за коефіцієнтом варіації продажів по місяцях (стандартне відхилення / середнє): X — рівний попит, Z — випадковий.
 *         Неповні крайні місяці приводяться до повних за кількістю днів; менше трьох місяців — XYZ не визначається.
 *   Оборотність — собівартість проданого / середня вартість запасу. Кількість на початок і кінець відновлюється з руху товарів.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const MONEY = "#,##0.00";
const PCT = "0.00";
const PERIOD = { name: "period", type: "period", required: true };
const SITE = { name: "site", type: "site" };
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const n = (v) => Number(v) || 0;
const base = () => require("../catalog/products/reports");

/* ═══ Чисті розрахунки ═══ */
/** Класи ABC за накопиченою часткою: values — Map(ключ → число), a і b — межі у %. Рядок, що перетинає межу, належить вищому класу */
function abc(values, a = 80, b = 95) {
	const list = [...values.entries()].sort((x, y) => y[1] - x[1]);
	const total = list.reduce((s, [, v]) => s + Math.max(0, v), 0);
	const out = new Map();
	let acc = 0;
	for (const [k, v] of list) {
		if (!(v > 0) || !total) {
			out.set(k, { cls: "C", share: 0, acc: total ? 100 : 0 });
			continue;
		}
		const before = (acc / total) * 100;
		acc += v;
		out.set(k, { cls: before < a - 1e-9 ? "A" : before < b - 1e-9 ? "B" : "C", share: r2((v / total) * 100), acc: r2((acc / total) * 100) });
	}
	return out;
}
/** Місяці періоду: [{ key, days (у періоді), full (днів у місяці) }] */
function months(from, to) {
	const out = [];
	let [y, m] = from.split("-").map(Number);
	for (;;) {
		const start = `${y}-${String(m).padStart(2, "0")}-01`;
		if (start > to) break;
		const full = new Date(Date.UTC(y, m, 0)).getUTCDate();
		const end = start.slice(0, 8) + String(full).padStart(2, "0");
		const s = start < from ? from : start;
		const e = end > to ? to : end;
		out.push({ key: start.slice(0, 7), days: Math.round((Date.parse(e) - Date.parse(s)) / 86400000) + 1, full });
		if (++m > 12) (m = 1), y++;
	}
	return out;
}
/** Коефіцієнт варіації, %, за продажами по місяцях; null — даних замало */
function variation(byMonth, list) {
	const use = list.filter((x) => x.days >= 7);
	if (use.length < 3) return null;
	const v = use.map((x) => ((byMonth.get(x.key) || 0) / x.days) * x.full);
	const mean = v.reduce((s, x) => s + x, 0) / v.length;
	if (!(mean > 0)) return null;
	return r2((Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / v.length) / mean) * 100);
}
const xyz = (cv, x, y) => (cv === null ? "" : cv <= x ? "X" : cv <= y ? "Y" : "Z");

/* ═══ Дані ═══ */
/** Продажі за товарами: Map("id:варіант" → { sku, name, qty, revenue, cost, no_cost, byMonth }) */
async function salesByProduct(p) {
	const out = new Map();
	for (const l of await base().salesLines({ date_from: p.date_from, date_to: p.date_to, id_integration: p.site || "" })) {
		const k = l.id_product ? `${l.id_product}:${l.id_variant || 0}` : `sku:${l.sku || l.name}`;
		if (!out.has(k)) out.set(k, { id: l.id_product || null, sku: l.sku || "", name: l.name, qty: 0, revenue: 0, cost: 0, no_cost: 0, byMonth: new Map() });
		const a = out.get(k);
		a.qty += l.qty;
		a.revenue += l.revenue;
		if (l.cost === null) a.no_cost++;
		else a.cost += l.cost;
		a.byMonth.set(l.month, (a.byMonth.get(l.month) || 0) + l.qty);
	}
	return out;
}
async function productNames(ids, idLang) {
	const out = new Map();
	for (let i = 0; i < ids.length; i += 5000) {
		const [rows] = await pool.query(`SELECT p.id, COALESCE((SELECT NULLIF(d.name, '') FROM ${P}products_description d WHERE d.id_product = p.id AND d.id_lang = ?), (SELECT d2.name FROM ${P}products_description d2 WHERE d2.id_product = p.id ORDER BY d2.id_lang LIMIT 1), p.sku) AS name FROM ${P}products p WHERE p.id IN (?)`, [idLang, ids.slice(i, i + 5000)]);
		rows.forEach((r) => out.set(Number(r.id), r.name));
	}
	return out;
}
const productUrl = (id) => (id ? `/catalog/products/${id}/` : null);

/* ═══ Звіти ═══ */
const REPORTS = [
	{
		key: "abc_xyz",
		group: "products",
		perm: ["products.cost", "view"],
		params: [
			PERIOD,
			SITE,
			{ name: "abc_by", type: "select", options: ["revenue", "profit", "qty"], default: "revenue" },
			{ name: "abc_a", type: "number", min: 1, max: 99, default: 80 },
			{ name: "abc_b", type: "number", min: 2, max: 100, default: 95 },
			{ name: "xyz_x", type: "number", min: 1, max: 500, default: 10 },
			{ name: "xyz_y", type: "number", min: 2, max: 1000, default: 25 },
		],
		async run(p, ctx) {
			const sales = await salesByProduct(p);
			const value = (s) => (p.abc_by === "qty" ? s.qty : p.abc_by === "profit" ? s.revenue - s.cost : s.revenue);
			const cls = abc(new Map([...sales].map(([k, s]) => [k, value(s)])), p.abc_a, Math.max(p.abc_a, p.abc_b));
			const list = months(p.date_from, p.date_to);
			const [[stock], names] = await Promise.all([pool.query(`SELECT id_product, id_variant, SUM(on_hand) AS q FROM ${P}products_stock GROUP BY id_product, id_variant`), productNames([...new Set([...sales.values()].map((s) => s.id).filter(Boolean))], ctx.idLang)]);
			const left = new Map(stock.map((s) => [`${s.id_product}:${s.id_variant}`, n(s.q)]));
			const rows = [...sales]
				.map(([k, s]) => {
					const cv = variation(s.byMonth, list);
					const c = cls.get(k);
					const z = xyz(cv, p.xyz_x, Math.max(p.xyz_x, p.xyz_y));
					return { sku: s.sku, product: names.get(s.id) || s.name, abc: c.cls, xyz: z, group: c.cls + z, qty: r2(s.qty), revenue: r2(s.revenue), profit: r2(s.revenue - s.cost), share: c.share, share_acc: c.acc, variation: cv === null ? "" : cv, on_hand: left.has(k) ? left.get(k) : "", no_cost: s.no_cost || "", _url: productUrl(s.id), _v: value(s) };
				})
				.sort((a, b) => b._v - a._v)
				.map(({ _v, ...r }) => r);
			const matrix = [];
			for (const a of ["A", "B", "C"])
				for (const z of ["X", "Y", "Z", ""]) {
					const own = rows.filter((r) => r.abc === a && r.xyz === z);
					if (own.length) matrix.push({ group: a + z, items: own.length, revenue: r2(own.reduce((s, r) => s + r.revenue, 0)), profit: r2(own.reduce((s, r) => s + r.profit, 0)), qty: r2(own.reduce((s, r) => s + r.qty, 0)) });
				}
			return {
				sheets: [
					{ key: "abc_xyz", columns: [["sku", 18], ["product", 44], ["group", 8], ["abc", 6], ["xyz", 6], ["qty", 10], ["revenue", 16, MONEY], ["profit", 16, MONEY], ["share", 10, PCT], ["share_acc", 12, PCT], ["variation", 12, PCT], ["on_hand", 10], ["no_cost", 10]], rows, totals: ["qty", "revenue", "profit"] },
					{ key: "matrix", columns: [["group", 10], ["items", 10], ["qty", 12], ["revenue", 16, MONEY], ["profit", 16, MONEY]], rows: matrix, totals: ["items", "qty", "revenue", "profit"] },
				],
			};
		},
	},
	{
		key: "inventory_turnover",
		group: "products",
		perm: ["products.cost", "view"],
		params: [PERIOD, { name: "stock_by", type: "select", options: ["product", "category", "brand"], default: "product" }],
		async run(p, ctx) {
			// Кількість на дату: теперішній залишок мінус рухи після неї
			const [rows] = await pool.query(
				`SELECT s.id_product, s.id_variant, s.on_hand, COALESCE(v.sku, p.sku) AS sku, COALESCE(v.cost_price, p.cost_price) AS cost, p.id_brand, p.id_category_main,
				        COALESCE(m.after_from, 0) AS after_from, COALESCE(m.after_to, 0) AS after_to
				   FROM (SELECT id_product, id_variant, SUM(on_hand) AS on_hand FROM ${P}products_stock GROUP BY id_product, id_variant) s
				   JOIN ${P}products p ON p.id = s.id_product AND p.deleted_at IS NULL AND p.track_inventory = 1
				   LEFT JOIN ${P}products_variants v ON v.id = s.id_variant AND s.id_variant > 0
				   LEFT JOIN (SELECT id_product, id_variant, SUM(qty) AS after_from, SUM(IF(date_add >= ? + INTERVAL 1 DAY, qty, 0)) AS after_to
				                FROM ${P}products_stock_movements WHERE field = 'on_hand' AND date_add >= ? GROUP BY id_product, id_variant) m
				     ON m.id_product = s.id_product AND m.id_variant = s.id_variant`,
				[p.date_to, p.date_from]
			);
			const sales = await salesByProduct(p);
			const { days } = base().range({ date_from: p.date_from, date_to: p.date_to });
			const key = (r) => (p.stock_by === "category" ? n(r.id_category_main) : p.stock_by === "brand" ? n(r.id_brand) : `${r.id_product}:${r.id_variant}`);
			const groups = new Map();
			for (const r of rows) {
				const k = key(r);
				if (!groups.has(k)) groups.set(k, { id: r.id_product, sku: r.sku || "", open_qty: 0, close_qty: 0, open: 0, close: 0, sold: 0, cogs: 0, no_cost: 0 });
				const g = groups.get(k);
				const [o, c] = [n(r.on_hand) - n(r.after_from), n(r.on_hand) - n(r.after_to)];
				g.open_qty += o;
				g.close_qty += c;
				if (r.cost === null) g.no_cost++;
				g.open += Math.max(0, o) * n(r.cost);
				g.close += Math.max(0, c) * n(r.cost);
				const s = sales.get(`${r.id_product}:${r.id_variant}`);
				if (s) ((g.sold += s.qty), (g.cogs += s.cost));
			}
			const names = p.stock_by === "product" ? await productNames([...new Set(rows.map((r) => Number(r.id_product)))], ctx.idLang) : await dictNames(p.stock_by, [...groups.keys()].filter(Boolean), ctx.idLang);
			const list = [...groups]
				.map(([k, g]) => ({ sku: p.stock_by === "product" ? g.sku : "", label: names.get(p.stock_by === "product" ? Number(g.id) : k) || ctx.t("reports.row.none"), open_qty: r2(g.open_qty), close_qty: r2(g.close_qty), open_value: r2(g.open), close_value: r2(g.close), sold: r2(g.sold), cogs: r2(g.cogs), ...turnover(g.open, g.close, g.cogs, days), no_cost: g.no_cost || "", _url: p.stock_by === "product" ? productUrl(g.id) : null }))
				.filter((r) => r.open_qty || r.close_qty || r.sold)
				.sort((a, b) => b.close_value - a.close_value);
			const sum = (k) => r2(list.reduce((s, r) => s + r[k], 0));
			const total = { open_qty: sum("open_qty"), close_qty: sum("close_qty"), open_value: sum("open_value"), close_value: sum("close_value"), sold: sum("sold"), cogs: sum("cogs") };
			Object.assign(total, turnover(total.open_value, total.close_value, total.cogs, days));
			return { sheets: [{ key: "turnover", columns: [...(p.stock_by === "product" ? [["sku", 18]] : []), ["label", 44], ["open_qty", 12], ["close_qty", 12], ["open_value", 16, MONEY], ["close_value", 16, MONEY], ["sold", 10], ["cogs", 16, MONEY], ["turnover", 12, PCT], ["turn_days", 12, PCT], ["no_cost", 10]], rows: list, total }] };
		},
	},
	{
		key: "profit_by",
		group: "sales",
		perm: ["products.cost", "view"],
		scope: "orders",
		params: [PERIOD, { name: "sites", type: "sites" }, { name: "profit_by", type: "select", options: ["client", "manager", "channel", "site", "month"], default: "client" }],
		async run(p, ctx) {
			const profit = require("../orders/profit");
			const pr = await profit.parts();
			const by = { client: "o.id_client", manager: "o.id_user", channel: "COALESCE(o.source_channel, '')", site: "o.id_integration", month: "DATE_FORMAT(o.date_order_day, '%Y-%m')" }[p.profit_by];
			const w = ["o.deleted_at IS NULL", "o.is_canceled = 0", "o.date_order_day BETWEEN ? AND ?"];
			const params = [p.date_from, p.date_to];
			if (p.sites && p.sites.length) (w.push("COALESCE(o.id_integration, 0) IN (?)"), params.push(p.sites));
			if (!ctx.scopeAll) (w.push("(o.id_user = ? OR o.id_user IS NULL)"), params.push(ctx.idUser));
			const [rows] = await pool.query(
				`SELECT x.k, COUNT(*) AS orders, SUM(x.revenue) AS revenue, SUM(x.cogs) AS cogs, SUM(x.delivery) AS delivery, SUM(x.pay_fee) AS pay_fee, SUM(x.no_cost > 0) AS no_cost
				   FROM (SELECT ${by} AS k, ${pr.cols} FROM ${P}orders o JOIN ${P}orders_status st ON st.id = o.status AND st.count_in_revenue = 1 ${pr.joins} WHERE ${w.join(" AND ")}) x
				  GROUP BY x.k ORDER BY revenue DESC LIMIT 200000`,
				params
			);
			const names = await dictNames(p.profit_by, rows.map((r) => r.k).filter(Boolean), ctx.idLang);
			const total = rows.reduce((s, r) => s + profit.finish(r).profit, 0);
			return {
				sheets: [
					{
						key: "profit",
						columns: [["label", 40], ["orders", 10], ["revenue", 16, MONEY], ["cost", 16, MONEY], ["shipping", 14, MONEY], ["fees", 14, MONEY], ["profit", 16, MONEY], ["margin", 10, PCT], ["share", 10, PCT], ["avg_check", 14, MONEY], ["no_cost", 10]],
						rows: rows.map((r) => {
							const f = profit.finish(r);
							return { label: r.k === null || r.k === "" || r.k === 0 ? ctx.t("reports.row.none") : names.get(r.k) || String(r.k), orders: n(r.orders), revenue: f.revenue, cost: f.cogs, shipping: f.delivery, fees: f.pay_fee, profit: f.profit, margin: f.margin, share: total > 0 ? r2((f.profit / total) * 100) : 0, avg_check: n(r.orders) ? r2(f.revenue / n(r.orders)) : 0, no_cost: n(r.no_cost) || "", _url: p.profit_by === "client" && r.k ? `/clients/${r.k}/` : null };
						}),
						totals: ["orders", "revenue", "cost", "shipping", "fees", "profit"],
					},
				],
			};
		},
	},
	{
		key: "purchases_suppliers",
		group: "products",
		perm: ["products.cost", "view"],
		params: [PERIOD],
		async run(p) {
			const [rows] = await pool.query(
				`SELECT COALESCE(s.name, '—') AS supplier, d.id_supplier, COALESCE(d.currency, '') AS currency, d.type, COUNT(DISTINCT d.id) AS docs, SUM(i.qty) AS qty, SUM(i.qty * COALESCE(i.cost_price, 0)) AS amount
				   FROM ${P}products_stock_documents d JOIN ${P}products_stock_documents_items i ON i.id_document = d.id LEFT JOIN ${P}products_suppliers s ON s.id = d.id_supplier
				  WHERE d.status = 'posted' AND d.type IN ('receipt', 'supplier_return') AND d.date_document BETWEEN ? AND ? GROUP BY d.id_supplier, s.name, d.currency, d.type`,
				[p.date_from, p.date_to]
			);
			const [items] = await pool.query(
				`SELECT COALESCE(s.name, '—') AS supplier, COALESCE(v.sku, pr.sku) AS sku, i.id_product, MAX(COALESCE(d.currency, '')) AS currency, SUM(i.qty) AS qty, SUM(i.qty * COALESCE(i.cost_price, 0)) AS amount, MIN(i.cost_price) AS min_price, MAX(i.cost_price) AS max_price
				   FROM ${P}products_stock_documents d JOIN ${P}products_stock_documents_items i ON i.id_document = d.id JOIN ${P}products pr ON pr.id = i.id_product LEFT JOIN ${P}products_variants v ON v.id = i.id_variant AND i.id_variant > 0 LEFT JOIN ${P}products_suppliers s ON s.id = d.id_supplier
				  WHERE d.status = 'posted' AND d.type = 'receipt' AND d.date_document BETWEEN ? AND ? GROUP BY d.id_supplier, s.name, i.id_product, i.id_variant, v.sku, pr.sku, d.currency ORDER BY s.name, amount DESC LIMIT 200000`,
				[p.date_from, p.date_to]
			);
			const rating = new Map((await require("../purchasing/rating").list({ user: {} }, { from: p.date_from, to: p.date_to })).rows.map((r) => [r.id_supplier, r.score]));
			const m = new Map();
			for (const r of rows) {
				const k = `${r.id_supplier}:${r.currency}`;
				if (!m.has(k)) m.set(k, { supplier: r.supplier, currency: r.currency, docs: 0, qty: 0, amount: 0, returned: 0, score: rating.get(Number(r.id_supplier)) ?? "" });
				const g = m.get(k);
				if (r.type === "receipt") ((g.docs += n(r.docs)), (g.qty += n(r.qty)), (g.amount += n(r.amount)));
				else g.returned += n(r.amount);
			}
			return {
				sheets: [
					{ key: "suppliers", columns: [["supplier", 40], ["currency", 6], ["count", 10], ["qty", 12], ["amount", 16, MONEY], ["returned_sum", 16, MONEY], ["net", 16, MONEY], ["score", 10, PCT]], rows: [...m.values()].map((g) => ({ supplier: g.supplier, currency: g.currency, count: g.docs, qty: r2(g.qty), amount: r2(g.amount), returned_sum: r2(g.returned), net: r2(g.amount - g.returned), score: g.score })).sort((a, b) => b.net - a.net) },
					{ key: "items", columns: [["supplier", 34], ["sku", 18], ["qty", 12], ["avg_price", 14, MONEY], ["min_price", 14, MONEY], ["max_price", 14, MONEY], ["amount", 16, MONEY], ["currency", 6]], rows: items.map((r) => ({ supplier: r.supplier, sku: r.sku || "", qty: r2(r.qty), avg_price: n(r.qty) ? r2(n(r.amount) / n(r.qty)) : 0, min_price: r2(r.min_price), max_price: r2(r.max_price), amount: r2(r.amount), currency: r.currency, _url: productUrl(r.id_product) })) },
				],
			};
		},
	},
];
/** Оборотність: разів за період і днів на один оберт */
function turnover(open, close, cogs, days) {
	const avg = (open + close) / 2;
	if (!(avg > 0)) return { turnover: "", turn_days: "" };
	const t = cogs / avg;
	return { turnover: r2(t), turn_days: t > 0 ? r2(days / t) : "" };
}
async function dictNames(kind, ids, idLang) {
	const q = {
		client: [`SELECT id, display_name AS name FROM ${P}clients WHERE id IN (?)`],
		manager: [`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users WHERE id IN (?)`],
		site: [`SELECT id, name FROM ${P}settings_integrations WHERE id IN (?)`],
		category: [`SELECT c.id, COALESCE(NULLIF(d.name, ''), (SELECT d2.name FROM ${P}products_categories_description d2 WHERE d2.id_category = c.id ORDER BY d2.id_lang LIMIT 1)) AS name FROM ${P}products_categories c LEFT JOIN ${P}products_categories_description d ON d.id_category = c.id AND d.id_lang = ? WHERE c.id IN (?)`, idLang],
		brand: [`SELECT b.id, COALESCE(NULLIF(d.name, ''), b.code) AS name FROM ${P}products_brands b LEFT JOIN ${P}products_brands_description d ON d.id_brand = b.id AND d.id_lang = ? WHERE b.id IN (?)`, idLang],
	}[kind];
	const out = new Map();
	if (!q || !ids.length) return out;
	for (let i = 0; i < ids.length; i += 5000) (await pool.query(q[0], [...q.slice(1), ids.slice(i, i + 5000)]))[0].forEach((r) => out.set(r.id, r.name));
	return out;
}

module.exports = { REPORTS, _test: { abc, months, variation, xyz, turnover } };
