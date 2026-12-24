"use strict";
/**
 * Тести вхідних ПН / РК без бази (пункт 48): документи проведення податкового кредиту, рядки регістру за ставками,
 * автоматичне зіставлення з надходженням.
 * Запуск: node --test modules/accountingUA/tests/uaB-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const db = { inv: null, receipts: [], updates: [], enqueued: [] };
const pool = {
	async query(sql, p) {
		if (/CREATE TABLE/.test(sql)) return [[]];
		if (/FROM `t_tax_taxes` t JOIN `t_tax_rates`/.test(sql)) return [[{ id_tax: 1, id_rate: 11, code: "STD" }, { id_tax: 1, id_rate: 14, code: "R14" }, { id_tax: 1, id_rate: 10, code: "ZERO" }]];
		if (/FROM `t_modules_accountingua_vat_invoices` WHERE id = \? AND direction = 'in'$/.test(sql.trim())) return [[db.inv].filter(Boolean)];
		if (/FROM `t_modules_accountingua_vat_invoices` WHERE id = \? AND id_organization = \? AND direction = 'in'/.test(sql)) return [[db.inv].filter(Boolean)];
		if (/WHERE id_organization = \? AND direction = 'in' AND id_supplier IS NULL/.test(sql)) return [[]];
		if (/SELECT \* FROM `t_modules_accountingua_vat_invoices` WHERE id_organization = \? AND direction = 'in' AND kind = 'pn'/.test(sql)) return [[db.inv]];
		if (/FROM `t_products_stock_documents` d/.test(sql)) return [db.receipts];
		if (/^UPDATE/.test(sql.trim())) return (db.updates.push(p), [{ affectedRows: 1 }]);
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/posting$/.test(req)) return { enqueue: async (q, s, id) => db.enqueued.push([s, id]), registerProvider() {} };
	return orig.call(this, req, parent, ...rest);
};
const vatin = require("../controllers/vatin");

const inv = (o) => ({
	id: 7, id_organization: 2, direction: "in", kind: "pn", number: "15", date: "2026-03-10", party_name: "ТОВ Постачальник", party_ipn: "123456789012",
	id_supplier: 3, id_stock_doc: null, status: "registered", reg_date: "2026-03-20",
	base_20: "1000", vat_20: "200", base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "50", base_exempt: "0", vat: "200", total: "1250", ...o,
});

test("проведення: ПДВ постачальника на дату ПН, податковий кредит — на дату ПН, якщо зареєстрована вчасно, інакше на дату реєстрації", async () => {
	db.inv = inv();
	const docs = await vatin.load(7);
	assert.deepStrictEqual(docs.map((d) => [d.doc_type, d.ref, d.date]), [["vat_in_credit", "7", "2026-03-10"], ["vat_in_confirm", "7:reg", "2026-03-10"]]);
	assert.strictEqual(docs[0].vars.doc.vat, "200");
	assert.strictEqual(docs[0].vars.doc.sign, 1);
	assert.strictEqual(docs[0].vars.doc.supplier, 3);
	const lines = docs[1].tax.calc.lines;
	assert.deepStrictEqual(lines.map((l) => [l.taxes[0].id_rate, l.taxes[0].base, l.taxes[0].amount]), [[11, "1000", "200"], [10, "50", "0"]]);
	assert.strictEqual(docs[1].tax.direction, "input");
	db.inv = inv({ reg_date: "2026-04-20" });
	assert.strictEqual((await vatin.load(7))[1].date, "2026-04-20");
});

test("проведення: незареєстрована ПН — лише ПДВ постачальника; РК зі зменшенням — знак; скасована — нічого", async () => {
	db.inv = inv({ status: "blocked" });
	assert.deepStrictEqual((await vatin.load(7)).map((d) => d.doc_type), ["vat_in_credit"]);
	db.inv = inv({ kind: "rk", vat: "-40", vat_20: "-40", base_20: "-200", base_0: "0", total: "-240" });
	const d = await vatin.load(7);
	assert.strictEqual(d[0].vars.doc.sign, -1);
	assert.strictEqual(d[0].vars.doc.vat, "40");
	assert.strictEqual(d[1].tax.calc.lines[0].taxes[0].amount, "-40");
	db.inv = inv({ status: "cancelled" });
	assert.deepStrictEqual(await vatin.load(7), []);
});

test("зіставлення: одне надходження з сумою без ПДВ — автоматично; два однакові — лишається людині", async () => {
	db.inv = inv({ total: "1200", base_0: "0" });
	db.receipts = [{ id: 21, number: "Н-21", external_number: "15", date_document: "2026-03-09", id_supplier: 3, supplier: "Постачальник", amount: "1000.40" }];
	db.updates = [];
	db.enqueued = [];
	let r = await vatin.match(2);
	assert.deepStrictEqual([r.matched, r.ambiguous], [1, 0]);
	assert.strictEqual(db.updates[0][0], 21);
	assert.deepStrictEqual(db.enqueued, [["ua_vat_in", 7]]);
	db.receipts.push({ ...db.receipts[0], id: 22 });
	db.updates = [];
	r = await vatin.match(2);
	assert.deepStrictEqual([r.matched, r.ambiguous], [0, 1]);
	assert.strictEqual(db.updates.length, 0);
});

test("зведена ПН: рядки однакового товару й ціни об'єднуються, суми додаються, дата — останній день місяця", () => {
	const { mergeLines, addSums, monthEnd } = require("../controllers/vat")._build;
	const l = { name: "Чай", kind: "goods", uktzed: "0902", dkpp: "", unit: "шт", unit_code: "2009", rate: "STD", price: "50" };
	const m = mergeLines([{ ...l, qty: "2", base: "100", vat: "20" }, { ...l, qty: "1", base: "50", vat: "10" }, { ...l, price: "45", qty: "1", base: "45", vat: "9" }]);
	assert.strictEqual(m.length, 2);
	assert.deepStrictEqual([m[0].qty, m[0].base, m[0].vat], ["3", "150", "30"]);
	assert.deepStrictEqual(addSums([{ vat: "20", total: "120" }, { vat: "10.5", total: "60.5" }]), { vat: "30.5", total: "180.5" });
	assert.strictEqual(monthEnd("2028-02-03"), "2028-02-29");
});

test("РК зі зменшенням платнику реєструє покупець; неплатнику та зі збільшенням — продавець", () => {
	const { buyerRegisters } = require("../controllers/vat")._build;
	assert.strictEqual(buyerRegisters("rk", "-40", "123456789012"), 1);
	assert.strictEqual(buyerRegisters("rk", "-40", "100000000000"), 0);
	assert.strictEqual(buyerRegisters("rk", "40", "123456789012"), 0);
	assert.strictEqual(buyerRegisters("pn", "-40", "123456789012"), 0);
});
