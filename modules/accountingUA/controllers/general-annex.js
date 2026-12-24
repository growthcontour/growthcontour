"use strict";

/**
 * Додатки декларації про майновий стан і доходи (наказ Мінфіну № 859 у редакції № 119 від 26.02.2025):
 *   Ф1  (F0121215) — операції з інвестиційними активами → рядок 10.8;
 *   Ф4  (F0122215) — продаж нерухомого й рухомого майна → рядки 10.5 і 11.2;
 *   КІК (F0121815) — частка прибутку контрольованої іноземної компанії, окремий додаток на кожну → рядок 10.14.
 * Операції вводяться у звіті рядками через "|". Чисті розрахунки: rates — { pit (п. 167.1), low (п. 167.2), other (пп. 167.5.4), mil } у відсотках.
 * Результат кожного: null (операцій немає) або { line: [дохід, утримано ПДФО, утримано ВЗ, ПДФО до сплати, ВЗ до сплати], values, … }.
 */
const money = require("../../../helpers/money");
const { lines } = require("./vatdecl");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const pos = (v) => money.max(v, D(0));
const f2 = (v) => D(v).toFixed(2);
const isSum = (v) => !v || (money.isNumeric(String(v)) && D(v).sign() >= 0);
const FORMS = { f1: "F0121215", f4: "F0122215", cfc: "F0121815" };
const tax = (base, rate) => D(base).times(rate).div(100, 8).round(2);
const sumBy = (rows, k) => rows.reduce((s, r) => s.plus(r[k]), D(0));

/** Рядки введеного тексту, які пройшли перевірку, і номери помилкових */
function parse(text, make) {
	const rows = [];
	const bad = [];
	lines(text).forEach((l, i) => {
		const r = make(l);
		if (r) rows.push(r);
		else bad.push(String(i + 1));
	});
	return { rows, bad };
}

/* ═══ Ф1 ═══ */
/** "вид 1–4 | актив | дохід від продажу | витрати на придбання" */
const investOf = (text) => parse(text, (l) => (/^[1-4]$/.test(l[0]) && l[1] && l[2] && isSum(l[2]) && isSum(l[3]) ? { kind: l[0], name: l[1], income: D(l[2]).round(2), cost: D(l[3]).round(2) } : null));
/** loss — від'ємний результат попереднього року; pit, mil — утримано податковим агентом */
function f1(rows, { loss = 0, pit = 0, mil = 0 }, rates) {
	if (!rows.length && D(loss).isZero()) return null;
	const total = sumBy(rows, "income").minus(sumBy(rows, "cost"));
	const net = total.minus(loss);
	const profit = pos(net);
	const p = tax(profit, rates.pit);
	const m = tax(profit, rates.mil);
	const v = {
		R001G4: sumBy(rows, "income"), R001G5: sumBy(rows, "cost"), R001G6: total, R002G6: D(loss), R003G6: net, R031G6: profit, R032G6: pos(net.neg()),
		R004G6: p, R041G6: D(pit), R042G6: pos(p.minus(pit)), R005G6: m, R051G6: D(mil), R052G6: pos(m.minus(mil)),
	};
	const values = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, f2(x)]));
	if (rows.length) Object.assign(values, { T1RXXXXG2: rows.map((r) => r.kind), T1RXXXXG3S: rows.map((r) => r.name), T1RXXXXG4: rows.map((r) => f2(r.income)), T1RXXXXG5: rows.map((r) => f2(r.cost)), T1RXXXXG6: rows.map((r) => f2(r.income.minus(r.cost))) });
	return { line: [v.R031G6, v.R041G6, v.R051G6, v.R042G6, v.R052G6], values, loss: values.R032G6 };
}

/* ═══ Ф4 ═══ */
/** "н або р | назва | адреса або марка | не оподатковується | дохід за ставкою 5 % | дохід за ставкою 18 % | витрати на придбання" */
const saleOf = (text) =>
	parse(text, (l) => {
		const kind = String(l[0] || "").toLowerCase();
		const sums = [3, 4, 5, 6].map((i) => l[i] || "0");
		if (!["н", "р"].includes(kind) || !l[1] || !l[2] || !sums.every(isSum)) return null;
		const [free, low, full, cost] = sums.map((x) => D(x).round(2));
		// Витрати зменшують лише дохід за основною ставкою
		if (free.plus(low).plus(full).isZero() || (full.isZero() && !cost.isZero())) return null;
		return { kind, name: l[1], place: l[2], free, low, full, cost, base: pos(full.minus(cost)) };
	});
function f4(rows, { pit = 0, mil = 0 }, rates) {
	if (!rows.length) return null;
	const all = rows.map((r) => ({ ...r, lowPit: tax(r.low, rates.low), lowMil: tax(r.low, rates.mil), fullPit: tax(r.base, rates.pit), fullMil: tax(r.base, rates.mil) }));
	const values = {};
	const G = { G4: "free", G5: "low", G6: "lowPit", G7: "lowMil", G8: "full", G9: "cost", G10: "base", G11: "fullPit", G12: "fullMil" };
	for (const [kind, t, total] of [["н", "T1RXXXX", "R01"], ["р", "T2RXXXX", "R02"]]) {
		const part = all.filter((r) => r.kind === kind);
		if (!part.length) continue;
		values[`${t}G2S`] = part.map((r) => r.name);
		values[`${t}G3S`] = part.map((r) => r.place);
		for (const [g, k] of Object.entries(G)) {
			values[t + g] = part.map((r) => f2(r[k]));
			// Підсумку графи 4 у формі немає: він у рядку 3
			if (g !== "G4") values[total + g] = f2(sumBy(part, k));
		}
	}
	const p = sumBy(all, "lowPit").plus(sumBy(all, "fullPit"));
	const m = sumBy(all, "lowMil").plus(sumBy(all, "fullMil"));
	const v = { R03G3: sumBy(all, "free"), R04G3: sumBy(all, "low").plus(sumBy(all, "base")), R05G3: p, R051G3: D(pit), R052G3: pos(p.minus(pit)), R06G3: m, R061G3: D(mil), R062G3: pos(m.minus(mil)) };
	for (const [k, x] of Object.entries(v)) values[k] = f2(x);
	return { line: [v.R04G3, v.R051G3, v.R061G3, v.R052G3, v.R062G3], values, free: values.R03G3 };
}

/* ═══ КІК ═══ */
/** "назва | правова форма | адреса | частка, % | номер реєстрації | структура володіння | держава | код держави | прибуток | з нього розподілено | дивіденди (платники податку на прибуток) | дивіденди (інші) | податок, сплачений за кордоном" */
const cfcOf = (text) =>
	parse(text, (l) => {
		const sums = [8, 9, 10, 11, 12].map((i) => l[i] || "0");
		if (![0, 1, 2, 4, 5, 6].every((i) => l[i]) || !isSum(l[3]) || !l[3] || D(l[3]).gt(100) || !/^\d{3}$/.test(l[7] || "") || !sums.every(isSum)) return null;
		const [profit, paid, div, divOther, abroad] = sums.map((x) => D(x).round(2));
		if (paid.gt(profit)) return null;
		return { name: l[0], legal: l[1], address: l[2], share: f2(l[3]), number: l[4], structure: l[5], country: l[6], code: l[7], profit, paid, div, divOther, abroad };
	});
function cfc(rows, rates) {
	if (!rows.length) return null;
	const list = rows.map((r) => {
		const own = tax(r.profit.minus(r.paid), rates.pit).plus(tax(r.paid, rates.other));
		const p2 = tax(r.div, rates.low);
		const p3 = tax(r.divOther, rates.other);
		// Рядок 7 — не більше рядка 4
		const credit = r.abroad.gt(own) ? own : r.abroad;
		const v = { R01G3: r.profit, R011G3: r.paid, R02G3: r.div, R03G3: r.divOther, R04G3: own, R05G3: p2, R06G3: p3, R07G3: credit, R08G3: own.minus(credit).plus(p2).plus(p3), R09G3: tax(r.profit.plus(r.div).plus(r.divOther), rates.mil) };
		return { ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, f2(x)])), R011G1S: r.name, R011G2S: r.legal, R012G1S: r.address, R012G2: r.share, R013G1S: r.number, R013G2S: r.structure, R014G1S: r.country, R014G2: r.code };
	});
	const s = (k) => list.reduce((a, v) => a.plus(v[k]), D(0));
	return { line: [s("R01G3").plus(s("R02G3")).plus(s("R03G3")), D(0), D(0), s("R08G3"), s("R09G3")], list };
}

module.exports = { FORMS, investOf, saleOf, cfcOf, f1, f4, cfc };
