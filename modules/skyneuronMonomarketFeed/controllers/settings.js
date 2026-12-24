"use strict";

/**
 * Налаштування модуля: один запис у таблиці modules_skyneuron_monomarket_feed (id = 1).
 * Там же — секретний токен адрес фідів і підсумок останньої генерації (лічильники, проблемні товари).
 */
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const Ajv = require("ajv");
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const languages = require("../../../controllers/catalog/products/languages");

const P = config.get("configDatabase").prefix;
const T = `${P}modules_skyneuron_monomarket_feed`;
const MODULE = "skyneuronMonomarketFeed";
const CACHE_DIR = path.join(__dirname, "..", "cache");

const ajv = new Ajv({ allErrors: true, removeAdditional: "all", useDefaults: true, coerceTypes: true });
const ids = { type: "array", maxItems: 5000, uniqueItems: true, default: [], items: { type: "integer", minimum: 1 } };
const size = { type: ["number", "null"], minimum: 0, maximum: 100000, default: null };

const schema = ajv.compile({
	type: "object",
	additionalProperties: false,
	properties: {
		status: { type: "boolean", default: true },
		// Monomarket: оновлення не рідше ніж кожні 30 хвилин
		interval_minutes: { type: "integer", minimum: 5, maximum: 30, default: 30 },
		id_lang: { type: ["integer", "null"], minimum: 1, default: null },
		// <id> — за ним товар шукають на сайті; <code> — за ним приєднується пропозиція з фіда оферів
		id_source: { enum: ["sku", "id"], default: "sku" },
		code_source: { enum: ["id", "sku"], default: "id" },
		vendor_code_source: { enum: ["mpn_sku", "mpn", "sku", "model"], default: "mpn_sku" },
		append_vendor_code: { type: "boolean", default: true },
		variants: { type: "boolean", default: true },
		max_images: { type: "integer", minimum: 1, maximum: 15, default: 3 },
		image_size: { type: ["string", "null"], pattern: "^[a-z0-9_]{1,32}$", default: null },
		min_image_px: { type: "integer", minimum: 0, maximum: 10000, default: 1000 },
		// Розміри в упаковці, якщо в товарі не заповнені: кг і см
		package: {
			type: "object",
			additionalProperties: false,
			default: {},
			properties: { weight: size, height: size, width: size, length: size },
		},
		exclude_attributes: ids,
		filters: {
			type: "object",
			additionalProperties: false,
			default: {},
			properties: {
				statuses: { type: "array", default: ["active"], items: { enum: ["active", "draft"] }, minItems: 1, uniqueItems: true },
				categories: ids,
				brands: ids,
				exclude_categories: ids,
			},
		},
		offers: {
			type: "object",
			additionalProperties: false,
			default: {},
			properties: {
				warranty_type: { enum: ["manufacturer", "no"], default: "manufacturer" },
				warranty_period: { type: "integer", minimum: 0, maximum: 240, default: 12 },
				// Характеристика з гарантією в місяцях — має пріоритет над значенням за замовчуванням
				id_warranty_attribute: { type: ["integer", "null"], minimum: 1, default: null },
				max_pay_in_parts: { type: ["integer", "null"], minimum: 2, maximum: 25, default: null },
				days_to_dispatch: { type: "integer", minimum: 0, maximum: 60, default: 1 },
				// Залишок для товарів без обліку залишків
				untracked_stock: { type: "integer", minimum: 0, maximum: 100000, default: 10 },
				warehouses: {
					type: "array",
					maxItems: 100,
					default: [],
					items: {
						type: "object",
						additionalProperties: false,
						required: ["id_warehouse", "code"],
						properties: {
							id_warehouse: { type: "integer", minimum: 1 },
							code: { type: "string", minLength: 1, maxLength: 64, pattern: "^[^\\s]+$" },
						},
					},
				},
			},
		},
	},
});

function httpErr(status, message, errors) {
	return Object.assign(new Error(message), { status, errors });
}

const parse = (v, def) => {
	if (v == null) return def;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch {
		return def;
	}
};

/** Значення за замовчуванням + збережене, прогнане через схему */
function normalize(raw) {
	const data = JSON.parse(JSON.stringify(raw || {}));
	return schema(data) ? data : (() => {
		const d = {};
		schema(d);
		return d;
	})();
}

/** Таблиця й запис модуля — при увімкненні (ідемпотентно) */
async function ensureSchema() {
	await pool.query(
		`CREATE TABLE IF NOT EXISTS ${T} (
		  id TINYINT UNSIGNED NOT NULL,
		  token CHAR(32) NOT NULL,
		  settings JSON NULL,
		  last_generated_at DATETIME NULL,
		  last_duration_ms INT UNSIGNED NULL,
		  items_xml INT UNSIGNED NULL,
		  items_json INT UNSIGNED NULL,
		  skipped INT UNSIGNED NULL,
		  xml_size BIGINT UNSIGNED NULL,
		  json_size BIGINT UNSIGNED NULL,
		  last_error VARCHAR(1024) NULL,
		  report JSON NULL,
		  problems JSON NULL,
		  date_add DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
		  date_upd DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
		  PRIMARY KEY (id)
		) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
	);
	await pool.query(`INSERT IGNORE INTO ${T} (id, token, settings) VALUES (1, ?, ?)`, [crypto.randomBytes(16).toString("hex"), JSON.stringify(normalize({}))]);
	await fs.mkdir(CACHE_DIR, { recursive: true });
}

const origin = () => String(process.env.APP_URL || "").replace(/\/+$/, "");
const urls = (token) => ({
	xml: `${origin()}/modules/${MODULE}/f/${token}.xml`,
	json: `${origin()}/modules/${MODULE}/f/${token}.json`,
});
const files = (token) => ({ xml: path.join(CACHE_DIR, `products-${token}.xml`), json: path.join(CACHE_DIR, `offers-${token}.json`) });

/** Запис модуля: налаштування, адреси, підсумок генерації */
async function get() {
	const [[row]] = await pool.query(`SELECT * FROM ${T} WHERE id = 1`);
	if (!row) throw httpErr(404, "Module is not installed");
	return { ...row, settings: normalize(parse(row.settings, {})), report: parse(row.report, null), problems: parse(row.problems, []), urls: urls(row.token) };
}

async function save(body) {
	const data = JSON.parse(JSON.stringify(body || {}));
	if (!schema(data)) {
		throw httpErr(
			400,
			"Validation failed",
			schema.errors.map((e) => ({ field: (e.instancePath || "").replace(/^\//, "").replace(/\//g, ".") || (e.params && e.params.missingProperty) || "", message: e.message }))
		);
	}
	const codes = data.offers.warehouses.map((w) => w.code);
	if (new Set(codes).size !== codes.length) throw httpErr(400, "Validation failed", [{ field: "offers.warehouses", message: "duplicate code" }]);
	await pool.query(`UPDATE ${T} SET settings = ? WHERE id = 1`, [JSON.stringify(data)]);
	return { settings: data };
}

/** Нові адреси фідів (якщо старі потрапили не туди). Старі файли перейменовуються одразу */
async function regenerateToken() {
	const row = await get();
	const token = crypto.randomBytes(16).toString("hex");
	await pool.query(`UPDATE ${T} SET token = ? WHERE id = 1`, [token]);
	const a = files(row.token);
	const b = files(token);
	await fs.rename(a.xml, b.xml).catch(() => {});
	await fs.rename(a.json, b.json).catch(() => {});
	return { urls: urls(token) };
}

/** Довідники для сторінки налаштувань */
async function dictionaries(idLang) {
	const langs = await languages.active();
	const primary = langs[0] ? langs[0].id : idLang;
	const [[categories], [brands], [attributes], [warehouses]] = await Promise.all([
		pool.query(
			`SELECT c.id, c.id_parent, COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', c.id)) AS name
			   FROM ${P}products_categories c
			   LEFT JOIN ${P}products_categories_description d  ON d.id_category = c.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_categories_description dp ON dp.id_category = c.id AND dp.id_lang = ?
			  ORDER BY c.sort_order, c.id`,
			[idLang, primary]
		),
		pool.query(
			`SELECT b.id, COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', b.id)) AS name
			   FROM ${P}products_brands b
			   LEFT JOIN ${P}products_brands_description d  ON d.id_brand = b.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_brands_description dp ON dp.id_brand = b.id AND dp.id_lang = ?
			  WHERE b.deleted_at IS NULL ORDER BY name`,
			[idLang, primary]
		),
		pool.query(
			`SELECT a.id, a.type, COALESCE(NULLIF(d.name, ''), dp.name, a.code) AS name
			   FROM ${P}products_attributes a
			   LEFT JOIN ${P}products_attributes_description d  ON d.id_attribute = a.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_attributes_description dp ON dp.id_attribute = a.id AND dp.id_lang = ?
			  ORDER BY name`,
			[idLang, primary]
		),
		pool.query(`SELECT id, code, name FROM ${P}products_warehouses WHERE deleted_at IS NULL AND status = 1 ORDER BY sort_order, id`),
	]);
	// Дерево категорій → назва з відступом за рівнем
	const byParent = new Map();
	for (const c of categories) {
		const k = c.id_parent || 0;
		if (!byParent.has(k)) byParent.set(k, []);
		byParent.get(k).push(c);
	}
	const tree = [];
	const seen = new Set();
	const walk = (parent, depth) => {
		for (const c of byParent.get(parent) || []) {
			if (seen.has(c.id)) continue;
			seen.add(c.id);
			tree.push({ id: c.id, name: c.name, depth });
			walk(c.id, depth + 1);
		}
	};
	walk(0, 0);
	for (const c of categories) if (!seen.has(c.id)) tree.push({ id: c.id, name: c.name, depth: 0 });

	const settings = require("../../../controllers/catalog/products/settings");
	const imagesCfg = await settings.get("images");
	return { languages: langs, categories: tree, brands, attributes, warehouses, thumbnails: (imagesCfg.thumbnails || []).map((t) => t.code) };
}

module.exports = { T, MODULE, CACHE_DIR, ensureSchema, get, save, regenerateToken, dictionaries, normalize, files, urls, httpErr };
