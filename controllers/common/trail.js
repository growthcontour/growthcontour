"use strict";

/**
 * Повний журнал змін (audit_changes).
 *
 * Зміни пишуть тригери бази даних (AFTER INSERT / UPDATE / DELETE) на таблицях зі списку TRACKED.
 * Тому в журнал потрапляє кожна зміна, яким би шляхом вона не пройшла: інтерфейс, API, імпорт,
 * фонові задачі, автоматизації або прямі запити до бази (джерело "db").
 *
 * Хто і звідки: перед кожним записом у базу пул з'єднань ставить змінні сесії MySQL
 * @gc_uid, @gc_src, @gc_rid, @gc_ip (config/database/connection_pool.js → applyContext).
 *
 * Тригери створюються і оновлюються на старті ведучого процесу за поточною схемою таблиць
 * (нова колонка в таблиці — тригер перебудовується сам).
 *
 * Захист від підробки: фонова задача кожну хвилину дописує записам порядковий номер seq і хеш
 * sha256(хеш попереднього + дані запису). verify() проходить ланцюжок і знаходить змінені або видалені записи.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = `\`${P}audit_changes\``;

/**
 * Таблиці під наглядом.
 *   group  — розділ для фільтра журналу
 *   parent — [таблиця-власник, колонка з її id]: зміни дочірніх записів видно в історії власника
 *   skip   — колонки, зміни яких не пишемо (службові позначки часу)
 */
const TRACKED = {
	deals: { group: "deals", skip: ["is_rotting", "rotting_days", "amount_weighted", "date_stage_changed"] },
	deals_item: { group: "deals", parent: ["deals", "id_deal"] },

	clients: { group: "clients", skip: ["date_last_activity", "score"] },
	clients_persons: { group: "clients", parent: ["clients", "id_client"] },
	clients_organizations: { group: "clients", parent: ["clients", "id_client"] },
	clients_contact_points: { group: "clients", parent: ["clients", "id_client"] },
	clients_addresses: { group: "clients", parent: ["clients", "id_client"] },
	clients_notes: { group: "clients", parent: ["clients", "id_client"] },
	clients_tag_links: { group: "clients", parent: ["clients", "id_client"] },

	leads: { group: "leads", skip: ["score_decay_at", "score_at"] },

	orders: { group: "orders", skip: ["revision", "sync_hash", "stock_synced_at", "stock_state", "stock_message", "external_updated_at", "locked_by", "locked_at"] },
	orders_items: { group: "orders", parent: ["orders", "id_order"] },
	orders_payments: { group: "orders", parent: ["orders", "id_order"] },
	orders_refunds: { group: "orders", parent: ["orders", "id_order"] },
	orders_returns: { group: "orders", parent: ["orders", "id_order"] },
	orders_shipments: { group: "orders", parent: ["orders", "id_order"] },
	orders_addresses: { group: "orders", parent: ["orders", "id_order"] },

	products: {
		group: "products",
		skip: ["version", "viewed", "sales_count", "rating_avg", "reviews_count", "quality_score", "quality_issues", "quality_at", "published_data", "published_version", "sync_published_at"],
	},
	products_prices: { group: "products", parent: ["products", "id_product"] },
	products_variants: { group: "products", parent: ["products", "id_product"] },
	products_settings: { group: "settings" },

	support_tickets: { group: "support" },
	projects: { group: "projects", skip: ["task_seq"] },
	projects_members: { group: "projects", parent: ["projects", "id_project"] },
	projects_statuses: { group: "projects", parent: ["projects", "id_project"] },
	tasks: { group: "projects", parent: ["projects", "id_project"], skip: ["sort"] },
	tasks_comments: { group: "projects", parent: ["tasks", "id_task"] },
	tasks_checklist: { group: "projects", parent: ["tasks", "id_task"] },
	tasks_time: { group: "projects", parent: ["tasks", "id_task"] },
	projects_sprints: { group: "projects", parent: ["projects", "id_project"] },
	projects_releases: { group: "projects", parent: ["projects", "id_project"] },
	projects_rates: { group: "projects" },
	promo_codes: { group: "marketing" },
	settings_integrations: { group: "settings" },
	// Організації: зображення великі — у журнал не пишемо
	organizations: { group: "settings", skip: ["logo", "stamp", "signature"] },
	organizations_identifiers: { group: "settings", parent: ["organizations", "id_organization"] },
	organizations_bank_accounts: { group: "settings", parent: ["organizations", "id_organization"], skip: ["sort"] },

	users: {
		group: "users",
		skip: ["date_last_login", "date_online_since", "date_last_seen", "last_login_ip", "last_device_type", "tfa_last_step", "tfa_failed_attempts", "failed_login_attempts", "token_version"],
	},
	users_groups: { group: "users" },
	users_groups_permissions: { group: "users", parent: ["users_groups", "id_group"] },
	users_to_groups: { group: "users", parent: ["users", "id_user"] },
};

// Службові колонки, зміна лише яких не є зміною запису
const SKIP_ALWAYS = new Set(["date_edit", "date_upd", "date_update", "updated_at", "heartbeat_at", "locked_until"]);
// Значення не зберігаються, лише сам факт зміни
const SECRET = /pass|secret|token|tfa|otp|api_key|private/i;
// Типи, які не перетворюються в JSON
const BINARY = new Set(["binary", "varbinary", "blob", "tinyblob", "mediumblob", "longblob", "geometry", "point", "linestring", "polygon"]);
const MASK = "***";

const GROUPS = [...new Set(Object.values(TRACKED).map((t) => t.group))];
const SOURCES = ["ui", "api", "external", "system", "import", "revert", "db"];

/* ─── Контекст: хто і звідки ─── */

/** Поточні значення для змінних сесії MySQL */
function current() {
	const s = logging.context.getStore();
	if (!s) return { uid: null, src: "system", rid: null, ip: null };
	const req = s.req;
	const u = req && req.user;
	const uid = s.uid || (u ? Number(u.userId || u.id) || null : null);
	let src = s.source;
	if (!src) src = !req ? "system" : /^\/api\/v1\//.test(req.originalUrl || req.url || "") ? "api" : uid ? "ui" : "external";
	return { uid, src, rid: s.id ? String(s.id).slice(0, 64) : null, ip: req && req.ip ? String(req.ip).slice(0, 45) : null };
}

/** Виконати fn з іншим джерелом змін (наприклад "import") і, за потреби, від імені користувача */
function run(source, fn, uid) {
	const s = logging.context.getStore() || {};
	return logging.context.run({ ...s, source, uid: uid || s.uid }, fn);
}

const WRITE = /^\s*(insert|update|delete|replace)\b/i;
const sqlText = (sql) => (typeof sql === "string" ? sql : (sql && sql.sql) || "");

/** Ставить змінні сесії на з'єднанні перед записом (лише коли вони інші, ніж уже стоять) */
async function applyContext(conn, sql, rawQuery) {
	if (!WRITE.test(sqlText(sql))) return;
	const c = current();
	const key = `${c.uid}|${c.src}|${c.rid}|${c.ip}`;
	if (conn.__gcCtx === key) return;
	await rawQuery.call(conn, "SET @gc_uid = ?, @gc_src = ?, @gc_rid = ?, @gc_ip = ?", [c.uid, c.src, c.rid, c.ip]);
	conn.__gcCtx = key;
}

/* ─── Тригери ─── */

const q = (n) => "`" + String(n).replace(/`/g, "``") + "`";
const lit = (s) => "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
const trgName = (table, kind) => `${P}gct_${crypto.createHash("sha1").update(table).digest("hex").slice(0, 12)}_${kind}`;

async function schemaOf(table) {
	const [cols] = await pool.query(
		`SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
		[P + table]
	);
	const [pk] = await pool.query(
		`SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`,
		[P + table]
	);
	return { cols, pk: pk.map((r) => r.name) };
}

/** Тексти трьох тригерів таблиці */
function buildTriggers(table, cfg, schema) {
	const skip = new Set([...SKIP_ALWAYS, ...(cfg.skip || [])]);
	const cols = schema.cols.filter((c) => !BINARY.has(String(c.type).toLowerCase()));
	const keyOf = (row) => `CONCAT_WS(':', ${schema.pk.map((k) => `${row}.${q(k)}`).join(", ")})`;
	const parent = cfg.parent && schema.cols.some((c) => c.name === cfg.parent[1]) ? cfg.parent : null;
	const parentVals = (row) => (parent ? `${lit(parent[0])}, CAST(${row}.${q(parent[1])} AS CHAR)` : "NULL, NULL");
	const val = (row, c) => (SECRET.test(c.name) ? lit(MASK) : `${row}.${q(c.name)}`);
	const rowJson = (row) => `JSON_OBJECT(${cols.map((c) => `${lit(c.name)}, ${val(row, c)}`).join(", ")})`;
	const insert = (action, row, json) =>
		`INSERT INTO ${T} (date_add, id_user, source, req_id, ip, entity, entity_key, parent_entity, parent_key, action, changes)
		 VALUES (NOW(3), @gc_uid, IFNULL(@gc_src, 'db'), @gc_rid, @gc_ip, ${lit(table)}, ${keyOf(row)}, ${parentVals(row)}, '${action}', ${json})`;

	const upd = cols
		.filter((c) => !skip.has(c.name))
		.map((c) => {
			const pair = SECRET.test(c.name) ? `JSON_ARRAY(${lit(MASK)}, ${lit(MASK)})` : `JSON_ARRAY(OLD.${q(c.name)}, NEW.${q(c.name)})`;
			return `IF NOT (OLD.${q(c.name)} <=> NEW.${q(c.name)}) THEN SET j = JSON_SET(j, ${lit('$."' + c.name + '"')}, ${pair}); END IF;`;
		})
		.join("\n  ");

	return {
		i: `INSERT ON ${q(P + table)} FOR EACH ROW BEGIN\n  ${insert("I", "NEW", rowJson("NEW"))};\nEND`,
		u: `UPDATE ON ${q(P + table)} FOR EACH ROW BEGIN\n  DECLARE j JSON DEFAULT JSON_OBJECT();\n  ${upd}\n  IF JSON_LENGTH(j) > 0 THEN ${insert("U", "NEW", "j")}; END IF;\nEND`,
		d: `DELETE ON ${q(P + table)} FOR EACH ROW BEGIN\n  ${insert("D", "OLD", rowJson("OLD"))};\nEND`,
	};
}

// Стан останнього створення тригерів (для сторінки журналу)
const state = { ok: null, error: null, tables: 0, at: null };

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();

/** Створює або оновлює тригери всіх таблиць зі списку; тригери таблиць поза списком видаляє */
async function ensureTriggers() {
	try {
		const [existing] = await pool.query(
			`SELECT TRIGGER_NAME AS name, ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE ?`,
			[P.replace(/[_%]/g, "\\$&") + "gct\\_%"]
		);
		const have = new Map(existing.map((r) => [r.name, norm(r.body)]));
		const want = new Set();
		let tables = 0;
		for (const [table, cfg] of Object.entries(TRACKED)) {
			const schema = await schemaOf(table);
			if (!schema.cols.length || !schema.pk.length) continue;
			tables++;
			const bodies = buildTriggers(table, cfg, schema);
			for (const [kind, def] of Object.entries(bodies)) {
				const name = trgName(table, kind);
				want.add(name);
				const body = def.slice(def.indexOf("BEGIN"));
				if (have.get(name) === norm(body)) continue;
				if (have.has(name)) await pool.query(`DROP TRIGGER IF EXISTS ${q(name)}`);
				await pool.query(`CREATE TRIGGER ${q(name)} AFTER ${def}`);
			}
		}
		for (const name of have.keys()) if (!want.has(name)) await pool.query(`DROP TRIGGER IF EXISTS ${q(name)}`);
		Object.assign(state, { ok: true, error: null, tables, at: new Date().toISOString() });
	} catch (e) {
		Object.assign(state, { ok: false, error: String(e.code || "") + " " + String(e.sqlMessage || e.message || "").slice(0, 300), at: new Date().toISOString() });
		logging.error({ module: "trail" }, "audit triggers not created: " + state.error);
	}
	return { ...state };
}

/* ─── Ланцюжок хешів ─── */

const hashOf = (prev, r) =>
	crypto
		.createHash("sha256")
		.update([prev || "", r.id, r.seq, r.date_add, r.id_user || "", r.source, r.entity, r.entity_key, r.action, typeof r.changes === "string" ? r.changes : JSON.stringify(r.changes)].join("|"))
		.digest("hex");

let chaining = false;
/** Дописує seq і hash новим записам (старшим за 5 секунд — щоб завершились транзакції) */
async function chain() {
	if (chaining) return 0;
	chaining = true;
	let done = 0;
	try {
		for (;;) {
			const [rows] = await pool.query(
				`SELECT id, DATE_FORMAT(date_add, '%Y-%m-%d %H:%i:%s.%f') AS date_add, id_user, source, entity, entity_key, action, CAST(changes AS CHAR) AS changes
				   FROM ${T} WHERE seq IS NULL AND date_add < NOW(3) - INTERVAL 5 SECOND ORDER BY id LIMIT 500`
			);
			if (!rows.length) break;
			const [[last]] = await pool.query(`SELECT seq, hash FROM ${T} WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1`);
			let seq = last ? Number(last.seq) : 0;
			let prev = last ? last.hash : "";
			for (const r of rows) {
				seq++;
				r.seq = seq;
				prev = hashOf(prev, r);
				await pool.query(`UPDATE ${T} SET seq = ?, hash = ? WHERE id = ? AND seq IS NULL`, [seq, prev, r.id]);
				done++;
			}
			if (rows.length < 500) break;
		}
	} finally {
		chaining = false;
	}
	return done;
}

/** Перевірка ланцюжка: перший запис, де хеш не збігається або пропущено номер */
async function verify() {
	let prev = null;
	let expectSeq = null;
	let checked = 0;
	let after = 0;
	for (;;) {
		const [rows] = await pool.query(
			`SELECT id, seq, hash, DATE_FORMAT(date_add, '%Y-%m-%d %H:%i:%s.%f') AS date_add, id_user, source, entity, entity_key, action, CAST(changes AS CHAR) AS changes
			   FROM ${T} WHERE seq > ? ORDER BY seq LIMIT 2000`,
			[after]
		);
		if (!rows.length) break;
		for (const r of rows) {
			const seq = Number(r.seq);
			if (prev === null) {
				// Початок ланцюжка (старіші записи могли бути видалені за строком зберігання) — точка відліку
				prev = r.hash;
				expectSeq = seq + 1;
				checked++;
				continue;
			}
			if (seq !== expectSeq) return { ok: false, checked, broken_seq: expectSeq, reason: "missing" };
			if (hashOf(prev, r) !== r.hash) return { ok: false, checked, broken_seq: seq, id: Number(r.id), reason: "modified" };
			prev = r.hash;
			expectSeq = seq + 1;
			checked++;
		}
		after = Number(rows[rows.length - 1].seq);
	}
	return { ok: true, checked };
}

/** Строк зберігання (AUDIT_RETENTION_DAYS, 0 — без обмеження) */
async function prune() {
	const days = parseInt(process.env.AUDIT_RETENTION_DAYS, 10) || 0;
	if (days <= 0) return 0;
	let total = 0;
	for (;;) {
		const [r] = await pool.query(`DELETE FROM ${T} WHERE date_add < NOW() - INTERVAL ? DAY ORDER BY id LIMIT 5000`, [days]);
		total += r.affectedRows;
		if (r.affectedRows < 5000) break;
	}
	return total;
}

/* ─── Читання ─── */

const parse = (v) => {
	if (v == null) return null;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch {
		return null;
	}
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * f { group, entity, key, parent_entity, parent_key, id_user, source, action, from, to, page, size }
 * Для картки запису: { entity, key } — зміни самого запису і його дочірніх (parent_*).
 */
async function list(f) {
	const size = Math.min(200, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const w = [];
	const p = [];
	if (f.group && GROUPS.includes(f.group)) {
		const tables = Object.keys(TRACKED).filter((t) => TRACKED[t].group === f.group);
		w.push("c.entity IN (?)");
		p.push(tables);
	}
	if (f.entity && TRACKED[f.entity] && f.key) {
		w.push("((c.entity = ? AND c.entity_key = ?) OR (c.parent_entity = ? AND c.parent_key = ?))");
		p.push(f.entity, String(f.key), f.entity, String(f.key));
	} else if (f.entity && TRACKED[f.entity]) {
		w.push("c.entity = ?");
		p.push(f.entity);
	}
	if (parseInt(f.id_user, 10)) w.push("c.id_user = ?") && p.push(parseInt(f.id_user, 10));
	if (SOURCES.includes(f.source)) w.push("c.source = ?") && p.push(f.source);
	if (["I", "U", "D"].includes(f.action)) w.push("c.action = ?") && p.push(f.action);
	if (DATE.test(f.from || "")) w.push("c.date_add >= ?") && p.push(f.from + " 00:00:00");
	if (DATE.test(f.to || "")) w.push("c.date_add <= ?") && p.push(f.to + " 23:59:59.999");
	const where = w.length ? "WHERE " + w.join(" AND ") : "";
	const [rows] = await pool.query(
		`SELECT c.id, c.seq, DATE_FORMAT(c.date_add, '%Y-%m-%d %H:%i:%s') AS date_add, c.id_user, c.source, c.req_id, c.ip, c.entity, c.entity_key, c.parent_entity, c.parent_key,
		        c.action, c.changes, c.reverted_by, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM ${T} c LEFT JOIN \`${P}users\` u ON u.id = c.id_user
		   ${where} ORDER BY c.id DESC LIMIT ? OFFSET ?`,
		[...p, size + 1, (page - 1) * size]
	);
	const more = rows.length > size;
	const data = rows.slice(0, size).map((r) => ({
		id: Number(r.id),
		sealed: r.seq != null,
		date_add: r.date_add,
		id_user: r.id_user,
		user_name: r.user_name || "",
		source: r.source,
		req_id: r.req_id || "",
		ip: r.ip || "",
		entity: r.entity,
		group: (TRACKED[r.entity] || {}).group || "",
		key: r.entity_key,
		parent_entity: r.parent_entity,
		parent_key: r.parent_key,
		action: r.action,
		changes: parse(r.changes) || {},
		reverted_by: r.reverted_by ? Number(r.reverted_by) : null,
		can_revert: (r.action === "U" || r.action === "D") && !r.reverted_by,
	}));
	await attachNames(data);
	return { data, last_page: more ? page + 1 : page };
}

// Назви записів для журналу
const NAMES = {
	deals: `SELECT id, title AS name FROM \`${P}deals\` WHERE id IN (?)`,
	clients: `SELECT id, display_name AS name FROM \`${P}clients\` WHERE id IN (?)`,
	leads: `SELECT id, title AS name FROM \`${P}leads\` WHERE id IN (?)`,
	orders: `SELECT id, reference AS name FROM \`${P}orders\` WHERE id IN (?)`,
	support_tickets: `SELECT id, CONCAT_WS(' ', number, subject) AS name FROM \`${P}support_tickets\` WHERE id IN (?)`,
	users: `SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE id IN (?)`,
	promo_codes: `SELECT id, code AS name FROM \`${P}promo_codes\` WHERE id IN (?)`,
	projects: `SELECT id, CONCAT(code, ' ', name) AS name FROM \`${P}projects\` WHERE id IN (?)`,
	tasks: `SELECT t.id, CONCAT(p.code, '-', t.number, ' ', t.title) AS name FROM \`${P}tasks\` t LEFT JOIN \`${P}projects\` p ON p.id = t.id_project WHERE t.id IN (?)`,
};
// Посилання на картку
const URLS = { deals: "/deals/{id}", clients: "/clients/{id}/", leads: "/leads/{id}/", orders: "/orders/{id}/", products: "/catalog/products/{id}/", support_tickets: "/support/{id}/", projects: "/projects/{id}/" };

async function attachNames(data) {
	const want = {};
	for (const r of data) {
		const own = r.parent_entity ? [r.parent_entity, r.parent_key] : [r.entity, r.key];
		r.owner_entity = own[0];
		r.owner_key = own[1];
		if (NAMES[own[0]] && /^\d+$/.test(String(own[1]))) (want[own[0]] = want[own[0]] || new Set()).add(Number(own[1]));
	}
	const maps = {};
	for (const [e, ids] of Object.entries(want)) {
		try {
			const [rows] = await pool.query(NAMES[e], [[...ids]]);
			maps[e] = new Map(rows.map((x) => [String(x.id), x.name]));
		} catch (err) {
			logging.error(err);
		}
	}
	for (const r of data) {
		r.owner_name = (maps[r.owner_entity] && maps[r.owner_entity].get(String(r.owner_key))) || "";
		r.url = URLS[r.owner_entity] && /^\d+$/.test(String(r.owner_key)) ? URLS[r.owner_entity].replace("{id}", r.owner_key) : "";
	}
}

/* ─── Відкат ─── */

const httpErr = (status, message) => Object.assign(new Error(message), { status });

// Порівняння значень з бази і з JSON (дати з мікросекундами, десяткові числа)
const same = (a, b) => {
	if (a == null || b == null) return a == null && b == null;
	const sa = String(a).replace(/\.0+$/, "");
	const sb = String(b).replace(/\.0+$/, "");
	if (sa === sb) return true;
	const na = Number(a);
	const nb = Number(b);
	return Number.isFinite(na) && Number.isFinite(nb) && sa !== "" && sb !== "" && na === nb;
};
const dbVal = (v) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v);

/**
 * Відкат запису журналу: зміна (U) — старі значення полів; видалення (D) — запис відновлюється.
 * Якщо поле після цього змінювали ще раз — без force відмова (щоб не затерти пізнішу зміну).
 */
async function revert(id, force) {
	const [[r]] = await pool.query(`SELECT id, entity, entity_key, action, changes, reverted_by FROM ${T} WHERE id = ?`, [id]);
	if (!r) throw httpErr(404, "trail.e.not_found");
	if (r.reverted_by) throw httpErr(409, "trail.e.already");
	if (!TRACKED[r.entity]) throw httpErr(400, "trail.e.not_tracked");
	if (r.action !== "U" && r.action !== "D") throw httpErr(400, "trail.e.no_revert");
	const schema = await schemaOf(r.entity);
	const keyVals = String(r.entity_key).split(":");
	if (keyVals.length !== schema.pk.length) throw httpErr(400, "trail.e.no_revert");
	const known = new Set(schema.cols.map((c) => c.name));
	const ch = parse(r.changes) || {};
	const whereSql = schema.pk.map((k) => `${q(k)} = ?`).join(" AND ");
	const table = q(P + r.entity);

	return run("revert", async () => {
		const conn = await pool.getConnection();
		try {
			await conn.beginTransaction();
			if (r.action === "U") {
				const cols = Object.keys(ch).filter((c) => known.has(c) && Array.isArray(ch[c]) && ch[c][0] !== MASK);
				if (!cols.length) throw httpErr(400, "trail.e.no_revert");
				const [[cur]] = await conn.query(`SELECT ${cols.map(q).join(", ")} FROM ${table} WHERE ${whereSql} FOR UPDATE`, keyVals);
				if (!cur) throw httpErr(409, "trail.e.gone");
				const conflict = cols.filter((c) => !same(cur[c], ch[c][1]));
				if (conflict.length && !force) throw Object.assign(httpErr(409, "trail.e.conflict"), { fields: conflict });
				await conn.query(`UPDATE ${table} SET ${cols.map((c) => `${q(c)} = ?`).join(", ")} WHERE ${whereSql}`, [...cols.map((c) => dbVal(ch[c][0])), ...keyVals]);
			} else {
				const [[exists]] = await conn.query(`SELECT 1 AS x FROM ${table} WHERE ${whereSql}`, keyVals);
				if (exists) throw httpErr(409, "trail.e.exists");
				const cols = Object.keys(ch).filter((c) => known.has(c) && ch[c] !== MASK);
				await conn.query(`INSERT INTO ${table} (${cols.map(q).join(", ")}) VALUES (?)`, [cols.map((c) => dbVal(ch[c]))]);
			}
			const [[last]] = await conn.query(`SELECT MAX(id) AS id FROM ${T} WHERE entity = ? AND entity_key = ?`, [r.entity, r.entity_key]);
			await conn.query(`UPDATE ${T} SET reverted_by = ? WHERE id = ?`, [last && last.id > r.id ? last.id : r.id, r.id]);
			await conn.commit();
			return { ok: true };
		} catch (e) {
			await conn.rollback();
			if (e.code && !e.status) throw Object.assign(httpErr(409, "trail.e.db"), { detail: e.code });
			throw e;
		} finally {
			conn.release();
		}
	});
}

/* ─── Зрозумілий вигляд: назви полів і значень ─── */

const USER_COLS = new Set(["id_user", "id_owner", "id_manager", "id_assignee", "id_user_creator", "id_user_add", "id_user_edit", "id_user_deleted", "id_deleted_by", "locked_by", "id_user_published"]);
// Довідники: "таблиця.колонка" → запит назв мовою користувача
const REFS = {
	"orders.status": `SELECT id_status AS id, text AS name FROM \`${P}orders_status_lang\` WHERE id_lang = ? AND id_status IN (?)`,
	"deals.id_stage": `SELECT id_stage AS id, name FROM \`${P}deals_stage_lang\` WHERE id_lang = ? AND id_stage IN (?)`,
	"deals.id_stage_prev": `SELECT id_stage AS id, name FROM \`${P}deals_stage_lang\` WHERE id_lang = ? AND id_stage IN (?)`,
	"deals.id_pipeline": `SELECT id_pipeline AS id, name FROM \`${P}deals_pipeline_lang\` WHERE id_lang = ? AND id_pipeline IN (?)`,
	"leads.id_status": `SELECT id_status AS id, name FROM \`${P}leads_settings_status_lang\` WHERE id_lang = ? AND id_status IN (?)`,
	"leads.id_stage": `SELECT id_stage AS id, name FROM \`${P}leads_pipeline_stages_lang\` WHERE id_lang = ? AND id_stage IN (?)`,
	"leads.id_pipeline": `SELECT id_pipeline AS id, name FROM \`${P}leads_pipelines_lang\` WHERE id_lang = ? AND id_pipeline IN (?)`,
	"tasks.id_status": `SELECT id, name FROM \`${P}projects_statuses\` WHERE ? IS NOT NULL AND id IN (?)`,
	"tasks.id_parent": `SELECT t.id, CONCAT(p.code, '-', t.number, ' ', t.title) AS name FROM \`${P}tasks\` t LEFT JOIN \`${P}projects\` p ON p.id = t.id_project WHERE ? IS NOT NULL AND t.id IN (?)`,
	"tasks.id_department": `SELECT id, name FROM \`${P}company_departments\` WHERE ? IS NOT NULL AND id IN (?)`,
	"tasks.id_sprint": `SELECT id, name FROM \`${P}projects_sprints\` WHERE ? IS NOT NULL AND id IN (?)`,
	"tasks.id_release": `SELECT id, name FROM \`${P}projects_releases\` WHERE ? IS NOT NULL AND id IN (?)`,
	"tasks.id_epic": `SELECT t.id, CONCAT(p.code, '-', t.number, ' ', t.title) AS name FROM \`${P}tasks\` t LEFT JOIN \`${P}projects\` p ON p.id = t.id_project WHERE ? IS NOT NULL AND t.id IN (?)`,
	"projects_members.id_department": `SELECT id, name FROM \`${P}company_departments\` WHERE ? IS NOT NULL AND id IN (?)`,
};
// Значення з перекладів: "таблиця.колонка" → префікс ключа
const KEYS = {
	"support_tickets.status": "support.st.",
	"support_tickets.priority": "support.pr.",
	"projects.status": "projects.st.",
	"projects.priority": "projects.pr.",
	"projects_members.role": "projects.roles.",
	"projects_statuses.kind": "projects.kinds.",
	"tasks.type": "projects.ty.",
	"tasks.priority": "projects.pr.",
	"tasks_time.status": "projects.ts.",
	"projects.billing": "projects.bl.",
	"projects_sprints.status": "projects.sp.",
	"projects_releases.status": "projects.rs.",
};
// Назви полів проєктів і задач — з перекладів розділу
const PROJECT_FIELDS = {
	id_assignee: "assignee",
	id_department: "department",
	due_date: "due",
	estimate: "estimate",
	tags: "tags",
	type: "type",
	id_owner: "owner",
	date_start: "date_start",
	date_end: "date_end",
	body: "comments",
	text: "checklist",
	role: "role",
	kind: "kind",
	id_parent: "subtask_of",
	color: "color",
	wip_limit: "wip",
	minutes: "time",
	work_date: "work_date",
	note: "time_note",
	billable: "billable",
	bill_rate: "bill_rate",
	cost_rate: "cost_rate",
	billing: "billing",
	budget_amount: "budget_amount",
	budget_hours: "budget_hours",
	hourly_rate: "hourly_rate",
	retainer_hours: "retainer_hours",
	story_points: "story_points",
	id_sprint: "sprint",
	id_release: "release",
	id_epic: "epic",
	goal: "sprint_goal",
	capacity_hours: "capacity",
	notes: "release_notes",
	date_release: "release_date",
};

/**
 * Додає до кожного запису fields: [{ c, label, a, b }] (зміна) або [{ c, label, v }] (створення / видалення)
 * з назвами полів мовою користувача і назвами замість id (користувачі, статуси, етапи).
 * hide(entity, column) → true — поле не показується (наприклад собівартість без права на неї).
 */
async function describe(data, req, hide) {
	const idLang = (req.user && req.user.id_lang) || 1;
	const tr = (key) => {
		const v = req.__(key);
		return v && v !== key ? v : null;
	};
	const want = { user: new Set() };
	const refOf = (entity, c) => (USER_COLS.has(c) ? "user" : REFS[entity + "." + c] ? entity + "." + c : null);
	for (const r of data) {
		for (const [c, v] of Object.entries(r.changes || {})) {
			const ref = refOf(r.entity, c);
			if (!ref) continue;
			for (const x of r.action === "U" && Array.isArray(v) ? v : [v]) {
				const n = parseInt(x, 10);
				if (n > 0) (want[ref] = want[ref] || new Set()).add(n);
			}
		}
	}
	const maps = {};
	for (const [ref, ids] of Object.entries(want)) {
		if (!ids.size) continue;
		try {
			const [rows] =
				ref === "user"
					? await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE id IN (?)`, [[...ids]])
					: await pool.query(REFS[ref], [idLang, [...ids]]);
			maps[ref] = new Map(rows.map((x) => [String(x.id), x.name]));
		} catch (e) {
			logging.error(e);
		}
	}
	const show = (entity, c, v) => {
		if (v === null || v === undefined) return v;
		const ref = refOf(entity, c);
		if (ref && maps[ref] && maps[ref].has(String(v))) return maps[ref].get(String(v));
		const k = KEYS[entity + "." + c];
		if (k) return tr(k + v) || v;
		return v;
	};
	for (const r of data) {
		const fields = [];
		for (const [c, v] of Object.entries(r.changes || {})) {
			if (hide && hide(r.entity, c)) continue;
			const pf = (TRACKED[r.entity] || {}).group === "projects" && PROJECT_FIELDS[c];
			const label = (pf && tr("projects." + pf)) || tr("changes.f." + c) || c;
			if (r.action === "U" && Array.isArray(v)) fields.push({ c, label, a: show(r.entity, c, v[0]), b: show(r.entity, c, v[1]) });
			else fields.push({ c, label, v: show(r.entity, c, v) });
		}
		r.fields = fields;
		r.table_label = tr("changes.t." + r.entity) || r.entity;
		delete r.changes;
	}
	return data;
}

function status() {
	return { ...state };
}

module.exports = { TRACKED, GROUPS, SOURCES, applyContext, run, ensureTriggers, chain, verify, prune, list, describe, revert, status };
