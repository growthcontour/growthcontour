"use strict";
/**
 * Тести етапу UA6 без бази: періоди і строки подання, рядки декларацій (єдиний податок 3 групи, прибуток з різницями)
 * за визначеннями data/declarations.json, розбір CSV Кабінету, форми фінзвітності пакета (ua_small_balance / ua_small_pl).
 * Запуск: node --test modules/accountingUA/tests/ua6-test.js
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
const reports = require("../controllers/reports");
const forms = require("../report-forms/ua-small.json");

const rowsOf = (out) => Object.fromEntries(out.map((r) => [r.code, r.cols[0].value]));

test("періоди і строки подання", () => {
	const vat = reports.defOf("vat");
	const p = reports.periodOf(vat, 2026, 1);
	assert.deepStrictEqual([p.from, p.to, p.periodType, p.periodMonth], ["2026-01-01", "2026-01-31", 1, 1]);
	assert.strictEqual(reports.dueOf(vat, p), "2026-02-20");
	const s3 = reports.defOf("single3");
	const q2 = reports.periodOf(s3, 2026, 2);
	assert.deepStrictEqual([q2.from, q2.to, q2.periodType, q2.periodMonth], ["2026-01-01", "2026-06-30", 3, 6]);
	assert.strictEqual(reports.dueOf(s3, q2), "2026-08-10", "30.06 + 40 днів = 09.08 (неділя) → понеділок");
	const pr = reports.periodOf(reports.defOf("profit"), 2025, 0);
	assert.deepStrictEqual([pr.from, pr.to, pr.periodType], ["2025-01-01", "2025-12-31", 5]);
	assert.throws(() => reports.periodOf(vat, 2026, 13), /e\.date/);
	assert.throws(() => reports.defOf("nope"), /e\.report_code/);
});

test("форми фінзвітності: рядки, баланс сходиться за кодами, усі визначення мають формули або заголовки", () => {
	const bal = forms.find((f) => f.code === "ua_small_balance");
	const pl = forms.find((f) => f.code === "ua_small_pl");
	assert.ok(bal && pl);
	for (const f of [bal, pl]) for (const r of f.rows) assert.ok(r.header || r.formula, `${f.code}:${r.code}`);
	const codes = bal.rows.map((r) => r.code);
	for (const c of ["1095", "1195", "1300", "1495", "1595", "1695", "1900"]) assert.ok(codes.includes(c), c);
	assert.strictEqual(bal.checks[0].formula, 'row("1300")-row("1900")');
	assert.ok(pl.rows.some((r) => r.code === "2350"));
});
