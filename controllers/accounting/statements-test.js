"use strict";
/**
 * Тести без бази: рух коштів Generic IFRS прямим і непрямим методом, форма-матриця, періоди колонок, округлення, статті руху.
 * Запуск: node --test controllers/accounting/statements-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../helpers/money");
const st = require("./statements");
const chart = require("./templates/generic-ifrs");
const FORMS = Object.fromEntries(require("./templates/generic-ifrs-forms").map((f) => [f.code, st.checkDefinition(f)]));

function ledger(seed, ch = chart, items = [""]) {
	let x = seed;
	const rnd = (n) => ((x = (x * 1103515245 + 12345) % 2147483648), Math.floor((x / 2147483648) * n));
	const parents = new Set(ch.accounts.map((a) => a.parent).filter(Boolean));
	const accs = ch.accounts.filter((a) => a.type !== "off_balance" && !parents.has(a.code) && a.code !== "3200").map((a) => a.code);
	const data = { opening: new Map(), closing: new Map(), turn: { dt: new Map(), ct: new Map(), corr: [] } };
	const add = (m, k, v) => m.set(k, (m.get(k) || D(0)).plus(v));
	for (let i = 0; i < 300; i++) {
		const [dt, ct, amount] = [accs[rnd(accs.length)], accs[rnd(accs.length)], D(rnd(900000)).div(100)];
		if (dt === ct) continue;
		(add(data.closing, dt, amount), add(data.closing, ct, amount.neg()), add(data.turn.dt, dt, amount), add(data.turn.ct, ct, amount), data.turn.corr.push({ dt, ct, item: items[rnd(items.length)], amount }));
	}
	return data;
}

test("Generic IFRS: непрямий метод сходиться зі зміною коштів і з прямим", async () => {
	for (let s = 1; s <= 20; s++) {
		const data = ledger(s);
		const direct = await st.computeColumn(FORMS.ifrs_cashflow, data);
		const ind = await st.computeColumn(FORMS.ifrs_cashflow_indirect, data);
		assert.ok(ind.checks[0].ok, `${s}: ${ind.checks[0].value}`);
		assert.equal(ind.values.get("N89").toString(), direct.values.get("C59").toString());
		assert.ok((await st.computeColumn(FORMS.ifrs_balance, data)).checks[0].ok);
	}
});

test("колонки: місяці, квартали, початок року, попередній період; завелика розбивка — помилка", () => {
	const c = (...a) => st.periodsOf(...a).map((x) => `${x.from}:${x.to}`);
	assert.deepEqual(c("2026-01", "2026-03", "by_month"), ["2026-01:2026-01", "2026-02:2026-02", "2026-03:2026-03"]);
	assert.deepEqual(c("2026-02", "2026-07", "by_quarter"), ["2026-02:2026-03", "2026-04:2026-06", "2026-07:2026-07"]);
	assert.deepEqual(c("2026-04", "2026-06", "year_start"), ["2026-04:2026-06", "2025-12:2025-12"]);
	assert.deepEqual(c("2026-01", "2026-03", "prev_period"), ["2026-01:2026-03", "2025-10:2025-12"]);
	assert.throws(() => st.periodsOf("2020-01", "2026-12", "by_month"), /columns/);
});

test("статті руху коштів у corr, матриця з підсумковою графою, перевірка визначення", async () => {
	const data = { opening: new Map(), closing: new Map([["30", D(-70)], ["31", D(-30)]]), turn: { dt: new Map(), ct: new Map(), corr: [{ dt: "10", ct: "20", item: "assets", amount: D(5) }, { dt: "10", ct: "20", item: "", amount: D(7) }] } };
	const v = (items) => st.fnValue(data, "corr", "10", "20", items).toString();
	assert.deepEqual([v(), v("assets"), v("-assets"), v("loans")], ["12", "5", "7", "0"]);
	const def = st.checkDefinition({ columns: [{ code: "3", mask: "30" }, { code: "4", mask: "31" }, { code: "5", sum: ["3", "4"] }], rows: [{ code: "A", names: {}, formula: '-cb("@")' }, { code: "B", names: {}, cells: { 4: 'row("A")*2' } }] });
	const cols = await st.computeMatrix(def, data, { fixed: new Map([["A.3", "71"]]) });
	assert.deepEqual(cols.map((c) => [c.values.get("A"), c.values.get("B")].map(String)), [["71", "null"], ["30", "60"], ["101", "60"]]);
	assert.throws(() => st.checkDefinition({ columns: [{ code: "3" }], rows: [{ code: "A", names: {} }] }), /column/);
	assert.throws(() => st.checkDefinition({ columns: [{ code: "3", mask: "1" }], rows: [{ code: "A", names: {}, cells: { 9: "1" } }] }), /column/);
});

test("округлення: похибка — у заданий рядок, справжня різниця лишається в контролі", async () => {
	const def = st.checkDefinition({ rows: [{ code: "A", names: {}, formula: 'cb("1")' }, { code: "B", names: {}, formula: 'cb("2")' }, { code: "S", names: {}, formula: 'row("A")+row("B")' }, { code: "P", names: {}, formula: '-cb("3")' }], checks: [{ code: "c", names: {}, formula: 'row("S")-row("P")' }], rounding: { row: "P", check: "c" } });
	const data = (p) => ({ opening: new Map(), closing: new Map([["1", D(1500)], ["2", D(1500)], ["3", D(-p)]]), turn: { dt: new Map(), ct: new Map(), corr: [] } });
	const a = await st.computeColumn(def, data(3000), { unit: "1000", dp: 0 });
	assert.deepEqual([a.values.get("S").toString(), a.values.get("P").toString(), a.checks[0].ok], ["4", "4", true]);
	assert.equal((await st.computeColumn(def, data(30000), { unit: "1000", dp: 0 })).checks[0].ok, false);
});

test("управлінські форми: баланс сходиться, рух коштів розкладається повністю, показники без ділення на нуль", async () => {
	const mgmt = require("./templates/management-forms");
	const ua = require("../../modules/accountingUA/charts/ua-291.json");
	const sets = [];
	require("../../modules/accountingUA/accounting")(new Proxy({}, { get: (_, area) => new Proxy({}, { get: (_x, fn) => (o) => area === "statements" && fn === "registerManagement" && sets.push(o) }) }));
	const cases = [[chart, mgmt.generic(), ["assets", "loans", "owner", ""]], [ua, mgmt.build(sets[0]), ["assets", "loans", "owner", "sales", ""]]];
	for (const [ch, forms, items] of cases) {
		const [bal, flow] = forms.map((f) => st.checkDefinition(f));
		for (const f of forms) for (const r of f.rows) assert.equal(Object.values(r.names).filter(Boolean).length, 12, r.code);
		for (let s = 1; s <= 25; s++) {
			const data = ledger(s, ch, items);
			const b = await st.computeColumn(bal, data);
			assert.ok(b.checks[0].ok, `${ch.code} balance ${s}: ${b.checks[0].value}`);
			const f = await st.computeColumn(flow, data);
			assert.ok(f.checks[0].ok, `${ch.code} cash ${s}: ${f.checks[0].value}`);
			// Кожна операція з грошима — в одному рядку: решта операційних дорівнює сумі операцій, не названих в інших рядках
			assert.equal(f.values.get("K10").toString(), f.values.get("F49").plus(f.values.get("F59")).toString());
		}
		const empty = { opening: new Map(), closing: new Map(), turn: { dt: new Map(), ct: new Map(), corr: [] } };
		assert.ok((await st.computeColumn(bal, empty)).values.get("K30").isZero());
	}
	// Стаття "assets" на рахунку постачальника — інвестиції, без статті — оплата постачальнику
	const one = (item) => ({ opening: new Map([["1020", D(100)]]), closing: new Map([["1020", D(60)], ["2000", D(40)]]), turn: { dt: new Map([["2000", D(40)]]), ct: new Map([["1020", D(40)]]), corr: [{ dt: "2000", ct: "1020", item, amount: D(40) }] } });
	const flow = st.checkDefinition(mgmt.generic()[1]);
	const get = async (item) => ["F20", "F35", "F55"].map((c) => c).reduce(async (a, c) => [...(await a), (await st.computeColumn(flow, one(item))).values.get(c).toString()], []);
	assert.deepEqual(await get("assets"), ["0", "0", "-40"]);
	assert.deepEqual(await get(""), ["-40", "0", "0"]);
});

test("порівняння: різниця й відсоток до модуля порівняльного значення", () => {
	assert.deepEqual(st.changeOf(D(150), D(100), 2), { abs: "50.00", pct: "50.0" });
	assert.deepEqual(st.changeOf(D(50), D(-100), 2), { abs: "150.00", pct: "150.0" });
	assert.deepEqual(st.changeOf(D(5), D(0), 2), { abs: "5.00", pct: null });
	assert.equal(st.changeOf(null, D(1), 2), null);
});
