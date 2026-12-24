"use strict";
const { isEmail } = require("../../helpers/security");

/**
 * Опитування NPS (Net Promoter Score): "Наскільки ймовірно, що ви порекомендуєте нас друзям?" — 0..10 + коментар.
 *   - Опитування створюється для замовлення на подію "Доставлено" або "Оплачено" (налаштування) і надсилається
 *     через delay_days днів: email клієнту (якщо є адреса), у Telegram-магазині — кнопками в боті (модуль telegramshop),
 *     у шаблонах повідомлень клієнтам — змінна {nps_link}.
 *   - Одне опитування на замовлення; один клієнт — не частіше ніж раз на min_interval_days днів.
 *   - Відповідь: 9–10 — промоутер, 7–8 — нейтральний, 0–6 — критик. NPS = % промоутерів − % критиків.
 *   - Критик — сповіщення отримувачам (scope clients.nps) і подія автоматизацій "clients.nps_detractor".
 * Таблиці створюються самі: <prefix>clients_nps (опитування й відповіді), <prefix>clients_nps_settings.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = { nps: `${P}clients_nps`, settings: `${P}clients_nps_settings` };
const SCOPE = "clients.nps";
const SCOPE_REF = "0";
const DEFAULTS = { enabled: false, trigger: "delivered", delay_days: 3, min_interval_days: 90, email: true };
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const appUrl = () => String(process.env.APP_URL || "").replace(/\/+$/, "");

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.nps} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  token CHAR(32) NOT NULL,
	  id_order BIGINT UNSIGNED NULL,
	  id_client INT UNSIGNED NULL,
	  id_lang INT UNSIGNED NULL,
	  channel VARCHAR(16) NOT NULL DEFAULT 'link' COMMENT 'link / email / telegram',
	  send_after DATETIME NOT NULL,
	  sent_at DATETIME NULL,
	  score TINYINT UNSIGNED NULL,
	  comment VARCHAR(2000) NULL,
	  answered_at DATETIME NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_token (token),
	  UNIQUE KEY uq_order (id_order),
	  KEY idx_client (id_client, date_add),
	  KEY idx_send (sent_at, send_after),
	  KEY idx_answered (answered_at)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.settings} (
	  id TINYINT UNSIGNED NOT NULL,
	  settings JSON NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

/* ─── Налаштування ─── */

let cache = null;
let cacheAt = 0;
async function getSettings() {
	await ensureSchema();
	if (cache && Date.now() - cacheAt < 60000) return cache;
	const [[r]] = await pool.query(`SELECT settings FROM ${T.settings} WHERE id = 1`);
	let s = {};
	try {
		s = r ? (typeof r.settings === "string" ? JSON.parse(r.settings) : r.settings) : {};
	} catch {}
	cache = { ...DEFAULTS, ...(s || {}) };
	cacheAt = Date.now();
	return cache;
}

async function saveSettings(b) {
	await ensureSchema();
	const int = (v, min, max, d) => {
		const n = parseInt(v, 10);
		return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
	};
	const s = {
		enabled: !!b.enabled,
		trigger: ["delivered", "paid"].includes(b.trigger) ? b.trigger : "delivered",
		delay_days: int(b.delay_days, 0, 60, DEFAULTS.delay_days),
		min_interval_days: int(b.min_interval_days, 0, 365, DEFAULTS.min_interval_days),
		email: !!b.email,
	};
	await pool.query(`INSERT INTO ${T.settings} (id, settings, date_edit) VALUES (1, ?, NOW()) ON DUPLICATE KEY UPDATE settings = VALUES(settings), date_edit = NOW()`, [JSON.stringify(s)]);
	cache = null;
	if (Array.isArray(b.recipients)) {
		const list = b.recipients.filter((r) => r && ["user", "group"].includes(r.kind) && /^\d{1,10}$/.test(String(r.ref))).slice(0, 100).map((r) => ({ kind: r.kind, ref: String(r.ref) }));
		await require("../notifications/index").recipients.save(null, SCOPE, SCOPE_REF, list);
	}
	return s;
}

const recipients = (idLang) => require("../notifications/index").recipients.list(SCOPE, SCOPE_REF, idLang);

/* ─── Опитування ─── */

const urlOf = (token) => `${appUrl()}/nps/${token}`;

/**
 * Опитування замовлення (створити, якщо ще немає). force — без перевірки інтервалу (змінна {nps_link}, ручне посилання).
 * Повертає рядок опитування або null (вимкнено / немає клієнта / клієнта нещодавно опитували).
 */
async function forOrder(idOrder, { force = false, sendAfter = null, channel = "link" } = {}) {
	const s = await getSettings();
	if (!s.enabled && !force) return null;
	const [[have]] = await pool.query(`SELECT * FROM ${T.nps} WHERE id_order = ?`, [idOrder]);
	if (have) return have;
	const [[o]] = await pool.query(`SELECT id, id_client, id_lang, is_canceled FROM ${P}orders WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
	if (!o || Number(o.is_canceled)) return null;
	if (!force && o.id_client && s.min_interval_days) {
		const [[recent]] = await pool.query(`SELECT id FROM ${T.nps} WHERE id_client = ? AND date_add > NOW() - INTERVAL ? DAY LIMIT 1`, [o.id_client, s.min_interval_days]);
		if (recent) return null;
	}
	const token = crypto.randomBytes(16).toString("hex");
	await pool.query(`INSERT IGNORE INTO ${T.nps} (token, id_order, id_client, id_lang, channel, send_after, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [
		token,
		idOrder,
		o.id_client || null,
		o.id_lang || null,
		channel,
		sendAfter || new Date(),
	]);
	const [[row]] = await pool.query(`SELECT * FROM ${T.nps} WHERE id_order = ?`, [idOrder]);
	return row || null;
}

/** Змінна {nps_link} у повідомленнях клієнтам: посилання на опитування замовлення */
async function linkForOrder(idOrder) {
	const r = await forOrder(idOrder, { force: true }).catch(() => null);
	if (!r) return "";
	if (!r.sent_at) await pool.query(`UPDATE ${T.nps} SET sent_at = NOW(), channel = IF(channel = 'link', 'message', channel) WHERE id = ?`, [r.id]);
	return urlOf(r.token);
}

/** Події замовлення (controllers/orders/notify.fire) */
async function onOrderEvent(idOrder, event) {
	const s = await getSettings();
	if (!s.enabled || event !== s.trigger) return;
	await forOrder(idOrder, { sendAfter: new Date(Date.now() + s.delay_days * 86400000) });
}

/** Мова опитування: мова замовлення, інакше мова системи */
async function localeOf(idLang) {
	try {
		return await require("../mailing/model").localeOf(idLang);
	} catch {
		return process.env.APP_LOCALE || "en";
	}
}
/** Тексти для клієнта його мовою; немає перекладу цією мовою — мовою системи (APP_LOCALE) */
function texts(locale) {
	return (key, vars) => {
		const phrase = "clients.nps.public." + key;
		const s = i18n.__({ phrase, locale }, vars || {});
		return s === phrase ? i18n.__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {}) : s;
	};
}
const t = (locale, key, vars) => texts(locale)(key, vars);

/**
 * Розсилка опитувань, час яких настав (ведучий, раз на 10 хвилин):
 * Telegram-магазин забирає свої замовлення сам (claimForTelegram), решта — email клієнту, якщо є адреса.
 * Без адреси опитування лишається доступним за посиланням ({nps_link} у шаблонах повідомлень).
 */
async function tick() {
	const s = await getSettings();
	if (!s.enabled) return { sent: 0 };
	const [rows] = await pool.query(
		`SELECT n.id, n.token, n.id_order, n.id_lang, o.reference, o.client, o.id_integration
		   FROM ${T.nps} n JOIN ${P}orders o ON o.id = n.id_order
		  WHERE n.sent_at IS NULL AND n.answered_at IS NULL AND n.send_after <= NOW() AND n.channel = 'link'
		    AND n.date_add > NOW() - INTERVAL 30 DAY
		  ORDER BY n.id LIMIT 200`
	);
	let sent = 0;
	for (const r of rows) {
		// Замовлення Telegram-магазину — питає бот (модуль): тут лише позначаємо, що опитування чекає на бот
		if (await isTelegramOrder(r.id_order)) {
			await pool.query(`UPDATE ${T.nps} SET channel = 'telegram' WHERE id = ? AND channel = 'link'`, [r.id]);
			continue;
		}
		let client = {};
		try {
			client = typeof r.client === "string" ? JSON.parse(r.client) : r.client || {};
		} catch {}
		const email = String(client.email || "").trim();
		if (!s.email || !isEmail(email)) {
			// Немає каналу — більше не пробуємо; посилання діє ({nps_link})
			await pool.query(`UPDATE ${T.nps} SET channel = 'none' WHERE id = ?`, [r.id]);
			continue;
		}
		const locale = await localeOf(r.id_lang);
		const url = urlOf(r.token);
		const esc = (v) => String(v || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
		const scale = Array.from({ length: 11 }, (_, i) => `<a href="${url}?score=${i}" style="display:inline-block;width:32px;height:32px;line-height:32px;margin:2px;text-align:center;text-decoration:none;color:#fff;background:${i <= 6 ? "#dc3545" : i <= 8 ? "#ffc107" : "#198754"}">${i}</a>`).join("");
		const html = `<p>${esc(t(locale, "email_hello", { name: client.firstname || "" }))}</p><p>${esc(t(locale, "question"))}</p><p>${scale}</p><p style="color:#6c757d;font-size:12px">${esc(t(locale, "scale_hint"))}</p><p style="color:#6c757d;font-size:12px">${esc(t(locale, "order", { ref: r.reference }))}</p>`;
		try {
			await require("../notifications/channels/email").send({ payload: { to: email, subject: t(locale, "email_subject"), html } });
			await pool.query(`UPDATE ${T.nps} SET sent_at = NOW(), channel = 'email' WHERE id = ?`, [r.id]);
			sent++;
		} catch (e) {
			logging.error({ module: "nps", err: e }, "email");
		}
	}
	return { sent };
}

const telegramTables = new Map();
async function isTelegramOrder(idOrder) {
	try {
		if (!telegramTables.has("orders")) {
			const [[x]] = await pool.query(`SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}modules_telegram_shop_orders`]);
			telegramTables.set("orders", Number(x.n) > 0);
		}
		if (!telegramTables.get("orders")) return false;
		const [[r]] = await pool.query(`SELECT id FROM ${P}modules_telegram_shop_orders WHERE id_order = ? LIMIT 1`, [idOrder]);
		return !!r;
	} catch {
		return false;
	}
}

/**
 * Для модуля Telegram-магазину: опитування, які має надіслати бот (channel = telegram, ще не надіслані, час настав).
 * Модуль надсилає питання й позначає markSent().
 */
async function dueForTelegram(limit = 100) {
	const s = await getSettings();
	if (!s.enabled) return [];
	const [rows] = await pool.query(
		`SELECT id, token, id_order, id_lang FROM ${T.nps} WHERE channel = 'telegram' AND sent_at IS NULL AND answered_at IS NULL AND send_after <= NOW() AND date_add > NOW() - INTERVAL 30 DAY ORDER BY id LIMIT ?`,
		[limit]
	);
	return rows;
}
const markSent = (id) => pool.query(`UPDATE ${T.nps} SET sent_at = NOW() WHERE id = ? AND sent_at IS NULL`, [id]);

/* ─── Відповідь ─── */

async function byToken(token) {
	if (!/^[0-9a-f]{32}$/.test(String(token || ""))) return null;
	await ensureSchema();
	const [[r]] = await pool.query(
		`SELECT n.*, o.reference FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order WHERE n.token = ?`,
		[token]
	);
	return r || null;
}

/**
 * Зберегти відповідь: score 0..10 обов'язково, comment — необов'язково. Оцінку можна змінити протягом 7 днів
 * (клієнт натиснув іншу цифру або дописав коментар). Критик — сповіщення й подія автоматизацій (лише перша відповідь).
 */
async function answer(token, b) {
	const r = await byToken(token);
	if (!r) throw httpErr(404, "clients.nps.e.not_found");
	const score = parseInt(b.score, 10);
	if (!(score >= 0 && score <= 10)) throw httpErr(400, "clients.nps.e.score");
	if (r.answered_at && Date.now() - new Date(r.answered_at).getTime() > 7 * 86400000) throw httpErr(409, "clients.nps.e.closed");
	const comment = b.comment === undefined ? r.comment : String(b.comment || "").trim().slice(0, 2000) || null;
	await pool.query(`UPDATE ${T.nps} SET score = ?, comment = ?, answered_at = COALESCE(answered_at, NOW()), sent_at = COALESCE(sent_at, NOW()) WHERE id = ?`, [score, comment, r.id]);
	const first = !r.answered_at;
	const becameDetractor = score <= 6 && (first || r.score === null || r.score > 6);
	if (becameDetractor) {
		notifyDetractor({ ...r, score, comment }).catch((e) => logging.error(e));
		try {
			if (r.id_order) require("../automation/engine").emit("orders", "nps_detractor", r.id_order, { score, comment: comment || "" });
		} catch (e) {
			logging.error(e);
		}
	}
	return { score, comment };
}

async function notifyDetractor(r) {
	const locale = process.env.APP_LOCALE || "uk";
	const title = i18n.__({ phrase: "clients.nps.n_detractor", locale }, { score: r.score, ref: r.reference || "#" + r.id_order });
	await require("../notifications/index").recipients.notifyScope(SCOPE, SCOPE_REF, {
		type: "system.clients.nps_detractor",
		channels: ["inapp"],
		payload: { title, message: String(r.comment || "").slice(0, 500), url: r.id_order ? `/orders/${r.id_order}/` : "/clients/nps/", at: new Date().toISOString() },
	});
}

/* ─── Звіт ─── */

/** f { from, to, id_integration } → підсумки, помісячна динаміка, відповіді */
async function report(f = {}) {
	await ensureSchema();
	const where = ["n.answered_at IS NOT NULL"];
	const params = [];
	const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
	if (day(f.from)) {
		where.push("n.answered_at >= ?");
		params.push(day(f.from));
	}
	if (day(f.to)) {
		where.push("n.answered_at < ? + INTERVAL 1 DAY");
		params.push(day(f.to));
	}
	const idInt = parseInt(f.id_integration, 10);
	if (idInt) {
		where.push("o.id_integration = ?");
		params.push(idInt);
	}
	const W = where.join(" AND ");
	const [[sum]] = await pool.query(
		`SELECT COUNT(*) AS n, SUM(n.score >= 9) AS promoters, SUM(n.score BETWEEN 7 AND 8) AS passives, SUM(n.score <= 6) AS detractors, AVG(n.score) AS avg
		   FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order WHERE ${W}`,
		params
	);
	const [[sentRow]] = await pool.query(
		`SELECT COUNT(*) AS sent FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order
		  WHERE n.sent_at IS NOT NULL ${day(f.from) ? "AND n.sent_at >= ?" : ""} ${day(f.to) ? "AND n.sent_at < ? + INTERVAL 1 DAY" : ""} ${idInt ? "AND o.id_integration = ?" : ""}`,
		[...(day(f.from) ? [day(f.from)] : []), ...(day(f.to) ? [day(f.to)] : []), ...(idInt ? [idInt] : [])]
	);
	const [months] = await pool.query(
		`SELECT DATE_FORMAT(n.answered_at, '%Y-%m') AS m, COUNT(*) AS n, SUM(n.score >= 9) AS p, SUM(n.score <= 6) AS d
		   FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order WHERE ${W} GROUP BY m ORDER BY m`,
		params
	);
	const [rows] = await pool.query(
		`SELECT n.id, n.score, n.comment, n.answered_at, n.channel, n.id_order, o.reference, n.id_client, c.display_name AS client
		   FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order LEFT JOIN ${P}clients c ON c.id = n.id_client
		  WHERE ${W} ORDER BY n.answered_at DESC LIMIT 2000`,
		params
	);
	const n = Number(sum.n) || 0;
	const pct = (x) => (n ? Math.round((Number(x) / n) * 1000) / 10 : 0);
	return {
		total: n,
		sent: Number(sentRow.sent) || 0,
		promoters: Number(sum.promoters) || 0,
		passives: Number(sum.passives) || 0,
		detractors: Number(sum.detractors) || 0,
		nps: n ? Math.round(pct(sum.promoters) - pct(sum.detractors)) : null,
		avg: sum.avg === null ? null : Math.round(Number(sum.avg) * 10) / 10,
		months: months.map((m) => ({ m: m.m, n: Number(m.n), nps: Math.round(((Number(m.p) - Number(m.d)) / Number(m.n)) * 100) })),
		rows: rows.map((r) => ({ ...r, score: Number(r.score) })),
	};
}

/** Останні оцінки клієнта (картка клієнта) */
async function forClient(idClient) {
	await ensureSchema();
	const [rows] = await pool.query(
		`SELECT n.score, n.comment, n.answered_at, n.id_order, o.reference FROM ${T.nps} n LEFT JOIN ${P}orders o ON o.id = n.id_order
		  WHERE n.id_client = ? AND n.answered_at IS NOT NULL ORDER BY n.answered_at DESC LIMIT 10`,
		[idClient]
	);
	return rows.map((r) => ({ ...r, score: Number(r.score) }));
}

module.exports = { texts, ensureSchema, getSettings, saveSettings, recipients, forOrder, linkForOrder, onOrderEvent, tick, dueForTelegram, markSent, byToken, answer, report, forClient, urlOf, localeOf };
