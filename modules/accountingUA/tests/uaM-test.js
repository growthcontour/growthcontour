"use strict";
/**
 * Декларація про майновий стан і доходи ФОП на загальній системі: рядки, інші доходи, майно, уточнення, XML F0100215 з додатками
 * Ф2 і ЄСВ1 (з GENERAL_XSD_DIR — додатково xmllint за офіційною XSD).
 * Запуск: node --test modules/accountingUA/tests/uaM-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async (c) => ({ UA_PIT: "18", UA_PIT_DIVIDENDS: "5", UA_PIT_DIVIDENDS_OTHER: "9", UA_MIL_LEVY: "5", UA_ESV: "22", UA_MIN_WAGE: "8647" })[c] };
	return orig.call(this, req, parent, ...rest);
};
const decl = require("../controllers/general-decl");
const general = require("../controllers/general");
const fop = require("../controllers/fop");
const income = require("../controllers/income");
const schema = require("../controllers/schema");
const { personName } = require("../controllers/xml");
const { sumsOf } = require("../controllers/decl-sums");

const P = { year: 2026, n: 0, from: "2026-01-01", to: "2026-12-31", periodMonth: 12, periodType: 5 };
const cost = { goods: "20000.00", wages: "0.00", taxes: "1000.00", other: "500.00", depreciation: "2000.00" };
const month = (net, base, esv) => ({ net, esv_base: base, esv });
general.book = async () => ({ active: true, entries: [], months: [month("76500.00", "76500.00", "16830.00"), ...Array(11).fill(month("0.00", "0.00", "0.00"))], total: { income: "100000.00", cost, net: "76500.00", pit: "13770.00", mil: "3825.00", pit_advance: "13000.00", mil_advance: "3825.00", esv: "16830.00" } });
general.paidAdvances = async () => ({ pit: null, mil: null });
general.assetGroups = async () => [null, null, { opening: "10000.00", closing: "8000.00", depreciation: "2000.00" }, null];
fop.profiles = async () => [{ regime: "general", date_from: "2025-05-01", date_to: null }];
income.book = async () => ({ quarters: [] });
const head = { name: "ФОП Іваненко Іван Іванович", tin: "3012345678", kveds: [{ code: "47.91", name: "Роздрібна торгівля" }], phone: "+380441234567", email: "a@b.ua", authority: "ГУ ДПС у м. Києві", signer: { name: "Іваненко І. І." }, date: "10042027" };
const ADDR = { a_city: "Київ", a_street: "Тестова", a_build: "1" };
function xml(out, stan = 1) {
	const docs = decl.documents({ ...out, doc_stan: stan }, P, head, { marks: out.marks });
	return docs.map((d, k) => {
		const f = schema.build(d.form, d.values, { tin: head.tin, sti: "2650", periodMonth: 12, periodType: 5, year: 2026, stan, date: "2027-04-10", links: k ? [{ type: 2, form: docs[0].form }] : docs.slice(1).map((a) => ({ type: 1, form: a.form })) });
		assert.deepStrictEqual(f.problems, []);
		if (process.env.GENERAL_XSD_DIR) {
			const file = require("path").join(require("os").tmpdir(), f.file);
			require("fs").writeFileSync(file, f.xml.replace("windows-1251", "utf-8"));
			require("child_process").execFileSync("xmllint", ["--noout", "--schema", `${process.env.GENERAL_XSD_DIR}/${d.form}.xsd`, file], { stdio: "pipe" });
		}
		return f;
	});
}
const vals = (o) => Object.fromEntries(o.rows.filter((r) => !r.header).map((r) => [r.code, r.cols[0].value]));

test("річна декларація: Ф2, інші доходи, податки до сплати, XML трьох форм", async () => {
	const out = await decl.compute({ id: 1 }, P, { ...ADDR, other_income: "10.6 | 12 000 | 0 | 0 | 2160 | 600\n10.1 | 50000,00 | 9000 | 2500 | 0 | 0", property: "7 | Skoda Octavia | 2018 | | |\n3 | Київ, вул. Тестова, 1 | 2010 | 55,5 | 0,5 | х", R018G3: "60" }, { stan: 1 });
	const v = vals(out);
	assert.ok(out.checks.every((c) => c.ok));
	assert.deepStrictEqual(["F2.G4", "F2.G7", "F2.G9", "F2.R014G3", "F2.R023G3", "R010G3", "R013G3", "R0201G3", "R0211G3", "R0221G3"].map((k) => v[k]), ["100000.00", "1500.00", "76500.00", "770.00", "0.00", "138500.00", "2930.00", "2870.00", "600.00", "16830.00"]);
	assert.deepStrictEqual(out.rows.filter((r) => r.pay).map((r) => r.code), ["R0201G3", "R0211G3"]);
	assert.deepStrictEqual([out.sums.pit, out.sums.pit_total, out.sums.net], ["770.00", "2870.00", "76500.00"]);
	const [main, f2, esv] = xml(out);
	assert.ok(main.xml.includes("<HNAME>Іваненко Іван Іванович</HNAME>") && main.xml.includes("<R01011G6>770.00</R01011G6>") && main.xml.includes('<T1RXXXXG5 ROWNUM="2">55.5000</T1RXXXXG5>') && !main.xml.includes('<T1RXXXXG5 ROWNUM="1">'));
	assert.ok(f2.xml.includes("<R0223G5>2000.00</R0223G5>") && f2.xml.includes('<T1RXXXXG3S ROWNUM="1">47.91</T1RXXXXG3S>'));
	assert.ok(esv.xml.includes("<HPNAME>Іван</HPNAME>") && esv.xml.includes("<R001G6>16830.00</R001G6>") && esv.xml.includes("<R081G1D>01012026</R081G1D>"));
});

test("без адреси XML не будується", async () => {
	const out = await decl.compute({ id: 1 }, P, {}, { stan: 1 });
	const d = decl.documents({ ...out, doc_stan: 1 }, P, head, { marks: out.marks })[0];
	assert.deepStrictEqual(schema.body(d.form, d.values).problems.map((x) => x.field), ["HCITY", "HSTREET"]);
});

test("уточнююча: різниця з поданою, штраф і номер документа", async () => {
	const out = await decl.compute({ id: 1 }, P, { ...ADDR, doc_number: "9012345678", R026G2: "3", R026G6: "8,10" }, { stan: 3, filed: { sums: { pit_total: "500.00", military_total: "10.00", esv: "16830.00" } } });
	const v = vals(out);
	assert.deepStrictEqual([v.R0251G6, v.R0252G6, v.R0251G5, v.R0252G5, v.R0251G4], ["270.00", "0.00", "0.00", "10.00", "0.00"]);
	assert.deepStrictEqual(out.rows.filter((r) => r.pay).map((r) => r.code), ["R0251G6", "R0251G5"]);
	const x = xml(out, 3)[0].xml;
	assert.ok(x.includes("<HNUM_U>9012345678</HNUM_U>") && x.includes("<R026G2>3</R026G2>") && x.includes("<R026G6>8.10</R026G6>"));
});

test("помилкові рядки інших доходів і майна — у перевірках", async () => {
	const out = await decl.compute({ id: 1 }, P, { other_income: "10.99 | 5\n10.10 | 5 | 1", property: "77 | x" }, { stan: 1 });
	assert.deepStrictEqual(out.checks.filter((c) => !c.ok).map((c) => c.code), ["other_income", "property"]);
	assert.deepStrictEqual(["ФОП Іваненко Іван", "Фізична особа - підприємець Коваль Ольга", "Попенко Фоп"].map(personName), ["Іваненко Іван", "Коваль Ольга", "Попенко Фоп"]);
	assert.strictEqual(sumsOf("fop_general", { rows: [{ code: "g09", cols: [{ value: "5" }] }] }).pit_year, "5.00");
});

const CFC = "Alpha Ltd | limited company | 1 High Street, London | 50 | 0012345 | direct | Велика Британія | 826 | 100000 | 40000 | 1000 | 2000 | 5000";
test("додатки Ф1, Ф4 і КІК: розрахунок, рядки декларації, XML", async () => {
	const out = await decl.compute({ id: 1 }, P, { ...ADDR, invest: "2 | ОВДП | 10 000 | 6000\n1 | Частка в ТОВ | 5000 | 7000", "F1.PIT": "60", sale: "н | Квартира | Київ, вул. Тестова, 1 | 0 | 100000 | 500000 | 300000\nр | Авто | Skoda Octavia | 200000", "F4.PIT": "1000", "F4.MIL": "500", cfc: CFC }, { stan: 1, prev: { marks: { invest_loss: "1000.00" } } });
	const v = vals(out);
	assert.ok(out.checks.every((c) => c.ok), JSON.stringify(out.checks.filter((c) => !c.ok)));
	// Ф1: 4000 - 2000 - 1000 збитку = 1000; ПДФО 180 - 60; збір 50
	assert.deepStrictEqual(["F1.1", "F1.LOSS", "F1.31", "F1.42", "F1.52"].map((k) => v[k]), ["2000.00", "1000.00", "1000.00", "120.00", "50.00"]);
	// Ф4: 5 % від 100000 і 18 % від 200000; збір 5 % від 300000
	assert.deepStrictEqual(["F4.3", "F4.4", "F4.5", "F4.52", "F4.6", "F4.62", "R0112G3"].map((k) => v[k]), ["200000.00", "300000.00", "41000.00", "40000.00", "15000.00", "14500.00", "200000.00"]);
	// КІК: 60000 × 18 % + 40000 × 9 % = 14400 - 5000 + 50 + 180; збір 103000 × 5 %
	assert.deepStrictEqual([out.marks.cfc[0].R04G3, out.marks.cfc[0].R08G3, out.marks.cfc[0].R09G3, v["O10.14"]], ["14400.00", "9630.00", "5150.00", "103000.00"]);
	assert.strictEqual(v.R0201G3, D2(120 + 40000 + 9630 + 770));
	assert.deepStrictEqual(out.marks.annex, []);
	const files = xml(out);
	assert.deepStrictEqual(files.map((f) => f.form), ["F0100215", "F0121415", "F0121915", "F0121215", "F0122215", "F0121815"]);
	assert.ok(files[0].xml.includes("<HD1>1</HD1>") && files[0].xml.includes("<HD8>1</HD8>") && files[0].xml.includes("<HD4>1</HD4>") && files[0].xml.includes("<R0105G3>300000.00</R0105G3>"));
	assert.ok(files[5].xml.includes("<HZY1>2026</HZY1>") && files[5].xml.includes("<R014G2>826</R014G2>"));
});
const D2 = (n) => n.toFixed(2);

test("збиток Ф1 переноситься; рядок з додатка і введений вручну — помилка; КІК: залік не більший за податок", async () => {
	const out = await decl.compute({ id: 1 }, P, { invest: "3 | Акції | 100 | 900", other_income: "10.8 | 5 | 0 | 0 | 0 | 0", sale: "н | Дім | Київ | 0 | 100 | 0 | 50", cfc: `${CFC.replace("| 5000", "| 99999")}\nBeta | x` }, { stan: 1 });
	assert.strictEqual(out.marks.invest_loss, "800.00");
	assert.deepStrictEqual(out.checks.filter((c) => !c.ok).map((c) => c.code), ["other_income", "sale", "cfc"]);
	assert.deepStrictEqual([out.marks.cfc[0].R07G3, out.marks.cfc[0].R08G3], ["14400.00", "230.00"]);
});

const mpz = require("../controllers/mpz");
const plot = (x) => mpz._test.plotOf({ kind: "land", name: "Поле", date_from: "2025-01-01", date_to: null, data: { area: "10", arable: "10", cadastre: "3221287300:01:001:0001", katottg: "UA32000000000030281" }, terms: [{ from: "2025-01-01", ngo: "300000" }], ...x }, 2026, { k: "0.057", min: "700", min_arable: "1400" });
const PLOTS = mpz._test.sumPlots([plot({}), plot({ kind: "land_lease", data: { area: "5.5", arable: "1", cadastre: "без номера" }, terms: [{ from: "2025-01-01", ngo_region: "20000" }] })]);
test("додаток МПЗ декларації про майновий стан: рядки 14, 15, 20.3, XML", async () => {
	const out = await decl.compute({ id: 1 }, P, { ...ADDR, "MPZ.R021G3": "3000", "MPZ.R024G3": "500,50", R015G3: "1000" }, { stan: 1, plots: PLOTS });
	const v = vals(out);
	// 300000 × 0.057 + 20000 × 5.5 × 0.057 = 17100 + 6270
	assert.deepStrictEqual([v["MPZ.R01G3"], v["MPZ.R02G3"], v.R014G3, v.R0203G3], ["23370.00", "3500.50", "19869.50", "18869.50"]);
	assert.ok(out.checks.every((c) => c.ok));
	const f = xml(out).find((x) => x.form === "F0122315");
	assert.ok(f.xml.includes("<R001G12>23370.00</R001G12>") && f.xml.includes("<R03G3>19869.50</R03G3>") && !f.xml.includes("без номера"));
	assert.ok(xml(out)[0].xml.includes("<HD9>1</HD9>"));
	const parts = [...f.xml.matchAll(/<T1RXXXXG14 ROWNUM="\d">([\d.]+)</g)].map((m) => Number(m[1]));
	assert.strictEqual((parts[0] + parts[1]).toFixed(2), "19869.50");
});
test("додаток 2 декларації єдиного податку: різниця і XML обох форм", () => {
	const inputs = { "MPZ.R021G3": "20000", "MPZ.R03G3": "1000" };
	const x = mpz.section("single", PLOTS, (k) => require("../../../helpers/money").D(inputs[k] || 0));
	assert.strictEqual(x.diff.toFixed(2), "2370.00");
	for (const form of ["F0133209", "F0134207"]) {
		const f = schema.build(form, { HZY: "2026", ...x.values, HBOS: "Іван Іваненко" }, { tin: "2893102110", sti: "2650", periodMonth: 12, periodType: 5, year: 2026, stan: 1, date: "2027-02-10" });
		assert.deepStrictEqual(f.problems, []);
		if (process.env.GENERAL_XSD_DIR) {
			const file = require("path").join(require("os").tmpdir(), f.file);
			require("fs").writeFileSync(file, f.xml.replace("windows-1251", "utf-8"));
			require("child_process").execFileSync("xmllint", ["--noout", "--schema", `${process.env.GENERAL_XSD_DIR}/${form}.xsd`, file], { stdio: "pipe" });
		}
	}
	assert.strictEqual(mpz.section("single", PLOTS, () => require("../../../helpers/money").D("90000")).diff.toFixed(2), "0.00");
	assert.deepStrictEqual(mpz._test.shares("100", ["1", "1", "1", "0"]).map((x) => x.toFixed(2)), ["33.33", "33.33", "33.34", "0.00"]);
});
