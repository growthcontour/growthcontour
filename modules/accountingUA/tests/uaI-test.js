"use strict";
/**
 * Тести без бази: книга доходів (збереження рішень людини, виключення, розбивка за ставками й видами, ліміт групи),
 * умови єдиного податку, штраф і пеня.
 * Запуск: node --test modules/accountingUA/tests/uaI-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const PARAMS = require("../data/params.json");
const rows = { profiles: [], book: [] };
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql) => (/_profiles/.test(sql) && /SELECT/.test(sql) ? [rows.profiles] : /_income_book/.test(sql) && /SELECT/.test(sql) ? [rows.book] : [[]]) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req))
		return { value: async (code, { date }) => { const p = PARAMS.find((x) => x.code === code); const v = p && p.values.filter((x) => x.date_from <= date).sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0]; return v ? v.value : undefined; } };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../../helpers/money");
const income = require("../controllers/income");
const { plan, recognized, summarize, limitLevel } = income._test;
const { activities, staff } = require("../controllers/single-tax")._test;
const { estimate } = require("../controllers/taxcal")._test;

const src = (o) => ({ source_type: "payment", source_ref: "1:a", source_id: 1, date: "2026-02-01", amount: "100.00", kind: "income", description: "N1", currency: "UAH", amount_currency: null, rate: null, income_type: "goods", service_share: "0", rate_kind: "base", excluded: null, ...o });
const entry = (o) => ({ date: "2026-02-01", amount: "100", income_type: "goods", service_share: 0, rate_kind: "base", excluded: null, amount_excluded: null, ...o });

test("оновлення книги: нове додається, зникле видаляється, рішення людини лишаються", () => {
	const old = [
		{ ...src({}), id: 1, is_edited: 1, excluded: "mistaken", income_type: "other", service_share: "0.00000000" },
		{ ...src({ source_ref: "2:b", amount: "50.00" }), id: 2, is_edited: 0, excluded: null, income_type: "other" },
		{ ...src({ source_ref: "3:c" }), id: 3, is_edited: 0 },
		{ ...src({ source_ref: null }), id: 4, is_edited: 0 },
	];
	const p = plan([src({ amount: "120.00", source_id: 9 }), src({ source_ref: "2:b", amount: "50.00" }), src({ source_ref: "5:e" })], old);
	assert.deepStrictEqual(p.update, [{ id: 1, set: { amount: "120.00", source_id: 9 } }, { id: 2, set: { income_type: "goods" } }]);
	assert.deepStrictEqual(p.insert.map((x) => x.source_ref), ["5:e"]);
	assert.deepStrictEqual(p.remove.sort(), [3, 4]);
	assert.deepStrictEqual(plan([src({})], [{ ...src({ rate: null }), id: 1, is_edited: 0, amount: "100.0000", service_share: "0.00000000" }]), { insert: [], update: [], remove: [] });
});

test("визнаний дохід: повне і часткове виключення", () => {
	assert.strictEqual(recognized(entry({ excluded: "loan" })).toFixed(2), "0.00");
	assert.strictEqual(recognized(entry({ excluded: "agent", amount_excluded: "90" })).toFixed(2), "10.00");
	assert.strictEqual(recognized(entry({ amount: "-100", excluded: "agent", amount_excluded: "90" })).toFixed(2), "-10.00");
});

test("розбивка: види, ставки, перевищення ліміту — у кварталі перевищення", () => {
	const q = summarize([
		entry({ amount: "600", income_type: "mixed", service_share: "0.25" }),
		entry({ date: "2026-05-01", amount: "300", rate_kind: "noncash", income_type: "other" }),
		entry({ date: "2026-08-01", amount: "400" }),
		entry({ date: "2026-11-01", amount: "-250" }),
	], D(1000));
	assert.deepStrictEqual([q[0].types.goods, q[0].types.services].map((v) => v.toFixed(2)), ["450.00", "150.00"]);
	assert.strictEqual(q[1].rates.noncash.toFixed(2), "300.00");
	assert.deepStrictEqual([q[2].rates.base, q[2].rates.excess].map((v) => v.toFixed(2)), ["100.00", "300.00"]);
	// Повернення в 4 кварталі зменшує спершу перевищення
	assert.deepStrictEqual([q[3].rates.base, q[3].rates.excess, q[3].cumulative].map((v) => v.toFixed(2)), ["0.00", "-250.00", "1050.00"]);
	for (const x of q) assert.ok(Object.values(x.rates).reduce((s, v) => s.plus(v), D(0)).eq(x.income));
});

test("пороги ліміту 70 / 90 / 100 %", () => {
	assert.deepStrictEqual([null, 69.9, 70, 89.9, 90, 100, 100.1].map(limitLevel), [null, "ok", "warning", "warning", "danger", "danger", "over"]);
});

test("книга 3 групи: ФОП — 15 % і юрособа — подвійна ставка за негрошовий дохід, військовий збір з усього доходу", async () => {
	rows.profiles = [{ id: 1, regime: "single_3", date_from: "2026-01-01", date_to: null, single_rate: null, esv_self: 1, employees: 0, note: null }];
	const r = (o) => ({ id: 1, kind: "income", source_type: "payment", source_id: 1, currency: "UAH", amount_currency: null, rate: null, is_edited: 0, ...entry(o) });
	rows.book = [r({ amount: "10000" }), r({ amount: "1000", rate_kind: "noncash" })];
	let b = await income.book({ id: 1, entity_type: "sole_proprietor" }, 2026);
	assert.deepStrictEqual([b.quarters[0].single_tax, b.quarters[0].single_extra, b.quarters[0].military, b.quarters[0].esv], ["500.00", "150.00", "110.00", "5707.02"]);
	assert.strictEqual(b.limit, "10091049.00");
	b = await income.book({ id: 1, entity_type: "company" }, 2026);
	assert.strictEqual(b.quarters[0].single_extra, "100.00");
	// Декларація: ті самі суми наростаючим підсумком
	const reports = require("../controllers/reports");
	const def = reports.defOf("single3");
	const out = await reports.compute(null, { id: 1, entity_type: "sole_proprietor" }, def, reports.periodOf(def, 2026, 1), {});
	const v = Object.fromEntries(out.rows.filter((x) => !x.header).map((x) => [x.code, x.cols[0].value]));
	assert.deepStrictEqual([v.R006G3, v.R007G3, v.R012G3, v.R014G3, v.R025G3], ["10000.00", "1000.00", "650.00", "650.00", "110.00"]);
	assert.deepStrictEqual(out.rows.filter((x) => x.pay).map((x) => x.code), ["R014G3", "R025G3"]);
});

test("фіксовані платежі груп 1 і 2 за 2026 і 2027 роки", async () => {
	const p = (regime) => ({ regime, date_from: "2025-01-01", date_to: null, single_rate: null, esv_self: true });
	const f = async (g, y) => Object.values(await income.monthly(p(g), y, 3)).map((x) => x.toFixed(2));
	assert.deepStrictEqual(await f("single_1", 2026), ["332.80", "864.70", "1902.34"]);
	assert.deepStrictEqual(await f("single_2", 2026), ["1729.40", "864.70", "1902.34"]);
	assert.deepStrictEqual(await f("single_2", 2027), ["1909.20", "954.60", "2100.12"]);
});

test("умови єдиного податку: види діяльності за групою і датою, працівники", () => {
	const a = activities(["47.91", "92.00", "62.01", "68.31", "80.10"], 3, "2026-06-01");
	assert.deepStrictEqual(a, { forbidden: ["92.00", "80.10"], partial: ["47.91", "68.31"].filter((x) => x !== "68.31"), group: [], unusual: [] });
	assert.deepStrictEqual(activities(["80.10"], 3, "2025-06-01").forbidden, []);
	assert.deepStrictEqual(activities(["68.31"], 2, "2026-06-01").group, ["68.31"]);
	assert.deepStrictEqual(activities(["62.01", "47.82"], 1, "2026-06-01").unusual, ["62.01"]);
	// Той самий код у двох класифікаторах — м'якший рівень
	assert.deepStrictEqual(activities(["47.81"], 2, "2027-02-01"), { forbidden: [], partial: ["47.81"], group: [], unusual: [] });
	assert.deepStrictEqual(activities(["80.01"], 3, "2027-02-01").forbidden, ["80.01"]);
	assert.deepStrictEqual([staff(1, 1), staff(10, 2), staff(11, 2), staff(500, 3), staff(null, 1)], [{ n: 1, max: 0 }, null, { n: 11, max: 10 }, null, null]);
});

test("штраф і пеня: 5 / 10 %, з 91-го дня за ставкою НБУ кожного дня, авансовий внесок, ЄСВ", async () => {
	const rate = (code, date) => income.pv(code, date);
	const e = (o) => estimate({ code: "single_pay_q", tax: "single", amount: "1000", due: "2026-02-19", parts: [], today: "2026-03-01", rate, ...o });
	assert.deepStrictEqual(await e({}), { fine: "50.00", interest: "0.00" });
	assert.deepStrictEqual(await e({ parts: [{ date: "2026-02-19", amount: "1000" }] }), { fine: "0.00", interest: "0.00" });
	assert.deepStrictEqual(await e({ parts: [{ date: "2026-03-21", amount: "400" }, { date: "2026-03-22", amount: "600" }] }), { fine: "80.00", interest: "0.00" });
	// 100 днів: 10 днів пені за 15 % річних
	assert.deepStrictEqual(await e({ today: "2026-05-30" }), { fine: "100.00", interest: "4.11" });
	assert.deepStrictEqual(await e({ code: "single_advance", amount: "1729.40", due: "2026-02-20", today: "2026-02-25" }), { fine: "864.70", interest: "0.00" });
	assert.deepStrictEqual(await e({ code: "esv_self", tax: "esv", due: "2026-04-20", today: "2026-04-30" }), { fine: "200.00", interest: "10.00" });
});
