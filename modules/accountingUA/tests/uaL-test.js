"use strict";
/**
 * Податок на прибуток: рядки декларації, квартали, уточнення, додаток РІ, податкова вартість активів, калькулятори, 30 % за
 * контрагентами, перевірки, XML за схемою (з PROFIT_XSD_DIR — додатково xmllint за офіційною XSD).
 * Запуск: node --test modules/accountingUA/tests/uaL-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async (c) => ({ UA_CIT: "18", UA_CIT_FINANCIAL: "25" })[c] };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../../helpers/money");
const profit = require("../controllers/profit");
const decl = require("../controllers/profit-decl");
const schema = require("../controllers/schema");
const { sumsOf } = require("../controllers/decl-sums");
const { rowsOf, riRows, checksOf, finTotals, annexesOf } = decl._test;

const diff = (row, amount, o = {}) => { const r = profit.ROWS.find((x) => x.code === row); return { row, name: r.name, article: r.article, direction: r.dir, amount, auto: true, applied: true, description: "", ...o }; };
const reg = (rows, o = {}) => ({ mode: "with", base: "quarter", rows, hints: [], assets: [], no_card: 0, missing_rates: [], controlled: [], ...o });
const val = (r) => Object.fromEntries(Object.entries(r.v).map(([k, x]) => [k, x.toFixed(0)]));
const calcRows = (o) => rowsOf({ income: "1000000.49", result: "200000.50", ri: riRows(reg([])), rate: "18", inputs: {}, stan: 1, prev: {}, filed: {}, ...o });

test("декларація: об'єкт, податок, попередній період, звільнений прибуток і зменшення", () => {
	const ri = riRows(reg([diff("1.1.1", "10000.40"), diff("1.2.1", "5000"), diff("3.2.4", "25000"), diff("3.1.11", "700", { applied: false })]));
	assert.deepStrictEqual([ri.increase, ri.decrease, ri.net].map((x) => x.toFixed(0)), ["10000", "30000", "-20000"]);
	const v = val(calcRows({ ri, pz: "30000", inputs: { "ZP.R0161G3": "500", "AV.R001G3": "2 778" }, prev: { tax: "10000", dividends: "200" } }));
	assert.deepStrictEqual([v.R001G3, v.R002G3, v.R003G3, v.R004G3, v.R006G3, v.R017G3, v.R018G3, v.R019G3, v.R022G3], ["1000000", "200001", "-20000", "180001", "27000", "26000", "10000", "16000", "300"]);
	const loss = val(calcRows({ result: "-300", inputs: {} }));
	assert.deepStrictEqual([loss.R004G3, loss.R006G3], ["-300", "0"]);
	assert.throws(() => calcRows({ inputs: { "AV.R001G3": "x" } }), /e\.amount/);
});

test("уточнююча: до сплати — різниця з останньою поданою", () => {
	const r = calcRows({ stan: 3, filed: { profit: "30000", dividends_due: "0", nonresident_due: "0" }, inputs: { R033G3: "180" } });
	assert.strictEqual(val(r).R029G3, "6000");
	assert.deepStrictEqual(r.rows.filter((x) => x.pay).map((x) => x.code), ["R029G3", "R030G3", "R034G3"]);
	assert.strictEqual(r.sums.profit, "36000.00");
});

test("податкова вартість: модернізація, консервація, вибуття, останній місяць без копійок", () => {
	const a = { cost: "1000", salvage: "0", date_in_service: "2025-01-15", date_disposed: null };
	const c = { tax_group: "4.1", tax_months: 24 };
	const t = (ev, from, to, o = {}) => { const x = profit.taxValue({ ...a, ...o }, c, ev, from, to); return [x.opening, x.depreciation, x.closing].map((v) => v.toFixed(2)); };
	assert.deepStrictEqual(t([], "2025-01", "2025-12"), ["0.00", "458.33", "541.67"]);
	assert.deepStrictEqual(t([], "2027-01", "2027-12"), ["41.67", "41.67", "0.00"]);
	assert.deepStrictEqual(t([{ type: "improvement", date_event: "2025-12-10", amount: "130" }], "2026-01", "2026-12"), ["671.67", "620.00", "51.67"]);
	assert.deepStrictEqual(t([{ type: "conservation", date_event: "2025-06-10" }, { type: "reactivation", date_event: "2025-09-10" }], "2025-01", "2025-12")[1], "333.33");
	const x = profit.taxValue({ ...a, date_disposed: "2025-07-20" }, c, [], "2025-01", "2025-12");
	assert.deepStrictEqual([x.depreciation.toFixed(2), x.residual.toFixed(2), x.closing.toFixed(2)], ["250.00", "750.00", "0.00"]);
	assert.strictEqual(profit.taxValue(a, { tax_group: "np", tax_months: 0 }, [], "2025-01", "2025-12").depreciation.toFixed(2), "0.00");
});

test("калькулятори: проценти 140.2 і 140.3, ТЦО, роялті, благодійність", () => {
	const run = (k, v) => profit._test.runCalc(k, v).amount;
	const i = { interest: "44958", debt_start: "400", debt_end: "400", equity_start: "100", equity_end: "100", object: "104159", fin_costs: "44958", amortization: "1296" };
	assert.strictEqual(run("interest", i), "0.00", "менше за 30 %");
	assert.strictEqual(run("interest", { ...i, interest: "50000" }), "4876.10");
	assert.strictEqual(run("interest", { ...i, object: "-90000" }), "44958.00", "від'ємна межа — уся сума");
	assert.strictEqual(run("interest", { ...i, equity_end: "200" }), "0.00", "борг не перевищує 3,5 капіталу");
	assert.strictEqual(run("carry", { carried: "1000", object: "10000", fin_costs: "0", amortization: "0", interest: "2500" }), "500.00");
	assert.strictEqual(run("carry", { carried: "1000", object: "100000", interest: "0" }), "950.00");
	assert.strictEqual(run("tp_sale", { market: "1200", contract: "1000" }), "200.00");
	assert.strictEqual(run("tp_buy", { market: "1200", contract: "1000" }), "0.00");
	assert.strictEqual(run("royalty", { royalty: "50 000,50", revenue_prev: "1000000" }), "10000.50");
	assert.strictEqual(run("charity4", { aid: "5000", profit_prev: "-100" }), "5000.00");
	assert.strictEqual(run("charity8", { aid: "5000", profit_prev: "10000" }), "4200.00");
	for (const r of profit.ROWS.filter((x) => x.calc)) assert.ok(profit.CALC[r.calc], r.code);
});

test("30 % за контрагентами: переліки, межа для неприбуткових, обґрунтована ціна", () => {
	const p = (tax_status, purchases, sales = "0", arm_length = false) => ({ tax_status, purchases, sales, arm_length });
	const f = (list) => Object.fromEntries(Object.entries(profit._test.partyDiffs(list, "8647")).map(([k, v]) => [k, v.toFixed(2)]));
	assert.deepStrictEqual(f([p("offshore", "1000", "500"), p("legal_form", "100"), p("offshore", "9999", "0", true)]), { "3.1.6.1": "300.00", "3.1.7": "150.00", "3.1.6.2": "30.00" });
	assert.deepStrictEqual(f([p("nonprofit", "216175")]), {}, "25 мінімальних зарплат — не перевищено");
	assert.deepStrictEqual(f([p("nonprofit", "216176", "1000")]), { "3.1.6": "64852.80" });
});

test("перевірки: помилки блокують, попередження — ні; фінзвітність у тисячах", () => {
	const r = calcRows({ inputs: { "ZP.R0161G3": "99999" } });
	const o = { v: r.v, d: reg([], { base: "year", no_card: 2, hints: [{ row: "3.1.11", entered: "0" }] }), p: { n: 1 }, income: "1000000.49", result: "200000.50", ledger: { income: D("1000000.49"), result: D("1") }, fin: null, prevNeeded: false };
	const bad = checksOf(o).filter((c) => !c.ok);
	assert.deepStrictEqual(bad.map((c) => `${c.code}:${c.level}`), ["credit:error", "accounts_result:warning", "fin:warning", "period:warning", "no_card:warning", "hints:warning"]);
	const row = (c, value) => ({ code: `ua_pl:${c}`, cols: [{ value }] });
	const t = finTotals("fin_full", { rows: [row("2000", "900"), row("2240", "100"), row("2295", "200")] });
	assert.deepStrictEqual([t.income.toString(), t.result.toString()], ["1000", "-200"]);
	assert.deepStrictEqual(checksOf({ ...o, fin: { totals: t } }).filter((c) => /^fin/.test(c.code)).map((c) => c.ok), [true, true, false]);
});

const P = (n) => ({ year: 2026, n, from: "2026-01-01", to: ["2026-12-31", "2026-03-31", "2026-06-30", "2026-09-30"][n], periodMonth: n ? n * 3 : 12, periodType: n ? n + 1 : 5 });
const head = { name: "ТОВ \"Тест & Ко\"", tin: "12345678", kveds: [{ code: "47.91", name: "Торгівля" }], address: "Київ", phone: "+380441234567", email: "a@b.ua", authority: "ГУ ДПС", signer: { name: "Іваненко І. І.", code: "3012345678" }, accountant: { name: "Петренко П. П.", code: "3112345678" }, date: "10082026" };
function build(org, n, stan, rows, o = {}) {
	const p = { ...P(n), ...(o.to ? { to: o.to } : {}) };
	const d = reg(rows, { mode: o.mode || "with", assets: o.assets || [] });
	const ri = riRows(d);
	const pz = decl._test.exemptOf(o.pz);
	const r = calcRows({ ri, stan, filed: { profit: "100" }, inputs: o.inputs || {}, pz: pz.total, result: "200000.50", nonres: o.pn ? { count: o.pn.length, tax: o.pn.reduce((s, a) => s.plus(a.tax), D(0)) } : null });
	const x = { rows: r.rows, doc_stan: stan };
	const am = decl._test.amOf(d);
	const data = { form: decl.formsFor(p.to).main, marks: { base: o.base || "quarter", mode: o.mode || "with", fin: o.fin || "", rate: "18", am: am && am.fields, av: r.av, zp: r.zp, pz: pz.rows, financial: !!o.financial, pn: o.pn || [], ri: { rows: ri.rows.map((q) => ({ field: q.field, value: q.value.toFixed(0) })), increase: ri.increase.toFixed(0), decrease: ri.decrease.toFixed(0), net: ri.net.toFixed(0) } } };
	const h = { tin: head.tin, sti: "2650", periodMonth: p.periodMonth, periodType: p.periodType, year: 2026, stan, date: "2026-08-10" };
	const out = decl.documents(x, p, head, data);
	const docs = out.docs.map((q, k) => schema.build(q.form, q.values, { ...h, cnt: q.cnt, links: k ? [{ type: 2, form: out.docs[0].form }] : out.docs.slice(1).map((a) => ({ type: 1, form: a.form, cnt: a.cnt })) }));
	for (const q of docs) {
		assert.deepStrictEqual(q.problems, []);
		if (!process.env.PROFIT_XSD_DIR) continue;
		const file = require("path").join(require("os").tmpdir(), q.file);
		require("fs").writeFileSync(file, q.xml.replace("windows-1251", "utf-8"));
		require("child_process").execFileSync("xmllint", ["--noout", "--schema", `${process.env.PROFIT_XSD_DIR}/${q.form}.xsd`, file], { stdio: "pipe" });
	}
	return { docs, missing: out.missing, r };
}
test("XML: декларація з додатком РІ, взаємні посилання, усі рядки різниць є у формі", () => {
	const all = build(null, 2, 1, profit.ROWS.filter((r) => r.code !== "3.2.1").map((r) => diff(r.code, "10")), { fin: "fin_interim" });
	assert.ok(all.docs[0].xml.includes(`<FILENAME>${all.docs[1].file}</FILENAME>`) && all.docs[1].xml.includes(`<FILENAME>${all.docs[0].file}</FILENAME>`));
	assert.ok(all.docs[0].xml.includes("<HF2>1</HF2>") && all.docs[0].xml.includes("<H01>1</H01>") && all.docs[1].xml.includes("<R0111G3>10</R0111G3>"));
	assert.deepStrictEqual(all.missing, ["ТЦ", "БД", "ЦП"]);
	const fix = build(null, 2, 3, [diff("1.1.1", "10")], { inputs: { R032G3: "5" } });
	assert.ok(fix.docs[0].xml.includes("<HHYP>1</HHYP>") && fix.docs[0].xml.includes("<R032G3>5</R032G3>"));
	const plain = build(null, 0, 1, [], { mode: "without", base: "year", fin: "fin_small", to: "2025-12-31", inputs: { "AV.R001G3": "100" } });
	assert.strictEqual(plain.docs.length, 1);
	assert.ok(plain.docs[0].xml.includes("<HJ2>1</HJ2>") && plain.docs[0].xml.includes("<H02>1</H02>") && !plain.docs[0].xml.includes("<HD6>"));
	assert.deepStrictEqual(plain.missing, ["АВ", "ЗП"]);
});

test("додаток ПН: документ на кожного нерезидента, кількість і рядок 23 у декларації", () => {
	const row = (x) => ({ name: "ACME", address: "Berlin", code: "DE1", country_name: "Німеччина", country_code: "276", offshore: false, row: 3, amount: "1000.00", rate: "15", treaty: "", own_cost: false, tax: "150.00", bond: null, ...x });
	const pn = require("../controllers/nonres").annexes([row(), row({ name: "Beta", tax: "50.00", rate: "5", treaty: "Договір, ст. 12" })]);
	const r = build(null, 3, 1, [], { pn });
	assert.deepStrictEqual(r.missing, []);
	const own = r.docs.filter((d) => d.form === "J0111530");
	assert.strictEqual(own.length, 2);
	assert.notStrictEqual(own[0].file, own[1].file);
	assert.ok(r.docs[0].xml.includes("<HD3>2</HD3>") && r.docs[0].xml.includes("<R023G3>200</R023G3>") && own.every((d) => r.docs[0].xml.includes(d.file)));
	// Форма до 30.09.2026: додаток подається через Кабінет
	assert.deepStrictEqual(build(null, 2, 1, [], { pn }).missing, ["ПН"]);
});

test("пакет за рік: МПЗ у рядку 06.2, додатки МПЗ, МПЗ-З, ТЦ, ЦП, БД з реєстрів", async () => {
	const reports = require("../controllers/reports");
	const def = reports.defOf("profit");
	const p = reports.periodOf(def, 2026, 0);
	const other = { kind: "land", name: "Поле", date_from: "2020-01-01", date_to: null, data: { area: "10", arable: "10" }, terms: [{ from: "2020-01-01", ngo: "300000" }] };
	const mpz = require("../controllers/mpz")._test;
	const plots = mpz.sumPlots([mpz.plotOf(other, 2026, { k: "0.057", min: "700", min_arable: "1400" })]);
	const { charityOf, tpOf, securitiesOf } = require("../controllers/profit-registers")._test;
	const tp = tpOf([]);
	const registers = { charity: charityOf([{ table: "6", name: "Фонд", edrpou: "11111111", sign: "0036", money: "500" }], "0"), tp, securities: securitiesOf([{ op: "income", security: "1", amount: "1000" }], tp, { loss: "0", revaluation: "0" }) };
	const ctx = { stan: 1, filed: null, prev: async () => null, period: (n) => reports.periodOf(reports.defOf("profit_q"), 2026, n), gl: async () => ({ income: "100000", result: "50000", rate: "18" }), fin: async () => null, plots: async () => plots, registers: async () => registers };
	const r = await decl.compute(null, { id: 1 }, def, p, { "MPZ.R031G3": "5 000", "MPZ.R01G3": "80" }, ctx);
	const val2 = (c) => r.rows.find((x) => x.code === c).cols[0].value;
	// 300000 × 0,057 = 17100; сплачено 5000
	assert.deepStrictEqual([val2("MPZ.R02G3"), val2("R0062G3"), val2("R017G3")], ["17100", "12100", "21100"]);
	const { docs, missing } = decl.documents({ rows: r.rows, doc_stan: 1 }, p, head, { form: r.form, marks: JSON.parse(JSON.stringify(r.marks)) });
	assert.deepStrictEqual([missing, docs.map((d) => d.form)], [[], ["J0100130", "J0110330", "J0116030", "J0114830", "J0114930"]]);
	assert.deepStrictEqual([docs[0].values.HD9, docs[0].values.HD14, docs[0].values.HD17], ["1", "1", "1"]);
	for (const d of docs) assert.deepStrictEqual(schema.build(d.form, d.values, { tin: head.tin, sti: "2650", periodMonth: 12, periodType: 5, year: 2026, stan: 1, date: "2027-02-10" }).problems, []);
});

test("розрахунок з обліку: квартал без поданої декларації бере попередній за книгою; додатки", async () => {
	const reports = require("../controllers/reports");
	const def = reports.defOf("profit_q");
	assert.throws(() => reports.periodOf(def, 2026, 4), /e\.date/);
	const gl = { 1: "1000", 2: "3000" };
	const seen = [];
	const ctx = { stan: 1, filed: null, prev: async (n) => (seen.push(n), null), period: (n) => reports.periodOf(def, 2026, n), gl: async (p) => ({ income: gl[p.n], result: gl[p.n], rate: "18" }), fin: async () => null };
	const r = await decl.compute(null, { id: 1 }, def, reports.periodOf(def, 2026, 2), {}, ctx);
	assert.deepStrictEqual([seen, r.sums.tax, r.sums.profit, r.form], [[1], "540.00", "360.00", "J0100129"]);
	const f = await decl.compute(null, { id: 1 }, def, reports.periodOf(def, 2026, 2), { payer: "financial" }, { ...ctx, prev: async () => ({ sums: { tax: "100" } }) });
	assert.deepStrictEqual([f.sums.tax, f.sums.profit], ["750.00", "650.00"]);
	const a = annexesOf(riRows(reg([diff("1.2.1", "5")])), reg([diff("1.2.1", "5")], { assets: [{ code: "4", name: "Група 4", opening: "1.00", closing: "0.00", depreciation: "1.00" }] }), [{ code: "702", name: "Дохід", amount: "10.00" }]);
	assert.deepStrictEqual(a.map((x) => x.key), ["ri", "ri_calc", "am", "accounts"]);
	assert.deepStrictEqual(sumsOf("profit", { rows: [{ code: "c04", cols: [{ value: "-5" }] }] }).object, "-5.00");
});

test("нова форма J0100130: додатки РІ, АМ, АВ, ЗП, ПЗ одним пакетом", () => {
	const a = (code, opening, closing, depreciation) => ({ code, name: code, opening, closing, depreciation });
	const x = build(null, 3, 1, [diff("1.1.1", "900"), diff("1.2.1", "1000.98"), diff("3.2.1", "5")], {
		fin: "fin_interim", financial: true, assets: [a("1", "9", "9", "0"), a("4", "5000.4", "4499.91", "500.49"), a("4.1", "1000", "700", "300"), a("n6", "400", "199.51", "200.49")],
		inputs: { "AV.R001G3": "10000", "AV.R011G3": "1000", "AV.object": "5000", "ZP.R0161G3": "100" }, pz: "1000 | 0 | 200 | ПКУ | | 41 | 142 | 11020300",
	});
	assert.deepStrictEqual(x.docs.map((d) => d.form), ["J0100130", "J0111830", "J0110630", "J0111630", "J0111430", "J0111330"]);
	assert.deepStrictEqual(x.missing, []);
	const [main, ri, am, av, zp, pz] = x.docs.map((d) => d.xml);
	for (const m of ["HD1", "HD2", "HD6", "HD7", "HD8", "H0109"]) assert.ok(main.includes(`<${m}>1</${m}>`), m);
	// 500.49 + 300 → 800, 200.49 → 200: рядок 1.2.1 дорівнює підсумку АМ
	assert.ok(am.includes("<R0104G5>800</R0104G5>") && am.includes("<R0206G5>200</R0206G5>") && am.includes("<R00121G3>1000</R00121G3>") && ri.includes("<R0121G3>1000</R0121G3>") && !am.includes("R0101"));
	assert.ok(av.includes("<R005G3>5000</R005G3>") && av.includes("<R006G3>900</R006G3>") && main.includes("<R020G3>900</R020G3>"));
	assert.ok(zp.includes("<R016G3>1000</R016G3>") && main.includes("<R016G3>1000</R016G3>") && pz.includes("<R005G3>800</R005G3>") && main.includes("<R005G3>800</R005G3>"));
	assert.deepStrictEqual(decl._test.exemptOf("1 | 2 | 3").bad, ["1"]);
});

test("додаток ЗП: внески з дивідендів — у межах податку, решта переноситься", () => {
	const r = calcRows({ result: "1000", carry: "300", inputs: { "AV.R001G3": "1000", "ZP.R0163G3": "999" } });
	assert.deepStrictEqual([r.zp.R0162G3, r.zp.R0163G3, r.zp.R01641G3, r.zp.R01642G3, val(r).R017G3, r.sums.zp_carry], ["180", "300", "180", "300", "0", "300.00"]);
});
