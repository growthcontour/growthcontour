"use strict";
/**
 * Квоти.
 *
 * 1. Квоти установки — у .env (QUOTA_*), за замовчуванням вимкнені (порожньо або 0 = без обмежень):
 *    QUOTA_USERS, QUOTA_PRODUCTS, QUOTA_CLIENTS, QUOTA_API_KEYS, QUOTA_INTEGRATIONS, QUOTA_WEBHOOKS —
 *      жорсткі: створити понад ліміт не можна (assertInstall перед створенням);
 *    QUOTA_ORDERS_MONTH, QUOTA_STORAGE_MB — м'які: замовлення й файли не відхиляються, від 90% — оповіщення.
 *    Використання видно в "Стан системи" → Огляд; від 90% — оповіщення моніторингу "Квоти".
 *
 * 2. Квоти об'єктів — денний ліміт запитів / доставок для API-ключа, вебхука й інтеграції з сайтом
 *    (0 = без обмежень). Ліміти — <P>system_quotas, лічильники за день — <P>system_quota_usage
 *    (точні між процесами pm2, бо рахує база). hit() — +1 до лічильника й відповідь, чи ще в межах.
 */
const fs = require("fs");
const path = require("path");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const TQ = "`" + P + "system_quotas`";
const TU = "`" + P + "system_quota_usage`";
const SCOPES = ["api_key", "webhook", "integration"];
const UPLOADS = path.join(__dirname, "..", "..", "public", "uploads");

const envNum = (k) => {
	const v = parseInt(process.env[k], 10);
	return Number.isFinite(v) && v > 0 ? v : 0;
};

/** Квоти установки: ключ → { env, hard, count() } */
const INSTALL = {
	users: { env: "QUOTA_USERS", hard: true, sql: `SELECT COUNT(*) AS n FROM \`${P}users\` WHERE active IN (1, 3)` },
	products: { env: "QUOTA_PRODUCTS", hard: true, sql: `SELECT COUNT(*) AS n FROM \`${P}products\`` },
	clients: { env: "QUOTA_CLIENTS", hard: true, sql: `SELECT COUNT(*) AS n FROM \`${P}clients\` WHERE deleted_at IS NULL AND id_merged_into IS NULL` },
	api_keys: { env: "QUOTA_API_KEYS", hard: true, sql: `SELECT COUNT(*) AS n FROM \`${P}api_keys\` WHERE status <> 'revoked'` },
	integrations: { env: "QUOTA_INTEGRATIONS", hard: true, sql: `SELECT COUNT(*) AS n FROM \`${P}settings_integrations\`` },
	webhooks: { env: "QUOTA_WEBHOOKS", hard: true, sql: `SELECT (SELECT COUNT(*) FROM \`${P}api_webhooks\`) + (SELECT COUNT(*) FROM \`${P}leads_webhooks\`) AS n` },
	orders_month: { env: "QUOTA_ORDERS_MONTH", hard: false, sql: `SELECT COUNT(*) AS n FROM \`${P}orders\` WHERE date_add >= DATE_FORMAT(NOW(), '%Y-%m-01')` },
	storage_mb: { env: "QUOTA_STORAGE_MB", hard: false, size: true },
};

/* ─── Розмір завантажень (повільно на великих теках — кеш на годину) ─── */
let sizeCache = { at: 0, mb: 0 };
async function storageMb() {
	if (Date.now() - sizeCache.at < 3600e3) return sizeCache.mb;
	let total = 0;
	const walk = async (dir) => {
		let list;
		try {
			list = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of list) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) await walk(p);
			else if (e.isFile()) total += (await fs.promises.stat(p).catch(() => ({ size: 0 }))).size;
		}
	};
	await walk(UPLOADS);
	sizeCache = { at: Date.now(), mb: Math.round(total / 1048576) };
	return sizeCache.mb;
}

async function count(def) {
	if (def.size) return storageMb();
	try {
		const [[r]] = await pool.query(def.sql);
		return Number(r.n) || 0;
	} catch {
		return 0; // таблиці ще немає (модуль не використовувався) — 0
	}
}

/** Використання квот установки: [{ key, used, limit (0 = без обмежень), hard }] */
async function usage() {
	const out = [];
	for (const [key, def] of Object.entries(INSTALL)) {
		const limit = envNum(def.env);
		out.push({ key, env: def.env, hard: def.hard, limit, used: limit ? await count(def) : null });
	}
	return out;
}

/**
 * Перед створенням: кидає 409 { code: "quota" }, якщо жорстку квоту вичерпано.
 *   await quotas.assertInstall("users", req);
 */
async function assertInstall(key, req) {
	const def = INSTALL[key];
	if (!def || !def.hard) return;
	const limit = envNum(def.env);
	if (!limit) return;
	const used = await count(def);
	if (used < limit) return;
	if (req) require("../security/log").record(req, "quota_exceeded", { quota: key, used, limit }).catch(() => {});
	const msg = req && typeof req.__ === "function" ? req.__("quota.reached", { quota: req.__("system.quota." + key), limit }) : `Quota reached: ${key} (${limit})`;
	throw Object.assign(new Error(msg), { status: 409, code: "quota", quota: key, limit, used });
}

/* ─── Квоти об'єктів ─── */

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			const C = "COLLATE utf8mb4_unicode_ci";
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TQ} (
			  \`scope\` varchar(32) ${C} NOT NULL COMMENT 'api_key | webhook | integration',
			  \`ref\` int unsigned NOT NULL,
			  \`limit_day\` int unsigned NOT NULL DEFAULT '0' COMMENT '0 = без обмежень',
			  \`date_edit\` datetime NOT NULL,
			  PRIMARY KEY (\`scope\`,\`ref\`)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${TU} (
			  \`scope\` varchar(32) ${C} NOT NULL,
			  \`ref\` int unsigned NOT NULL,
			  \`day\` date NOT NULL,
			  \`n\` int unsigned NOT NULL DEFAULT '0',
			  \`rejected\` int unsigned NOT NULL DEFAULT '0',
			  PRIMARY KEY (\`scope\`,\`ref\`,\`day\`),
			  KEY \`idx_day\` (\`day\`)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/** Ліміти в пам'яті на хвилину: hit() викликається на кожен запит API */
const limitCache = new Map();
async function getLimit(scope, ref) {
	const k = scope + ":" + ref;
	const c = limitCache.get(k);
	if (c && Date.now() - c.at < 60e3) return c.v;
	await ensure();
	const [[r]] = await pool.query(`SELECT limit_day FROM ${TQ} WHERE scope = ? AND ref = ?`, [scope, Number(ref)]);
	const v = r ? Number(r.limit_day) : 0;
	limitCache.set(k, { at: Date.now(), v });
	return v;
}

async function setLimit(scope, ref, limitDay) {
	if (!SCOPES.includes(scope) || !(Number(ref) > 0)) return;
	await ensure();
	const n = Math.max(0, Math.min(4294967295, parseInt(limitDay, 10) || 0));
	await pool.query(`INSERT INTO ${TQ} (scope, ref, limit_day, date_edit) VALUES (?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE limit_day = VALUES(limit_day), date_edit = NOW()`, [scope, Number(ref), n]);
	limitCache.delete(scope + ":" + ref);
}

/** Ліміти й використання за сьогодні для списку об'єктів: Map ref → { limit_day, used_today, rejected_today } */
async function forList(scope, refs) {
	const out = new Map();
	if (!refs.length) return out;
	await ensure();
	const [lim] = await pool.query(`SELECT ref, limit_day FROM ${TQ} WHERE scope = ? AND ref IN (?)`, [scope, refs]);
	const [use] = await pool.query(`SELECT ref, n, rejected FROM ${TU} WHERE scope = ? AND ref IN (?) AND day = CURDATE()`, [scope, refs]);
	for (const r of refs) out.set(Number(r), { limit_day: 0, used_today: 0, rejected_today: 0 });
	for (const r of lim) out.get(Number(r.ref)).limit_day = Number(r.limit_day);
	for (const r of use) Object.assign(out.get(Number(r.ref)), { used_today: Number(r.n), rejected_today: Number(r.rejected) });
	return out;
}

const warned = new Map();
/**
 * Зарахувати одну дію об'єкта. { ok, used, limit }: ok = false — денний ліміт вичерпано (дію треба відхилити).
 * Перше перевищення за день — подія quota_exceeded у журналі безпеки.
 */
async function hit(scope, ref, req) {
	const limit = await getLimit(scope, ref);
	if (!limit) {
		// Без ліміту: лічильник для статистики, без очікування відповіді
		pool.query(`INSERT INTO ${TU} (scope, ref, day, n) VALUES (?, ?, CURDATE(), 1) ON DUPLICATE KEY UPDATE n = n + 1`, [scope, Number(ref)]).catch(() => {});
		return { ok: true, used: null, limit: 0 };
	}
	const [[r]] = await pool.query(`SELECT n FROM ${TU} WHERE scope = ? AND ref = ? AND day = CURDATE()`, [scope, Number(ref)]);
	const used = r ? Number(r.n) : 0;
	if (used >= limit) {
		await pool.query(`INSERT INTO ${TU} (scope, ref, day, rejected) VALUES (?, ?, CURDATE(), 1) ON DUPLICATE KEY UPDATE rejected = rejected + 1`, [scope, Number(ref)]).catch(() => {});
		const k = scope + ":" + ref + ":" + new Date().toISOString().slice(0, 10);
		if (!warned.has(k)) {
			warned.set(k, 1);
			if (warned.size > 10000) warned.clear();
			require("../security/log").record(req || null, "quota_exceeded", { scope, ref: Number(ref), limit_day: limit }, req ? {} : { id_user: null, ip: "" }).catch(() => {});
		}
		return { ok: false, used, limit };
	}
	await pool.query(`INSERT INTO ${TU} (scope, ref, day, n) VALUES (?, ?, CURDATE(), 1) ON DUPLICATE KEY UPDATE n = n + 1`, [scope, Number(ref)]);
	return { ok: true, used: used + 1, limit };
}

/** Прибрати лічильники старші 90 днів (щоденне обслуговування) */
async function prune() {
	await ensure();
	await pool.query(`DELETE FROM ${TU} WHERE day < CURDATE() - INTERVAL 90 DAY`);
}

/**
 * Middleware перед створенням: router.post("/x/add/", auth, quotas.guard("users"), handler).
 * when(req) — лише коли справді створюється новий запис (наприклад, без id). Відповідь 409 зрозуміла всім сторінкам:
 * { status: "error", ok: false, code: "quota", message, error }.
 */
function guard(key, when) {
	return async (req, res, next) => {
		if (when && !when(req)) return next();
		try {
			await assertInstall(key, req);
			next();
		} catch (e) {
			if (e.code !== "quota") return next(e);
			res.status(409).json({ status: "error", ok: false, code: "quota", message: e.message, error: e.message });
		}
	};
}

module.exports = { guard, INSTALL, SCOPES, usage, assertInstall, getLimit, setLimit, forList, hit, prune };
