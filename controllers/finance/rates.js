"use strict";

/**
 * Типи курсів і історія курсів валют (етап F2 обліку).
 *
 * Довідник "Валюти" (налаштування каталогу) тримає ОДИН поточний курс для цін. Обліку потрібно більше:
 * курс на дату (документ "заднім числом" рахується за курсом свого дня) і кілька типів курсу одночасно —
 * офіційний (центробанку країни організації), комерційний (за яким продаємо), курс банку, ручний.
 *
 * Тип курсу (<prefix>currencies_rate_types): код, назва, джерело, валюта, у якій виражено курс (base_currency).
 * Джерела:
 *   manual  — лише ручне введення;
 *   catalog — знімок курсів довідника "Валюти" (ті самі, що в цінах);
 *   <ключ>  — джерело з модуля курсів (pricing.registerProvider): НБУ, ЄЦБ, банк тощо. Ядро в інтернет не ходить.
 * Один тип — основний (is_default): його беруть, коли тип не вказано.
 *
 * Історія (<prefix>currencies_rates): тип × валюта × дата → курс за units одиниць (JPY, HUF часто за 100).
 * Автоматичні типи оновлюються щогодини (server.js → refreshAll), запис дня перезаписується до кінця дня.
 *
 * rateOn(code, date, { type }) — курс на дату: останній відомий на цю дату (вихідні, свята — курс п'ятниці).
 * convert(amount, from, to, date, { type }) — перерахунок через валюту типу, точно (helpers/money).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { types: `\`${P}currencies_rate_types\``, rates: `\`${P}currencies_rates\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const CUR_RE = /^[A-Z]{3}$/;
const CODE_RE = /^[a-z0-9_]{1,32}$/;
const BUILTIN = ["manual", "catalog"];

/* ─── Право "Налаштування → Курси валют" ─── */
const PAGE = "settings.rates";
const PAGE_NAMES = {
	en: "Exchange rates", uk: "Курси валют", de: "Wechselkurse", es: "Tipos de cambio", fr: "Taux de change", it: "Tassi di cambio",
	pl: "Kursy walut", nl: "Wisselkoersen", pt: "Taxas de câmbio", ja: "為替レート", ko: "환율", zh: "汇率",
};
// Назва типу, створеного автоматично, — мовою системи за замовчуванням
const DEFAULT_TYPE_NAMES = {
	en: "Commercial", uk: "Комерційний", de: "Kommerziell", es: "Comercial", fr: "Commercial", it: "Commerciale",
	pl: "Handlowy", nl: "Commercieel", pt: "Comercial", ja: "商用", ko: "상업", zh: "商业",
};

let pagesReady = null;
function ensurePage() {
	if (!pagesReady)
		pagesReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 6)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
			logging.info({ module: "rates" }, `permission page ${PAGE} created`);
		})().catch((e) => {
			pagesReady = null;
			throw e;
		});
	return pagesReady;
}

/* ─── Основний тип: створюється, якщо немає жодного (джерело — довідник "Валюти") ─── */
let defaultReady = null;
function ensureDefault() {
	if (!defaultReady)
		defaultReady = (async () => {
			const [[any]] = await pool.query(`SELECT id FROM ${T.types} LIMIT 1`);
			if (any) return require("../../helpers/t").systemNames(pool, T.types, [{ code: "commercial", names: DEFAULT_TYPE_NAMES }]);
			const base = await require("../orders/currency").getBase();
			const name = DEFAULT_TYPE_NAMES[process.env.APP_LOCALE || "uk"] || DEFAULT_TYPE_NAMES.en;
			await pool.query(
				`INSERT IGNORE INTO ${T.types} (code, name, provider, base_currency, is_default, active, sort_order, date_add, date_edit)
				 VALUES ('commercial', ?, 'catalog', ?, 1, 1, 0, NOW(), NOW())`,
				[name, base]
			);
			logging.info({ module: "rates" }, "default rate type created");
		})().catch((e) => {
			defaultReady = null;
			throw e;
		});
	return defaultReady;
}

async function ready() {
	await ensurePage();
	await ensureDefault();
}

/* ─── Дата "сьогодні" в поясі бізнесу ─── */
function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));

/* ═══ Типи курсів ═══ */

async function types({ activeOnly = false } = {}) {
	await ready();
	const [rows] = await pool.query(
		`SELECT t.*, (SELECT MAX(r.rate_date) FROM ${T.rates} r WHERE r.id_rate_type = t.id) AS last_date,
		        (SELECT COUNT(*) FROM ${T.rates} r WHERE r.id_rate_type = t.id) AS rates_count
		   FROM ${T.types} t ${activeOnly ? "WHERE t.active = 1" : ""}
		  ORDER BY t.is_default DESC, t.sort_order, t.name`
	);
	return rows.map((r) => ({ ...r, id: Number(r.id), is_default: !!r.is_default, active: !!r.active, rates_count: Number(r.rates_count) }));
}

/** Джерела для вибору: вбудовані + модулі курсів */
function providers() {
	const pricing = require("../catalog/products/pricing");
	return [{ key: "manual" }, { key: "catalog" }, ...pricing.providersOverview().map((p) => ({ key: p.key, name: p.name }))];
}

let defaultTypeCache = null;
/** Тип за id / кодом; null — основний */
async function typeOf(ref) {
	await ready();
	if (ref === null || ref === undefined || ref === "") {
		if (defaultTypeCache && Date.now() - defaultTypeCache.at < 60000) return defaultTypeCache.row;
		const [[row]] = await pool.query(`SELECT * FROM ${T.types} WHERE is_default = 1 LIMIT 1`);
		defaultTypeCache = { at: Date.now(), row: row || null };
		return row || null;
	}
	const byId = /^\d+$/.test(String(ref));
	const [[row]] = await pool.query(`SELECT * FROM ${T.types} WHERE ${byId ? "id" : "code"} = ?`, [byId ? Number(ref) : String(ref)]);
	return row || null;
}

async function saveType(id, b) {
	await ready();
	const code = String(b.code || "").trim().toLowerCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "rates.e.code");
	const name = String(b.name || "").trim().slice(0, 128);
	if (!name) throw httpErr(400, "rates.e.name");
	const provider = String(b.provider || "manual");
	if (!providers().some((p) => p.key === provider)) throw httpErr(400, "rates.e.provider");
	const base = String(b.base_currency || "").toUpperCase();
	if (!CUR_RE.test(base)) throw httpErr(400, "rates.e.currency");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.types} WHERE code = ? AND id <> ?`, [code, id || 0]);
	if (dup) throw httpErr(409, "rates.e.code_taken");
	const row = { code, name, provider, base_currency: base, active: b.active === false ? 0 : 1, sort_order: Math.max(0, Math.min(9999, parseInt(b.sort_order, 10) || 0)), note: String(b.note || "").trim().slice(0, 500) || null };
	if (id) {
		const [[cur]] = await pool.query(`SELECT id, is_default, base_currency FROM ${T.types} WHERE id = ?`, [id]);
		if (!cur) throw httpErr(404, "rates.e.not_found");
		if (cur.is_default && !row.active) throw httpErr(409, "rates.e.default_inactive");
		// Валюту виразу курсу не міняємо, якщо вже є історія: старі записи стали б неправильними
		if (cur.base_currency !== base) {
			const [[has]] = await pool.query(`SELECT 1 AS x FROM ${T.rates} WHERE id_rate_type = ? LIMIT 1`, [id]);
			if (has) throw httpErr(409, "rates.e.base_locked");
		}
		await pool.query(`UPDATE ${T.types} SET ? , date_edit = NOW() WHERE id = ?`, [row, id]);
	} else {
		const [r] = await pool.query(`INSERT INTO ${T.types} SET ?, is_default = 0, date_add = NOW(), date_edit = NOW()`, [row]);
		id = r.insertId;
	}
	defaultTypeCache = null;
	return { id };
}

async function setDefaultType(id) {
	await ready();
	const [[cur]] = await pool.query(`SELECT id, active FROM ${T.types} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "rates.e.not_found");
	if (!cur.active) throw httpErr(409, "rates.e.default_inactive");
	await pool.query(`UPDATE ${T.types} SET is_default = (id = ?)`, [id]);
	defaultTypeCache = null;
	return { id };
}

async function removeType(id) {
	await ready();
	const [[cur]] = await pool.query(`SELECT id, is_default FROM ${T.types} WHERE id = ?`, [id]);
	if (!cur) throw httpErr(404, "rates.e.not_found");
	if (cur.is_default) throw httpErr(409, "rates.e.default_delete");
	await pool.query(`DELETE FROM ${T.types} WHERE id = ?`, [id]); // історія — ON DELETE CASCADE
	return { ok: true };
}

/* ═══ Історія курсів ═══ */

/** Записати курси: items [{ currency, rate, units }] на дату; той самий день перезаписується */
async function record(idType, date, items, { source = "manual", idUser = null } = {}) {
	if (!isDate(date)) throw httpErr(400, "rates.e.date");
	const t = await typeOf(idType);
	if (!t) throw httpErr(404, "rates.e.not_found");
	const rows = [];
	for (const it of items || []) {
		const cur = String(it.currency || "").toUpperCase();
		if (!CUR_RE.test(cur) || cur === t.base_currency) continue;
		const units = Math.max(1, Math.min(1000000, parseInt(it.units, 10) || 1));
		let rate;
		try {
			rate = money.D(it.rate);
		} catch (e) {
			throw httpErr(400, "rates.e.rate");
		}
		if (rate.sign() <= 0) throw httpErr(400, "rates.e.rate");
		rows.push([t.id, cur, date, rate.toFixed(10), units, String(source).slice(0, 32), idUser || null]);
	}
	if (!rows.length) return { saved: 0 };
	await pool.query(
		`INSERT INTO ${T.rates} (id_rate_type, currency, rate_date, rate, units, source, id_user, date_add) VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?, NOW())").join(", ")}
		 ON DUPLICATE KEY UPDATE rate = VALUES(rate), units = VALUES(units), source = VALUES(source), id_user = VALUES(id_user), date_add = NOW()`,
		rows.flat()
	);
	return { saved: rows.length };
}

async function removeRate(id) {
	const [r] = await pool.query(`DELETE FROM ${T.rates} WHERE id = ?`, [id]);
	if (!r.affectedRows) throw httpErr(404, "rates.e.not_found");
	return { ok: true };
}

/** Історія: фільтр тип / валюта / період, сторінками */
async function history({ id_rate_type, currency, from, to, page = 1, limit = 50 } = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (id_rate_type) (where.push("r.id_rate_type = ?"), params.push(Number(id_rate_type)));
	if (CUR_RE.test(String(currency || ""))) (where.push("r.currency = ?"), params.push(currency));
	if (isDate(from)) (where.push("r.rate_date >= ?"), params.push(from));
	if (isDate(to)) (where.push("r.rate_date <= ?"), params.push(to));
	limit = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
	page = Math.max(1, parseInt(page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.rates} r WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT r.id, r.id_rate_type, t.name AS type_name, t.base_currency, r.currency, DATE_FORMAT(r.rate_date, '%Y-%m-%d') AS rate_date, r.rate, r.units, r.source, r.date_add,
		        NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name
		   FROM ${T.rates} r JOIN ${T.types} t ON t.id = r.id_rate_type LEFT JOIN \`${P}users\` u ON u.id = r.id_user
		  WHERE ${where.join(" AND ")} ORDER BY r.rate_date DESC, r.currency LIMIT ? OFFSET ?`,
		[...params, limit, (page - 1) * limit]
	);
	return { total: Number(n), page, limit, rows: rows.map((r) => ({ ...r, rate: money.D(r.rate).toString() })) };
}

/**
 * Курс валюти на дату: { rate (Dec, за 1 одиницю), rate_date, units, type, base }.
 * Валюта типу → 1. Немає курсу на цю дату або раніше → null.
 */
async function rateOn(code, date, { type = null } = {}) {
	const t = await typeOf(type);
	if (!t) return null;
	code = String(code || "").toUpperCase();
	const d = isDate(date) ? date : today();
	if (code === t.base_currency) return { rate: money.D(1), rate_date: d, units: 1, type: t.id, base: t.base_currency };
	const [[r]] = await pool.query(
		`SELECT rate, units, DATE_FORMAT(rate_date, '%Y-%m-%d') AS rate_date FROM ${T.rates}
		  WHERE id_rate_type = ? AND currency = ? AND rate_date <= ? ORDER BY rate_date DESC LIMIT 1`,
		[t.id, code, d]
	);
	if (!r) return null;
	return { rate: money.D(r.rate).div(r.units || 1, 12), rate_date: r.rate_date, units: Number(r.units), type: t.id, base: t.base_currency };
}

/**
 * Перерахунок суми з валюти from у to на дату за типом курсу (через валюту типу).
 * Повертає { amount (Dec, з точністю валюти to), rate (Dec: скільки to за 1 from), rate_date } або кидає 409.
 */
async function convert(amount, from, to, date, { type = null, mode = "half_up" } = {}) {
	from = String(from || "").toUpperCase();
	to = String(to || "").toUpperCase();
	if (from === to) return { amount: money.roundCurrency(amount, to, mode), rate: money.D(1), rate_date: isDate(date) ? date : today() };
	const [a, b] = await Promise.all([rateOn(from, date, { type }), rateOn(to, date, { type })]);
	if (!a || !b) throw httpErr(409, "rates.e.no_rate", { currency: !a ? from : to, date: isDate(date) ? date : today() });
	const rate = a.rate.div(b.rate, 12);
	const older = a.rate_date < b.rate_date ? a.rate_date : b.rate_date;
	return { amount: money.convert(amount, rate, { to, mode }), rate, rate_date: older };
}

/* ═══ Оновлення автоматичних типів ═══ */

/** Курси джерела у валюті типу: Map(code → Dec за 1 одиницю) */
async function fetchFor(t) {
	const currency = require("../orders/currency");
	const settings = require("../catalog/products/settings");
	const sysBase = await currency.getBase();
	const list = ((await settings.get("currencies")).list || []).map((c) => c.code);
	const codes = [...new Set([...list, t.base_currency, sysBase])];
	let inSys; // code → курс у основній валюті системи
	if (t.provider === "catalog") {
		const r = await currency.getRates();
		inSys = new Map(Object.entries(r).map(([k, v]) => [k, money.D(v)]));
	} else {
		const m = await require("../catalog/products/pricing").fetchProvider(t.provider, codes, sysBase);
		inSys = new Map([...m].map(([k, v]) => [k, money.D(v)]));
	}
	inSys.set(sysBase, money.D(1));
	// Крос-курс до валюти типу: курс(code) / курс(base типу)
	const baseRate = inSys.get(t.base_currency);
	if (!baseRate || baseRate.sign() <= 0) throw new Error(`no rate for ${t.base_currency}`);
	const out = new Map();
	for (const [k, v] of inSys) if (k !== t.base_currency && v.sign() > 0) out.set(k, v.div(baseRate, 10));
	return out;
}

/** Оновити тип зараз (кнопка або крон): запис за сьогодні */
async function refresh(idType, { idUser = null } = {}) {
	const t = await typeOf(idType);
	if (!t) throw httpErr(404, "rates.e.not_found");
	if (t.provider === "manual") throw httpErr(409, "rates.e.manual");
	let m;
	try {
		m = await fetchFor(t);
	} catch (e) {
		if (e.status) throw e;
		throw httpErr(502, "rates.e.fetch", { error: String(e.message || e).slice(0, 200) });
	}
	const items = [...m].map(([currency, rate]) => ({ currency, rate: rate.toString(), units: 1 }));
	const r = await record(t.id, today(), items, { source: t.provider, idUser });
	return { ...r, date: today() };
}

/** Крон: усі активні автоматичні типи; помилка одного не зупиняє інші */
async function refreshAll() {
	await ready();
	const [rows] = await pool.query(`SELECT id, code, provider FROM ${T.types} WHERE active = 1 AND provider <> 'manual'`);
	for (const t of rows) {
		try {
			await refresh(t.id);
		} catch (e) {
			// Модуль курсів вимкнено чи джерело не відповіло — лишається останній відомий курс
			logging.warn({ module: "rates", type: t.code }, `rate refresh failed: ${e.vars ? e.vars.error : e.message}`);
		}
	}
}

module.exports = { ready, types, providers, typeOf, saveType, setDefaultType, removeType, record, removeRate, history, rateOn, convert, refresh, refreshAll, today, BUILTIN };
