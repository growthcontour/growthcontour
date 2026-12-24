"use strict";

/**
 * Зупинені ПН / РК (пункт 47; постанова КМУ № 1165 про зупинення реєстрації ПН / РК).
 *
 * Таблиця <prefix>modules_accountingua_vat_blocks — одна справа на ПН / РК:
 *   дата зупинення, текст квитанції; пояснення й копії документів (дата подання, перелік документів);
 *   рішення комісії (очікується / зареєстровано / відмовлено, дата й номер рішення);
 *   оскарження (немає / адміністративне / судове, дата подання, результат), примітка.
 *
 * Строки:
 *   пояснення й копії документів — протягом 365 календарних днів від дати зупинення;
 *   рішення комісії — 5 робочих днів від подання пояснень;
 *   адміністративне оскарження відмови — 10 робочих днів від рішення, розгляд скарги — 10 робочих днів.
 * Рішення "зареєстровано" або задоволена скарга переводять ПН у стан "зареєстрована", відмова — у "відхилена".
 * Квитанція "зупинено" з імпорту квитанцій відкриває справу автоматично.
 */
const { pool, P, T, httpErr, isDate, ymd, addDays, today } = require("./db");

const TB = `\`${P}modules_accountingua_vat_blocks\``;
const DECISIONS = ["pending", "registered", "refused"];
const APPEALS = ["none", "administrative", "court"];
const APPEAL_RESULTS = ["pending", "satisfied", "rejected"];
const EXPLAIN_DAYS = 365;
const DECISION_WORKDAYS = 5;
const APPEAL_WORKDAYS = 10;

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await require("./db").ensure();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TB} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_invoice BIGINT UNSIGNED NOT NULL,
			  date_blocked DATE NOT NULL,
			  receipt TEXT NULL COMMENT 'Квитанція про зупинення (текст, критерії ризиковості)',
			  explanation_date DATE NULL COMMENT 'Дата подання пояснень і копій документів',
			  documents JSON NULL COMMENT '[{ name, date }] — перелік поданих документів',
			  decision VARCHAR(12) NOT NULL DEFAULT 'pending' COMMENT 'pending, registered, refused',
			  decision_date DATE NULL,
			  decision_number VARCHAR(64) NULL,
			  appeal VARCHAR(16) NOT NULL DEFAULT 'none' COMMENT 'none, administrative, court',
			  appeal_date DATE NULL,
			  appeal_result VARCHAR(12) NOT NULL DEFAULT 'pending' COMMENT 'pending, satisfied, rejected',
			  appeal_result_date DATE NULL,
			  note VARCHAR(1000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_invoice (id_invoice),
			  KEY idx_org (id_organization, date_blocked)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Зупинені ПН / РК: пояснення, рішення, оскарження'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/** Додати n робочих днів (без субот і неділь; святкові дні не враховуються — строк перевіряє бухгалтер) */
function addWorkdays(d, n) {
	let x = d;
	let left = n;
	while (left > 0) {
		x = addDays(x, 1);
		const w = new Date(x + "T00:00:00Z").getUTCDay();
		if (w !== 0 && w !== 6) left--;
	}
	return x;
}

/** Строки справи: пояснення, рішення комісії, оскарження, розгляд скарги */
function terms(b) {
	return {
		explain_by: addDays(b.date_blocked, EXPLAIN_DAYS),
		decision_by: b.explanation_date ? addWorkdays(b.explanation_date, DECISION_WORKDAYS) : null,
		appeal_by: b.decision === "refused" && b.decision_date ? addWorkdays(b.decision_date, APPEAL_WORKDAYS) : null,
		appeal_decision_by: b.appeal === "administrative" && b.appeal_date ? addWorkdays(b.appeal_date, APPEAL_WORKDAYS) : null,
	};
}

function shape(r) {
	const b = {
		id: Number(r.id),
		id_invoice: Number(r.id_invoice),
		date_blocked: ymd(r.date_blocked),
		receipt: r.receipt || "",
		explanation_date: ymd(r.explanation_date),
		documents: Array.isArray(r.documents) ? r.documents : r.documents ? JSON.parse(r.documents) : [],
		decision: r.decision,
		decision_date: ymd(r.decision_date),
		decision_number: r.decision_number || "",
		appeal: r.appeal,
		appeal_date: ymd(r.appeal_date),
		appeal_result: r.appeal_result,
		appeal_result_date: ymd(r.appeal_result_date),
		note: r.note || "",
	};
	return { ...b, terms: terms(b) };
}

async function invoice(idOrg, idInvoice) {
	const [[x]] = await pool.query(`SELECT id, status, sent_date, date FROM ${T.vi} WHERE id = ? AND id_organization = ? AND direction = 'out'`, [Number(idInvoice), Number(idOrg)]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	return x;
}

/** Справа ПН (або null) */
async function get(idOrg, idInvoice) {
	await ensure();
	await invoice(idOrg, idInvoice);
	const [[r]] = await pool.query(`SELECT * FROM ${TB} WHERE id_invoice = ? AND id_organization = ?`, [Number(idInvoice), Number(idOrg)]);
	return { item: r ? shape(r) : null };
}

/** Відкрити справу, якщо її ще немає (квитанція про зупинення або стан "зупинена" вручну) */
async function open(idOrg, idInvoice, date, receipt) {
	await ensure();
	await pool.query(
		`INSERT INTO ${TB} (id_organization, id_invoice, date_blocked, receipt, date_add, date_edit) VALUES (?, ?, ?, ?, NOW(), NOW())
		 ON DUPLICATE KEY UPDATE receipt = COALESCE(VALUES(receipt), receipt), date_edit = NOW()`,
		[Number(idOrg), Number(idInvoice), isDate(date) ? date : today(), receipt ? String(receipt).slice(0, 20000) : null]
	);
}

/** Перелік документів з рядків "назва | дата" */
function cleanDocs(list) {
	return (Array.isArray(list) ? list : [])
		.slice(0, 100)
		.map((d) => ({ name: String((d && d.name) || "").trim().slice(0, 300), date: isDate(d && d.date) ? d.date : null }))
		.filter((d) => d.name);
}

function clean(b) {
	const date = (k) => {
		if (!b[k]) return null;
		if (!isDate(b[k])) throw httpErr(400, "modules.accountingUA.e.date");
		return b[k];
	};
	const row = {
		date_blocked: date("date_blocked"),
		explanation_date: date("explanation_date"),
		documents: JSON.stringify(cleanDocs(b.documents)),
		decision: DECISIONS.includes(b.decision) ? b.decision : "pending",
		decision_date: date("decision_date"),
		decision_number: String(b.decision_number || "").trim().slice(0, 64) || null,
		appeal: APPEALS.includes(b.appeal) ? b.appeal : "none",
		appeal_date: date("appeal_date"),
		appeal_result: APPEAL_RESULTS.includes(b.appeal_result) ? b.appeal_result : "pending",
		appeal_result_date: date("appeal_result_date"),
		note: String(b.note || "").trim().slice(0, 1000) || null,
	};
	if (!row.date_blocked) throw httpErr(400, "modules.accountingUA.e.block_date");
	if (row.explanation_date && row.explanation_date < row.date_blocked) throw httpErr(400, "modules.accountingUA.e.block_order");
	if (row.decision !== "pending" && !row.decision_date) throw httpErr(400, "modules.accountingUA.e.block_decision_date");
	if (row.decision_date && row.decision_date < row.date_blocked) throw httpErr(400, "modules.accountingUA.e.block_order");
	if (row.appeal !== "none") {
		if (row.decision !== "refused") throw httpErr(400, "modules.accountingUA.e.block_appeal");
		if (!row.appeal_date) throw httpErr(400, "modules.accountingUA.e.block_appeal_date");
		if (row.appeal_date < row.decision_date) throw httpErr(400, "modules.accountingUA.e.block_order");
	} else (row.appeal_date = null), (row.appeal_result = "pending"), (row.appeal_result_date = null);
	if (row.appeal_result !== "pending" && !row.appeal_result_date) throw httpErr(400, "modules.accountingUA.e.block_decision_date");
	return row;
}

/** Стан ПН за справою: зареєстрована (рішення або задоволена скарга), відхилена (відмова), зупинена (розгляд) */
function statusOf(row) {
	if (row.decision === "registered" || (row.appeal !== "none" && row.appeal_result === "satisfied")) return "registered";
	if (row.decision === "refused") return "rejected";
	return "blocked";
}

async function save(idOrg, idInvoice, b, idUser) {
	await ensure();
	const x = await invoice(idOrg, idInvoice);
	const row = clean(b || {});
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(
			`INSERT INTO ${TB} SET ?, id_organization = ?, id_invoice = ?, id_user = ?, date_add = NOW(), date_edit = NOW()
			 ON DUPLICATE KEY UPDATE date_blocked = VALUES(date_blocked), explanation_date = VALUES(explanation_date), documents = VALUES(documents),
			   decision = VALUES(decision), decision_date = VALUES(decision_date), decision_number = VALUES(decision_number), appeal = VALUES(appeal),
			   appeal_date = VALUES(appeal_date), appeal_result = VALUES(appeal_result), appeal_result_date = VALUES(appeal_result_date), note = VALUES(note),
			   id_user = VALUES(id_user), date_edit = NOW()`,
			[row, Number(idOrg), Number(idInvoice), idUser || null]
		);
		const st = statusOf(row);
		if (st === "registered") {
			// Датою реєстрації вважається дата подання на реєстрацію (дата надсилання або, якщо не відома, дата зупинення)
			const regDate = ymd(x.sent_date) || row.date_blocked;
			await conn.query(`UPDATE ${T.vi} SET status = 'registered', reg_date = COALESCE(reg_date, ?), date_edit = NOW() WHERE id = ?`, [regDate, x.id]);
		} else await conn.query(`UPDATE ${T.vi} SET status = ?, date_edit = NOW() WHERE id = ?`, [st, x.id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	await require("./vat").touched({ ...x, direction: "out" });
	return get(idOrg, idInvoice);
}

/**
 * Рядки перевірок (формат checks) для зупинених ПН періоду:
 *   block_explain — пояснення ще не подано (строк 365 днів);
 *   block_waiting — рішення комісії прострочене (5 робочих днів від пояснень);
 *   block_appeal — відмова без оскарження, строк адміністративного оскарження;
 *   block_appeal_waiting — скарга не розглянута в строк (10 робочих днів);
 *   block_open — ПН у стані "зупинена" без справи.
 */
async function checksBlocks(idOrg, from, to) {
	await ensure();
	const now = today();
	const [rows] = await pool.query(
		`SELECT b.*, v.number, v.date AS inv_date, v.status AS inv_status FROM ${TB} b JOIN ${T.vi} v ON v.id = b.id_invoice
		  WHERE b.id_organization = ? AND v.date BETWEEN ? AND ? AND v.status IN ('blocked', 'rejected')`,
		[Number(idOrg), from, to]
	);
	const out = [];
	for (const r of rows) {
		const b = shape(r);
		const base = { id: b.id_invoice, number: r.number, date: ymd(r.inv_date) };
		const t = b.terms;
		if (b.decision === "pending" && !b.explanation_date) out.push({ level: t.explain_by < now ? "danger" : "warning", code: "block_explain", ...base, deadline: t.explain_by });
		else if (b.decision === "pending" && t.decision_by && t.decision_by < now) out.push({ level: "info", code: "block_waiting", ...base, deadline: t.decision_by });
		else if (b.decision === "refused" && b.appeal === "none" && t.appeal_by) out.push({ level: t.appeal_by < now ? "info" : "warning", code: "block_appeal", ...base, deadline: t.appeal_by });
		else if (b.appeal === "administrative" && b.appeal_result === "pending" && t.appeal_decision_by && t.appeal_decision_by < now) out.push({ level: "info", code: "block_appeal_waiting", ...base, deadline: t.appeal_decision_by });
	}
	// Зупинені без справи (стан змінено вручну до появи справ) — нагадування відкрити справу
	const [bare] = await pool.query(
		`SELECT v.id, v.number, v.date FROM ${T.vi} v LEFT JOIN ${TB} b ON b.id_invoice = v.id
		  WHERE v.id_organization = ? AND v.direction = 'out' AND v.status = 'blocked' AND b.id IS NULL AND v.date BETWEEN ? AND ?`,
		[Number(idOrg), from, to]
	);
	for (const v of bare) out.push({ level: "warning", code: "block_open", id: Number(v.id), number: v.number, date: ymd(v.date) });
	return out;
}

module.exports = { DECISIONS, APPEALS, APPEAL_RESULTS, ensure, get, open, save, checksBlocks, terms, _test: { addWorkdays, clean, statusOf, terms } };
