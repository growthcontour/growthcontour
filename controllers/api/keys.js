"use strict";

/**
 * Публічний API (/api/v1/): ключі доступу, перевірка запиту, журнал викликів.
 *
 * Ключ "gc_live_…" показується один раз; у базі — SHA-256, префікс і останні 4 символи.
 * Ключ діє від імені користувача (id_user): права = права користувача ∩ дозволи ключа (scopes);
 * без права "бачити всі" в розділі — лише записи, де користувач відповідальний (як у системі).
 * Обмеження: IP-адреси (необов'язково), термін дії, вимкнення / відкликання; ліміт запитів — у маршруті v1.
 * Таблиці й право settings.api створюються самі.
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const quotas = require("../common/quotas");
const T = { keys: `\`${P}api_keys\``, log: `\`${P}api_requests_log\``, hooks: `\`${P}api_webhooks\``, deliveries: `\`${P}api_webhooks_deliveries\`` };
const SLUG = "settings.api";
const PAGE_NAMES = { en: "API and webhooks", uk: "API і вебхуки", de: "API und Webhooks", fr: "API et webhooks", es: "API y webhooks", it: "API e webhook", pt: "API e webhooks", nl: "API en webhooks", pl: "API i webhooki", zh: "API 和 Webhook", ja: "API と Webhook", ko: "API 및 웹훅" };

/** Дозволи ключа: розділ:дія. Кожен ще вимагає права користувача (right) */
const SCOPES = {
	"orders:read": { right: "orders.list", action: "view" },
	"orders:write": { right: "orders.list", action: "edit" },
	"leads:read": { right: "leads.list", action: "view" },
	"leads:write": { right: "leads.list", action: "add" },
	"clients:read": { right: "clients.list", action: "view" },
	"products:read": { right: "products.list", action: "view" },
	"conversations:read": { right: "contact-center", action: "view" },
	"conversations:write": { right: "contact-center", action: "edit" },
};

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const httpErr = (status, message) => Object.assign(new Error(message), { status });

/* ─── Таблиці й право ─── */

let schemaReady = null;
function ready() {
	if (!schemaReady)
		schemaReady = ensureSchema().catch((e) => {
			schemaReady = null;
			throw e;
		});
	return schemaReady;
}

async function ensureSchema() {
	const C = "COLLATE utf8mb4_unicode_ci";
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.keys} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`name\` varchar(128) ${C} NOT NULL,
	  \`prefix\` varchar(16) ${C} NOT NULL,
	  \`token_hash\` char(64) ${C} NOT NULL,
	  \`last4\` varchar(8) ${C} NOT NULL,
	  \`id_user\` int unsigned NOT NULL COMMENT 'від чийого імені діє ключ',
	  \`scopes\` json NOT NULL,
	  \`allowed_ips\` json DEFAULT NULL,
	  \`rate_per_min\` smallint unsigned NOT NULL DEFAULT '120',
	  \`status\` varchar(16) ${C} NOT NULL DEFAULT 'active' COMMENT 'active | disabled | revoked',
	  \`expires_at\` datetime DEFAULT NULL,
	  \`last_used_at\` datetime DEFAULT NULL,
	  \`last_used_ip\` varchar(45) ${C} DEFAULT NULL,
	  \`usage_count\` bigint unsigned NOT NULL DEFAULT '0',
	  \`id_user_add\` int unsigned DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  UNIQUE KEY \`uq_hash\` (\`token_hash\`),
	  KEY \`idx_user\` (\`id_user\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.log} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`id_key\` int unsigned NOT NULL,
	  \`method\` varchar(8) ${C} NOT NULL,
	  \`path\` varchar(255) ${C} NOT NULL,
	  \`status\` smallint unsigned NOT NULL,
	  \`ms\` int unsigned NOT NULL,
	  \`ip\` varchar(45) ${C} DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_key\` (\`id_key\`,\`id\`),
	  KEY \`idx_date\` (\`date_add\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.hooks} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`name\` varchar(128) ${C} NOT NULL,
	  \`url\` varchar(1000) ${C} NOT NULL,
	  \`events\` json NOT NULL COMMENT '["orders.new", "leads.*", "*"]',
	  \`secret_c\` varbinary(512) DEFAULT NULL,
	  \`secret_i\` varbinary(16) DEFAULT NULL,
	  \`secret_t\` varbinary(16) DEFAULT NULL,
	  \`status\` varchar(16) ${C} NOT NULL DEFAULT 'active' COMMENT 'active | disabled',
	  \`failures\` int unsigned NOT NULL DEFAULT '0' COMMENT 'невдалих доставок підряд',
	  \`last_ok_at\` datetime DEFAULT NULL,
	  \`last_error\` varchar(255) ${C} DEFAULT NULL,
	  \`id_user_add\` int unsigned DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.deliveries} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`id_webhook\` int unsigned NOT NULL,
	  \`event\` varchar(64) ${C} NOT NULL,
	  \`id_entity\` bigint unsigned DEFAULT NULL,
	  \`payload\` json NOT NULL,
	  \`status\` varchar(16) ${C} NOT NULL DEFAULT 'pending' COMMENT 'pending | running | success | failed',
	  \`attempts\` tinyint unsigned NOT NULL DEFAULT '0',
	  \`next_at\` datetime NOT NULL,
	  \`response_code\` smallint unsigned DEFAULT NULL,
	  \`response_body\` varchar(1000) ${C} DEFAULT NULL,
	  \`error\` varchar(255) ${C} DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_queue\` (\`status\`,\`next_at\`),
	  KEY \`idx_hook\` (\`id_webhook\`,\`id\`),
	  KEY \`idx_date\` (\`date_add\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);

	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 40)`, [SLUG, parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`, [page.id]);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// оновиться саме
	}
}

/* ─── Ключі ─── */

async function list() {
	await ready();
	const [rows] = await pool.query(
		`SELECT k.id, k.name, k.prefix, k.last4, k.id_user, k.scopes, k.allowed_ips, k.rate_per_min, k.status, k.expires_at, k.last_used_at, k.last_used_ip, k.usage_count, k.date_add,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM ${T.keys} k LEFT JOIN \`${P}users\` u ON u.id = k.id_user ORDER BY k.status = 'revoked', k.id DESC`
	);
	const q = await quotas.forList("api_key", rows.map((r) => r.id));
	return rows.map((r) => ({ ...r, scopes: json(r.scopes, []), allowed_ips: json(r.allowed_ips, []), ...(q.get(Number(r.id)) || {}) }));
}

function clean(b) {
	const name = String(b.name || "").trim().slice(0, 128);
	if (!name) throw httpErr(400, "api.e.name");
	const scopes = (Array.isArray(b.scopes) ? b.scopes : []).filter((s) => SCOPES[s]);
	if (!scopes.length) throw httpErr(400, "api.e.scopes");
	const ips = (Array.isArray(b.allowed_ips) ? b.allowed_ips : String(b.allowed_ips || "").split(/[\s,]+/))
		.map((x) => String(x).trim())
		.filter(Boolean)
		.slice(0, 50);
	if (ips.some((x) => !require("net").isIP(x))) throw httpErr(400, "api.e.ips");
	const expires = b.expires_at && /^\d{4}-\d{2}-\d{2}$/.test(String(b.expires_at)) ? String(b.expires_at) + " 23:59:59" : null;
	return { name, scopes, ips, expires, rate: Math.min(6000, Math.max(10, parseInt(b.rate_per_min, 10) || 120)) };
}

/** Новий ключ: повертає сирий ключ (показати один раз) */
async function create(b, idUserAdd) {
	await ready();
	const c = clean(b);
	const idUser = parseInt(b.id_user, 10) || idUserAdd;
	const [[u]] = await pool.query(`SELECT id FROM \`${P}users\` WHERE id = ? AND active = 1`, [idUser]);
	if (!u) throw httpErr(400, "api.e.user");
	const raw = "gc_live_" + crypto.randomBytes(24).toString("base64url");
	const [ins] = await pool.query(
		`INSERT INTO ${T.keys} (name, prefix, token_hash, last4, id_user, scopes, allowed_ips, rate_per_min, expires_at, id_user_add, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
		[c.name, raw.slice(0, 12), sha(raw), raw.slice(-4), idUser, JSON.stringify(c.scopes), c.ips.length ? JSON.stringify(c.ips) : null, c.rate, c.expires, idUserAdd]
	);
	// Денна квота запитів (0 = без обмежень)
	if (b.quota_day !== undefined) await quotas.setLimit("api_key", ins.insertId, b.quota_day);
	return raw;
}

async function update(id, b) {
	await ready();
	const c = clean(b);
	const status = ["active", "disabled"].includes(b.status) ? b.status : "active";
	await pool.query(`UPDATE ${T.keys} SET name = ?, scopes = ?, allowed_ips = ?, rate_per_min = ?, expires_at = ?, status = ?, date_edit = NOW() WHERE id = ? AND status <> 'revoked'`, [
		c.name,
		JSON.stringify(c.scopes),
		c.ips.length ? JSON.stringify(c.ips) : null,
		c.rate,
		c.expires,
		status,
		id,
	]);
	cache.clear();
	if (b.quota_day !== undefined) await quotas.setLimit("api_key", id, b.quota_day);
}

async function revoke(id) {
	await ready();
	await pool.query(`UPDATE ${T.keys} SET status = 'revoked', date_edit = NOW() WHERE id = ?`, [id]);
	cache.clear();
}

async function requests(idKey, limit = 100) {
	await ready();
	const [rows] = await pool.query(`SELECT method, path, status, ms, ip, date_add FROM ${T.log} WHERE id_key = ? ORDER BY id DESC LIMIT ?`, [idKey, limit]);
	return rows;
}

/* ─── Перевірка запиту ─── */

const cache = new Map(); // hash → { at, key, perms }
const CACHE_MS = 30000;

/**
 * Middleware /api/v1/: Authorization: Bearer gc_live_… → req.api = { key, can(slug, action), scope(s) }.
 * Помилки — JSON { error: { code, message } } з кодом 401 / 403.
 */
async function authenticate(req, res, next) {
	const deny = (status, code, message) => res.status(status).json({ error: { code, message } });
	try {
		await ready();
		const m = /^Bearer\s+(gc_live_[A-Za-z0-9_-]{20,80})$/.exec(String(req.headers.authorization || ""));
		if (!m) return deny(401, "unauthorized", "Missing or malformed API key (Authorization: Bearer gc_live_…)");
		const h = sha(m[1]);
		let hit = cache.get(h);
		if (!hit || Date.now() - hit.at > CACHE_MS) {
			const [[k]] = await pool.query(`SELECT k.*, u.active AS user_active FROM ${T.keys} k JOIN \`${P}users\` u ON u.id = k.id_user WHERE k.token_hash = ?`, [h]);
			if (!k) return deny(401, "unauthorized", "Unknown API key");
			const perms = await require("../authorization/authorization").permissionsFor(k.id_user);
			hit = { at: Date.now(), key: { ...k, scopes: json(k.scopes, []), allowed_ips: json(k.allowed_ips, []) }, perms };
			if (cache.size > 1000) cache.clear();
			cache.set(h, hit);
		}
		const k = hit.key;
		if (k.status !== "active" || Number(k.user_active) !== 1) return deny(401, "key_inactive", "API key is disabled or revoked");
		if (k.expires_at && new Date(String(k.expires_at).replace(" ", "T")) < new Date()) return deny(401, "key_expired", "API key has expired");
		const ip = String(req.ip || "").replace(/^::ffff:/, "");
		if (k.allowed_ips.length && !k.allowed_ips.includes(ip)) return deny(403, "ip_not_allowed", "Request IP is not allowed for this key");
		const can = (slug, action = "view") => !!(hit.perms[slug] && hit.perms[slug][action]);
		req.api = {
			key: k,
			can,
			/** Дозвіл ключа і право користувача */
			scope: (s) => k.scopes.includes(s) && SCOPES[s] && can(SCOPES[s].right, SCOPES[s].action),
			userId: Number(k.id_user),
		};
		const t = Date.now();
		res.on("finish", () => {
			pool.query(`INSERT INTO ${T.log} (id_key, method, path, status, ms, ip, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [k.id, req.method, String(req.originalUrl).split("?")[0].slice(0, 255), res.statusCode, Date.now() - t, ip]).catch(() => {});
			pool.query(`UPDATE ${T.keys} SET last_used_at = NOW(), last_used_ip = ?, usage_count = usage_count + 1 WHERE id = ?`, [ip, k.id]).catch(() => {});
		});
		next();
	} catch (e) {
		logging.error(e);
		deny(500, "server_error", "Internal error");
	}
}

/** Middleware: потрібен дозвіл scope */
const requireScope = (scope) => (req, res, next) => (req.api && req.api.scope(scope) ? next() : res.status(403).json({ error: { code: "forbidden", message: `This key has no "${scope}" permission (or its user lacks the right)` } }));

async function prune(days = 30) {
	await ready();
	await pool.query(`DELETE FROM ${T.log} WHERE date_add < NOW() - INTERVAL ? DAY LIMIT 100000`, [days]);
	await pool.query(`DELETE FROM ${T.deliveries} WHERE status IN ('success', 'failed') AND date_add < NOW() - INTERVAL ? DAY LIMIT 100000`, [days]);
}

setImmediate(() => ready().catch((e) => logging.error({ module: "api", err: e }, "api schema")));

module.exports = { SLUG, SCOPES, T, ready, list, create, update, revoke, requests, authenticate, requireScope, prune };