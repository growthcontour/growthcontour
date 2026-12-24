"use strict";

/**
 * Задачі розділів (угода, лід, клієнт, замовлення, звернення) у спільній таблиці tasks: ref_type + ref_id.
 * Задача може бути без проєкту (стан — tasks.state) або в проєкті (стан — колонка дошки id_status).
 * Формат відповіді — як у блоці задач картки угоди (id_user, date_due, estimated_minutes, status, priority 1–4).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const TB = `\`${P}tasks\``;
const STATES = ["new", "in_progress", "on_hold", "done", "canceled"];
const PRIORITY = ["low", "normal", "high", "urgent"]; // 1–4 у блоці угоди
const REFS = ["deal", "lead", "client", "order", "ticket", "conversation"];

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const day = (v) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || "")) ? String(v).slice(0, 10) : null);
const prio = (n) => PRIORITY[Math.min(4, Math.max(1, parseInt(n, 10) || 2)) - 1];

/** Задачі об'єкта; приватні — лише автору й виконавцю */
async function listFor(refType, refId, me) {
	if (!REFS.includes(refType)) throw httpErr(400, "projects.e.bad");
	const [rows] = await pool.query(
		`SELECT t.id, t.ref_id AS id_ref, t.id_project, t.number, p.code, t.id_assignee AS id_user, t.id_user_creator, t.title, t.description,
		        t.date_start, t.due_date AS date_due, t.date_done, ROUND(t.estimate * 60) AS estimated_minutes, NULL AS actual_minutes,
		        CASE WHEN t.id_project IS NULL THEN COALESCE(t.state, 'new')
		             WHEN s.kind = 'done' THEN 'done' WHEN s.kind = 'canceled' THEN 'canceled' WHEN s.kind = 'doing' THEN 'in_progress' ELSE 'new' END AS status,
		        FIELD(t.priority, 'low', 'normal', 'high', 'urgent') AS priority, t.progress, t.is_private, t.date_add, t.date_edit,
		        CONCAT_WS(' ', u.last_name, u.first_name) AS user_name, CONCAT_WS(' ', uc.last_name, uc.first_name) AS creator_name
		   FROM ${TB} t
		   LEFT JOIN \`${P}projects\` p ON p.id = t.id_project
		   LEFT JOIN \`${P}projects_statuses\` s ON s.id = t.id_status
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		   LEFT JOIN \`${P}users\` uc ON uc.id = t.id_user_creator
		  WHERE t.ref_type = ? AND t.ref_id = ? AND t.deleted_at IS NULL
		    AND (t.is_private = 0 OR t.id_user_creator = ? OR t.id_assignee = ?)
		  ORDER BY FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), t.due_date IS NULL, t.due_date, t.id`,
		[refType, refId, me, me]
	);
	return rows;
}

function rowOf(b) {
	const title = String(b.title || "").trim().slice(0, 255);
	if (!title) throw httpErr(400, "projects.e.title");
	const state = STATES.includes(b.status) ? b.status : "new";
	return {
		title,
		description: String(b.description || "").slice(0, 10000) || null,
		id_assignee: parseInt(b.id_user, 10) || null,
		date_start: day(b.date_start),
		due_date: day(b.date_due),
		estimate: parseInt(b.estimated_minutes, 10) > 0 ? Math.round((parseInt(b.estimated_minutes, 10) / 60) * 100) / 100 : null,
		priority: prio(b.priority),
		state,
		progress: state === "done" ? 100 : Math.min(100, Math.max(0, parseInt(b.progress, 10) || 0)),
		is_private: b.is_private ? 1 : 0,
	};
}

async function add(refType, refId, b, me) {
	if (!REFS.includes(refType)) throw httpErr(400, "projects.e.bad");
	const row = rowOf(b);
	if (!row.id_assignee) row.id_assignee = me;
	const [r] = await pool.query(`INSERT INTO ${TB} SET ?, ref_type = ?, ref_id = ?, id_user_creator = ?, date_done = ${row.state === "done" ? "NOW()" : "NULL"}, date_add = NOW(), date_edit = NOW()`, [
		row,
		refType,
		refId,
		me,
	]);
	return { ok: true, id: r.insertId };
}

/** Зміна задачі поза проєктом (задачу проєкту змінюють у проєкті) */
async function edit(refType, refId, id, b) {
	const row = rowOf(b);
	const [r] = await pool.query(
		`UPDATE ${TB} SET ?, date_done = CASE WHEN ? = 'done' THEN COALESCE(date_done, NOW()) ELSE NULL END, date_edit = NOW()
		  WHERE id = ? AND ref_type = ? AND ref_id = ? AND id_project IS NULL AND deleted_at IS NULL`,
		[row, row.state, id, refType, refId]
	);
	if (!r.affectedRows) throw httpErr(404, "projects.e.task_not_found");
	return { ok: true };
}

async function toggle(refType, refId, id, done) {
	const [[t]] = await pool.query(`SELECT id_project FROM ${TB} WHERE id = ? AND ref_type = ? AND ref_id = ? AND deleted_at IS NULL`, [id, refType, refId]);
	if (!t) throw httpErr(404, "projects.e.task_not_found");
	if (t.id_project) {
		// Задача проєкту: перша колонка типу "Готово" або перша колонка "До виконання"
		const [[s]] = await pool.query(
			`SELECT id FROM \`${P}projects_statuses\` WHERE id_project = ? AND kind = ? ORDER BY sort_order, id LIMIT 1`,
			[t.id_project, done ? "done" : "todo"]
		);
		if (!s) throw httpErr(400, "projects.e.status");
		await pool.query(`UPDATE ${TB} SET id_status = ?, date_done = ?, date_edit = NOW() WHERE id = ?`, [s.id, done ? new Date() : null, id]);
		if (done) await require("./tasks").repeatNext(id).catch(() => null);
		return { ok: true };
	}
	const [r] = await pool.query(
		`UPDATE ${TB} SET state = ?, progress = ?, date_done = ?, date_edit = NOW()
		  WHERE id = ? AND ref_type = ? AND ref_id = ? AND id_project IS NULL AND deleted_at IS NULL`,
		[done ? "done" : "new", done ? 100 : 0, done ? new Date() : null, id, refType, refId]
	);
	if (!r.affectedRows) throw httpErr(404, "projects.e.task_not_found");
	if (done) await require("./tasks").repeatNext(id).catch(() => null);
	return { ok: true };
}

async function remove(refType, refId, id) {
	await pool.query(`UPDATE ${TB} SET deleted_at = NOW(), date_edit = NOW() WHERE (id = ? OR id_parent = ?) AND ref_type = ? AND ref_id = ? AND deleted_at IS NULL`, [id, id, refType, refId]);
	return { ok: true };
}

module.exports = { REFS, STATES, listFor, add, edit, toggle, remove };
