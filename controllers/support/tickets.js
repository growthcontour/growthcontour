"use strict";

/**
 * Звернення клієнтів (тікети): створення, список, картка, зміна статусу / пріоритету / відповідального, коментарі.
 * SLA: строк відповіді від пріоритету — SUPPORT_SLA_HOURS у .env ("urgent:4,high:8,normal:24,low:72").
 * Події (зміна статусу, пріоритету, відповідального) пишуться в стрічку коментарів як службові записи.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = { t: `\`${P}support_tickets\``, c: `\`${P}support_tickets_comments\`` };

const STATUSES = ["new", "open", "pending", "resolved", "closed"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const DONE = ["resolved", "closed"];

function slaHours() {
	const def = { urgent: 4, high: 8, normal: 24, low: 72 };
	for (const part of String(process.env.SUPPORT_SLA_HOURS || "").split(",")) {
		const [k, v] = part.split(":").map((x) => String(x || "").trim());
		const n = parseFloat(v);
		if (PRIORITIES.includes(k) && n > 0) def[k] = n;
	}
	return def;
}

function httpErr(status, message) {
	const e = new Error(message);
	e.status = status;
	return e;
}

const uid = (ctx) => (ctx && ctx.idUser) || null;

// Сповіщення відповідальному (in-app); себе не сповіщаємо. Збій сповіщення не ламає тікет.
function notifyAssignee(idUser, idActor, id, number, subject) {
	if (!idUser || idUser === idActor) return;
	try {
		require("../notifications/notify")
			.notify({ type: "support.assigned", audience: { user: idUser }, channels: ["inapp"], payload: { title: "🎫 " + (number || "#" + id), message: String(subject || "").slice(0, 200), url: `/support/${id}/`, date: new Date().toISOString().slice(0, 19).replace("T", " ") } })
			.catch((e) => logging.error(e));
	} catch (e) {
		logging.error(e);
	}
}

async function userExists(conn, idUser) {
	if (!idUser) return true;
	const [[u]] = await conn.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [idUser]);
	return !!u;
}

async function create(b, ctx) {
	const subject = String(b.subject || "").trim().slice(0, 255);
	if (!subject) throw httpErr(400, "support.e.subject");
	const priority = PRIORITIES.includes(b.priority) ? b.priority : "normal";
	const idUser = parseInt(b.id_user, 10) || uid(ctx);
	if (!(await userExists(pool, idUser))) throw httpErr(400, "support.e.user");
	let idClient = parseInt(b.id_client, 10) || null;
	let idOrder = parseInt(b.id_order, 10) || null;
	const idConv = parseInt(b.id_conversation, 10) || null;
	// З чату — клієнт контакту; із замовлення — покупець
	if (idConv && !idClient) {
		const [[cv]] = await pool.query(
			`SELECT ct.id_client FROM \`${P}contact_center_conversations\` cv JOIN \`${P}contact_center_contacts\` ct ON ct.id = cv.id_contact WHERE cv.id = ?`,
			[idConv]
		);
		if (!cv) throw httpErr(400, "support.e.not_found");
		idClient = cv.id_client || null;
	}
	if (idOrder && !idClient) {
		const [[o]] = await pool.query(`SELECT id_client FROM \`${P}orders\` WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
		if (o) idClient = o.id_client || null;
	}
	if (idClient) {
		const [[c]] = await pool.query(`SELECT id FROM \`${P}clients\` WHERE id = ? AND deleted_at IS NULL`, [idClient]);
		if (!c) throw httpErr(400, "support.e.client");
	}
	if (idOrder) {
		const [[o]] = await pool.query(`SELECT id FROM \`${P}orders\` WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
		if (!o) throw httpErr(400, "support.e.order");
	}
	const hours = slaHours()[priority];
	const source = ["manual", "chat", "order", "api"].includes(b.source) ? b.source : idConv ? "chat" : idOrder ? "order" : "manual";
	const [r] = await pool.query(
		`INSERT INTO ${T.t} (subject, description, status, priority, source, id_client, id_order, id_conversation, id_user, id_user_creator, due_at, date_add, date_edit)
		 VALUES (?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL ? MINUTE, NOW(), NOW())`,
		[subject, String(b.description || "").slice(0, 20000) || null, priority, source, idClient, idOrder, idConv, idUser, uid(ctx), Math.round(hours * 60)]
	);
	const number = "T-" + String(r.insertId).padStart(6, "0");
	await pool.query(`UPDATE ${T.t} SET number = ? WHERE id = ?`, [number, r.insertId]);
	notifyAssignee(idUser, uid(ctx), r.insertId, number, subject);
	return { id: r.insertId, number, url: `/support/${r.insertId}/` };
}

/** Список: f = { status, priority, q, mine, overdue, page, size }; scope — умова видимості з access.scope(req, "t") */
async function list(f, scope, ctx) {
	const where = ["1=1"];
	const params = [];
	if (STATUSES.includes(f.status)) {
		where.push("t.status = ?");
		params.push(f.status);
	} else if (f.status === "active") where.push("t.status NOT IN ('resolved', 'closed')");
	if (PRIORITIES.includes(f.priority)) {
		where.push("t.priority = ?");
		params.push(f.priority);
	}
	if (f.mine) {
		where.push("t.id_user = ?");
		params.push(uid(ctx));
	}
	if (f.overdue) where.push("t.due_at < NOW() AND t.status NOT IN ('resolved', 'closed')");
	const q = String(f.q || "").trim().slice(0, 100);
	if (q) {
		where.push("(t.number LIKE ? OR t.subject LIKE ? OR c.display_name LIKE ?)");
		params.push(`%${q}%`, `%${q}%`, `%${q}%`);
	}
	if (scope) {
		where.push(scope.sql);
		params.push(...scope.params);
	}
	const size = Math.min(200, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const from = `FROM ${T.t} t LEFT JOIN \`${P}clients\` c ON c.id = t.id_client LEFT JOIN \`${P}users\` u ON u.id = t.id_user WHERE ${where.join(" AND ")}`;
	const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total ${from}`, params);
	const [rows] = await pool.query(
		`SELECT t.id, t.number, t.subject, t.status, t.priority, t.source, t.id_client, c.display_name AS client_name, t.id_order,
		        t.id_user, CONCAT_WS(' ', u.last_name, u.first_name) AS user_name, t.due_at, t.date_add, t.date_edit,
		        (t.due_at < NOW() AND t.status NOT IN ('resolved', 'closed')) AS overdue
		   ${from}
		  ORDER BY FIELD(t.status, 'new', 'open', 'pending', 'resolved', 'closed'), FIELD(t.priority, 'urgent', 'high', 'normal', 'low'), t.due_at, t.id DESC
		  LIMIT ? OFFSET ?`,
		[...params, size, (page - 1) * size]
	);
	const [counts] = await pool.query(
		`SELECT t.status, COUNT(*) AS n FROM ${T.t} t${scope ? " WHERE " + scope.sql : ""} GROUP BY t.status`,
		scope ? scope.params : []
	);
	return { last_page: Math.max(1, Math.ceil(total / size)), total, data: rows.map((r) => ({ ...r, overdue: !!Number(r.overdue) })), counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) };
}

async function get(id) {
	const [[t]] = await pool.query(
		`SELECT t.*, c.display_name AS client_name, o.reference AS order_reference,
		        CONCAT_WS(' ', u.last_name, u.first_name) AS user_name, CONCAT_WS(' ', uc.last_name, uc.first_name) AS creator_name,
		        cv.url_token AS conversation_token,
		        (t.due_at < NOW() AND t.status NOT IN ('resolved', 'closed')) AS overdue
		   FROM ${T.t} t
		   LEFT JOIN \`${P}clients\` c ON c.id = t.id_client
		   LEFT JOIN \`${P}orders\` o ON o.id = t.id_order
		   LEFT JOIN \`${P}users\` u ON u.id = t.id_user
		   LEFT JOIN \`${P}users\` uc ON uc.id = t.id_user_creator
		   LEFT JOIN \`${P}contact_center_conversations\` cv ON cv.id = t.id_conversation
		  WHERE t.id = ?`,
		[id]
	);
	if (!t) throw httpErr(404, "support.e.not_found");
	t.overdue = !!Number(t.overdue);
	return t;
}

async function comments(id) {
	const [rows] = await pool.query(
		`SELECT cm.id, cm.text, cm.is_internal, cm.kind, cm.date_add, cm.id_user, CONCAT_WS(' ', u.last_name, u.first_name) AS user_name
		   FROM ${T.c} cm LEFT JOIN \`${P}users\` u ON u.id = cm.id_user
		  WHERE cm.id_ticket = ? ORDER BY cm.id`,
		[id]
	);
	return rows;
}

async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
}

/** Зміна полів: { status, priority, id_user, subject } — кожна зміна йде в стрічку службовим записом (text — значення) */
async function update(id, b, ctx) {
	return tx(async (conn) => {
		const [[t]] = await conn.query(`SELECT * FROM ${T.t} WHERE id = ? FOR UPDATE`, [id]);
		if (!t) throw httpErr(404, "support.e.not_found");
		const set = {};
		const events = [];
		if (b.status !== undefined && b.status !== t.status) {
			if (!STATUSES.includes(b.status)) throw httpErr(400, "support.e.status");
			set.status = b.status;
			if (DONE.includes(b.status) && !t.resolved_at) set.resolved_at = new Date();
			if (!DONE.includes(b.status)) set.resolved_at = null;
			events.push(["status", b.status]);
		}
		if (b.priority !== undefined && b.priority !== t.priority) {
			if (!PRIORITIES.includes(b.priority)) throw httpErr(400, "support.e.priority");
			set.priority = b.priority;
			// Новий строк — від моменту створення за SLA нового пріоритету, якщо звернення ще не вирішене
			if (!DONE.includes(t.status)) set.due_at = new Date(new Date(t.date_add).getTime() + slaHours()[b.priority] * 3600000);
			events.push(["priority", b.priority]);
		}
		if (b.id_user !== undefined) {
			const idUser = parseInt(b.id_user, 10) || null;
			if (idUser !== (t.id_user || null)) {
				if (!(await userExists(conn, idUser))) throw httpErr(400, "support.e.user");
				set.id_user = idUser;
				let name = "";
				if (idUser) {
					const [[u]] = await conn.query(`SELECT CONCAT_WS(' ', last_name, first_name) AS name FROM \`${P}users\` WHERE id = ?`, [idUser]);
					name = (u && u.name) || "#" + idUser;
				}
				events.push(["assign", name]);
				notifyAssignee(idUser, uid(ctx), id, t.number, t.subject);
			}
		}
		if (b.subject !== undefined) {
			const s = String(b.subject || "").trim().slice(0, 255);
			if (!s) throw httpErr(400, "support.e.subject");
			if (s !== t.subject) set.subject = s;
		}
		if (!Object.keys(set).length) return { ok: true, changed: false };
		set.date_edit = new Date();
		await conn.query(`UPDATE ${T.t} SET ? WHERE id = ?`, [set, id]);
		for (const [kind, text] of events) {
			await conn.query(`INSERT INTO ${T.c} (id_ticket, id_user, text, is_internal, kind, date_add) VALUES (?, ?, ?, 1, ?, NOW())`, [id, uid(ctx), text, kind]);
		}
		return { ok: true, changed: true };
	});
}

/** Коментар. Перша не службова відповідь команди фіксує first_response_at; нове звернення стає "в роботі" */
async function comment(id, b, ctx) {
	const text = String(b.text || "").trim().slice(0, 20000);
	if (!text) throw httpErr(400, "support.e.text");
	const internal = b.is_internal ? 1 : 0;
	return tx(async (conn) => {
		const [[t]] = await conn.query(`SELECT id, status, first_response_at FROM ${T.t} WHERE id = ? FOR UPDATE`, [id]);
		if (!t) throw httpErr(404, "support.e.not_found");
		await conn.query(`INSERT INTO ${T.c} (id_ticket, id_user, text, is_internal, kind, date_add) VALUES (?, ?, ?, ?, 'comment', NOW())`, [id, uid(ctx), text, internal]);
		const set = ["date_edit = NOW()"];
		if (!internal && !t.first_response_at) set.push("first_response_at = NOW()");
		if (t.status === "new") set.push("status = 'open'");
		await conn.query(`UPDATE ${T.t} SET ${set.join(", ")} WHERE id = ?`, [id]);
		return { ok: true };
	});
}

async function remove(id) {
	const [r] = await pool.query(`DELETE FROM ${T.t} WHERE id = ?`, [id]);
	if (!r.affectedRows) throw httpErr(404, "support.e.not_found");
	return { ok: true };
}

/** Активні користувачі для вибору відповідального */
async function users(q) {
	const s = String(q || "").trim().slice(0, 60);
	const [rows] = await pool.query(
		`SELECT id, CONCAT_WS(' ', last_name, first_name) AS name FROM \`${P}users\`
		  WHERE active = 1${s ? " AND (last_name LIKE ? OR first_name LIKE ?)" : ""} ORDER BY last_name, first_name LIMIT 50`,
		s ? [s + "%", s + "%"] : []
	);
	return rows;
}

module.exports = { STATUSES, PRIORITIES, slaHours, create, list, get, comments, update, comment, remove, users };
