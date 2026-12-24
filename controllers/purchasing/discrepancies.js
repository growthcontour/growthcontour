"use strict";

/**
 * Розбіжності приймання за замовленнями постачальникам.
 *   short — нестача: за накладною більше, ніж прийшло, або замовлення завершено не повністю;
 *   over — надлишок: прийшло більше, ніж у накладній (якщо її кількість вказано) або замовлено;
 *   quality — брак: на склад не прийнято; price — ціна відрізняється від замовленої більше за допуск.
 * Записуються під час приймання (controllers/catalog/products/purchase-orders.js); рішення: заміна, повернення коштів,
 * прийнято як є, претензія. Акт розбіжностей друкується за замовленням або окремим надходженням.
 */
const C = require("./common");
const { pool, T, D, httpErr, str } = C;
const REASONS = ["damaged", "wrong", "expired", "defect", "other"];
const RESOLUTIONS = ["replace", "credit", "accept", "claim"];

/** Чистий розрахунок розбіжностей рядка. x: { qty, rejected, doc, price, order, received, price_order }, tolerance — % → [{ kind, qty, … }] */
function diffLine(x, tolerance = 0) {
	const out = [];
	const came = D(x.qty).plus(x.rejected || 0);
	if (x.doc !== null && x.doc !== undefined) {
		const d = came.minus(x.doc);
		if (d.sign() < 0) out.push({ kind: "short", qty: d.neg() });
		else if (d.sign() > 0) out.push({ kind: "over", qty: d });
	} else {
		const left = D(x.order).minus(x.received || 0);
		const d = D(x.qty).minus(left.sign() > 0 ? left : 0);
		if (d.sign() > 0) out.push({ kind: "over", qty: d });
	}
	if (D(x.rejected || 0).sign() > 0) out.push({ kind: "quality", qty: D(x.rejected) });
	if (D(x.qty).sign() > 0 && x.price !== null && x.price !== undefined && x.price_order !== null && x.price_order !== undefined) {
		const d = D(x.price).minus(x.price_order).abs();
		if (!d.isZero() && d.times(100).gt(D(x.price_order).times(tolerance))) out.push({ kind: "price", qty: D(x.qty), price_order: D(x.price_order), price_fact: D(x.price) });
	}
	return out;
}
const COLS = "(id_po, id_po_item, id_document, kind, qty, price_order, price_fact, reason, note, id_user, date_add)";
async function insert(q, rows) {
	if (rows.length) await q.query(`INSERT INTO ${T.d} ${COLS} VALUES ?`, [rows]);
}
/** checked — рядки приймання з purchase-orders.receive */
async function record(conn, { po, checked, id_document, idUser }) {
	await C.ready();
	const { tolerance } = await C.getSettings();
	const now = new Date();
	const rows = [];
	for (const x of checked)
		for (const d of diffLine({ qty: x.qty, rejected: x.rejected, doc: x.doc, price: x.price, order: x.it.qty, received: x.it.qty_received, price_order: x.it.price }, tolerance))
			rows.push([po.id, x.it.id, id_document || null, d.kind, d.qty.toFixed(3), d.price_order ? d.price_order.toFixed(4) : str(x.it.price), d.price_fact ? d.price_fact.toFixed(4) : null, d.kind === "quality" ? (REASONS.includes(x.reason) ? x.reason : "other") : null, C.text(x.note, 500), idUser || null, now]);
	await insert(conn || pool, rows);
}
async function recordShort(conn, { po, items, note, idUser }) {
	const now = new Date();
	await insert(conn, items.map((it) => ({ it, left: D(it.qty).minus(it.qty_received) })).filter((x) => x.left.sign() > 0).map(({ it, left }) => [po.id, it.id, null, "short", left.toFixed(3), str(it.price), null, null, C.text(note, 500), idUser || null, now]));
}

async function list(idPo, idLang = 1, idDocument = null) {
	await C.ready();
	const [rows] = await pool.query(
		`SELECT d.*, sd.number AS document, sd.date_document, COALESCE(v.sku, p.sku) AS sku, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name, i.id_product, i.id_variant,
		        COALESCE((SELECT NULLIF(n.name, '') FROM ${T.pd} n WHERE n.id_product = i.id_product AND n.id_lang = ?), (SELECT n2.name FROM ${T.pd} n2 WHERE n2.id_product = i.id_product ORDER BY n2.id_lang LIMIT 1), p.sku) AS name
		   FROM ${T.d} d JOIN ${T.poi} i ON i.id = d.id_po_item JOIN ${T.p} p ON p.id = i.id_product LEFT JOIN ${T.v} v ON v.id = i.id_variant AND i.id_variant > 0
		   LEFT JOIN ${T.sd} sd ON sd.id = d.id_document LEFT JOIN ${T.u} u ON u.id = d.id_user
		  WHERE d.id_po = ?${idDocument ? " AND d.id_document = ?" : ""} ORDER BY d.id`,
		[idLang, Number(idPo), ...(idDocument ? [Number(idDocument)] : [])]
	);
	const units = await require("../catalog/products/units").forProducts([...new Set(rows.map((r) => Number(r.id_product)))], idLang);
	return rows.map((r) => {
		const u = units.get(Number(r.id_product));
		return { id: Number(r.id), kind: r.kind, name: r.name, sku: r.sku || "", unit: u && u.base ? u.base.symbol : "", qty: str(r.qty), price_order: str(r.price_order), price_fact: str(r.price_fact), reason: r.reason, note: r.note || "", resolution: r.resolution, resolution_note: r.resolution_note || "", id_document: r.id_document ? Number(r.id_document) : null, document: r.document || "", date: C.ymd(r.date_document || r.date_add), user: r.user_name || "" };
	});
}
/** Рішення щодо розбіжності; порожнє — повернути в невирішені */
async function resolve(b) {
	await C.ready();
	const v = b.resolution || null;
	if (v && !RESOLUTIONS.includes(v)) throw httpErr(400, "purchasing.e.state");
	const [r] = await pool.query(`UPDATE ${T.d} SET resolution = ?, resolution_note = ?, date_resolved = ${v ? "NOW()" : "NULL"} WHERE id = ?`, [v, C.text(b.note, 500), Number(b.id)]);
	if (!r.affectedRows) throw httpErr(404, "purchasing.e.not_found");
	return { id: Number(b.id) };
}
/** Дані акта розбіжностей */
async function act(idPo, idDocument, idLang) {
	const rows = await list(idPo, idLang, idDocument);
	const [[po]] = await pool.query(`SELECT po.number, po.date_add, po.currency, s.name AS supplier, s.tax_number, w.name AS warehouse, w.id_organization FROM ${T.po} po LEFT JOIN ${T.s} s ON s.id = po.id_supplier LEFT JOIN ${T.w} w ON w.id = po.id_warehouse WHERE po.id = ?`, [Number(idPo)]);
	if (!po || !rows.length) throw httpErr(404, "purchasing.e.not_found");
	const seller = await require("../organizations/organizations").seller(po.id_organization || null, { currency: po.currency });
	return { po: { ...po, date: C.ymd(po.date_add) }, rows, buyer: seller, document: idDocument ? rows[0].document : "", date: idDocument ? rows[0].date : C.today() };
}

module.exports = { REASONS, RESOLUTIONS, record, recordShort, list, resolve, act, _test: { diffLine } };
