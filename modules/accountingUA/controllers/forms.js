"use strict";

/**
 * Етап UA5 — первинні документи за українськими формами.
 *
 * Рахунок, видаткова накладна, акт і акт звірки вже є в ядрі (Документи замовлень, Взаєморозрахунки) —
 * сторінка лише посилається на них. Модуль додає:
 *   ПКО (КО-1) і ВКО (КО-2) — з операцій з грошима по касах (money_operations, рахунок типу cash):
 *     надходження → ПКО, видача → ВКО; номер видається один раз і більше не змінюється;
 *   журнал реєстрації ПКО і ВКО (КО-3) і касова книга (КО-4) за період;
 *   прибуткова накладна — з проведених документів надходження складу (products_stock_documents, receipt);
 *   авансовий звіт за формою наказу Мінфіну № 841 — друк звітів ядра (Підзвітні кошти, imprest_reports):
 *     залишок попереднього авансу, одержано, витрачено, залишок / перевитрата.
 *
 *   <prefix>modules_accountingua_forms — номери ПКО / ВКО (kind, рік, номер, операція, від кого / кому, підстава)
 */
const { pool, P, httpErr, isDate, ymd, addDays } = require("./db");
const { D } = require("../../../helpers/money");

const T = {
	f: `\`${P}modules_accountingua_forms\``,
	mo: `\`${P}money_operations\``,
	ma: `\`${P}money_accounts\``,
	cl: `\`${P}clients\``,
	sup: `\`${P}products_suppliers\``,
	u: `\`${P}users\``,
	org: `\`${P}organizations\``,
	ba: `\`${P}organizations_bank_accounts\``,
	sd: `\`${P}products_stock_documents\``,
	si: `\`${P}products_stock_documents_items\``,
	wh: `\`${P}products_warehouses\``,
	pr: `\`${P}products\``,
	pd: `\`${P}products_description\``,
	ir: `\`${P}imprest_reports\``,
	il: `\`${P}imprest_report_lines\``,
};
const KINDS = ["pko", "vko"];

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${T.f} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL COMMENT 'pko — ПКО, vko — ВКО',
			  year SMALLINT UNSIGNED NOT NULL,
			  number INT UNSIGNED NOT NULL,
			  doc_date DATE NOT NULL,
			  source_ref VARCHAR(64) NULL COMMENT 'money_operation:ID для ПКО / ВКО',
			  party VARCHAR(255) NULL,
			  basis VARCHAR(500) NULL,
			  amount DECIMAL(18,2) NOT NULL DEFAULT 0,
			  currency CHAR(3) NOT NULL DEFAULT 'UAH',
			  data JSON NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_number (id_organization, kind, year, number),
			  UNIQUE KEY uq_source (id_organization, kind, source_ref),
			  KEY idx_date (id_organization, kind, doc_date)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: номери і реквізити ПКО / ВКО'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}

const period = (from, to) => {
	if (!isDate(from) || !isDate(to) || from > to) throw httpErr(400, "modules.accountingUA.e.date");
	return [from, to];
};
const jsonOf = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const userName = (u) => [u.last_name, u.first_name, u.patronymic].filter(Boolean).join(" ").trim();

/** Наступний номер документа kind у році */
async function nextNumber(conn, idOrg, kind, year) {
	const [[r]] = await conn.query(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM ${T.f} WHERE id_organization = ? AND kind = ? AND year = ? FOR UPDATE`, [idOrg, kind, year]);
	return Number(r.n);
}

/* ═══ Каса: ПКО / ВКО ═══ */

/** Каси організації */
async function cashAccounts(idOrg) {
	const [rows] = await pool.query(`SELECT id, name, currency, id_user FROM ${T.ma} WHERE id_organization = ? AND type = 'cash' ORDER BY active DESC, sort_order, name`, [idOrg]);
	return rows.map((r) => ({ id: Number(r.id), name: r.name, currency: r.currency }));
}

/** Операції по касах за період з номерами ПКО / ВКО (якщо вже видані) */
/** allowed — каси, доступні користувачу (null — усі) */
async function cashList(idOrg, b, allowed = null) {
	await ensure();
	const [from, to] = period(b.from, b.to);
	const acc = Number(b.id_account) || null;
	// Надходження і переміщення в касу → ПКО; видача, комісія, переміщення з каси → ВКО
	const KIND = "IF(m.type = 'receipt' OR (m.type = 'transfer' AND m.id_account_to = a.id), 'pko', 'vko')";
	const [rows] = await pool.query(
		`SELECT m.id, ${KIND} AS kind, m.status, m.op_date, IF(m.type = 'transfer' AND m.id_account_to = a.id, COALESCE(m.amount_to, m.amount), m.amount) AS amount,
		        IF(m.type = 'transfer' AND m.id_account_to = a.id, COALESCE(m.currency_to, m.currency), m.currency) AS currency,
		        m.description, a.id AS id_account, a.name AS account,
		        COALESCE(c.display_name, s.name, NULLIF(TRIM(CONCAT_WS(' ', u.last_name, u.first_name, u.patronymic)), ''), m.counterparty) AS party,
		        f.id AS id_form, f.number
		   FROM ${T.mo} m
		   JOIN ${T.ma} a ON a.type = 'cash' AND a.id_organization = m.id_organization AND (a.id = m.id_account OR (m.type = 'transfer' AND a.id = m.id_account_to))
		   LEFT JOIN ${T.cl} c ON c.id = m.id_client
		   LEFT JOIN ${T.sup} s ON s.id = m.id_supplier
		   LEFT JOIN ${T.u} u ON u.id = m.id_employee
		   LEFT JOIN ${T.f} f ON f.id_organization = m.id_organization AND f.source_ref = CONCAT('money_operation:', m.id) AND f.kind = ${KIND}
		  WHERE m.id_organization = ? AND m.op_date >= ? AND m.op_date < DATE_ADD(?, INTERVAL 1 DAY) ${acc ? "AND a.id = ?" : ""}${allowed ? " AND a.id IN (?)" : ""}
		  ORDER BY m.op_date, m.id`,
		[idOrg, from, to, ...(acc ? [acc] : []), ...(allowed ? [allowed.length ? allowed : [0]] : [])]
	);
	return {
		rows: rows.map((r) => ({
			id: Number(r.id),
			kind: r.kind,
			void: r.status === "void",
			date: ymd(r.op_date),
			amount: D(r.amount).toFixed(2),
			currency: r.currency,
			id_account: Number(r.id_account),
			account: r.account,
			party: r.party || "",
			description: r.description || "",
			id_form: r.id_form ? Number(r.id_form) : null,
			number: r.number ? Number(r.number) : null,
		})),
	};
}

/** Видати номери ПКО / ВКО операціям без номера (у порядку дат) */
async function cashAssign(idOrg, b, allowed = null) {
	await ensure();
	const list = (await cashList(idOrg, b, allowed)).rows.filter((r) => !r.id_form && !r.void);
	const ids = Array.isArray(b.ids) && b.ids.length ? new Set(b.ids.map(Number)) : null;
	let created = 0;
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		for (const r of list) {
			if (ids && !ids.has(r.id)) continue;
			const year = Number(r.date.slice(0, 4));
			const n = await nextNumber(conn, idOrg, r.kind, year);
			const [res] = await conn.query(
				`INSERT IGNORE INTO ${T.f} (id_organization, kind, year, number, doc_date, source_ref, party, basis, amount, currency, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[idOrg, r.kind, year, n, r.date, `money_operation:${r.id}`, r.party.slice(0, 255) || null, r.description.slice(0, 500) || null, r.amount, r.currency]
			);
			created += res.affectedRows;
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	return { created };
}

/** Змінити "Від кого / Кому" і "Підставу" у виданому ПКО / ВКО */
async function cashSave(idOrg, b) {
	await ensure();
	const [res] = await pool.query(`UPDATE ${T.f} SET party = ?, basis = ?, data = ?, date_edit = NOW() WHERE id = ? AND id_organization = ? AND kind IN ('pko', 'vko')`, [
		String(b.party || "").slice(0, 255) || null,
		String(b.basis || "").slice(0, 500) || null,
		JSON.stringify({ attachment: String(b.attachment || "").slice(0, 255), document: String(b.document || "").slice(0, 255) }),
		Number(b.id),
		idOrg,
	]);
	if (!res.affectedRows) throw httpErr(404, "modules.accountingUA.e.not_found");
	return {};
}

/** Дані для друку ПКО / ВКО */
async function cashDoc(idOrg, id, allowed = null) {
	await ensure();
	const [[f]] = await pool.query(
		`SELECT f.*, m.id_account, m.id_account_to, m.status, a.name AS account FROM ${T.f} f
		   LEFT JOIN ${T.mo} m ON f.source_ref = CONCAT('money_operation:', m.id)
		   LEFT JOIN ${T.ma} a ON a.id = m.id_account
		  WHERE f.id = ? AND f.id_organization = ? AND f.kind IN ('pko', 'vko')`,
		[Number(id), idOrg]
	);
	if (!f) throw httpErr(404, "modules.accountingUA.e.not_found");
	if (allowed && !allowed.includes(Number(f.id_account)) && !allowed.includes(Number(f.id_account_to))) throw httpErr(403, "access.e.account");
	const data = jsonOf(f.data, {});
	return { kind: f.kind, number: Number(f.number), date: ymd(f.doc_date), party: f.party || "", basis: f.basis || "", amount: D(f.amount).toFixed(2), currency: f.currency, account: f.account || "", attachment: data.attachment || "", document: data.document || "", void: f.status === "void" };
}

/** Журнал реєстрації (КО-3) або касова книга (КО-4): операції каси з номерами і залишками */
async function cashBook(idOrg, b) {
	await ensure();
	const [from, to] = period(b.from, b.to);
	const idAcc = Number(b.id_account);
	const [[acc]] = await pool.query(`SELECT id, name, currency, opening_balance, opening_date FROM ${T.ma} WHERE id = ? AND id_organization = ? AND type = 'cash'`, [idAcc, idOrg]);
	if (!acc) throw httpErr(400, "modules.accountingUA.e.cash_account");
	const openDate = acc.opening_date ? ymd(acc.opening_date) : null;
	// Залишок до періоду: усі проведені операції з дати початку обліку каси
	const [[before]] = await pool.query(
		`SELECT COALESCE(SUM(CASE WHEN type = 'transfer' AND id_account_to = ? THEN COALESCE(amount_to, amount) WHEN type = 'receipt' AND id_account = ? THEN amount WHEN id_account = ? THEN -amount ELSE 0 END), 0) AS s
		   FROM ${T.mo} WHERE status = 'posted' AND (id_account = ? OR id_account_to = ?) AND op_date < ? ${openDate ? "AND op_date >= ?" : ""}`,
		openDate ? [idAcc, idAcc, idAcc, idAcc, idAcc, from, openDate] : [idAcc, idAcc, idAcc, idAcc, idAcc, from]
	);
	const list = (await cashList(idOrg, { from, to, id_account: idAcc })).rows.filter((r) => !r.void);
	let bal = D(acc.opening_balance).plus(before.s);
	const opening = bal.toFixed(2);
	let inSum = D(0);
	let outSum = D(0);
	const rows = list.map((r) => {
		if (r.kind === "pko") {
			bal = bal.plus(r.amount);
			inSum = inSum.plus(r.amount);
		} else {
			bal = bal.minus(r.amount);
			outSum = outSum.plus(r.amount);
		}
		return { ...r, balance: bal.toFixed(2) };
	});
	return { account: acc.name, currency: acc.currency, from, to, opening, closing: bal.toFixed(2), in: inSum.toFixed(2), out: outSum.toFixed(2), rows, unnumbered: rows.filter((r) => !r.number).length };
}

/* ═══ Прибуткова накладна ═══ */

async function receipts(idOrg, b) {
	const [from, to] = period(b.from, b.to);
	const [rows] = await pool.query(
		`SELECT d.id, d.number, d.external_number, d.date_document, d.currency, w.name AS warehouse, s.name AS supplier,
		        (SELECT COUNT(*) FROM ${T.si} i WHERE i.id_document = d.id) AS \`lines\`,
		        (SELECT SUM(i.qty * COALESCE(i.cost_price, 0)) FROM ${T.si} i WHERE i.id_document = d.id) AS total
		   FROM ${T.sd} d
		   JOIN ${T.wh} w ON w.id = d.id_warehouse
		   LEFT JOIN ${T.sup} s ON s.id = d.id_supplier
		  WHERE d.type = 'receipt' AND d.status = 'posted' AND (w.id_organization = ? OR w.id_organization IS NULL) AND d.date_document BETWEEN ? AND ?
		  ORDER BY d.date_document, d.id`,
		[idOrg, from, to]
	);
	return { rows: rows.map((r) => ({ id: Number(r.id), number: r.number, external_number: r.external_number || "", date: ymd(r.date_document), warehouse: r.warehouse, supplier: r.supplier || "", lines: Number(r.lines), total: D(r.total || 0).toFixed(2), currency: r.currency || "" })) };
}

async function receiptDoc(idOrg, id) {
	const [[d]] = await pool.query(
		`SELECT d.*, w.name AS warehouse, w.address AS warehouse_address, s.name AS supplier, s.tax_number AS supplier_code, s.address AS supplier_address
		   FROM ${T.sd} d JOIN ${T.wh} w ON w.id = d.id_warehouse LEFT JOIN ${T.sup} s ON s.id = d.id_supplier
		  WHERE d.id = ? AND d.type = 'receipt' AND (w.id_organization = ? OR w.id_organization IS NULL)`,
		[Number(id), idOrg]
	);
	if (!d) throw httpErr(404, "modules.accountingUA.e.not_found");
	const [items] = await pool.query(
		`SELECT i.qty, i.cost_price, i.batch_no, p.sku, (SELECT pd.name FROM ${T.pd} pd WHERE pd.id_product = i.id_product ORDER BY pd.id_lang LIMIT 1) AS name
		   FROM ${T.si} i LEFT JOIN ${T.pr} p ON p.id = i.id_product WHERE i.id_document = ? ORDER BY i.id`,
		[d.id]
	);
	let total = D(0);
	const lines = items.map((i, n) => {
		const sum = D(i.qty).times(i.cost_price || 0).round(2);
		total = total.plus(sum);
		return { n: n + 1, name: i.name || "", sku: i.sku || "", batch: i.batch_no || "", qty: D(i.qty).toString(), price: D(i.cost_price || 0).toFixed(2), sum: sum.toFixed(2) };
	});
	return { number: d.number, external_number: d.external_number || "", date: ymd(d.date_document), warehouse: d.warehouse, supplier: d.supplier || "", supplier_code: d.supplier_code || "", supplier_address: d.supplier_address || "", currency: d.currency || "UAH", comment: d.comment || "", lines, total: total.toFixed(2) };
}

/* ═══ Авансовий звіт (з ядра: Підзвітні кошти, imprest_reports) ═══ */

async function advances(idOrg, b) {
	const y = parseInt(b.year, 10) || new Date().getFullYear();
	const [rows] = await pool.query(
		`SELECT r.id, r.number, r.status, r.report_date, r.purpose, r.total, r.currency, TRIM(CONCAT_WS(' ', u.last_name, u.first_name, u.patronymic)) AS employee
		   FROM ${T.ir} r LEFT JOIN ${T.u} u ON u.id = r.id_employee
		  WHERE r.id_organization = ? AND YEAR(r.report_date) = ? AND r.status IN ('submitted', 'approved')
		  ORDER BY r.report_date DESC, r.id DESC`,
		[idOrg, y]
	);
	return { rows: rows.map((r) => ({ id: Number(r.id), number: r.number || String(r.id), status: r.status, date: ymd(r.report_date), employee: r.employee || "", purpose: r.purpose || "", total: D(r.total || 0).toFixed(2), currency: r.currency })) };
}

/** Сума операцій рахунку працівника (+ надходження на нього, − видачі з нього) за умовою */
const ACC_SUM = `COALESCE(SUM(CASE WHEN type = 'transfer' AND id_account_to = ? THEN COALESCE(amount_to, amount) WHEN type = 'receipt' AND id_account = ? THEN amount WHEN id_account = ? THEN -amount ELSE 0 END), 0)`;

/** Дані для друку авансового звіту за формою наказу Мінфіну № 841 */
async function advanceDoc(idOrg, id) {
	const [[r]] = await pool.query(
		`SELECT r.*, u.first_name, u.last_name, u.patronymic, u.position, a.opening_balance, a.opening_date
		   FROM ${T.ir} r LEFT JOIN ${T.u} u ON u.id = r.id_employee JOIN ${T.ma} a ON a.id = r.id_account
		  WHERE r.id = ? AND r.id_organization = ?`,
		[Number(id), idOrg]
	);
	if (!r) throw httpErr(404, "modules.accountingUA.e.not_found");
	const [items] = await pool.query(
		`SELECT l.line_date, l.amount, l.description, l.document, l.id_operation, COALESCE(s.name, l.counterparty) AS counterparty
		   FROM ${T.il} l LEFT JOIN ${T.sup} s ON s.id = l.id_supplier WHERE l.id_report = ? ORDER BY l.sort_order, l.id`,
		[r.id]
	);
	const date = ymd(r.report_date);
	const acc = Number(r.id_account);
	const own = items.map((l) => Number(l.id_operation)).filter(Boolean);
	const notOwn = own.length ? `AND id NOT IN (${own.map(() => "?").join(",")})` : "";
	// Початок звітного періоду — наступний день після попереднього звіту за цим рахунком
	const [[prev]] = await pool.query(
		`SELECT MAX(report_date) AS d FROM ${T.ir} WHERE id_account = ? AND status = 'approved' AND id <> ? AND (report_date < ? OR (report_date = ? AND id < ?))`,
		[acc, r.id, date, date, r.id]
	);
	const open = r.opening_date ? ymd(r.opening_date) : null;
	const start = prev && prev.d ? addDays(ymd(prev.d), 1) : open || "1970-01-01";
	const base = [acc, acc, acc];
	const [[bef]] = await pool.query(
		`SELECT ${ACC_SUM} AS s FROM ${T.mo} WHERE status = 'posted' AND (id_account = ? OR id_account_to = ?) AND op_date < ? ${open ? "AND op_date >= ?" : ""} ${notOwn}`,
		[...base, acc, acc, start, ...(open ? [open] : []), ...own]
	);
	const [[rec]] = await pool.query(
		`SELECT COALESCE(SUM(COALESCE(amount_to, amount)), 0) AS s FROM ${T.mo} WHERE status = 'posted' AND type = 'transfer' AND id_account_to = ? AND op_date >= ? AND op_date < DATE_ADD(?, INTERVAL 1 DAY) ${notOwn}`,
		[acc, start, date, ...own]
	);
	const doc = {
		number: r.number || String(r.id),
		status: r.status,
		date,
		employee: userName(r),
		position: r.position || "",
		purpose: r.purpose || "",
		currency: r.currency,
		balance_before: D(r.opening_balance || 0).plus(bef.s).toFixed(2),
		received: D(rec.s).toFixed(2),
		amount: D(r.total || 0).toFixed(2),
		lines: items.map((l, n) => ({ n: n + 1, date: ymd(l.line_date), document: l.document || "", description: [l.description, l.counterparty].filter(Boolean).join(" · "), amount: D(l.amount).toFixed(2) })),
	};
	return Object.assign(doc, advanceTotals(doc));
}

/** Підсумки авансового звіту: витрачено, залишок / перевитрата */
function advanceTotals(a) {
	const spent = D(a.amount);
	const avail = D(a.balance_before).plus(a.received);
	const diff = avail.minus(spent);
	return { spent: spent.toFixed(2), available: avail.toFixed(2), remainder: diff.gte(0) ? diff.toFixed(2) : "0.00", overspent: diff.gte(0) ? "0.00" : diff.abs().toFixed(2) };
}

/* ═══ Реквізити організації для друку ═══ */

/** date — дата документа: відповідальні особи беруться ті, що діяли на цю дату */
async function orgDetails(org, date) {
	const [[o]] = await pool.query(`SELECT name_full, name_short, address_legal FROM ${T.org} WHERE id = ?`, [org.id]);
	const [[ba]] = await pool.query(`SELECT account_number, bank_name FROM ${T.ba} WHERE id_organization = ? AND active = 1 ORDER BY is_default DESC, sort LIMIT 1`, [org.id]);
	const people = await require("../../../controllers/organizations/organizations").responsiblesOn(org.id, date);
	const who = (r) => people[r] || {};
	return {
		name: (o && (o.name_full || o.name_short)) || org.name,
		code: org.edrpou || org.rnokpp || "",
		address: (o && o.address_legal) || "",
		director: who("director").name || "",
		director_title: who("director").title || "",
		accountant: who("chief_accountant").name || "",
		cashier: who("cashier").name || "",
		signer: who("signer").name || who("director").name || "",
		iban: (ba && ba.account_number) || "",
		bank: (ba && ba.bank_name) || "",
	};
}

module.exports = { KINDS, T, ensure, cashAccounts, cashList, cashAssign, cashSave, cashDoc, cashBook, receipts, receiptDoc, advances, advanceDoc, advanceTotals, orgDetails };
