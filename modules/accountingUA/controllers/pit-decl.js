"use strict";

/**
 * Податковий розрахунок доходів фізичних осіб, ПДФО, військового збору і ЄСВ (наказ Мінфіну № 4 у редакції № 243 від 07.05.2026):
 *   юридична особа — щомісяця: J0500111 з додатками Д1 (J0510111) і 4ДФ (J0510411);
 *   ФОП — щокварталу: F0500111 з додатками ФІЗ-Д1 і ФІЗ-4ДФ окремо за кожен місяць.
 * Джерела: проведені розрахунки зарплати (controllers/hr/payroll.js), виплати фізособам (persons.js), оплати постачальникам-ФОП.
 *   Додаток Д1 — рядок на особу, категорію, тип нарахувань і місяць, за який нараховано; сума внеску рядків дорівнює
 *   нарахованій у книзі. Додаток 4ДФ — рядок на особу й ознаку доходу; виплачене в межах 30 днів після місяця нарахування
 *   показується в цьому місяці, пізніше — у місяці виплати.
 *   Нова звітна й уточнююча подають лише змінені рядки: 1 — виключити, 0 — ввести; зміна сум внеску в уточнюючій — типи 2 і 3.
 * Знімок містить податкові номери й суми людей: він зашифрований (seal), показується з правом hr.payroll.
 */
const money = require("../../../helpers/money");
const { pool, httpErr, pad, monthEnd, addDays, ymd } = require("./db");
const hr = require("../../../controllers/hr/db");
const persons = require("./persons");
const { personName } = require("./xml");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const m2 = (v) => D(v).round(2).toFixed(2);
const max0 = (v) => (v.sign() > 0 ? v : D(0));
const total = (list, k) => list.reduce((s, x) => s.plus(x[k] || 0), D(0));
const FORMS = { J: { main: "J0500111", d1: "J0510111", df: "J0510411" }, F: { main: "F0500111", d1: "F0510111", df: "F0510411" } };
const PSP = { psp: "01", psp_150: "02", psp_150_children: "02", psp_200: "03", psp_children: "04" };
const COUNTS = [["R091", "091 Середньооблікова кількість штатних працівників"], ["R0911", "091.1 з них: працівники з інвалідністю"], ["R0912", "091.2 з них: з додатковими гарантіями сприяння працевлаштуванню"], ["R092", "092 Кількість працівників, яким нараховано зарплату"], ["R111", "111 Кількість нових робочих місць"]];
const TEXTS = ["katottg", "zip", "explain"];
const inputCodes = () => [...TEXTS, "R0105", ...COUNTS.flatMap(([c]) => [c, ...[1, 2, 3].map((i) => `${c}.${i}`)])];
/** Категорії застрахованих осіб: звичайна / з інвалідністю (внесок за ставкою 8,41 %) */
const CAT = { wage: [1, 2], sick: [29, 36], maternity: [42, 43], civil: [26, 26] };

const seal = (o) => hr.seal(JSON.stringify(o)).toString("base64");
const open = (s) => (s ? JSON.parse(hr.open(Buffer.from(s, "base64")) || "null") : null);

/* ═══ Виплати за нарахуваннями ═══ */
/** Черга: нарахування [{ period, net }] закриваються виплатами [{ date, amount }] від найдавнішого → [{ period, date, amount }] */
function settle(accruals, payments) {
	const out = [];
	const list = accruals.map((a) => ({ period: a.period, left: D(a.net) })).filter((a) => a.left.sign() > 0).sort((a, b) => (a.period < b.period ? -1 : 1));
	for (const p of [...payments].sort((a, b) => (a.date < b.date ? -1 : 1))) {
		let sum = D(p.amount);
		for (const a of list) {
			if (sum.sign() <= 0) break;
			const v = money.min(sum, a.left);
			if (v.sign() <= 0) continue;
			(a.left = a.left.minus(v)), (sum = sum.minus(v)), out.push({ period: a.period, date: p.date, amount: v });
		}
	}
	return out;
}
/** Місяць звіту, в якому показується виплата: місяць нарахування, якщо виплачено до 30 днів після нього */
const reportMonth = (period, date) => (date <= addDays(monthEnd(`${period}-01`), 30) ? period : date.slice(0, 7));

/* ═══ Додаток Д1 ═══ */
/**
 * Рядки однієї особи за місяць. o: { period, person, jobs: [{ main, part, from, to, unpaid, lines }], charges, prior: Map(місяць → база вже
 * нарахована), max(p), wage(p), disabled } → [{ cat, type, month, … }]
 */
function insured(o) {
	const rows = [];
	const { TYPES } = require("../../../controllers/hr/payroll-calc");
	const at = o.disabled ? 1 : 0;
	const [first, last] = [`${o.period}-01`, monthEnd(`${o.period}-01`)];
	for (const j of o.jobs) {
		const by = new Map();
		const add = (kind, type, l) => {
			const k = `${kind}|${type}|${l.period}`;
			const r = by.get(k) || by.set(k, { kind, cat: CAT[kind][at], type, month: l.period, sum: D(0), own: D(0), sick_days: 0, mat_days: 0, days: 0, unpaid: 0, main: j.main ? 1 : 0, part: j.part ? 1 : 0, rate: "" }).get(k);
			r.sum = r.sum.plus(l.amount);
			if (kind === "sick") (r.sick_days += Number(l.days) || 0), l.type === "sick_own" && (r.own = r.own.plus(l.amount));
			if (kind === "maternity") r.mat_days += Number(l.days) || 0;
		};
		for (const l of j.lines) {
			if (l.side !== "accrual" || !(TYPES[l.type] || {}).social) continue;
			if (/^sick_/.test(l.type)) add("sick", "", l);
			else if (l.type === "maternity") add("maternity", "", l);
			else add("wage", l.type === "vacation" ? "10" : "", l);
		}
		const own = [...by.values()].sort((a, b) => (a.month === o.period ? 0 : 1) - (b.month === o.period ? 0 : 1) || a.month.localeCompare(b.month) || a.cat - b.cat || a.type.localeCompare(b.type));
		const cur = own.find((r) => r.month === o.period && r.kind === "wage" && !r.type) || own.find((r) => r.month === o.period);
		if (cur) {
			const [a, b] = [j.from > first ? j.from : first, j.to && j.to < last ? j.to : last];
			cur.days = a <= b ? hr.daysBetween(a, b) : 0;
			cur.unpaid = j.unpaid;
		}
		rows.push(...own);
	}
	const extra = [];
	for (const p of [...new Set(rows.map((r) => r.month))]) {
		const own = rows.filter((r) => r.month === p);
		const charged = o.charges.filter((c) => c.period === p);
		const esv = total(charged, "amount");
		const rate = D((charged[0] || {}).rate || 0);
		const prior = D((o.prior && o.prior.get(p)) || 0);
		// Межа місяця — разом із раніше нарахованими наперед сумами
		let room = max0(D(o.max(p)).minus(prior));
		for (const r of own) (r.base = r.sum.gt(room) ? room : r.sum), (room = max0(room.minus(max0(r.base)))), (r.rate = rate.toString());
		const bases = total(own, "base");
		const wage = D(o.wage(p));
		// Доплата до мінімальної бази є лише тоді, коли її нараховано
		const diff = charged.length && D(charged[0].base).minus(prior.plus(bases)).gt("0.01") && D(charged[0].base).minus(wage).isZero() ? wage.minus(prior).minus(bases) : D(0);
		const onDiff = diff.times(rate).div(100, 6).round(2);
		const parts = require("../../../controllers/hr/payroll-calc").split(esv.minus(onDiff), own.map((r) => (r.base.sign() > 0 ? r.base : 0)));
		own.forEach((r, i) => (r.esv = D(parts[i])));
		if (!diff.isZero()) {
			const r = own.find((x) => x.main) || own[0];
			extra.push({ ...r, kind: "wage", cat: CAT.wage[at], type: "13", sum: D(0), own: D(0), base: D(0), diff, esv: onDiff, days: 0, unpaid: 0, sick_days: 0, mat_days: 0 });
		}
	}
	return [...rows, ...extra].map((r) => ({ ...o.person, ...r, sum: m2(r.sum), own: m2(r.own), base: m2(r.base), diff: m2(r.diff), esv: m2(r.esv) }));
}

/* ═══ Дані місяця ═══ */
const cardOf = (e) => ({ tin: e.tax_id, last: e.last_name, first: e.first_name, patr: e.patronymic || "", ua: (e.country || "UA") === "UA" ? 1 : 0, sex: Number(e.gender) === 1 ? 1 : 0, no_sex: !Number(e.gender), who: [e.last_name, e.first_name, e.patronymic].filter(Boolean).join(" ") });
async function month(org, period, fullRate) {
	await persons.ensure();
	const T = hr.T;
	const q = async (sql, ...p) => (await pool.query(sql, p))[0];
	const params = require("../../../controllers/accounting/params");
	const [first, last] = [`${period}-01`, monthEnd(`${period}-01`)];
	const out = { period, d1: [], df: [], posted: false, no_payroll: false, problems: [], counts: { R091: "0", R0911: "0", R0912: "0", R092: "0", R111: "0" }, events: 0, workers: 0, civil: 0 };
	const [pr] = await q(`SELECT * FROM ${T.pr} WHERE id_organization = ? AND period = ?`, org.id, period);
	out.posted = !!pr && pr.status === "posted";
	const jobs = (await q(`SELECT m.*, e.last_name, e.first_name, e.patronymic, e.gender, e.citizenship, e.tax_id FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee WHERE m.id_organization = ? AND m.kind <> 'civil' AND m.date_start <= ?`, org.id, last)).map((m) => ({ ...m, id: Number(m.id), id_employee: Number(m.id_employee), from: ymd(m.date_start), to: ymd(m.date_end) || "", country: String(m.citizenship || "UA").toUpperCase(), tax_id: hr.open(m.tax_id) }));
	const active = jobs.filter((m) => !m.to || m.to >= first);
	out.no_payroll = !out.posted && active.length > 0;
	const lines = (await q(`SELECT l.*, r.period AS accrued FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE r.id_organization = ? AND r.status = 'posted' AND r.period <= ? AND l.side <> 'reserve' ORDER BY l.id`, org.id, period)).map((l) => ({ ...l, id_employment: Number(l.id_employment), amount: D(l.amount).toFixed(2) }));
	const facts = (await q(`SELECT f.* FROM ${T.fc} f JOIN ${T.m} m ON m.id_employee = f.id_employee WHERE m.id_organization = ? GROUP BY f.id`, org.id)).map((f) => ({ ...f, id_employee: Number(f.id_employee), date_from: ymd(f.date_from), date_to: ymd(f.date_to) || "" }));
	const abs = (await q(`SELECT a.* FROM ${T.a} a JOIN ${T.m} m ON m.id = a.id_employment WHERE m.id_organization = ? AND a.date_from <= ? AND a.date_to >= ?`, org.id, last, first)).map((a) => ({ type: a.type, id_employment: Number(a.id_employment), date_from: ymd(a.date_from), date_to: ymd(a.date_to) }));
	const cond = await q(`SELECT c.* FROM ${T.c} c JOIN ${T.m} m ON m.id = c.id_employment WHERE m.id_organization = ? AND c.date_from <= ? ORDER BY c.date_from, c.id`, org.id, last);
	const paid = (await q(`SELECT l.id_employment, l.amount, l.deposited, o.kind, o.date FROM ${T.ol} l JOIN ${T.po} o ON o.id = l.id_payout WHERE o.id_organization = ? AND o.status = 'paid'`, org.id)).map((x) => ({ ...x, id_employment: Number(x.id_employment), date: ymd(x.date) })).filter((x) => x.kind === "deposit" || !Number(x.deposited));
	const pv = new Map();
	const value = async (code, p) => {
		const k = `${code}|${p}`;
		if (!pv.has(k)) pv.set(k, D((await params.value(code, { date: monthEnd(`${p}-01`), country: "UA" })) || 0));
		return pv.get(k);
	};
	const factAt = (idEmployee, code, date) => facts.some((f) => f.id_employee === idEmployee && f.code === code && f.date_from <= date && (!f.date_to || f.date_to >= date));
	const { TYPES } = require("../../../controllers/hr/payroll-calc");
	const relief = require("./payroll").relief;
	const df = new Map();
	const dfAdd = (person, code, x) => {
		const k = `${person.tin}|${code}`;
		const r = df.get(k) || df.set(k, { tin: person.tin, who: person.who, code, acc: D(0), paid: D(0), pit: D(0), pit_paid: D(0), mil: D(0), mil_paid: D(0), hired: "", left: "", psp: "" }).get(k);
		for (const f of ["acc", "paid", "pit", "pit_paid", "mil", "mil_paid"]) r[f] = r[f].plus(x[f] || 0);
		return r;
	};

	/* Працівники */
	const people = new Map();
	for (const m of jobs) (people.get(m.id_employee) || people.set(m.id_employee, []).get(m.id_employee)).push(m);
	const PERIODS = [...new Set(lines.flatMap((l) => [l.period, l.accrued]))];
	for (const p of PERIODS) await value("UA_MIN_WAGE", p), await value("UA_ESV_MAX_BASE_MW", p);
	const wageOf = (p) => pv.get(`UA_MIN_WAGE|${p}`);
	const maxOf = (p) => wageOf(p).times(pv.get(`UA_ESV_MAX_BASE_MW|${p}`));
	const waged = new Set();
	for (const [idEmployee, own] of people) {
		const ids = new Set(own.map((m) => m.id));
		const all = lines.filter((l) => ids.has(l.id_employment));
		if (!all.length) continue;
		const now = all.filter((l) => l.accrued === period);
		const person = cardOf(own[own.length - 1]);
		if (now.length) {
			const prior = new Map();
			for (const l of all) if (l.accrued < period && l.period >= period && l.side === "accrual" && TYPES[l.type].social) prior.set(l.period, (prior.get(l.period) || D(0)).plus(l.amount));
			for (const [p, v] of prior) prior.set(p, v.gt(maxOf(p)) ? maxOf(p) : v);
			const charges = now.filter((l) => l.side === "charge" && l.type === "social");
			const disabled = charges.some((l) => !D(l.rate).minus(fullRate).isZero());
			out.d1.push(...insured({
				period, person, disabled, prior, wage: wageOf, max: maxOf, charges,
				jobs: own.filter((m) => now.some((l) => l.id_employment === m.id)).map((m) => {
					const c = cond.filter((x) => Number(x.id_employment) === m.id).pop();
					const unpaid = abs.filter((a) => a.id_employment === m.id && /^unpaid/.test(a.type)).reduce((s, a) => s + hr.daysBetween(a.date_from < first ? first : a.date_from, a.date_to > last ? last : a.date_to), 0);
					return { main: m.kind === "main", part: !!c && D(c.rate).lt(1), from: m.from, to: m.to, unpaid, lines: now.filter((l) => l.id_employment === m.id) };
				}),
			}));
			if (now.some((l) => l.side === "accrual" && l.period === period && !/^(sick|maternity)/.test(l.type) && TYPES[l.type].social)) waged.add(idEmployee);
		}
		// Нараховане й виплачене: за кожним місяцем нарахування окремо
		const net = [];
		const byMonth = new Map();
		for (const p of [...new Set(all.map((l) => l.accrued))].sort()) {
			const x = all.filter((l) => l.accrued === p);
			const acc = x.filter((l) => l.side === "accrual");
			const ded = x.filter((l) => l.side === "deduction");
			net.push({ period: p, net: total(acc, "amount").minus(total(ded, "amount")) });
			byMonth.set(p, { acc, ded });
		}
		const flow = settle(net, paid.filter((x) => ids.has(x.id_employment)));
		for (const { period: p, net: n } of net) {
			const { acc, ded } = byMonth.get(p);
			const got = total(flow.filter((f) => f.period === p && reportMonth(p, f.date) === period), "amount");
			const left = n.minus(total(flow.filter((f) => f.period === p), "amount"));
			if (p !== period && got.isZero()) continue;
			const share = n.sign() <= 0 ? D(p === period ? 1 : 0) : got.div(n, 10);
			const tax = (type) => total(ded.filter((l) => l.type === type), "amount");
			const code = (l) => (l.type === "maternity" ? 128 : l.type === "aid_free" ? 169 : 101);
			for (const c of [...new Set(acc.map(code))]) {
				const sum = total(acc.filter((l) => code(l) === c), "amount");
				const [pit, mil] = c === 101 ? [tax("income_tax"), tax("levy")] : [D(0), D(0)];
				const part = (v) => v.times(share).round(2);
				const r = dfAdd(person, c, { ...(p === period ? { acc: sum, pit, mil } : {}), paid: part(sum), pit_paid: part(pit), mil_paid: part(mil) });
				if (c !== 101 || p !== period) continue;
				const taxable = acc.filter((l) => TYPES[l.type].taxable);
				const line = ded.find((l) => l.type === "income_tax");
				if (line && D(line.base).lt(total(taxable, "amount").minus("0.01"))) {
					const income = total(all.filter((l) => l.side === "accrual" && l.period === p && l.accrued <= p && TYPES[l.type].taxable), "amount");
					r.psp = PSP[(await relief(facts.filter((f) => f.id_employee === idEmployee), p, income)).code] || "";
				}
			}
			if (p === period && left.gt("0.01")) out.unpaid = (out.unpaid || D(0)).plus(left);
		}
		const r = df.get(`${person.tin}|101`);
		if (r) {
			const hired = own.filter((m) => m.from.slice(0, 7) === period).map((m) => m.from).sort()[0];
			const gone = own.filter((m) => m.to && m.to <= last).map((m) => m.to).sort().pop();
			if (hired) r.hired = hired;
			// Дата звільнення — у місяці звільнення або пізніше, якщо доходи ще нараховують
			if (gone && !own.some((m) => !m.to || m.to > gone)) r.left = gone;
		}
	}
	out.workers = [...df.values()].filter((r) => r.code === 101 && r.acc.sign() > 0).length;

	/* Виплати фізособам і оплати підприємцям */
	const contractors = new Set();
	for (const x of await persons.forMonth(org.id, period)) {
		const p = cardOf(x.person);
		const now = x.date.slice(0, 7) === period;
		if (now && !D(x.rate_esv).isZero()) out.d1.push({ ...p, kind: "civil", cat: 26, type: "", month: period, sum: x.amount, own: "0.00", base: x.base_esv, diff: "0.00", esv: x.esv, sick_days: 0, mat_days: 0, days: 0, unpaid: 0, main: 0, part: 0, rate: x.rate_esv });
		const got = x.date_paid && reportMonth(x.date.slice(0, 7), x.date_paid) === period;
		if (!now && !got) continue;
		if (now && x.code === 102) contractors.add(p.tin);
		dfAdd(p, x.code, { ...(now ? { acc: x.base_pit, pit: x.pit, mil: x.mil } : {}), ...(got ? { paid: x.base_pit, pit_paid: x.pit, mil_paid: x.mil } : {}) });
	}
	out.civil = contractors.size;
	for (const x of await persons.entrepreneurs(org.id, period)) dfAdd({ tin: x.tin, who: x.name }, 157, { acc: x.amount, paid: x.amount });
	out.df = [...df.values()].sort((a, b) => a.who.localeCompare(b.who, "uk") || a.code - b.code).map((r) => ({ ...r, ...Object.fromEntries(["acc", "paid", "pit", "pit_paid", "mil", "mil_paid"].map((k) => [k, m2(r[k])])) }));
	// Один договір — один рядок: договори тієї самої особи без різниць зливаються
	out.d1 = merge(out.d1);

	/* Кількість працівників */
	const days = Number(last.slice(8));
	const away = (m, d) => abs.some((a) => a.id_employment === m.id && ["maternity", "childcare"].includes(a.type) && a.date_from <= d && a.date_to >= d);
	const mains = active.filter((m) => m.kind === "main");
	const average = (list) => {
		let n = 0;
		for (let i = 1; i <= days; i++) {
			const d = `${period}-${pad(i)}`;
			n += list.filter((m) => m.from <= d && (!m.to || m.to >= d) && !away(m, d)).length;
		}
		return D(n).div(days, 6).round(0).toFixed(0);
	};
	Object.assign(out.counts, { R091: average(mains), R0911: average(mains.filter((m) => factAt(m.id_employee, "disability", last))), R092: String(waged.size) });
	out.events = active.filter((m) => m.from >= first || (m.to && m.to <= last)).length + (await q(`SELECT COUNT(*) AS n FROM ${T.a} a JOIN ${T.m} m ON m.id = a.id_employment WHERE m.id_organization = ? AND a.type IN ('maternity', 'childcare') AND a.date_from BETWEEN ? AND ?`, org.id, first, last)).reduce((s, x) => s + Number(x.n), 0) + contractors.size;
	return out;
}
const D1_KEY = (r) => [r.tin, r.cat, r.type, r.month, r.main].join("|");
const D1_SUMS = ["sum", "own", "base", "diff", "esv"];
function merge(list) {
	const by = new Map();
	for (const r of list) {
		const k = D1_KEY(r);
		const x = by.get(k);
		if (!x) by.set(k, { ...r });
		else {
			for (const f of D1_SUMS) x[f] = m2(D(x[f]).plus(r[f]));
			for (const f of ["sick_days", "mat_days"]) x[f] += r[f];
			for (const f of ["days", "unpaid"]) x[f] = Math.max(x[f], r[f]);
		}
	}
	return [...by.values()].sort((a, b) => a.who.localeCompare(b.who, "uk") || b.main - a.main);
}

/* ═══ Зміни проти поданого ═══ */
const D1_INFO = ["last", "first", "patr", "ua", "sex", "sick_days", "mat_days", "days", "unpaid", "part"];
const DF_ALL = ["acc", "paid", "pit", "pit_paid", "mil", "mil_paid", "hired", "left", "psp"];
const same = (a, b, keys) => keys.every((k) => String(a[k] ?? "") === String(b[k] ?? ""));
/** Рядки на виключення (flag 1) і введення (flag 0) */
function pairs(old, now, key, keys) {
	const was = new Map(old.map((r) => [key(r), r]));
	const out = [];
	for (const r of now) {
		const o = was.get(key(r));
		was.delete(key(r));
		if (o && same(o, r, keys)) continue;
		if (o) out.push({ ...o, flag: 1 });
		out.push({ ...r, flag: 0 });
	}
	for (const o of was.values()) out.push({ ...o, flag: 1 });
	return out;
}
/** Додаток Д1 уточнюючої: реквізити — парою рядків, суми — різницею з типом нарахувань 2 (донараховано) або 3 (зменшено) */
function corrected(old, now) {
	const was = new Map(old.map((r) => [D1_KEY(r), r]));
	const out = [];
	const diff = (r, o) => {
		const d = Object.fromEntries(D1_SUMS.map((k) => [k, D(r[k]).minus((o || {})[k] || 0)]));
		if (d.esv.isZero() && d.base.isZero() && d.sum.isZero()) return;
		const less = (d.esv.isZero() ? (d.base.isZero() ? d.sum : d.base) : d.esv).sign() < 0;
		out.push({ ...r, ...Object.fromEntries(D1_SUMS.map((k) => [k, m2(less ? d[k].neg() : d[k])])), type: less ? "3" : "2", days: 0, unpaid: 0, sick_days: 0, mat_days: 0, flag: "" });
	};
	for (const r of now) {
		const o = was.get(D1_KEY(r));
		was.delete(D1_KEY(r));
		if (o && !same(o, r, D1_INFO)) out.push({ ...o, flag: 1 }, { ...r, ...Object.fromEntries(D1_SUMS.map((k) => [k, o[k]])), flag: 0 });
		diff(r, o);
	}
	for (const o of was.values()) diff({ ...o, ...Object.fromEntries(D1_SUMS.map((k) => [k, "0.00"])) }, o);
	return out;
}

/* ═══ Рядки розрахунку ═══ */
const LINES = [
	["h", "Розділ I. Нарахування доходу"], ["1", "Загальна сума нарахованого доходу (1.1 + 1.2 + 1.3 + 1.4 + 1.5)", 1], ["1.1", "1.1 Заробітна плата"], ["1.2", "1.2 Винагорода за договорами цивільно-правового характеру"], ["1.3", "1.3 Оплата перших п'яти днів тимчасової непрацездатності за рахунок роботодавця"], ["1.4", "1.4 Допомога по тимчасовій непрацездатності за рахунок Пенсійного фонду"], ["1.5", "1.5 Допомога у зв'язку з вагітністю та пологами"],
	["h", "База нарахування єдиного внеску"], ["2", "Дохід у межах максимальної величини (2.1 + 2.2 + 2.5)", 1], ["2.1", "2.1 База для ставки 22 %"], ["2.2", "2.2 База для ставки 8,41 % (працівники з інвалідністю)"], ["2.5", "2.5 Різниця між мінімальною і фактично нарахованою зарплатою"],
	["h", "Єдиний внесок"], ["3", "Нараховано єдиного внеску (3.1 + 3.2 + 3.5)", 1], ["3.1", "3.1 За ставкою 22 %"], ["3.2", "3.2 За ставкою 8,41 %"], ["3.2.1", "3.2.1 Довідково: рядок 2.2 за ставкою 22 %"], ["3.5", "3.5 На різницю до мінімальної зарплати"],
	["4", "Донараховано внеску за попередні періоди (4.1)", 1], ["4.1", "4.1 Донараховано у зв'язку з виправленням помилок"], ["4.1.1", "4.1.1 з них за ставкою 8,41 %"],
	["5", "Самостійно нарахована пеня", 1, "R0105"],
	["6", "Зменшено внеску за попередні періоди (6.1)", 1], ["6.1", "6.1 Зменшено у зв'язку з виправленням помилок"], ["6.1.1", "6.1.1 з них за ставкою 8,41 %"],
	["7", "Загальна сума єдиного внеску, що підлягає сплаті (3 + 4 - 6)", 1],
];
/** У розрахунку ФОП різниця до мінімальної зарплати — рядки 2.3 і 3.3 */
const FOP_ROWS = { 2.5: "2.3", 3.5: "3.3" };
const fieldOf = (code, fop) => `R010${((fop && FOP_ROWS[code]) || code).replace(/\./g, "")}`;
/** Суми рядків за додатком Д1; fix — уточнюючий розрахунок */
function sumsOf(d1, fix, fullRate) {
	const v = {};
	const own = d1.filter((r) => r.flag !== 1 && !["2", "3"].includes(r.type));
	const by = (f, k = "sum") => total(own.filter(f), k);
	if (!fix) {
		v["1.1"] = by((r) => r.kind === "wage");
		v["1.2"] = by((r) => r.kind === "civil");
		v["1.3"] = by((r) => r.kind === "sick", "own");
		v["1.4"] = by((r) => r.kind === "sick").minus(v["1.3"]);
		v["1.5"] = by((r) => r.kind === "maternity");
		v["1"] = v["1.1"].plus(v["1.2"]).plus(v["1.3"]).plus(v["1.4"]).plus(v["1.5"]);
		const low = (r) => [2, 36, 43].includes(r.cat);
		v["2.1"] = by((r) => !low(r), "base");
		v["2.2"] = by(low, "base");
		v["2.5"] = by(() => true, "diff");
		v["2"] = v["2.1"].plus(v["2.2"]).plus(v["2.5"]);
		const main = (r) => r.type !== "13";
		v["3.1"] = by((r) => !low(r) && main(r), "esv");
		v["3.2"] = by((r) => low(r) && main(r), "esv");
		v["3.2.1"] = v["2.2"].times(fullRate).div(100, 6).round(2);
		v["3.5"] = by((r) => !main(r), "esv");
		v["3"] = v["3.1"].plus(v["3.2"]).plus(v["3.5"]);
	}
	const fixed = (t, low) => total(d1.filter((r) => r.type === t && (!low || [2, 36, 43].includes(r.cat))), "esv");
	for (const [c, t] of [["4", "2"], ["6", "3"]]) (v[c] = v[`${c}.1`] = fixed(t)), (v[`${c}.1.1`] = fixed(t, true));
	v["7"] = D(v["3"] || 0).plus(v["4"]).minus(v["6"]);
	return v;
}

const MONTHS = ["січень", "лютий", "березень", "квітень", "травень", "червень", "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"];
const isFop = (org) => org.entity_type === "sole_proprietor";
/** ctx: { stan, filed — знімок останнього поданого звіту за період (для нової звітної та уточнюючої) } */
async function compute(org, def, p, inputs, ctx) {
	const fop = def.period === "quarter";
	if (fop !== isFop(org)) throw httpErr(400, "modules.accountingUA.e.pit_form");
	const kind = fop ? "F" : "J";
	const list = fop ? [2, 1, 0].map((i) => p.n * 3 - i) : [p.n];
	const params = require("../../../controllers/accounting/params");
	const full = D((await params.value("UA_ESV", { date: p.to, country: "UA" })) || 0);
	const months = [];
	for (const m of list) months.push(await month(org, `${p.year}-${pad(m)}`, full));
	const filed = ctx.stan > 1 && ctx.filed ? open((typeof ctx.filed === "string" ? JSON.parse(ctx.filed || "{}") : ctx.filed).sealed) : null;
	const fix = ctx.stan === 3 && !!filed;
	const columns = months.map((x, i) => {
		const f = filed && filed.months[i];
		const d1 = fix ? corrected(f.now.d1, x.d1) : f ? pairs(f.now.d1, x.d1, D1_KEY, [...D1_SUMS, ...D1_INFO]) : x.d1;
		const df = f ? pairs(f.now.df, x.df, (r) => `${r.tin}|${r.code}`, DF_ALL) : x.df;
		return { ...x, now: { d1: x.d1, df: x.df }, d1, df, sums: fix ? sumsOf(d1, true, full) : sumsOf(x.d1, false, full) };
	});

	const rows = [];
	const head = (label, heads) => rows.push({ code: `h${rows.length}`, label, header: true, heads, cols: [] });
	const g = (i) => `G${i + 3}`;
	const multi = columns.length > 1;
	const heads = multi ? columns.map((c) => MONTHS[Number(c.period.slice(5)) - 1]) : undefined;
	head("Показники кількості працівників", heads);
	const counts = {};
	const bad = [];
	for (const [code, label] of COUNTS) {
		if (fop && code === "R111") continue;
		const cols = columns.map((c, i) => {
			const key = multi ? `${code}.${i + 1}` : code;
			const raw = String(inputs[key] ?? "").trim();
			if (raw && !/^\d{1,5}$/.test(raw)) bad.push(label);
			const v = /^\d{1,5}$/.test(raw) ? raw : c.counts[code];
			counts[`${code}${g(i)}`] = v;
			return { field: null, value: v, ...(multi ? { input: key, auto: c.counts[code] } : {}) };
		});
		rows.push({ code, label, input: !multi, auto: multi ? undefined : cols[0].value, cols });
	}
	const fields = {};
	for (const [code, name, bold, input] of LINES) {
		const label = fop ? name.replace(/([23])\.5/g, "$1.3") : name;
		if (code === "h") {
			head(label, heads);
			continue;
		}
		if (input) {
			const v = D(String(inputs[input] ?? "").replace(/\s/g, "").replace(",", ".") || 0).round(2);
			if (!v.isZero()) fields.R0105G3 = v.toFixed(2);
			rows.push({ code: input, label, input: !multi, bold: true, cols: [{ field: null, value: v.toFixed(2), ...(multi ? { input, auto: "0.00" } : {}) }, ...columns.slice(1).map(() => ({ field: null, value: null }))] });
			continue;
		}
		rows.push({ code, label, bold: !!bold, cols: columns.map((c, i) => {
			const v = m2(c.sums[code]);
			if (!D(v).isZero()) fields[`${fieldOf(code, fop)}${g(i)}`] = v;
			return { field: null, value: v };
		}) });
	}
	const cur = columns.flatMap((c) => c.now.df);
	head("Додаток 4ДФ: разом за період", multi ? ["", "", ""] : undefined);
	const line = (code, label, v) => rows.push({ code, label, cols: [{ field: null, value: m2(v) }, ...columns.slice(1).map(() => ({ field: null, value: null }))] });
	line("df_acc", "Нараховано доходу", total(cur, "acc"));
	line("df_paid", "Виплачено доходу", total(cur, "paid"));
	line("df_pit", "ПДФО: нараховано", total(cur, "pit"));
	line("df_pit_paid", "ПДФО: перераховано", total(cur, "pit_paid"));
	line("df_mil", "Військовий збір: нараховано", total(cur, "mil"));
	line("df_mil_paid", "Військовий збір: перераховано", total(cur, "mil_paid"));

	const names = (list_) => [...new Set(list_)].slice(0, 5).join(", ");
	const every = columns.flatMap((c) => [...c.now.d1, ...c.now.df]);
	const text = (code) => String(inputs[code] || "").trim();
	const checks = [];
	const add = (code, ok, name, level) => checks.push({ code, ok: !!ok, name, ...(level ? { level } : {}) });
	add("form", p.from >= def.doc[0].from, "За цей період діяла попередня форма розрахунку: подайте його через Електронний кабінет");
	add("payroll", !columns.some((c) => c.no_payroll), `Не проведено розрахунок зарплати: ${columns.filter((c) => c.no_payroll).map((c) => c.period).join(", ")}`);
	add("empty", every.length, "Доходи фізичним особам не нараховувались і не виплачувались: розрахунок не подається");
	add("tax_id", every.every((r) => r.tin), `Немає податкового номера: ${names(every.filter((r) => !r.tin).map((r) => r.who))}`);
	add("counts", !bad.length, `Неправильна кількість: ${names(bad)}`);
	add("katottg", /^UA\d{17}$/.test(text("katottg")), "Вкажіть код території за КАТОТТГ (UA і 17 цифр)");
	add("zip", /^\d{5}$/.test(text("zip")), "Вкажіть поштовий індекс (5 цифр)");
	add("changes", !filed || columns.some((c) => c.d1.length || c.df.length), "Змін проти поданого розрахунку немає");
	const noSex = columns.flatMap((c) => c.now.d1).filter((r) => r.no_sex).map((r) => r.who);
	add("sex", !noSex.length, `Не вказано стать у картці: ${names(noSex)}. У додатку Д1 буде показано 0 (жінка)`, "warning");
	const unpaid = columns.reduce((s, c) => s.plus(c.unpaid || 0), D(0));
	add("unpaid", unpaid.isZero(), `Зарплату виплачено не повністю, залишок ${m2(unpaid)} грн: графи 3, 4, 5 показано за фактом`, "warning");
	const taxPaid = await paidTaxes(org.id, `${columns[0].period}-01`);
	add("tax_paid", D(taxPaid.pit).gte(total(cur, "pit_paid")) && D(taxPaid.mil).gte(total(cur, "mil_paid")), `У системі не видно сплати всієї суми: ПДФО ${taxPaid.pit} з ${m2(total(cur, "pit_paid"))}, військовий збір ${taxPaid.mil} з ${m2(total(cur, "mil_paid"))} грн. Графи 4 і 5 мають відповідати сплаченому`, "warning");
	const max = D((await params.value("UA_MIN_WAGE", { date: p.to, country: "UA" })) || 0).times((await params.value("UA_ESV_MAX_BASE_MW", { date: p.to, country: "UA" })) || 0);
	const over = columns.flatMap((c) => [...new Set(c.now.d1.map((r) => r.tin))].map((t) => c.now.d1.filter((r) => r.tin === t && r.month === c.period)).filter((l) => l.length && total(l, "base").gt(max)).map((l) => l[0].who));
	add("max_base", !over.length, `База внеску більша за максимальну (зарплата і винагорода разом): ${names(over)}`, "warning");
	add("events", !columns.some((c) => c.events), "Є прийняті, звільнені, нові договори або відпустки по догляду: додайте в Кабінеті додаток Д5", "warning");
	const entrepreneurs = columns.flatMap((c) => c.now.df).filter((r) => r.code === 157).map((r) => r.who);
	add("entrepreneurs", !entrepreneurs.length, `Ознака 157 (без утримання податку): перевірте реєстрацію і види діяльності підприємців — ${names(entrepreneurs)}`, "warning");

	const m = (h) => ({ h, f: "m2" });
	const annexes = columns.flatMap((c) => {
		const suffix = multi ? `, ${MONTHS[Number(c.period.slice(5)) - 1]}` : "";
		const flag = filed ? [{ h: "Ознака" }] : [];
		const f = (r) => (filed ? [r.flag === 1 ? "1 виключити" : r.flag === 0 ? "0 ввести" : ""] : []);
		return [
			{ key: `d1${c.period}`, title: `Додаток ${fop ? "ФІЗ-" : ""}Д1${suffix}`, tables: [{ title: "", cols: [{ h: "Номер" }, { h: "ПІБ" }, { h: "Категорія" }, { h: "Тип" }, { h: "Місяць" }, { h: "Дні" }, m("Нараховано"), m("База"), m("Різниця до мінімальної"), m("Внесок"), ...flag], rows: c.d1.map((r) => [r.tin, r.who, r.cat, r.type, r.month, [r.days, r.sick_days && `хв. ${r.sick_days}`, r.mat_days && `ваг. ${r.mat_days}`, r.unpaid && `б/з ${r.unpaid}`].filter(Boolean).join(", "), r.sum, r.base, r.diff, r.esv, ...f(r)]), totals: [{ label: "Внесок, усього", value: m2(total(c.d1.filter((r) => r.flag !== 1), "esv")) }] }] },
			{ key: `df${c.period}`, title: `Додаток ${fop ? "ФІЗ-" : ""}4ДФ${suffix}`, tables: [{ title: "", cols: [{ h: "Номер" }, { h: "Отримувач" }, { h: "Ознака доходу" }, m("Нараховано"), m("Виплачено"), m("ПДФО нараховано"), m("ПДФО перераховано"), m("Збір нараховано"), m("Збір перераховано"), { h: "Прийнято", f: "date" }, { h: "Звільнено", f: "date" }, { h: "Пільга" }, ...flag], rows: c.df.map((r) => [r.tin, r.who, r.code, r.acc, r.paid, r.pit, r.pit_paid, r.mil, r.mil_paid, r.hired, r.left, r.psp, ...f(r)]), totals: [{ label: "ПДФО", value: m2(total(c.df.filter((r) => r.flag !== 1), "pit")) }, { label: "Військовий збір", value: m2(total(c.df.filter((r) => r.flag !== 1), "mil")) }] }] },
		];
	});
	const sums = { esv: m2(total(columns.map((c) => ({ v: c.sums["7"] })), "v")), pit: m2(total(cur, "pit")), military: m2(total(cur, "mil")) };
	return {
		rows, sums, form: FORMS[kind].main, checks, annexes: [],
		sealed: seal({ annexes, fields, counts, months: columns.map((c) => ({ period: c.period, now: c.now, d1: c.d1, df: c.df, workers: c.workers, civil: c.civil })) }),
		marks: { events: columns.some((c) => c.events) },
		texts: [
			{ code: "katottg", label: "Код території за КАТОТТГ (місцезнаходження платника)", value: text("katottg") },
			{ code: "zip", label: "Поштовий індекс", value: text("zip") },
			{ code: "explain", label: "Доповнення до розрахунку: кожен рядок — окремий запис", rows: 2, value: String(inputs.explain || "") },
		],
	};
}
/** Сплачено ПДФО і збору з дати: за статтями руху коштів */
async function paidTaxes(idOrg, from) {
	const { P } = require("./db");
	const [rows] = await pool.query(`SELECT i.code, SUM(o.amount) AS s FROM \`${P}money_operations\` o JOIN \`${P}money_cashflow_items\` i ON i.id = o.id_cashflow_item WHERE o.id_organization = ? AND o.status = 'posted' AND o.type = 'payment' AND o.op_date >= ? AND i.code IN ('tax_payroll', 'tax_levy') GROUP BY i.code`, [idOrg, from]);
	const of = (c) => m2((rows.find((r) => r.code === c) || {}).s || 0);
	return { pit: of("tax_payroll"), mil: of("tax_levy") };
}

/* ═══ XML ═══ */
const dmy = (s) => (s ? `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}` : "");
const col = (list, get) => {
	const v = list.map(get);
	return v.some((x) => x !== "" && x !== null && x !== undefined) ? v : undefined;
};
/** Документи пакета: розрахунок і додатки за місяцями; number — порядковий номер розрахунку за період */
function documents(x, p, h, data, number) {
	const s = open(data.sealed);
	const fop = data.form === FORMS.F.main;
	const forms = fop ? FORMS.F : FORMS.J;
	const val = (code) => String(((x.texts || []).find((t) => t.code === code) || {}).value || "").trim();
	const base = { [["", "HZ", "HZN", "HZU"][x.doc_stan]]: "1", HZY: String(p.year), HNAME: fop ? personName(h.name) : h.name, HTIN: h.tin, HFILL: h.date, HKBOS: h.signer.code, HBOS: h.signer.name };
	if (h.accountant.name && h.accountant.code) Object.assign(base, { HKBUH: h.accountant.code, HBUH: h.accountant.name });
	const periodField = fop ? { HZKV: String(p.n) } : { HZM: String(p.n) };
	const main = { ...base, ...periodField, HNUM: String(number), HKATOTTG: val("katottg"), HLOC: h.address, HZIP: val("zip"), HSTI: h.authority, HKVED: (h.kveds[0] || {}).code, R081G3: "1", ...s.fields };
	if (/^[^@]+@[^@]+$/.test(h.email || "")) main.HEMAIL = h.email;
	const phone = String(h.phone || "").replace(/[^0-9 ()\-+.,;]/g, "");
	if (phone.length >= 4) main.HTEL = phone;
	for (const [k, v] of Object.entries(s.counts)) if (Number(v)) main[k] = v;
	const notes = val("explain").split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
	if (notes.length) main.T1RXXXXG2S = notes;
	const out = [{ form: forms.main, values: main }];
	const marks = fop ? { d1: "R061", df: "R062" } : { d1: "R061", df: "R064" };
	const count = { d1: 0, df: 0 };
	for (const [i, m] of s.months.entries()) {
		const monthField = fop ? { HNM: String(i + 1) } : {};
		const own = { ...base, ...periodField, ...monthField };
		if (m.d1.length) {
			const r = m.d1;
			const v = {
				...own, ...(fop ? { HNUM1: String(number) } : {}), T1RXXXXG5: col(r, (q) => String(q.ua)), T1RXXXXG6: col(r, (q) => String(q.sex)), T1RXXXXG7S: col(r, (q) => q.tin), T1RXXXXG8: col(r, (q) => String(q.cat)), T1RXXXXG9: col(r, (q) => q.type), T1RXXXXG101: col(r, (q) => String(Number(q.month.slice(5)))), T1RXXXXG102: col(r, (q) => q.month.slice(0, 4)),
				T1RXXXXG111S: col(r, (q) => q.last), T1RXXXXG112S: col(r, (q) => q.first), T1RXXXXG113S: col(r, (q) => q.patr), T1RXXXXG12: col(r, (q) => q.sick_days || ""), T1RXXXXG13: col(r, (q) => q.unpaid || ""), T1RXXXXG14: col(r, (q) => q.days || ""), T1RXXXXG15: col(r, (q) => q.mat_days || ""),
				T1RXXXXG21: col(r, (q) => String(q.main)), T1RXXXXG22: col(r, (q) => String(q.part)), T1RXXXXG23: col(r, () => "0"), T1RXXXXG24: col(r, () => "0"), T1RXXXXG25: col(r, (q) => (q.flag === 0 || q.flag === 1 ? String(q.flag) : "")), T1RXXXXG26: col(r, () => "0"),
			};
			const live = r.filter((q) => q.flag !== 1);
			for (const [n, k] of [["16", "sum"], ["17", "base"], ["18", "diff"], ["20", "esv"]]) {
				v[`T1RXXXXG${n}`] = col(r, (q) => (D(q[k]).isZero() ? "" : q[k]));
				v[`R01G${n}`] = m2(total(live, k));
			}
			count.d1++;
			out.push({ form: forms.d1, cnt: count.d1, values: v });
		}
		if (m.df.length) {
			const r = m.df;
			const v = { ...own, HNUM: String(number), HKATOTTG: val("katottg"), R00G01I: String(m.workers), R00G02I: String(m.civil), T1RXXXXG02: col(r, (q) => q.tin), T1RXXXXG05: col(r, (q) => String(q.code)), T1RXXXXG06D: col(r, (q) => dmy(q.hired)), T1RXXXXG07D: col(r, (q) => dmy(q.left)), T1RXXXXG08: col(r, (q) => q.psp), T1RXXXXG09: col(r, (q) => (q.flag === 0 || q.flag === 1 ? String(q.flag) : "")) };
			const live = r.filter((q) => q.flag !== 1);
			for (const [f, k] of [["03A", "acc"], ["03", "paid"], ["04A", "pit"], ["04", "pit_paid"], ["5A", "mil"], ["5", "mil_paid"]]) {
				v[`T1RXXXXG${f}`] = col(r, (q) => q[k]);
				v[`R01G${f}`] = m2(total(live, k));
			}
			count.df++;
			out.push({ form: forms.df, cnt: count.df, values: v });
		}
	}
	for (const [k, f] of Object.entries(marks)) if (count[k]) Object.assign(main, { [`${f}G3`]: "1", [`${f}G4`]: String(count[k]) });
	return out;
}
/** Додатки зі знімка — для користувача з правом на зарплату */
const annexesOf = (data) => ((data.sealed && open(data.sealed)) || { annexes: [] }).annexes;

module.exports = { FORMS, inputCodes, compute, documents, annexesOf, month, _test: { settle, reportMonth, insured, pairs, corrected, sumsOf, seal, open } };
