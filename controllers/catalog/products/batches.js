"use strict";

/**
 * Партії при продажу (етап D7): яку партію списати, коли замовлення відвантажено, і куди повернути товар.
 * Налаштування "Склад": write_off_strategy — fefo (спочатку з найближчим терміном придатності, без терміну — в кінці),
 * fifo / priority (спочатку старіші партії); sell_expired — чи можна продавати прострочені партії.
 * Нестача в партіях не блокує відвантаження: решта списується без партії (як і раніше без обліку партій).
 */
const config = require("../../../config/config");

const P = config.get("configDatabase").prefix;
const milli = (n) => Math.round(Number(n) * 1000);

/** Списати qty з партій складу; повертає [{ id_batch, qty }] і залишок без партії (у тій самій транзакції, з блокуванням) */
async function allocate(conn, { idProduct, idVariant, idWarehouse, qty, strategy = "fefo", sellExpired = false, today = null }) {
	const order = strategy === "fefo" ? "expiry_date IS NULL, expiry_date, id" : "id";
	const [rows] = await conn.query(
		`SELECT id, qty, DATE_FORMAT(expiry_date, '%Y-%m-%d') AS expiry FROM ${P}products_stock_batches
		  WHERE id_product = ? AND id_variant = ? AND id_warehouse = ? AND qty > 0 ORDER BY ${order} FOR UPDATE`,
		[idProduct, idVariant || 0, idWarehouse]
	);
	const day = today || new Date().toISOString().slice(0, 10);
	let left = milli(qty);
	const parts = [];
	for (const b of rows) {
		if (left <= 0) break;
		if (!sellExpired && b.expiry && b.expiry < day) continue;
		const take = Math.min(left, milli(b.qty));
		if (take <= 0) continue;
		await conn.query(`UPDATE ${P}products_stock_batches SET qty = qty - ? WHERE id = ?`, [take / 1000, b.id]);
		parts.push({ id_batch: Number(b.id), qty: take / 1000 });
		left -= take;
	}
	return { parts, rest: left / 1000 };
}

/** Повернення за замовленням: у ті партії, з яких його продали (останні першими); решта — без партії */
async function restore(conn, { idProduct, idVariant, idWarehouse, qty, refType, refId }) {
	const [rows] = await conn.query(
		`SELECT id_batch, -SUM(qty) AS out_qty FROM ${P}products_stock_movements
		  WHERE ref_type = ? AND ref_id = ? AND id_product = ? AND id_variant = ? AND id_warehouse = ? AND field = 'on_hand' AND type IN ('sale', 'return') AND id_batch IS NOT NULL
		  GROUP BY id_batch HAVING out_qty > 0 ORDER BY id_batch DESC`,
		[refType, refId, idProduct, idVariant || 0, idWarehouse]
	);
	let left = milli(qty);
	const parts = [];
	for (const r of rows) {
		if (left <= 0) break;
		const back = Math.min(left, milli(r.out_qty));
		await conn.query(`UPDATE ${P}products_stock_batches SET qty = qty + ? WHERE id = ?`, [back / 1000, r.id_batch]);
		parts.push({ id_batch: Number(r.id_batch), qty: back / 1000 });
		left -= back;
	}
	return { parts, rest: left / 1000 };
}

module.exports = { allocate, restore };
