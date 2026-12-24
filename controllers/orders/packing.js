"use strict";

/**
 * Збирання й пакування замовлень:
 *   find(q)      — замовлення за номером, зовнішнім номером, ID або ТТН (сканер) з позиціями й кодами товарів;
 *   done(id, …)  — "Зібрано": подія в історії замовлення, за бажанням — новий статус;
 *   pickList(ids) — лист збирання: товари вибраних замовлень, згруповані (артикул, назва, к-сть, у скількох замовленнях).
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const barcode = require("../catalog/products/barcode");

const NON_PRODUCT = ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"];
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

async function find(qRaw, scope, idLang = 1) {
	const q = String(qRaw || "").trim().slice(0, 64);
	if (!q) throw httpErr(400, "orders.packing.e.empty");
	const w = ["o.deleted_at IS NULL", "(o.reference = ? OR o.external_number = ? OR o.id = ? OR o.id IN (SELECT s.id_order FROM " + P + "orders_shipments s WHERE s.tracking_number = ?))"];
	const params = [q, q, /^\d+$/.test(q) ? Number(q) : 0, q];
	if (scope) {
		w.push(scope.sql);
		params.push(...scope.params);
	}
	const [[o]] = await pool.query(
		`SELECT o.id, o.reference, o.client, o.status, o.is_canceled, sl.text AS status_name
		   FROM ${P}orders o LEFT JOIN ${P}orders_status_lang sl ON sl.id_status = o.status AND sl.id_lang = ?
		  WHERE ${w.join(" AND ")} ORDER BY o.id DESC LIMIT 1`,
		[idLang, ...params]
	);
	if (!o) throw httpErr(404, "orders.packing.e.not_found");
	const [items] = await pool.query(
		`SELECT id, id_product, id_variant, sku, name, quantity, attributes FROM ${P}orders_items WHERE id_order = ? AND (type IS NULL OR type NOT IN (?)) ORDER BY id`,
		[o.id, NON_PRODUCT]
	);
	const codes = await barcode.codesFor(items.map((i) => ({ id_product: i.id_product, id_variant: i.id_variant || 0 })));
	const [[packed]] = await pool.query(`SELECT date_add FROM ${P}orders_events WHERE id_order = ? AND type = 'packed' ORDER BY id DESC LIMIT 1`, [o.id]);
	const c = json(o.client, {});
	return {
		order: { id: Number(o.id), reference: o.reference, client: [c.firstname, c.lastname].filter(Boolean).join(" "), status: o.status_name || "", canceled: !!Number(o.is_canceled), packed_at: packed ? packed.date_add : null },
		items: items.map((i) => ({
			id: Number(i.id),
			name: i.name,
			sku: i.sku || "",
			qty: Number(i.quantity),
			codes: [...new Set([...(i.sku ? [String(i.sku).trim()] : []), ...(codes.get(`${i.id_product}:${i.id_variant || 0}`) || [])])],
		})),
	};
}

/** "Зібрано": подія + (необов'язково) статус. scanned: [{ id, qty }] — що відскановано (для історії) */
async function done(idOrder, b, idUser) {
	const [[o]] = await pool.query(`SELECT id, status FROM ${P}orders WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
	if (!o) throw httpErr(404, "orders.packing.e.not_found");
	const idStatus = parseInt(b.id_status, 10) || 0;
	const conn = await pool.getConnection();
	let res = null;
	try {
		await conn.beginTransaction();
		await conn.query(`INSERT INTO ${P}orders_events (id_order, id_user, type, payload, source, date_add) VALUES (?, ?, 'packed', ?, 'manual', NOW())`, [
			idOrder,
			idUser || null,
			JSON.stringify({ scanned: Array.isArray(b.scanned) ? b.scanned.slice(0, 500) : [], forced: !!b.forced }),
		]);
		if (idStatus && idStatus !== Number(o.status)) {
			const { applyStatus } = require("./statusFlags");
			res = await applyStatus(conn, idOrder, idStatus, { idUser, source: "manual", comment: "packing" });
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	if (res) {
		require("./outboxProcessor").kickOutbox();
		require("./notify").fire(idOrder, "status", { to: idStatus });
	}
	return { ok: true };
}

/** Лист збирання: товари вибраних замовлень разом */
async function pickList(ids, idLang) {
	const list = [...new Set(ids.map(Number).filter((x) => x > 0))].slice(0, 300);
	if (!list.length) return { orders: [], rows: [] };
	const [orders] = await pool.query(`SELECT id, reference FROM ${P}orders WHERE id IN (?) AND deleted_at IS NULL ORDER BY id`, [list]);
	const [rows] = await pool.query(
		`SELECT i.id_product, COALESCE(i.id_variant, 0) AS id_variant, MAX(i.sku) AS sku, MAX(i.name) AS name,
		        SUM(i.quantity) AS qty, COUNT(DISTINCT i.id_order) AS orders,
		        GROUP_CONCAT(DISTINCT o.reference ORDER BY o.id SEPARATOR ', ') AS refs,
		        (SELECT GROUP_CONCAT(DISTINCT l.code SEPARATOR ', ') FROM ${P}products_stock s JOIN ${P}products_warehouse_locations l ON l.id = s.id_location
		          WHERE s.id_product = i.id_product AND s.on_hand > 0) AS locations
		   FROM ${P}orders_items i JOIN ${P}orders o ON o.id = i.id_order
		  WHERE i.id_order IN (?) AND (i.type IS NULL OR i.type NOT IN (?))
		  GROUP BY i.id_product, COALESCE(i.id_variant, 0), IF(i.id_product IS NULL, i.name, '')
		  ORDER BY locations IS NULL, locations, sku, name`,
		[list, NON_PRODUCT]
	).catch(async (e) => {
		// Немає комірок складу — без колонки "комірка"
		if (e.code !== "ER_NO_SUCH_TABLE" && e.code !== "ER_BAD_FIELD_ERROR") throw e;
		return pool.query(
			`SELECT MAX(i.sku) AS sku, MAX(i.name) AS name, SUM(i.quantity) AS qty, COUNT(DISTINCT i.id_order) AS orders,
			        GROUP_CONCAT(DISTINCT o.reference ORDER BY o.id SEPARATOR ', ') AS refs, NULL AS locations
			   FROM ${P}orders_items i JOIN ${P}orders o ON o.id = i.id_order
			  WHERE i.id_order IN (?) AND (i.type IS NULL OR i.type NOT IN (?))
			  GROUP BY i.id_product, COALESCE(i.id_variant, 0), IF(i.id_product IS NULL, i.name, '') ORDER BY sku, name`,
			[list, NON_PRODUCT]
		);
	});
	return { orders, rows: rows.map((r) => ({ sku: r.sku || "", name: r.name, qty: Number(r.qty), orders: Number(r.orders), refs: r.refs || "", locations: r.locations || "" })) };
}

module.exports = { find, done, pickList };
