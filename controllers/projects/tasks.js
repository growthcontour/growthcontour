"use strict";

/**
 * Задачі проєктів: список (і для дошки), картка, створення і зміни, перенесення на дошці, "взяти в роботу"
 * задачу відділу, підзадачі, чек-лист, коментарі, спостерігачі, зв'язки, сповіщення.
 * Права перевіряє маршрут (роль у проєкті — controllers/projects/access.js).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const T = require("../../helpers/t");

const P = config.get("configDatabase").prefix;
const TB = {
	t: `\`${P}tasks\``,
	p: `\`${P}projects\``,
	s: `\`${P}projects_statuses\``,
	w: `\`${P}tasks_watchers\``,
	ch: `\`${P}tasks_checklist\``,
	c: `\`${P}tasks_comments\``,
	l: `\`${P}tasks_links\``,
};

const TYPES = ["task", "bug", "feature", "improvement", "question", "epic"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const LINKS = ["blocks", "relates", "duplicates"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userName = (a) => `NULLIF(TRIM(CONCAT_WS(' ', ${a}.first_name, ${a}.last_name)), '')`;
const idOrNull = (v) => parseInt(v, 10) || null;
const dateOrNull = (v) => (DATE.test(String(v || "")) ? v : null);
const taskUrl = (t) => `/projects/${t.id_project}/?task=${t.id}`;
const keyOf = (t) => (t.code && t.number ? `${t.code}-${t.number}` : `#${t.id}`);

/* ─── Сповіщення ─── */

function send(type, users, t, message) {
	const list = [...new Set(users.filter(Boolean).map(Number))];
	if (!list.length) return;
	const { notify } = require("../notifications/notify");
	const payload = { title: `${keyOf(t)} ${t.title}`.slice(0, 200), message: String(message || "").slice(0, 300), url: taskUrl(t), date: new Date().toISOString().slice(0, 19).replace("T", " ") };
	for (const u of list) notify({ type, audience: { user: u }, channels: ["inapp", "webpush"], payload, collapseKey: `task_${t.id}_${type}` }).catch((e) => logging.error(e));
}
async function departmentUsers(idDepartment, except) {
	if (!idDepartment) return [];
	const [rows] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id_department = ? AND active = 1 AND id <> ? LIMIT 200`, [idDepartment, except || 0]);
	return rows.map((r) => r.id);
}
async function brief(id) {
	const [[t]] = await pool.query(`SELECT t.id, t.id_project, t.number, t.title, t.id_assignee, t.id_department, t.id_user_creator, p.code FROM ${TB.t} t LEFT JOIN ${TB.p} p ON p.id = t.id_project WHERE t.id = ?`, [id]);
	return t;
}

/* ─── Список ─── */

/**
 * Задачі проєкту. f { q, id_status, id_assignee, mine, overdue, type, priority, open, parent }
 * Повертає усі задачі верхнього рівня (підзадачі — лічильником), до 3000.
 */
async function list(idProject, f, me, idDepartment) {
	const w = ["t.id_project = ?", "t.deleted_at IS NULL"];
	const prm = [idProject];
	if (!f.with_subtasks) w.push("t.id_parent IS NULL");
	const q = String(f.q || "").trim();
	if (q) {
		const n = /^\d+$/.test(q) ? parseInt(q, 10) : /-(\d+)$/.test(q) ? parseInt(q.split("-").pop(), 10) : 0;
		w.push(n ? "(t.title LIKE ? OR t.number = ?)" : "t.title LIKE ?");
		prm.push(`%${q}%`);
		if (n) prm.push(n);
	}
	if (idOrNull(f.id_status)) w.push("t.id_status = ?") && prm.push(idOrNull(f.id_status));
	if (idOrNull(f.id_assignee)) w.push("t.id_assignee = ?") && prm.push(idOrNull(f.id_assignee));
	if (f.mine) {
		w.push(idDepartment ? "(t.id_assignee = ? OR (t.id_assignee IS NULL AND t.id_department = ?))" : "t.id_assignee = ?");
		prm.push(me);
		if (idDepartment) prm.push(idDepartment);
	}
	if (TYPES.includes(f.type)) w.push("t.type = ?") && prm.push(f.type);
	// Спринт: номер, "active" — активний спринт проєкту, "backlog" — без спринту
	if (f.sprint === "backlog") w.push("t.id_sprint IS NULL");
	else if (f.sprint === "active") w.push(`t.id_sprint = (SELECT sp.id FROM \`${P}projects_sprints\` sp WHERE sp.id_project = t.id_project AND sp.status = 'active' LIMIT 1)`);
	else if (idOrNull(f.sprint)) w.push("t.id_sprint = ?") && prm.push(idOrNull(f.sprint));
	if (idOrNull(f.id_epic)) w.push("t.id_epic = ?") && prm.push(idOrNull(f.id_epic));
	if (PRIORITIES.includes(f.priority)) w.push("t.priority = ?") && prm.push(f.priority);
	if (f.open) w.push("(s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))");
	if (f.overdue) w.push("t.due_date < CURDATE() AND (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))");
	const [rows] = await pool.query(
		`SELECT t.id, t.number, t.id_parent, t.title, t.type, t.priority, t.id_status, t.id_assignee, t.id_department, t.estimate, t.date_start, t.due_date, t.tags, t.sort, t.date_add, t.date_done,
		        t.story_points, t.id_sprint, t.id_release, t.id_epic,
		        s.kind AS status_kind, ${userName("u")} AS assignee_name, d.name AS department_name,
		        (SELECT COUNT(*) FROM ${TB.t} x WHERE x.id_parent = t.id AND x.deleted_at IS NULL) AS subtasks,
		        (SELECT COUNT(*) FROM ${TB.ch} x WHERE x.id_task = t.id) AS check_total,
		        (SELECT COUNT(*) FROM ${TB.ch} x WHERE x.id_task = t.id AND x.is_done = 1) AS check_done,
		        (SELECT COUNT(*) FROM ${TB.c} x WHERE x.id_task = t.id AND x.deleted_at IS NULL) AS comments
		   FROM ${TB.t} t
		   LEFT JOIN ${TB.s} s ON s.id = t.id_status
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		   LEFT JOIN \`${P}company_departments\` d ON d.id = t.id_department
		  WHERE ${w.join(" AND ")}
		  ORDER BY t.sort, t.id LIMIT 3000`,
		prm
	);
	return rows.map((r) => ({ ...r, overdue: !!(r.due_date && r.due_date < new Date().toISOString().slice(0, 10) && !["done", "canceled"].includes(r.status_kind)) }));
}

/* ─── Картка ─── */

async function get(id) {
	const [[t]] = await pool.query(
		`SELECT t.*, p.code, p.name AS project_name, s.name AS status_name, s.kind AS status_kind, s.color AS status_color,
		        ${userName("u")} AS assignee_name, ${userName("cr")} AS creator_name, d.name AS department_name,
		        pt.number AS parent_number, pt.title AS parent_title, ep.number AS epic_number, ep.title AS epic_title
		   FROM ${TB.t} t
		   LEFT JOIN ${TB.t} ep ON ep.id = t.id_epic
		   LEFT JOIN ${TB.p} p ON p.id = t.id_project
		   LEFT JOIN ${TB.s} s ON s.id = t.id_status
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		   LEFT JOIN \`${P}users\` cr ON cr.id = t.id_user_creator
		   LEFT JOIN \`${P}company_departments\` d ON d.id = t.id_department
		   LEFT JOIN ${TB.t} pt ON pt.id = t.id_parent
		  WHERE t.id = ? AND t.deleted_at IS NULL`,
		[id]
	);
	if (!t) throw httpErr(404, "projects.e.task_not_found");
	const [subtasks] = await pool.query(
		`SELECT t.id, t.number, t.title, t.id_status, s.kind AS status_kind, s.name AS status_name, ${userName("u")} AS assignee_name
		   FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		  WHERE t.id_parent = ? AND t.deleted_at IS NULL ORDER BY t.sort, t.id`,
		[id]
	);
	const [checklist] = await pool.query(`SELECT id, text, is_done FROM ${TB.ch} WHERE id_task = ? ORDER BY sort_order, id`, [id]);
	const [watchers] = await pool.query(`SELECT w.id_user, ${userName("u")} AS name FROM ${TB.w} w JOIN \`${P}users\` u ON u.id = w.id_user WHERE w.id_task = ? ORDER BY name`, [id]);
	const [links] = await pool.query(
		`SELECT l.id, l.kind, 'out' AS dir, x.id AS id_task, x.number, x.title, s.kind AS status_kind FROM ${TB.l} l JOIN ${TB.t} x ON x.id = l.id_task_to LEFT JOIN ${TB.s} s ON s.id = x.id_status WHERE l.id_task = ? AND x.deleted_at IS NULL
		 UNION ALL
		 SELECT l.id, l.kind, 'in' AS dir, x.id AS id_task, x.number, x.title, s.kind AS status_kind FROM ${TB.l} l JOIN ${TB.t} x ON x.id = l.id_task LEFT JOIN ${TB.s} s ON s.id = x.id_status WHERE l.id_task_to = ? AND x.deleted_at IS NULL`,
		[id, id]
	);
	return { ...t, key: keyOf(t), subtasks, checklist, watchers, links, ref: await refInfo(t.ref_type, t.ref_id) };
}

/** Звідки задача: тип, посилання і назва об'єкта */
const REF_SQL = {
	deal: [`SELECT title AS name FROM \`${P}deals\` WHERE id = ?`, "/deals/{id}"],
	lead: [`SELECT title AS name FROM \`${P}leads\` WHERE id = ?`, "/leads/{id}/"],
	client: [`SELECT display_name AS name FROM \`${P}clients\` WHERE id = ?`, "/clients/{id}/"],
	order: [`SELECT reference AS name FROM \`${P}orders\` WHERE id = ?`, "/orders/{id}/"],
	ticket: [`SELECT CONCAT_WS(' ', number, subject) AS name FROM \`${P}support_tickets\` WHERE id = ?`, "/support/{id}/"],
	conversation: [`SELECT CONCAT('#', id) AS name, url_token AS token FROM \`${P}contact_center_conversations\` WHERE id = ?`, "/contact-center/chat/{token}/"],
};
async function refInfo(type, id) {
	if (!type || !id || !REF_SQL[type]) return null;
	const [[r]] = await pool.query(REF_SQL[type][0], [id]).catch(() => [[null]]);
	const url = REF_SQL[type][1].replace("{id}", id).replace("{token}", (r && r.token) || "");
	return { type, id, name: (r && r.name) || "#" + id, url: r ? url : "" };
}

/* ─── Створення і зміни ─── */

async function checkPeople(conn, b) {
	if (b.id_assignee) {
		const [[u]] = await conn.query(`SELECT id FROM \`${P}users\` WHERE id = ?`, [b.id_assignee]);
		if (!u) throw httpErr(400, "projects.e.user");
	}
	if (b.id_department) {
		const [[d]] = await conn.query(`SELECT id FROM \`${P}company_departments\` WHERE id = ?`, [b.id_department]);
		if (!d) throw httpErr(400, "projects.e.department");
	}
}

async function statusOf(conn, idProject, idStatus) {
	if (idStatus) {
		const [[s]] = await conn.query(`SELECT id, kind FROM ${TB.s} WHERE id = ? AND id_project = ?`, [idStatus, idProject]);
		if (!s) throw httpErr(400, "projects.e.status");
		return s;
	}
	const [[s]] = await conn.query(`SELECT id, kind FROM ${TB.s} WHERE id_project = ? ORDER BY sort_order, id LIMIT 1`, [idProject]);
	return s || { id: null, kind: "todo" };
}

async function create(idProject, b, me) {
	const title = String(b.title || "").trim().slice(0, 255);
	if (!title) throw httpErr(400, "projects.e.title");
	const conn = await pool.getConnection();
	let id;
	try {
		await conn.beginTransaction();
		const [[p]] = await conn.query(`SELECT id FROM ${TB.p} WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [idProject]);
		if (!p) throw httpErr(404, "projects.e.not_found");
		const idParent = idOrNull(b.id_parent);
		if (idParent) {
			const [[x]] = await conn.query(`SELECT id FROM ${TB.t} WHERE id = ? AND id_project = ? AND deleted_at IS NULL`, [idParent, idProject]);
			if (!x) throw httpErr(400, "projects.e.parent");
		}
		const st = await statusOf(conn, idProject, idOrNull(b.id_status));
		const row = {
			id_project: idProject,
			id_parent: idParent,
			title,
			description: String(b.description || "").slice(0, 200000) || null,
			type: TYPES.includes(b.type) ? b.type : "task",
			priority: PRIORITIES.includes(b.priority) ? b.priority : "normal",
			id_status: st.id,
			id_assignee: idOrNull(b.id_assignee),
			id_department: idOrNull(b.id_department),
			estimate: Number(b.estimate) > 0 ? Math.min(99999, Math.round(Number(b.estimate) * 100) / 100) : null,
			date_start: dateOrNull(b.date_start),
			due_date: dateOrNull(b.due_date),
			tags: String(b.tags || "").trim().slice(0, 255) || null,
			story_points: parseInt(b.story_points, 10) > 0 ? Math.min(999, parseInt(b.story_points, 10)) : null,
			id_sprint: idOrNull(b.id_sprint),
			id_release: idOrNull(b.id_release),
			id_epic: idOrNull(b.id_epic),
		};
		await checkPeople(conn, row);
		if (row.id_sprint || row.id_release || row.id_epic) await require("./agile").checkAgileRefs(idProject, row);
		await conn.query(`UPDATE ${TB.p} SET task_seq = LAST_INSERT_ID(task_seq + 1) WHERE id = ?`, [idProject]);
		const [[seq]] = await conn.query(`SELECT LAST_INSERT_ID() AS n`);
		const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort), 0) + 1000 AS s FROM ${TB.t} WHERE id_project = ? AND id_status <=> ?`, [idProject, st.id]);
		const [r] = await conn.query(`INSERT INTO ${TB.t} SET ?, number = ?, sort = ?, id_user_creator = ?, date_add = NOW(), date_edit = NOW(), date_done = ${st.kind === "done" ? "NOW()" : "NULL"}`, [
			row,
			seq.n,
			mx.s,
			me,
		]);
		id = r.insertId;
		await conn.query(`INSERT IGNORE INTO ${TB.w} (id_task, id_user) VALUES (?, ?)`, [id, me]);
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	const t = await brief(id);
	require("../automation/engine").emit("tasks", "created", id);
	if (t.id_assignee && t.id_assignee !== me) send("tasks.assigned", [t.id_assignee], t, T("projects.n.assigned"));
	else if (!t.id_assignee && t.id_department) send("tasks.department", await departmentUsers(t.id_department, me), t, T("projects.n.department"));
	return { ok: true, id, key: keyOf(t), url: taskUrl(t) };
}

const EDITABLE = ["title", "description", "type", "priority", "id_status", "id_assignee", "id_department", "estimate", "date_start", "due_date", "tags", "id_parent", "repeat_unit", "repeat_every", "repeat_until", "story_points", "id_sprint", "id_release", "id_epic"];
const REPEAT = ["day", "week", "month", "year"];

/** opts.depth — глибина ланцюжка автоматизацій (зміну може зробити автоматизація) */
async function update(id, b, me, opts = {}) {
	const [[cur]] = await pool.query(`SELECT * FROM ${TB.t} WHERE id = ? AND deleted_at IS NULL`, [id]);
	if (!cur) throw httpErr(404, "projects.e.task_not_found");
	const set = {};
	for (const k of EDITABLE) {
		if (b[k] === undefined) continue;
		const v = b[k];
		if (k === "title") {
			const s = String(v || "").trim().slice(0, 255);
			if (!s) throw httpErr(400, "projects.e.title");
			set.title = s;
		} else if (k === "description") set.description = String(v || "").slice(0, 200000) || null;
		else if (k === "type") {
			if (!TYPES.includes(v)) throw httpErr(400, "projects.e.bad");
			set.type = v;
		} else if (k === "priority") {
			if (!PRIORITIES.includes(v)) throw httpErr(400, "projects.e.bad");
			set.priority = v;
		} else if (k === "estimate") set.estimate = Number(v) > 0 ? Math.min(99999, Math.round(Number(v) * 100) / 100) : null;
		else if (k === "tags") set.tags = String(v || "").trim().slice(0, 255) || null;
		else if (k === "date_start" || k === "due_date") set[k] = dateOrNull(v);
		else if (k === "id_parent") {
			const pid = idOrNull(v);
			if (pid) {
				if (pid === id) throw httpErr(400, "projects.e.parent");
				const [[x]] = await pool.query(`SELECT id, id_parent FROM ${TB.t} WHERE id = ? AND id_project = ? AND deleted_at IS NULL`, [pid, cur.id_project]);
				if (!x || x.id_parent === id) throw httpErr(400, "projects.e.parent");
			}
			set.id_parent = pid;
		} else if (k === "repeat_unit") {
			if (v && !REPEAT.includes(v)) throw httpErr(400, "projects.e.bad");
			set.repeat_unit = v || null;
		} else if (k === "story_points") set.story_points = parseInt(v, 10) > 0 ? Math.min(999, parseInt(v, 10)) : null;
		else if (k === "repeat_every") set.repeat_every = Math.min(999, Math.max(1, parseInt(v, 10) || 1));
		else if (k === "repeat_until") set.repeat_until = dateOrNull(v);
		else set[k] = idOrNull(v);
	}
	if (set.id_sprint || set.id_release || set.id_epic) {
		if (!cur.id_project) throw httpErr(400, "projects.e.bad");
		if (set.id_epic && set.id_epic === id) throw httpErr(400, "projects.e.epic");
		await require("./agile").checkAgileRefs(cur.id_project, set);
	}
	if (set.id_status !== undefined) {
		const st = await statusOf(pool, cur.id_project, set.id_status);
		set.id_status = st.id;
		set.date_done = st.kind === "done" ? cur.date_done || new Date() : null;
	}
	await checkPeople(pool, set);
	const changed = Object.keys(set).filter((k) => String(set[k] ?? "") !== String(cur[k] ?? "") || k === "date_done");
	if (!changed.length) return { ok: true, changed: false };
	await pool.query(`UPDATE ${TB.t} SET ?, date_edit = NOW() WHERE id = ?`, [set, id]);

	const t = await brief(id);
	// Автоматизації (controllers/automation/tasks.js)
	const engine = require("../automation/engine");
	const depth = Number(opts.depth) || 0;
	if (set.id_assignee !== undefined && set.id_assignee && set.id_assignee !== cur.id_assignee) engine.emit("tasks", "assigned", id, { depth });
	if (set.id_status !== undefined && set.id_status !== cur.id_status) {
		engine.emit("tasks", "status_change", id, { depth, from: cur.id_status });
		if (set.date_done && !cur.date_done) engine.emit("tasks", "done", id, { depth });
	}
	if (set.id_assignee !== undefined && set.id_assignee && set.id_assignee !== cur.id_assignee && set.id_assignee !== me) send("tasks.assigned", [set.id_assignee], t, T("projects.n.assigned"));
	if (set.id_department !== undefined && set.id_department && set.id_department !== cur.id_department && !t.id_assignee)
		send("tasks.department", await departmentUsers(set.id_department, me), t, T("projects.n.department"));
	if (set.date_done && !cur.date_done) await repeatNext(id).catch((e) => logging.error(e));
	if (set.id_status !== undefined && set.id_status !== cur.id_status) {
		const [[s]] = await pool.query(`SELECT name FROM ${TB.s} WHERE id = ?`, [set.id_status]);
		const [w] = await pool.query(`SELECT id_user FROM ${TB.w} WHERE id_task = ?`, [id]);
		send("tasks.status", [t.id_assignee, t.id_user_creator, ...w.map((x) => x.id_user)].filter((u) => u !== me), t, T("projects.n.status", { status: (s && s.name) || "" }));
	}
	return { ok: true, changed: true };
}

/** Перенесення на дошці: інший статус і позиція (sort між сусідами рахує браузер) */
async function move(id, b, me) {
	const sort = Number(b.sort);
	if (!Number.isFinite(sort)) throw httpErr(400, "projects.e.bad");
	const r = await update(id, { id_status: b.id_status }, me);
	await pool.query(`UPDATE ${TB.t} SET sort = ? WHERE id = ?`, [sort, id]);
	return { ok: true, changed: r.changed };
}

/** Задача на відділ: будь-хто з відділу бере її собі */
async function take(id, me, myDepartment) {
	const [[t]] = await pool.query(`SELECT id, id_assignee, id_department FROM ${TB.t} WHERE id = ? AND deleted_at IS NULL`, [id]);
	if (!t) throw httpErr(404, "projects.e.task_not_found");
	if (t.id_assignee) throw httpErr(409, "projects.e.taken");
	if (!t.id_department || t.id_department !== myDepartment) throw httpErr(403, "projects.e.not_your_department");
	const [r] = await pool.query(`UPDATE ${TB.t} SET id_assignee = ?, date_edit = NOW() WHERE id = ? AND id_assignee IS NULL`, [me, id]);
	if (!r.affectedRows) throw httpErr(409, "projects.e.taken");
	await pool.query(`INSERT IGNORE INTO ${TB.w} (id_task, id_user) VALUES (?, ?)`, [id, me]);
	return { ok: true };
}

async function remove(id) {
	await pool.query(`UPDATE ${TB.t} SET deleted_at = NOW(), date_edit = NOW() WHERE (id = ? OR id_parent = ?) AND deleted_at IS NULL`, [id, id]);
	return { ok: true };
}

/* ─── Повторювані задачі ─── */

/** Дата + N одиниць (місяць — з урахуванням кінця місяця: 31.01 + 1 міс = 28/29.02) */
function shift(d, unit, n) {
	const [y, m, dd] = String(d).slice(0, 10).split("-").map(Number);
	if (unit === "day" || unit === "week") return new Date(Date.UTC(y, m - 1, dd + n * (unit === "week" ? 7 : 1))).toISOString().slice(0, 10);
	const months = unit === "year" ? n * 12 : n;
	const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
	return new Date(Date.UTC(y, m - 1 + months, Math.min(dd, last))).toISOString().slice(0, 10);
}

/**
 * Після виконання задачі з повтором створює наступну: ті самі назва, опис, тип, пріоритет, виконавець, відділ,
 * оцінка, теги, чек-лист (незакритий) і спостерігачі; дати зсунуті на період; статус — перша колонка (або "new").
 * Один раз на задачу (id_repeat_next); після repeat_until серія закінчується.
 */
async function repeatNext(id) {
	const [[t]] = await pool.query(`SELECT * FROM ${TB.t} WHERE id = ? AND deleted_at IS NULL`, [id]);
	if (!t || !t.repeat_unit || t.id_repeat_next) return null;
	const every = t.repeat_every || 1;
	const today = new Date().toISOString().slice(0, 10);
	const due = t.due_date ? shift(t.due_date, t.repeat_unit, every) : shift(today, t.repeat_unit, every);
	const start = t.date_start ? shift(t.date_start, t.repeat_unit, every) : null;
	if (t.repeat_until && due > String(t.repeat_until).slice(0, 10)) return null;
	const conn = await pool.getConnection();
	let newId;
	try {
		await conn.beginTransaction();
		let number = null;
		let idStatus = null;
		let sort = 0;
		if (t.id_project) {
			await conn.query(`UPDATE ${TB.p} SET task_seq = LAST_INSERT_ID(task_seq + 1) WHERE id = ?`, [t.id_project]);
			const [[seq]] = await conn.query(`SELECT LAST_INSERT_ID() AS n`);
			number = seq.n;
			const st = await statusOf(conn, t.id_project, null);
			idStatus = st.id;
			const [[mx]] = await conn.query(`SELECT COALESCE(MAX(sort), 0) + 1000 AS s FROM ${TB.t} WHERE id_project = ? AND id_status <=> ?`, [t.id_project, idStatus]);
			sort = mx.s;
		}
		const [r] = await conn.query(
			`INSERT INTO ${TB.t} (id_project, number, id_parent, title, description, type, priority, id_status, id_assignee, id_department, estimate, date_start, due_date, tags,
			                      state, is_private, repeat_unit, repeat_every, repeat_until, id_repeat_from, ref_type, ref_id, sort, id_user_creator, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
			[
				t.id_project, number, t.id_parent, t.title, t.description, t.type, t.priority, idStatus, t.id_assignee, t.id_department, t.estimate, start, due, t.tags,
				t.id_project ? null : "new", t.is_private, t.repeat_unit, t.repeat_every, t.repeat_until, t.id, t.ref_type, t.ref_id, sort, t.id_user_creator,
			]
		);
		newId = r.insertId;
		await conn.query(`INSERT INTO ${TB.ch} (id_task, text, sort_order) SELECT ?, text, sort_order FROM ${TB.ch} WHERE id_task = ?`, [newId, id]);
		await conn.query(`INSERT IGNORE INTO ${TB.w} (id_task, id_user) SELECT ?, id_user FROM ${TB.w} WHERE id_task = ?`, [newId, id]);
		await conn.query(`UPDATE ${TB.t} SET id_repeat_next = ? WHERE id = ?`, [newId, id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	const nt = await brief(newId);
	if (nt.id_assignee) send("tasks.repeat", [nt.id_assignee], nt, T("projects.n.repeat", { date: due }));
	return newId;
}

/* ─── Швидка задача з іншого розділу (замовлення, звернення, чат, клієнт, угода, лід) ─── */

const REF_TYPES = ["deal", "lead", "client", "order", "ticket", "conversation"];
async function quick(b, me) {
	const refType = REF_TYPES.includes(b.ref_type) ? b.ref_type : null;
	const refId = refType ? idOrNull(b.ref_id) : null;
	const r = await create(idOrNull(b.id_project), { ...b, ref_type: undefined }, me);
	if (refType && refId) await pool.query(`UPDATE ${TB.t} SET ref_type = ?, ref_id = ? WHERE id = ?`, [refType, refId, r.id]);
	return r;
}

/* ─── Чек-лист ─── */

async function checklistAdd(id, text) {
	const s = String(text || "").trim().slice(0, 500);
	if (!s) throw httpErr(400, "projects.e.bad");
	const [[mx]] = await pool.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM ${TB.ch} WHERE id_task = ?`, [id]);
	const [r] = await pool.query(`INSERT INTO ${TB.ch} (id_task, text, sort_order) VALUES (?, ?, ?)`, [id, s, mx.n]);
	return { ok: true, id: r.insertId };
}
async function checklistSet(id, idItem, b) {
	const set = {};
	if (b.is_done !== undefined) set.is_done = b.is_done ? 1 : 0;
	if (b.text !== undefined) {
		const s = String(b.text || "").trim().slice(0, 500);
		if (!s) throw httpErr(400, "projects.e.bad");
		set.text = s;
	}
	if (!Object.keys(set).length) return { ok: true };
	await pool.query(`UPDATE ${TB.ch} SET ? WHERE id = ? AND id_task = ?`, [set, idItem, id]);
	return { ok: true };
}
async function checklistDelete(id, idItem) {
	await pool.query(`DELETE FROM ${TB.ch} WHERE id = ? AND id_task = ?`, [idItem, id]);
	return { ok: true };
}

/* ─── Коментарі ─── */

async function comments(id) {
	const [rows] = await pool.query(
		`SELECT c.id, c.id_user, c.body, c.date_add, c.date_edit, ${userName("u")} AS user_name
		   FROM ${TB.c} c LEFT JOIN \`${P}users\` u ON u.id = c.id_user
		  WHERE c.id_task = ? AND c.deleted_at IS NULL ORDER BY c.id`,
		[id]
	);
	return rows;
}
async function comment(id, body, me) {
	const s = String(body || "").trim().slice(0, 20000);
	if (!s) throw httpErr(400, "projects.e.comment");
	const [r] = await pool.query(`INSERT INTO ${TB.c} (id_task, id_user, body, date_add) VALUES (?, ?, ?, NOW())`, [id, me, s]);
	await pool.query(`INSERT IGNORE INTO ${TB.w} (id_task, id_user) VALUES (?, ?)`, [id, me]);
	const t = await brief(id);
	const [w] = await pool.query(`SELECT id_user FROM ${TB.w} WHERE id_task = ?`, [id]);
	send("tasks.comment", [t.id_assignee, t.id_user_creator, ...w.map((x) => x.id_user)].filter((u) => u !== me), t, s);
	return { ok: true, id: r.insertId };
}
async function commentDelete(id, idComment, me, isManager) {
	const [[c]] = await pool.query(`SELECT id_user FROM ${TB.c} WHERE id = ? AND id_task = ? AND deleted_at IS NULL`, [idComment, id]);
	if (!c) throw httpErr(404, "projects.e.not_found");
	if (c.id_user !== me && !isManager) throw httpErr(403, "projects.e.forbidden");
	await pool.query(`UPDATE ${TB.c} SET deleted_at = NOW() WHERE id = ?`, [idComment]);
	return { ok: true };
}

/* ─── Спостерігачі і зв'язки ─── */

async function watch(id, idUser, on) {
	if (on) {
		const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ?`, [idUser]);
		if (!u) throw httpErr(400, "projects.e.user");
		await pool.query(`INSERT IGNORE INTO ${TB.w} (id_task, id_user) VALUES (?, ?)`, [id, idUser]);
	} else await pool.query(`DELETE FROM ${TB.w} WHERE id_task = ? AND id_user = ?`, [id, idUser]);
	return { ok: true };
}

/** Зв'язок з іншою задачею того самого проєкту за номером (125 або КОД-125) */
async function link(id, b) {
	if (!LINKS.includes(b.kind)) throw httpErr(400, "projects.e.bad");
	const [[t]] = await pool.query(`SELECT id_project FROM ${TB.t} WHERE id = ?`, [id]);
	const n = parseInt(String(b.number || "").split("-").pop(), 10);
	if (!t || !n) throw httpErr(400, "projects.e.link");
	const [[x]] = await pool.query(`SELECT id FROM ${TB.t} WHERE id_project = ? AND number = ? AND deleted_at IS NULL`, [t.id_project, n]);
	if (!x || x.id === id) throw httpErr(400, "projects.e.link");
	await pool.query(`INSERT IGNORE INTO ${TB.l} (id_task, id_task_to, kind) VALUES (?, ?, ?)`, [id, x.id, b.kind]);
	return { ok: true };
}
async function unlink(id, idLink) {
	await pool.query(`DELETE FROM ${TB.l} WHERE id = ? AND (id_task = ? OR id_task_to = ?)`, [idLink, id, id]);
	return { ok: true };
}

/* ─── Гант, календар, мої задачі, навантаження ─── */

/** Задачі проєкту з датами і підзадачами + зв'язки "блокує" для стрілок на діаграмі Ганта */
async function gantt(idProject, f) {
	const rows = await list(idProject, { ...f, with_subtasks: true });
	const ids = rows.map((r) => r.id);
	let links = [];
	if (ids.length) {
		[links] = await pool.query(`SELECT id_task AS a, id_task_to AS b FROM ${TB.l} WHERE kind = 'blocks' AND id_task IN (?) AND id_task_to IN (?)`, [ids, ids]);
	}
	return { rows, links };
}

/** Задачі на період (календар): дедлайн або початок у межах [from, to] */
async function calendar(idProject, from, to, f) {
	const rows = await list(idProject, { ...f, with_subtasks: true });
	return rows.filter((r) => {
		const a = r.date_start ? String(r.date_start).slice(0, 10) : null;
		const b = r.due_date ? String(r.due_date).slice(0, 10) : null;
		const s = a || b;
		const e = b || a;
		return s && e && s <= to && e >= from;
	});
}

/**
 * Мої задачі в усіх доступних проєктах: призначені мені й не взяті задачі мого відділу.
 * scope — умова видимості проєктів (alias p), done — показувати й завершені за 14 днів.
 */
async function mine(me, idDepartment, scope, f) {
	const w = ["t.deleted_at IS NULL", "(t.id_project IS NULL OR p.deleted_at IS NULL)"];
	const prm = [];
	w.push(idDepartment ? "(t.id_assignee = ? OR (t.id_assignee IS NULL AND t.id_department = ?))" : "t.id_assignee = ?");
	prm.push(me);
	if (idDepartment) prm.push(idDepartment);
	if (scope) w.push(`(t.id_project IS NULL OR ${scope.sql})`) && prm.push(...scope.params);
	const open = "(CASE WHEN t.id_project IS NULL THEN COALESCE(t.state, 'new') NOT IN ('done', 'canceled') ELSE (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled')) END)";
	if (f.done) w.push(`(${open} OR t.date_done > NOW() - INTERVAL 14 DAY)`);
	else w.push(open);
	const [rows] = await pool.query(
		`SELECT t.id, t.id_project, t.number, t.title, t.type, t.priority, t.id_assignee, t.id_department, t.estimate, t.date_start, t.due_date,
		        p.code, p.name AS project_name, p.color, s.name AS status_name, s.kind AS status_kind, s.color AS status_color, d.name AS department_name,
		        t.ref_type, t.ref_id, t.state
		   FROM ${TB.t} t
		   LEFT JOIN ${TB.p} p ON p.id = t.id_project
		   LEFT JOIN ${TB.s} s ON s.id = t.id_status
		   LEFT JOIN \`${P}company_departments\` d ON d.id = t.id_department
		  WHERE ${w.join(" AND ")}
		  ORDER BY t.due_date IS NULL, t.due_date, FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), t.id
		  LIMIT 1000`,
		prm
	);
	return rows;
}

/**
 * Навантаження: години відкритих задач по людях і тижнях. Оцінка задачі ділиться порівну між робочими
 * днями (пн–пт) від початку до дедлайну; без початку — у тиждень дедлайну; без дат — у колонку "без терміну".
 * weeks — скільки тижнів від поточного, scope — видимість проєктів, idProject — лише один проєкт.
 */
async function workload(scope, weeks, idProject) {
	const w = [
		"t.deleted_at IS NULL",
		"(t.id_project IS NULL OR p.deleted_at IS NULL)",
		"t.id_assignee IS NOT NULL",
		"(CASE WHEN t.id_project IS NULL THEN COALESCE(t.state, 'new') NOT IN ('done', 'canceled') ELSE (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled')) END)",
	];
	const prm = [];
	if (scope) w.push(`(t.id_project IS NULL OR ${scope.sql})`) && prm.push(...scope.params);
	if (idProject) w.push("t.id_project = ?") && prm.push(idProject);
	const [rows] = await pool.query(
		`SELECT t.id_assignee, ${userName("u")} AS name, u.id_department, t.estimate, t.date_start, t.due_date
		   FROM ${TB.t} t
		   LEFT JOIN ${TB.p} p ON p.id = t.id_project
		   LEFT JOIN ${TB.s} s ON s.id = t.id_status
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		  WHERE ${w.join(" AND ")}`,
		prm
	);
	const n = Math.min(26, Math.max(1, parseInt(weeks, 10) || 8));
	const day = (d) => new Date(String(d).slice(0, 10) + "T00:00:00Z");
	const now = new Date();
	const monday = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
	monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
	const weekStarts = Array.from({ length: n }, (_, i) => new Date(monday.getTime() + i * 7 * 86400000));
	const end = new Date(monday.getTime() + n * 7 * 86400000);
	const people = new Map();
	for (const r of rows) {
		if (!people.has(r.id_assignee)) people.set(r.id_assignee, { id: r.id_assignee, name: r.name || "#" + r.id_assignee, id_department: r.id_department, weeks: Array(n).fill(0), overdue: 0, undated: 0, tasks: 0 });
		const p = people.get(r.id_assignee);
		p.tasks++;
		const h = Number(r.estimate) || 0;
		if (!r.due_date && !r.date_start) {
			p.undated += h;
			continue;
		}
		const b = day(r.due_date || r.date_start);
		let a = r.date_start ? day(r.date_start) : b;
		if (a > b) a = b;
		if (b < monday) {
			p.overdue += h;
			continue;
		}
		// Робочі дні в межах [a, b]; минуле — з поточного тижня
		const days = [];
		for (let d = new Date(Math.max(a.getTime(), monday.getTime())); d <= b && d < end; d = new Date(d.getTime() + 86400000)) if (d.getUTCDay() % 6 !== 0) days.push(d);
		if (!days.length) {
			if (b >= end) continue;
			days.push(b);
		}
		const per = h / days.length;
		for (const d of days) p.weeks[Math.floor((d - monday) / (7 * 86400000))] += per;
	}
	const round = (x) => Math.round(x * 10) / 10;
	return {
		weeks: weekStarts.map((d) => d.toISOString().slice(0, 10)),
		people: [...people.values()].map((p) => ({ ...p, weeks: p.weeks.map(round), overdue: round(p.overdue), undated: round(p.undated) })).sort((x, y) => String(x.name).localeCompare(String(y.name))),
	};
}

/** Проєкт задачі (для перевірки ролі) */
async function projectOf(id) {
	const [[t]] = await pool.query(`SELECT id_project FROM ${TB.t} WHERE id = ? AND deleted_at IS NULL`, [id]);
	return t ? t.id_project : null;
}

module.exports = {
	TYPES,
	PRIORITIES,
	LINKS,
	list,
	get,
	create,
	update,
	move,
	take,
	remove,
	checklistAdd,
	checklistSet,
	checklistDelete,
	comments,
	comment,
	commentDelete,
	watch,
	link,
	unlink,
	projectOf,
	gantt,
	calendar,
	mine,
	workload,
	repeatNext,
	quick,
	REPEAT,
};
