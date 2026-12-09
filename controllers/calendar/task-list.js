"use strict";

/**
 * Розділ "Задачі": задачі менеджера — це події календаря (та сама модель, нагадування й сповіщення календаря),
 * тут — у вигляді списку з групами за терміном.
 *   scope: mine — де я виконавець (учасник); created — які я поставив іншим; team — усі (право users.list).
 *   status: open — заплановані; done — виконані за 30 днів; all.
 * Групи: прострочені, сьогодні, завтра, цей тиждень, пізніше, виконані.
 * Створення, зміна статусу, перенесення — наявні адреси календаря (/api/calendar/events/...).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const links = require("./links");

const P = config.get("configDatabase").prefix;
const LINK_URL = { client: "/clients/", lead: "/leads/", order: "/orders/", deal: "/deals/", conversation: "/contact-center/" };

const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Група за датою відносно "сьогодні" (час сервера) */
function groupOf(e, now) {
	if (Number(e.status) === 2) return "done";
	const start = new Date(e.date_start);
	const today = dayKey(now);
	const k = dayKey(start);
	if (e.all_day ? k < today : start < now) return "overdue";
	if (k === today) return "today";
	const tm = new Date(now);
	tm.setDate(tm.getDate() + 1);
	if (k === dayKey(tm)) return "tomorrow";
	const end = new Date(now);
	end.setDate(end.getDate() + (7 - ((end.getDay() + 6) % 7)));
	if (start < new Date(end.getFullYear(), end.getMonth(), end.getDate())) return "week";
	return "later";
}

async function list(idUser, f, idLang, canTeam) {
	const scope = ["mine", "created", "team"].includes(f.scope) ? f.scope : "mine";
	if (scope === "team" && !canTeam) return { rows: [] };
	const status = ["open", "done", "all"].includes(f.status) ? f.status : "open";
	const where = ["e.active = 1", "COALESCE(et.is_absence, 0) = 0"];
	const params = [idLang];
	if (status === "open") where.push("e.status = 1");
	else if (status === "done") where.push("e.status = 2 AND e.date_edit >= NOW() - INTERVAL 30 DAY");
	else where.push("(e.status = 1 OR (e.status = 2 AND e.date_edit >= NOW() - INTERVAL 30 DAY))");
	let from = `${P}calendar_events e`;
	if (scope === "mine") {
		from = `${P}calendar_event_users eu JOIN ${P}calendar_events e ON e.id = eu.id_event`;
		where.push("eu.id_user = ? AND eu.active = 1 AND eu.is_hidden = 0 AND eu.response <> 2");
		params.push(idUser);
	} else if (scope === "created") {
		where.push("e.id_user_creator = ? AND e.participants_cnt > 1");
		params.push(idUser);
	} else {
		const u = parseInt(f.id_user, 10);
		if (u) {
			where.push(`EXISTS (SELECT 1 FROM ${P}calendar_event_users x WHERE x.id_event = e.id AND x.id_user = ? AND x.active = 1)`);
			params.push(u);
		}
		// Командний огляд — лише не приватні події
		where.push("e.visibility <> 1 OR e.participants_cnt > 1");
	}
	const q = String(f.q || "").trim().slice(0, 100);
	if (q) {
		where.push("e.title LIKE ?");
		params.push(`%${q}%`);
	}
	// Межа вперед — 90 днів (далі — у календарі)
	where.push("e.date_start < NOW() + INTERVAL 90 DAY");
	const [rows] = await pool.query(
		`SELECT DISTINCT e.id, e.title, e.description, e.date_start, e.date_end, e.all_day, e.priority, e.status, e.reminder_minutes,
		        e.id_user_creator, e.participants_cnt, e.date_edit, et.color AS type_color, etl.name AS type_name,
		        CONCAT_WS(' ', cu.first_name, cu.last_name) AS creator
		   FROM ${from}
		   LEFT JOIN ${P}calendar_event_type et ON et.id = e.id_event_type
		   LEFT JOIN ${P}calendar_event_type_lang etl ON etl.id_event_type = e.id_event_type AND etl.id_lang = ?
		   LEFT JOIN ${P}users cu ON cu.id = e.id_user_creator
		  WHERE (${where.join(") AND (")})
		  ORDER BY e.status, e.date_start
		  LIMIT 1000`,
		params
	);
	const ids = rows.map((r) => r.id);
	const assignees = new Map();
	if (ids.length) {
		const [us] = await pool.query(
			`SELECT eu.id_event, eu.id_user, CONCAT_WS(' ', u.first_name, u.last_name) AS name FROM ${P}calendar_event_users eu JOIN ${P}users u ON u.id = eu.id_user
			  WHERE eu.id_event IN (?) AND eu.active = 1 ORDER BY eu.is_owner DESC`,
			[ids]
		);
		us.forEach((u) => (assignees.get(u.id_event) || assignees.set(u.id_event, []).get(u.id_event)).push({ id: u.id_user, name: u.name }));
	}
	const lk = await links.ofEvents(ids);
	const names = await links.labels(Object.values(lk).flat());
	const now = new Date();
	return {
		rows: rows.map((r) => ({
			id: r.id,
			title: r.title,
			description: r.description,
			date_start: r.date_start,
			all_day: !!Number(r.all_day),
			priority: Number(r.priority),
			status: Number(r.status),
			creator: r.creator,
			is_creator: r.id_user_creator === idUser,
			type_name: r.type_name,
			type_color: r.type_color,
			group: groupOf(r, now),
			assignees: assignees.get(r.id) || [],
			links: (lk[r.id] || []).map((l) => ({ ...l, name: names[l.type + ":" + l.id] || "#" + l.id, url: LINK_URL[l.type] ? LINK_URL[l.type] + l.id + "/" : null })),
		})),
	};
}

/** Лічильники для вкладок: мої прострочені й на сьогодні */
async function counts(idUser) {
	const [[r]] = await pool.query(
		`SELECT SUM(e.all_day = 0 AND e.date_start < NOW() OR e.all_day = 1 AND DATE(e.date_start) < CURDATE()) AS overdue,
		        SUM(DATE(e.date_start) = CURDATE() AND NOT (e.all_day = 0 AND e.date_start < NOW())) AS today
		   FROM ${P}calendar_event_users eu JOIN ${P}calendar_events e ON e.id = eu.id_event AND e.active = 1 AND e.status = 1
		   LEFT JOIN ${P}calendar_event_type et ON et.id = e.id_event_type
		  WHERE eu.id_user = ? AND eu.active = 1 AND eu.is_hidden = 0 AND eu.response <> 2 AND COALESCE(et.is_absence, 0) = 0
		    AND eu.date_start >= CURDATE() - INTERVAL 90 DAY AND eu.date_start < CURDATE() + INTERVAL 1 DAY`,
		[idUser]
	);
	return { overdue: Number(r.overdue) || 0, today: Number(r.today) || 0 };
}

module.exports = { list, counts };
