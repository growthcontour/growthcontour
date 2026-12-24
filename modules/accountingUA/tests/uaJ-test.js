"use strict";
/**
 * ФОП на загальній системі без бази: собівартість за оплатами, амортизація, чистий дохід, аванси, ЄСВ, Типова форма, ПДВ у доході,
 * річна декларація, строки.
 * Запуск: node --test modules/accountingUA/tests/uaJ-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const PARAMS = require("../data/params.json");
const rows = { profiles: [], income: [], expense: [] };
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req))
		return { query: async (sql) => (!/SELECT/.test(sql) ? [[]] : /_profiles/.test(sql) ? [rows.profiles] : /_income_book/.test(sql) ? [rows.income] : /_expense_book/.test(sql) ? [rows.expense] : /SELECT entity_type/.test(sql) ? [[{ entity_type: "sole_proprietor" }]] : [[]]) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req))
		return { value: async (code, { date }) => { const p = PARAMS.find((x) => x.code === code); const v = p && p.values.filter((x) => x.date_from <= date).sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0]; return v ? v.value : undefined; } };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../../helpers/money");
const general = require("../controllers/general");
const { depreciation, costEntries, summarize, form } = general._test;
const income = require("../controllers/income");
const org = { id: 1, entity_type: "sole_proprietor" };
const esv = (o = {}) => Array.from({ length: 12 }, () => ({ rate: "22", min: "8647", max: "172940", on: true, always: false, ...o }));

test("собівартість: частками оплат, не більше собівартості; повернення товару зменшує", () => {
	const orders = new Map([[1, { total: "300", sale: "100.01", back: "40", refunds: D(120) }], [2, { total: "50", sale: "0", back: "0", refunds: D(0) }]]);
	const pay = (id, amount, d, id_order = 1) => ({ id, id_order, amount, d, ref: `r${id}`, reference: "N" });
	const e = costEntries([pay(1, "100", "2026-01-10"), pay(2, "200", "2026-02-10"), pay(3, "50", "2026-02-11"), pay(4, "50", "2026-02-11", 2)], [{ id: 7, id_order: 1, amount: "60", d: "2026-03-01" }, { id: 8, id_order: 1, amount: "60", d: "2026-03-02" }], orders);
	assert.deepStrictEqual(e.map((x) => [x.source_type, x.date, x.amount]), [["cogs", "2026-01-10", "33.34"], ["cogs", "2026-02-10", "66.67"], ["cogs_back", "2026-03-01", "-20.00"], ["cogs_back", "2026-03-02", "-20.00"]]);
});

test("амортизація: з місяця після введення, мінімальні строки ФОП, сума за весь строк дорівнює вартості", () => {
	const a = { cost: "10000", tax_group: "4.1", tax_months: 24, date_in_service: "2024-03-15", date_disposed: null };
	const all = [2024, 2025, 2026, 2027, 2028, 2029].flatMap((y) => depreciation(a, y));
	assert.strictEqual(all.length, 60, "машини — не менше 5 років");
	assert.strictEqual(all[0].month, "2024-04");
	assert.strictEqual(all.reduce((s, x) => s.plus(x.amount), D(0)).toFixed(2), "10000.00");
	assert.deepStrictEqual([general.minMonths("1"), general.minMonths("2"), general.minMonths("3.1"), general.minMonths("5"), general.minMonths("n6")], [null, 180, 120, 60, 0]);
	assert.deepStrictEqual(depreciation({ ...a, tax_group: "1" }, 2025), []);
	assert.strictEqual(depreciation({ ...a, date_disposed: "2025-05-20" }, 2025).length, 5);
});

test("рік: аванси за кварталами без збиткового і четвертого, остаточна сума, ЄСВ у межах бази", () => {
	const i = (date, v) => ({ date, recognized: v });
	const e = (date, category, v) => ({ date, category, recognized: v });
	const s = summarize([i("2026-01-15", "100000"), i("2026-04-10", "10000"), i("2026-07-01", "300000"), i("2026-11-01", "50000")], [e("2026-01-20", "goods", "60000"), e("2026-04-11", "other", "30000"), e("2026-11-02", "wages", "45000")], { pit: "18", mil: "5" }, esv());
	assert.deepStrictEqual(s.quarters.map((q) => q.pit.toFixed(2)), ["7200.00", "0.00", "54000.00", "0.00"]);
	assert.deepStrictEqual([s.year.net, s.year.pit, s.year.pit_advance, s.year.pit_final, s.year.mil_final].map((v) => v.toFixed(2)), ["325000.00", "58500.00", "61200.00", "-2700.00", "-750.00"]);
	assert.deepStrictEqual([0, 3, 6, 10].map((m) => s.months[m].esv_base.toFixed(2)), ["40000.00", "0.00", "172940.00", "8647.00"]);
	assert.strictEqual(s.months[10].esv.toFixed(2), "1902.34");
	assert.strictEqual(summarize([], [], { pit: "18", mil: "5" }, esv({ always: true })).year.esv.toFixed(2), "22828.08");
	assert.strictEqual(summarize([i("2026-01-15", "1")], [], { pit: "18", mil: "5" }, esv({ on: false })).year.esv.toFixed(2), "0.00");
});

test("Типова форма: дні, підсумки місяця, кварталу, року", () => {
	const f = form([{ date: "2026-01-05", recognized: "100" }, { date: "2026-01-05", recognized: "-20" }, { date: "2026-02-01", recognized: "50" }], [{ date: "2026-01-05", category: "goods", recognized: "30", document: "" }, { date: "2026-02-03", category: "other", recognized: "70", document: "MO-1" }, { date: "2026-02-04", category: "goods", recognized: "0", document: "X" }]);
	assert.deepStrictEqual(f.map((r) => r.kind), ["day", "month", "day", "day", "month", "quarter", "year"]);
	assert.deepStrictEqual([f[0].income, f[0].refund, f[0].declared, f[0].net], ["100.00", "20.00", "80.00", "50.00"]);
	assert.strictEqual(f[3].docs, "MO-1");
	assert.deepStrictEqual([f[6].declared, f[6].goods, f[6].other, f[6].net], ["130.00", "30.00", "70.00", "30.00"]);
});

test("ПДВ у сумі не є доходом", () => {
	assert.strictEqual(income.recognized({ amount: "120", amount_vat: "20" }).toFixed(2), "100.00");
	assert.strictEqual(income.recognized({ amount: "-120", amount_vat: "-20" }).toFixed(2), "-100.00");
	assert.strictEqual(income.recognized({ amount: "120", amount_vat: "0", excluded: "loan", amount_excluded: null }).toFixed(2), "0.00");
});

test("перехід з 3 групи на загальну всередині року: книга і декларація беруть лише свій період", async () => {
	const p = (o) => ({ id: 1, single_rate: null, esv_self: 1, esv_min: 0, depreciation: 0, employees: 0, note: null, ...o });
	rows.profiles = [p({ regime: "general", date_from: "2026-07-01", date_to: null }), p({ regime: "single_3", date_from: "2026-01-01", date_to: "2026-06-30" })];
	const inc = (date, amount) => ({ id: 1, date, amount, kind: "income", source_type: "payment", source_id: 1, currency: "UAH", amount_currency: null, rate: null, amount_vat: "0", income_type: "goods", service_share: 0, rate_kind: "base", excluded: null, amount_excluded: null, is_edited: 0 });
	rows.income = [inc("2026-02-01", "100000"), inc("2026-08-01", "50000")];
	rows.expense = [{ id: 1, date: "2026-08-02", amount: "20000", category: "goods", source_type: "cogs", source_id: 1, currency: "UAH", amount_currency: null, rate: null, excluded: null, amount_excluded: null, is_edited: 0 }];
	const single = await income.book(org, 2026);
	assert.strictEqual(single.total, "100000.00");
	const g = await general.book(org, 2026);
	assert.deepStrictEqual([g.total.income, g.total.net, g.quarters[2].pit, g.quarters[2].mil], ["50000.00", "30000.00", "5400.00", "1500.00"]);
	const reports = require("../controllers/reports");
	const def = reports.defOf("fop_general");
	const per = reports.periodOf(def, 2026, 0);
	assert.strictEqual(reports.dueOf(def, per), "2027-04-30");
	const v = Object.fromEntries((await reports.compute(null, org, def, per, {})).rows.filter((x) => !x.header).map((x) => [x.code, x.cols[0].value]));
	assert.deepStrictEqual(["F2.G4", "F2.G5", "F2.G9", "F2.R011G3", "F2.R012G3", "R0201G3", "F2.R021G3", "R0211G3", "R0111G3", "R012G3"].map((k) => v[k]), ["50000.00", "20000.00", "30000.00", "5400.00", "5400.00", "0.00", "1500.00", "0.00", "100000.00", "130000.00"]);
	assert.deepStrictEqual(await general.book({ id: 1, entity_type: "company" }, 2026), { active: false });
	const fop = require("../controllers/fop");
	const cal = await fop.calendar(1, 2026, []);
	assert.deepStrictEqual(cal.filter((c) => c.key === "fop_general_advance").map((c) => [c.period, c.date]), [["2026-Q3", "2026-10-19"]]);
});
