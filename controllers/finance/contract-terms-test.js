"use strict";
/**
 * Тести без бази: прострочення за взаєморозрахунками, санкції, зміни додаткової угоди, податкова перевірка покупця.
 * Запуск: node --test controllers/finance/contract-terms-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {} };
	if (/^\.\/accounting$/.test(req)) return {};
	return orig.call(this, req, ...rest);
};
const { cleanChanges, lateParts, charge } = require("./contract-terms")._test;
const { statusIssues } = require("../clients/sale-check")._test;
const { D } = require("../../helpers/money");

const show = (parts) => parts.map((p) => [p.document, p.due, p.amount.toString(), p.paid]);
const part = (o) => ({ document: "1", due: "2026-03-10", amount: D("10000"), paid: null, ...o });
const rule = (o) => ({ mode: "day", rate: "0.1", grace_days: 0, cap_percent: null, ...o });

test("платежі закривають найстаріші борги, претензії не штрафуються", () => {
	const rows = [
		{ amount: "1000", doc_date: "2026-01-01", due_date: "2026-01-10", document: "A" },
		{ amount: "500", doc_date: "2026-01-05", due_date: null, document: "B" },
		{ amount: "200", doc_date: "2026-01-06", kind: "claim", document: "C" },
		{ amount: "-1200", doc_date: "2026-01-20" },
	];
	assert.deepStrictEqual(show(lateParts(rows)), [["A", "2026-01-10", "1000", "2026-01-20"], ["B", "2026-01-05", "200", "2026-01-20"], ["B", "2026-01-05", "300", null]]);
});
test("передоплата зараховується в наступний борг датою боргу", () => {
	const rows = [{ amount: "-300", doc_date: "2026-01-01" }, { amount: "1000", doc_date: "2026-02-01", due_date: "2026-02-10", document: "A" }];
	assert.deepStrictEqual(show(lateParts(rows)), [["A", "2026-02-10", "300", "2026-02-01"], ["A", "2026-02-10", "700", null]]);
	assert.deepStrictEqual(show(lateParts([{ amount: "-100", doc_date: "2026-01-01", document: "S" }], -1)), [["S", "2026-01-01", "100", null]]);
});
test("% за день: день сплати не рахується, період обрізає", async () => {
	const r = await charge(part({ paid: "2026-03-21" }), rule(), "2026-01-01", "2026-12-31");
	assert.strictEqual(r.days, 10);
	assert.strictEqual(r.amount.toFixed(2), "100.00");
	const cut = await charge(part(), rule(), "2026-03-15", "2026-03-19");
	assert.deepStrictEqual([cut.days, cut.first, cut.last], [5, "2026-03-15", "2026-03-19"]);
	assert.strictEqual(await charge(part({ paid: "2026-03-11" }), rule(), "2026-01-01", "2026-12-31"), null);
	assert.strictEqual(await charge(part({ paid: "2026-03-01" }), rule(), "2026-01-01", "2026-12-31"), null);
});
test("пільгові дні, межа суми, законна межа", async () => {
	assert.strictEqual(await charge(part({ paid: "2026-03-16" }), rule({ grace_days: 5 }), "2026-01-01", "2026-12-31"), null);
	assert.strictEqual((await charge(part({ paid: "2026-03-17" }), rule({ grace_days: 5 }), "2026-01-01", "2026-12-31")).days, 6);
	assert.strictEqual((await charge(part(), rule({ rate: "1", cap_percent: "10" }), "2026-01-01", "2026-12-31")).amount.toFixed(2), "1000.00");
	const r = await charge(part({ paid: "2026-03-21" }), rule({ rate: "0.5" }), "2026-01-01", "2026-12-31", async () => D("0.1"));
	assert.ok(r.limited);
	assert.strictEqual(r.amount.toFixed(2), "100.00");
});
test("одноразова санкція — лише в періоді, коли закінчилися пільгові дні", async () => {
	assert.strictEqual((await charge(part(), rule({ mode: "once", rate: "5" }), "2026-03-01", "2026-03-31")).amount.toFixed(2), "500.00");
	assert.strictEqual(await charge(part(), rule({ mode: "once", rate: "5" }), "2026-04-01", "2026-04-30"), null);
	assert.strictEqual((await charge(part(), rule({ mode: "fixed", rate: "750" }), "2026-03-01", "2026-03-31")).amount.toFixed(2), "750.00");
});
test("зміни додаткової угоди", () => {
	assert.deepStrictEqual(cleanChanges({ amount_total: "1 500,5", date_end: "", auto_renew: "1", number: "x" }), { amount_total: "1500.5000", date_end: null, auto_renew: 1 });
	assert.throws(() => cleanChanges({ number: "x" }), /no_changes/);
	assert.throws(() => cleanChanges({ prepay_percent: "101" }), /percent/);
	assert.throws(() => cleanChanges({ payment_terms: "x" }), /terms/);
	assert.throws(() => cleanChanges({ date_end: "2026-13-40" }), /dates/);
});
test("податковий статус покупця на дату продажу", () => {
	const f = (statuses, kind = "organization") => statusIssues({ kind, statuses, date: "2026-12-23", staleDays: 90 }).map((x) => `${x.code}:${x.level}`);
	assert.deepStrictEqual(f([]), ["no_status:warning"]);
	assert.deepStrictEqual(f([], "person"), []);
	assert.deepStrictEqual(f([{ date_from: "2025-01-01", date_to: "2026-06-30" }]), ["ended:danger"]);
	assert.deepStrictEqual(f([{ date_from: "2025-01-01", date_to: null, date_checked: null }]), ["never_checked:warning"]);
	assert.deepStrictEqual(f([{ date_from: "2025-01-01", date_to: null, date_checked: "2026-06-01" }]), ["stale:warning"]);
	assert.deepStrictEqual(f([{ date_from: "2025-01-01", date_to: null, date_checked: "2026-12-01" }]), []);
});
