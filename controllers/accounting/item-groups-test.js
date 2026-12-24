"use strict";
/**
 * Тести без бази: рахунки за групами номенклатури, розподіл сум, переоцінка запасів, правила з повтором рядка (each).
 * Запуск: node --test controllers/accounting/item-groups-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const db = { q: [], writes: [] };
async function query(sql, p) {
	const s = sql.replace(/\s+/g, " ").trim();
	if (/^(INSERT|DELETE|UPDATE)/.test(s)) return db.writes.push([s, p]) && [{ affectedRows: 1 }];
	for (const [re, rows] of db.q) if (re.test(s)) return [typeof rows === "function" ? rows(p) : rows];
	return [[]];
}
const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query, getConnection: async () => conn };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	if (req === "./charts") return { ready: async () => {} };
	if (req === "./policies") return { resolver: async () => () => ({ inventory: { method: db.method || "average", allocation: "value" } }) };
	if (req === "./params") return { evaluate: (src, vars) => require("../../helpers/formula").evaluate(src, vars, { date: "2026-01-01", param: async () => undefined }) };
	return orig.call(this, req, parent, ...rest);
};
const ig = require("./item-groups");
const inventory = require("./inventory");
const posting = require("./posting");

test("розподіл: сума частин точно дорівнює підсумку", () => {
	assert.deepEqual(ig.allocate("100", ["1", "1", "1"]), ["33.3334", "33.3333", "33.3333"]);
	assert.deepEqual(ig.allocate("10", ["0", "0"]), ["5", "5"]);
	assert.deepEqual(ig.allocate("10", ["3", "1"]), ["7.5", "2.5"]);
	assert.deepEqual(ig.allocate("5", []), []);
});

test("група: товар, головна категорія, батьківська; цикл категорій не зависає", () => {
	const links = { product: new Map([[1, 10]]), category: new Map([[5, 20]]) };
	const parents = new Map([[7, 6], [6, 5], [8, 9], [9, 8]]);
	assert.equal(ig.groupOf({ id: 1, id_category_main: 5 }, links, parents), 10);
	assert.equal(ig.groupOf({ id: 2, id_category_main: 7 }, links, parents), 20);
	assert.equal(ig.groupOf({ id: 3, id_category_main: 8 }, links, parents), null);
});

test("суми за рахунками: група має перевагу над типом номенклатури, без обох — рахунок правила", async () => {
	db.q = [
		[/FROM `t_accounting_ledgers` l JOIN/, [{ id_chart: 1, code: "x" }]],
		[/SELECT id, id_category_main, accounting_type/, [{ id: 1, id_category_main: 5, accounting_type: "material" }, { id: 2, id_category_main: null, accounting_type: "material" }, { id: 3, id_category_main: null, accounting_type: "goods" }]],
		[/SELECT object_type, id_object, id_group/, [{ object_type: "category", id_object: 5, id_group: 9 }]],
		[/SELECT id, id_parent/, [{ id: 5, id_parent: null }]],
		[/SELECT id_group, role, account/, [{ id_group: 9, role: "stock", account: "26" }]],
	];
	ig.registerDefaults("x", { material: { stock: "201", cogs: "943", revenue: "712" } });
	const r = await ig.spread(1, [{ id_product: 1, w: "2" }, { id_product: 2, w: "1" }, { id_product: 3, w: "1" }], { amount: "100" });
	assert.deepEqual(r.map((x) => [x.acc_stock, x.acc_cogs, x.amount]), [["", "", "25"], ["201", "943", "25"], ["26", "943", "50"]]);
	assert.deepEqual(await ig.spread(1, [], { amount: "7" }).then((x) => x.map((y) => [y.acc_stock, y.amount])), [["", "7"]]);
	assert.deepEqual(await ig.spread(1, [{ id_product: 1, w: "1" }], { amount: "0" }), []);
});

test("правило: рядок повторюється для кожного елемента; невідомий список — помилка", async () => {
	const rule = { code: "r", condition: "", lines: [{ dt: "= line.a != '' ? line.a : '902'", ct: "281", amount: "line.amount", each: "order.cogs_by" }] };
	const vars = { order: { cogs_by: [{ a: "", amount: "5" }, { a: "901", amount: "3" }, { a: "", amount: "0" }] } };
	const lines = await posting.evalRule(rule, { date: "2026-01-01", vars });
	assert.deepEqual(lines.map((l) => [l.dt, l.ct, l.amount]), [["902", "281", "5"], ["901", "281", "3"]]);
	await assert.rejects(posting.evalRule(rule, { date: "2026-01-01", vars: { order: {} } }), /not a list/);
});

const move = (id, x) => ({ id, id_warehouse: 1, type: "receipt", qty: "10", cost_price: "10", ref_type: "stock_document", ref_id: id, comment: "", date_add: `2026-01-0${id} 10:00:00`, id_organization: 1, ...x });
async function value(moves, posted, method) {
	db.method = method;
	db.writes = [];
	db.q = [
		[/FROM `t_products_stock_movements` m JOIN/, moves],
		[/SELECT id FROM `t_organizations`/, [{ id: 1 }]],
		[/SELECT id FROM `t_products_stock_documents` WHERE id IN/, posted.map((id) => ({ id }))],
		[/FROM `t_products` WHERE id/, [{ cost: null }]],
	];
	await inventory.valueItem(1, 0);
	return db.writes.find(([s]) => /INSERT INTO `t_inventory_valuation`/.test(s))[1][0].map((r) => [r[5], r[9], r[10], r[11], r[13]]);
}
test("уцінка: вартість залишку змінюється без кількості, наступний продаж — за новою ціною", async () => {
	const moves = [move(1, {}), move(2, { type: "revaluation", qty: "0", cost_price: "7" }), move(3, { type: "sale", qty: "-4", cost_price: null, ref_type: "order" })];
	for (const m of ["average", "fifo"]) assert.deepEqual(await value(moves, [2], m), [["receipt", "10", "10", "100", "100"], ["revaluation", "0", "7", "-30", "70"], ["sale", "-4", "7", "-28", "42"]]);
	// Скасований документ переоцінки не враховується
	assert.deepEqual((await value(moves, [], "average")).map((r) => r[0]), ["receipt", "sale"]);
});
test("уцінка FIFO: партії змінюються пропорційно", async () => {
	const moves = [move(1, { cost_price: "10" }), move(2, { cost_price: "20" }), move(3, { type: "revaluation", qty: "0", cost_price: "12" }), move(4, { type: "sale", qty: "-10", cost_price: null, ref_type: "order" })];
	const r = await value(moves, [3], "fifo");
	assert.deepEqual(r[2], ["revaluation", "0", "12", "-60", "240"]);
	assert.deepEqual(r[3], ["sale", "-10", "8", "-80", "160"]);
});
