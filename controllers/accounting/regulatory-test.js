"use strict";

/** Нормативні зміни: перевірка запису, переходи станів, записи пакета, стан перевірки параметрів. Запуск: node --test controllers/accounting/regulatory-test.js */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const rg = require("./regulatory");
const { clean, blocker, reviewState, isDate } = rg._test;

test("запис: коди, розділи, посилання лише http(s), дати календаря", () => {
	const r = clean({ title: " Закон ", country: "ua", params: "ua_pit, UA_ESV; UA_PIT", forms: ["J0200126"], areas: ["vat", "vat"], source_url: "https://a.b/c", date_effective: "2027-01-01", impact: "" });
	assert.deepStrictEqual([r.title, r.country, r.params, r.forms, r.areas, r.impact], ["Закон", "UA", '["UA_PIT","UA_ESV"]', '["J0200126"]', '["vat"]', null]);
	const bad = (b, re) => assert.throws(() => clean({ title: "x", ...b }), re);
	bad({ title: " " }, /e\.title/);
	bad({ source_url: "javascript:alert(1)" }, /e\.url/);
	bad({ source_url: 'https://a.b/"onclick="x' }, /e\.url/);
	bad({ date_effective: "2027-02-30" }, /e\.date/);
	bad({ areas: ["toString"] }, /e\.area/);
	bad({ params: "A'B" }, /e\.code/);
	bad({ country: "UKR" }, /e\.country/);
	assert.ok(isDate("2028-02-29") && !isDate("2027-02-29") && !isDate("2027-1-1"));
});

test("стани: без аналізу, перевірки пакета і значень зміна не публікується", () => {
	const x = { status: "analysis", impact: "є", date_effective: "2027-01-01", check: null, missing: [], has_pack: true };
	assert.strictEqual(blocker({ ...x, status: "new" }, "published"), "regulatory.e.flow");
	assert.strictEqual(blocker({ ...x, status: "new", impact: null, date_effective: null }, "analysis"), null);
	assert.strictEqual(blocker({ ...x, date_effective: null }, "development"), "regulatory.e.need_date");
	assert.strictEqual(blocker({ ...x, impact: null }, "development"), "regulatory.e.need_impact");
	assert.strictEqual(blocker({ ...x, impact: null }, "rejected"), null);
	assert.strictEqual(blocker({ ...x, status: "testing" }, "ready"), "regulatory.e.need_check");
	assert.strictEqual(blocker({ ...x, status: "testing", check: { ok: false } }, "ready"), "regulatory.e.need_check");
	assert.strictEqual(blocker({ ...x, status: "testing", check: { ok: true } }, "ready"), null);
	assert.strictEqual(blocker({ ...x, status: "testing", has_pack: false }, "ready"), null);
	assert.strictEqual(blocker({ ...x, status: "ready", missing: ["UA_PIT"] }, "published"), "regulatory.e.no_value");
	assert.strictEqual(blocker({ ...x, status: "ready" }, "published"), null);
	for (const to of rg.STATUSES) assert.strictEqual(blocker({ ...x, status: "published" }, to), "regulatory.e.flow", "опублікована зміна остаточна");
	for (const [from, list] of Object.entries(rg.FLOW)) for (const to of list) assert.ok(rg.FLOW[to], `${from} → ${to}`);
});

test("параметр: перевірка застаріває за часом і після зміни значення", () => {
	const p = { value: "20", reviewed_value: "20", date_review: "2026-10-01" };
	assert.strictEqual(reviewState(p, "2026-12-01"), "ok");
	assert.strictEqual(reviewState(p, "2026-12-31"), "stale");
	assert.strictEqual(reviewState({ ...p, value: "21" }, "2026-10-02"), "changed");
	assert.strictEqual(reviewState({ value: "20", date_review: null }, "2026-10-02"), "never");
});

test("записи пакета: обов'язкові поля, параметр має значення з дати чинності", () => {
	const ok = { code: "vat-1", names: { en: "x" }, source_name: "Law", source_url: "https://a.b", date_effective: "2026-01-01", areas: ["vat"], params: ["ZZ_VAT"], impact: { en: "x" } };
	const codes = new Map([["ZZ_VAT", new Set(["2026-01-01"])]]);
	const run = (list) => { const e = []; rg.checkPackage(list, codes, e, "f"); return e; };
	assert.deepStrictEqual(run([ok]), []);
	const e = run([ok, ok, { ...ok, code: "b1", date_effective: "2026-02-01" }, { ...ok, code: "b2", params: ["NOPE"] }, { ...ok, code: "b3", names: {}, impact: {}, source_url: "" }, null]).join("\n");
	for (const s of ["vat-1: code", "b1: param ZZ_VAT has no value from 2026-02-01", "b2: unknown param NOPE", "b3: names.en", "b3: impact.en", "b3: source", "undefined: code", ]) assert.ok(e.includes(s) || (s.startsWith("undefined") && /change (undefined|null)/.test(e)), `${s}\n${e}`);
	const ROOT = path.join(__dirname, "..", "..", "modules", "accountingUA", "data");
	const params = new Map(JSON.parse(fs.readFileSync(path.join(ROOT, "params.json"), "utf8")).map((p) => [p.code, new Set(p.values.map((v) => v.date_from))]));
	const real = [];
	rg.checkPackage(JSON.parse(fs.readFileSync(path.join(ROOT, "regulatory-changes.json"), "utf8")), params, real, "ua");
	assert.deepStrictEqual(real, []);
});
