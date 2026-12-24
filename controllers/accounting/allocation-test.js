"use strict";
/**
 * Тести без бази: розподіл витрат, валютні аванси, митна декларація, надходження без додаткових витрат.
 * Запуск: node --test controllers/accounting/allocation-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const conn = { async query() { return [[]]; } };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return conn;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, info() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
require("./posting");
const al = require("./allocation");
const fx = require("../finance/fx-advances");
const customs = require("./customs");
const inventory = require("./inventory");
const closing = require("./closing");
const { D } = require("../../helpers/money");

const rule = (x) => ({ id: 1, kind: "distribute", source_accounts: "91", target_account: "23", behavior: "variable", ...x });
const total = (lines) => lines.reduce((a, l) => a.plus(l.amount), D(0)).toString();

test("загальновиробничі витрати — пропорційно базі, сума сходиться до копійки", () => {
	const bases = new Map([[1, [{ department: null, project: 1, weight: D(1) }, { department: null, project: 2, weight: D(1) }, { department: null, project: 3, weight: D(1) }]]]);
	const [r] = al.plan([rule()], [{ code: "91", dims: { department: 5 }, amount: "70" }, { code: "91", dims: { department: 6 }, amount: "30" }], { bases });
	assert.equal(total(r.lines), "100");
	const by = {};
	r.lines.forEach((l) => (by[l.dt_dims.project] = D(by[l.dt_dims.project] || 0).plus(l.amount)));
	assert.deepEqual([1, 2, 3].map((k) => by[k].toString()).sort(), ["33.33", "33.33", "33.34"]);
	assert.ok(r.lines.length <= 5 && r.lines.every((l) => l.ct === "91" && l.ct_dims.department));
});

test("постійні витрати: понад нормальну потужність — у собівартість періоду", () => {
	const bases = new Map([[1, [{ department: 1, project: null, weight: D(600) }]]]);
	const [r] = al.plan([rule({ behavior: "fixed", normal_base: "1000", account_rest: "901" })], [{ code: "91", dims: {}, amount: "500" }], { bases });
	assert.deepEqual([r.distributed.toString(), r.rest.toString()], ["300", "200"]);
	assert.deepEqual(r.lines.map((l) => [l.dt, l.amount]), [["23", "300"], ["901", "200"]]);
	bases.get(1)[0].weight = D(1500);
	assert.equal(al.plan([rule({ behavior: "fixed", normal_base: "1000", account_rest: "901" })], [{ code: "91", dims: {}, amount: "500" }], { bases })[0].rest.toString(), "0");
});

test("собівартість послуг: лише завершені проєкти, з розподіленими витратами; без бази — пропуск", () => {
	const bases = new Map([[1, [{ department: null, project: 1, weight: D(300) }, { department: null, project: 2, weight: D(100) }]]]);
	const rules = [rule(), { id: 2, kind: "close", source_accounts: "23", target_account: "903", only_done: true }];
	const balances = [{ code: "91", dims: {}, amount: "40" }, { code: "23", dims: { project: 1 }, amount: "300" }, { code: "23", dims: { project: 2 }, amount: "100" }];
	const [a, b] = al.plan(rules, balances, { bases, done: new Set([1]) });
	assert.equal(total(a.lines), "40");
	assert.equal(total(b.lines), "330");
	assert.ok(b.lines.every((l) => l.dt === "903" && l.dt_dims.project === 1));
	const [n] = al.plan([rule()], balances, { bases: new Map() });
	assert.deepEqual([n.status, n.lines.length], ["no_base", 0]);
});

test("валютний аванс: покрита частина за курсом авансу, оплата іншого замовлення не зараховується", () => {
	const rows = [
		{ key: "money:1", amount: "-100", base: "4000", tag: null },
		{ key: "stock:1", amount: "60" },
		{ key: "stock:2", amount: "80" },
	];
	assert.deepEqual(Object.values(fx.cover(rows, "stock:1")).map(String), ["60", "60", "2400"]);
	const c = fx.cover(rows, "stock:2");
	assert.deepEqual([c.covered.toString(), c.base.toString()], ["40", "1600"]);
	// (1600 + 40 × 42) / 80
	assert.equal(fx.blend(c, D(42)).toString(), "41");
	assert.equal(fx.blend(null, D(42)).toString(), "42");
	const tagged = [{ key: "money:1", amount: "-50", base: "2000", tag: "order:7" }, { key: "order:8", amount: "50", tag: "order:8" }, { key: "order:7", amount: "50", tag: "order:7" }];
	assert.equal(fx.cover(tagged, "order:8").covered.toString(), "0");
	assert.equal(fx.cover(tagged, "order:7").base.toString(), "2000");
	// Оплата після документа гасить борг і авансом не є
	assert.equal(fx.cover([{ key: "stock:1", amount: "50" }, { key: "money:1", amount: "-50", base: "2000" }, { key: "stock:2", amount: "10" }], "stock:2").covered.toString(), "0");
});

test("переоцінка: сальдо-аванс пропускається, борг і повністю закриті розрахунки — ні", () => {
	const slots = new Map([[36, { slot: 1, type: "client" }], [63, { slot: 1, type: "supplier" }]]);
	const row = (id_account, d1, cur) => ({ id_account, d1, currency: "USD", cur });
	const rows = [row(36, 1, "-100"), row(36, 2, "100"), row(63, 3, "100"), row(63, 4, "-100"), row(63, 5, "50"), row(63, 5, "-50"), row(312, 0, "10")];
	const adv = closing.advanceKeys(rows, slots);
	assert.deepEqual(rows.map((r) => adv.has(r)), [true, false, true, false, false, false, false]);
});

test("митна декларація: мито і податок за ставками, введені суми мають перевагу", () => {
	const c = customs.compute({ value_cur: "1000", currency: "USD", rate: "40", duty_rate: "10", fee: "100", vat_rate: "20" }, "UAH");
	assert.deepEqual([c.customs_value, c.duty, c.vat], ["40000", "4000", "8800"]);
	assert.equal(customs.compute({ value_cur: "1000", currency: "USD", rate: "40", customs_value: "42000", duty: "4100", vat_rate: "20" }, "UAH").vat, "9220");
	assert.throws(() => customs.compute({ value_cur: "0" }, "UAH"), (e) => e.message === "inventory.e.customs_amount");
	assert.throws(() => customs.compute({ value_cur: "5", currency: "USD" }, "UAH"), (e) => e.vars.field === "rate");
});

test("надходження проводиться без додаткових витрат", () => {
	const vs = [{ id_product: 1, amount: "110" }, { id_product: 2, amount: "220" }];
	assert.deepEqual(inventory.withoutLanded(vs, new Map([[1, D(10)], [2, D(20)]])).map((v) => v.amount), ["100", "200"]);
	assert.deepEqual(inventory.withoutLanded(vs, new Map()), vs);
});
