"use strict";

/**
 * Автоматизації: сутність "Задачі" (проєкти і задачі розділів — спільна таблиця tasks).
 * Події з controllers/projects/tasks.js: created, assigned, status_change, done;
 * overdue — дедлайн минув, задача не закрита (фонова перевірка рушія, один запуск на дедлайн).
 * Дії: виконавець (людина або відділ), пріоритет, колонка за типом (до виконання / в роботі / готово), коментар.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;

const events = [{ key: "created" }, { key: "assigned" }, { key: "status_change" }, { key: "done" }, { key: "overdue" }];

const fields = [
	{ key: "project", type: "enum", source: "projects" },
	{ key: "type", type: "enum", options: ["task", "bug", "feature", "improvement", "question", "epic"] },
	{ key: "priority", type: "enum", options: ["low", "normal", "high", "urgent"] },
	{ key: "kind", type: "enum", options: ["todo", "doing", "done", "canceled"] },
	{ key: "assignee", type: "enum", source: "users" },
	{ key: "has_assignee", type: "bool" },
	{ key: "department", type: "enum", source: "departments" },
	{ key: "estimate", type: "number" },
	{ key: "story_points", type: "number" },
	{ key: "overdue", type: "bool" },
	{ key: "title", type: "text" },
	{ key: "tags", type: "text" },
];

const actions = {
	tasks_assign: {
		kind: "act",
		params: [
			{ key: "user", type: "select", source: "users" },
			{ key: "department", type: "select", source: "departments" },
			{ key: "only_empty", type: "select", options: ["", "1"] },
		],
	},
	tasks_priority: { kind: "act", params: [{ key: "priority", type: "select", options: ["low", "normal", "high", "urgent"], required: true }] },
	tasks_move: { kind: "act", params: [{ key: "kind", type: "select", options: ["todo", "doing", "done", "canceled"], required: true }] },
	tasks_comment: { kind: "act", params: [{ key: "text", type: "textarea", required: true, max: 5000 }] },
};

async function dicts() {
	const [[projects], [departments]] = await Promise.all([
		pool.query(`SELECT id, CONCAT(code, ' · ', name) AS name FROM \`${P}projects\` WHERE deleted_at IS NULL ORDER BY name`),
		pool.query(`SELECT id, name FROM \`${P}company_departments\` WHERE status = 1 ORDER BY sort_order, name`),
	]);
	return { projects, departments };
}

async function load(id) {
	const [[t]] = await pool.query(
		`SELECT t.id, t.id_project, t.number, t.title, t.type, t.priority, t.id_status, t.id_assignee, t.id_department, t.estimate, t.story_points, t.due_date, t.tags,
		        t.ref_type, t.ref_id, t.id_user_creator, t.date_edit, p.code, s.kind, t.state
		   FROM \`${P}tasks\` t LEFT JOIN \`${P}projects\` p ON p.id = t.id_project LEFT JOIN \`${P}projects_statuses\` s ON s.id = t.id_status
		  WHERE t.id = ? AND t.deleted_at IS NULL`,
		[id]
	);
	if (!t) return null;
	t.kind = t.id_project ? t.kind || "todo" : t.state === "done" ? "done" : t.state === "canceled" ? "canceled" : t.state === "in_progress" ? "doing" : "todo";
	return t;
}

async function value(key, t) {
	switch (key) {
		case "project":
			return t.id_project;
		case "type":
			return t.type;
		case "priority":
			return t.priority;
		case "kind":
			return t.kind;
		case "assignee":
			return t.id_assignee;
		case "has_assignee":
			return !!t.id_assignee;
		case "department":
			return t.id_department;
		case "estimate":
			return Number(t.estimate) || 0;
		case "story_points":
			return Number(t.story_points) || 0;
		case "overdue":
			return !!(t.due_date && String(t.due_date).slice(0, 10) < new Date().toISOString().slice(0, 10) && !["done", "canceled"].includes(t.kind));
		case "title":
			return t.title || "";
		case "tags":
			return t.tags || "";
	}
	return null;
}

const keyOf = (t) => (t.code && t.number ? `${t.code}-${t.number}` : `#${t.id}`);
const varKeys = ["id", "key", "title", "due", "url"];
const url = (t) => (t.id_project ? `/projects/${t.id_project}/?task=${t.id}` : t.ref_type === "deal" ? `/deals/${t.ref_id}` : "/projects/my/");
function vars(t) {
	return { id: t.id, key: keyOf(t), title: t.title, due: t.due_date ? String(t.due_date).slice(0, 10) : "", url: (process.env.APP_URL || "").replace(/\/$/, "") + url(t) };
}
const payload = (t) => ({ ...t });
const responsible = (t) => t.id_assignee || t.id_user_creator || null;
const title = (t) => `${keyOf(t)} ${t.title}`;
const matches = () => true;

/** Прострочені відкриті задачі: один запуск на дедлайн (ref = due_date) */
async function overdue(a) {
	const [rows] = await pool.query(
		`SELECT t.id, CONCAT('due:', t.due_date) AS ref FROM \`${P}tasks\` t LEFT JOIN \`${P}projects_statuses\` s ON s.id = t.id_status
		  WHERE t.deleted_at IS NULL AND t.due_date < CURDATE()
		    AND (CASE WHEN t.id_project IS NULL THEN COALESCE(t.state, 'new') NOT IN ('done', 'canceled') ELSE (s.kind IS NULL OR s.kind NOT IN ('done', 'canceled')) END)
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = t.id AND r.ref = CONCAT('due:', t.due_date))
		  LIMIT 200`,
		[a.id]
	);
	return rows;
}

async function act(type, p, t, ctx) {
	const tasks = require("../projects/tasks");
	const run = (fn) => require("../common/trail").run("system", fn);
	switch (type) {
		case "tasks_assign": {
			if (p.only_empty && (t.id_assignee || t.id_department)) return "skip";
			const user = parseInt(p.user, 10) || null;
			const dep = parseInt(p.department, 10) || null;
			if (!user && !dep) return "skip";
			if (!t.id_project) {
				if (!user || Number(t.id_assignee) === user) return "skip";
				await pool.query(`UPDATE \`${P}tasks\` SET id_assignee = ?, date_edit = NOW() WHERE id = ?`, [user, t.id]);
				return "ok";
			}
			const set = user ? { id_assignee: user } : { id_assignee: null, id_department: dep };
			if (user && Number(t.id_assignee) === user) return "skip";
			await run(() => tasks.update(t.id, set, 0, { depth: ctx.depth + 1 }));
			return "ok";
		}
		case "tasks_priority": {
			if (t.priority === p.priority) return "skip";
			if (t.id_project) await run(() => tasks.update(t.id, { priority: p.priority }, 0, { depth: ctx.depth + 1 }));
			else await pool.query(`UPDATE \`${P}tasks\` SET priority = ?, date_edit = NOW() WHERE id = ?`, [p.priority, t.id]);
			return "ok";
		}
		case "tasks_move": {
			if (t.kind === p.kind) return "skip";
			if (!t.id_project) {
				const state = { todo: "new", doing: "in_progress", done: "done", canceled: "canceled" }[p.kind];
				await pool.query(`UPDATE \`${P}tasks\` SET state = ?, date_done = ${p.kind === "done" ? "NOW()" : "NULL"}, date_edit = NOW() WHERE id = ?`, [state, t.id]);
				return "ok";
			}
			const [[s]] = await pool.query(`SELECT id FROM \`${P}projects_statuses\` WHERE id_project = ? AND kind = ? ORDER BY sort_order, id LIMIT 1`, [t.id_project, p.kind]);
			if (!s) return "skip";
			await run(() => tasks.update(t.id, { id_status: s.id }, 0, { depth: ctx.depth + 1 }));
			return "ok";
		}
		case "tasks_comment": {
			const text = ctx.render(p.text).trim();
			if (!text) return "skip";
			await pool.query(`INSERT INTO \`${P}tasks_comments\` (id_task, id_user, body, date_add) VALUES (?, NULL, ?, NOW())`, [t.id, text]);
			return "ok";
		}
	}
	return "skip";
}

module.exports = { key: "tasks", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, matches, polled: { overdue }, act };
