"use strict";
/**
 * Тести без бази: форми фінзвітності № 1, 2, 3, 3-н, 4, 5 і спрощені на випадковій книзі за планом 291, звіт у тисячах, XML за схемами ДПС.
 * Запуск: node --test modules/accountingUA/tests/uaH-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]], getConnection: async () => ({}) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	return orig.call(this, req, parent, ...rest);
};
const { D } = require("../../../helpers/money");
const st = require("../../../controllers/accounting/statements");
const chart = require("../charts/ua-291.json");
const FORMS = Object.fromEntries([...require("../report-forms/ua-full.json"), ...require("../report-forms/ua-small.json"), ...require("../report-forms/ua-micro.json")].map((f) => [f.code, { ...f, ...st.checkDefinition(f) }]));

/** Випадкова книга: проводки між рахунками без субрахунків, операції з грошима — зі статтями руху коштів */
function ledger(seed, entries = 400) {
	let x = seed;
	const rnd = (n) => ((x = (x * 1103515245 + 12345) % 2147483648), Math.floor((x / 2147483648) * n));
	const parents = new Set(chart.accounts.map((a) => a.parent).filter(Boolean));
	const accs = chart.accounts.filter((a) => a.type !== "off_balance" && !parents.has(a.code) && !a.code.startsWith("79")).map((a) => a.code);
	const items = ["", "sales", "suppliers", "assets", "loans", "owner", "taxes"];
	const data = { opening: new Map(), closing: new Map(), turn: { dt: new Map(), ct: new Map(), corr: [] } };
	const add = (m, k, v) => m.set(k, (m.get(k) || D(0)).plus(v));
	const cash = (c) => /^(30|31|33|351)/.test(c);
	for (let i = 0; i < 60; i++) {
		const [a, b, v] = [accs[rnd(accs.length)], accs[rnd(accs.length)], D(rnd(9000000)).div(100)];
		// На початок року рахунки доходів і витрат закриті
		if (a === b || /^[789]/.test(a) || /^[789]/.test(b)) continue;
		(add(data.opening, a, v), add(data.opening, b, v.neg()));
	}
	for (const [k, v] of data.opening) data.closing.set(k, v);
	for (let i = 0; i < entries; i++) {
		const [dt, ct, amount] = [accs[rnd(accs.length)], accs[rnd(accs.length)], D(rnd(9000000)).div(100)];
		if (dt === ct) continue;
		(add(data.closing, dt, amount), add(data.closing, ct, amount.neg()), add(data.turn.dt, dt, amount), add(data.turn.ct, ct, amount));
		data.turn.corr.push({ dt, ct, item: cash(dt) !== cash(ct) ? items[rnd(items.length)] : "", amount });
	}
	return data;
}
const val = (r, c) => r.values.get(c).toString();

test("баланси сходяться на будь-якій книзі; прибуток форм № 2, 2-м, 2-мс однаковий", async () => {
	for (let s = 1; s <= 12; s++) {
		const data = ledger(s);
		for (const c of ["ua_balance", "ua_small_balance", "ua_micro_balance"]) assert.ok((await st.computeColumn(FORMS[c], data)).checks[0].ok, `${c} ${s}`);
		const full = await st.computeColumn(FORMS.ua_pl, data);
		const small = await st.computeColumn(FORMS.ua_small_pl, data);
		const micro = await st.computeColumn(FORMS.ua_micro_pl, data);
		assert.equal(val(small, "2350"), val(micro, "2350"));
		const cl8 = st.fnValue(data, "net", "8");
		assert.equal(D(val(full, "2350")).minus(val(full, "2355")).minus(cl8).toString(), val(small, "2350"));
	}
});

test("рух коштів: прямий і непрямий методи дають однакові підсумки і зміну залишку", async () => {
	for (let s = 1; s <= 25; s++) {
		const data = ledger(s);
		const a = await st.computeColumn(FORMS.ua_cashflow, data);
		const b = await st.computeColumn(FORMS.ua_cashflow_ind, data);
		assert.ok(a.checks[0].ok, `прямий ${s}: ${a.checks[0].value}`);
		assert.ok(b.checks[0].ok, `непрямий ${s}: ${b.checks[0].value}`);
		for (const c of ["3195", "3295", "3395", "3400"]) assert.equal(val(a, c), val(b, c), `${c} ${s}`);
	}
});

const reports = require("../controllers/reports");
const schema = require("../controllers/schema");
const FULL = () => reports.defOf("fin_full");
const P = { year: 2026, n: 0, from: "2026-01-01", to: "2026-12-31", periodType: 5, periodMonth: 12 };
/** Рушій форм ядра без бази: та сама книга для обох колонок порівняння */
async function rowsOf(def, data, inputs) {
	st.forms = async () => Object.values(FORMS).map((f, i) => ({ id: i, code: f.code }));
	st.compute = async (req, { id_form, compare, unit, unit_dp, fixed }) => {
		const f = Object.values(FORMS)[id_form];
		const start = { opening: new Map(), closing: data.opening, turn: { dt: new Map(), ct: new Map(), corr: [] } };
		const cols = f.columns ? await st.computeMatrix(f, data, { unit, dp: unit_dp, fixed: fixed[0] }) : [await st.computeColumn(f, data, { unit, dp: unit_dp, fixed: fixed[0] }), await st.computeColumn(f, compare === "year_start" ? start : data, { unit, dp: unit_dp })];
		return {
			form: { name: f.names.uk, kind: f.kind }, matrix: !!f.columns, columns: f.columns ? f.columns.map((c) => ({ code: c.code, title: c.names.uk })) : [{}, {}], chart_mismatch: false,
			rows: f.rows.map((r) => ({ code: r.code, name: r.names.uk, header: r.header, bold: r.bold, values: cols.map((c) => { const v = c.values.get(r.code); return v === null || v === undefined ? null : v.toString(); }) })),
			checks: f.columns ? [] : f.checks.map((c, i) => ({ code: c.code, name: c.names.uk, ok: cols.every((x) => x.checks[i].ok) })),
		};
	};
	st.columnData = async () => data;
	// Картки активів: знос збігається з рахунками 131–135
	const card = (id, account, kind, acc) => {
		const [open, close] = ["ob", "cb"].map((n) => st.fnValue(data, n, acc).neg());
		return { id, account, kind, cost: "0", salvage: "0", method: "straight_line", opening_accumulated: open.toString(), date_in_service: "2020-01-01", date_disposed: null, dep_before: "0", dep_year: close.minus(open).toString() };
	};
	CARDS = [card(1, "104", "tangible", "131,132,135"), card(2, "127", "intangible", "133")];
	const run = (extra) => reports.finRows({}, { id: 1 }, def, P, { ...inputs, ...extra });
	if (!def.statements.some((s) => s.notes)) return run({});
	// Біологічні активи: увімкнено розділи XIV і XV, справедлива вартість — з балансу
	const first = await run({ n5: "no" });
	const bio = (i) => ["1020", "1110"].reduce((a, c) => a.plus(first.rows.find((r) => r.code === `ua_balance:${c}`).cols[i].value || 0), D(0)).toString();
	return run({ n5_agri: "yes", N5_R1415G13: bio(0), N5_R1415G17: bio(1), ...inputs });
}
let CARDS = [];
const pool = require("../controllers/db").pool;
pool.query = async (sql) => (/FROM `t_fa_assets` a WHERE/.test(sql) ? [CARDS] : /accounting_ledgers/.test(sql) ? [[{ id: 1 }]] : [[]]);

test("фінзвітність у тисячах: підсумки з округлених рядків, показники форм збігаються", async () => {
	for (const method of ["direct", "indirect"])
		for (let s = 1; s <= 8; s++) {
			const out = await rowsOf(FULL(), ledger(s), { cf_method: method });
			assert.deepEqual(out.checks.filter((c) => !c.ok), [], `${method} ${s}`);
			const v = (form, code, i) => D(out.rows.find((r) => r.code === `${form}:${code}`).cols[i].value || 0);
			for (const i of [0, 1]) {
				assert.equal(v("ua_balance", "1300", i).toString(), v("ua_balance", "1900", i).toString());
				assert.equal(v("ua_balance", "1000", i).toString(), v("ua_balance", "1001", i).minus(v("ua_balance", "1002", i)).toString());
			}
			// Власний капітал: графа 10 рядків 4000 і 4300 — рядок 1495 балансу; графа 7 рядка 4100 — форма № 2
			assert.equal(v("ua_equity", "4000", 7).toString(), v("ua_balance", "1495", 0).toString());
			assert.equal(v("ua_equity", "4300", 7).toString(), v("ua_balance", "1495", 1).toString());
			assert.equal(v("ua_equity", "4100", 4).toString(), v("ua_pl", "2350", 0).minus(v("ua_pl", "2355", 0)).toString());
			const cf = method === "direct" ? "ua_cashflow" : "ua_cashflow_ind";
			const cash = (code) => (method === "direct" ? v(cf, code, 0) : v(cf, code, 0).minus(v(cf, code, 1)));
			assert.equal(cash("3415").toString(), v("ua_balance", "1165", 1).toString(), `${method} ${s}`);
		}
});

const org = { id: 1, edrpou: "12345678", rnokpp: "", name: "ТОВ Тест", name_full: "ТОВ \"Тест & Ко\"" };
const cards = require("../../../controllers/organizations/organizations");
cards.seller = async () => ({ address: "Київ, вул. Тестова, 1", phone: "+380 (44) 123-45-67" });
cards.get = async () => ({ legal_form: "240", activities: [{ code: "47.91", name: "Роздрібна торгівля", is_main: true, date_to: null }] });
cards.responsiblesOn = async () => ({ director: { name: "Іваненко І. І." }, chief_accountant: { name: "Петренко П. П." } });

test("XML фінзвітності: форми окремими документами, порядок полів і формат сум за схемою ДПС", async () => {
	const code = (b64) => Buffer.from(b64, "base64").toString("latin1");
	for (const [def, method, docs] of [["fin_full", "direct", ["J0900108", "J0900207", "J0900904", "J0901005", "J0901301"]], ["fin_full", "indirect", ["J0900108", "J0900207", "J0901602", "J0901005", "J0901301"]], ["fin_small", "", ["J0901107"]], ["fin_micro", "", ["J0901205"]]]) {
		const inputs = { cf_method: method, h_koatuu: "8000000000", h_staff: "12" };
		const out = await rowsOf(reports.defOf(def), ledger(3), inputs);
		const { files } = await reports.exportFin(org, { id: 1, rows: out.rows, inputs, doc_stan: 1 }, P, "2650", {});
		assert.deepEqual(files.map((f) => f.file.slice(14, 22)), docs);
		assert.equal(files[0].file.length, 47, "довжина назви файлу за форматом ДПС");
		for (const f of files) {
			const xml = code(f.b64);
			const order = schema.formOf(f.file.slice(14, 22)).fields.map((x) => x[0]);
			const tags = [...xml.slice(xml.indexOf("<DECLARBODY>") + 12).matchAll(/<([A-Z0-9_]+)>/g)].map((m) => order.indexOf(m[1]));
			assert.ok(tags.length > 8 && tags.every((n, i) => n >= 0 && (!i || n > tags[i - 1])), f.file);
			assert.match(xml, def === "fin_full" ? /<R\d{4}G\d+>-?\d+<\/R/ : /<R\d{4}G\d+>-?\d+\.\d<\/R/);
		}
	}
	await assert.rejects(reports.exportFin(org, { id: 1, rows: (await rowsOf(FULL(), ledger(3), {})).rows, inputs: {}, doc_stan: 1 }, P, "2650", {}), (e) => e.message.endsWith("e.schema") && /КОАТУУ/.test(e.vars.problems));
});

test("схема: невідоме поле, обов'язкове поле, формат, вибір одного з полів", () => {
	const b = (v) => schema.body("J0900108", v).problems.map((x) => `${x.code}:${x.field}`);
	const ok = { HFILL: "28022027", HNAME: "Т", HTIN: "12345678", HKOATUU: "8000000000", H01: "1", HPERIOD: "31 грудня", HZY: "2026", HBOS: "І" };
	assert.deepEqual(b(ok), []);
	assert.deepEqual(b({ ...ok, R9999G3: "1" }), ["unknown:R9999G3"]);
	assert.deepEqual(b({ ...ok, HBOS: "" }), ["required:HBOS"]);
	assert.deepEqual(b({ ...ok, HFILL: "31022027" }), ["format:HFILL"]);
	assert.deepEqual(b({ ...ok, H02: "1" }), ["required:H01 / H02"]);
	assert.equal(schema.body("J0901107", { ...ok, H01: "", HPERIOD1: "рік", HZY1: "2026", R1000G3: "12" }).xml.includes("<R1000G3>12.0</R1000G3>"), true);
});

const notes = require("../controllers/notes");
test("форма № 5: рух кожного рядка дає залишок, підсумки — з форм № 1 і 2, введене значення має перевагу", async () => {
	for (let s = 1; s <= 25; s++) {
		const out = await rowsOf(FULL(), ledger(s), { cf_method: "direct" });
		assert.deepEqual(out.checks.filter((c) => !c.ok), [], `книга ${s}`);
		const v = (code, g) => D(out.rows.find((r) => r.code === `n5:${code}`).cols.find((c) => c.field === `R${code}G${g}`).value);
		for (const c of ["0080", "0260"]) {
			assert.equal(v(c, 3).plus(v(c, 5)).plus(v(c, 6)).minus(v(c, 8)).plus(v(c, 12)).toString(), v(c, 14).toString());
			assert.equal(v(c, 4).plus(v(c, 7)).minus(v(c, 9)).plus(v(c, 10)).plus(v(c, 11)).plus(v(c, 13)).toString(), v(c, 15).toString());
		}
		assert.equal(v("0780", 3).plus(v("0780", 4)).minus(v("0780", 6)).minus(v("0780", 7)).toString(), v("0780", 9).toString());
		assert.equal(v("1300", 3).toString(), v("0080", 10).plus(v("0260", 10)).toString());
	}
	const data = ledger(4);
	const read = async (inputs) => {
		const out = await rowsOf(FULL(), data, { cf_method: "direct", ...inputs });
		return { out, c: (f) => out.rows.flatMap((r) => r.cols).find((x) => x.field === f) };
	};
	const a = await read({});
	const b = await read({ N5_R0390G4: "7", N5_R0261G3: " 1 200 " });
	assert.equal(b.c("R0410G4").value, D(a.c("R0410G4").value).minus(7).toString(), "залишок — у рядку інших інвестицій");
	assert.equal(b.c("R0261G3").value, "1200");
	assert.deepEqual(b.out.checks.filter((c) => !c.ok), []);
	const bad = await read({ N5_R0130G5: "1" });
	assert.ok(bad.out.checks.some((c) => !c.ok && /рядок 130/.test(c.name)));
	await assert.rejects(read({ N5_R0390G4: "x" }), /e\.amount/);
	assert.equal((await read({ n5: "no" })).out.rows.some((r) => r.doc === notes.DOC), false);
});

test("форма № 5: рух зносу за картками — введення, вибуття, малоцінні, повна амортизація, консервація", () => {
	const c = (x) => ({ kind: "tangible", account: "104", cost: "1200", salvage: "0", opening: "0", date_in_service: "2025-03-01", date_disposed: null, dep_before: "300", dep_year: "400", change_before: "0", change_year: "0", improved_year: "0", impair_before: "0", impair_year: "0", conserved: false, final_rest: false, ...x });
	const get = (cards) => {
		const r = notes.register(cards, "2026-01-01", "2026-12-31");
		const x = r.byAccount.get("104");
		assert.equal(x.open.plus(x.dep).plus(x.impair).minus(x.out).plus(x.other).toString(), x.close.toString());
		return [x.open, x.dep, x.out, x.close, r.idle, r.full].map(String);
	};
	assert.deepEqual(get([c({})]), ["300", "400", "0", "700", "0", "0"]);
	assert.deepEqual(get([c({ date_disposed: "2026-06-10", dep_year: "150" })]), ["300", "150", "450", "0", "0", "0"]);
	assert.deepEqual(get([c({ date_disposed: "2026-06-10", dep_before: "600", dep_year: "0", final_rest: true })]), ["600", "600", "1200", "0", "0", "0"]);
	assert.deepEqual(get([c({ dep_year: "900" })]), ["300", "900", "0", "1200", "0", "1200"]);
	assert.deepEqual(get([c({ conserved: true, dep_year: "0", improved_year: "100", change_year: "100" })]), ["300", "0", "0", "300", "1000", "0"]);
	assert.deepEqual(get([c({ date_in_service: "2026-02-01", opening: "50", dep_before: "0" })]), ["0", "400", "0", "450", "0", "0"]);
	assert.equal(notes.register([c({ date_disposed: "2025-12-31" })], "2026-01-01", "2026-12-31").byAccount.size, 0);
});

test("форма № 5: вік боргу покупців — оплати закривають найдавніші документи", () => {
	const r = notes.ageShares([[{ amount: "100", date: "2023-01-10" }, { amount: "200", date: "2025-09-01" }, { amount: "-100", date: "2026-02-01" }], [{ amount: "200", date: "2026-11-01" }]], "2026-12-31");
	assert.deepEqual([r.m12, r.m18, r.m36, r.over].map(String), ["0.5", "0.5", "0", "false"]);
	assert.equal(notes.ageShares([[{ amount: "10", date: "2020-01-01" }]], "2026-12-31").over, true);
	assert.equal(notes.ageShares([], "2026-12-31").m12, "1");
});
