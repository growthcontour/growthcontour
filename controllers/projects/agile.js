"use strict";

/**
 * Agile у проєкті: спринти (план → активний → закритий), беклог (задачі без спринту), burndown, швидкість команди,
 * релізи з нотатками, епіки (задачі типу epic) з прогресом для дорожньої карти.
 * Задача "виконана" — у колонці типу done / canceled. Бали — tasks.story_points; без балів burndown рахує задачі.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const T = require("../../helpers/t");

const P = config.get("configDatabase").prefix;
const TB = {
	sp: `\`${P}projects_sprints\``,
	rl: `\`${P}projects_releases\``,
	t: `\`${P}tasks\``,
	s: `\`${P}projects_statuses\``,
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DONE = "s.kind IN ('done', 'canceled')";

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const dateOr = (v, d = null) => (DATE.test(String(v || "")) ? v : d);
const addDays = (d, n) => new Date(Date.parse(String(d).slice(0, 10) + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

/* ─── Спринти ─── */

async function sprints(idProject) {
	const [rows] = await pool.query(
		`SELECT sp.*,
		        (SELECT COUNT(*) FROM ${TB.t} t WHERE t.id_sprint = sp.id AND t.deleted_at IS NULL) AS tasks_total,
		        (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_sprint = sp.id AND t.deleted_at IS NULL AND ${DONE}) AS tasks_closed,
		        (SELECT COALESCE(SUM(t.story_points), 0) FROM ${TB.t} t WHERE t.id_sprint = sp.id AND t.deleted_at IS NULL) AS points_total,
		        (SELECT COALESCE(SUM(t.story_points), 0) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_sprint = sp.id AND t.deleted_at IS NULL AND ${DONE}) AS points_closed,
		        (SELECT COALESCE(SUM(t.estimate), 0) FROM ${TB.t} t WHERE t.id_sprint = sp.id AND t.deleted_at IS NULL) AS hours_total
		   FROM ${TB.sp} sp WHERE sp.id_project = ?
		  ORDER BY FIELD(sp.status, 'active', 'planned', 'closed'), sp.date_start IS NULL, sp.date_start, sp.id`,
		[idProject]
	);
	return rows;
}

async function sprintOf(idProject, id, conn = pool) {
	const [[s]] = await conn.query(`SELECT * FROM ${TB.sp} WHERE id = ? AND id_project = ?`, [id, idProject]);
	if (!s) throw httpErr(404, "projects.e.sprint");
	return s;
}

async function sprintSave(idProject, b) {
	const name = String(b.name || "").trim().slice(0, 100);
	const row = {
		goal: String(b.goal || "").trim().slice(0, 500) || null,
		date_start: dateOr(b.date_start),
		date_end: dateOr(b.date_end),
		capacity_hours: Number(b.capacity_hours) > 0 ? Math.min(99999, Number(b.capacity_hours)) : null,
	};
	if (row.date_start && row.date_end && row.date_end < row.date_start) throw httpErr(400, "projects.e.dates");
	if (b.id) {
		await sprintOf(idProject, b.id);
		if (name) row.name = name;
		await pool.query(`UPDATE ${TB.sp} SET ? WHERE id = ?`, [row, b.id]);
		return { ok: true, id: b.id };
	}
	const [[c]] = await pool.query(`SELECT COUNT(*) AS n FROM ${TB.sp} WHERE id_project = ?`, [idProject]);
	row.name = name || T("projects.sprint_n", { n: c.n + 1 });
	const [r] = await pool.query(`INSERT INTO ${TB.sp} SET ?, id_project = ?, status = 'planned', date_add = NOW()`, [row, idProject]);
	return { ok: true, id: r.insertId };
}

/** Старт: лише один активний спринт у проєкті; фіксуються бали на старті */
async function sprintStart(idProject, id) {
	const s = await sprintOf(idProject, id);
	if (s.status !== "planned") throw httpErr(409, "projects.e.sprint_state");
	const [[a]] = await pool.query(`SELECT id FROM ${TB.sp} WHERE id_project = ? AND status = 'active'`, [idProject]);
	if (a) throw httpErr(409, "projects.e.sprint_active");
	const start = s.date_start || today();
	const end = s.date_end && s.date_end >= start ? s.date_end : addDays(start, 13);
	const [[pts]] = await pool.query(`SELECT COALESCE(SUM(story_points), 0) AS p FROM ${TB.t} WHERE id_sprint = ? AND deleted_at IS NULL`, [id]);
	await pool.query(`UPDATE ${TB.sp} SET status = 'active', date_start = ?, date_end = ?, points_committed = ? WHERE id = ?`, [start, end, pts.p, id]);
	return { ok: true };
}

/** Закриття: результат спринту; незакриті задачі — у вибраний спринт або в беклог */
async function sprintClose(idProject, id, moveTo) {
	const s = await sprintOf(idProject, id);
	if (s.status !== "active") throw httpErr(409, "projects.e.sprint_state");
	let target = null;
	if (moveTo) {
		const m = await sprintOf(idProject, moveTo);
		if (m.status === "closed" || m.id === id) throw httpErr(400, "projects.e.sprint_state");
		target = m.id;
	}
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[res]] = await conn.query(
			`SELECT COALESCE(SUM(t.story_points), 0) AS p, COUNT(*) AS n FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_sprint = ? AND t.deleted_at IS NULL AND s.kind = 'done'`,
			[id]
		);
		await conn.query(
			`UPDATE ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status SET t.id_sprint = ?, t.date_edit = NOW()
			  WHERE t.id_sprint = ? AND t.deleted_at IS NULL AND (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))`,
			[target, id]
		);
		await conn.query(`UPDATE ${TB.sp} SET status = 'closed', points_done = ?, tasks_done = ?, date_closed = NOW() WHERE id = ?`, [res.p, res.n, id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { ok: true };
}

async function sprintDelete(idProject, id) {
	const s = await sprintOf(idProject, id);
	if (s.status === "active") throw httpErr(409, "projects.e.sprint_state");
	await pool.query(`UPDATE ${TB.t} SET id_sprint = NULL WHERE id_sprint = ?`, [id]);
	await pool.query(`DELETE FROM ${TB.sp} WHERE id = ?`, [id]);
	return { ok: true };
}

/**
 * Burndown спринту: ідеальна лінія і фактичний залишок на кінець кожного дня (бали, без балів — задачі).
 * Факт — за датою виконання задач, що зараз у спринті; майбутні дні — без значення.
 */
async function burndown(idProject, id) {
	const s = await sprintOf(idProject, id);
	const start = s.date_start ? String(s.date_start).slice(0, 10) : today();
	const end = s.date_end ? String(s.date_end).slice(0, 10) : addDays(start, 13);
	const [tasks] = await pool.query(
		`SELECT t.story_points, IF(${DONE}, DATE(COALESCE(t.date_done, t.date_edit)), NULL) AS done_day
		   FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_sprint = ? AND t.deleted_at IS NULL`,
		[id]
	);
	const usePoints = tasks.some((t) => t.story_points);
	const w = (t) => (usePoints ? Number(t.story_points) || 0 : 1);
	const total = tasks.reduce((a, t) => a + w(t), 0);
	const days = [];
	for (let d = start; d <= end && days.length < 120; d = addDays(d, 1)) days.push(d);
	const last = s.status === "closed" && s.date_closed ? String(s.date_closed).slice(0, 10) : today();
	const n = Math.max(1, days.length - 1);
	return {
		unit: usePoints ? "points" : "tasks",
		total,
		days: days.map((d, i) => ({
			day: d,
			ideal: Math.round((total - (total * i) / n) * 10) / 10,
			actual: d > last ? null : total - tasks.filter((t) => t.done_day && String(t.done_day).slice(0, 10) <= d).reduce((a, t) => a + w(t), 0),
		})),
	};
}

/** Швидкість: заплановано і виконано балів у закритих спринтах (останні 10) */
async function velocity(idProject) {
	const [rows] = await pool.query(
		`SELECT id, name, date_start, date_end, points_committed, points_done, tasks_done FROM ${TB.sp} WHERE id_project = ? AND status = 'closed' ORDER BY date_closed DESC LIMIT 10`,
		[idProject]
	);
	const list = rows.reverse();
	const done = list.map((r) => Number(r.points_done) || 0);
	const avg = done.length ? Math.round((done.slice(-3).reduce((a, b) => a + b, 0) / Math.min(3, done.length)) * 10) / 10 : null;
	return { sprints: list, average: avg };
}

/* ─── Релізи ─── */

async function releases(idProject) {
	const [rows] = await pool.query(
		`SELECT r.*,
		        (SELECT COUNT(*) FROM ${TB.t} t WHERE t.id_release = r.id AND t.deleted_at IS NULL) AS tasks_total,
		        (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_release = r.id AND t.deleted_at IS NULL AND ${DONE}) AS tasks_closed
		   FROM ${TB.rl} r WHERE r.id_project = ? ORDER BY FIELD(r.status, 'planned', 'released'), r.date_release IS NULL, r.date_release, r.id`,
		[idProject]
	);
	return rows;
}

async function releaseOf(idProject, id) {
	const [[r]] = await pool.query(`SELECT * FROM ${TB.rl} WHERE id = ? AND id_project = ?`, [id, idProject]);
	if (!r) throw httpErr(404, "projects.e.release");
	return r;
}

async function releaseSave(idProject, b) {
	const name = String(b.name || "").trim().slice(0, 64);
	if (!name) throw httpErr(400, "projects.e.name");
	const row = { name, description: String(b.description || "").trim().slice(0, 1000) || null, date_release: dateOr(b.date_release) };
	if (b.notes !== undefined) row.notes = String(b.notes || "").slice(0, 100000) || null;
	if (b.id) {
		await releaseOf(idProject, b.id);
		await pool.query(`UPDATE ${TB.rl} SET ? WHERE id = ?`, [row, b.id]);
		return { ok: true, id: b.id };
	}
	const [r] = await pool.query(`INSERT INTO ${TB.rl} SET ?, id_project = ?, date_add = NOW()`, [row, idProject]);
	return { ok: true, id: r.insertId };
}

/** Нотатки релізу з виконаних задач версії, згруповані за типом (мовою системи) */
async function releaseNotes(idProject, id) {
	const r = await releaseOf(idProject, id);
	const [[p]] = await pool.query(`SELECT code FROM \`${P}projects\` WHERE id = ?`, [idProject]);
	const [rows] = await pool.query(
		`SELECT t.number, t.title, t.type FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status
		  WHERE t.id_release = ? AND t.deleted_at IS NULL AND s.kind = 'done' AND t.type <> 'epic' ORDER BY FIELD(t.type, 'feature', 'improvement', 'bug', 'task', 'question'), t.number`,
		[id]
	);
	const groups = ["feature", "improvement", "bug", "task", "question"];
	const out = [`${r.name}${r.date_release ? " — " + String(r.date_release).slice(0, 10) : ""}`, ""];
	for (const g of groups) {
		const list = rows.filter((x) => x.type === g);
		if (!list.length) continue;
		out.push(T("projects.notes." + g));
		for (const x of list) out.push(`- ${p.code}-${x.number} ${x.title}`);
		out.push("");
	}
	return { ok: true, notes: out.join("\n").trim() };
}

/** Випуск: статус released, дата випуску, нотатки (якщо порожні — згенеровані) */
async function releasePublish(idProject, id) {
	const r = await releaseOf(idProject, id);
	if (r.status === "released") throw httpErr(409, "projects.e.release_done");
	const notes = r.notes || (await releaseNotes(idProject, id)).notes;
	await pool.query(`UPDATE ${TB.rl} SET status = 'released', released_at = NOW(), date_release = COALESCE(date_release, CURDATE()), notes = ? WHERE id = ?`, [notes, id]);
	return { ok: true };
}

async function releaseDelete(idProject, id) {
	await releaseOf(idProject, id);
	await pool.query(`UPDATE ${TB.t} SET id_release = NULL WHERE id_release = ?`, [id]);
	await pool.query(`DELETE FROM ${TB.rl} WHERE id = ?`, [id]);
	return { ok: true };
}

/* ─── Епіки і дорожня карта ─── */

/** Епіки проєкту з прогресом і періодом (власні дати або найраніший старт / найпізніший дедлайн задач епіку) */
async function epics(idProject) {
	const [rows] = await pool.query(
		`SELECT e.id, e.number, e.title, e.priority, e.date_start, e.due_date, s.kind AS status_kind, s.color AS status_color,
		        (SELECT COUNT(*) FROM ${TB.t} t WHERE t.id_epic = e.id AND t.deleted_at IS NULL) AS tasks_total,
		        (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} x ON x.id = t.id_status WHERE t.id_epic = e.id AND t.deleted_at IS NULL AND x.kind IN ('done', 'canceled')) AS tasks_closed,
		        (SELECT COALESCE(SUM(t.story_points), 0) FROM ${TB.t} t WHERE t.id_epic = e.id AND t.deleted_at IS NULL) AS points,
		        (SELECT MIN(COALESCE(t.date_start, t.due_date)) FROM ${TB.t} t WHERE t.id_epic = e.id AND t.deleted_at IS NULL) AS t_start,
		        (SELECT MAX(COALESCE(t.due_date, t.date_start)) FROM ${TB.t} t WHERE t.id_epic = e.id AND t.deleted_at IS NULL) AS t_end
		   FROM ${TB.t} e LEFT JOIN ${TB.s} s ON s.id = e.id_status
		  WHERE e.id_project = ? AND e.type = 'epic' AND e.deleted_at IS NULL ORDER BY e.number`,
		[idProject]
	);
	const d = (v) => (v ? String(v).slice(0, 10) : null);
	return rows
		.map((r) => ({ ...r, start: d(r.date_start) || d(r.t_start), end: d(r.due_date) || d(r.t_end) }))
		.sort((a, b) => (a.start || "9999").localeCompare(b.start || "9999") || a.number - b.number);
}

/** Перевірка, що спринт / реліз / епік належать проєкту задачі */
async function checkAgileRefs(idProject, b) {
	if (b.id_sprint) {
		const s = await sprintOf(idProject, b.id_sprint);
		if (s.status === "closed") throw httpErr(400, "projects.e.sprint_state");
	}
	if (b.id_release) await releaseOf(idProject, b.id_release);
	if (b.id_epic) {
		const [[e]] = await pool.query(`SELECT id FROM ${TB.t} WHERE id = ? AND id_project = ? AND type = 'epic' AND deleted_at IS NULL`, [b.id_epic, idProject]);
		if (!e) throw httpErr(400, "projects.e.epic");
	}
}

/** Масове перенесення задач у спринт (або беклог — null) */
async function moveToSprint(idProject, ids, idSprint) {
	const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Boolean))].slice(0, 1000);
	if (!list.length) return { ok: true, count: 0 };
	if (idSprint) await checkAgileRefs(idProject, { id_sprint: idSprint });
	const [r] = await pool.query(`UPDATE ${TB.t} SET id_sprint = ?, date_edit = NOW() WHERE id_project = ? AND id IN (?) AND deleted_at IS NULL`, [idSprint || null, idProject, list]);
	return { ok: true, count: r.affectedRows };
}

/** Беклог: відкриті задачі без спринту (без епіків), за пріоритетом */
async function backlog(idProject) {
	const [rows] = await pool.query(
		`SELECT t.id, t.number, t.title, t.type, t.priority, t.story_points, t.estimate, t.id_epic, e.title AS epic_title, t.id_assignee, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS assignee_name
		   FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status LEFT JOIN ${TB.t} e ON e.id = t.id_epic LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		  WHERE t.id_project = ? AND t.deleted_at IS NULL AND t.id_sprint IS NULL AND t.type <> 'epic' AND t.id_parent IS NULL
		    AND (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))
		  ORDER BY FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), t.sort, t.id LIMIT 2000`,
		[idProject]
	);
	return rows;
}

/** Задачі спринту для планування */
async function sprintTasks(idSprint) {
	const [rows] = await pool.query(
		`SELECT t.id, t.number, t.title, t.type, t.priority, t.story_points, t.estimate, s.kind AS status_kind, s.name AS status_name, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS assignee_name
		   FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		  WHERE t.id_sprint = ? AND t.deleted_at IS NULL AND t.id_parent IS NULL ORDER BY FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), t.sort, t.id`,
		[idSprint]
	);
	return rows;
}

module.exports = {
	sprints,
	sprintSave,
	sprintStart,
	sprintClose,
	sprintDelete,
	burndown,
	velocity,
	releases,
	releaseSave,
	releaseNotes,
	releasePublish,
	releaseDelete,
	epics,
	checkAgileRefs,
	moveToSprint,
	backlog,
	sprintTasks,
};
