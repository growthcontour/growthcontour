"use strict";

const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

// Вибір шаблону й перевірка — без бази
const load = Module._load;
Module._load = function (request, ...rest) {
	if (/connection_pool$/.test(request)) return {};
	if (/config\/config$/.test(request)) return { get: () => ({ prefix: "t_" }) };
	return load.call(this, request, ...rest);
};
const templates = require("./templates");
Module._load = load;
const codes = require("./codes");
const formats = require("./formats");
const defaults = require("./defaults");
const tpl = require("./template");

const row = (id, x = {}) => ({ id, iso: null, id_organization: null, entity: null, is_default: 0, ...x });

test("найточніший шаблон: організація й мова, організація, мова, основний", () => {
	const rows = [row(1), row(2, { is_default: 1 }), row(3, { iso: "en" }), row(4, { id_organization: 7 }), row(5, { id_organization: 7, iso: "en" }), row(6, { entity: "deal", is_default: 1, iso: "en", id_organization: 7 })];
	const id = (w) => (templates.best(rows, w) || {}).id;
	assert.equal(id({ iso: "uk", id_organization: 1, entity: "order" }), 2);
	assert.equal(id({ iso: "en", id_organization: 1, entity: "order" }), 3);
	assert.equal(id({ iso: "uk", id_organization: 7, entity: "order" }), 4);
	assert.equal(id({ iso: "en", id_organization: 7, entity: "order" }), 5);
	assert.equal(id({ iso: "en", id_organization: 7, entity: "deal" }), 6);
	assert.equal(templates.best([row(1, { iso: "pl" })], { iso: "uk" }), null);
});

test("перевірка шаблону: порожній, завеликий, помилка синтаксису з рядком", () => {
	assert.throws(() => templates.check("  "), /empty/);
	assert.throws(() => templates.check("x".repeat(500001)), /too_big/);
	assert.throws(() => templates.check("a\n{{# items }}"), (e) => /tpl_/.test(e.message) && e.params.line === 2);
	templates.check("{{ doc.number | barcode }}");
});

test("усі стандартні шаблони, блоки й заготовка форми проходять перевірку", () => {
	for (const [k, html] of [...Object.entries(defaults.TEMPLATES), ...Object.entries(defaults.BLOCKS), ["form", defaults.FORM]]) {
		assert.ok(String(html).trim(), k);
		assert.equal(tpl.validate(html), null, k);
	}
});

test("EAN-13: контрольна цифра, доповнення нулями, відмова від неправильного коду", () => {
	assert.equal(codes.ean13("4006381333931").bits, "10100011010100111010111101111010001001011001101010100001010000101000010111010010000101100110101");
	assert.ok(codes.ean13("036000291452"));
	assert.equal(codes.ean13("4006381333932"), null);
	assert.equal(codes.ean13("ABC"), null);
	assert.equal(codes.ean13(""), null);
});

test("фільтри кодів дають зображення, порожнє чи неправильне значення — нічого", () => {
	const out = tpl.renderTemplate("{{ a | barcode }}|{{ b | barcode }}|{{ a | ean13 }}", { a: "A-1", b: "" }, {});
	const [one, two, three] = out.split("|");
	assert.match(one, /^<img class="code code-barcode" src="data:image\/svg\+xml;base64,[\w+/=]+"/);
	assert.equal(two, "");
	assert.equal(three, "");
});

test("формати: розмір сторінки, власний @page для A4, невідомий код", () => {
	assert.match(formats.css("a5", ""), /size: 148mm 210mm/);
	assert.equal(formats.css("a4", "@page { margin: 5mm }"), "");
	assert.match(formats.css("nope", ""), /size: 210mm 297mm/);
	assert.equal(formats.of("constructor"), formats.FORMATS.a4);
	assert.doesNotMatch(formats.css("receipt80", ""), /min-height/);
});
