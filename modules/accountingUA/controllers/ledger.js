"use strict";

/**
 * Податки в головній книзі (етап A — бухгалтерія України).
 *
 * Крок закриття періоду "Податкові зобов'язання" (хук ядра closing.registerTaxHook): у місяці, яким закінчується період
 * поданої декларації (стан "надіслано" або "прийнято"), нараховуються зобов'язання за планом 291:
 *   єдиний податок 3 групи — Дт 949 Кт 6414 і військовий збір — Дт 949 Кт 6414 / 6415 (суми до сплати декларації);
 *   податок на прибуток — Дт 981 Кт 6413 (рядок 19); ПДФО ФОП на загальній системі — Дт 981 Кт 6413 (g09), збір — Дт 949 Кт 6415 (g13).
 * ПДВ у книзі вже є з правил проведення виданих і отриманих ПН / РК (рахунок 6412), тому з декларації не нараховується.
 * Повтор кроку сторнує попереднє нарахування місяця. Декларація ще не подана — попередження.
 * Сплата податків — операції з грошима зі статтями "ПДВ", "Податок на прибуток", "Єдиний податок" (Дт 6412 / 6413 / 6414).
 *
 * Звіт "Податки в обліку": по кожному рахунку 641x / 642 — сальдо на початок року, нараховано (Кт), сплачено (Дт),
 * сальдо на кінець; поруч — суми до сплати з поданих декларацій року.
 */
const { pool, P } = require("./db");
const { D } = require("../../../helpers/money");
const profit = require("./profit");

const TR = `\`${P}modules_accountingua_reports\``;
const ACCOUNTS = ["6411", "6412", "6413", "6414", "6415", "6416", "642"];
const TAX_OF_CODE = { vat: "6412", profit: "6413", profit_q: "6413", single3: "6414", single12: "6414", fop_general: "6413" };
const lastDay = (period) => {
	const [y, m] = period.split("-").map(Number);
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const dataOf = (v) => (typeof v === "string" ? JSON.parse(v || "{}") : v || {});

/** Хук кроку закриття: нарахування податків місяця з поданих декларацій */
async function closingHook(req, l, period, h) {
	const [[ch]] = await pool.query(`SELECT code FROM \`${P}accounting_charts\` WHERE id = ?`, [l.id_chart]);
	if (!ch || ch.code !== "ua_291" || !l.is_primary) return null;
	const end = lastDay(period);
	const [reps] = await pool.query(
		`SELECT r.* FROM ${TR} r JOIN (SELECT code, MAX(id) AS id FROM ${TR} WHERE id_organization = ? AND period_to = ? AND code IN ('single3', 'single12', 'profit', 'profit_q', 'fop_general') GROUP BY code) x ON x.id = r.id`,
		[l.id_organization, end]
	).catch(() => [[]]);
	// Інші податки: періоди, що закінчуються в цьому місяці і не нараховані або нараховані на іншу суму
	const open = (await require("./other-taxes").pending(l.id_organization, end)).length;
	if (!reps.length && !open) return null;
	const lines = [];
	const pending = [];
	for (const r of reps) {
		if (!["sent", "accepted"].includes(r.status)) {
			pending.push(r.code);
			continue;
		}
		const d = dataOf(r.data);
		if (r.code === "single3" || r.code === "single12") {
			const s = require("./decl-sums").sumsOf(r.code, d);
			const st = D(s.single || 0);
			// Збір груп 1–2 сплачується фіксованими авансами, у декларації — довідково
			const ml = D(s.military || 0);
			if (st.sign() > 0) lines.push({ dt: "949", ct: "6414", amount: st.toFixed(2), comment: `${r.code} ${r.year}${r.n ? `-Q${r.n}` : ""}` });
			if (ml.sign() > 0) lines.push({ dt: "949", ct: "6415", amount: ml.toFixed(2), comment: `${r.code} ${r.year}${r.n ? `-Q${r.n}` : ""}` });
		}
		if (r.code === "fop_general") {
			// ФОП на загальній системі: ПДФО і військовий збір за рік (сплачені аванси — у дебеті тих самих рахунків)
			const s = require("./decl-sums").sumsOf(r.code, d);
			for (const [k, dt, ct] of [["pit_year", "981", "6413"], ["military_year", "949", "6415"]]) {
				const v = D(s[k] || 0);
				if (v.sign() > 0) lines.push({ dt, ct, amount: v.toFixed(2), comment: `fop_general ${r.year}` });
			}
		}
		if (r.code === "profit" || r.code === "profit_q") {
			// Податок останнього кварталу; зменшення наростаючого підсумку — зворотним записом
			const t = D(require("./decl-sums").sumsOf("profit", d).profit || 0);
			const comment = `${r.code} ${r.year}${r.n ? `-Q${r.n}` : ""}`;
			if (t.sign() > 0) lines.push({ dt: "981", ct: "6413", amount: t.toFixed(2), comment });
			if (t.sign() < 0) lines.push({ dt: "6413", ct: "981", amount: t.neg().toFixed(2), comment });
		}
	}
	if (lines.length) await h.post("ua", lines, { description: `Податкові зобов'язання ${period}` });
	const total = lines.reduce((a, x) => a.plus(x.amount), D(0)).toFixed(2);
	if (pending.length) return { status: "warn", message: "modules.accountingUA.cl.taxes_pending", vars: { reports: pending.join(", "), amount: total } };
	if (open) return { status: "warn", message: "modules.accountingUA.cl.taxes_other", vars: { count: open, amount: total } };
	return { status: "ok", message: "modules.accountingUA.cl.taxes_done", vars: { amount: total, lines: lines.length } };
}

/** Звіт "Податки в обліку" за рік */
async function taxesReport(org, year) {
	const y = parseInt(year, 10);
	const l = await profit.uaLedger(org.id);
	const [reps] = await pool.query(`SELECT code, n, pay, status FROM ${TR} WHERE id_organization = ? AND year = ? AND status IN ('sent', 'accepted') ORDER BY id`, [org.id, y]).catch(() => [[]]);
	const declared = {};
	const last = new Map();
	for (const r of reps) last.set(`${r.code}:${r.n}`, r);
	for (const r of last.values()) {
		const acc = TAX_OF_CODE[r.code];
		if (acc) declared[acc] = (declared[acc] || D(0)).plus(r.pay);
	}
	if (!l) return { ledger: false, rows: [] };
	const rows = [];
	for (const code of ACCOUNTS) {
		const before = await profit.turnover(l.id, l.id_chart, [code], "1970-01-01", `${y - 1}-12-31`);
		const t = await profit.turnover(l.id, l.id_chart, [code], `${y}-01-01`, `${y}-12-31`);
		const opening = before.ct.minus(before.dt);
		const closing = opening.plus(t.ct).minus(t.dt);
		if (opening.isZero() && t.ct.isZero() && t.dt.isZero() && !declared[code]) continue;
		rows.push({ account: code, opening: opening.toFixed(2), accrued: t.ct.toFixed(2), paid: t.dt.toFixed(2), closing: closing.toFixed(2), declared: declared[code] ? declared[code].toFixed(2) : null });
	}
	return { ledger: true, year: y, rows };
}

module.exports = { closingHook, taxesReport, ACCOUNTS };
