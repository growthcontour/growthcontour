"use strict";

/**
 * Збережені звіти: назва, параметри, формат і — за потреби — розсилка за розкладом.
 *   <prefix>reports_presets. Період зберігається відносним (range: "prev_month", "30"…), тому щоразу беруться свіжі дати;
 *   вибрані вручну дати лишаються сталими.
 *   Спільний звіт бачать і запускають колеги з правом на цей звіт; змінює і видаляє автор (або reports.edit).
 * Розклад: щодня, щотижня (weekday 1..7) або щомісяця (day 1..28, 0 — останній день) о вказаній годині. Звіт рахується від
 *   імені автора з його теперішніми правами: втратив право — звіт не сформується, автор отримає сповіщення.
 *   Адреси поза компанією (не e-mail активних користувачів) може вказати лише той, хто має reports.edit.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const defs = require("./definitions");
const jobs = require("./jobs");
const { isEmail } = require("../../helpers/security");
const T = `\`${P}reports_presets\``;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const json = (v) => (v && typeof v === "string" ? JSON.parse(v) : v || null);
const FREQ = ["daily", "weekly", "monthly"];

let schema = null;
function ready() {
	if (!schema)
		schema = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${T} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_user INT UNSIGNED NOT NULL,
			  report VARCHAR(48) NOT NULL,
			  name VARCHAR(255) NOT NULL,
			  params JSON NOT NULL,
			  format VARCHAR(8) NOT NULL DEFAULT 'xlsx',
			  is_shared TINYINT(1) NOT NULL DEFAULT 0,
			  schedule JSON NULL COMMENT 'freq, hour, weekday, day, emails',
			  locale VARCHAR(8) NOT NULL DEFAULT 'uk',
			  id_lang INT UNSIGNED NOT NULL DEFAULT 1,
			  last_run DATE NULL COMMENT 'День останнього запуску за розкладом',
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_user (id_user),
			  KEY idx_report (report, is_shared)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Збережені звіти і розсилка'`
			)
			.catch((e) => {
				schema = null;
				throw e;
			});
	return schema;
}

const canEdit = (req, r) => Number(r.id_user) === Number(jobs.userOf(req)) || jobs.can(req.user, ["reports", "edit"]);
/** Звіт, який користувач може відкрити: власний або спільний з правом на його вид */
async function rowOf(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T} WHERE id = ?`, [id]);
	const def = r && defs.BY_KEY.get(r.report);
	if (!def || !jobs.can(req.user, def.perm) || !(Number(r.id_user) === Number(jobs.userOf(req)) || Number(r.is_shared) || jobs.can(req.user, ["reports", "edit"]))) throw httpErr(404, "reports.e.not_found");
	return r;
}

async function list(req) {
	await ready();
	const keys = jobs.allowed(req.user).map((d) => d.key);
	if (!keys.length) return { rows: [] };
	const me = Number(jobs.userOf(req));
	const [rows] = await pool.query(
		`SELECT r.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author FROM ${T} r LEFT JOIN ${P}users u ON u.id = r.id_user WHERE r.report IN (?) AND (r.id_user = ? OR r.is_shared = 1) ORDER BY r.name, r.id`,
		[keys, me]
	);
	return {
		rows: rows.map((r) => {
			const edit = canEdit(req, r);
			const s = json(r.schedule);
			// Адреси розсилки бачить лише той, хто може її змінити
			return { id: Number(r.id), report: r.report, name: r.name, params: json(r.params) || {}, format: r.format, is_shared: !!Number(r.is_shared), own: Number(r.id_user) === me, can_edit: edit, author: r.author || "", schedule: s ? (edit ? s : { freq: s.freq, hour: s.hour, weekday: s.weekday, day: s.day }) : null };
		}),
	};
}

async function cleanSchedule(req, s) {
	if (!s || !FREQ.includes(s.freq)) return null;
	const parts = [...new Set(String(s.emails || "").split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
	const bad = parts.find((x) => !isEmail(x));
	if (bad || !parts.length || parts.length > 20) throw httpErr(400, bad ? "reports.e.email" : "reports.e.emails", { email: bad || "" });
	if (!jobs.can(req.user, ["reports", "edit"])) {
		const [own] = await pool.query(`SELECT LOWER(email) AS email FROM ${P}users WHERE active = 1 AND LOWER(email) IN (?)`, [parts]);
		const alien = parts.find((x) => !own.some((u) => u.email === x));
		if (alien) throw httpErr(403, "reports.e.outside", { email: alien });
	}
	const int = (v, min, max, d) => {
		const x = parseInt(v, 10);
		return Number.isInteger(x) && x >= min && x <= max ? x : d;
	};
	return { freq: s.freq, hour: int(s.hour, 0, 23, 8), weekday: int(s.weekday, 1, 7, 1), day: int(s.day, 0, 28, 1), emails: parts.join(", ") };
}

async function save(req, b) {
	await ready();
	const def = defs.BY_KEY.get(String(b.report));
	if (!def || !jobs.can(req.user, def.perm)) throw httpErr(403, "reports.e.forbidden");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "reports.e.name");
	const params = defs.parseParams(def, b.params);
	// Відносний період — без сталих дат: вони рахуються в день запуску
	if (params.range) (delete params.date_from, delete params.date_to);
	const format = jobs.FORMATS.includes(b.format) ? b.format : "xlsx";
	if (format === "pdf" && !require("../documents/pdf").available()) throw httpErr(409, "documents.e.pdf_off");
	const schedule = await cleanSchedule(req, b.schedule);
	const row = { report: def.key, name, params: JSON.stringify(params), format, is_shared: b.is_shared ? 1 : 0, schedule: schedule ? JSON.stringify(schedule) : null };
	const locale = String(req.getLocale ? req.getLocale() : "uk").slice(0, 8);
	if (b.id) {
		const cur = await rowOf(req, Number(b.id));
		if (!canEdit(req, cur)) throw httpErr(403, "reports.e.forbidden");
		// Звіт надсилається від імені автора: чужу розсилку можна вимкнути, але не змінити адресатів його даних
		if (Number(cur.id_user) !== Number(jobs.userOf(req)) && schedule && JSON.stringify(schedule) !== JSON.stringify(json(cur.schedule))) throw httpErr(403, "reports.e.owner");
		await pool.query(`UPDATE ${T} SET ?, date_edit = NOW() WHERE id = ?`, [row, cur.id]);
		return { id: Number(cur.id), schedule };
	}
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T} WHERE id_user = ?`, [jobs.userOf(req)]);
	if (Number(n) >= 200) throw httpErr(409, "reports.e.too_many");
	const [r] = await pool.query(`INSERT INTO ${T} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, id_user: jobs.userOf(req), locale, id_lang: req.user.id_lang || 1 }]);
	return { id: Number(r.insertId), schedule };
}
async function remove(req, id) {
	const r = await rowOf(req, id);
	if (!canEdit(req, r)) throw httpErr(403, "reports.e.forbidden");
	await pool.query(`DELETE FROM ${T} WHERE id = ?`, [r.id]);
	return {};
}
/** Сформувати зараз — від імені того, хто натиснув, без розсилки */
async function run(req, id) {
	const r = await rowOf(req, id);
	return jobs.create(req, { report: r.report, title: r.name, params: json(r.params), format: r.format, is_shared: !!Number(r.is_shared) });
}

/* ═══ Розклад ═══ */
/** Чи час надсилати: now = { date: "YYYY-MM-DD", hour }; last — день останнього запуску. Пропущена година надолужується того ж дня */
function isDue(s, now, last) {
	if (!s || !FREQ.includes(s.freq) || now.hour < Number(s.hour) || (last && last >= now.date)) return false;
	const d = new Date(now.date + "T00:00:00Z");
	if (s.freq === "weekly") return (d.getUTCDay() || 7) === Number(s.weekday);
	if (s.freq === "monthly") {
		const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
		return d.getUTCDate() === (Number(s.day) || end);
	}
	return true;
}
async function runDue() {
	await ready();
	const tz = require("../../core/timezone").TZ;
	const now = { date: require("../finance/settlements").today(), hour: Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date())) };
	const [rows] = await pool.query(`SELECT r.*, DATE_FORMAT(r.last_run, '%Y-%m-%d') AS last FROM ${T} r WHERE r.schedule IS NOT NULL AND (r.last_run IS NULL OR r.last_run < ?)`, [now.date]);
	let started = 0;
	for (const r of rows) {
		const s = json(r.schedule);
		const def = defs.BY_KEY.get(r.report);
		if (!def || !isDue(s, now, r.last)) continue;
		// День позначається до запуску: другий процес не надішле звіт удруге
		const [u] = await pool.query(`UPDATE ${T} SET last_run = ? WHERE id = ? AND (last_run IS NULL OR last_run < ?)`, [now.date, r.id, now.date]);
		if (!u.affectedRows) continue;
		try {
			const user = await jobs.actor(r.id_user, r.id_lang);
			if (!user) continue; // користувача вимкнено
			if (!require("../authorization/actions").can({ user }, "export")) continue; // право на експорт забрали — розсилка зупиняється
			await jobs.insert({ def, params: defs.parseParams(def, json(r.params)), format: r.format, title: r.name, idUser: r.id_user, user, shared: !!Number(r.is_shared), locale: r.locale, idLang: r.id_lang, mailTo: s.emails, idPreset: r.id });
			started++;
		} catch (e) {
			require("../../logging/logging").error("[reports schedule]", r.id, e);
		}
	}
	return started;
}

module.exports = { ready, list, save, remove, run, runDue, _test: { isDue } };
