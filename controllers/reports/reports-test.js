"use strict";
/** Тести без бази: ABC / XYZ, оборотність, відносні періоди, розклад, підсумки й PDF. Запуск: node --test controllers/reports/reports-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const log = { error() {}, warn() {}, info() {}, child: () => log };
Module._load = function (req, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return log;
	if (/helpers\/security$/.test(req)) return { isEmail: (s) => /@/.test(s) };
	if (/finance\/settlements$/.test(req)) return { today: () => "2026-12-23" };
	return orig.call(this, req, ...rest);
};
const { abc, months, variation, xyz, turnover } = require("./profit")._test;
const defs = require("./definitions");
const jobs = require("./jobs");
const { isDue } = require("./presets")._test;

test("ABC: межа належить вищому класу, нулі й збиток — C", () => {
	const r = abc(new Map([["a", 70], ["b", 15], ["c", 11], ["d", 4], ["e", 0], ["f", -5]]));
	assert.deepStrictEqual([...r].map(([k, v]) => k + v.cls).sort(), ["aA", "bA", "cB", "dC", "eC", "fC"]);
	assert.strictEqual(r.get("a").share, 70);
	assert.strictEqual(r.get("c").acc, 96);
	assert.strictEqual(abc(new Map([["one", 5]])).get("one").cls, "A");
});
test("місяці періоду і варіація з неповними місяцями", () => {
	const m = months("2026-01-16", "2026-03-31");
	assert.deepStrictEqual(m.map((x) => [x.key, x.days, x.full]), [["2026-01", 16, 31], ["2026-02", 28, 28], ["2026-03", 31, 31]]);
	assert.strictEqual(variation(new Map([["2026-01", 16], ["2026-02", 28], ["2026-03", 31]]), m) < 5, true);
	assert.strictEqual(variation(new Map([["2026-01", 5]]), months("2026-01-01", "2026-02-28")), null);
	assert.deepStrictEqual([5, 20, 60, null].map((v) => xyz(v, 10, 25)), ["X", "Y", "Z", ""]);
	assert.strictEqual(months("2025-12-31", "2026-01-01").length, 2);
});
test("оборотність: разів і днів", () => {
	assert.deepStrictEqual(turnover(1000, 3000, 4000, 90), { turnover: 2, turn_days: 45 });
	assert.deepStrictEqual(turnover(0, 0, 100, 30), { turnover: "", turn_days: "" });
});
test("відносні періоди", () => {
	const r = (k, d = "2026-12-23") => defs.rangeOf(k, d).join(" ");
	assert.strictEqual(r("7"), "2026-12-17 2026-12-23");
	assert.strictEqual(r("prev_month", "2026-01-15"), "2025-12-01 2025-12-31");
	assert.strictEqual(r("quarter"), "2026-10-01 2026-12-23");
	assert.strictEqual(r("prev_quarter", "2026-02-10"), "2025-10-01 2025-12-31");
	assert.strictEqual(r("prev_year"), "2025-01-01 2025-12-31");
	const p = defs.parseParams(defs.BY_KEY.get("acc_card"), { range: "month", id_ledger: "3", account: " 361 " });
	assert.deepStrictEqual(p, { range: "month", date_from: "2026-12-01", date_to: "2026-12-23", id_ledger: 3, account: "361" });
	assert.throws(() => defs.parseParams(defs.BY_KEY.get("acc_card"), { range: "month", id_ledger: 3 }), /required/);
});
test("розклад: година, день тижня, останній день місяця, один раз на день", () => {
	const at = (s, date, hour, last) => isDue(s, { date, hour }, last);
	assert.strictEqual(at({ freq: "daily", hour: 8 }, "2026-12-23", 7), false);
	assert.strictEqual(at({ freq: "daily", hour: 8 }, "2026-12-23", 11, "2026-12-22"), true);
	assert.strictEqual(at({ freq: "daily", hour: 8 }, "2026-12-23", 11, "2026-12-23"), false);
	assert.strictEqual(at({ freq: "weekly", hour: 8, weekday: 3 }, "2026-12-23", 9), true);
	assert.strictEqual(at({ freq: "weekly", hour: 8, weekday: 7 }, "2026-12-27", 9), true);
	assert.strictEqual(at({ freq: "monthly", hour: 8, day: 0 }, "2026-02-28", 9), true);
	assert.strictEqual(at({ freq: "monthly", hour: 8, day: 0 }, "2026-12-30", 9), false);
	assert.strictEqual(at({ freq: "monthly", hour: 8, day: 5 }, "2026-12-05", 9), true);
});
test("кожен звіт має назву, опис, групу і право", () => {
	const L = require("../../locales/uk/reports/reports.json").reports;
	for (const d of defs.REPORTS) {
		assert.ok(defs.GROUPS.includes(d.group) && L.g[d.group], d.key);
		assert.ok(L.r[d.key].title && L.r[d.key].desc, d.key);
		assert.strictEqual(d.perm.length, 2, d.key);
		for (const f of d.params) if (f.type === "select") for (const o of f.options) assert.ok(L.p.o[o], `${d.key}: ${o}`);
	}
	assert.throws(() => defs.register({ key: "x" }), /register/);
});
test("підсумок і PDF: екранування, широка таблиця — альбомна", () => {
	const t = (k) => k.split(".").pop();
	const s = { key: "x", columns: [["label", 10], ["amount", 10, "#,##0.00"], ["n", 5, null, "Кількість"]], rows: [{ label: "<b>", amount: 1.1, n: 2 }, { label: "y", amount: 2.2, n: "" }], totals: ["amount"] };
	assert.deepStrictEqual(jobs._test.totalRow(s, t), { amount: 3.3, label: "total" });
	assert.strictEqual(jobs._test.totalRow({ ...s, rows: [] }, t), null);
	const html = jobs._test.pdfHtml({ report: "acc_card", params: { date_from: "2026-01-01", date_to: "2026-01-31" }, locale: "uk" }, [s], ["Книга"], t);
	assert.ok(html.includes("&lt;b&gt;") && !html.includes("<b>") && html.includes("Кількість") && html.includes("portrait"));
	assert.ok(jobs._test.pdfHtml({ report: "acc_card", params: {}, locale: "uk" }, [{ ...s, columns: Array.from({ length: 8 }, (_, i) => ["c" + i, 5]) }], [], t).includes("landscape"));
});
