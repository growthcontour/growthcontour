"use strict";

/**
 * Податкова декларація з податку на прибуток підприємств (наказ Мінфіну № 897) з додатками.
 * Форми: J0100129 і додаток РІ J0111829 — періоди 2025 року і I–II квартали 2026 року; з трьох кварталів 2026 року — J0100130 і
 * додатки РІ (J0111830), АМ (J0110630), АВ (J0111630), ЗП (J0111430), ПЗ (J0111330).
 * Рядки — з кодами форми, у гривнях без копійок, наростаючим підсумком з 1 січня. Дохід і фінансовий результат — з книги за
 * П(С)БО, різниці — з реєстру (controllers/profit.js). Рядок 18 — рядок 17 попередньої декларації року (поданої, а якщо її
 * немає — розрахунок за книгою). Рядки 05, 16 і 20 рахуються з додатків ПЗ, ЗП і АВ, дані яких вводяться у звіті.
 * Уточнююча: рядки 29–37 порівнюють суми з останньою поданою за той самий період.
 *   rowsOf(o) — чистий розрахунок рядків; compute(req, org, def, p, inputs, ctx) — з обліку; documents(...) — поля XML пакета.
 */
const money = require("../../../helpers/money");
const { httpErr } = require("./db");
const schema = require("./schema");
const { lines } = require("./vatdecl");
const profit = require("./profit");
const { sumsOf } = require("./decl-sums");
const mpz = require("./mpz");
const registers = require("./profit-registers");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const AV_INPUTS = ["AV.R001G3", "AV.R011G3", "AV.R012G3", "AV.R013G3", "AV.R014G3", "AV.R015G3", "AV.R002G3", "AV.R003G3", "AV.object"];
const ZP_INPUTS = ["ZP.R0161G3", "ZP.R0163G3", "ZP.R0165G3"];
const INPUTS = [...AV_INPUTS, ...ZP_INPUTS, ...mpz.INPUTS, "R023G3", "R032G3", "R033G3", "R036G3", "R037G3"];
const TEXTS = { payer: ["", "financial"] };
const inputCodes = () => [...INPUTS, ...Object.keys(TEXTS), "pz"];
const formsFor = (to) => (to >= "2026-09-30" ? { main: "J0100130", ri: "J0111830", am: "J0110630", av: "J0111630", zp: "J0111430", pz: "J0111330", pn: "J0111530", tc: "J0112830", cp: "J0110330", bd: "J0116030", mpz: "J0114830", mpzz: "J0114930" } : { main: "J0100129", ri: "J0111829" });
const MARK = { 1: "H1KV", 2: "HHY", 3: "H3KV", 0: "HY" };
const int = (v) => D(v).round(0);

function num(inputs, code) {
	const s = String((inputs && inputs[code]) ?? "").replace(/\s/g, "").replace(",", ".") || "0";
	if (!money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
	return int(s);
}

/** Рядок додатка АМ за податковою групою: поля R<рядок>G3–G5; НМА — ще й номер групи (G2) */
const amRow = (g) => (/^n\d$/.test(g) ? `020${g.slice(1)}` : `01${String(parseInt(g, 10)).padStart(2, "0")}`);
/** Додаток АМ у цілих гривнях: { fields, total } або null */
function amOf(diffs) {
	// Земля (група 1) у формі не показується
	const assets = diffs.assets.filter((a) => a.code !== "1");
	if (diffs.mode !== "with" || !assets.length) return null;
	const rows = new Map();
	for (const a of assets) {
		const k = amRow(a.code);
		const x = rows.get(k) || [D(0), D(0), D(0)];
		rows.set(k, [x[0].plus(a.opening), x[1].plus(a.closing), x[2].plus(a.depreciation)]);
	}
	const fields = {};
	const sums = { "0117": [D(0), D(0), D(0)], "0207": [D(0), D(0), D(0)] };
	for (const [k, v] of rows) {
		const total = sums[k.startsWith("01") ? "0117" : "0207"];
		if (k.startsWith("02")) fields[`R${k}G2`] = String(Number(k.slice(2)));
		v.forEach((x, i) => {
			fields[`R${k}G${i + 3}`] = int(x).toFixed(0);
			total[i] = total[i].plus(int(x));
		});
	}
	for (const [k, v] of Object.entries(sums)) if (v.some((x) => !x.isZero())) v.forEach((x, i) => (fields[`R${k}G${i + 3}`] = x.toFixed(0)));
	const total = sums["0117"][2].plus(sums["0207"][2]);
	fields.R00121G3 = total.toFixed(0);
	return { fields, total };
}

/** Різниці в рядках додатка РІ: сума кожного рядка — у цілих гривнях; рядок 1.2.1 дорівнює підсумку додатка АМ */
function riRows(diffs) {
	const sums = new Map();
	const am = amOf(diffs);
	for (const r of diffs.rows) if (r.applied && !(am && r.row === "1.2.1" && r.auto)) sums.set(r.row, (sums.get(r.row) || D(0)).plus(r.amount));
	if (am && !am.total.isZero()) sums.set("1.2.1", (sums.get("1.2.1") || D(0)).plus(am.total));
	const rows = profit.ROWS.filter((r) => sums.has(r.code)).map((r) => ({ code: r.code, field: r.field, name: r.name, article: r.article, dir: r.dir, value: int(sums.get(r.code)) }));
	const total = (dir) => rows.filter((r) => r.dir === dir).reduce((s, r) => s.plus(r.value), D(0));
	const increase = total("increase");
	const decrease = total("decrease");
	return { rows, increase, decrease, net: increase.minus(decrease) };
}

/** Додаток ПЗ: "фінрезультат | збільшують | зменшують | норма ПКУ | підпункт | пункт | стаття | код пільги" → { rows, total, bad } */
function exemptOf(text) {
	const rows = [];
	const bad = [];
	lines(text).forEach((l, i) => {
		const n = [0, 1, 2].map((k) => l[k] || "0");
		if (!n.every((x) => money.isNumeric(x)) || !/^\d{1,8}$/.test(l[7] || "")) return bad.push(String(i + 1));
		const v = n.map(int);
		rows.push({ result: v[0].toFixed(0), plus: v[1].toFixed(0), minus: v[2].toFixed(0), total: v[0].plus(v[1]).minus(v[2]).toFixed(0), norm: l[3] || "", sub: l[4] || "", point: l[5] || "", article: l[6] || "", code: l[7] });
	});
	return { rows, bad, total: rows.reduce((s, x) => s.plus(x.total), D(0)) };
}

/** o: { income, result, ri, rate, inputs, stan, prev: { tax, dividends, nonresident }, filed: { profit, dividends_due, nonresident_due }, pz: сума додатка ПЗ, carry: авансові внески минулого року, не враховані у зменшення (null — вводяться) } */
function rowsOf(o) {
	const rows = [];
	const v = {};
	const head = (label) => rows.push({ code: `h${rows.length}`, label, header: true, cols: [] });
	const add = (code, label, value, x = {}) => {
		v[code] = int(value);
		rows.push({ code, label, input: !!x.input, bold: !!x.bold, pay: !!x.pay, cols: [{ field: code, value: v[code].toFixed(0) }] });
	};
	const input = (code, label) => add(code, label, num(o.inputs, code), { input: true });
	const fix = o.stan === 3;
	head("Податок на прибуток");
	add("R001G3", "01 Дохід від будь-якої діяльності (за вирахуванням непрямих податків) за правилами бухгалтерського обліку", o.income);
	add("R002G3", "02 Фінансовий результат до оподаткування (прибуток або збиток)", o.result, { bold: true });
	add("R003G3", "03 РІ Різниці, які виникають відповідно до Податкового кодексу України (додаток РІ)", o.ri.net);
	add("R004G3", "04 Об'єкт оподаткування (02 + 03 РІ)", v.R002G3.plus(v.R003G3), { bold: true });
	add("R005G3", "05 ПЗ Прибуток, звільнений від оподаткування (додаток ПЗ)", o.pz || 0);
	const base = money.max(v.R004G3.minus(v.R005G3), D(0));
	add("R006G3", `06 Податок на прибуток ((04 - 05 ПЗ) × ${o.rate} %)`, base.times(o.rate).div(100, 6));
	// Додаток МПЗ: лише за рік і лише за сільськогосподарські угіддя; у декларацію — позитивна різниця
	const plots = o.mpz || null;
	const mp = {};
	if (plots) {
		for (const k of mpz.INPUTS) mp[k.slice(4)] = num(o.inputs, k);
		mp.R02G3 = plots.total;
		mp.R03G3 = mpz.PAID.reduce((s, [k]) => s.plus(mp[k]), D(0));
		mp.R04G3 = mp.R02G3.minus(mp.R03G3);
		add("R0062G3", "06.2 МПЗ Податок у вигляді мінімального податкового зобов'язання (додаток МПЗ)", money.max(mp.R04G3, D(0)));
	}
	// Додаток АВ: база — виплачені дивіденди без винятків, але не більше перевищення над оподаткованим прибутком років виплати
	const av = {};
	for (const k of AV_INPUTS) av[k.slice(3)] = num(o.inputs, k);
	av.R004G3 = money.max(av.R001G3.minus(av.object), D(0));
	av.R005G3 = money.min(money.max(av.R001G3.minus(av.R011G3).minus(av.R012G3).minus(av.R013G3).minus(av.R002G3).minus(av.R003G3), D(0)), av.R004G3);
	av.R006G3 = int(av.R005G3.times(o.rate).div(100, 6));
	// Додаток ЗП: внески з дивідендів зменшують податок у межах нарахованого, решта переноситься на наступний рік
	const zp = { R0161G3: num(o.inputs, "ZP.R0161G3"), R0162G3: av.R006G3, R0163G3: o.carry === null || o.carry === undefined ? num(o.inputs, "ZP.R0163G3") : int(o.carry), R0165G3: num(o.inputs, "ZP.R0165G3") };
	zp.R0164G3 = zp.R0162G3.plus(zp.R0163G3);
	zp.R01641G3 = money.min(zp.R0164G3, money.max(v.R006G3.minus(zp.R0161G3), D(0)));
	zp.R01642G3 = zp.R0164G3.minus(zp.R01641G3);
	zp.R016G3 = zp.R0161G3.plus(zp.R01641G3).plus(zp.R0165G3);
	add("R016G3", "16 ЗП Зменшення нарахованої суми податку (додаток ЗП)", zp.R016G3);
	add("R017G3", plots ? "17 Податок на прибуток за звітний період (06 + 06.2 МПЗ - 16 ЗП)" : "17 Податок на прибуток за звітний період (06 - 16 ЗП)", v.R006G3.plus(v.R0062G3 || 0).minus(v.R016G3));
	add("R018G3", "18 Податок на прибуток за попередній звітний період поточного року (рядок 17 попередньої декларації)", o.prev.tax || 0);
	add("R019G3", "19 Податок на прибуток, нарахований за результатами останнього кварталу (17 - 18)", v.R017G3.minus(v.R018G3), { bold: true, pay: !fix });
	head("Авансовий внесок у зв'язку з виплатою дивідендів");
	add("R020G3", "20 АВ Сума авансових внесків, нарахована за звітний період (додаток АВ)", av.R006G3);
	add("R021G3", "21 Сума авансових внесків за попередній звітний період поточного року", o.prev.dividends || 0);
	add("R022G3", "22 Сума авансових внесків за останній квартал (20 АВ - 21)", v.R020G3.minus(v.R021G3), { pay: !fix });
	head("Податок з доходів нерезидентів");
	// Реєстр доходів нерезидентів дає суму сам; без нього — введене значення
	if (o.nonres && o.nonres.count) add("R023G3", "23 ПН Сума податку, утриманого під час виплати доходів нерезидентам (додаток ПН)", o.nonres.tax);
	else input("R023G3", "23 ПН Сума податку, утриманого під час виплати доходів нерезидентам (додаток ПН)");
	add("R024G3", "24 Сума податку за попередній звітний період поточного року", o.prev.nonresident || 0);
	add("R025G3", "25 Сума податку за останній квартал (23 ПН - 24)", v.R023G3.minus(v.R024G3), { pay: !fix });
	if (fix) {
		head("Виправлення помилок");
		add("R029G3", "29 Збільшення (зменшення) податку на прибуток (рядок 19 - рядок 19 декларації, що уточнюється)", v.R019G3.minus(int(o.filed.profit || 0)), { bold: true, pay: true });
		add("R030G3", "30 Збільшення (зменшення) авансових внесків з дивідендів (рядок 22 - рядок 22 декларації, що уточнюється)", v.R022G3.minus(int(o.filed.dividends_due || 0)), { pay: true });
		input("R032G3", "32 Пеня (пп. 129.1.3 ПКУ)");
		input("R033G3", "33 Штраф 3 % суми недоплати");
		add("R034G3", "34 Збільшення (зменшення) податку з доходів нерезидентів (рядок 25 - рядок 25 декларації, що уточнюється)", v.R025G3.minus(int(o.filed.nonresident_due || 0)), { pay: true });
		input("R036G3", "36 Пеня за податком з доходів нерезидентів");
		input("R037G3", "37 Штраф 3 % за податком з доходів нерезидентів");
	}
	/** Рядок додатка: у саму декларацію не потрапляє */
	const annex = (code, label, value, x = {}) => rows.push({ code, label, input: !!x.input, bold: !!x.bold, pay: false, cols: [{ field: null, value: value.toFixed(0) }] });
	head("Додаток АВ. Авансовий внесок з виплати дивідендів");
	for (const [k, label] of [["R001G3", "1 Сума виплачених дивідендів і прирівняних до них платежів"], ["R011G3", "1.1 зокрема фізичним особам"], ["R012G3", "1.2 зокрема виплачена інститутом спільного інвестування"], ["R013G3", "1.3 зокрема з прибутку, звільненого від оподаткування"], ["R014G3", "1.4 зокрема частина чистого прибутку державних підприємств"], ["R015G3", "1.5 зокрема виплачена материнською компанією"], ["R002G3", "2 Дивіденди, отримані материнською компанією"], ["R003G3", "3 Перевищення отриманих дивідендів над виплаченими за попередній рік"], ["object", "Оподаткований прибуток років, за які виплачено дивіденди (якщо податок за ці роки сплачено; інакше 0)"]]) annex(`AV.${k}`, label, av[k], { input: true });
	annex("AV.R004G3", "4 Перевищення дивідендів над об'єктом оподаткування", av.R004G3);
	annex("AV.R005G3", "5 Сума, з якої сплачується внесок (1 - 1.1 - 1.2 - 1.3 - 2 - 3, але не більше рядка 4)", av.R005G3);
	annex("AV.R006G3", `6 Авансовий внесок (5 × ${o.rate} %), до рядка 20 АВ`, av.R006G3, { bold: true });
	head("Додаток ЗП. Зменшення нарахованого податку");
	annex("ZP.R0161G3", "16.1 Податок, сплачений за кордоном, у межах податку в Україні", zp.R0161G3, { input: true });
	annex("ZP.R0162G3", "16.2 Авансові внески з дивідендів цього періоду (додаток АВ, рядок 6)", zp.R0162G3);
	annex("ZP.R0163G3", "16.3 Авансові внески з дивідендів минулих років, не враховані у зменшення", zp.R0163G3, { input: o.carry === null || o.carry === undefined });
	annex("ZP.R0164G3", "16.4 Авансові внески, усього (16.2 + 16.3)", zp.R0164G3);
	annex("ZP.R01641G3", "16.4.1 зменшують податок цього періоду", zp.R01641G3);
	annex("ZP.R01642G3", "16.4.2 переносяться на наступний період", zp.R01642G3);
	annex("ZP.R0165G3", "16.5 Авансові внески з пунктів обміну валют і роздрібної торгівлі пальним", zp.R0165G3, { input: true });
	annex("ZP.R016G3", "16 Зменшення податку (16.1 + 16.4.1 + 16.5), до рядка 16 ЗП", zp.R016G3, { bold: true });
	if (plots) {
		head("Додаток МПЗ. Мінімальне податкове зобов'язання");
		annex("MPZ.R01G3", "01 Частка сільськогосподарського товаровиробництва, %", mp.R01G3, { input: true });
		annex("MPZ.R02G3", "02 Загальне мінімальне податкове зобов'язання (додаток МПЗ-З)", mp.R02G3);
		annex("MPZ.R03G3", "03 Сплачені податки, збори, платежі та витрати на оренду, усього", mp.R03G3);
		for (const [k, label] of mpz.PAID) annex(`MPZ.${k}`, label, mp[k], { input: true });
		annex("MPZ.R04G3", "04 Різниця (02 - 03), позитивна — до рядка 06.2 МПЗ", mp.R04G3, { bold: true });
	}
	delete av.object;
	const nonzero = (x) => (Object.values(x).some((q) => !q.isZero()) ? Object.fromEntries(Object.entries(x).filter(([, q]) => !q.isZero()).map(([k, q]) => [k, q.toFixed(0)])) : null);
	const f = (k) => v[k].toFixed(2);
	return {
		rows, v, av: nonzero(av), zp: nonzero(zp), mpz: plots ? nonzero(mp) || {} : null,
		sums: { income: f("R001G3"), object: f("R004G3"), tax: f("R017G3"), profit: f("R019G3"), dividends: f("R020G3"), dividends_due: f("R022G3"), nonresident: f("R023G3"), nonresident_due: f("R025G3"), zp_carry: zp.R01642G3.toFixed(2) },
	};
}

/* ═══ Перевірки і додатки ═══ */
const FIN = { fin_full: ["ua_pl", ["2000", "2010", "2120", "2200", "2220", "2240"], "2290", "2295"], fin_interim: ["ua_pl", ["2000", "2010", "2120", "2200", "2220", "2240"], "2290", "2295"], fin_small: ["ua_small_pl", ["2280"], "2290", null], fin_small_q: ["ua_small_pl", ["2280"], "2290", null], fin_micro: ["ua_micro_pl", ["2280"], "2290", null] };
/** Дохід і фінрезультат зі звіту про фінансові результати того самого періоду, тис. грн */
function finTotals(code, data) {
	const [form, income, plus, minus] = FIN[code];
	const val = (c) => {
		const r = (data.rows || []).find((x) => x.code === `${form}:${c}`);
		return D(r && r.cols[0] ? r.cols[0].value : 0);
	};
	return { income: income.reduce((s, c) => s.plus(val(c)), D(0)), result: val(plus).minus(minus ? val(minus) : 0) };
}
/**
 * Перевірки декларації: [{ code, name, ok, level }]; level "error" не дає вивантажити XML, "warning" — попередження.
 * o: { v, d (реєстр), p, fin: { code, status, totals }, ledger: { income, result }, prevFiled, prevNeeded, stan }
 */
function checksOf(o) {
	const out = [];
	const add = (code, ok, name, level = "error") => out.push({ code, ok: !!ok, name, level });
	const { v, d, p } = o;
	const grn = (x) => `${D(x).round(2).toString()} грн`;
	add("income", v.R001G3.sign() >= 0, "Рядок 01: дохід не може бути від'ємним");
	add("exempt", v.R005G3.lte(money.max(v.R004G3, D(0))), "Рядок 05 ПЗ: звільнений прибуток не більший за додатний об'єкт оподаткування (рядок 04)");
	add("exempt_rows", !(o.pz_bad || []).length, `Додаток ПЗ: неправильні рядки ${(o.pz_bad || []).join(", ")}. Код пільги — обов'язковий`);
	add("credit", v.R016G3.sign() >= 0 && v.R016G3.lte(v.R006G3), "Рядок 16 ЗП: зменшення не більше за нарахований податок (рядок 06)");
	add("cumulative", v.R020G3.gte(v.R021G3) && v.R023G3.gte(v.R024G3), "Рядки 20 АВ і 23 ПН — наростаючим підсумком, не менші за попередній період (рядки 21 і 24)");
	const has = (c) => d.rows.some((r) => r.applied && r.row === c);
	add("interest", !(has("3.1.1") && has("3.2.1")), "Додаток РІ: рядки 3.1.1 і 3.2.1 не заповнюються в одній декларації");
	if (o.ledger) {
		add("accounts_income", o.ledger.income.minus(o.income).abs().lte("1"), `Рядок 01 дорівнює доходам на рахунках 70–74: ${grn(o.income)} і ${grn(o.ledger.income)}`, "warning");
		add("accounts_result", o.ledger.result.minus(o.result).abs().lte("1"), `Рядок 02 дорівнює різниці рахунків класів 7 і 9: ${grn(o.result)} і ${grn(o.ledger.result)}`, "warning");
	}
	add("fin", !!o.fin, "Фінансова звітність за цей період є обов'язковим додатком — сформуйте її у звітах", "warning");
	if (o.fin && o.fin.totals) {
		const near = (a, b) => D(a).div(1000, 6).minus(b).abs().lte("1");
		add("fin_income", near(o.income, o.fin.totals.income), `Рядок 01 відповідає звіту про фінансові результати: ${D(o.income).div(1000, 1).toString()} і ${o.fin.totals.income.toString()} тис. грн`, "warning");
		add("fin_result", near(o.result, o.fin.totals.result), `Рядок 02 відповідає звіту про фінансові результати: ${D(o.result).div(1000, 1).toString()} і ${o.fin.totals.result.toString()} тис. грн`, "warning");
	}
	add("period", p.n === 0 || d.base === "quarter", "Звітний період організації — рік: квартальні декларації не подаються", "warning");
	add("previous", !o.prevNeeded || o.prevFiled, "Декларацію за попередній період року не подано — рядок 18 розраховано за книгою", "warning");
	add("no_card", d.mode === "without" || !d.no_card, `Об'єкти ОЗ і НМА без податкової групи: ${d.no_card}. Їхня амортизація в різниці не входить`, "warning");
	add("am_manual", !(d.mode === "with" && d.assets.length && d.rows.some((r) => r.row === "1.2.1" && !r.auto)), "Рядок 1.2.1 введено вручну: він не потрапляє в додаток АМ, суми додатків РІ і АМ відрізнятимуться", "warning");
	add("rates", !d.missing_rates.length, `Немає курсу НБУ: ${d.missing_rates.slice(0, 5).join(", ")}`, "warning");
	const open = d.mode === "with" ? d.hints.filter((h) => D(h.entered).isZero()) : [];
	add("hints", !open.length, `Перевірте в реєстрі різниць рядки: ${open.map((h) => h.row).join(", ")}`, "warning");
	const both = ["3.1.3", "3.1.4", "3.1.9", "3.1.13", "4.1.3", "4.1.4", "4.1.25"].filter((c) => d.rows.some((r) => r.row === c && r.auto) && d.rows.some((r) => r.row === c && !r.auto));
	add("registers", !both.length, `Рядки ${both.join(", ")} мають і реєстр, і введену вручну суму: у додатку декларації буде лише сума реєстру`, "warning");
	add("aid", !(d.rows.some((r) => r.applied && r.row === "4.1.25") && d.rows.some((r) => r.applied && r.row === "3.1.9")), "Рядки 3.1.9 БД і 4.1.25 БД одночасно не заповнюються");
	add("controlled", !(d.controlled.length && D(o.income).gt(profit.CONTROLLED.income)), `Можливі контрольовані операції (понад 10 млн грн з контрагентом): ${d.controlled.slice(0, 5).join(", ")}`, "warning");
	return out;
}
const table = (title, cols, rows, totals = []) => ({ title, cols, rows, totals });
/** Додаток РІ, розрахунок амортизації (АМ) і розшифровки рядків 01 і 02 */
function annexesOf(ri, d, accounts) {
	const m = (h) => ({ h, f: "m2" });
	const out = [];
	if (ri.rows.length)
		out.push({
			key: "ri", title: "Додаток РІ. Різниці",
			tables: [table("", [{ h: "Рядок" }, { h: "Різниця" }, { h: "Стаття ПКУ" }, m("Збільшує"), m("Зменшує")], ri.rows.map((r) => [r.code, r.name, r.article, r.dir === "increase" ? r.value.toFixed(0) : "", r.dir === "decrease" ? r.value.toFixed(0) : ""]), [
				{ label: "01 Збільшення", value: ri.increase.toFixed(0) }, { label: "02 Зменшення", value: ri.decrease.toFixed(0) }, { label: "03 РІ (01 - 02)", value: ri.net.toFixed(0) },
			])],
		});
	const applied = ri.rows.length ? d.rows.filter((r) => r.applied) : [];
	if (applied.length) out.push({ key: "ri_calc", title: "Розрахунок різниць", tables: [table("", [{ h: "Рядок" }, { h: "Дата", f: "date" }, { h: "Підстава" }, m("Сума")], applied.map((r) => [r.row, r.date || "", r.description || r.name, r.amount]))] });
	if (d.mode === "with" && d.assets.length) {
		const sum = (k) => d.assets.reduce((s, x) => s.plus(x[k]), D(0)).toFixed(2);
		out.push({ key: "am", title: "Додаток АМ. Податкова амортизація", tables: [table("", [{ h: "Група" }, m("Вартість на початок періоду"), m("Вартість на кінець періоду"), m("Амортизація за період")], d.assets.map((x) => [x.name, x.opening, x.closing, x.depreciation]), [{ label: "Амортизація, усього", value: sum("depreciation") }])] });
	}
	if (accounts.length) {
		const part = (c, title) => {
			const rows = accounts.filter((a) => a.code.startsWith(c) && !D(a.amount).isZero());
			return table(title, [{ h: "Рахунок" }, { h: "Назва" }, m("Сума")], rows.map((a) => [a.code, a.name, a.amount]), [{ label: "Усього", value: rows.reduce((s, a) => s.plus(a.amount), D(0)).toFixed(2) }]);
		};
		out.push({ key: "accounts", title: "Розшифровка рядків 01 і 02 за рахунками", tables: [part("7", "Доходи"), part("9", "Витрати")] });
	}
	return out;
}

/** ctx: { stan, filed, prev(n) → знімок поданої декларації кварталу, gl(p) → { income, result, rate }, fin(p) → звіт або null } */
async function compute(req, org, def, p, inputs, ctx) {
	const gl = await ctx.gl(p);
	const d = await profit.diffs(org, p.year, p.n, async () => gl.result);
	for (const [k, list] of Object.entries(TEXTS)) if (inputs[k] && !list.includes(inputs[k])) delete inputs[k];
	const rateOf = async (q) => (inputs.payer === "financial" ? (await require("./income").pv("UA_CIT_FINANCIAL", q.to)) || D(0) : D(q === p ? gl.rate : (await ctx.gl(q)).rate)).toString();
	const pz = exemptOf(inputs.pz);
	const last = await profit.filedProfit(org.id, p.year - 1);
	const carry = last ? sumsOf("profit", last).zp_carry : undefined;
	const nr = async (q) => {
		const list = ctx.nonres ? await ctx.nonres(q) : [];
		return { list, count: list.length, tax: list.reduce((s, x) => s.plus(x.tax), D(0)) };
	};
	const current = await nr(p);
	const plots = p.n === 0 && ctx.plots ? await ctx.plots(p) : null;
	const reg = ctx.registers ? await ctx.registers(p) : null;
	const run = async (q, g, reg, prev, stan, filed, values) => rowsOf({ mpz: q === p ? plots : null, nonres: q === p ? current : await nr(q), carry, pz: q === p ? pz.total : 0, income: g.income, result: g.result, ri: riRows(reg), rate: await rateOf(q), inputs: values, stan, prev, filed });

	// Попередній період поточного року є лише у квартальних платників
	const before = p.n || 4;
	const needed = d.base === "quarter" && before > 1;
	let prev = {};
	let prevFiled = false;
	if (needed) {
		const f = await ctx.prev(before - 1);
		prevFiled = !!f;
		if (f) prev = sumsOf("profit", f);
		else {
			const q = ctx.period(before - 1);
			prev = (await run(q, await ctx.gl(q), await profit.diffs(org, q.year, q.n, async () => (await ctx.gl(q)).result), {}, 1, {}, {})).sums;
		}
	}
	const filed = ctx.stan === 3 && ctx.filed ? sumsOf("profit", ctx.filed) : {};
	const ri = riRows(d);
	const res = await run(p, gl, d, prev, ctx.stan, filed, inputs);
	const l = await profit.uaLedger(org.id);
	const accounts = l ? await profit.resultAccounts(l, p.from, p.to) : [];
	const by = (re) => accounts.filter((a) => re.test(a.code)).reduce((s, a) => s.plus(a.amount), D(0));
	const fin = await ctx.fin(p);
	// Витрати з податку на прибуток (рахунок 98) у фінрезультат до оподаткування не входять
	const ledger = l ? { income: by(/^7[0-4]/), result: by(/^7/).minus(by(/^9(?!8)/)) } : null;
	return {
		rows: res.rows, sums: res.sums, form: formsFor(p.to).main,
		checks: checksOf({ v: res.v, pz_bad: pz.bad, d, p, income: gl.income, result: gl.result, ledger, fin: fin ? { code: fin.code, totals: finTotals(fin.code, fin) } : null, prevNeeded: needed, prevFiled }),
		annexes: [...annexesOf(ri, d, accounts), ...(plots ? [mpzTable(plots)] : [])],
		marks: { base: d.base, mode: d.mode, fin: fin ? fin.code : "", rate: await rateOf(p), ri: { rows: ri.rows.map((r) => ({ field: r.field, value: r.value.toFixed(0) })), increase: ri.increase.toFixed(0), decrease: ri.decrease.toFixed(0), net: ri.net.toFixed(0) }, am: (amOf(d) || {}).fields || null, av: res.av, zp: res.zp, pz: pz.rows, pn: current.list, ...annexFields(d, ri, reg, res.mpz, plots), financial: inputs.payer === "financial" },
		texts: [{ code: "payer", label: "Ставка податку", options: [["", "Основна"], ["financial", "Фінансова установа (крім страховика)"]], value: inputs.payer || "" }, { code: "pz", label: "Додаток ПЗ, звільнений прибуток: фінрезультат | різниці, що збільшують | різниці, що зменшують | норма ПКУ | підпункт | пункт | стаття | код пільги", rows: 2, value: String(inputs.pz || "") }],
	};
}

/* ═══ XML ═══ */
const FIN_MARKS = { fin_full: ["HF1", "HF2", "HF3", "HF4", "HF5"], fin_interim: ["HF1", "HF2"], fin_small: ["HF6", "HF7"], fin_small_q: ["HF6", "HF7"], fin_micro: ["HF8", "HF9"] };
const common = (x, p, h) => {
	const m = MARK[p.n];
	const v = { [["", "HZ", "HZN", "HZU"][x.doc_stan]]: "1", [m]: "1", HZY: String(p.year), HTIN: h.tin, HBOS: h.signer.name };
	if (h.accountant.name) v.HBUH = h.accountant.name;
	return v;
};
/** Поля декларації; h — реквізити як у декларації єдиного податку */
function values(x, p, h, data) {
	const marks = data.marks || {};
	const v = { ...common(x, p, h), [marks.base === "quarter" ? "H01" : "H02"]: "1", HNAME: h.name, HKVED: (h.kveds[0] || {}).code, HLOC: h.address, HSTI: h.authority, HKBOS: h.signer.code, HFILL: h.date };
	if (x.doc_stan === 3) (v.HZYP = String(p.year)), (v[`${MARK[p.n]}P`] = "1");
	if (/^[^@]+@[^@]+$/.test(h.email || "")) v.HEMAIL = h.email;
	const phone = String(h.phone || "").replace(/[^0-9 ()\-+.,;]/g, "");
	if (phone.length >= 4) v.HTEL = phone;
	for (const r of x.rows) for (const c of r.cols) if (c.field && !D(c.value).isZero()) v[c.field] = c.value;
	v.R006G1 = D(marks.rate).toFixed(2);
	for (const k of ["R001G3", "R002G3", "R004G3", "R006G3", "R017G3", "R019G3"]) if (v[k] === undefined) v[k] = "0";
	if (marks.ri.rows.length) v.R003G3 = marks.ri.net;
	if (marks.financial) v.H0109 = "1";
	// Рішення про незастосування різниць
	if (marks.mode === "without") v.HJ2 = "1";
	for (const k of FIN_MARKS[marks.fin] || []) v[k] = "1";
	if (h.accountant.name && h.accountant.code) v.HKBUH = h.accountant.code;
	return v;
}
/** Додатки з реєстрів: поля ТЦ, ЦП, БД, МПЗ. Без різниць у фінрезультаті додаток БД лишається інформаційним */
function annexFields(d, ri, reg, paid, plots) {
	const out = {};
	if (reg) {
		if (reg.tp.any) out.tc = reg.tp.values;
		if (reg.securities.any && d.mode === "with") out.cp = reg.securities.values;
		if (reg.charity.any) out.bd = reg.charity.values;
	}
	if (plots) Object.assign(out, { mpz: mpz.fieldsOf(plots, paid || {}).mpz, mpzz: mpz.fieldsOf(plots, paid || {}).list });
	return out;
}
const mpzTable = (x) => ({ key: "mpzz", title: "Додаток МПЗ-З. Загальне мінімальне податкове зобов'язання", tables: [table("", [{ h: "Ділянка" }, { h: "Кадастровий номер" }, { h: "Площа, га" }, { h: "Рілля, %" }, { h: "Місяців" }, { h: "Оцінка", f: "m2" }, { h: "За оцінкою", f: "m2" }, { h: "Не менше", f: "m2" }, { h: "Зобов'язання", f: "m2" }], x.rows.map((r) => [r.name, r.cadastre, r.area.toFixed(4), r.share.toFixed(2), String(r.m), (r.ngo || (r.region ? r.region.times(r.area) : D(0))).toFixed(2), (r.g13 || r.g14 || D(0)).toFixed(2), (r.g16 || r.g17 || D(0)).toFixed(2), r.total.toFixed(2)]), [{ label: "Усього", value: x.total.toFixed(0) }])] });
/** Додатки, для яких у звіті є дані: [{ key, name, mark, values }] */
function annexDocs(x, p, h, data) {
	const m = data.marks;
	const c = common(x, p, h);
	const out = [];
	if (m.ri.rows.length) out.push({ key: "ri", name: "РІ", mark: "HD6", values: { ...c, R001G3: m.ri.increase, R002G3: m.ri.decrease, R003G3: m.ri.net, ...Object.fromEntries(m.ri.rows.filter((r) => !D(r.value).isZero()).map((r) => [r.field, r.value])) } });
	if (m.am) out.push({ key: "am", name: "АМ", mark: "HD8", values: { ...c, ...m.am } });
	if (m.av) out.push({ key: "av", name: "АВ", mark: "HD1", values: { ...c, ...m.av, R006G1: D(m.rate).toFixed(2) } });
	if (m.zp) out.push({ key: "zp", name: "ЗП", mark: "HD2", values: { ...c, ...m.zp } });
	if (m.pz && m.pz.length) {
		const col = (k) => m.pz.map((r) => r[k]);
		out.push({ key: "pz", name: "ПЗ", mark: "HD7", values: { ...c, R005G3: m.pz.reduce((s, r) => s.plus(r.total), D(0)).toFixed(0), T1RXXXXG1: col("total"), T1RXXXXG2: col("result"), T1RXXXXG3: col("plus"), T1RXXXXG4: col("minus"), T2RXXXXG2S: col("norm"), T2RXXXXG3S: col("sub"), T2RXXXXG4S: col("point"), T2RXXXXG5S: col("article"), T2RXXXXG6: col("code") } });
	}
	const fix = x.doc_stan === 3 ? { HZYP: String(p.year), [`${MARK[p.n]}P`]: "1" } : {};
	for (const [key, name, mark] of [["tc", "ТЦ", "HD4"], ["cp", "ЦП", "HD9"], ["bd", "БД", "HD17"], ["mpz", "МПЗ", "HD14"], ["mpzz", "МПЗ-З", null]]) if (m[key]) out.push({ key, name, mark, values: { ...c, ...(key === "bd" ? fix : {}), ...m[key] } });
	return out;
}
/** Поля шапки, яких у додатку може не бути */
const OPTIONAL = new Set(["HBUH", "HZYP", ...Object.values(MARK)]);
/** Документи пакета: [{ form, values }], перший — декларація; { docs, missing } — missing: додатки, форм яких для періоду немає */
function documents(x, p, h, data) {
	const forms = formsFor(p.to);
	const main = { form: data.form, values: values(x, p, h, data) };
	const docs = [main];
	const missing = [];
	for (const a of annexDocs(x, p, h, data)) {
		if (!forms[a.key] || !schema.has(forms[a.key])) missing.push(a.name);
		else {
			if (a.mark) main.values[a.mark] = "1";
			const names = new Set(schema.formOf(forms[a.key]).fields.map((f) => f[0]));
			docs.push({ form: forms[a.key], values: Object.fromEntries(Object.entries(a.values).filter(([k]) => names.has(k) || !OPTIONAL.has(k))) });
		}
	}
	const ri = new Set(data.marks.ri.rows.map((r) => r.field));
	const no = (k) => !data.marks[k];
	if (no("tc") && ["R0313G3", "R0314G3"].some((f) => ri.has(f))) missing.push("ТЦ");
	if (no("bd") && ["R0319G3", "R03113G3", "R04125G3"].some((f) => ri.has(f))) missing.push("БД");
	if (no("cp") && ["R0413G3", "R0414G3"].some((f) => ri.has(f))) missing.push("ЦП");
	if ((main.values.R023G3 && !(data.marks.pn || []).length) || ((data.marks.pn || []).length && !forms.pn)) missing.push("ПН");
	for (const [i, a] of (data.marks.pn || []).entries()) {
		if (!forms.pn) break;
		main.values.HD3 = String(i + 1);
		const { HBUH, ...own } = common(x, p, h);
		delete own.HZYP;
		docs.push({ form: forms.pn, cnt: i + 1, values: { ...own, ...(HBUH ? { HBUH } : {}), ...a.values } });
	}
	return { docs, missing };
}

module.exports = { inputCodes, formsFor, compute, documents, _test: { rowsOf, riRows, amOf, exemptOf, checksOf, finTotals, annexesOf } };
