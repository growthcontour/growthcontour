"use strict";
/**
 * Виплати фізособам, податковий розрахунок з ПДФО і ЄСВ, доходи нерезидентів.
 * Запуск: node --test modules/accountingUA/tests/uaQ-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
process.env.APP_ENCRYPTION_KEY = "test";
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/accounting\/posting$/.test(req)) return { registerProvider() {} };
	if (/logging$/.test(req)) return { error() {}, info() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const persons = require("../controllers/persons");
const pit = require("../controllers/pit-decl")._test;
const nonres = require("../controllers/nonres");
const schema = require("../controllers/schema");
const { D } = require("../../../helpers/money");

const kind = (k) => persons.KINDS.find((x) => x.kind === k);
const RATES = { pit: "18", dividends: "5", mil: "5", esv: "22", room: "172940" };
const calc = (k, x, r) => persons.calc(kind(k), x, { ...RATES, ...r });

test("договір, дивіденди, негрошовий дохід, межа бази, договір з нерезидентом", () => {
	assert.deepStrictEqual(calc("civil", { amount: "10000" }), { rate_pit: "18", rate_mil: "5", rate_esv: "22", base_pit: "10000.00", base_esv: "10000.00", pit: "1800.00", mil: "500.00", esv: "2200.00", net: "7700.00" });
	assert.deepStrictEqual([calc("dividends", { amount: "1000" }).pit, calc("dividends", { amount: "1000" }).esv], ["50.00", "0.00"]);
	// Коефіцієнт 1,219512: 10000 → 12195.12, податок 2195.12; збір — з вартості
	const b = calc("benefit", { amount: "10000", in_kind: true });
	assert.deepStrictEqual([b.base_pit, b.pit, b.mil, b.net], ["12195.12", "2195.12", "500.00", "0.00"]);
	assert.strictEqual(calc("travel", { amount: "820" }).pit, "180.00");
	assert.deepStrictEqual([calc("civil", { amount: "10000" }, { room: "4000" }).esv, calc("civil", { amount: "10000" }, { room: "-5" }).esv], ["880.00", "0.00"]);
	assert.strictEqual(calc("royalty", { amount: "1000", rate_pit: "10" }).pit, "100.00");
	assert.deepStrictEqual([calc("entrepreneur", { amount: "500", rate_pit: "10" }).pit, calc("entrepreneur", { amount: "500" }).net], ["0.00", "500.00"]);
});
test("виплати: черга місяців і місяць звіту", () => {
	const s = pit.settle([{ period: "2026-11", net: "100" }, { period: "2026-10", net: "50" }], [{ date: "2026-12-05", amount: "120" }, { date: "2026-10-20", amount: "20" }]);
	assert.deepStrictEqual(s.map((x) => [x.period, x.date, x.amount.toFixed(0)]), [["2026-10", "2026-10-20", "20"], ["2026-10", "2026-12-05", "30"], ["2026-11", "2026-12-05", "90"]]);
	assert.deepStrictEqual([pit.reportMonth("2026-11", "2026-12-30"), pit.reportMonth("2026-11", "2026-12-31"), pit.reportMonth("2026-11", "2026-11-05")], ["2026-11", "2026-12", "2026-11"]);
});
const line = (type, amount, period = "2026-12", x = {}) => ({ side: "accrual", type, period, amount, days: null, ...x });
const insured = (lines, charges, x = {}) => pit.insured({ period: "2026-12", person: { tin: "1", who: "А" }, wage: () => D("8647"), max: () => D("172940"), jobs: [{ main: true, part: false, from: "2020-01-01", to: "", unpaid: 0, lines }], charges, ...x });
const pick = (rows, ...k) => rows.map((r) => k.map((f) => r[f]));

test("Д1: види нарахувань за місяцями, внесок дорівнює книзі, доплата до мінімальної окремим рядком", () => {
	const a = insured([line("salary", "10000"), line("vacation", "2000"), line("vacation", "1000", "2027-01"), line("sick_own", "500", "2026-12", { days: 5 }), line("sick_fund", "300", "2026-12", { days: 3 }), line("aid_free", "900")], [{ period: "2026-12", base: "12800.00", rate: "22", amount: "2000.00" }, { period: "2026-12", base: "12800.00", rate: "22", amount: "816.00" }, { period: "2027-01", base: "1000.00", rate: "22", amount: "220.00" }]);
	assert.deepStrictEqual(pick(a, "cat", "type", "month", "sum", "base", "esv", "days", "sick_days"), [[1, "", "2026-12", "10000.00", "10000.00", "2200.00", 31, 0], [1, "10", "2026-12", "2000.00", "2000.00", "440.00", 0, 0], [29, "", "2026-12", "800.00", "800.00", "176.00", 0, 8], [1, "10", "2027-01", "1000.00", "1000.00", "220.00", 0, 0]]);
	const b = insured([line("salary", "5000")], [{ period: "2026-12", base: "8647.00", rate: "22", amount: "1902.34" }]);
	assert.deepStrictEqual(pick(b, "type", "base", "diff", "esv"), [["", "5000.00", "0.00", "1100.00"], ["13", "0.00", "3647.00", "802.34"]]);
	const c = insured([line("salary", "200000")], [{ period: "2026-12", base: "172940.00", rate: "22", amount: "35846.80" }], { prior: new Map([["2026-12", D("10000")]]) });
	assert.deepStrictEqual(pick(c, "sum", "base", "esv"), [["200000.00", "162940.00", "35846.80"]]);
	assert.deepStrictEqual(pick(insured([line("salary", "5000"), line("sick_own", "100")], [{ period: "2026-12", base: "5100.00", rate: "8.41", amount: "428.91" }], { disabled: true }), "cat", "esv"), [[2, "420.50"], [36, "8.41"]]);
	const s = pit.sumsOf([...a, ...b], false, "22");
	assert.deepStrictEqual(["1.1", "1.3", "1.4", "1", "2.5", "2", "3.5", "3", "7"].map((k) => s[k].toFixed(2)), ["18000.00", "500.00", "300.00", "18800.00", "3647.00", "22447.00", "802.34", "4938.34", "4938.34"]);
});
test("зміни проти поданого: виключити й ввести, донарахування і зменшення внеску", () => {
	const r = (x) => ({ tin: "1", cat: 1, type: "", month: "2026-12", main: 1, last: "А", first: "Б", patr: "", ua: 1, sex: 1, sick_days: 0, mat_days: 0, days: 31, unpaid: 0, part: 0, sum: "100.00", own: "0.00", base: "100.00", diff: "0.00", esv: "22.00", ...x });
	assert.deepStrictEqual(pit.corrected([r()], [r()]), []);
	assert.deepStrictEqual(pick(pit.corrected([r()], [r({ sum: "150.00", base: "150.00", esv: "33.00" })]), "type", "sum", "esv", "flag"), [["2", "50.00", "11.00", ""]]);
	assert.deepStrictEqual(pick(pit.corrected([r()], []), "type", "sum", "esv"), [["3", "100.00", "22.00"]]);
	assert.deepStrictEqual(pick(pit.corrected([r()], [r({ last: "В", sum: "90.00", base: "90.00", esv: "19.80" })]), "last", "type", "sum", "flag"), [["А", "", "100.00", 1], ["В", "", "100.00", 0], ["В", "3", "10.00", ""]]);
	const s = pit.sumsOf(pit.corrected([r()], [r({ sum: "150.00", base: "150.00", esv: "33.00" })]), true, "22");
	assert.deepStrictEqual([s["4"], s["6"], s["7"]].map(String), ["11", "0", "11"]);
	assert.deepStrictEqual(pick(pit.pairs([{ k: 1, v: 1 }, { k: 2, v: 1 }], [{ k: 1, v: 2 }, { k: 3, v: 1 }], (x) => x.k, ["v"]), "k", "v", "flag"), [[1, 1, 1], [1, 2, 0], [3, 1, 0], [2, 1, 1]]);
});
test("знімок з даними людей зашифрований", () => {
	const s = pit.seal({ tin: "3012345678" });
	assert.ok(!Buffer.from(s, "base64").toString("latin1").includes("3012345678"));
	assert.deepStrictEqual(pit.open(s), { tin: "3012345678" });
});
test("додаток ПН: утримано, за власний рахунок, ставка договору, облігації, окремо на нерезидента", () => {
	assert.deepStrictEqual([nonres._test.taxOf("1000", "15", 0), nonres._test.taxOf("850", "15", 1)], ["150.00", "150.00"]);
	const row = (x) => ({ name: "ACME", address: "Berlin", code: "", country_name: "Німеччина", country_code: "276", offshore: false, row: 3, amount: "1000.00", rate: "15", treaty: "", own_cost: false, tax: "150.00", bond: null, ...x });
	const list = nonres.annexes([row({ row: 24, amount: "77.00", rate: "0", tax: "0.00" }), row(), row({ row: 2, rate: "5", treaty: "Договір з ФРН, ст. 10", tax: "50.00" }), row({ own_cost: true, amount: "850.00" }), row({ name: "Beta", row: 18, rate: "18", amount: "200.00", tax: "36.00", bond: { date: "2026-01-15", price: "800.00", nominal: "1000.00" } })]);
	const acme = list.find((x) => x.name === "ACME");
	assert.strictEqual(acme.tax, "350");
	assert.deepStrictEqual(["R0103G3", "R0103G6", "R0103G7", "R0103G8", "R0102G5", "R0124G3", "R0133G3", "R0133G8", "HTINNR", "R0304G1S"].map((k) => acme.values[k]), ["1850", "150", "150", "300", "5", "77", "2927", "350", "-", "Договір з ФРН, ст. 10"]);
	const head = { tin: "14360570", sti: "2650", periodMonth: 12, periodType: 5, year: 2026, stan: 1, date: "2027-02-10", cnt: 2 };
	for (const x of list) {
		const f = schema.build(nonres.FORM, { HZ: "1", HTIN: "14360570", HZY: "2026", HY: "1", HBOS: "Коваль", ...x.values }, head);
		assert.deepStrictEqual(f.problems, []);
		assert.match(f.file, /J0111530100000000251220262650/);
	}
});
