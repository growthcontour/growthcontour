"use strict";

/**
 * Прибуток по замовленню (у базовій валюті системи):
 *   виручка   = сума замовлення − повернено
 *   собівартість = Σ собівартість позицій × к-сть (orders_items.cost_price; якщо порожня — поточна собівартість товару, позначка "оцінка")
 *   доставка  = Σ вартість відправлень (orders_shipments.cost — модулі перевізників)
 *   комісія оплати = комісії еквайрингу модулів (Monobank, LiqPay), якщо модулі встановлені
 *   прибуток  = виручка − собівартість − доставка − комісія оплати
 * Скасовані замовлення — без виручки (прибуток 0 або мінус витрати, якщо відправлення вже було).
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const NON_PRODUCT = ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"];

// Таблиці модулів оплати можуть бути відсутні — перевіряємо раз на 10 хв
let feeSql = null;
let feeAt = 0;
async function feeSources() {
	if (feeSql && Date.now() - feeAt < 600000) return feeSql;
	const [rows] = await pool.query(`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)`, [`${P}modules_monobank_invoices`, `${P}modules_liqpay_payments`]);
	const has = new Set(rows.map((r) => r.t));
	const parts = [];
	if (has.has(`${P}modules_monobank_invoices`)) parts.push(`SELECT id_order, fee FROM ${P}modules_monobank_invoices WHERE status = 'success' AND fee IS NOT NULL`);
	if (has.has(`${P}modules_liqpay_payments`)) parts.push(`SELECT id_order, fee FROM ${P}modules_liqpay_payments WHERE status = 'success' AND fee IS NOT NULL`);
	feeSql = parts.length ? `(SELECT id_order, SUM(fee) / 100 AS fee FROM (${parts.join(" UNION ALL ")}) f GROUP BY id_order)` : null;
	feeAt = Date.now();
	return feeSql;
}

/** SELECT-частина розрахунку для замовлень o (з'єднання та колонки) */
async function parts() {
	const fee = await feeSources();
	return {
		joins: `
		LEFT JOIN (SELECT i.id_order,
		                  SUM(i.quantity * COALESCE(NULLIF(i.cost_price, 0), pr.cost_price, 0)) AS cogs,
		                  SUM(IF(COALESCE(NULLIF(i.cost_price, 0), pr.cost_price, 0) = 0, 1, 0)) AS no_cost,
		                  SUM(IF(NULLIF(i.cost_price, 0) IS NULL AND pr.cost_price > 0, 1, 0)) AS estimated
		             FROM ${P}orders_items i LEFT JOIN ${P}products pr ON pr.id = i.id_product
		            WHERE i.type IS NULL OR i.type NOT IN ('${NON_PRODUCT.join("','")}')
		            GROUP BY i.id_order) it ON it.id_order = o.id
		LEFT JOIN (SELECT id_order, SUM(cost) AS cost FROM ${P}orders_shipments GROUP BY id_order) sh ON sh.id_order = o.id
		${fee ? `LEFT JOIN ${fee} pf ON pf.id_order = o.id` : ""}`,
		cols: `
		IF(o.is_canceled = 1, 0, o.total_base - o.total_refunded_base) AS revenue,
		IF(o.is_canceled = 1, 0, COALESCE(it.cogs, 0)) AS cogs,
		COALESCE(sh.cost, 0) AS delivery,
		${fee ? "COALESCE(pf.fee, 0)" : "0"} AS pay_fee,
		COALESCE(it.no_cost, 0) AS no_cost,
		COALESCE(it.estimated, 0) AS estimated`,
	};
}

function finish(r) {
	const revenue = r2(r.revenue);
	const cogs = r2(r.cogs);
	const delivery = r2(r.delivery);
	const payFee = r2(r.pay_fee);
	const profit = r2(revenue - cogs - delivery - payFee);
	return { revenue, cogs, delivery, pay_fee: payFee, profit, margin: revenue > 0 ? r2((profit / revenue) * 100) : 0, no_cost: Number(r.no_cost) || 0, estimated: Number(r.estimated) || 0 };
}

/** Прибуток одного замовлення */
async function forOrder(idOrder) {
	const p = await parts();
	const [[r]] = await pool.query(`SELECT o.id, o.base_currency, ${p.cols} FROM ${P}orders o ${p.joins} WHERE o.id = ? AND o.deleted_at IS NULL`, [idOrder]);
	if (!r) return null;
	return { currency: r.base_currency, ...finish(r) };
}

module.exports = { parts, finish, forOrder, r2 };
