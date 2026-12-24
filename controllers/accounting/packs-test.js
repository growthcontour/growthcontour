"use strict";

/**
 * Контрактні тести облікового ядра і SDK пакетів країн (npm test, без бази):
 * шаблони ядра (план "Generic IFRS", типові правила, форми звітності) проходять ті самі перевірки, що й пакети;
 * пакет-приклад у тимчасовій теці: маніфест, файли, золоті сценарії, помилки перевірки.
 */
for (const k of ["JWT_SECRET", "JWT_REFRESH_SECRET", "TFA_ENC_KEY", "APP_ENCRYPTION_KEY", "WEBCHAT_FILE_SECRET", "SESSION_SECRET"]) if (!process.env[k]) process.env[k] = "x".repeat(64);
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const packs = require("./packs");
const statements = require("./statements");
const money = require("../../helpers/money");

const generic = require("./templates/generic-ifrs");
const genericRules = require("./templates/generic-ifrs-rules");
const genericForms = require("./templates/generic-ifrs-forms");

/** Тимчасовий пакет: files — { "відносний шлях": об'єкт або рядок } */
function makePack(files) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-pack-"));
	for (const [rel, v] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), typeof v === "string" ? v : JSON.stringify(v));
	}
	return dir;
}
const manifest = (extra = {}) => ({ code: "zz_test", country: "ZZ", version: "2026.1.0", requires_core: ">=0.0.0.9", names: { en: "Test pack" }, provides: {}, ...extra });

test("версії: satisfies і порівняння", () => {
	assert.equal(packs.satisfies("0.0.0.9", ">=0.0.0.9"), true);
	assert.equal(packs.satisfies("0.0.0.9", ">=0.0.1.0"), false);
	assert.equal(packs.satisfies("0.0.0.9", ">=0.0.0.1 <0.0.2"), true);
	assert.equal(packs.cmpVersion("2026.12.1", "2026.2.9"), 1);
});

test("шаблони ядра проходять контрактну перевірку", async () => {
	const dir = makePack({
		"accounting.json": manifest({ provides: { posting_rules: { generic_ifrs: "rules/core.json" }, report_forms: ["forms/*.json"] }, tests: ["tests/*.json"] }),
		"rules/core.json": genericRules,
		"forms/core.json": genericForms.map((f) => ({ ...f, code: "t_" + f.code })),
		"tests/sale.json": [
			{
				name: "order sale with tax and cost",
				chart: "generic_ifrs",
				doc_type: "order_sale",
				vars: { order: { id: 1, reference: "R1", foreign: false, currency: "UAH", rate: "1", client: 5, contract: 0, warehouse: 2, net_base: "100", tax_base: "20", net_services_base: "0", tax_services_base: "0", cogs: "60", fees_base: "0", goods_by: [{ acc_stock: "", acc_cogs: "", acc_revenue: "", net: "100", tax: "20" }], cogs_by: [{ acc_stock: "", acc_cogs: "", acc_revenue: "", amount: "60" }] } },
				expect: [
					{ dt: "1100", ct: "4010", amount: "100" },
					{ dt: "1100", ct: "2210", amount: "20" },
					{ dt: "5010", ct: "1310", amount: "60" },
				],
			},
		],
	});
	const r = await packs.check(packs.readPack(dir));
	assert.deepEqual(r.errors, []);
	assert.equal(r.tests.length, 1);
	assert.equal(r.tests[0].ok, true);
});

test("план ядра: коди унікальні, батьки раніше, типи відомі", async () => {
	const dir = makePack({ "accounting.json": manifest({ provides: { charts: ["charts/c.json"] } }), "charts/c.json": { ...generic, code: "zz_chart" } });
	const r = await packs.check(packs.readPack(dir));
	assert.deepEqual(r.errors, []);
});

test("перевірка знаходить помилки пакета", async () => {
	const dir = makePack({
		"accounting.json": manifest({ version: "x", requires_core: ">=9.0", provides: { charts: ["charts/c.json"], posting_rules: { zz_chart: "rules/r.json" }, regulatory_data: ["data/p.json"], taxes: ["data/t.json"] } }),
		"charts/c.json": { code: "zz_chart", names: { en: "Z" }, accounts: [{ code: "10", type: "asset", names: { en: "Cash" } }, { code: "11", parent: "99", type: "weird", names: { en: "X" } }] },
		"rules/r.json": [{ code: "r1", doc_type: "no_such_doc", lines: [{ dt: "10", ct: "77", amount: "doc.amount +" }] }],
		"data/p.json": [{ code: "zz_rate", type: "number", values: [{ date_from: "2026-1-1", value: 1 }] }],
		"data/t.json": { taxes: [{ code: "VAT", rates: [{ code: "S", kind: "percent" }] }], groups: [{ code: "G", rates: [{ rate: "VAT.X" }] }], rules: [{ direction: "sale", group: "NOPE" }] },
	});
	const r = await packs.check(packs.readPack(dir));
	const all = r.errors.join("\n");
	for (const s of ["manifest: version", "requires_core", "parent 99", "type weird", "unknown doc_type", "account 77 not in chart", "amount", "param code zz_rate", "date_from", "source", "unknown rate VAT.X", "unknown group NOPE"])
		assert.ok(all.includes(s), `expected error: ${s}\n${all}`);
});

test("золотий сценарій з неправильним очікуванням падає", async () => {
	const dir = makePack({
		"accounting.json": manifest({ provides: { posting_rules: { generic_ifrs: "rules/core.json" } }, tests: ["tests/t.json"] }),
		"rules/core.json": genericRules.filter((x) => x.doc_type === "order_sale"),
		"tests/t.json": { name: "wrong", chart: "generic_ifrs", doc_type: "order_sale", vars: { order: { foreign: false, currency: "UAH", rate: "1", net_base: "100", tax_base: "0", net_services_base: "0", tax_services_base: "0", cogs: "0", fees_base: "0", goods_by: [{ acc_revenue: "", net: "100", tax: "0" }], cogs_by: [] } }, expect: [{ dt: "1100", ct: "4010", amount: "99" }] },
	});
	const r = await packs.check(packs.readPack(dir));
	assert.equal(r.tests[0].ok, false);
	assert.ok(r.errors.some((e) => e.startsWith("test failed")));
});

test("шлях за межі модуля заборонено", () => {
	const dir = makePack({ "accounting.json": manifest({ provides: { charts: ["../x.json"] } }) });
	assert.throws(() => packs.readPack(dir), /outside the module/);
});

/* ═══ Рушій форм звітності ═══ */
function data(closing, opening, corr) {
	const D = money.D;
	const map = (o) => new Map(Object.entries(o).map(([k, v]) => [k, D(v)]));
	const c = corr.map(([dt, ct, a]) => ({ dt, ct, amount: D(a) }));
	const dt = new Map();
	const ct = new Map();
	for (const r of c) (dt.set(r.dt, (dt.get(r.dt) || D(0)).plus(r.amount)), ct.set(r.ct, (ct.get(r.ct) || D(0)).plus(r.amount)));
	return { closing: map(closing), opening: map(opening), turn: { dt, ct, corr: c } };
}
const formOf = (code) => statements.checkDefinition(genericForms.find((f) => f.code === code));

test("маска рахунків: префікс і виключення", () => {
	const m = statements.maskFn("15,-152");
	assert.equal(m("1510"), true);
	assert.equal(m("1520"), false);
	assert.equal(m("1610"), false);
});

test("баланс сходиться, прибуток і рух коштів рахуються з оборотів", async () => {
	// Період: внесок 1000 у банк, закупівля 400 у кредит, продаж 300 (собівартість 200), оплата клієнта 300, оплата постачальнику 150, амортизація 10
	const corr = [["1020", "3000", "1000"], ["1310", "2000", "400"], ["1100", "4010", "300"], ["5010", "1310", "200"], ["1020", "1100", "300"], ["2000", "1020", "150"], ["6050", "1520", "10"]];
	const bal = { "1020": "1150", "1310": "200", "1100": "0", "1520": "-10", "2000": "-250", "3000": "-1000", "4010": "-300", "5010": "200", "6050": "10" };
	const d = data(bal, {}, corr);
	const bs = await statements.computeColumn(formOf("ifrs_balance"), d);
	assert.equal(bs.values.get("A99").toString(), "1340");
	assert.equal(bs.values.get("E30").toString(), "90");
	assert.equal(bs.checks[0].ok, true);
	const pl = await statements.computeColumn(formOf("ifrs_pl"), d);
	assert.equal(pl.values.get("P10").toString(), "300");
	assert.equal(pl.values.get("P99").toString(), "90");
	assert.equal(pl.checks[0].ok, true);
	const cf = await statements.computeColumn(formOf("ifrs_cashflow"), d);
	assert.equal(cf.values.get("C10").toString(), "300");
	assert.equal(cf.values.get("C20").toString(), "-150");
	assert.equal(cf.values.get("C70").toString(), "1000");
	assert.equal(cf.values.get("C99").toString(), "1150");
	assert.equal(cf.values.get("C50").toString(), "0");
	const eq = await statements.computeColumn(formOf("ifrs_equity"), d);
	assert.equal(eq.values.get("Q99").toString(), "1090");
	assert.equal(eq.values.get("Q50").toString(), "0");
});

test("цикл row() — помилка", async () => {
	const def = statements.checkDefinition({ rows: [{ code: "A", formula: 'row("B")' }, { code: "B", formula: 'row("A")' }] });
	await assert.rejects(statements.computeColumn(def, data({}, {}, [])), (e) => e.message === "statements.e.cycle");
});

test("посилання на неіснуючий рядок — помилка перевірки", () => {
	assert.throws(() => statements.checkDefinition({ rows: [{ code: "A", formula: 'row("Z")' }] }), (e) => e.message === "statements.e.row_ref");
});

/* ═══ Пакети з модулів ═══ */
test("пакет України (modules/accountingUA) проходить контрактну перевірку і золоті сценарії", async (t) => {
	const dir = path.join(__dirname, "../../modules/accountingUA");
	if (!fs.existsSync(path.join(dir, "accounting.json"))) return t.skip("module is not present");
	const r = await packs.check(packs.readPack(dir));
	assert.deepEqual(r.errors, []);
	assert.ok(r.tests.length >= 10);
	assert.ok(r.tests.every((x) => x.ok));
});

test("контрольні суми українських номерів", (t) => {
	const file = path.join(__dirname, "../../modules/accountingUA/controllers/validators.js");
	if (!fs.existsSync(file)) return t.skip("module is not present");
	const v = require(file);
	assert.equal(v.edrpou("14360570"), true);
	assert.equal(v.edrpou("00032129"), true);
	assert.equal(v.edrpou("14360571"), false);
	assert.equal(v.vatIpn("143605704021"), true);
	assert.equal(v.vatIpn("143605704022"), false);
	assert.equal(v.rnokpp("123"), false);
});
