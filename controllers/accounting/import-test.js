"use strict";

/** Імпорт з іншої програми: колонки, оборотно-сальдова відомість, ключі зіставлення. Запуск: node --test controllers/accounting/import-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const f = require("./import-file");
const kinds = require("./import-kinds");
const { resolver, rowsOf } = require("./import-balances")._test;

const row = (l, ...c) => ({ l, c: c.map(String) });
const HEAD = [row(0, "Оборотно-сальдова відомість за листопад 2026"), row(0, "Рахунок", "Сальдо на початок періоду", "", "Обороти за період", "", "Сальдо на кінець періоду", ""), row(0, "", "Дебет", "Кредит", "Дебет", "Кредит", "Дебет", "Кредит")];

test("відомість: вкладені рахунки й аналітика, підсумки не подвоюються", () => {
	const r = f.balances([
		...HEAD,
		row(0, "31, Рахунки в банках", 0, 0, 0, 0, 2500, ""), row(1, "311, Поточні рахунки", 0, 0, 0, 0, "2 500,00", ""), row(2, "ПриватБанк", 0, 0, 0, 0, 2500, ""),
		row(0, "36", 0, 0, 0, 0, 900, 100), row(1, "361", 0, 0, 0, 0, 900, 100), row(2, "ТОВ Ромашка", 0, 0, 0, 0, 900, ""), row(3, "361/12", 0, 0, 0, 0, 900, ""), row(2, "Клен", 0, 0, 0, 0, "", 100), row(3, "361", 0, 0, 0, 0, "", 100),
		row(0, "40", 0, 0, 0, 0, "", 3300), row(0, "Разом", 0, 0, 0, 0, 3400, 3400),
	]);
	assert.deepEqual(r.pairs, ["Сальдо на початок періоду", "Обороти за період", "Сальдо на кінець періоду"]);
	assert.deepEqual(r.leaves.map((x) => [x.account, x.path, x.dt, x.ct]), [["311", ["ПриватБанк"], "2500", "0"], ["361", ["ТОВ Ромашка", "361/12"], "900", "0"], ["361", ["Клен", "361"], "0", "100"], ["40", [], "0", "3300"]]);
	assert.deepEqual(r.accounts.map((a) => [a.code, a.dt, a.ct]), [["311", "2500.00", "0.00"], ["361", "900.00", "100.00"], ["40", "0.00", "3300.00"]]);
});

test("відомість: показники БО / Кіл. / Вал., від'ємний залишок, валюта", () => {
	const r = f.balances([
		row(0, "Рахунок", "Показники", "Дебет", "Кредит"),
		row(0, "28", "БО", 500, ""), row(0, "", "Кіл.", 10, ""), row(1, "281", "БО", 500, ""), row(1, "", "Кіл.", 10, ""), row(2, "Стіл", "БО", 500, ""), row(2, "", "ПО", 480, ""), row(2, "", "Кіл.", 10, ""),
		row(0, "312", "БО", 4200, ""), row(1, "USD", "БО", 4200, ""), row(1, "", "Вал.", 100, ""),
		row(0, "372", "БО", -50, ""),
	]);
	assert.deepEqual(r.leaves.map((x) => [x.account, x.path, x.dt, x.ct, x.qty_dt, x.currency, x.cur_dt]), [["281", ["Стіл"], "500", "0", "10", "", ""], ["312", [], "4200", "0", "", "USD", "100"], ["372", [], "0", "50", "", "", ""]]);
});

test("відомість без рівнів: рахунок — лише код з плану; відомість по рахунку — код із назви", () => {
	const known = (c) => ["36", "361", "631"].includes(c);
	const flat = f.balances([row(0, "Рахунок", "Дебет", "Кредит"), row(0, "36", 700, ""), row(0, "361", 700, ""), row(0, "Ромашка", 700, ""), row(0, "12 місяців", 0, ""), row(0, "631", "", 80)], { known });
	assert.deepEqual(flat.leaves.map((x) => [x.account, x.path, x.dt, x.ct]), [["361", ["Ромашка"], "700", "0"], ["631", [], "0", "80"]]);
	const one = f.balances([row(0, "Оборотно-сальдова відомість по рахунку 63.1 за 2026 р."), row(0, "Контрагенти", "Дебет", "Кредит"), row(0, "Клен", "", 40), row(1, "Договір 5", "", 40)]);
	assert.deepEqual(one.leaves.map((x) => [x.account, x.path, x.ct]), [["631", ["Клен", "Договір 5"], "40"]]);
	assert.throws(() => f.balances([row(0, "a", "b")]), /no_balance_columns/);
});

test("колонки: рядок заголовків і поля за назвою", async () => {
	const [s] = await f.read(Buffer.from("Контрагенти;;;\r\nКод;Найменування;Код за ЄДРПОУ;Телефон\r\n001;\"ТОВ \"\"Ромашка\"\"\";12345678;0501112233\r\n"), "a.csv");
	kinds.register({ columns: { parties: { tax_code: ["ЄДРПОУ"] } } });
	const spec = kinds.columnsOf("parties");
	const n = f.head(s.rows, spec);
	assert.equal(n, 1);
	const map = f.guess(s.rows[n].c, spec);
	assert.deepEqual(map, ["code", "name", "tax_code", "phone"]);
	assert.deepEqual(f.records(s.rows, n, map), [{ n: 3, v: { code: "001", name: 'ТОВ "Ромашка"', tax_code: "12345678", phone: "0501112233" } }]);
	await assert.rejects(f.read(Buffer.from("d0cf11e0a1b1", "hex"), "a.xlsx"), /e\.xls$/);
	await assert.rejects(f.read(Buffer.from("x"), "a.pdf"), /e\.ext/);
});

test("комірки Excel: дата, формула, об'єднані", () => {
	const cell = (value, extra = {}) => ({ value, text: String(value), ...extra });
	assert.equal(f._test.cellText(cell(new Date(Date.UTC(2026, 0, 5)))), "2026-01-05");
	assert.equal(f._test.cellText(cell({ formula: "A1", result: 0.1 + 0.2 })), "0.3");
	const list = [[cell("Назва", { address: "A1" }), cell("Назва", { address: "B1", isMerged: true, master: { address: "A1" } })], [cell("Ромашка", { alignment: { indent: 2 } }), cell(5)]];
	const ws = { eachRow: (o, fn) => list.forEach((c, i) => fn({ cellCount: c.length, getCell: (n) => c[n - 1], outlineLevel: 0 }, i + 1)) };
	assert.deepEqual(f._test.sheetRows(ws), [{ c: ["Назва"], l: 0 }, { c: ["Ромашка", "5"], l: 2 }]);
});

test("ключі: назви без лапок і регістру; коди з утраченими нулями", () => {
	assert.equal(kinds.norm('ТОВ  "Ромашка"'), kinds.norm("тов “РОМАШКА”"));
	const types = [{ code: "org8", re: /^\d{8}$/ }, { code: "person10", re: /^\d{10}$/ }, { code: "vat12", re: /^\d{12}$/ }];
	assert.deepEqual(kinds._test.identifierOf("123456", types), { code: "org8", value: "00123456" });
	assert.deepEqual(kinds._test.identifierOf("123456789012", types), { code: "vat12", value: "123456789012" });
	assert.equal(kinds._test.identifierOf("12", types), null);
	assert.equal(kinds._test.monthsBetween("2025-01-15", "2026-12-01"), 22);
	assert.deepEqual(kinds._test.nameParts("Іваненко Іван Іванович"), { last_name: "Іваненко", first_name: "Іван", patronymic: "Іванович" });
});

test("залишки: аналітика за видами рахунку, документи об'єднуються, невідоме — у список", () => {
	const dims = (...codes) => codes.map((code) => ({ code, required: false }));
	const chart = new Map([["361", { code: "361", type: "asset", section: "debt", dims: dims("client", "contract", "document") }], ["281", { code: "281", type: "asset", section: "stock", quantity: true, dims: dims("warehouse", "product") }]]);
	const dict = { client: new Map([["ромашка", 7]]), contract: new Map([["7|12", 70]]), warehouse: new Map([["основний", 1]]), product: new Map() };
	const leaf = (account, path, dt, ct = "0", more = {}) => ({ account, path, dt, ct, qty_dt: "", qty_ct: "", currency: "", cur_dt: "", cur_ct: "", ...more });
	const r = rowsOf([leaf("361", ["Ромашка", "12", "Реалізація 1"], "10"), leaf("361", ["Ромашка", "12", "Реалізація 2"], "5"), leaf("361", ["Невідомий"], "3"), leaf("281", ["Стіл", "Основний"], "8", "0", { qty_dt: "2" })], { accounts: { 361: "361", 281: "281" }, chart, resolve: resolver(dict) });
	assert.deepEqual(r.rows.map((x) => [x.account, x.side, x.amount, x.dims, x.qty]), [["361", "dt", "15", { client: 7, contract: 70 }, ""], ["281", "dt", "8", { warehouse: 1 }, "2"]]);
	assert.deepEqual(r.missing.map((x) => [x.type, x.name, x.required]), [["client", "Невідомий", true], ["product", "Стіл", false]]);
	assert.equal(r.blocked, 1);
});
