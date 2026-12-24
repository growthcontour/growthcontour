"use strict";

/**
 * Звіти проєктів (у межах видимих проєктів — access.scope, alias p):
 *   портфель — стан кожного проєкту: прогрес, прострочені задачі, години проти бюджету, гроші (з правом фінансів), "здоров'я";
 *   прострочені задачі по всіх проєктах;
 *   час по людях і проєктах за період;
 *   точність оцінок: оцінка проти фактичного часу закритих задач, тривалість виконання (від створення до закриття);
 *   щотижневий звіт керівникам (лист і сповіщення в системі) — понеділок зранку.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const T = require("../../helpers/t");

const P = config.get("configDatabase").prefix;
const TB = { p: `\`${P}projects\``, t: `\`${P}tasks\``, s: `\`${P}projects_statuses\``, tm: `\`${P}tasks_time\`` };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPEN = "(s.kind IS NULL OR s.kind NOT IN ('done', 'canceled'))";
const userName = (a) => `NULLIF(TRIM(CONCAT_WS(' ', ${a}.first_name, ${a}.last_name)), '')`;
const r2 = (x) => Math.round(Number(x || 0) * 100) / 100;

function where(scope, extra = []) {
	const w = ["p.deleted_at IS NULL", ...extra];
	const prm = [];
	if (scope) w.push(scope.sql) && prm.push(...scope.params);
	return { sql: w.join(" AND "), prm };
}
function period(f) {
	const to = DATE.test(f.to || "") ? f.to : new Date().toISOString().slice(0, 10);
	const from = DATE.test(f.from || "") ? f.from : new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
	return { from, to };
}

/** Здоров'я: red — прострочено понад 20% відкритих задач, години понад бюджет або кінець проєкту минув; yellow — є прострочені або 90% бюджету годин */
function health(r) {
	const open = Number(r.tasks_total) - Number(r.tasks_done);
	const late = Number(r.tasks_overdue);
	const overHours = r.budget_hours && Number(r.hours) > Number(r.budget_hours);
	const ended = r.date_end && String(r.date_end).slice(0, 10) < new Date().toISOString().slice(0, 10) && open > 0;
	if (overHours || ended || (open && late / open > 0.2)) return "red";
	if (late || (r.budget_hours && Number(r.hours) > Number(r.budget_hours) * 0.9)) return "yellow";
	return "green";
}

async function portfolio(scope, money, f) {
	const w = where(scope, f.all ? [] : ["p.status IN ('planned', 'active', 'paused')"]);
	const [rows] = await pool.query(
		`SELECT p.id, p.code, p.name, p.status, p.color, p.date_start, p.date_end, p.billing, p.currency, p.budget_amount, p.budget_hours, ${userName("u")} AS owner_name,
		        (SELECT COUNT(*) FROM ${TB.t} t WHERE t.id_project = p.id AND t.deleted_at IS NULL AND t.type <> 'epic') AS tasks_total,
		        (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = p.id AND t.deleted_at IS NULL AND t.type <> 'epic' AND s.kind IN ('done', 'canceled')) AS tasks_done,
		        (SELECT COUNT(*) FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = p.id AND t.deleted_at IS NULL AND t.due_date < CURDATE() AND ${OPEN}) AS tasks_overdue,
		        (SELECT COALESCE(SUM(t.estimate), 0) FROM ${TB.t} t WHERE t.id_project = p.id AND t.deleted_at IS NULL) AS hours_plan,
		        (SELECT COALESCE(SUM(e.minutes), 0) / 60 FROM ${TB.tm} e WHERE e.id_project = p.id AND e.status <> 'rejected') AS hours,
		        (SELECT COALESCE(SUM(IF(e.billable, e.minutes * COALESCE(e.bill_rate, 0), 0)), 0) / 60 FROM ${TB.tm} e WHERE e.id_project = p.id AND e.status <> 'rejected') AS amount,
		        (SELECT COALESCE(SUM(e.minutes * COALESCE(e.cost_rate, 0)), 0) / 60 FROM ${TB.tm} e WHERE e.id_project = p.id AND e.status <> 'rejected') AS cost
		   FROM ${TB.p} p LEFT JOIN \`${P}users\` u ON u.id = p.id_owner
		  WHERE ${w.sql} ORDER BY FIELD(p.status, 'active', 'planned', 'paused', 'done', 'canceled'), p.name`,
		w.prm
	);
	return rows.map((r) => {
		const revenue = r.billing === "fixed" || r.billing === "retainer" ? Number(r.budget_amount || 0) : Number(r.amount);
		const out = {
			id: r.id,
			code: r.code,
			name: r.name,
			status: r.status,
			color: r.color,
			owner_name: r.owner_name,
			date_end: r.date_end,
			tasks_total: Number(r.tasks_total),
			tasks_done: Number(r.tasks_done),
			tasks_overdue: Number(r.tasks_overdue),
			progress: Number(r.tasks_total) ? Math.round((Number(r.tasks_done) / Number(r.tasks_total)) * 100) : 0,
			hours_plan: r2(r.hours_plan),
			hours: r2(r.hours),
			budget_hours: r.budget_hours === null ? null : r2(r.budget_hours),
			health: health(r),
		};
		if (money) Object.assign(out, { currency: r.currency, revenue: r2(revenue), cost: r2(r.cost), margin: r2(revenue - Number(r.cost)), margin_pct: revenue ? Math.round(((revenue - Number(r.cost)) / revenue) * 1000) / 10 : null });
		return out;
	});
}

async function overdue(scope) {
	const w = where(scope, ["t.deleted_at IS NULL", "t.due_date < CURDATE()", OPEN]);
	const [rows] = await pool.query(
		`SELECT t.id, t.id_project, t.number, t.title, t.priority, t.due_date, DATEDIFF(CURDATE(), t.due_date) AS days, p.code, p.name AS project_name,
		        ${userName("u")} AS assignee_name, d.name AS department_name
		   FROM ${TB.t} t JOIN ${TB.p} p ON p.id = t.id_project LEFT JOIN ${TB.s} s ON s.id = t.id_status
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee LEFT JOIN \`${P}company_departments\` d ON d.id = t.id_department
		  WHERE ${w.sql} ORDER BY t.due_date, FIELD(t.priority, 'urgent', 'high', 'normal', 'low') LIMIT 2000`,
		w.prm
	);
	return rows;
}

/** Години по людях і проєктах за період (без відхилених) */
async function timeByPeople(scope, f) {
	const { from, to } = period(f);
	const w = where(scope, ["e.status <> 'rejected'", "e.work_date BETWEEN ? AND ?"]);
	const [rows] = await pool.query(
		`SELECT e.id_user, ${userName("u")} AS name, p.id AS id_project, p.code, p.name AS project_name,
		        SUM(e.minutes) AS minutes, SUM(IF(e.billable, e.minutes, 0)) AS billable
		   FROM ${TB.tm} e JOIN ${TB.p} p ON p.id = e.id_project LEFT JOIN \`${P}users\` u ON u.id = e.id_user
		  WHERE ${w.sql} GROUP BY e.id_user, p.id ORDER BY name, p.code`,
		[...w.prm.slice(0, 0), from, to, ...w.prm]
	);
	return { from, to, rows: rows.map((r) => ({ ...r, hours: r2(r.minutes / 60), billable_hours: r2(r.billable / 60) })) };
}

/** Точність оцінок і тривалість: задачі, закриті за період, з оцінкою */
async function accuracy(scope, f) {
	const { from, to } = period(f);
	const w = where(scope, ["t.deleted_at IS NULL", "t.date_done BETWEEN ? AND ?", "s.kind = 'done'"]);
	const [rows] = await pool.query(
		`SELECT t.id_assignee, ${userName("u")} AS name, COUNT(*) AS tasks,
		        SUM(IF(t.estimate > 0, 1, 0)) AS estimated,
		        COALESCE(SUM(IF(t.estimate > 0, t.estimate, 0)), 0) AS est_hours,
		        COALESCE(SUM(IF(t.estimate > 0, (SELECT COALESCE(SUM(e.minutes), 0) FROM ${TB.tm} e WHERE e.id_task = t.id AND e.status <> 'rejected'), 0)), 0) / 60 AS fact_hours,
		        AVG(TIMESTAMPDIFF(HOUR, t.date_add, t.date_done)) / 24 AS cycle_days
		   FROM ${TB.t} t JOIN ${TB.p} p ON p.id = t.id_project JOIN ${TB.s} s ON s.id = t.id_status LEFT JOIN \`${P}users\` u ON u.id = t.id_assignee
		  WHERE ${w.sql} GROUP BY t.id_assignee ORDER BY name`,
		[from + " 00:00:00", to + " 23:59:59", ...w.prm]
	);
	return {
		from,
		to,
		rows: rows.map((r) => ({
			id_user: r.id_assignee,
			name: r.name,
			tasks: Number(r.tasks),
			estimated: Number(r.estimated),
			est_hours: r2(r.est_hours),
			fact_hours: r2(r.fact_hours),
			// 100% — точно; понад 100% — витратили більше, ніж оцінили
			ratio: Number(r.est_hours) > 0 ? Math.round((Number(r.fact_hours) / Number(r.est_hours)) * 100) : null,
			cycle_days: r.cycle_days === null ? null : Math.round(Number(r.cycle_days) * 10) / 10,
		})),
	};
}

/* ─── Щотижневий звіт ─── */

/** Понеділок: підсумок минулого тижня кожного відкритого проєкту — керівнику і керівникам-учасникам */
async function weekly() {
	const [projects] = await pool.query(`SELECT id, code, name, id_owner FROM ${TB.p} WHERE deleted_at IS NULL AND weekly_report = 1 AND status IN ('active', 'paused')`);
	let sent = 0;
	for (const p of projects) {
		try {
			const [[x]] = await pool.query(
				`SELECT
				   (SELECT COUNT(*) FROM ${TB.t} WHERE id_project = ? AND deleted_at IS NULL AND date_add >= NOW() - INTERVAL 7 DAY) AS created,
				   (SELECT COUNT(*) FROM ${TB.t} t JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = ? AND t.deleted_at IS NULL AND s.kind = 'done' AND t.date_done >= NOW() - INTERVAL 7 DAY) AS done,
				   (SELECT COUNT(*) FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = ? AND t.deleted_at IS NULL AND t.due_date < CURDATE() AND ${OPEN}) AS overdue,
				   (SELECT COUNT(*) FROM ${TB.t} t LEFT JOIN ${TB.s} s ON s.id = t.id_status WHERE t.id_project = ? AND t.deleted_at IS NULL AND ${OPEN} AND t.type <> 'epic') AS open_tasks,
				   (SELECT COALESCE(SUM(minutes), 0) / 60 FROM ${TB.tm} WHERE id_project = ? AND status <> 'rejected' AND work_date >= CURDATE() - INTERVAL 7 DAY) AS hours`,
				[p.id, p.id, p.id, p.id, p.id]
			);
			if (!x.created && !x.done && !x.overdue && !x.open_tasks) continue;
			const [mgrs] = await pool.query(
				`SELECT DISTINCT u.id, u.email, l.iso FROM \`${P}users\` u LEFT JOIN \`${P}languages\` l ON l.id = u.id_lang
				  WHERE u.active = 1 AND (u.id = ? OR u.id IN (SELECT id_user FROM \`${P}projects_members\` WHERE id_project = ? AND role = 'manager' AND id_user IS NOT NULL))`,
				[p.id_owner || 0, p.id]
			);
			const vars = { created: x.created, done: x.done, overdue: x.overdue, open: x.open_tasks, hours: r2(x.hours) };
			const lines = [T("projects.wk.intro", { name: `${p.code} · ${p.name}` }), T("projects.wk.done", vars), T("projects.wk.created", vars), T("projects.wk.open", vars), T("projects.wk.hours", vars)];
			const link = `/projects/${p.id}/`;
			for (const m of mgrs) {
				require("../notifications/notify")
					.notify({ type: "projects.weekly", audience: { user: m.id }, channels: ["inapp"], payload: { title: T("projects.wk.title", { code: p.code }), message: lines.slice(1).join(" "), url: link, date: new Date().toISOString().slice(0, 19).replace("T", " ") } })
					.catch((e) => logging.error(e));
				if (m.email) await require("../mail/mail").sendSystemEmail(m.email, T("projects.wk.title", { code: p.code }), lines, link, m.iso || undefined).catch((e) => logging.error(e));
				sent++;
			}
		} catch (e) {
			logging.error(e);
		}
	}
	return { sent };
}

module.exports = { portfolio, overdue, timeByPeople, accuracy, weekly };
