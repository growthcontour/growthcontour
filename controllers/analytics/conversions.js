"use strict";

/**
 * Передача конверсій у рекламні системи (Аналітика → Конверсії):
 *   - Meta Conversions API — подія Purchase на піксель (дедуплікація з браузерним пікселем: event_id = "order-<id>").
 *   - Google — GA4 Measurement Protocol, подія purchase (transaction_id = номер замовлення). Імпорт у Google Ads —
 *     через зв'язок GA4 ↔ Google Ads (ключова подія purchase), без OAuth і developer token.
 * Коли передавати — на нове замовлення або після оплати (налаштування). Передаються лише замовлення, створені після
 * увімкнення каналу (без "заливки" історії). Помилки повторюються до 5 спроб; журнал — останні передачі з відповіддю.
 * Дані клієнта (email, телефон) — лише SHA-256, як вимагають обидві платформи. Кліки (fbclid / fbp / fbc / gclid /
 * GA client_id / IP / User-Agent) приходять із замовленням у body.click (або разом з body.utm) і зберігаються в
 * custom_fields._click (controllers/orders/inboxProcessor.js).
 * Таблиці створюються самі: <prefix>analytics_conversions (журнал), <prefix>analytics_conversions_settings.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = { log: `${P}analytics_conversions`, settings: `${P}analytics_conversions_settings` };
const PLATFORMS = ["meta", "google"];
const MAX_ATTEMPTS = 5;
const BATCH = 50;
const DEFAULTS = {
	trigger: "paid", // new | paid
	meta: { enabled: false, pixel_id: "", token: "", test_code: "", enabled_at: null },
	google: { enabled: false, measurement_id: "", api_secret: "", enabled_at: null },
};
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.log} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_order BIGINT UNSIGNED NOT NULL,
	  platform VARCHAR(16) NOT NULL,
	  status VARCHAR(8) NOT NULL COMMENT 'ok / error',
	  attempts TINYINT UNSIGNED NOT NULL DEFAULT 1,
	  value DECIMAL(15,4) NULL,
	  currency CHAR(3) NULL,
	  response VARCHAR(1000) NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_order_platform (id_order, platform),
	  KEY idx_status (status, attempts),
	  KEY idx_date (date_edit)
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
async function getSettings() {
	await ensureSchema();
	const [[r]] = await pool.query(`SELECT settings FROM ${T.settings} WHERE id = 1`);
	const s = json(r && r.settings, {});
	return { trigger: s.trigger === "new" ? "new" : "paid", meta: { ...DEFAULTS.meta, ...(s.meta || {}) }, google: { ...DEFAULTS.google, ...(s.google || {}) } };
}

/** Для сторінки: секрети не віддаються — лише ознака, що збережені */
async function publicSettings() {
	const s = await getSettings();
	return {
		trigger: s.trigger,
		meta: { enabled: !!s.meta.enabled, pixel_id: s.meta.pixel_id, test_code: s.meta.test_code, has_token: !!s.meta.token, enabled_at: s.meta.enabled_at },
		google: { enabled: !!s.google.enabled, measurement_id: s.google.measurement_id, has_secret: !!s.google.api_secret, enabled_at: s.google.enabled_at },
	};
}

const clean = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

async function saveSettings(body) {
	const cur = await getSettings();
	const b = body || {};
	const m = b.meta || {};
	const g = b.google || {};
	const next = {
		trigger: b.trigger === "new" ? "new" : "paid",
		meta: {
			enabled: !!m.enabled,
			pixel_id: clean(m.pixel_id, 32).replace(/\D/g, ""),
			token: clean(m.token, 500) || cur.meta.token,
			test_code: clean(m.test_code, 32),
			enabled_at: m.enabled ? cur.meta.enabled_at || now() : null,
		},
		google: {
			enabled: !!g.enabled,
			measurement_id: clean(g.measurement_id, 32).toUpperCase(),
			api_secret: clean(g.api_secret, 100) || cur.google.api_secret,
			enabled_at: g.enabled ? cur.google.enabled_at || now() : null,
		},
	};
	if (next.meta.enabled && (!next.meta.pixel_id || !next.meta.token)) throw httpErr(400, "analytics.conversions.e.meta_required");
	if (next.google.enabled && (!/^G-[A-Z0-9]+$/.test(next.google.measurement_id) || !next.google.api_secret)) throw httpErr(400, "analytics.conversions.e.google_required");
	await pool.query(`INSERT INTO ${T.settings} (id, settings, date_edit) VALUES (1, ?, NOW()) ON DUPLICATE KEY UPDATE settings = VALUES(settings), date_edit = NOW()`, [JSON.stringify(next)]);
	return publicSettings();
}

/* ─── Дані замовлення ─── */
function orderData(o) {
	const c = json(o.client, {}) || {};
	const cf = json(o.custom_fields, {}) || {};
	const click = cf._click || {};
	const email = String(c.email || "").trim().toLowerCase();
	const phone = String(c.phone || c.telephone || "").replace(/\D/g, "");
	const fn = String(c.firstname || c.first_name || "").trim().toLowerCase();
	const ln = String(c.lastname || c.last_name || "").trim().toLowerCase();
	const ts = Math.floor(new Date(o.date_add).getTime() / 1000) || Math.floor(Date.now() / 1000);
	return { id: o.id, reference: o.reference || String(o.id), value: Number(o.total) || 0, currency: String(o.currency_iso || "").toUpperCase(), email, phone, fn, ln, click, ts, id_client: o.id_client };
}

function metaPayload(d, s) {
	const ud = {};
	if (d.email) ud.em = [sha(d.email)];
	if (d.phone) ud.ph = [sha(d.phone)];
	if (d.fn) ud.fn = [sha(d.fn)];
	if (d.ln) ud.ln = [sha(d.ln)];
	if (d.id_client) ud.external_id = [sha(String(d.id_client))];
	if (d.click.fbp) ud.fbp = String(d.click.fbp);
	if (d.click.fbc) ud.fbc = String(d.click.fbc);
	else if (d.click.fbclid) ud.fbc = `fb.1.${d.ts * 1000}.${d.click.fbclid}`;
	if (d.click.ip) ud.client_ip_address = String(d.click.ip);
	if (d.click.user_agent) ud.client_user_agent = String(d.click.user_agent);
	// Подія старша за 7 днів Meta не приймає
	const ts = Math.max(d.ts, Math.floor(Date.now() / 1000) - 6 * 86400);
	const body = {
		data: [{ event_name: "Purchase", event_time: ts, event_id: "order-" + d.id, action_source: d.click.user_agent ? "website" : "system_generated", user_data: ud, custom_data: { currency: d.currency, value: d.value, order_id: d.reference } }],
	};
	if (s.test_code) body.test_event_code = s.test_code;
	return body;
}

function googlePayload(d) {
	const ud = {};
	if (d.email) ud.sha256_email_address = [sha(d.email)];
	if (d.phone) ud.sha256_phone_number = [sha("+" + d.phone)];
	const body = {
		client_id: String(d.click.ga_client_id || `${d.id_client || 0}.${d.id}`),
		timestamp_micros: d.ts * 1e6,
		events: [{ name: "purchase", params: { transaction_id: d.reference, value: d.value, currency: d.currency, ...(d.click.gclid ? { gclid: String(d.click.gclid) } : {}) } }],
	};
	if (d.id_client) body.user_id = String(d.id_client);
	if (Object.keys(ud).length) body.user_data = ud;
	return body;
}

async function post(url, body) {
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), 15000);
	try {
		const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
		const text = (await r.text()).slice(0, 900);
		return { ok: r.ok, text: text || String(r.status) };
	} catch (e) {
		return { ok: false, text: e.name === "AbortError" ? "timeout" : String(e.message || e).slice(0, 900) };
	} finally {
		clearTimeout(timer);
	}
}

async function sendOne(platform, d, s) {
	if (platform === "meta") return post(`https://graph.facebook.com/v21.0/${encodeURIComponent(s.meta.pixel_id)}/events?access_token=${encodeURIComponent(s.meta.token)}`, metaPayload(d, s.meta));
	return post(`https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(s.google.measurement_id)}&api_secret=${encodeURIComponent(s.google.api_secret)}`, googlePayload(d));
}

async function record(id_order, platform, d, res) {
	await pool.query(
		`INSERT INTO ${T.log} (id_order, platform, status, attempts, value, currency, response, date_add, date_edit) VALUES (?, ?, ?, 1, ?, ?, ?, NOW(), NOW())
		 ON DUPLICATE KEY UPDATE status = VALUES(status), attempts = attempts + 1, response = VALUES(response), date_edit = NOW()`,
		[id_order, platform, res.ok ? "ok" : "error", d.value, d.currency || null, res.text]
	);
}

/* ─── Фонове надсилання (cluster.schedule, раз на 5 хвилин) ─── */
let running = false;
async function tick() {
	if (running) return { sent: 0 };
	running = true;
	let sent = 0;
	try {
		const s = await getSettings();
		for (const platform of PLATFORMS) {
			const ps = s[platform];
			if (!ps.enabled || !ps.enabled_at) continue;
			const [rows] = await pool.query(
				`SELECT o.* FROM \`${P}orders\` o
				 LEFT JOIN ${T.log} l ON l.id_order = o.id AND l.platform = ?
				 WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.date_add >= ? AND o.date_add >= NOW() - INTERVAL 7 DAY
				   ${s.trigger === "paid" ? "AND o.is_paid = 1" : ""}
				   AND (l.id IS NULL OR (l.status = 'error' AND l.attempts < ? AND l.date_edit < NOW() - INTERVAL 10 MINUTE))
				 ORDER BY o.id LIMIT ?`,
				[platform, ps.enabled_at, MAX_ATTEMPTS, BATCH]
			);
			for (const o of rows) {
				const d = orderData(o);
				if (!d.currency || !(d.value > 0)) continue;
				const res = await sendOne(platform, d, s);
				await record(o.id, platform, d, res);
				if (res.ok) sent++;
				else logging.error(new Error(`[conversions] ${platform} #${o.id}: ${res.text}`));
			}
		}
	} finally {
		running = false;
	}
	return { sent };
}

/** Тестова подія: Meta — з test_event_code (видно в Events Manager → Test events), Google — через debug endpoint */
async function test(platform) {
	const s = await getSettings();
	if (!PLATFORMS.includes(platform)) throw httpErr(400, "analytics.conversions.e.platform");
	const d = { id: 0, reference: "TEST-" + Date.now(), value: 1, currency: "USD", email: "test@example.com", phone: "", fn: "", ln: "", click: {}, ts: Math.floor(Date.now() / 1000), id_client: 0 };
	if (platform === "meta") {
		if (!s.meta.pixel_id || !s.meta.token) throw httpErr(400, "analytics.conversions.e.meta_required");
		return sendOne("meta", d, s);
	}
	if (!s.google.measurement_id || !s.google.api_secret) throw httpErr(400, "analytics.conversions.e.google_required");
	return post(`https://www.google-analytics.com/debug/mp/collect?measurement_id=${encodeURIComponent(s.google.measurement_id)}&api_secret=${encodeURIComponent(s.google.api_secret)}`, googlePayload(d));
}

/** Журнал і підсумки за 30 днів */
async function log(filter = {}) {
	await ensureSchema();
	const where = [];
	const args = [];
	if (PLATFORMS.includes(filter.platform)) where.push("l.platform = ?") && args.push(filter.platform);
	if (["ok", "error"].includes(filter.status)) where.push("l.status = ?") && args.push(filter.status);
	const [rows] = await pool.query(
		`SELECT l.id, l.id_order, o.reference, l.platform, l.status, l.attempts, l.value, l.currency, l.response, CAST(l.date_edit AS CHAR) AS date_edit
		 FROM ${T.log} l LEFT JOIN \`${P}orders\` o ON o.id = l.id_order ${where.length ? "WHERE " + where.join(" AND ") : ""}
		 ORDER BY l.date_edit DESC LIMIT 500`,
		args
	);
	const [stats] = await pool.query(`SELECT platform, status, COUNT(*) AS n, SUM(value) AS value FROM ${T.log} WHERE date_edit >= NOW() - INTERVAL 30 DAY GROUP BY platform, status`);
	return { rows, stats };
}

/** Повторити помилкові передачі вручну (скидає лічильник спроб) */
async function retry(ids) {
	await ensureSchema();
	const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => n > 0).slice(0, 1000);
	if (!list.length) return { count: 0 };
	const [r] = await pool.query(`UPDATE ${T.log} SET attempts = 0, date_edit = NOW() - INTERVAL 1 HOUR WHERE status = 'error' AND id IN (?)`, [list]);
	return { count: r.affectedRows || 0 };
}

module.exports = { PLATFORMS, getSettings, publicSettings, saveSettings, tick, test, log, retry, metaPayload, googlePayload, orderData };
