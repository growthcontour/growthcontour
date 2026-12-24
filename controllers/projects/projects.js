"use strict";

/**
 * Проєкти: список, картка, створення і зміни, учасники (користувачі й відділи), статуси задач (колонки дошки).
 * Права — controllers/projects/access.js; задачі — controllers/projects/tasks.js.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const T = require("../../helpers/t");

const P = config.get("configDatabase").prefix;
const TB = { p: `\`${P}projects\``, m: `\`${P}projects_members\``, s: `\`${P}projects_statuses\``, t: `\`${P}tasks\`` };

const STATUSES = ["planned", "active", "paused", "done", "canceled"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const ROLES = ["manager", "member", "viewer"];
const KINDS = ["todo", "doing", "done", "canceled"];
const COLOR = /^#[0-9a-fA-F]{6}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userName = `NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '')`;
const dateOrNull = (v) => (DATE.test(String(v || "")) ? v : null);
const idOrNull = (v) => parseInt(v, 10) || null;

/** Статуси нового проєкту мовою системи */
function defaultStatuses() {
	return [
		{ name: T("projects.def_st.todo"), kind: "todo", color: "#6c757d" },
		{ name: T("projects.def_st.doing"), kind: "doing", color: "#0d6efd" },
		{ name: T("projects.def_st.review"), kind: "doing", color: "#fd7e14" },
		{ name: T("projects.def_st.done"), kind: "done", color: "#198754" },
	];
}

/** Код проєкту: латинські літери й цифри, 2–10 символів, з літери */
function normCode(v) {
	const c = String(v || "")
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, "")
		.slice(0, 10);
	return /^[A-Z][A-Z0-9]{1,9}$/.test(c) ? c : null;
}
/** Код за назвою (лише латиниця з назви), інакше PRJ; за потреби з номером */
async function freeCode(name) {
	let base = String(name || "")
		.toUpperCase()
		.split(/\s+/)
		.map((w) => w.replace(/[^A-Z0-9]/g, ""))
		.filter(Boolean)
		.map((w, i, a) => (a.length > 1 ? w[0] : w.slice(0, 4)))
		.join("")
		.slice(0, 6);
	if (!/^[A-Z]/.test(base) || base.length < 2) base = "PRJ";
	for (let i = 0; i < 1000; i++) {
		const code = i ? (base + i).slice(0, 10) : base;
		const [[x]] = await pool.query(`SELECT id FROM ${TB.p} WHERE code = ?`, [code]);
		if (!x) return code;
	}
	throw httpErr(409, "projects.e.code_taken");
}

/* ─── Список і картка ─── */

/** f { status: 'open' | '' | статус, q, mine, page, size }, scope — умова видимості (access.scope) */
async function list(f, scope, me) {
	const size = Math.min(200, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const w = ["p.deleted_at IS NULL"];
	const prm = [];
	if (scope) w.push(scope.sql) && prm.push(...scope.params);
	if (f.status === "open" || f.status === undefined) w.push("p.status IN ('planned', 'active', 'paused')");
	else if (STATUSES.includes(f.status)) w.push("p.status = ?") && prm.push(f.status);
	const q = String(f.q || "").trim();
	if (q) {
		w.push("(p.name LIKE ? OR p.code LIKE ?)");
		prm.push(`%${q}%`, `${q}%`);
	}
	if (f.mine) {
		w.push(`(p.id_owner = ? OR EXISTS (SELECT 1 FROM ${TB.m} mm WHERE mm.id_project = p.id AND mm.id_user = ?))`);
		prm.push(me, me);
	}
	const [rows] = await pool.query(
		`SELECT p.id, p.code, p.name, p.status, p.priority, p.color, p.id_owner, p.id_client, p.date_start, p.date_end, p.date_add,
		        ${userName} AS owner_name, c.display_name AS client_name,
		        (SELECT COUNT(*) FROM ${TB.t} t WHERE t.id_project = p.id AND t.deleted_at IS NULL) AS tasks_total,
		        (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = p.id AND t.deleted_at IS NULL AND s.kind IN ('done', 'canceled')) AS tasks_done,
		        (SELECT COUNT(*) FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = p.id AND t.deleted_at IS NULL
		            AND t.due_date < CURDATE() AND (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))) AS tasks_overdue
		   FROM ${TB.p} p
		   LEFT JOIN \`${P}users\` u ON u.id = p.id_owner
		   LEFT JOIN \`${P}clients\` c ON c.id = p.id_client
		  WHERE ${w.join(" AND ")}
		  ORDER BY FIELD(p.status, 'active', 'planned', 'paused', 'done', 'canceled'), p.date_edit DESC
		  LIMIT ? OFFSET ?`,
		[...prm, size + 1, (page - 1) * size]
	);
	return { ok: true, data: rows.slice(0, size), last_page: rows.length > size ? page + 1 : page };
}

async function statuses(idProject) {
	const [rows] = await pool.query(`SELECT id, name, kind, color, wip_limit, sort_order FROM ${TB.s} WHERE id_project = ? ORDER BY sort_order, id`, [idProject]);
	return rows;
}

async function members(idProject) {
	const [rows] = await pool.query(
		`SELECT m.id, m.id_user, m.id_department, m.role, ${userName} AS user_name, d.name AS department_name
		   FROM ${TB.m} m
		   LEFT JOIN \`${P}users\` u ON u.id = m.id_user
		   LEFT JOIN \`${P}company_departments\` d ON d.id = m.id_department
		  WHERE m.id_project = ? ORDER BY FIELD(m.role, 'manager', 'member', 'viewer'), user_name, department_name`,
		[idProject]
	);
	return rows;
}

async function get(id) {
	const [[p]] = await pool.query(
		`SELECT p.*, ${userName} AS owner_name, c.display_name AS client_name, d.title AS deal_title
		   FROM ${TB.p} p
		   LEFT JOIN \`${P}users\` u ON u.id = p.id_owner
		   LEFT JOIN \`${P}clients\` c ON c.id = p.id_client
		   LEFT JOIN \`${P}deals\` d ON d.id = p.id_deal
		  WHERE p.id = ? AND p.deleted_at IS NULL`,
		[id]
	);
	if (!p) throw httpErr(404, "projects.e.not_found");
	p.statuses = await statuses(id);
	p.members = await members(id);
	return p;
}

/* ─── Зміни ─── */

async function checkRefs(conn, b) {
	if (b.id_owner) {
		const [[u]] = await conn.query(`SELECT id FROM \`${P}users\` WHERE id = ?`, [b.id_owner]);
		if (!u) throw httpErr(400, "projects.e.user");
	}
	if (b.id_client) {
		const [[c]] = await conn.query(`SELECT id FROM \`${P}clients\` WHERE id = ? AND deleted_at IS NULL`, [b.id_client]);
		if (!c) throw httpErr(400, "projects.e.client");
	}
	if (b.id_deal) {
		const [[d]] = await conn.query(`SELECT id FROM \`${P}deals\` WHERE id = ?`, [b.id_deal]);
		if (!d) throw httpErr(400, "projects.e.deal");
	}
}

async function create(b, me) {
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "projects.e.name");
	let code = b.code ? normCode(b.code) : null;
	if (b.code && !code) throw httpErr(400, "projects.e.code");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (code) {
			const [[x]] = await conn.query(`SELECT id FROM ${TB.p} WHERE code = ?`, [code]);
			if (x) throw httpErr(409, "projects.e.code_taken");
		} else code = await freeCode(name);
		const row = {
			code,
			name,
			description: String(b.description || "").slice(0, 100000) || null,
			status: STATUSES.includes(b.status) ? b.status : "active",
			priority: PRIORITIES.includes(b.priority) ? b.priority : "normal",
			color: COLOR.test(b.color || "") ? b.color : "#0d6efd",
			id_owner: idOrNull(b.id_owner) || me,
			id_client: idOrNull(b.id_client),
			id_deal: idOrNull(b.id_deal),
			date_start: dateOrNull(b.date_start),
			date_end: dateOrNull(b.date_end),
		};
		await checkRefs(conn, row);
		const [r] = await conn.query(`INSERT INTO ${TB.p} SET ?, id_user_creator = ?, date_add = NOW(), date_edit = NOW()`, [row, me]);
		const id = r.insertId;
		const sts = defaultStatuses();
		await conn.query(`INSERT INTO ${TB.s} (id_project, name, kind, color, sort_order) VALUES ?`, [sts.map((s, i) => [id, s.name, s.kind, s.color, i + 1])]);
		await setMembersConn(conn, id, Array.isArray(b.members) ? b.members : []);
		if (idOrNull(b.id_template)) await applyTemplate(conn, id, idOrNull(b.id_template), me, row.date_start);
		await conn.commit();
		return { ok: true, id, code, url: `/projects/${id}/` };
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
}

const EDITABLE = ["name", "description", "status", "priority", "color", "id_owner", "id_client", "id_deal", "date_start", "date_end", "code", "weekly_report"];

async function update(id, b) {
	const set = {};
	for (const k of EDITABLE) {
		if (b[k] === undefined) continue;
		const v = b[k];
		if (k === "name") {
			const s = String(v || "").trim().slice(0, 255);
			if (!s) throw httpErr(400, "projects.e.name");
			set.name = s;
		} else if (k === "code") {
			const c = normCode(v);
			if (!c) throw httpErr(400, "projects.e.code");
			const [[x]] = await pool.query(`SELECT id FROM ${TB.p} WHERE code = ? AND id <> ?`, [c, id]);
			if (x) throw httpErr(409, "projects.e.code_taken");
			set.code = c;
		} else if (k === "description") set.description = String(v || "").slice(0, 100000) || null;
		else if (k === "status") {
			if (!STATUSES.includes(v)) throw httpErr(400, "projects.e.bad");
			set.status = v;
		} else if (k === "priority") {
			if (!PRIORITIES.includes(v)) throw httpErr(400, "projects.e.bad");
			set.priority = v;
		} else if (k === "color") {
			if (!COLOR.test(v || "")) throw httpErr(400, "projects.e.bad");
			set.color = v;
		} else if (k === "weekly_report") set.weekly_report = v ? 1 : 0;
		else if (k.startsWith("id_")) set[k] = idOrNull(v);
		else set[k] = dateOrNull(v);
	}
	if (!Object.keys(set).length) return { ok: true, changed: false };
	await checkRefs(pool, set);
	const [r] = await pool.query(`UPDATE ${TB.p} SET ?, date_edit = NOW() WHERE id = ? AND deleted_at IS NULL`, [set, id]);
	if (!r.affectedRows) throw httpErr(404, "projects.e.not_found");
	return { ok: true, changed: true };
}

async function remove(id, me) {
	await pool.query(`UPDATE ${TB.p} SET deleted_at = NOW(), date_edit = NOW() WHERE id = ? AND deleted_at IS NULL`, [id]);
	return { ok: true, by: me };
}

/* ─── Учасники ─── */

async function setMembersConn(conn, id, list) {
	await conn.query(`DELETE FROM ${TB.m} WHERE id_project = ?`, [id]);
	const seenU = new Set();
	const seenD = new Set();
	const rows = [];
	for (const m of list.slice(0, 500)) {
		const role = ROLES.includes(m.role) ? m.role : "member";
		const u = idOrNull(m.id_user);
		const d = idOrNull(m.id_department);
		if (u && !seenU.has(u)) {
			seenU.add(u);
			rows.push([id, u, null, role]);
		} else if (!u && d && !seenD.has(d)) {
			seenD.add(d);
			rows.push([id, null, d, role]);
		}
	}
	if (!rows.length) return;
	const uIds = rows.filter((r) => r[1]).map((r) => r[1]);
	const dIds = rows.filter((r) => r[2]).map((r) => r[2]);
	if (uIds.length) {
		const [x] = await conn.query(`SELECT id FROM \`${P}users\` WHERE id IN (?)`, [uIds]);
		if (x.length !== uIds.length) throw httpErr(400, "projects.e.user");
	}
	if (dIds.length) {
		const [x] = await conn.query(`SELECT id FROM \`${P}company_departments\` WHERE id IN (?)`, [dIds]);
		if (x.length !== dIds.length) throw httpErr(400, "projects.e.department");
	}
	await conn.query(`INSERT INTO ${TB.m} (id_project, id_user, id_department, role, date_add) VALUES ${rows.map(() => "(?, ?, ?, ?, NOW())").join(", ")}`, rows.flat());
}

async function setMembers(id, list) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await setMembersConn(conn, id, Array.isArray(list) ? list : []);
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { ok: true, members: await members(id) };
}

/* ─── Статуси задач (колонки дошки) ─── */

/** list [{ id?, name, kind, color, wip_limit }] у потрібному порядку; прибрані статуси — їхні задачі переходять у перший статус */
async function saveStatuses(id, list) {
	const items = (Array.isArray(list) ? list : []).slice(0, 30).map((s, i) => ({
		id: idOrNull(s.id),
		name: String(s.name || "").trim().slice(0, 64),
		kind: KINDS.includes(s.kind) ? s.kind : "todo",
		color: COLOR.test(s.color || "") ? s.color : "#6c757d",
		wip_limit: parseInt(s.wip_limit, 10) > 0 ? Math.min(999, parseInt(s.wip_limit, 10)) : null,
		sort_order: i + 1,
	}));
	if (!items.length || items.some((s) => !s.name)) throw httpErr(400, "projects.e.statuses");
	if (!items.some((s) => s.kind === "done")) throw httpErr(400, "projects.e.need_done");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [cur] = await conn.query(`SELECT id FROM ${TB.s} WHERE id_project = ? FOR UPDATE`, [id]);
		const curIds = new Set(cur.map((r) => r.id));
		const keep = [];
		for (const s of items) {
			if (s.id && curIds.has(s.id)) {
				await conn.query(`UPDATE ${TB.s} SET name = ?, kind = ?, color = ?, wip_limit = ?, sort_order = ? WHERE id = ?`, [s.name, s.kind, s.color, s.wip_limit, s.sort_order, s.id]);
				keep.push(s.id);
			} else {
				const [r] = await conn.query(`INSERT INTO ${TB.s} (id_project, name, kind, color, wip_limit, sort_order) VALUES (?, ?, ?, ?, ?, ?)`, [id, s.name, s.kind, s.color, s.wip_limit, s.sort_order]);
				keep.push(r.insertId);
			}
		}
		const gone = [...curIds].filter((x) => !keep.includes(x));
		if (gone.length) {
			await conn.query(`UPDATE ${TB.t} SET id_status = ?, date_edit = NOW() WHERE id_project = ? AND id_status IN (?)`, [keep[0], id, gone]);
			await conn.query(`DELETE FROM ${TB.s} WHERE id IN (?)`, [gone]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { ok: true, statuses: await statuses(id) };
}

/* ─── Шаблони проєктів ─── */

const TPL = `\`${P}projects_templates\``;
const daysBetween = (a, b) => Math.round((Date.parse(String(b).slice(0, 10)) - Date.parse(String(a).slice(0, 10))) / 86400000);
const addDays = (d, n) => new Date(Date.parse(String(d).slice(0, 10)) + n * 86400000).toISOString().slice(0, 10);

/**
 * Зберегти проєкт як шаблон: колонки, задачі з підзадачами й чек-листами, оцінки, тип, пріоритет, відділ.
 * Дати задач — зсувом у днях від початку проєкту (або від найранішої дати задач). Виконавців не зберігаємо.
 */
async function saveTemplate(id, b, me) {
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "projects.e.name");
	const p = await get(id);
	const [rows] = await pool.query(
		`SELECT t.id, t.id_parent, t.title, t.description, t.type, t.priority, t.id_status, t.id_department, t.estimate, t.date_start, t.due_date, t.tags
		   FROM ${TB.t} t WHERE t.id_project = ? AND t.deleted_at IS NULL ORDER BY t.id_parent IS NOT NULL, t.sort, t.id`,
		[id]
	);
	const ids = rows.map((r) => r.id);
	const [checks] = ids.length ? await pool.query(`SELECT id_task, text FROM \`${P}tasks_checklist\` WHERE id_task IN (?) ORDER BY sort_order, id`, [ids]) : [[]];
	const dates = rows.flatMap((r) => [r.date_start, r.due_date]).filter(Boolean).map((d) => String(d).slice(0, 10)).sort();
	const base = p.date_start ? String(p.date_start).slice(0, 10) : dates[0] || null;
	const statusIdx = new Map(p.statuses.map((s, i) => [s.id, i]));
	const data = {
		statuses: p.statuses.map((s) => ({ name: s.name, kind: s.kind, color: s.color, wip_limit: s.wip_limit })),
		duration: base && p.date_end ? daysBetween(base, p.date_end) : null,
		tasks: rows.map((r) => ({
			ref: r.id,
			parent: r.id_parent,
			title: r.title,
			description: r.description,
			type: r.type,
			priority: r.priority,
			status: statusIdx.has(r.id_status) ? statusIdx.get(r.id_status) : 0,
			id_department: r.id_department,
			estimate: r.estimate,
			tags: r.tags,
			start: base && r.date_start ? daysBetween(base, r.date_start) : null,
			due: base && r.due_date ? daysBetween(base, r.due_date) : null,
			checklist: checks.filter((c) => c.id_task === r.id).map((c) => c.text),
		})),
	};
	const [r] = await pool.query(`INSERT INTO ${TPL} (name, description, data, id_user_creator, date_add) VALUES (?, ?, ?, ?, NOW())`, [
		name,
		String(b.description || "").slice(0, 1000) || null,
		JSON.stringify(data),
		me,
	]);
	return { ok: true, id: r.insertId };
}

async function templates() {
	const [rows] = await pool.query(`SELECT id, name, description, JSON_LENGTH(data, '$.tasks') AS tasks, date_add FROM ${TPL} ORDER BY name`);
	return rows;
}

async function deleteTemplate(id) {
	await pool.query(`DELETE FROM ${TPL} WHERE id = ?`, [id]);
	return { ok: true };
}

/** Наповнити щойно створений проєкт із шаблону (у транзакції створення) */
async function applyTemplate(conn, idProject, idTemplate, me, dateStart) {
	const [[tpl]] = await conn.query(`SELECT data FROM ${TPL} WHERE id = ?`, [idTemplate]);
	if (!tpl) throw httpErr(400, "projects.e.template");
	const data = typeof tpl.data === "string" ? JSON.parse(tpl.data) : tpl.data;
	if (Array.isArray(data.statuses) && data.statuses.length && data.statuses.some((s) => s.kind === "done")) {
		await conn.query(`DELETE FROM ${TB.s} WHERE id_project = ?`, [idProject]);
		await conn.query(`INSERT INTO ${TB.s} (id_project, name, kind, color, wip_limit, sort_order) VALUES ?`, [
			data.statuses.map((s, i) => [idProject, String(s.name).slice(0, 64), KINDS.includes(s.kind) ? s.kind : "todo", COLOR.test(s.color || "") ? s.color : "#6c757d", s.wip_limit || null, i + 1]),
		]);
	}
	const [sts] = await conn.query(`SELECT id FROM ${TB.s} WHERE id_project = ? ORDER BY sort_order, id`, [idProject]);
	const base = dateStart || new Date().toISOString().slice(0, 10);
	const map = new Map();
	let n = 0;
	for (const t of data.tasks || []) {
		n++;
		const parent = t.parent ? map.get(t.parent) || null : null;
		const [r] = await conn.query(
			`INSERT INTO ${TB.t} (id_project, number, id_parent, title, description, type, priority, id_status, id_department, estimate, tags, date_start, due_date, sort, id_user_creator, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
			[
				idProject,
				n,
				parent,
				String(t.title || "").slice(0, 255) || "—",
				t.description || null,
				t.type || "task",
				t.priority || "normal",
				(sts[t.status] || sts[0] || {}).id || null,
				t.id_department || null,
				t.estimate || null,
				t.tags || null,
				t.start != null ? addDays(base, t.start) : null,
				t.due != null ? addDays(base, t.due) : null,
				n * 1000,
				me,
			]
		);
		map.set(t.ref, r.insertId);
		if (Array.isArray(t.checklist) && t.checklist.length)
			await conn.query(`INSERT INTO \`${P}tasks_checklist\` (id_task, text, sort_order) VALUES ?`, [t.checklist.slice(0, 200).map((x, i) => [r.insertId, String(x).slice(0, 500), i + 1])]);
	}
	await conn.query(`UPDATE ${TB.p} SET task_seq = ? WHERE id = ?`, [n, idProject]);
	// Кінець проєкту — з тривалості шаблону, якщо не вказано
	if (data.duration != null) await conn.query(`UPDATE ${TB.p} SET date_start = COALESCE(date_start, ?), date_end = COALESCE(date_end, ?) WHERE id = ?`, [base, addDays(base, data.duration), idProject]);
}

/* ─── Довідники для форм ─── */

async function users(q) {
	const s = String(q || "").trim();
	const [rows] = await pool.query(
		`SELECT u.id, ${userName} AS name, u.id_department FROM \`${P}users\` u
		  WHERE u.active = 1 ${s ? "AND CONCAT_WS(' ', u.first_name, u.last_name, u.email) LIKE ?" : ""}
		  ORDER BY name LIMIT ${s ? 50 : 1000}`,
		s ? [`%${s}%`] : []
	);
	return rows;
}

/** Проєкти, куди користувач може додавати задачі (керівник, автор або учасник з роллю manager / member) */
async function pickable(scopeAll, me, idDepartment) {
	const [rows] = await pool.query(
		`SELECT p.id, p.code, p.name, p.color FROM ${TB.p} p
		  WHERE p.deleted_at IS NULL AND p.status IN ('planned', 'active', 'paused')
		    AND (? OR p.id_owner = ? OR p.id_user_creator = ? OR EXISTS (SELECT 1 FROM ${TB.m} m WHERE m.id_project = p.id AND m.role IN ('manager', 'member') AND (m.id_user = ? OR (m.id_department IS NOT NULL AND m.id_department = ?))))
		  ORDER BY p.name`,
		[scopeAll ? 1 : 0, me, me, me, idDepartment || 0]
	);
	return rows;
}

async function departments() {
	const [rows] = await pool.query(`SELECT id, name FROM \`${P}company_departments\` WHERE status = 1 ORDER BY sort_order, name`);
	return rows;
}

module.exports = { STATUSES, PRIORITIES, ROLES, KINDS, list, get, statuses, members, create, update, remove, setMembers, saveStatuses, users, departments, saveTemplate, templates, deleteTemplate, pickable };
