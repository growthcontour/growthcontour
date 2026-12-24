"use strict";

/**
 * Модуль "Магазин у Telegram": спільне — таблиці, схема БД, дрібні помічники.
 * Таблиці: <prefix>modules_telegram_shop_* (правило назв модулів).
 */

const pool = require("../../../config/database/connection_pool");
const P = require("../../../config/config").get("configDatabase").prefix;
const APP_URL = String(require("../../../config/config").get("configServer").url || "").replace(/\/+$/, "");

const T = {
	shops: `${P}modules_telegram_shop_shops`,
	customers: `${P}modules_telegram_shop_customers`,
	orders: `${P}modules_telegram_shop_orders`,
	watch: `${P}modules_telegram_shop_watch`,
	broadcasts: `${P}modules_telegram_shop_broadcasts`,
	bmessages: `${P}modules_telegram_shop_broadcast_messages`,
	favorites: `${P}modules_telegram_shop_favorites`,
	events: `${P}modules_telegram_shop_events`,
};

/** Помилка з HTTP-статусом; message — ключ перекладу (modules.telegramshop.e.*) */
function httpErr(status, message, vars) {
	return Object.assign(new Error(message), { status, vars });
}

const str = (v, n) => (v === null || v === undefined ? "" : String(v).trim().slice(0, n));
const json = (v, d) => {
	if (v && typeof v === "object" && !Buffer.isBuffer(v)) return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

let ready = false;
/** Таблиці модуля створюються самі при увімкненні модуля */
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.shops} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  name VARCHAR(128) NOT NULL,
	  slug VARCHAR(32) NOT NULL COMMENT 'публічний ідентифікатор у посиланнях вітрини й вебхука',
	  id_integration INT NULL COMMENT 'канал продажу: асортимент, ціни, залишки, джерело замовлень',
	  status ENUM('draft','active','disabled') NOT NULL DEFAULT 'draft',
	  bot_id BIGINT UNSIGNED NULL,
	  bot_username VARCHAR(64) NULL,
	  token_cipher VARBINARY(512) NULL,
	  token_iv VARBINARY(16) NULL,
	  token_tag VARBINARY(16) NULL,
	  token_last4 VARCHAR(4) NULL,
	  webhook_secret VARCHAR(64) NULL,
	  webhook_ok TINYINT(1) NOT NULL DEFAULT 0,
	  webhook_error VARCHAR(500) NULL,
	  settings JSON NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_slug (slug),
	  KEY idx_integration (id_integration)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.customers} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_shop INT UNSIGNED NOT NULL,
	  tg_user_id BIGINT UNSIGNED NOT NULL,
	  username VARCHAR(64) NULL,
	  first_name VARCHAR(128) NULL,
	  last_name VARCHAR(128) NULL,
	  language_code VARCHAR(16) NULL,
	  phone VARCHAR(32) NULL,
	  id_client INT UNSIGNED NULL,
	  is_blocked TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'клієнт зупинив бота — повідомлення не надсилаються',
	  started_at DATETIME NULL,
	  last_seen_at DATETIME NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_shop_user (id_shop, tg_user_id),
	  KEY idx_client (id_client)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.orders} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_shop INT UNSIGNED NOT NULL,
	  id_customer INT UNSIGNED NOT NULL,
	  id_order INT UNSIGNED NOT NULL,
	  payment VARCHAR(32) NULL,
	  delivery VARCHAR(64) NULL,
	  last_status INT NULL COMMENT 'останній статус, про який повідомили клієнта',
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_order (id_order),
	  KEY idx_customer (id_customer, id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Підписки "повідомити, коли з'явиться": покупець — товар (варіант); після повідомлення рядок видаляється
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.watch} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_shop INT UNSIGNED NOT NULL,
	  id_customer INT UNSIGNED NOT NULL,
	  id_product INT UNSIGNED NOT NULL,
	  id_variant INT UNSIGNED NOT NULL DEFAULT 0,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_watch (id_customer, id_product, id_variant),
	  KEY idx_shop (id_shop, id)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Розсилки покупцям ботів (розділ "Розсилки → Telegram")
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.broadcasts} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  name VARCHAR(255) NOT NULL,
	  status ENUM('draft','scheduled','preparing','sending','paused','sent','cancelled','failed') NOT NULL DEFAULT 'draft',
	  audience JSON NULL COMMENT '{shops:[], segment, days, langs:[]}',
	  message JSON NULL COMMENT '{text, photo, button:{text, target, product, url}}',
	  date_scheduled DATETIME NULL COMMENT 'UTC',
	  cnt_total INT UNSIGNED NOT NULL DEFAULT 0,
	  cnt_sent INT UNSIGNED NOT NULL DEFAULT 0,
	  cnt_failed INT UNSIGNED NOT NULL DEFAULT 0,
	  cnt_blocked INT UNSIGNED NOT NULL DEFAULT 0,
	  cnt_clicked INT UNSIGNED NOT NULL DEFAULT 0,
	  cnt_orders INT UNSIGNED NOT NULL DEFAULT 0,
	  sum_orders DECIMAL(15,4) NOT NULL DEFAULT 0,
	  last_error VARCHAR(1024) NULL,
	  id_user INT UNSIGNED NULL,
	  id_user_launched INT UNSIGNED NULL,
	  date_launched DATETIME NULL,
	  date_finished DATETIME NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NULL,
	  deleted TINYINT(1) NOT NULL DEFAULT 0,
	  PRIMARY KEY (id),
	  KEY idx_status (status, date_scheduled)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.bmessages} (
	  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_broadcast INT UNSIGNED NOT NULL,
	  id_shop INT UNSIGNED NOT NULL,
	  id_customer INT UNSIGNED NOT NULL,
	  tg_user_id BIGINT NOT NULL,
	  status ENUM('queued','sent','failed','blocked','cancelled') NOT NULL DEFAULT 'queued',
	  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
	  date_next_attempt DATETIME NOT NULL,
	  error VARCHAR(255) NULL,
	  date_sent DATETIME NULL,
	  date_clicked DATETIME NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_bc (id_broadcast, id_customer),
	  KEY idx_queue (status, date_next_attempt),
	  KEY idx_customer (id_customer, date_sent)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Персональний промокод адресата розсилки ({promo} у тексті)
	await addColumns(T.bmessages, { promo_code: "VARCHAR(64) NULL COMMENT 'персональний промокод адресата'" });
	// Кошик покупця на сервері: між пристроями і для нагадування про незавершене замовлення
	await addColumns(T.customers, {
		cart: "JSON NULL COMMENT 'кошик вітрини: [{id, variant, qty}]'",
		cart_at: "DATETIME NULL COMMENT 'коли кошик востаннє змінювався'",
		cart_reminded_at: "DATETIME NULL COMMENT 'коли нагадали про цей кошик'",
	});
	// Обране покупця (сердечко на товарі)
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.favorites} (
	  id_customer INT UNSIGNED NOT NULL,
	  id_product INT UNSIGNED NOT NULL,
	  id_shop INT UNSIGNED NOT NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id_customer, id_product),
	  KEY idx_shop_product (id_shop, id_product)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Воронка вітрини: один рядок на покупця, день, подію (і товар для переглядів)
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.events} (
	  id_shop INT UNSIGNED NOT NULL,
	  day DATE NOT NULL,
	  event ENUM('open','view','cart','checkout') NOT NULL,
	  id_customer INT UNSIGNED NOT NULL,
	  id_product INT UNSIGNED NOT NULL DEFAULT 0,
	  PRIMARY KEY (id_shop, day, event, id_customer, id_product),
	  KEY idx_product (id_shop, event, id_product, day)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

/** Додати колонки, яких ще немає (таблиці модуля з попередніх версій) */
async function addColumns(table, cols) {
	const [have] = await pool.query(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
	const set = new Set(have.map((r) => r.c));
	for (const [name, def] of Object.entries(cols)) if (!set.has(name)) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}

/** Посилання вітрини (Mini App) і вебхука бота магазину */
const appUrl = (slug) => `${APP_URL}/modules/telegramshop/app/${slug}/`;
/** Посилання для кнопки бота: мова покупця (?lang — вітрина одразу малюється його мовою), параметри, перехід (#cart) */
const appLink = (slug, lang, hash, query) => {
	const q = new URLSearchParams({ ...(lang ? { lang } : {}), ...(query || {}) }).toString();
	return appUrl(slug) + (q ? "?" + q : "") + (hash ? "#" + hash : "");
};
const webhookUrl = (slug) => `${APP_URL}/api/module/telegramshop/webhook/${slug}/`;

/**
 * Назва статусу замовлення мовою покупця (мова Telegram), інакше — мовою системи за замовчуванням, інакше — будь-якою.
 * Один параметр — код мови покупця (uk, en, pl…; null — мова за замовчуванням).
 */
const statusNameSql = (statusCol) =>
	`COALESCE((SELECT sl.text FROM ${P}orders_status_lang sl JOIN ${P}languages lg ON lg.id = sl.id_lang
	            WHERE sl.id_status = ${statusCol} AND sl.text <> ''
	            ORDER BY (lg.iso = ?) DESC, (lg.is_default = 1) DESC, lg.sort, lg.id LIMIT 1), '')`;
const langCode = (v) => (String(v || "").toLowerCase().split("-")[0] || null);

/* ═══ Тексти вітрини і бота мовою покупця ═══
 * Стандартні тексти — locales/<мова>.json модуля (розділи app, bot). Мова — мова Telegram покупця, якщо для неї є
 * переклад, інакше мова магазину за замовчуванням (settings.lang), інакше uk. Власні тексти магазину для мови —
 * settings.texts[мова][ключ] (лише відомі ключі розділу app; бот — settings.texts[мова]["bot." + ключ]).
 * Словник завжди об'єкт рядків: відсутній ключ ніколи не перетворюється на властивість рядка чи функцію. */
const i18nLib = () => require("../../../config/i18n/i18n");
function section(locale, name) {
	try {
		const c = i18nLib().getCatalog(locale);
		const v = c && c.modules && c.modules.telegramshop && c.modules.telegramshop[name];
		return v && typeof v === "object" && !Array.isArray(v) ? v : null;
	} catch (e) {
		return null;
	}
}
/** Мови, для яких є переклад вітрини */
function uiLanguages() {
	let list = [];
	try {
		list = i18nLib().getLocales() || [];
	} catch (e) {}
	return list.filter((l) => section(l, "app"));
}
/** Мова інтерфейсу для коду мови Telegram / браузера */
function uiLang(code, shop) {
	const list = uiLanguages();
	const c = String(code || "").toLowerCase().replace("_", "-");
	for (const x of [c, c.split("-")[0]]) if (x && list.includes(x)) return x;
	const def = shop && shop.settings && shop.settings.lang;
	if (def && list.includes(def)) return def;
	return list.includes("uk") ? "uk" : list[0] || "en";
}
const onlyStrings = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => typeof v === "string"));
/** Словник вітрини: uk ← en ← мова ← власні тексти магазину */
function appTexts(shop, lang) {
	const out = { ...onlyStrings(section("uk", "app")), ...onlyStrings(section("en", "app")), ...onlyStrings(section(lang, "app")) };
	const own = (shop && shop.settings && shop.settings.texts && shop.settings.texts[lang]) || {};
	for (const [k, v] of Object.entries(own)) if (!k.includes(".") && typeof v === "string" && v.trim() && Object.prototype.hasOwnProperty.call(out, k)) out[k] = v;
	return out;
}
const fill = (s, vars) => String(s).replace(/\{\{(\w+)\}\}/g, (_, n) => (vars && vars[n] !== undefined && vars[n] !== null ? String(vars[n]) : ""));
/**
 * Перекладач для повідомлень покупцю: tr(shop, мова Telegram)("bot.welcome", { shop }) або ("app.total").
 * Ланцюжок: власний текст магазину → мова покупця → мова магазину → uk → en.
 */
function tr(shop, code) {
	const lang = uiLang(code, shop);
	const chain = [...new Set([lang, shop && shop.settings && shop.settings.lang, "uk", "en"].filter(Boolean))];
	const own = (shop && shop.settings && shop.settings.texts && shop.settings.texts[lang]) || {};
	return (key, vars) => {
		const [sec, k] = String(key).split(".");
		const custom = sec === "bot" ? own["bot." + k] : sec === "app" ? own[k] : null;
		if (typeof custom === "string" && custom.trim()) return fill(custom, vars);
		for (const l of chain) {
			const v = section(l, sec);
			if (v && typeof v[k] === "string") return fill(v[k], vars);
		}
		return key;
	};
}
/** Ключі, які можна змінити в магазині: { app: [...], bot: [...] } */
function textKeys() {
	return { app: Object.keys(onlyStrings(section("uk", "app"))), bot: Object.keys(onlyStrings(section("uk", "bot"))) };
}

/** Валюти Telegram Payments (core.telegram.org/bots/payments#supported-currencies); exp 0 — сума в цілих одиницях */
const TG_CURRENCIES = new Set(
	"AED AFN ALL AMD ARS AUD AZN BAM BDT BGN BND BOB BRL BYN CAD CHF CLP CNY COP CRC CZK DKK DOP DZD EGP ETB EUR GBP GEL GTQ HKD HNL HRK HUF IDR ILS INR ISK JMD JPY KES KGS KRW KZT LBP LKR MAD MDL MNT MUR MVR MXN MYR MZN NGN NIO NOK NPR NZD PAB PEN PHP PKR PLN PYG QAR RON RSD RUB SAR SEK SGD THB TJS TRY TTD TWD TZS UAH UGX USD UYU UZS VND YER ZAR".split(" ")
);
const TG_ZERO_EXP = new Set(["CLP", "ISK", "JPY", "KRW", "PYG", "UGX", "VND"]);

module.exports = { pool, P, T, APP_URL, httpErr, str, json, ensureSchema, appUrl, webhookUrl, statusNameSql, langCode, TG_CURRENCIES, TG_ZERO_EXP, uiLanguages, uiLang, appTexts, tr, textKeys, appLink };