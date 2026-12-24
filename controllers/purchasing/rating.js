"use strict";

/**
 * Рейтинг постачальників: /catalog/stock/supplier-rating/. За замовленнями, надісланими в періоді (крім чернеток і скасованих):
 *   time     — вчасно отримана частка замовленого (очікувана дата настала або замовлення закрито; без дати не враховується);
 *   quality  — частка без браку серед того, що привезли;
 *   price    — 100 % мінус переплата понад ціну замовлення, у відсотках вартості отриманого;
 *   complete — отримана частка закритих замовлень (недопоставка).
 * Загальна оцінка — середнє за вагами з налаштувань; показники без даних не беруть участі.
 */
const C = require("./common");
const { pool, T, D } = C;

/** Чистий розрахунок оцінки: показники 0..100 або null */
function score(m, weights) {
	let sum = 0;
	let w = 0;
	for (const k of ["time", "quality", "price", "complete"]) {
		if (m[k] === null || m[k] === undefined || !(weights[k] > 0)) continue;
		sum += m[k] * weights[k];
		w += weights[k];
	}
	return w ? Math.round((sum / w) * 10) / 10 : null;
}
const pct = (a, b) => (b.sign() > 0 ? Math.max(0, Math.min(100, Number(a.times(100).div(b, 2).toString()))) : null);

/** Показники за рядками. orders: [{ id, expected, status, items: [{ id, qty, received }] }], moves: [{ id_po, item, date, qty }], diffs: [{ id_po, kind, qty, price_order, price_fact }] */
function metrics({ orders, moves, diffs, today }) {
	let due = D(0);
	let onTime = D(0);
	let ordered = D(0);
	let got = D(0);
	let came = D(0);
	let value = D(0);
	let lateDays = 0;
	let lateN = 0;
	for (const o of orders) {
		const closed = o.status === "received";
		const mv = moves.filter((m) => m.id_po === o.id);
		for (const it of o.items) {
			const own = mv.filter((m) => m.item === it.id);
			came = came.plus(it.received);
			value = value.plus(D(it.received).times(it.price || 0));
			if (closed) {
				ordered = ordered.plus(it.qty);
				got = got.plus(C.money.min(it.received, it.qty));
			}
			if (o.expected && (closed || o.expected < today)) {
				due = due.plus(it.qty);
				const ok = own.filter((m) => m.date <= o.expected).reduce((s, m) => s.plus(m.qty), D(0));
				onTime = onTime.plus(C.money.min(ok, it.qty));
			}
		}
		if (o.expected) {
			const last = mv.map((m) => m.date).sort().pop();
			const end = closed ? last : o.expected < today ? today : null;
			if (end && end > o.expected) ((lateDays += Math.round((Date.parse(end) - Date.parse(o.expected)) / 86400000)), lateN++);
		}
	}
	const bad = diffs.filter((d) => d.kind === "quality").reduce((s, d) => s.plus(d.qty), D(0));
	const over = diffs.filter((d) => d.kind === "price" && D(d.price_fact).gt(d.price_order)).reduce((s, d) => s.plus(D(d.price_fact).minus(d.price_order).times(d.qty)), D(0));
	return { time: pct(onTime, due), quality: pct(came, came.plus(bad)), price: value.sign() > 0 ? pct(value.minus(C.money.min(over, value)), value) : null, complete: pct(got, ordered), late_avg: lateN ? Math.round((lateDays / lateN) * 10) / 10 : 0, late_orders: lateN };
}

/** f: { from, to, ids (постачальники), organizations } → [{ id_supplier, supplier, orders, …показники, score }] */
async function compute({ from, to, ids = null, orgs = null }) {
	await C.ready();
	const where = ["po.status IN ('sent', 'confirmed', 'partial', 'received')", "po.id_supplier IS NOT NULL", "po.date_add >= ?", "po.date_add < DATE_ADD(?, INTERVAL 1 DAY)"];
	const params = [from, to];
	if (ids) (where.push("po.id_supplier IN (?)"), params.push(ids.length ? ids : [0]));
	if (orgs) (where.push("(w.id_organization IS NULL OR w.id_organization IN (?))"), params.push(orgs.length ? orgs : [0]));
	const [pos] = await pool.query(`SELECT po.id, po.id_supplier, po.status, po.expected_date, po.receipts, s.name AS supplier FROM ${T.po} po JOIN ${T.s} s ON s.id = po.id_supplier LEFT JOIN ${T.w} w ON w.id = po.id_warehouse WHERE ${where.join(" AND ")} ORDER BY po.id LIMIT 20000`, params);
	if (!pos.length) return [];
	const poIds = pos.map((p) => Number(p.id));
	const [items] = await pool.query(`SELECT id, id_po, id_product, id_variant, qty, qty_received, price FROM ${T.poi} WHERE id_po IN (?)`, [poIds]);
	const [diffs] = await pool.query(`SELECT id_po, kind, qty, price_order, price_fact FROM ${T.d} WHERE id_po IN (?)`, [poIds]);
	const docPo = new Map();
	for (const p of pos) for (const d of (typeof p.receipts === "string" ? JSON.parse(p.receipts) : p.receipts) || []) docPo.set(Number(d), Number(p.id));
	const [docs] = docPo.size ? await pool.query(`SELECT d.id, d.date_document, i.id_product, i.id_variant, SUM(i.qty) AS qty FROM ${T.sd} d JOIN ${T.si} i ON i.id_document = d.id WHERE d.id IN (?) AND d.status <> 'cancelled' GROUP BY d.id, d.date_document, i.id_product, i.id_variant`, [[...docPo.keys()]]) : [[]];
	const itemOf = new Map(items.map((i) => [`${i.id_po}:${i.id_product}:${i.id_variant}`, Number(i.id)]));
	const byPo = (list, key) => {
		const m = new Map();
		for (const x of list) (m.get(Number(x[key])) || m.set(Number(x[key]), []).get(Number(x[key]))).push(x);
		return m;
	};
	const [im, dm] = [byPo(items, "id_po"), byPo(diffs, "id_po")];
	const mm = byPo(docs.map((d) => ({ id_po: docPo.get(Number(d.id)), item: itemOf.get(`${docPo.get(Number(d.id))}:${d.id_product}:${d.id_variant}`), date: C.ymd(d.date_document), qty: d.qty })), "id_po");
	const { weights } = await C.getSettings();
	const today = C.today();
	const groups = byPo(pos, "id_supplier");
	return [...groups.entries()]
		.map(([id, list]) => {
			const m = metrics({ orders: list.map((p) => ({ id: Number(p.id), expected: C.ymd(p.expected_date), status: p.status, items: (im.get(Number(p.id)) || []).map((i) => ({ id: Number(i.id), qty: i.qty, received: i.qty_received, price: i.price })) })), moves: list.flatMap((p) => mm.get(Number(p.id)) || []), diffs: list.flatMap((p) => dm.get(Number(p.id)) || []), today });
			return { id_supplier: id, supplier: list[0].supplier, orders: list.length, ...m, score: score(m, weights) };
		})
		.sort((a, b) => (b.score === null ? -1 : b.score) - (a.score === null ? -1 : a.score) || a.supplier.localeCompare(b.supplier));
}
async function list(req, f = {}) {
	const to = C.isDate(f.to) ? f.to : C.today();
	const from = C.isDate(f.from) && f.from <= to ? f.from : C.addDays(to, -364);
	const orgs = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	return { from, to, rows: await compute({ from, to, orgs }), weights: (await C.getSettings()).weights };
}
/** Оцінки постачальників за останній рік: Map(id → { score, orders }) — для порівняння пропозицій */
async function scores(ids) {
	if (!ids.length) return new Map();
	const to = C.today();
	return new Map((await compute({ from: C.addDays(to, -364), to, ids })).map((r) => [r.id_supplier, { score: r.score, orders: r.orders }]));
}

module.exports = { list, scores, _test: { score, metrics } };
