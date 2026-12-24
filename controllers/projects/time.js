"use strict";

/**
 * Облік часу і гроші проєктів.
 *   Таймер: один запущений на людину (tasks_timers); зупинка створює запис часу.
 *   Записи часу (tasks_time): чернетка → подано → затверджено / відхилено. Ставки (за годину для клієнта і собівартість)
 *   беруться в момент запису: ставка людини в проєкті → загальна ставка людини → ставка проєкту.
 *   Таймшит: тиждень людини, подання тижня на затвердження; керівник проєкту затверджує або відхиляє.
 *   Фінанси проєкту: бюджет (фіксована ціна, погодинна оплата, абонентська плата), план і факт, собівартість, маржа,
 *   незакритий до рахунку час і позначка "виставлено в рахунку".
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const TB = {
	tm: `\`${P}tasks_time\``,
	tr: `\`${P}tasks_timers\``,
	r: `\`${P}projects_rates\``,
	t: `\`${P}tasks\``,
	p: `\`${P}projects\``,
	s: `\`${P}projects_statuses\``,
};
const BILLING = ["none", "fixed", "hourly", "retainer"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_MINUTES = 24 * 60;

const httpErr = (status, message) => Object.assign(new Error(message), { status });
const userName = (a) => `NULLIF(TRIM(CONCAT_WS(' ', ${a}.first_name, ${a}.last_name)), '')`;
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const money = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.round(Number(v) * 100) / 100 : null);
const today = () => new Date().toISOString().slice(0, 10);

/* ─── Ставки ─── */

async function rateOf(idProject, idUser, conn = pool) {
	const [rows] = await conn.query(`SELECT id_project, bill_rate, cost_rate FROM ${TB.r} WHERE id_user = ? AND id_project IN (0, ?)`, [idUser, idProject || 0]);
	const own = rows.find((r) => r.id_project === (idProject || 0) && idProject) || {};
	const def = rows.find((r) => r.id_project === 0) || {};
	let projectRate = null;
	if (idProject) {
		const [[p]] = await conn.query(`SELECT hourly_rate FROM ${TB.p} WHERE id = ?`, [idProject]);
		projectRate = p ? p.hourly_rate : null;
	}
	return {
		bill: own.bill_rate ?? def.bill_rate ?? projectRate ?? null,
		cost: own.cost_rate ?? def.cost_rate ?? null,
	};
}

/** Ставки людей у проєкті (і загальні) для налаштувань */
async function rates(idProject) {
	const [rows] = await pool.query(
		`SELECT r.id_project, r.id_user, r.bill_rate, r.cost_rate, ${userName("u")} AS name
		   FROM ${TB.r} r JOIN \`${P}users\` u ON u.id = r.id_user WHERE r.id_project IN (0, ?) ORDER BY name`,
		[idProject]
	);
	return rows;
}

/** list [{ id_user, bill_rate, cost_rate }] — ставки людей у проєкті (порожні — прибрати) */
async function saveRates(idProject, list) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM ${TB.r} WHERE id_project = ?`, [idProject]);
		for (const x of (Array.isArray(list) ? list : []).slice(0, 500)) {
			const u = parseInt(x.id_user, 10);
			const b = money(x.bill_rate);
			const c = money(x.cost_rate);
			if (!u || (b === null && c === null)) continue;
			await conn.query(`INSERT INTO ${TB.r} (id_project, id_user, bill_rate, cost_rate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE bill_rate = VALUES(bill_rate), cost_rate = VALUES(cost_rate)`, [
				idProject,
				u,
				b,
				c,
			]);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { ok: true };
}

/* ─── Таймер ─── */

async function timerState(me) {
	const [[t]] = await pool.query(
		`SELECT tr.id_task, tr.started_at, TIMESTAMPDIFF(SECOND, tr.started_at, NOW()) AS seconds, t.title, t.number, t.id_project, p.code
		   FROM ${TB.tr} tr JOIN ${TB.t} t ON t.id = tr.id_task LEFT JOIN ${TB.p} p ON p.id = t.id_project WHERE tr.id_user = ?`,
		[me]
	);
	return t || null;
}

/** Запуск таймера на задачі; запущений на іншій задачі — спершу зупиняється (з записом часу) */
async function timerStart(idTask, me) {
	const cur = await timerState(me);
	if (cur && cur.id_task === idTask) return { ok: true, timer: cur };
	if (cur) await timerStop(me);
	await pool.query(`INSERT INTO ${TB.tr} (id_user, id_task, started_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE id_task = VALUES(id_task), started_at = NOW()`, [me, idTask]);
	return { ok: true, timer: await timerState(me) };
}

/** Зупинка: менше хвилини — не записується; понад добу — обрізається до 24 год */
async function timerStop(me, note) {
	const cur = await timerState(me);
	if (!cur) return { ok: true, minutes: 0 };
	await pool.query(`DELETE FROM ${TB.tr} WHERE id_user = ?`, [me]);
	const minutes = Math.min(MAX_MINUTES, Math.round(Number(cur.seconds) / 60));
	if (minutes < 1) return { ok: true, minutes: 0 };
	await add(cur.id_task, { minutes, work_date: today(), note }, me);
	return { ok: true, minutes };
}

/* ─── Записи часу ─── */

async function taskProject(idTask) {
	const [[t]] = await pool.query(`SELECT id, id_project FROM ${TB.t} WHERE id = ? AND deleted_at IS NULL`, [idTask]);
	if (!t) throw httpErr(404, "projects.e.task_not_found");
	return t.id_project;
}

function minutesOf(b) {
	const m = b.minutes !== undefined ? parseInt(b.minutes, 10) : Math.round(Number(b.hours) * 60);
	if (!(m >= 1 && m <= MAX_MINUTES)) throw httpErr(400, "projects.e.time");
	return m;
}

async function add(idTask, b, me) {
	const idProject = await taskProject(idTask);
	const minutes = minutesOf(b);
	const date = DATE.test(b.work_date || "") ? b.work_date : today();
	if (date > today()) throw httpErr(400, "projects.e.future");
	const rate = await rateOf(idProject, me);
	const [r] = await pool.query(
		`INSERT INTO ${TB.tm} (id_task, id_project, id_user, work_date, minutes, note, billable, bill_rate, cost_rate, status, date_add, date_edit)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NOW(), NOW())`,
		[idTask, idProject, me, date, minutes, String(b.note || "").trim().slice(0, 500) || null, b.billable === false || b.billable === 0 ? 0 : 1, rate.bill, rate.cost]
	);
	return { ok: true, id: r.insertId };
}

async function entry(id) {
	const [[e]] = await pool.query(`SELECT * FROM ${TB.tm} WHERE id = ?`, [id]);
	if (!e) throw httpErr(404, "projects.e.not_found");
	return e;
}

/** Зміна запису: свій — поки чернетка або відхилено; керівник проєкту — будь-який, крім виставленого в рахунку */
async function edit(id, b, me, isManager) {
	const e = await entry(id);
	if (e.billed_at) throw httpErr(409, "projects.e.billed");
	if (!isManager && (e.id_user !== me || !["draft", "rejected"].includes(e.status))) throw httpErr(403, "projects.e.forbidden");
	const set = {};
	if (b.minutes !== undefined || b.hours !== undefined) set.minutes = minutesOf(b);
	if (b.work_date !== undefined) {
		if (!DATE.test(b.work_date || "") || b.work_date > today()) throw httpErr(400, "projects.e.future");
		set.work_date = b.work_date;
	}
	if (b.note !== undefined) set.note = String(b.note || "").trim().slice(0, 500) || null;
	if (b.billable !== undefined) set.billable = b.billable ? 1 : 0;
	if (!Object.keys(set).length) return { ok: true };
	if (e.status === "rejected" && e.id_user === me) set.status = "draft";
	await pool.query(`UPDATE ${TB.tm} SET ?, date_edit = NOW() WHERE id = ?`, [set, id]);
	return { ok: true };
}

async function remove(id, me, isManager) {
	const e = await entry(id);
	if (e.billed_at) throw httpErr(409, "projects.e.billed");
	if (!isManager && (e.id_user !== me || !["draft", "rejected"].includes(e.status))) throw httpErr(403, "projects.e.forbidden");
	await pool.query(`DELETE FROM ${TB.tm} WHERE id = ?`, [id]);
	return { ok: true };
}

async function forTask(idTask) {
	const [rows] = await pool.query(
		`SELECT e.id, e.id_user, ${userName("u")} AS user_name, e.work_date, e.minutes, e.note, e.billable, e.status, e.billed_at
		   FROM ${TB.tm} e LEFT JOIN \`${P}users\` u ON u.id = e.id_user WHERE e.id_task = ? ORDER BY e.work_date DESC, e.id DESC`,
		[idTask]
	);
	const total = rows.filter((r) => r.status !== "rejected").reduce((a, r) => a + r.minutes, 0);
	return { rows, total };
}

/* ─── Таймшит ─── */

/** Тиждень людини: записи з понеділка week (YYYY-MM-DD) по неділю, з назвами задач і проєктів */
async function week(me, weekStart) {
	const start = DATE.test(weekStart || "") ? weekStart : today();
	const d = new Date(start + "T00:00:00Z");
	d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
	const from = d.toISOString().slice(0, 10);
	const to = new Date(d.getTime() + 6 * 86400000).toISOString().slice(0, 10);
	const [rows] = await pool.query(
		`SELECT e.id, e.id_task, e.id_project, e.work_date, e.minutes, e.note, e.billable, e.status, e.reject_note, e.billed_at,
		        t.title, t.number, t.ref_type, t.ref_id, p.code, p.name AS project_name
		   FROM ${TB.tm} e JOIN ${TB.t} t ON t.id = e.id_task LEFT JOIN ${TB.p} p ON p.id = e.id_project
		  WHERE e.id_user = ? AND e.work_date BETWEEN ? AND ? ORDER BY p.code, t.number, e.work_date`,
		[me, from, to]
	);
	return { from, to, rows };
}

async function submitWeek(me, from, to) {
	if (!DATE.test(from || "") || !DATE.test(to || "")) throw httpErr(400, "projects.e.bad");
	const [r] = await pool.query(`UPDATE ${TB.tm} SET status = 'submitted', reject_note = NULL, date_edit = NOW() WHERE id_user = ? AND work_date BETWEEN ? AND ? AND status IN ('draft', 'rejected')`, [
		me,
		from,
		to,
	]);
	return { ok: true, count: r.affectedRows };
}

/** Подані записи проєктів, де користувач керівник (або всі — для projects.all з правом edit) */
async function pending(me, all) {
	const [rows] = await pool.query(
		`SELECT e.id, e.id_user, ${userName("u")} AS user_name, e.work_date, e.minutes, e.note, e.billable, e.id_project, p.code, p.name AS project_name, t.number, t.title
		   FROM ${TB.tm} e JOIN ${TB.t} t ON t.id = e.id_task JOIN ${TB.p} p ON p.id = e.id_project LEFT JOIN \`${P}users\` u ON u.id = e.id_user
		  WHERE e.status = 'submitted' AND p.deleted_at IS NULL
		    AND (? OR p.id_owner = ? OR p.id_user_creator = ? OR EXISTS (SELECT 1 FROM \`${P}projects_members\` m WHERE m.id_project = p.id AND m.id_user = ? AND m.role = 'manager'))
		  ORDER BY user_name, e.work_date, e.id LIMIT 2000`,
		[all ? 1 : 0, me, me, me]
	);
	return rows;
}

/** Затвердити або відхилити записи (перевірку керівника по кожному проєкту робить маршрут через canManage) */
async function decide(ids, approve, note, me, canManage) {
	const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Boolean))].slice(0, 2000);
	if (!list.length) return { ok: true, count: 0 };
	const [rows] = await pool.query(`SELECT id, id_project FROM ${TB.tm} WHERE id IN (?) AND status = 'submitted'`, [list]);
	const allowed = [];
	const cache = new Map();
	for (const r of rows) {
		if (!cache.has(r.id_project)) cache.set(r.id_project, await canManage(r.id_project));
		if (cache.get(r.id_project)) allowed.push(r.id);
	}
	if (!allowed.length) return { ok: true, count: 0 };
	const [u] = await pool.query(
		approve
			? `UPDATE ${TB.tm} SET status = 'approved', id_user_approved = ?, date_approved = NOW(), date_edit = NOW() WHERE id IN (?)`
			: `UPDATE ${TB.tm} SET status = 'rejected', reject_note = ?, id_user_approved = NULL, date_approved = NULL, date_edit = NOW() WHERE id IN (?)`,
		approve ? [me, allowed] : [String(note || "").slice(0, 500) || null, allowed]
	);
	return { ok: true, count: u.affectedRows };
}

/* ─── Фінанси проєкту ─── */

async function finance(idProject, from, to) {
	const [[p]] = await pool.query(`SELECT id, billing, currency, budget_amount, budget_hours, hourly_rate, retainer_hours, date_start, date_end FROM ${TB.p} WHERE id = ?`, [idProject]);
	if (!p) throw httpErr(404, "projects.e.not_found");
	const w = ["e.id_project = ?", "e.status <> 'rejected'"];
	const prm = [idProject];
	if (DATE.test(from || "")) w.push("e.work_date >= ?") && prm.push(from);
	if (DATE.test(to || "")) w.push("e.work_date <= ?") && prm.push(to);
	const [people] = await pool.query(
		`SELECT e.id_user, ${userName("u")} AS name,
		        SUM(e.minutes) AS minutes, SUM(IF(e.billable, e.minutes, 0)) AS billable_minutes,
		        SUM(IF(e.billable, e.minutes * COALESCE(e.bill_rate, 0), 0)) / 60 AS amount,
		        SUM(e.minutes * COALESCE(e.cost_rate, 0)) / 60 AS cost,
		        SUM(IF(e.status = 'approved' AND e.billable AND e.billed_at IS NULL, e.minutes, 0)) AS unbilled_minutes,
		        SUM(IF(e.status = 'approved' AND e.billable AND e.billed_at IS NULL, e.minutes * COALESCE(e.bill_rate, 0), 0)) / 60 AS unbilled_amount,
		        SUM(IF(e.status IN ('draft', 'submitted'), e.minutes, 0)) AS pending_minutes
		   FROM ${TB.tm} e LEFT JOIN \`${P}users\` u ON u.id = e.id_user
		  WHERE ${w.join(" AND ")} GROUP BY e.id_user ORDER BY name`,
		prm
	);
	const [[est]] = await pool.query(`SELECT COALESCE(SUM(t.estimate), 0) AS hours FROM ${TB.t} t WHERE t.id_project = ? AND t.deleted_at IS NULL`, [idProject]);
	// Абонентська плата: години поточного місяця
	const [[month]] = await pool.query(`SELECT COALESCE(SUM(minutes), 0) AS minutes FROM ${TB.tm} WHERE id_project = ? AND status <> 'rejected' AND work_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')`, [idProject]);
	const sum = (k) => people.reduce((a, r) => a + Number(r[k] || 0), 0);
	const hours = sum("minutes") / 60;
	const amount = sum("amount");
	const cost = sum("cost");
	// Дохід: фіксована ціна — бюджет; погодинна — години × ставки; абонентська — бюджет (плата) за весь період
	const revenue = p.billing === "fixed" || p.billing === "retainer" ? Number(p.budget_amount || 0) : amount;
	const r2 = (x) => Math.round(x * 100) / 100;
	return {
		project: p,
		plan: { hours: r2(Number(est.hours)), budget_hours: num(p.budget_hours), budget_amount: num(p.budget_amount) },
		fact: {
			hours: r2(hours),
			billable_hours: r2(sum("billable_minutes") / 60),
			amount: r2(amount),
			cost: r2(cost),
			revenue: r2(revenue),
			margin: r2(revenue - cost),
			margin_pct: revenue ? Math.round(((revenue - cost) / revenue) * 1000) / 10 : null,
			unbilled_hours: r2(sum("unbilled_minutes") / 60),
			unbilled_amount: r2(sum("unbilled_amount")),
			pending_hours: r2(sum("pending_minutes") / 60),
			month_hours: r2(Number(month.minutes) / 60),
		},
		people: people.map((r) => ({
			id_user: r.id_user,
			name: r.name || "#" + r.id_user,
			hours: r2(Number(r.minutes) / 60),
			billable_hours: r2(Number(r.billable_minutes) / 60),
			amount: r2(Number(r.amount)),
			cost: r2(Number(r.cost)),
		})),
	};
}

async function setBudget(idProject, b) {
	const set = {};
	if (b.billing !== undefined) {
		if (!BILLING.includes(b.billing)) throw httpErr(400, "projects.e.bad");
		set.billing = b.billing;
	}
	if (b.currency !== undefined) set.currency = /^[A-Z]{3}$/.test(String(b.currency || "").toUpperCase()) ? String(b.currency).toUpperCase() : null;
	for (const k of ["budget_amount", "budget_hours", "hourly_rate", "retainer_hours"]) if (b[k] !== undefined) set[k] = money(b[k]);
	if (!Object.keys(set).length) return { ok: true };
	await pool.query(`UPDATE ${TB.p} SET ?, date_edit = NOW() WHERE id = ?`, [set, idProject]);
	return { ok: true };
}

/** Затверджений оплачуваний час, ще не виставлений у рахунку: по задачах і людях */
async function unbilled(idProject) {
	const [rows] = await pool.query(
		`SELECT e.id, e.work_date, e.minutes, e.bill_rate, e.note, ${userName("u")} AS user_name, t.number, t.title
		   FROM ${TB.tm} e JOIN ${TB.t} t ON t.id = e.id_task LEFT JOIN \`${P}users\` u ON u.id = e.id_user
		  WHERE e.id_project = ? AND e.status = 'approved' AND e.billable = 1 AND e.billed_at IS NULL ORDER BY t.number, e.work_date`,
		[idProject]
	);
	return rows.map((r) => ({ ...r, hours: Math.round((r.minutes / 60) * 100) / 100, amount: Math.round(((r.minutes * Number(r.bill_rate || 0)) / 60) * 100) / 100 }));
}

/** Позначити час як виставлений у рахунку (номер рахунку — для звірки) */
async function markBilled(idProject, ids, ref) {
	const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter(Boolean))].slice(0, 5000);
	if (!list.length) return { ok: true, count: 0 };
	const [r] = await pool.query(
		`UPDATE ${TB.tm} SET billed_at = NOW(), billed_ref = ?, date_edit = NOW() WHERE id_project = ? AND id IN (?) AND status = 'approved' AND billable = 1 AND billed_at IS NULL`,
		[String(ref || "").trim().slice(0, 64) || null, idProject, list]
	);
	return { ok: true, count: r.affectedRows };
}

module.exports = { BILLING, rateOf, rates, saveRates, timerState, timerStart, timerStop, add, edit, remove, forTask, week, submitWeek, pending, decide, finance, setBudget, unbilled, markBilled };
