"use strict";

/**
 * Документи контролюючих органів: податкові повідомлення-рішення (ППР), вимоги, запити, повідомлення про перевірку, рішення.
 * Документ вноситься вручну (офіційного каналу отримання немає), файл зберігається разом з карткою.
 * Строки в робочих днях від дня, наступного за днем отримання (святкові дні враховує бухгалтер, строк можна змінити):
 *   ППР   — сплата 10 днів (п. 57.3 ПКУ) і скарга 10 днів (п. 56.3); скарга зупиняє строк сплати (п. 56.15);
 *   запит — відповідь 15 днів (п. 73.3).
 *   <prefix>modules_accountingua_tax_letters
 */
const zlib = require("zlib");
const money = require("../../../helpers/money");
const { pool, P, httpErr, isDate, ymd, addDays, today } = require("./db");

const TL = `\`${P}modules_accountingua_tax_letters\``;
const { D } = money;
const KINDS = ["ppr", "demand", "request", "audit", "decision", "other"];
const TAXES = ["vat", "profit", "pit", "single", "levy", "esv"];
const STATUSES = ["new", "work", "appealed", "done", "cancelled"];
const TERMS = { ppr: 10, request: 15 };
const APPEAL_DAYS = 10;
const MAX_FILE = 5 * 1024 * 1024;

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${TL} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(12) NOT NULL COMMENT 'ppr, demand, request, audit, decision, other',
			  number VARCHAR(64) NOT NULL DEFAULT '',
			  date_doc DATE NOT NULL,
			  date_received DATE NOT NULL COMMENT 'День вручення',
			  tax VARCHAR(12) NOT NULL DEFAULT '',
			  amount_tax DECIMAL(18,2) NOT NULL DEFAULT 0,
			  amount_fine DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'Штраф і пеня',
			  deadline DATE NULL COMMENT 'Строк сплати або відповіді',
			  status VARCHAR(12) NOT NULL DEFAULT 'new',
			  date_appeal DATE NULL,
			  date_closed DATE NULL,
			  note VARCHAR(1000) NULL,
			  file_name VARCHAR(200) NULL,
			  file MEDIUMBLOB NULL COMMENT 'gzip',
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, status, deadline)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: документи контролюючих органів'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}
const plus = (d, n) => {
	let x = d;
	for (let i = 0; i < n; ) {
		x = addDays(x, 1);
		if (![0, 6].includes(new Date(`${x}T00:00:00Z`).getUTCDay())) i++;
	}
	return x;
};
/** Строки документа: { deadline, appeal_by } */
const terms = (kind, received) => ({ deadline: TERMS[kind] ? plus(received, TERMS[kind]) : null, appeal_by: kind === "ppr" ? plus(received, APPEAL_DAYS) : null });
const isOpen = (x) => ["new", "work"].includes(x.status);

function shape(x) {
	const received = ymd(x.date_received);
	return {
		id: Number(x.id), kind: x.kind, number: x.number, date_doc: ymd(x.date_doc), date_received: received, tax: x.tax, amount_tax: D(x.amount_tax).toFixed(2), amount_fine: D(x.amount_fine).toFixed(2), total: D(x.amount_tax).plus(x.amount_fine).toFixed(2),
		deadline: ymd(x.deadline), appeal_by: terms(x.kind, received).appeal_by, status: x.status, date_appeal: ymd(x.date_appeal), date_closed: ymd(x.date_closed), note: x.note || "", file_name: x.file_name || "",
	};
}
const COLS = "id, kind, number, date_doc, date_received, tax, amount_tax, amount_fine, deadline, status, date_appeal, date_closed, note, file_name";
/** Документи року отримання і всі незакриті */
async function list(idOrg, year) {
	await ensure();
	const y = parseInt(year, 10) || Number(today().slice(0, 4));
	const [rows] = await pool.query(`SELECT ${COLS} FROM ${TL} WHERE id_organization = ? AND (date_received BETWEEN ? AND ? OR status IN ('new', 'work', 'appealed')) ORDER BY date_received DESC, id DESC`, [idOrg, `${y}-01-01`, `${y}-12-31`]);
	return { rows: rows.map(shape), today: today() };
}
const amount = (v) => {
	const s = String(v ?? "").replace(/\s/g, "").replace(",", ".") || "0";
	if (!money.isNumeric(s) || D(s).sign() < 0) throw httpErr(400, "modules.accountingUA.e.amount");
	return D(s).round(2).toFixed(2);
};
async function save(req, idOrg, b) {
	await ensure();
	const id = Number(b.id) || 0;
	const [[cur]] = id ? await pool.query(`SELECT id FROM ${TL} WHERE id = ? AND id_organization = ?`, [id, idOrg]) : [[null]];
	if (id && !cur) throw httpErr(404, "modules.accountingUA.e.not_found");
	if (!KINDS.includes(b.kind) || !STATUSES.includes(b.status || "new")) throw httpErr(400, "modules.accountingUA.e.status");
	if (!isDate(b.date_doc) || !isDate(b.date_received) || b.date_received < b.date_doc || b.date_received > today()) throw httpErr(400, "modules.accountingUA.e.date");
	for (const k of ["deadline", "date_appeal"]) if (b[k] && !isDate(b[k])) throw httpErr(400, "modules.accountingUA.e.date");
	const status = b.status || "new";
	if (status === "appealed" && !b.date_appeal) throw httpErr(400, "modules.accountingUA.e.appeal_date");
	const row = {
		kind: b.kind, number: String(b.number || "").trim().slice(0, 64), date_doc: b.date_doc, date_received: b.date_received, tax: TAXES.includes(b.tax) ? b.tax : "", amount_tax: amount(b.amount_tax), amount_fine: amount(b.amount_fine),
		deadline: b.deadline || terms(b.kind, b.date_received).deadline, status, date_appeal: b.date_appeal || null, date_closed: ["done", "cancelled"].includes(status) ? (isDate(b.date_closed) ? b.date_closed : today()) : null, note: String(b.note || "").trim().slice(0, 1000) || null,
	};
	if (b.file && b.file.b64) {
		const buf = Buffer.from(String(b.file.b64), "base64");
		if (!buf.length || buf.length > MAX_FILE) throw httpErr(400, "modules.accountingUA.e.file_size");
		Object.assign(row, { file_name: String(b.file.name || "file").replace(/[\\/]/g, "_").slice(0, 200), file: zlib.gzipSync(buf) });
	}
	if (id) await pool.query(`UPDATE ${TL} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
	else await pool.query(`INSERT INTO ${TL} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_organization: idOrg, id_user: req && req.user ? Number(req.user.userId || req.user.id) || null : null }]);
	return list(idOrg, b.year);
}
async function remove(idOrg, b) {
	await ensure();
	await pool.query(`DELETE FROM ${TL} WHERE id = ? AND id_organization = ?`, [Number(b.id), idOrg]);
	return list(idOrg, b.year);
}
async function file(idOrg, id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT file_name, file FROM ${TL} WHERE id = ? AND id_organization = ?`, [Number(id), idOrg]);
	if (!x || !x.file) throw httpErr(404, "modules.accountingUA.e.not_found");
	return { file: x.file_name, b64: zlib.gunzipSync(x.file).toString("base64") };
}

/** Пункти податкового календаря: сплата за ППР і вимогами, відповідь на решту документів */
async function calendar(idOrg, year) {
	await ensure();
	const [rows] = await pool.query(`SELECT ${COLS} FROM ${TL} WHERE id_organization = ? AND status IN ('new', 'work') AND deadline BETWEEN ? AND ?`, [idOrg, `${year}-01-01`, `${year}-12-31`]);
	return rows.map(shape).map((x) => {
		const pay = ["ppr", "demand"].includes(x.kind) && !D(x.total).isZero();
		return { code: pay ? "tax_letter_pay" : "tax_letter_answer", kind: pay ? "pay" : "other", tax: pay ? x.tax : "", period: `${year}:${x.id}`, date: x.deadline, date_original: null, amount: pay ? x.total : null, final: pay, status: "planned", url: "/modules/accountingUA/reports/", qty: null, title: `modules.accountingUA.cal.${pay ? "tax_letter_pay" : "tax_letter_answer"}` };
	});
}
/** Незакриті документи зі строком: { overdue, soon } — soon: до 5 днів, для ППР ще й строк скарги */
async function attention(idOrg) {
	const now = today();
	const near = addDays(now, 5);
	const { rows } = await list(idOrg, now.slice(0, 4));
	const open = rows.filter((x) => isOpen(x) && x.deadline);
	return { overdue: open.filter((x) => x.deadline < now), soon: open.filter((x) => x.deadline >= now && x.deadline <= near) };
}

module.exports = { KINDS, TAXES, STATUSES, list, save, remove, file, calendar, attention, _test: { terms } };
