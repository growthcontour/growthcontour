"use strict";
/**
 * Тести без бази (пункт 52): проведення виданих ПН / РК (дата впливу, вид), звірка регістру з накладними за причинами,
 * повернення авансу до відвантаження.
 * Запуск: node --test modules/accountingUA/tests/uaF-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const db = { inv: null, inserted: [], queued: [], dropped: [] };
const pool = {
	async query(sql, p) {
		if (/FROM `t_tax_taxes` t JOIN `t_tax_rates`/.test(sql)) return [[{ id_tax: 1, id_rate: 11, code: "STD" }]];
		if (/SELECT \* FROM `t_modules_accountingua_vat_invoices` WHERE id = \?/.test(sql)) return [[db.inv].filter(Boolean)];
		if (/SELECT DISTINCT p\.id_order/.test(sql)) return [[{ id_order: 5 }]];
		if (/SELECT id, reference, id_client/.test(sql)) return [[{ id: 5, reference: "A-5", id_client: 1, id_client_org: null, deleted_at: null, is_canceled: 1 }]];
		if (/FROM `t_orders_payments` WHERE id_order/.test(sql)) return [[{ id: 1, d: "2026-03-10", amount: "600" }]];
		if (/FROM `t_orders_refunds` WHERE id_order/.test(sql)) return [[{ id: 9, d: "2026-03-12", amount: "120" }, { id: 10, d: "2026-03-20", amount: "900" }]];
		if (/SELECT id, direction, source_type FROM/.test(sql)) return db.dropped.push([sql, p]) && [[]];
		if (/MAX\(CAST\(number/.test(sql)) return [[{ n: db.inserted.length }]];
		if (/^INSERT INTO/.test(sql.trim())) return db.inserted.push(p[0]) && [{ insertId: 100 + db.inserted.length }];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/posting$/.test(req)) return { enqueue: async (q, s, id) => db.queued.push([s, id]), registerProvider() {} };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async () => undefined };
	return orig.call(this, req, parent, ...rest);
};
const vatout = require("../controllers/vatout");
const vat = require("../controllers/vat");

const inv = (x) => ({ id: 7, id_organization: 2, direction: "out", kind: "pn", number: "15", date: "2026-03-10", party_name: "ТОВ Покупець", party_ipn: "123456789012", status: "draft", source_type: "order", source_id: 5, source_part: "full", base_20: "1000", vat_20: "200", vat: "200", total: "1200", buyer_registers: 0, ...x });

test("проведення ПН: з першої події, без реєстрації; у регістр замовлення повторно не пишеться", async () => {
	db.inv = inv();
	const d = await vatout.load(7);
	assert.deepStrictEqual(d.map((x) => [x.doc_type, x.ref, x.date, x.vars.doc.flow, x.vars.doc.sign, x.tax]), [["vat_out", "7", "2026-03-10", "sale", 1, null]]);
	db.inv = inv({ status: "cancelled" });
	assert.deepStrictEqual(await vatout.load(7), []);
	db.inv = inv({ source_type: "comp" });
	assert.deepStrictEqual(await vatout.load(7), []);
});

test("РК на зменшення: до реєстрації проведення немає, після — на дату впливу", async () => {
	const rk = { kind: "rk", vat: "-40", vat_20: "-40", base_20: "-200", total: "-240", source_type: "order_refund" };
	db.inv = inv({ ...rk, status: "sent" });
	assert.deepStrictEqual(await vatout.load(7), []);
	db.inv = inv({ ...rk, status: "registered", reg_date: "2026-03-25" });
	assert.deepStrictEqual((await vatout.load(7)).map((x) => [x.date, x.vars.doc.sign, x.vars.doc.vat]), [["2026-03-10", -1, "40"]]);
	db.inv = inv({ ...rk, status: "registered", reg_date: "2026-05-02" });
	assert.strictEqual((await vatout.load(7))[0].date, "2026-05-02");
});

test("перевищення ціни, послуги нерезидента і ручна ПН: свій вид і рядки регістру", async () => {
	db.inv = inv({ source_part: "min" });
	let d = await vatout.load(7);
	assert.deepStrictEqual([d[0].vars.doc.flow, d[0].tax.direction], ["excess", "output"]);
	db.inv = inv({ source_type: "manual", source_part: "" });
	d = await vatout.load(7);
	assert.deepStrictEqual([d[0].vars.doc.flow, d[0].tax.direction], ["sale", "output"]);
	db.inv = inv({ source_type: "manual", source_part: "", party_ipn: "500000000000", status: "registered", reg_date: "2026-04-20" });
	d = await vatout.load(7);
	assert.deepStrictEqual(d.map((x) => [x.ref, x.date, x.vars.doc.flow, x.tax.direction]), [["7", "2026-03-10", "nonresident", "output"], ["7:credit", "2026-04-20", "nonresident_credit", "input"]]);
});

test("звірка: регістр і накладні сходяться через аванси, продажі без ПН і незареєстровані РК", () => {
	const reg = [
		{ order: 1, date: "2026-03-05", vat: "100" }, // ПН у лютому (аванс)
		{ order: 2, date: "2026-03-10", vat: "200" }, // без ПН
		{ order: 3, date: "2026-03-11", vat: "300" },
		{ order: 3, date: "2026-03-20", vat: "-60" }, // РК не зареєстрований
		{ order: 5, date: "2026-03-12", vat: "10.02" }, // заокруглення
		{ order: 6, date: "2026-02-20", vat: "80" }, // ПН не було в лютому, складена в березні
	];
	const docs = [
		{ orders: [1], date: "2026-02-15", effective: "2026-02-15", vat: "100" },
		{ orders: [3], date: "2026-03-11", effective: "2026-03-11", vat: "300" },
		{ orders: [3], date: "2026-03-20", effective: null, vat: "-60" },
		{ orders: [4], date: "2026-03-25", effective: "2026-03-25", vat: "50" }, // аванс березня
		{ orders: [5], date: "2026-03-12", effective: "2026-03-12", vat: "10" },
		{ orders: [6], date: "2026-03-02", effective: "2026-03-02", vat: "80" },
	];
	const r = vatout._test.bridge(reg, docs, "2026-03-01", "2026-03-31");
	assert.deepStrictEqual([r.register, r.invoices], ["550.02", "440"]);
	assert.deepStrictEqual(r.steps, { advance: "-50", missing: "-120", pending: "60", rounding: "-0.02" });
	const sum = Object.values(r.steps).reduce((a, v) => a + Number(v), Number(r.register));
	assert.strictEqual(sum.toFixed(2), "440.00");
	assert.deepStrictEqual(r.open, [{ orders: [2], reason: "missing", amount: "200" }, { orders: [3], reason: "pending", amount: "60" }, { orders: [4], reason: "advance", amount: "50" }]);
});

test("звірка: зведена ПН об'єднує замовлення в одну групу", () => {
	const reg = [{ order: 1, date: "2026-03-05", vat: "10" }, { order: 2, date: "2026-03-06", vat: "20" }];
	const r = vatout._test.bridge(reg, [{ orders: [1, 2], date: "2026-03-31", effective: "2026-03-31", vat: "30" }], "2026-03-01", "2026-03-31");
	assert.deepStrictEqual([r.invoices, r.open], ["30", []]);
});

test("повернення авансу до відвантаження: ПН на аванс і РК на повернене (не більше авансу), навіть якщо замовлення скасовано", async () => {
	db.inserted.length = db.queued.length = db.dropped.length = 0;
	const r = await vat.build(2, "2026-03-01", "2026-03-31");
	assert.strictEqual(r.created, 3);
	assert.deepStrictEqual(db.inserted.map((x) => [x.kind, x.date, x.vat, x.source_type, x.source_id]), [["pn", "2026-03-10", "100", "order", 5], ["rk", "2026-03-12", "-20", "order_refund", 9], ["rk", "2026-03-20", "-80", "order_refund", 10]]);
	assert.deepStrictEqual(db.queued, [["ua_vat_out", 101], ["ua_vat_out", 102], ["ua_vat_out", 103]]);
	const last = db.dropped[db.dropped.length - 1];
	assert.ok(/id NOT IN/.test(last[0]) && last[1][last[1].length - 1].length === 3, "чернетки, що утворюються, не видаляються");
});
