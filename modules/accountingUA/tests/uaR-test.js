"use strict";
/**
 * Інші податки і збори; додатки МПЗ, МПЗ-З, БД, ТЦ, ЦП декларації з прибутку (з PROFIT_XSD_DIR — xmllint за схемою ДПС).
 * Запуск: node --test modules/accountingUA/tests/uaR-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/accounting\/posting$/.test(req)) return { registerProvider() {} };
	if (/logging$/.test(req)) return { error() {}, info() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const other = require("../controllers/other-taxes");
const mpz = require("../controllers/mpz");
const reg = require("../controllers/profit-registers");
const schema = require("../controllers/schema");
const { D } = require("../../../helpers/money");

const RATES = { wage: D("8647"), transport: D("25000"), large: D("25000") };
const obj = (kind, x = {}) => ({ id: 1, kind, name: "О", date_from: "2020-01-01", date_to: null, period: { month: "month" }[(other.KINDS.find((k) => k.kind === kind) || {}).period] || "quarter", cost: "admin", data: {}, terms: [{ from: "2020-01-01" }], ...x });
const calc = (o, v = {}) => other._test.calcObject(o, v, 2026, RATES);
const term = (x) => [{ from: "2020-01-01", ...x }];

test("земля: місяці, пільга, зміна оцінки серед року; оренда — за дні", () => {
	const a = calc(obj("land", { terms: term({ ngo: "1200000", rate: "1" }) }));
	assert.deepStrictEqual([a.due.toFixed(2), a.periods["2026-01"]], ["12000.00", "1000.00"]);
	const b = calc(obj("land", { terms: [...term({ ngo: "1200000", rate: "1" }), { from: "2026-07-01", ngo: "2400000", rate: "1", privilege: "50" }] }));
	assert.deepStrictEqual([b.periods["2026-06"], b.periods["2026-07"], b.annual.toFixed(2), b.privilege.toFixed(2)], ["1000.00", "1000.00", "18000.00", "6000.00"]);
	const c = calc(obj("land", { date_from: "2026-03-20", date_to: "2026-06-10", terms: term({ ngo: "1200000", rate: "1" }) }));
	assert.deepStrictEqual(["2026-02", "2026-03", "2026-05", "2026-06"].map((m) => c.periods[m]), ["0.00", "1000.00", "1000.00", "0.00"]);
	const d = calc(obj("land_rent", { date_from: "2026-04-16", terms: term({ ngo: "1200000", rate: "1" }) }));
	assert.deepStrictEqual([d.periods["2026-04"], d.periods["2026-05"]], ["500.00", "1000.00"]);
});
test("нерухомість і транспорт: частка, великі об'єкти, місяці кварталу", () => {
	// 100 м² × 1,5 % × 8647 = 12970,50 за рік
	assert.deepStrictEqual(Object.values(calc(obj("property_nonres", { data: { area: "100" }, terms: term({ rate: "1.5" }) })).periods), ["3242.63", "3242.63", "3242.63", "3242.63"]);
	assert.strictEqual(calc(obj("property_res", { data: { area: "400", share: "50", large: true }, terms: term({ rate: "1" }) })).annual.toFixed(2), "42294.00");
	const t = calc(obj("transport", { date_from: "2026-02-10", date_to: "2026-08-05" }));
	assert.deepStrictEqual(Object.values(t.periods), ["4166.67", "6250.00", "2083.33", "0.00"]);
});
test("обсяги: екологічний, вода понад ліміт, туристичний збір, паркування, акциз", () => {
	assert.strictEqual(calc(obj("eco_waste", { terms: term({ tariff: "5", coefficient: "3" }) }), { "2026-Q1": { qty: "10" } }).periods["2026-Q1"], "150.00");
	const w = calc(obj("water", { terms: term({ tariff: "2", limit: "100" }) }), { "2026-Q1": { qty: "80" }, "2026-Q2": { qty: "50" }, "2026-Q3": { qty: "10" } });
	assert.deepStrictEqual([w.periods["2026-Q1"], w.periods["2026-Q2"], w.periods["2026-Q3"]], ["160.00", "340.00", "100.00"]);
	assert.strictEqual(calc(obj("tourist", { terms: term({ rate: "0.5", rate_in: "5" }) }), { "2026-Q1": { qty: "10", qty_in: "2" } }).periods["2026-Q1"], "1297.05");
	assert.strictEqual(calc(obj("parking", { data: { area: "200" }, terms: term({ rate: "0.075" }) }), { "2026-Q1": { qty: "90" } }).periods["2026-Q1"], "116734.50");
	assert.strictEqual(calc(obj("excise_retail", { terms: term({ rate: "5" }) }), { "2026-05": { amount: "10000" } }).periods["2026-05"], "500.00");
	assert.deepStrictEqual(other._test.overMax(obj("tourist", { terms: term({ rate: "0.6", rate_in: "5" }) })), ["rate"]);
});
test("строки сплати й подання", () => {
	const d = other._test.deadlines;
	assert.deepStrictEqual([d("land", "2026-01"), d("property_res", "2026-Q1"), d("transport", "2026-Q4")], [{ pay: "2026-03-02" }, { pay: "2026-04-29" }, { pay: "2027-01-29" }]);
	assert.deepStrictEqual([d("tourist", "2026-Q1"), d("eco_air", "2026-Q4"), d("excise_retail", "2026-01")], [{ report: "2026-05-10", pay: "2026-05-20" }, { report: "2027-02-09", pay: "2027-02-19" }, { report: "2026-02-20", pay: "2026-02-28" }]);
});

const HEAD = { HZ: "1", HTIN: "14360570", HZY: "2026", HBOS: "Коваль Іван" };
function xml(form, values, extra = {}) {
	const f = schema.build(form, { ...HEAD, ...extra, ...values }, { tin: "14360570", sti: "2650", periodMonth: 12, periodType: 5, year: 2026, stan: 1, date: "2027-02-10" });
	assert.deepStrictEqual(f.problems, []);
	if (process.env.PROFIT_XSD_DIR) {
		const file = require("path").join(require("os").tmpdir(), f.file);
		require("fs").writeFileSync(file, f.xml.replace("windows-1251", "utf-8"));
		require("child_process").execFileSync("xmllint", ["--noout", "--schema", `${process.env.PROFIT_XSD_DIR}/${form}.xsd`, file], { stdio: "pipe" });
	}
	return f.xml;
}
test("МПЗ: оцінка, область, мінімум за гектар, місяці; графи за власною й орендованою землею", () => {
	const r = { k: "0.057", min: "700", min_arable: "1400" };
	const plot = (kind, data, t, x) => mpz._test.plotOf(obj(kind, { data, terms: term(t), ...x }), 2026, r);
	const a = plot("land", { area: "10", arable: "10", cadastre: "1" }, { ngo: "300000" });
	assert.deepStrictEqual([a.g13.toFixed(2), a.g15.toFixed(2), a.g16, a.total.toFixed(2)], ["17100.00", "1710.00", null, "17100.00"]);
	const b = plot("land_lease", { area: "10", arable: "6" }, { ngo: "100000" });
	assert.deepStrictEqual([b.g13.toFixed(2), b.g16.toFixed(2), b.total.toFixed(2)], ["5700.00", "14000.00", "14000.00"]);
	const c = plot("land_lease", { area: "10", arable: "1" }, { ngo_region: "20000" }, { date_from: "2026-07-05" });
	assert.deepStrictEqual([c.m, c.g14.toFixed(2), c.g17.toFixed(2), c.total.toFixed(2)], [6, "5700.00", "3500.00", "5700.00"]);
	assert.strictEqual(plot("land_lease", { area: "10", no_min: true }, { ngo: "1000" }).total.toFixed(2), "57.00");
	const all = mpz._test.sumPlots([a, b, c]);
	assert.strictEqual(all.total.toFixed(0), "36800");
	const f = mpz.fieldsOf(all, { R02G3: "36800", R03G3: "10000", R031G3: "10000", R04G3: "26800" });
	assert.deepStrictEqual([f.list.R01G4, f.list.R01G6, f.list.R01G7], ["10.0000", "7.0000", "13.0000"]);
	xml("J0114830", f.mpz);
	xml("J0114930", f.list);
});
test("БД: межі 4 і 8 %, спорт, збиток минулого року", () => {
	const row = (table, sign, x) => ({ table, sign, name: "Фонд", edrpou: sign === "0036" ? "11111111" : "22222222", ...x });
	const run = (total, good, profit = "45000000") => reg._test.charityOf([row("2", "0036", { money: String(good) }), row("2", "0032", { goods: String(total - good) })], profit);
	const ri = (x) => Object.fromEntries(Object.entries(x.ri).map(([k, v]) => [k, v.toFixed(0)]));
	assert.deepStrictEqual(ri(run(5000000, 1500000)), { "3.1.9": "3200000" });
	assert.deepStrictEqual(ri(run(5000000, 3000000)), { "4.1.25": "1400000" });
	assert.deepStrictEqual(ri(run(3000000, 1300000)), { "3.1.9": "1200000" });
	assert.deepStrictEqual(ri(run(3000000, 2300000)), {});
	assert.deepStrictEqual(ri(run(5000000, 3000000, "-100")), { "3.1.9": "5000000" });
	const s = reg._test.charityOf([row("3", "0037", { money: "100", services: "50" }), row("6", "0036", { money: "7" })], "1000");
	assert.deepStrictEqual(ri(s), { "3.1.13": "70" });
	xml("J0116030", { ...s.values, ...run(5000000, 3000000).values }, { HY: "1" });
});
test("ТЦ і ЦП: рядки РІ, перенесення коригування і збитку минулого року", () => {
	const op = (table, side, amount) => ({ table, side, amount: D(amount).toFixed(2), name: "ACME", code: "DE1", country_name: "Німеччина", country_code: "276", contract_date: "2026-01-10", contract: "1", op_type: "001", subject: "Товар", subject_type: "1", uktzed: "84713000", date_start: "2026-02-01", date_end: "2026-02-28", range: "12.50", price: "10.00", qty: "100.00", unit: "шт" });
	const t = reg._test.tpOf([op("1", "sale", "250.40"), op("1", "buy", "100"), op("2", "sale", "30")]);
	assert.deepStrictEqual([t.ri["3.1.3"].toFixed(0), t.ri["3.1.4"].toFixed(0), t.sale.toFixed(0)], ["250", "100", "30"]);
	xml("J0112830", t.values);
	const s = (o, security, amount) => ({ op: o, security, amount });
	const c = reg._test.securitiesOf([s("income", "1", "1000"), s("income", "1.1", "200"), s("cost", "3", "500"), s("up", "1", "10"), s("down", "1", "60")], t, { loss: "100", revaluation: "50" });
	assert.deepStrictEqual([c.values.R011G3, c.values.R0111G3, c.values.R01G3, c.values.R0112G3], ["1200", "200", "1230", "30"]);
	assert.deepStrictEqual([c.ri["4.1.3"].toFixed(0), c.ri["4.1.4"].toFixed(0)], ["50", "580"]);
	xml("J0110330", c.values, { HY: "1" });
	assert.throws(() => reg._test.valuesOf("charity", { table: "2", name: "x", edrpou: "1", sign: "0036" }), /tax_field/);
});
