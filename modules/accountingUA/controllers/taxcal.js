"use strict";

/**
 * Податковий календар України: обов'язки, суми, пеня і штраф для ядра (controllers/accounting/tax-calendar.js).
 *   Строки — fop.calendar за профілями організації і строки реєстрації ПН / РК; стани і суми — з поданих декларацій, до
 *   подання — оцінка з книги доходів. Сплата — за статтями руху коштів: ПДВ, податок на прибуток, єдиний податок, ЄСВ, збори.
 * Відповідальність (оцінка):
 *   податки за декларацією — штраф 5 % (затримка до 30 днів) або 10 % (ст. 124 ПКУ); пеня з 91-го дня, 100 % річних облікової
 *   ставки НБУ за кожен день (пп. 129.1.3, п. 129.4); авансові внески груп 1–2 і збір — 50 % ставки; ЄСВ — 20 % і 0,1 % за день.
 */
const money = require("../../../helpers/money");
const { pool, P, addDays, monthEnd, today, orgs } = require("./db");
const fop = require("./fop");
const income = require("./income");
const vat = require("./vat");

const TR = `\`${P}modules_accountingua_reports\``;
const { D } = money;
const TAX = {
	vat_pay: "vat", vat_declaration: "vat", vat_invoice_deadline: "vat", profit_pay_q: "profit", profit_pay_y: "profit", profit_declaration_y: "profit", profit_declaration_q: "profit",
	single_advance: "single", single_pay_q: "single", single_declaration_q: "single", single_declaration_y: "single", military_fop: "levy", military_pay_q: "levy", esv_self: "esv",
	fop_general_declaration_y: "pit", fop_general_advance: "pit", fop_general_pay_y: "pit", military_general_advance: "levy", military_general_pay_y: "levy",
};
const TAXES = {
	vat: { name: "modules.accountingUA.cal_tax.vat", items: ["tax_vat"] },
	profit: { name: "modules.accountingUA.cal_tax.profit", items: ["tax_income"], entities: ["company", "nonprofit", "government", "other"] },
	pit: { name: "modules.accountingUA.cal_tax.pit", items: ["tax_income"], entities: ["sole_proprietor"] },
	single: { name: "modules.accountingUA.cal_tax.single", items: ["tax_simplified"] },
	payroll: { name: "modules.accountingUA.cal_tax.payroll", items: ["tax_payroll"] },
	levy: { name: "modules.accountingUA.cal_tax.levy", items: ["tax_levy"] },
	esv: { name: "modules.accountingUA.cal_tax.esv", items: ["tax_social"] },
	other: { name: "modules.accountingUA.cal_tax.other", items: ["taxes"] },
};
const STATUS = { draft: "prepared", ready: "prepared", sent: "sent", accepted: "accepted", rejected: "rejected" };
/** Звіт і пункт календаря: код звіту, номер періоду */
const REPORT_OF = { vat_declaration: "vat", vat_pay: "vat", single_declaration_q: "single3", single_declaration_y: "single12", single_pay_q: "single3", military_pay_q: "single3", profit_declaration_q: "profit_q", profit_pay_q: "profit_q", profit_declaration_y: "profit", profit_pay_y: "profit", fop_general_declaration_y: "fop_general", fop_general_pay_y: "fop_general", military_general_pay_y: "fop_general" };
const { sumsOf } = require("./decl-sums");

async function items({ org: o, year }) {
	const org = (await orgs(null)).find((x) => x.id === Number(o.id));
	if (!org) return [];
	const cal = await fop.calendar(org.id, year, await vat.deadlines(org.id, year));
	// Податкові повідомлення-рішення, вимоги, запити податки із зарплати й інші податки — зі своїми строками
	const letters = [...(await require("./letters").calendar(org.id, year)), ...(await require("./payroll").calendar(org.id, year)), ...(await require("./other-taxes").calendar(org.id, year))];
	if (!cal.length) return letters;
	const [reps] = await pool.query(`SELECT code, year, n, status, pay, data FROM ${TR} WHERE id_organization = ? AND code IN ('vat', 'single3', 'single12', 'profit', 'profit_q', 'fop_general') AND year IN (?) ORDER BY id`, [org.id, [year - 1, year]]).catch(() => [[]]);
	const last = new Map(reps.map((r) => [`${r.code}|${r.year}|${r.n}`, r]));
	const needBook = cal.some((c) => ["single_pay_q", "military_pay_q"].includes(c.key));
	const book = needBook ? await income.book(org, year) : null;
	// ФОП на загальній системі: квартали цього року і річний підсумок попереднього
	const generals = new Map();
	const generalOf = async (y) => (generals.has(y) || generals.set(y, await require("./general").book(org, y)), generals.get(y));
	const out = [];
	for (const c of cal) {
		const m = /^(\d{4})(?:-(Q)?(\d+))?$/.exec(c.period) || [];
		const rep = REPORT_OF[c.key] ? last.get(`${REPORT_OF[c.key]}|${m[1]}|${m[3] ? Number(m[3]) : 0}`) : null;
		const filed = rep && ["sent", "accepted"].includes(rep.status);
		const x = { code: c.key, kind: c.kind === "invoice" ? "register" : c.kind, tax: TAX[c.key] || "", period: c.kind === "invoice" ? `${c.period}:${c.date.slice(5)}` : c.period, date: c.date, date_original: c.shifted, amount: null, final: false, status: "planned", url: null, qty: c.count || null, title: `modules.accountingUA.cal.${c.key}` };
		if (c.kind === "report") {
			if (rep) x.status = STATUS[rep.status] || "planned";
			x.url = "/modules/accountingUA/reports/";
		}
		if (c.kind === "invoice") x.url = "/modules/accountingUA/taxes/";
		if (c.kind === "pay") {
			if (["single_advance", "military_fop"].includes(c.key)) {
				const p = await fop.profileAt(org.id, `${c.period}-01`) || (await fop.profileAt(org.id, c.date));
				if (p) (x.amount = (await income.monthly(p, Number(m[1]), Number(m[3])))[c.key === "single_advance" ? "single" : "mil"].toFixed(2)), (x.final = true);
			} else if (/_general_/.test(c.key)) {
				const pit = c.key.startsWith("fop_");
				const y = Number(m[1]);
				if (rep) (x.amount = D(sumsOf("fop_general", rep.data)[pit ? "pit" : "military"] || 0).toFixed(2)), (x.final = !!filed);
				else {
					const g = await generalOf(y);
					if (g.active) x.amount = m[3] ? g.quarters[Number(m[3]) - 1][pit ? "pit" : "mil"] : g.total[pit ? "pit_final" : "mil_final"];
					// Сума авансу остаточна після кінця кварталу
					x.final = !!m[3] && today() > monthEnd(`${y}-${String(Number(m[3]) * 3).padStart(2, "0")}-01`);
				}
			} else if (c.key === "esv_self" && (await generalOf(Number(m[1]))).active && fop.isGeneral(((await fop.profileAt(org.id, monthEnd(`${m[1]}-${String(Number(m[3]) * 3).padStart(2, "0")}-01`))) || {}).regime || "")) {
				(x.amount = (await generalOf(Number(m[1]))).quarters[Number(m[3]) - 1].esv), (x.final = today() > monthEnd(`${m[1]}-${String(Number(m[3]) * 3).padStart(2, "0")}-01`));
			} else if (c.key === "esv_self") {
				let s = D(0);
				for (let i = Number(m[3]) * 3 - 2; i <= Number(m[3]) * 3; i++) {
					const p = (await fop.profileAt(org.id, `${m[1]}-${String(i).padStart(2, "0")}-01`)) || (await fop.profileAt(org.id, c.date));
					if (p) s = s.plus((await income.monthly(p, Number(m[1]), i)).esv);
				}
				(x.amount = s.toFixed(2)), (x.final = true);
			} else if (c.key === "single_pay_q" || c.key === "military_pay_q") {
				const single = c.key === "single_pay_q";
				if (rep) x.amount = D(sumsOf("single3", rep.data)[single ? "single" : "military"]).toFixed(2);
				else if (book) {
					const q = book.quarters[Number(m[3]) - 1];
					x.amount = single ? D(q.single_tax).plus(q.single_extra).toFixed(2) : q.military;
				}
				x.final = !!filed;
			} else if (rep && c.key.startsWith("profit_pay")) {
				const v = D(sumsOf("profit", rep.data).profit || 0);
				(x.amount = (v.sign() > 0 ? v : D(0)).toFixed(2)), (x.final = filed);
			} else if (rep) (x.amount = D(rep.pay).toFixed(2)), (x.final = filed);
		}
		out.push(x);
	}
	return [...out, ...letters];
}

/* ═══ Штраф і пеня ═══ */
const days = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
/**
 * Оцінка за сплатами. parts — сплачені частини [{ date, amount }], несплачений залишок рахується до сьогодні.
 * rate(code, date) — значення параметра. Штраф за частину — після її сплати; несплачений залишок — за поточною затримкою.
 */
async function estimate({ code, tax, amount, due, parts, today, rate }) {
	const paid = parts.reduce((s, p) => s.plus(p.amount), D(0));
	const rest = D(amount).minus(paid);
	const list = parts.filter((p) => p.date > due).map((p) => ({ date: p.date, amount: D(p.amount) }));
	if (rest.sign() > 0 && today > due) list.push({ date: today, amount: rest });
	let fine = D(0);
	let interest = D(0);
	const fixed = code === "single_advance" || code === "military_fop";
	if (fixed && list.length) fine = D(amount).times(await rate("UA_SINGLE_ADVANCE_FINE", due)).div(100);
	for (const p of list) {
		const late = days(due, p.date);
		if (tax === "esv") {
			fine = fine.plus(p.amount.times(await rate("UA_ESV_LATE_FINE", p.date)).div(100));
			interest = interest.plus(p.amount.times(await rate("UA_ESV_LATE_INTEREST", p.date)).times(late).div(100));
			continue;
		}
		if (!fixed) fine = fine.plus(p.amount.times(await rate(late > 30 ? "UA_LATE_FINE_31" : "UA_LATE_FINE_30", p.date)).div(100));
		// Пеня: з 91-го дня, ставка кожного дня; строк давності — 1095 днів
		let sum = D(0);
		for (let i = 91; i <= Math.min(late, 1095); i++) sum = sum.plus(await rate("UA_NBU_RATE", addDays(due, i)));
		interest = interest.plus(p.amount.times(sum).div(36500));
	}
	return { fine: fine.round(2).toFixed(2), interest: interest.round(2).toFixed(2) };
}
const penalty = ({ row, tax, amount, due, parts, today }) => estimate({ code: row.code, tax, amount, due, parts, today, rate: async (code, date) => (await income.pv(code, date)) || D(0) });

module.exports = { register: (sdk) => sdk.taxCalendar.registerProvider("UA", { items, taxes: TAXES, penalty }), items, _test: { estimate } };
