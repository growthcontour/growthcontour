"use strict";
/**
 * Перенесення збитків великого платника податку на прибуток (пп. 140.4.4 ПКУ) без бази.
 * Запуск: node --test modules/accountingUA/tests/loss-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const modes = {};
const filed = {};
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req))
		return {
			query: async (sql, p) => {
				if (/SELECT large, loss_open/.test(sql)) return [[modes[p[1]]].filter(Boolean)];
				if (/SELECT data FROM/.test(sql)) return [[filed[p[1]]].filter(Boolean)];
				return [[]];
			},
		};
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const profit = require("../controllers/profit");
const report = (object, used) => ({ data: { rows: [], sums: { object }, marks: { ri: { rows: used ? [{ field: "R0324G3", value: used }] : [] } } } });
const carry = async (y) => (await profit.lossCarry({ id: 1 }, y)).toFixed(2);

test("половина непогашеної суми; до 10 % прибутку — уся", () => {
	assert.strictEqual(profit.largeLoss("1000", "5000").toFixed(2), "500.00");
	assert.strictEqual(profit.largeLoss("1000", "10000").toFixed(2), "1000.00");
	assert.strictEqual(profit.largeLoss("1000", "-10").toFixed(2), "500.00");
});
test("залишок: невикористана половина і новий збиток; введена сума важливіша", async () => {
	filed[2025] = report("-1000");
	assert.strictEqual(await carry(2026), "1000.00");
	// 2026: великий платник, враховано 500 з 1000, прибуток — лишилось 500
	modes[2026] = { large: 1, loss_open: null };
	filed[2026] = report("300", "500");
	assert.strictEqual(await carry(2027), "500.00");
	// 2026 збитковий: 500 невикористаних і від'ємний об'єкт 700
	filed[2026] = report("-700", "500");
	assert.strictEqual(await carry(2027), "1200.00");
	modes[2027] = { large: 1, loss_open: "42.50" };
	assert.strictEqual(await carry(2027), "42.50");
	// Звичайний платник — лише рядок 04 минулого року
	modes[2026] = { large: 0, loss_open: null };
	delete modes[2027];
	assert.strictEqual(await carry(2027), "700.00");
});
