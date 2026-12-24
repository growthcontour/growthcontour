"use strict";
const { cssSafe } = require("../../helpers/security");

/**
 * Документи: рахунок, видаткова накладна, акт, пакувальний лист, чек, етикетка, довільні форми.
 *
 *   - шаблони з версіями, форматами, для мови й організації — templates.js; мова шаблонів — template.js; стандартні — defaults.js;
 *   - нумерація (documents_numbering) — шаблон номера з лічильником для кожного типу;
 *   - видані документи (documents) — номер, дата, знімок даних і HTML на момент видачі (документ не змінюється
 *     разом із замовленням), PDF у DOCUMENTS_DIR (controllers/documents/pdf.js).
 *
 * Мова документа — мова замовлення: підписи з locales/{мова}/documents.json, числа й дати — Intl за цією мовою,
 * валюта — валюта замовлення. Сума прописом — для гривні українською.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const settings = require("../catalog/products/settings");
const tpl = require("./template");
const defaults = require("./defaults");
const pdf = require("./pdf");
const templates = require("./templates");
const formats = require("./formats");

const fnOf = (m) => (typeof m === "function" ? m : m && typeof m.default === "function" ? m.default : m);
const sanitizeHtml = fnOf(require("sanitize-html"));

const T = {
	docs: `\`${P}documents\``,
	numbering: `\`${P}documents_numbering\``,
	settings: `\`${P}documents_settings\``,
};
const TYPES = defaults.TYPES;
const RESETS = ["never", "year", "month"];
const DEFAULT_PATTERN = "{ORDER}";
const NON_PRODUCT_ITEM_TYPES = ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"];
const DIR = path.resolve(process.env.DOCUMENTS_DIR || path.join(__dirname, "../../storage/documents"));
const APP_LOCALE = process.env.APP_LOCALE || "uk";
const PAGE_NAMES = { uk: "Документи", en: "Documents", de: "Dokumente", es: "Documentos", fr: "Documents", it: "Documenti", ja: "書類", ko: "문서", nl: "Documenten", pl: "Dokumenty", pt: "Documentos", zh: "单据" };

const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });
const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

/* ─── Схема ─── */

let ready = null;
function ensureSchema() {
	if (!ready) ready = createSchema().catch((e) => ((ready = null), Promise.reject(e)));
	return ready;
}
async function createSchema() {
	await templates.ensureTables();
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.numbering} (
	  \`type\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`pattern\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '{ORDER}' COMMENT '{YYYY} {YY} {MM} {DD} {N} {N:5} {ORDER} {ID}',
	  \`reset\` varchar(8) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'year' COMMENT 'never, year, month — коли лічильник {N} починається з 1',
	  \`period\` varchar(8) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '' COMMENT 'поточний період лічильника',
	  \`next\` int unsigned NOT NULL DEFAULT '1',
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`type\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.settings} (
	  \`key\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'logo, stamp, signature',
	  \`value\` mediumtext COLLATE utf8mb4_unicode_ci,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`key\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.docs} (
	  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
	  \`type\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`entity\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'order',
	  \`id_entity\` bigint unsigned NOT NULL,
	  \`id_organization\` int unsigned DEFAULT NULL COMMENT 'організація-продавець на момент видачі',
	  \`number\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
	  \`date_doc\` date NOT NULL,
	  \`currency\` char(3) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
	  \`total\` decimal(15,4) NOT NULL DEFAULT '0.0000',
	  \`id_template\` int unsigned DEFAULT NULL,
	  \`template_version\` int unsigned DEFAULT NULL COMMENT 'версія шаблону на момент видачі',
	  \`data\` json DEFAULT NULL COMMENT 'дані документа на момент видачі',
	  \`html\` mediumtext COLLATE utf8mb4_unicode_ci COMMENT 'сторінка документа на момент видачі',
	  \`file\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'PDF відносно DOCUMENTS_DIR',
	  \`file_size\` int unsigned DEFAULT NULL,
	  \`hash\` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT 'SHA-256 сторінки на момент видачі',
	  \`version\` smallint unsigned NOT NULL DEFAULT '1',
	  \`id_root\` bigint unsigned DEFAULT NULL COMMENT 'перша версія документа',
	  \`id_previous\` bigint unsigned DEFAULT NULL COMMENT 'версія, яку виправляє ця',
	  \`correction_reason\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
	  \`date_signed\` date DEFAULT NULL COMMENT 'підписано поза системою (папір, інший сервіс)',
	  \`status\` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'issued' COMMENT 'issued, void, replaced',
	  \`id_user\` int unsigned DEFAULT NULL,
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_entity\` (\`entity\`,\`id_entity\`),
	  KEY \`idx_type_number\` (\`type\`,\`number\`),
	  KEY \`idx_date\` (\`date_doc\`),
	  KEY \`idx_organization\` (\`id_organization\`),
	  KEY \`idx_root\` (\`id_root\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	// Таблиця з попередніх версій — без колонки організації
	const [[orgCol]] = await pool.query(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id_organization'`, [`${P}documents`]);
	if (!orgCol.n) await pool.query(`ALTER TABLE ${T.docs} ADD COLUMN \`id_organization\` int unsigned DEFAULT NULL COMMENT 'організація-продавець на момент видачі' AFTER \`id_entity\`, ADD KEY \`idx_organization\` (\`id_organization\`)`);
	// Уже видані документи — від основної організації (до F1.2 інших не було)
	if (!orgCol.n) await pool.query(`UPDATE ${T.docs} SET id_organization = (SELECT id FROM \`${P}organizations\` WHERE is_default = 1 LIMIT 1) WHERE id_organization IS NULL`);
	const [[verCol]] = await pool.query(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'template_version'`, [`${P}documents`]);
	if (!verCol.n) await pool.query(`ALTER TABLE ${T.docs} ADD COLUMN \`template_version\` int unsigned DEFAULT NULL COMMENT 'версія шаблону на момент видачі' AFTER \`id_template\``);

	// Право "Налаштування → Документи" (шаблони й нумерація)
	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.documents'`);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES ('settings.documents', ?, 35)`, [parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'settings.documents'`);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) {
		await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	}
	await pool.query(
		`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete)
		 SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`,
		[page.id]
	);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// кеш прав оновиться сам
	}
	logging.info({ module: "documents" }, "documents tables and permission page created");
}

/* ─── Мова, формати, сума прописом ─── */

const langCache = new Map();
async function isoOf(idLang) {
	const k = Number(idLang) || 0;
	if (!langCache.has(k)) {
		const [[l]] = await pool.query(`SELECT iso FROM \`${P}languages\` WHERE id = ?`, [k]);
		langCache.set(k, (l && l.iso) || APP_LOCALE);
	}
	return langCache.get(k);
}

const tr = (phrase, iso, vars) => i18n.__({ phrase, locale: iso }, vars || {});

/** Підписи документа (documents.labels) мовою документа */
function labels(iso) {
	const v = i18n.__({ phrase: "documents.labels", locale: iso });
	return v && typeof v === "object" ? v : {};
}

function formatter(iso) {
	const intlLocale = (() => {
		try {
			return Intl.NumberFormat.supportedLocalesOf([iso]).length ? iso : "en";
		} catch {
			return "en";
		}
	})();
	const money = new Intl.NumberFormat(intlLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	const qty = new Intl.NumberFormat(intlLocale, { maximumFractionDigits: 3 });
	const date = new Intl.DateTimeFormat(intlLocale, { year: "numeric", month: "2-digit", day: "2-digit" });
	return {
		money: (v) => money.format(Number(v) || 0),
		qty: (v) => qty.format(Number(v) || 0),
		date: (v) => {
			const d = v instanceof Date ? v : new Date(String(v).length === 10 ? v + "T00:00:00" : v);
			return isNaN(d) ? String(v) : date.format(d);
		},
		upper: (v) => String(v).toLocaleUpperCase(intlLocale),
		lower: (v) => String(v).toLocaleLowerCase(intlLocale),
	};
}

// Сума прописом. Українська — словами з orders.print.words.* (форми: [одна, дві-чотири, пʼять+]),
// гривні з копійками словами, інші валюти: "<число словами> <ISO> <копійки>/100".
// Англійська — "<number in words> <ISO> <cents>/100". Інші мови — порожньо (шаблон показує лише цифри).
const W = (k) => tr("orders.print.words." + k, "uk").split(",");
const plural = (n, forms) => {
	const a = n % 100;
	const b = n % 10;
	if (a >= 11 && a <= 19) return forms[2];
	if (b === 1) return forms[0];
	if (b >= 2 && b <= 4) return forms[1];
	return forms[2];
};
function triad(n, female) {
	const out = [];
	const h = Math.floor(n / 100);
	const tn = Math.floor((n % 100) / 10);
	const o = n % 10;
	if (h) out.push(W("hundreds")[h]);
	if (tn === 1) out.push(W("teens")[o]);
	else {
		if (tn) out.push(W("tens")[tn]);
		if (o) out.push(W(female ? "ones_f" : "ones_m")[o]);
	}
	return out.join(" ");
}
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const split = (amount) => {
	const total = Math.round(Math.abs(Number(amount) || 0) * 100);
	return { whole: Math.floor(total / 100), cents: total % 100 };
};
/** Ціле число українською; unitKey — слово першого розряду (uah) або без нього */
function ukNumber(whole, unitKey) {
	const scales = [
		[unitKey, !!unitKey],
		["thousand", true],
		["million", false],
		["billion", false],
	];
	const parts = [];
	if (whole === 0) return unitKey ? tr("orders.print.words.zero", "uk") : "нуль";
	for (let i = 0; whole > 0 && i < scales.length; i++) {
		const n = whole % 1000;
		whole = Math.floor(whole / 1000);
		const [key, female] = scales[i];
		if (!key) {
			if (n) parts.unshift(triad(n, false));
			continue;
		}
		if (n || i === 0) parts.unshift([n ? triad(n, female) : "", plural(n, W(key))].filter(Boolean).join(" "));
	}
	return parts.join(" ").replace(/\s+/g, " ").trim();
}
function uahInWords(amount) {
	const { whole, cents } = split(amount);
	return cap(ukNumber(whole, "uah")) + ` ${String(cents).padStart(2, "0")} ${plural(cents, W("kop"))}`;
}
const EN_ONES = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const EN_SCALES = ["", "thousand", "million", "billion"];
function enTriad(n) {
	const out = [];
	const h = Math.floor(n / 100);
	const r = n % 100;
	if (h) out.push(EN_ONES[h] + " hundred");
	if (r < 20) {
		if (r) out.push(EN_ONES[r]);
	} else out.push(EN_TENS[Math.floor(r / 10)] + (r % 10 ? "-" + EN_ONES[r % 10] : ""));
	return out.join(" ");
}
function enNumber(whole) {
	if (whole === 0) return "zero";
	const parts = [];
	for (let i = 0; whole > 0 && i < EN_SCALES.length; i++) {
		const n = whole % 1000;
		whole = Math.floor(whole / 1000);
		if (n) parts.unshift(enTriad(n) + (EN_SCALES[i] ? " " + EN_SCALES[i] : ""));
	}
	return parts.join(" ");
}
/** Сума прописом мовою документа; "" — для мови немає правил */
function amountInWords(amount, currency, iso) {
	const cur = String(currency || "").toUpperCase();
	const { whole, cents } = split(amount);
	const tail = ` ${String(cents).padStart(2, "0")}/100`;
	if (iso === "uk") return cur === "UAH" ? uahInWords(amount) : cap(ukNumber(whole, null)) + (cur ? " " + cur : "") + tail;
	if (iso === "en") return cap(enNumber(whole)) + (cur ? " " + cur : "") + tail;
	return "";
}

/* ─── Дані документа ─── */

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Дані замовлення для шаблону (без номера документа) */
async function orderData(idOrder, type) {
	if (!ENTITIES.order.types.includes(type)) throw httpErr(404, "documents.e.type");
	const [[o]] = await pool.query(`SELECT * FROM \`${P}orders\` WHERE id = ? AND deleted_at IS NULL`, [idOrder]);
	if (!o) throw httpErr(404, "documents.e.order");
	const iso = await isoOf(o.id_lang);
	const [[pay]] = await pool.query(`SELECT text FROM \`${P}orders_payment_lang\` WHERE id_payment = ? AND id_lang = ?`, [o.payment, o.id_lang]).catch(() => [[]]);
	const [[dlv]] = await pool.query(`SELECT text FROM \`${P}orders_delivery_lang\` WHERE id_delivery = ? AND id_lang = ?`, [o.delivery, o.id_lang]).catch(() => [[]]);
	const [items] = await pool.query(`SELECT * FROM \`${P}orders_items\` WHERE id_order = ? ORDER BY id`, [idOrder]);
	const [addresses] = await pool.query(`SELECT * FROM \`${P}orders_addresses\` WHERE id_order = ?`, [idOrder]);
	const s = (await settings.get("documents")) || {};
	const L = labels(iso);

	const client = json(o.client, {}) || {};
	const addr = addresses.find((a) => a.type === "billing") || addresses[0] || {};
	const ship = addresses.find((a) => a.type !== "billing") || addr;
	const buyer = {
		name: [addr.company, [addr.firstname || client.firstname, addr.lastname || client.lastname].filter(Boolean).join(" ")].filter(Boolean).join(", ") || client.email || "—",
		phone: addr.phone || client.phone || "",
		email: client.email || "",
		address: [ship.postcode, ship.country, ship.region, ship.city, ship.warehouse, [ship.address_1, ship.address_2].filter(Boolean).join(", ")].filter(Boolean).join(", "),
	};

	// Додаткові поля замовлення: {{ fields.код }} — текст значення мовою документа
	const extra = await fieldTexts("order", o.id, iso);
	const goods = items.filter((it) => !NON_PRODUCT_ITEM_TYPES.includes(it.type || "product"));
	const line = (it) => {
		const q = Number(it.quantity) || 0;
		return { name: it.name, sku: it.sku || "", qty: q, price: q ? Number(it.total) / q : Number(it.unit_price_wt) || 0, total: Number(it.total) || 0, service: false };
	};
	const lines = goods.map(line);
	if (Number(o.total_shipping) > 0) lines.push({ name: (dlv && dlv.text) || L.shipping || "", sku: "", qty: 1, price: Number(o.total_shipping), total: Number(o.total_shipping), service: true });

	const date = new Date(o.date_order || o.date_add);
	const today = new Date();
	const days = Number(s.invoice_days) || 0;
	const currency = String(o.currency_iso || "").toUpperCase();
	return {
		order: o,
		iso,
		data: {
			t: L,
			doc: {
				type,
				title: L["title_" + type] || type,
				number: "",
				date: ymd(today),
				valid_to: type === "invoice" && days ? ymd(new Date(today.getTime() + days * 86400000)) : "",
				currency,
				total: Number(o.total) || 0,
				discount: Number(o.total_discount) || 0,
				tax: Number(o.total_tax) || 0,
				count: lines.length,
				goods_qty: goods.reduce((a, it) => a + (Number(it.quantity) || 0), 0),
				words: amountInWords(o.total, currency, iso),
			},
			seller: { ...(await require("../organizations/organizations").seller(o.id_organization, { currency })), note: type === "invoice" ? s.invoice_note || "" : "" },
			buyer,
			order: {
				reference: o.reference,
				external_number: o.external_number || "",
				payment: (pay && pay.text) || "",
				delivery: (dlv && dlv.text) || "",
				comment: o.note || "",
				date: ymd(date),
			},
			items: lines,
			goods: goods.map(line),
			fields: extra,
			client_fields: await fieldTexts("client", o.id_client, iso),
		},
	};
}

/** Тексти додаткових полів запису мовою документа { код: "текст" } */
async function fieldTexts(entity, id, iso) {
	if (!id) return {};
	const [[l]] = await pool.query(`SELECT id FROM \`${P}languages\` WHERE iso = ? LIMIT 1`, [iso]);
	return require("../fields/fields").textsOf(entity, id, l ? l.id : 0, [tr("fields.yes", iso), tr("fields.no", iso)]).catch((e) => (logging.warn({ module: "documents", err: e }, "custom fields"), {}));
}

/* ─── Шаблони ─── */

/** Шаблон для даних документа: вибраний людиною або найточніший за організацією і мовою. Назва довільної форми — назва шаблону */
async function templateFor(type, entity, iso, data, idTemplate) {
	const t = await templates.pick(type, { id: idTemplate, entity, iso, id_organization: data.seller && data.seller.id_organization });
	if (type === "form") data.doc.title = t.name;
	return t;
}

const SANITIZE = {
	allowedTags: ["div", "span", "p", "br", "hr", "b", "strong", "i", "em", "u", "small", "sup", "sub", "h1", "h2", "h3", "h4", "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "colgroup", "col", "img", "a"],
	allowedAttributes: { "*": ["class", "style", "colspan", "rowspan", "align", "width"], img: ["src", "alt", "width", "height"], a: ["href"] },
	allowedSchemes: ["https", "mailto", "tel"],
	allowedSchemesByTag: { img: ["data", "https"] },
	allowProtocolRelative: false,
};

/** Повна сторінка документа: шаблон + стилі, без скриптів (HTML шаблону проходить через sanitize-html) */
function page(template, data, iso) {
	const body = tpl.renderTemplate(template.html, data, formatter(iso));
	const css = cssSafe(formats.CODES_CSS + template.css + formats.css(template.format, template.css));
	const roll = formats.of(template.format).roll ? ` data-roll="${template.format}"` : "";
	const title = `${data.doc.title} ${data.doc.number || ""}`.trim();
	// Виправлена версія: рядок під заголовком у будь-якому шаблоні, зокрема власному
	if (data.doc.correction) {
		const note = `<p class="muted">${tpl.esc(data.doc.correction)}</p>`;
		return `<!doctype html><html lang="${tpl.esc(iso)}"${roll}><head><meta charset="utf-8"><title>${tpl.esc(title)}</title><style>${css}</style></head><body>${sanitizeHtml(/<\/h1>/i.test(body) ? body.replace(/<\/h1>/i, `</h1>${note}`) : note + body, SANITIZE)}</body></html>`;
	}
	return `<!doctype html><html lang="${tpl.esc(iso)}"${roll}><head><meta charset="utf-8"><title>${tpl.esc(title)}</title><style>${css}</style></head><body>${sanitizeHtml(body, SANITIZE)}</body></html>`;
}

/* ─── Нумерація ─── */

function periodOf(reset, d) {
	if (reset === "year") return String(d.getFullYear());
	if (reset === "month") return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
	return "";
}

function formatNumber(pattern, d, n, order) {
	const pad = (v, k) => String(v).padStart(k, "0");
	return String(pattern || DEFAULT_PATTERN)
		.replace(/\{YYYY\}/g, d.getFullYear())
		.replace(/\{YY\}/g, pad(d.getFullYear() % 100, 2))
		.replace(/\{MM\}/g, pad(d.getMonth() + 1, 2))
		.replace(/\{DD\}/g, pad(d.getDate(), 2))
		.replace(/\{N(?::(\d{1,2}))?\}/g, (m, k) => pad(n, Math.min(12, Number(k) || 1)))
		.replace(/\{ORDER\}/g, order.external_number || order.reference || order.id)
		.replace(/\{ID\}/g, order.id)
		.slice(0, 64);
}

/** Наступний номер (у транзакції conn): лічильник збільшується, лише якщо шаблон містить {N} */
async function nextNumber(conn, type, d, order) {
	await conn.query(`INSERT IGNORE INTO ${T.numbering} (type, pattern, reset, period, next, date_edit) VALUES (?, ?, 'year', '', 1, NOW())`, [type, DEFAULT_PATTERN]);
	const [[row]] = await conn.query(`SELECT * FROM ${T.numbering} WHERE type = ? FOR UPDATE`, [type]);
	const reset = RESETS.includes(row.reset) ? row.reset : "year";
	const period = periodOf(reset, d);
	let n = row.period === period ? Number(row.next) || 1 : 1;
	const uses = /\{N(?::\d{1,2})?\}/.test(row.pattern);
	const number = formatNumber(row.pattern, d, n, order);
	if (uses) n++;
	await conn.query(`UPDATE ${T.numbering} SET period = ?, next = ?, date_edit = NOW() WHERE type = ?`, [period, n, type]);
	return number;
}

/* ─── Сутності: замовлення й угоди ─── */

/** Дані угоди для шаблону: ті самі ключі, що й у замовлення (шаблони рахунку й акта спільні) + deal */
async function dealData(idDeal, type) {
	if (!ENTITIES.deal.types.includes(type)) throw httpErr(404, "documents.e.type");
	const [[d]] = await pool.query(`SELECT * FROM \`${P}deals\` WHERE id = ?`, [idDeal]);
	if (!d) throw httpErr(404, "documents.e.deal");
	const iso = APP_LOCALE;
	const L = labels(iso);
	const s = (await settings.get("documents")) || {};
	const [items] = await pool.query(`SELECT * FROM \`${P}deals_item\` WHERE id_deal = ? AND active = 1 ORDER BY sort_order, id`, [idDeal]);
	let buyer = { name: "—", code: "", phone: "", email: "", address: "", contact: "" };
	if (d.id_client) {
		// Покупець — з картки клієнта: назва, код, основні телефон і email, адреса за замовчуванням
		const [[c]] = await pool.query(
			`SELECT c.display_name, c.kind, o.legal_name, o.short_name,
			        TRIM(CONCAT_WS(' ', pe.last_name, pe.first_name, pe.middle_name)) AS person
			   FROM \`${P}clients\` c
			   LEFT JOIN \`${P}clients_organizations\` o ON o.id_client = c.id
			   LEFT JOIN \`${P}clients_persons\` pe ON pe.id_client = c.id
			  WHERE c.id = ?`,
			[d.id_client]
		);
		if (c) {
			const pick = async (code) => {
				const [[r]] = await pool.query(
					`SELECT cp.value FROM \`${P}clients_contact_points\` cp JOIN \`${P}clients_contact_types\` ct ON ct.id = cp.id_contact_type
					  WHERE cp.id_client = ? AND ct.code = ? ORDER BY cp.is_primary DESC, cp.id LIMIT 1`,
					[d.id_client, code]
				);
				return r ? r.value : "";
			};
			const [[idf]] = await pool.query(`SELECT value FROM \`${P}clients_identifiers\` WHERE id_client = ? ORDER BY id LIMIT 1`, [d.id_client]);
			const [[ad]] = await pool.query(
				`SELECT address_line, postcode, city, street, building, apartment FROM \`${P}clients_addresses\` WHERE id_client = ? ORDER BY is_default DESC, id LIMIT 1`,
				[d.id_client]
			);
			const org = c.legal_name || c.short_name;
			buyer = {
				name: org || c.display_name || c.person || "—",
				code: idf ? idf.value : "",
				phone: await pick("phone"),
				email: await pick("email"),
				address: ad ? ad.address_line || [ad.postcode, ad.city, ad.street, ad.building, ad.apartment].filter(Boolean).join(", ") : "",
				contact: org && c.person ? c.person : "",
			};
		}
	}
	const lines = items.map((it) => {
		const q = Number(it.qty) || 0;
		const total = Number(it.amount_total) || Number(it.amount) || 0;
		return { name: it.name, sku: it.sku || "", description: it.description || "", qty: q, price: q ? total / q : Number(it.price) || 0, total, service: false };
	});
	const today = new Date();
	const days = Number(s.invoice_days) || 0;
	const currency = String(d.amount_currency || "").toUpperCase();
	const total = Number(d.amount_final) || Number(d.amount) || lines.reduce((a, l) => a + l.total, 0);
	const number = d.deal_number || String(d.id);
	return {
		order: { id: d.id, reference: number, external_number: "" },
		iso,
		data: {
			t: L,
			doc: {
				type,
				title: L["title_" + type] || type,
				number: "",
				date: ymd(today),
				valid_to: ["invoice", "quote"].includes(type) && days ? ymd(new Date(today.getTime() + days * 86400000)) : "",
				currency,
				total,
				discount: Number(d.discount_amount) || 0,
				tax: Number(d.tax_amount) || 0,
				count: lines.length,
				goods_qty: lines.reduce((a, l) => a + l.qty, 0),
				words: amountInWords(total, currency, iso),
			},
			seller: { ...(await require("../organizations/organizations").seller(d.id_organization, { currency })), note: type === "invoice" ? s.invoice_note || "" : "" },
			buyer,
			// "Замовлення" в спільних шаблонах — номер угоди
			order: { reference: number, external_number: "", payment: "", delivery: "", comment: "", date: ymd(new Date(d.date_add || today)) },
			deal: { title: d.title || "", number, description: d.description || "", close_plan: d.date_close_plan ? String(d.date_close_plan).slice(0, 10) : "" },
			items: lines,
			goods: lines,
			// Додаткові поля угоди й клієнта: {{ fields.код }}, {{ client_fields.код }}
			fields: await fieldTexts("deal", d.id, iso),
			client_fields: await fieldTexts("client", d.id_client, iso),
		},
	};
}

async function orderLog(conn, id, idUser, type, payload, source) {
	await conn.query(`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [id, idUser || null, type, JSON.stringify(payload), source || "manual"]);
}
async function dealLog(conn, id, idUser, type, payload) {
	const [[u]] = idUser ? await conn.query(`SELECT TRIM(CONCAT_WS(' ', first_name, last_name)) AS n FROM \`${P}users\` WHERE id = ?`, [idUser]) : [[null]];
	await conn.query(
		`INSERT INTO \`${P}deals_audit_log\` (id_user, user_name, entity_type, id_entity, action, field_name, value_new, description, date_add) VALUES (?, ?, 'deal', ?, ?, 'document', ?, ?, NOW())`,
		[idUser || null, (u && u.n) || null, id, type === "document_void" ? "update" : "create", payload.number, JSON.stringify(payload)]
	);
}

const ENTITIES = {
	order: { types: ["invoice", "delivery", "act", "handover", "packing", "receipt", "label", "form"], data: (id, type) => orderData(id, type), log: orderLog },
	deal: { types: ["quote", "invoice", "act", "handover", "contract", "form"], data: (id, type) => dealData(id, type), log: dealLog },
};
// Етикетка — лише друк: номера й реєстрації не потребує
const PRINT_ONLY = ["label"];
const issuable = (entity) => ENTITIES[entity].types.filter((t) => !PRINT_ONLY.includes(t));
/** Пункти меню друку й видачі для запису */
async function menuFor(entity, idEntity) {
	const [[r]] = await pool.query(entity === "order" ? `SELECT id_organization, id_lang FROM \`${P}orders\` WHERE id = ?` : `SELECT id_organization, NULL AS id_lang FROM \`${P}deals\` WHERE id = ?`, [idEntity]);
	const iso = r && r.id_lang ? await isoOf(r.id_lang) : APP_LOCALE;
	const list = await templates.menu(ENTITIES[entity].types, { entity, iso, id_organization: r && r.id_organization });
	return list.map((x) => ({ ...x, issue: !PRINT_ONLY.includes(x.type) }));
}
function entityOf(entity) {
	const e = ENTITIES[entity];
	if (!e) throw httpErr(404, "documents.e.type");
	return e;
}

/* ─── Документи сутності ─── */

/** Перегляд без видачі (номер — з шаблону нумерації, але лічильник не змінюється) */
async function previewFor(entity, idEntity, type, idTemplate = 0) {
	await ensureSchema();
	const { order, iso, data } = await entityOf(entity).data(idEntity, type);
	const [[num]] = await pool.query(`SELECT * FROM ${T.numbering} WHERE type = ?`, [type]);
	data.doc.number = /\{N/.test((num && num.pattern) || DEFAULT_PATTERN) ? "" : formatNumber(num ? num.pattern : DEFAULT_PATTERN, new Date(), 0, order);
	return { html: page(await templateFor(type, entity, iso, data, idTemplate), data, iso), data };
}

const pub = (r) => ({
	id: Number(r.id),
	type: r.type,
	// Довільна форма показується під своєю назвою, а не назвою типу
	title: r.type === "form" ? r.title || null : null,
	number: r.number,
	date_doc: r.date_doc,
	currency: r.currency,
	total: Number(r.total),
	status: r.status,
	has_pdf: !!r.file,
	version: Number(r.version) || 1,
	id_previous: r.id_previous ? Number(r.id_previous) : null,
	correction_reason: r.correction_reason || null,
	date_signed: r.date_signed || null,
	user: r.user_name || null,
	date_add: r.date_add,
});

async function listFor(entity, idEntity) {
	await ensureSchema();
	const [rows] = await pool.query(
		`SELECT d.id, d.type, IF(d.type = 'form', JSON_UNQUOTE(JSON_EXTRACT(d.data, '$.doc.title')), NULL) AS title, d.number, d.date_doc, d.currency, d.total, d.status, d.file, d.version, d.id_previous, d.correction_reason, d.date_signed, d.date_add, TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user_name
		   FROM ${T.docs} d LEFT JOIN \`${P}users\` u ON u.id = d.id_user
		  WHERE d.entity = ? AND d.id_entity = ? ORDER BY d.id DESC`,
		[entity, idEntity]
	);
	// Онлайн-підпис клієнтом (controllers/documents/sign.js): стан і посилання
	const signs = await require("./sign")
		.stateOf(rows.map((r) => Number(r.id)))
		.catch(() => new Map());
	// Електронний документообіг (controllers/documents/edo.js): стан у сервісі; кнопка — лише коли сервіс підключено
	const edo = require("./edo");
	const inEdo = await edo.stateOf(rows.map((r) => Number(r.id))).catch((e) => (logging.error(e), new Map()));
	const edoOn = await edo.enabled().catch(() => false);
	const newer = new Set(rows.filter((r) => r.status === "issued" && r.id_previous).map((r) => Number(r.id_previous)));
	const docs = rows.map((r) => {
		const s = signs.get(Number(r.id)) || null;
		return { ...pub(r), sign: s, edo: inEdo.get(Number(r.id)) || null, locked: !!r.date_signed || !!(s && s.status === "signed"), can_correct: r.status === "issued" && !newer.has(Number(r.id)) };
	});
	return { documents: docs, types: entityOf(entity).types, menu: await menuFor(entity, idEntity), pdf: pdf.available(), edo: edoOn && pdf.available() };
}

/** Видати документ: номер, знімок даних і сторінки, PDF (якщо доступний) */
async function issueFor(entity, idEntity, type, idUser, source, prev = null, idTemplate = 0) {
	await ensureSchema();
	const E = entityOf(entity);
	if (PRINT_ONLY.includes(type)) throw httpErr(400, "documents.e.print_only");
	const { order, iso, data } = await E.data(idEntity, type);
	// Виправлена версія — на тому самому шаблоні; якщо його вже немає — на чинному
	const template = await templateFor(type, entity, iso, data, idTemplate).catch((e) => {
		if (!prev || e.status !== 404 || type === "form") throw e;
		return templateFor(type, entity, iso, data, 0);
	});
	const conn = await pool.getConnection();
	let id;
	try {
		await conn.beginTransaction();
		const today = new Date();
		if (prev) {
			// Виправлена версія зберігає номер документа; одночасно можлива лише одна
			const [[cur]] = await conn.query(`SELECT * FROM ${T.docs} WHERE id = ? FOR UPDATE`, [prev.id]);
			const [[next]] = await conn.query(`SELECT id FROM ${T.docs} WHERE id_previous = ? AND status = 'issued' LIMIT 1`, [prev.id]);
			if (!cur || cur.status !== "issued" || next) throw httpErr(409, "documents.e.not_latest");
			if (sameContent(json(cur.data, {}), data)) throw httpErr(409, "documents.e.no_changes");
			Object.assign(prev, cur);
			data.doc.number = cur.number;
			data.doc.version = Number(cur.version) + 1;
			const f = formatter(iso);
			data.doc.correction = String((data.t && data.t.correction) || labels(iso).correction || "[version] · [number] · [reason]")
				.replace("[version]", data.doc.version)
				.replace("[number]", () => cur.number)
				.replace("[date]", () => (f.date(String(cur.date_doc).slice(0, 10))))
				.replace("[reason]", () => prev.reason);
		} else data.doc.number = await nextNumber(conn, type, today, order);
		data.doc.date = ymd(today);
		const html = page(template, data, iso);
		const [ins] = await conn.query(
			`INSERT INTO ${T.docs} (type, entity, id_entity, id_organization, number, date_doc, currency, total, id_template, template_version, data, html, hash, version, id_root, id_previous, correction_reason, status, id_user, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, SHA2(?, 256), ?, ?, ?, ?, 'issued', ?, NOW(), NOW())`,
			[type, entity, idEntity, (data.seller && data.seller.id_organization) || null, data.doc.number, data.doc.date, data.doc.currency || null, data.doc.total, template.id, template.version, JSON.stringify(data), html, html, prev ? data.doc.version : 1, prev ? prev.id_root || prev.id : null, prev ? prev.id : null, prev ? prev.reason : null, idUser || null]
		);
		id = ins.insertId;
		// Непідписаний документ замінюється одразу; підписаний чинний, доки не підписано виправлену версію (superseded)
		if (prev && !prev.locked) await conn.query(`UPDATE ${T.docs} SET status = 'replaced', date_edit = NOW() WHERE id = ?`, [prev.id]);
		await E.log(conn, idEntity, idUser, "document_issued", { id_document: id, type, ...(type === "form" ? { title: data.doc.title } : {}), number: data.doc.number, ...(prev ? { version: data.doc.version, reason: prev.reason } : {}) }, source || (idUser ? "manual" : "system"));
		await conn.commit();
	} catch (e) {
		await conn.rollback();
		throw e;
	} finally {
		conn.release();
	}
	if (pdf.available()) await ensurePdf(id).catch((e) => logging.warn({ module: "documents", err: e, id }, "pdf"));
	return { id, ...(await listFor(entity, idEntity)) };
}

/** Той самий зміст (без дати, номера і позначки виправлення): нову версію видавати немає з чого */
function sameContent(a, b) {
	const pick = (d) => {
		const { date, number, version, correction, ...doc } = d.doc || {};
		const { t, ...rest } = d;
		return JSON.parse(JSON.stringify({ ...rest, doc }));
	};
	const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
	return JSON.stringify(stable(pick(a || {}))) === JSON.stringify(stable(pick(b || {})));
}

/** Документ підписано: онлайн клієнтом або поза системою (позначка з датою). Підписаний не анулюють і не змінюють */
async function isSigned(d) {
	if (d.date_signed) return true;
	const s = (await require("./sign").stateOf([Number(d.id)])).get(Number(d.id));
	return !!(s && s.status === "signed");
}

/** Виправлена версія документа: той самий номер, поточні дані замовлення чи угоди, посилання на попередню версію і причина */
async function correctFor(entity, idEntity, idDoc, reason, idUser) {
	const d = await loadFor(entity, idEntity, idDoc);
	const why = String(reason || "").trim().slice(0, 500);
	if (!why) throw httpErr(400, "documents.e.reason");
	if (d.status !== "issued") throw httpErr(409, "documents.e.not_latest");
	await require("./edo").assertFree(d.id);
	return issueFor(entity, idEntity, d.type, idUser, null, { id: d.id, reason: why, locked: await isSigned(d) }, d.id_template || 0);
}

/** Підписано нову версію — попередні втрачають чинність */
async function superseded(idDoc) {
	const [[d]] = await pool.query(`SELECT id, id_root, version FROM ${T.docs} WHERE id = ?`, [idDoc]);
	if (!d || !d.id_root) return;
	await pool.query(`UPDATE ${T.docs} SET status = 'replaced', date_edit = NOW() WHERE (id = ? OR id_root = ?) AND version < ? AND status = 'issued'`, [d.id_root, d.id_root, d.version]);
}

/** Позначити підписаним поза системою (папір, інший сервіс підпису) */
async function markSignedFor(entity, idEntity, idDoc, date, idUser) {
	const d = await loadFor(entity, idEntity, idDoc);
	if (d.status !== "issued") throw httpErr(409, "documents.e.not_latest");
	if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) || date < String(d.date_doc).slice(0, 10) || date > ymd(new Date())) throw httpErr(400, "documents.e.sign_date");
	await pool.query(`UPDATE ${T.docs} SET date_signed = ?, date_edit = NOW() WHERE id = ?`, [date, d.id]);
	await superseded(d.id);
	await entityOf(entity).log(pool, idEntity, idUser, "document_signed", { id_document: d.id, type: d.type, number: d.number, signer: date }, "manual");
	return listFor(entity, idEntity);
}

async function loadFor(entity, idEntity, idDoc) {
	await ensureSchema();
	const [[d]] = await pool.query(`SELECT * FROM ${T.docs} WHERE id = ? AND entity = ? AND id_entity = ?`, [idDoc, entity, idEntity]);
	if (!d) throw httpErr(404, "documents.e.not_found");
	return d;
}

/** PDF виданого документа: файл з диска або створити з HTML на момент видачі */
async function ensurePdf(idDoc) {
	const [[d]] = await pool.query(`SELECT id, number, html, file, date_doc FROM ${T.docs} WHERE id = ?`, [idDoc]);
	if (!d) throw httpErr(404, "documents.e.not_found");
	if (d.file) {
		const full = path.join(DIR, d.file);
		if (full.startsWith(DIR + path.sep) && fs.existsSync(full)) return full;
	}
	const buf = await pdf.fromHtml(d.html);
	const sub = String(d.date_doc).slice(0, 7).replace(/[^0-9-]/g, "") || "misc";
	fs.mkdirSync(path.join(DIR, sub), { recursive: true, mode: 0o750 });
	const rel = path.join(sub, `${d.id}-${crypto.randomBytes(6).toString("hex")}.pdf`);
	fs.writeFileSync(path.join(DIR, rel), buf, { mode: 0o640 });
	await pool.query(`UPDATE ${T.docs} SET file = ?, file_size = ?, date_edit = NOW() WHERE id = ?`, [rel, buf.length, d.id]);
	return path.join(DIR, rel);
}

/** Ім'я файлу для завантаження: "Рахунок 2026-00015.pdf" мовою документа */
function fileName(d) {
	const data = json(d.data, {}) || {};
	const title = (data.doc && data.doc.title) || d.type;
	return `${title} ${d.number}`.replace(/[\\/:*?"<>|]+/g, "_").trim() + ".pdf";
}

async function voidFor(entity, idEntity, idDoc, idUser) {
	const d = await loadFor(entity, idEntity, idDoc);
	if (d.status === "void") return listFor(entity, idEntity);
	if (d.status === "replaced") throw httpErr(409, "documents.e.not_latest");
	// Підписаний документ не анулюють: зміну оформлює виправлена версія, яку теж підписують
	if (await isSigned(d)) throw httpErr(409, "documents.e.signed");
	await require("./edo").assertFree(d.id);
	await pool.query(`UPDATE ${T.docs} SET status = 'void', date_edit = NOW() WHERE id = ?`, [d.id]);
	// Анульовано виправлення — знову чинна попередня версія
	if (d.id_previous) await pool.query(`UPDATE ${T.docs} SET status = 'issued', date_edit = NOW() WHERE id = ? AND status = 'replaced'`, [d.id_previous]);
	await entityOf(entity).log(pool, idEntity, idUser, "document_void", { id_document: d.id, type: d.type, number: d.number }, "manual");
	return listFor(entity, idEntity);
}

// Замовлення — колишні назви (маршрути замовлень, автоматизації, надсилання)
const preview = (idOrder, type, idTemplate) => previewFor("order", idOrder, type, idTemplate);
const list = (idOrder) => listFor("order", idOrder);
const issue = (idOrder, type, idUser, source, idTemplate) => issueFor("order", idOrder, type, idUser, source, null, idTemplate);
const load = (idOrder, idDoc) => loadFor("order", idOrder, idDoc);
const voidDoc = (idOrder, idDoc, idUser) => voidFor("order", idOrder, idDoc, idUser);

/* ─── Реєстр виданих документів (усі замовлення) ─── */

/** f { type, status, from, to, q, page, size }; scope — видимість замовлень (controllers/orders/access.js) */
function registryWhere(f, scope) {
	const where = ["d.entity = 'order'", "o.deleted_at IS NULL"];
	const params = [];
	const add = (sql, ...p) => {
		where.push(sql);
		params.push(...p);
	};
	if (TYPES.includes(f.type)) add("d.type = ?", f.type);
	if (["issued", "void", "replaced"].includes(f.status)) add("d.status = ?", f.status);
	if (/^\d{4}-\d{2}-\d{2}$/.test(f.from || "")) add("d.date_doc >= ?", f.from);
	if (/^\d{4}-\d{2}-\d{2}$/.test(f.to || "")) add("d.date_doc <= ?", f.to);
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add("(d.number LIKE ? OR o.reference LIKE ? OR o.external_number LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(o.client, '$.phone')) LIKE ? OR JSON_UNQUOTE(JSON_EXTRACT(o.client, '$.email')) LIKE ?)", like, like, like, like, like);
	}
	if (scope) add(scope.sql, ...scope.params);
	return { sql: `FROM ${T.docs} d JOIN \`${P}orders\` o ON o.id = d.id_entity LEFT JOIN \`${P}users\` u ON u.id = d.id_user WHERE ${where.join(" AND ")}`, params };
}

const registryCols = `d.id, d.type, IF(d.type = 'form', JSON_UNQUOTE(JSON_EXTRACT(d.data, '$.doc.title')), NULL) AS title, d.number, d.date_doc, d.currency, d.total, d.status, d.file, d.version, d.date_add, d.id_entity AS id_order,
	o.reference, o.client, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user_name`;
const registryRow = (r) => {
	const c = json(r.client, {}) || {};
	return {
		id: Number(r.id),
		id_order: Number(r.id_order),
		type: r.type,
		title: r.title || null,
		number: r.number,
		date_doc: r.date_doc,
		currency: r.currency,
		total: Number(r.total),
		status: r.status,
		has_pdf: !!r.file,
		version: Number(r.version) || 1,
		reference: r.reference,
		client: [c.firstname || c.first_name, c.lastname || c.last_name].filter(Boolean).join(" ") || c.email || c.phone || "",
		phone: c.phone || "",
		user_name: r.user_name || "",
		date_add: r.date_add,
	};
};

async function registry(f, scope) {
	await ensureSchema();
	const w = registryWhere(f || {}, scope);
	const lim = Math.min(200, Math.max(10, parseInt(f.size, 10) || 50));
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total ${w.sql}`, w.params);
	const [rows] = await pool.query(`SELECT ${registryCols} ${w.sql} ORDER BY d.id DESC LIMIT ? OFFSET ?`, [...w.params, lim, (page - 1) * lim]);
	// Підсумки за фільтром (без анульованих) по валютах
	const [sums] = await pool.query(`SELECT d.currency, SUM(d.total) AS total, COUNT(*) AS n ${w.sql} AND d.status = 'issued' AND NOT EXISTS (SELECT 1 FROM ${T.docs} n WHERE n.id_previous = d.id AND n.status = 'issued') GROUP BY d.currency`, w.params);
	return { last_page: Math.max(1, Math.ceil(total / lim)), total, sums: sums.map((s) => ({ currency: s.currency, total: Number(s.total), n: Number(s.n) })), data: rows.map(registryRow), pdf: pdf.available() };
}

/** CSV реєстру за фільтром (до 50 000 рядків), UTF-8 з BOM. labels — підписи колонок і типів мовою користувача */
async function registryCsv(f, scope, labels) {
	await ensureSchema();
	const w = registryWhere(f || {}, scope);
	const [rows] = await pool.query(`SELECT ${registryCols} ${w.sql} ORDER BY d.id DESC LIMIT 50000`, w.params);
	const cell = (v) => {
		const s = String(v == null ? "" : v);
		return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : "") + s.replace(/"/g, '""') + '"' : s;
	};
	const head = labels.columns.map(cell).join(",");
	const lines = rows.map(registryRow).map((r) => [r.title || labels.types[r.type] || r.type, r.number, r.date_doc, r.reference, r.client, r.phone, r.total.toFixed(2), r.currency || "", labels.statuses[r.status] || r.status, r.user_name].map(cell).join(","));
	return "\ufeff" + [head, ...lines].join("\r\n") + "\r\n";
}

/* ─── Налаштування: оформлення, шаблони, нумерація ─── */

/** Дані для перегляду: останнє замовлення або приклад, якщо замовлень ще немає */
async function sampleData(type, idOrder, entity) {
	// Типи лише угод (КП, договір) і форми угод — на останній угоді
	if (!ENTITIES.order.types.includes(type) || (type === "form" && entity === "deal")) {
		const [[dl]] = await pool.query(`SELECT id FROM \`${P}deals\` ORDER BY id DESC LIMIT 1`);
		if (dl) {
			try {
				return await dealData(dl.id, type);
			} catch (e) {
				if (e.status !== 404) throw e;
			}
		}
		idOrder = -1;
	}
	let idO = Number(idOrder) || 0;
	if (!idO) {
		const [[o]] = await pool.query(`SELECT id FROM \`${P}orders\` WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
		idO = o ? o.id : 0;
	}
	if (idO) {
		try {
			return await orderData(idO, type);
		} catch (e) {
			if (e.status !== 404) throw e;
		}
	}
	const iso = APP_LOCALE;
	const L = labels(iso);
	const s = (await settings.get("documents")) || {};
	const items = [
		{ name: "Product A", sku: "A-001", qty: 2, price: 450, total: 900, service: false },
		{ name: "Product B", sku: "B-002", qty: 1, price: 300, total: 300, service: false },
	];
	return {
		order: { id: 0, reference: "1001", external_number: "" },
		iso,
		data: {
			t: L,
			doc: { type, title: L["title_" + type] || type, number: "", date: ymd(new Date()), valid_to: "", currency: "EUR", total: 1200, discount: 0, tax: 0, count: 2, goods_qty: 3, words: "" },
			seller: { ...(await require("../organizations/organizations").seller(null, { currency: "EUR" })), note: type === "invoice" ? s.invoice_note || "" : "" },
			fields: {},
			client_fields: {},
			deal: { title: "Deal", number: "1001", description: "", close_plan: "" },
			buyer: { name: "John Smith", phone: "+000000000", email: "client@example.com", address: "Street 1, City" },
			order: { reference: "1001", external_number: "", payment: "", delivery: "", comment: "", date: ymd(new Date()) },
			items,
			goods: items,
		},
	};
}

/** Перегляд шаблону з редактора (ще не збереженого) */
async function previewTemplate(b) {
	const type = String(b.type || "");
	if (!TYPES.includes(type)) throw httpErr(400, "documents.e.type");
	templates.check(b.html, b.css);
	await ensureSchema();
	const { order, iso, data } = await sampleData(type, parseInt(b.id_order, 10) || 0, b.entity);
	const [[num]] = await pool.query(`SELECT * FROM ${T.numbering} WHERE type = ?`, [type]);
	const n = num ? Number(num.next) || 1 : 1;
	data.doc.number = formatNumber(num ? num.pattern : DEFAULT_PATTERN, new Date(), n, order);
	if (type === "form") data.doc.title = String(b.name || "").slice(0, 128) || "…";
	return { html: page({ html: String(b.html), css: String(b.css || "") || defaults.cssFor(type), format: formats.FORMATS[b.format] ? b.format : defaults.formatFor(type) }, data, iso), id_order: order.id || null };
}

async function numbering() {
	await ensureSchema();
	const [rows] = await pool.query(`SELECT * FROM ${T.numbering}`);
	return TYPES.filter((type) => !PRINT_ONLY.includes(type)).map((type) => {
		const r = rows.find((x) => x.type === type) || {};
		const pattern = r.pattern || DEFAULT_PATTERN;
		const reset = RESETS.includes(r.reset) ? r.reset : "year";
		const period = periodOf(reset, new Date());
		const next = r.period === period ? Number(r.next) || 1 : 1;
		return { type, pattern, reset, next, example: formatNumber(pattern, new Date(), next, { id: 1001, reference: "1001" }) };
	});
}

/** rows [{ type, pattern, reset, next }]. next — наступне значення {N} у поточному періоді */
async function saveNumbering(rows) {
	await ensureSchema();
	for (const r of Array.isArray(rows) ? rows : []) {
		if (!TYPES.includes(r.type)) continue;
		const pattern = String(r.pattern || "").trim();
		if (!pattern || pattern.length > 64 || /[<>"\\]/.test(pattern)) throw httpErr(400, "documents.e.pattern");
		const reset = RESETS.includes(r.reset) ? r.reset : "year";
		const next = Math.max(1, Math.min(999999999, parseInt(r.next, 10) || 1));
		await pool.query(
			`INSERT INTO ${T.numbering} (type, pattern, reset, period, next, date_edit) VALUES (?, ?, ?, ?, ?, NOW()) AS n
			 ON DUPLICATE KEY UPDATE pattern = n.pattern, reset = n.reset, period = n.period, next = n.next, date_edit = NOW()`,
			[r.type, pattern, reset, periodOf(reset, new Date()), next]
		);
	}
	return numbering();
}

module.exports = { ENTITIES, menuFor, previewFor, listFor, issueFor, loadFor, voidFor, correctFor, markSignedFor, superseded, sameContent, registry, registryCsv, TYPES, RESETS, T, ensureSchema, preview, list, issue, load, ensurePdf, fileName, voidDoc, uahInWords, amountInWords, formatNumber, validate: tpl.validate, available: pdf.available, templates, issuable, previewTemplate, numbering, saveNumbering, defaults };
