"use strict";

/**
 * Розрахунок зарплати за місяць. Право hr.payroll: view — перегляд, add / edit — розрахунок, відомості, delete — скасування.
 *   Чернетка рахується скільки завгодно разів; проведення потребує затвердженого табеля і формує проводки
 *   (провайдер hr_payroll). Проводки зведені за відділом і групою витрат: суми окремих людей у журналі не видно.
 *
 *   Відпустка нараховується повністю в місяці свого початку, лікарняний — у місяці закриття; їхні рядки розбито за місяцями,
 *   за які нараховано: ліміти податків наступного місяця враховують уже нараховане наперед.
 *   Договори цивільно-правового характеру сюди не входять.
 */
const db = require("./db");
const time = require("./time");
const calc = require("./payroll-calc");
const providers = require("./providers");
const { pool, T, D, httpErr, ymd, addDays, monthEnd, json, assertOrg, userId, text, decimal, fullName } = db;
const { TYPES, sum, m2 } = calc;

const COSTS = ["admin", "sales", "overhead", "production", "other"];
const prevMonth = (p) => addDays(`${p}-01`, -1).slice(0, 7);
const nextMonth = (p) => addDays(monthEnd(p), 1).slice(0, 7);
const checkPeriod = (p) => {
	if (!time.isPeriod(p)) throw httpErr(400, "hr.e.period");
	return p;
};

/* ═══ Налаштування ═══ */
const clean = (d) => ({ cost: COSTS.includes(d.cost) ? d.cost : "admin", departments: Object.fromEntries(Object.entries(d.departments || {}).filter(([k, v]) => Number(k) && COSTS.includes(v))), reserve: !!d.reserve });
async function settings(idOrg) {
	const [[r]] = await pool.query(`SELECT data FROM ${T.ps} WHERE id_organization = ?`, [idOrg]);
	return clean(r ? json(r.data, {}) : {});
}
async function saveSettings(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const d = clean({ cost: b.cost, reserve: b.reserve, departments: Object.fromEntries((b.departments || []).map((x) => [x.id, x.cost])) });
	await pool.query(`INSERT INTO ${T.ps} (id_organization, data, id_user, date_edit) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE data = VALUES(data), id_user = VALUES(id_user), date_edit = NOW()`, [idOrg, JSON.stringify(d), userId(req)]);
	return { settings: d };
}

/* ═══ Дані місяця ═══ */
const lineOf = (l) => ({
	id: Number(l.id), id_payroll: Number(l.id_payroll), id_employment: Number(l.id_employment), side: l.side, type: l.type, period: l.period, days: l.days === null ? null : D(l.days).toString(), hours: l.hours === null ? null : D(l.hours).toString(), base: l.base === null ? null : D(l.base).toFixed(2),
	rate: l.rate, amount: D(l.amount).toFixed(2), source: l.source, cost: l.cost, id_department: l.id_department ? Number(l.id_department) : null, id_absence: l.id_absence ? Number(l.id_absence) : null, note: l.note || "",
});
/** Заробіток за місяцями: Map(YYYY-MM → { total (без лікарняних), sick, days, days_sick, wage (без відпусток), work });
 * days — календарні без неоплачуваних відсутностей і свят, days_sick — ще й без лікарняних, але зі святами; work — відпрацьовані */
function historyOf({ lines, opening, absences, kinds, holidays, from, to }) {
	const out = new Map();
	const at = (p) => out.get(p) || out.set(p, { total: D(0), sick: D(0), days: 0, days_sick: 0, wage: D(0), work: 0 }).get(p);
	for (const l of lines) {
		if (!(TYPES[l.type] || {}).average) continue;
		const h = at(l.period);
		if (l.type.startsWith("sick_")) h.sick = h.sick.plus(l.amount);
		else h.total = h.total.plus(l.amount);
		if (l.type !== "vacation" && l.type !== "trip" && !l.type.startsWith("sick_")) h.wage = h.wage.plus(l.amount);
		if (l.type === "salary") h.work += Number(l.days) || 0;
	}
	const open = new Map(opening.map((o) => [o.period, o]));
	for (const o of opening) {
		const h = at(o.period);
		(h.total = h.total.plus(o.amount)), (h.sick = h.sick.plus(o.sick));
	}
	for (const [p, h] of out) {
		for (const d of calc.datesOf(p)) {
			if (d < from || (to && d > to)) continue;
			const a = absences.find((x) => x.date_from <= d && x.date_to >= d);
			const pay = a ? (kinds.get(a.type) || {}).pay : "average";
			if (pay && !holidays.has(d)) h.days++;
			if (pay && pay !== "sick") h.days_sick++;
		}
		const cut = open.has(p) ? Number(open.get(p).days_excluded) : 0;
		(h.days = Math.max(0, h.days - cut)), (h.days_sick = Math.max(0, h.days_sick - cut));
	}
	return new Map([...out].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

/** Повний розрахунок без збереження: { people: [{ id_employment, …, lines }], warnings } */
async function compute(idOrg, period, idPayroll) {
	const from = `${period}-01`;
	const to = monthEnd(period);
	const p = await providers.forOrg(idOrg);
	const R = p.payroll;
	const kinds = new Map(p.absences.map((a) => [a.code, a]));
	const set = await settings(idOrg);
	const [[saved]] = await pool.query(`SELECT data FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [idOrg, period]);
	const sheet = saved ? json(saved.data, []) : await time.compute(idOrg, period, p, new Map(p.absences.map((a) => [a.code, a.kind])));
	const warnings = [];
	if (!sheet.length) return { people: [], warnings, reserve_total: "0.00" };
	const ids = sheet.map((r) => r.id_employment);
	const q = async (sql, ...params) => (await pool.query(sql, params))[0];
	const emps = new Map((await q(`SELECT * FROM ${T.m} WHERE id IN (?)`, ids)).map((m) => [Number(m.id), { ...m, id: Number(m.id), id_employee: Number(m.id_employee), date_start: ymd(m.date_start), date_end: ymd(m.date_end), vacation_opening_date: ymd(m.vacation_opening_date) }]));
	const cond = time.group((await q(`SELECT * FROM ${T.c} WHERE id_employment IN (?) ORDER BY date_from, id`, ids)).map(time.conditionOf), "id_employment");
	const abs = time.group((await q(`SELECT * FROM ${T.a} WHERE id_employment IN (?) ORDER BY date_from, id`, ids)).map(time.absenceOf), "id_employment");
	const items = time.group((await q(`SELECT * FROM ${T.it} WHERE id_employment IN (?) AND date_from <= ? AND (date_to IS NULL OR date_to >= ?) ORDER BY id`, ids, period, period)).map(itemOf), "id_employment");
	const facts = time.group((await q(`SELECT * FROM ${T.fc} WHERE id_employee IN (?) AND date_from <= ? AND (date_to IS NULL OR date_to >= ?)`, [...new Set(sheet.map((r) => r.id_employee))], to, from)).map((f) => ({ code: f.code, value: f.value || "", date_from: ymd(f.date_from), date_to: ymd(f.date_to), id_employee: Number(f.id_employee) })), "id_employee");
	const opening = time.group((await q(`SELECT * FROM ${T.ph} WHERE id_employment IN (?)`, ids)).map((h) => ({ ...h, id_employment: Number(h.id_employment) })), "id_employment");
	const posted = time.group((await q(`SELECT l.* FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE l.id_employment IN (?) AND r.status = 'posted' AND r.id <> ?`, ids, Number(idPayroll) || 0)).map(lineOf), "id_employment");
	const left = new Map((await q(`SELECT id_employment, data FROM ${T.o} WHERE id_employment IN (?) AND kind = 'dismissal' AND status = 'posted' AND date_from BETWEEN ? AND ?`, ids, from, to)).map((o) => [Number(o.id_employment), json(o.data, {}).vacation_left]));
	const [[first]] = await pool.query(`SELECT MIN(period) AS period FROM ${T.pr} WHERE id_organization = ? AND id <> ?`, [idOrg, Number(idPayroll) || 0]);
	const start = first.period && first.period < period ? `${first.period}-01` : from;
	const schedules = await time.schedulesMap();
	const holidays = await time.holidaysOf(p, addDays(from, -400), addDays(to, 400));
	const daysOff = await time.holidaysOf(p, from, to, "days_off");
	const rates = await R.rates(to);

	const people = [];
	for (const row of sheet) {
		const m = emps.get(row.id_employment);
		const conditions = cond.get(m.id) || [];
		const own = abs.get(m.id) || [];
		const done = posted.get(m.id) || [];
		const f = facts.get(m.id_employee) || [];
		const ctx = { period, conditions, schedules, holidays, daysOff, days: row.days, rates, kinds };
		const condition = time.conditionAt(conditions, m.date_end && m.date_end < to ? m.date_end : to);
		const dep = condition.id_department;
		const cost = set.departments[dep] || set.cost;
		const lines = calc.worked(ctx);
		const regular = (items.get(m.id) || []).filter((x) => !calc.DEDUCTIONS.includes(x.type));
		lines.push(...calc.items(regular, ctx, lines));

		// Середня рахується на перший день події; історія — проведені місяці й заробіток до початку обліку
		const accrued = done.filter((l) => l.side === "accrual");
		const average = async (purpose, day, more = []) => {
			const history = historyOf({ lines: [...accrued, ...more], opening: opening.get(m.id) || [], absences: own, kinds, holidays, from: m.date_start, to: m.date_end });
			return R.average({ purpose, start: day, history, condition: time.conditionAt(conditions, day) || condition, employment: m, facts: f, holidays });
		};
		const done_ = new Set(accrued.map((l) => l.id_absence).filter(Boolean));
		for (const a of own) {
			const kind = kinds.get(a.type);
			if (!kind || done_.has(a.id) || a.date_from < start || a.date_from > to) continue;
			if (kind.pay === "average") {
				const v = await average("vacation", a.date_from);
				for (const [mm, n] of calc.byMonth(a.date_from, a.date_to, kind.kind === "vacation" ? holidays : new Set()))
					lines.push({ type: "vacation", period: mm, days: String(n), hours: null, base: v.daily, rate: "", amount: m2(D(v.daily).times(n)), source: set.reserve && kind.kind === "vacation" ? "reserve" : "cost", id_absence: a.id, note: `${v.note}; ${v.daily} × ${n}` });
			} else if (kind.pay === "maternity" || (kind.pay === "sick" && a.date_to <= to)) {
				const s = await R.sick({ absence: a, type: kind, average: await average("sick", a.date_from), facts: f, start: a.date_from });
				if (s.warning) warnings.push({ code: s.warning, name: row.name });
				const mid = Number.isFinite(s.own) ? addDays(a.date_from, s.own) : addDays(a.date_to, 1);
				for (const [type, x, y] of [["sick_own", a.date_from, a.date_to < mid ? a.date_to : addDays(mid, -1)], [kind.pay === "maternity" ? "maternity" : "sick_fund", mid < a.date_from ? a.date_from : mid, a.date_to]])
					for (const [mm, n] of calc.byMonth(x, y)) lines.push({ type, period: mm, days: String(n), hours: null, base: s.daily, rate: "", amount: m2(D(s.daily).times(n)), source: type === "sick_own" ? "other" : "fund", id_absence: a.id, note: `${s.note}; ${s.daily} × ${n}` });
			}
			if (["average", "sick", "maternity"].includes(kind.pay) && !done.length && !(opening.get(m.id) || []).length) warnings.push({ code: "no_history", name: row.name });
		}
		// Відрядження: не менше середнього заробітку за відпрацьовані дні
		const trips = row.days.map((d, i) => (d && (kinds.get(d.code) || {}).kind === "trip" && !D(d.hours).isZero() ? `${from.slice(0, 8)}${String(i + 1).padStart(2, "0")}` : null)).filter(Boolean);
		if (trips.length && condition.pay_kind !== "piece") {
			const v = await average("trip", from);
			// Денна оплата місяця: оклад і постійні нарахування, без разових
			const once = new Set(regular.filter((x) => x.once).map((x) => x.id));
			const paid = lines.filter((l) => TYPES[l.type].wage && l.period === period && !once.has(l.id_item));
			const worked = sum(paid.filter((l) => l.type === "salary"), "days");
			const day = worked.isZero() ? D(0) : sum(paid).div(worked, 10);
			const more = D(v.daily).minus(day).times(trips.length).round(2);
			if (more.gt(0)) lines.push({ type: "trip", period, days: String(trips.length), hours: null, base: v.daily, rate: "", amount: m2(more), source: "cost", note: `${v.note}; (${v.daily} − ${m2(day)}) × ${trips.length}` });
		}
		// Звільнення: компенсація невикористаної відпустки або утримання за використану наперед
		if (left.has(m.id) && !D(left.get(m.id) || 0).isZero()) {
			const n = D(left.get(m.id));
			const v = await average("vacation", m.date_end);
			lines.push({ type: n.sign() > 0 ? "vacation_comp" : "vacation_return", period, days: n.toString(), hours: null, base: v.daily, rate: "", amount: m2(D(v.daily).times(n)), source: set.reserve ? "reserve" : "cost", note: `${v.note}; ${v.daily} × ${n.toString()}` });
		}
		lines.push(...(await R.extra({ ...ctx, employment: m, condition, lines, facts: f, share: calc.share(ctx, lines), warn: (code, vars) => warnings.some((w) => w.code === code) || warnings.push({ code, ...vars }) })));
		people.push({ id_employment: m.id, id_employee: m.id_employee, employment: m, condition, name: row.name, number: row.number, position: row.position, department: row.department, id_department: dep, cost, facts: f, absences: own, done, items: items.get(m.id) || [], average, lines: lines.filter((l) => !D(l.amount).isZero()).map((l) => ({ side: "accrual", ...l })) });
	}

	// Податки — разом за всіма місцями роботи людини в організації, суми розносяться за нарахуваннями
	for (const [, list] of time.group(people, "id_employee")) {
		const r = await R.taxes({ period, org: p.org, facts: list[0].facts, employments: list.map((x) => x.employment), lines: list.flatMap((x) => x.lines.map((l) => ({ ...l, id_employment: x.id_employment }))), before: list.flatMap((x) => x.done) });
		for (const w of r.warnings || []) warnings.push({ ...w, name: list[0].name });
		for (const [side, rows] of [["deduction", r.deductions], ["charge", r.charges]])
			for (const t of rows) {
				const flag = side === "charge" ? "social" : "taxable";
				const at = list.flatMap((x) => x.lines.filter((l) => l.side === "accrual" && TYPES[l.type][flag] && (side === "deduction" || l.period === t.period)).map((l) => ({ x, l })));
				// Податок — одним рядком на місце роботи, внески — за джерелом витрат; внески на виплати фонду — витрати підприємства
				const from = (l) => (side === "deduction" ? "cost" : l.source === "fund" ? "other" : l.source);
				const groups = [...time.group(at.map((a) => ({ ...a, key: `${a.x.id_employment}|${from(a.l)}` })), "key").values()];
				if (!groups.length) continue;
				const parts = calc.split(t.amount, groups.map((g) => { const s = sum(g.map((a) => a.l)); return s.sign() > 0 ? s : 0; }));
				groups.forEach((g, i) => {
					if (D(parts[i]).isZero()) return;
					g[0].x.lines.push({ side, type: t.type, period: t.period, days: null, hours: null, base: t.base, rate: t.rate, amount: parts[i], source: from(g[0].l), note: groups.length > 1 ? `${t.note}; ${parts[i]} / ${t.amount}` : t.note });
				});
			}
	}
	for (const x of people) {
		const gross = sum(x.lines.filter((l) => l.side === "accrual"));
		const taxes = sum(x.lines.filter((l) => l.side === "deduction"));
		let net = gross.minus(taxes);
		for (const i of x.items.filter((y) => calc.DEDUCTIONS.includes(y.type))) {
			const base = i.type === "garnish" ? sum(x.lines.filter((l) => l.side === "accrual" && l.type !== "aid_free")).minus(taxes) : gross.minus(taxes);
			let amount = (i.mode === "percent" ? base.times(i.amount).div(100) : D(i.amount)).round(2);
			if (amount.gt(net)) (amount = net.gt(0) ? net : D(0)), warnings.push({ code: "deduction_cut", name: x.name });
			net = net.minus(amount);
			if (!amount.isZero()) x.lines.push({ side: "deduction", type: i.type, period, days: null, hours: null, base: m2(base), rate: i.mode === "percent" ? D(i.amount).toString() : "", amount: m2(amount), source: "cost", note: [i.mode === "percent" ? `${m2(base)} × ${D(i.amount).toString()} %` : "", i.payee, i.note].filter(Boolean).join("; ") });
		}
		const after = gross.minus(taxes);
		if (R.deduction_limit && after.minus(net).gt(after.times(R.deduction_limit).div(100))) warnings.push({ code: "deduction_high", name: x.name, pct: R.deduction_limit });
		if (net.sign() < 0) warnings.push({ code: "negative", name: x.name });
		if (!x.lines.some((l) => l.side === "accrual") && x.condition.pay_kind !== "piece" && !x.absences.some((a) => a.date_from <= to && a.date_to >= from)) warnings.push({ code: "empty", name: x.name });
	}
	const reserve_total = set.reserve ? await reserve(idOrg, period, p, people) : "0.00";
	if (!saved) warnings.unshift({ code: "sheet" });
	return { people, warnings, reserve_total };
}

/**
 * Забезпечення відпусток: невикористані дні × середня × (1 + внески). Рядок місяця — різниця між потрібною сумою і залишком
 * після використання; залишок попереднього місяця рахується за проведеними рядками працівника.
 */
async function reserve(idOrg, period, p, people) {
	const to = monthEnd(period);
	let total = D(0);
	for (const x of people) {
		const m = x.employment;
		const gone = m.date_end && m.date_end <= to;
		const bal = gone ? null : await time.balance(m, x.absences.filter((a) => a.date_from <= to), p, to);
		const days = bal && D(bal.balance).gt(0) ? D(bal.balance) : D(0);
		let target = D(0);
		let note = "0";
		if (!days.isZero()) {
			const v = await x.average("vacation", addDays(to, 1), x.lines.filter((l) => l.side === "accrual"));
			const social = x.lines.filter((l) => l.side === "charge");
			const wage = sum(x.lines.filter((l) => l.side === "accrual" && TYPES[l.type].social));
			// Фактична ставка внесків за місяць: враховує пільгові ставки й максимальну базу
			const top = social.reduce((s, l) => (D(l.rate || 0).gt(s) ? D(l.rate) : s), D(0)).div(100);
			const real = wage.gt(0) ? sum(social).div(wage, 6) : D(0);
			// Доплата внесків до мінімальної бази на відпускні не нараховується
			const rate = real.gt(top) ? top : real;
			target = days.times(v.daily).times(D(1).plus(rate)).round(2);
			note = `${days.toString()} × ${v.daily} × ${D(1).plus(rate).round(4).toString()}`;
		}
		const used = (l) => l.source === "reserve" && l.side !== "deduction" && l.side !== "reserve";
		const was = sum(x.done.filter((l) => l.side === "reserve")).minus(sum(x.done.filter(used)));
		const change = target.minus(was).plus(sum(x.lines.filter(used)));
		if (!change.isZero()) x.lines.push({ side: "reserve", type: "vacation_reserve", period, days: days.toString(), hours: null, base: null, rate: "", amount: m2(change), source: "cost", note });
		total = total.plus(target);
	}
	return m2(total);
}

/* ═══ Збереження і стани ═══ */
async function row(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.pr} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!r) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, r.id_organization);
	return { ...r, id: Number(r.id), id_organization: Number(r.id_organization) };
}
async function build(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const period = checkPeriod(b.period);
	const [[old]] = await pool.query(`SELECT * FROM ${T.pr} WHERE id_organization = ? AND period = ?`, [idOrg, period]);
	if (old && old.status === "posted") throw httpErr(409, "hr.e.payroll_posted");
	const [[later]] = await pool.query(`SELECT period FROM ${T.pr} WHERE id_organization = ? AND period > ? AND status = 'posted' LIMIT 1`, [idOrg, period]);
	if (later) throw httpErr(409, "hr.e.payroll_later", { period: later.period });
	const r = await compute(idOrg, period, old ? old.id : 0);
	if (!r.people.length) throw httpErr(400, "hr.e.sheet_empty");
	const [[gap]] = await pool.query(`SELECT period FROM ${T.pr} WHERE id_organization = ? AND period < ? AND status = 'draft' ORDER BY period LIMIT 1`, [idOrg, period]);
	if (gap) r.warnings.unshift({ code: "previous", period: gap.period });
	const all = r.people.flatMap((x) => x.lines.map((l) => ({ ...l, id_employment: x.id_employment, cost: x.cost, id_department: x.id_department })));
	const side = (s) => m2(sum(all.filter((l) => l.side === s)));
	const head = { accrued: side("accrual"), deducted: side("deduction"), charged: side("charge"), reserve_total: r.reserve_total, warnings: JSON.stringify(r.warnings), id_user: userId(req) };
	const id = await db.tx(async (conn) => {
		let idp = old && Number(old.id);
		if (idp) {
			// Поки рахували, розрахунок могли провести в іншому вікні
			const [u] = await conn.query(`UPDATE ${T.pr} SET ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [head, idp]);
			if (!u.affectedRows) throw httpErr(409, "hr.e.payroll_posted");
			await conn.query(`DELETE FROM ${T.pl} WHERE id_payroll = ?`, [idp]);
		} else idp = Number((await conn.query(`INSERT INTO ${T.pr} SET ?, date_add = NOW(), date_edit = NOW()`, [{ id_organization: idOrg, period, status: "draft", ...head }]))[0].insertId);
		const cols = ["id_employment", "side", "type", "period", "days", "hours", "base", "rate", "amount", "source", "cost", "id_department", "id_absence", "note"];
		if (all.length) await conn.query(`INSERT INTO ${T.pl} (id_payroll, ${cols.join(", ")}) VALUES ?`, [all.map((l) => [idp, ...cols.map((c) => (c === "note" ? String(l.note || "").slice(0, 500) : c === "rate" ? l.rate || "" : l[c] === undefined ? null : l[c]))])]);
		return idp;
	});
	return get(req, { id });
}
/** Розрахунок місяця з рядками: люди, підсумки за видами, виплачено */
async function get(req, b) {
	let r;
	if (b.id) r = await row(req, b.id);
	else {
		const [[x]] = await pool.query(`SELECT id FROM ${T.pr} WHERE id_organization = ? AND period = ?`, [assertOrg(req, b.id_organization), checkPeriod(b.period)]);
		if (!x) return { item: null };
		r = await row(req, x.id);
	}
	const [lines] = await pool.query(`SELECT * FROM ${T.pl} WHERE id_payroll = ? ORDER BY id`, [r.id]);
	const ids = [...new Set(lines.map((l) => Number(l.id_employment)))];
	const [emps] = ids.length ? await pool.query(`SELECT m.id, m.number, m.id_employee, e.last_name, e.first_name, e.patronymic FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee WHERE m.id IN (?) ORDER BY e.last_name, e.first_name, m.id`, [ids]) : [[]];
	const by = time.group(lines.map(lineOf), "id_employment");
	const people = emps.map((m) => {
		const own = by.get(Number(m.id)) || [];
		const side = (s) => sum(own.filter((l) => l.side === s));
		return { id_employment: Number(m.id), id_employee: Number(m.id_employee), name: fullName(m), number: m.number, accrued: m2(side("accrual")), deducted: m2(side("deduction")), charged: m2(side("charge")), net: m2(side("accrual").minus(side("deduction"))), lines: own };
	});
	const totals = new Map();
	for (const l of lines) totals.set(`${l.side}|${l.type}`, (totals.get(`${l.side}|${l.type}`) || D(0)).plus(l.amount));
	const [[st]] = await pool.query(`SELECT COALESCE(SUM(units * (COALESCE(pay_max, pay_min, 0) + COALESCE(allowance, 0))), 0) AS fund FROM ${T.st} WHERE id_organization = ? AND date_from <= ? AND (date_to IS NULL OR date_to >= ?)`, [r.id_organization, monthEnd(r.period), monthEnd(r.period)]);
	return {
		item: {
			id: r.id, id_organization: r.id_organization, period: r.period, status: r.status, accrued: D(r.accrued).toFixed(2), deducted: D(r.deducted).toFixed(2), charged: D(r.charged).toFixed(2), net: D(r.accrued).minus(r.deducted).toFixed(2), reserve_total: D(r.reserve_total).toFixed(2), fund: D(st.fund).toFixed(2),
			warnings: json(r.warnings, []), people, totals: [...totals].map(([k, v]) => ({ side: k.split("|")[0], type: k.split("|")[1], amount: v.toFixed(2) })),
		},
	};
}
async function list(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const y = Number(b.year);
	if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "hr.e.period");
	const [rows] = await pool.query(`SELECT * FROM ${T.pr} WHERE id_organization = ? AND period LIKE ? ORDER BY period DESC`, [idOrg, `${y}-%`]);
	return { rows: rows.map((r) => ({ id: Number(r.id), period: r.period, status: r.status, accrued: D(r.accrued).toFixed(2), deducted: D(r.deducted).toFixed(2), charged: D(r.charged).toFixed(2), net: D(r.accrued).minus(r.deducted).toFixed(2) })), settings: await settings(idOrg) };
}
const enqueue = (q, id) => require("../accounting/posting").enqueue(q, "hr_payroll", id);
async function post(req, id) {
	const draft = await row(req, id);
	if (draft.status !== "draft") throw httpErr(409, "hr.e.payroll_posted");
	const [[sheet]] = await pool.query(`SELECT 1 AS x FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [draft.id_organization, draft.period]);
	if (!sheet) throw httpErr(409, "hr.e.sheet_draft");
	// Табель, накази, нарахування чи параметри могли змінитися після розрахунку: проводиться лише те, що бачила людина
	const lines = async () => JSON.stringify((await pool.query(`SELECT id_employment, side, type, period, source, cost, id_department, amount FROM ${T.pl} WHERE id_payroll = ? ORDER BY id`, [draft.id]))[0]);
	const seen = await lines();
	await build(req, draft);
	if (seen !== (await lines())) throw httpErr(409, "hr.e.payroll_stale");
	await db.tx(async (conn) => {
		const r = await row(req, id, conn, true);
		if (r.status !== "draft") throw httpErr(409, "hr.e.payroll_posted");
		const [[approved]] = await conn.query(`SELECT 1 AS x FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [r.id_organization, r.period]);
		if (!approved) throw httpErr(409, "hr.e.sheet_draft");
		const [[gap]] = await conn.query(`SELECT period FROM ${T.pr} WHERE id_organization = ? AND period < ? AND status = 'draft' LIMIT 1`, [r.id_organization, r.period]);
		if (gap) throw httpErr(409, "hr.e.payroll_previous", { period: gap.period });
		await require("../accounting/periods").assertOpen(req, r.id_organization, monthEnd(r.period));
		await conn.query(`UPDATE ${T.pr} SET status = 'posted', date_post = NOW(), id_user = ? WHERE id = ?`, [userId(req), r.id]);
		await enqueue(conn, r.id);
	});
	return get(req, { id });
}
async function unpost(req, id) {
	await db.tx(async (conn) => {
		const r = await row(req, id, conn, true);
		if (r.status !== "posted") throw httpErr(409, "hr.e.payroll_draft");
		const [[later]] = await conn.query(`SELECT period FROM ${T.pr} WHERE id_organization = ? AND period > ? AND status = 'posted' LIMIT 1`, [r.id_organization, r.period]);
		if (later) throw httpErr(409, "hr.e.payroll_later", { period: later.period });
		const [[paid]] = await conn.query(`SELECT 1 AS x FROM ${T.po} WHERE id_organization = ? AND period >= ? AND kind <> 'advance' AND status = 'paid' LIMIT 1`, [r.id_organization, r.period]);
		if (paid) throw httpErr(409, "hr.e.payroll_paid");
		await require("../accounting/periods").assertOpen(req, r.id_organization, monthEnd(r.period));
		await conn.query(`UPDATE ${T.pr} SET status = 'draft', date_post = NULL WHERE id = ?`, [r.id]);
		await enqueue(conn, r.id);
	});
	return get(req, { id });
}

/* ═══ Нарахування й утримання, факти, заробіток до початку обліку ═══ */
const itemOf = (x) => ({ id: Number(x.id), id_employment: Number(x.id_employment), type: x.type, mode: x.mode, amount: D(x.amount).toString(), once: !!x.once, date_from: x.date_from, date_to: x.date_to || "", payee: x.payee || "", note: x.note || "" });
async function itemsList(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const period = checkPeriod(b.period);
	const [rows] = await pool.query(`SELECT i.*, e.last_name, e.first_name, e.patronymic FROM ${T.it} i JOIN ${T.m} m ON m.id = i.id_employment JOIN ${T.e} e ON e.id = m.id_employee WHERE i.id_organization = ? AND i.date_from <= ? AND (i.date_to IS NULL OR i.date_to >= ?) ORDER BY e.last_name, e.first_name, i.id`, [idOrg, period, period]);
	const [people] = await pool.query(`SELECT m.id, m.number, m.id_employee, e.last_name, e.first_name, e.patronymic FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee WHERE m.id_organization = ? AND m.kind <> 'civil' AND m.date_start <= ? AND (m.date_end IS NULL OR m.date_end >= ?) ORDER BY e.last_name, e.first_name, m.id`, [idOrg, monthEnd(period), `${period}-01`]);
	return { rows: rows.map((x) => ({ ...itemOf(x), name: fullName(x) })), people: people.map((m) => ({ id: Number(m.id), number: m.number, name: fullName(m) })) };
}
async function assertDraft(idOrg, period) {
	const [[x]] = await pool.query(`SELECT 1 AS x FROM ${T.pr} WHERE id_organization = ? AND period >= ? AND status = 'posted' LIMIT 1`, [idOrg, period]);
	if (x) throw httpErr(409, "hr.e.payroll_posted");
}
async function saveItem(req, b) {
	const m = await time.employmentOf(req, pool, b.id_employment);
	const from = checkPeriod(b.date_from);
	if (![...calc.MANUAL, ...calc.DEDUCTIONS].includes(b.type) || m.kind === "civil") throw httpErr(400, "hr.e.type");
	const once = !!b.once;
	if (!once && b.date_to && checkPeriod(b.date_to) < from) throw httpErr(400, "hr.e.dates");
	const mode = b.mode === "percent" ? "percent" : "fixed";
	const amount = decimal(b.amount, 2, mode === "percent" ? "1000" : undefined);
	if (!amount || D(amount).isZero()) throw httpErr(400, "hr.e.number");
	const r = { id_organization: m.id_organization, id_employment: m.id, type: b.type, mode, amount, once: once ? 1 : 0, date_from: from, date_to: once ? from : b.date_to || null, payee: text(b.payee, 255), note: text(b.note, 500), id_user: userId(req) };
	if (b.id) {
		const [[old]] = await pool.query(`SELECT * FROM ${T.it} WHERE id = ? AND id_organization = ?`, [Number(b.id), m.id_organization]);
		if (!old) throw httpErr(404, "hr.e.not_found");
		// Постійне нарахування, що вже враховано, можна лише завершити; решта полів лишаються
		const same = ["id_employment", "type", "mode", "date_from"].every((k) => String(old[k]) === String(r[k])) && D(old.amount).minus(r.amount).isZero() && !!old.once === once;
		await assertDraft(m.id_organization, same && !once ? (r.date_to && (!old.date_to || r.date_to < old.date_to) ? nextMonth(r.date_to) : old.date_to ? nextMonth(old.date_to) : "9999-12") : old.date_from < from ? old.date_from : from);
		await pool.query(`UPDATE ${T.it} SET ? WHERE id = ?`, [r, old.id]);
	} else {
		await assertDraft(m.id_organization, from);
		await pool.query(`INSERT INTO ${T.it} SET ?, date_add = NOW()`, [r]);
	}
	return {};
}
async function removeItem(req, id) {
	const [[x]] = await pool.query(`SELECT * FROM ${T.it} WHERE id = ?`, [Number(id)]);
	if (!x) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, x.id_organization);
	await assertDraft(Number(x.id_organization), x.date_from);
	await pool.query(`DELETE FROM ${T.it} WHERE id = ?`, [x.id]);
	return {};
}
/** Факти працівника і заробіток до початку обліку за місцем роботи */
async function person(req, b) {
	const m = await time.employmentOf(req, pool, b.id_employment);
	const [facts] = await pool.query(`SELECT * FROM ${T.fc} WHERE id_employee = ? ORDER BY date_from DESC, id DESC`, [m.id_employee]);
	const [hist] = await pool.query(`SELECT * FROM ${T.ph} WHERE id_employment = ? ORDER BY period DESC`, [m.id]);
	return {
		facts: facts.map((f) => ({ id: Number(f.id), code: f.code, value: f.value || "", date_from: ymd(f.date_from), date_to: ymd(f.date_to), document: f.document || "" })),
		history: hist.map((h) => ({ period: h.period, amount: D(h.amount).toFixed(2), sick: D(h.sick).toFixed(2), days_excluded: Number(h.days_excluded) })),
	};
}
async function saveFact(req, b) {
	const m = await time.employmentOf(req, pool, b.id_employment);
	const p = await providers.forOrg(m.id_organization);
	const def = p.payroll.facts.find((f) => f.code === b.code);
	if (!def) throw httpErr(400, "hr.e.type");
	if (!db.isDate(b.date_from) || (b.date_to && (!db.isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "hr.e.dates");
	const value = def.value === "number" ? decimal(b.value, 0, "99") : null;
	if (def.value === "number" && !Number(value)) throw httpErr(400, "hr.e.number");
	await pool.query(`INSERT INTO ${T.fc} SET ?`, [{ id_employee: m.id_employee, code: def.code, value, date_from: b.date_from, date_to: b.date_to || null, document: text(b.document, 255) }]);
	return person(req, b);
}
async function removeFact(req, b) {
	const m = await time.employmentOf(req, pool, b.id_employment);
	await pool.query(`DELETE FROM ${T.fc} WHERE id = ? AND id_employee = ?`, [Number(b.id), m.id_employee]);
	return person(req, b);
}
/** Рядки "2026-01; 20000; 1500; 3": місяць, заробіток, лікарняні, виключені дні */
async function saveHistory(req, b) {
	const m = await time.employmentOf(req, pool, b.id_employment);
	const rows = String(b.text || "").split(/\r?\n/).map((l) => l.split(/[;\t]/).map((x) => x.trim())).filter((x) => x[0]);
	const seen = new Set();
	const out = rows.map(([period, amount, sick, days]) => {
		if (!time.isPeriod(period) || seen.has(period) || period < m.date_start.slice(0, 7)) throw httpErr(400, "hr.e.history", { row: period });
		seen.add(period);
		return [m.id, period, decimal(amount, 2) || "0", decimal(sick, 2) || "0", decimal(days, 0, "31") || 0];
	});
	const [[x]] = seen.size ? await pool.query(`SELECT r.period FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE l.id_employment = ? AND r.status = 'posted' AND r.period IN (?) LIMIT 1`, [m.id, [...seen]]) : [[null]];
	if (x) throw httpErr(409, "hr.e.history", { row: x.period });
	await db.tx(async (conn) => {
		await conn.query(`DELETE FROM ${T.ph} WHERE id_employment = ?`, [m.id]);
		if (out.length) await conn.query(`INSERT INTO ${T.ph} (id_employment, period, amount, sick, days_excluded) VALUES ?`, [out]);
	});
	return person(req, b);
}

/* ═══ Проводки ═══ */
require("../accounting/posting").registerProvider("hr_payroll", {
	docTypes: ["payroll_accrual", "payroll_deduction", "payroll_charge", "payroll_reserve"],
	async load(id) {
		await db.ready();
		const [[r]] = await pool.query(`SELECT * FROM ${T.pr} WHERE id = ?`, [Number(id)]);
		if (!r || r.status !== "posted") return [];
		const [rows] = await pool.query(`SELECT side, type, source, cost, COALESCE(id_department, 0) AS dep, SUM(amount) AS amount FROM ${T.pl} WHERE id_payroll = ? GROUP BY side, type, source, cost, COALESCE(id_department, 0)`, [r.id]);
		// Нарахування одного джерела витрат — один документ: вид оплати на рахунок не впливає
		const g = new Map();
		for (const x of rows) {
			const type = ["accrual", "reserve"].includes(x.side) ? x.side : x.type;
			const k = [x.side, type, x.side === "deduction" ? "cost" : x.source, x.side === "deduction" ? "admin" : x.cost, x.side === "deduction" ? 0 : Number(x.dep)].join("|");
			g.set(k, (g.get(k) || D(0)).plus(x.amount));
		}
		const date = monthEnd(r.period);
		return [...g].filter(([, v]) => !v.isZero()).map(([k, v]) => {
			const [side, type, source, cost, dep] = k.split("|");
			return { doc_type: `payroll_${side}`, ref: `${r.id}.${type}.${source}.${cost}.${dep}`, id_organization: Number(r.id_organization), date, date_doc: date, description: r.period, vars: { pay: { period: r.period, type, source, cost, department: Number(dep), amount: v.abs().toFixed(2), negative: v.sign() < 0 } } };
		});
	},
	async list(from, to, idOrg) {
		await db.ready();
		const [rows] = await pool.query(`SELECT id FROM ${T.pr} WHERE period >= ? AND period <= ?${idOrg ? " AND id_organization = ?" : ""}`, [from.slice(0, 7), to.slice(0, 7), ...(idOrg ? [idOrg] : [])]);
		return rows.map((r) => Number(r.id));
	},
});
/** Крок закриття місяця: { status, message, vars } */
async function closeStep(idOrg, period) {
	await db.ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.pr} WHERE id_organization = ? AND period = ?`, [idOrg, period]);
	if (r && r.status === "posted") return { status: "ok", message: "closing.msg.payroll_done", vars: { amount: D(r.accrued).toFixed(2), charged: D(r.charged).toFixed(2) } };
	const [[m]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.m} WHERE id_organization = ? AND kind <> 'civil' AND date_start <= ? AND (date_end IS NULL OR date_end >= ?)`, [idOrg, monthEnd(period), `${period}-01`]);
	return Number(m.n) ? { status: "error", message: "closing.msg.payroll_missing", vars: { n: Number(m.n) } } : { status: "skipped", message: "closing.msg.payroll_none" };
}
/** Податки з проведених розрахунків: [{ period, type, amount }] — для податкового календаря */
async function taxTotals(idOrg, from, to) {
	await db.ready();
	const [rows] = await pool.query(`SELECT r.period, l.type, SUM(l.amount) AS amount FROM ${T.pl} l JOIN ${T.pr} r ON r.id = l.id_payroll WHERE r.id_organization = ? AND r.status = 'posted' AND r.period BETWEEN ? AND ? AND l.side IN ('deduction', 'charge') GROUP BY r.period, l.type`, [idOrg, from, to]);
	return rows.map((x) => ({ period: x.period, type: x.type, amount: D(x.amount).toFixed(2) }));
}

module.exports = { COSTS, settings, saveSettings, compute, build, get, list, post, unpost, itemsList, saveItem, removeItem, person, saveFact, removeFact, saveHistory, closeStep, taxTotals, prevMonth, _test: { historyOf } };
