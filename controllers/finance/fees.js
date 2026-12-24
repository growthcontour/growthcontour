"use strict";

/**
 * Комісії платіжних систем (еквайринг).
 *   Рахунок грошей типу "платіжна система" може мати комісію: відсоток і / або фіксовану суму з дати fee_from.
 *   Кожна оплата замовлення на такий рахунок дає операцію "комісія" зі статтею acquiring на ту саму дату; змінилась чи зникла
 *   оплата — комісія перераховується або анулюється. Кошти на рахунку — вже за вирахуванням комісії.
 *   Виплата платіжної системи на банківський рахунок — правило виписки з рахунком-джерелом (controllers/finance/bank.js):
 *   переміщення між рахунками; якщо комісія рахунку не задана, її сума береться з призначення платежу.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { acc: `\`${P}money_accounts\``, ops: `\`${P}money_operations\`` };
const { D } = money;
const SOURCE = "acquiring_fee";
const ymd = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d)).slice(0, 10) : null);

const hasFee = (a) => a.fee_percent != null || a.fee_fixed != null;
/** Комісія з оплати; null — рахунок її не бере (не платіжна система, не задано, дата раніша за fee_from) */
function feeOf(amount, a, date) {
	if (!a || a.type !== "payment_system" || !hasFee(a) || (a.fee_from && ymd(date) < ymd(a.fee_from))) return null;
	const fee = D(amount).times(a.fee_percent || 0).div(100, 10).plus(a.fee_fixed || 0).round(money.decimalsOf(a.currency));
	return fee.sign() > 0 ? (fee.gt(amount) ? D(amount) : fee) : null;
}

/** Комісія з призначення платежу виплати: "… комісія 12,50 грн"; відсотки не враховуються */
function feeFromPurpose(text) {
	const m = /(?:коміс|комис|ком\.|fee|commission)[^\d]{0,30}(\d[\d\s\u00a0]*(?:[.,]\d{1,2})?)(?!\s*%|[\d.,])/i.exec(String(text || ""));
	if (!m) return null;
	const v = m[1].replace(/[\s\u00a0]/g, "").replace(",", ".");
	return money.isNumeric(v) && D(v).sign() > 0 ? D(v) : null;
}

/** Комісії оплат замовлення (у транзакції conn) */
async function syncOrder(conn, idOrder) {
	const [pays] = await conn.query(
		`SELECT o.id, o.id_organization, o.id_account, o.amount, o.currency, o.op_date, o.status, a.type, a.fee_percent, a.fee_fixed, a.fee_from, a.currency AS acc_currency
		   FROM ${T.ops} o LEFT JOIN ${T.acc} a ON a.id = o.id_account WHERE o.entity = 'order' AND o.id_entity = ? AND o.source = 'order_payment'`,
		[idOrder]
	);
	if (!pays.length) return 0;
	const [have] = await conn.query(`SELECT id, source_ref, id_account, amount, op_date, status FROM ${T.ops} WHERE source = ? AND source_ref IN (?)`, [SOURCE, pays.map((p) => String(p.id))]);
	const by = new Map(have.map((h) => [h.source_ref, h]));
	const posting = require("../accounting/posting");
	let changed = 0;
	for (const p of pays) {
		const fee = p.status === "posted" ? feeOf(p.amount, { type: p.type, fee_percent: p.fee_percent, fee_fixed: p.fee_fixed, fee_from: p.fee_from, currency: p.currency }, p.op_date) : null;
		const h = by.get(String(p.id));
		if (!h && !fee) continue;
		const same = h && fee && h.status === "posted" && D(h.amount).eq(fee) && Number(h.id_account) === Number(p.id_account) && String(h.op_date) === String(p.op_date);
		if (same || (h && !fee && h.status === "void")) continue;
		// Змінена комісія — нова операція замість анульованої: у книзі лишається слід
		if (h) {
			await conn.query(`UPDATE ${T.ops} SET status = 'void', void_reason = 'fee recalculated', source_ref = CONCAT(source_ref, ':', id), date_edit = NOW() WHERE id = ?`, [h.id]);
			await posting.enqueue(conn, "money_operation", h.id);
		}
		if (fee) {
			const r = await require("./money").insertSystem(conn, { id_organization: p.id_organization, type: "fee", op_date: p.op_date, id_account: p.id_account, amount: fee.toString(), currency: p.currency, item_code: "acquiring", source: SOURCE, source_ref: String(p.id), description: null, id_user: null });
			await posting.enqueue(conn, "money_operation", r.id);
		}
		changed++;
	}
	return changed;
}
async function syncOrderNow(idOrder) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const n = await syncOrder(conn, idOrder);
		await conn.commit();
		return n;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}
/** Змінено умови комісії рахунку — перерахувати оплати від fee_from (у фоні) */
function resyncAccount(idAccount) {
	setImmediate(async () => {
		try {
			const [rows] = await pool.query(
				`SELECT DISTINCT o.id_entity AS id FROM ${T.ops} o JOIN ${T.acc} a ON a.id = o.id_account
				  WHERE o.id_account = ? AND o.entity = 'order' AND o.source = 'order_payment' AND (a.fee_from IS NULL OR o.op_date >= a.fee_from OR EXISTS (SELECT 1 FROM ${T.ops} f WHERE f.source = ? AND f.status = 'posted' AND f.source_ref = CAST(o.id AS CHAR)))`,
				[idAccount, SOURCE]
			);
			for (const r of rows) await syncOrderNow(r.id);
		} catch (e) {
			logging.error("[acquiring fees]", idAccount, e);
		}
	});
}

module.exports = { SOURCE, hasFee, feeOf, feeFromPurpose, syncOrder, syncOrderNow, resyncAccount };
