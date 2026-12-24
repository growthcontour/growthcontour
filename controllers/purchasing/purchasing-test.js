"use strict";
/** Тести без бази: порівняння пропозицій, групування замовлень, бюджет. Запуск: node --test controllers/purchasing/purchasing-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/helpers\/security$/.test(req)) return { isEmail: () => true };
	return orig.call(this, req, ...rest);
};
const { D } = require("../../helpers/money");
const { compare, basePrice } = require("./rfq")._test;
const { budgetMath } = require("./requisitions")._test;
const { groupOrders } = require("./common");
const { diffLine } = require("./discrepancies")._test;
const { matchMath } = require("./bills")._test;
const { score, metrics } = require("./rating")._test;

const items = [{ id: 1, qty: "10" }, { id: 2, qty: "4" }];
const sup = (id, quotes, o) => ({ id, status: "quoted", vat_rate: "0", prices_with_vat: false, delivery_cost: null, quotes: Object.fromEntries(Object.entries(quotes).map(([k, v]) => [k, Array.isArray(v) ? { price: v[0], qty_available: v[1] } : { price: v, qty_available: null }])), ...o });

test("основа ПДВ: з ПДВ і без ПДВ порівнюються однаково", () => {
	const s = { vat_rate: "20", prices_with_vat: true };
	assert.strictEqual(basePrice("120", s, false).toString(), "100");
	assert.strictEqual(basePrice("120", s, true).toString(), "120");
	assert.strictEqual(basePrice("100", { vat_rate: "20", prices_with_vat: false }, true).toString(), "120");
});
test("валюта, доставка, найкраща ціна, найдешевша повна пропозиція, поєднання", () => {
	const r = compare({ items, withVat: false, rates: { a: D(1), b: D(50) }, suppliers: [sup("a", { 1: "100", 2: "200" }, { delivery_cost: "100" }), sup("b", { 1: "1.8", 2: "5" })] });
	assert.strictEqual(r.items[1].best, "b");
	assert.strictEqual(r.items[2].best, "a");
	assert.strictEqual(r.suppliers.a.total.toString(), "1900");
	assert.strictEqual(r.suppliers.b.total.toString(), "1900");
	assert.strictEqual(r.bestFull, "a");
	assert.strictEqual(r.mix.total.toString(), "1800");
});
test("неповна кількість і відсутня ціна: пропозиція не повна", () => {
	const r = compare({ items, withVat: false, rates: { a: D(1), b: D(1), c: D(1) }, suppliers: [sup("a", { 1: ["50", "3"], 2: "10" }), sup("b", { 1: "90" }), sup("c", { 1: "1", 2: "1" }, { status: "declined" })] });
	assert.strictEqual(r.suppliers.a.full, false);
	assert.strictEqual(r.suppliers.a.goods.toString(), "190");
	assert.strictEqual(r.bestFull, null);
	assert.deepStrictEqual(r.mix, { total: r.mix.total, suppliers: ["b", "a"] });
	assert.strictEqual(r.mix.total.toString(), "940");
	assert.strictEqual(r.suppliers.c, undefined);
});
test("замовлення: постачальник × валюта, однакові товари складаються", () => {
	const l = (o) => ({ id_product: 1, id_variant: 0, qty: D(2), price: "10", currency: "UAH", id_supplier: 1, expected: null, links: [], ...o });
	const g = groupOrders([l({ links: [{ id_item: 5, qty: 2 }] }), l({ qty: D(3), price: "20", expected: "2027-01-02" }), l({ currency: "EUR" }), l({ id_product: 2, price: null })]);
	assert.strictEqual(g.length, 2);
	assert.deepStrictEqual(g[0].items.map((i) => [i.id_product, i.qty, i.price]), [[1, "5", "16"], [2, "2", null]]);
	assert.strictEqual(g[0].expected, "2027-01-02");
	assert.strictEqual(g[0].links.length, 1);
});
test("бюджет: вільно і перевищення", () => {
	const b = budgetMath({ planned: "1000", fact: "300", reserved: "200", amount: "600" });
	assert.strictEqual(b.free.toString(), "500");
	assert.strictEqual(b.over.toString(), "100");
	assert.ok(budgetMath({ planned: "1000", fact: "0", reserved: "0", amount: "1000" }).over.isZero());
});

const diff = (x, t) => diffLine({ order: "10", received: "0", price_order: "100", price: null, doc: null, rejected: 0, ...x }, t).map((d) => `${d.kind}:${d.qty}`);
test("розбіжності: брак, надлишок, нестача за накладною, ціна з допуском", () => {
	assert.deepStrictEqual(diff({ qty: 10 }), []);
	assert.deepStrictEqual(diff({ qty: 8, rejected: 2 }), ["quality:2"]);
	assert.deepStrictEqual(diff({ qty: 12 }), ["over:2"]);
	assert.deepStrictEqual(diff({ qty: 4, received: "8" }), ["over:2"]);
	assert.deepStrictEqual(diff({ qty: 7, rejected: 1, doc: 10 }), ["short:2", "quality:1"]);
	assert.deepStrictEqual(diff({ qty: 10, price: "102" }), ["price:10"]);
	assert.deepStrictEqual(diff({ qty: 10, price: "102" }, 2), []);
	assert.deepStrictEqual(diff({ qty: 0, rejected: 3, price: "150" }), ["quality:3"]);
});
test("звірка: замовлено × прийнято × рахунки", () => {
	const m = matchMath({ ordered: "1000", received: "600", billed: "1040", tolerance: 5 });
	assert.ok(m.over_order.isZero());
	assert.strictEqual(m.over_received.toString(), "440");
	assert.strictEqual(matchMath({ ordered: "1000", received: "0", billed: "1060", tolerance: 5 }).over_order.toString(), "60");
	assert.strictEqual(matchMath({ ordered: "1000", received: "900", billed: "500", tolerance: 0 }).not_billed.toString(), "400");
});
test("рейтинг: вчасність, якість, ціна, повнота, ваги", () => {
	const m = metrics({
		today: "2026-12-23",
		orders: [
			{ id: 1, expected: "2026-12-10", status: "received", items: [{ id: 1, qty: "10", received: "8", price: "100" }] },
			{ id: 2, expected: "2027-01-10", status: "sent", items: [{ id: 2, qty: "50", received: "0", price: "1" }] },
		],
		moves: [{ id_po: 1, item: 1, date: "2026-12-09", qty: "5" }, { id_po: 1, item: 1, date: "2026-12-14", qty: "3" }],
		diffs: [{ id_po: 1, kind: "quality", qty: "2" }, { id_po: 1, kind: "price", qty: "4", price_order: "100", price_fact: "120" }],
	});
	assert.deepStrictEqual(m, { time: 50, quality: 80, price: 90, complete: 80, late_avg: 4, late_orders: 1 });
	assert.strictEqual(score(m, { time: 40, quality: 30, price: 20, complete: 10 }), 70);
	assert.strictEqual(score({ time: null, quality: 80, price: null, complete: null }, { time: 40, quality: 30, price: 20, complete: 10 }), 80);
	assert.strictEqual(score({ time: null, quality: null, price: null, complete: null }, { time: 1 }), null);
});
