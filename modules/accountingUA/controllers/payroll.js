"use strict";

/**
 * Правила зарплати України для ядра (provider.payroll, controllers/hr/payroll.js):
 *   ПДФО з податковою соціальною пільгою (ст. 169 ПКУ), військовий збір, ЄСВ з мінімальною й максимальною базою;
 *   середня для відпусток і відряджень — Порядок № 100, для лікарняних — Порядок № 1266;
 *   індексація — Порядок № 1078, базовий місяць — останнє підвищення окладу або січень року; доплата до мінімальної зарплати (ст. 3-1 Закону про оплату праці).
 * Ставки, мінімальна зарплата, прожитковий мінімум та індекси споживчих цін — нормативні параметри з датами дії.
 */
const { D } = require("../../../helpers/money");
const { monthEnd, addDays, pad } = require("./db");
const params = () => require("../../../controllers/accounting/params");
const num = async (code, date) => D((await params().value(code, { date, country: "UA" })) || 0);

const FACTS = ["psp", "psp_children", "psp_150", "psp_150_children", "psp_200", "disability", "insurance_since", "short_insurance", "sick_100"].map((code) => ({ code, name: `modules.accountingUA.pr.f.${code}`, value: /children$/.test(code) ? "number" : "" }));
const PSP = { psp: 1, psp_children: 1, psp_150: 1.5, psp_150_children: 1.5, psp_200: 2 };
const first = (p) => `${p}-01`;
const shift = (p, n) => {
	const [y, m] = p.split("-").map(Number);
	const t = y * 12 + m - 1 + n;
	return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
};
const active = (facts, date) => facts.filter((f) => f.date_from <= date && (!f.date_to || f.date_to >= date));
const total = (list) => list.reduce((s, l) => s.plus(l.amount), D(0));
const max0 = (v) => (v.sign() > 0 ? v : D(0));

/* ═══ Податки ═══ */
/** Найбільша доступна за доходом пільга: { amount, code } — code: факт працівника */
async function relief(facts, period, income) {
	const jan = `${period.slice(0, 4)}-01-01`;
	const living = await num("UA_LIVING_WAGE_ABLE", jan);
	const limit = living.times("1.4").div(10, 0).times(10);
	// Діє лише одна пільга: обираємо більшу з доступних за доходом
	let best = { amount: D(0), code: "" };
	for (const f of active(facts, monthEnd(first(period)))) {
		if (!PSP[f.code]) continue;
		const n = /children$/.test(f.code) ? Number(f.value) || 1 : 1;
		const amount = living.div(2, 4).times(PSP[f.code]).times(n).round(2);
		if (income.gt(limit.times(n))) continue;
		if (amount.gt(best.amount)) best = { amount, code: f.code };
	}
	return best;
}
async function taxes({ period, employments, lines, before, facts, org }) {
	const { TYPES } = require("../../../controllers/hr/payroll-calc");
	const to = monthEnd(first(period));
	const deductions = [];
	const charges = [];
	const taxable = lines.filter((l) => TYPES[l.type].taxable);
	const base = total(taxable);
	if (!base.isZero()) {
		const prior = before.filter((l) => l.side === "accrual" && l.period === period && TYPES[l.type].taxable);
		const income = total(taxable.filter((l) => l.period === period)).plus(total(prior));
		// Пільга — за основним місцем роботи і лише з доходу поточного місяця
		const off = employments.some((m) => m.kind === "main") ? (await relief(facts, period, income)).amount : D(0);
		const used = off.gt(base) ? max0(base) : off;
		for (const [type, code, b] of [["income_tax", "UA_PIT", base.minus(used)], ["levy", "UA_MIL_LEVY", base]]) {
			const rate = await num(code, to);
			deductions.push({ type, period, base: b.toFixed(2), rate: rate.toString(), amount: b.times(rate).div(100).round(2).toFixed(2), note: type === "income_tax" && !used.isZero() ? `(${base.toFixed(2)} − ${used.toFixed(2)}) × ${rate.toString()} %` : `${b.toFixed(2)} × ${rate.toString()} %` });
		}
	}
	// ЄСВ — окремо за кожен місяць, за який нараховано: межі бази діють для місяця, а не для дати нарахування
	const social = lines.filter((l) => TYPES[l.type].social);
	for (const p of [...new Set(social.map((l) => l.period))].sort()) {
		const end = monthEnd(first(p));
		const wage = await num("UA_MIN_WAGE", end);
		const max = wage.times(await num("UA_ESV_MAX_BASE_MW", end));
		const disabled = active(facts, end).some((f) => f.code === "disability");
		const rate = await num(!disabled ? "UA_ESV" : org.entity_type === "sole_proprietor" ? "UA_ESV_DISABILITY_FOP" : "UA_ESV_DISABILITY", end);
		const was = before.filter((l) => l.period === p);
		const all = total(social.filter((l) => l.period === p)).plus(total(was.filter((l) => l.side === "accrual" && TYPES[l.type].social)));
		let b = all.gt(max) ? max : max0(all);
		// До мінімальної бази — основне місце роботи, повний місяць у трудових відносинах; майбутні місяці чекають свого розрахунку
		const full = employments.some((m) => m.kind === "main" && m.date_start <= first(p) && (!m.date_end || m.date_end >= end));
		const raised = p === period && full && !disabled && b.sign() > 0 && b.lt(wage);
		if (raised) b = wage;
		const paid = total(was.filter((l) => l.side === "charge" && l.type === "social"));
		const amount = b.times(rate).div(100).round(2).minus(paid);
		if (!amount.isZero()) charges.push({ type: "social", period: p, base: b.toFixed(2), rate: rate.toString(), amount: amount.toFixed(2), note: `${b.toFixed(2)} × ${rate.toString()} %${paid.isZero() ? "" : ` − ${paid.toFixed(2)}`}` });
	}
	return { deductions, charges, warnings: [] };
}

/* ═══ Середня зарплата ═══ */
/** Перший повний місяць роботи */
const firstFull = (m) => (m.date_start.slice(8) === "01" ? m.date_start.slice(0, 7) : shift(m.date_start.slice(0, 7), 1));
const monthPay = (c) => (c.pay_kind === "month" ? D(c.pay_amount).times(c.rate) : c.pay_kind === "hour" ? D(c.pay_amount).times(c.rate).times(8).times(261).div(12, 6) : D(0));
async function average({ purpose, start, history, condition, employment }) {
	const event = start.slice(0, 7);
	const from = shift(event, purpose === "trip" ? -2 : -12);
	const min = firstFull(employment);
	const months = [...history].filter(([p]) => p >= from && p >= min && p < event);
	if (purpose === "trip") {
		// Два останні місяці, робочі дні
		const days = months.reduce((s, [, h]) => s + h.work, 0);
		const sum = months.reduce((s, [, h]) => s.plus(h.wage), D(0));
		return days ? { daily: sum.div(days, 10).round(2).toFixed(2), note: `${sum.toFixed(2)} / ${days}` } : { daily: "0.00", note: "0" };
	}
	if (purpose === "sick") {
		let sum = D(0);
		let days = 0;
		for (const [p, h] of months) {
			const max = (await num("UA_MIN_WAGE", monthEnd(first(p)))).times(await num("UA_ESV_MAX_BASE_MW", monthEnd(first(p))));
			(sum = sum.plus(h.total.gt(max) ? max : h.total)), (days += h.days_sick);
		}
		if (days && !sum.isZero()) return { daily: sum.div(days, 10).round(2).toFixed(2), note: `${sum.toFixed(2)} / ${days}` };
		const pay = monthPay(condition);
		return { daily: pay.div("30.44", 10).round(2).toFixed(2), note: `${pay.toFixed(2)} / 30.44` };
	}
	const sum = months.reduce((s, [, h]) => s.plus(h.total).plus(h.sick), D(0));
	const days = months.reduce((s, [, h]) => s + h.days, 0);
	if (days && !sum.isZero()) return { daily: sum.div(days, 10).round(2).toFixed(2), note: `${sum.toFixed(2)} / ${days}` };
	const pay = monthPay(condition);
	return { daily: pay.times(12).div(365, 10).round(2).toFixed(2), note: `${pay.toFixed(2)} × 12 / 365` };
}
/** Повних місяців страхового стажу на дату */
function months(since, date) {
	const [a, b] = [since, date].map((d) => d.split("-").map(Number));
	return (b[0] - a[0]) * 12 + b[1] - a[1] - (b[2] < a[2] ? 1 : 0);
}
async function sick({ type, average: avg, facts, start }) {
	const own = Number(await params().value("UA_SICK_OWN_DAYS", { date: start, country: "UA" })) || 5;
	const now = active(facts, start);
	const has = (c) => now.find((f) => f.code === c);
	const since = has("insurance_since");
	const n = since ? months(since.date_from, start) : 0;
	const maternity = type.pay === "maternity";
	const pct = maternity || has("sick_100") || n >= 96 ? 100 : n >= 60 ? 70 : n >= 36 ? 60 : 50;
	// Найбільша денна виплата — з мінімальної зарплати останнього місяця розрахункового періоду, за стажу до 6 місяців — місяця події
	const ref = monthEnd(first(shift(start.slice(0, 7), -1)));
	const cap = (has("short_insurance") ? await num("UA_MIN_WAGE", start) : (await num("UA_MIN_WAGE", ref)).times(await num("UA_ESV_MAX_BASE_MW", start))).div("30.44", 10).round(2);
	let daily = D(avg.daily).times(pct).div(100).round(2);
	let note = `${avg.note}; ${avg.daily} × ${pct} %`;
	if (daily.gt(cap)) (daily = cap), (note += `; ≤ ${cap.toFixed(2)}`);
	return { daily: daily.toFixed(2), note, own: maternity || type.code === "sick_child" ? 0 : own, warning: !since && pct !== 100 ? "no_insurance" : null };
}

/* ═══ Індексація і мінімальна зарплата ═══ */
/** Коефіцієнт приросту: індекси місяців після базового, оприлюднені до початку розрахункового; { pct, missing } */
async function growth(base, period) {
	const threshold = (await num("UA_INDEX_THRESHOLD", first(period))).div(100);
	let all = D(1);
	let part = D(1);
	for (let p = shift(base, 1); p <= shift(period, -2); p = shift(p, 1)) {
		const x = await params().lookup("UA_CPI", { date: first(p), country: "UA" });
		// Параметр повертає останнє відоме значення: без індексу саме цього місяця рахувати не можна
		if (!x || x.date_from !== first(p)) return { pct: D(0), missing: p };
		part = part.times(D(x.value).div(100)).round(6);
		if (part.round(3).gt(threshold)) (all = all.times(part.round(3)).round(3)), (part = D(1));
	}
	return { pct: all.minus(1).times(100) };
}
async function indexation({ period, conditions, condition, share, warn }) {
	if (condition.pay_kind === "piece" || share.isZero()) return [];
	const to = monthEnd(first(period));
	const living = await num("UA_LIVING_WAGE_ABLE", to);
	const jan = `${period.slice(0, 4)}-01`;
	let base = jan;
	let fixed = D(0);
	const list = conditions.filter((c) => c.date_from <= to).sort((a, b) => (a.date_from < b.date_from ? -1 : a.date_from > b.date_from ? 1 : a.id - b.id));
	for (let i = 1; i < list.length; i++) {
		const [a, b] = [list[i - 1], list[i]];
		const m = b.date_from.slice(0, 7);
		if (m < jan || a.pay_kind !== b.pay_kind || !D(b.pay_amount).gt(a.pay_amount)) continue;
		// Підвищення, менше за суму індексації, не скасовує її: різниця лишається фіксованою
		const g = await growth(base, m);
		const due = living.times(g.pct).div(100).plus(fixed);
		const up = monthPay({ ...b, rate: 1 }).minus(monthPay({ ...a, rate: 1 }));
		fixed = max0(due.minus(up)).round(2);
		base = m;
	}
	const g = await growth(base, period);
	if (g.missing) {
		warn("no_cpi", { period: g.missing });
		return [];
	}
	const pay = monthPay({ ...condition, rate: 1 });
	const part = pay.gt(living) ? living : pay;
	const amount = part.times(g.pct).div(100).plus(fixed).times(condition.rate).times(share).round(2);
	return amount.isZero() ? [] : [{ type: "indexation", period, days: null, hours: null, base: part.toFixed(2), rate: g.pct.round(1).toString(), amount: amount.toFixed(2), source: "cost", note: `${part.toFixed(2)} × ${g.pct.round(1).toString()} %${fixed.isZero() ? "" : ` + ${fixed.toFixed(2)}`} × ${D(condition.rate).toString()} × ${share.round(4).toString()} (${base})` }];
}
async function extra(ctx) {
	const { TYPES } = require("../../../controllers/hr/payroll-calc");
	const out = await indexation(ctx);
	const wage = await num("UA_MIN_WAGE", monthEnd(first(ctx.period)));
	const need = wage.times(ctx.condition.rate).times(ctx.share).round(2);
	const have = total(ctx.lines.filter((l) => TYPES[l.type].wage));
	if (need.gt(have)) out.push({ type: "min_wage", period: ctx.period, days: null, hours: null, base: wage.toFixed(2), rate: "", amount: need.minus(have).toFixed(2), source: "cost", note: `${wage.toFixed(2)} × ${D(ctx.condition.rate).toString()} × ${ctx.share.round(4).toString()} − ${have.toFixed(2)}` });
	return out;
}

const rates = async (date) => ({ night: (await num("UA_PAY_NIGHT", date)).toString(), overtime: (await num("UA_PAY_OVERTIME", date)).toString(), offday: (await num("UA_PAY_OFFDAY", date)).toString(), idle: (await num("UA_PAY_IDLE", date)).toString() });
const net = async (date) => D(100).minus(await num("UA_PIT", date)).minus(await num("UA_MIL_LEVY", date)).div(100).toString();

/* ═══ Податковий календар ═══ */
/** Сплата податків із зарплати: ЄСВ — до 20 числа, ПДФО і збір — за 30 днів після місяця (якщо не сплачено з виплатою) */
async function calendar(idOrg, year) {
	const { workday } = require("./fop");
	// Зарплата й інші виплати фізособам: нарахування того самого податку за місяць складаються
	const by = new Map();
	for (const r of [...(await require("../../../controllers/hr/payroll").taxTotals(idOrg, `${year - 1}-12`, `${year}-12`)), ...(await require("./persons").taxTotals(idOrg, `${year - 1}-12`, `${year}-12`))]) {
		const k = `${r.period}|${r.type}`;
		by.set(k, { ...r, amount: D((by.get(k) || {}).amount || 0).plus(r.amount).toFixed(2) });
	}
	const rows = [...by.values()];
	const reports = await reportItems(idOrg, year, [...new Set(rows.map((r) => r.period))]);
	const KIND = { social: ["payroll_esv", "esv"], income_tax: ["payroll_pit", "payroll"], levy: ["payroll_levy", "levy"] };
	const pays = rows
		.filter((r) => KIND[r.type] && D(r.amount).sign() > 0)
		.map((r) => {
			const [code, tax] = KIND[r.type];
			const date = r.type === "social" ? `${shift(r.period, 1)}-20` : addDays(monthEnd(first(r.period)), 30);
			const due = workday(date);
			return { code, kind: "pay", tax, period: r.period, date: due, date_original: due === date ? null : date, amount: r.amount, final: true, status: "planned", url: "/finance/payroll/", qty: null, title: `modules.accountingUA.cal.${code}` };
		})
		.filter((x) => x.date.slice(0, 4) === String(year));
	return [...reports, ...pays];
}
const REPORT_STATUS = { draft: "prepared", ready: "prepared", sent: "sent", accepted: "accepted", rejected: "rejected" };
/** Подання податкового розрахунку: юрособа — до 20 числа за місяць, ФОП — 40 днів після кварталу; лише за періоди з доходами */
async function reportItems(idOrg, year, periods) {
	const { pool, P, T } = require("./db");
	const { workday } = require("./fop");
	const [[org]] = await pool.query(`SELECT entity_type FROM ${T.org} WHERE id = ?`, [Number(idOrg)]);
	const quarter = !!org && org.entity_type === "sole_proprietor";
	const code = quarter ? "pit_q" : "pit_m";
	const [saved] = await pool.query(`SELECT year, n, status FROM \`${P}modules_accountingua_reports\` WHERE id_organization = ? AND code = ? AND year IN (?) ORDER BY id`, [Number(idOrg), code, [year - 1, year]]).catch(() => [[]]);
	const status = new Map(saved.map((r) => [`${r.year}|${r.n}`, r.status]));
	const list = [...new Set(periods.map((p) => (quarter ? `${p.slice(0, 4)}|${Math.ceil(Number(p.slice(5)) / 3)}` : `${p.slice(0, 4)}|${Number(p.slice(5))}`)))];
	return list
		.map((k) => {
			const [y, n] = k.split("|").map(Number);
			const end = monthEnd(`${y}-${pad(quarter ? n * 3 : n)}-01`);
			const date = quarter ? addDays(end, 40) : addDays(end, 20);
			const due = workday(date);
			return { code: "pit_declaration", kind: "report", tax: "payroll", period: quarter ? `${y}-Q${n}` : `${y}-${pad(n)}`, date: due, date_original: due === date ? null : date, amount: null, final: false, status: REPORT_STATUS[status.get(k)] || "planned", url: "/modules/accountingUA/reports/", qty: null, title: "modules.accountingUA.cal.pit_declaration" };
		})
		.filter((x) => x.date.slice(0, 4) === String(year));
}

module.exports = { relief, payroll: { facts: FACTS, rates, average, sick, extra, taxes, net, deduction_limit: 50 }, calendar, _test: { growth, months, relief } };
