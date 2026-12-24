"use strict";
/**
 * Типи додаткових полів: налаштування, перевірка введеного, формули, умови — без бази.
 * Запуск: node --test controllers/fields/types-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const T = require("./types");
const rules = require("../../assets/js/custom-fields-rules");

const field = (type, settings = {}, x = {}) => ({ id: 1, code: "f", name: "Поле", type, options: [], settings: T.normSettings(type, settings, { code: "f" }), ...x });
const code = (fn) => {
	try {
		fn();
	} catch (e) {
		return e.message;
	}
	return "ok";
};

test("числа, гроші, відсотки: межі, точність, кома", () => {
	const n = field("number", { min: "-5", max: "10,5", precision: 2 });
	assert.strictEqual(T.parse(n, "1 000,5".replace("1 000", "7")), 7.5);
	assert.strictEqual(T.parse(n, "1.005"), 1.01);
	assert.strictEqual(T.parse(n, "0"), 0);
	assert.strictEqual(code(() => T.parse(n, "11")), "fields.e.max");
	assert.strictEqual(code(() => T.parse(n, "-6")), "fields.e.min");
	for (const bad of ["1e5", "12грн", "--1", "1.2.3", "Infinity"]) assert.strictEqual(code(() => T.parse(n, bad)), "fields.e.number", bad);
	const m = field("money", { currency: "uah" });
	assert.deepStrictEqual(T.parse(m, "1 250,5"), { amount: "1250.50", currency: "UAH" });
	assert.deepStrictEqual(T.parse(m, { amount: "3", currency: "eur" }), { amount: "3.00", currency: "EUR" });
	assert.strictEqual(T.parse(m, { amount: "", currency: "EUR" }), null);
	assert.strictEqual(T.textOf(m, { amount: "3.00", currency: "EUR" }), "3.00 EUR");
	assert.strictEqual(code(() => field("money", {})), "fields.e.currency");
	assert.strictEqual(code(() => field("number", { min: "5", max: "1" })), "fields.e.setting_range");
});

test("дати, текст з маскою і виразом, штрихкод, колір, адреса", () => {
	assert.strictEqual(T.parse(field("date"), "2026-02-28"), "2026-02-28");
	assert.strictEqual(code(() => T.parse(field("date"), "2026-02-30")), "fields.e.date");
	assert.strictEqual(T.parse(field("datetime"), "2026-12-24T09:30"), "2026-12-24 09:30");
	assert.strictEqual(code(() => T.parse(field("datetime"), "2026-12-24 25:00")), "fields.e.datetime");
	const p = field("phone", { mask: "+38 (099) 999-99-99" });
	assert.strictEqual(code(() => T.parse(p, "+38 (067) 123-45-67")), "ok");
	assert.strictEqual(code(() => T.parse(p, "0671234567")), "fields.e.mask");
	const r = field("text", { pattern: "^[A-Z]{2}\\d{6}$" });
	assert.strictEqual(code(() => T.parse(r, "АБ123456")), "fields.e.format");
	assert.strictEqual(T.parse(r, "AB123456"), "AB123456");
	assert.strictEqual(code(() => field("text", { pattern: "(" })), "fields.e.pattern");
	// Складний вираз обривається за часом, а не зупиняє сервер
	const t0 = Date.now();
	assert.strictEqual(code(() => T.parse(field("text", { pattern: "^(a+)+$" }), "a".repeat(40) + "!")), "fields.e.format");
	assert.ok(Date.now() - t0 < 1000);
	assert.strictEqual(T.parse(field("barcode", { format: "ean13" }), "4006381333931"), "4006381333931");
	assert.strictEqual(code(() => T.parse(field("barcode", { format: "ean13" }), "4006381333932")), "fields.e.barcode");
	assert.strictEqual(T.parse(field("color"), "#FFaa00"), "#ffaa00");
	assert.strictEqual(code(() => T.parse(field("color"), "red")), "fields.e.color");
	assert.deepStrictEqual(T.parse(field("address"), { text: "Київ", lat: "50,45", lon: "30.52" }), { text: "Київ", lat: 50.45, lon: 30.52 });
	assert.strictEqual(code(() => T.parse(field("address"), { text: "x", lat: "91", lon: "1" })), "fields.e.point");
	assert.strictEqual(T.parse(field("address"), { text: "", lat: "", lon: "" }), null);
});

test("файли: коди, кількість; посилання й порожнє", () => {
	const c = "a".repeat(32);
	assert.deepStrictEqual(T.parse(field("file"), [c]), [{ code: c }]);
	assert.strictEqual(code(() => T.parse(field("file"), [c, "b".repeat(32)])), "fields.e.files_max");
	assert.strictEqual(code(() => T.parse(field("file", { multiple: true }), ["../x"])), "fields.e.file");
	assert.strictEqual(code(() => field("link", { target: "secret" })), "fields.e.target");
	for (const t of ["text", "number", "date", "boolean", "url", "file", "table", "address"]) assert.strictEqual(T.parse(field(t, { columns: [{ code: "a", type: "text", i18n: { 1: "A" } }] }), ""), null, t);
	assert.strictEqual(T.parse(field("text"), "   "), null);
});

test("значення ↔ рядок бази для кожного типу", () => {
	const cases = [
		[field("money", { currency: "UAH" }), { amount: "10.50", currency: "USD" }],
		[field("datetime"), "2026-12-24 09:30"],
		[field("address"), { text: "Київ", lat: 50.45, lon: 30.52 }],
		[field("boolean"), false],
		[field("percent"), 12.5],
		[field("link", { target: "client" }), 7],
		[field("color"), "#ffaa00"],
		[field("text"), "abc"],
	];
	for (const [f, v] of cases) assert.deepStrictEqual(T.valueOf(f, T.toRow(f, v)), v, f.type);
	// Дата, перетворена на дату з часом
	assert.strictEqual(T.valueOf(field("datetime"), { value_date: "2026-12-24" }), "2026-12-24 00:00");
	// Число, перетворене на гроші: валюта поля
	assert.deepStrictEqual(T.valueOf(field("money", { currency: "UAH" }), { value_number: "5.000000" }), { amount: "5.00", currency: "UAH" });
});

const base = [
	{ id: 1, code: "price", type: "money", settings: { currency: "UAH" }, options: [], name: "" },
	{ id: 2, code: "qty", type: "number", settings: {}, options: [], name: "" },
	{ id: 3, code: "kind", type: "select", settings: {}, options: [{ id: 9, name: "Опт" }], name: "" },
	{ id: 4, code: "items", type: "table", settings: { columns: [{ code: "n", type: "number" }, { code: "p", type: "money" }, { code: "s", type: "formula", formula: "n * p" }] }, options: [], name: "" },
];
const calc = async (formula, values, x = {}) => {
	const settings = T.normSettings("formula", { formula, ...x }, { code: "f", others: base });
	const all = [...base, { id: 5, code: "f", type: "formula", settings, options: [], name: "" }];
	return (await T.compute(all, { ...values })).f;
};
test("формули: гроші, список, таблиця, ділення на нуль, порожнє", async () => {
	const price = { amount: "0.10", currency: "UAH" };
	assert.strictEqual(await calc("price + 0.2", { price }), 0.3);
	assert.strictEqual(await calc("price * qty", { price, qty: 3 }, { precision: 1 }), 0.3);
	assert.strictEqual(await calc("if(kind == 'Опт', 10, 0)", { kind: 9 }), 10);
	assert.strictEqual(await calc("qty / price", { qty: 1 }), null);
	assert.strictEqual(await calc("price * qty", {}), null);
	assert.strictEqual(await calc("kind + '!'", { kind: 9 }, { result: "text" }), "Опт!");
	const rows = await T.computeRows(base[3], [{ n: 2, p: "1.50" }, { n: 1, p: "0.10" }]);
	assert.deepStrictEqual(rows.map((r) => r.s), [3, 0.1]);
	assert.strictEqual(await calc("sum(items.s) + items.count", { items: rows }), 5.1);
});
test("формули: невідоме поле, цикл, податкові параметри, синтаксис", () => {
	const make = (formula, others = base) => code(() => T.normSettings("formula", { formula }, { code: "f", others }));
	assert.strictEqual(make("nope + 1"), "fields.e.formula_field");
	assert.strictEqual(make("f + 1"), "fields.e.formula_field");
	assert.strictEqual(make("qty +"), "fields.e.formula");
	assert.strictEqual(make("param('UA_MIN_WAGE')"), "fields.e.formula_param");
	assert.strictEqual(make("g + 1", [...base, { code: "g", type: "formula", settings: { formula: "f * 2" } }]), "fields.e.formula_cycle");
	const col = (columns) => code(() => T.normSettings("table", { columns: columns.map((c) => ({ i18n: { 1: "x" }, ...c })) }, { code: "f" }));
	assert.strictEqual(col([{ code: "s", type: "formula", formula: "n * 2" }, { code: "n", type: "number" }]), "fields.e.formula_field");
	assert.strictEqual(col([{ code: "n", type: "number" }, { code: "n", type: "text" }]), "fields.e.code_taken");
});

test("таблиця: порожні рядки, обов'язкова колонка", () => {
	const f = field("table", { columns: [{ code: "n", type: "number", i18n: { 1: "К-сть" }, required: true }, { code: "t", type: "text", i18n: { 1: "Текст" } }] });
	assert.deepStrictEqual(T.parse(f, [{ n: "2", t: " а " }, { n: "", t: "" }]), [{ n: 2, t: "а" }]);
	assert.strictEqual(code(() => T.parse(f, [{ t: "а" }])), "fields.e.required");
	assert.strictEqual(T.parse(f, [{ n: "" }]), null);
	assert.strictEqual(code(() => T.parse(f, "x")), "fields.e.table");
});

test("умови й маска", () => {
	const v = { a: 5, b: "Київ", c: [1, 2], d: { amount: "10.00", currency: "UAH" }, e: false, g: null };
	const one = (c, op, value) => rules.check({ mode: "all", rules: [{ code: c, op, value }] }, v);
	assert.ok(one("a", "gte", "5") && !one("a", "gt", "5") && one("a", "lt", "10"));
	assert.ok(one("b", "eq", "київ") && one("b", "contains", "иї") && one("c", "eq", "2") && one("c", "ne", "3"));
	assert.ok(one("d", "eq", "10") && one("e", "eq", "0") && one("e", "set", "") && one("g", "empty", "") && one("g", "ne", "1") && !one("g", "lt", "1"));
	assert.ok(rules.check({ mode: "any", rules: [{ code: "a", op: "eq", value: "1" }, { code: "b", op: "set" }] }, v));
	assert.ok(rules.check(null, v));
	assert.strictEqual(rules.maskFormat("+38 (099) 999-99-99", "671234567"), "+38 (067) 123-45-67");
	assert.strictEqual(rules.maskFormat("aa 9999", "ab12x3"), "ab 123");
	assert.strictEqual(code(() => T.normSettings("text", { visible: { rules: [{ code: "f", op: "eq", value: 1 }] } }, { code: "f", others: base })), "fields.e.rule_field");
});
