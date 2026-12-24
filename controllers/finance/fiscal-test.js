"use strict";

/** Звірка фіскальних чеків з оплатами. Запуск: node --test controllers/finance/fiscal-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const load = Module._load;
Module._load = function (request, ...rest) {
	if (/connection_pool$/.test(request)) return { query: async () => [[]] };
	if (/config\/config$/.test(request)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(request)) return { info() {}, warn() {}, error() {} };
	return load.call(this, request, ...rest);
};
const fiscal = require("./fiscal");
const { match } = fiscal._test;
Module._load = load;

const MODE = { 1: "required", 2: "external", 3: "none" };
const pay = (amount, method = 1, currency = "UAH") => ({ id_order: 1, amount, currency, method, date: "2026-12-01 10:00:00" });
const rec = (type, amount, x = {}) => ({ id: type + amount, provider: "p", id_order: 1, type, amount, status: "done", currency: "UAH", fiscal_code: "F" + amount, date: "2026-12-01 10:01:00", register_org: 1, register: "Каса", ...x });
const run = (payments, list, refunds = [], day = "2026-12-24") => match({ orders: [{ id: 1, reference: "ORD-1" }], payments, refunds: refunds.map((amount) => ({ id_order: 1, amount, date: "2026-12-02" })), list, mode: (m) => MODE[m] || "none", org: 1, day });
const kinds = (rows) => rows.map((r) => r.kind);

test("чек дорівнює оплаті, у тому числі кількома чеками", () => {
	assert.deepEqual(run([pay("100.00")], [rec("sell", "100.00")]), []);
	assert.deepEqual(run([pay("30"), pay("70")], [rec("sell", "30"), rec("sell", "70")]), []);
	assert.deepEqual(run([pay("0.10"), pay("0.20")], [rec("sell", "0.30")]), []);
});

test("оплата без чека, часткова, зайва", () => {
	const [r] = run([pay("100")], []);
	assert.equal(r.kind, "no_receipt");
	assert.equal(r.diff, "-100.00");
	assert.deepEqual(kinds(run([pay("100")], [rec("sell", "60")])), ["less"]);
	assert.deepEqual(kinds(run([pay("100")], [rec("sell", "100"), rec("sell", "100")])), ["more"]);
});

test("спосіб оплати: банк фіскалізує сам, чек не потрібен", () => {
	assert.deepEqual(run([pay("100", 2)], []), []);
	assert.deepEqual(kinds(run([pay("100", 2)], [rec("sell", "100")])), ["double"]);
	assert.deepEqual(run([pay("100", 3)], []), []);
	assert.deepEqual(run([pay("100", 3)], [rec("sell", "100")]), []);
	// Частина готівкою, частина через банк
	assert.deepEqual(run([pay("40"), pay("60", 2)], [rec("sell", "40")]), []);
});

test("накладений платіж: чек без оплати — розбіжність лише після строку", () => {
	assert.deepEqual(run([], [rec("sell", "100")], [], "2026-12-10"), []);
	const [r] = run([], [rec("sell", "100")]);
	assert.equal(r.kind, "no_payment");
	assert.deepEqual(r.receipt, { provider: "p", id: "sell100" });
});

test("повернення: без чека, частково, зайвий чек", () => {
	const ok = [pay("100")];
	assert.deepEqual(kinds(run(ok, [rec("sell", "100")], ["40"])), ["no_return"]);
	assert.deepEqual(run(ok, [rec("sell", "100"), rec("return", "40")], ["40"]), []);
	assert.deepEqual(kinds(run(ok, [rec("sell", "100"), rec("return", "40")])), ["return_extra"]);
	// Нефіскалізований продаж повернення чека не потребує
	assert.deepEqual(run([pay("100", 3)], [], ["100"]), []);
});

test("чек у черзі не вважається відсутнім, помилка показується один раз", () => {
	assert.deepEqual(run([pay("100")], [rec("sell", "100", { status: "pending" })]), []);
	const rows = run([pay("100")], [rec("sell", "100", { status: "error", error: "ДПС" })]);
	assert.deepEqual(kinds(rows), ["error"]);
	assert.equal(rows[0].note, "ДПС");
	// Після помилки чек видано знову
	assert.deepEqual(run([pay("100")], [rec("sell", "100", { status: "error" }), rec("sell", "100")]), []);
});

test("чек з каси іншої організації", () => {
	assert.deepEqual(kinds(run([pay("100")], [rec("sell", "100", { register_org: 2 })])), ["wrong_register"]);
});

test("провайдер без обов'язкового методу не реєструється", () => {
	assert.throws(() => fiscal.registerProvider("x", { registers() {} }), /state/);
});
