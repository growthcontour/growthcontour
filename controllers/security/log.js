"use strict";
/**
 * Журнал безпеки: входи й збої входу, 2FA, паролі, права й групи, користувачі, сеанси,
 * API-ключі й токени прийому, вебхуки, масовий експорт, заблоковані запити (CSRF), цілісність системи, квоти.
 *
 *   const security = require("../security/log");
 *   security.record(req, "api_key_created", { id_key: 5, name: "Site" });              // користувач і IP — з req
 *   security.record(null, "integrity_failed", { files: 3 }, { id_user: null, ip: "" });  // системна подія
 *
 * Запис — у <P>users_security_events (event_type — значення з EVENTS; нові значення додаються в кінець enum у database.sql).
 * Події з рівнем "high" одразу йдуть отримувачам оповіщень моніторингу (подія "security"),
 * не частіше одного разу на хвилину для того самого типу події (решта — в журналі).
 * Запис ніколи не ламає основну дію: помилки лише в журнал застосунку.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");

const P = config.get("configDatabase").prefix;
const T = "`" + P + "users_security_events`";
const LOCALE = process.env.APP_LOCALE || "uk";

/** Тип події → рівень: info — для історії, warn — варто глянути, high — оповіщення одразу */
const EVENTS = {
	login_success: "info",
	login_failed_invalid_password: "warn",
	login_failed_unknown_user: "warn",
	login_failed_invalid_2fa: "warn",
	login_blocked: "high",
	login_inactive: "warn",
	invalid_request: "info",
	login_system_error: "warn",
	password_changed: "warn",
	"2fa_enabled": "info",
	"2fa_disabled": "high",
	password_reset_requested: "info",
	email_change_requested: "warn",
	email_changed: "high",
	// 0.0.0.8
	tfa_backup_regenerated: "warn",
	password_set_by_admin: "high",
	permission_changed: "high",
	group_saved: "high",
	group_deleted: "high",
	user_groups_changed: "high",
	user_organizations_changed: "high",
	user_scopes_changed: "high",
	group_template_applied: "high",
	action_denied: "warn",
	user_invited: "warn",
	user_created: "warn",
	user_deleted: "high",
	sessions_revoked: "warn",
	api_key_created: "high",
	api_key_updated: "warn",
	api_key_revoked: "warn",
	webhook_saved: "warn",
	webhook_deleted: "warn",
	intake_token_created: "high",
	intake_token_changed: "warn",
	intake_token_revoked: "warn",
	order_token_created: "high",
	order_token_changed: "warn",
	order_token_revoked: "warn",
	mass_export: "warn",
	csrf_blocked: "warn",
	integrity_failed: "high",
	quota_exceeded: "warn",
};
const LEVELS = ["info", "warn", "high"];

const ipOf = (req) => String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || "").replace(/^::ffff:/, "").slice(0, 45);
const uaOf = (req) => String((req && req.headers && req.headers["user-agent"]) || "").slice(0, 512);
const userOf = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);

const lastAlert = new Map();

function title(event, details) {
	const name = i18n.__({ phrase: "security.ev." + event, locale: LOCALE });
	return i18n.__({ phrase: "security.alert_title", locale: LOCALE }, { event: name === "security.ev." + event ? event : name, user: details && details.user_name ? details.user_name : "" });
}

async function alert(event, row) {
	const now = Date.now();
	if (now - (lastAlert.get(event) || 0) < 60e3) return;
	lastAlert.set(event, now);
	const parts = [];
	if (row.id_user) parts.push("ID " + row.id_user);
	if (row.ip) parts.push("IP " + row.ip);
	const d = row.details || {};
	for (const [k, v] of Object.entries(d).slice(0, 6)) if (v !== null && v !== undefined && typeof v !== "object") parts.push(k + ": " + String(v).slice(0, 80));
	await require("../common/monitoring")
		.alert("security", { title: title(event, d), message: parts.join(" · ").slice(0, 1000), url: "/settings/system/#security" })
		.catch((e) => logging.error(e));
}

/** Типи подій, яких ще немає в колонці event_type (enum): додаються в кінець, наявні значення не змінюються */
async function ready() {
	const [[c]] = await pool.query("SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'event_type'", [`${P}users_security_events`]);
	if (!c || !/^enum\(/i.test(c.type)) return;
	const have = [...String(c.type).matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
	const add = Object.keys(EVENTS).filter((e) => !have.includes(e));
	if (add.length) await pool.query(`ALTER TABLE ${T} MODIFY COLUMN event_type ENUM(${[...have, ...add].map((e) => pool.escape(e)).join(", ")}) ${c.nullable === "YES" ? "NULL" : "NOT NULL"}`);
}

/**
 * Записати подію. req — для користувача, IP і браузера (може бути null для системних подій);
 * opts.id_user / opts.ip — перекрити (наприклад, подія про іншого користувача або невідомий користувач при вході).
 */
async function record(req, event, details = {}, opts = {}) {
	if (!Object.prototype.hasOwnProperty.call(EVENTS, event)) {
		logging.warn({ module: "security", event }, "unknown security event");
		return;
	}
	const row = {
		id_user: opts.id_user !== undefined ? opts.id_user : userOf(req),
		ip: opts.ip !== undefined ? String(opts.ip || "").slice(0, 45) : ipOf(req),
		ua: opts.ua !== undefined ? String(opts.ua || "").slice(0, 512) : uaOf(req),
		details: details && typeof details === "object" ? details : {},
	};
	// Хто виконав дію, якщо вона над іншим користувачем
	if (req && req.user && opts.id_user !== undefined && opts.id_user !== userOf(req)) row.details = { ...row.details, by_user: userOf(req) };
	try {
		await pool.query(`INSERT INTO ${T} (id_user, ip_address, event_type, user_agent, details, created_at) VALUES (?, ?, ?, ?, ?, NOW())`, [
			row.id_user || null,
			row.ip,
			event,
			row.ua || null,
			JSON.stringify(row.details).slice(0, 60000),
		]);
	} catch (e) {
		logging.error({ module: "security", event, err: e }, "security event not saved");
	}
	if (EVENTS[event] === "high") alert(event, row).catch(() => {});
}

/**
 * Список для вкладки "Безпека": фільтри event, level, id_user, ip, q (у деталях), from / to; сторінки.
 */
async function list(f = {}) {
	const where = ["1=1"];
	const args = [];
	if (f.event && Object.prototype.hasOwnProperty.call(EVENTS, f.event)) {
		where.push("e.event_type = ?");
		args.push(f.event);
	}
	if (f.level && LEVELS.includes(f.level)) {
		const types = Object.keys(EVENTS).filter((k) => EVENTS[k] === f.level);
		where.push("e.event_type IN (?)");
		args.push(types);
	}
	if (Number(f.id_user) > 0) {
		where.push("e.id_user = ?");
		args.push(Number(f.id_user));
	}
	if (f.ip) {
		where.push("e.ip_address = ?");
		args.push(String(f.ip).slice(0, 45));
	}
	if (f.q) {
		where.push("(e.details LIKE ? OR u.email LIKE ?)");
		const like = "%" + String(f.q).slice(0, 100).replace(/[\\%_]/g, (c) => "\\" + c) + "%";
		args.push(like, like);
	}
	if (/^\d{4}-\d{2}-\d{2}/.test(String(f.from || ""))) {
		where.push("e.created_at >= ?");
		args.push(String(f.from).slice(0, 10) + " 00:00:00");
	}
	if (/^\d{4}-\d{2}-\d{2}/.test(String(f.to || ""))) {
		where.push("e.created_at <= ?");
		args.push(String(f.to).slice(0, 10) + " 23:59:59");
	}
	const size = Math.min(500, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const from = `${T} e LEFT JOIN \`${P}users\` u ON u.id = e.id_user`;
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where.join(" AND ")}`, args);
	const [rows] = await pool.query(
		`SELECT e.id, e.created_at, e.event_type, e.id_user, e.ip_address, e.user_agent, e.details,
		        u.email, TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user_name
		   FROM ${from} WHERE ${where.join(" AND ")} ORDER BY e.id DESC LIMIT ? OFFSET ?`,
		[...args, size, (page - 1) * size]
	);
	return {
		last_page: Math.max(1, Math.ceil(Number(n) / size)),
		total: Number(n),
		data: rows.map((r) => ({
			id: r.id,
			at: r.created_at,
			event: r.event_type,
			level: EVENTS[r.event_type] || "info",
			id_user: r.id_user,
			user: r.user_name || r.email || "",
			email: r.email || "",
			ip: r.ip_address,
			ua: r.user_agent || "",
			details: typeof r.details === "string" ? safeJson(r.details) : r.details || {},
		})),
	};
}
function safeJson(s) {
	try {
		return JSON.parse(s);
	} catch {
		return {};
	}
}

/** Підсумок за 24 години: кількість за рівнями і невдалі входи (для вкладки й перевірок моніторингу) */
async function summary() {
	const [rows] = await pool.query(`SELECT event_type AS e, COUNT(*) AS n FROM ${T} WHERE created_at > NOW() - INTERVAL 1 DAY GROUP BY event_type`);
	const out = { info: 0, warn: 0, high: 0, failed_logins: 0 };
	for (const r of rows) {
		out[EVENTS[r.e] || "info"] += Number(r.n);
		if (String(r.e).startsWith("login_failed")) out.failed_logins += Number(r.n);
	}
	return out;
}

/** Невдалі входи за останні min хвилин: усього і найактивніша IP-адреса (для моніторингу) */
async function failedLogins(min = 15) {
	const [[all]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T} WHERE event_type LIKE 'login\\_failed%' AND created_at > NOW() - INTERVAL ? MINUTE`, [min]);
	const [tops] = await pool.query(
		`SELECT ip_address AS ip, COUNT(*) AS n FROM ${T} WHERE event_type LIKE 'login\\_failed%' AND created_at > NOW() - INTERVAL ? MINUTE GROUP BY ip_address ORDER BY n DESC LIMIT 1`,
		[min]
	);
	const top = tops[0] || { ip: "", n: 0 };
	return { total: Number(all.n), ip: top.ip, ip_count: Number(top.n) };
}

/**
 * Middleware для маршрутів вивантаження даних: після успішної відповіді — подія mass_export
 * з видом вивантаження, адресою й параметрами (без значень довших за 100 символів).
 */
function exportTracked(kind) {
	return (req, res, next) => {
		res.on("finish", () => {
			if (res.statusCode >= 300) return;
			const params = {};
			for (const [k, v] of Object.entries({ ...(req.params || {}), ...(req.query || {}) }).slice(0, 15)) params[k] = String(v).slice(0, 100);
			record(req, "mass_export", { kind, path: String(req.originalUrl || "").split("?")[0].slice(0, 200), params }).catch(() => {});
		});
		next();
	};
}

module.exports = { EVENTS, LEVELS, ready, record, list, summary, failedLogins, ipOf, exportTracked };
