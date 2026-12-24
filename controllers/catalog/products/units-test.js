"use strict";

/**
 * Тести одиниць виміру без бази (npm test): альтернативні одиниці товару (коефіцієнт, дублікати, одна одиниця
 * закупівлі), коефіцієнт одиниці рядка, національні коди для документів.
 * Запуск: node --test controllers/catalog/products/units-test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const db = { handlers: [] };
const route = (sql, params) => {
	for (const [re, fn] of db.handlers) if (re.test(sql)) return fn(sql, params);
	return [[]];
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql, p) => route(sql, p) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const units = require("./units");
const UNITS = [
	{ id: 1, code: "pcs", un_code: "H87", decimals: 0, is_system: 1, active: 1, sort: 10 },
	{ id: 2, code: "box", un_code: "BX", decimals: 0, is_system: 1, active: 1, sort: 20 },
	{ id: 3, code: "pack", un_code: "PK", decimals: 0, is_system: 1, active: 1, sort: 30 },
];
const base = [
	[/SELECT id FROM `t_products_units` LIMIT 1/, () => [[{ id: 1 }]]],
	[/SELECT \* FROM `t_products_units` ORDER BY/, () => [UNITS]],
	[/FROM `t_products_units_lang`/, () => [[{ id_unit: 1, id_lang: 1, name: "Штука", symbol: "шт" }, { id_unit: 2, id_lang: 1, name: "Коробка", symbol: "кор." }]]],
	[/FROM `t_products_units_codes`/, () => [[{ id_unit: 1, country: "UA", code: "2009", name: "шт" }]]],
];

test("альтернативні одиниці: коефіцієнт, базова, дублікати, одна одиниця закупівлі", async () => {
	db.handlers = base;
	units.invalidate();
	const ok = await units.cleanAlternatives(1, [{ id_unit: 2, factor: "12", barcode: "4820000000017", is_purchase: true }, { id_unit: 3, factor: "0,5" }]);
	assert.equal(ok.errors.length, 0);
	assert.equal(ok.items[0].factor, "12");
	assert.equal(ok.items[1].factor, "0.5", "кома як роздільник");
	assert.equal(ok.items[0].is_purchase, 1);
	const bad = await units.cleanAlternatives(1, [{ id_unit: 1, factor: "2" }, { id_unit: 2, factor: "0" }, { id_unit: 3, factor: "2" }, { id_unit: 3, factor: "3" }, { id_unit: 99, factor: "1" }]);
	assert.deepEqual(bad.errors.map((e) => e.message), ["catalog.units.e.alt_base", "catalog.units.e.factor", "catalog.units.e.alt_dup", "catalog.units.e.not_found"]);
	const two = await units.cleanAlternatives(1, [{ id_unit: 2, factor: "12", is_purchase: true }, { id_unit: 3, factor: "6", is_purchase: true }]);
	assert.deepEqual(two.errors.map((e) => e.message), ["catalog.units.e.purchase_one"]);
});

test("коефіцієнт одиниці рядка: базова — 1, альтернативна — з товару, чужа — помилка", async () => {
	db.handlers = [...base, [/SELECT id_unit FROM `t_products` WHERE id = \?/, () => [[{ id_unit: null }]]], [/SELECT factor FROM `t_products_units_alt`/, (s, p) => [[p[1] === 2 ? { factor: "12.000000" } : null]]]];
	units.invalidate();
	assert.equal(await units.factorOf(5, null), "1");
	assert.equal(await units.factorOf(5, 1), "1", "без базової в товарі — штука");
	assert.equal(await units.factorOf(5, 2), "12.000000");
	await assert.rejects(units.factorOf(5, 3), (e) => e.errors[0].message === "catalog.units.e.not_product_unit");
});

test("національні коди для документів: базова одиниця товару, код країни, назва мовою", async () => {
	db.handlers = [...base, [/SELECT id, id_unit FROM `t_products` WHERE id IN/, () => [[{ id: 7, id_unit: null }, { id: 8, id_unit: 2 }]]]];
	units.invalidate();
	const m = await units.nationalFor([7, 8], "UA", 1);
	assert.deepEqual([m.get(7).national_code, m.get(7).national_name, m.get(7).symbol], ["2009", "шт", "шт"]);
	assert.deepEqual([m.get(8).national_code, m.get(8).symbol], ["", "кор."], "без коду країни — порожній, перевірка ПН це покаже");
});
