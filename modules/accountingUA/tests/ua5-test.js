"use strict";
/**
 * Тести етапу UA5 без бази: касова книга (залишки, номери), авансовий звіт (залишок / перевитрата),
 * друк усіх форм (ПКО, ВКО, КО-3, КО-4, прибуткова накладна, авансовий звіт) з сумою прописом.
 * Запуск: node --test modules/accountingUA/tests/ua5-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const Module = require("module");
const ejs = require("ejs");

const q = { acc: null, before: "0", ops: [] };
const pool = {
	async query(sql) {
		if (/CREATE TABLE/.test(sql)) return [{}];
		if (/FROM `t_money_accounts` WHERE id = \?/.test(sql)) return [[q.acc].filter(Boolean)];
		if (/AS s\s/.test(sql) || /AS s$/.test(sql.trim())) return [[{ s: q.before }]];
		if (/FROM `t_money_operations` m/.test(sql)) return [q.ops];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const forms = require("../controllers/forms");
const L = require("../data/forms-uk.json");
const words = (v, cur) => (cur === "UAH" ? `${v} грн прописом` : `${v} ${cur}`);
const render = (kind, doc) =>
	ejs.renderFile(path.join(__dirname, "..", "views", "print.ejs"), { kind, doc, L, words, org: { name: "ТОВ Тест", code: "12345678", address: "Київ", director: "Іваненко І.", accountant: "Петренко П.", iban: "", bank: "" } });

test("касова книга: залишок на початок, обороти, кінець, операції без номера", async () => {
	q.acc = { id: 5, name: "Каса 1", currency: "UAH", opening_balance: "100.00", opening_date: null };
	q.before = "50.00";
	q.ops = [
		{ id: 1, kind: "pko", status: "posted", op_date: new Date(2026, 0, 3), amount: "200.00", currency: "UAH", description: "Оплата", id_account: 5, account: "Каса 1", party: "Клієнт", id_form: 9, number: 1 },
		{ id: 2, kind: "vko", status: "posted", op_date: new Date(2026, 0, 4), amount: "70.50", currency: "UAH", description: "Здача в банк", id_account: 5, account: "Каса 1", party: "", id_form: null, number: null },
		{ id: 3, kind: "pko", status: "void", op_date: new Date(2026, 0, 5), amount: "999.00", currency: "UAH", description: "", id_account: 5, account: "Каса 1", party: "", id_form: null, number: null },
	];
	const b = await forms.cashBook(1, { from: "2026-01-01", to: "2026-01-31", id_account: 5 });
	assert.strictEqual(b.opening, "150.00");
	assert.strictEqual(b.in, "200.00");
	assert.strictEqual(b.out, "70.50");
	assert.strictEqual(b.closing, "279.50");
	assert.strictEqual(b.rows.length, 2, "анульована операція не входить");
	assert.strictEqual(b.unnumbered, 1);
	const html4 = await render("ko4", b);
	assert.match(html4, /Касова книга/);
	assert.match(html4, /279,50/);
	assert.match(html4, /Без номера ордера: 1/);
	const html3 = await render("ko3", b);
	assert.match(html3, /КО-3/);
});

test("каса: помилкова дата або каса", async () => {
	await assert.rejects(forms.cashBook(1, { from: "2026-02-01", to: "2026-01-01", id_account: 5 }), /e\.date/);
	q.acc = null;
	await assert.rejects(forms.cashBook(1, { from: "2026-01-01", to: "2026-01-31", id_account: 5 }), /e\.cash_account/);
});

test("авансовий звіт: залишок і перевитрата", () => {
	assert.deepStrictEqual(forms.advanceTotals({ balance_before: "100", received: "500", amount: "450.25" }), { spent: "450.25", available: "600.00", remainder: "149.75", overspent: "0.00" });
	assert.deepStrictEqual(forms.advanceTotals({ balance_before: "-20", received: "100", amount: "130" }), { spent: "130.00", available: "80.00", remainder: "0.00", overspent: "50.00" });
});

test("друк ПКО, ВКО, прибуткової накладної, авансового звіту", async () => {
	const cash = { number: 7, date: "2026-03-05", party: "Шевченко Т.", basis: "Оплата за замовленням 15", amount: "1234.50", currency: "UAH", account: "Каса 1", attachment: "", document: "паспорт", void: false };
	const pko = await render("pko", Object.assign({ kind: "pko" }, cash));
	assert.match(pko, /КО-1/);
	assert.match(pko, /Квитанція/);
	assert.match(pko, /1234\.50 грн прописом/);
	assert.match(pko, /05\.03\.2026/);
	const vko = await render("vko", Object.assign({ kind: "vko" }, cash, { void: true }));
	assert.match(vko, /КО-2/);
	assert.match(vko, /АНУЛЬОВАНО/);
	assert.match(vko, /паспорт/);
	const rc = await render("receipt", { number: "RC-1", external_number: "ВН-55", date: "2026-03-01", warehouse: "Основний", supplier: "ТОВ Постач", supplier_code: "87654321", supplier_address: "", currency: "UAH", comment: "", total: "300.00", lines: [{ n: 1, name: "Чашка <b>", sku: "C1", batch: "", qty: "3", price: "100.00", sum: "300.00" }] });
	assert.match(rc, /Прибуткова накладна № RC-1/);
	assert.match(rc, /Чашка &lt;b&gt;/, "назви екрануються");
	const adv = Object.assign({ number: "AR-2026-000001", status: "submitted", date: "2026-03-10", employee: "Коваль О.", position: "Менеджер", purpose: "Відрядження", currency: "UAH", balance_before: "0.00", received: "500.00", amount: "620.00", lines: [{ n: 1, date: "2026-03-09", document: "чек 12", description: "Пальне", amount: "620.00" }] }, forms.advanceTotals({ balance_before: "0", received: "500", amount: "620" }));
	const ah = await render("advance", adv);
	assert.match(ah, /№ 841/);
	assert.match(ah, /Звіт ще не затверджено/);
	assert.match(ah, /120,00/);
});
