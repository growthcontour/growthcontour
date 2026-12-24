"use strict";

/**
 * Облікові книги, фінансові роки, періоди і дата заборони редагування (етап L3 облікового ядра).
 *
 *   <prefix>accounting_ledgers       — книга організації: code, назва, план рахунків, валюта, основна (одна на організацію)
 *   <prefix>accounting_fiscal_years  — фінансовий рік організації: code, початок / кінець (з місяця початку року організації),
 *                                      status open / closed (закриття року — етап L11)
 *   <prefix>accounting_periods       — місяці року: num, початок / кінець, status:
 *                                        open        — проводять усі з правом;
 *                                        soft_closed — проводять лише ті, хто має право edit на accounting.periods;
 *                                        closed      — ніхто; відкрити знову — право на дію "reopen" (controllers/authorization/actions.js).
 *   <prefix>accounting_locks         — дата заборони організації: lock_date_users (до неї включно — лише право edit),
 *                                      lock_date_all (до неї включно — ніхто)
 *   <prefix>accounting_locks_personal — особиста дата заборони користувача або групи (scope user / group): замінює
 *                                      lock_date_users для них, діє й на тих, хто має право edit; без дати — виняток
 *                                      із lock_date_users. Правило користувача сильніше за правило групи; з кількох груп —
 *                                      найпізніша дата. Загальна дата lock_date_all діє на всіх завжди
 *
 * Для журналу та документів (L4+):
 *   await periods.check(req, idOrganization, "2026-03-15")  → { ok, reason, id_period }  (reason: no_period, closed,
 *     soft_closed, locked_all, locked_users, locked_personal)
 *   await periods.assertOpen(req, idOrganization, date)     — те саме з помилкою 400
 *   periods.primaryLedger(idOrganization)
 *
 * Право accounting.periods: view — перегляд; add — нові роки й книги; edit — статуси періодів, дата заборони,
 * книги, нумерація; delete — видалити рік без проводок. Відкрити закритий період — право на дію "reopen".
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const actions = require("../authorization/actions");

const P = config.get("configDatabase").prefix;
const T = {
	led: `\`${P}accounting_ledgers\``,
	fy: `\`${P}accounting_fiscal_years\``,
	per: `\`${P}accounting_periods\``,
	lock: `\`${P}accounting_locks\``,
	lp: `\`${P}accounting_locks_personal\``,
	org: `\`${P}organizations\``,
	ch: `\`${P}accounting_charts\``,
};
const STATUSES = ["open", "soft_closed", "closed"];
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const LEDGER_CODE_RE = /^[a-z][a-z0-9_]{0,31}$/;

/* ═══ Права ═══ */
const PAGE = "accounting.periods";
const PAGE_NAMES = { en: "Ledgers and periods", uk: "Книги і періоди", de: "Bücher und Perioden", es: "Libros y periodos", fr: "Livres et périodes", it: "Libri e periodi", pl: "Księgi i okresy", nl: "Boeken en perioden", pt: "Livros e períodos", ja: "帳簿と会計期間", ko: "장부와 회계기간", zh: "账簿与会计期间" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./params").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 3)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "periods.e.forbidden");
}
const canDo = (req, action) => {
	try {
		return !!req && require("../authorization/authorization").hasPermission(req, PAGE, action);
	} catch (e) {
		return false;
	}
};
async function getOrg(idOrg) {
	const [[o]] = await pool.query(`SELECT id, name_short, base_currency, fiscal_year_start, id_accounting_chart FROM ${T.org} WHERE id = ?`, [Number(idOrg) || 0]);
	if (!o) throw httpErr(404, "periods.e.organization");
	return o;
}

/* ═══ Дати ═══ */
function addMonths(d, n) {
	const t = new Date(d + "T00:00:00Z");
	return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n, 1)).toISOString().slice(0, 10);
}
const minusDay = (d) => {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() - 1);
	return t.toISOString().slice(0, 10);
};

/* ═══ Стан організації ═══ */
async function state(req, idOrg) {
	await ready();
	assertOrg(req, idOrg);
	const o = await getOrg(idOrg);
	const [years] = await pool.query(`SELECT * FROM ${T.fy} WHERE id_organization = ? ORDER BY date_start DESC`, [o.id]);
	const [pers] = await pool.query(`SELECT * FROM ${T.per} WHERE id_organization = ? ORDER BY date_start`, [o.id]);
	const [[lock]] = await pool.query(`SELECT l.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.lock} l LEFT JOIN \`${P}users\` u ON u.id = l.id_user WHERE l.id_organization = ?`, [o.id]);
	const [ledgers] = await pool.query(`SELECT l.*, c.name AS chart, c.names AS chart_names FROM ${T.led} l LEFT JOIN ${T.ch} c ON c.id = l.id_chart WHERE l.id_organization = ? ORDER BY l.is_primary DESC, l.name`, [o.id]);
	const lang = (req && typeof req.getLocale === "function" && req.getLocale()) || "en";
	const chartName = (r) => {
		let n = r.chart_names;
		if (typeof n === "string")
			try {
				n = JSON.parse(n);
			} catch (e) {
				n = null;
			}
		return (n && (n[lang] || n.en)) || r.chart || null;
	};
	return {
		organization: { id: Number(o.id), name: o.name_short, base_currency: o.base_currency, fiscal_year_start: Number(o.fiscal_year_start) || 1, id_chart: o.id_accounting_chart ? Number(o.id_accounting_chart) : null },
		years: years.map((y) => ({
			id: Number(y.id),
			code: y.code,
			date_start: ymd(y.date_start),
			date_end: ymd(y.date_end),
			status: y.status,
			periods: pers.filter((p) => Number(p.id_fiscal_year) === Number(y.id)).map((p) => ({ id: Number(p.id), num: p.num, date_start: ymd(p.date_start), date_end: ymd(p.date_end), status: p.status })),
		})),
		lock: { lock_date_users: lock ? ymd(lock.lock_date_users) : null, lock_date_all: lock ? ymd(lock.lock_date_all) : null, user: lock ? lock.user : null, date_edit: lock ? lock.date_edit : null },
		ledgers: ledgers.map((l) => ({ id: Number(l.id), code: l.code, name: l.name, id_chart: l.id_chart ? Number(l.id_chart) : null, chart: chartName(l), currency: l.currency, is_primary: !!l.is_primary, active: !!l.active, note: l.note || "" })),
	};
}

/* ═══ Фінансові роки ═══ */
/** Створити рік, що починається в році startYear з місяця початку фінансового року організації; 12 місячних періодів */
async function createYear(req, idOrg, startYear) {
	await ready();
	assertOrg(req, idOrg);
	const o = await getOrg(idOrg);
	const y = parseInt(startYear, 10);
	if (!(y >= 1990 && y <= 2200)) throw httpErr(400, "periods.e.year");
	const m = Math.min(12, Math.max(1, Number(o.fiscal_year_start) || 1));
	const start = `${y}-${String(m).padStart(2, "0")}-01`;
	const end = minusDay(addMonths(start, 12));
	const code = m === 1 ? String(y) : `${y}/${y + 1}`;
	const [[overlap]] = await pool.query(`SELECT code FROM ${T.fy} WHERE id_organization = ? AND date_start <= ? AND date_end >= ?`, [o.id, end, start]);
	if (overlap) throw httpErr(409, "periods.e.year_overlap", { code: overlap.code });
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [r] = await conn.query(`INSERT INTO ${T.fy} (id_organization, code, date_start, date_end, status, date_add) VALUES (?, ?, ?, ?, 'open', NOW())`, [o.id, code, start, end]);
		for (let i = 0; i < 12; i++) {
			const ps = addMonths(start, i);
			await conn.query(`INSERT INTO ${T.per} (id_fiscal_year, id_organization, num, date_start, date_end, status, date_edit) VALUES (?, ?, ?, ?, ?, 'open', NOW())`, [r.insertId, o.id, i + 1, ps, minusDay(addMonths(ps, 1))]);
		}
		await conn.commit();
		return { id: Number(r.insertId), code };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Видалити рік — лише якщо всі періоди відкриті (проводки перевірятиме журнал L4 через хук hasEntries) */
let hasEntries = async () => false;
const setEntriesCheck = (fn) => (hasEntries = fn);
async function removeYear(req, id) {
	const [[y]] = await pool.query(`SELECT * FROM ${T.fy} WHERE id = ?`, [Number(id)]);
	if (!y) throw httpErr(404, "periods.e.not_found");
	assertOrg(req, y.id_organization);
	const [[closed]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.per} WHERE id_fiscal_year = ? AND status <> 'open'`, [y.id]);
	if (Number(closed.n)) throw httpErr(400, "periods.e.year_closed");
	if (await hasEntries(Number(y.id_organization), ymd(y.date_start), ymd(y.date_end))) throw httpErr(400, "periods.e.year_used");
	await pool.query(`DELETE FROM ${T.fy} WHERE id = ?`, [y.id]);
	return {};
}

/** Статус періоду. Закрити можна лише якщо всі попередні періоди організації закриті так само або сильніше */
const RANK = { open: 0, soft_closed: 1, closed: 2 };
async function setStatus(req, id, status) {
	if (!STATUSES.includes(status)) throw httpErr(400, "periods.e.status");
	const [[p]] = await pool.query(`SELECT * FROM ${T.per} WHERE id = ?`, [Number(id)]);
	if (!p) throw httpErr(404, "periods.e.not_found");
	assertOrg(req, p.id_organization);
	if (p.status === status) return { status };
	// Відкрити закритий — лише з правом на дію "Відкриття закритого періоду"
	if (p.status === "closed" && !actions.can(req, "reopen")) throw httpErr(403, "periods.e.reopen_right");
	if (RANK[status] > RANK[p.status]) {
		const [[prev]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.per} WHERE id_organization = ? AND date_start < ? AND status IN (?)`, [
			p.id_organization,
			p.date_start,
			STATUSES.filter((s) => RANK[s] < RANK[status]),
		]);
		if (Number(prev.n)) throw httpErr(400, "periods.e.previous_open");
	} else {
		const [[nextClosed]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.per} WHERE id_organization = ? AND date_start > ? AND status IN (?)`, [
			p.id_organization,
			p.date_start,
			STATUSES.filter((s) => RANK[s] > RANK[status]),
		]);
		if (Number(nextClosed.n)) throw httpErr(400, "periods.e.next_closed");
	}
	await pool.query(`UPDATE ${T.per} SET status = ?, id_user = ?, date_edit = NOW() WHERE id = ?`, [status, Number(req.user.userId || req.user.id) || null, p.id]);
	return { status, from: p.status };
}

/* ═══ Дата заборони ═══ */
async function saveLock(req, idOrg, b) {
	assertOrg(req, idOrg);
	await getOrg(idOrg);
	const users = b.lock_date_users ? String(b.lock_date_users) : null;
	const all = b.lock_date_all ? String(b.lock_date_all) : null;
	if ((users && !isDate(users)) || (all && !isDate(all))) throw httpErr(400, "periods.e.date");
	if (users && all && all > users) throw httpErr(400, "periods.e.lock_order");
	const [[cur]] = await pool.query(`SELECT lock_date_all FROM ${T.lock} WHERE id_organization = ?`, [Number(idOrg)]);
	// Зсунути жорстку дату назад — те саме право, що й відкрити закритий період
	if (cur && cur.lock_date_all && (!all || all < ymd(cur.lock_date_all)) && !actions.can(req, "reopen")) throw httpErr(403, "periods.e.lock_back");
	await pool.query(
		`INSERT INTO ${T.lock} (id_organization, lock_date_users, lock_date_all, id_user, date_edit) VALUES (?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE lock_date_users = VALUES(lock_date_users), lock_date_all = VALUES(lock_date_all), id_user = VALUES(id_user), date_edit = NOW()`,
		[Number(idOrg), users, all, Number(req.user.userId || req.user.id) || null]
	);
	return { lock_date_users: users, lock_date_all: all };
}

/** Діюче особисте правило: { date } або null. rows: [{ scope, lock_date }] користувача і його груп (чиста функція) */
function effectiveLock(rows) {
	const own = rows.find((r) => r.scope === "user");
	if (own) return { date: ymd(own.lock_date), scope: "user" };
	const groups = rows.filter((r) => r.scope === "group");
	if (!groups.length) return null;
	const dates = groups.map((r) => ymd(r.lock_date)).filter(Boolean).sort();
	return { date: dates.length ? dates[dates.length - 1] : null, scope: "group" };
}
async function personalLock(req, idOrg) {
	const idUser = req && req.user ? Number(req.user.userId || req.user.id) || null : null;
	if (!idUser) return null;
	const [rows] = await pool.query(
		`SELECT scope, lock_date FROM ${T.lp} WHERE id_organization = ? AND ((scope = 'user' AND id_scope = ?) OR (scope = 'group' AND id_scope IN (SELECT id_group FROM \`${P}users_to_groups\` WHERE id_user = ?)))`,
		[Number(idOrg), idUser, idUser]
	);
	return effectiveLock(rows);
}
/** Особисті правила організації і список користувачів та груп для вибору */
async function personalLocks(req, idOrg) {
	await ready();
	assertOrg(req, idOrg);
	const [rows] = await pool.query(
		`SELECT l.*, IF(l.scope = 'user', NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), (SELECT gl.name FROM \`${P}users_groups_lang\` gl JOIN \`${P}languages\` ln ON ln.id = gl.id_lang WHERE gl.id_group = l.id_scope ORDER BY (ln.iso = ?) DESC LIMIT 1)) AS name, NULLIF(TRIM(CONCAT_WS(' ', a.first_name, a.last_name)), '') AS author
		   FROM ${T.lp} l LEFT JOIN \`${P}users\` u ON l.scope = 'user' AND u.id = l.id_scope
		   LEFT JOIN \`${P}users\` a ON a.id = l.id_user WHERE l.id_organization = ? ORDER BY l.scope, name`,
		[(req && typeof req.getLocale === "function" && req.getLocale()) || "en", Number(idOrg)]
	);
	return { rows: rows.map((r) => ({ id: Number(r.id), scope: r.scope, id_scope: Number(r.id_scope), name: r.name || `#${r.id_scope}`, lock_date: ymd(r.lock_date), note: r.note || "", author: r.author || "", date_edit: r.date_edit })) };
}
async function savePersonalLock(req, idOrg, b) {
	await ready();
	assertOrg(req, idOrg);
	await getOrg(idOrg);
	if (!["user", "group"].includes(b.scope)) throw httpErr(400, "periods.e.scope");
	const date = b.lock_date ? String(b.lock_date) : null;
	if (date && !isDate(date)) throw httpErr(400, "periods.e.date");
	const [[x]] = await pool.query(`SELECT id FROM \`${P}${b.scope === "user" ? "users" : "users_groups"}\` WHERE id = ?`, [Number(b.id_scope)]);
	if (!x) throw httpErr(400, "periods.e.scope");
	await pool.query(
		`INSERT INTO ${T.lp} (id_organization, scope, id_scope, lock_date, note, id_user, date_edit) VALUES (?, ?, ?, ?, ?, ?, NOW())
		 ON DUPLICATE KEY UPDATE lock_date = VALUES(lock_date), note = VALUES(note), id_user = VALUES(id_user), date_edit = NOW()`,
		[Number(idOrg), b.scope, Number(b.id_scope), date, String(b.note || "").trim().slice(0, 500) || null, Number(req.user.userId || req.user.id) || null]
	);
	return personalLocks(req, idOrg);
}
async function removePersonalLock(req, id) {
	const [[r]] = await pool.query(`SELECT id, id_organization FROM ${T.lp} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "periods.e.not_found");
	assertOrg(req, r.id_organization);
	await pool.query(`DELETE FROM ${T.lp} WHERE id = ?`, [r.id]);
	return personalLocks(req, r.id_organization);
}

/** Чи можна змінювати облік організації на дату (для журналу L4 і документів) */
async function check(req, idOrg, date) {
	if (!isDate(date)) return { ok: false, reason: "date" };
	const [[lock]] = await pool.query(`SELECT lock_date_users, lock_date_all FROM ${T.lock} WHERE id_organization = ?`, [Number(idOrg)]);
	const privileged = canDo(req, "edit");
	if (lock && lock.lock_date_all && date <= ymd(lock.lock_date_all)) return { ok: false, reason: "locked_all", date: ymd(lock.lock_date_all) };
	const own = await personalLock(req, idOrg);
	if (own && own.date && date <= own.date) return { ok: false, reason: "locked_personal", date: own.date };
	if (!own && lock && lock.lock_date_users && date <= ymd(lock.lock_date_users) && !privileged) return { ok: false, reason: "locked_users", date: ymd(lock.lock_date_users) };
	const [[p]] = await pool.query(`SELECT id, status FROM ${T.per} WHERE id_organization = ? AND date_start <= ? AND date_end >= ?`, [Number(idOrg), date, date]);
	if (!p) return { ok: false, reason: "no_period" };
	if (p.status === "closed") return { ok: false, reason: "closed", id_period: Number(p.id) };
	if (p.status === "soft_closed" && !privileged) return { ok: false, reason: "soft_closed", id_period: Number(p.id) };
	return { ok: true, id_period: Number(p.id) };
}
async function assertOpen(req, idOrg, date) {
	const r = await check(req, idOrg, date);
	if (!r.ok) throw httpErr(400, `periods.e.check.${r.reason}`, { date: r.date || date });
	return r;
}

/* ═══ Книги ═══ */
async function saveLedger(req, id, b) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "periods.e.name");
	const currency = String(b.currency || "").trim().toUpperCase();
	if (!/^[A-Z]{3}$/.test(currency)) throw httpErr(400, "periods.e.currency");
	const idChart = Number(b.id_chart) || null;
	if (idChart) {
		const [[c]] = await pool.query(`SELECT id FROM ${T.ch} WHERE id = ?`, [idChart]);
		if (!c) throw httpErr(400, "periods.e.chart");
	}
	let idOrg;
	if (id) {
		const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(id)]);
		if (!l) throw httpErr(404, "periods.e.not_found");
		idOrg = Number(l.id_organization);
		assertOrg(req, idOrg);
		await pool.query(`UPDATE ${T.led} SET name = ?, id_chart = ?, currency = ?, active = ?, note = ?, date_edit = NOW() WHERE id = ?`, [
			name,
			idChart,
			currency,
			b.active === false ? 0 : 1,
			String(b.note || "").trim().slice(0, 500) || null,
			l.id,
		]);
	} else {
		idOrg = Number(b.id_organization);
		assertOrg(req, idOrg);
		await getOrg(idOrg);
		const code = String(b.code || "").trim().toLowerCase();
		if (!LEDGER_CODE_RE.test(code)) throw httpErr(400, "periods.e.ledger_code");
		const [[dup]] = await pool.query(`SELECT id FROM ${T.led} WHERE id_organization = ? AND code = ?`, [idOrg, code]);
		if (dup) throw httpErr(409, "periods.e.ledger_duplicate");
		const [[any]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.led} WHERE id_organization = ?`, [idOrg]);
		const [r] = await pool.query(
			`INSERT INTO ${T.led} (id_organization, code, name, id_chart, currency, is_primary, active, note, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NOW(), NOW())`,
			[idOrg, code, name, idChart, currency, Number(any.n) ? 0 : 1, String(b.note || "").trim().slice(0, 500) || null]
		);
		id = r.insertId;
	}
	if (b.is_primary) {
		await pool.query(`UPDATE ${T.led} SET is_primary = (id = ?) WHERE id_organization = ?`, [Number(id), idOrg]);
		const [[l]] = await pool.query(`SELECT id_chart FROM ${T.led} WHERE id = ?`, [Number(id)]);
		// Робочий план організації = план основної книги
		if (l.id_chart) await pool.query(`UPDATE ${T.org} SET id_accounting_chart = ? WHERE id = ?`, [l.id_chart, idOrg]);
	}
	return { id: Number(id) };
}
async function removeLedger(req, id) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id = ?`, [Number(id)]);
	if (!l) throw httpErr(404, "periods.e.not_found");
	assertOrg(req, l.id_organization);
	if (l.is_primary) throw httpErr(400, "periods.e.ledger_primary");
	if (await hasEntries(Number(l.id_organization), null, null, Number(l.id))) throw httpErr(400, "periods.e.ledger_used");
	await pool.query(`DELETE FROM ${T.led} WHERE id = ?`, [l.id]);
	return {};
}
async function primaryLedger(idOrg) {
	const [[l]] = await pool.query(`SELECT * FROM ${T.led} WHERE id_organization = ? AND is_primary = 1 AND active = 1`, [Number(idOrg)]);
	return l || null;
}

module.exports = { STATUSES, ready, state, createYear, removeYear, setStatus, saveLock, personalLocks, savePersonalLock, removePersonalLock, effectiveLock, check, assertOpen, saveLedger, removeLedger, primaryLedger, setEntriesCheck };
