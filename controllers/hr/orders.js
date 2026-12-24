"use strict";

/**
 * Кадрові накази: чернетка → проведення (номер без пропусків, зміни в обліку) → скасування (зміни знімаються).
 *   hire      — трудові відносини й перші умови праці; date_from — перший робочий день
 *   transfer  — нові посада, відділ, керівник, графік, ставка; оплата лишається чинною
 *   pay       — нова система або розмір оплати
 *   vacation  — відпустка (усі види країни, крім лікарняних і неявок); trip — відрядження
 *   dismissal — date_from: останній робочий день; фіксує невикористані дні щорічної відпустки
 *   other     — наказ із довільним текстом, на облік не впливає
 * Скасування можливе лише в зворотному порядку: якщо після наказу немає залежних від нього змін.
 */
const db = require("./db");
const time = require("./time");
const providers = require("./providers");
const employees = require("./employees");
const { pool, T, D, httpErr, isDate, ymd, addDays, json, assertOrg, userId, text, decimal, fullName } = db;

const KINDS = ["hire", "transfer", "pay", "vacation", "trip", "dismissal", "other"];
const PAY_KINDS = ["month", "hour", "piece"];
/** Накази, що встановлюють оплату, — лише з правом на неї */
const WITH_PAY = ["hire", "pay"];
const SEQ = "hr_order";

const needPay = (req, kind) => {
	if (WITH_PAY.includes(kind) && !db.can(req, "edit", db.PRIVATE)) throw httpErr(403, "hr.e.forbidden");
};
async function exists(table, id, message) {
	if (!Number(id)) return null;
	const [[x]] = await pool.query(`SELECT id FROM ${table} WHERE id = ?`, [Number(id)]);
	if (!x) throw httpErr(400, message);
	return Number(x.id);
}
async function placeOf(c) {
	const rate = decimal(c.rate, 2, "2") || "1.00";
	if (D(rate).isZero()) throw httpErr(400, "hr.e.number");
	return { id_department: await exists(T.d, c.id_department, "hr.e.not_found"), id_position: await exists(T.pos, c.id_position, "hr.e.position"), id_manager: await exists(T.e, c.id_manager, "hr.e.not_found"), id_schedule: await exists(T.sch, c.id_schedule, "hr.e.schedule_none"), rate };
}
function payOf(c, currency) {
	if (!PAY_KINDS.includes(c.pay_kind)) throw httpErr(400, "hr.e.pay");
	return { pay_kind: c.pay_kind, pay_amount: decimal(c.pay_amount, 2) || "0.00", currency };
}

/** Перевірені поля наказу */
async function clean(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!KINDS.includes(b.kind)) throw httpErr(400, "hr.e.type");
	needPay(req, b.kind);
	if (!isDate(b.date_doc) || !isDate(b.date_from) || (b.date_to && (!isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "hr.e.dates");
	const p = await providers.forOrg(idOrg);
	const d = b.data || {};
	const row = { id_organization: idOrg, kind: b.kind, date_doc: b.date_doc, date_from: b.date_from, date_to: ["vacation", "trip"].includes(b.kind) ? b.date_to || null : null, number: text(b.number, 64), basis: text(b.basis, 500), id_employment: null };
	let data = {};
	if (b.kind === "hire") {
		row.id_employee = Number((await employees.assertEmployee(req, b.id_employee)).id);
		if (!employees.KINDS.includes(d.employment_kind)) throw httpErr(400, "hr.e.type");
		for (const k of ["term_to", "probation_to"]) if (d[k] && (!isDate(d[k]) || d[k] < b.date_from)) throw httpErr(400, "hr.e.dates");
		const civil = d.employment_kind === "civil";
		const place = await placeOf(d);
		if (!place.id_position) throw httpErr(400, "hr.e.position");
		if (!civil && !place.id_schedule) throw httpErr(400, "hr.e.schedule_none");
		data = { employment_kind: d.employment_kind, tab_number: text(d.tab_number, 32), term_to: d.term_to || null, probation_to: civil ? null : d.probation_to || null, vacation_days: civil ? "0" : decimal(d.vacation_days, 2, "366") || "0", liable: !!d.liable, ...place, ...payOf(d, p.org.base_currency) };
	} else {
		const m = await time.employmentOf(req, pool, b.id_employment);
		if (m.id_organization !== idOrg) throw httpErr(400, "hr.e.not_found");
		Object.assign(row, { id_employment: m.id, id_employee: m.id_employee });
		if (b.kind === "transfer") {
			data = await placeOf(d);
			if (!data.id_position) throw httpErr(400, "hr.e.position");
			if (m.kind !== "civil" && !data.id_schedule) throw httpErr(400, "hr.e.schedule_none");
			if (data.id_manager === m.id_employee) throw httpErr(400, "hr.e.self_manager");
		} else if (b.kind === "pay") data = payOf(d, p.org.base_currency);
		else if (b.kind === "vacation") {
			const type = p.absences.find((a) => a.code === d.type);
			if (!type || !["vacation", "leave", "unpaid"].includes(type.kind)) throw httpErr(400, "hr.e.type");
			data = { type: type.code };
		} else if (b.kind === "trip") data = { type: p.absences.find((a) => a.kind === "trip").code, place: text(d.place, 255), purpose: text(d.purpose, 500) };
		else if (b.kind === "dismissal") {
			data = { reason: text(d.reason, 500) };
			if (!data.reason) throw httpErr(400, "hr.e.reason");
		} else {
			data = { title: text(d.title, 255), text: text(d.text, 5000) };
			if (!data.title || !data.text) throw httpErr(400, "hr.e.text");
		}
		if (["vacation", "trip"].includes(b.kind) && !row.date_to) throw httpErr(400, "hr.e.dates");
	}
	return { row, data };
}

function shape(req, o) {
	const data = json(o.data, {});
	if (!db.isPrivate(req)) for (const k of ["pay_kind", "pay_amount"]) delete data[k];
	return {
		id: Number(o.id), id_organization: Number(o.id_organization), number: o.number || "", date_doc: ymd(o.date_doc), kind: o.kind, status: o.status, id_employee: Number(o.id_employee), id_employment: o.id_employment ? Number(o.id_employment) : null, name: o.last_name ? fullName(o) : "",
		date_from: ymd(o.date_from), date_to: ymd(o.date_to), basis: o.basis || "", data,
	};
}
const SELECT = `SELECT o.*, e.last_name, e.first_name, e.patronymic FROM ${T.o} o JOIN ${T.e} e ON e.id = o.id_employee`;
async function list(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const where = ["o.id_organization = ?"];
	const params = [idOrg];
	if (Number(b.id_employee)) (where.push("o.id_employee = ?"), params.push(Number(b.id_employee)));
	else {
		const y = Number(b.year);
		if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "hr.e.period");
		(where.push("(o.date_doc BETWEEN ? AND ? OR o.status = 'draft')"), params.push(`${y}-01-01`, `${y}-12-31`));
	}
	if (KINDS.includes(b.kind)) (where.push("o.kind = ?"), params.push(b.kind));
	const [rows] = await pool.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY o.date_doc DESC, o.id DESC LIMIT 2000`, params);
	return { rows: rows.map((o) => shape(req, o)) };
}
async function row(req, q, id, lock = false) {
	const [[o]] = await q.query(`${SELECT} WHERE o.id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!o) throw httpErr(404, "hr.e.not_found");
	assertOrg(req, o.id_organization);
	return o;
}
/** Наказ і довідка: для щорічної відпустки й звільнення — залишок днів на дату */
async function get(req, id) {
	const o = await row(req, pool, id);
	const item = shape(req, o);
	if (o.status === "draft" && o.id_employment && ["vacation", "dismissal"].includes(o.kind)) item.balance = await balanceAt(o, item.kind === "vacation" ? item.date_to : item.date_from);
	return { item };
}
async function balanceAt(o, date, q = pool) {
	const [[m]] = await q.query(`SELECT * FROM ${T.m} WHERE id = ?`, [o.id_employment]);
	const [abs] = await q.query(`SELECT * FROM ${T.a} WHERE id_employment = ?`, [o.id_employment]);
	const p = await providers.forOrg(o.id_organization);
	const b = await time.balance({ ...m, date_start: ymd(m.date_start), date_end: ymd(m.date_end), vacation_opening_date: ymd(m.vacation_opening_date) }, abs.map(time.absenceOf), p, date);
	return b ? b.balance : null;
}
async function save(req, b) {
	const { row: r, data } = await clean(req, b);
	if (b.id) {
		const o = await row(req, pool, b.id);
		if (o.status !== "draft") throw httpErr(409, "hr.e.order_posted");
		needPay(req, o.kind);
		await pool.query(`UPDATE ${T.o} SET ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [{ ...r, data: JSON.stringify(data) }, o.id]);
		return get(req, o.id);
	}
	const [x] = await pool.query(`INSERT INTO ${T.o} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...r, data: JSON.stringify(data), id_user: userId(req) }]);
	return get(req, x.insertId);
}
async function remove(req, id) {
	const o = await row(req, pool, id);
	if (o.status !== "draft") throw httpErr(409, "hr.e.order_posted");
	await pool.query(`DELETE FROM ${T.o} WHERE id = ? AND status = 'draft'`, [o.id]);
	return {};
}

/* ═══ Проведення ═══ */
const PLACE = ["id_department", "id_position", "id_manager", "id_schedule", "rate"];
const PAY = ["pay_kind", "pay_amount", "currency"];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

async function hire(conn, o, d) {
	const from = ymd(o.date_from);
	if (d.employment_kind === "main") {
		const [[x]] = await conn.query(`SELECT id FROM ${T.m} WHERE id_organization = ? AND id_employee = ? AND kind = 'main' AND (date_end IS NULL OR date_end >= ?) LIMIT 1`, [o.id_organization, o.id_employee, from]);
		if (x) throw httpErr(409, "hr.e.already_main");
	}
	if (d.employment_kind !== "civil") await time.assertOpen(conn, Number(o.id_organization), from);
	let number = d.tab_number;
	if (!number) {
		// Блокування рядків організації: два одночасні прийняття не отримають один номер
		const [rows] = await conn.query(`SELECT number FROM ${T.m} WHERE id_organization = ? FOR UPDATE`, [o.id_organization]);
		number = String(rows.reduce((max, r) => (/^\d{1,9}$/.test(r.number) ? Math.max(max, Number(r.number)) : max), 0) + 1);
	}
	const [m] = await conn
		.query(`INSERT INTO ${T.m} SET ?, date_add = NOW()`, [{ id_organization: o.id_organization, id_employee: o.id_employee, number, kind: d.employment_kind, date_start: from, term_to: d.term_to, probation_to: d.probation_to, vacation_days: d.vacation_days, liable: d.liable ? 1 : 0, id_order: o.id }])
		.catch((e) => {
			throw e.code === "ER_DUP_ENTRY" ? httpErr(409, "hr.e.number_used", { number }) : e;
		});
	await conn.query(`INSERT INTO ${T.c} SET ?`, [{ id_employment: m.insertId, date_from: from, ...pick(d, [...PLACE, ...PAY]), id_order: o.id }]);
	return Number(m.insertId);
}
/** Нові умови: незмінені поля — з чинних на дату. Умови пізніших наказів не переписуються, тому новий має бути останнім */
async function change(conn, o, m, set) {
	const from = ymd(o.date_from);
	if (from < m.date_start || (m.date_end && from > m.date_end)) throw httpErr(400, "hr.e.outside");
	await time.assertOpen(conn, m.id_organization, from);
	const [rows] = await conn.query(`SELECT * FROM ${T.c} WHERE id_employment = ?`, [m.id]);
	const list = rows.map(time.conditionOf);
	if (list.some((c) => c.date_from > from)) throw httpErr(409, "hr.e.later_conditions");
	const cur = time.conditionAt(list, from);
	await conn.query(`INSERT INTO ${T.c} SET ?`, [{ id_employment: m.id, date_from: from, ...pick(cur, [...PLACE, ...PAY]), ...set, id_order: o.id }]);
}
async function dismiss(conn, o, m, d) {
	const last = ymd(o.date_from);
	if (m.date_end) throw httpErr(409, "hr.e.dismissed");
	if (last < m.date_start) throw httpErr(400, "hr.e.outside");
	await time.assertOpen(conn, m.id_organization, addDays(last, 1));
	const [[c]] = await conn.query(`SELECT 1 AS x FROM ${T.c} WHERE id_employment = ? AND date_from > ? LIMIT 1`, [m.id, last]);
	if (c) throw httpErr(409, "hr.e.later_conditions");
	const [[a]] = await conn.query(`SELECT date_from, date_to FROM ${T.a} WHERE id_employment = ? AND date_to > ? LIMIT 1`, [m.id, last]);
	if (a) throw httpErr(409, "hr.e.overlap", { from: ymd(a.date_from), to: ymd(a.date_to) });
	d.vacation_left = await balanceAt(o, last, conn);
	await conn.query(`UPDATE ${T.m} SET date_end = ?, end_reason = ? WHERE id = ?`, [last, d.reason, m.id]);
	await conn.query(`DELETE FROM ${T.td} WHERE id_employment = ? AND date > ?`, [m.id, last]);
}

async function post(req, id) {
	await db.tx(async (conn) => {
		const o = await row(req, conn, id, true);
		if (o.status !== "draft") throw httpErr(409, "hr.e.order_posted");
		needPay(req, o.kind);
		const d = json(o.data, {});
		let idEmployment = o.id_employment;
		if (o.kind === "hire") idEmployment = await hire(conn, o, d);
		else {
			const m = await time.employmentOf(req, conn, o.id_employment, true);
			if (o.kind === "transfer") await change(conn, o, m, pick(d, PLACE));
			else if (o.kind === "pay") await change(conn, o, m, pick(d, PAY));
			else if (["vacation", "trip"].includes(o.kind)) await time.addAbsence(conn, m, { type: d.type, date_from: ymd(o.date_from), date_to: ymd(o.date_to), id_order: o.id, id_user: userId(req) });
			else if (o.kind === "dismissal") await dismiss(conn, o, m, d);
		}
		const number = o.number || (await require("../accounting/numbering").next(conn, SEQ, { id_organization: Number(o.id_organization), date: ymd(o.date_doc) })).number;
		await conn.query(`UPDATE ${T.o} SET status = 'posted', number = ?, id_employment = ?, data = ?, id_user_post = ?, date_post = NOW(), date_edit = NOW() WHERE id = ?`, [number, idEmployment, JSON.stringify(d), userId(req), o.id]);
	});
	return get(req, id);
}

async function cancel(req, id) {
	await db.tx(async (conn) => {
		const o = await row(req, conn, id, true);
		if (o.status !== "posted") throw httpErr(409, "hr.e.order_draft");
		needPay(req, o.kind);
		let idEmployment = o.id_employment;
		if (o.kind !== "other") {
			const m = await time.employmentOf(req, conn, o.id_employment, true);
			const from = ymd(o.date_from);
			if (o.kind === "hire") {
				const [[x]] = await conn.query(`SELECT 1 AS x FROM ${T.o} WHERE id_employment = ? AND id <> ? AND status <> 'cancelled' UNION SELECT 1 FROM ${T.a} WHERE id_employment = ? LIMIT 1`, [m.id, o.id, m.id]);
				if (x) throw httpErr(409, "hr.e.has_changes");
				if (m.kind !== "civil") await time.assertOpen(conn, m.id_organization, from);
				await conn.query(`DELETE FROM ${T.m} WHERE id = ?`, [m.id]);
				idEmployment = null;
			} else if (["transfer", "pay"].includes(o.kind)) {
				const [[mine]] = await conn.query(`SELECT * FROM ${T.c} WHERE id_order = ?`, [o.id]);
				const [[later]] = await conn.query(`SELECT 1 AS x FROM ${T.c} WHERE id_employment = ? AND (date_from > ? OR (date_from = ? AND id > ?)) LIMIT 1`, [m.id, from, from, mine.id]);
				if (later) throw httpErr(409, "hr.e.later_conditions");
				await time.assertOpen(conn, m.id_organization, from);
				await conn.query(`DELETE FROM ${T.c} WHERE id = ?`, [mine.id]);
			} else if (o.kind === "dismissal") {
				await time.assertOpen(conn, m.id_organization, addDays(from, 1));
				await conn.query(`UPDATE ${T.m} SET date_end = NULL, end_reason = NULL WHERE id = ?`, [m.id]);
			} else {
				await time.assertOpen(conn, m.id_organization, from, ymd(o.date_to));
				await conn.query(`DELETE FROM ${T.a} WHERE id_order = ?`, [o.id]);
			}
		}
		await conn.query(`UPDATE ${T.o} SET status = 'cancelled', id_employment = ?, date_edit = NOW() WHERE id = ?`, [idEmployment, o.id]);
	});
	return get(req, id);
}

module.exports = { KINDS, PAY_KINDS, list, get, save, remove, post, cancel, row };
