"use strict";

/**
 * Податкова декларація про майновий стан і доходи ФОП на загальній системі (наказ Мінфіну № 859): F0100215 з додатками
 * Ф2 (F0121415) і ЄСВ1 (F0121915), за рік; Ф1, Ф4 і КІК — controllers/general-annex.js, МПЗ — controllers/mpz.js.
 * Доходи, витрати, амортизація і єдиний внесок — з книги (controllers/general.js), дохід на єдиному податку того самого року —
 * з книги доходів. Інші доходи громадянина (зарплата, оренда, спадщина), майно й адреса вводяться у звіті.
 * Уточнююча декларація порівнює суми розділу V з останньою поданою (рядки 23–27).
 *   rowsOf(o) — чистий розрахунок: { rows, sums, main, f2 }; compute(org, p, inputs, ctx); documents(...) — поля XML.
 */
const money = require("../../../helpers/money");
const { httpErr, pad } = require("./db");
const { lines } = require("./vatdecl");
const { personName } = require("./xml");
const { sumsOf } = require("./decl-sums");
const fop = require("./fop");
const income = require("./income");
const general = require("./general");
const annex = require("./general-annex");
const mpz = require("./mpz");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const pos = (v) => money.max(v, D(0));
const FORMS = { main: "F0100215", f2: "F0121415", esv: "F0121915" };
const INPUTS = [...mpz.inputsOf("general"), "R015G3", "F1.LOSS", "F1.PIT", "F1.MIL", "F4.PIT", "F4.MIL", "R0113G3", "R018G3", "R026G2", "R026G6", "R026G5", "R027G6", "R027G4", "R027G5"];
const ADDRESS = [["a_reg", "Область"], ["a_raj", "Район"], ["a_city", "Місто (селище, село)"], ["a_street", "Вулиця"], ["a_build", "Будинок"], ["a_corp", "Корпус"], ["a_apt", "Квартира"]];
const ADDRESS_FIELDS = { a_reg: "HREG", a_raj: "HRAJ", a_city: "HCITY", a_street: "HSTREET", a_build: "HBUILD", a_corp: "HCORP", a_apt: "HAPT" };
const TEXTS = ["status", "other_income", "invest", "sale", "cfc", "property", "doc_number"];
const inputCodes = () => [...INPUTS, ...TEXTS, ...ADDRESS.map(([k]) => k)];
/** Рядки розділу ІІ, які можна ввести: код → поле; підрядки не додаються до підсумку */
const OTHER = { "10.1": "R0101", "10.2": "R0102", "10.3": "R0103", "10.4": "R0104", "10.5": "R0105", "10.6": "R0106", "10.6.1": "R01061", "10.7": "R0107", "10.8": "R0108", "10.9": "R0109", "10.10": "R01010", "10.13": "R01013", "10.13.1": "R010131", "10.14": "R01014", "10.15": "R01015" };
const NO_AGENT = ["10.6.1", "10.10", "10.14", "10.15"]; // граф 4 і 5 немає
const ANNEX = { "10.5": "Ф4", "10.8": "Ф1", "10.14": "КІК" };
const ANNEX_NAME = { "10.5": "Дохід від продажу майна (додаток Ф4)", "10.8": "Інвестиційний прибуток (додаток Ф1)", "10.14": "Частка прибутку контрольованих іноземних компаній (додаток КІК)" };
const isNum = (v) => money.isNumeric(String(v));

function num(inputs, code) {
	const s = String((inputs && inputs[code]) ?? "").replace(/\s/g, "").replace(",", ".") || "0";
	if (!money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2);
}
/** Рядки "10.6 | дохід | утримано ПДФО | утримано ВЗ | ПДФО до сплати | ВЗ до сплати | країна" → { rows, bad } */
function otherIncome(text) {
	const rows = new Map();
	const bad = [];
	for (const l of lines(text)) {
		const v = [1, 2, 3, 4, 5].map((i) => l[i] || "0");
		if (!OTHER[l[0]] || rows.has(l[0]) || !v.every(isNum) || (NO_AGENT.includes(l[0]) && !(D(v[1]).isZero() && D(v[2]).isZero()))) bad.push(l[0] || "?");
		else rows.set(l[0], { values: v.map((x) => D(x).round(2)), note: l[6] || "" });
	}
	return { rows, bad };
}
/** Майно: "категорія | адреса або марка | рік | площа | частка | х (здано в оренду)" */
function propertyOf(text) {
	const rows = [];
	const bad = [];
	lines(text).forEach((l, i) => {
		const ok = /^([1-9]|1[0-3])$/.test(l[0]) && l[1] && (!l[2] || /^(18|19|20)\d{2}$/.test(l[2])) && [l[3], l[4]].every((x) => !x || isNum(x));
		if (ok) rows.push({ category: l[0], place: l[1], year: l[2] || "", area: l[3] ? D(l[3]).toFixed(4) : "", share: l[4] ? D(l[4]).toFixed(4) : "", rent: l[5] ? "1" : "" });
		else bad.push(String(i + 1));
	});
	return { rows, bad };
}

/**
 * o: { t (підсумок книги: income, cost, net, pit, mil — рядки), paid: { pit, mil }, single, esv, assets, inputs, other, stan, filed, rates }
 */
function rowsOf(o) {
	const rows = [];
	const head = (label) => rows.push({ code: `h${rows.length}`, label, header: true, cols: [] });
	const add = (code, label, value, x = {}) => rows.push({ code, label, input: !!x.input, bold: !!x.bold, pay: !!x.pay, cols: [{ field: null, value: D(value).toFixed(2) }] });
	const main = {};
	const f2 = {};
	const { t } = o;
	const taxes = D(t.cost.taxes).plus(t.cost.other);

	head("Додаток Ф2. Доходи від підприємницької діяльності");
	const section = [["G4", "4 Сума одержаного доходу", t.income], ["G5", "5 Вартість придбаних товарно-матеріальних цінностей, реалізованих або використаних у виробництві", t.cost.goods], ["G6", "6 Витрати на оплату праці та нарахування на заробітну плату", t.cost.wages], ["G7", "7 Інші витрати, зокрема податки, збори, єдиний внесок, ліцензії та дозволи", taxes], ["G8", "8 Амортизаційні відрахування", t.cost.depreciation], ["G9", "9 Сума чистого оподатковуваного доходу (4 - 5 - 6 - 7 - 8)", t.net]];
	for (const [g, label, v] of section) {
		f2[`R01${g}`] = D(v).toFixed(2);
		add(`F2.${g}`, label, v, { bold: g === "G9" });
	}
	const put = (field, label, v, x) => {
		f2[field] = D(v).toFixed(2);
		add(`F2.${field}`, label, v, x);
	};
	const pitDue = D(t.pit).minus(o.paid.pit);
	const milDue = D(t.mil).minus(o.paid.mil);
	put("R011G3", `1.1 Податок на доходи фізичних осіб за рік (графа 9 × ${o.rates.pit} %)`, t.pit);
	put("R012G3", "1.2 Податок, самостійно нарахований і сплачений протягом року (авансові платежі)", o.paid.pit);
	put("R014G3", "1.4 Податок на доходи фізичних осіб до сплати за результатами року (1.1 - 1.2)", pos(pitDue), { bold: true });
	put("R021G3", `2.1 Військовий збір за рік (графа 9 × ${o.rates.mil} %)`, t.mil);
	put("R022G3", "2.2 Військовий збір, самостійно нарахований і сплачений протягом року", o.paid.mil);
	put("R023G3", "2.3 Військовий збір до сплати за результатами року (2.1 - 2.2)", pos(milDue), { bold: true });

	const inp = (code, label, v) => add(code, label, v, { input: true });
	const { f1, f4, cfc } = o.annex || {};
	if (f1) {
		head("Додаток Ф1. Операції з інвестиційними активами");
		add("F1.1", "1 Фінансовий результат операцій звітного року", f1.values.R001G6);
		inp("F1.LOSS", "2 Від'ємний фінансовий результат попереднього року", f1.values.R002G6);
		add("F1.31", "3.1 Інвестиційний прибуток", f1.values.R031G6, { bold: true });
		add("F1.32", "3.2 Інвестиційний збиток, переноситься на наступний рік", f1.values.R032G6);
		add("F1.4", `4 Податок на доходи фізичних осіб (3.1 × ${o.rates.pit} %)`, f1.values.R004G6);
		inp("F1.PIT", "4.1 Утримано податковим агентом", f1.values.R041G6);
		add("F1.42", "4.2 Податок до сплати самостійно", f1.values.R042G6, { bold: true });
		add("F1.5", `5 Військовий збір (3.1 × ${o.rates.mil} %)`, f1.values.R005G6);
		inp("F1.MIL", "5.1 Утримано податковим агентом", f1.values.R051G6);
		add("F1.52", "5.2 Військовий збір до сплати самостійно", f1.values.R052G6, { bold: true });
	}
	if (f4) {
		head("Додаток Ф4. Продаж нерухомого й рухомого майна");
		add("F4.3", "3 Дохід, що не підлягає оподаткуванню", f4.values.R03G3);
		add("F4.4", "4 Загальний дохід, що підлягає оподаткуванню (графи 5 і 10)", f4.values.R04G3, { bold: true });
		add("F4.5", "5 Податок на доходи фізичних осіб", f4.values.R05G3);
		inp("F4.PIT", "5.1 Утримано податковим агентом або сплачено до нотаріального посвідчення", f4.values.R051G3);
		add("F4.52", "5.2 Податок до сплати самостійно", f4.values.R052G3, { bold: true });
		add("F4.6", "6 Військовий збір", f4.values.R06G3);
		inp("F4.MIL", "6.1 Утримано податковим агентом або сплачено до нотаріального посвідчення", f4.values.R061G3);
		add("F4.62", "6.2 Військовий збір до сплати самостійно", f4.values.R062G3, { bold: true });
	}

	const land = o.plots ? mpz.section("general", o.plots, (k) => num(o.inputs, k)) : null;
	if (land) rows.push(...land.rows);

	head("Декларація. ІІ–ІV. Доходи");
	const total = [D(0), D(0), D(0), D(0), D(0)];
	const line = (prefix, values, sum) =>
		values.forEach((v, i) => {
			if (!v.isZero()) main[`${prefix}G${i + 3}`] = v.toFixed(2);
			if (sum) total[i] = total[i].plus(v);
		});
	const other = new Map(o.other);
	for (const [code, a] of [["10.5", f4], ["10.8", f1], ["10.14", cfc]]) if (a) other.set(code, { values: a.line, note: "" });
	for (const [code, r] of other) {
		line(OTHER[code], r.values, code.split(".").length === 2);
		add(`O${code}`, ANNEX_NAME[code] && { "10.5": f4, "10.8": f1, "10.14": cfc }[code] ? `${code} ${ANNEX_NAME[code]}` : `${code} Інші доходи громадянина: рядок ${code} декларації`, r.values[0]);
		if (code === "10.10" && r.note) main.R01010G2S = r.note;
	}
	line("R01011", [pos(D(t.net)), D(0), D(0), pos(pitDue), pos(milDue)], true);
	add("R01011G3", "10.11 Чистий оподатковуваний дохід від господарської діяльності (додаток Ф2)", pos(D(t.net)));
	total.forEach((v, i) => (main[`R010G${i + 3}`] = v.toFixed(2)));
	add("R010G3", "10 Загальна сума доходів, які включаються до річного оподатковуваного доходу", total[0], { bold: true });
	const free = num(o.inputs, "R0113G3");
	const sold = D(f4 ? f4.free : 0);
	const out = D(o.single).plus(free).plus(sold);
	add("R0111G3", "11.1 Доходи від господарської діяльності на спрощеній системі", o.single);
	if (f4) add("R0112G3", "11.2 Дохід від продажу майна, що не підлягає оподаткуванню (додаток Ф4)", sold);
	add("R0113G3", "11.3 Інші доходи, що не підлягають оподаткуванню", free, { input: true });
	add("R012G3", "12 Загальна сума річного доходу (10 + 11)", total[0].plus(out), { bold: true });
	Object.assign(main, { R0111G3: D(o.single).toFixed(2), R0113G3: free.toFixed(2), R011G3: out.toFixed(2), R012G3: total[0].plus(out).toFixed(2) });

	if (f4) main.R0112G3 = sold.toFixed(2);

	head("V. Податкові зобов'язання");
	const abroad = num(o.inputs, "R018G3");
	const pit = pos(total[3].minus(abroad));
	const fix = o.stan === 3;
	add("R013G3", "13 Загальна сума податкових зобов'язань з податку на доходи фізичних осіб", total[3]);
	if (land) {
		const there = num(o.inputs, "R015G3");
		add("R014G3", "14 Позитивна різниця мінімального податкового зобов'язання (додаток МПЗ)", land.diff);
		add("R015G3", "15 З неї сплачується за місцем ділянки, що не збігається з податковою адресою", there, { input: true });
		add("R0203G3", "20.3 ПДФО у вигляді мінімального податкового зобов'язання до сплати (14 - 15)", pos(land.diff.minus(there)), { bold: true, pay: !fix });
		Object.assign(main, { R014G3: land.diff.toFixed(2), R015G3: there.toFixed(2), R0203G3: pos(land.diff.minus(there)).toFixed(2) });
	}
	add("R018G3", "18 Податки, сплачені за кордоном, на які зменшується річний податок (не більше рядка 13)", abroad, { input: true });
	add("R0201G3", "20.1 Податок на доходи фізичних осіб, що підлягає сплаті (13 - 18)", pit, { bold: true, pay: !fix });
	add("R0211G3", "21.1 Військовий збір, що підлягає сплаті", total[4], { bold: true, pay: !fix });
	add("R0221G3", "22.1 Єдиний внесок, що підлягає сплаті за результатами року (додаток ЄСВ1)", o.esv, { bold: true });
	Object.assign(main, { R013G3: total[3].toFixed(2), R018G3: abroad.toFixed(2), R0201G3: pit.toFixed(2), R0211G3: total[4].toFixed(2), R0221G3: D(o.esv).toFixed(2) });
	const sums = { income: D(t.income), net: D(t.net), pit_year: D(t.pit), military_year: D(t.mil), pit: pitDue, military: milDue, pit_total: pit, military_total: total[4], esv: D(o.esv) };

	if (fix) {
		head("VI. Виправлення самостійно виявлених помилок");
		// Графи форми: G6 — ПДФО, G4 — єдиний внесок, G5 — військовий збір
		for (const [g, name, was, now] of [["G6", "податок на доходи фізичних осіб", o.filed.pit_total, sums.pit_total], ["G5", "військовий збір", o.filed.military_total, sums.military_total], ["G4", "єдиний внесок", o.filed.esv, sums.esv]]) {
			const d = D(now).minus(was || 0);
			const values = { [`R023${g}`]: D(was || 0), [`R024${g}`]: D(now), [`R0251${g}`]: pos(d), [`R0252${g}`]: pos(d.neg()) };
			add(`R023${g}`, `23 Сума за декларацією, що уточнюється: ${name}`, was || 0);
			add(`R024${g}`, `24 Уточнена сума: ${name}`, now);
			add(`R0251${g}`, `25.1 Збільшення суми: ${name}`, pos(d), { bold: true, pay: g !== "G4" });
			add(`R0252${g}`, `25.2 Зменшення суми: ${name}`, pos(d.neg()));
			for (const [k, v] of Object.entries(values)) if (!v.isZero()) main[k] = v.toFixed(2);
		}
		const rate = num(o.inputs, "R026G2");
		add("R026G2", "26 Ставка штрафу, % (3, 5, 9 або 18)", rate, { input: true });
		for (const [k, label] of [["R026G6", "26 Штраф: податок на доходи фізичних осіб"], ["R026G5", "26 Штраф: військовий збір"], ["R027G6", "27 Пеня: податок на доходи фізичних осіб"], ["R027G5", "27 Пеня: військовий збір"], ["R027G4", "27 Пеня: єдиний внесок"]]) {
			const v = num(o.inputs, k);
			add(k, label, v, { input: true });
			if (!v.isZero()) main[k] = v.toFixed(2);
		}
		if (!rate.isZero()) main.R026G2 = rate.toFixed(0);
	}
	for (const [i, a] of (o.assets || []).entries()) if (a) Object.assign(f2, { [`R022${i + 1}G3`]: a.opening, [`R022${i + 1}G4`]: a.closing, [`R022${i + 1}G5`]: a.depreciation });
	if ((o.assets || []).some(Boolean)) f2.R022G5 = o.assets.reduce((s, a) => s.plus(a ? a.depreciation : 0), D(0)).toFixed(2);
	return { land, rows, main, f2, sums: Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.toFixed(2)])) };
}

const MONTHS = ["Січень", "Лютий", "Березень", "Квітень", "Травень", "Червень", "Липень", "Серпень", "Вересень", "Жовтень", "Листопад", "Грудень"];
const GROUPS = ["1 Поліпшення земель", "2 Будівлі, споруди, передавальні пристрої", "3 Інші основні засоби", "4 Нематеріальні активи"];

async function compute(org, p, inputs, ctx) {
	const b = await general.book(org, p.year);
	if (!b.active) throw httpErr(400, "modules.accountingUA.e.no_general");
	const paid = await general.paidAdvances(org, p.year);
	const pv = async (c) => ((await income.pv(c, p.to)) || D(0)).toString();
	const other = otherIncome(inputs.other_income);
	const property = propertyOf(inputs.property);
	const [invest, sale, cfcs] = [annex.investOf(inputs.invest), annex.saleOf(inputs.sale), annex.cfcOf(inputs.cfc)];
	const rates = { pit: await pv("UA_PIT"), mil: await pv("UA_MIL_LEVY"), low: await pv("UA_PIT_DIVIDENDS"), other: await pv("UA_PIT_DIVIDENDS_OTHER") };
	// Збиток минулого року — з поданої декларації, доки його не введено
	const before = String(inputs["F1.LOSS"] ?? "").trim() ? num(inputs, "F1.LOSS") : D(((ctx.prev || {}).marks || {}).invest_loss || 0);
	const ann = {
		f1: annex.f1(invest.rows, { loss: before, pit: num(inputs, "F1.PIT"), mil: num(inputs, "F1.MIL") }, rates),
		f4: annex.f4(sale.rows, { pit: num(inputs, "F4.PIT"), mil: num(inputs, "F4.MIL") }, rates),
		cfc: annex.cfc(cfcs.rows, rates),
	};
	// Рядок береться або з додатка, або введений вручну
	for (const [code, a] of [["10.5", ann.f4], ["10.8", ann.f1], ["10.14", ann.cfc]]) if (a && other.rows.delete(code)) other.bad.push(code);
	const single = (await income.book(org, p.year)).quarters.reduce((s, q) => s.plus(income.GROUP[q.regime] ? q.income : 0), D(0));
	const assets = await general.assetGroups(org, p.year, b.entries);
	const months = [];
	for (const [i, m] of b.months.entries()) {
		if (D(m.esv_base).isZero()) continue;
		months.push({ month: i + 1, net: D(m.net).sign() > 0 ? m.net : "0.00", base: m.esv_base, rate: ((await income.pv("UA_ESV", `${p.year}-${pad(i + 1)}-01`)) || D(0)).toFixed(2), amount: m.esv });
	}
	const t = { ...b.total, pit: b.total.pit, mil: b.total.mil };
	const out = rowsOf({
		t, paid: { pit: paid.pit || t.pit_advance, mil: paid.mil || t.mil_advance }, rates, annex: ann, plots: ctx.plots || null, single: single.toFixed(2), esv: b.total.esv, assets, inputs, other: other.rows,
		stan: ctx.stan, filed: ctx.stan === 3 && ctx.filed ? sumsOf("fop_general", ctx.filed) : {},
	});
	const profiles = (await fop.profiles(org.id)).filter((x) => fop.isGeneral(x.regime) && x.date_from <= p.to && (!x.date_to || x.date_to >= p.from));
	const from = profiles.reduce((s, x) => (x.date_from < s ? x.date_from : s), p.to);
	const to = profiles.some((x) => !x.date_to || x.date_to > p.to) ? p.to : profiles.reduce((s, x) => (x.date_to > s ? x.date_to : s), p.from);
	const m2 = (h) => ({ h, f: "m2" });
	const sum = (k) => months.reduce((s, x) => s.plus(x[k]), D(0)).toFixed(2);
	const annexes = [];
	if (months.length) annexes.push({ key: "esv", title: "Додаток ЄСВ1. Нарахований дохід і єдиний внесок", tables: [{ title: "", cols: [{ h: "Місяць" }, m2("Чистий дохід"), m2("Дохід, на який нараховується внесок"), { h: "Ставка, %" }, m2("Сума внеску")], rows: months.map((x) => [MONTHS[x.month - 1], x.net, x.base, x.rate, x.amount]), totals: [{ label: "Усього", value: sum("amount") }] }] });
	if (assets.some(Boolean)) annexes.push({ key: "am", title: "Додаток Ф2, розділ II. Амортизація", tables: [{ title: "", cols: [{ h: "Група" }, m2("Вартість на початок року"), m2("Вартість на кінець року"), m2("Амортизація за рік")], rows: assets.map((a, i) => a && [GROUPS[i], a.opening, a.closing, a.depreciation]).filter(Boolean), totals: [] }] });
	if (ann.cfc) annexes.push({ key: "cfc", title: "Додаток КІК. Контрольовані іноземні компанії", tables: [{ title: "", cols: [{ h: "Компанія" }, m2("Прибуток на частку"), m2("Дивіденди"), m2("Податок (4 + 5 + 6)"), m2("Сплачено за кордоном"), m2("ПДФО до сплати"), m2("Військовий збір")], rows: ann.cfc.list.map((v) => [`${v.R011G1S}, ${v.R014G1S}`, v.R01G3, D(v.R02G3).plus(v.R03G3).toFixed(2), D(v.R04G3).plus(v.R05G3).plus(v.R06G3).toFixed(2), v.R07G3, v.R08G3, v.R09G3]), totals: [] }] });
	if (out.land) annexes.push(out.land.annex);
	const text = (code, label, x = {}) => ({ code, label, ...x, value: String(inputs[code] || "") });
	const checks = [
		{ code: "other_income", ok: !other.bad.length, name: `Інші доходи: неправильні рядки ${other.bad.join(", ")}. Формат: рядок декларації | дохід | утримано податку | утримано збору | податок до сплати | збір до сплати` },
		{ code: "invest", ok: !invest.bad.length, name: `Додаток Ф1: неправильні рядки ${invest.bad.join(", ")}. Формат: вид 1–4 | актив | дохід | витрати` },
		{ code: "sale", ok: !sale.bad.length, name: `Додаток Ф4: неправильні рядки ${sale.bad.join(", ")}. Формат: н або р | назва | адреса або марка | не оподатковується | дохід за ставкою ${rates.low} % | дохід за ставкою ${rates.pit} % | витрати (лише для останнього)` },
		{ code: "cfc", ok: !cfcs.bad.length, name: `Додаток КІК: неправильні рядки ${cfcs.bad.join(", ")}. Потрібні всі 8 реквізитів, код держави — 3 цифри, розподілений прибуток не більший за весь` },
		{ code: "property", ok: !property.bad.length, name: `Майно: неправильні рядки ${property.bad.join(", ")}. Формат: категорія 1–13 | адреса або марка | рік | площа | частка | х` },
		...(out.land ? [out.land.check, { code: "mpz_place", ok: D(out.main.R015G3).lte(out.main.R014G3), name: "Рядок 15 не більший за рядок 14" }] : []),
		{ code: "abroad", ok: D(out.main.R018G3).lte(out.main.R013G3), name: "Рядок 18 не більший за рядок 13" },
		{ code: "loss", level: "warning", ok: D(t.net).sign() >= 0, name: "Витрати більші за дохід: чистий дохід у декларації дорівнює нулю, збиток на наступний рік не переноситься" },
		{ code: "overpaid", level: "warning", ok: D(out.sums.pit).sign() >= 0 && D(out.sums.military).sign() >= 0, name: "Авансів сплачено більше, ніж нараховано за рік: переплата лишається на рахунку в Кабінеті" },
	];
	return {
		rows: out.rows, sums: out.sums, form: FORMS.main, checks, annexes,
		marks: { main: out.main, f2: out.f2, months, from: from < p.from ? p.from : from, to, property: property.rows, annex: [...other.rows.keys()].map((k) => ANNEX[k]).filter(Boolean), f1: ann.f1 ? ann.f1.values : null, f4: ann.f4 ? ann.f4.values : null, cfc: ann.cfc ? ann.cfc.list : [], mpz: out.land ? out.land.values : null, invest_loss: ann.f1 ? ann.f1.loss : "0.00" },
		texts: [
			text("status", "Категорія платника", { options: [["", "Підприємець"], ["HLIQ", "Припинення підприємницької діяльності"]] }),
			...ADDRESS.map(([k, label]) => text(k, `Адреса: ${label}`)),
			...(ctx.stan === 3 ? [text("doc_number", "Реєстраційний номер декларації, що уточнюється")] : []),
			text("other_income", "Інші доходи громадянина: рядок декларації (10.1–10.15) | дохід | утримано податку | утримано військового збору | податок до сплати | збір до сплати | країна й валюта (для 10.10)", { rows: 3 }),
			text("invest", "Додаток Ф1, інвестиційні активи: вид (1 — корпоративні права, 2 — цінні папери на біржі, 3 — поза біржею, 4 — іноземні) | актив | дохід від продажу | витрати на придбання", { rows: 3 }),
			text("sale", `Додаток Ф4, продаж майна: н (нерухоме) або р (рухоме) | назва | адреса або марка | дохід, що не оподатковується | дохід за ставкою ${rates.low} % | дохід за ставкою ${rates.pit} % | витрати на придбання`, { rows: 3 }),
			text("cfc", "Додаток КІК, по рядку на компанію: назва англійською | правова форма | адреса англійською | частка, % | номер реєстрації | структура володіння | держава | код держави (3 цифри) | прибуток на частку | з нього розподілено | дивіденди від платників податку на прибуток | дивіденди від інших | податок, сплачений за кордоном", { rows: 3 }),
			text("property", "Розділ VIII, майно: категорія | адреса або марка | рік | площа, кв. м | частка | х, якщо здано в оренду", { rows: 3 }),
		],
	};
}

/* ═══ XML ═══ */
const dmy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;
const typeOf = (x, year) => ({ [["", "HZ", "HZN", "HZU"][x.doc_stan]]: "1", HZY: String(year), ...(x.doc_stan === 3 ? { HZYP: String(year) } : {}) });

/** Документи пакета: [{ form, values }], перший — декларація */
function documents(x, p, h, data) {
	const m = data.marks;
	const base = typeOf(x, p.year);
	const val = (code) => String(((x.texts || []).find((t) => t.code === code) || {}).value || "").trim();
	const name = personName(h.name);
	const main = { ...base, ...m.main, HNAME: name, HTIN: h.tin, HSTI: h.authority, H01: "1", H03: "1", [val("status") === "HLIQ" ? "HLIQ" : "H06"]: "1", HD2: "1", HFILL: h.date, HBOS: h.signer.name };
	for (const [k] of ADDRESS) if (val(k)) main[ADDRESS_FIELDS[k]] = val(k);
	if (x.doc_stan === 3 && val("doc_number")) main.HNUM_U = val("doc_number").replace(/\D/g, "");
	if (/^[^@]+@[^@]+$/.test(h.email || "")) main.HEMAIL = h.email;
	const phone = String(h.phone || "").replace(/[^0-9 ()\-+.,;]/g, "");
	if (phone.length >= 4) main.HTEL = phone;
	if (m.property.length) for (const [f, k] of [["G2", "category"], ["G3S", "place"], ["G4", "year"], ["G5", "area"], ["G6", "share"], ["G7", "rent"]]) if (m.property.some((r) => r[k])) main[`T1RXXXX${f}`] = m.property.map((r) => r[k]);
	const kved = h.kveds[0] || { code: "", name: "" };
	const f2 = { ...base, ...m.f2, HTIN: h.tin, HBOS: h.signer.name, T1RXXXXG2S: [kved.name], T1RXXXXG3S: [kved.code] };
	for (const g of ["G4", "G5", "G6", "G7", "G8", "G9"]) f2[`T1RXXXX${g}`] = [m.f2[`R01${g}`]];
	const out = [{ form: FORMS.main, values: main }, { form: FORMS.f2, values: f2 }];
	if (m.months.length) {
		main.HD5 = "1";
		const [last, first, ...rest] = name.split(/\s+/);
		const esv = { ...base, HTIN: h.tin, HLNAME: last, HPNAME: first, HFNAME: rest.join(" "), HKVED: kved.code, R081G1D: dmy(m.from), R081G2D: dmy(m.to), HBOS: h.signer.name };
		// Код категорії 5 — фізична особа — підприємець на загальних підставах
		for (const q of m.months) Object.assign(esv, { [`R0${pad(q.month)}G2`]: "5", [`R0${pad(q.month)}G3`]: q.net, [`R0${pad(q.month)}G4`]: q.base, [`R0${pad(q.month)}G5`]: q.rate, [`R0${pad(q.month)}G6`]: q.amount });
		const sum = (k) => m.months.reduce((s, q) => s.plus(q[k]), D(0)).toFixed(2);
		Object.assign(esv, { R01G3: sum("net"), R01G4: sum("base"), R01G6: sum("amount") });
		out.push({ form: FORMS.esv, values: esv });
	}
	// Додатки Ф1, Ф4 і КІК: позначки HD1, HD8 і кількість HD4
	const sign = { HTIN: h.tin, HBOS: h.signer.name };
	if (m.f1) (main.HD1 = "1"), out.push({ form: annex.FORMS.f1, values: { ...base, ...m.f1, ...sign } });
	if (m.f4) (main.HD8 = "1"), out.push({ form: annex.FORMS.f4, values: { ...base, ...m.f4, ...sign } });
	if (m.mpz) (main.HD9 = "1"), out.push({ form: mpz.FOP.general.form, values: { ...base, ...m.mpz, ...sign } });
	const { HZY, ...kind } = base;
	(m.cfc || []).forEach((v, i) => out.push({ form: annex.FORMS.cfc, cnt: i + 1, values: { ...kind, HZY1: HZY, HNUM: String(i + 1), ...v, ...sign } }));
	if ((m.cfc || []).length) main.HD4 = String(m.cfc.length);
	return out;
}

module.exports = { FORMS, ADDRESS, inputCodes, compute, documents, _test: { rowsOf, otherIncome, propertyOf } };
