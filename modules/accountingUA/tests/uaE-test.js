"use strict";
/**
 * Тести без бази: зобов'язання за п. 198.5 / ст. 199 (частка, зведена ПН), періоди впливу ПН / РК,
 * декларація з ПДВ J0200126 з додатками Д1–Д6 і пакетом XML (пункти 50, 51).
 * Запуск: node --test modules/accountingUA/tests/uaE-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const money = require("../../../helpers/money");
const vat = require("../controllers/vat");
const vat199 = require("../controllers/vat199");
const decl = require("../controllers/vatdecl");

const D = money.D;
const OWN = "123456789012";
const S1 = "111111111111";
const S2 = "222222222222";
const zero = { base_20: "0", vat_20: "0", base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "0", base_exempt: "0", vat: "0", total: "0" };
const out = (x) => ({ ...zero, id: 1, kind: "pn", source_type: "order", status: "registered", party_ipn: S1, number: "1", date: "2026-03-10", id_parent: null, ...x });
const cr = (inv, a, extra) => ({ inv: { id: 1, kind: "pn", status: "registered", party_ipn: S1, number: "1", date: "2026-03-10", id_parent: null, usage_kind: "taxable", is_fixed: 0, ...inv }, cash: false, amounts: { ...zero, ...a }, ...extra });
const src = (x) => ({ out: [], credit: [], credit_free: "0", customs: "0", limit: "0", prev21: "0", prevD2: [], parentDate: new Map(), parentNumber: new Map(), benefit: {}, exemptBuy: { 20: D(0), 7: D(0), 14: D(0), 0: D(0) }, shareYear: null, shareFirst: null, ...x });
const P = { from: "2026-03-01", to: "2026-03-31", periodType: 1, periodMonth: 3, year: 2026, n: 3 };
const valuesOf = (r) => Object.fromEntries(r.rows.map((x) => [x.code, x.cols[0].value.replace(/\.00$/, "")]));
const run = (s, inp) => decl._test.assemble(src(s), inp || {}, P, OWN);

test("частка за ст. 199: два знаки, межі 0–100, без обсягів — null", () => {
	const { shareOf } = vat199._test;
	assert.strictEqual(shareOf({ total: "300000", taxable: "200000" }), "66.67");
	assert.strictEqual(shareOf({ total: "0", taxable: "0" }), null);
	assert.strictEqual(shareOf({ total: "100", taxable: "-5" }), "0");
	assert.strictEqual(shareOf({ total: "100", taxable: "100" }), "100");
});

test("зведена ПН за п. 199.1: частка бази й ПДВ за кожною вхідною ПН і ставкою", () => {
	const doc = vat199._test.compDoc([cr({ number: "15" }, { base_20: "1000", vat_20: "200", base_7: "100", vat_7: "7" }), cr({ number: "16" }, { base_20: "500", vat_20: "100" })], "0.3333");
	assert.strictEqual(doc.lines.length, 3);
	assert.strictEqual(doc.lines[0].name, "10.03.2026 № 15");
	assert.strictEqual(D(doc.sums.base_20).toFixed(2), "499.95");
	assert.strictEqual(D(doc.sums.vat_20).toFixed(2), "99.99");
	assert.strictEqual(D(doc.sums.vat_7).toFixed(2), "2.33");
	assert.strictEqual(vat199._test.compDoc([], "1"), null);
});

test("податковий кредит: вчасно зареєстрована ПН — за датою ПН, із запізненням — за датою реєстрації", () => {
	const x = { kind: "pn", status: "registered", date: "2026-03-10", deadline: "2026-04-05" };
	assert.strictEqual(vat.creditDate({ ...x, reg_date: "2026-04-03 10:00:00" }), "2026-03-10");
	assert.strictEqual(vat.creditDate({ ...x, reg_date: "2026-04-20 10:00:00" }), "2026-04-20");
});

test("декларація: зобов'язання за ставками, п. 198.5 / 199.1, коригування, до сплати", () => {
	const r = run({
		out: [
			out({ base_20: "10000.40", vat_20: "2000.08", vat: "2000.08", base_0: "300" }),
			out({ base_7: "1000", vat_7: "70", vat: "70" }),
			out({ source_type: "comp", party_ipn: "600000000000", base_20: "500", vat_20: "100", vat: "100" }),
			out({ kind: "rk", base_20: "-1000", vat_20: "-200", vat: "-200" }),
			out({ kind: "rk", source_type: "comp_rk", party_ipn: "600000000000", id_parent: 4, base_20: "-50", vat_20: "-10", vat: "-10" }),
		],
		credit: [cr({}, { base_20: "6000", vat_20: "1200", vat: "1200" }), cr({ kind: "rk" }, { base_20: "-100", vat_20: "-20", vat: "-20" })],
		customs: "100",
		parentDate: new Map([[4, "2026-01-31"]]),
	});
	const v = valuesOf(r);
	assert.deepStrictEqual([v.R11GA, v.R11GB, v.R12GB, v.R21GA, v.R41GB, v.R411GB, v.R71GB, v.R90GB], ["10000", "2000", "70", "300", "100", "-10", "-200", "1960"]);
	assert.deepStrictEqual([v.R101GB, v.R111GA, v.R111GB, v.R140GB, v.R170GB, v.R180GB, v.R190GB], ["1200", "500", "100", "-20", "1280", "680", "0"]);
	assert.ok(r.checks.every((c) => c.ok), JSON.stringify(r.checks.filter((c) => !c.ok)));
	assert.deepStrictEqual(r.annexes.map((a) => a.key), ["d1", "d5"]);
	assert.throws(() => run({}, { R80GB: "abc" }), /e\.amount/);
});

test("послуги нерезидента: ПН на умовний ІПН — рядок 6, після реєстрації рядок 13; введене значення перекриває", () => {
	const n = { party_ipn: "500000000000", base_20: "1000", vat_20: "200", vat: "200" };
	const reg = [out(n)];
	let v = valuesOf(run({ out: [out(n)], nonresCredit: reg }));
	assert.deepStrictEqual([v.R11GB, v.R61GA, v.R61GB, v.R131GB, v.R180GB], ["0", "1000", "200", "200", "0"]);
	v = valuesOf(run({ out: [out({ ...n, status: "draft" })] }));
	assert.deepStrictEqual([v.R61GB, v.R131GB, v.R180GB], ["200", "0", "200"]);
	v = valuesOf(run({ nonresCredit: reg }));
	assert.deepStrictEqual([v.R61GB, v.R131GB], ["0", "200"], "зареєстрована із запізненням — кредит у періоді реєстрації");
	const r = run({ out: [out(n)], nonresCredit: reg }, { R131GA: "0" });
	assert.strictEqual(r.rows.find((x) => x.code === "R131GA").auto, "1000.00");
	assert.strictEqual(valuesOf(r).R180GB, "200");
});

test("від'ємне значення: реєстраційна сума, борг, відшкодування і рядки Д2 від найстаріших", () => {
	const s = {
		credit: [cr({ party_ipn: S2 }, { base_20: "5000", vat_20: "1000", vat: "1000" })],
		prev21: "300",
		prevD2: [{ month: 1, year: 2026, ipn: S1, dm: 1, dy: 2026, amount: "300" }],
		limit: "1100",
	};
	const r = run(s, { R201GB: "50", R2021GB: "400", d3_iban: "UA213223130000026007233566001 | АТ Банк" });
	const v = valuesOf(r);
	assert.deepStrictEqual([v.R190GB, v.R191GB, v.R200GB, v.R202GB, v.R203GB, v.R210GB], ["1300", "200", "1100", "400", "650", "850"]);
	assert.ok(r.checks.every((c) => c.ok), JSON.stringify(r.checks));
	const d2 = r.annexes.find((a) => a.key === "d2").tables[0].rows;
	assert.deepStrictEqual(d2[0], ["1", "2026", S1, "1", "2026", "300.00", "50.00", "250.00", "0.00"]);
	assert.deepStrictEqual(d2[1], ["3", "2026", S2, "3", "2026", "1000.00", "", "150.00", "850.00"]);
	assert.deepStrictEqual(r.d2, [{ month: 3, year: 2026, ipn: S2, dm: 3, dy: 2026, amount: "850" }]);
	assert.ok(run(s, { R201GB: "2000" }).checks.some((c) => c.code === "r20" && !c.ok));
	assert.ok(run(s, { R201GB: "-1" }).checks.some((c) => c.code === "r20" && !c.ok));
	assert.ok(run(s, { R2022GB: "10" }).checks.some((c) => c.code === "d3_offset" && !c.ok));
});

test("Д2: погашений кредит зменшує перенесені рядки від найстаріших; без рядків — власний ІПН", () => {
	const s = { out: [out({ base_20: "500", vat_20: "100", vat: "100" })], prev21: "300", limit: "1000" };
	const own = run(s);
	assert.deepStrictEqual(own.d2, [{ month: 2, year: 2026, ipn: OWN, dm: 2, dy: 2026, amount: "200" }]);
	const r = run({ ...s, prevD2: [{ month: 1, year: 2026, ipn: S1, dm: 1, dy: 2026, amount: "80" }, { month: 2, year: 2026, ipn: S2, dm: 2, dy: 2026, amount: "220" }] });
	assert.deepStrictEqual(r.d2, [{ month: 2, year: 2026, ipn: S2, dm: 2, dy: 2026, amount: "200" }]);
});

test("Д1, Д4, Д5, Д6 і пакет XML з посиланнями", () => {
	const full = {
		out: [
			out({ status: "draft", number: "7", base_20: "1000", vat_20: "200", vat: "200" }),
			out({ base_exempt: "400" }),
			out({ id: 5, kind: "rk", source_type: "comp_rk", status: "draft", party_ipn: "600000000000", number: "9", id_parent: 4, base_20: "50", vat_20: "10", vat: "10" }),
		],
		credit: [cr({ is_fixed: 1 }, { base_20: "15000", vat_20: "3000", vat: "3000" }), cr({ kind: "rk", id_parent: 3, date: "2026-03-20" }, { base_20: "-100", vat_20: "-20", vat: "-20" })],
		parentDate: new Map([[4, "2026-01-31"], [3, "2026-02-05"]]),
		parentNumber: new Map([[4, "3"], [3, "8"]]),
		limit: "5000",
		shareYear: { total: "1000", taxable: "800", share: "80" },
	};
	const inputs = {
		R2021GB: "500", R2022GB: "100", d3_iban: "UA213223130000026007233566001 | АТ Банк", d3_offset: "11021000 | UA213223130000026007233566002 | 100", d3_sea: "900 | 0 | 700 | 0",
		d4_notobj: "Процентні доходи | 196.1.5 | 1 000,50", d4_benefits: "Освітні послуги | 14060501 | 400",
		d6_claims: `ПН | ТОВ Постачальник | ${S2} | 2026-02-01 | 12 | 100 | 20 | Не зареєстрована`, d6_sheets: "3",
	};
	const r = run(full, inputs);
	assert.deepStrictEqual(r.checks.filter((c) => !c.ok), []);
	assert.deepStrictEqual(r.annexes.map((a) => a.key), ["d1", "d2", "d3", "d4", "d5", "d6"]);
	const v = valuesOf(r);
	assert.deepStrictEqual([v.R50GA, v.R51GA], ["1401", "400"]);
	const t22 = r.annexes[0].tables.find((t) => /2\.2/.test(t.title)).rows[0];
	assert.deepStrictEqual(t22.slice(0, 8), [S1, "2", "2026", "", "3", "2026", "", ""]);
	const org = { edrpou: "12345678", name: "ТОВ \"Тест\" & Ко", vat_ipn: OWN };
	const x = { ...r, doc_stan: 1 };
	const pack = decl.package(x, P, { org, sti: "2650", sti_name: "ГУ ДПС у м. Києві", address: "Київ", signer: { name: "Іваненко І. І.", code: "1234567890" }, accountant: null });
	assert.strictEqual(pack.length, 7);
	assert.strictEqual(pack[0].file, "26500012345678J0200126100000000110320262650.xml");
	for (const f of pack.slice(1)) assert.ok(pack[0].xml.includes(`<FILENAME>${f.file}</FILENAME>`) && f.xml.includes(`<FILENAME>${pack[0].file}</FILENAME>`));
	assert.ok(pack[0].xml.includes("&quot;Тест&quot; &amp; Ко"));
	const fop = decl.package(x, P, { org: { rnokpp: "1234567890", name: "ФОП Тест", vat_ipn: OWN }, sti: "2650", sti_name: "ГУ ДПС", address: "Київ", signer: { name: "Тест", code: "1234567890" }, accountant: null });
	assert.ok(fop[1].file.includes("F0200426"));
	if (process.env.VAT_XML_DIR) for (const f of [...pack, ...fop]) require("fs").writeFileSync(require("path").join(process.env.VAT_XML_DIR, f.file), f.xml.replace("windows-1251", "utf-8"));
});
