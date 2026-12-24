"use strict";
/**
 * Тест етапу D4 без бази: мінімальна ціна в ручному замовленні — режими off / warn / block, курс валюти замовлення,
 * товари без мінімальної ціни і вільні рядки без товару.
 * Запуск: node --test controllers/catalog/products/min-price-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

let mode = "warn";
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql, args) => [[{ id: 1, min_price: "100.0000" }, { id: 2, min_price: "40.0000" }].filter((r) => args[0].includes(r.id))] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/\/settings$/.test(req) && /catalog\/products/.test(parent.filename)) return { get: async () => ({ min_price_control: mode }) };
	return orig.call(this, req, parent, ...rest);
};
const mp = require("./min-price");

test("нижче мінімальної — у переліку, з мінімумом у валюті замовлення", async () => {
	const r = await mp.check(
		[
			{ name: "A", unit_price: 99.99, id_product: 1 },
			{ name: "B", unit_price: 40, id_product: 2 },
			{ name: "Вільний рядок", unit_price: 1, id_product: null },
			{ name: "C", unit_price: 1, id_product: 3 },
		],
		1
	);
	assert.strictEqual(r.mode, "warn");
	assert.deepStrictEqual(r.below, [{ name: "A", price: 99.99, min: 100 }]);
});

test("валюта замовлення: ціна × курс порівнюється з мінімальною в базовій", async () => {
	mode = "block";
	// 1 EUR = 45 базових: мінімум 100 базових = 2.22 EUR
	let r = await mp.check([{ name: "A", unit_price: 2.2, id_product: 1 }], 45);
	assert.deepStrictEqual(r.below, [{ name: "A", price: 2.2, min: 2.22 }]);
	assert.strictEqual(r.mode, "block");
	r = await mp.check([{ name: "A", unit_price: 2.23, id_product: 1 }], 45);
	assert.deepStrictEqual(r.below, []);
});

test("контроль вимкнено — без перевірки", async () => {
	mode = "off";
	const r = await mp.check([{ name: "A", unit_price: 1, id_product: 1 }], 1);
	assert.deepStrictEqual(r, { mode: "off", below: [] });
});
