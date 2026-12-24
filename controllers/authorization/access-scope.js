"use strict";

/**
 * Обмеження доступу за об'єктами і вимоги груп (ACCOUNTING-SPEC 30.2, 30.4).
 *
 *   users_organizations   — організації користувача (без записів — усі);
 *   users_money_accounts  — каси й рахунки грошей користувача (без записів — усі доступних організацій);
 *   users_warehouses      — склади користувача (без записів — усі);
 *   users_groups.require_tfa  — учасники групи працюють лише з увімкненою двофакторною автентифікацією;
 *   users_groups.require_orgs — учасник групи без призначених організацій не бачить жодної (зовнішній бухгалтер).
 *
 * У запиті: req.user.organizations | accounts | warehouses — масив id або null (без обмежень).
 * Фонові задачі без користувача обмежень не мають. Порожній доступ — [0]: жодного запису, а запити IN (?) лишаються коректними.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const KINDS = {
	accounts: { table: "users_money_accounts", col: "id_account", source: "money_accounts", error: "access.e.account" },
	warehouses: { table: "users_warehouses", col: "id_warehouse", source: "products_warehouses", error: "access.e.warehouse" },
};
const NONE = [0];

const httpErr = (status, message) => Object.assign(new Error(message), { status });

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			for (const k of Object.values(KINDS))
				await pool.query(`CREATE TABLE IF NOT EXISTS \`${P}${k.table}\` (
				  id_user INT UNSIGNED NOT NULL,
				  ${k.col} INT UNSIGNED NOT NULL,
				  PRIMARY KEY (id_user, ${k.col}),
				  KEY idx_object (${k.col}),
				  CONSTRAINT \`${P}fk_${k.table}_user\` FOREIGN KEY (id_user) REFERENCES \`${P}users\` (id) ON DELETE CASCADE
				) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Обмеження користувача: ${k.col}'`);
			const [cols] = await pool.query("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('require_tfa', 'require_orgs')", [`${P}users_groups`]);
			const have = new Set(cols.map((c) => c.name));
			for (const [name, comment] of [["require_tfa", "Обов''язкова 2FA для учасників"], ["require_orgs", "Без призначених організацій доступу немає"]]) {
				if (have.has(name)) continue;
				// Кілька процесів стартують разом: колонку вже міг додати інший
				await pool.query(`ALTER TABLE \`${P}users_groups\` ADD COLUMN ${name} TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '${comment}'`).catch((e) => {
					if (e.code !== "ER_DUP_FIELDNAME") throw e;
				});
			}
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

// До першого запуску ready() таблиць і колонок ще немає — це "без обмежень", решта помилок не приховується
const absent = (e) => e && (e.code === "ER_NO_SUCH_TABLE" || e.code === "ER_BAD_FIELD_ERROR");
async function rowsOf(sql, params) {
	try {
		return (await pool.query(sql, params))[0];
	} catch (e) {
		if (absent(e)) return [];
		throw e;
	}
}

/** Обмеження користувача: { organizations, accounts, warehouses, require_tfa } */
async function load(idUser) {
	const [flags, orgs, accounts, warehouses] = await Promise.all([
		rowsOf(`SELECT MAX(g.require_tfa) AS tfa, MAX(g.require_orgs) AS orgs FROM \`${P}users_to_groups\` u JOIN \`${P}users_groups\` g ON g.id = u.id_group WHERE u.id_user = ?`, [idUser]),
		rowsOf(`SELECT id_organization AS id FROM \`${P}users_organizations\` WHERE id_user = ?`, [idUser]),
		rowsOf(`SELECT id_account AS id FROM \`${P}users_money_accounts\` WHERE id_user = ?`, [idUser]),
		rowsOf(`SELECT id_warehouse AS id FROM \`${P}users_warehouses\` WHERE id_user = ?`, [idUser]),
	]);
	return compose(flags[0], orgs, accounts, warehouses);
}
/** Чиста частина load: рядки бази → обмеження */
function compose(flags, orgs, accounts, warehouses) {
	const ids = (rows) => (rows.length ? rows.map((r) => Number(r.id)) : null);
	const f = flags || {};
	return { organizations: ids(orgs) || (Number(f.orgs) === 1 ? NONE.slice() : null), accounts: ids(accounts), warehouses: ids(warehouses), require_tfa: Number(f.tfa) === 1 };
}

/* ═══ Перевірки в контролерах ═══ */
/** Дозволені id або null; req — запит чи { user } фонової задачі від імені користувача */
const allowed = (req, kind) => {
	const a = req && req.user ? req.user[kind] : null;
	return Array.isArray(a) ? a.map(Number) : null;
};
/** Умова для запиту: " AND (a IN (?) OR b IN (?))". Досить збігу однієї з колонок (рахунок списання або зарахування) */
function clause(req, kind, ...cols) {
	const a = allowed(req, kind);
	if (!a) return { sql: "", params: [] };
	const list = a.length ? a : NONE;
	return { sql: ` AND (${cols.map((c) => `${c} IN (?)`).join(" OR ")})`, params: cols.map(() => list) };
}
const has = (req, kind, id) => {
	const a = allowed(req, kind);
	return !a || a.includes(Number(id));
};
/** 403, якщо жоден з об'єктів недоступний */
function assert(req, kind, ...ids) {
	if (!ids.some((id) => has(req, kind, id))) throw httpErr(403, KINDS[kind].error);
}
const filter = (req, kind, rows, get = (r) => r.id) => rows.filter((r) => has(req, kind, get(r)));

/* ═══ Призначення користувачу ═══ */
async function get(idUser) {
	await ready();
	const out = {};
	for (const [kind, k] of Object.entries(KINDS)) out[kind] = (await pool.query(`SELECT ${k.col} AS id FROM \`${P}${k.table}\` WHERE id_user = ?`, [idUser]))[0].map((r) => Number(r.id));
	return out;
}
/** Замінити перелік; порожній — без обмежень. Після запису кеш прав користувача скидається */
async function set(idUser, kind, ids) {
	await ready();
	const k = KINDS[kind];
	const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 1000);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		// Невідомі id — помилка, а не тихе "без обмежень"
		if (list.length) {
			const [[n]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${P}${k.source}\` WHERE id IN (?)`, [list]);
			if (Number(n.n) !== list.length) throw httpErr(400, "access.e.unknown");
		}
		await conn.query(`DELETE FROM \`${P}${k.table}\` WHERE id_user = ?`, [idUser]);
		if (list.length) await conn.query(`INSERT INTO \`${P}${k.table}\` (id_user, ${k.col}) VALUES ?`, [list.map((x) => [idUser, x])]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	require("./authorization").invalidatePermissions(idUser);
	return list;
}
/** Що можна призначити: каси й рахунки (без підзвітних — вони належать працівникам), склади */
async function options(req) {
	await ready();
	const { orgs, params } = Array.isArray(req.user.organizations) ? { orgs: " AND a.id_organization IN (?)", params: [req.user.organizations.length ? req.user.organizations : NONE] } : { orgs: "", params: [] };
	const accounts = await rowsOf(`SELECT a.id, a.name, a.currency, a.type, o.name_short AS organization FROM \`${P}money_accounts\` a JOIN \`${P}organizations\` o ON o.id = a.id_organization WHERE a.active = 1 AND a.type <> 'imprest'${orgs} ORDER BY o.is_default DESC, o.name_short, a.type, a.sort_order, a.name`, params);
	const warehouses = await rowsOf(`SELECT id, code, name FROM \`${P}products_warehouses\` WHERE deleted_at IS NULL ORDER BY priority, sort_order, id`, []);
	return { accounts: accounts.map((a) => ({ ...a, id: Number(a.id) })), warehouses: warehouses.map((w) => ({ ...w, id: Number(w.id) })) };
}

module.exports = { KINDS, ready, load, compose, allowed, clause, has, assert, filter, get, set, options };
