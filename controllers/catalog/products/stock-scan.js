"use strict";

/**
 * Сканування в чернетку складського документа з телефона (інвентаризація, надходження, списання, переміщення).
 * Сторінка /catalog/stock/documents/:id/scan/ — камера телефона (BarcodeDetector) або сканер / ручне введення.
 * Кожне сканування — атомарне додавання до рядка документа (товар × варіант × комірка, без партії):
 *   +qty (за замовчуванням 1) або точна кількість (set); кілька людей можуть рахувати одночасно —
 *   рядки не перезаписуються, як при збереженні всієї форми. Версія документа зростає, тож відкрита форма
 *   на комп'ютері попередить, що документ змінили.
 * Рядок з кількістю 0: в інвентаризації лишається (порахували — нуль), в інших документах прибирається.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const barcode = require("./barcode");

const P = config.get("configDatabase").prefix;
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

async function header(id) {
	const [[d]] = await pool.query(
		`SELECT d.id, d.number, d.type, d.status, d.version, d.id_warehouse, w.code AS warehouse_code, w.name AS warehouse
		   FROM \`${P}products_stock_documents\` d JOIN \`${P}products_warehouses\` w ON w.id = d.id_warehouse WHERE d.id = ?`,
		[id]
	);
	if (!d) throw httpErr(404, "Not found");
	return d;
}

/** Рядки документа для сторінки сканування (останні змінені — першими) */
async function lines(id, idLang) {
	const [rows] = await pool.query(
		`SELECT i.id, i.id_product, i.id_variant, i.id_location, i.qty, i.qty_expected, COALESCE(v.sku, p.sku) AS sku,
		        COALESCE((SELECT NULLIF(d.name, '') FROM \`${P}products_description\` d WHERE d.id_product = i.id_product AND d.id_lang = ?),
		                 (SELECT d2.name FROM \`${P}products_description\` d2 WHERE d2.id_product = i.id_product ORDER BY d2.id_lang LIMIT 1), CONCAT('#', i.id_product)) AS name,
		        l.code AS location
		   FROM \`${P}products_stock_documents_items\` i
		   JOIN \`${P}products\` p ON p.id = i.id_product
		   LEFT JOIN \`${P}products_variants\` v ON v.id = i.id_variant AND i.id_variant > 0
		   LEFT JOIN \`${P}products_warehouse_locations\` l ON l.id = i.id_location
		  WHERE i.id_document = ? ORDER BY i.id DESC LIMIT 2000`,
		[idLang, id]
	);
	return rows.map((r) => ({ ...r, qty: Number(r.qty), qty_expected: r.qty_expected === null ? null : Number(r.qty_expected) }));
}

/**
 * Додати скан: b { code | id_product+id_variant, qty (може бути від'ємним), set (точна кількість), id_location }.
 * Повертає { line, version }.
 */
async function add(id, b, idLang) {
	let p = null;
	if (b.code) p = await barcode.lookup(b.code, idLang);
	else if (Number(b.id_product) > 0) p = { id_product: Number(b.id_product), id_variant: Number(b.id_variant) || 0 };
	if (!p) throw httpErr(404, "catalog.stock.scan.not_found");
	const idLoc = Number(b.id_location) > 0 ? Number(b.id_location) : null;
	const set = b.set !== undefined && b.set !== null && b.set !== "";
	// Штрихкод упаковки: одне сканування = коефіцієнт альтернативної одиниці (для "встановити" — як введено)
	const factor = !set && p.factor ? Number(p.factor) : 1;
	const qty = r3((set ? b.set : b.qty === undefined || b.qty === null || b.qty === "" ? 1 : b.qty) * (set ? 1 : factor));
	if (!Number.isFinite(qty) || Math.abs(qty) > 1e9) throw httpErr(400, "Validation failed");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[doc]] = await conn.query(`SELECT id, type, status, id_warehouse FROM \`${P}products_stock_documents\` WHERE id = ? FOR UPDATE`, [id]);
		if (!doc) throw httpErr(404, "Not found");
		if (doc.status !== "draft") throw httpErr(409, "catalog.stock.scan.not_draft");
		if (idLoc) {
			const [[loc]] = await conn.query(`SELECT id FROM \`${P}products_warehouse_locations\` WHERE id = ? AND id_warehouse = ?`, [idLoc, doc.id_warehouse]);
			if (!loc) throw httpErr(400, "Validation failed");
		}
		const [[line]] = await conn.query(
			`SELECT id, qty FROM \`${P}products_stock_documents_items\`
			  WHERE id_document = ? AND id_product = ? AND id_variant = ? AND id_location <=> ? AND batch_no IS NULL ORDER BY id LIMIT 1 FOR UPDATE`,
			[id, p.id_product, p.id_variant, idLoc]
		);
		const next = Math.max(0, r3(set ? qty : (line ? Number(line.qty) : 0) + qty));
		let lineId = line ? line.id : null;
		if (line && next === 0 && doc.type !== "inventory") {
			await conn.query(`DELETE FROM \`${P}products_stock_documents_items\` WHERE id = ?`, [line.id]);
			lineId = null;
		} else if (line) {
			await conn.query(`UPDATE \`${P}products_stock_documents_items\` SET qty = ? WHERE id = ?`, [next, line.id]);
		} else if (next > 0 || doc.type === "inventory") {
			const [r] = await conn.query(`INSERT INTO \`${P}products_stock_documents_items\` (id_document, id_product, id_variant, id_location, qty) VALUES (?, ?, ?, ?, ?)`, [
				id,
				p.id_product,
				p.id_variant,
				idLoc,
				next,
			]);
			lineId = r.insertId;
		}
		await conn.query(`UPDATE \`${P}products_stock_documents\` SET version = version + 1 WHERE id = ?`, [id]);
		const [[{ version }]] = await conn.query(`SELECT version FROM \`${P}products_stock_documents\` WHERE id = ?`, [id]);
		await conn.commit();
		const row = lineId ? (await lines(id, idLang)).find((x) => x.id === lineId) : null;
		return { line: row || { id_product: p.id_product, id_variant: p.id_variant, name: p.name, sku: p.sku, qty: 0 }, version };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

module.exports = { header, lines, add };
