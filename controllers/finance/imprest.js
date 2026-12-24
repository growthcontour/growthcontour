"use strict";

/**
 * Підзвітні кошти (етап F7 обліку).
 *
 * Гроші під звітом — рахунок грошей типу "imprest" (money_accounts), прив'язаний до працівника (id_user), окремий для
 * кожної організації й валюти; створюється автоматично при першій видачі. Залишок рахунку = скільки працівник ще винен
 * звітом або поверненням (від'ємний — перевитрата, компанія винна працівнику).
 *
 *   Видача під звіт  — переміщення з каси / банку на рахунок працівника (перевірка ліміту).
 *   Авансовий звіт   — <prefix>imprest_reports + рядки (дата, стаття, сума, опис, постачальник, номер і фото чека):
 *                      чернетка → подано → затверджено (кожен рядок стає видачею з рахунку працівника за статтею;
 *                      оплата постачальнику потрапляє у взаєморозрахунки) або повернуто на доопрацювання з причиною.
 *                      Затвердження можна скасувати — операції анулюються, звіт знову "подано".
 *   Повернення залишку / відшкодування перевитрати — переміщення між рахунком працівника і касою / банком.
 *
 * Строк звітування — налаштування report_days (типово 7 днів від видачі); прострочене рахується FIFO
 * (звіти й повернення закривають найстаріші видачі). Щодня — нагадування працівнику про прострочений звіт.
 * Ліміт — найбільший залишок під звітом: на рахунку працівника або загальний з налаштувань.
 *
 * Права: finance.imprest — view (усі працівники), add (видача, звіти за інших), edit (затвердження, повернення),
 * delete (видалити чернетку чужого звіту). Працівник без права бачить і веде лише власні звіти.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const scope = require("../authorization/access-scope");
const { pipeline } = require("stream/promises");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { r: `\`${P}imprest_reports\``, l: `\`${P}imprest_report_lines\``, acc: `\`${P}money_accounts\``, ops: `\`${P}money_operations\``, set: `\`${P}finance_settings\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const STORAGE = path.join(__dirname, "..", "..", "storage", "imprest");
const TMP = path.join(STORAGE, "tmp");
const MAX_SIZE = 10 * 1024 * 1024;
const SAFE_NAME = /^[a-f0-9]{32}(\.[a-z0-9]{1,8})?$/;
const ensureDirs = () => fsp.mkdir(TMP, { recursive: true, mode: 0o750 });

/* ═══ Право ═══ */
const PAGE = "finance.imprest";
const PAGE_NAMES = { en: "Imprest (advances to employees)", uk: "Підзвітні кошти", de: "Vorschüsse an Mitarbeiter", es: "Anticipos a empleados", fr: "Avances aux salariés", it: "Anticipi ai dipendenti", pl: "Zaliczki dla pracowników", nl: "Voorschotten aan medewerkers", pt: "Adiantamentos a colaboradores", ja: "仮払金", ko: "가지급금", zh: "员工备用金" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 6)`, [PAGE, parent ? parent.id : null]);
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

const auth = () => require("../authorization/authorization");
const can = (req, action = "view") => auth().hasPermission(req, PAGE, action);
const me = (req) => Number(req.user.userId || req.user.id);
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "imprest.e.forbidden");
}

/* ═══ Налаштування ═══ */
let settingsCache = null;
async function getSettings() {
	if (settingsCache && Date.now() - settingsCache.at < 60000) return settingsCache.v;
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'imprest'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	const out = { report_days: Number.isInteger(v.report_days) && v.report_days >= 0 && v.report_days <= 365 ? v.report_days : 7, limit: v.limit ? String(v.limit) : null };
	settingsCache = { at: Date.now(), v: out };
	return out;
}
async function saveSettings(b, idUser) {
	let limit = null;
	if (b.limit !== null && b.limit !== undefined && b.limit !== "") {
		try {
			limit = money.D(b.limit);
			if (limit.sign() < 0) throw new Error();
		} catch (e) {
			throw httpErr(400, "imprest.e.amount");
		}
	}
	const v = { report_days: Math.max(0, Math.min(365, parseInt(b.report_days, 10) || 0)), limit: limit ? limit.toString() : null };
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('imprest', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), idUser || null]);
	settingsCache = null;
	return v;
}

function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const addDays = (d, n) => {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + (Number(n) || 0));
	return t.toISOString().slice(0, 10);
};

/* ═══ Рахунки працівників ═══ */

/** Рахунок "під звітом" працівника в організації й валюті; створює, якщо немає */
async function ensureAccount(conn, idOrg, idUser, currency) {
	const [[a]] = await conn.query(`SELECT id FROM ${T.acc} WHERE type = 'imprest' AND id_organization = ? AND id_user = ? AND currency = ? AND active = 1 ORDER BY id LIMIT 1`, [idOrg, idUser, currency]);
	if (a) return a.id;
	const [[u]] = await conn.query(`SELECT NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` WHERE id = ?`, [idUser]);
	if (!u) throw httpErr(400, "imprest.e.employee");
	const [r] = await conn.query(
		`INSERT INTO ${T.acc} (id_organization, type, name, currency, id_user, opening_balance, is_default, active, sort_order, date_add, date_edit) VALUES (?, 'imprest', ?, ?, ?, 0, 0, 1, 900, NOW(), NOW())`,
		[idOrg, tSys("imprest.account_name", { name: u.name || u.email }).slice(0, 255), currency, idUser]
	);
	return r.insertId;
}

/** Стан рахунку працівника: залишок, прострочене (FIFO: видачі − витрати й повернення), строк */
async function stateOf(a, reportDays, asOf = today()) {
	const [rows] = await pool.query(
		`SELECT DATE_FORMAT(op_date, '%Y-%m-%d') AS doc_date, CASE WHEN id_account_to = ? THEN amount_to ELSE -amount END AS amount
		   FROM ${T.ops} WHERE status = 'posted' AND (id_account = ? OR id_account_to = ?) ORDER BY op_date, id`,
		[a.id, a.id, a.id]
	);
	const withDue = rows.map((r) => ({ ...r, due_date: addDays(r.doc_date, reportDays) }));
	const s = require("./settlements").allocate(withDue, 1, asOf);
	const opening = money.D(a.opening_balance || 0);
	return { balance: s.balance.plus(opening), overdue: s.overdue, oldest_due: s.oldest_due, next_due: s.open.length ? s.open.map((x) => x.row.due_date).sort()[0] : null };
}

async function employees(req) {
	await ready();
	const s = await getSettings();
	const where = ["a.type = 'imprest'"];
	const params = [];
	if (!can(req)) (where.push("a.id_user = ?"), params.push(me(req)));
	const a = allowedOf(req);
	if (a) where.push(a.length ? `a.id_organization IN (${a.map(Number).join(",")})` : "1 = 0");
	const [accs] = await pool.query(
		`SELECT a.id, a.id_organization, a.name, a.currency, a.id_user, a.active, a.opening_balance, a.imprest_limit, o.name_short AS organization,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS employee,
		        (SELECT COUNT(*) FROM ${T.r} r WHERE r.id_account = a.id AND r.status = 'submitted') AS to_approve,
		        (SELECT COUNT(*) FROM ${T.r} r WHERE r.id_account = a.id AND r.status IN ('draft', 'rejected')) AS drafts
		   FROM ${T.acc} a JOIN \`${P}organizations\` o ON o.id = a.id_organization LEFT JOIN \`${P}users\` u ON u.id = a.id_user
		  WHERE ${where.join(" AND ")} ORDER BY a.active DESC, employee, a.currency`,
		params
	);
	const out = [];
	for (const x of accs) {
		const st = await stateOf(x, s.report_days);
		const dp = money.decimalsOf(x.currency);
		const limit = x.imprest_limit !== null ? money.D(x.imprest_limit) : s.limit ? money.D(s.limit) : null;
		if (!x.active && st.balance.isZero()) continue;
		out.push({
			id: Number(x.id),
			id_organization: Number(x.id_organization),
			organization: x.organization,
			name: x.name,
			currency: x.currency,
			id_user: x.id_user,
			employee: x.employee,
			balance: st.balance.toFixed(dp),
			overdue: st.overdue.toFixed(dp),
			oldest_due: st.oldest_due,
			next_due: st.next_due,
			limit: limit ? limit.toFixed(dp) : null,
			account_limit: x.imprest_limit === null ? null : money.D(x.imprest_limit).toFixed(dp),
			to_approve: Number(x.to_approve),
			drafts: Number(x.drafts),
		});
	}
	return { rows: out, settings: s };
}

async function setLimit(req, idAccount, limit) {
	const [[a]] = await pool.query(`SELECT id, id_organization FROM ${T.acc} WHERE id = ? AND type = 'imprest'`, [idAccount]);
	if (!a) throw httpErr(404, "imprest.e.not_found");
	assertOrg(req, a.id_organization);
	let v = null;
	if (limit !== null && limit !== undefined && limit !== "") {
		try {
			v = money.D(limit);
			if (v.sign() < 0) throw new Error();
		} catch (e) {
			throw httpErr(400, "imprest.e.amount");
		}
	}
	await pool.query(`UPDATE ${T.acc} SET imprest_limit = ?, date_edit = NOW() WHERE id = ?`, [v ? v.toFixed(4) : null, a.id]);
	return { ok: true };
}

/* ═══ Видача, повернення, відшкодування ═══ */
async function transfer(req, conn, { from, to, amount, date, description, idEmployee, kind }) {
	const m = require("./money");
	return m.insertSystem(conn, {
		id_organization: from.id_organization,
		type: "transfer",
		op_date: (isDate(date) ? date : today()) + " 12:00:00",
		id_account: from.id,
		amount: amount.toString(),
		currency: from.currency,
		id_account_to: to.id,
		amount_to: amount.toFixed(4),
		currency_to: to.currency,
		item_code: "transfer",
		id_employee: idEmployee,
		source: "imprest",
		source_ref: `${kind}:${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`,
		description: description ? String(description).slice(0, 1000) : null,
		id_user: me(req),
	});
}

async function accountRow(conn, id) {
	const [[a]] = await conn.query(`SELECT id, id_organization, type, currency, id_user, active, opening_balance, imprest_limit FROM ${T.acc} WHERE id = ? FOR UPDATE`, [Number(id) || 0]);
	return a || null;
}
const parseAmount = (v, cur) => {
	let d;
	try {
		d = money.D(v).round(money.decimalsOf(cur));
	} catch (e) {
		throw httpErr(400, "imprest.e.amount");
	}
	if (d.sign() <= 0) throw httpErr(400, "imprest.e.amount");
	return d;
};

/** Видати під звіт: з рахунку (каса / банк) працівнику */
async function issue(req, b) {
	await ready();
	const s = await getSettings();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const from = await accountRow(conn, b.id_account_from);
		if (!from || from.type === "imprest" || !from.active) throw httpErr(400, "imprest.e.source");
		assertOrg(req, from.id_organization);
		scope.assert(req, "accounts", from.id);
		const amount = parseAmount(b.amount, from.currency);
		const idTo = await ensureAccount(conn, from.id_organization, Number(b.id_employee), from.currency);
		const to = await accountRow(conn, idTo);
		// Ліміт: залишок під звітом після видачі
		const limit = to.imprest_limit !== null ? money.D(to.imprest_limit) : s.limit ? money.D(s.limit) : null;
		if (limit) {
			const bal = (await require("./money").balances([to.id])).get(to.id) || money.D(0);
			if (bal.plus(amount).gt(limit)) throw httpErr(409, "imprest.e.limit", { limit: `${limit.toFixed(money.decimalsOf(to.currency))} ${to.currency}`, balance: `${bal.toFixed(money.decimalsOf(to.currency))} ${to.currency}` });
		}
		const r = await transfer(req, conn, { from, to, amount, date: b.op_date, description: b.purpose, idEmployee: Number(b.id_employee), kind: "issue" });
		await conn.commit();
		notifyEmployee(Number(b.id_employee), `imprest_issue_${r.id}`, tSys("imprest.n.issued", { amount: `${amount.toFixed(money.decimalsOf(from.currency))} ${from.currency}`, days: String(s.report_days) }), b.purpose || "");
		return { id: r.id, number: r.number, id_account: to.id };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Повернення залишку (return: працівник → каса) або відшкодування перевитрати (reimburse: каса → працівник) */
async function settle(req, b) {
	await ready();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const imp = await accountRow(conn, b.id_account);
		if (!imp || imp.type !== "imprest") throw httpErr(404, "imprest.e.not_found");
		assertOrg(req, imp.id_organization);
		const other = await accountRow(conn, b.id_account_other);
		if (!other || other.type === "imprest" || !other.active || other.id_organization !== imp.id_organization || other.currency !== imp.currency) throw httpErr(400, "imprest.e.source");
		scope.assert(req, "accounts", other.id);
		const amount = parseAmount(b.amount, imp.currency);
		const ret = b.direction !== "reimburse";
		const r = await transfer(req, conn, { from: ret ? imp : other, to: ret ? other : imp, amount, date: b.op_date, description: b.description, idEmployee: imp.id_user, kind: ret ? "return" : "reimburse" });
		await conn.commit();
		return { id: r.id, number: r.number };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/* ═══ Авансові звіти ═══ */
async function reportRow(req, id, conn = pool, lock = false) {
	const [[r]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [id]);
	if (!r) throw httpErr(404, "imprest.e.not_found");
	assertOrg(req, r.id_organization);
	if (!can(req) && Number(r.id_employee) !== me(req)) throw httpErr(403, "imprest.e.forbidden");
	return r;
}
/** Змінювати звіт: автор-працівник або право add, лише чернетка / повернутий */
function assertEditable(req, r) {
	if (!["draft", "rejected"].includes(r.status)) throw httpErr(409, "imprest.e.locked");
	if (Number(r.id_employee) !== me(req) && !can(req, "add")) throw httpErr(403, "imprest.e.forbidden");
}

async function reports(req, f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (!can(req)) (where.push("r.id_employee = ?"), params.push(me(req)));
	const a = allowedOf(req);
	if (a) where.push(a.length ? `r.id_organization IN (${a.map(Number).join(",")})` : "1 = 0");
	if (["draft", "submitted", "approved", "rejected"].includes(f.status)) (where.push("r.status = ?"), params.push(f.status));
	if (f.id_account) (where.push("r.id_account = ?"), params.push(Number(f.id_account)));
	const [rows] = await pool.query(
		`SELECT r.id, r.number, r.status, DATE_FORMAT(r.report_date, '%Y-%m-%d') AS report_date, r.purpose, r.currency, r.total, r.id_account, r.id_employee, r.reject_reason,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS employee, o.name_short AS organization,
		        (SELECT COUNT(*) FROM ${T.l} l WHERE l.id_report = r.id) AS lines_count, (SELECT COUNT(*) FROM ${T.l} l WHERE l.id_report = r.id AND l.file IS NOT NULL) AS receipts
		   FROM ${T.r} r JOIN \`${P}users\` u ON u.id = r.id_employee JOIN \`${P}organizations\` o ON o.id = r.id_organization
		  WHERE ${where.join(" AND ")} ORDER BY FIELD(r.status, 'submitted', 'rejected', 'draft', 'approved'), r.report_date DESC, r.id DESC LIMIT 200`,
		params
	);
	return { rows: rows.map((r) => ({ ...r, id: Number(r.id), total: money.D(r.total).toFixed(money.decimalsOf(r.currency)), lines_count: Number(r.lines_count), receipts: Number(r.receipts) })) };
}

async function get(req, id) {
	await ready();
	const r = await reportRow(req, id);
	const [lines] = await pool.query(
		`SELECT l.id, DATE_FORMAT(l.line_date, '%Y-%m-%d') AS line_date, l.id_cashflow_item, l.amount, l.description, l.id_supplier, s.name AS supplier, l.counterparty, l.document,
		        l.file IS NOT NULL AS has_file, l.original_name, l.size, l.id_operation, o.number AS operation_number
		   FROM ${T.l} l LEFT JOIN \`${P}products_suppliers\` s ON s.id = l.id_supplier LEFT JOIN ${T.ops} o ON o.id = l.id_operation
		  WHERE l.id_report = ? ORDER BY l.sort_order, l.id`,
		[id]
	);
	const [[u]] = await pool.query(`SELECT NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE id = ?`, [r.id_employee]);
	const [[ap]] = r.id_user_approver ? await pool.query(`SELECT NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE id = ?`, [r.id_user_approver]) : [[null]];
	const [[acc]] = await pool.query(`SELECT id, id_organization, name, currency, opening_balance, imprest_limit FROM ${T.acc} WHERE id = ?`, [r.id_account]);
	const st = await stateOf(acc, (await getSettings()).report_days);
	const dp = money.decimalsOf(r.currency);
	return {
		...r,
		id: Number(r.id),
		report_date: String(r.report_date).slice(0, 10),
		total: money.D(r.total).toFixed(dp),
		employee: u ? u.name : null,
		approver: ap ? ap.name : null,
		account: acc ? acc.name : null,
		balance: st.balance.toFixed(dp),
		own: Number(r.id_employee) === me(req),
		lines: lines.map((l) => ({ ...l, id: Number(l.id), amount: money.D(l.amount).toFixed(dp), has_file: !!l.has_file })),
	};
}

/**
 * Створити / змінити звіт. b: id_account (рахунок працівника; новий звіт працівник може створити й без рахунку —
 * тоді id_organization + currency), report_date, purpose, lines [{ id?, line_date, id_cashflow_item, amount, description,
 * id_supplier, counterparty, document }]. Фото чеків рядків, що лишились, зберігаються.
 */
async function save(req, id, b) {
	await ready();
	const conn = await pool.getConnection();
	const removedFiles = [];
	try {
		await conn.beginTransaction();
		let r = null;
		if (id) {
			r = await reportRow(req, id, conn, true);
			assertEditable(req, r);
		} else {
			let acc = null;
			if (Number(b.id_account)) acc = await accountRow(conn, b.id_account);
			else if (Number(b.id_organization) && /^[A-Z]{3}$/.test(String(b.currency || ""))) acc = await accountRow(conn, await ensureAccount(conn, Number(b.id_organization), Number(b.id_employee) || me(req), b.currency));
			if (!acc || acc.type !== "imprest") throw httpErr(400, "imprest.e.account");
			assertOrg(req, acc.id_organization);
			if (Number(acc.id_user) !== me(req) && !can(req, "add")) throw httpErr(403, "imprest.e.forbidden");
			const [ins] = await conn.query(
				`INSERT INTO ${T.r} (id_organization, id_account, id_employee, status, report_date, currency, total, id_user_creator, date_add, date_edit) VALUES (?, ?, ?, 'draft', ?, ?, 0, ?, NOW(), NOW())`,
				[acc.id_organization, acc.id, acc.id_user, isDate(b.report_date) ? b.report_date : today(), acc.currency, me(req)]
			);
			id = ins.insertId;
			await conn.query(`UPDATE ${T.r} SET number = ? WHERE id = ?`, [`AR-${String(isDate(b.report_date) ? b.report_date : today()).slice(0, 4)}-${String(id).padStart(6, "0")}`, id]);
			r = { id, currency: acc.currency };
		}
		const dp = money.decimalsOf(r.currency);
		const [old] = await conn.query(`SELECT id, file FROM ${T.l} WHERE id_report = ?`, [id]);
		const keep = new Set();
		let total = money.D(0);
		let sort = 0;
		for (const x of (b.lines || []).slice(0, 300)) {
			if (!isDate(x.line_date)) throw httpErr(400, "imprest.e.date");
			const amount = parseAmount(x.amount, r.currency).round(dp);
			total = total.plus(amount);
			const row = {
				line_date: x.line_date,
				id_cashflow_item: Number(x.id_cashflow_item) || null,
				amount: amount.toFixed(4),
				description: String(x.description || "").trim().slice(0, 500) || null,
				id_supplier: Number(x.id_supplier) || null,
				counterparty: String(x.counterparty || "").trim().slice(0, 255) || null,
				document: String(x.document || "").trim().slice(0, 128) || null,
				sort_order: sort++,
			};
			const ex = Number(x.id) && old.find((o) => Number(o.id) === Number(x.id));
			if (ex) {
				keep.add(Number(ex.id));
				await conn.query(`UPDATE ${T.l} SET ? WHERE id = ?`, [row, ex.id]);
			} else await conn.query(`INSERT INTO ${T.l} SET ?, id_report = ?`, [row, id]);
		}
		for (const o of old)
			if (!keep.has(Number(o.id))) {
				if (o.file) removedFiles.push(o.file);
				await conn.query(`DELETE FROM ${T.l} WHERE id = ?`, [o.id]);
			}
		await conn.query(`UPDATE ${T.r} SET report_date = COALESCE(?, report_date), purpose = ?, total = ?, date_edit = NOW() WHERE id = ?`, [
			isDate(b.report_date) ? b.report_date : null,
			String(b.purpose || "").trim().slice(0, 500) || null,
			total.toFixed(4),
			id,
		]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	for (const f of removedFiles) if (SAFE_NAME.test(f)) await fsp.unlink(path.join(STORAGE, f)).catch(() => {});
	return { id };
}

async function submit(req, id) {
	const r = await reportRow(req, id);
	assertEditable(req, r);
	const [[n]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.l} WHERE id_report = ?`, [id]);
	if (!Number(n.n)) throw httpErr(400, "imprest.e.no_lines");
	await pool.query(`UPDATE ${T.r} SET status = 'submitted', reject_reason = NULL, date_submitted = NOW(), date_edit = NOW() WHERE id = ?`, [id]);
	// Є маршрут погодження — звіт іде погоджувачам маршруту
	const approvals = require("../approvals/approvals");
	if (await approvals.needs("imprest_report", id)) await approvals.submit(req, "imprest_report", id);
	return { ok: true };
}

/** Затвердити: кожен рядок → видача з рахунку працівника (стаття, постачальник); оплати постачальникам → взаєморозрахунки */
/** routed — затверджує останній погоджувач маршруту: право дає маршрут, а не розділ "Підзвітні кошти" */
async function approve(req, id, routed = false) {
	if (!routed && !can(req, "edit")) throw httpErr(403, "imprest.e.forbidden");
	await require("../approvals/approvals").guard("imprest_report", id);
	const conn = await pool.getConnection();
	const created = [];
	let r;
	try {
		await conn.beginTransaction();
		if (routed) [[r]] = await conn.query(`SELECT * FROM ${T.r} WHERE id = ? FOR UPDATE`, [id]);
		else r = await reportRow(req, id, conn, true);
		if (!r || r.status !== "submitted") throw httpErr(409, "imprest.e.not_submitted");
		const [lines] = await conn.query(`SELECT * FROM ${T.l} WHERE id_report = ? ORDER BY sort_order, id`, [id]);
		if (!lines.length) throw httpErr(400, "imprest.e.no_lines");
		const m = require("./money");
		for (const l of lines) {
			const op = await m.insertSystem(conn, {
				id_organization: r.id_organization,
				type: "payment",
				op_date: String(l.line_date).slice(0, 10) + " 12:00:00",
				id_account: r.id_account,
				amount: money.D(l.amount).toString(),
				currency: r.currency,
				id_cashflow_item: l.id_cashflow_item || null,
				item_code: l.id_cashflow_item ? null : l.id_supplier ? "suppliers" : "expenses",
				id_supplier: l.id_supplier || null,
				id_employee: r.id_employee,
				counterparty: l.counterparty || null,
				source: "imprest_report",
				source_ref: `${l.id}:${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
				description: `${r.number}${l.document ? " · " + l.document : ""}${l.description ? ": " + l.description : ""}`.slice(0, 1000),
				id_user: me(req),
			});
			await conn.query(`UPDATE ${T.l} SET id_operation = ? WHERE id = ?`, [op.id, l.id]);
			created.push(op.id);
		}
		await conn.query(`UPDATE ${T.r} SET status = 'approved', id_user_approver = ?, date_approved = NOW(), date_edit = NOW() WHERE id = ?`, [me(req), id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	for (const o of created) await require("./settlements").syncMoneyOpNow(o);
	notifyEmployee(r.id_employee, `imprest_approved_${id}`, tSys("imprest.n.approved", { number: r.number }), "", `/finance/imprest/reports/${id}/`);
	return { ok: true };
}

/** Маршрут погодження відхилив звіт (з причиною) або його відкликано (без причини) — назад працівнику */
async function returned(id, comment) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.r} WHERE id = ?`, [id]);
	if (!r || r.status !== "submitted") return;
	await pool.query(`UPDATE ${T.r} SET status = ?, reject_reason = ?, date_edit = NOW() WHERE id = ?`, [comment ? "rejected" : "draft", comment ? String(comment).slice(0, 500) : null, id]);
	if (comment) notifyEmployee(r.id_employee, `imprest_rejected_${id}_${Date.now()}`, tSys("imprest.n.rejected", { number: r.number }), comment, `/finance/imprest/reports/${id}/`);
}
async function reject(req, id, reason) {
	if (!can(req, "edit")) throw httpErr(403, "imprest.e.forbidden");
	await require("../approvals/approvals").assertEditable("imprest_report", id);
	const r = await reportRow(req, id);
	if (r.status !== "submitted") throw httpErr(409, "imprest.e.not_submitted");
	const why = String(reason || "").trim().slice(0, 500);
	if (!why) throw httpErr(400, "imprest.e.reason");
	await pool.query(`UPDATE ${T.r} SET status = 'rejected', reject_reason = ?, date_edit = NOW() WHERE id = ?`, [why, id]);
	notifyEmployee(r.id_employee, `imprest_rejected_${id}_${Date.now()}`, tSys("imprest.n.rejected", { number: r.number }), why, `/finance/imprest/reports/${id}/`);
	return { ok: true };
}

/** Скасувати затвердження: операції звіту анулюються, звіт знову "подано" */
async function unapprove(req, id) {
	if (!can(req, "edit")) throw httpErr(403, "imprest.e.forbidden");
	const conn = await pool.getConnection();
	let ops = [];
	try {
		await conn.beginTransaction();
		const r = await reportRow(req, id, conn, true);
		if (r.status !== "approved") throw httpErr(409, "imprest.e.not_approved");
		const [lines] = await conn.query(`SELECT id_operation FROM ${T.l} WHERE id_report = ? AND id_operation IS NOT NULL`, [id]);
		ops = lines.map((l) => Number(l.id_operation));
		if (ops.length) await conn.query(`UPDATE ${T.ops} SET status = 'void', void_reason = 'imprest report unapproved', date_edit = NOW() WHERE id IN (?)`, [ops]);
		await conn.query(`UPDATE ${T.l} SET id_operation = NULL WHERE id_report = ?`, [id]);
		await conn.query(`UPDATE ${T.r} SET status = 'submitted', id_user_approver = NULL, date_approved = NULL, date_edit = NOW() WHERE id = ?`, [id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	for (const o of ops) await require("./settlements").syncMoneyOpNow(o);
	return { ok: true };
}

async function remove(req, id) {
	const r = await reportRow(req, id);
	if (!["draft", "rejected"].includes(r.status)) throw httpErr(409, "imprest.e.locked");
	if (Number(r.id_employee) !== me(req) && !can(req, "delete")) throw httpErr(403, "imprest.e.forbidden");
	const [files] = await pool.query(`SELECT file FROM ${T.l} WHERE id_report = ? AND file IS NOT NULL`, [id]);
	await pool.query(`DELETE FROM ${T.r} WHERE id = ?`, [id]);
	for (const f of files) if (SAFE_NAME.test(f.file)) await fsp.unlink(path.join(STORAGE, f.file)).catch(() => {});
	return { ok: true };
}

/* ═══ Фото чеків ═══ */
async function lineOf(req, idReport, idLine) {
	const r = await reportRow(req, idReport);
	const [[l]] = await pool.query(`SELECT * FROM ${T.l} WHERE id = ? AND id_report = ?`, [idLine, idReport]);
	if (!l) throw httpErr(404, "imprest.e.not_found");
	return { r, l };
}
async function addReceipt(req, idReport, idLine, tmpPath, original, mime, size) {
	try {
		const { r, l } = await lineOf(req, idReport, idLine);
		assertEditable(req, r);
		const ext = (path.extname(String(original || "")).toLowerCase().match(/^\.[a-z0-9]{1,8}$/) || [""])[0];
		const file = crypto.randomBytes(16).toString("hex") + ext;
		await fsp.rename(tmpPath, path.join(STORAGE, file));
		await pool.query(`UPDATE ${T.l} SET file = ?, original_name = ?, mime = ?, size = ? WHERE id = ?`, [file, String(original || "receipt").slice(0, 255), String(mime || "application/octet-stream").slice(0, 127), Number(size) || 0, l.id]);
		if (l.file && SAFE_NAME.test(l.file)) await fsp.unlink(path.join(STORAGE, l.file)).catch(() => {});
		return { ok: true };
	} catch (e) {
		await fsp.unlink(tmpPath).catch(() => {});
		throw e;
	}
}
async function streamReceipt(req, idReport, idLine, res) {
	const { l } = await lineOf(req, idReport, idLine);
	if (!l.file || !SAFE_NAME.test(l.file)) throw httpErr(404, "imprest.e.not_found");
	const p = path.join(STORAGE, l.file);
	await fsp.access(p).catch(() => {
		throw httpErr(404, "imprest.e.not_found");
	});
	// Зображення показуються в браузері (перегляд чека), решта — завантаженням
	const inline = /^image\/(png|jpe?g|webp|gif)$/.test(String(l.mime || ""));
	res.setHeader("Content-Type", inline ? l.mime : "application/octet-stream");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
	res.setHeader("Cache-Control", "private, no-store");
	res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(l.original_name || "receipt")}`);
	await pipeline(fs.createReadStream(p), res);
}

/* ═══ Сповіщення ═══ */
function notifyEmployee(idUser, key, title, message, url = "/finance/imprest/") {
	if (!idUser) return;
	Promise.resolve(require("../notifications").notify({ type: "imprest", channels: ["inapp", "webpush"], audience: { user: Number(idUser) }, key, priority: 5, payload: { title, message, url, date: new Date().toISOString() } })).catch((e) => logging.error(e));
}

/** Щодня: прострочені звіти — нагадування працівнику (на 1-й, 3-й, 7-й і далі щотижня) */
async function daily() {
	await ready();
	const s = await getSettings();
	const d = today();
	const [accs] = await pool.query(`SELECT id, id_user, currency, opening_balance FROM ${T.acc} WHERE type = 'imprest' AND active = 1 AND id_user IS NOT NULL`);
	let sent = 0;
	for (const a of accs) {
		const st = await stateOf(a, s.report_days, d);
		if (st.overdue.isZero() || !st.oldest_due) continue;
		const late = Math.round((Date.parse(d + "T00:00:00Z") - Date.parse(st.oldest_due + "T00:00:00Z")) / 86400000);
		if (!(late === 1 || late === 3 || (late >= 7 && late % 7 === 0))) continue;
		notifyEmployee(a.id_user, `imprest_overdue_${a.id}_${st.oldest_due}_${late}`, tSys("imprest.n.overdue", { amount: `${st.overdue.toFixed(money.decimalsOf(a.currency))} ${a.currency}`, days: String(late) }), "");
		sent++;
	}
	return { sent };
}

module.exports = {
	STORAGE, TMP, MAX_SIZE, ensureDirs, ready, can, getSettings, saveSettings, employees, setLimit, issue, settle,
	reports, get, save, submit, approve, reject, returned, unapprove, remove, addReceipt, streamReceipt, daily, today,
};
