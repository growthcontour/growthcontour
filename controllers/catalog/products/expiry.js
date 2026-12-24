"use strict";

/**
 * Терміни придатності (етап D7): Склад → Терміни придатності.
 * Партії із залишком і терміном: прострочені та ті, що закінчуються в найближчі N днів (налаштування "Склад" →
 * expiry_warn_days). "Списати прострочені" — чернетки документів списання (окремо на кожен склад) з партіями;
 * проведення документа зменшує залишок і партію, як звичайне списання.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const scope = require("../../authorization/access-scope");
const settings = require("./settings");
const descriptions = require("./descriptions");

const P = config.get("configDatabase").prefix;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
};

async function list(q, idLang, perms, req) {
	const cfg = await settings.get("stock");
	const days = Number.isInteger(Number(q.days)) && Number(q.days) >= 0 ? Math.min(Number(q.days), 3650) : cfg.expiry_warn_days;
	const day = today();
	const until = addDays(day, days);
	const where = ["b.qty > 0", "b.expiry_date IS NOT NULL", "b.expiry_date <= ?", "p.deleted_at IS NULL"];
	const args = [until];
	const wc = scope.clause(req, "warehouses", "b.id_warehouse");
	if (wc.sql) (where.push(wc.sql.replace(/^ AND /, "")), args.push(...wc.params));
	if (q.state === "expired") (where.push("b.expiry_date < ?"), args.push(day));
	if (q.state === "soon") (where.push("b.expiry_date >= ?"), args.push(day));
	if (Number(q.id_warehouse) > 0) (where.push("b.id_warehouse = ?"), args.push(Number(q.id_warehouse)));
	if (q.search) {
		const like = "%" + String(q.search).replace(/[\\%_]/g, "\\$&") + "%";
		where.push(`(p.sku LIKE ? OR b.batch_no LIKE ? OR EXISTS (SELECT 1 FROM ${P}products_description x WHERE x.id_product = p.id AND x.name LIKE ?))`);
		args.push(like, like, like);
	}
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;
	const [rows] = await pool.query(
		`SELECT b.id, b.id_product, b.id_variant, b.id_warehouse, b.batch_no, b.qty, b.cost_price, DATE_FORMAT(b.expiry_date, '%Y-%m-%d') AS expiry,
		        w.code AS warehouse_code, w.name AS warehouse, COALESCE(v.sku, p.sku) AS sku,
		        COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', p.id)) AS name, COALESCE(v.cost_price, p.cost_price) AS product_cost
		   FROM ${P}products_stock_batches b
		   JOIN ${P}products p ON p.id = b.id_product
		   JOIN ${P}products_warehouses w ON w.id = b.id_warehouse
		   LEFT JOIN ${P}products_variants v ON v.id = b.id_variant AND b.id_variant > 0
		   LEFT JOIN ${P}products_description d ON d.id_product = p.id AND d.id_lang = ?
		   LEFT JOIN ${P}products_description dp ON dp.id_product = p.id AND dp.id_lang = ?
		  WHERE ${where.join(" AND ")}
		  ORDER BY b.expiry_date, name LIMIT 2000`,
		[idLang, primary, ...args]
	);
	const out = rows.map((r) => {
		const left = Math.round((Date.parse(r.expiry + "T00:00:00Z") - Date.parse(day + "T00:00:00Z")) / 86400000);
		const cost = r.cost_price !== null ? Number(r.cost_price) : r.product_cost !== null ? Number(r.product_cost) : null;
		return {
			id: Number(r.id), id_product: Number(r.id_product), id_variant: Number(r.id_variant), id_warehouse: Number(r.id_warehouse),
			warehouse: `${r.warehouse_code} — ${r.warehouse}`, name: r.name, sku: r.sku || "", batch_no: r.batch_no, qty: Number(r.qty), expiry: r.expiry, days_left: left,
			expired: left < 0, ...(perms.cost ? { value: cost === null ? null : Math.round(cost * Number(r.qty) * 100) / 100 } : {}),
		};
	});
	return { ok: true, days, rows: out, expired: out.filter((r) => r.expired).length, soon: out.filter((r) => !r.expired).length };
}

/** Чернетки списання прострочених партій: ids — вибрані партії (порожньо — усі прострочені, з фільтром складу) */
async function writeoffExpired(b, ctx, t, req) {
	const day = today();
	const where = ["b.qty > 0", "b.expiry_date < ?", "p.deleted_at IS NULL", "p.track_inventory = 1"];
	const args = [day];
	const wc = scope.clause(req, "warehouses", "b.id_warehouse");
	if (wc.sql) (where.push(wc.sql.replace(/^ AND /, "")), args.push(...wc.params));
	const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((x) => x > 0).slice(0, 2000) : [];
	if (ids.length) (where.push("b.id IN (?)"), args.push(ids));
	if (Number(b.id_warehouse) > 0) (where.push("b.id_warehouse = ?"), args.push(Number(b.id_warehouse)));
	const [rows] = await pool.query(
		`SELECT b.id_product, b.id_variant, b.id_warehouse, b.batch_no, b.qty FROM ${P}products_stock_batches b JOIN ${P}products p ON p.id = b.id_product WHERE ${where.join(" AND ")} ORDER BY b.id_warehouse, b.id`,
		args
	);
	const byWh = new Map();
	for (const r of rows) (byWh.get(r.id_warehouse) || byWh.set(r.id_warehouse, []).get(r.id_warehouse)).push(r);
	const docs = require("./stock-documents");
	const created = [];
	for (const [idWh, list] of byWh) {
		const r = await docs.saveDraft(
			null,
			{
				header: { type: "writeoff", id_warehouse: Number(idWh), date_document: day, comment: t("catalog.stock.expiry.writeoff_comment") },
				items: list.map((x) => ({ id_product: Number(x.id_product), id_variant: Number(x.id_variant), batch_no: x.batch_no, qty: Number(x.qty) })),
			},
			ctx
		);
		created.push(r.id);
	}
	return { ok: true, created };
}

module.exports = { list, writeoffExpired };
