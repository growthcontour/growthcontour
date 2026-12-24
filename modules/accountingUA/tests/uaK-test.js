"use strict";
/**
 * Декларації єдиного податку за формами ДПС: рядки F0103309 / F0103407 / J0103509, уточнююча, перехід між групами, суми для
 * календаря і книги, XML за схемою (з SINGLE_XSD_DIR — додатково xmllint за офіційною XSD).
 * Запуск: node --test modules/accountingUA/tests/uaK-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const PARAMS = require("../data/params.json");
const db = { profiles: [], book: [] };
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql) => (/^\s*SELECT/.test(sql) && /_profiles/.test(sql) ? [db.profiles] : /_income_book/.test(sql) ? [db.book] : [[]]) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req))
		return { value: async (code, { date }) => { const p = PARAMS.find((x) => x.code === code); const v = p && p.values.filter((x) => x.date_from <= date).sort((a, b) => (a.date_from < b.date_from ? 1 : -1))[0]; return v ? v.value : null; } };
	return orig.call(this, req, parent, ...rest);
};
const single = require("../controllers/single-decl");
const schema = require("../controllers/schema");
const { sumsOf } = require("../controllers/decl-sums");

const profile = (o) => ({ id: 1, regime: "single_3", date_from: "2026-01-01", date_to: null, single_rate: null, esv_self: 1, employees: 0, note: null, ...o });
let id = 0;
const income = (date, amount, rate_kind = "base") => ({ id: ++id, kind: "income", type: "goods", date, d: date, op_date: date, amount, rate_kind, source_type: "manual", source_id: id, currency: "UAH", amount_currency: null, rate: null, excluded: null, is_edited: 0, note: null });
const FOP = { id: 1, entity_type: "sole_proprietor" };
const LLC = { id: 1, entity_type: "company" };
const P = (n) => ({ year: 2026, n, from: "2026-01-01", to: ["2026-12-31", "2026-03-31", "2026-06-30", "2026-09-30", "2026-12-31"][n], periodMonth: n ? n * 3 : 12, periodType: n ? n + 1 : 5 });
const run = (org, code, n, inputs = {}, ctx = { stan: 1 }) => single.compute(org, code, P(n), inputs, ctx);
const vals = (out) => Object.fromEntries(out.rows.filter((r) => !r.header).map((r) => [r.cols[0].field, r.cols[0].value]));
const pick = (v, ...k) => k.map((x) => v[x]);
const head = { name: "Іваненко Іван & Ко", tin: "3012345678", kveds: [{ code: "47.91", name: "Роздрібна торгівля" }, { code: "62.01", name: "Програмування" }], address: "Київ, вул. Тестова, 1", phone: "+380 (44) 123-45-67", email: "a@b.ua", authority: "ГУ ДПС у м. Києві", signer: { name: "Іваненко І. І.", code: "3012345678" }, date: "10082026" };
function xml(out, p, stan = 1, h = head) {
	const docs = single.documents({ ...out, doc_stan: stan }, p, h, { marks: out.marks });
	return docs.map((d, k) => {
		const f = schema.build(d.form, d.values, { tin: h.tin, sti: "2650", periodMonth: p.periodMonth, periodType: p.periodType, year: 2026, stan, date: "2026-08-10", links: k ? [{ type: 2, form: docs[0].form }] : docs.slice(1).map((a) => ({ type: 1, form: a.form })) });
		assert.deepStrictEqual(f.problems, []);
		const dir = process.env.SINGLE_XSD_DIR;
		if (dir) {
			const file = require("path").join(require("os").tmpdir(), f.file);
			require("fs").writeFileSync(file, f.xml.replace("windows-1251", "utf-8"));
			require("child_process").execFileSync("xmllint", ["--noout", "--schema", `${dir}/${d.form}.xsd`, file], { stdio: "pipe" });
		}
		return f.xml;
	}).join("\n");
}

test("ФОП 3 групи: наростаючим підсумком, попередній період — за книгою або з поданої декларації", async () => {
	db.profiles = [profile()];
	db.book = [income("2026-02-10", "100000"), income("2026-05-10", "200000"), income("2026-05-11", "2000", "noncash")];
	const out = await run(FOP, "single3", 2);
	const v = vals(out);
	assert.strictEqual(out.form, "F0103309");
	assert.deepStrictEqual(pick(v, "R005G3", "R006G3", "R007G3", "R008G3"), ["0.00", "300000.00", "2000.00", "302000.00"]);
	assert.deepStrictEqual(pick(v, "R009G3", "R011G3", "R012G3", "R013G3", "R014G3"), ["300.00", "15000.00", "15300.00", "5000.00", "10300.00"]);
	assert.deepStrictEqual(pick(v, "R023G3", "R024G3", "R025G3"), ["3020.00", "1000.00", "2020.00"]);
	const filed = { sums: { accrued: "4000.00", military_accrued: "800.00" } };
	const w = vals(await run(FOP, "single3", 2, {}, { stan: 1, prev: filed }));
	assert.deepStrictEqual(pick(w, "R013G3", "R014G3", "R024G3", "R025G3"), ["4000.00", "11300.00", "800.00", "2220.00"]);
	const x = xml(out, P(2));
	assert.ok(x.includes("<HHY>1</HHY>") && x.includes('<T1RXXXXG1S ROWNUM="2">62.01</T1RXXXXG1S>') && !x.includes("R005G3") && x.includes("Іван &amp; Ко"));
});

test("уточнююча: рядки виправлення порівнюють з останньою поданою, до сплати — лише різниця", async () => {
	const filed = { sums: { single: "9000.00", military: "2100.00" } };
	const out = await run(FOP, "single3", 2, { R019G3: "39", R020G3: "1,5" }, { stan: 3, filed });
	const v = vals(out);
	assert.deepStrictEqual(pick(v, "R015G3", "R016G3", "R017G3", "R018G3", "R019G3", "R020G3"), ["9000.00", "10300.00", "1300.00", "0.00", "39.00", "1.50"]);
	assert.deepStrictEqual(pick(v, "R026G3", "R027G3", "R028G3", "R029G3"), ["2100.00", "2020.00", "0.00", "80.00"]);
	assert.deepStrictEqual(out.rows.filter((r) => r.pay).map((r) => r.code), ["R017G3", "R028G3"]);
	assert.strictEqual(out.sums.single, "10300.00", "сума періоду для календаря — повна");
	assert.ok(xml(out, P(2), 3).includes("<HHYP>1</HHYP>"));
	await assert.rejects(run(FOP, "single3", 2, { R019G3: "abc" }, { stan: 3, filed }), /e\.amount/);
});

test("ФОП 3 групи за рік: ЄСВ у рядку 21 і таблиця додатка 1, позначка останнього періоду", async () => {
	const out = await run(FOP, "single3", 4, { special: "M081" });
	assert.strictEqual(vals(out).R021G3, "22828.08");
	assert.strictEqual(out.annexes[0].tables[0].rows.length, 12);
	const x = xml(out, P(4));
	assert.ok(x.includes("<M081>1</M081>") && x.includes("<HD1>1</HD1>") && x.includes("F0133109") && x.includes("<R0912G4>1902.34</R0912G4>") && x.includes("<R09G4>22828.08</R09G4>") && x.includes("<R08G1D>01012026</R08G1D>") && x.includes("<H01>1</H01>"));
	const fix = await run(FOP, "single3", 4, {}, { stan: 3, filed: { sums: { single: "0", military: "0", esv: "20000" } } });
	assert.ok(xml(fix, P(4), 3).includes("<R0103G3>2828.08</R0103G3>"));
});

test("2 група за рік: аванси за кварталами, 15 %, військовий збір за місяцями", async () => {
	db.profiles = [profile({ regime: "single_2" })];
	db.book = [income("2026-02-10", "100000"), income("2026-05-11", "2000", "noncash")];
	const out = await run(FOP, "single12", 0);
	const v = vals(out);
	assert.strictEqual(out.form, "F0103407");
	assert.deepStrictEqual(pick(v, "R03G1", "R03G4", "R003G3", "R004G3", "R008G3", "R012G3", "R014G3", "R022G3"), ["5188.20", "5188.20", "100000.00", "2000.00", "102000.00", "300.00", "300.00", "10376.40"]);
	assert.strictEqual(v.R006G3, undefined);
	assert.strictEqual(out.marks.months.length, 12);
	assert.ok(xml(out, P(0)).includes("<R08G12>1</R08G12>"));
	assert.ok(xml(out, P(0), 3).includes("<HZU>1</HZU>"));
	await assert.rejects(run(FOP, "single3", 1), /e\.no_group3/);
	await assert.rejects(run(LLC, "single12", 0), /e\.no_group12/);
});

test("перехід з 2 на 3 групу і з 3 на 2: доходи — у рядках своєї групи", async () => {
	db.profiles = [profile({ regime: "single_2", date_to: "2026-03-31" }), profile({ id: 2, date_from: "2026-04-01" })];
	db.book = [income("2026-02-10", "100000"), income("2026-05-10", "50000")];
	const a = vals(await run(FOP, "single3", 2));
	assert.deepStrictEqual(pick(a, "R003G3", "R006G3", "R008G3", "R013G3", "R014G3", "R025G3"), ["100000.00", "50000.00", "150000.00", "0.00", "2500.00", "500.00"]);
	db.profiles = [profile({ date_to: "2026-03-31" }), profile({ id: 2, regime: "single_2", date_from: "2026-04-01" })];
	const b = vals(await run(FOP, "single12", 0));
	assert.deepStrictEqual(pick(b, "R003G3", "R006G3", "R012G3", "R013G3", "R014G3", "R025G3"), ["50000.00", "100000.00", "5000.00", "5000.00", "0.00", "0.00"]);
});

test("юрособа 3 групи: подвійна ставка, графи 3 % і 5 %, уточнення", async () => {
	db.profiles = [profile()];
	db.book = [income("2026-02-10", "100000"), income("2026-02-11", "1000", "noncash"), income("2026-05-10", "200000")];
	const h = { ...head, tin: "12345678", number: 2 };
	const out = await run(LLC, "single3", 2);
	const v = vals(out);
	assert.strictEqual(out.form, "J0103509");
	assert.deepStrictEqual(pick(v, "R001G4", "R003G4", "R005G4", "R006G4", "R007G4", "R009G4", "R012G4", "R021G4"), ["300000.00", "1000.00", "301000.00", "15000.00", "100.00", "5100.00", "10000.00", "2000.00"]);
	assert.ok(xml(out, P(2), 1, h).includes("<HNY>2</HNY>"));
	const c = await run(LLC, "single3", 2, {}, { stan: 3, filed: { sums: { single: "10500", military: "2000" } } });
	assert.deepStrictEqual(pick(vals(c), "R013G3", "R014G3", "R015G3", "R016G3", "R024G4"), ["10500.00", "10000.00", "0.00", "500.00", "0.00"]);
	xml(c, P(2), 3, h);
	db.profiles = [profile({ regime: "single_3_vat", date_to: "2026-03-31" }), profile({ id: 2, date_from: "2026-04-01" })];
	const m = await run(LLC, "single3", 4, { R011G3: "10" });
	assert.deepStrictEqual(pick(vals(m), "R001G3", "R010G3", "R001G4", "R011G4", "R012G4"), ["100000.00", "0.00", "200000.00", "10.00", "10.00"]);
	assert.strictEqual(new Set(m.rows.map((r) => r.code)).size, m.rows.length);
	xml(m, P(4), 1, h);
});

test("суми старих і нових звітів — одним способом", () => {
	const row = (code, value) => ({ code, cols: [{ value }] });
	assert.deepStrictEqual(sumsOf("single3", JSON.stringify({ rows: [row("c01", "10"), row("c05", "5"), row("c10", "2"), row("c12", "1"), row("c09", "3")] })), { single: "6.00", military: "3.00", income: "12.00" });
	const g = sumsOf("fop_general", { rows: [row("g11", "7"), row("g15", "2")] });
	assert.deepStrictEqual([g.pit, g.military], ["7.00", "2.00"]);
	assert.strictEqual(sumsOf("single3", { sums: { single: "1.00" }, rows: [] }).single, "1.00");
});

test("схема: таблиця рядками з номерами, порожній рядок таблиці — помилка", () => {
	const p = (v) => schema.body("F0103309", v).problems.map((x) => `${x.code}:${x.field}`);
	assert.ok(p({ T1RXXXXG1S: ["47.91", ""] }).includes("required:T1RXXXXG1S"));
	assert.ok(p({ T1RXXXXG1S: [] }).includes("required:T1RXXXXG1S"));
	assert.ok(p({ T1RXXXXG1S: ["xx"] }).includes("format:T1RXXXXG1S"));
});

test("річна декларація з сільськогосподарською ділянкою: рядок 14.2 з додатка 2, XML", async () => {
	const mpz = require("../controllers/mpz")._test;
	const plots = mpz.sumPlots([mpz.plotOf({ kind: "land_lease", name: "Поле", date_from: "2025-01-01", date_to: null, data: { area: "10", arable: "10", cadastre: "3221287300:01:001:0001" }, terms: [{ from: "2025-01-01", ngo: "300000" }] }, 2026, { k: "0.057", min: "700", min_arable: "1400" })]);
	db.profiles = [profile()];
	db.book = [income("2026-02-10", "100000")];
	const out = await run(FOP, "single3", 4, { "MPZ.R021G3": "5000", "MPZ.R03G3": "2000", R0142G3: "1" }, { stan: 1, plots });
	assert.deepStrictEqual(pick(vals(out), "R0142G3", "R0141G3", "R014G3"), ["10100.00", "0.00", "10100.00"]);
	const text = xml(out, P(4));
	assert.ok(text.includes("<HD2>1</HD2>") && text.includes("<R04G3>10100.00</R04G3>") && text.includes('<T1RXXXXG14 ROWNUM="1">2000.00</T1RXXXXG14>'));
	// Без ділянок різницю вводять вручну
	assert.strictEqual(vals(await run(FOP, "single3", 4, { R0142G3: "7" })).R0142G3, "7.00");
});
