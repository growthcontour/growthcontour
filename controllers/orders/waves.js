"use strict";

/**
 * Хвилі збору (комплектація кількох замовлень за один обхід складу).
 *   create(ids)   — хвиля з вибраних замовлень: товари разом (артикул × варіант), комірка — зі складу замовлення
 *                   (або будь-якого складу з залишком), порядок обходу — за кодом комірки "як людина читає"
 *                   (A-2 раніше за A-10); товари без комірки — у кінці.
 *   pick(id, b)   — зібрано: +qty до рядка (кнопка) або сканом коду товару; точна кількість — set.
 *   setStatus     — new → picking (почав збирач) → done; або canceled. Замовлення в хвилі не змінюються:
 *                   далі — звичайне пакування (звірка сканером і "Зібрано" на /orders/packing/).
 * Таблиці: <prefix>orders_pick_waves, <prefix>orders_pick_waves_orders, <prefix>orders_pick_waves_items.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const barcode = require("../catalog/products/barcode");

const NON_PRODUCT = ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"];
const STATUSES = ["new", "picking", "done", "canceled"];
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

async function list(q = {}) {
	const st = STATUSES.includes(q.status) ? q.status : null;
	const [rows] = await pool.query(
		`SELECT w.id, w.number, w.status, w.date_add, w.date_done, w.id_user,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS picker,
		        (SELECT COUNT(*) FROM \`${P}orders_pick_waves_orders\` o WHERE o.id_wave = w.id) AS orders,
		        (SELECT COALESCE(SUM(i.qty), 0) FROM \`${P}orders_pick_waves_items\` i WHERE i.id_wave = w.id) AS qty,
		        (SELECT COALESCE(SUM(LEAST(i.qty_picked, i.qty)), 0) FROM \`${P}orders_pick_waves_items\` i WHERE i.id_wave = w.id) AS picked
		   FROM \`${P}orders_pick_waves\` w LEFT JOIN \`${P}users\` u ON u.id = w.id_user
		  WHERE ${st ? "w.status = ?" : "(w.status IN ('new', 'picking') OR w.date_add >= NOW() - INTERVAL 14 DAY)"}
		  ORDER BY w.id DESC LIMIT 300`,
		st ? [st] : []
	);
	return rows.map((r) => ({ ...r, qty: Number(r.qty), picked: Number(r.picked) }));
}

async function get(id) {
	const [[w]] = await pool.query(
		`SELECT w.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS picker FROM \`${P}orders_pick_waves\` w LEFT JOIN \`${P}users\` u ON u.id = w.id_user WHERE w.id = ?`,
		[id]
	);
	if (!w) throw httpErr(404, "orders.waves.e.not_found");
	const [orders] = await pool.query(
		`SELECT wo.id_order AS id, o.reference, o.status FROM \`${P}orders_pick_waves_orders\` wo JOIN \`${P}orders\` o ON o.id = wo.id_order WHERE wo.id_wave = ? ORDER BY wo.sort, wo.id_order`,
		[id]
	);
	const [items] = await pool.query(`SELECT * FROM \`${P}orders_pick_waves_items\` WHERE id_wave = ? ORDER BY route, id`, [id]);
	return { ...w, orders, items: items.map((i) => ({ ...i, qty: Number(i.qty), qty_picked: Number(i.qty_picked), refs: i.refs || "" })) };
}

/** Номер хвилі: W-<рік>-000001 */
async function nextNumber(conn) {
	const y = new Date().getFullYear();
	const [[last]] = await conn.query(`SELECT number FROM \`${P}orders_pick_waves\` WHERE number LIKE ? ORDER BY id DESC LIMIT 1`, [`W-${y}-%`]);
	const n = last ? (parseInt(String(last.number).split("-")[2], 10) || 0) + 1 : 1;
	return `W-${y}-${String(n).padStart(6, "0")}`;
}

async function create(ids, idUser, note) {
	const list = [...new Set((ids || []).map(Number).filter((x) => x > 0))].slice(0, 300);
	if (!list.length) throw httpErr(400, "orders.waves.e.empty");
	const [orders] = await pool.query(`SELECT id, reference, id_warehouse FROM \`${P}orders\` WHERE id IN (?) AND deleted_at IS NULL AND is_canceled = 0 ORDER BY id`, [list]);
	if (!orders.length) throw httpErr(400, "orders.waves.e.empty");
	// Замовлення вже в незавершеній хвилі — не дублюємо
	const [busy] = await pool.query(
		`SELECT wo.id_order FROM \`${P}orders_pick_waves_orders\` wo JOIN \`${P}orders_pick_waves\` w ON w.id = wo.id_wave AND w.status IN ('new', 'picking') WHERE wo.id_order IN (?)`,
		[orders.map((o) => o.id)]
	);
	const skip = new Set(busy.map((b) => Number(b.id_order)));
	const use = orders.filter((o) => !skip.has(Number(o.id)));
	if (!use.length) throw httpErr(409, "orders.waves.e.busy");
	const [lines] = await pool.query(
		`SELECT i.id_order, i.id_product, COALESCE(i.id_variant, 0) AS id_variant, i.sku, i.name, i.quantity
		   FROM \`${P}orders_items\` i WHERE i.id_order IN (?) AND (i.type IS NULL OR i.type NOT IN (?))`,
		[use.map((o) => o.id), NON_PRODUCT]
	);
	const whOf = new Map(use.map((o) => [Number(o.id), o.id_warehouse ? Number(o.id_warehouse) : null]));
	const refOf = new Map(use.map((o) => [Number(o.id), o.reference || "#" + o.id]));
	const groups = new Map();
	for (const l of lines) {
		const k = l.id_product ? `${l.id_product}:${l.id_variant}` : "n:" + l.name;
		const g = groups.get(k) || { id_product: l.id_product || null, id_variant: Number(l.id_variant) || 0, sku: l.sku || "", name: l.name || "", qty: 0, refs: new Set(), wh: new Set() };
		g.qty += Number(l.quantity) || 0;
		g.refs.add(refOf.get(Number(l.id_order)));
		if (whOf.get(Number(l.id_order))) g.wh.add(whOf.get(Number(l.id_order)));
		groups.set(k, g);
	}
	// Комірка: на складі замовлення, інакше — будь-де з залишком
	const pids = [...groups.values()].filter((g) => g.id_product).map((g) => g.id_product);
	const [locs] = pids.length
		? await pool.query(
				`SELECT s.id_product, s.id_variant, s.id_warehouse, l.code, s.on_hand FROM \`${P}products_stock\` s
				   JOIN \`${P}products_warehouse_locations\` l ON l.id = s.id_location WHERE s.id_product IN (?) ORDER BY s.on_hand DESC`,
				[pids]
			)
		: [[]];
	const items = [...groups.values()].map((g) => {
		const cand = locs.filter((x) => Number(x.id_product) === Number(g.id_product) && Number(x.id_variant) === g.id_variant);
		const loc = cand.find((x) => g.wh.has(Number(x.id_warehouse)) && Number(x.on_hand) > 0) || cand.find((x) => Number(x.on_hand) > 0) || cand[0] || null;
		return { ...g, location: loc ? loc.code : null, refs: [...g.refs].join(", ") };
	});
	items.sort((a, b) => (a.location === null) - (b.location === null) || collator.compare(a.location || "", b.location || "") || collator.compare(a.sku, b.sku));
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const number = await nextNumber(conn);
		const [r] = await conn.query(`INSERT INTO \`${P}orders_pick_waves\` (number, status, note, id_user_add, date_add) VALUES (?, 'new', ?, ?, NOW())`, [
			number,
			String(note || "").slice(0, 500) || null,
			idUser || null,
		]);
		const id = r.insertId;
		await conn.query(`INSERT INTO \`${P}orders_pick_waves_orders\` (id_wave, id_order, sort) VALUES ?`, [use.map((o, i) => [id, o.id, i + 1])]);
		if (items.length)
			await conn.query(`INSERT INTO \`${P}orders_pick_waves_items\` (id_wave, id_product, id_variant, sku, name, location, route, qty, qty_picked, refs) VALUES ?`, [
				items.map((it, i) => [id, it.id_product, it.id_variant, it.sku.slice(0, 128), it.name.slice(0, 500), it.location, i + 1, r3(it.qty), 0, it.refs.slice(0, 2000)]),
			]);
		await conn.commit();
		return { ok: true, id, number, skipped: orders.length - use.length };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Зібрано: b { id_item | code, qty (+1 за замовчуванням), set }. Початок збору — статус picking і збирач */
async function pick(id, b, idUser, idLang) {
	const [[w]] = await pool.query(`SELECT id, status, id_user FROM \`${P}orders_pick_waves\` WHERE id = ?`, [id]);
	if (!w) throw httpErr(404, "orders.waves.e.not_found");
	if (!["new", "picking"].includes(w.status)) throw httpErr(409, "orders.waves.e.closed");
	let item = null;
	let factor = 1;
	if (b.id_item) [[item]] = await pool.query(`SELECT * FROM \`${P}orders_pick_waves_items\` WHERE id = ? AND id_wave = ?`, [Number(b.id_item), id]);
	else if (b.code) {
		const p = await barcode.lookup(b.code, idLang);
		if (p && p.factor) factor = Number(p.factor);
		if (p)
			[[item]] = await pool.query(
				`SELECT * FROM \`${P}orders_pick_waves_items\` WHERE id_wave = ? AND id_product = ? AND (id_variant = ? OR ? = 0) ORDER BY qty_picked >= qty, route LIMIT 1`,
				[id, p.id_product, p.id_variant, p.id_variant]
			);
	}
	if (!item) throw httpErr(404, "orders.waves.e.no_item");
	const set = b.set !== undefined && b.set !== null && b.set !== "";
	const next = Math.max(0, r3(set ? b.set : Number(item.qty_picked) + (b.qty === undefined || b.qty === null || b.qty === "" ? 1 : Number(b.qty)) * factor));
	await pool.query(`UPDATE \`${P}orders_pick_waves_items\` SET qty_picked = ? WHERE id = ?`, [next, item.id]);
	if (w.status === "new") await pool.query(`UPDATE \`${P}orders_pick_waves\` SET status = 'picking', id_user = COALESCE(id_user, ?), date_start = NOW() WHERE id = ? AND status = 'new'`, [idUser || null, id]);
	return { ok: true, item: { ...item, qty: Number(item.qty), qty_picked: next }, over: next > Number(item.qty) };
}

async function setStatus(id, status, idUser) {
	if (!["picking", "done", "canceled"].includes(status)) throw httpErr(400, "Validation failed");
	const [[w]] = await pool.query(`SELECT id, status FROM \`${P}orders_pick_waves\` WHERE id = ?`, [id]);
	if (!w) throw httpErr(404, "orders.waves.e.not_found");
	if (["done", "canceled"].includes(w.status)) throw httpErr(409, "orders.waves.e.closed");
	await pool.query(
		`UPDATE \`${P}orders_pick_waves\` SET status = ?, id_user = COALESCE(id_user, ?), date_start = COALESCE(date_start, IF(? = 'picking', NOW(), NULL)),
		        date_done = IF(? IN ('done', 'canceled'), NOW(), NULL) WHERE id = ?`,
		[status, idUser || null, status, status, id]
	);
	return { ok: true };
}

module.exports = { STATUSES, list, get, create, pick, setStatus };
