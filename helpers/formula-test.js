"use strict";

/**
 * Модульні тести рушія формул helpers/formula.js (npm test). Без бази.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const formula = require("./formula");

const ev = async (src, vars, opts) => formula.toJson(await formula.evaluate(src, vars, opts));
const PARAMS = {
	VAT: [
		["2020-01-01", "20"],
		["2027-01-01", "21"],
	],
	PIT: [["2020-01-01", [{ from: 0, rate: 10 }, { from: 1000, rate: 20 }, { from: 5000, rate: 30, fixed: 5 }]]],
};
const param = async (code, date) => {
	const list = PARAMS[code];
	if (!list) return undefined;
	const hit = list.filter(([d]) => d <= date).pop();
	return hit ? hit[1] : undefined;
};
const throwsCode = async (src, code, vars, opts) => {
	await assert.rejects(() => formula.evaluate(src, vars, opts), (e) => e instanceof formula.FormulaError && e.code === code);
};

test("точна десяткова арифметика", async () => {
	assert.equal(await ev("0.1 + 0.2"), "0.3");
	assert.equal(await ev("10 / 4"), "2.5");
	assert.equal(await ev("1 / 3"), "0.3333333333");
	assert.equal(await ev("2 ^ 10"), "1024");
	assert.equal(await ev("17 % 5"), "2");
	assert.equal(await ev("-(2 + 3) * 4"), "-20");
	assert.equal(await ev("1e3 + .5"), "1000.5");
});

test("пріоритет операторів і умови", async () => {
	assert.equal(await ev("2 + 3 * 4"), "14");
	assert.equal(await ev("(2 + 3) * 4"), "20");
	assert.equal(await ev("1 < 2 and 3 > 4 or not false"), true);
	assert.equal(await ev("x > 10 ? 'big' : 'small'", { x: 11 }), "big");
	assert.equal(await ev("a ? b ? 1 : 2 : 3", { a: true, b: false }), "2");
	assert.equal(await ev("'a' + 1 + 2"), "a12");
	assert.equal(await ev("'2026-01-02' > '2025-12-31'"), true);
	assert.equal(await ev("'5' == 5"), true);
});

test("округлення з режимами", async () => {
	assert.equal(await ev("round(2.345, 2)"), "2.35");
	assert.equal(await ev("round(2.345, 2, 'half_even')"), "2.34");
	assert.equal(await ev("round(1234, -2)"), "1200");
	assert.equal(await ev("trunc(2.999, 2)"), "2.99");
	assert.equal(await ev("floor(-1.5)"), "-2");
	assert.equal(await ev("ceil(1.1)"), "2");
});

test("змінні з контексту, вкладені шляхи, списки", async () => {
	assert.equal(await ev("order.total * 2", { order: { total: "10.50" } }), "21");
	assert.equal(await ev("sum(lines)", { lines: [1, "2.5", 3] }), "6.5");
	assert.equal(await ev("max(1, x, 3)", { x: 7 }), "7");
	assert.equal(await ev("avg(lines)", { lines: [1, 2] }), "1.5");
	assert.equal(await ev("coalesce(a, b, 5)", { a: null, b: "" }), "5");
	assert.equal(await ev("if(x, 1)", { x: 0 }), null);
});

test("лінива умова не обчислює гілку з помилкою", async () => {
	assert.equal(await ev("x != 0 ? 10 / x : 0", { x: 0 }), "0");
	assert.equal(await ev("if(false, 1 / 0, 2)"), "2");
	assert.equal(await ev("false and 1 / 0"), false);
});

test("дати", async () => {
	assert.equal(await ev("add_months('2026-01-31', 1)"), "2026-02-28");
	assert.equal(await ev("eomonth('2024-02-10')"), "2024-02-29");
	assert.equal(await ev("eomonth('2026-01-15', 1)"), "2026-02-28");
	assert.equal(await ev("days_between('2026-01-01', '2026-03-01')"), "59");
	assert.equal(await ev("add_days(date(2026, 12, 31), 1)"), "2027-01-01");
	assert.equal(await ev("year(today()) + month(today())", {}, { date: "2026-05-01" }), "2031");
});

test("параметри з датою дії", async () => {
	assert.equal(await ev("percent(1000, param('VAT'))", {}, { date: "2026-06-01", param }), "200");
	assert.equal(await ev("percent(1000, param('VAT'))", {}, { date: "2027-06-01", param }), "210");
	assert.equal(await ev("param('VAT', '2026-12-31')", {}, { date: "2027-06-01", param }), "20");
	const trace = [];
	await formula.evaluate("param('VAT') + param('VAT')", {}, { date: "2026-01-01", param, trace });
	assert.equal(trace.length, 2);
	await throwsCode("param('NOPE')", "param_not_found", {}, { param });
	await throwsCode("param('VAT', '2019-01-01')", "param_not_found", {}, { param });
});

test("прогресивна шкала", async () => {
	assert.equal(await ev("scale_tax('PIT', 500)", {}, { param }), "50");
	assert.equal(await ev("scale_tax('PIT', 3000)", {}, { param }), "500");
	assert.equal(await ev("scale_tax('PIT', 6000)", {}, { param }), "1205");
	assert.equal(await ev("scale_rate('PIT', 3000)", {}, { param }), "20");
	assert.equal(await ev("scale_tax(s, 200)", { s: [{ from: 0, rate: 5 }] }), "10");
});

test("розбір: змінні, параметри, функції", () => {
	const c = formula.compile("round(base * param('VAT') / 100, 2) + order.x");
	assert.deepEqual(c.variables.sort(), ["base", "order"]);
	assert.deepEqual(c.params, ["VAT"]);
	assert.deepEqual(c.functions.sort(), ["param", "round"]);
	assert.equal(formula.compile("1+1"), formula.compile("1+1"));
});

test("помилки з кодом і позицією", async () => {
	await throwsCode("1 / 0", "division_by_zero");
	await throwsCode("foo(1)", "unknown_function");
	await throwsCode("x + 1", "unknown_variable");
	await throwsCode("round(1, 2, 3, 4)", "argument");
	await throwsCode("'a' * 2", "type");
	await throwsCode("2 ^ 100", "argument");
	try {
		formula.compile("1 + * 2");
		assert.fail("must throw");
	} catch (e) {
		assert.equal(e.code, "syntax");
		assert.equal(e.pos, 4);
	}
	assert.throws(() => formula.compile(""), (e) => e.code === "syntax");
	assert.throws(() => formula.compile("(".repeat(100) + "1" + ")".repeat(100)), (e) => e.code === "limit");
	assert.throws(() => formula.compile("x".repeat(5000)), (e) => e.code === "limit");
});

test("без доступу до прототипів", async () => {
	await throwsCode("constructor", "unknown_variable");
	await throwsCode("a.toString", "unknown_variable", { a: {} });
	assert.throws(() => formula.compile("a.__proto__"), (e) => e.code === "unknown_variable");
});
