"use strict";

/** Довідники кадрів: посади, графіки роботи, штатний розпис з фактичним заповненням. */
const db = require("./db");
const { pool, T, D, httpErr, isDate, ymd, json, assertOrg, text, decimal } = db;

/* ═══ Посади ═══ */
async function positions() {
	const [rows] = await pool.query(`SELECT * FROM ${T.pos} ORDER BY active DESC, name`);
	return { rows: rows.map((r) => ({ id: Number(r.id), name: r.name, code: r.code || "", active: !!r.active })) };
}
const duplicate = (e) => {
	throw e.code === "ER_DUP_ENTRY" ? httpErr(409, "hr.e.duplicate") : e;
};
async function savePosition(b) {
	const row = { name: text(b.name, 255), code: text(b.code, 32), active: b.active ? 1 : 0 };
	if (!row.name) throw httpErr(400, "hr.e.name");
	if (b.id) await pool.query(`UPDATE ${T.pos} SET ? WHERE id = ?`, [row, Number(b.id)]).catch(duplicate);
	else await pool.query(`INSERT INTO ${T.pos} SET ?`, [row]).catch(duplicate);
	return positions();
}

/* ═══ Графіки ═══ */
/** Перший запуск: п'ятиденний тиждень по 8 годин, щоб прийняти працівника без підготовки */
async function schedules(req) {
	let [rows] = await pool.query(`SELECT * FROM ${T.sch} ORDER BY active DESC, name`);
	if (!rows.length) {
		await pool.query(`INSERT INTO ${T.sch} (name, kind, days) VALUES (?, 'week', ?)`, [req.__("hr.schedule_default"), JSON.stringify([[8, 0], [8, 0], [8, 0], [8, 0], [8, 0], [0, 0], [0, 0]])]);
		[rows] = await pool.query(`SELECT * FROM ${T.sch}`);
	}
	return { rows: rows.map((r) => ({ id: Number(r.id), name: r.name, kind: r.kind, days: json(r.days, []), cycle_start: ymd(r.cycle_start), active: !!r.active })) };
}
/** Дні: "8, 8, 8:2, 0" — години, після двокрапки з них нічні */
function parseDays(s, kind) {
	const out = String(s || "").split(/[;,\s]+/).filter(Boolean).map((x) => {
		const [h, n = "0"] = x.split(":");
		const hours = Number(h);
		const night = Number(n);
		if (!(hours >= 0 && hours <= 24 && night >= 0 && night <= hours)) throw httpErr(400, "hr.e.schedule");
		return [hours, night];
	});
	if (kind === "week" ? out.length !== 7 : out.length < 1 || out.length > 62) throw httpErr(400, "hr.e.schedule");
	return out;
}
async function saveSchedule(req, b) {
	const kind = b.kind === "cycle" ? "cycle" : "week";
	const name = text(b.name, 255);
	if (!name) throw httpErr(400, "hr.e.name");
	if (kind === "cycle" && !isDate(b.cycle_start)) throw httpErr(400, "hr.e.dates");
	const row = { name, kind, days: JSON.stringify(parseDays(b.days, kind)), cycle_start: kind === "cycle" ? b.cycle_start : null, active: b.active ? 1 : 0 };
	if (b.id) {
		// Графік, за яким уже працюють, не змінюється: інакше зміниться табель минулих місяців
		const [[old]] = await pool.query(`SELECT * FROM ${T.sch} WHERE id = ?`, [Number(b.id)]);
		if (!old) throw httpErr(404, "hr.e.not_found");
		const [[used]] = await pool.query(`SELECT 1 AS x FROM ${T.c} WHERE id_schedule = ? LIMIT 1`, [old.id]);
		if (used && (old.kind !== kind || JSON.stringify(json(old.days, [])) !== row.days || (ymd(old.cycle_start) || null) !== row.cycle_start)) throw httpErr(409, "hr.e.schedule_used");
		await pool.query(`UPDATE ${T.sch} SET ? WHERE id = ?`, [row, old.id]);
	} else await pool.query(`INSERT INTO ${T.sch} SET ?`, [row]);
	return schedules(req);
}

/* ═══ Штатний розпис ═══ */
async function staffing(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	const date = isDate(b.date) ? b.date : db.today();
	const priv = db.isPrivate(req);
	const [rows] = await pool.query(
		`SELECT s.*, p.name AS position, p.code AS position_code, d.name AS department FROM ${T.st} s JOIN ${T.pos} p ON p.id = s.id_position LEFT JOIN ${T.d} d ON d.id = s.id_department
		  WHERE s.id_organization = ? AND s.date_from <= ? AND (s.date_to IS NULL OR s.date_to >= ?) ORDER BY d.name, p.name, s.id`,
		[idOrg, date, date]
	);
	// Зайняті ставки: чинні умови кожного працівника на дату
	const [cond] = await pool.query(
		`SELECT c.*, p.name AS position, d.name AS department FROM ${T.c} c JOIN ${T.m} m ON m.id = c.id_employment LEFT JOIN ${T.pos} p ON p.id = c.id_position LEFT JOIN ${T.d} d ON d.id = c.id_department
		  WHERE m.id_organization = ? AND m.kind <> 'civil' AND m.date_start <= ? AND (m.date_end IS NULL OR m.date_end >= ?) AND c.date_from <= ? ORDER BY c.date_from, c.id`,
		[idOrg, date, date, date]
	);
	const now = new Map(cond.map((c) => [Number(c.id_employment), c]));
	const key = (x) => `${x.id_department || 0}|${x.id_position || 0}`;
	const busy = new Map();
	for (const c of now.values()) busy.set(key(c), { units: D((busy.get(key(c)) || { units: 0 }).units).plus(c.rate), position: c.position, department: c.department });
	const out = rows.map((r) => {
		// Однакові посада і відділ у двох рядках: спершу заповнюється перший
		const have = busy.get(key(r));
		const take = have ? (have.units.gt(r.units) ? D(r.units) : have.units) : D(0);
		if (have) have.units = have.units.minus(take);
		return {
			id: Number(r.id), id_department: r.id_department ? Number(r.id_department) : null, department: r.department || "", id_position: Number(r.id_position), position: r.position, position_code: r.position_code || "",
			units: D(r.units).toFixed(2), busy: take.toFixed(2), free: D(r.units).minus(take).toFixed(2), date_from: ymd(r.date_from), date_to: ymd(r.date_to),
			...(priv ? { pay_min: r.pay_min === null ? null : D(r.pay_min).toFixed(2), pay_max: r.pay_max === null ? null : D(r.pay_max).toFixed(2), allowance: r.allowance === null ? null : D(r.allowance).toFixed(2), fund: D(r.pay_max || r.pay_min || 0).plus(r.allowance || 0).times(r.units).round(2).toFixed(2) } : {}),
		};
	});
	const extra = [...busy.values()].filter((x) => x.units.gt(0)).map((x) => ({ position: x.position || "", department: x.department || "", units: x.units.toFixed(2) }));
	return { date, rows: out, extra, totals: { units: out.reduce((s, r) => s.plus(r.units), D(0)).toFixed(2), busy: out.reduce((s, r) => s.plus(r.busy), D(0)).toFixed(2), ...(priv ? { fund: out.reduce((s, r) => s.plus(r.fund), D(0)).toFixed(2) } : {}) } };
}
async function saveStaffing(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	if (!db.can(req, "edit", db.PRIVATE)) throw httpErr(403, "hr.e.forbidden");
	if (!Number(b.id_position)) throw httpErr(400, "hr.e.position");
	if (!isDate(b.date_from) || (b.date_to && (!isDate(b.date_to) || b.date_to < b.date_from))) throw httpErr(400, "hr.e.dates");
	const row = { id_organization: idOrg, id_department: Number(b.id_department) || null, id_position: Number(b.id_position), units: decimal(b.units, 2, "9999"), pay_min: decimal(b.pay_min, 2), pay_max: decimal(b.pay_max, 2), allowance: decimal(b.allowance, 2), date_from: b.date_from, date_to: b.date_to || null };
	if (!row.units || D(row.units).isZero()) throw httpErr(400, "hr.e.number");
	if (row.pay_min !== null && row.pay_max !== null && D(row.pay_min).gt(row.pay_max)) throw httpErr(400, "hr.e.number");
	if (b.id) await pool.query(`UPDATE ${T.st} SET ? WHERE id = ? AND id_organization = ?`, [row, Number(b.id), idOrg]);
	else await pool.query(`INSERT INTO ${T.st} SET ?`, [row]);
	return staffing(req, b);
}
async function removeStaffing(req, b) {
	const idOrg = assertOrg(req, b.id_organization);
	await pool.query(`DELETE FROM ${T.st} WHERE id = ? AND id_organization = ?`, [Number(b.id), idOrg]);
	return staffing(req, b);
}

/* ═══ Для друкованих форм пакета країни ═══ */
const one = async (sql, id) => (Number(id) ? (await pool.query(sql, [Number(id)]))[0][0] || {} : {});
async function names([pos], [dep], [sch], [man]) {
	const p = await one(`SELECT name, code FROM ${T.pos} WHERE id = ?`, pos);
	const m = await one(`SELECT last_name, first_name, patronymic FROM ${T.e} WHERE id = ?`, man);
	return { position: p.name || "", position_code: p.code || "", department: (await one(`SELECT name FROM ${T.d} WHERE id = ?`, dep)).name || "", schedule: (await one(`SELECT name FROM ${T.sch} WHERE id = ?`, sch)).name || "", manager: db.fullName(m) };
}
/** Табельний номер, посада й відділ на дату */
async function jobAt(idEmployment, date) {
	const c = (await pool.query(`SELECT id_position, id_department FROM ${T.c} WHERE id_employment = ? AND date_from <= ? ORDER BY date_from DESC, id DESC LIMIT 1`, [Number(idEmployment), date]))[0][0] || {};
	return { number: (await one(`SELECT number FROM ${T.m} WHERE id = ?`, idEmployment)).number || "", ...(await names([c.id_position], [c.id_department], [], [])) };
}

module.exports = { names, jobAt, positions, savePosition, schedules, saveSchedule, staffing, saveStaffing, removeStaffing, _test: { parseDays } };
