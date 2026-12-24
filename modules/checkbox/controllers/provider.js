"use strict";

/**
 * Checkbox як провайдер фіскальних кас ядра (controllers/finance/fiscal.js): каси, зміни, Z-звіти, чеки.
 * Суми віддаються у гривнях рядком; дати — як у базі. Чеки, видані поза системою (у кабінеті чи застосунку Checkbox),
 * у таблиці модуля відсутні — тому Z-звіт порівнюється із сумою своїх чеків зміни.
 */
const { pool, T, RECEIPT_ALIVE } = require("./common");
const registers = require("./registers");
const receipts = require("./receipts");

const uah = (v) => (v === null || v === undefined ? null : (Number(v) / 100).toFixed(2));

async function list() {
	return (await registers.list()).map((r) => ({
		id: r.id, name: r.name, id_organization: r.settings.id_organization, id_account: r.settings.id_account, fiscal_number: r.fiscal_number, test: r.test, status: !!r.status,
	}));
}

async function state(id) {
	const s = await registers.shifts.current(await registers.get(id));
	const m = await registers.mode(id).catch(() => null);
	return { status: s && s.status !== "CLOSED" ? "open" : "closed", serial: s ? s.serial : null, opened_at: s ? s.opened_at : null, balance: s && s.balance !== null ? s.balance.toFixed(2) : null, offline: !!(m && m.mode.offline) };
}

async function shifts({ registers: ids, from, to }) {
	const [rows] = await pool.query(
		`SELECT s.*, (SELECT MAX(p.closed_at) FROM ${T.shifts} p WHERE p.id_register = s.id_register AND p.closed_at < s.closed_at) AS prev_at
		   FROM ${T.shifts} s WHERE s.id_register IN (?) AND s.closed_at >= ? AND s.closed_at < DATE_ADD(?, INTERVAL 1 DAY) ORDER BY s.closed_at DESC LIMIT 1000`,
		[ids, from, to]
	);
	const out = [];
	for (const s of rows) {
		// Попереднього Z-звіту немає — зміна триває не довше доби
		const [own] = await pool.query(
			`SELECT type, chain, total, payload FROM ${T.receipts} WHERE id_register = ? AND status = 'DONE' AND type IN ('SELL', 'RETURN') AND fiscal_date <= ? AND fiscal_date > COALESCE(?, DATE_SUB(?, INTERVAL 1 DAY))`,
			[s.id_register, s.closed_at, s.prev_at, s.closed_at]
		);
		const sum = (type) => own.filter((r) => r.type === type).reduce((a, r) => a + receipts.moneyOf(r), 0);
		out.push({
			id: Number(s.id), id_register: Number(s.id_register), serial: s.serial, fiscal_code: s.fiscal_code, closed_at: s.closed_at, currency: "UAH",
			sell_cash: uah(s.sell_cash), sell_card: uah(s.sell_card), return_cash: uah(s.return_cash), return_card: uah(s.return_card), service_in: uah(s.service_in), service_out: uah(s.service_out),
			initial: uah(s.initial), balance: uah(s.balance), sell_count: Number(s.sell_count), return_count: Number(s.return_count), own: { sell: uah(sum("SELL")), returns: uah(sum("RETURN")) },
		});
	}
	return out;
}

const STATUS = (s) => (s === "DONE" ? "done" : RECEIPT_ALIVE.includes(s) ? "pending" : "error");
const TYPE = { SELL: "sell", RETURN: "return" };
async function find({ orders, registers: ids, from, to }) {
	const w = [];
	const p = [];
	const add = (sql, ...v) => (w.push(sql), p.push(...v));
	if (orders) add("id_order IN (?)", orders);
	if (ids) add("id_register IN (?)", ids);
	if (from) add("COALESCE(fiscal_date, date_add) >= ?", from);
	if (to) add("COALESCE(fiscal_date, date_add) < DATE_ADD(?, INTERVAL 1 DAY)", to);
	if (!w.length || (orders && !orders.length)) return [];
	const [rows] = await pool.query(`SELECT id, receipt_id, id_order, id_register, type, chain, status, total, payment_type, fiscal_code, fiscal_date, date_add, tax_url, error, payload FROM ${T.receipts} WHERE status <> 'CANCELLED' AND ${w.join(" AND ")} ORDER BY id`, p);
	return rows.map((r) => ({
		id: r.receipt_id, id_register: Number(r.id_register), id_order: r.id_order ? Number(r.id_order) : null, type: TYPE[r.type] || "service", status: STATUS(r.status),
		amount: uah(receipts.moneyOf(r)), currency: "UAH", cash: r.payment_type === "CASH", fiscal_code: r.fiscal_code, date: r.fiscal_date || r.date_add, url: r.tax_url, error: r.error,
	}));
}

module.exports = {
	title: "Checkbox",
	url: "/modules/checkbox/",
	registers: list,
	state,
	shifts,
	receipts: find,
	sync: ({ registers: ids, from, to }) => registers.syncShifts(ids, from, to),
};
