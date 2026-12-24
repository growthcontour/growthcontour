"use strict";

/**
 * Передача звітів і ПН / РК у кабінет банку (Приват24 для бізнесу → "Електронна звітність") на підпис і подання.
 *   Система не підписує звітів: файл підписує і надсилає до ДПС людина в кабінеті банку, тому стан звіту після передачі
 *   не змінюється — "Подано" ставить людина, результат дають квитанції.
 *   <prefix>modules_accountingua_uploads — журнал передач: що, куди, коли, контрольна сума SHA-256.
 */
const crypto = require("crypto");
const { pool, P, httpErr } = require("./db");
const bankApi = require("../../../controllers/finance/bank-api");

const U = `\`${P}modules_accountingua_uploads\``;
const MAX = 10;

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(`CREATE TABLE IF NOT EXISTS ${U} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_report INT UNSIGNED NULL,
			  id_submission INT UNSIGNED NULL,
			  id_invoice BIGINT UNSIGNED NULL COMMENT 'ПН / РК',
			  service VARCHAR(128) NOT NULL COMMENT 'Назва підключення',
			  file_name VARCHAR(100) NOT NULL,
			  sha256 CHAR(64) NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_report (id_report),
			  KEY idx_invoice (id_invoice)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: звіти, передані в кабінет банку'`)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}
const uid = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const codeOf = (org) => {
	const code = org.edrpou || org.rnokpp;
	if (!code) throw httpErr(400, "modules.accountingUA.e.org_ipn");
	return code;
};
/** files — [{ file, b64 }], перший — основний */
async function push(req, org, idConnection, files, row) {
	const list = files.map((f) => ({ name: f.file, buffer: Buffer.from(f.b64, "base64") }));
	const r = await bankApi.uploadReport(org.id, idConnection, { code: codeOf(org), files: list });
	await pool.query(`INSERT INTO ${U} SET ?, date_add = NOW()`, [{ ...row, id_organization: org.id, service: r.service, file_name: list[0].name.slice(0, 100), sha256: crypto.createHash("sha256").update(list[0].buffer).digest("hex"), id_user: uid(req) }]);
	return r.service;
}

async function report(req, org, b) {
	await ensure();
	const reports = require("./reports");
	const x = await reports.get(org.id, b.id);
	// Поданий звіт удруге не передається; чернетка ще змінюється
	if (x.status !== "ready") throw httpErr(409, "modules.accountingUA.up.e_state");
	const r = await reports.exportXml(req, org, x.id, { sti: b.sti });
	const s = await require("./submissions").lastFormed(x.id);
	const service = await push(req, org, b.id_connection, r.files, { id_report: x.id, id_submission: s });
	await require("./submissions").setChannel(s, "bank");
	return { service, warnings: r.warnings || [] };
}
/** ПН / РК — кожна окремим файлом; помилка однієї не зупиняє інших. Частинами до MAX: банк приймає запит на секунду */
async function invoices(req, org, b, say) {
	await ensure();
	const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean))];
	if (!ids.length || ids.length > MAX) throw httpErr(400, "modules.accountingUA.e.not_found");
	const vat = require("./vat");
	const out = { done: 0, errors: [], stop: false };
	for (const id of ids) {
		let number = String(id);
		try {
			const x = await vat.get(org.id, id);
			number = x.number;
			if (x.direction !== "out" || !["draft", "ready"].includes(x.status)) throw httpErr(409, "modules.accountingUA.up.e_state");
			const files = await require("./xml").exportXml(org, [id], { sti: b.sti });
			await push(req, org, b.id_connection, files.files, { id_invoice: id });
			out.done++;
		} catch (e) {
			if (!e.status) require("../../../logging/logging").error("[accountingUA upload]", id, e);
			out.errors.push({ number, message: say(e) });
			// Ключ недійсний чи немає зв'язку: решта дасть ту саму помилку
			if (!e.status || e.auth || e.status >= 500) {
				out.stop = true;
				break;
			}
		}
	}
	return out;
}
/** Останні передачі: Map ключ → { service, date } */
async function lastOf(column, ids) {
	const out = new Map();
	if (!ids.length) return out;
	await ensure();
	const [rows] = await pool.query(`SELECT ${column} AS k, service, date_add FROM ${U} WHERE ${column} IN (?) ORDER BY id`, [ids]);
	for (const r of rows) out.set(Number(r.k), { service: r.service, date: String(r.date_add).replace(" ", "T").slice(0, 16) });
	return out;
}

module.exports = { MAX, report, invoices, lastOf };
