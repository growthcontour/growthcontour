"use strict";
/**
 * Зарплатні правила України: індексація, ПСП, ПДФО, військовий збір, ЄСВ, середня, лікарняні, доплата до мінімальної.
 * Запуск: node --test modules/accountingUA/tests/uaP-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const PARAMS = require("../data/params.json");
const lookup = (code, { date }) => {
	const p = PARAMS.find((x) => x.code === code);
	const v = p && p.values.filter((x) => x.date_from <= date).sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0];
	return v && { value: v.value, date_from: v.date_from };
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req)) return { lookup: async (c, x) => lookup(c, x), value: async (c, x) => (lookup(c, x) || {}).value };
	return orig.call(this, req, parent, ...rest);
};
const { payroll, _test } = require("../controllers/payroll");
const { D } = require("../../../helpers/money");

const main = { kind: "main", date_start: "2020-01-01", date_end: "" };
const line = (type, amount, period = "2026-12", x = {}) => ({ side: "accrual", type, period, amount: String(amount), ...x });
const tax = (x) => payroll.taxes({ period: "2026-12", org: { entity_type: "company" }, employments: [main], facts: [], before: [], lines: [], ...x });

test("індексація: грудень 2026 за базовими місяцями", async () => {
	const pct = {};
	for (const m of [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12]) pct[m] = (await _test.growth(`2026-${String(m).padStart(2, "0")}`, "2026-12")).pct.round(1).toString();
	assert.deepStrictEqual(pct, { 1: "7.6", 2: "6.5", 3: "4.8", 4: "3.3", 5: "4.2", 6: "4.4", 7: "4", 9: "0", 10: "0", 11: "0", 12: "0" });
	assert.strictEqual((await _test.growth("2026-01", "2026-06")).pct.round(1).toString(), "4.2");
	assert.strictEqual((await _test.growth("2026-01", "2026-05")).pct.round(1).toString(), "0");
	// Індекс грудня ще не внесено: без нього лютий не рахується
	assert.strictEqual((await _test.growth("2026-11", "2027-02")).missing, "2026-12");
});
test("індексація: підвищення оминає або зберігає фіксовану суму, ставка і частка місяця", async () => {
	const c = (id, from, pay, rate = "1") => ({ id, date_from: from, pay_kind: "month", pay_amount: String(pay), rate });
	const run = async (conditions, share = "1", period = "2026-12") => payroll.extra({ period, conditions, condition: conditions[conditions.length - 1], share: D(share), warn: assert.fail, lines: [line("salary", 90000)] });
	assert.strictEqual((await run([c(1, "2025-01-01", 20000)]))[0].amount, "252.93");
	assert.strictEqual((await run([c(1, "2025-01-01", 20000, "0.5")], "0.5"))[0].amount, "63.23");
	assert.deepStrictEqual(await run([c(1, "2025-01-01", 20000), c(2, "2026-10-01", 25000)]), []);
	// Підвищення на 100 грн у жовтні менше за суму 139.78: лишається 39.78
	assert.strictEqual((await run([c(1, "2025-01-01", 20000), c(2, "2026-10-01", 20100)], "1", "2026-10"))[0].amount, "39.78");
});
test("доплата до мінімальної зарплати пропорційна часу", async () => {
	const c = { id: 1, date_from: "2026-12-01", pay_kind: "month", pay_amount: "5000", rate: "1" };
	const r = await payroll.extra({ period: "2026-12", conditions: [c], condition: c, share: D("0.5"), warn: assert.fail, lines: [line("salary", 2500), line("night", 300)] });
	assert.deepStrictEqual(r.map((x) => [x.type, x.amount]).filter((x) => x[0] === "min_wage"), [["min_wage", "1823.50"]]);
});
test("ПДФО і збір: пільга за межею доходу, діти, не більше доходу; виплати без податку", async () => {
	const psp = (code, value = "") => [{ code, value, date_from: "2026-01-01", date_to: "" }];
	assert.deepStrictEqual((await tax({ lines: [line("salary", 20000)] })).deductions.map((d) => d.amount), ["3600.00", "1000.00"]);
	assert.strictEqual((await tax({ lines: [line("salary", 4660)], facts: psp("psp") })).deductions[0].base, "2996.00");
	assert.strictEqual((await tax({ lines: [line("salary", 4661)], facts: psp("psp") })).deductions[0].base, "4661.00");
	assert.strictEqual((await tax({ lines: [line("salary", 9320)], facts: psp("psp_children", "2") })).deductions[0].base, "5992.00");
	assert.strictEqual((await tax({ lines: [line("salary", 1000)], facts: psp("psp") })).deductions[0].amount, "0.00");
	assert.strictEqual((await tax({ lines: [line("salary", 3000)], facts: psp("psp"), employments: [{ ...main, kind: "external" }] })).deductions[0].base, "3000.00");
	// Уже нараховані наперед відпускні місяця рахуються в межу
	assert.strictEqual((await tax({ lines: [line("salary", 3000)], before: [line("vacation", 3000)], facts: psp("psp") })).deductions[0].base, "3000.00");
	assert.deepStrictEqual((await tax({ lines: [line("aid_free", 5000)] })), { deductions: [], charges: [], warnings: [] });
	assert.deepStrictEqual((await tax({ lines: [line("maternity", 5000)] })).deductions, []);
});
test("ЄСВ: мінімальна й максимальна база, інвалідність, місяці наперед", async () => {
	const esv = async (x) => (await tax(x)).charges.map((c) => [c.period, c.base, c.amount]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 5000)] }), [["2026-12", "8647.00", "1902.34"]]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 5000)], employments: [{ ...main, date_start: "2026-12-10" }] }), [["2026-12", "5000.00", "1100.00"]]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 200000)] }), [["2026-12", "172940.00", "38046.80"]]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 5000)], facts: [{ code: "disability", date_from: "2026-01-01", date_to: "" }] }), [["2026-12", "5000.00", "420.50"]]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 10000), line("vacation", 2000, "2027-01")] }), [["2026-12", "10000.00", "2200.00"], ["2027-01", "2000.00", "440.00"]]);
	assert.deepStrictEqual(await esv({ lines: [line("salary", 170000)], before: [line("vacation", 10000), { side: "charge", type: "social", period: "2026-12", amount: "2200" }] }), [["2026-12", "172940.00", "35846.80"]]);
});
test("середня: 12 місяців, без заробітку — оклад; лікарняні зі стажем і межею", async () => {
	const h = (total, x = {}) => ({ total: D(total), sick: D(0), days: 30, days_sick: 30, wage: D(total), work: 21, ...x });
	const history = new Map([["2025-11", h(99999)], ["2025-12", h(30000)], ["2026-11", h(30000, { sick: D(600) })]]);
	const base = { start: "2026-12-10", history, employment: main, condition: { pay_kind: "month", pay_amount: "20000", rate: "1" } };
	assert.strictEqual((await payroll.average({ ...base, purpose: "vacation" })).daily, "1010.00");
	assert.strictEqual((await payroll.average({ ...base, purpose: "sick" })).daily, "1000.00");
	assert.strictEqual((await payroll.average({ ...base, purpose: "trip" })).daily, "1428.57");
	assert.strictEqual((await payroll.average({ ...base, purpose: "vacation", history: new Map() })).daily, "657.53");
	assert.strictEqual((await payroll.average({ ...base, purpose: "sick", history: new Map() })).daily, "657.03");
	const s = (facts, daily = "1000.00", type = { code: "sick", pay: "sick" }) => payroll.sick({ type, average: { daily, note: "" }, facts, start: "2026-12-10" });
	const since = (d) => [{ code: "insurance_since", date_from: d, date_to: "" }];
	assert.deepStrictEqual((await Promise.all([since("2024-01-01"), since("2023-12-10"), since("2021-12-10"), since("2018-12-10"), []].map((f) => s(f)))).map((x) => x.daily), ["500.00", "600.00", "700.00", "1000.00", "500.00"]);
	assert.strictEqual((await s([])).warning, "no_insurance");
	assert.strictEqual((await s(since("2010-01-01"), "9000.00")).daily, "5681.34");
	assert.strictEqual((await s([...since("2026-10-01"), { code: "short_insurance", date_from: "2026-10-01", date_to: "" }])).daily, "284.07");
	assert.deepStrictEqual([(await s([])).own, (await s([], "1000", { code: "sick_child", pay: "sick" })).own, (await s([], "1000.00", { code: "maternity", pay: "maternity" })).daily], [5, 0, "1000.00"]);
});
