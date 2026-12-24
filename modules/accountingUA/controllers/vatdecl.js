"use strict";

/**
 * Декларація з ПДВ (J0200126 / F0200126) з додатками Д1–Д6 — форма наказу Мінфіну № 21 у редакції № 400 (з жовтня 2024) (пункт 51).
 *
 *  Джерела: видані ПН / РК (vat.outRows — період за датою впливу на зобов'язання), податковий кредит (vatin.creditRows —
 *  вчасно зареєстровані за датою ПН, із запізненням за датою реєстрації, касовий метод за оплатами), митний ПДВ (СЕА),
 *  частка за ст. 199 (vat199), від'ємне значення попередньої декларації. Решту рядків вводить користувач.
 *  Рядки форми — у цілих гривнях; таблиці додатків — з копійками, підсумки — у цілих гривнях.
 *
 *  Додатки (формуються, коли є дані):
 *    Д1 — незареєстровані видані ПН / РК (1.1, 1.2) і податковий кредит за постачальниками (2.1, 2.2);
 *    Д2 — розшифровка від'ємного значення: погашення боргу, відшкодування, перенесення;
 *    Д3 — заява про відшкодування (рахунок, інші платежі) і кошти рахунку СЕА;
 *    Д4 — не об'єкт, за межами України, звільнені операції за пільгами;
 *    Д5 — частка за ст. 199 (рік, перший період) і річний перерахунок;
 *    Д6 — заява про порушення постачальника.
 *  Таблиця: { title, cols: [{ h, tag, f }], rows: [[…]], totals: [{ label, tag, value }] }; f: ipn, date, m2, int, chk, str.
 *  Порядок таблиць, граф і підсумків — як у схемах ДПС (XSD): графи передаються стовпцями з ROWNUM.
 */
const money = require("../../../helpers/money");
const { httpErr, pad, monthEnd, today, ymd } = require("./db");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const i0 = (v) => D(v).round(0);
const m2 = (v) => D(v).round(2).toFixed(2);
const IPN = /^\d{12}$/;
/** Умовний ІПН у ПН на послуги нерезидента */
const NONRES = "500000000000";
const VER = "26";
/** Підтип форми: [юрособа J02, ФОП F02] */
const SUBS = { main: ["001", "001"], d1: ["005", "004"], d2: ["152", "152"], d3: ["998", "998"], d4: ["993", "993"], d5: ["157", "157"], d6: ["158", "158"] };
const TITLES = {
	d1: "Додаток 1. Відомості про незареєстровані ПН / РК і податковий кредит (Д1)",
	d2: "Додаток 2. Розрахунок бюджетного відшкодування та від'ємного значення (Д2)",
	d3: "Додаток 3. Заява про повернення бюджетного відшкодування та коштів СЕА (Д3)",
	d4: "Додаток 4. Операції, що не є об'єктом, і звільнені операції (Д4)",
	d5: "Додаток 5. Частка використання в оподатковуваних операціях (Д5)",
	d6: "Додаток 6. Заява про порушення постачальником порядку складання або реєстрації ПН / РК (Д6)",
};

/** Рядки форми в порядку схеми. in — вводиться; calc — рахується; b — виділений; pay — до сплати; hide0 — показувати лише ненульові */
const ROWS = [
	["R11GA", "1.1 Операції за основною ставкою (20%), крім ввезення — обсяг"],
	["R11GB", "1.1 Операції за основною ставкою (20%) — ПДВ"],
	["R12GA", "1.2 Операції за ставкою 7% — обсяг"],
	["R12GB", "1.2 Операції за ставкою 7% — ПДВ"],
	["R13GA", "1.3 Операції за ставкою 14% — обсяг"],
	["R13GB", "1.3 Операції за ставкою 14% — ПДВ"],
	["R21GA", "2.1 Вивезення товарів за нульовою ставкою — обсяг"],
	["R22GA", "2.2 Вивезення товарів, звільнене від оподаткування — обсяг", "in"],
	["R30GA", "3 Інші операції за нульовою ставкою — обсяг", "in"],
	["R41GA", "4.1 Нараховано за п. 198.5 і 199.1 (20%) — обсяг"],
	["R41GB", "4.1 Нараховано за п. 198.5 і 199.1 (20%) — ПДВ"],
	["R411GA", "4.1.1 Коригування нарахованого (20%) — обсяг"],
	["R411GB", "4.1.1 Коригування нарахованого (20%) — ПДВ"],
	["R42GA", "4.2 Нараховано за п. 198.5 і 199.1 (7%) — обсяг"],
	["R42GB", "4.2 Нараховано за п. 198.5 і 199.1 (7%) — ПДВ"],
	["R421GA", "4.2.1 Коригування нарахованого (7%) — обсяг"],
	["R421GB", "4.2.1 Коригування нарахованого (7%) — ПДВ"],
	["R43GA", "4.3 Нараховано за п. 198.5 і 199.1 (14%) — обсяг"],
	["R43GB", "4.3 Нараховано за п. 198.5 і 199.1 (14%) — ПДВ"],
	["R431GA", "4.3.1 Коригування нарахованого (14%) — обсяг"],
	["R431GB", "4.3.1 Коригування нарахованого (14%) — ПДВ"],
	["R50GA", "5 Операції, що не є об'єктом, за межами України, звільнені — обсяг"],
	["R51GA", "5.1 з них звільнені від оподаткування — обсяг"],
	["R511GA", "5.1.1 Коригування обсягів звільнених операцій"],
	["R61GA", "6.1 Послуги від нерезидента (20%) — обсяг", "in"],
	["R61GB", "6.1 Послуги від нерезидента (20%) — ПДВ"],
	["R62GA", "6.2 Послуги від нерезидента (7%) — обсяг", "in"],
	["R62GB", "6.2 Послуги від нерезидента (7%) — ПДВ"],
	["R71GA", "7.1 Коригування за ст. 192 — обсяг"],
	["R71GB", "7.1 Коригування за ст. 192 — ПДВ"],
	["R711GA", "7.1.1 з них за нульовою ставкою — обсяг"],
	["R80GB", "8 Інші коригування зобов'язань — ПДВ", "in"],
	["R90GB", "9 Усього податкових зобов'язань", "", "b"],
	["R101GA", "10.1 Придбання з ПДВ 20% — обсяг"],
	["R101GB", "10.1 Придбання з ПДВ 20% — ПДВ"],
	["R102GA", "10.2 Придбання з ПДВ 7% — обсяг"],
	["R102GB", "10.2 Придбання з ПДВ 7% — ПДВ"],
	["R103GA", "10.3 Придбання з ПДВ 14% — обсяг"],
	["R103GB", "10.3 Придбання з ПДВ 14% — ПДВ"],
	["R104GA", "10.4 Придбання без ПДВ і за нульовою ставкою — обсяг", "in"],
	["R111GA", "11.1 Ввезення з ПДВ 20% — обсяг"],
	["R111GB", "11.1 Ввезення з ПДВ 20% — ПДВ"],
	["R112GA", "11.2 Ввезення з ПДВ 7% — обсяг", "in"],
	["R112GB", "11.2 Ввезення з ПДВ 7% — ПДВ"],
	["R113GA", "11.3 Ввезення з ПДВ 14% — обсяг", "in"],
	["R113GB", "11.3 Ввезення з ПДВ 14% — ПДВ"],
	["R114GA", "11.4 Ввезення без ПДВ — обсяг", "in"],
	["R120GB", "12 Коригування кредиту за ввезеними товарами — ПДВ", "in"],
	["R131GA", "13.1 Послуги від нерезидента (20%) у кредиті — обсяг", "in"],
	["R131GB", "13.1 Послуги від нерезидента (20%) у кредиті — ПДВ"],
	["R132GA", "13.2 Послуги від нерезидента (7%) у кредиті — обсяг", "in"],
	["R132GB", "13.2 Послуги від нерезидента (7%) у кредиті — ПДВ"],
	["R140GB", "14 Коригування кредиту за зареєстрованими РК — ПДВ"],
	["R150GB", "15 Коригування кредиту без зареєстрованого РК — ПДВ"],
	["R160GB", "16 Від'ємне значення, включене до кредиту"],
	["R161GB", "16.1 Значення рядка 21 попередньої декларації", "in"],
	["R162GB", "16.2 Збільшено / зменшено за уточнюючими розрахунками", "in"],
	["R163GB", "16.3 Збільшено / зменшено за результатами перевірки", "in"],
	["R170GB", "17 Усього податкового кредиту", "", "b"],
	["R180GB", "18 До сплати (9 − 17, якщо більше нуля)", "", "b", "pay"],
	["R190GB", "19 Від'ємне значення (17 − 9, якщо більше нуля)", "", "b"],
	["R191G3", "19.1 Реєстраційна сума (СЕА) на дату подання", "in"],
	["R191GB", "19.1 Перевищення над реєстраційною сумою"],
	["R200GB", "20 Від'ємне значення в межах реєстраційної суми"],
	["R201GB", "20.1 У зменшення податкового боргу з ПДВ", "in"],
	["R202GB", "20.2 До бюджетного відшкодування"],
	["R2021GB", "20.2.1 на рахунок у банку", "in"],
	["R2022GB", "20.2.2 у рахунок інших платежів", "in"],
	["R203GB", "20.3 До кредиту наступного періоду (20 − 20.1 − 20.2)"],
	["R210GB", "21 Усього до кредиту наступного періоду (19.1 + 20.3)", "", "b"],
];
/** Вхідні дані додатків: рядки "a | b | c" або одне значення */
const TEXT_INPUTS = [
	{ code: "d3_iban", label: "Д3: рахунок у банку для відшкодування і коштів СЕА (IBAN | банк)" },
	{ code: "d3_offset", label: "Д3, таблиця 1: код бюджетної класифікації | рахунок у Казначействі | сума", rows: 2 },
	{ code: "d3_sea", label: "Д3, таблиці 2–3: кошти на рахунку СЕА | податковий борг | повернути на рахунок | у погашення боргу" },
	{ code: "d4_notobj", label: "Д4, таблиця 1: операції, що не є об'єктом: назва | норма ПКУ | обсяг", rows: 2 },
	{ code: "d4_abroad", label: "Д4, таблиця 1: послуги за межами України: назва | норма ПКУ | обсяг", rows: 2 },
	{ code: "d4_benefits", label: "Д4, таблиця 2: пільга: назва | код | обсяг (порожньо — усі звільнені операції за пільгою профілю)", rows: 2 },
	{ code: "d6_claims", label: "Д6: ПН або РК | найменування | ІПН | дата (РРРР-ММ-ДД) | номер | обсяг | ПДВ | порушення", rows: 2 },
	{ code: "d6_sheets", label: "Д6: копій документів, аркушів" },
];
const INPUTS = ROWS.filter((r) => r[2] === "in").map((r) => r[0]);

/** Рядки тексту "a | b | c" → масив масивів; числа — без пробілів, з крапкою */
function lines(text) {
	return String(text || "")
		.split(/\r?\n/)
		.map((l) => l.split("|").map((x) => x.trim()))
		.filter((l) => l.some(Boolean))
		.map((l) => l.map((x) => (/^-?[\d\s\u00a0]+([.,]\d+)?$/.test(x) ? x.replace(/[\s\u00a0]/g, "").replace(",", ".") : x)));
}
const numOf = (v) => {
	if (v === undefined || v === "") return D(0);
	if (!money.isNumeric(v)) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(v);
};
const sumOf = (rows, get) => rows.reduce((a, r) => a.plus(get(r) || 0), D(0));
const base = (x) => D(x.base_20).plus(x.base_14).plus(x.base_7);

/**
 * Розрахунок рядків форми (чиста функція).
 * src: { out, credit, customs, prev21, limit }; inp — введені значення; ann — суми Д4 { t1, exempt }.
 */
function calcRows(src, inputs, d4) {
	const v = {};
	const inp = (k, def) => {
		const s = inputs && inputs[k] !== undefined && inputs[k] !== null && String(inputs[k]).trim() !== "" ? String(inputs[k]).replace(/[\s\u00a0]/g, "").replace(",", ".") : null;
		if (s !== null && !money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
		return i0(s === null ? def || 0 : s);
	};
	// Послуги нерезидента: ПН, складена на себе (умовний ІПН), — зобов'язання рядка 6 і після реєстрації кредит рядка 13
	const nonres = src.out.filter((x) => x.kind === "pn" && x.party_ipn === NONRES);
	const nonresReg = src.nonresCredit || [];
	const auto = {
		R61GA: sumOf(nonres, (x) => x.base_20),
		R62GA: sumOf(nonres, (x) => x.base_7),
		R131GA: sumOf(nonresReg, (x) => x.base_20),
		R132GA: sumOf(nonresReg, (x) => x.base_7),
		R104GA: src.credit_free,
		R161GB: src.prev21,
		R191G3: src.limit,
	};
	for (const k of INPUTS) v[k] = inp(k, auto[k]);
	const sales = src.out.filter((x) => x.kind === "pn" && x.source_type !== "comp" && x.party_ipn !== NONRES);
	const adj = src.out.filter((x) => x.kind === "rk" && x.source_type !== "comp_rk");
	const comp = src.out.filter((x) => x.source_type === "comp");
	const compRk = src.out.filter((x) => x.source_type === "comp_rk");
	const put = (k, rows, c) => (v[k] = i0(sumOf(rows, (x) => x[c])));
	[["R11", "20"], ["R12", "7"], ["R13", "14"]].forEach(([r, c]) => (put(`${r}GA`, sales, `base_${c}`), put(`${r}GB`, sales, `vat_${c}`)));
	v.R21GA = i0(sumOf(sales, (x) => x.base_0)).minus(v.R30GA);
	[["R41", "20"], ["R42", "7"], ["R43", "14"]].forEach(([r, c]) => (put(`${r}GA`, comp, `base_${c}`), put(`${r}GB`, comp, `vat_${c}`), put(`${r}1GA`, compRk, `base_${c}`), put(`${r}1GB`, compRk, `vat_${c}`)));
	v.R51GA = i0(d4.exempt);
	v.R50GA = v.R51GA.plus(i0(d4.t1));
	v.R511GA = i0(sumOf(adj, (x) => x.base_exempt));
	v.R61GB = i0(v.R61GA.times("0.2"));
	v.R62GB = i0(v.R62GA.times("0.07"));
	v.R71GA = i0(sumOf(adj, (x) => base(x).plus(x.base_0)));
	v.R71GB = i0(sumOf(adj, (x) => x.vat));
	v.R711GA = i0(sumOf(adj, (x) => x.base_0));
	v.R90GB = ["R11GB", "R12GB", "R13GB", "R41GB", "R411GB", "R42GB", "R421GB", "R43GB", "R431GB", "R61GB", "R62GB", "R71GB", "R80GB"].reduce((a, k) => a.plus(v[k]), D(0));
	const pn = src.credit.filter((r) => r.inv.kind === "pn").map((r) => r.amounts);
	[["R101", "20"], ["R102", "7"], ["R103", "14"]].forEach(([r, c]) => (put(`${r}GA`, pn, `base_${c}`), put(`${r}GB`, pn, `vat_${c}`)));
	v.R111GB = i0(src.customs);
	v.R111GA = i0(D(src.customs).times(5));
	v.R112GB = i0(v.R112GA.times("0.07"));
	v.R113GB = i0(v.R113GA.times("0.14"));
	v.R131GB = i0(v.R131GA.times("0.2"));
	v.R132GB = i0(v.R132GA.times("0.07"));
	const rk = src.credit.filter((r) => r.inv.kind === "rk");
	v.R140GB = i0(sumOf(rk.filter((r) => r.inv.status === "registered"), (r) => r.amounts.vat));
	v.R150GB = i0(sumOf(rk.filter((r) => r.inv.status !== "registered"), (r) => r.amounts.vat));
	v.R160GB = v.R161GB.plus(v.R162GB).plus(v.R163GB);
	v.R170GB = ["R101GB", "R102GB", "R103GB", "R111GB", "R112GB", "R113GB", "R120GB", "R131GB", "R132GB", "R140GB", "R150GB", "R160GB"].reduce((a, k) => a.plus(v[k]), D(0));
	const diff = v.R90GB.minus(v.R170GB);
	const pos = (x) => (x.sign() > 0 ? x : D(0));
	v.R180GB = pos(diff);
	v.R190GB = pos(D(0).minus(diff));
	v.R191GB = v.R190GB.sign() > 0 ? pos(v.R190GB.minus(pos(v.R191G3))) : D(0);
	v.R200GB = v.R190GB.minus(v.R191GB);
	v.R202GB = v.R2021GB.plus(v.R2022GB);
	v.R203GB = v.R200GB.minus(v.R201GB).minus(v.R202GB);
	v.R210GB = v.R191GB.plus(v.R203GB);
	return { v, auto: Object.fromEntries(INPUTS.map((k) => [k, i0(auto[k] || 0).toFixed(2)])) };
}

/* ═══ Додатки ═══ */
const table = (title, cols, rows, totals = []) => ({ title, cols: cols.map(([h, tag, f]) => ({ h, tag, f })), rows, totals: totals.map(([label, tag, value, dp]) => ({ label, tag, value: value === null ? null : D(value).round(dp || 0).toFixed(dp || 0) })) });

function annexD1(src) {
	const tables = [];
	const open = src.out.filter((x) => x.status !== "registered");
	const sec1 = [
		["Таблиця 1.1. Незареєстровані податкові накладні", "T111", "R0111", 4, (x) => x.kind === "pn" && x.party_ipn !== NONRES],
		["Таблиця 1.1 (послуги від нерезидента)", "T112", "R0112", 3, (x) => x.kind === "pn" && x.party_ipn === NONRES],
		["Таблиця 1.2. Незареєстровані розрахунки коригування на збільшення", "T121", "R0121", 4, (x) => x.kind === "rk" && x.source_type !== "comp_rk" && x.party_ipn !== NONRES],
		["Таблиця 1.2 (послуги від нерезидента)", "T123", "R0123", 3, (x) => x.kind === "rk" && x.source_type !== "comp_rk" && x.party_ipn === NONRES],
		["Таблиця 1.2 (річний перерахунок за ст. 199)", "T124", "R0124", 4, (x) => x.source_type === "comp_rk"],
	];
	for (const [title, t, total, n, test] of sec1) {
		// Операції лише з нульовою ставкою чи звільнені не розшифровуються
		const list = open.filter((x) => test(x) && !D(x.vat).isZero());
		if (!list.length) continue;
		const amounts = [["Обсяг без ПДВ", (x) => base(x)], ["ПДВ 20%", (x) => x.vat_20], ["ПДВ 7%", (x) => x.vat_7], ["ПДВ 14%", (x) => x.vat_14]].slice(0, n);
		tables.push(
			table(
				title,
				[["ІПН покупця", `${t}RXXXXG2`, "ipn"], ["Дата", `${t}RXXXXG3D`, "date"], ["Номер", `${t}RXXXXG4S`, "str"], ["п. 198.5 / 199.1", `${t}RXXXXG5`, "chk"], ...amounts.map(([h], i) => [h, `${t}RXXXXG${6 + i}`, "m2"])],
				list.map((x) => [x.party_ipn, x.date, x.number, ["comp", "comp_rk"].includes(x.source_type) ? "1" : "", ...amounts.map(([, get]) => m2(get(x)))]),
				amounts.map(([h, get], i) => [h, `${total}G${6 + i}`, sumOf(list, get)])
			)
		);
	}
	const group = (rows, keyOf, headOf) => {
		const map = new Map();
		for (const r of rows) {
			const k = keyOf(r);
			const e = map.get(k) || { head: headOf(r), s: [D(0), D(0), D(0), D(0)] };
			[base(r.amounts), r.amounts.vat_20, r.amounts.vat_7, r.amounts.vat_14].forEach((a, i) => (e.s[i] = e.s[i].plus(a)));
			map.set(k, e);
		}
		return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, e]) => ({ head: e.head, s: [...e.s, e.s[1].plus(e.s[2]).plus(e.s[3])] }));
	};
	const mm = (d) => String(Number(d.slice(5, 7)));
	const pn = src.credit.filter((r) => r.inv.kind === "pn" && !D(r.amounts.vat).isZero());
	if (pn.length) {
		const g = group(pn, (r) => [r.inv.party_ipn, r.inv.date.slice(0, 7), r.cash ? 1 : 0, Number(r.inv.is_fixed) || 0].join("|"), (r) => [r.inv.party_ipn, mm(r.inv.date), r.inv.date.slice(0, 4), r.cash ? "1" : "", Number(r.inv.is_fixed) ? "1" : ""]);
		tables.push(
			table(
				"Таблиця 2.1. Податковий кредит за постачальниками",
				[["ІПН постачальника", "T21RXXXXG2", "ipn"], ["Місяць ПН", "T21RXXXXG31", "int"], ["Рік ПН", "T21RXXXXG32", "int"], ["Касовий метод", "T21RXXXXG4", "chk"], ["Необоротні активи", "T21RXXXXG5", "chk"], ["Обсяг без ПДВ", "T21RXXXXG6", "m2"], ["ПДВ 20%", "T21RXXXXG7", "m2"], ["ПДВ 7%", "T21RXXXXG8", "m2"], ["ПДВ 14%", "T21RXXXXG9", "m2"], ["ПДВ усього", "T21RXXXXG10", "m2"]],
				g.map((e) => [...e.head, ...e.s.map(m2)]),
				["Обсяг без ПДВ", "ПДВ 20%", "ПДВ 7%", "ПДВ 14%", "ПДВ усього"].map((h, i) => [h, `R021G${6 + i}`, sumOf(g, (e) => e.s[i])])
			)
		);
	}
	const rk = src.credit.filter((r) => r.inv.kind === "rk" && !D(r.amounts.vat).isZero());
	if (rk.length) {
		const pd = (r) => src.parentDate.get(Number(r.inv.id_parent)) || r.inv.date;
		const g = group(
			rk,
			(r) => [r.inv.party_ipn, pd(r).slice(0, 7), Number(r.inv.is_fixed) || 0, r.inv.status === "registered" ? 0 : 1, r.inv.date.slice(0, 7)].join("|"),
			(r) => {
				const doc = [mm(r.inv.date), r.inv.date.slice(0, 4)];
				return [r.inv.party_ipn, mm(pd(r)), pd(r).slice(0, 4), Number(r.inv.is_fixed) ? "1" : "", ...(r.inv.status === "registered" ? [...doc, "", ""] : ["", "", ...doc])];
			}
		);
		tables.push(
			table(
				"Таблиця 2.2. Коригування податкового кредиту",
				[["ІПН постачальника", "T22RXXXXG2", "ipn"], ["Місяць ПН", "T22RXXXXG311", "int"], ["Рік ПН", "T22RXXXXG312", "int"], ["Необоротні активи", "T22RXXXXG32", "chk"], ["Місяць РК", "T22RXXXXG331", "int"], ["Рік РК", "T22RXXXXG332", "int"], ["Місяць іншого документа", "T22RXXXXG341", "int"], ["Рік іншого документа", "T22RXXXXG342", "int"], ["Обсяг без ПДВ", "T22RXXXXG4", "m2"], ["ПДВ 20%", "T22RXXXXG5", "m2"], ["ПДВ 7%", "T22RXXXXG6", "m2"], ["ПДВ 14%", "T22RXXXXG7", "m2"], ["ПДВ усього", "T22RXXXXG8", "m2"]],
				g.map((e) => [...e.head, ...e.s.map(m2)]),
				["Обсяг без ПДВ", "ПДВ 20%", "ПДВ 7%", "ПДВ 14%", "ПДВ усього"].map((h, i) => [h, `R022G${4 + i}`, sumOf(g, (e) => e.s[i])])
			)
		);
	}
	return tables;
}

/**
 * Рядки Д2 (таблиця 1): залишок попередньої декларації (рядками її Д2, спершу погашаються найстаріші суми) і нова частина —
 * на найпізніші ПН періоду в межах їх ПДВ, решта — на власний ІПН. Борг (20.1) і відшкодування (20.2) — від найстаріших.
 * Рядок: { month, year, ipn, dm, dy, amount, debt, refund, carry }.
 */
function d2Rows(src, v, p, ownIpn) {
	const total = v.R190GB;
	if (total.sign() <= 0) return [];
	const carried = v.R160GB;
	const [py, pm] = p.n === 1 ? [p.year - 1, 12] : [p.year, p.n - 1];
	let prev = src.prevD2.map((r) => ({ ...r, amount: D(r.amount) })).filter((r) => r.amount.sign() > 0);
	// Рядки попередньої декларації мають сходитись з рядком 16; різниця (або вся сума без рядків) — на власний ІПН
	const known = sumOf(prev, (r) => r.amount);
	const cut = (list, sum) => {
		let left = sum;
		const out = [];
		for (const r of list) {
			if (left.sign() <= 0) {
				out.push(r);
				continue;
			}
			const take = left.lt(r.amount) ? left : r.amount;
			left = left.minus(take);
			if (r.amount.gt(take)) out.push({ ...r, amount: r.amount.minus(take) });
		}
		return out;
	};
	if (carried.gt(known)) prev.push({ month: pm, year: py, ipn: ownIpn, dm: pm, dy: py, amount: carried.minus(known) });
	else if (known.gt(carried)) prev = cut(prev, known.minus(carried.sign() > 0 ? carried : 0));
	let rows;
	if (total.lte(carried)) rows = cut(prev, carried.minus(total));
	else {
		rows = prev;
		let left = total.minus(carried.sign() > 0 ? carried : 0);
		const pns = src.credit.filter((r) => r.inv.kind === "pn" && D(r.amounts.vat).sign() > 0).sort((a, b) => (a.inv.date < b.inv.date ? 1 : a.inv.date > b.inv.date ? -1 : b.inv.id - a.inv.id));
		const fresh = new Map();
		const add = (ipn, dm, dy, a) => {
			const k = `${ipn}|${dy}|${dm}`;
			const e = fresh.get(k) || { month: p.n, year: p.year, ipn, dm, dy, amount: D(0) };
			e.amount = e.amount.plus(a);
			fresh.set(k, e);
		};
		for (const r of pns) {
			if (left.sign() <= 0) break;
			const take = left.lt(r.amounts.vat) ? left : D(r.amounts.vat);
			add(r.inv.party_ipn, Number(r.inv.date.slice(5, 7)), Number(r.inv.date.slice(0, 4)), take);
			left = left.minus(take);
		}
		if (left.sign() > 0) add(ownIpn, p.n, p.year, left);
		rows = [...rows, ...[...fresh.values()].sort((a, b) => a.dy - b.dy || a.dm - b.dm || (a.ipn < b.ipn ? -1 : 1))];
	}
	let debt = v.R201GB;
	let refund = v.R202GB;
	return rows.map((r) => {
		const d = debt.lt(r.amount) ? debt : r.amount;
		debt = debt.minus(d);
		const rest = r.amount.minus(d);
		const f = refund.lt(rest) ? refund : rest;
		refund = refund.minus(f);
		return { ...r, debt: d, refund: f, carry: rest.minus(f) };
	});
}
function annexD2(rows, v) {
	if (!rows.length) return [];
	return [
		table(
			"Таблиця 1. Розшифровка від'ємного значення (рядок 19)",
			[["Місяць виникнення", "T1RXXXXG2", "int"], ["Рік виникнення", "T1RXXXXG3", "int"], ["ІПН постачальника", "T1RXXXXG4", "ipn"], ["Місяць ПН / РК", "T1RXXXXG51", "int"], ["Рік ПН / РК", "T1RXXXXG52", "int"], ["Сума", "T1RXXXXG6", "m2"], ["У зменшення боргу (20.1)", "T1RXXXXG8", "m2"], ["До відшкодування (20.2)", "T1RXXXXG9", "m2"], ["На наступний період (21)", "T1RXXXXG10", "m2"]],
			rows.map((r) => [String(r.month), String(r.year), r.ipn, String(r.dm), String(r.dy), m2(r.amount), r.debt.isZero() ? "" : m2(r.debt), r.refund.isZero() ? "" : m2(r.refund), m2(r.carry)]),
			[
				["Усього (рядок 19)", "R01G6", v.R190GB],
				["У зменшення боргу (рядок 20.1)", "R01G8", v.R201GB.isZero() ? null : v.R201GB],
				["До відшкодування (рядок 20.2)", "R01G9", v.R202GB.isZero() ? null : v.R202GB],
				["На наступний період (рядок 21)", "R01G10", v.R210GB],
				["У межах реєстраційної суми (20 − 20.1)", "R02G3", v.R200GB.minus(v.R201GB).isZero() ? null : v.R200GB.minus(v.R201GB)],
			]
		),
	];
}

function annexD3(v, inputs, p) {
	const tables = [];
	const [iban, bank] = lines(inputs.d3_iban)[0] || [];
	const cell = (title, cells) => ({ title, cols: [], rows: [], totals: cells.map(([label, tag, value, f]) => ({ label, tag, value: value === null || value === undefined ? "" : String(value), f })) });
	if (v.R2021GB.sign() > 0)
		tables.push(cell("Відшкодування на рахунок у банку (рядок 20.2.1)", [["Місяць", "R0303G2", p.n], ["Рік", "R0303G3", p.year], ["Сума", "R0304G2", v.R2021GB.toFixed(0)], ["Рахунок (IBAN)", "R0305G1S", iban, "str"], ["Банк", "R0305G3S", bank, "str"]]));
	const off = lines(inputs.d3_offset);
	if (off.length)
		tables.push(table("Таблиця 1. У рахунок сплати інших платежів (рядок 20.2.2)", [["Код бюджетної класифікації", "T1RXXXXG2", "int"], ["Рахунок у Казначействі", "T1RXXXXG3S", "str"], ["Сума", "T1RXXXXG4", "int"]], off.map((l) => [l[0], l[1] || "", numOf(l[2]).round(0).toFixed(0)]), [["Усього", "R05G4", sumOf(off, (l) => numOf(l[2]).round(0))]]));
	const sea = lines(inputs.d3_sea)[0];
	if (sea) {
		const [bal, debt, back, pay] = [0, 1, 2, 3].map((i) => numOf(sea[i]).round(0));
		tables.push(cell("Таблиця 2. Кошти на рахунку СЕА ПДВ", [["Залишок на рахунку", "R06G1", bal.toFixed(0)], ["До сплати за період (рядок 18)", "R06G2", v.R180GB.toFixed(0)], ["Податковий борг", "R06G3", debt.toFixed(0)], ["Може бути повернено", "R06G4", bal.minus(v.R180GB).minus(debt).toFixed(0)]]));
		if (back.sign() > 0 || pay.sign() > 0)
			tables.push(cell("Таблиця 3. Перерахування надлишку СЕА", [...(back.sign() > 0 ? [["На рахунок у банку", "R07G1", back.toFixed(0)], ["Банк", "R07G2S", bank, "str"], ["Рахунок (IBAN)", "R07G3S", iban, "str"]] : []), ...(pay.sign() > 0 ? [["У погашення податкового боргу", "R07G4", pay.toFixed(0)]] : [])]));
	}
	return tables;
}

/** Звільнені операції за пільгами: [{ name, code, amount }] — введені або всі звільнені обсяги однією пільгою профілю */
function benefitRows(src, inputs) {
	const own = lines(inputs.d4_benefits).map((l) => ({ name: l[0], code: l[1] || "99999999", amount: numOf(l[2]) }));
	if (own.length) return own;
	const total = sumOf(src.out.filter((x) => x.kind === "pn"), (x) => x.base_exempt);
	return total.isZero() ? [] : [{ name: src.benefit.name || "Звільнені від оподаткування операції", code: src.benefit.code || "99999999", amount: total }];
}
function d4Sums(src, inputs) {
	const t1 = [...lines(inputs.d4_notobj), ...lines(inputs.d4_abroad)];
	return { t1: sumOf(t1, (l) => numOf(l[2])), exempt: sumOf(benefitRows(src, inputs), (b) => b.amount) };
}
function annexD4(src, inputs, v) {
	const tables = [];
	const t1 = [
		["Таблиця 1. Операції, що не є об'єктом оподаткування", "T11", "R011G4", lines(inputs.d4_notobj)],
		["Таблиця 1. Послуги, поставлені за межами України", "T12", "R012G4", lines(inputs.d4_abroad)],
	].filter((t) => t[3].length);
	t1.forEach(([title, t, total, list], i) =>
		tables.push(
			table(title, [["Операція", `${t}RXXXXG2S`, "str"], ["Норма ПКУ", `${t}RXXXXG3S`, "str"], ["Обсяг без ПДВ", `${t}RXXXXG4`, "m2"]], list.map((l) => [l[0], l[1] || "", m2(numOf(l[2]))]), [
				["Разом", total, sumOf(list, (l) => numOf(l[2])), 2],
				...(i === t1.length - 1 ? [["Усього за таблицею 1", "R01G4", v.R50GA.minus(v.R51GA)]] : []),
			])
		)
	);
	const ben = benefitRows(src, inputs);
	if (ben.length) {
		const all = sumOf(ben, (b) => b.amount);
		const list = ben.map((b) => {
			const k = all.isZero() ? D(0) : b.amount.div(all, 10);
			const buy = ["20", "7", "0", "14"].map((c) => D(src.exemptBuy[c]).times(k).round(2));
			// ΣПП = обсяг × 20% − придбання × 20%; від'ємна сума не заповнюється
			const lost = b.amount.minus(buy[0]).minus(buy[1]).minus(buy[2]).minus(buy[3]).times("0.2").round(2);
			return { b, buy, lost: lost.sign() > 0 ? lost : null };
		});
		tables.push(
			table(
				"Таблиця 2. Звільнені операції за пільгами",
				[["Пільга", "T2RXXXXG2S", "str"], ["Код пільги", "T2RXXXXG3", "int"], ["Не сплачено ПДВ", "T2RXXXXG4", "m2"], ["Обсяг постачання", "T2RXXXXG5", "m2"], ["Придбання 20%", "T2RXXXXG6", "m2"], ["Придбання 7%", "T2RXXXXG7", "m2"], ["Придбання 0% / без ПДВ", "T2RXXXXG8", "m2"], ["Придбання 14%", "T2RXXXXG9", "m2"]],
				list.map((r) => [r.b.name, r.b.code, r.lost ? m2(r.lost) : "", m2(r.b.amount), ...r.buy.map((x) => (x.isZero() ? "" : m2(x)))]),
				[
					["Не сплачено ПДВ", "R02G4", list.some((r) => r.lost) ? sumOf(list, (r) => r.lost) : null],
					["Обсяг постачання", "R02G5", all],
					...["Придбання 20%", "Придбання 7%", "Придбання 0% / без ПДВ", "Придбання 14%"].map((h, i) => [h, `R02G${6 + i}`, sumOf(list, (r) => r.buy[i]).isZero() ? null : sumOf(list, (r) => r.buy[i])]),
				]
			)
		);
	}
	return tables;
}

function annexD5(src) {
	const tables = [];
	const cells = [];
	for (const [tag, label, s] of [["R011", "За рік", src.shareYear], ["R012", "Перший період", src.shareFirst]])
		if (s)
			cells.push(
				{ label: `${label}: загальний обсяг постачання`, tag: `${tag}G4`, value: i0(s.total).toFixed(0) },
				{ label: `${label}: оподатковувані операції`, tag: `${tag}G5`, value: i0(s.taxable).toFixed(0) },
				{ label: `${label}: частка в оподатковуваних, %`, tag: `${tag}G6`, value: m2(s.share) },
				{ label: `${label}: частка в неоподатковуваних, %`, tag: `${tag}G7`, value: m2(D(100).minus(s.share)) }
			);
	if (cells.length) tables.push({ title: "Таблиця 1. Частка використання в оподатковуваних операціях", cols: [], rows: [], totals: cells });
	const rk = src.out.filter((x) => x.source_type === "comp_rk");
	if (rk.length) {
		const cols = [["Обсяг 20%", "base_20"], ["Обсяг 7%", "base_7"], ["Обсяг 14%", "base_14"], ["ПДВ 20%", "vat_20"], ["ПДВ 7%", "vat_7"], ["ПДВ 14%", "vat_14"]];
		tables.push(
			table(
				"Таблиця 2. Річний перерахунок частки",
				[["Дата зведеної ПН", "T2RXXXXG2D", "date"], ["Номер", "T2RXXXXG3S", "str"], ["Дата РК", "T2RXXXXG4D", "date"], ["Номер РК", "T2RXXXXG5S", "str"], ...cols.map(([h], i) => [h, `T2RXXXXG${6 + i}`, "m2"])],
				rk.map((x) => [src.parentDate.get(x.id_parent) || "", src.parentNumber.get(x.id_parent) || "", x.date, x.number, ...cols.map(([, c]) => m2(x[c]))]),
				cols.map(([h, c], i) => [h, `R02G${6 + i}`, sumOf(rk, (x) => x[c])])
			)
		);
	}
	return tables;
}

function annexD6(inputs) {
	const list = lines(inputs.d6_claims);
	if (!list.length) return [];
	return [
		{
			...table(
				"Порушення постачальників",
				[["Документ", "T1RXXXXG2S", "str"], ["Найменування", "T1RXXXXG3S", "str"], ["ІПН", "T1RXXXXG4", "ipn"], ["Дата", "T1RXXXXG5D", "date"], ["Номер", "T1RXXXXG6S", "str"], ["Обсяг", "T1RXXXXG7", "m2"], ["ПДВ", "T1RXXXXG8", "m2"], ["Порушення", "T1RXXXXG9S", "str"]],
				list.map((l) => [l[0], l[1] || "", l[2] || "", l[3] || "", l[4] || "", l[5] ? m2(numOf(l[5])) : "", l[6] ? m2(numOf(l[6])) : "", l[7] || ""])
			),
			totals: [{ label: "Копій документів, аркушів", tag: "HEXPL", value: String(inputs.d6_sheets || "").replace(/\D/g, "") }],
		},
	];
}

/** Перевірки декларації: [{ code, name, ok }] — невиконані не дають сформувати XML */
function checksOf(src, v, annexes, inputs, d2) {
	const out = [];
	const add = (code, name, ok) => out.push({ code, name, ok: !!ok });
	const dateRe = /^\d{4}-\d{2}-\d{2}$/;
	add("r20", "рядки 20.1 і 20.2 не від'ємні й не перевищують рядок 20", v.R201GB.sign() >= 0 && v.R2021GB.sign() >= 0 && v.R2022GB.sign() >= 0 && v.R203GB.sign() >= 0);
	add("r30", "рядок 3 не перевищує операцій за нульовою ставкою", v.R21GA.sign() >= 0);
	const bad = src.credit.filter((r) => !D(r.amounts.vat).isZero() && !IPN.test(String(r.inv.party_ipn || ""))).map((r) => r.inv.number);
	add("supplier_ipn", `ІПН постачальників у вхідних ПН / РК (12 цифр)${bad.length ? ": № " + bad.slice(0, 5).join(", ") : ""}`, !bad.length);
	if (v.R180GB.isZero() && v.R190GB.sign() > 0) add("d2", "Д2 сходиться з рядком 19", sumOf(d2, (r) => r.amount).round(2).toString() === v.R190GB.toString());
	if (v.R2021GB.sign() > 0) add("d3_iban", "Д3: вкажіть рахунок і банк для відшкодування", !!(lines(inputs.d3_iban)[0] || [])[1]);
	const off = lines(inputs.d3_offset);
	if (v.R2022GB.sign() > 0 || off.length) add("d3_offset", "Д3: таблиця 1 дорівнює рядку 20.2.2", sumOf(off, (l) => numOf(l[2]).round(0)).minus(v.R2022GB).isZero());
	const ben = (annexes.find((a) => a.key === "d4") || { tables: [] }).tables.find((t) => /^Таблиця 2/.test(t.title));
	if (ben) add("d4_code", "Д4: код пільги з довідника (1406…) або 99999999", ben.rows.every((r) => /^(1406\d{4}|9{8})$/.test(r[1])));
	const exempt = sumOf(src.out.filter((x) => x.kind === "pn"), (x) => x.base_exempt);
	if (lines(inputs.d4_benefits).length) add("d4_sum", "Д4: обсяг за пільгами дорівнює звільненим операціям у ПН", i0(exempt).minus(v.R51GA).isZero());
	const claims = lines(inputs.d6_claims);
	if (claims.length) add("d6", "Д6: найменування, ІПН, дата і опис порушення в кожному рядку", claims.every((l) => l[1] && IPN.test(l[2] || "") && dateRe.test(l[3] || "") && l[7]));
	if (src.out.some((x) => x.source_type === "comp_rk" && !src.parentDate.get(x.id_parent))) add("d5_parent", "Д5: РК перерахунку мають зведену ПН", false);
	return out;
}

/** Зібрати дані періоду */
async function sources(org, p, prev) {
	const { pool, T, P } = require("./db");
	const v199 = require("./vat199");
	const month = `${p.year}-${pad(p.n)}`;
	const out = await require("./vat").outRows(org.id, p.from, p.to);
	const credit = await require("./vatin").creditRows(org.id, p.from, p.to);
	const nonresCredit = await require("./vat").nonresCredit(org.id, p.from, p.to);
	await require("./vatsea").ensure();
	const [[cus]] = await pool.query(`SELECT SUM(amount) AS a FROM \`${P}modules_accountingua_vat_sea\` WHERE id_organization = ? AND kind = 'customs' AND date BETWEEN ? AND ?`, [org.id, p.from, p.to]);
	const sea = await require("./vatsea").state(org.id, today());
	const ids = [...new Set([...out, ...credit.map((r) => r.inv)].map((x) => Number(x.id_parent)).filter(Boolean))];
	const [par] = ids.length ? await pool.query(`SELECT id, date, number FROM ${T.vi} WHERE id IN (?)`, [ids]) : [[]];
	const share = await v199.shareFor(org.id, month);
	const hasFree = out.some((x) => !D(x.base_exempt).isZero()) || share.basis !== "none";
	const year = p.n === 12 && hasFree ? await v199.yearVolumes(org.id, p.year) : null;
	const [profiles] = await pool.query(
		`SELECT p.benefits FROM \`${P}tax_profiles\` p JOIN ${T.tx} t ON t.id = p.id_tax AND t.code = 'VAT' WHERE p.id_organization = ? AND p.date_from <= ? AND (p.date_to IS NULL OR p.date_to >= ?) LIMIT 1`,
		[org.id, p.to, p.from]
	);
	const raw = profiles[0] && profiles[0].benefits;
	const benefit = ((typeof raw === "string" ? JSON.parse(raw || "[]") : raw) || []).find((b) => (!b.date_from || b.date_from <= p.to) && (!b.date_to || b.date_to >= p.from)) || {};
	// Придбання для звільнених операцій (Д4, графи 6–9): повністю — exempt, частково — за часткою ст. 199
	const exemptBuy = { 20: D(0), 7: D(0), 14: D(0), 0: D(0) };
	for (const r of credit) {
		const k = r.inv.usage_kind === "exempt" ? D(1) : r.inv.usage_kind === "mixed" ? D(100).minus(share.share).div(100, 6) : null;
		if (!k || r.inv.kind !== "pn") continue;
		for (const c of ["20", "7", "14"]) exemptBuy[c] = exemptBuy[c].plus(D(r.amounts[`base_${c}`]).times(k));
		exemptBuy[0] = exemptBuy[0].plus(D(r.amounts.base_0).plus(r.amounts.base_exempt).times(k));
	}
	return {
		out,
		credit,
		nonresCredit,
		credit_free: sumOf(credit.filter((r) => r.inv.kind === "pn"), (r) => D(r.amounts.base_0).plus(r.amounts.base_exempt)).toString(),
		// Внесене вручну в СЕА і ПДВ митних декларацій (Облік → Запаси в обліку)
		customs: D((cus && cus.a) || 0).plus(await require("../../../controllers/accounting/customs").vatTotal(org.id, p.from, p.to)).toString(),
		limit: sea.limit,
		prev21: prev ? prev.r21 : "0",
		prevD2: prev ? prev.d2 : [],
		parentDate: new Map(par.map((x) => [Number(x.id), ymd(x.date)])),
		parentNumber: new Map(par.map((x) => [Number(x.id), x.number])),
		benefit: { name: benefit.name || "", code: String(benefit.code || "").replace(/\D/g, "") },
		exemptBuy,
		shareYear: year && year.share !== null && D(year.share).lt(100) ? year : null,
		shareFirst: share.basis === "first" && share.period === month ? share : null,
	};
}

/** Розрахунок за даними (чиста функція): { rows, checks, annexes, d2 } */
function assemble(src, inputs, p, ownIpn) {
	const inp = inputs || {};
	const { v, auto } = calcRows(src, inp, d4Sums(src, inp));
	const d2 = d2Rows(src, v, p, ownIpn);
	const annexes = [
		["d1", annexD1(src)],
		["d2", annexD2(d2, v)],
		["d3", annexD3(v, inp, p)],
		["d4", annexD4(src, inp, v)],
		["d5", annexD5(src)],
		["d6", annexD6(inp)],
	]
		.filter(([, t]) => t.length)
		.map(([key, tables]) => ({ key, title: TITLES[key], tables }));
	const rows = ROWS.map(([code, label, kind, bold, pay]) => ({ code, label, input: kind === "in", ...(kind === "in" ? { auto: auto[code] } : {}), bold: !!bold, pay: !!pay, dp: 0, cols: [{ field: code, value: v[code].toFixed(2) }] }));
	return {
		rows,
		checks: checksOf(src, v, annexes, inp, d2),
		annexes,
		d2: d2.filter((r) => r.carry.sign() > 0).map((r) => ({ month: r.month, year: r.year, ipn: r.ipn, dm: r.dm, dy: r.dy, amount: r.carry.toString() })),
		texts: TEXT_INPUTS.map((t) => ({ ...t, value: String(inp[t.code] || "") })),
	};
}
async function compute(org, p, inputs, prev) {
	return assemble(await sources(org, p, prev), inputs, p, org.vat_ipn);
}

/* ═══ XML ═══ */
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const tag = (t, v, a = "") => (v === null || v === undefined || v === "" ? "" : `<${t}${a}>${esc(v)}</${t}>`);
const dmy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;

function annexBody(a) {
	return a.tables
		.map(
			(t) =>
				t.cols.map((c, i) => t.rows.map((r, n) => tag(c.tag, c.f === "date" && r[i] ? dmy(r[i]) : r[i], ` ROWNUM="${n + 1}"`)).join("")).join("") +
				t.totals.map((x) => tag(x.tag, x.value)).join("")
		)
		.join("");
}

/**
 * Пакет XML: декларація і додатки з посиланнями LINKED_DOCS. x — звіт; ctx: { org, sti, sti_name, address, signer, accountant, limit }.
 * Повертає [{ file, xml }], перша — декларація.
 */
function package_(x, p, ctx) {
	const fop = !ctx.org.edrpou && !!ctx.org.rnokpp;
	const tin = ctx.org.edrpou || ctx.org.rnokpp;
	const cDoc = fop ? "F02" : "J02";
	const sub = (k) => SUBS[k][fop ? 1 : 0];
	const file = (k) => `${ctx.sti}${String(tin).padStart(10, "0")}${cDoc}${sub(k)}${VER}${x.doc_stan}000000001${1}${pad(p.n)}${p.year}${ctx.sti}.xml`;
	const now = dmy(today());
	const head = (k, linked) =>
		"<DECLARHEAD>" +
		tag("TIN", tin) + tag("C_DOC", cDoc) + tag("C_DOC_SUB", sub(k)) + tag("C_DOC_VER", VER) + "<C_DOC_TYPE>0</C_DOC_TYPE><C_DOC_CNT>1</C_DOC_CNT>" +
		tag("C_REG", ctx.sti.slice(0, 2)) + tag("C_RAJ", ctx.sti.slice(2, 4)) + tag("PERIOD_MONTH", p.n) + "<PERIOD_TYPE>1</PERIOD_TYPE>" + tag("PERIOD_YEAR", p.year) + tag("C_STI_ORIG", ctx.sti) + tag("C_DOC_STAN", x.doc_stan) +
		(linked.length
			? `<LINKED_DOCS>${linked.map(([type, l], i) => `<DOC NUM="${i + 1}" TYPE="${type}">${tag("C_DOC", cDoc)}${tag("C_DOC_SUB", sub(l))}${tag("C_DOC_VER", VER)}<C_DOC_TYPE>0</C_DOC_TYPE><C_DOC_CNT>1</C_DOC_CNT>${tag("C_DOC_STAN", x.doc_stan)}${tag("FILENAME", file(l))}</DOC>`).join("")}</LINKED_DOCS>`
			: '<LINKED_DOCS xsi:nil="true"/>') +
		tag("D_FILL", now) + "<SOFTWARE>Growth contour</SOFTWARE></DECLARHEAD>";
	const payer = (x.doc_stan === 2 ? "<HZN>1</HZN>" : "<HZ>1</HZ>") + tag("HZY", p.year) + tag("HZM", p.n) + tag("HNAME", ctx.org.name_full || ctx.org.name) + tag("HTIN", tin) + tag("HNPDV", ctx.org.vat_ipn);
	const sign = tag("HFILL", now) + tag("HBOS", ctx.signer.name) + tag("HKBOS", ctx.signer.code) + (ctx.accountant && ctx.accountant.name && ctx.accountant.code ? tag("HBUH", ctx.accountant.name) + tag("HKBUH", ctx.accountant.code) : "");
	const wrap = (k, linked, body) =>
		`<?xml version="1.0" encoding="windows-1251"?>\n<DECLAR xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="${cDoc}${sub(k)}${VER}.xsd">${head(k, linked)}<DECLARBODY>${body}</DECLARBODY></DECLAR>`;
	const keys = x.annexes.map((a) => a.key);
	const fields = x.rows
		.map((r) => {
			const n = D(r.cols[0].value);
			// Реєстраційна сума — лише з рядком 19
			if (r.code === "R191G3") return keys.includes("d2") ? tag(r.code, n.toFixed(0)) : "";
			return n.isZero() ? "" : tag(r.code, n.toFixed(0));
		})
		.join("");
	const marks = ["d1", "d2", "d3", "d4", "d5", "d6"].filter((k) => keys.includes(k)).map((k) => `<HD${k[1]}>1</HD${k[1]}>`).join("");
	return [
		{ key: "main", file: file("main"), xml: wrap("main", keys.map((k) => [1, k]), payer + tag("HLOC", ctx.address) + tag("HSTI", ctx.sti_name) + fields + marks + sign) },
		...x.annexes.map((a) => ({ key: a.key, file: file(a.key), xml: wrap(a.key, [[2, "main"]], payer + annexBody(a) + sign) })),
	];
}

module.exports = { VER, SUBS, ROWS, INPUTS, TEXT_INPUTS, lines, compute, package: package_, _test: { calcRows, d2Rows, assemble, d4Sums } };
