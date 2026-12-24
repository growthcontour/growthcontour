"use strict";
/**
 * Наскрізні сценарії (ACCOUNTING-SPEC 34.3) на фіксованих даних: документи → проводки за правилами пакета → податки → декларації →
 * фінзвітність. У кожному сценарії дебет дорівнює кредиту, баланс сходиться, а суми декларацій збігаються з рахунками обліку.
 * Сценарій 9 (ПРРО) — разом з модулем фіскалізації. Зміна норми чи правила, що ламає облік, видна тут одразу.
 * Запуск: node --test modules/accountingUA/tests/scenarios-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const db = { profiles: [], income: [], expense: [], q: [], writes: [] };
async function query(sql, p) {
	const s = String(sql).replace(/\s+/g, " ").trim();
	if (/^(INSERT|DELETE|UPDATE)/.test(s)) return db.writes.push([s, p]) && [{ affectedRows: 1 }];
	for (const [re, rows] of db.q) if (re.test(s)) return [rows];
	if (!/^SELECT/.test(s)) return [[]];
	if (/_profiles/.test(s)) return [db.profiles];
	if (/_income_book/.test(s)) return [db.income];
	if (/_expense_book/.test(s)) return [db.expense];
	if (/SELECT entity_type/.test(s)) return [[{ entity_type: "sole_proprietor" }]];
	return [[]];
}
const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
let method = "average";
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query, getConnection: async () => conn };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	if (/(accounting\/params|^\.\/params)$/.test(req)) return require("./helpers/ledger").params;
	if (req === "./policies") return { resolver: async () => () => ({ inventory: { method, allocation: "value" } }) };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../../helpers/money");
const { Ledger, vars, lookup } = require("./helpers/ledger");

const FOP = { id: 1, entity_type: "sole_proprietor" };
const profile = (o) => ({ id: 1, regime: "single_3", date_from: "2026-01-01", date_to: null, single_rate: null, esv_self: 1, esv_min: 0, depreciation: 0, employees: 0, note: null, ...o });
let id = 0;
const book = (date, amount, o = {}) => ({ id: ++id, kind: "income", date, amount, source_type: "payment", source_id: id, currency: "UAH", amount_currency: null, rate: null, amount_vat: "0", income_type: "goods", service_share: 0, rate_kind: "base", excluded: null, amount_excluded: null, is_edited: 0, note: null, ...o });
const values = (out) => Object.fromEntries(out.rows.filter((r) => !r.header).map((r) => [r.code, r.cols[0].value]));
const pct = (amount, code, date) => D(amount).times(lookup(code, { date }).value).div(100).round(2);
const eq = (a, b, m) => assert.strictEqual(D(a).toFixed(2), D(b).toFixed(2), m);

/* ═══ ПДВ: декларація з тих самих накладних, що проведені в книзі ═══ */
const ZERO = { base_20: "0", vat_20: "0", base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "0", base_exempt: "0", vat: "0", total: "0" };
function vatDecl(out, credit, customs = "0") {
	const IPN = "111111111111";
	const inv = (x) => ({ id: ++id, kind: "pn", source_type: "order", status: "registered", party_ipn: IPN, number: String(id), date: "2026-10-10", id_parent: null, usage_kind: "taxable", is_fixed: 0, ...x });
	const amounts = (base) => ({ ...ZERO, base_20: base, vat_20: D(base).times("0.2").toFixed(2), vat: D(base).times("0.2").toFixed(2) });
	const kind = (b) => (D(b).sign() < 0 ? "rk" : "pn");
	const src = { out: out.map((b) => ({ ...inv({ kind: kind(b) }), ...amounts(b) })), credit: credit.map((b) => ({ inv: inv({ kind: kind(b) }), cash: false, amounts: amounts(b) })), credit_free: "0", customs, limit: "0", prev21: "0", prevD2: [], parentDate: new Map(), parentNumber: new Map(), benefit: {}, exemptBuy: { 20: D(0), 7: D(0), 14: D(0), 0: D(0) }, shareYear: null, noShare: [], debt: "0" };
	const r = require("../controllers/vatdecl")._test.assemble(src, {}, { from: "2026-10-01", to: "2026-10-31", periodType: 1, periodMonth: 10, year: 2026, n: 10 }, "123456789012");
	assert.ok(r.checks.every((c) => c.ok), JSON.stringify(r.checks.filter((c) => !c.ok)));
	return values(r);
}
/** Податок на прибуток за рядками декларації (без різниць або з ними) */
function profitDecl(income, result, rows = []) {
	const { rowsOf, riRows } = require("../controllers/profit-decl")._test;
	const profit = require("../controllers/profit");
	const list = rows.map(([row, amount]) => { const r = profit.ROWS.find((x) => x.code === row); return { row, name: r.name, article: r.article, direction: r.dir, amount, auto: true, applied: true, description: "" }; });
	const r = rowsOf({ income, result, ri: riRows({ mode: "with", base: "year", rows: list, hints: [], assets: [], no_card: 0, missing_rates: [], controlled: [] }), rate: lookup("UA_CIT", { date: "2026-12-31" }).value, inputs: {}, stan: 1, prev: {}, filed: {} });
	return { object: r.v.R004G3.toFixed(0), tax: r.v.R017G3.toFixed(0) };
}

test("1. ФОП 3 групи, неплатник ПДВ: продаж, оплата, повернення, валюта, ліміт, податки, декларація", async () => {
	db.profiles = [profile()];
	db.income = [
		book("2026-01-15", "50000"), // комісію банку 750 утримано з виплати — дохід повною сумою
		book("2026-02-10", "45000", { currency: "EUR", amount_currency: "1000", rate: "45", income_type: "services" }),
		book("2026-03-05", "-5000"), // повернення покупцю
		book("2026-03-20", "20000", { excluded: "loan" }), // поворотна допомога — не дохід
		book("2026-05-05", "110000"),
	];
	const income = require("../controllers/income");
	const b = await income.book(FOP, 2026);
	assert.deepStrictEqual([b.quarters[0].income, b.quarters[0].cumulative, b.quarters[1].cumulative, b.total], ["90000.00", "90000.00", "200000.00", "200000.00"]);
	eq(b.limit, D(lookup("UA_MIN_WAGE", { date: "2026-01-01" }).value).times(1167));
	assert.strictEqual(b.limit_level, "ok");
	const reports = require("../controllers/reports");
	const def = reports.defOf("single3");
	const q1 = values(await reports.compute(null, FOP, def, reports.periodOf(def, 2026, 1), {}));
	const q2 = values(await reports.compute(null, FOP, def, reports.periodOf(def, 2026, 2), {}));
	// Декларація = книга: 5 % і 1 % наростаючим підсумком
	eq(q1.R014G3, pct("90000", "UA_SINGLE_TAX_G3", "2026-03-31"));
	eq(q2.R008G3, b.quarters[1].cumulative);
	eq(D(q1.R014G3).plus(q2.R014G3), pct("200000", "UA_SINGLE_TAX_G3", "2026-06-30"));
	eq(D(q1.R025G3).plus(q2.R025G3), pct("200000", "UA_MIL_LEVY_FOP_G3", "2026-06-30"));
	eq(b.quarters[0].esv, pct(D("8647").times(3), "UA_ESV", "2026-03-31"));
	const cal = await require("../controllers/fop").calendar(1, 2026, []);
	assert.ok(cal.length && cal.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.date)));
	assert.strictEqual(reports.dueOf(def, reports.periodOf(def, 2026, 1)), "2026-05-11");
});

test("2. ФОП на загальній системі: дохід, підтверджені витрати, чистий дохід, декларація", async () => {
	const general = require("../controllers/general");
	// Замовлення 60 000 із собівартістю 36 000 оплачено двома частинами: витрати визнаються частками оплати
	const cost = general._test.costEntries([{ id: 1, id_order: 1, amount: "20000", d: "2026-02-01", ref: "a", reference: "N1" }, { id: 2, id_order: 1, amount: "40000", d: "2026-05-01", ref: "b", reference: "N1" }], [], new Map([[1, { total: "60000", sale: "36000", back: "0", refunds: D(0) }]]));
	assert.deepStrictEqual(cost.map((c) => c.amount), ["12000.00", "24000.00"]);
	db.profiles = [profile({ regime: "general" })];
	db.income = [book("2026-02-01", "20000"), book("2026-05-01", "40000")];
	const exp = (date, amount, category) => ({ id: ++id, date, amount, category, source_type: "manual", source_id: id, currency: "UAH", amount_currency: null, rate: null, excluded: null, amount_excluded: null, is_edited: 0 });
	db.expense = [...cost.map((c) => exp(c.date, c.amount, "goods")), exp("2026-05-10", "4000", "other")];
	const g = await general.book(FOP, 2026);
	assert.deepStrictEqual([g.total.income, g.total.net], ["60000.00", "20000.00"]);
	eq(g.total.pit, pct("20000", "UA_PIT", "2026-12-31"));
	eq(g.total.mil, pct("20000", "UA_MIL_LEVY", "2026-12-31"));
	const reports = require("../controllers/reports");
	const def = reports.defOf("fop_general");
	const v = values(await reports.compute(null, FOP, def, reports.periodOf(def, 2026, 0), {}));
	eq(v["F2.G4"], g.total.income);
	eq(v["F2.G9"], g.total.net);
	eq(v["F2.R011G3"], g.total.pit);
	eq(v["F2.R021G3"], g.total.mil);
});

test("3. ТОВ, платник ПДВ: закупівля, продаж, ПН, ПДВ, прибуток з різницями, фінзвітність", async () => {
	const l = new Ledger();
	l.entry("2026-10-01", "311", "401", "100000");
	await l.doc("stock_receipt", "2026-10-02", vars.receipt({ amount: "30000" }));
	await l.doc("vat_in_credit", "2026-10-02", vars.vat("6000"));
	await l.doc("money_payment", "2026-10-05", vars.money({ amount: "36000", party: "supplier", item: "goods" }));
	// До реєстрації вхідної ПН податкового кредиту немає — сума чекає на 644
	assert.deepStrictEqual([l.balance("2026-10-05", "644"), l.balance("2026-10-05", "6412"), l.balance("2026-10-05", "631")], ["6000.00", "0.00", "0.00"]);
	await l.doc("vat_in_confirm", "2026-10-10", vars.vat("6000"));
	await l.doc("order_sale", "2026-10-15", vars.sale({ net: "40000", tax: "8000", cogs: "24000", fee: "500" }));
	await l.doc("vat_out", "2026-10-15", vars.vat("8000"));
	await l.doc("money_receipt", "2026-10-16", vars.money({ amount: "47500" }));
	const v = vatDecl(["40000"], ["30000"]);
	// ПДВ до сплати в декларації = кредитове сальдо 6412
	eq(v.R180GB, D(l.balance("2026-10-31", "6412")).neg());
	assert.deepStrictEqual(["36", "643", "644", "631"].map((a) => l.balance("2026-10-31", a)), ["0.00", "0.00", "0.00", "0.00"]);
	const before = await l.form("ua_small_pl", "2026-01-01", "2026-12-31");
	assert.deepStrictEqual([before["2000"], before["2050"], before["2180"], before["2290"]], ["40000.00", "24000.00", "500.00", "15500.00"]);
	// Збільшувальна різниця 1 000: об'єкт 16 500, податок 18 %
	const p = profitDecl(before["2280"], before["2290"], [["1.1.1", "1000"]]);
	assert.deepStrictEqual(p, { object: "16500", tax: "2970" });
	l.entry("2026-12-31", "981", "6413", p.tax);
	const pl = await l.form("ua_small_pl", "2026-01-01", "2026-12-31");
	eq(l.close("2026-12-31"), pl["2350"]);
	const bs = await l.check("2026-12-31");
	eq(bs["1420"], pl["2350"], "нерозподілений прибуток = чистий прибуток");
	eq(bs["1621"], p.tax);
	eq(bs["1100"], "6000");
	assert.strictEqual(l.balance("2026-12-31", "7", "9"), "0.00");
	// Повна форма № 1 дає той самий підсумок
	const full = await l.form("ua_balance", "2026-01-01", "2026-12-31");
	eq(full["1300"], bs["1300"]);
	eq(full["1900"], bs["1900"]);
	// Сплата закриває борг перед бюджетом
	await l.doc("money_payment", "2027-01-20", vars.money({ amount: "2000", party: "", item: "tax_vat" }));
	await l.doc("money_payment", "2027-03-10", vars.money({ amount: "2970", party: "", item: "tax_income" }));
	assert.strictEqual(l.balance("2027-03-31", "641"), "0.00");
});

test("4. ТОВ, неплатник ПДВ: повний цикл, амортизація, прибуток, фінзвітність", async () => {
	const l = new Ledger();
	l.entry("2026-01-05", "311", "401", "200000");
	await l.doc("fa_in_service", "2026-01-10", { asset: { id: 1, code: "FA-1", name: "Ноутбук", intangible: false, low_value: false, purpose: "admin", department: 1, supplier: 3, cost: "24000", account: "", account_dep: "" } });
	// Без ПДВ собівартість запасу — уся сума постачальника
	await l.doc("stock_receipt", "2026-02-01", vars.receipt({ amount: "60000" }));
	await l.doc("money_payment", "2026-02-02", vars.money({ amount: "84000", party: "supplier", item: "goods" }));
	await l.doc("order_sale", "2026-03-01", vars.sale({ net: "90000", cogs: "45000" }));
	await l.doc("money_receipt", "2026-03-02", vars.money({ amount: "90000" }));
	await l.doc("fa_depreciation", "2026-12-31", { dep: { amount: "11000", period: "2026-12", intangible: false, department: 1, assets: 1, low_value: false, purpose: "admin", account_dep: "" } });
	assert.strictEqual(l.balance("2026-12-31", "64"), "0.00", "ПДВ в обліку немає");
	const pre = await l.form("ua_small_pl", "2026-01-01", "2026-12-31");
	const p = profitDecl(pre["2280"], pre["2290"]);
	assert.deepStrictEqual([pre["2290"], p.tax], ["34000.00", "6120"]);
	l.entry("2026-12-31", "981", "6413", p.tax);
	l.close("2026-12-31");
	const bs = await l.check("2026-12-31");
	assert.deepStrictEqual([bs["1011"], bs["1012"], bs["1100"], bs["1165"], bs["1400"], bs["1420"], bs["1620"]], ["24000.00", "11000.00", "15000.00", "206000.00", "200000.00", "27880.00", "6120.00"]);
});

test("5. Працівник: оклад, відпускні, лікарняні, ПДФО, збір, ЄСВ, проводки, виплата", async () => {
	const { payroll } = require("../controllers/payroll");
	const sick = await payroll.sick({ type: { pay: "sick", code: "sick" }, average: { daily: "600.00", note: "" }, facts: [{ code: "insurance_since", date_from: "2015-01-01", date_to: "" }], start: "2026-10-05" });
	assert.deepStrictEqual([sick.daily, sick.own], ["600.00", 5]);
	const line = (type, amount, o = {}) => ({ side: "accrual", type, period: "2026-10", amount, ...o });
	const lines = [line("salary", "15000.00"), line("vacation", "4000.00"), line("sick_own", D(sick.daily).times(5).toFixed(2)), line("sick_fund", D(sick.daily).times(2).toFixed(2))];
	const t = await payroll.taxes({ period: "2026-10", org: { entity_type: "company" }, employments: [{ kind: "main", date_start: "2020-01-01", date_end: "" }], facts: [], before: [], lines });
	const gross = lines.reduce((s, x) => s.plus(x.amount), D(0));
	const of = (list, type) => list.filter((x) => x.type === type).reduce((s, x) => s.plus(x.amount), D(0));
	eq(of(t.deductions, "income_tax"), pct(gross, "UA_PIT", "2026-10-31"));
	eq(of(t.deductions, "levy"), pct(gross, "UA_MIL_LEVY", "2026-10-31"));
	eq(of(t.charges, "social"), pct(gross, "UA_ESV", "2026-10-31"));
	const l = new Ledger();
	l.entry("2026-10-01", "311", "401", "100000");
	for (const x of lines) await l.doc("payroll_accrual", "2026-10-31", vars.pay({ type: x.type, amount: x.amount }));
	for (const x of t.deductions) await l.doc("payroll_deduction", "2026-10-31", vars.pay({ type: x.type, amount: x.amount }));
	for (const x of t.charges) await l.doc("payroll_charge", "2026-10-31", vars.pay({ type: x.type, amount: x.amount }));
	const net = gross.minus(of(t.deductions, "income_tax")).minus(of(t.deductions, "levy"));
	eq(D(l.balance("2026-10-31", "661")).neg(), net, "борг перед працівником = до виплати");
	await l.doc("money_payment", "2026-11-05", vars.money({ amount: net.toFixed(2), party: "", item: "salary" }));
	await l.doc("money_payment", "2026-11-05", vars.money({ amount: of(t.deductions, "income_tax").toFixed(2), party: "", item: "tax_payroll" }));
	await l.doc("money_payment", "2026-11-05", vars.money({ amount: of(t.deductions, "levy").toFixed(2), party: "", item: "tax_levy" }));
	await l.doc("money_payment", "2026-11-05", vars.money({ amount: of(t.charges, "social").toFixed(2), party: "", item: "tax_social" }));
	for (const a of ["661", "6411", "6415", "651"]) assert.strictEqual(l.balance("2026-11-30", a), "0.00", a);
	l.close("2026-11-30");
	await l.check("2026-11-30");
});

test("6. Повернення: дохід, собівартість і ПДВ зменшуються, повне повернення не лишає залишків", async () => {
	const run = async (net, tax, cogs) => {
		const l = new Ledger();
		l.entry("2026-10-01", "281", "401", "6000");
		await l.doc("order_sale", "2026-10-05", vars.sale({ net: "10000", tax: "2000", cogs: "6000" }));
		await l.doc("vat_out", "2026-10-05", vars.vat("2000"));
		await l.doc("money_receipt", "2026-10-05", vars.money({ amount: "12000" }));
		await l.doc("order_refund", "2026-10-20", vars.refund({ net, tax, cogs }));
		await l.doc("vat_out", "2026-10-20", vars.vat(tax, -1));
		await l.doc("money_payment", "2026-10-21", vars.money({ amount: D(net).plus(tax).toFixed(2), item: "refunds" }));
		return l;
	};
	const part = await run("4000", "800", "2400");
	const pl = await part.form("ua_small_pl", "2026-01-01", "2026-12-31");
	assert.deepStrictEqual([pl["2000"], pl["2050"], part.balance("2026-10-31", "281")], ["6000.00", "3600.00", "2400.00"]);
	eq(vatDecl(["10000", "-4000"], []).R180GB, D(part.balance("2026-10-31", "6412")).neg());
	const all = await run("10000", "2000", "6000");
	assert.deepStrictEqual(["36", "64", "31", "7", "9"].map((a) => all.balance("2026-10-31", a)), ["0.00", "0.00", "0.00", "0.00", "0.00"]);
	assert.strictEqual(all.balance("2026-10-31", "281"), "6000.00");
	assert.strictEqual(all.close("2026-10-31"), "0.00");
	await all.check("2026-10-31");
});

test("7. Валюта: імпорт з митними платежами, оплата, експорт, курсові різниці", async () => {
	const l = new Ledger();
	l.entry("2026-10-01", "311", "401", "100000");
	l.entry("2026-10-01", "312", "401", "90000"); // 2 000 EUR по 45
	await l.doc("stock_receipt", "2026-10-02", vars.receipt({ amount: "45000", currency: "EUR", rate: "45" }));
	const cost = { cost: { number: "RCV-1", description: "Мито", warehouse: 2, supplier: 0, document: 10, customs: true, foreign: false, currency: "UAH", rate: "1", transit: false, by: [{ type: "goods", acc_stock: "", acc_cogs: "", acc_revenue: "", amount: "4500" }] } };
	await l.doc("stock_landed_cost", "2026-10-02", cost);
	const vat = pct("49500", "UA_VAT_STANDARD", "2026-10-02").toFixed(2);
	await l.doc("customs_vat", "2026-10-02", { customs: { id: 1, number: "UA1", vat } });
	await l.doc("money_payment", "2026-10-02", vars.money({ amount: D(vat).plus("4500").toFixed(2), party: "", item: "customs" }));
	assert.deepStrictEqual([l.balance("2026-10-02", "281"), l.balance("2026-10-02", "377"), l.balance("2026-10-02", "6412")], ["49500.00", "0.00", vat]);
	// Оплата 1 000 EUR за курсом 46: борг 45 000 погашено на 46 000 — різниця 1 000 у витратах, валюта подорожчала — у доходах
	await l.doc("money_payment", "2026-10-20", vars.money({ amount: "1000", base: "46000", currency: "EUR", party: "supplier", item: "goods" }));
	const debt = D(l.balance("2026-10-20", "632"));
	eq(debt, "1000");
	l.entry("2026-10-20", "945", "632", debt);
	const cash = D("1000").times(46).minus(l.balance("2026-10-20", "312"));
	eq(cash, "2000");
	l.entry("2026-10-20", "312", "714", cash);
	// Експорт 500 EUR за ставкою 0 %: ПДВ немає
	await l.doc("order_sale", "2026-10-25", vars.sale({ net: "23000", cogs: "10000", currency: "EUR", rate: "46" }));
	await l.doc("money_receipt", "2026-10-25", vars.money({ amount: "500", base: "23000", currency: "EUR" }));
	assert.deepStrictEqual(["632", "362", "643"].map((a) => l.balance("2026-10-31", a)), ["0.00", "0.00", "0.00"]);
	eq(l.balance("2026-10-31", "312"), D("1500").times(46), "валютний рахунок = валюта × курс");
	eq(vatDecl([], [], vat).R190GB, l.balance("2026-10-31", "6412"), "митний ПДВ переноситься: декларація = дебет 6412");
	eq(l.close("2026-10-31"), "14000");
	await l.check("2026-10-31");
});

test("8. Заднім числом: надходження попередньою датою змінює собівартість, перепроведення повторюване", async () => {
	const inventory = require("../../../controllers/accounting/inventory");
	const move = (n, date, x) => ({ id: n, id_warehouse: 1, type: "receipt", qty: "10", cost_price: "10", ref_type: "stock_document", ref_id: n, comment: "", date_add: `${date} 10:00:00`, id_organization: 1, ...x });
	const sale = move(2, "2026-10-10", { type: "sale", qty: "-10", cost_price: null, ref_type: "order" });
	const value = async (moves, m) => {
		method = m;
		db.writes = [];
		db.q = [[/FROM `t_products_stock_movements` m JOIN/, moves], [/SELECT id FROM `t_organizations`/, [{ id: 1 }]], [/SELECT id FROM `t_products_stock_documents` WHERE id IN/, moves.map((x) => ({ id: x.ref_id }))], [/FROM `t_products` WHERE id/, [{ cost: null }]]];
		await inventory.valueItem(1, 0);
		const rows = db.writes.find(([s]) => /INSERT INTO `t_inventory_valuation`/.test(s))[1][0];
		db.q = [];
		return rows.find((r) => r[5] === "sale")[11];
	};
	const late = move(3, "2026-10-05", { cost_price: "20" });
	const costs = { average: ["-100", "-150"], fifo: ["-100", "-100"] };
	for (const [m, [was, now]] of Object.entries(costs)) {
		assert.strictEqual(await value([move(1, "2026-10-01"), sale], m), was, m);
		const moves = [move(1, "2026-10-01"), late, sale];
		assert.strictEqual(await value(moves, m), now, m);
		assert.strictEqual(await value(moves, m), now, `${m}: повторний розрахунок дає те саме`);
	}
	// Перепроведення продажу: сторно старих проводок і нові — у книзі лишається лише різниця собівартості
	const l = new Ledger();
	l.entry("2026-10-01", "281", "631", "300");
	await l.doc("order_sale", "2026-10-10", vars.sale({ net: "500", cogs: "100" }));
	const old = l.lines.filter((x) => x.type === "order_sale");
	for (const x of old) l.entry(x.date, x.dt, x.ct, x.amount.neg(), "reversal");
	await l.doc("order_sale", "2026-10-10", vars.sale({ net: "500", cogs: "150" }));
	assert.deepStrictEqual([l.balance("2026-10-31", "902"), l.balance("2026-10-31", "702"), l.balance("2026-10-31", "281")], ["150.00", "-500.00", "150.00"]);
	await l.check("2026-10-31");
});

test("10. Кілька організацій: різні режими окремо, права розмежовано, зведення без внутрішніх оборотів", async () => {
	const seller = new Ledger();
	const buyer = new Ledger();
	seller.entry("2026-10-01", "281", "401", "10000");
	buyer.entry("2026-10-01", "311", "401", "50000");
	// Внутрішній продаж 15 000, зовнішній — 24 000
	await seller.doc("order_sale", "2026-10-05", vars.sale({ net: "15000", cogs: "10000" }));
	await buyer.doc("stock_receipt", "2026-10-05", vars.receipt({ amount: "15000" }));
	await buyer.doc("money_payment", "2026-10-06", vars.money({ amount: "15000", party: "supplier", item: "goods" }));
	await seller.doc("money_receipt", "2026-10-06", vars.money({ amount: "15000" }));
	await buyer.doc("order_sale", "2026-10-10", vars.sale({ net: "24000", cogs: "15000" }));
	await buyer.doc("money_receipt", "2026-10-10", vars.money({ amount: "24000" }));
	const [a, b] = await Promise.all([seller, buyer].map((l) => l.form("ua_small_pl", "2026-01-01", "2026-12-31")));
	assert.deepStrictEqual([a["2290"], b["2290"]], ["5000.00", "9000.00"]);
	// Зведення: виручка групи — лише зовнішня, прибуток — уся націнка
	const revenue = D(a["2000"]).plus(b["2000"]).minus("15000");
	const cogs = D(a["2050"]).plus(b["2050"]).minus("15000");
	assert.deepStrictEqual([revenue.toFixed(2), revenue.minus(cogs).toFixed(2)], ["24000.00", "14000.00"]);
	eq(D(a["2290"]).plus(b["2290"]), revenue.minus(cogs));
	for (const l of [seller, buyer]) await l.check("2026-10-31");
	// Користувач однієї організації не отримує даних іншої
	const scope = require("../../../controllers/authorization/access-scope");
	const allowed = scope.compose({}, [{ id: 1 }], [], []).organizations;
	assert.ok(allowed.includes(1) && !allowed.includes(2));
	assert.deepStrictEqual(scope.compose({ orgs: 1 }, [], [], []).organizations, [0]);
});
