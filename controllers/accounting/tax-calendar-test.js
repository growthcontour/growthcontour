"use strict";
/**
 * Податковий календар без бази: внутрішній строк, рознесення сплати за строками, переплата й недоїмка, дні нагадувань.
 * Запуск: node --test controllers/accounting/tax-calendar-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../helpers/money");
const { internalDate, allocate, payStatus, remindOn, parseDays } = require("./tax-calendar")._test;

test("внутрішній строк: за N днів, з вихідного — на п'ятницю", () => {
	assert.strictEqual(internalDate("2026-05-20", 2), "2026-05-18");
	assert.strictEqual(internalDate("2026-05-11", 2), "2026-05-08"); // 09.05 — субота
	assert.strictEqual(internalDate("2026-05-12", 2), "2026-05-08"); // 10.05 — неділя
	assert.strictEqual(internalDate("2026-05-12", 0), "2026-05-12");
});

test("сплата закриває найстаріші строки; залишок — переплата", () => {
	const ob = [{ id: 1, due: "2026-02-19", amount: "100" }, { id: 2, due: "2026-05-20", amount: "200" }, { id: 3, due: "2026-08-19", amount: null }];
	let r = allocate(ob, [{ date: "2026-02-18", amount: "60" }, { date: "2026-03-01", amount: "90" }], null, "2026-06-01");
	assert.deepStrictEqual(r.by.get(1), { paid: "100.00", last: "2026-03-01", parts: [{ date: "2026-02-18", amount: "60.00" }, { date: "2026-03-01", amount: "40.00" }] });
	assert.strictEqual(r.by.get(2).paid, "50.00");
	assert.strictEqual(r.debt, "150.00");
	assert.strictEqual(r.overpaid, "0.00");
	r = allocate(ob, [{ date: "2026-02-18", amount: "350" }], null, "2026-06-01");
	assert.deepStrictEqual([r.debt, r.overpaid], ["0.00", "50.00"]);
});

test("сальдо на початок і повернення з бюджету", () => {
	const ob = [{ id: 1, due: "2026-02-19", amount: "100" }];
	assert.strictEqual(allocate(ob, [], "30", "2026-03-01").by.get(1).paid, "30.00");
	const debt = allocate(ob, [{ date: "2026-02-01", amount: "100" }], "-40", "2026-03-01");
	assert.deepStrictEqual([debt.by.get(1).paid, debt.debt], ["60.00", "40.00"]);
	const back = allocate(ob, [{ date: "2026-02-01", amount: "150" }, { date: "2026-02-10", amount: "-50" }], null, "2026-03-01");
	assert.deepStrictEqual([back.by.get(1).paid, back.overpaid, back.paid], ["100.00", "0.00", "100.00"]);
});

test("випадкові набори: сплачене + переплата = платежі, борг лише за строками, що минули", () => {
	let x = 7;
	const rnd = (n) => ((x = (x * 1103515245 + 12345) % 2147483648), x % n);
	const day = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
	for (let k = 0; k < 200; k++) {
		const ob = Array.from({ length: rnd(8) }, (_, i) => ({ id: i + 1, due: day(rnd(360)), amount: D(rnd(100000)).div(100).toFixed(2) }));
		const pays = Array.from({ length: rnd(8) }, () => ({ date: day(rnd(360)), amount: D(1 + rnd(100000)).div(100).toFixed(2) }));
		const now = day(rnd(360));
		const r = allocate(ob, pays, null, now);
		const paid = [...r.by.values()].reduce((s, v) => s.plus(v.paid), D(0));
		assert.ok(paid.plus(r.overpaid).eq(pays.reduce((s, p) => s.plus(p.amount), D(0))));
		assert.ok(D(r.debt).eq(ob.filter((o) => o.due < now).reduce((s, o) => s.plus(o.amount).minus((r.by.get(o.id) || { paid: 0 }).paid), D(0))));
	}
});

test("стан сплати", () => {
	assert.deepStrictEqual([payStatus(null, 0, 0), payStatus("100", 1, "0"), payStatus("100", 1, "40"), payStatus("100", 1, "100"), payStatus("0", 1, 0), payStatus("0", 0, 0), payStatus("-5", 1, 0)], ["planned", "planned", "part", "paid", "not_needed", "planned", "not_needed"]);
});

test("нагадування: вказані дні до внутрішнього строку, день строку, після — тиждень щодня і далі щотижня", () => {
	const row = { date_due: "2026-05-20", internal: "2026-05-18" };
	const on = (d) => remindOn(row, d, parseDays("7,3,1,0"));
	assert.deepStrictEqual(["2026-05-11", "2026-05-12", "2026-05-15", "2026-05-17", "2026-05-18", "2026-05-19", "2026-05-20", "2026-05-21", "2026-05-27", "2026-05-28", "2026-06-03"].map(on), [true, false, true, true, true, false, true, true, true, false, true]);
	assert.deepStrictEqual(parseDays("3, 7;1 x 200 3"), [7, 3, 1]);
});
