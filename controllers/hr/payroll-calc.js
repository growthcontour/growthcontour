"use strict";

/**
 * Розрахунок зарплати без бази: рядки нарахувань за табелем, умовами праці, відсутностями і постійними нарахуваннями.
 * Кожен рядок зберігає базу, ставку, дні, години і формулу числами (note), щоб суму можна було перевірити вручну.
 *
 * Рядок: { type, period (місяць, за який нараховано), days, hours, base, rate, amount, source, id_absence, note }
 *   source: cost — витрати, reserve — забезпечення відпусток, fund — соціальний фонд, other — інші витрати
 * TYPES: taxable — податок на доходи, social — соціальні внески, average — входить у середню зарплату, wage — оплата відпрацьованого часу.
 */
const { D, addDays, daysBetween, monthEnd } = require("./db");
const { plan } = require("./time")._test;
const { conditionAt } = require("./time");

const T = (taxable, social, average, wage) => ({ taxable: !!taxable, social: !!social, average: !!average, wage: !!wage });
const TYPES = {
	salary: T(1, 1, 1, 1), piece: T(1, 1, 1, 1), allowance: T(1, 1, 1, 1), commission: T(1, 1, 1, 1), bonus: T(1, 1, 1, 1), night: T(1, 1, 1), overtime: T(1, 1, 1), offday: T(1, 1, 1), trip: T(1, 1, 1), idle: T(1, 1, 1),
	vacation: T(1, 1, 1), sick_own: T(1, 1, 1), sick_fund: T(1, 1, 1), maternity: T(0, 1, 0), vacation_comp: T(1, 1, 0), vacation_return: T(1, 1, 0), indexation: T(1, 1, 1), min_wage: T(1, 1, 1), aid: T(1, 1, 0), aid_free: T(0, 0, 0),
};
/** Види, які вносить людина: разові й постійні */
const MANUAL = ["bonus", "commission", "piece", "allowance", "aid", "aid_free"];
const DEDUCTIONS = ["garnish", "damage", "other"];
const sum = (list, k = "amount") => list.reduce((s, x) => s.plus(x[k] || 0), D(0));
const m2 = (v) => D(v).round(2).toFixed(2);
const fmt = (v) => D(v).toString();
const datesOf = (period) => {
	const out = [];
	for (let d = `${period}-01`; d <= monthEnd(period); d = addDays(d, 1)) out.push(d);
	return out;
};

/** Місячна норма годин за умовами: графік усього місяця, навіть якщо працівника прийнято посеред нього */
function norm(c, ctx) {
	let h = D(0);
	let days = 0;
	for (const d of datesOf(ctx.period)) {
		const p = D(plan(ctx.schedules.get(c.id_schedule), d, c.rate, ctx.holidays, ctx.daysOff).hours);
		if (!p.isZero()) (h = h.plus(p)), days++;
	}
	return { hours: h, days };
}
/** Оплата години за умовами */
const hourly = (c, n) => (c.pay_kind === "hour" ? D(c.pay_amount) : n.hours.isZero() ? D(0) : D(c.pay_amount).times(c.rate).div(n.hours, 10));

/**
 * Відпрацьований час. ctx: { period, conditions, schedules, holidays, daysOff, days (табель), rates: { night, overtime, offday, idle }, kinds }
 * Години на вихідний за графіком день — оплата вихідного; надурочні в робочий день — понад норму.
 */
function worked(ctx) {
	const by = new Map();
	for (const [i, d] of datesOf(ctx.period).entries()) {
		const x = ctx.days[i];
		if (!x) continue;
		const c = conditionAt(ctx.conditions, d);
		if (!c) continue;
		const w = by.get(c.id) || by.set(c.id, { c, days: 0, normal: D(0), night: D(0), overtime: D(0), offday: D(0), holiday: D(0), idle: D(0) }).get(c.id);
		const kind = ctx.kinds.get(x.code);
		if (kind && kind.pay === "idle") {
			w.idle = w.idle.plus(x.plan);
			continue;
		}
		if (x.code !== "work" && !(kind && kind.kind === "trip")) continue;
		if (D(x.hours).isZero()) continue;
		w.days++;
		w.night = w.night.plus(x.night);
		if (D(x.plan).isZero()) w.offday = w.offday.plus(x.hours);
		else {
			w.normal = w.normal.plus(D(x.hours).minus(x.overtime));
			w.overtime = w.overtime.plus(x.overtime);
			w.holiday = w.holiday.plus(x.holiday);
		}
	}
	const lines = [];
	for (const w of by.values()) {
		const n = norm(w.c, ctx);
		const h = hourly(w.c, n);
		const push = (type, hours, rate, k) => {
			if (hours.isZero() || h.isZero()) return;
			lines.push({ type, period: ctx.period, days: type === "salary" ? w.days : null, hours: fmt(hours), base: m2(h), rate: String(rate), amount: m2(h.times(hours).times(k)), source: "cost", note: `${fmt(h.round(4))} × ${fmt(hours)}${rate === "" ? "" : ` × ${fmt(D(k).times(100))} %`}` });
		};
		if (w.c.pay_kind === "month" && !w.normal.isZero()) {
			const full = D(w.c.pay_amount).times(w.c.rate);
			lines.push({ type: "salary", period: ctx.period, days: w.days, hours: fmt(w.normal), base: m2(full), rate: "", amount: m2(full.times(w.normal).div(n.hours, 10)), source: "cost", note: `${m2(full)} × ${fmt(w.normal)} / ${fmt(n.hours)}` });
		} else if (w.c.pay_kind === "hour") push("salary", w.normal, "", 1);
		push("night", w.night, ctx.rates.night, D(ctx.rates.night).div(100));
		push("overtime", w.overtime, ctx.rates.overtime, D(100).plus(ctx.rates.overtime).div(100));
		// Святковий за графіком (змінна робота) — друга оплата; робота у вихідний — повна подвійна
		push("offday", w.holiday, ctx.rates.offday, D(ctx.rates.offday).div(100));
		push("offday", w.offday, ctx.rates.offday, D(100).plus(ctx.rates.offday).div(100));
		push("idle", w.idle, ctx.rates.idle, D(ctx.rates.idle).div(100));
	}
	return lines;
}
/** Частка відпрацьованої норми місяця: для надбавок і доплат, пропорційних часу */
function share(ctx, lines) {
	const c = conditionAt(ctx.conditions, monthEnd(ctx.period)) || ctx.conditions[ctx.conditions.length - 1];
	const n = norm(c, ctx).hours;
	const h = sum(lines.filter((l) => l.type === "salary"), "hours");
	return n.isZero() ? D(0) : h.gt(n) ? D(1) : h.div(n, 10);
}
/** Постійні й разові нарахування: відсоток — від окладу за відпрацьований час, постійна сума — пропорційно часу, разова — повністю */
function items(list, ctx, lines) {
	const salary = sum(lines.filter((l) => ["salary", "piece"].includes(l.type)));
	const part = share(ctx, lines);
	return list
		.map((x) => {
			const pct = x.mode === "percent";
			const amount = pct ? salary.times(x.amount).div(100) : x.once ? D(x.amount) : D(x.amount).times(part);
			return { type: x.type, period: ctx.period, days: null, hours: null, base: pct ? m2(salary) : m2(x.amount), rate: pct ? fmt(x.amount) : "", amount: m2(amount), source: "cost", note: pct ? `${m2(salary)} × ${fmt(x.amount)} %` : x.once ? x.note || "" : `${m2(x.amount)} × ${fmt(part.round(4))}`, id_item: x.id };
		})
		.filter((l) => !D(l.amount).isZero());
}
/** Дні відсутності за місяцями: Map(YYYY-MM → днів), skip — неоплачувані святкові дні */
function byMonth(from, to, skip = new Set()) {
	const out = new Map();
	for (let d = from; d <= to; d = addDays(d, 1)) if (!skip.has(d)) out.set(d.slice(0, 7), (out.get(d.slice(0, 7)) || 0) + 1);
	return out;
}
/** Розподілити суму за вагами з точністю до копійки: залишок округлення — найбільшій частці */
function split(total, weights) {
	const w = weights.map((x) => D(x));
	const all = w.reduce((s, x) => s.plus(x), D(0));
	if (all.isZero()) return w.map((_, i) => (i ? "0.00" : m2(total)));
	const out = w.map((x) => D(total).times(x).div(all, 10).round(2));
	const max = w.reduce((k, x, i) => (x.gt(w[k]) ? i : k), 0);
	out[max] = out[max].plus(D(total).minus(out.reduce((s, x) => s.plus(x), D(0))));
	return out.map((x) => x.toFixed(2));
}

module.exports = { TYPES, MANUAL, DEDUCTIONS, sum, m2, fmt, datesOf, norm, worked, share, items, byMonth, split, daysBetween };
