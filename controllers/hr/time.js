"use strict";

/**
 * Робочий час: графік → план дня, відсутності, ручні зміни → табель; залишки щорічної відпустки.
 *   День табеля: ручна зміна → відсутність → святковий день → графік. Години графіка множаться на частку ставки.
 *   Затверджений табель зберігає знімок; кадрові зміни в затвердженому місяці заборонені, доки затвердження не знято.
 */
const db = require("./db");
const providers = require("./providers");
const { pool, T, D, httpErr, isDate, ymd, addDays, daysBetween, monthEnd, json, assertOrg, userId, text, decimal, fullName } = db;

const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const WORK = "work";
const MAX_DAYS = 1100;

/* ═══ Розрахунки без бази ═══ */
/** План дня: { hours, night, holiday } */
function plan(schedule, date, rate, holidays, daysOff) {
	const none = { hours: "0.00", night: "0.00", holiday: holidays.has(date) };
	if (!schedule || !schedule.days.length) return none;
	let i;
	if (schedule.kind === "cycle") {
		const n = daysBetween("2000-01-01", date) - daysBetween("2000-01-01", schedule.cycle_start);
		i = ((n % schedule.days.length) + schedule.days.length) % schedule.days.length;
	} else {
		if (none.holiday || (daysOff && daysOff.has(date))) return none;
		i = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
	}
	const [h = 0, night = 0] = schedule.days[i] || [];
	return { hours: D(h).times(rate).round(2).toFixed(2), night: D(night).times(rate).round(2).toFixed(2), holiday: none.holiday };
}
/** Умови на дату: останній рядок з date_from ≤ дати */
function conditionAt(list, date) {
	let out = null;
	for (const c of list) if (c.date_from <= date && (!out || c.date_from > out.date_from || (c.date_from === out.date_from && c.id > out.id))) out = c;
	return out;
}
/** День працівника */
function dayOf({ employment, conditions, schedules, absences, manual, holidays, daysOff, kinds }, date) {
	if (date < employment.date_start || (employment.date_end && date > employment.date_end)) return null;
	const c = conditionAt(conditions, date);
	const p = plan(c && schedules.get(c.id_schedule), date, c ? c.rate : 1, holidays, daysOff);
	const m = manual.get(date);
	if (m) return { code: m.code, hours: m.hours, night: m.night, overtime: m.overtime, holiday: p.holiday && !D(m.hours).isZero() ? m.hours : "0.00", plan: p.hours, manual: true };
	const zero = { night: "0.00", overtime: "0.00", holiday: "0.00", plan: p.hours };
	const a = absences.find((x) => x.date_from <= date && x.date_to >= date);
	if (a) return { code: a.type, hours: kinds.get(a.type) === "trip" ? p.hours : "0.00", ...zero };
	if (D(p.hours).isZero()) return { code: "", hours: "0.00", ...zero };
	return { code: WORK, hours: p.hours, ...zero, night: p.night, holiday: p.holiday ? p.hours : "0.00" };
}
/** Підсумок рядка табеля */
function totals(days, kinds) {
	const out = { days: 0, hours: D(0), night: D(0), overtime: D(0), holiday: D(0), plan_days: 0, plan_hours: D(0), absences: {} };
	for (const d of days) {
		if (!d) continue;
		if (!D(d.plan).isZero()) (out.plan_days++, (out.plan_hours = out.plan_hours.plus(d.plan)));
		if (!D(d.hours).isZero()) out.days++;
		for (const k of ["hours", "night", "overtime", "holiday"]) out[k] = out[k].plus(d[k]);
		if (d.code && d.code !== WORK && kinds.has(d.code)) out.absences[d.code] = (out.absences[d.code] || 0) + 1;
	}
	for (const k of ["hours", "night", "overtime", "holiday", "plan_hours"]) out[k] = out[k].toFixed(2);
	return out;
}

/* ═══ Дані ═══ */
async function schedulesMap() {
	const [rows] = await pool.query(`SELECT * FROM ${T.sch}`);
	return new Map(rows.map((s) => [Number(s.id), { id: Number(s.id), name: s.name, kind: s.kind, days: json(s.days, []), cycle_start: ymd(s.cycle_start) }]));
}
const conditionOf = (c) => ({
	id: Number(c.id), id_employment: Number(c.id_employment), date_from: ymd(c.date_from), id_department: c.id_department ? Number(c.id_department) : null, id_position: c.id_position ? Number(c.id_position) : null,
	id_manager: c.id_manager ? Number(c.id_manager) : null, id_schedule: c.id_schedule ? Number(c.id_schedule) : null, rate: String(c.rate), pay_kind: c.pay_kind, pay_amount: String(c.pay_amount), currency: c.currency, id_order: Number(c.id_order),
});
const absenceOf = (a) => ({ id: Number(a.id), id_employment: Number(a.id_employment), type: a.type, date_from: ymd(a.date_from), date_to: ymd(a.date_to), days: D(a.days).toString(), id_order: a.id_order ? Number(a.id_order) : null, doc_number: a.doc_number || "", note: a.note || "" });
const group = (rows, key) => {
	const m = new Map();
	for (const r of rows) (m.get(r[key]) || m.set(r[key], []).get(r[key])).push(r);
	return m;
};
async function holidaysOf(p, from, to, list = "holidays") {
	const out = new Set();
	for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) for (const d of await p[list](y)) if (d >= from && d <= to) out.add(d);
	return out;
}

/** Табель за місяць. Лікарняні без права hr.private показуються як відсутність без виду */
async function sheet(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!isPeriod(b.period)) throw httpErr(400, "hr.e.period");
	const p = await providers.forOrg(idOrg);
	const priv = db.isPrivate(req);
	const kinds = new Map(p.absences.map((a) => [a.code, a.kind]));
	const [[saved]] = await pool.query(`SELECT * FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [idOrg, b.period]);
	const rows = saved ? json(saved.data, []) : await compute(idOrg, b.period, p, kinds);
	const hide = (r) => {
		if (priv) return r;
		const mask = (c) => (kinds.get(c) === "sick" ? "hidden" : c);
		const absences = {};
		for (const [c, n] of Object.entries(r.totals.absences)) absences[mask(c)] = (absences[mask(c)] || 0) + n;
		return { ...r, days: r.days.map((d) => d && { ...d, code: mask(d.code) }), totals: { ...r.totals, absences } };
	};
	return { period: b.period, approved: saved ? { date: String(saved.date_add).replace(" ", "T").slice(0, 16) } : null, rows: rows.map(hide), holidays: [...(await holidaysOf(p, `${b.period}-01`, monthEnd(b.period)))] };
}
async function compute(idOrg, period, p, kinds) {
	const from = `${period}-01`;
	const to = monthEnd(period);
	const [emps] = await pool.query(
		`SELECT m.*, e.last_name, e.first_name, e.patronymic, e.gender FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee
		  WHERE m.id_organization = ? AND m.kind <> 'civil' AND m.date_start <= ? AND (m.date_end IS NULL OR m.date_end >= ?) ORDER BY e.last_name, e.first_name, m.id`,
		[idOrg, to, from]
	);
	if (!emps.length) return [];
	const ids = emps.map((m) => m.id);
	const [cond] = await pool.query(`SELECT * FROM ${T.c} WHERE id_employment IN (?) ORDER BY date_from, id`, [ids]);
	const [abs] = await pool.query(`SELECT * FROM ${T.a} WHERE id_employment IN (?) AND date_from <= ? AND date_to >= ?`, [ids, to, from]);
	const [man] = await pool.query(`SELECT * FROM ${T.td} WHERE id_employment IN (?) AND date BETWEEN ? AND ?`, [ids, from, to]);
	const [pos] = await pool.query(`SELECT id, name FROM ${T.pos}`);
	const [deps] = await pool.query(`SELECT id, name FROM ${T.d}`);
	const names = { pos: new Map(pos.map((x) => [Number(x.id), x.name])), dep: new Map(deps.map((x) => [Number(x.id), x.name])) };
	const byC = group(cond.map(conditionOf), "id_employment");
	const byA = group(abs.map(absenceOf), "id_employment");
	const byM = group(man.map((x) => ({ ...x, id_employment: Number(x.id_employment) })), "id_employment");
	const schedules = await schedulesMap();
	const holidays = await holidaysOf(p, from, to);
	const daysOff = await holidaysOf(p, from, to, "days_off");
	return emps.map((m) => {
		const id = Number(m.id);
		const conditions = byC.get(id) || [];
		const ctx = {
			employment: { date_start: ymd(m.date_start), date_end: ymd(m.date_end) }, conditions, schedules, absences: byA.get(id) || [], holidays, daysOff, kinds,
			manual: new Map((byM.get(id) || []).map((x) => [ymd(x.date), { code: x.code, hours: D(x.hours).toFixed(2), night: D(x.night).toFixed(2), overtime: D(x.overtime).toFixed(2) }])),
		};
		const days = [];
		for (let d = from; d <= to; d = addDays(d, 1)) days.push(dayOf(ctx, d));
		const c = conditionAt(conditions, ctx.employment.date_end && ctx.employment.date_end < to ? ctx.employment.date_end : to);
		return { id_employment: id, id_employee: Number(m.id_employee), number: m.number, name: fullName(m), gender: Number(m.gender), position: (c && names.pos.get(c.id_position)) || "", id_department: c ? c.id_department : null, department: (c && names.dep.get(c.id_department)) || "", days, totals: totals(days, kinds) };
	});
}

/** Затверджені місяці в проміжку: зміни заборонені */
async function assertOpen(conn, idOrg, from, to) {
	const [[x]] = await conn.query(`SELECT period FROM ${T.ts} WHERE id_organization = ? AND period >= ?${to ? " AND period <= ?" : ""} ORDER BY period LIMIT 1`, [idOrg, from.slice(0, 7), ...(to ? [to.slice(0, 7)] : [])]);
	if (x) throw httpErr(409, "hr.e.period_approved", { period: x.period });
}
async function employmentOf(req, conn, id, lock = false) {
	const [[m]] = await conn.query(`SELECT * FROM ${T.m} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!m) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, m.id_organization);
	return { ...m, id: Number(m.id), id_organization: Number(m.id_organization), id_employee: Number(m.id_employee), date_start: ymd(m.date_start), date_end: ymd(m.date_end), vacation_opening_date: ymd(m.vacation_opening_date) };
}
/** Ручна зміна днів; код "auto" повертає день до розрахунку */
async function saveDays(req, b) {
	return db.tx(async (conn) => {
		const m = await employmentOf(req, conn, b.id_employment, true);
		const p = await providers.forOrg(m.id_organization);
		if (!isDate(b.date_from) || !isDate(b.date_to) || b.date_from > b.date_to || daysBetween(b.date_from, b.date_to) > 31) throw httpErr(400, "hr.e.dates");
		if (b.date_from < m.date_start || (m.date_end && b.date_to > m.date_end)) throw httpErr(400, "hr.e.outside");
		await assertOpen(conn, m.id_organization, b.date_from, b.date_to);
		const list = [];
		for (let d = b.date_from; d <= b.date_to; d = addDays(d, 1)) list.push(d);
		if (b.code === "auto") {
			await conn.query(`DELETE FROM ${T.td} WHERE id_employment = ? AND date IN (?)`, [m.id, list]);
			return {};
		}
		const type = p.absences.find((a) => a.code === b.code);
		if (b.code !== WORK && !type) throw httpErr(400, "hr.e.type");
		// Відпустки й лікарняні мають власні документи: через табель їх не ставлять
		if (type && !["trip", "absence"].includes(type.kind)) throw httpErr(400, "hr.e.type_document");
		const h = { hours: decimal(b.hours, 2, "24") || "0.00", night: decimal(b.night, 2, "24") || "0.00", overtime: decimal(b.overtime, 2, "24") || "0.00" };
		if (D(h.night).gt(h.hours) || D(h.overtime).gt(h.hours)) throw httpErr(400, "hr.e.hours");
		await conn.query(`INSERT INTO ${T.td} (id_employment, date, code, hours, night, overtime, id_user, date_edit) VALUES ? ON DUPLICATE KEY UPDATE code = VALUES(code), hours = VALUES(hours), night = VALUES(night), overtime = VALUES(overtime), id_user = VALUES(id_user), date_edit = VALUES(date_edit)`, [
			list.map((d) => [m.id, d, b.code, h.hours, h.night, h.overtime, userId(req), new Date()]),
		]);
		return {};
	});
}
async function approve(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!isPeriod(b.period)) throw httpErr(400, "hr.e.period");
	if (!b.approved) {
		const [[used]] = await pool.query(`SELECT 1 AS x FROM ${T.pr} WHERE id_organization = ? AND period = ? AND status = 'posted'`, [idOrg, b.period]);
		if (used) throw httpErr(409, "hr.e.payroll_posted");
		await pool.query(`DELETE FROM ${T.ts} WHERE id_organization = ? AND period = ?`, [idOrg, b.period]);
		return {};
	}
	const p = await providers.forOrg(idOrg);
	const rows = await compute(idOrg, b.period, p, new Map(p.absences.map((a) => [a.code, a.kind])));
	if (!rows.length) throw httpErr(400, "hr.e.sheet_empty");
	await pool.query(`INSERT IGNORE INTO ${T.ts} (id_organization, period, data, id_user, date_add) VALUES (?, ?, ?, ?, NOW())`, [idOrg, b.period, JSON.stringify(rows), userId(req)]);
	return {};
}

/* ═══ Відсутності ═══ */
/** Додати відсутність у транзакції; days — без святкових, якщо країна їх виключає з відпустки */
async function addAbsence(conn, m, x) {
	if (!isDate(x.date_from) || !isDate(x.date_to) || x.date_from > x.date_to || daysBetween(x.date_from, x.date_to) > MAX_DAYS) throw httpErr(400, "hr.e.dates");
	if (x.date_from < m.date_start || (m.date_end && x.date_to > m.date_end)) throw httpErr(400, "hr.e.outside");
	await assertOpen(conn, m.id_organization, x.date_from, x.date_to);
	const [[same]] = await conn.query(`SELECT date_from, date_to FROM ${T.a} WHERE id_employment = ? AND date_from <= ? AND date_to >= ? AND id <> ? LIMIT 1`, [m.id, x.date_to, x.date_from, Number(x.id) || 0]);
	if (same) throw httpErr(409, "hr.e.overlap", { from: ymd(same.date_from), to: ymd(same.date_to) });
	const p = await providers.forOrg(m.id_organization);
	const type = p.absences.find((a) => a.code === x.type);
	if (!type) throw httpErr(400, "hr.e.type");
	const off = type.kind === "vacation" ? (await holidaysOf(p, x.date_from, x.date_to)).size : 0;
	const row = { id_organization: m.id_organization, id_employment: m.id, type: x.type, date_from: x.date_from, date_to: x.date_to, days: daysBetween(x.date_from, x.date_to) - off, id_order: x.id_order || null, doc_number: text(x.doc_number, 64), note: text(x.note, 500), id_user: x.id_user || null };
	if (x.id) {
		await conn.query(`UPDATE ${T.a} SET ? WHERE id = ?`, [row, Number(x.id)]);
		return Number(x.id);
	}
	const [r] = await conn.query(`INSERT INTO ${T.a} SET ?, date_add = NOW()`, [row]);
	return Number(r.insertId);
}
/** Відсутність без наказу: лікарняний, неявка */
async function saveAbsence(req, b) {
	return db.tx(async (conn) => {
		const m = await employmentOf(req, conn, b.id_employment, true);
		const p = await providers.forOrg(m.id_organization);
		const type = p.absences.find((a) => a.code === b.type);
		if (!type) throw httpErr(400, "hr.e.type");
		if (!["sick", "absence"].includes(type.kind)) throw httpErr(400, "hr.e.type_order");
		if (type.kind === "sick" && !db.can(req, "edit", db.PRIVATE)) throw httpErr(403, "hr.e.forbidden");
		if (b.id) await own(req, conn, b.id, m.id);
		return { id: await addAbsence(conn, m, { ...b, id_order: null, id_user: userId(req) }) };
	});
}
async function own(req, conn, id, idEmployment) {
	const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [Number(id)]);
	if (!a || (idEmployment && Number(a.id_employment) !== idEmployment)) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, a.id_organization);
	if (a.id_order) throw httpErr(409, "hr.e.by_order");
	const p = await providers.forOrg(a.id_organization);
	if ((p.absences.find((x) => x.code === a.type) || {}).kind === "sick" && !db.can(req, "edit", db.PRIVATE)) throw httpErr(403, "hr.e.forbidden");
	await assertOpen(conn, Number(a.id_organization), ymd(a.date_from), ymd(a.date_to));
	return a;
}
async function removeAbsence(req, id) {
	return db.tx(async (conn) => {
		const a = await own(req, conn, id);
		await conn.query(`DELETE FROM ${T.a} WHERE id = ?`, [a.id]);
		return {};
	});
}

/* ═══ Залишки відпустки ═══ */
/** Залишок на дату: { accrued, used, balance } — з вхідним залишком на дату обліку */
async function balance(m, absences, p, date) {
	if (m.kind === "civil" || !D(m.vacation_days).gt(0)) return null;
	const kinds = new Map(p.absences.map((a) => [a.code, a]));
	const start = m.vacation_opening_date && m.vacation_opening_date >= m.date_start ? addDays(m.vacation_opening_date, 1) : m.date_start;
	const to = m.date_end && m.date_end < date ? m.date_end : date;
	const excluded = [];
	let used = D(0);
	for (const a of absences) {
		const type = kinds.get(a.type);
		if (!type || a.date_to < start) continue;
		if (type.accrual === false && a.date_from <= to) excluded.push({ from: a.date_from < start ? start : a.date_from, to: a.date_to > to ? to : a.date_to });
		if (type.kind === "vacation" && a.date_from >= start) used = used.plus(a.days);
	}
	const accrued = start > to ? D(0) : D(await p.vacation({ days: String(m.vacation_days), from: start, to, excluded })).round(2);
	return { opening: D(m.vacation_opening).toFixed(2), accrued: accrued.toFixed(2), used: used.toFixed(2), balance: D(m.vacation_opening).plus(accrued).minus(used).toFixed(2) };
}
/** Залишки всіх працівників і відсутності року */
async function vacations(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const y = Number(b.year);
	if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "hr.e.period");
	const p = await providers.forOrg(idOrg);
	const priv = db.isPrivate(req);
	const date = db.today() > `${y}-12-31` ? `${y}-12-31` : db.today();
	const [emps] = await pool.query(
		`SELECT m.*, e.last_name, e.first_name, e.patronymic FROM ${T.m} m JOIN ${T.e} e ON e.id = m.id_employee
		  WHERE m.id_organization = ? AND m.date_start <= ? AND (m.date_end IS NULL OR m.date_end >= ?) ORDER BY e.last_name, e.first_name, m.id`,
		[idOrg, `${y}-12-31`, `${y}-01-01`]
	);
	const [abs] = emps.length ? await pool.query(`SELECT * FROM ${T.a} WHERE id_employment IN (?) ORDER BY date_from DESC, id DESC`, [emps.map((m) => m.id)]) : [[]];
	const byA = group(abs.map(absenceOf), "id_employment");
	const kinds = new Map(p.absences.map((a) => [a.code, a.kind]));
	const rows = [];
	const list = [];
	for (const m of emps) {
		const own_ = byA.get(Number(m.id)) || [];
		const x = { ...m, date_start: ymd(m.date_start), date_end: ymd(m.date_end), vacation_opening_date: ymd(m.vacation_opening_date) };
		const bal = await balance(x, own_, p, date);
		if (bal) rows.push({ id_employment: Number(m.id), name: fullName(m), number: m.number, vacation_days: D(m.vacation_days).toString(), ...bal });
		for (const a of own_) if (a.date_from <= `${y}-12-31` && a.date_to >= `${y}-01-01`) list.push({ ...a, name: fullName(m), ...(kinds.get(a.type) === "sick" && !priv ? { type: "hidden", doc_number: "", note: "" } : {}) });
	}
	list.sort((a, c) => (a.date_from < c.date_from ? 1 : -1));
	return { date, balances: rows, absences: list };
}

module.exports = { isPeriod, schedulesMap, group, WORK, sheet, compute, saveDays, approve, addAbsence, saveAbsence, removeAbsence, assertOpen, employmentOf, balance, vacations, conditionOf, absenceOf, conditionAt, holidaysOf, _test: { plan, dayOf, totals } };
