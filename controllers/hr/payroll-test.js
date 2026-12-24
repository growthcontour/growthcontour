"use strict";
/** Зарплата: рядки за табелем, нарахування, розподіл, історія заробітку. Запуск: node --test controllers/hr/payroll-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/accounting\/posting$/.test(req)) return { registerProvider() {} };
	return orig.call(this, req, parent, ...rest);
};
const calc = require("./payroll-calc");
const { historyOf } = require("./payroll")._test;

const week = { kind: "week", days: [[8, 0], [8, 0], [8, 0], [8, 0], [8, 0], [0, 0], [0, 0]] };
const kinds = new Map([["trip", { kind: "trip" }], ["idle", { kind: "other", pay: "idle" }], ["annual", { kind: "vacation", pay: "average" }], ["sick", { kind: "sick", pay: "sick" }], ["unpaid", { kind: "other" }]]);
// Червень 2026: 22 робочі дні, 176 годин
const ctx = (fill, conditions = [{ id: 1, date_from: "2026-01-01", id_schedule: 1, rate: "1", pay_kind: "month", pay_amount: "17600" }]) => ({ period: "2026-06", conditions, schedules: new Map([[1, week]]), holidays: new Set(), daysOff: new Set(), kinds, rates: { night: "20", overtime: "100", offday: "100", idle: "50" }, days: calc.datesOf("2026-06").map((d, i) => { const off = [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()); return { code: "work", hours: off ? "0" : "8", plan: off ? "0" : "8", night: "0", overtime: "0", holiday: "0", ...(fill[i + 1] || {}) }; }) });
const short = (l) => l.map((x) => [x.type, x.hours, x.amount]);

test("оплата за табелем: повний місяць, нічні, надурочні, вихідний, простій, відсутність", () => {
	assert.deepStrictEqual(short(calc.worked(ctx({}))), [["salary", "176", "17600.00"]]);
	assert.deepStrictEqual(short(calc.worked(ctx({ 1: { hours: "10", overtime: "2", night: "3" }, 2: { code: "idle", hours: "0" }, 3: { code: "sick", hours: "0" }, 4: { code: "trip" }, 6: { hours: "5" } }))), [["salary", "160", "16000.00"], ["night", "3", "60.00"], ["overtime", "2", "400.00"], ["offday", "5", "1000.00"], ["idle", "8", "400.00"]]);
	const c = [{ id: 1, date_from: "2026-01-01", id_schedule: 1, rate: "1", pay_kind: "month", pay_amount: "17600" }, { id: 2, date_from: "2026-06-15", id_schedule: 1, rate: "0.5", pay_kind: "hour", pay_amount: "200" }];
	const half = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i + 15, {}]));
	assert.deepStrictEqual(short(calc.worked(ctx(half, c))), [["salary", "80", "8000.00"], ["salary", "96", "19200.00"]]);
});
test("нарахування: відсоток від окладу, постійна сума за часом, разова повністю", () => {
	const x = ctx(Object.fromEntries(Array.from({ length: 14 }, (_, i) => [i + 1, { code: "unpaid", hours: "0" }])));
	const lines = calc.worked(x);
	const it = (type, mode, amount, once) => ({ id: 1, type, mode, amount, once });
	assert.deepStrictEqual(calc.items([it("bonus", "percent", "10", false), it("allowance", "fixed", "1100", false), it("aid", "fixed", "500", true)], x, lines).map((l) => l.amount), ["960.00", "600.00", "500.00"]);
});
test("розподіл без втрати копійок, дні за місяцями без свят", () => {
	assert.deepStrictEqual(calc.split("100", [1, 1, 1]), ["33.34", "33.33", "33.33"]);
	assert.deepStrictEqual(calc.split("10", [0, 0]), ["10.00", "0.00"]);
	assert.deepStrictEqual([...calc.byMonth("2026-12-30", "2027-01-03", new Set(["2027-01-01"]))], [["2026-12", 2], ["2027-01", 2]]);
});
test("історія: лікарняні окремо, неоплачувані дні й дні до прийняття не входять", () => {
	const l = (type, period, amount, days = null) => ({ type, period, amount, days });
	const h = historyOf({ lines: [l("salary", "2026-06", "10000", "15"), l("vacation", "2026-06", "2000"), l("sick_own", "2026-06", "500"), l("aid", "2026-06", "9999")], opening: [{ period: "2026-05", amount: "7000", sick: "0", days_excluded: 4 }], absences: [{ type: "sick", date_from: "2026-06-01", date_to: "2026-06-03" }, { type: "unpaid", date_from: "2026-06-10", date_to: "2026-06-11" }], kinds, holidays: new Set(["2026-06-28"]), from: "2026-05-11", to: "" });
	const o = [...h].map(([p, x]) => [p, x.total.toFixed(2), x.sick.toFixed(2), x.wage.toFixed(2), x.days, x.days_sick, x.work]);
	assert.deepStrictEqual(o, [["2026-05", "7000.00", "0.00", "0.00", 17, 17, 0], ["2026-06", "12000.00", "500.00", "10000.00", 27, 25, 15]]);
});
