"use strict";

/**
 * Примітки до річної фінансової звітності — форма № 5 (наказ Мінфіну від 29.11.2000 № 302, електронна форма J0901301).
 *
 * Джерела показників (усі — у тисячах гривень без десяткових знаків):
 *   книга          — сальдо й обороти рахунків за рік без проводок закриття (columnData рушія форм ядра);
 *   картки активів — знос і його рух за класами: проводки зносу йдуть на спільні рахунки 131, 132, 133, 135;
 *   форми № 1 і 2  — підсумки розділів беруться округленими з балансу і звіту про фінансові результати, тому форми збігаються;
 *   взаєморозрахунки — розподіл боргу покупців за строком непогашення;
 *   бухгалтер      — показники, яких немає в обліку (обмеження прав, застава, оренда, розшифровка інвестицій …). Клітинка з
 *                    розрахунком теж змінюється: введене значення має перевагу, порожнє — знову розрахунок.
 * Введені значення — inputs звіту з ключем "N5_<поле схеми>". Рядок-залишок (інші, поточний рахунок, до 12 місяців) добирає
 * різницю до підсумку. Розділи XIV і XV (сільське господарство) показуються, якщо їх увімкнено (n5_agri).
 */
const money = require("../../../helpers/money");
const schema = require("./schema");
const { pool, P, httpErr, ymd } = require("./db");

const DOC = "J0901301";
const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const PREFIX = "N5_";
const FIELDS = new Set(schema.formOf(DOC).fields.map((f) => f[0]));
/** Клітинки, які можна вводити: усі числові поля форми */
const INPUTS = [...FIELDS].filter((f) => /^R\d+G\d+$/.test(f)).map((f) => PREFIX + f);
const sum = (list) => list.reduce((a, x) => a.plus(x || 0), D(0));
const key = (code, g) => `R${code}G${g}`;

/* ═══ Рядки форми ═══ */
const INTANGIBLE = [["0010", "121", "Права користування природними ресурсами"], ["0020", "122", "Права користування майном"], ["0030", "123", "Права на комерційні позначення"], ["0040", "124", "Права на об'єкти промислової власності"], ["0050", "125", "Авторське право та суміжні з ним права"], ["0070", "127", "Інші нематеріальні активи"]];
const TANGIBLE = [
	["0100", "101", "Земельні ділянки"], ["0105", "100", "Інвестиційна нерухомість"], ["0110", "102", "Капітальні витрати на поліпшення земель"], ["0120", "103", "Будинки, споруди та передавальні пристрої"], ["0130", "104", "Машини та обладнання"],
	["0140", "105", "Транспортні засоби"], ["0150", "106", "Інструменти, прилади, інвентар (меблі)"], ["0160", "107", "Тварини"], ["0170", "108", "Багаторічні насадження"], ["0180", "109", "Інші основні засоби"],
	["0190", "111", "Бібліотечні фонди"], ["0200", "112", "Малоцінні необоротні матеріальні активи"], ["0210", "113", "Тимчасові (нетитульні) споруди"], ["0220", "114", "Природні ресурси"], ["0230", "115", "Інвентарна тара"],
	["0240", "116", "Предмети прокату"], ["0250", "117", "Інші необоротні матеріальні активи"],
];
const ASSET_HEADS = ["3. Початок року, первісна вартість", "4. Початок року, знос", "5. Надійшло", "6. Переоцінка вартості", "7. Переоцінка зносу", "8. Вибуло, вартість", "9. Вибуло, знос", "10. Амортизація за рік", "11. Зменшення корисності", "12. Інші зміни вартості", "13. Інші зміни зносу", "14. Кінець року, первісна вартість", "15. Кінець року, знос"];
const LEASE_HEADS = ["16. Фінансова оренда, вартість", "17. Фінансова оренда, знос", "18. Передано в операційну оренду, вартість", "19. Передано в операційну оренду, знос"];
const COST = { open: 3, flows: [[5, 1], [6, 1], [8, -1], [12, 1]], close: 14 };
const WEAR = { open: 4, flows: [[10, 1], [7, 1], [9, -1], [11, 1], [13, 1]], close: 15 };
const STOCK = [
	["0800", "20,-202,-203,-204,-205,-207,-208", "Сировина і матеріали"], ["0810", "202", "Купівельні напівфабрикати та комплектуючі вироби"], ["0820", "203", "Паливо"], ["0830", "204", "Тара і тарні матеріали"], ["0840", "205", "Будівельні матеріали"],
	["0850", "207", "Запасні частини"], ["0860", "208", "Матеріали сільськогосподарського призначення"], ["0870", "21", "Поточні біологічні активи"], ["0880", "22", "Малоцінні та швидкозношувані предмети"], ["0890", "23,24,25", "Незавершене виробництво"],
	["0900", "26,27", "Готова продукція"], ["0910", "28,-286", "Товари"],
];
const PROVISIONS = [["0710", "471", "Забезпечення на виплату відпусток працівникам"], ["0720", "472", "Забезпечення на додаткове пенсійне забезпечення"], ["0730", "473", "Забезпечення на виконання гарантійних зобов'язань"], ["0740", "", "Забезпечення на реструктуризацію"], ["0750", "", "Забезпечення на виконання обтяжливих контрактів"], ["0760", "47,-471,-472,-473", "Інші забезпечення"], ["0775", "38", "Резерв сумнівних боргів"]];
const BIO = [["1410", "Довгострокові біологічні активи — усього", ["1411", "1412", "1413", "1415"]], ["1411", "робоча худоба"], ["1412", "продуктивна худоба"], ["1413", "багаторічні насадження"], ["1415", "інші довгострокові біологічні активи"], ["1420", "Поточні біологічні активи — усього", ["1421", "1422", "1424"]], ["1421", "тварини на вирощуванні та відгодівлі"], ["1422", "біологічні активи в стані біологічних перетворень"], ["1424", "інші поточні біологічні активи"], ["1430", "Разом", ["1410", "1420"]]];
const BIO_HEADS = ["3. Початок року, вартість", "4. Початок року, амортизація", "5. Надійшло", "6. Вибуло, вартість", "7. Вибуло, амортизація", "8. Амортизація за рік", "9. Втрати від зменшення корисності", "10. Відновлення корисності", "11. Кінець року, вартість", "12. Кінець року, амортизація", "13. Справедлива вартість, початок року", "14. Надійшло", "15. Зміни вартості", "16. Вибуло", "17. Справедлива вартість, кінець року"];
const AGRO = [
	["1500", "Продукція та додаткові біологічні активи рослинництва — усього", ["1510", "1512", "1513", "1514", "1515", "1516", "1517", "1518", "1519"]], ["1510", "зернові і зернобобові"], ["1511", "з них пшениця"], ["1512", "соя"], ["1513", "соняшник"], ["1514", "ріпак"], ["1515", "цукрові буряки (фабричні)"], ["1516", "картопля"], ["1517", "плоди (зерняткові, кісточкові)"],
	["1518", "інша продукція рослинництва"], ["1519", "додаткові біологічні активи рослинництва"], ["1520", "Продукція та додаткові біологічні активи тваринництва — усього", ["1530", "1533", "1534", "1535", "1536", "1537", "1538"]], ["1530", "приріст живої маси — усього"], ["1531", "з нього великої рогатої худоби"], ["1532", "з нього свиней"], ["1533", "молоко"], ["1534", "вовна"], ["1535", "яйця"],
	["1536", "інша продукція тваринництва"], ["1537", "додаткові біологічні активи тваринництва"], ["1538", "продукція рибництва"], ["1540", "Сільськогосподарська продукція та додаткові біологічні активи — разом", ["1500", "1520"]],
];
const AGRO_HEADS = ["3. Вартість первісного визнання", "4. Витрати на біологічні перетворення", "5. Дохід від первісного визнання", "6. Витрати від первісного визнання", "7. Уцінка", "8. Виручка від реалізації", "9. Собівартість реалізації", "10. Фінансовий результат від реалізації", "11. Фінансовий результат разом"];

// Назви вписуваних рядків: заповнюються, якщо в рядку є суми
const NAMES = { R0760G1S: ["0760", "Інші забезпечення"] };
const namesFor = (values) => Object.fromEntries(Object.entries(NAMES).filter(([, [code]]) => Object.keys(values).some((f) => f.startsWith(`R${code}G`))).map(([f, [, name]]) => [f, name]));

/* ═══ Розрахунок ═══ */
/** Округлити частини так, щоб разом вийшов підсумок; більша за похибку округлення різниця лишається (її покаже контроль) */
function fit(values, target) {
	const out = values.map((v) => D(v).round(0));
	const diff = D(target).minus(sum(out));
	if (diff.isZero() || !out.length || diff.abs().gt(out.length)) return out;
	let max = 0;
	values.forEach((v, i) => D(v).abs().gt(D(values[max]).abs()) && (max = i));
	out[max] = out[max].plus(diff);
	return out;
}
/** Рух рядка: округлені потоки в сумі дають різницю залишків; похибка — на найбільший потік */
function balanceFlows(open, close, flows) {
	const out = flows.map(([v]) => D(v).round(0));
	const rest = D(close).minus(open).minus(sum(out.map((v, i) => v.times(flows[i][1]))));
	if (rest.isZero()) return out;
	let max = 0;
	flows.forEach(([v], i) => D(v).abs().gt(D(flows[max][0]).abs()) && (max = i));
	out[max] = out[max].plus(rest.times(flows[max][1]));
	return out;
}

/**
 * Форма № 5. Чистий розрахунок.
 *   turn    — дані книги (columnData): fn(name, mask, mask2) → сума в гривнях
 *   assets  — рух карток за рахунком вартості: Map(рахунок → { open, dep, impair, out, other, close, improved }), idle, full
 *   off     — сальдо позабалансових рахунків { "02", "072" }
 *   form1 / form2 — (рядок, графа 0 / 1) → сума в тисячах
 *   shares  — частки боргу покупців за строком { m12, m18, m36 } від усієї суми
 *   inputs  — введені значення
 * Повертає { rows, checks }
 */
function calc({ fn, assets, off, form1, form2, shares, inputs = {}, agri = false }) {
	const V = {};
	const rows = [];
	const checks = [];
	const k = (v) => D(v).div(1000, 10);
	const own = {};
	for (const [name, v] of Object.entries(inputs)) {
		if (!name.startsWith(PREFIX) || String(v == null ? "" : v).trim() === "") continue;
		const s = String(v).replace(/\s/g, "").replace(",", ".");
		if (!money.isNumeric(s)) throw httpErr(400, "modules.accountingUA.e.amount");
		own[name.slice(PREFIX.length)] = D(s).round(0);
	}
	const auto = {};
	/** Значення клітинки: введене або розраховане */
	const set = (code, g, v) => {
		const f = key(code, g);
		auto[f] = D(v).round(0);
		V[f] = own[f] !== undefined ? own[f] : auto[f];
		return V[f];
	};
	const get = (code, g) => V[key(code, g)] || D(0);
	const cell = (code, g, edit) => {
		const f = key(code, g);
		if (!FIELDS.has(f)) return { field: null, value: null };
		if (V[f] === undefined) set(code, g, 0);
		return { field: f, value: V[f].toString(), ...(edit ? { input: PREFIX + f, auto: (auto[f] || D(0)).toString() } : {}) };
	};
	const section = (title, heads) => rows.push({ code: `n5:${title.split(".")[0]}`, label: `Форма № 5. ${title}, тис. грн`, header: true, heads, cols: [] });
	/** edit — графи, доступні для введення (true — усі) */
	const row = (code, label, graphs, { edit = [], bold = false } = {}) =>
		rows.push({ code: `n5:${code}`, doc: DOC, label: `${code.replace(/^0/, "")} ${label}`, bold, cols: graphs.map((g) => cell(code, g, edit === true || edit.includes(g))) });
	const totals = (code, graphs, codes) => graphs.forEach((g) => set(code, g, sum(codes.map((c) => get(c, g)))));
	const check = (code, name, a, b) => checks.push({ code: `n5:${code}`, name: D(a).eq(b) ? name : `${name} (${D(a).toString()} / ${D(b).toString()})`, ok: D(a).eq(b) });
	const list = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

	/* I, II — необоротні активи */
	const MOVE = "10,11,12";
	const none = { open: 0, dep: 0, impair: 0, out: 0, other: 0, close: 0, improved: 0 };
	const part = (list0, open, close, wearOpen, wearClose) => {
		const x = list0.map(([, a]) => {
			const reg = assets.byAccount.get(a) || none;
			const up = fn("corr", a, "41");
			const down = fn("corr", "41,975", a);
			const inside = fn("corr", a, MOVE).minus(fn("corr", MOVE, a));
			const got = fn("dt", a).minus(up).minus(fn("corr", a, MOVE)).minus(reg.improved);
			const gone = fn("ct", a).minus(down).minus(fn("corr", MOVE, a));
			return { open: k(fn("ob", a)), close: k(fn("cb", a)), flows: [got, up.minus(down), gone, inside.plus(reg.improved)].map(k), wear: { open: k(reg.open), close: k(reg.close), flows: [reg.dep, 0, reg.out, reg.impair, reg.other].map(k) } };
		});
		const o = fit(x.map((r) => r.open), open);
		const c = fit(x.map((r) => r.close), close);
		const wo = fit(x.map((r) => r.wear.open), wearOpen);
		const wc = fit(x.map((r) => r.wear.close), wearClose);
		list0.forEach(([code], i) => {
			set(code, COST.open, o[i]);
			set(code, COST.close, c[i]);
			balanceFlows(o[i], c[i], x[i].flows.map((v, n) => [v, COST.flows[n][1]])).forEach((v, n) => set(code, COST.flows[n][0], v));
			set(code, WEAR.open, wo[i]);
			set(code, WEAR.close, wc[i]);
			balanceFlows(wo[i], wc[i], x[i].wear.flows.map((v, n) => [v, WEAR.flows[n][1]])).forEach((v, n) => set(code, WEAR.flows[n][0], v));
			for (const m of [COST, WEAR]) {
				const end = get(code, m.open).plus(sum(m.flows.map(([g, s]) => get(code, g).times(s))));
				if (!end.eq(get(code, m.close))) check(`${code}.${m.close}`, `Форма № 5, рядок ${code.replace(/^0/, "")}: рух за рік не дає залишку на кінець року (графа ${m.close})`, end, get(code, m.close));
			}
		});
	};
	const WIDE = list(3, 15);
	const EDIT = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15];
	part(INTANGIBLE, form1("1001", 0), form1("1001", 1), form1("1002", 0), form1("1002", 1));
	section("I. Нематеріальні активи", ASSET_HEADS);
	for (const [code, , name] of INTANGIBLE) row(code, name, WIDE, { edit: EDIT });
	totals("0080", WIDE, INTANGIBLE.map((r) => r[0]));
	row("0080", "Разом", WIDE, { bold: true });
	{
		const a = "19,-191";
		const [o, c] = [D(form1("1050", 0)), D(form1("1050", 1))];
		const [got, gone] = balanceFlows(o, c, [[k(fn("dt", a)), 1], [k(fn("ct", a)), -1]]);
		(set("0090", 3, o), set("0090", 14, c), set("0090", 5, got), set("0090", 8, gone));
		row("0090", "Гудвіл", WIDE, { edit: [5, 6, 8, 11, 12] });
	}
	section("I. Довідково про нематеріальні активи", ["3. Сума"]);
	for (const [c, n] of [["0081", "вартість активів, щодо яких є обмеження права власності"], ["0082", "вартість оформлених у заставу"], ["0083", "вартість створених підприємством"], ["0084", "вартість отриманих за рахунок цільових асигнувань"], ["0085", "накопичена амортизація активів, щодо яких є обмеження права власності"]]) row(c, n, [3], { edit: true });

	const cost2 = (i) => D(form1("1011", i)).plus(form1("1016", i));
	const wear2 = (i) => D(form1("1012", i)).plus(form1("1017", i));
	part(TANGIBLE, cost2(0), cost2(1), wear2(0), wear2(1));
	section("II. Основні засоби", [...ASSET_HEADS, ...LEASE_HEADS]);
	for (const [code, , name] of TANGIBLE) row(code, name, list(3, 19), { edit: [...EDIT, 16, 17, 18, 19] });
	totals("0260", list(3, 19), TANGIBLE.map((r) => r[0]));
	row("0260", "Разом", list(3, 19), { bold: true });
	section("II. Довідково про основні засоби", ["3. Сума"]);
	set("0263", 3, k(assets.idle));
	set("0264", 3, k(assets.full));
	set("0265", 3, k(fn("corr", "286", "10,11")));
	for (const [c, n] of [
		["0261", "вартість основних засобів, щодо яких є обмеження права власності"], ["0262", "вартість оформлених у заставу основних засобів"], ["0263", "залишкова вартість основних засобів, що тимчасово не використовуються"], ["0264", "первісна вартість повністю амортизованих основних засобів"],
		["02641", "основні засоби орендованих єдиних майнових комплексів"], ["0265", "вартість основних засобів, призначених для продажу"], ["02651", "залишкова вартість основних засобів, утрачених унаслідок надзвичайних подій"], ["0266", "вартість основних засобів, придбаних за рахунок цільового фінансування"],
		["0267", "вартість основних засобів, взятих в операційну оренду"], ["0268", "знос основних засобів, щодо яких є обмеження права власності"], ["0269", "вартість інвестиційної нерухомості, оціненої за справедливою вартістю"],
	]) row(c, n, [3], { edit: true });
	for (const [c, list0, cap] of [["0080", ["1001", "1002"], "Нематеріальні активи"], ["0260", [], "Основні засоби"]])
		for (const i of [0, 1]) {
			const when = i ? "на кінець року" : "на початок року";
			check(`${c}.${i}`, `${cap}, первісна вартість ${when}: форма № 5 і баланс`, get(c, i ? 14 : 3), list0.length ? form1(list0[0], i) : cost2(i));
			check(`${c}.w${i}`, `${cap}, знос ${when}: картки активів і рахунки зносу`, get(c, i ? 15 : 4), list0.length ? form1(list0[1], i) : wear2(i));
		}

	/* III — капітальні інвестиції */
	const CAPEX = [["0280", "151", "Капітальне будівництво"], ["0290", "152", "Придбання (виготовлення) основних засобів"], ["0300", "153", "Придбання (виготовлення) інших необоротних матеріальних активів"], ["0310", "154", "Придбання (створення) нематеріальних активів"], ["0320", "155", "Придбання (вирощування) довгострокових біологічних активів"], ["0330", "15,-151,-152,-153,-154,-155", "Інші"]];
	const capEnd = fit(CAPEX.map(([, a]) => k(fn("cb", a))), form1("1005", 1));
	CAPEX.forEach(([c, a], i) => (set(c, 3, k(fn("dt", a))), set(c, 4, capEnd[i])));
	totals("0340", [3, 4], CAPEX.map((r) => r[0]));
	section("III. Капітальні інвестиції", ["3. За рік", "4. На кінець року"]);
	for (const [c, , n] of CAPEX) row(c, n, [3, 4], { edit: [3] });
	row("0340", "Разом", [3, 4], { bold: true });
	row("0341", "із рядка 340: капітальні інвестиції в інвестиційну нерухомість", [3], { edit: true });
	row("0342", "із рядка 340: фінансові витрати, включені до капітальних інвестицій", [3], { edit: true });
	check("0340", "Капітальні інвестиції на кінець року: форма № 5 і баланс", get("0340", 4), form1("1005", 1));

	/* IV — фінансові інвестиції */
	const rest = (total, codes, g) => D(total).minus(sum(codes.map((c) => get(c, g))));
	const manual = (codes, graphs) => codes.forEach((c) => graphs.forEach((g) => set(c, g, 0)));
	manual(["0360", "0370", "0380", "0390", "0400"], [3, 4, 5]);
	manual(["0350"], [5]);
	(set("0350", 3, D(k(fn("dt", "141"))).round(0).minus(get("0360", 3)).minus(get("0370", 3))), set("0350", 4, rest(form1("1030", 1), ["0360", "0370"], 4)));
	(set("0410", 3, D(k(fn("dt", "14,35,-141,-351"))).round(0).minus(sum(["0380", "0390", "0400"].map((c) => get(c, 3))))), set("0410", 4, rest(form1("1035", 1), ["0380", "0390", "0400"], 4)), set("0410", 5, rest(form1("1160", 1), ["0350", "0360", "0370", "0380", "0390", "0400"], 5)));
	const INV = [["0350", "За методом участі в капіталі: в асоційовані підприємства"], ["0360", "в дочірні підприємства"], ["0370", "у спільну діяльність"], ["0380", "Інші: в частки і паї у статутному капіталі інших підприємств"], ["0390", "в акції"], ["0400", "в облігації"], ["0410", "інші"]];
	totals("0420", [3, 4, 5], INV.map((r) => r[0]));
	section("IV. Фінансові інвестиції", ["3. За рік", "4. На кінець року, довгострокові", "5. На кінець року, поточні"]);
	for (const [c, n] of INV) row(c, n, [3, 4, 5], { edit: true });
	row("0420", "Разом", [3, 4, 5], { bold: true });
	manual(["0422", "0423", "0425", "0426"], [3]);
	(set("0421", 3, rest(form1("1035", 1), ["0422", "0423"], 3)), set("0424", 3, rest(form1("1160", 1), ["0425", "0426"], 3)));
	for (const [c, n] of [["0421", "інші довгострокові інвестиції — за собівартістю"], ["0422", "інші довгострокові — за справедливою вартістю"], ["0423", "інші довгострокові — за амортизованою собівартістю"], ["0424", "поточні інвестиції — за собівартістю"], ["0425", "поточні — за справедливою вартістю"], ["0426", "поточні — за амортизованою собівартістю"]]) row(c, n, [3], { edit: true });
	check("0420.4", "Довгострокові фінансові інвестиції: форма № 5 і баланс", get("0420", 4), D(form1("1030", 1)).plus(form1("1035", 1)));
	check("0420.5", "Поточні фінансові інвестиції: форма № 5 і баланс", get("0420", 5), form1("1160", 1));

	/* V — доходи і витрати */
	const inc = (m) => k(fn("net", m).neg());
	const exp = (m) => k(fn("net", m));
	const PL = [
		["0440", "Операційна оренда активів", "713", ""], ["0450", "Операційна курсова різниця", "714", "945"], ["0460", "Реалізація інших оборотних активів", "712", "943"], ["0470", "Штрафи, пені, неустойки", "715", "948"], ["0480", "Утримання об'єктів житлово-комунального і соціально-культурного призначення", "", ""], ["0490", "Інші операційні доходи і витрати", null, null],
	];
	for (const [c, , i, e] of PL) if (i !== null) (set(c, 3, i ? inc(i) : 0), set(c, 4, e ? exp(e) : 0));
	const opers = PL.slice(0, 5).map((r) => r[0]);
	(set("0490", 3, rest(form2("2120"), opers, 3)), set("0490", 4, rest(form2("2180"), opers, 4)));
	(set("0491", 4, exp("944")), set("0492", 4, exp("947")));
	section("V. Доходи і витрати", ["3. Доходи", "4. Витрати"]);
	for (const [c, n] of PL) row(c, n, [3, 4], { edit: true });
	row("0491", "у тому числі відрахування до резерву сумнівних боргів", [4], { edit: true });
	row("0492", "у тому числі непродуктивні витрати і втрати", [4], { edit: true });
	const SHARE = [["0500", "Доходи і витрати від участі в капіталі: асоційовані підприємства", "72,-722,-723", "96,-962,-963"], ["0510", "дочірні підприємства", "723", "963"], ["0520", "спільна діяльність", "722", "962"]];
	const si = fit(SHARE.map((r) => inc(r[2])), form2("2200"));
	const se = fit(SHARE.map((r) => exp(r[3])), form2("2255"));
	SHARE.forEach(([c], i) => (set(c, 3, si[i]), set(c, 4, se[i])));
	for (const [c, n] of SHARE) row(c, n, [3, 4], { edit: true });
	(set("0530", 3, inc("731")), set("0540", 4, exp("951")), manual(["0550"], [3, 4]));
	(set("0560", 3, rest(form2("2220"), ["0530", "0550"], 3)), set("0560", 4, rest(form2("2250"), ["0540", "0550"], 4)));
	for (const [c, n] of [["0530", "Інші фінансові доходи і витрати: дивіденди"], ["0540", "проценти"], ["0550", "фінансова оренда активів"], ["0560", "інші фінансові доходи і витрати"]]) row(c, n, [3, 4], { edit: true });
	const OTHER = [["0570", "Інші доходи і витрати: реалізація фінансових інвестицій", "741", "971"], ["0580", "доходи від об'єднання підприємств", "", ""], ["0590", "результат оцінки корисності", "742", "972"], ["0600", "неопераційна курсова різниця", "744", "974"], ["0610", "безоплатно одержані активи", "745", null], ["0620", "списання необоротних активів", null, "976"]];
	for (const [c, , i, e] of OTHER) (i !== null && set(c, 3, i ? inc(i) : 0), e !== null && set(c, 4, e ? exp(e) : 0));
	(set("0630", 3, rest(form2("2240"), OTHER.map((r) => r[0]), 3)), set("0630", 4, rest(form2("2270"), OTHER.map((r) => r[0]), 4)));
	for (const [c, n] of [...OTHER, ["0630", "інші доходи і витрати"]]) row(c, n, [3, 4], { edit: true });
	for (const [c, n] of [["0631", "товарообмінні (бартерні) операції з продукцією (товарами, роботами, послугами)"], ["0632", "частка доходу за бартерними контрактами з пов'язаними сторонами, %"], ["0633", "фінансові витрати, включені до собівартості активів"]]) row(c, n, [3], { edit: true });
	for (const [codes, g, line, name] of [
		[[...opers, "0490"], 3, "2120", "Інші операційні доходи"], [[...opers, "0490"], 4, "2180", "Інші операційні витрати"], [SHARE.map((r) => r[0]), 3, "2200", "Дохід від участі в капіталі"], [SHARE.map((r) => r[0]), 4, "2255", "Втрати від участі в капіталі"],
		[["0530", "0550", "0560"], 3, "2220", "Інші фінансові доходи"], [["0540", "0550", "0560"], 4, "2250", "Фінансові витрати"], [[...OTHER.map((r) => r[0]), "0630"], 3, "2240", "Інші доходи"], [[...OTHER.map((r) => r[0]), "0630"], 4, "2270", "Інші витрати"],
	]) check(`v.${line}`, `${name}: форма № 5 і форма № 2`, sum(codes.map((c) => get(c, g))), form2(line));

	/* VI — грошові кошти */
	(set("0640", 3, k(fn("cb", "30"))), set("0660", 3, k(fn("cb", "31,-311,-312"))), set("0670", 3, k(fn("cb", "33"))), set("0680", 3, k(fn("cb", "351"))));
	set("0650", 3, rest(form1("1165", 1), ["0640", "0660", "0670", "0680"], 3));
	const CASH = [["0640", "Каса"], ["0650", "Поточний рахунок у банку"], ["0660", "Інші рахунки в банку (акредитиви, чекові книжки)"], ["0670", "Грошові кошти в дорозі"], ["0680", "Еквіваленти грошових коштів"]];
	totals("0690", [3], CASH.map((r) => r[0]));
	section("VI. Грошові кошти", ["3. На кінець року"]);
	for (const [c, n] of CASH) row(c, n, [3], { edit: true });
	row("0690", "Разом", [3], { bold: true });
	row("0691", "кошти, використання яких обмежено", [3], { edit: true });
	check("0690", "Грошові кошти: форма № 5 і баланс", get("0690", 3), form1("1165", 1));

	/* VII — забезпечення і резерви */
	const P7 = PROVISIONS.filter((r) => r[1] && r[0] !== "0775");
	const po = fit(P7.map(([, a]) => k(fn("ob", a).neg())), D(form1("1520", 0)).plus(form1("1660", 0)));
	const pc = fit(P7.map(([, a]) => k(fn("cb", a).neg())), D(form1("1520", 1)).plus(form1("1660", 1)));
	for (const [c, a] of PROVISIONS) {
		const i = P7.findIndex((r) => r[0] === c);
		const [open, close] = !a ? [D(0), D(0)] : i >= 0 ? [po[i], pc[i]] : [k(fn("ob", a).neg()).round(0), k(fn("cb", a).neg()).round(0)];
		const back = a ? fn("corr", a, "7,8,9") : D(0);
		const [made, used, ret] = balanceFlows(open, close, [[k(a ? fn("ct", a) : 0), 1], [k(a ? fn("dt", a).minus(back) : 0), -1], [k(back), -1]]);
		(set(c, 3, open), set(c, 4, made), set(c, 5, 0), set(c, 6, used), set(c, 7, ret), set(c, 8, 0));
		set(c, 9, get(c, 3).plus(get(c, 4)).plus(get(c, 5)).minus(get(c, 6)).minus(get(c, 7)));
	}
	totals("0780", list(3, 9), PROVISIONS.map((r) => r[0]));
	section("VII. Забезпечення і резерви", ["3. Залишок на початок року", "4. Нараховано (створено)", "5. Додаткові відрахування", "6. Використано", "7. Сторновано невикористане", "8. Очікуване відшкодування витрат", "9. Залишок на кінець року"]);
	for (const [c, , n] of PROVISIONS) row(c, n, list(3, 9), { edit: list(3, 8) });
	row("0780", "Разом", list(3, 9), { bold: true });
	for (const i of [0, 1]) check(`0780.${i}`, `Забезпечення ${i ? "на кінець" : "на початок"} року: форма № 5 і баланс`, get("0780", i ? 9 : 3).minus(get("0775", i ? 9 : 3)), D(form1("1520", i)).plus(form1("1660", i)));

	/* VIII — запаси */
	const stock = D(form1("1100", 1)).plus(form1("1110", 1));
	const se8 = fit(STOCK.map(([, a]) => k(fn("cb", a))), stock);
	STOCK.forEach(([c, a], i) => (set(c, 3, se8[i]), set(c, 4, k(fn("corr", a, "719"))), set(c, 5, k(fn("corr", "946", a)))));
	totals("0920", [3, 4, 5], STOCK.map((r) => r[0]));
	section("VIII. Запаси", ["3. Балансова вартість на кінець року", "4. Збільшення чистої вартості реалізації", "5. Уцінка"]);
	for (const [c, , n] of STOCK) row(c, n, [3, 4, 5], { edit: [4, 5] });
	row("0920", "Разом", [3, 4, 5], { bold: true });
	(set("0922", 3, k(fn("cb", "206"))), set("0924", 3, k(fn("cb", "283"))), set("0925", 3, k(off["02"])), set("0926", 3, form1("1200", 1)));
	for (const [c, n] of [["0921", "запаси, відображені за чистою вартістю реалізації"], ["0922", "запаси, передані в переробку"], ["0923", "запаси, оформлені в заставу"], ["0924", "запаси, передані на комісію"], ["0925", "активи на відповідальному зберіганні (позабалансовий рахунок 02)"], ["0926", "запаси, призначені для продажу"]]) row(c, n, [3], { edit: true });
	check("0920", "Запаси: форма № 5 і баланс", get("0920", 3), stock);

	/* IX — дебіторська заборгованість */
	const debt = D(form1("1125", 1));
	(set("0940", 3, debt), set("0940", 5, debt.times(shares.m18)), set("0940", 6, debt.times(shares.m36)));
	set("0940", 4, shares.over ? debt.times(shares.m12) : debt.minus(get("0940", 5)).minus(get("0940", 6)));
	(set("0950", 3, form1("1155", 1)), manual(["0950"], [5, 6]));
	set("0950", 4, get("0950", 3).minus(get("0950", 5)).minus(get("0950", 6)));
	set("0951", 3, k(fn("corr", "38,944", "36,37")));
	section("IX. Дебіторська заборгованість", ["3. Усього на кінець року", "4. До 12 місяців", "5. Від 12 до 18 місяців", "6. Від 18 до 36 місяців"]);
	row("0940", "Дебіторська заборгованість за товари, роботи, послуги", [3, 4, 5, 6], { edit: [4, 5, 6] });
	row("0950", "Інша поточна дебіторська заборгованість", [3, 4, 5, 6], { edit: [4, 5, 6] });
	row("0951", "списано у звітному році безнадійної заборгованості", [3], { edit: true });
	row("0952", "заборгованість з пов'язаними сторонами", [3], { edit: true });

	/* X, XI */
	(set("0960", 3, k(fn("corr", "947", "2,30,31,33"))), set("0970", 3, k(fn("corr", "375", "7"))), set("0980", 3, k(off["072"])));
	section("X. Нестачі і втрати від псування цінностей", ["3. Сума"]);
	for (const [c, n] of [["0960", "Виявлено (списано) за рік нестач і втрат"], ["0970", "Визнано заборгованістю винних осіб у звітному році"], ["0980", "Нестачі і втрати, рішення щодо винуватців яких не прийнято (позабалансовий рахунок 072)"]]) row(c, n, [3], { edit: true });
	section("XI. Будівельні контракти", ["3. Сума"]);
	for (const [c, n] of [["1110", "Дохід за будівельними контрактами за звітний рік"], ["1120", "Заборгованість на кінець звітного року: валова замовників"], ["1130", "валова замовникам"], ["1140", "з авансів отриманих"], ["1150", "Сума затриманих коштів на кінець року"], ["1160", "Вартість виконаних субпідрядниками робіт за незавершеними будівельними контрактами"]]) row(c, n, [3], { edit: true });

	/* XII — податок на прибуток */
	const diff = (a, b) => fn("corr", a, b).minus(fn("corr", b, a));
	(set("1220", 3, form1("1045", 0)), set("1225", 3, form1("1045", 1)), set("1230", 3, form1("1500", 0)), set("1235", 3, form1("1500", 1)));
	(set("1242", 3, k(diff("98", "191"))), set("1243", 3, k(diff("98", "54"))), set("1241", 3, D(form2("2300")).neg().minus(get("1242", 3)).minus(get("1243", 3))));
	(set("1251", 3, k(diff("4", "6413"))), set("1252", 3, k(diff("4", "191"))), set("1253", 3, k(diff("4", "54"))));
	(totals("1240", [3], ["1241", "1242", "1243"]), totals("1250", [3], ["1251", "1252", "1253"]), set("1210", 3, get("1241", 3).plus(get("1251", 3))));
	section("XII. Податок на прибуток", ["3. Сума"]);
	for (const [c, n, e, b] of [
		["1210", "Поточний податок на прибуток", 0], ["1220", "Відстрочені податкові активи на початок звітного року", 0], ["1225", "Відстрочені податкові активи на кінець звітного року", 0], ["1230", "Відстрочені податкові зобов'язання на початок звітного року", 0], ["1235", "Відстрочені податкові зобов'язання на кінець звітного року", 0],
		["1240", "Включено до Звіту про фінансові результати — усього", 0, 1], ["1241", "поточний податок на прибуток", 1], ["1242", "зменшення (збільшення) відстрочених податкових активів", 1], ["1243", "збільшення (зменшення) відстрочених податкових зобов'язань", 1],
		["1250", "Відображено у складі власного капіталу — усього", 0, 1], ["1251", "поточний податок на прибуток", 1], ["1252", "зменшення (збільшення) відстрочених податкових активів", 1], ["1253", "збільшення (зменшення) відстрочених податкових зобов'язань", 1],
	]) row(c, n, [3], { edit: e ? true : [], bold: !!b });
	check("1240", "Податок на прибуток: форма № 5 і форма № 2", get("1240", 3), D(form2("2300")).neg());

	/* XIV — до XIII: амортизація біологічних активів входить у рядок 1300 */
	const bioCols = (c) => list(3, 17).filter((g) => FIELDS.has(key(c, g)));
	for (const [c, , kids] of BIO) if (!kids && agri) bioCols(c).forEach((g) => set(c, g, 0));
	if (agri) for (const c of ["1410", "1420", "1430"]) totals(c, bioCols(c), BIO.find((r) => r[0] === c)[2]);

	/* XIII — використання амортизаційних відрахувань */
	const dep = get("0080", 10).plus(get("0260", 10)).plus(get("1430", 8));
	set("1300", 3, dep);
	(set("1311", 3, get("0280", 3)), set("1312", 3, get("0290", 3).plus(get("0300", 3))), set("1314", 3, get("0310", 3)));
	manual(["1315"], [3]);
	totals("1310", [3], ["1311", "1312", "1314", "1315"]);
	section("XIII. Використання амортизаційних відрахувань", ["3. Сума"]);
	for (const [c, n, e, b] of [["1300", "Нараховано за звітний рік", 0, 1], ["1310", "Використано за рік — усього", 0, 1], ["1311", "будівництво об'єктів", 1], ["1312", "придбання (виготовлення) та поліпшення основних засобів", 1], ["1313", "з них машини та обладнання", 1], ["1314", "придбання (створення) нематеріальних активів", 1], ["1315", "погашення отриманих на капітальні інвестиції позик", 1]]) row(c, n, [3], { edit: e ? true : [], bold: !!b });

	if (agri) {
		section("XIV. Біологічні активи", BIO_HEADS);
		for (const [c, n, kids] of BIO) row(c, n, list(3, 17), { edit: kids ? [] : true, bold: !!kids });
		for (const [c, n] of [["1431", "вартість біологічних активів, придбаних за рахунок цільового фінансування"], ["1432", "залишкова вартість біологічних активів, утрачених унаслідок надзвичайних подій"], ["1433", "балансова вартість біологічних активів, щодо яких є обмеження права власності"]]) row(c, n, [3], { edit: true });
		check("1430.0", "Біологічні активи на початок року: форма № 5 і баланс", get("1430", 3).plus(get("1430", 13)).minus(get("1430", 4)), D(form1("1020", 0)).plus(form1("1110", 0)));
		check("1430.1", "Біологічні активи на кінець року: форма № 5 і баланс", get("1430", 11).plus(get("1430", 17)).minus(get("1430", 12)), D(form1("1020", 1)).plus(form1("1110", 1)));
		section("XV. Фінансові результати від первісного визнання та реалізації сільськогосподарської продукції", AGRO_HEADS);
		const G = list(3, 9);
		for (const [c, , kids] of AGRO) {
			if (kids) continue;
			G.forEach((g) => set(c, g, 0));
			set(c, 10, get(c, 8).minus(get(c, 9)));
			set(c, 11, get(c, 5).minus(get(c, 6)).plus(get(c, 10)));
		}
		for (const c of ["1500", "1520", "1540"]) totals(c, list(3, 11), AGRO.find((r) => r[0] === c)[2]);
		for (const [c, n, kids] of AGRO) row(c, n, list(3, 11), { edit: kids ? [] : G, bold: !!kids });
	} else {
		const bio = [0, 1].map((i) => D(form1("1020", i)).plus(form1("1110", i)));
		if (bio.some((v) => !v.isZero())) checks.push({ code: "n5:agri", name: "У балансі є біологічні активи: увімкніть розділи XIV і XV форми № 5", ok: false });
	}
	return { rows, checks };
}

/* ═══ Дані ═══ */
/** Рух карток активів за рік за рахунком вартості */
function register(cards, from, to) {
	const byAccount = new Map();
	let idle = D(0);
	let full = D(0);
	for (const a of cards) {
		if (!a.date_in_service || a.date_in_service > to || (a.date_disposed && a.date_disposed < from)) continue;
		if (!byAccount.has(a.account)) byAccount.set(a.account, { open: D(0), dep: D(0), impair: D(0), out: D(0), other: D(0), close: D(0), improved: D(0) });
		const x = byAccount.get(a.account);
		const before = a.date_in_service < from;
		const opening = D(a.opening);
		const had = before ? opening.plus(a.dep_before).plus(a.impair_before) : D(0);
		const cost = D(a.cost).plus(a.change_before).plus(a.change_year);
		let wear = opening.plus(a.dep_before).plus(a.impair_before).plus(a.dep_year).plus(a.impair_year);
		let dep = D(a.dep_year).plus(before ? 0 : a.dep_before);
		const gone = !!a.date_disposed && a.date_disposed <= to;
		if (gone && a.final_rest) {
			// Малоцінні активи: решту вартості списує вибуття
			const last = cost.minus(wear).minus(a.salvage || 0).round(2);
			if (last.sign() > 0) ((dep = dep.plus(last)), (wear = wear.plus(last)));
		}
		x.open = x.open.plus(had);
		x.dep = x.dep.plus(dep);
		x.impair = x.impair.plus(a.impair_year).plus(before ? 0 : a.impair_before);
		x.other = x.other.plus(before ? 0 : opening);
		x.improved = x.improved.plus(a.improved_year);
		if (gone) x.out = x.out.plus(wear);
		else {
			x.close = x.close.plus(wear);
			if (a.kind !== "intangible") {
				if (a.conserved) idle = idle.plus(cost.minus(wear));
				if (cost.sign() > 0 && cost.minus(wear).minus(a.salvage || 0).sign() <= 0) full = full.plus(cost);
			}
		}
	}
	return { byAccount, idle, full };
}
async function loadCards(org, from, to) {
	const fa = require("../../../controllers/accounting/assets");
	await fa.ready();
	const { map } = await fa.chartOf(org.id);
	const [rows] = await pool.query(
		`SELECT a.id, a.kind, a.account, a.cost, a.salvage, a.method, a.opening_accumulated, a.date_in_service, a.date_disposed,
		        COALESCE((SELECT SUM(d.amount) FROM \`${P}fa_depreciation\` d WHERE d.id_asset = a.id AND d.period < ?), 0) AS dep_before,
		        COALESCE((SELECT SUM(d.amount) FROM \`${P}fa_depreciation\` d WHERE d.id_asset = a.id AND d.period >= ? AND d.period <= ?), 0) AS dep_year
		   FROM \`${P}fa_assets\` a WHERE a.id_organization = ? AND a.status IN ('in_service', 'disposed') AND a.date_in_service <= ? AND (a.date_disposed IS NULL OR a.date_disposed >= ?)`,
		[from.slice(0, 7), from.slice(0, 7), to.slice(0, 7), org.id, to, from]
	);
	const [evs] = rows.length
		? await pool.query(`SELECT id_asset, type, amount, date_event FROM \`${P}fa_events\` WHERE status = 'posted' AND id_asset IN (?) AND date_event <= ? ORDER BY date_event, id`, [rows.map((r) => r.id), to])
		: [[]];
	const by = new Map();
	for (const e of evs) by.set(Number(e.id_asset), [...(by.get(Number(e.id_asset)) || []), e]);
	return rows.map((a) => {
		const list = by.get(Number(a.id)) || [];
		const total = (types, year) => sum(list.filter((e) => types.includes(e.type) && ymd(e.date_event) >= from === year).map((e) => e.amount)).toString();
		const pause = list.filter((e) => ["conservation", "reactivation"].includes(e.type)).slice(-1)[0];
		return {
			kind: a.kind, account: a.account || map.defaults[a.kind] || "", cost: String(a.cost), salvage: String(a.salvage || 0), opening: String(a.opening_accumulated || 0), date_in_service: ymd(a.date_in_service), date_disposed: a.date_disposed ? ymd(a.date_disposed) : null,
			dep_before: String(a.dep_before), dep_year: String(a.dep_year), change_before: total(["improvement", "revaluation"], false), change_year: total(["improvement", "revaluation"], true), improved_year: total(["improvement"], true),
			impair_before: total(["impairment"], false), impair_year: total(["impairment"], true), conserved: !!pause && pause.type === "conservation", final_rest: fa.LOW_VALUE_METHODS.includes(a.method),
		};
	});
}

const months = (d, n) => {
	const [y, m, day] = d.split("-").map(Number);
	const i = y * 12 + (m - 1) - n;
	return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-${String(Math.min(day, new Date(Date.UTC(Math.floor(i / 12), (i % 12) + 1, 0)).getUTCDate())).padStart(2, "0")}`;
};
/**
 * Частки боргу за віком: оплати закривають найдавніші документи. parties — [[{ amount, date }]] у валюті книги; over — є борг
 * понад 36 місяців (графи для нього у формі немає, він лише у графі 3).
 */
function ageShares(parties, to) {
	const [d12, d18, d36] = [12, 18, 36].map((n) => months(to, n));
	const b = { m12: D(0), m18: D(0), m36: D(0), old: D(0) };
	for (const rows of parties) {
		let paid = sum(rows.filter((r) => D(r.amount).sign() < 0).map((r) => r.amount)).neg();
		for (const r of rows.filter((x) => D(x.amount).sign() > 0).sort((x, y) => x.date.localeCompare(y.date))) {
			const v = D(r.amount);
			const left = v.gt(paid) ? v.minus(paid) : D(0);
			paid = v.gt(paid) ? D(0) : paid.minus(v);
			const g = r.date > d12 ? "m12" : r.date > d18 ? "m18" : r.date > d36 ? "m36" : "old";
			b[g] = b[g].plus(left);
		}
	}
	const all = b.m12.plus(b.m18).plus(b.m36).plus(b.old);
	if (all.isZero()) return { m12: "1", m18: "0", m36: "0", over: false };
	return { m12: b.m12.div(all, 10).toString(), m18: b.m18.div(all, 10).toString(), m36: b.m36.div(all, 10).toString(), over: !b.old.isZero() };
}
async function loadAges(org, to) {
	const [rows] = await pool.query(`SELECT id_party, currency, amount, doc_date FROM \`${P}settlements\` WHERE id_organization = ? AND party_type = 'client' AND doc_date <= ? ORDER BY id_party, currency, doc_date, id`, [org.id, to]);
	if (!rows.length) return ageShares([], to);
	const base = await require("../../../controllers/orders/currency").getBase();
	const rates = new Map();
	const parties = new Map();
	for (const r of rows) {
		if (r.currency !== base && !rates.has(r.currency)) rates.set(r.currency, (await require("../../../controllers/finance/rates").convert("1", r.currency, base, to)).rate);
		const k = `${r.id_party}:${r.currency}`;
		parties.set(k, [...(parties.get(k) || []), { amount: D(r.amount).times(rates.get(r.currency) || 1).toString(), date: ymd(r.doc_date) }]);
	}
	return ageShares([...parties.values()].filter((l) => sum(l.map((r) => r.amount)).sign() > 0), to);
}
async function loadOff(idLedger, to) {
	const [rows] = await pool.query(
		`SELECT a.code, SUM(b.dt_amount - b.ct_amount) AS bal FROM \`${P}accounting_balances\` b JOIN \`${P}accounting_accounts\` a ON a.id = b.id_account WHERE b.id_ledger = ? AND b.period <= ? AND a.type = 'off_balance' GROUP BY a.code`,
		[idLedger, to]
	);
	const of = (p) => sum(rows.filter((r) => String(r.code).startsWith(p)).map((r) => r.bal)).toString();
	return { "02": of("02"), "072": of("072") };
}

/** Рядки форми № 5: done — розраховані форми звіту (код → Map(рядок → [графи])) */
async function compute(org, idLedger, p, done, inputs, agri) {
	const st = require("../../../controllers/accounting/statements");
	const data = await st.columnData(idLedger, p.from.slice(0, 7), p.to.slice(0, 7));
	const of = (form) => (code, i = 0) => (done.get(form).get(code) || [])[i] || "0";
	return calc({
		fn: (name, a, b) => st.fnValue(data, name, a, b), assets: register(await loadCards(org, p.from, p.to), p.from, p.to), off: await loadOff(idLedger, p.to), form1: of("ua_balance"), form2: of("ua_pl"),
		shares: await loadAges(org, p.to), inputs, agri,
	});
}

module.exports = { DOC, INPUTS, PREFIX, namesFor, fit, balanceFlows, calc, register, ageShares, compute };
