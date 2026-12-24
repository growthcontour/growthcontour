"use strict";
/**
 * Тести без бази: кроки закриття "stock" і "inventory" (звірка, коригування собівартості), собівартість повернень замовлення.
 * Запуск: node --test controllers/accounting/closing-stock-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../helpers/money");
const cs = require("./closing-stock");
const { splitReturns } = require("./inventory");

const doc = (key, value, ledger, x = {}) => ({ key, value: String(value), value_all: String(value), ledger: String(ledger), ledger_all: String(ledger), lines: 1, moves: 1, adjust: false, ...x });

test("кількості: заборонений політикою мінус — помилка, решта — попередження, чисто — виконано", () => {
	const none = { n: 0, rows: [] };
	const base = { negative: none, mismatch: none, batches: none, expired: none, drafts: none, transit: none };
	assert.equal(cs.stockResult(base, true).status, "ok");
	assert.equal(cs.stockResult({ ...base, negative: { n: 2, rows: [] } }, true).status, "error");
	assert.equal(cs.stockResult({ ...base, negative: { n: 2, rows: [] } }, false).status, "warn");
	const r = cs.stockResult({ ...base, expired: { n: 3, rows: [] } }, true);
	assert.deepEqual([r.status, r.vars.expired, r.details], ["warn", 3, true]);
});

test("звірка: причини різниць розділені, коригуються лише копійки й вартість, знята оцінкою", () => {
	const docs = [
		doc("stock_doc:1", "100.0033", "100"),
		doc("stock_doc:2", "50", "0", { lines: 0, ledger_all: "0" }),
		doc("stock_doc:3", "70", "0", { lines: 0, ledger_all: "70" }),
		doc("manual:9", "0", "25", { moves: 0 }),
		doc("order:5", "-30", "-20"),
	];
	const stores = [{ id: 1, moved: "190.0033", value: "193.0033" }];
	const r = cs.reconcile(docs, stores);
	assert.deepEqual(Object.fromEntries(Object.entries(r.causes).map(([k, v]) => [k, v.map((x) => x.key)])), { timing: ["stock_doc:3"], unposted: ["stock_doc:2"], manual: ["manual:9"], different: ["order:5"] });
	// Оцінка на 3 більша за суму рухів: книгу треба збільшити
	assert.equal(r.adjust.toString(), "3");
	// Після коригування нового не потрібно
	const again = cs.reconcile([...docs, { ...doc("stock_cost_diff:202601", "0", "3"), adjust: true }], stores);
	assert.ok(again.adjust.isZero());
});

test("коригування: суми за складами, разом — рівно adjust; накопичене враховується", () => {
	let x = 7;
	const rnd = (n) => ((x = (x * 1103515245 + 12345) % 2147483648), Math.floor((x / 2147483648) * n));
	for (let i = 0; i < 200; i++) {
		const stores = [1, 2, 3].map((id) => ({ id, moved: D(rnd(1e7)).div(10000).toString(), value: D(rnd(1e7)).div(10000).toString() }));
		const accounts = [{ code: "1310", id_warehouse: 1, tracked: true, amount: "500" }, { code: "1320", id_warehouse: 1, tracked: true, amount: "10" }, { code: "1310", id_warehouse: 2, tracked: true, amount: "40" }, { code: "1340", id_warehouse: 0, tracked: false, amount: "5" }];
		const posted = i % 2 ? [{ code: "1310", id_warehouse: 2, tracked: true, amount: "12.35" }] : [];
		const rounding = D(rnd(400) - 200).div(10000);
		const docs = [doc("a:1", "0", rounding.toString(), { lines: 9 }), ...posted.map((p) => ({ ...doc("stock_cost_diff:1", "0", p.amount), adjust: true }))];
		const r = cs.reconcile(docs, stores);
		const lines = cs.adjustLines(stores, r.rounding, posted, accounts, "6090");
		const net = lines.reduce((a, l) => (l.ct === "6090" ? a.plus(l.amount) : a.minus(l.amount)), D(0));
		assert.equal(net.toString(), r.adjust.trim ? r.adjust.toString() : String(r.adjust), `case ${i}`);
		for (const l of lines) {
			assert.ok(D(l.amount).sign() > 0);
			const code = l.dt === "6090" ? l.ct : l.dt;
			const dims = l.dt === "6090" ? l.ct_dims : l.dt_dims;
			assert.equal(!!dims.warehouse, code !== "1340");
		}
	}
	assert.deepEqual(cs.adjustLines([{ id: 1, moved: "1", value: "2" }], "0", [], [], "6090"), []);
});

test("повернення замовлення: собівартість ділиться між продажем і документами повернення", () => {
	const mv = (type, qty, amount, x = {}) => ({ id_product: 1, id_variant: 0, id_warehouse: 1, type, qty: String(qty), amount: String(amount), ...x });
	const vs = [mv("sale", -10, -100), mv("return", 3, 30), mv("return", 2, 20), mv("sale", -1, -7, { id_product: 2 })];
	const r = splitReturns(vs, [{ id: 1, items: [{ id_product: 1, id_variant: 0, qty: 4 }] }, { id: 2, items: [] }]);
	const total = (l) => l.reduce((a, x) => a.plus(x.w), D(0)).toString();
	// 5 повернено на склад, документ повернення — на 4; ще 1 зменшує сам продаж
	assert.equal(total(r.refunds.get(1)), "40");
	assert.equal(total(r.refunds.get(2)), "0");
	assert.equal(total(r.sale), "97");
	// Різниця продажу й повернень дорівнює сумі оцінених рухів
	assert.equal(D(total(r.sale)).minus(total(r.refunds.get(1))).toString(), D(100).minus(50).plus(7).toString());
});
