"use strict";
/**
 * Тести без бази (пункти 42, 49): касовий метод — ПН на кожну оплату, розподіл оплат постачальнику на вхідні ПН;
 * СЕА ПДВ — реєстраційна сума.
 * Запуск: node --test modules/accountingUA/tests/uaD-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const db = { invs: [], pays: [] };
const pool = {
	async query(sql) {
		if (/FROM `t_modules_accountingua_vat_invoices` WHERE id_organization = \? AND direction = 'in' AND kind = 'pn' AND status = 'registered' AND id_supplier/.test(sql)) return [db.invs];
		if (/money_operations/.test(sql)) return [db.pays];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const vatin = require("../controllers/vatin");
const sea = require("../controllers/vatsea");
const vat = require("../controllers/vat");

test("касовий метод: оплати постачальнику розподіляються на вхідні ПН за датою (FIFO), частки", async () => {
	db.invs = [{ id: 1, date: "2026-03-01", total: "1200" }, { id: 2, date: "2026-03-05", total: "600" }];
	db.pays = [{ op_date: "2026-03-10", amount: "1000" }, { op_date: "2026-04-02", amount: "500" }];
	const a = await vatin.cashAllocation(1, 7);
	assert.deepStrictEqual(a.get(1).map((p) => [p.date, p.share.round(4).toString()]), [["2026-03-10", "0.8333"], ["2026-04-02", "0.1667"]]);
	assert.deepStrictEqual(a.get(2).map((p) => [p.date, p.share.round(4).toString()]), [["2026-04-02", "0.5"]]);
	const calc = vatin._test.scaleCalc({ lines: [{ key: "std", taxes: [{ id_tax: 1, id_rate: 11, base: "1000", amount: "200", rate_value: "20" }] }] }, "0.5");
	assert.deepStrictEqual([calc.lines[0].taxes[0].base, calc.lines[0].taxes[0].amount], ["500", "100"]);
});

test("касовий метод: рядки ПН на частку оплати — кількість та сама, база й ПДВ частка", () => {
	const l = vat._build.scaleLines([{ name: "Товар", qty: "2", price: "500", base: "1000", vat: "200", rate: "STD" }], "0.25");
	assert.deepStrictEqual([l[0].qty, l[0].base, l[0].vat, l[0].price], ["2", "250", "50", "125"]);
});

test("СЕА ПДВ: реєстраційна сума за складовими", () => {
	const lim = sea._test.limitOf({ opening: "1000", input: "5000", customs: "300", topup: "2000", output: "7200", refund: "0", adjustment: "-100" });
	assert.strictEqual(lim.toString(), "1000");
});
