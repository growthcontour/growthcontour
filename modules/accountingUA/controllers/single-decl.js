"use strict";

/**
 * Декларації платника єдиного податку (наказ Мінфіну № 578 у редакції від 31.01.2025 № 57):
 *   F0103309 — ФОП 3 групи, щокварталу; F0103407 — ФОП 1–2 груп, за рік; J0103509 — юридичні особи 3 групи, щокварталу.
 * Рядки — з кодами форми; суми — з книги доходів (controllers/income.js) наростаючим підсумком. Попередній період (рядки 13 і 24
 * у ФОП, 9 і 20 у юрособи) — з останньої поданої декларації, а якщо її немає — той самий розрахунок за книгою.
 * Уточнююча декларація: рядки виправлення порівнюють нову суму з останньою поданою за цей самий період.
 * ФОП за рік: рядок 21 і додаток 1 (F0133109 / F0134107) — ЄСВ за себе за місяцями; уточнюється разом з декларацією.
 *   compute(org, code, p, inputs, ctx) → { rows, sums, form, annexes, texts, checks }; ctx: { stan, prev, filed } — звіти або null
 *   documents(x, p, head, data) → [{ form, values }] для schema.build, перший — декларація
 */
const money = require("../../../helpers/money");
const { pad, monthEnd, httpErr } = require("./db");
const fop = require("./fop");
const income = require("./income");
const { sumsOf } = require("./decl-sums");
const { personName } = require("./xml");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const isFop = (org) => (org.entity_type ? org.entity_type === "sole_proprietor" : !org.edrpou);
const formOf = (org, code) => (code === "single12" ? "F0103407" : isFop(org) ? "F0103309" : "J0103509");
const MARK = { 1: "H1KV", 2: "HHY", 3: "H3KV", 4: "HY" };
const mpz = require("./mpz");
const INPUTS = { F: [...mpz.inputsOf("single"), "R0142G3", "R019G3", "R020G3"], J: ["R011G3", "R017G3", "R018G3"] };
const TEXTS = ["special"];
const inputCodes = () => [...INPUTS.F, ...INPUTS.J, ...TEXTS];
const SPECIAL = [["", "Звичайний період"], ["M081", "8.1 Останній період: державна реєстрація припинення"], ["M082", "8.2 Останній період: перехід на сплату інших податків"]];

const num = (inputs, code) => {
	const s = String((inputs && inputs[code]) ?? "").replace(/\s/g, "").replace(",", ".") || "0";
	if (!money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2);
};

/* ═══ Розрахунок рядків (без бази) ═══ */
/** Доходи кварталів 1…n: g1, g2 — { base, extra }, g3 — за ставкою: Map { ставка → { base, excess, noncash, other } }, mil12 — збір груп 1–2 */
function collect(quarters, n, rateOf) {
	const c = { g1: { base: D(0), extra: D(0), adv: [null, null, null, null] }, g2: { base: D(0), extra: D(0), adv: [null, null, null, null] }, g3: new Map(), mil12: D(0) };
	for (const q of quarters.slice(0, n)) {
		const g = income.GROUP[q.regime] || 0;
		const extra = ["excess", "noncash", "forbidden", "unregistered"].reduce((s, k) => s.plus(q.rates[k]), D(0));
		if (g === 1 || g === 2) {
			const t = c[`g${g}`];
			t.base = t.base.plus(q.rates.base);
			t.extra = t.extra.plus(extra);
			t.adv[q.q - 1] = D(q.single_tax).isZero() ? null : D(q.single_tax);
			c.mil12 = c.mil12.plus(q.military);
		}
		if (g === 3) {
			const r = rateOf(q.regime);
			if (!c.g3.has(r)) c.g3.set(r, { base: D(0), excess: D(0), noncash: D(0), other: D(0) });
			const t = c.g3.get(r);
			t.base = t.base.plus(q.rates.base);
			t.excess = t.excess.plus(q.rates.excess);
			t.noncash = t.noncash.plus(q.rates.noncash);
			t.other = t.other.plus(q.rates.forbidden).plus(q.rates.unregistered);
		}
	}
	return c;
}
const pct = (v, r) => D(v).times(r).div(100, 6).round(2);

/** ФОП: рядки 01–29. o: { vatRate, rate, extraRate, mil, prev: { single, military }, filed, esv, stan, inputs, annual12 } */
function rowsFop(c, o) {
	const rows = [];
	const v = {};
	const add = (code, label, value, x = {}) => {
		const d = value === null ? null : D(value).round(2);
		v[code] = d || D(0);
		rows.push({ code, label, input: !!x.input, bold: !!x.bold, pay: !!x.pay, cols: [{ field: code, value: d === null ? null : d.toFixed(2) }] });
	};
	const head = (label) => rows.push({ code: `h${rows.length}`, label, header: true, cols: [] });
	const Q = ["I", "II", "III", "IV"];
	for (const [g, code, base, extra, sec] of [[1, "02", "R001G3", "R002G3", "II"], [2, "03", "R003G3", "R004G3", "III"]]) {
		const t = c[`g${g}`];
		if (t.base.isZero() && t.extra.isZero() && !t.adv.some(Boolean)) continue;
		head(`${sec}. Платники єдиного податку ${g} групи`);
		t.adv.forEach((a, i) => a && add(`R${code}G${i + 1}`, `Щомісячні авансові внески, ${Q[i]} квартал`, a));
		add(base, `${base.slice(2, 4)} Обсяг доходу згідно зі статтею 292 ПКУ`, t.base);
		add(extra, `${extra.slice(2, 4)} Обсяг доходу, що оподатковується за ставкою 15 % (п. 293.4 ПКУ)`, t.extra);
	}
	const g3 = [...c.g3.values()];
	const sum3 = (k) => g3.reduce((s, x) => s.plus(x[k]), D(0));
	const at = (r) => (c.g3.get(r) ? c.g3.get(r).base : D(0));
	const only12 = o.annual12 && !c.g3.size;
	if (!only12) {
		head("IV. Платники єдиного податку третьої групи");
		add("R005G3", `05 Обсяг доходу за ставкою ${o.vatRate} %`, at(o.vatRate));
		add("R006G3", `06 Обсяг доходу за ставкою ${o.rate} %`, at(o.rate));
		add("R007G3", "07 Обсяг доходу за ставкою 15 % (перевищення ліміту, негрошовий розрахунок, діяльність без права на спрощену систему)", sum3("excess").plus(sum3("noncash")).plus(sum3("other")));
	}
	const land = o.annual && o.plots ? mpz.section("single", o.plots, (k) => num(o.inputs, k)) : null;
	if (land) rows.push(...land.rows);
	const g = (k) => v[k] || D(0);
	head("V. Визначення податкових зобов'язань по єдиному податку");
	add("R008G3", "08 Загальна сума доходу за звітний період (01 + 02 + 03 + 04 + 05 + 06 + 07)", ["R001G3", "R002G3", "R003G3", "R004G3", "R005G3", "R006G3", "R007G3"].reduce((s, k) => s.plus(g(k)), D(0)), { bold: true });
	add("R009G3", "09 Сума податку за ставкою 15 % ((02 + 04 + 07) × 15 %)", pct(g("R002G3").plus(g("R004G3")).plus(g("R007G3")), o.extraRate));
	if (!only12) {
		add("R010G3", `10 Сума податку за ставкою ${o.vatRate} % (05 × ${o.vatRate} %)`, pct(g("R005G3"), o.vatRate));
		add("R011G3", `11 Сума податку за ставкою ${o.rate} % (06 × ${o.rate} %)`, pct(g("R006G3"), o.rate));
	}
	add("R012G3", "12 Нараховано всього за звітний період (09 + 10 + 11)", g("R009G3").plus(g("R010G3")).plus(g("R011G3")));
	add("R013G3", "13 Нараховано за попередній звітний період (рядок 12 попередньої декларації)", o.prev.single);
	add("R0141G3", "14.1 Сума єдиного податку за підсумками звітного періоду (12 - 13)", g("R012G3").minus(g("R013G3")));
	if (o.annual) add("R0142G3", "14.2 Позитивна різниця мінімального податкового зобов'язання (додаток 2, рядок 04) — для землі сільськогосподарського призначення", land ? land.diff : num(o.inputs, "R0142G3"), { input: !land });
	add("R014G3", "14 Єдиний податок до сплати за підсумками звітного періоду (14.1 + 14.2)", g("R0141G3").plus(g("R0142G3")), { bold: true, pay: o.stan !== 3 });
	if (o.stan === 3) {
		head("VI. Виправлення самостійно виявлених помилок: єдиний податок");
		add("R015G3", "15 Сума єдиного податку за даними декларації, що уточнюється (рядок 14)", o.filed.single);
		add("R016G3", "16 Уточнена сума податкових зобов'язань", g("R014G3"));
		const d = g("R016G3").minus(g("R015G3"));
		add("R017G3", "17 Збільшення суми до сплати (16 - 15)", d.sign() > 0 ? d : 0, { bold: true, pay: true });
		add("R018G3", "18 Зменшення суми до сплати (15 - 16)", d.sign() < 0 ? d.neg() : 0);
		add("R019G3", "19 Штраф, нарахований самостійно", num(o.inputs, "R019G3"), { input: true });
		add("R020G3", "20 Пеня, нарахована самостійно", num(o.inputs, "R020G3"), { input: true });
	}
	if (o.annual) {
		head("VII. Єдиний внесок");
		add("R021G3", "21 Сума єдиного внеску за звітний період (додаток 1)", o.esv);
	}
	head("VIII. Визначення податкових зобов'язань по військовому збору");
	if (o.annual12 || !c.mil12.isZero()) add("R022G3", "22 Військовий збір платників 1 і 2 груп (10 % мінімальної заробітної плати за місяць)", c.mil12);
	if (!only12) {
		add("R023G3", `23 Військовий збір платників 3 групи ((05 + 06 + 07) × ${o.mil} %)`, pct(g("R005G3").plus(g("R006G3")).plus(g("R007G3")), o.mil));
		add("R024G3", "24 Нараховано за попередній звітний період (рядок 23 попередньої декларації)", o.prev.military);
		add("R025G3", "25 Військовий збір до сплати за підсумками звітного періоду (23 - 24)", g("R023G3").minus(g("R024G3")), { bold: true, pay: o.stan !== 3 });
		if (o.stan === 3) {
			add("R026G3", "26 Військовий збір за даними декларації, що уточнюється (рядок 25)", o.filed.military);
			add("R027G3", "27 Уточнена сума військового збору", g("R025G3"));
			const d = g("R027G3").minus(g("R026G3"));
			add("R028G3", "28 Збільшення суми до сплати (27 - 26)", d.sign() > 0 ? d : 0, { bold: true, pay: true });
			add("R029G3", "29 Зменшення суми до сплати (26 - 27)", d.sign() < 0 ? d.neg() : 0);
		}
	}
	return { land, rows, sums: sums({ income: g("R008G3"), accrued: g("R012G3"), single: g("R014G3"), military_accrued: g("R023G3"), military: g("R025G3"), esv: g("R021G3") }) };
}

/** Юрособа 3 групи: рядки 1–25; графа 3 — ставка 3 %, графа 4 — 5 % */
function rowsLegal(c, o) {
	const rows = [];
	const v = {};
	const used = [[o.vatRate, 3], [o.rate, 4]].filter(([r]) => c.g3.has(r));
	const cols = used.length ? used : [[o.rate, 4]];
	const put = (n, col, label, value, x = {}) => {
		const field = `R${pad3(n)}G${col}`;
		const d = D(value).round(2);
		v[field] = d;
		rows.push({ code: field, label, input: !!x.input, bold: !!x.bold, pay: !!x.pay, cols: [{ field, value: d.toFixed(2) }] });
	};
	/** Рядок за графами: коли ставок дві — окремим рядком для кожної */
	const add = (n, label, fn, x = {}) => cols.forEach(([r, col]) => put(n, col, `${n} ${label}${cols.length > 1 ? ` — ставка ${r} %` : ""}`, fn(col, r), x));
	const g = (n, col) => v[`R${pad3(n)}G${col}`] || D(0);
	const head = (label) => rows.push({ code: `h${rows.length}`, label, header: true, cols: [] });
	const t = (r) => c.g3.get(r) || { base: D(0), excess: D(0), noncash: D(0), other: D(0) };
	// Попередні суми стосуються ставки, що діяла тоді; у разі зміни ставки — за розрахунком кожної графи
	const before = (k, r) => (o.prevBy && o.prevBy[r] ? o.prevBy[r][k] : D(0));
	head("II. Дохід, що підлягає оподаткуванню");
	add(1, "Сума доходу за звітний період", (x, r) => t(r).base);
	add(2, "Дохід понад обсяг, визначений пп. 3 п. 291.4 ПКУ", (x, r) => t(r).excess);
	add(3, "Дохід, отриманий за негрошового розрахунку (п. 291.6 ПКУ)", (x, r) => t(r).noncash);
	add(4, "Дохід від діяльності, що не дає права на спрощену систему", (x, r) => t(r).other);
	add(5, "Загальна сума доходу (1 + 2 + 3 + 4)", (x) => g(1, x).plus(g(2, x)).plus(g(3, x)).plus(g(4, x)), { bold: true });
	head("III. Розрахунок єдиного податку");
	add(6, "Сума єдиного податку (1 × ставка)", (x, r) => pct(g(1, x), r));
	add(7, "Сума податку за подвійною ставкою ((2 + 3 + 4) × ставка × 2)", (x, r) => pct(g(2, x).plus(g(3, x)).plus(g(4, x)), D(r).times(2)));
	add(8, "Нараховано за звітний період (6 + 7)", (x) => g(6, x).plus(g(7, x)));
	add(9, "Нараховано за попередній звітний період", (x, r) => before("single", r));
	add(10, "Єдиний податок до сплати за звітний квартал (8 - 9)", (x) => g(8, x).minus(g(9, x)), { bold: true });
	if (o.annual) {
		// Вводиться один раз — у графу чинної ставки
		put(11, cols[cols.length - 1][1], "11 Позитивна різниця мінімального податкового зобов'язання (додаток, розділ II, рядок 4) — для землі сільськогосподарського призначення", num(o.inputs, "R011G3"), { input: true });
		rows[rows.length - 1].code = "R011G3";
	}
	add(12, "Загальна сума податку до сплати (10 + 11)", (x) => g(10, x).plus(g(11, x)), { bold: true, pay: o.stan !== 3 });
	const all = (n) => cols.reduce((s, [, x]) => s.plus(g(n, x)), D(0));
	if (o.stan === 3) {
		head("IV. Виправлення самостійно виявлених помилок");
		put(13, 3, "13 Сума єдиного податку за декларацією, що уточнюється (рядок 12)", o.filed.single);
		put(14, 3, "14 Уточнена сума податкового зобов'язання", all(12));
		const d = all(12).minus(o.filed.single);
		put(15, 3, "15 Збільшення податкового зобов'язання (14 - 13)", d.sign() > 0 ? d : 0, { bold: true, pay: true });
		put(16, 3, "16 Зменшення податкового зобов'язання (13 - 14)", d.sign() < 0 ? d.neg() : 0);
		put(17, 3, "17 Штраф 3 % суми заниження", num(o.inputs, "R017G3"), { input: true });
		put(18, 3, "18 Штраф 5 % суми заниження", num(o.inputs, "R018G3"), { input: true });
	}
	head("V. Визначення податкових зобов'язань по військовому збору");
	add(19, `Нараховано військового збору (5 × ${o.mil} %)`, (x) => pct(g(5, x), o.mil));
	add(20, "Нараховано за попередній звітний період", (x, r) => before("military", r));
	add(21, "Військовий збір до сплати за звітний період (19 - 20)", (x) => g(19, x).minus(g(20, x)), { bold: true, pay: o.stan !== 3 });
	if (o.stan === 3) {
		const x = cols[cols.length - 1][1];
		put(22, x, "22 Військовий збір за декларацією, що уточнюється (рядок 21)", o.filed.military);
		put(23, x, "23 Уточнена сума військового збору", all(21));
		const d = all(21).minus(o.filed.military);
		put(24, x, "24 Збільшення суми до сплати (23 - 22)", d.sign() > 0 ? d : 0, { bold: true, pay: true });
		put(25, x, "25 Зменшення суми до сплати (22 - 23)", d.sign() < 0 ? d.neg() : 0);
	}
	return { rows, sums: sums({ income: all(5), accrued: all(8), single: all(12), military_accrued: all(19), military: all(21) }) };
}
const pad3 = (n) => String(n).padStart(3, "0");
const sums = (o) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, D(x).toFixed(2)]));

/* ═══ Розрахунок за книгою ═══ */
/** ЄСВ за себе за місяцями року: [{ month, base, rate, amount }] — за профілями єдиного податку */
async function esvMonths(org, year) {
	const list = await fop.profiles(org.id);
	const out = [];
	for (let m = 1; m <= 12; m++) {
		const start = `${year}-${pad(m)}-01`;
		const p = list.find((x) => income.GROUP[x.regime] && x.esv_self && x.date_from <= monthEnd(start) && (!x.date_to || x.date_to >= start));
		if (!p) continue;
		const amount = (await income.monthly(p, year, m)).esv;
		out.push({ month: m, base: (await income.pv("UA_MIN_WAGE", start)) || D(0), rate: (await income.pv("UA_ESV", start)) || D(0), amount });
	}
	return out;
}
const MONTHS = ["Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень", "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень"];

async function compute(org, code, p, inputs, ctx) {
	const form = formOf(org, code);
	const legal = form.startsWith("J");
	const annual12 = code === "single12";
	const n = annual12 ? 4 : p.n;
	const profile = await fop.profileAt(org.id, p.to);
	const group = profile ? income.GROUP[profile.regime] : 0;
	const book = await income.book(org, p.year);
	const has3 = book.quarters.slice(0, n).some((q) => income.GROUP[q.regime] === 3);
	if (annual12 && (!isFop(org) || ![1, 2].includes(group))) throw httpErr(400, "modules.accountingUA.e.no_group12");
	if (!annual12 && !has3) throw httpErr(400, "modules.accountingUA.e.no_group3");
	const str = async (c, d) => ((await income.pv(c, d)) || D(0)).toString();
	const vatRate = await str("UA_SINGLE_TAX_G3_VAT", p.to);
	const rate = await str("UA_SINGLE_TAX_G3", p.to);
	const rateOf = (regime) => (regime === "single_3_vat" ? vatRate : rate);
	const base = { vatRate, rate, extraRate: await str("UA_SINGLE_TAX_EXTRA", p.to), mil: await str("UA_MIL_LEVY_FOP_G3", p.to), inputs, annual12, annual: n === 4 };
	const zero = { single: "0", military: "0" };
	const run = legal ? rowsLegal : rowsFop;

	let prev = zero;
	let prevBy = null;
	// Перехід з 3 групи на 1–2: у річній декларації попередній період — останній квартал на 3 групі
	const before = annual12 ? book.quarters.reduce((x, q) => (income.GROUP[q.regime] === 3 ? q.q : x), 0) : n - 1;
	if (before > 0) {
		const c = collect(book.quarters, before, rateOf);
		const own = run(c, { ...base, annual: false, annual12: false, stan: 1, prev: zero, filed: zero, inputs: {} }).sums;
		const filed = ctx.prev ? sumsOf("single3", ctx.prev) : null;
		prev = filed && filed.accrued !== undefined ? { single: filed.accrued, military: filed.military_accrued } : { single: own.accrued, military: own.military_accrued };
		if (legal) {
			prevBy = {};
			for (const [r, t] of c.g3) prevBy[r] = { single: pct(t.base, r).plus(pct(t.excess.plus(t.noncash).plus(t.other), D(r).times(2))), military: pct(t.base.plus(t.excess).plus(t.noncash).plus(t.other), base.mil) };
			// Подана декларація з однією ставкою важить більше за перерахунок книги
			if (c.g3.size === 1) prevBy[[...c.g3.keys()][0]] = { single: D(prev.single), military: D(prev.military) };
		}
	}
	const filed = ctx.stan === 3 && ctx.filed ? sumsOf(code, ctx.filed) : zero;
	const esv = !legal && base.annual ? await esvMonths(org, p.year) : [];
	const esvSum = esv.reduce((s, x) => s.plus(x.amount), D(0));
	const { land, ...out } = run(collect(book.quarters, n, rateOf), { ...base, plots: legal ? null : ctx.plots, stan: ctx.stan, prev, prevBy, filed, esv: esvSum });
	const year = [`${p.year}-01-01`, `${p.year}-12-31`];
	const own = esv.length ? (await fop.profiles(org.id)).filter((x) => income.GROUP[x.regime] && x.date_from <= year[1] && (!x.date_to || x.date_to >= year[0])) : [];
	const esvPeriod = own.length ? [own.reduce((a, x) => (x.date_from < a ? x.date_from : a), year[1]), own.some((x) => !x.date_to || x.date_to > year[1]) ? year[1] : own.reduce((a, x) => (x.date_to > a ? x.date_to : a), year[0])] : null;
	if (esvPeriod && esvPeriod[0] < year[0]) esvPeriod[0] = year[0];
	const months = [];
	if (!legal && (annual12 || !collect(book.quarters, n, rateOf).mil12.isZero())) {
		const list = await fop.profiles(org.id);
		for (let m = 1; m <= n * 3; m++) {
			const start = `${p.year}-${pad(m)}-01`;
			if (list.some((x) => [1, 2].includes(income.GROUP[x.regime]) && x.date_from <= monthEnd(start) && (!x.date_to || x.date_to >= start))) months.push(m);
		}
	}
	return {
		...out, form, checks: land ? [land.check] : [], marks: { mpz: land ? land.values : null, months, employees: profile && profile.employees ? Number(profile.employees) : 0, esv: esv.map((x) => ({ month: x.month, base: x.base.toFixed(2), rate: x.rate.toFixed(2), amount: x.amount.toFixed(2) })), esv_period: esvPeriod, esv_filed: filed.esv === undefined ? null : filed.esv },
		texts: legal ? [] : [{ code: "special", label: "Особлива відмітка", options: annual12 ? SPECIAL.filter(([k]) => k !== "M082") : SPECIAL, value: SPECIAL.some(([k]) => k === inputs.special) ? inputs.special : "" }],
		annexes: [...(land ? [land.annex] : []), ...(esv.length
			? [{
				key: "esv", title: "Додаток 1. Відомості про суми нарахованого доходу і єдиного внеску",
				tables: [{
					title: `Єдиний внесок за себе за ${p.year} рік`, cols: [{ h: "Місяць" }, { h: "Самостійно визначена сума доходу, грн", f: "m2" }, { h: "Ставка, %" }, { h: "Сума єдиного внеску, грн", f: "m2" }],
					rows: esv.map((x) => [MONTHS[x.month - 1], x.base.toFixed(2), x.rate.toString(), x.amount.toFixed(2)]), totals: [{ label: "Усього", value: esvSum.toFixed(2) }],
				}],
			}]
			: [])],
	};
}

/* ═══ XML ═══ */
/** Поля форми: h — { name, tin, kveds: [{ code, name }], address, phone, email, authority, signer, accountant, date } */
function values(x, p, h, data) {
	const legal = x.form.startsWith("J");
	const n = p.n || 4;
	const v = { [["", "HZ", "HZN", "HZU"][x.doc_stan]]: "1", [MARK[n]]: "1", HZY: String(p.year), HNAME: h.name, HTIN: h.tin, HLOC: h.address, HSTI: h.authority, HFILL: h.date, HBOS: h.signer.name };
	if (x.doc_stan === 3) (v[`${MARK[n]}P`] = "1"), (v.HZYP = String(p.year));
	if (/^[^@]+@[^@]+$/.test(h.email || "")) v.HEMAIL = h.email;
	const phone = String(h.phone || "").replace(/[^0-9 ()\-+.,;]/g, "");
	if (phone.length >= 4) v.HTEL = phone;
	for (const r of x.rows) for (const c of r.cols) if (c.field && c.value !== null && !D(c.value).isZero()) v[c.field] = c.value;
	if (legal) {
		// Порядковий номер декларації за рік
		v.HNY = String(h.number || 1);
		v.HKVED = (h.kveds[0] || {}).code;
		v.HKBOS = h.signer.code;
		if (h.accountant && h.accountant.name && h.accountant.code) (v.HBUH = h.accountant.name), (v.HKBUH = h.accountant.code);
		return v;
	}
	const marks = data.marks || {};
	v.HNACTL = String(marks.employees || 0);
	v.T1RXXXXG1S = h.kveds.map((k) => k.code);
	v.T1RXXXXG2S = h.kveds.map((k) => k.name);
	for (const m of marks.months || []) v[`R08G${m}`] = "1";
	const special = (x.texts || []).find((t) => t.code === "special");
	if (special && special.value) v[special.value] = "1";
	return v;
}
/** Додаток 1: єдиний внесок за себе */
function esvValues(x, p, h, marks) {
	const dmy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;
	const special = ((x.texts || []).find((t) => t.code === "special") || {}).value;
	const v = { [["", "HZ", "HZN", "HZU"][x.doc_stan]]: "1", HY: "1", HZY: String(p.year), HTIN: h.tin, HNAME: h.name, HKVED: (h.kveds[0] || {}).code, R08G1D: dmy(marks.esv_period[0]), R08G2D: dmy(marks.esv_period[1]), R081G1: "6", HBOS: h.signer.name };
	if (special) v[special === "M081" ? "H01" : "H03"] = "1";
	for (const m of marks.esv) Object.assign(v, { [`R09${m.month}G2`]: m.base, [`R09${m.month}G3`]: m.rate, [`R09${m.month}G4`]: m.amount });
	const sum = (k) => marks.esv.reduce((s, m) => s.plus(m[k]), D(0));
	Object.assign(v, { R09G2: sum("base").toFixed(2), R09G4: sum("amount").toFixed(2) });
	if (x.doc_stan === 3) {
		Object.assign(v, { HYP: "1", HZYP: String(p.year) });
		if (marks.esv_filed !== null) {
			const d = sum("amount").minus(marks.esv_filed);
			Object.assign(v, { R0101G3: D(marks.esv_filed).toFixed(2), R0102G3: sum("amount").toFixed(2) });
			if (d.sign() > 0) v.R0103G3 = d.toFixed(2);
			if (d.sign() < 0) v.R0104G3 = d.neg().toFixed(2);
		}
	}
	return v;
}
const ESV_FORM = { F0103309: "F0133109", F0103407: "F0134107" };
function documents(x, p, h, data) {
	const head = x.form.startsWith("F") ? { ...h, name: personName(h.name) } : h;
	const out = [{ form: x.form, values: values(x, p, head, data) }];
	const marks = data.marks || {};
	if (ESV_FORM[x.form] && marks.esv && marks.esv.length) {
		out[0].values.HD1 = "1";
		out.push({ form: ESV_FORM[x.form], values: esvValues(x, p, head, marks) });
	}
	if (mpz.FOP.single.form[x.form] && marks.mpz) {
		out[0].values.HD2 = "1";
		out.push({ form: mpz.FOP.single.form[x.form], values: { HZY: String(p.year), ...marks.mpz, HBOS: h.signer.name } });
	}
	return out;
}

module.exports = { inputCodes, formOf, isFop, compute, documents, _test: { collect, rowsFop, rowsLegal } };
