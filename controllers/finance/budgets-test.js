"use strict";
/** Тести бюджетів без бази: рядки, показники, очікування року, ріст, перенесення старого бюджету. Запуск: node --test controllers/finance/budgets-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const log = { error() {}, warn() {}, info() {}, child: () => log };
Module._load = function (req, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return log;
	return orig.call(this, req, ...rest);
};
const B = require("./budgets");
const { groupOld, cleanLines, mergeLines, metricsOf, expected, closedMonths, grow, chainKey } = B._test;
const { D } = require("../../helpers/money");
const yr = (v) => Array(12).fill(v);
const line = (section, v, ref = "", q = 0) => ({ section, ref, a: yr(v).map(D), q: yr(q) });
const month = (list, key, i = 0) => String(list.find((m) => m.key === key).a[i]);

test("показники доходів і витрат: EBITDA до амортизації, відсотків і податків", () => {
	const m = metricsOf("pl", mergeLines([line("revenue", 1000), line("cogs", 600), line("fees", 20), line("expense", 100, "1"), line("expense", 50, "2"), line("income", 10), line("depreciation", 30), line("interest", 15), line("taxes", 25)]));
	assert.deepStrictEqual(["gross", "ebitda", "ebit", "ebt", "net"].map((k) => month(m, k)), ["400", "240", "210", "195", "170"]);
	assert.ok(m.find((x) => x.key === "ebitda_pct").pct);
});
test("рух коштів: залишок наростаючим підсумком від початкового", () => {
	const m = metricsOf("cashflow", mergeLines([line("in", 100, "1"), line("out", 130, "2")]), "50");
	assert.deepStrictEqual([0, 1, 11].map((i) => month(m, "closing", i)), ["20", "-10", "-310"]);
});
test("рядки кількох бюджетів складаються за розділом і посиланням", () => {
	const m = mergeLines([line("sales", 10, "5", 2), line("sales", 7, "5", 1), line("sales", 1, "")]);
	assert.strictEqual(m.size, 2);
	assert.deepStrictEqual([String(m.get("sales|5").a[3]), m.get("sales|5").q[3]], ["17", 3]);
});
test("очікування року: факт завершених місяців, план решти", () => {
	const [y, last, next] = [closedMonths(2026, "2026-03-15"), closedMonths(2025, "2026-03-15"), closedMonths(2027, "2026-03-15")];
	assert.deepStrictEqual([y, last, next], [2, 12, 0]);
	assert.deepStrictEqual(expected(yr("p"), yr("f"), 2).slice(0, 4), ["f", "f", "p", "p"]);
});
test("ріст: доходи й витрати — різні відсотки, від'ємний факт стає нулем", () => {
	assert.strictEqual(String(grow("revenue", [D("100.10")], 10, 0, 2)[0]), "110.11");
	assert.strictEqual(String(grow("expense", [D(200)], 10, -5, 2)[0]), "190");
	assert.strictEqual(String(grow("in", [D(-5)], 10, 0, 2)[0]), "0");
});
test("форма: числа з пробілами й комою, помилки, дублікати, чисельність без сум", () => {
	const row = (x) => ({ section: "out", ref: "3", a: yr(""), ...x });
	const [l] = cleanLines("cashflow", [row({ a: ["1 234,567", ...Array(11).fill(null)] })], 2);
	assert.strictEqual(String(l.a[0]), "1234.57");
	assert.throws(() => cleanLines("cashflow", [row({ a: yr("-1") })], 2), /amount/);
	assert.throws(() => cleanLines("cashflow", [row({ a: yr("абв") })], 2), /amount/);
	assert.throws(() => cleanLines("cashflow", [row({}), row({})], 2), /duplicate/);
	assert.throws(() => cleanLines("cashflow", [row({ section: "sales" })], 2), /section/);
	const [h] = cleanLines("payroll", [{ section: "headcount", ref: "1", a: yr("500"), q: yr("3") }], 2);
	assert.deepStrictEqual([String(h.a[0]), h.q[0]], ["0", 3]);
	assert.strictEqual(cleanLines("pl", [{ section: "revenue", ref: "9", a: yr("1") }], 2)[0].ref, "");
});
test("старий бюджет руху коштів: організація × рік × валюта", () => {
	const c = (period, amount, x = {}) => ({ id_organization: 1, period, id_cashflow_item: 4, direction: "out", currency: "UAH", amount, ...x });
	const g = groupOld([c("2026-01-01", "10"), c("2026-03-01", "5.5"), c("2027-01-01", "1"), c("2026-01-01", "2", { currency: "EUR" })]);
	assert.deepStrictEqual(g.map((x) => `${x.year}${x.currency}`), ["2026UAH", "2027UAH", "2026EUR"]);
	assert.deepStrictEqual(g[0].lines[0].a.slice(0, 3).map(String), ["10", "0", "5.5"]);
});
test("ланцюжок версій: сценарій, відділ і валюта — окремі бюджети", () => {
	const b = { kind: "pl", dim: "", id_organization: 1, id_department: null, id_project: null, year: 2026, currency: "UAH", scenario: "base" };
	assert.strictEqual(new Set([b, { ...b, scenario: "optimistic" }, { ...b, id_department: 3 }, { ...b, currency: "EUR" }, { ...b, year: 2027 }].map(chainKey)).size, 5);
});
