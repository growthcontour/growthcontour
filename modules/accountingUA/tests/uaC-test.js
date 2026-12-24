"use strict";
/**
 * Тести без бази (пункти 43, 47): база ПДВ не нижче ціни придбання (ПН з типом причини 15),
 * справа зупиненої ПН — строки, перевірка дат, стан ПН за рішенням.
 * Запуск: node --test modules/accountingUA/tests/uaC-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

let costs = [];
const pool = {
	async query(sql) {
		if (/orders_items/.test(sql)) return [[{ id: 1, name: "Кава", quantity: "2", id_product: 10, hs_code: "0901 21" }, { id: 2, name: "Чай", quantity: "1", id_product: 11, hs_code: "0902" }]];
		if (/inventory_valuation/.test(sql)) return [costs];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/catalog\/products\/units$/.test(req)) return { nationalFor: async () => new Map([[10, { national_name: "кг", national_code: "0301" }]]) };
	if (/catalog\/products\/languages$/.test(req)) return { active: async () => [{ id: 1, iso: "uk" }] };
	return orig.call(this, req, parent, ...rest);
};
const vat = require("../controllers/vat");
const block = require("../controllers/vatblock");

const sale = [
	{ line_key: "i1", rate: "STD", base: "300", amount: "60" },
	{ line_key: "i2", rate: "STD", base: "100", amount: "20" },
];

test("ціна придбання вища за ціну постачання — ПН на перевищення за товаром, коди з картки", async () => {
	costs = [{ id_product: 10, cost: "380" }, { id_product: 11, cost: "90" }];
	const r = await vat._build.minBaseExcess(5, sale);
	assert.strictEqual(r.sums.base_20, "80");
	assert.strictEqual(r.sums.vat_20, "16");
	assert.strictEqual(r.lines.length, 1, "чай продано дорожче за ціну придбання");
	assert.deepStrictEqual([r.lines[0].qty, r.lines[0].price, r.lines[0].uktzed, r.lines[0].unit_code], ["2", "40", "090121", "0301"]);
});

test("без перевищення, без оцінки запасів або ставка 0 — ПН на перевищення немає", async () => {
	costs = [{ id_product: 10, cost: "300" }];
	assert.strictEqual(await vat._build.minBaseExcess(5, sale), null);
	costs = [];
	assert.strictEqual(await vat._build.minBaseExcess(5, sale), null);
	costs = [{ id_product: 10, cost: "999" }];
	assert.strictEqual(await vat._build.minBaseExcess(5, [{ line_key: "i1", rate: "ZERO", base: "300", amount: "0" }]), null);
});

test("зупинена ПН: строки — 365 днів, 5 і 10 робочих днів (без вихідних)", () => {
	const { addWorkdays, terms } = block._test;
	assert.strictEqual(addWorkdays("2026-03-06", 5), "2026-03-13", "п'ятниця + 5 робочих");
	const t = terms({ date_blocked: "2026-03-02", explanation_date: "2026-03-10", decision: "refused", decision_date: "2026-03-16", appeal: "administrative", appeal_date: "2026-03-20" });
	assert.deepStrictEqual(t, { explain_by: "2027-03-02", decision_by: "2026-03-17", appeal_by: "2026-03-30", appeal_decision_by: "2026-04-03" });
});

test("зупинена ПН: перевірка дат і стан ПН за рішенням і скаргою", () => {
	const { clean, statusOf } = block._test;
	assert.throws(() => clean({}), /e.block_date/);
	assert.throws(() => clean({ date_blocked: "2026-03-02", explanation_date: "2026-03-01" }), /e.block_order/);
	assert.throws(() => clean({ date_blocked: "2026-03-02", decision: "refused" }), /e.block_decision_date/);
	assert.throws(() => clean({ date_blocked: "2026-03-02", appeal: "court", appeal_date: "2026-03-05" }), /e.block_appeal/);
	const ok = clean({ date_blocked: "2026-03-02", decision: "refused", decision_date: "2026-03-10", appeal: "administrative", appeal_date: "2026-03-12", documents: [{ name: "Договір", date: "2026-01-01" }, { name: "" }] });
	assert.deepStrictEqual(JSON.parse(ok.documents), [{ name: "Договір", date: "2026-01-01" }]);
	assert.strictEqual(statusOf(ok), "rejected");
	assert.strictEqual(statusOf({ ...ok, appeal_result: "satisfied" }), "registered");
	assert.strictEqual(statusOf({ decision: "pending", appeal: "none" }), "blocked");
	assert.strictEqual(statusOf({ decision: "registered", appeal: "none" }), "registered");
});
