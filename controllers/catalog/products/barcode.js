"use strict";

/**
 * Пошук товару за штрихкодом / артикулом (сканер): точний збіг EAN, UPC, JAN, ISBN, MPN або артикулу —
 * спершу серед варіантів, потім серед товарів, далі штрихкоди упаковок (альтернативні одиниці: products_units_alt).
 * Повертає { id_product, id_variant, name, sku, factor? } або null; factor — кількість базових одиниць в упаковці.
 */
const pool = require("../../../config/database/connection_pool");
const P = require("../../../config/config").get("configDatabase").prefix;

async function lookup(codeRaw, idLang) {
	const code = String(codeRaw || "").trim().slice(0, 64);
	if (!code) return null;
	const [[v]] = await pool.query(
		`SELECT v.id AS id_variant, v.id_product, v.sku, COALESCE(d.name, p.sku) AS name
		   FROM ${P}products_variants v JOIN ${P}products p ON p.id = v.id_product AND p.deleted_at IS NULL
		   LEFT JOIN ${P}products_description d ON d.id_product = p.id AND d.id_lang = ?
		  WHERE v.ean = ? OR v.upc = ? OR v.jan = ? OR v.isbn = ? OR v.sku = ? OR v.mpn = ?
		  ORDER BY v.status DESC, v.id LIMIT 1`,
		[idLang, code, code, code, code, code, code]
	);
	if (v) return { id_product: Number(v.id_product), id_variant: Number(v.id_variant), name: v.name, sku: v.sku };
	const [[p]] = await pool.query(
		`SELECT p.id AS id_product, p.sku, COALESCE(d.name, p.sku) AS name
		   FROM ${P}products p LEFT JOIN ${P}products_description d ON d.id_product = p.id AND d.id_lang = ?
		  WHERE p.deleted_at IS NULL AND (p.ean = ? OR p.upc = ? OR p.jan = ? OR p.isbn = ? OR p.sku = ? OR p.mpn = ? OR p.model = ?)
		  ORDER BY p.id LIMIT 1`,
		[idLang, code, code, code, code, code, code, code]
	);
	if (p) return { id_product: Number(p.id_product), id_variant: 0, name: p.name, sku: p.sku };
	// Штрихкод упаковки (альтернативна одиниця): factor — скільки базових одиниць в одному скануванні
	const [[a]] = await pool.query(
		`SELECT a.id_product, a.factor, a.id_unit, p.sku, COALESCE(d.name, p.sku) AS name
		   FROM ${P}products_units_alt a JOIN ${P}products p ON p.id = a.id_product AND p.deleted_at IS NULL
		   LEFT JOIN ${P}products_description d ON d.id_product = p.id AND d.id_lang = ?
		  WHERE a.barcode = ? LIMIT 1`,
		[idLang, code]
	);
	return a ? { id_product: Number(a.id_product), id_variant: 0, name: a.name, sku: a.sku, factor: String(a.factor), id_unit: Number(a.id_unit) } : null;
}

/** Усі коди товарів / варіантів (для звірки при пакуванні): Map "id_product:id_variant" → [коди] */
async function codesFor(pairs) {
	const out = new Map();
	if (!pairs.length) return out;
	const pids = [...new Set(pairs.map((x) => x.id_product).filter(Boolean))];
	if (!pids.length) return out;
	const [ps] = await pool.query(`SELECT id, sku, ean, upc, jan, isbn, mpn, model FROM ${P}products WHERE id IN (?)`, [pids]);
	const [vs] = await pool.query(`SELECT id, id_product, sku, ean, upc, jan, isbn, mpn FROM ${P}products_variants WHERE id_product IN (?)`, [pids]);
	const clean = (r, keys) => keys.map((k) => r[k]).filter((x) => x && String(x).trim()).map((x) => String(x).trim());
	for (const p of ps) out.set(`${p.id}:0`, clean(p, ["ean", "upc", "jan", "isbn", "sku", "mpn", "model"]));
	for (const v of vs) out.set(`${v.id_product}:${v.id}`, [...clean(v, ["ean", "upc", "jan", "isbn", "sku", "mpn"]), ...(out.get(`${v.id_product}:0`) || [])]);
	return out;
}

module.exports = { lookup, codesFor };
