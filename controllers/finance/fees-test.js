"use strict";
/**
 * Тести без бази: комісії платіжних систем і ліміт каси.
 * Запуск: node --test controllers/finance/fees-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const db = { pays: [], fees: [], inserted: [], voided: [] };
const conn = {
	async query(sql, p) {
		const s = sql.replace(/\s+/g, " ").trim();
		if (/^SELECT o\.id/.test(s)) return [db.pays];
		if (/^SELECT id, source_ref/.test(s)) return [db.fees];
		if (/SET status = 'void'/.test(s)) return db.voided.push(p[0]) && [{}];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return conn;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {} };
	if (/accounting\/posting$/.test(req)) return { enqueue: async () => {} };
	if (req === "./money") return { insertSystem: async (c, r) => db.inserted.push(r) && { id: 100 + db.inserted.length } };
	return orig.call(this, req, parent, ...rest);
};
const fees = require("./fees");
const cash = require("./cash");
const acc = { type: "payment_system", fee_percent: "1.5", fee_fixed: "0.5", fee_from: "2026-03-01", currency: "UAH" };

test("комісія: відсоток і фіксована сума, дата початку, лише платіжна система", () => {
	assert.equal(fees.feeOf("1000", acc, "2026-03-05").toString(), "15.5");
	assert.equal(fees.feeOf("1000", acc, "2026-02-28"), null);
	assert.equal(fees.feeOf("1000", { ...acc, type: "bank" }, "2026-03-05"), null);
	assert.equal(fees.feeOf("1000", { ...acc, fee_percent: null, fee_fixed: null }, "2026-03-05"), null);
	assert.equal(fees.feeOf("0.2", acc, "2026-03-05").toString(), "0.2");
});

test("комісія з призначення платежу: сума, а не відсоток", () => {
	const f = (s) => (fees.feeFromPurpose(s) || "").toString();
	assert.equal(f("Зарах. еквайринг за 05.03, комісія 12,50 грн"), "12.5");
	assert.equal(f("Виплата, комісія банку 1 250.00"), "1250");
	assert.equal(f("Комісія 1.5% утримана"), "");
	assert.equal(f("Оплата за товар 100.00"), "");
});

test("оплати замовлення: нова комісія, незмінна лишається, змінена замінюється, анульована оплата знімає комісію", async () => {
	const pay = (id, x) => ({ id, id_organization: 1, id_account: 4, amount: "1000", currency: "UAH", op_date: "2026-03-05 10:00:00", status: "posted", ...acc, ...x });
	const fee = (id, ref, amount) => ({ id, source_ref: String(ref), id_account: 4, amount, op_date: "2026-03-05 10:00:00", status: "posted" });
	Object.assign(db, { pays: [pay(1), pay(2), pay(3), pay(4, { status: "void" })], fees: [fee(11, 2, "15.5"), fee(12, 3, "9"), fee(13, 4, "15.5")], inserted: [], voided: [] });
	assert.equal(await fees.syncOrder(conn, 5), 3);
	assert.deepEqual(db.inserted.map((r) => [r.source_ref, r.amount, r.item_code, r.type]), [["1", "15.5", "acquiring", "fee"], ["3", "15.5", "acquiring", "fee"]]);
	assert.deepEqual(db.voided, [12, 13]);
});

test("ліміт каси: перевищення триває, доки залишок не зменшиться; від'ємний залишок — завжди порушення", () => {
	const r = cash.violations("500", [{ date: "2026-03-02", net: "700" }, { date: "2026-03-04", net: "-300" }, { date: "2026-03-05", net: "-1000" }], "1000", "2026-03-01", "2026-03-06");
	assert.deepEqual(r.map((x) => [x.date, x.kind, x.over]), [["2026-03-02", "over", "200"], ["2026-03-03", "over", "200"], ["2026-03-05", "negative", "-100"], ["2026-03-06", "negative", "-100"]]);
	assert.deepEqual(cash.violations("5000", [], null, "2026-03-01", "2026-03-02"), []);
});
