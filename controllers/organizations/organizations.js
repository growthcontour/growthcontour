"use strict";

/**
 * Організації — юридичні особи і підприємці, від імені яких працює система (етап F1 обліку).
 *
 * Ядро міжнародне: організація має країну, тип суб'єкта, функціональну (базову) валюту, часовий пояс,
 * початок фінансового року. Податкові номери — через реєстр типів ідентифікаторів (clients_identifier_types,
 * спільний для клієнтів і організацій; тип має країну і перевірку). Податкові режими — окремими профілями
 * пізніше (етап L6 / пакет країни), тут лише загальна ознака "зареєстрована платником ПДВ / VAT / GST".
 *
 * Таблиці: <prefix>organizations, <prefix>organizations_identifiers, <prefix>organizations_bank_accounts,
 *   <prefix>organizations_activities    — види діяльності (КВЕД / NACE …): код, назва, основний, дати початку і кінця;
 *   <prefix>organizations_responsibles  — відповідальні особи з історією: керівник, головний бухгалтер, бухгалтер,
 *                                         податковий спеціаліст, касир, кадровик, підписант; користувач системи або ПІБ,
 *                                         посада, підстава повноважень, дати. Документи беруть особу, чинну на дату;
 *   <prefix>organizations_certificates  — сертифікати КЕП / ЕЦП: власник, призначення (підпис, печатка, шифрування),
 *                                         серійний номер, видавець (АЦСК), код власника, строк дії, де зберігається
 *                                         ключ (токен, хмара, провайдер підпису). Приватні ключі система не зберігає.
 *                                         Щоденно (daily) — нагадування про закінчення строку за 30, 7 і 1 день.
 * Організаційно-правова форма і довідники видів діяльності — від пакета країни (registerLookup): пакет дає пошук
 * і перевірку кодів; без пакета коди вводяться вручну.
 * Внутрішньогрупові операції: id_client / id_supplier — записи контрагента, якими ця організація є в обліку інших
 * організацій групи (groupPartner): правила проведення отримують змінні group.*, проводки — id_partner_organization
 * для виключення при консолідації.
 * Одна організація — основна (is_default): її отримують нові записи, для яких організацію не вказано.
 * Прив'язка: orders, deals, documents — власне поле id_organization; склади — products_warehouses.id_organization
 * (документи складу й замовлення постачальникам належать організації складу); сайти й інтеграції —
 * settings_integrations.id_organization (організація замовлень з цього джерела).
 *
 * seller(id, { currency }) — реквізити продавця для шаблонів документів: назва, код (перший ідентифікатор),
 * адреса, телефон, рахунок (основний у валюті документа, інакше основний), банк, платник ПДВ, підписант, зображення.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const T = {
	org: `\`${P}organizations\``,
	ids: `\`${P}organizations_identifiers\``,
	banks: `\`${P}organizations_bank_accounts\``,
	idTypes: `\`${P}clients_identifier_types\``,
	idTypesLang: `\`${P}clients_identifier_types_lang\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });

const ENTITY_TYPES = ["company", "sole_proprietor", "nonprofit", "government", "other"];
const STATUSES = ["active", "liquidation", "suspended", "closed"];
const IMAGES = ["logo", "stamp", "signature"];
const IMAGE_MAX = 400 * 1024;
const FIELDS = [
	"code", "entity_type", "legal_form", "country", "name_full", "name_short", "brand_name", "status", "base_currency", "timezone", "fiscal_year_start",
	"registration_date", "termination_date", "address_legal", "address_actual", "address_postal", "address_tax", "tax_authority_code", "tax_authority_name",
	"phone", "email", "website", "vat_registered", "id_client", "id_supplier", "note",
];
const T2 = {
	act: `\`${P}organizations_activities\``,
	resp: `\`${P}organizations_responsibles\``,
	cert: `\`${P}organizations_certificates\``,
	users: `\`${P}users\``,
};
/** Ролі відповідальних осіб; ролі SINGLE — одна особа на дату (періоди не перетинаються) */
const ROLES = ["director", "chief_accountant", "accountant", "tax_specialist", "cashier", "hr", "signer"];
const SINGLE = ["director", "chief_accountant", "signer"];
const CERT_PURPOSES = ["sign", "stamp", "encrypt"];
const CERT_STORAGES = ["token", "cloud", "provider", "file"];
const CERT_NOTICE_DAYS = [30, 7, 1];

/* ─── Довідники пакетів країн: організаційно-правові форми, види діяльності ─── */
const LOOKUP_KINDS = ["legal_form", "activity"];
const LOOKUPS = new Map(); // `${country}:${kind}` → { search(q, limit) → [{ code, name }], byCode(code) → { code, name } | null }
function registerLookup(country, kind, impl) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || !LOOKUP_KINDS.includes(kind) || !impl || typeof impl.search !== "function" || typeof impl.byCode !== "function") throw new Error("organizations.registerLookup: country, kind, { search, byCode }");
	LOOKUPS.set(`${c}:${kind}`, impl);
}
const lookupOf = (country, kind) => LOOKUPS.get(`${String(country || "").toUpperCase()}:${kind}`) || null;
async function lookup(country, kind, q) {
	const l = lookupOf(country, kind);
	if (!l) return { available: false, rows: [] };
	const rows = await l.search(String(q || "").trim().slice(0, 100), 30);
	return { available: true, rows: (rows || []).map((r) => ({ code: String(r.code), name: String(r.name) })) };
}

/* ─── Право "Налаштування → Організації" ─── */
const PAGE = "settings.organizations";
const PAGE_NAMES = {
	en: "Organizations", uk: "Організації", de: "Organisationen", es: "Organizaciones", fr: "Organisations", it: "Organizzazioni",
	pl: "Organizacje", nl: "Organisaties", pt: "Organizações", ja: "組織", ko: "조직", zh: "组织",
};
let pagesReady = null;
function ensurePage() {
	if (!pagesReady)
		pagesReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 5)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			// Лише адміністратори (група 1); іншим — через права груп
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
			logging.info({ module: "organizations" }, `permission page ${PAGE} created`);
		})().catch((e) => {
			pagesReady = null;
			throw e;
		});
	return pagesReady;
}

/* ─── Основна організація: створюється, якщо немає жодної ─── */
let defaultReady = null;
function ensureDefault() {
	if (!defaultReady)
		defaultReady = (async () => {
			const [[any]] = await pool.query(`SELECT id FROM ${T.org} LIMIT 1`);
			if (any) return;
			const base = await require("../orders/currency").getBase().catch(() => "EUR");
			await pool.query(
				`INSERT IGNORE INTO ${T.org} (id, code, entity_type, country, name_full, name_short, status, is_default, base_currency, timezone, fiscal_year_start, date_add, date_edit)
				 VALUES (1, 'MAIN', 'company', NULL, 'My company', 'My company', 'active', 1, ?, ?, 1, NOW(), NOW())`,
				[String(base || "EUR").slice(0, 3), require("../../core/timezone").TZ || "UTC"]
			);
			logging.info({ module: "organizations" }, "default organization created");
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

/* ─── Кеш реквізитів для документів ─── */
let cache = new Map();
const invalidate = () => {
	cache = new Map();
	groupCache.at = 0;
};

const norm = (v) => String(v || "").replace(/[\s\-./]/g, "").toUpperCase();
const nul = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());

/** Типи ідентифікаторів (усі активні: підприємцю потрібні й "особисті" номери) */
async function identifierTypes(idLang) {
	const [rows] = await pool.query(
		`SELECT t.id, t.code, t.country, t.applies_kind, t.validation_regex,
		        COALESCE((SELECT l.name FROM ${T.idTypesLang} l WHERE l.id_identifier_type = t.id AND l.id_lang = ?), (SELECT l2.name FROM ${T.idTypesLang} l2 WHERE l2.id_identifier_type = t.id ORDER BY l2.id_lang LIMIT 1), t.code) AS name
		   FROM ${T.idTypes} t WHERE t.active = 1
		  ORDER BY t.country IS NULL, t.country, t.sort, t.id`,
		[idLang]
	);
	return rows;
}

async function list() {
	await ready();
	const [rows] = await pool.query(
		`SELECT o.id, o.code, o.entity_type, o.country, o.name_short, o.name_full, o.status, o.is_default, o.base_currency, o.vat_registered,
		        (SELECT i.value FROM ${T.ids} i JOIN ${T.idTypes} t ON t.id = i.id_identifier_type WHERE i.id_organization = o.id ORDER BY t.sort, i.id LIMIT 1) AS identifier,
		        (SELECT COUNT(*) FROM ${T.banks} b WHERE b.id_organization = o.id AND b.active = 1) AS banks
		   FROM ${T.org} o ORDER BY o.is_default DESC, o.status = 'active' DESC, o.name_short`
	);
	return rows;
}

/** Короткий список для вибору в документах (етап F1.2 і далі) */
/** Діючі організації для вибору; req — лише доступні користувачу (users_organizations) */
async function options(req) {
	await ready();
	const [rows] = await pool.query(`SELECT id, code, name_short, country, base_currency, entity_type, is_default FROM ${T.org} WHERE status IN ('active', 'liquidation') ORDER BY is_default DESC, name_short`);
	const allow = allowedOf(req);
	return allow ? rows.filter((r) => allow.includes(Number(r.id))) : rows;
}

/** Організації, доступні користувачу: null — усі */
function allowedOf(req) {
	return req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
}

async function get(id) {
	await ready();
	const [[o]] = await pool.query(`SELECT * FROM ${T.org} WHERE id = ?`, [id]);
	if (!o) throw httpErr(404, "organizations.e.not_found");
	const [identifiers] = await pool.query(`SELECT id, id_identifier_type, value, country FROM ${T.ids} WHERE id_organization = ? ORDER BY id`, [id]);
	const [banks] = await pool.query(`SELECT id, account_number, bank_name, bank_code, currency, purpose, is_default, active FROM ${T.banks} WHERE id_organization = ? ORDER BY is_default DESC, sort, id`, [id]);
	const [activities] = await pool.query(`SELECT id, code, name, is_main, date_from, date_to FROM ${T2.act} WHERE id_organization = ? ORDER BY is_main DESC, sort, id`, [id]);
	const [responsibles] = await pool.query(
		`SELECT r.id, r.role, r.id_user, r.name, r.title, r.basis, r.tax_id, r.date_from, r.date_to, NULLIF(TRIM(CONCAT_WS(' ', u.last_name, u.first_name)), '') AS user_name
		   FROM ${T2.resp} r LEFT JOIN ${T2.users} u ON u.id = r.id_user WHERE r.id_organization = ? ORDER BY FIELD(r.role, ${ROLES.map(() => "?").join(", ")}), r.date_from DESC, r.id DESC`,
		[id, ...ROLES]
	);
	const [certificates] = await pool.query(
		`SELECT c.id, c.owner_name, c.id_user, c.purpose, c.serial, c.issuer, c.owner_code, c.valid_from, c.valid_to, c.storage, c.provider, c.note, c.active
		   FROM ${T2.cert} c WHERE c.id_organization = ? ORDER BY c.active DESC, c.valid_to DESC, c.id DESC`,
		[id]
	);
	const [integrations] = await pool.query(`SELECT id, name, type, active FROM \`${P}settings_integrations\` WHERE id_organization = ? ORDER BY name`, [id]).catch(() => [[]]);
	const party = async (table, col, idv) => {
		if (!idv) return null;
		const [[r]] = await pool.query(`SELECT id, ${col} AS name FROM \`${P}${table}\` WHERE id = ?`, [idv]).catch(() => [[null]]);
		return r ? { id: Number(r.id), name: r.name } : { id: Number(idv), name: `#${idv}` };
	};
	const ymdOf = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
	return {
		...o,
		identifiers,
		banks,
		activities: activities.map((a) => ({ ...a, is_main: !!a.is_main, date_from: ymdOf(a.date_from), date_to: ymdOf(a.date_to) })),
		responsibles: responsibles.map((r) => ({ ...r, id_user: r.id_user ? Number(r.id_user) : null, date_from: ymdOf(r.date_from), date_to: ymdOf(r.date_to) })),
		certificates: certificates.map((c) => ({ ...c, id_user: c.id_user ? Number(c.id_user) : null, active: !!c.active, valid_from: ymdOf(c.valid_from), valid_to: ymdOf(c.valid_to) })),
		integrations: integrations.map((i) => ({ id: Number(i.id), name: i.name, type: i.type, active: !!Number(i.active) })),
		client: await party("clients", "display_name", o.id_client),
		supplier: await party("products_suppliers", "name", o.id_supplier),
		lookups: Object.fromEntries(LOOKUP_KINDS.map((k) => [k, !!lookupOf(o.country, k)])),
	};
}

async function defaultId() {
	await ready();
	const [[o]] = await pool.query(`SELECT id FROM ${T.org} WHERE is_default = 1 LIMIT 1`);
	if (o) return o.id;
	const [[first]] = await pool.query(`SELECT id FROM ${T.org} ORDER BY id LIMIT 1`);
	return first ? first.id : null;
}

function cleanImage(v) {
	const s = String(v || "");
	if (!s) return "";
	if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) throw httpErr(400, "organizations.e.image_type");
	if (s.length > Math.ceil((IMAGE_MAX * 4) / 3) + 64) throw httpErr(400, "organizations.e.image_size", { kb: Math.round(IMAGE_MAX / 1024) });
	return s;
}

const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const overlap = (a, b) => (a.date_from || "0000-00-00") <= (b.date_to || "9999-12-31") && (b.date_from || "0000-00-00") <= (a.date_to || "9999-12-31");
function checkRange(r, err) {
	r.date_from = isDate(r.date_from) ? r.date_from : null;
	r.date_to = isDate(r.date_to) ? r.date_to : null;
	if (r.date_from && r.date_to && r.date_to < r.date_from) throw httpErr(400, err);
}

/** Види діяльності: код (з довідника пакета, якщо є), назва, основний — один на будь-яку дату */
async function cleanActivities(country, list) {
	const lk = lookupOf(country, "activity");
	const out = [];
	const seen = new Set();
	for (const a of Array.isArray(list) ? list.slice(0, 100) : []) {
		const code = String(a.code || "").trim().slice(0, 32);
		if (!code) continue;
		const r = { code, name: nul(a.name) ? String(a.name).trim().slice(0, 500) : null, is_main: a.is_main === true || a.is_main === 1 || a.is_main === "1" ? 1 : 0, date_from: a.date_from, date_to: a.date_to };
		checkRange(r, "organizations.e.activity_dates");
		const key = `${code}:${r.date_from || ""}`;
		if (seen.has(key)) throw httpErr(400, "organizations.e.activity_dup", { code });
		seen.add(key);
		if (lk) {
			const ref = await lk.byCode(code);
			if (!ref) throw httpErr(400, "organizations.e.activity_code", { code });
			if (!r.name) r.name = String(ref.name).slice(0, 500);
		}
		if (!r.name) throw httpErr(400, "organizations.e.activity_name", { code });
		out.push(r);
	}
	const mains = out.filter((a) => a.is_main);
	for (let i = 0; i < mains.length; i++) for (let j = i + 1; j < mains.length; j++) if (overlap(mains[i], mains[j])) throw httpErr(400, "organizations.e.activity_main");
	return out;
}

/** Відповідальні: роль, користувач або ПІБ, дати; керівник, головний бухгалтер, підписант — без перетину періодів */
async function cleanResponsibles(list) {
	const out = [];
	const users = new Map();
	for (const r of Array.isArray(list) ? list.slice(0, 200) : []) {
		if (!ROLES.includes(r.role)) continue;
		const x = { id: Number(r.id) || 0, role: r.role, id_user: Number(r.id_user) || null, name: nul(r.name) ? String(r.name).trim().slice(0, 255) : null, title: nul(r.title) ? String(r.title).trim().slice(0, 255) : null, basis: nul(r.basis) ? String(r.basis).trim().slice(0, 255) : null, tax_id: nul(r.tax_id) ? String(r.tax_id).replace(/\s/g, "").slice(0, 32) : null, date_from: r.date_from, date_to: r.date_to };
		checkRange(x, "organizations.e.responsible_dates");
		if (x.id_user) {
			if (!users.has(x.id_user)) {
				const [[u]] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name, patronymic)), '') AS name FROM ${T2.users} WHERE id = ?`, [x.id_user]);
				users.set(x.id_user, u || null);
			}
			const u = users.get(x.id_user);
			if (!u) throw httpErr(400, "organizations.e.responsible_user");
			if (!x.name) x.name = u.name ? String(u.name).slice(0, 255) : null;
		}
		if (!x.name) throw httpErr(400, "organizations.e.responsible_name");
		out.push(x);
	}
	for (const role of SINGLE) {
		const rs = out.filter((r) => r.role === role);
		for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) if (overlap(rs[i], rs[j])) throw httpErr(400, "organizations.e.responsible_overlap", { role });
	}
	return out;
}

/** Сертифікати КЕП: лише відомості про сертифікат, без ключів */
async function cleanCertificates(list) {
	const out = [];
	for (const c of Array.isArray(list) ? list.slice(0, 100) : []) {
		const serial = String(c.serial || "").replace(/\s+/g, "").toUpperCase().slice(0, 128);
		if (!serial) continue;
		const x = {
			id: Number(c.id) || 0,
			owner_name: nul(c.owner_name) ? String(c.owner_name).trim().slice(0, 255) : null,
			id_user: Number(c.id_user) || null,
			purpose: CERT_PURPOSES.includes(c.purpose) ? c.purpose : "sign",
			serial,
			issuer: nul(c.issuer) ? String(c.issuer).trim().slice(0, 255) : null,
			owner_code: nul(c.owner_code) ? String(c.owner_code).replace(/\s+/g, "").slice(0, 32) : null,
			valid_from: isDate(c.valid_from) ? c.valid_from : null,
			valid_to: isDate(c.valid_to) ? c.valid_to : null,
			storage: CERT_STORAGES.includes(c.storage) ? c.storage : "token",
			provider: nul(c.provider) ? String(c.provider).trim().slice(0, 64) : null,
			note: nul(c.note) ? String(c.note).trim().slice(0, 500) : null,
			active: c.active === false || c.active === 0 || c.active === "0" ? 0 : 1,
		};
		if (!x.valid_to) throw httpErr(400, "organizations.e.cert_valid_to", { serial });
		if (x.valid_from && x.valid_from > x.valid_to) throw httpErr(400, "organizations.e.cert_dates", { serial });
		if (!x.owner_name && !x.id_user) throw httpErr(400, "organizations.e.cert_owner", { serial });
		if (x.id_user) {
			const [[u]] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name, patronymic)), '') AS name FROM ${T2.users} WHERE id = ?`, [x.id_user]);
			if (!u) throw httpErr(400, "organizations.e.responsible_user");
			if (!x.owner_name) x.owner_name = u.name ? String(u.name).slice(0, 255) : null;
		}
		if (out.some((o) => o.serial === serial && o.issuer === x.issuer)) throw httpErr(400, "organizations.e.cert_dup", { serial });
		out.push(x);
	}
	return out;
}

/** Замінити рядки організації: з id — оновлюються (зберігають id), решта — видаляються, нові — додаються */
async function replaceRows(conn, table, idOrg, rows, cols) {
	const keep = rows.filter((r) => r.id).map((r) => r.id);
	await conn.query(`DELETE FROM ${table} WHERE id_organization = ?${keep.length ? " AND id NOT IN (?)" : ""}`, keep.length ? [idOrg, keep] : [idOrg]);
	for (const r of rows) {
		const vals = cols.map((c) => r[c]);
		if (r.id) {
			const [u] = await conn.query(`UPDATE ${table} SET ${cols.map((c) => `\`${c}\` = ?`).join(", ")}, date_edit = NOW() WHERE id = ? AND id_organization = ?`, [...vals, r.id, idOrg]);
			if (u.affectedRows) continue;
		}
		await conn.query(`INSERT INTO ${table} (id_organization, ${cols.map((c) => `\`${c}\``).join(", ")}, date_add, date_edit) VALUES (?, ${cols.map(() => "?").join(", ")}, NOW(), NOW())`, [idOrg, ...vals]);
	}
}

/**
 * Зберегти організацію (id = 0 — нова). b: поля FIELDS, identifiers [{ id_identifier_type, value }],
 * banks [{ id?, account_number, bank_name, bank_code, currency, purpose, is_default, active }], images { logo, stamp, signature } (ключ відсутній — без змін),
 * activities [{ code, name, is_main, date_from, date_to }], responsibles [{ id?, role, id_user, name, title, basis, date_from, date_to }],
 * certificates [{ id?, owner_name, id_user, purpose, serial, issuer, owner_code, valid_from, valid_to, storage, provider, note, active }].
 * Ідентифікатори і рахунки замінюються повністю (рахунки з id оновлюються — зберігають id для майбутніх посилань).
 */
async function save(id, b, idUser) {
	await ready();
	const v = {};
	for (const f of FIELDS) v[f] = b[f];
	v.code = nul(v.code);
	v.name_short = nul(v.name_short);
	v.name_full = nul(v.name_full) || v.name_short;
	if (!v.name_short) throw httpErr(400, "organizations.e.name");
	v.entity_type = ENTITY_TYPES.includes(v.entity_type) ? v.entity_type : "company";
	v.status = STATUSES.includes(v.status) ? v.status : "active";
	v.country = /^[A-Za-z]{2}$/.test(String(v.country || "")) ? String(v.country).toUpperCase() : null;
	v.base_currency = /^[A-Za-z]{3}$/.test(String(v.base_currency || "")) ? String(v.base_currency).toUpperCase() : null;
	if (!v.base_currency) throw httpErr(400, "organizations.e.currency");
	v.timezone = nul(v.timezone);
	if (v.timezone) {
		try {
			new Intl.DateTimeFormat("en", { timeZone: v.timezone });
		} catch {
			throw httpErr(400, "organizations.e.timezone");
		}
	}
	v.fiscal_year_start = Math.min(12, Math.max(1, parseInt(v.fiscal_year_start, 10) || 1));
	for (const f of ["registration_date", "termination_date"]) v[f] = isDate(v[f]) ? v[f] : null;
	if (v.registration_date && v.termination_date && v.termination_date < v.registration_date) throw httpErr(400, "organizations.e.dates");
	for (const f of ["brand_name", "address_legal", "address_actual", "address_postal", "address_tax", "tax_authority_name", "phone", "email", "website", "note"]) v[f] = nul(v[f]);
	v.tax_authority_code = nul(v.tax_authority_code) ? String(v.tax_authority_code).trim().slice(0, 32) : null;
	// Організаційно-правова форма: код з довідника пакета країни (якщо є), інакше як введено
	v.legal_form = nul(v.legal_form) ? String(v.legal_form).trim().slice(0, 16) : null;
	if (v.legal_form) {
		const lf = lookupOf(v.country, "legal_form");
		if (lf && !(await lf.byCode(v.legal_form))) throw httpErr(400, "organizations.e.legal_form", { code: v.legal_form });
	}
	v.id_client = Number(v.id_client) || null;
	v.id_supplier = Number(v.id_supplier) || null;
	if (v.id_client) {
		const [[c]] = await pool.query(`SELECT id FROM \`${P}clients\` WHERE id = ?`, [v.id_client]);
		if (!c) throw httpErr(400, "organizations.e.group_party");
	}
	if (v.id_supplier) {
		const [[c]] = await pool.query(`SELECT id FROM \`${P}products_suppliers\` WHERE id = ?`, [v.id_supplier]);
		if (!c) throw httpErr(400, "organizations.e.group_party");
	}
	const activities = await cleanActivities(v.country, b.activities);
	const responsibles = await cleanResponsibles(b.responsibles);
	const certificates = await cleanCertificates(b.certificates);
	v.vat_registered = b.vat_registered === true || b.vat_registered === 1 || b.vat_registered === "1" ? 1 : 0;

	// Ідентифікатори: тип має бути активним і відповідати країні (або бути без країни); формат — за правилом типу
	const [types] = await pool.query(`SELECT id, code, country, validation_regex FROM ${T.idTypes} WHERE active = 1`);
	const typeOf = new Map(types.map((t) => [Number(t.id), t]));
	const identifiers = [];
	const seen = new Set();
	for (const it of Array.isArray(b.identifiers) ? b.identifiers.slice(0, 30) : []) {
		const t = typeOf.get(Number(it.id_identifier_type));
		const value = String(it.value || "").trim();
		if (!t || !value) continue;
		if (seen.has(t.id)) throw httpErr(400, "organizations.e.identifier_dup");
		seen.add(t.id);
		if (t.validation_regex) {
			let ok = true;
			try {
				ok = new RegExp(t.validation_regex).test(norm(value)) || new RegExp(t.validation_regex).test(value);
			} catch {}
			if (!ok) throw httpErr(400, "organizations.e.identifier_format", { value });
		}
		// контрольна сума номера — перевірка пакета країни
		if (!require("../clients/normalize").checkIdentifier(t.code, norm(value))) throw httpErr(400, "organizations.e.identifier_format", { value });
		identifiers.push({ type: t.id, value: value.slice(0, 64), normalized: norm(value).slice(0, 64), country: t.country || v.country });
	}

	// Банківські рахунки: номер обов'язковий; основний — один на валюту
	const banks = [];
	for (const a of Array.isArray(b.banks) ? b.banks.slice(0, 50) : []) {
		const num = String(a.account_number || "").replace(/\s+/g, "").toUpperCase();
		if (!num) continue;
		const cur = /^[A-Za-z]{3}$/.test(String(a.currency || "")) ? String(a.currency).toUpperCase() : v.base_currency;
		banks.push({
			id: Number(a.id) || 0,
			account_number: num.slice(0, 64),
			bank_name: nul(a.bank_name) ? String(a.bank_name).trim().slice(0, 255) : null,
			bank_code: nul(a.bank_code) ? String(a.bank_code).trim().replace(/\s+/g, "").toUpperCase().slice(0, 32) : null,
			currency: cur,
			purpose: nul(a.purpose) ? String(a.purpose).trim().slice(0, 255) : null,
			is_default: a.is_default === true || a.is_default === 1 || a.is_default === "1" ? 1 : 0,
			active: a.active === false || a.active === 0 || a.active === "0" ? 0 : 1,
		});
	}
	const curDefault = new Set();
	for (const a of banks) {
		if (!a.is_default) continue;
		if (curDefault.has(a.currency)) a.is_default = 0;
		else curDefault.add(a.currency);
	}

	const images = {};
	for (const k of IMAGES) if (b.images && k in b.images) images[k] = cleanImage(b.images[k]);

	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		if (v.code) {
			const [[dup]] = await conn.query(`SELECT id FROM ${T.org} WHERE code = ? AND id <> ?`, [v.code, id || 0]);
			if (dup) throw httpErr(409, "organizations.e.code_dup");
		}
		// Запис контрагента належить одній організації групи
		for (const col of ["id_client", "id_supplier"]) {
			if (!v[col]) continue;
			const [[dup]] = await conn.query(`SELECT name_short FROM ${T.org} WHERE ${col} = ? AND id <> ?`, [v[col], id || 0]);
			if (dup) throw httpErr(409, "organizations.e.group_dup", { name: dup.name_short });
		}
		const cols = FIELDS.map((f) => `\`${f}\` = ?`).join(", ");
		const vals = FIELDS.map((f) => v[f]);
		if (id) {
			const [[cur]] = await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [id]);
			if (!cur) throw httpErr(404, "organizations.e.not_found");
			await conn.query(`UPDATE ${T.org} SET ${cols}, id_user_edit = ?, date_edit = NOW() WHERE id = ?`, [...vals, idUser || null, id]);
		} else {
			const [r] = await conn.query(`INSERT INTO ${T.org} SET ${cols}, is_default = 0, id_user_add = ?, id_user_edit = ?, date_add = NOW(), date_edit = NOW()`, [...vals, idUser || null, idUser || null]);
			id = r.insertId;
		}
		for (const k of Object.keys(images)) await conn.query(`UPDATE ${T.org} SET \`${k}\` = ? WHERE id = ?`, [images[k] || null, id]);

		await conn.query(`DELETE FROM ${T.ids} WHERE id_organization = ?`, [id]);
		if (identifiers.length)
			await conn.query(`INSERT INTO ${T.ids} (id_organization, id_identifier_type, value, value_normalized, country, date_add) VALUES ?`, [
				identifiers.map((i) => [id, i.type, i.value, i.normalized, i.country, new Date()]),
			]);

		await conn.query(`DELETE FROM ${T2.act} WHERE id_organization = ?`, [id]);
		if (activities.length)
			await conn.query(`INSERT INTO ${T2.act} (id_organization, code, name, is_main, date_from, date_to, sort) VALUES ?`, [activities.map((a, i) => [id, a.code, a.name, a.is_main, a.date_from, a.date_to, i + 1])]);
		await replaceRows(conn, T2.resp, id, responsibles, ["role", "id_user", "name", "title", "basis", "tax_id", "date_from", "date_to"]);
		await replaceRows(conn, T2.cert, id, certificates, ["owner_name", "id_user", "purpose", "serial", "issuer", "owner_code", "valid_from", "valid_to", "storage", "provider", "note", "active"]);
		// Сертифікат з новим (далеким) строком — нагадування починаються знову
		await conn.query(`UPDATE ${T2.cert} SET notified_days = NULL WHERE id_organization = ? AND valid_to > DATE_ADD(CURDATE(), INTERVAL ? DAY)`, [id, Math.max(...CERT_NOTICE_DAYS)]);

		const keep = banks.filter((a) => a.id).map((a) => a.id);
		await conn.query(`DELETE FROM ${T.banks} WHERE id_organization = ?${keep.length ? " AND id NOT IN (?)" : ""}`, keep.length ? [id, keep] : [id]);
		let sort = 0;
		for (const a of banks) {
			sort++;
			if (a.id) {
				const [u] = await conn.query(
					`UPDATE ${T.banks} SET account_number = ?, bank_name = ?, bank_code = ?, currency = ?, purpose = ?, is_default = ?, active = ?, sort = ?, date_edit = NOW() WHERE id = ? AND id_organization = ?`,
					[a.account_number, a.bank_name, a.bank_code, a.currency, a.purpose, a.is_default, a.active, sort, a.id, id]
				);
				if (u.affectedRows) continue;
			}
			await conn.query(
				`INSERT INTO ${T.banks} (id_organization, account_number, bank_name, bank_code, currency, purpose, is_default, active, sort, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
				[id, a.account_number, a.bank_name, a.bank_code, a.currency, a.purpose, a.is_default, a.active, sort]
			);
		}
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		if (e.code === "ER_DUP_ENTRY") throw httpErr(409, "organizations.e.code_dup");
		throw e;
	} finally {
		conn.release();
	}
	invalidate();
	return { ok: true, id };
}

/** Зробити основною. Основна не може бути закритою */
async function setDefault(id) {
	await ready();
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [[o]] = await conn.query(`SELECT id, status FROM ${T.org} WHERE id = ? FOR UPDATE`, [id]);
		if (!o) throw httpErr(404, "organizations.e.not_found");
		if (o.status === "closed") throw httpErr(409, "organizations.e.closed_default");
		await conn.query(`UPDATE ${T.org} SET is_default = 0 WHERE is_default = 1`);
		await conn.query(`UPDATE ${T.org} SET is_default = 1, date_edit = NOW() WHERE id = ?`, [id]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	invalidate();
	return { ok: true };
}

/**
 * Видалити можна лише організацію, яку ніде не використано (з етапу F1.2 — замовлення, угоди, документи);
 * основну не видаляємо. Інакше — статус "закрита".
 */
async function remove(id) {
	await ready();
	const [[o]] = await pool.query(`SELECT id, is_default FROM ${T.org} WHERE id = ?`, [id]);
	if (!o) throw httpErr(404, "organizations.e.not_found");
	if (Number(o.is_default)) throw httpErr(409, "organizations.e.default_delete");
	const [cols] = await pool.query(
		`SELECT TABLE_NAME AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'id_organization' AND TABLE_NAME LIKE ? AND TABLE_NAME NOT IN (?)`,
		// Власні таблиці картки і політики видаляються разом з організацією (ON DELETE CASCADE)
		[P.replace(/_/g, "\\_") + "%", ["organizations_identifiers", "organizations_bank_accounts", "organizations_activities", "organizations_responsibles", "organizations_certificates", "accounting_policies"].map((t) => P + t)]
	);
	for (const c of cols) {
		const [[used]] = await pool.query(`SELECT 1 AS x FROM \`${c.t}\` WHERE id_organization = ? LIMIT 1`, [id]);
		if (used) throw httpErr(409, "organizations.e.in_use");
	}
	// Партнер внутрішньогрупових проводок (журнал незмінний)
	const [[partner]] = await pool.query(`SELECT 1 AS x FROM \`${P}accounting_journal\` WHERE id_partner_organization = ? LIMIT 1`, [id]).catch(() => [[null]]);
	if (partner) throw httpErr(409, "organizations.e.in_use");
	await pool.query(`DELETE FROM ${T.org} WHERE id = ?`, [id]);
	invalidate();
	return { ok: true };
}

/**
 * Реквізити продавця для шаблонів документів (ключі як у шаблонах: seller.name, code, address, phone, iban, bank,
 * vat_payer, signer, logo, stamp, signature). id — організація документа (null — основна);
 * currency — валюта документа: рахунок у ній має перевагу.
 */
async function seller(id, { currency } = {}) {
	const oid = Number(id) || (await defaultId());
	const key = `${oid}:${currency || ""}`;
	const hit = cache.get(key);
	if (hit && hit.at > Date.now() - 60000) return hit.v;
	const [[o]] = oid ? await pool.query(`SELECT * FROM ${T.org} WHERE id = ?`, [oid]) : [[null]];
	if (!o) return { name: "", code: "", address: "", phone: "", email: "", iban: "", bank: "", bank_code: "", vat_payer: false, signer: "", signer_title: "", director: "", director_title: "", accountant: "", tax_authority: "", tax_authority_code: "", logo: "", stamp: "", signature: "", id_organization: null };
	const [[ident]] = await pool.query(
		`SELECT i.value FROM ${T.ids} i JOIN ${T.idTypes} t ON t.id = i.id_identifier_type WHERE i.id_organization = ? ORDER BY t.sort, i.id LIMIT 1`,
		[o.id]
	);
	const [[bank]] = await pool.query(
		`SELECT account_number, bank_name, bank_code FROM ${T.banks} WHERE id_organization = ? AND active = 1 ORDER BY currency = ? DESC, is_default DESC, sort, id LIMIT 1`,
		[o.id, String(currency || "").toUpperCase()]
	);
	const people = await responsiblesOn(o.id);
	const v = {
		id_organization: o.id,
		name: o.name_full || o.name_short || "",
		short_name: o.name_short || "",
		code: ident ? ident.value : "",
		address: o.address_legal || o.address_actual || "",
		phone: o.phone || "",
		email: o.email || "",
		iban: bank ? bank.account_number : "",
		bank: bank ? bank.bank_name || "" : "",
		bank_code: bank ? bank.bank_code || "" : "",
		vat_payer: !!Number(o.vat_registered),
		signer: (people.signer || people.director || {}).name || "",
		signer_title: (people.signer || people.director || {}).title || "",
		director: (people.director || {}).name || "",
		director_title: (people.director || {}).title || "",
		accountant: (people.chief_accountant || {}).name || "",
		tax_authority: o.tax_authority_name || "",
		tax_authority_code: o.tax_authority_code || "",
		logo: o.logo || "",
		stamp: o.stamp || "",
		signature: o.signature || "",
	};
	cache.set(key, { v, at: Date.now() });
	return v;
}

/**
 * Відповідальні особи організації на дату (за замовчуванням сьогодні): { роль → { name, title, basis, id_user } }.
 * Для ролей з кількома особами — та, що почала діяти пізніше.
 */
async function responsiblesOn(idOrg, date) {
	const d = isDate(date) ? date : new Date().toISOString().slice(0, 10);
	const [rows] = await pool.query(
		`SELECT role, id_user, name, title, basis, tax_id FROM ${T2.resp} WHERE id_organization = ? AND (date_from IS NULL OR date_from <= ?) AND (date_to IS NULL OR date_to >= ?)
		  ORDER BY date_from IS NULL, date_from DESC, id DESC`,
		[Number(idOrg), d, d]
	);
	const out = {};
	for (const r of rows) if (!out[r.role]) out[r.role] = { name: r.name || "", title: r.title || "", basis: r.basis || "", tax_id: r.tax_id || "", id_user: r.id_user ? Number(r.id_user) : null };
	return out;
}

/**
 * Організація групи, якою є контрагент: { client } або { supplier } → id організації або null.
 * self — організація документа (сама з собою операція не є внутрішньогруповою).
 */
let groupCache = { at: 0, client: new Map(), supplier: new Map() };
async function groupPartner({ client = null, supplier = null } = {}, self = null) {
	if (groupCache.at < Date.now() - 60000) {
		const [rows] = await pool.query(`SELECT id, id_client, id_supplier FROM ${T.org} WHERE id_client IS NOT NULL OR id_supplier IS NOT NULL`);
		groupCache = { at: Date.now(), client: new Map(rows.filter((r) => r.id_client).map((r) => [Number(r.id_client), Number(r.id)])), supplier: new Map(rows.filter((r) => r.id_supplier).map((r) => [Number(r.id_supplier), Number(r.id)])) };
	}
	const id = (client && groupCache.client.get(Number(client))) || (supplier && groupCache.supplier.get(Number(supplier))) || null;
	return id && Number(id) !== Number(self) ? id : null;
}

/** Щоденно: нагадування про закінчення строку сертифікатів КЕП (за 30, 7 і 1 день; власнику, головному бухгалтеру, керівнику) */
async function daily() {
	await ready();
	const LOCALE = process.env.APP_LOCALE || "uk";
	const i18n = require("../../config/i18n/i18n");
	const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
	const today = new Date().toISOString().slice(0, 10);
	const [rows] = await pool.query(
		`SELECT c.id, c.id_organization, c.id_user, c.owner_name, c.serial, c.purpose, c.valid_to, DATEDIFF(c.valid_to, ?) AS days, c.notified_days, o.name_short
		   FROM ${T2.cert} c JOIN ${T.org} o ON o.id = c.id_organization
		  WHERE c.active = 1 AND o.status <> 'closed' AND c.valid_to >= ? AND c.valid_to <= DATE_ADD(?, INTERVAL ? DAY)`,
		[today, today, today, Math.max(...CERT_NOTICE_DAYS)]
	);
	let sent = 0;
	for (const c of rows) {
		const days = Number(c.days);
		const step = CERT_NOTICE_DAYS.filter((n) => days <= n).sort((a, b) => a - b)[0];
		if (step === undefined || (c.notified_days !== null && Number(c.notified_days) <= step)) continue;
		const people = await responsiblesOn(c.id_organization, today);
		const to = new Set([c.id_user, (people.chief_accountant || {}).id_user, (people.director || {}).id_user].filter(Boolean).map(Number));
		const valid = String(c.valid_to instanceof Date ? c.valid_to.toISOString() : c.valid_to).slice(0, 10);
		for (const u of to)
			Promise.resolve(
				require("../notifications").notify({
					type: "organizations.certificate",
					channels: ["inapp", "webpush"],
					audience: { user: u },
					key: `org_cert_${c.id}_${step}`,
					priority: step <= 7 ? 7 : 5,
					payload: { title: tSys("organizations.n.cert_expires", { date: valid, days }), message: `${c.name_short} · ${c.owner_name || ""} · ${c.serial}`, url: `/settings/organizations/${c.id_organization}/`, date: new Date().toISOString() },
				})
			).catch((e) => logging.error(e));
		await pool.query(`UPDATE ${T2.cert} SET notified_days = ? WHERE id = ?`, [step, c.id]);
		if (to.size) sent++;
	}
	return { certificates: rows.length, notified: sent };
}

/**
 * Організація для нового запису: вказана (якщо існує й не закрита) → інакше основна.
 * Закрита організація нових записів не отримує.
 */
async function resolve(id, conn = pool) {
	const want = Number(id) || 0;
	if (want) {
		const [[o]] = await conn.query(`SELECT id FROM ${T.org} WHERE id = ? AND status <> 'closed'`, [want]);
		if (o) return o.id;
	}
	return defaultId();
}

/**
 * Організація нового запису, створеного користувачем: вказана (якщо доступна й не закрита) → основна (якщо доступна)
 * → перша доступна. Користувач без жодної доступної організації отримує 403.
 */
async function resolveFor(req, id, conn = pool) {
	const allow = allowedOf(req);
	if (!allow) return resolve(id, conn);
	if (!allow.length) throw httpErr(403, "organizations.e.no_access");
	const [rows] = await conn.query(`SELECT id, is_default FROM ${T.org} WHERE id IN (?) AND status <> 'closed' ORDER BY is_default DESC, id`, [allow]);
	if (!rows.length) throw httpErr(403, "organizations.e.no_access");
	const want = rows.find((r) => r.id === Number(id));
	return (want || rows[0]).id;
}

/** Те саме за id користувача (фонові дії від його імені: конвертація ліда тощо) */
async function resolveForUser(idUser, id, conn = pool) {
	const list = idUser ? await require("../authorization/authorization").organizationsFor(Number(idUser)) : null;
	return resolveFor({ user: { organizations: list } }, id, conn);
}

/** Організації користувача (users_organizations): [] — без обмежень */
async function userOrganizations(idUser) {
	const [rows] = await pool.query(`SELECT id_organization FROM \`${P}users_organizations\` WHERE id_user = ? ORDER BY id_organization`, [idUser]);
	return rows.map((r) => Number(r.id_organization));
}

/** Обмежити користувача організаціями; порожній список — доступ до всіх */
async function setUserOrganizations(idUser, ids) {
	const clean = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 500);
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`DELETE FROM \`${P}users_organizations\` WHERE id_user = ?`, [idUser]);
		if (clean.length) await conn.query(`INSERT INTO \`${P}users_organizations\` (id_user, id_organization) SELECT ?, id FROM ${T.org} WHERE id IN (?)`, [idUser, clean]);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	require("../authorization/authorization").invalidatePermissions(idUser);
	return userOrganizations(idUser);
}

/** Організація нового замовлення: вказана вручну → організація джерела (сайту, інтеграції) → основна */
async function forOrder(conn, { id_organization, id_integration } = {}) {
	if (Number(id_organization)) return resolve(id_organization, conn);
	if (Number(id_integration)) {
		const [[i]] = await conn.query(`SELECT id_organization FROM \`${P}settings_integrations\` WHERE id = ?`, [id_integration]);
		if (i && i.id_organization) return resolve(i.id_organization, conn);
	}
	return defaultId();
}

/** Організація складу (документи складу і замовлення постачальникам належать організації складу) */
async function forWarehouse(idWarehouse, conn = pool) {
	const [[w]] = Number(idWarehouse) ? await conn.query(`SELECT id_organization FROM \`${P}products_warehouses\` WHERE id = ?`, [idWarehouse]) : [[null]];
	return w && w.id_organization ? w.id_organization : defaultId();
}

/**
 * Змінити організацію замовлення або угоди. Закриту організацію вибрати не можна.
 * Уже видані документи не змінюються (вони зберігають реквізити на момент видачі).
 * Повертає { from, to } або null, якщо запис не знайдено.
 */
const ENTITY_TABLES = { order: { table: "orders", alive: "deleted_at IS NULL" }, deal: { table: "deals", alive: "active = 1" } };
async function assign(entity, id, idOrganization, req) {
	const e = ENTITY_TABLES[entity];
	if (!e) throw httpErr(400, "Validation failed");
	// Перенести можна лише в доступну користувачу організацію
	const allow = allowedOf(req);
	if (allow && !allow.includes(Number(idOrganization))) throw httpErr(403, "organizations.e.no_access");
	const [[o]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ? AND status <> 'closed'`, [Number(idOrganization) || 0]);
	if (!o) throw httpErr(400, "organizations.e.not_found");
	const [[row]] = await pool.query(`SELECT id, id_organization FROM \`${P}${e.table}\` WHERE id = ? AND ${e.alive}`, [id]);
	if (!row) return null;
	if (Number(row.id_organization) === o.id) return { from: o.id, to: o.id };
	await pool.query(`UPDATE \`${P}${e.table}\` SET id_organization = ? WHERE id = ?`, [o.id, id]);
	const [names] = await pool.query(`SELECT id, name_short FROM ${T.org} WHERE id IN (?)`, [[o.id, row.id_organization || 0]]);
	const nameOf = (x) => (names.find((n) => n.id === Number(x)) || {}).name_short || null;
	// Гроші й взаєморозрахунки замовлення переходять в іншу організацію
	if (entity === "order") await require("../finance/money").syncOrderNow(id).catch((e) => logging.error("[org assign money]", id, e));
	return { from: row.id_organization, to: o.id, from_name: nameOf(row.id_organization), to_name: nameOf(o.id) };
}

module.exports = { _test: { cleanActivities, cleanResponsibles, cleanCertificates, overlap }, ROLES, SINGLE, CERT_PURPOSES, CERT_STORAGES, LOOKUP_KINDS, registerLookup, lookup, responsiblesOn, groupPartner, daily, allowedOf, resolveFor, resolveForUser, userOrganizations, setUserOrganizations, assign, resolve, forOrder, forWarehouse, ENTITY_TYPES, STATUSES, IMAGES, ready, list, options, get, save, setDefault, remove, seller, defaultId, identifierTypes, invalidate };
