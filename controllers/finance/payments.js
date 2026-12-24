"use strict";

/**
 * Платіжні інструкції (доручення) банку: Фінанси → Платіжні інструкції.
 *   Чернетка → готова (за потреби — після погодження за маршрутом, controllers/approvals) → вивантажена файлом у банк →
 *   виконана (рядок виписки або вручну). Скасована лишається в реєстрі, номер не повторюється.
 *
 * Якщо банк рахунку підключено через API (controllers/finance/bank-api.js), готову інструкцію можна надіслати прямо в нього (send):
 *   там вона чекає підпису людини, гроші без підпису не рухаються. bank_state: sending → sent | rejected (банк відмовив, причина
 *   в bank_error) | unknown (відповідь загубилась: повтор лише після перевірки в кабінеті банку, force). Надіслану не можна
 *   вивантажити ще й файлом; повернення в чернетку і скасування спершу видаляють її в банку.
 *
 * Рух грошей (money_operations) з'являється лише з виконанням: рядок виписки з тим самим рахунком, сумою й отримувачем
 * знаходить інструкцію (findForLine) і створює операцію з її контрагентом, статтею і договором.
 * Реквізити отримувача зберігаються в інструкції знімком. Підказки — попередні інструкції й картки постачальників.
 * Формати файлів — controllers/finance/payment-formats.js; національні додають модулі країн.
 *
 *   <prefix>payment_orders  — інструкції
 *   <prefix>payment_batches — вивантажені файли (можна завантажити повторно)
 * Право finance.payments: view / add / edit (готова, вивантаження, виконання) / delete (скасувати, видалити чернетку).
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const money = require("../../helpers/money");
const formats = require("./payment-formats");

const P = config.get("configDatabase").prefix;
const T = {
	p: `\`${P}payment_orders\``, b: `\`${P}payment_batches\``, acc: `\`${P}money_accounts\``, ba: `\`${P}organizations_bank_accounts\``, org: `\`${P}organizations\``, sup: `\`${P}products_suppliers\``,
	ops: `\`${P}money_operations\``, u: `\`${P}users\``, it: `\`${P}money_cashflow_items\``, idn: `\`${P}organizations_identifiers\``, idt: `\`${P}clients_identifier_types\``,
};
const KINDS = ["supplier", "tax", "employee", "client", "other"];
const STATUSES = ["draft", "ready", "exported", "executed", "cancelled"];
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const ymd = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d)).slice(0, 10) : null);
const me = (req) => Number(req.user.userId || req.user.id);
const allowed = (req) => (req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null);
const text = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n) || null;
const json = (v) => (v == null ? {} : typeof v === "string" ? JSON.parse(v) : v);
function assertOrg(req, id) {
	const a = allowed(req);
	if (a && !a.includes(Number(id))) throw httpErr(403, "payments.e.forbidden");
}

const PAGE = { slug: "finance.payments", parent: "finance", sort: 5, names: { en: "Payment orders", uk: "Платіжні інструкції", de: "Zahlungsaufträge", es: "Órdenes de pago", fr: "Ordres de paiement", it: "Ordini di pagamento", pl: "Zlecenia płatnicze", nl: "Betaalopdrachten", pt: "Ordens de pagamento", ja: "支払指図", ko: "지급 지시", zh: "付款指令" } };
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./bank").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.b} (
				id INT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_organization INT UNSIGNED NOT NULL,
				format VARCHAR(32) NOT NULL,
				file_name VARCHAR(128) NOT NULL,
				mime VARCHAR(64) NOT NULL,
				content MEDIUMBLOB NOT NULL,
				orders_count INT UNSIGNED NOT NULL,
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				PRIMARY KEY (id), KEY idx_org (id_organization, date_add)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Файли платіжних інструкцій для банку'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.p} (
				id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
				id_organization INT UNSIGNED NOT NULL,
				id_account INT UNSIGNED NOT NULL COMMENT 'рахунок грошей (банк), з якого платимо',
				kind ENUM('supplier','tax','employee','client','other') NOT NULL DEFAULT 'supplier',
				year SMALLINT UNSIGNED NOT NULL,
				number INT UNSIGNED NOT NULL COMMENT 'номер у межах організації і року',
				date_doc DATE NOT NULL,
				date_value DATE NULL COMMENT 'дата валютування',
				amount DECIMAL(18,4) NOT NULL,
				currency CHAR(3) NOT NULL,
				receiver_name VARCHAR(255) NOT NULL,
				receiver_code VARCHAR(64) NULL COMMENT 'податковий / реєстраційний код',
				receiver_account VARCHAR(64) NOT NULL,
				receiver_bank VARCHAR(255) NULL,
				receiver_bank_code VARCHAR(32) NULL,
				receiver_country CHAR(2) NULL,
				purpose VARCHAR(420) NOT NULL,
				meta JSON NULL COMMENT 'поля країни: код виду сплати, фактичний платник…',
				id_supplier INT UNSIGNED NULL,
				id_client INT UNSIGNED NULL,
				id_employee INT UNSIGNED NULL,
				id_contract INT UNSIGNED NULL,
				id_cashflow_item INT UNSIGNED NULL,
				status ENUM('draft','ready','exported','executed','cancelled') NOT NULL DEFAULT 'draft',
				id_batch INT UNSIGNED NULL,
				id_operation BIGINT UNSIGNED NULL,
				date_executed DATE NULL,
				reason VARCHAR(255) NULL COMMENT 'причина скасування',
				id_user INT UNSIGNED NULL,
				date_add DATETIME NOT NULL,
				date_edit DATETIME NOT NULL,
				PRIMARY KEY (id), UNIQUE KEY uq_number (id_organization, year, number), KEY idx_status (id_account, status, date_doc), KEY idx_supplier (id_supplier), KEY idx_operation (id_operation)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Платіжні інструкції банку'`);
			const [cols] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}payment_orders`]);
			const have = new Set(cols.map((x) => x.c));
			for (const [name, def] of [
				["id_connection", "INT UNSIGNED NULL COMMENT 'через яке підключення надіслано в банк'"],
				["bank_state", "VARCHAR(16) NULL COMMENT 'sending, sent, rejected, unknown'"],
				["bank_ref", "VARCHAR(64) NULL COMMENT 'номер платежу в банку'"],
				["bank_pack", "VARCHAR(64) NULL COMMENT 'номер пакета в банку'"],
				["bank_status", "VARCHAR(64) NULL COMMENT 'стан у банку, як його назвав банк'"],
				["bank_error", "VARCHAR(500) NULL"],
				["date_sent", "DATETIME NULL"],
			])
				if (!have.has(name)) await pool.query(`ALTER TABLE ${T.p} ADD COLUMN ${name} ${def}`);
			await ensurePage();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}
async function ensurePage() {
	const PG = `\`${P}users_permissions_pages\``;
	const [[have]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.slug]);
	if (have) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.parent]);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [PAGE.slug, parent ? parent.id : null, PAGE.sort]);
	const [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.slug]);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE.names[l.iso] || PAGE.names.en]);
	await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch (e) {}
}

/* ═══ Перевірка ═══ */
/** Правила країни отримувача / платника: register("UA", (order) => null | { key, vars }) */
const checks = new Map();
const registerCheck = (country, fn) => checks.set(String(country).toUpperCase(), fn);
const account = (v) => String(v || "").replace(/\s/g, "").toUpperCase().slice(0, 64);

/** Поля форми → рядок таблиці (без бази): кидає httpErr з ключем локалі */
function normalize(b, acc) {
	const s = String(b.amount == null ? "" : b.amount).replace(/\s/g, "").replace(",", ".");
	if (!money.isNumeric(s) || money.D(s).sign() <= 0) throw httpErr(400, "payments.e.amount");
	const amount = money.D(s);
	if (!amount.eq(amount.round(money.decimalsOf(acc.currency)))) throw httpErr(400, "payments.e.amount");
	if (!isDate(b.date_doc)) throw httpErr(400, "payments.e.date");
	if (b.date_value && (!isDate(b.date_value) || b.date_value < b.date_doc)) throw httpErr(400, "payments.e.date_value");
	const row = {
		id_organization: acc.id_organization, id_account: acc.id, kind: KINDS.includes(b.kind) ? b.kind : "supplier", date_doc: b.date_doc, date_value: b.date_value || null, amount: amount.toFixed(4), currency: acc.currency,
		receiver_name: text(b.receiver_name, 255), receiver_code: text(b.receiver_code, 64), receiver_account: account(b.receiver_account), receiver_bank: text(b.receiver_bank, 255), receiver_bank_code: account(b.receiver_bank_code).slice(0, 32) || null,
		receiver_country: /^[A-Z]{2}$/.test(String(b.receiver_country || "").toUpperCase()) ? String(b.receiver_country).toUpperCase() : null, purpose: text(b.purpose, 420),
		id_supplier: Number(b.id_supplier) || null, id_client: Number(b.id_client) || null, id_employee: Number(b.id_employee) || null, id_contract: Number(b.id_contract) || null, id_cashflow_item: Number(b.id_cashflow_item) || null,
	};
	const meta = {};
	for (const [k, v] of Object.entries(b.meta || {})) if (/^[a-z_]{1,32}$/.test(k) && text(v, 140)) meta[k] = text(v, 140);
	if (!row.receiver_name) throw httpErr(400, "payments.e.receiver");
	if (row.receiver_account.length < 5) throw httpErr(400, "payments.e.account");
	// Рахунок, схожий на IBAN, має правильне контрольне число
	if (/^[A-Z]{2}\d{2}/.test(row.receiver_account) && !formats.isIban(row.receiver_account)) throw httpErr(400, "payments.e.iban");
	if (!row.receiver_country && formats.isIban(row.receiver_account)) row.receiver_country = row.receiver_account.slice(0, 2);
	if (!row.purpose || row.purpose.length < 3) throw httpErr(400, "payments.e.purpose");
	const err = checks.has(row.receiver_country) ? checks.get(row.receiver_country)({ ...row, meta }) : null;
	if (err) throw httpErr(400, err.key, err.vars);
	return { ...row, meta: Object.keys(meta).length ? JSON.stringify(meta) : null };
}

/* ═══ Дані ═══ */
const FROM = `FROM ${T.p} p JOIN ${T.acc} a ON a.id = p.id_account JOIN ${T.org} o ON o.id = p.id_organization LEFT JOIN ${T.ba} b ON b.id = a.id_bank_account LEFT JOIN ${T.u} u ON u.id = p.id_user LEFT JOIN ${T.ops} m ON m.id = p.id_operation`;
const COLS = `p.*, a.name AS account_name, a.id_bank_account, b.account_number, b.bank_name, b.bank_code, o.name_short AS organization, o.name_full, o.country, TRIM(CONCAT_WS(' ', u.last_name, u.first_name)) AS user_name, m.number AS operation_number`;
const view = (r) => ({
	id: Number(r.id), id_organization: Number(r.id_organization), organization: r.organization, id_account: Number(r.id_account), account: r.account_name, payer_account: r.account_number || "", payer_bank: r.bank_name || "",
	kind: r.kind, number: String(r.number), date_doc: ymd(r.date_doc), date_value: ymd(r.date_value), amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)), currency: r.currency,
	receiver_name: r.receiver_name, receiver_code: r.receiver_code || "", receiver_account: r.receiver_account, receiver_bank: r.receiver_bank || "", receiver_bank_code: r.receiver_bank_code || "", receiver_country: r.receiver_country || "",
	purpose: r.purpose, meta: json(r.meta), id_supplier: r.id_supplier ? Number(r.id_supplier) : null, id_client: r.id_client ? Number(r.id_client) : null, id_employee: r.id_employee ? Number(r.id_employee) : null, id_contract: r.id_contract ? Number(r.id_contract) : null,
	id_cashflow_item: r.id_cashflow_item ? Number(r.id_cashflow_item) : null, status: r.status, id_batch: r.id_batch ? Number(r.id_batch) : null, id_operation: r.id_operation ? Number(r.id_operation) : null, operation_number: r.operation_number || null,
	date_executed: ymd(r.date_executed), reason: r.reason || "", bank_state: r.bank_state || null, bank_ref: r.bank_ref || "", bank_status: r.bank_status || "", bank_error: r.bank_error || "", date_sent: r.date_sent ? String(r.date_sent).slice(0, 16) : null, user: r.user_name || "",
});

async function rowOf(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.p} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id)]);
	if (!r) throw httpErr(404, "payments.e.not_found");
	if (req) (assertOrg(req, r.id_organization), scope.assert(req, "accounts", r.id_account));
	return r;
}
async function get(req, id) {
	await ready();
	await rowOf(req, id);
	const [[r]] = await pool.query(`SELECT ${COLS} ${FROM} WHERE p.id = ?`, [Number(id)]);
	return { row: view(r) };
}
async function list(req, f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	const al = allowed(req);
	if (al) al.length ? add("p.id_organization IN (?)", al) : add("0 = 1");
	const acs = scope.allowed(req, "accounts");
	if (acs) add("p.id_account IN (?)", acs.length ? acs : [0]);
	if (Number(f.id_organization)) add("p.id_organization = ?", Number(f.id_organization));
	if (Number(f.id_account)) add("p.id_account = ?", Number(f.id_account));
	if (STATUSES.includes(f.status)) add("p.status = ?", f.status);
	else if (f.status === "open") add("p.status IN ('draft', 'ready', 'exported')");
	if (KINDS.includes(f.kind)) add("p.kind = ?", f.kind);
	if (isDate(f.from)) add("p.date_doc >= ?", f.from);
	if (isDate(f.to)) add("p.date_doc <= ?", f.to);
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
		add("(p.receiver_name LIKE ? OR p.purpose LIKE ? OR p.receiver_code LIKE ? OR p.receiver_account LIKE ? OR p.number = ?)", like, like, like, like, /^\d{1,9}$/.test(q) ? Number(q) : -1);
	}
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const w = where.join(" AND ");
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.p} p WHERE ${w}`, params);
	const [rows] = await pool.query(`SELECT ${COLS} ${FROM} WHERE ${w} ORDER BY p.date_doc DESC, p.id DESC LIMIT 100 OFFSET ?`, [...params, (page - 1) * 100]);
	const [sums] = await pool.query(`SELECT p.currency, SUM(p.amount) AS s, COUNT(*) AS n FROM ${T.p} p WHERE ${w} AND p.status <> 'cancelled' GROUP BY p.currency`, params);
	return { rows: rows.map(view), total: Number(n), page, sums: sums.map((s) => ({ currency: s.currency, amount: money.D(s.s).toFixed(money.decimalsOf(s.currency)), count: Number(s.n) })) };
}

/** Підказки отримувача: попередні інструкції (з рахунком) і картки постачальників */
async function receivers(req, idOrg, q) {
	await ready();
	assertOrg(req, idOrg);
	const s = String(q || "").trim().slice(0, 64);
	if (s.length < 2) return { rows: [] };
	const like = `%${s.replace(/[%_\\]/g, "\\$&")}%`;
	const [prev] = await pool.query(
		`SELECT p.* FROM ${T.p} p JOIN (SELECT MAX(id) AS id FROM ${T.p} WHERE id_organization = ? AND status <> 'cancelled' AND (receiver_name LIKE ? OR receiver_code LIKE ? OR receiver_account LIKE ?) GROUP BY receiver_account, receiver_code) x ON x.id = p.id ORDER BY p.id DESC LIMIT 10`,
		[Number(idOrg), like, like, like]
	);
	const out = prev.map((r) => ({ kind: r.kind, receiver_name: r.receiver_name, receiver_code: r.receiver_code || "", receiver_account: r.receiver_account, receiver_bank: r.receiver_bank || "", receiver_bank_code: r.receiver_bank_code || "", receiver_country: r.receiver_country || "", id_supplier: r.id_supplier, id_client: r.id_client, id_employee: r.id_employee, id_contract: r.id_contract, id_cashflow_item: r.id_cashflow_item, purpose: r.purpose }));
	const [sup] = await pool.query(`SELECT id, name, tax_number, country FROM ${T.sup} WHERE deleted_at IS NULL AND (name LIKE ? OR tax_number LIKE ?) ORDER BY name LIMIT 10`, [like, like]);
	for (const x of sup) if (!out.some((o) => Number(o.id_supplier) === Number(x.id))) out.push({ kind: "supplier", receiver_name: x.name, receiver_code: x.tax_number || "", receiver_account: "", receiver_bank: "", receiver_bank_code: "", receiver_country: x.country || "", id_supplier: Number(x.id), id_client: null, id_employee: null, id_contract: null, id_cashflow_item: null, purpose: "" });
	return { rows: out };
}

/* ═══ Зміна ═══ */
async function accountFor(req, id) {
	const [[a]] = await pool.query(`SELECT a.id, a.id_organization, a.currency, a.type, a.active FROM ${T.acc} a WHERE a.id = ?`, [Number(id) || 0]);
	if (!a || a.type !== "bank") throw httpErr(400, "payments.e.payer_account");
	assertOrg(req, a.id_organization);
	scope.assert(req, "accounts", a.id);
	if (!a.active) throw httpErr(409, "payments.e.payer_account");
	return a;
}
async function save(req, b) {
	await ready();
	const acc = await accountFor(req, b.id_account);
	const row = normalize(b, acc);
	if (row.id_contract) {
		const [[c]] = await pool.query(`SELECT id_organization FROM \`${P}contracts\` WHERE id = ?`, [row.id_contract]);
		if (!c || Number(c.id_organization) !== Number(acc.id_organization)) throw httpErr(400, "payments.e.contract");
	}
	const year = Number(row.date_doc.slice(0, 4));
	const id = Number(b.id) || 0;
	if (id) await require("../approvals/approvals").assertEditable("payment_order", id);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		// Блокування організації: два одночасні документи не отримають той самий номер
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [acc.id_organization]);
		let old = null;
		if (id) {
			old = await rowOf(req, id, conn, true);
			if (old.status !== "draft") throw httpErr(409, "payments.e.not_draft");
		}
		let number = String(b.number || "").trim();
		if (number && !/^\d{1,9}$/.test(number)) throw httpErr(400, "payments.e.number");
		number = Number(number) || 0;
		if (!number && old && Number(old.id_organization) === Number(acc.id_organization) && Number(old.year) === year) number = Number(old.number);
		if (!number) number = Number((await conn.query(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${T.p} WHERE id_organization = ? AND year = ?`, [acc.id_organization, year]))[0][0].n);
		const [[busy]] = await conn.query(`SELECT id FROM ${T.p} WHERE id_organization = ? AND year = ? AND number = ? AND id <> ?`, [acc.id_organization, year, number, id]);
		if (busy) throw httpErr(409, "payments.e.number_used", { number });
		let out = id;
		if (id) await conn.query(`UPDATE ${T.p} SET ?, year = ?, number = ?, date_edit = NOW() WHERE id = ?`, [row, year, number, id]);
		else out = Number((await conn.query(`INSERT INTO ${T.p} SET ?, year = ?, number = ?, status = 'draft', id_user = ?, date_add = NOW(), date_edit = NOW()`, [row, year, number, me(req)]))[0].insertId);
		await conn.commit();
		return { id: out, number: String(number) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/** Готова до відправки в банк: перевірка маршруту погодження */
async function markReady(req, id) {
	await ready();
	const r = await rowOf(req, id);
	if (r.status !== "draft") throw httpErr(409, "payments.e.not_draft");
	await require("../approvals/approvals").guard("payment_order", id);
	await pool.query(`UPDATE ${T.p} SET status = 'ready', date_edit = NOW() WHERE id = ? AND status = 'draft'`, [r.id]);
	return { id: Number(r.id) };
}
/** Назад у чернетку: готова або вивантажена, якщо банк її не прийняв (файл лишається в архіві) */
async function reopen(req, id, force) {
	await ready();
	const r = await rowOf(req, id);
	if (!["ready", "exported"].includes(r.status)) throw httpErr(409, "payments.e.state");
	await withdraw(r, force);
	await pool.query(`UPDATE ${T.p} SET status = 'draft', id_batch = NULL, ${NOT_SENT}, date_edit = NOW() WHERE id = ? AND status = ?`, [r.id, r.status]);
	return { id: Number(r.id) };
}
async function cancel(req, id, reason, force) {
	await ready();
	const r = await rowOf(req, id);
	if (["executed", "cancelled"].includes(r.status)) throw httpErr(409, "payments.e.state");
	await require("../approvals/approvals").assertEditable("payment_order", id);
	const why = text(reason, 255);
	if (!why) throw httpErr(400, "payments.e.reason");
	await withdraw(r, force);
	await pool.query(`UPDATE ${T.p} SET status = 'cancelled', reason = ?, date_edit = NOW() WHERE id = ? AND status = ?`, [why, r.id, r.status]);
	return { id: Number(r.id) };
}
async function copy(req, id) {
	const { row } = await get(req, id);
	const today = ymd(new Date());
	return save(req, { ...row, id: null, number: null, date_doc: today, date_value: null });
}

/* ═══ Прямо в банк (API) ═══ */
const NOT_SENT = "id_connection = NULL, bank_state = NULL, bank_ref = NULL, bank_pack = NULL, bank_status = NULL, bank_error = NULL, date_sent = NULL";
/** "sending", що лишився після збою процесу: чи дійшов запит до банку, невідомо */
const SEND_MIN = 5;
const bankText = (e) => String((e.vars && e.vars.msg) || e.message || "").slice(0, 500);

/** Дані для файлу й API: реквізити платника і отримувача */
async function fullRows(ids) {
	const [rows] = await pool.query(`SELECT ${COLS}, (SELECT i.value FROM ${T.idn} i JOIN ${T.idt} t ON t.id = i.id_identifier_type WHERE i.id_organization = p.id_organization ORDER BY t.sort, i.id LIMIT 1) AS payer_code ${FROM} WHERE p.id IN (?) ORDER BY p.date_doc, p.number`, [ids]);
	return rows;
}
function forBank(r) {
	const v = view(r);
	return {
		...v,
		payer: { name: r.name_full || r.organization, code: r.payer_code || "", account: account(r.account_number), bank: r.bank_name || "", bank_code: r.bank_code || "", country: r.country || "" },
		receiver: { name: v.receiver_name, code: v.receiver_code, account: v.receiver_account, bank: v.receiver_bank, bank_code: v.receiver_bank_code, country: v.receiver_country },
	};
}

async function send(req, id, force) {
	await ready();
	await rowOf(req, id);
	await pool.query(`UPDATE ${T.p} SET bank_state = 'unknown' WHERE id = ? AND bank_state = 'sending' AND date_sent < DATE_SUB(NOW(), INTERVAL ${SEND_MIN} MINUTE)`, [Number(id)]);
	const [r] = await fullRows([Number(id)]);
	if (r.status !== "ready") throw httpErr(409, "payments.e.not_ready", { number: r.number });
	if (r.bank_state === "sending") throw httpErr(409, "payments.e.sending", { number: r.number });
	if (r.bank_state === "unknown" && !force) throw httpErr(409, "payments.e.unknown", { number: r.number });
	const bank = await require("./bank-api").payer(r.id_account);
	if (!bank) throw httpErr(409, "payments.e.no_bank", { account: r.account_name });
	const order = forBank(r);
	// Платимо з рахунку, який видно банку в цьому підключенні
	if (bank.iban) order.payer.account = account(bank.iban);
	const bad = bank.api.check(order);
	if (bad) throw httpErr(400, "payments.e.export_row", { number: order.number, error: { key: bad.key, vars: bad.vars } });
	const ctx = bank.ctx();
	// Позначка до запиту: другий клік або інший процес той самий платіж не надішле
	const [u] = await pool.query(`UPDATE ${T.p} SET bank_state = 'sending', bank_error = NULL, id_connection = ?, date_sent = NOW(), date_edit = NOW() WHERE id = ? AND status = 'ready' AND (bank_state IS NULL OR bank_state IN (?))`, [bank.id, r.id, force ? ["rejected", "unknown"] : ["rejected"]]);
	if (u.affectedRows !== 1) throw httpErr(409, "payments.e.state");
	let x;
	try {
		x = await bank.api.create(ctx, order);
	} catch (e) {
		// Помилка без позначки провайдера — збій у коді після запиту: вважати, що платіж міг створитись
		const lost = e.uncertain || !e.status;
		await pool.query(`UPDATE ${T.p} SET bank_state = ?, bank_error = ?, date_edit = NOW() WHERE id = ?`, [lost ? "unknown" : "rejected", bankText(e), r.id]);
		if (!e.status) require("../../logging/logging").error("[payments] send", r.id, e);
		throw lost ? httpErr(502, "payments.e.unknown", { number: r.number }) : e;
	}
	await pool.query(`UPDATE ${T.p} SET status = 'exported', bank_state = 'sent', bank_ref = ?, bank_pack = ?, bank_status = ?, date_edit = NOW() WHERE id = ?`, [String(x.ref).slice(0, 64), x.pack ? String(x.pack).slice(0, 64) : null, x.status ? String(x.status).slice(0, 64) : null, r.id]);
	return { id: Number(r.id), bank: bank.title };
}

/** Прибрати з банку надісланий, ще не підписаний платіж. force — людина вже перевірила його в кабінеті банку */
async function withdraw(r, force) {
	if (r.bank_state === "sending") throw httpErr(409, "payments.e.sending", { number: r.number });
	if (!r.bank_ref || force) return;
	const bank = await require("./bank-api").payerById(r.id_connection);
	if (!bank) throw httpErr(409, "payments.e.bank_remove", { number: r.number, msg: { key: "payments.e.no_connection" } });
	try {
		await bank.api.remove(bank.ctx(), r.bank_ref);
	} catch (e) {
		if (!e.status) throw e;
		throw httpErr(409, "payments.e.bank_remove", { number: r.number, msg: e.vars && e.vars.msg ? e.vars.msg : { key: e.message, vars: e.vars } });
	}
}

/* ═══ Файл для банку ═══ */
async function exportFile(req, ids, format) {
	await ready();
	const f = formats.get(format);
	if (!f) throw httpErr(400, "payments.e.format");
	const uniq = [...new Set((ids || []).map(Number).filter((x) => x > 0))].slice(0, 1000);
	if (!uniq.length) throw httpErr(400, "payments.e.choose");
	const rows = await fullRows(uniq);
	if (rows.length !== uniq.length) throw httpErr(404, "payments.e.not_found");
	rows.forEach((r) => (assertOrg(req, r.id_organization), scope.assert(req, "accounts", r.id_account)));
	if (new Set(rows.map((r) => Number(r.id_organization))).size > 1) throw httpErr(400, "payments.e.one_org");
	const orders = rows.map((r) => {
		if (r.bank_ref || ["sending", "unknown"].includes(r.bank_state)) throw httpErr(409, "payments.e.in_bank", { number: r.number });
		if (!["ready", "exported"].includes(r.status)) throw httpErr(409, "payments.e.not_ready", { number: r.number });
		if (!r.account_number) throw httpErr(400, "payments.e.no_iban", { account: r.account_name });
		return forBank(r);
	});
	for (const o of orders) {
		const e = f.check(o);
		if (e) throw httpErr(400, "payments.e.export_row", { number: o.number, error: { key: e.key, vars: e.vars } });
	}
	const now = new Date().toISOString();
	const body = f.build(orders, { id: `GC${now.replace(/\D/g, "").slice(0, 14)}${crypto.randomBytes(3).toString("hex")}`.toUpperCase(), now });
	const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
	const name = `payments-${now.slice(0, 10)}-${orders.length === 1 ? orders[0].number : orders.length + "x"}.${f.ext}`;
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [ins] = await conn.query(`INSERT INTO ${T.b} (id_organization, format, file_name, mime, content, orders_count, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`, [rows[0].id_organization, format, name, f.mime, buf, orders.length, me(req)]);
		const [u] = await conn.query(`UPDATE ${T.p} SET status = 'exported', id_batch = ?, date_edit = NOW() WHERE id IN (?) AND status IN ('ready', 'exported')`, [ins.insertId, uniq]);
		if (u.affectedRows !== uniq.length) throw httpErr(409, "payments.e.state");
		await conn.commit();
		return { id_batch: Number(ins.insertId), file_name: name };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}
async function file(req, idBatch) {
	await ready();
	const [[b]] = await pool.query(`SELECT * FROM ${T.b} WHERE id = ?`, [Number(idBatch)]);
	if (!b) throw httpErr(404, "payments.e.not_found");
	assertOrg(req, b.id_organization);
	// У файлі можуть бути платежі з кількох рахунків — потрібен доступ до кожного
	if (scope.allowed(req, "accounts")) {
		const [used] = await pool.query(`SELECT DISTINCT id_account FROM ${T.p} WHERE id_batch = ?`, [b.id]);
		used.forEach((x) => scope.assert(req, "accounts", x.id_account));
	}
	return { name: b.file_name, mime: b.mime, content: b.content };
}

/* ═══ Виконання ═══ */
/**
 * Інструкція для рядка виписки (списання): той самий рахунок і сума, дата від дня документа до 30 днів після.
 * Збіг рахунку отримувача або його коду обов'язковий, якщо банк їх подає; якщо не подає — інструкція має бути єдиною.
 */
function pickForLine(rows, l) {
	const acc = account(l.counterparty_account);
	const code = account(l.counterparty_code);
	const byAcc = acc ? rows.filter((r) => account(r.receiver_account) === acc) : [];
	if (byAcc.length) return byAcc[0];
	const byCode = code ? rows.filter((r) => r.receiver_code && account(r.receiver_code) === code) : [];
	if (byCode.length === 1) return byCode[0];
	return !acc && !code && rows.length === 1 ? rows[0] : null;
}
async function findForLine(conn, l) {
	if (money.D(l.amount).sign() >= 0) return null;
	// Платіж, створений у банку через API: банк назвав його номер
	const refs = [l.pay_ref, l.bank_ref].filter(Boolean);
	if (refs.length) {
		const [[own]] = await conn.query(`SELECT * FROM ${T.p} WHERE id_account = ? AND status = 'exported' AND amount = ? AND (bank_ref IN (?) OR bank_pack IN (?)) ORDER BY id LIMIT 1 FOR UPDATE`, [l.id_account, money.D(l.amount).abs().toFixed(4), refs, refs]);
		if (own) return own;
	}
	const [rows] = await conn.query(
		`SELECT * FROM ${T.p} WHERE id_account = ? AND status IN ('ready', 'exported') AND amount = ? AND date_doc BETWEEN DATE_SUB(?, INTERVAL 30 DAY) AND DATE_ADD(?, INTERVAL 1 DAY) ORDER BY status = 'exported' DESC, date_doc, id FOR UPDATE`,
		[l.id_account, money.D(l.amount).abs().toFixed(4), l.line_date, l.line_date]
	);
	return pickForLine(rows, l);
}
const opFields = (r) => ({ id_cashflow_item: r.id_cashflow_item || null, id_supplier: r.id_supplier || null, id_client: r.id_client || null, id_contract: r.id_contract || null, item_code: r.id_cashflow_item ? null : { supplier: "suppliers", client: "refunds", tax: "taxes", employee: "salary" }[r.kind] || "expenses" });
const executed = (conn, id, idOp, date) => conn.query(`UPDATE ${T.p} SET status = 'executed', id_operation = ?, date_executed = ?, date_edit = NOW() WHERE id = ?`, [idOp, ymd(date), id]);
/** Обробку рядка виписки скасовано — інструкція знову чекає виконання */
const unexecute = (conn, idOps) => (idOps.length ? conn.query(`UPDATE ${T.p} SET status = IF(id_batch IS NULL AND bank_ref IS NULL, 'ready', 'exported'), id_operation = NULL, date_executed = NULL, date_edit = NOW() WHERE id_operation IN (?) AND status = 'executed'`, [idOps]) : null);

/** Виконана вручну (без виписки): створює операцію з грошима */
async function execute(req, id, date) {
	await ready();
	if (!isDate(date)) throw httpErr(400, "payments.e.date");
	const conn = await pool.getConnection();
	let op;
	try {
		await conn.beginTransaction();
		const r = await rowOf(req, id, conn, true);
		if (!["ready", "exported"].includes(r.status)) throw httpErr(409, "payments.e.state");
		const x = opFields(r);
		if (x.item_code) {
			const [[it]] = await conn.query(`SELECT id FROM ${T.it} WHERE code = ? LIMIT 1`, [x.item_code]);
			if (!it) x.item_code = "expenses";
		}
		op = await require("./money").insertSystem(conn, {
			id_organization: r.id_organization, type: "payment", op_date: `${date} 12:00:00`, id_account: r.id_account, amount: money.D(r.amount).toString(), currency: r.currency, ...x, id_employee: r.id_employee || null,
			counterparty: r.receiver_name, source: "payment_order", source_ref: `${r.id}:${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`, description: r.purpose, id_user: me(req),
		});
		await executed(conn, r.id, op.id, date);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	await require("./settlements").syncMoneyOpNow(op.id);
	return { id: Number(id), id_operation: Number(op.id), number: op.number };
}

module.exports = { KINDS, STATUSES, T, ready, registerCheck, normalize, get, list, receivers, save, markReady, reopen, cancel, copy, send, exportFile, file, pickForLine, findForLine, opFields, executed, unexecute, execute };
