"use strict";

/**
 * Кадрові правила країни. Ядро не знає трудового законодавства: види відсутностей, святкові дні, підстави звільнення,
 * нарахування відпустки дає пакет країни (sdk.hr.registerProvider). Без пакета — міжнародний набір нижче.
 *
 * Провайдер: {
 *   absences: [{ code, name (ключ тексту), mark (позначка в табелі), kind, accrual, pay }],
 *       kind: vacation — зменшує залишок щорічної відпустки; leave — інша відпустка; unpaid — без оплати; sick — лікарняний
 *             (видно лише з правом hr.private); trip — відрядження (години за графіком); absence — неявка
 *       pay: average — за середньою, sick — лікарняний, maternity — допомога фонду за весь період, idle — простій, інакше не оплачується
 *       accrual: false — дні не дають права на щорічну відпустку
 *   vacation_days: норма щорічної відпустки для нових працівників,
 *   holidays: async (year) → ["YYYY-MM-DD"] — неробочі святкові дні; days_off — вихідні, перенесені через свята,
 *   vacation: async ({ days (норма на рік), from, to, excluded: [{ from, to }] }) → нараховано днів,
 *   payroll: { … } — правила зарплати:
 *       facts: [{ code, name, value: "" | "number" }] — пільги, стаж та інші факти про працівника,
 *       rates: async (date) → { night, overtime, offday, idle } — відсотки доплат,
 *       average: async ({ purpose: vacation | sick | trip, start, history, condition, employment, facts, holidays }) → { daily, note },
 *       sick: async ({ absence, type, average, facts, start }) → { daily, note, own: днів за рахунок роботодавця, warning },
 *       extra: async (ctx: { …, conditions, condition, lines, share — частка норми, warn(code, vars) }) → рядки нарахувань (індексація, доплата до мінімальної зарплати),
 *       taxes: async ({ period, employments, lines, before, facts, org }) → { deductions, charges, warnings },
 *       net: async (date) → частка на руки для авансу,
 *       deduction_limit — частка зарплати після податків, %, понад яку утримання потребують перевірки
 *   }
 *   reasons: ["підстава звільнення", …],
 *   print: сторінка друкованих форм (?doc=order|timesheet|staffing&org=…), notice: API повідомлення державі про прийняття
 * }
 */
const { D, daysBetween } = require("./db");

const DEFAULT = {
	absences: [
		{ code: "annual", name: "hr.abs.annual", mark: "V", kind: "vacation", pay: "average" },
		{ code: "unpaid", name: "hr.abs.unpaid", mark: "U", kind: "unpaid", accrual: false },
		{ code: "sick", name: "hr.abs.sick", mark: "S", kind: "sick", pay: "sick" },
		{ code: "parental", name: "hr.abs.parental", mark: "P", kind: "leave", accrual: false },
		{ code: "trip", name: "hr.abs.trip", mark: "T", kind: "trip" },
		{ code: "truancy", name: "hr.abs.truancy", mark: "A", kind: "absence", accrual: false },
		{ code: "other", name: "hr.abs.other", mark: "O", kind: "absence" },
	],
	vacation_days: 20,
	holidays: async () => [],
	days_off: async () => [],
	vacation: async ({ days, from, to, excluded }) => D(days).times(Math.max(0, daysBetween(from, to) - excluded.reduce((s, x) => s + daysBetween(x.from, x.to), 0))).div(365, 10),
	payroll: {
		facts: [],
		rates: async () => ({ night: "0", overtime: "50", offday: "100", idle: "100" }),
		// Без пакета країни: заробіток 12 місяців на календарні дні
		average: async ({ history, start }) => {
			let total = D(0);
			let days = 0;
			for (const [p, h] of history) if (p < start.slice(0, 7)) (total = total.plus(h.total)), (days += h.days);
			return { daily: days ? total.div(days, 10).round(2).toFixed(2) : "0.00", note: `${total.toFixed(2)} / ${days}` };
		},
		sick: async ({ average }) => ({ daily: average.daily, note: average.note, own: Infinity }),
		extra: async () => [],
		taxes: async () => ({ deductions: [], charges: [], warnings: [] }),
		net: async () => "1",
	},
	reasons: [],
	work_mark: "W",
};
const KINDS = ["vacation", "leave", "unpaid", "sick", "trip", "absence"];
const PROVIDERS = new Map();

function register(country, p) {
	if (!/^[A-Z]{2}$/.test(String(country || "")) || !p || !Array.isArray(p.absences)) throw new Error(`Bad HR provider ${country}`);
	const codes = new Set();
	for (const a of p.absences) {
		if (!/^[a-z][a-z0-9_]{1,31}$/.test(a.code) || codes.has(a.code) || !KINDS.includes(a.kind) || !a.name) throw new Error(`HR provider ${country}: absence ${a.code}`);
		codes.add(a.code);
	}
	PROVIDERS.set(country, { ...DEFAULT, ...p, payroll: { ...DEFAULT.payroll, ...(p.payroll || {}) } });
}
const of = (country) => PROVIDERS.get(String(country || "").toUpperCase()) || DEFAULT;
async function forOrg(id) {
	const o = await require("../organizations/organizations").get(Number(id));
	return { ...of(o && o.country), org: o };
}

module.exports = { register, of, forOrg, KINDS };
