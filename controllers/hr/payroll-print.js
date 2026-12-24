"use strict";

/**
 * Друк зарплати: документи з таблиць для views/pages/hr/payroll-print.ejs.
 *   register — розрахункова відомість місяця; slip — розрахункові листки (усі або одного працівника);
 *   card — особовий рахунок за рік; payout — відомість на виплату з місцем для підпису.
 * Документ: { org, title, sub, wide, tables: [{ title, cols: [{ name, num }], rows, foot }], sign }
 */
const payroll = require("./payroll");
const payouts = require("./payouts");
const time = require("./time");
const { pool, T, D, httpErr, fullName } = require("./db");
const { sum, m2 } = require("./payroll-calc");

const col = (name, num) => ({ name, num: !!num });
async function orgName(id) {
	const [[o]] = await pool.query(`SELECT name_short FROM ${T.org} WHERE id = ?`, [id]);
	return (o && o.name_short) || "";
}
const uniq = (list) => [...new Set(list)];
const totals = (rows, from) => rows[0].map((_, i) => (i < from ? "" : m2(rows.reduce((s, r) => s.plus(r[i] || 0), D(0)))));

function register(req, item, org) {
	const t = (k, v) => req.__(`hr.${k}`, v || {});
	const types = (side) => uniq(item.people.flatMap((p) => p.lines.filter((l) => l.side === side).map((l) => l.type)));
	const [acc, ded] = [types("accrual"), types("deduction")];
	const of = (p, side, type) => m2(sum(p.lines.filter((l) => l.side === side && l.type === type)));
	const rows = item.people.map((p) => {
		const w = p.lines.filter((l) => l.side === "accrual" && l.type === "salary");
		return [p.number || "", p.name, m2(sum(w, "days")).replace(/\.00$/, ""), ...acc.map((x) => of(p, "accrual", x)), p.accrued, ...ded.map((x) => of(p, "deduction", x)), p.deducted, p.net];
	});
	const foot = totals(rows, 3);
	foot[1] = t("total");
	return {
		org, wide: true, title: t("pr.register"), sub: item.period, sign: [t("pr.director"), t("pr.accountant")],
		tables: [{ cols: [col(t("f.tab_number")), col(t("f.name")), col(t("f.days"), 1), ...acc.map((x) => col(t(`pt.${x}`), 1)), col(t("pf.accrued"), 1), ...ded.map((x) => col(t(`pt.${x}`), 1)), col(t("pf.deducted"), 1), col(t("pf.net"), 1)], rows, foot }],
	};
}
function slip(req, item, org, p, paid) {
	const t = (k, v) => req.__(`hr.${k}`, v || {});
	const table = (side, title) => {
		const rows = p.lines.filter((l) => l.side === side).map((l) => [t(`pt.${l.type}`), l.period, l.days || "", l.hours || "", l.note, l.amount]);
		return { title, cols: [col(t("f.type")), col(t("f.period")), col(t("f.days"), 1), col(t("f.hours"), 1), col(t("pf.formula")), col(t("pf.amount"), 1)], rows, foot: ["", "", "", "", t("total"), m2(rows.reduce((s, r) => s.plus(r[5]), D(0)))] };
	};
	return {
		org, title: t("pr.slip"), sub: `${item.period} · ${p.name}${p.number ? ` · ${p.number}` : ""}`, sign: [],
		tables: [table("accrual", t("pf.accruals")), table("deduction", t("pf.deductions")), { cols: [col(t("pf.net"), 1), col(t("pf.paid"), 1), col(t("pf.charges_info"), 1)], rows: [[p.net, paid, p.charged]] }],
	};
}
async function card(req, q) {
	const t = (k, v) => req.__(`hr.${k}`, v || {});
	if (!q.id_employment || !q.year) throw httpErr(400, "hr.e.period");
	const m = await time.employmentOf(req, pool, q.id_employment);
	const [[e]] = await pool.query(`SELECT last_name, first_name, patronymic FROM ${T.e} WHERE id = ?`, [m.id_employee]);
	const like = `${Number(q.year)}-%`;
	const [lines] = await pool.query(`SELECT r.period, l.side, l.type, SUM(l.amount) AS amount FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE l.id_employment = ? AND r.status = 'posted' AND r.period LIKE ? AND l.side IN ('accrual', 'deduction', 'charge') GROUP BY r.period, l.side, l.type ORDER BY r.period`, [m.id, like]);
	const [paid] = await pool.query(`SELECT o.period, SUM(l.amount) AS amount FROM ${T.ol} l JOIN ${T.po} o ON o.id = l.id_payout WHERE l.id_employment = ? AND o.status = 'paid' AND l.deposited = 0 AND o.period LIKE ? GROUP BY o.period`, [m.id, like]);
	const types = (side) => uniq(lines.filter((l) => l.side === side).map((l) => l.type));
	const [acc, ded, chg] = [types("accrual"), types("deduction"), types("charge")];
	const rows = uniq([...lines, ...paid].map((l) => l.period)).sort().map((p) => {
		const own = lines.filter((l) => l.period === p);
		const of = (side, type) => sum(own.filter((l) => l.side === side && (!type || l.type === type)));
		return [p, ...acc.map((x) => m2(of("accrual", x))), m2(of("accrual")), ...ded.map((x) => m2(of("deduction", x))), m2(of("accrual").minus(of("deduction"))), m2(sum(paid.filter((x) => x.period === p))), ...chg.map((x) => m2(of("charge", x)))];
	});
	const foot = rows.length ? totals(rows, 1) : null;
	if (foot) foot[0] = t("total");
	const name = (x) => col(t(`pt.${x}`), 1);
	return [{ org: await orgName(m.id_organization), wide: true, title: t("pr.card"), sub: `${q.year} · ${fullName(e)}${m.number ? ` · ${m.number}` : ""}`, sign: [t("pr.accountant")], tables: [{ cols: [col(t("f.period")), ...acc.map(name), col(t("pf.accrued"), 1), ...ded.map(name), col(t("pf.net"), 1), col(t("pf.paid"), 1), ...chg.map(name)], rows, foot }] }];
}
async function docs(req, q) {
	const t = (k, v) => req.__(`hr.${k}`, v || {});
	if (q.doc === "card") return card(req, q);
	if (!q.id) throw httpErr(404, "hr.e.not_found");
	if (q.doc === "payout") {
		const { item } = await payouts.get(req, q.id);
		return [{ org: await orgName(item.id_organization), title: t("pr.payout"), sub: `${t(`po.${item.kind}`)} · ${item.period} · ${item.date}`, sign: [t("pr.director"), t("pr.accountant"), t("pr.cashier")], tables: [{ cols: [col("№"), col(t("f.tab_number")), col(t("f.name")), col(t("pf.amount"), 1), col(t("pr.signature"))], rows: item.rows.map((r, i) => [i + 1, r.number || "", r.name, r.amount, r.deposited ? t("pf.deposited") : ""]), foot: ["", "", t("total"), item.amount, ""] }] }];
	}
	const { item } = await payroll.get(req, { id: q.id });
	const org = await orgName(item.id_organization);
	if (q.doc === "register") return item.people.length ? [register(req, item, org)] : [];
	const [paid] = await pool.query(`SELECT l.id_employment, SUM(l.amount) AS amount FROM ${T.ol} l JOIN ${T.po} o ON o.id = l.id_payout WHERE o.id_organization = ? AND o.period = ? AND o.status = 'paid' AND l.deposited = 0 GROUP BY l.id_employment`, [item.id_organization, item.period]);
	const by = new Map(paid.map((x) => [Number(x.id_employment), m2(x.amount)]));
	return item.people.filter((p) => !q.id_employment || p.id_employment === Number(q.id_employment)).map((p) => slip(req, item, org, p, by.get(p.id_employment) || "0.00"));
}
module.exports = { docs };
