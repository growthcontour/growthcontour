"use strict";
/**
 * Тести етапу A без бази: податкова амортизація (група, мінімальний строк, межі року), версії форм декларацій,
 * форми фінзвітності мікропідприємства, перелік рахунків звіту "Податки в обліку".
 * Запуск: node --test modules/accountingUA/tests/uaA-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async () => undefined };
	return orig.call(this, req, parent, ...rest);
};
const profit = require("../controllers/profit");
const reports = require("../controllers/reports");
const micro = require("../report-forms/ua-micro.json");

test("податкова амортизація: прямолінійно з місяця після введення, мінімальний строк групи", () => {
	const a = { cost: "120000", salvage: "0", date_in_service: "2025-03-15", date_disposed: null };
	// Група 4 (машини): мінімум 60 міс.; вказано 24 — береться 60 → 2000 на місяць
	assert.strictEqual(profit.taxDepreciation(a, { tax_group: "4", tax_months: 24 }, 2025).toFixed(2), "18000.00", "квітень–грудень = 9 міс.");
	assert.strictEqual(profit.taxDepreciation(a, { tax_group: "4", tax_months: 0 }, 2026).toFixed(2), "24000.00");
	// ЕОМ: мінімум 24 міс. → 5000 на місяць; 2027 — лише до березня включно (24-й місяць)
	assert.strictEqual(profit.taxDepreciation(a, { tax_group: "4.1", tax_months: 24 }, 2027).toFixed(2), "15000.00");
	assert.strictEqual(profit.taxDepreciation(a, { tax_group: "4.1", tax_months: 24 }, 2028).toFixed(2), "0.00");
	// Вибуття: до місяця вибуття включно
	assert.strictEqual(profit.taxDepreciation({ ...a, date_disposed: "2026-06-10" }, { tax_group: "4", tax_months: 60 }, 2026).toFixed(2), "12000.00");
	// Земля не амортизується
	assert.strictEqual(profit.taxDepreciation(a, { tax_group: "1", tax_months: 0 }, 2026).toFixed(2), "0.00");
});

test("версія форми декларації за датою періоду", () => {
	const def = { doc: [{ from: "2020-01-01", c_doc: "J02", sub: "001", ver: "24" }, { from: "2025-01-01", c_doc: "J02", sub: "001", ver: "25" }] };
	assert.strictEqual(reports.docOf(def, "2024-12-31").ver, "24");
	assert.strictEqual(reports.docOf(def, "2025-01-31").ver, "25");
	assert.strictEqual(reports.docOf({ doc: { c_doc: "F01", sub: "033", ver: "09" } }, "2026-03-31").ver, "09");
	for (const d of reports.DEF.declarations.filter((x) => x.doc)) assert.ok(reports.docOf(d, "2026-12-31").c_doc, d.code);
});

test("форми мікропідприємства: рядки з формулами, контроль балансу", () => {
	const bal = micro.find((f) => f.code === "ua_micro_balance");
	const pl = micro.find((f) => f.code === "ua_micro_pl");
	for (const f of [bal, pl]) for (const r of f.rows) assert.ok(r.header || r.formula || r.code === "2310", `${f.code}:${r.code}`);
	assert.strictEqual(bal.checks[0].formula, 'row("1300")-row("1900")');
	assert.ok(reports.DEF.declarations.some((d) => d.code === "fin_micro" && d.statements.some((s) => s.form === "ua_micro_pl")));
});
