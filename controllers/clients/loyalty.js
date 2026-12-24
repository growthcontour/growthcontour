"use strict";

/**
 * Бонусна програма: бонуси на рахунку клієнта (1 бонус = 1 одиниця базової валюти).
 *   - Нарахування: % від суми замовлення (без доставки) на події "Оплачено" або "Доставлено" (налаштування),
 *     один раз на замовлення; замовлення, менші за мінімальну суму, — без бонусів.
 *   - Скасування / повне повернення замовлення — нараховані за нього бонуси списуються назад.
 *   - Термін дії нарахування (днів, 0 — безстроково): прострочені нарахування не входять у баланс.
 *   - Списання бонусів у замовленні: при створенні замовлення менеджером і при оформленні в Telegram-магазині
 *     (не більше max_spend_percent від суми товарів і не більше балансу) — знижка окремим рядком "Оплачено бонусами".
 *     Скасування / повне повернення такого замовлення повертає списані бонуси на рахунок.
 *   - Ручні зміни — менеджер у картці клієнта.
 * Таблиці створюються самі: <prefix>loyalty_ledger, <prefix>loyalty_settings.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const T = { ledger: `${P}loyalty_ledger`, settings: `${P}loyalty_settings` };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const httpErr = (status, message) => Object.assign(new Error(message), { status });

const DEFAULTS = { enabled: false, percent: 3, earn_on: "paid", min_order: 0, expire_days: 365, max_spend_percent: 30 };

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ledger} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_client INT UNSIGNED NOT NULL,
	  id_order BIGINT UNSIGNED NULL,
	  kind ENUM('earn','spend','cancel','manual') NOT NULL,
	  points DECIMAL(12,2) NOT NULL COMMENT '+ нарахування, − списання',
	  expires_at DATETIME NULL COMMENT 'для нарахувань: після цієї дати не входить у баланс',
	  note VARCHAR(255) NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_client (id_client, id),
	  KEY idx_order (id_order, kind)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.settings} (
	  id TINYINT UNSIGNED NOT NULL,
	  settings JSON NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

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
	const num = (v, min, max, d) => {
		const n = Number(v);
		return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
	};
	const s = {
		enabled: !!b.enabled,
		percent: num(b.percent, 0, 100, DEFAULTS.percent),
		earn_on: ["paid", "delivered"].includes(b.earn_on) ? b.earn_on : "paid",
		min_order: num(b.min_order, 0, 1e9, 0),
		expire_days: Math.round(num(b.expire_days, 0, 3650, DEFAULTS.expire_days)),
		max_spend_percent: num(b.max_spend_percent, 0, 100, DEFAULTS.max_spend_percent),
	};
	await pool.query(`INSERT INTO ${T.settings} (id, settings, date_edit) VALUES (1, ?, NOW()) ON DUPLICATE KEY UPDATE settings = VALUES(settings), date_edit = NOW()`, [JSON.stringify(s)]);
	cache = null;
	return s;
}

const ACTIVE = `(l.kind <> 'earn' OR l.expires_at IS NULL OR l.expires_at > NOW())`;

async function balance(idClient) {
	await ensureSchema();
	const [[r]] = await pool.query(`SELECT COALESCE(SUM(l.points), 0) AS b FROM ${T.ledger} l WHERE l.id_client = ? AND ${ACTIVE}`, [idClient]);
	return Math.max(0, r2(r.b));
}

async function history(idClient) {
	await ensureSchema();
	const [rows] = await pool.query(
		`SELECT l.id, l.id_order, o.reference, l.kind, l.points, l.expires_at, l.note, l.date_add,
		        TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user
		   FROM ${T.ledger} l LEFT JOIN ${P}orders o ON o.id = l.id_order LEFT JOIN ${P}users u ON u.id = l.id_user
		  WHERE l.id_client = ? ORDER BY l.id DESC LIMIT 200`,
		[idClient]
	);
	return rows.map((r) => ({ ...r, points: Number(r.points), expired: r.kind === "earn" && r.expires_at && new Date(r.expires_at) < new Date() }));
}

async function forClient(idClient) {
	const s = await getSettings();
	return { enabled: s.enabled, balance: await balance(idClient), max_spend_percent: s.max_spend_percent, rows: await history(idClient) };
}

/** Ручна зміна: points > 0 — нарахувати, < 0 — списати (не більше балансу) */
async function adjust(idClient, b, idUser) {
	await ensureSchema();
	const points = r2(String(b.points || "").replace(",", "."));
	if (!points) throw httpErr(400, "clients.loyalty.e.points");
	const note = String(b.note || "").trim().slice(0, 255) || null;
	const idOrder = parseInt(b.id_order, 10) || null;
	const s = await getSettings();
	if (points < 0 && -points > (await balance(idClient)) + 0.001) throw httpErr(400, "clients.loyalty.e.balance");
	const kind = points < 0 ? (idOrder ? "spend" : "manual") : "manual";
	const expires = points > 0 && s.expire_days ? new Date(Date.now() + s.expire_days * 86400000) : null;
	await pool.query(`INSERT INTO ${T.ledger} (id_client, id_order, kind, points, expires_at, note, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`, [
		idClient,
		idOrder,
		points > 0 ? "manual" : kind,
		points,
		expires,
		note,
		idUser || null,
	]);
	return forClient(idClient);
}

/** Події замовлення (controllers/orders/notify.fire): нарахування й скасування */
async function onOrderEvent(idOrder, event) {
	const s = await getSettings();
	if (!s.enabled) return;
	const [[o]] = await pool.query(`SELECT id, id_client, total_base, total_shipping, currency_rate, total_refunded_base, is_canceled FROM ${P}orders WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
	if (!o || !o.id_client) return;
	// Нараховане за замовлення (earn мінус уже забране cancel) і списане в ньому (spend мінус уже повернене)
	const [[earned]] = await pool.query(
		`SELECT COALESCE(SUM(IF(kind = 'earn' OR (kind = 'cancel' AND note IN ('canceled', 'refunded')), points, 0)), 0) AS p,
		        SUM(kind = 'earn') AS n,
		        COALESCE(SUM(IF(kind = 'spend' OR (kind = 'cancel' AND note = 'spend_returned'), points, 0)), 0) AS spent
		   FROM ${T.ledger} WHERE id_order = ?`,
		[idOrder]
	);
	const net = r2(earned.p);
	const spentNet = r2(earned.spent);
	// Скасування або повне повернення — забрати нараховане й повернути списане
	const fullyRefunded = Number(o.total_refunded_base) >= Number(o.total_base) - 0.01 && Number(o.total_base) > 0;
	if (Number(o.is_canceled) || fullyRefunded) {
		const why = Number(o.is_canceled) ? "canceled" : "refunded";
		if (net > 0) await pool.query(`INSERT INTO ${T.ledger} (id_client, id_order, kind, points, note, date_add) VALUES (?, ?, 'cancel', ?, ?, NOW())`, [o.id_client, idOrder, -net, why]);
		if (spentNet < 0) await pool.query(`INSERT INTO ${T.ledger} (id_client, id_order, kind, points, note, date_add) VALUES (?, ?, 'cancel', ?, 'spend_returned', NOW())`, [o.id_client, idOrder, -spentNet]);
		return;
	}
	if (event !== s.earn_on || Number(earned.n) > 0 || Number(o.is_canceled)) return;
	// Нараховується на сплачене грошима: без доставки, без повернень і без частини, оплаченої бонусами
	const base = r2(Number(o.total_base) - Number(o.total_shipping || 0) * Number(o.currency_rate || 1) - Number(o.total_refunded_base || 0));
	if (base <= 0 || base < s.min_order) return;
	const points = r2((base * s.percent) / 100);
	if (points <= 0) return;
	const expires = s.expire_days ? new Date(Date.now() + s.expire_days * 86400000) : null;
	await pool.query(`INSERT INTO ${T.ledger} (id_client, id_order, kind, points, expires_at, date_add) VALUES (?, ?, 'earn', ?, ?, NOW())`, [o.id_client, idOrder, points, expires]);
}

/* ─── Списання в замовленні ─── */

/**
 * Скільки бонусів клієнт може списати на суму товарів goodsBase (у базовій валюті):
 * { enabled, balance, max_percent, max } — max = min(баланс, goodsBase × max_spend_percent%), округлено вниз до цілих.
 */
async function redeemable(idClient, goodsBase) {
	const s = await getSettings();
	if (!s.enabled || !idClient || !s.max_spend_percent) return { enabled: !!s.enabled, balance: idClient ? await balance(idClient) : 0, max_percent: s.max_spend_percent, max: 0 };
	const bal = await balance(idClient);
	const cap = Math.floor(((Number(goodsBase) || 0) * s.max_spend_percent) / 100);
	return { enabled: true, balance: bal, max_percent: s.max_spend_percent, max: Math.max(0, Math.min(Math.floor(bal), cap)) };
}

/**
 * Перевірка суми до списання: points — ціле, не більше redeemable().max. Повертає points або кидає 400.
 * Блокування рядка клієнта в транзакції conn — два одночасні замовлення не спишуть той самий баланс двічі.
 */
async function checkSpend(conn, idClient, points, goodsBase) {
	const n = Math.floor(Number(points) || 0);
	if (n <= 0) return 0;
	if (!idClient) throw httpErr(400, "clients.loyalty.e.no_client");
	await ensureSchema();
	await conn.query(`SELECT id FROM ${P}clients WHERE id = ? FOR UPDATE`, [idClient]);
	const r = await redeemable(idClient, goodsBase);
	if (!r.enabled) throw httpErr(400, "clients.loyalty.e.disabled");
	if (n > r.max) throw httpErr(400, "clients.loyalty.e.too_much");
	return n;
}

/** Записати списання за замовлення (у транзакції conn) */
async function spend(conn, idClient, idOrder, points, idUser) {
	const n = Math.floor(Number(points) || 0);
	if (n <= 0 || !idClient) return;
	await ensureSchema();
	await conn.query(`INSERT INTO ${T.ledger} (id_client, id_order, kind, points, note, id_user, date_add) VALUES (?, ?, 'spend', ?, 'order', ?, NOW())`, [idClient, idOrder, -n, idUser || null]);
}

/** Списано бонусів у замовленні (для сторінки замовлення) */
async function spentForOrder(idOrder) {
	await ensureSchema();
	const [[r]] = await pool.query(`SELECT COALESCE(-SUM(IF(kind = 'spend' OR (kind = 'cancel' AND note = 'spend_returned'), points, 0)), 0) AS n FROM ${T.ledger} WHERE id_order = ?`, [idOrder]);
	return r2(r.n);
}

/** Огляд: найбільші баланси й підсумки */
async function overview() {
	await ensureSchema();
	const [[t]] = await pool.query(
		`SELECT COALESCE(SUM(IF(l.kind IN ('earn') OR (l.kind = 'manual' AND l.points > 0), l.points, 0)), 0) AS earned,
		        COALESCE(-SUM(IF(l.kind = 'spend' OR (l.kind = 'manual' AND l.points < 0) OR (l.kind = 'cancel' AND l.note = 'spend_returned'), l.points, 0)), 0) AS spent,
		        COALESCE(SUM(IF(${ACTIVE}, l.points, 0)), 0) AS outstanding
		   FROM ${T.ledger} l`
	);
	const [top] = await pool.query(
		`SELECT l.id_client, c.display_name, SUM(l.points) AS balance FROM ${T.ledger} l JOIN ${P}clients c ON c.id = l.id_client
		  WHERE ${ACTIVE} GROUP BY l.id_client, c.display_name HAVING balance > 0 ORDER BY balance DESC LIMIT 50`
	);
	return { earned: r2(t.earned), spent: r2(t.spent), outstanding: Math.max(0, r2(t.outstanding)), top: top.map((r) => ({ id: r.id_client, name: r.display_name, balance: r2(r.balance) })) };
}

module.exports = { ensureSchema, getSettings, saveSettings, balance, forClient, adjust, onOrderEvent, overview, redeemable, checkSpend, spend, spentForOrder };
