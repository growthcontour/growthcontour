"use strict";

/**
 * Подання звітів і квитанції ДПС.
 *   Кожне вивантаження XML зберігається як подання: файли з контрольною сумою SHA-256, підписант, автор. Надсилання — через
 *   Кабінет або програму звітності, тому канал, дата й ідентифікатор відправлення записуються вручну чи з квитанцій.
 *   Стани: formed → sent → delivered (квитанція № 1) → accepted / rejected (квитанція № 2). Звіт прийнято лише за квитанцією № 2.
 *
 *   <prefix>modules_accountingua_submissions       — подання звіту
 *   <prefix>modules_accountingua_submissions_files — файли подання (gzip)
 *   <prefix>modules_accountingua_receipts          — квитанції звітів і ПН / РК; повторний файл не дублюється (SHA-256)
 */
const crypto = require("crypto");
const zlib = require("zlib");
const { pool, P, T, httpErr, isDate, ymd, today } = require("./db");

const S = `\`${P}modules_accountingua_submissions\``;
const F = `\`${P}modules_accountingua_submissions_files\``;
const R = `\`${P}modules_accountingua_receipts\``;
const TR = `\`${P}modules_accountingua_reports\``;
const CHANNELS = ["cabinet", "bank", "medoc", "vchasno", "sota", "other"];
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await require("./db").ensure();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${S} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_report INT UNSIGNED NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'formed' COMMENT 'formed, sent, delivered, accepted, rejected',
			  snapshot VARCHAR(40) NOT NULL DEFAULT '' COMMENT 'Розрахунок і тип звіту, з яких сформовано файли',
			  signer_name VARCHAR(255) NULL,
			  signer_code VARCHAR(16) NULL,
			  date_signed DATETIME NULL,
			  channel VARCHAR(12) NULL COMMENT 'cabinet, bank, medoc, vchasno, sota, other',
			  external_id VARCHAR(100) NULL COMMENT 'Ідентифікатор відправлення',
			  date_sent DATETIME NULL,
			  date_delivered DATETIME NULL COMMENT 'Квитанція № 1',
			  date_result DATETIME NULL COMMENT 'Квитанція № 2',
			  reg_number VARCHAR(64) NULL,
			  reason TEXT NULL COMMENT 'Причина відмови',
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_report (id_report),
			  KEY idx_org (id_organization, status)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: подання звітів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${F} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_submission INT UNSIGNED NOT NULL,
			  num TINYINT UNSIGNED NOT NULL COMMENT '1 — основний документ',
			  form VARCHAR(16) NOT NULL COMMENT 'Код і версія форми',
			  file_name VARCHAR(100) NOT NULL,
			  sha256 CHAR(64) NOT NULL,
			  content MEDIUMBLOB NOT NULL COMMENT 'XML, gzip',
			  PRIMARY KEY (id),
			  KEY idx_submission (id_submission),
			  KEY idx_file (file_name)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: файли поданих звітів'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${R} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_report INT UNSIGNED NULL,
			  id_submission INT UNSIGNED NULL,
			  id_invoice BIGINT UNSIGNED NULL COMMENT 'ПН / РК',
			  num TINYINT UNSIGNED NULL COMMENT '1 — доставка, 2 — результат',
			  result VARCHAR(12) NOT NULL COMMENT 'delivered, accepted, rejected, blocked',
			  date_receipt DATETIME NULL,
			  reg_number VARCHAR(64) NULL,
			  reason TEXT NULL,
			  file_name VARCHAR(200) NOT NULL DEFAULT '',
			  sha256 CHAR(64) NOT NULL,
			  content MEDIUMTEXT NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_content (id_organization, sha256),
			  KEY idx_report (id_report),
			  KEY idx_invoice (id_invoice)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: квитанції ДПС'`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/* ═══ Розбір квитанції ═══ */
const MONTHS = { січня: 1, лютого: 2, березня: 3, квітня: 4, травня: 5, червня: 6, липня: 7, серпня: 8, вересня: 9, жовтня: 10, листопада: 11, грудня: 12 };
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", laquo: '"', raquo: '"' };
/** Текст квитанції без розмітки; абзаци — з нового рядка */
function plain(s) {
	return String(s || "")
		.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, "")
		.replace(/<(br|\/p|\/div|\/tr|\/h\d|\/li)\b[^>]*>/gi, "\n")
		.replace(/<[^>]*>/g, " ")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
		.replace(/&(\w+);/g, (m, n) => ENT[n.toLowerCase()] || m)
		.replace(/[ \t\u00a0]+/g, " ")
		.replace(/ ?\r?\n ?/g, "\n");
}
/** Перша дата після позиції: 10.02.2026 12:30:15, 10022026 12:30:15 або 10 лютого 2026 12:30:15 → YYYY-MM-DD HH:MM:SS */
function dateIn(text) {
	const re = new RegExp(`(?<!\\d)(?:(\\d{2})[./-](\\d{2})[./-](20\\d{2})|(\\d{2})(\\d{2})(20\\d{2})(?=\\s+\\d{2}:)|(\\d{1,2})\\s+(${Object.keys(MONTHS).join("|")})\\s+(20\\d{2}))(?!\\d)(?:[^\\d]{1,12}(\\d{2}:\\d{2})(:\\d{2})?)?`, "gi");
	for (const m of text.matchAll(re)) {
		const [d, mo, y] = m[1] ? [m[1], m[2], m[3]] : m[4] ? [m[4], m[5], m[6]] : [m[7].padStart(2, "0"), String(MONTHS[m[8].toLowerCase()]).padStart(2, "0"), m[9]];
		if (isDate(`${y}-${mo}-${d}`)) return `${y}-${mo}-${d} ${m[10] || "00:00"}${m[10] ? m[11] || ":00" : ":00"}`;
	}
	return null;
}
/**
 * Квитанція ДПС → { num, result, date, reg, reason }. Квитанція № 1 підтверджує лише доставку: у ній є фраза про майбутній
 * результат квитанції № 2, тому номер визначає перша згадка. result: delivered, accepted, rejected, blocked або "".
 */
function parseReceipt(content) {
	const text = plain(content);
	// Приписка квитанції № 1 про очікування другої на результат не впливає
	const body = text.replace(/через певний час подбайте[\s\S]{0,300}?електронного документ[ау]\.?/gi, " ");
	const low = body.toLowerCase();
	const head = /квитанці[яї]\s*(?:№|n|no)?\s*\.?\s*([12])(?!\d)/i.exec(text);
	const bad = /не\s*прийнят[оаи]|відмовлен|відмов[аиу]\s|відхилен|не\s*зареєстрован|(?<!без\s)помилк[иаоу]\s*(?:у|в|:|при)|(?<!не\s)виявлен\S*\s+помил/.test(low);
	const stopped = /реєстраці\S*\s+(?:\S+\s+){0,12}зупинен|зупинен\S*\s+(?:\S+\s+){0,6}реєстрац/.test(low);
	const good = /прийнят[оаи]|зареєстрован[оаи]/.test(low);
	const only = /збережено на центральному рівні|доставлен/.test(low);
	const num = head ? Number(head[1]) : bad || stopped ? 2 : only ? 1 : good ? 2 : null;
	const result = stopped ? "blocked" : bad ? "rejected" : num === 1 && (good || only) ? "delivered" : good ? "accepted" : only ? "delivered" : "";
	const near = /(результат обробки|прийнят[оаи]|зареєстрован[оаи]|доставлен|зупинен)/i.exec(body);
	const date = (near && dateIn(body.slice(near.index))) || dateIn(body);
	const reg = /реєстраційн\S*\s*(?:номер|№)[^\d\n]{0,30}(\d{4,})/i.exec(body);
	const reason = ["rejected", "blocked"].includes(result)
		? body.split("\n").map((l) => l.trim()).filter((l) => /помил|причин|не відповіда|не прийнят|відмов|критері|зупинен|невірн|неправильн|відсутн/i.test(l)).join("\n").slice(0, 2000) || null
		: null;
	return { num, result, date, reg: reg ? reg[1] : null, reason };
}

/* ═══ Подання ═══ */
const uid = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const last = async (idReport) => (await pool.query(`SELECT * FROM ${S} WHERE id_report = ? ORDER BY id DESC LIMIT 1`, [idReport]))[0][0] || null;

async function drop(ids) {
	if (!ids.length) return;
	await pool.query(`DELETE FROM ${F} WHERE id_submission IN (?)`, [ids]);
	await pool.query(`DELETE FROM ${S} WHERE id IN (?)`, [ids]);
}
/** Зберегти вивантажені файли; попереднє ненадіслане подання звіту замінюється */
/** Файли із зарплатою людей зберігаються зашифрованими; відкритий вміст починається з ознаки gzip */
const hrDb = require("../../../controllers/hr/db");
const packFile = (buf, secret) => (secret ? hrDb.seal(zlib.gzipSync(buf).toString("base64")) : zlib.gzipSync(buf));
const unpackFile = (c) => zlib.gunzipSync(c[0] === 0x1f && c[1] === 0x8b && c[2] === 0x08 ? c : Buffer.from(hrDb.open(c), "base64"));
const snapshotOf = (x) => `${x.computed_at || ""}|${x.doc_stan}`;
async function record(req, idOrg, report, files, signer) {
	const idReport = report.id;
	await ensure();
	const [old] = await pool.query(`SELECT id FROM ${S} WHERE id_report = ? AND status = 'formed'`, [idReport]);
	await drop(old.map((x) => x.id));
	const [r] = await pool.query(`INSERT INTO ${S} (id_organization, id_report, snapshot, signer_name, signer_code, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [idOrg, idReport, snapshotOf(report), (signer && signer.name) || null, (signer && signer.code) || null, uid(req)]);
	for (const [i, f] of files.entries()) {
		const buf = Buffer.from(f.b64, "base64");
		const form = /([JFS]\d{7})/.exec(f.file.replace(/^\d{14}/, ""));
		await pool.query(`INSERT INTO ${F} (id_submission, num, form, file_name, sha256, content) VALUES (?, ?, ?, ?, ?, ?)`, [r.insertId, i + 1, form ? form[1] : "", f.file.slice(0, 100), sha(buf), packFile(buf, require("./reports").isPit(report.code))]);
	}
	return r.insertId;
}
/** Стан звіту змінено вручну: те саме — у його останньому поданні */
async function follow(report, status, regNumber) {
	await ensure();
	const s = await last(report.id);
	if (!s) return;
	if (status === "sent") {
		// Файл, сформований до перерахунку, не відповідає звіту
		if (s.status === "formed" && s.snapshot !== snapshotOf(report)) throw httpErr(409, "modules.accountingUA.e.submission_stale");
		await pool.query(`UPDATE ${S} SET status = 'sent', date_sent = COALESCE(date_sent, NOW()) WHERE id = ? AND status = 'formed'`, [s.id]);
	}
	if (status === "ready") await pool.query(`UPDATE ${S} SET status = 'formed', date_sent = NULL WHERE id = ? AND status = 'sent'`, [s.id]);
	if (["accepted", "rejected"].includes(status)) await pool.query(`UPDATE ${S} SET status = ?, date_result = COALESCE(date_result, NOW()), reg_number = COALESCE(?, reg_number) WHERE id = ?`, [status, regNumber || null, s.id]);
}
async function removeOf(idReport) {
	await ensure();
	const [rows] = await pool.query(`SELECT id FROM ${S} WHERE id_report = ?`, [idReport]);
	await drop(rows.map((x) => x.id));
	await pool.query(`DELETE FROM ${R} WHERE id_report = ?`, [idReport]);
}

/** Дата й час бази без перерахунку поясів: YYYY-MM-DDTHH:MM */
const dt = (v) => (v ? String(v).replace(" ", "T").slice(0, 16) : null);
/** Подання звіту з файлами і квитанціями, останнє — перше */
async function list(idOrg, idReport) {
	await ensure();
	const [rows] = await pool.query(`SELECT * FROM ${S} WHERE id_organization = ? AND id_report = ? ORDER BY id DESC`, [idOrg, Number(idReport)]);
	const [files] = rows.length ? await pool.query(`SELECT id, id_submission, form, file_name, sha256 FROM ${F} WHERE id_submission IN (?) ORDER BY num`, [rows.map((x) => x.id)]) : [[]];
	const [rec] = await pool.query(`SELECT id, id_submission, num, result, date_receipt, reg_number, reason, file_name FROM ${R} WHERE id_organization = ? AND id_report = ? ORDER BY id`, [idOrg, Number(idReport)]);
	const up = await require("./uploads").lastOf("id_submission", rows.map((x) => Number(x.id)));
	const receipt = (r) => ({ id: Number(r.id), num: r.num === null ? null : Number(r.num), result: r.result, date: dt(r.date_receipt), reg_number: r.reg_number || "", reason: r.reason || "", file_name: r.file_name });
	return {
		rows: rows.map((s) => ({
			id: Number(s.id), status: s.status, signer: [s.signer_name, s.signer_code].filter(Boolean).join(", "), date_signed: dt(s.date_signed), channel: s.channel || "", external_id: s.external_id || "", date_add: dt(s.date_add),
			date_sent: dt(s.date_sent), date_delivered: dt(s.date_delivered), date_result: dt(s.date_result), reg_number: s.reg_number || "", reason: s.reason || "",
			uploaded: up.get(Number(s.id)) || null,
			files: files.filter((f) => Number(f.id_submission) === Number(s.id)).map((f) => ({ id: Number(f.id), form: f.form, file_name: f.file_name, sha256: f.sha256 })),
			receipts: rec.filter((r) => Number(r.id_submission) === Number(s.id)).map(receipt),
		})),
		// Квитанції звітів, вивантажених до появи архіву подань
		receipts: rec.filter((r) => r.id_submission === null).map(receipt),
	};
}
async function save(idOrg, b) {
	await ensure();
	const [[s]] = await pool.query(`SELECT * FROM ${S} WHERE id = ? AND id_organization = ?`, [Number(b.id), idOrg]);
	if (!s) throw httpErr(404, "modules.accountingUA.e.not_found");
	const at = (v) => {
		if (!v) return null;
		if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) || !isDate(v.slice(0, 10)) || v.slice(0, 10) > today()) throw httpErr(400, "modules.accountingUA.e.date");
		return `${v.replace("T", " ")}:00`;
	};
	const row = { channel: CHANNELS.includes(b.channel) ? b.channel : null, external_id: String(b.external_id || "").trim().slice(0, 100) || null, date_signed: at(b.date_signed) };
	if (s.status !== "formed") row.date_sent = at(b.date_sent) || s.date_sent;
	await pool.query(`UPDATE ${S} SET ? WHERE id = ?`, [row, s.id]);
	return list(idOrg, s.id_report);
}
/** Щойно сформоване подання звіту, яке ще не надіслано */
async function lastFormed(idReport) {
	const s = await last(idReport);
	return s && s.status === "formed" ? Number(s.id) : null;
}
const setChannel = (id, channel) => pool.query(`UPDATE ${S} SET channel = ? WHERE id = ?`, [channel, id]);
/** Файли останнього подання — поданий звіт вивантажується таким, яким був */
async function filesOf(idReport) {
	await ensure();
	const s = await last(idReport);
	if (!s || s.status === "formed") return null;
	const [rows] = await pool.query(`SELECT file_name, content FROM ${F} WHERE id_submission = ? ORDER BY num`, [s.id]);
	return rows.length ? rows.map((f) => ({ file: f.file_name, b64: unpackFile(f.content).toString("base64") })) : null;
}
async function file(req, idOrg, id) {
	await ensure();
	const [[f]] = await pool.query(`SELECT f.file_name, f.content, r.code FROM ${F} f JOIN ${S} s ON s.id = f.id_submission JOIN ${TR} r ON r.id = s.id_report WHERE f.id = ? AND s.id_organization = ?`, [Number(id), idOrg]);
	if (!f) throw httpErr(404, "modules.accountingUA.e.not_found");
	const reports = require("./reports");
	if (reports.isPit(f.code) && !reports.seesPayroll(req)) throw httpErr(403, "modules.accountingUA.e.payroll_right");
	return { file: f.file_name, b64: unpackFile(f.content).toString("base64") };
}
async function receiptText(idOrg, id) {
	await ensure();
	const [[r]] = await pool.query(`SELECT content FROM ${R} WHERE id = ? AND id_organization = ?`, [Number(id), idOrg]);
	if (!r) throw httpErr(404, "modules.accountingUA.e.not_found");
	return { text: plain(r.content).replace(/\n{3,}/g, "\n\n").trim() };
}

/** Зберегти квитанцію; повертає false, якщо такий файл уже є */
async function store(req, row, r, f) {
	await ensure();
	const text = String(f.content || "").slice(0, 200000);
	const [x] = await pool.query(`INSERT IGNORE INTO ${R} SET ?, date_add = NOW()`, [{ ...row, num: r.num, result: r.result, date_receipt: r.date, reg_number: r.reg, reason: r.reason, file_name: String(f.name || "").slice(0, 200), sha256: sha(text), content: text, id_user: uid(req) }]);
	return x.affectedRows > 0;
}
/** Квитанції звітів: подання шукається за назвою файлу в тексті квитанції */
async function importReceipts(req, org, list_) {
	await ensure();
	await require("./reports").ensure();
	const res = { matched: 0, repeated: 0, unmatched: [] };
	const [files] = await pool.query(`SELECT f.file_name, f.num, s.id AS id_submission, s.id_report FROM ${F} f JOIN ${S} s ON s.id = f.id_submission WHERE s.id_organization = ? ORDER BY s.id DESC`, [org.id]);
	const [old] = await pool.query(`SELECT id AS id_report, file_name FROM ${TR} WHERE id_organization = ? AND file_name IS NOT NULL ORDER BY id DESC`, [org.id]);
	for (const o of old) for (const [i, n] of o.file_name.split(" ").entries()) if (n && !files.some((x) => x.id_report === o.id_report)) files.push({ file_name: n, num: i + 1, id_submission: null, id_report: o.id_report });
	for (const f of (Array.isArray(list_) ? list_ : []).slice(0, 100)) {
		const text = plain(String(f.content || "").slice(0, 200000)).toUpperCase();
		const r = parseReceipt(f.content);
		const hit = files.find((x) => text.includes(x.file_name.replace(/\.xml$/i, "").toUpperCase()));
		if (!hit || !r.result) {
			res.unmatched.push({ file: String(f.name || "").slice(0, 200), status: r.result || "unknown" });
			continue;
		}
		if (!(await store(req, { id_organization: org.id, id_report: hit.id_report, id_submission: hit.id_submission }, r, f))) {
			res.repeated++;
			continue;
		}
		res.matched++;
		await apply(hit, r);
	}
	return res;
}
/** Квитанція змінює стан подання і звіту. Прийняття додатка не означає прийняття декларації */
async function apply(hit, r) {
	const result = r.result === "blocked" ? "rejected" : r.result;
	if (result === "accepted" && Number(hit.num) !== 1) return;
	const at = r.date || `${today()} 00:00:00`;
	if (hit.id_submission) {
		const set = result === "delivered" ? `status = IF(status IN ('formed', 'sent'), 'delivered', status), date_delivered = ?, date_sent = COALESCE(date_sent, ?)` : `status = ?, date_result = ?, reg_number = COALESCE(?, reg_number), reason = ?`;
		await pool.query(`UPDATE ${S} SET ${set} WHERE id = ?`, result === "delivered" ? [at, at, hit.id_submission] : [result, at, r.reg, r.reason, hit.id_submission]);
		const s = await last(hit.id_report);
		// Квитанція попереднього подання не змінює стану звіту, поданого повторно
		if (s && Number(s.id) !== Number(hit.id_submission)) return;
	}
	if (result === "delivered") await pool.query(`UPDATE ${TR} SET status = 'sent', date_sent = COALESCE(date_sent, ?), date_edit = NOW() WHERE id = ? AND status IN ('draft', 'ready')`, [at, hit.id_report]);
	else await pool.query(`UPDATE ${TR} SET status = ?, reg_number = COALESCE(?, reg_number), date_sent = COALESCE(date_sent, ?), date_edit = NOW() WHERE id = ?`, [result, r.reg, at, hit.id_report]);
}

/** Звіти, надіслані понад days днів тому, без квитанції № 2 */
async function waiting(idOrg, days) {
	await ensure();
	const [rows] = await pool.query(`SELECT code, year, n, date_sent FROM ${TR} WHERE id_organization = ? AND status = 'sent' AND date_sent < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY date_sent`, [idOrg, days]);
	return rows.map((r) => ({ code: r.code, year: Number(r.year), n: Number(r.n), date: ymd(r.date_sent) }));
}

module.exports = { lastFormed, setChannel, CHANNELS, ensure, record, filesOf, follow, removeOf, list, save, file, receiptText, store, importReceipts, waiting, parseReceipt, _test: { plain, dateIn } };
