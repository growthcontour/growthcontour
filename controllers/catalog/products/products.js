"use strict";

const fs = require("fs/promises");
const crypto = require("crypto");
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const settings = require("./settings");
const descriptions = require("./descriptions");
const assortment = require("../../settings/integrations/assortment");
const quality = require("./quality");
const customerGroups = require("./customer-groups");
const images = require("./images");
const sku = require("./sku");
const ean = require("./ean");
const stock = require("./stock");
const editLock = require("./edit-lock");
const { copyProduct } = require("./copy");
const productOptions = require("./product-options");
const { validateProductOptions } = require("../../../validator/catalog/products/options");
const { validateCore, validateParts } = require("../../../validator/catalog/products/products");
const { validateDescriptions } = require("../../../validator/catalog/products/catalog");
const history = require("./history");
const pricing = require("./pricing");
const logging = require("../../../logging/logging");

const P = config.get("configDatabase").prefix;
// Собівартість і оптова ціна (разом із валютою, в якій їх введено) — лише з правом products.cost
const COST_FIELDS = ["cost_price", "wholesale_price", "cost_currency", "cost_cur", "wholesale_currency", "wholesale_cur", "price_auto", "accounting_price"];
/** Типи номенклатури для обліку (розділ 7.2): товар, послуга, робота, матеріал, напівфабрикат, комплект, тара, ОЗ, МШП */
const ACCOUNTING_TYPES = ["goods", "service", "work", "material", "semi_finished", "kit", "packaging", "fixed_asset", "low_value"];

function httpErr(status, message, errors, extra) {
	return Object.assign(new Error(message), { status, errors }, extra || {});
}

async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

const likeOf = (s) => "%" + String(s).replace(/[\\%_]/g, "\\$&") + "%";

// ═══ СПИСОК ════════════════════════════════════════════
// ═══ СПИСОК ════════════════════════════════════════════
const SORTABLE = { id: "p.id", name: "name", sku: "p.sku", price: "p.price", qty: "qty", status: "p.status", date_add: "p.date_add", date_edit: "p.date_edit", sort_order: "p.sort_order", quality_score: "p.quality_score" };

// Доступний залишок товару лише по активних складах, відкритих для продажу — підзапит на рядок (лише там, де потрібен)
const QTY_SQL = `(SELECT COALESCE(SUM(s.available), 0) FROM ${P}products_stock s
	JOIN ${P}products_warehouses w ON w.id = s.id_warehouse AND w.deleted_at IS NULL AND w.status = 1 AND w.is_sellable = 1
	WHERE s.id_product = p.id)`;

// Кеш лічильників: перегортання сторінок з тими самими фільтрами не рахує COUNT(*) заново
const countCache = new Map();
const COUNT_TTL = 20000;
async function cachedCount(sql, params) {
	const key = sql + "|" + JSON.stringify(params);
	const hit = countCache.get(key);
	if (hit && hit.exp > Date.now()) return hit.n;
	const [[{ n }]] = await pool.query(sql, params);
	if (countCache.size > 300) countCache.clear();
	countCache.set(key, { n: Number(n), exp: Date.now() + COUNT_TTL });
	return Number(n);
}

/**
 * Список товарів. Швидкий на сотнях тисяч товарів:
 *  1) лічильник — COUNT(*) лише по таблиці товарів (без JOIN), з кешем на 20 с;
 *  2) id сторінки — лише по індексах (без назв, фото, залишків), JOIN описів — тільки при сортуванні за назвою;
 *  3) дані — лише для цих 25–500 id.
 */
/**
 * Умови відбору товарів за фільтрами списку (q: search, status, type, id_brand, id_category, stock, price_from, price_to,
 * quality, issue, publish, channel). Те саме використовує масове редагування — набір товарів збігається зі списком.
 * Повертає { where: [...], params: [...] } для alias p.
 */
async function filterWhere(q) {
	const where = ["p.deleted_at IS NULL"];
	const params = [];

	const search = String(q.search || "").trim();
	if (search) {
		const asId = /^\d{1,10}$/.test(search) ? Number(search) : 0;
		// Додаткові поля з позначкою "шукати"
		const fields = require("../../fields/fields");
		await fields.ensureSchema();
		const cs = fields.searchSql("product", search, "p");
		where.push(`(p.sku LIKE ? OR p.ean = ? OR p.model LIKE ? OR p.mpn LIKE ? OR p.id = ?
		            OR EXISTS (SELECT 1 FROM ${P}products_description sd WHERE sd.id_product = p.id AND sd.name LIKE ?)
		            OR EXISTS (SELECT 1 FROM ${P}products_variants sv WHERE sv.id_product = p.id AND (sv.sku LIKE ? OR sv.ean = ?))${cs ? ` OR ${cs.sql}` : ""})`);
		params.push(likeOf(search), search, likeOf(search), likeOf(search), asId, likeOf(search), likeOf(search), search, ...(cs ? cs.params : []));
	}
	if (["draft", "active", "archived"].includes(q.status)) {
		where.push("p.status = ?");
		params.push(q.status);
	}
	if (["simple", "variable", "bundle", "digital", "service", "gift_card"].includes(q.type)) {
		where.push("p.type = ?");
		params.push(q.type);
	}
	if (parseInt(q.id_brand, 10) > 0) {
		where.push("p.id_brand = ?");
		params.push(parseInt(q.id_brand, 10));
	}
	if (parseInt(q.id_category, 10) > 0) {
		// Категорія разом із усіма підкатегоріями (closure table)
		where.push(`p.id IN (SELECT ptc.id_product FROM ${P}products_to_categories ptc
		                     JOIN ${P}products_categories_path cp ON cp.id_category = ptc.id_category
		                    WHERE cp.id_ancestor = ?)`);
		params.push(parseInt(q.id_category, 10));
	}
	if (q.stock === "in") where.push(`${QTY_SQL} > 0`);
	if (q.stock === "out") where.push(`${QTY_SQL} <= 0`);
	if (q.stock === "low") where.push(`p.low_stock_threshold IS NOT NULL AND ${QTY_SQL} <= p.low_stock_threshold`);
	if (q.price_from !== undefined && q.price_from !== "" && !isNaN(q.price_from)) {
		where.push("p.price >= ?");
		params.push(Number(q.price_from));
	}
	if (q.price_to !== undefined && q.price_to !== "" && !isNaN(q.price_to)) {
		where.push("p.price <= ?");
		params.push(Number(q.price_to));
	}

	if (q.quality === "low") where.push("p.quality_score < 50");
	if (q.quality === "mid") where.push("p.quality_score BETWEEN 50 AND 79");
	if (q.quality === "high") where.push("p.quality_score >= 80");
	if (q.issue && quality.RULES.some((r) => r.code === q.issue)) {
		where.push("FIND_IN_SET(?, p.quality_issues)");
		params.push(q.issue);
	}
	// Публікація: changed — є неопубліковані зміни, never — ще не публікувався, published — актуальний
	if (q.publish === "changed") where.push("p.published_version > 0 AND p.version > p.published_version");
	if (q.publish === "never") where.push("p.published_version IS NULL");
	if (q.publish === "published") where.push("p.published_version = p.version");
	if (q.publish === "withdrawn") where.push("p.published_version = 0");
	if (q.publish === "scheduled") where.push("(p.sync_publish_at IS NOT NULL OR p.sync_unpublish_at IS NOT NULL)");
	// Сайт: "5:in" — передається на сайт інтеграції 5, "5:out" — не передається
	const ch = /^(\d+):(in|out|notready)$/.exec(String(q.channel || ""));
	if (ch) {
		const w = assortment.sqlPublished(Number(ch[1]));
		where.push(ch[2] === "out" ? `NOT ${w.sql}` : w.sql);
		params.push(...w.params);
		// "5:notready" — іде на сайт, але бракує обов'язкового для нього
		if (ch[2] === "notready") {
			const [[integ]] = await pool.query(`SELECT required_fields FROM ${P}settings_integrations WHERE id = ?`, [Number(ch[1])]);
			let req = [];
			try {
				req = integ && integ.required_fields ? (typeof integ.required_fields === "string" ? JSON.parse(integ.required_fields) : integ.required_fields) : [];
			} catch (e) {}
			const codes = (Array.isArray(req) ? req : []).filter((c) => quality.RULES.some((r) => r.code === c));
			if (codes.length) {
				where.push(`(${codes.map(() => "FIND_IN_SET(?, p.quality_issues)").join(" OR ")})`);
				params.push(...codes);
			} else where.push("0 = 1");
		}
	}

	// Додаткові поля (controllers/fields): q.cf — [{ id, op, v }]
	const cf = require("../../fields/fields").filterSql("product", q.cf, "p");
	where.push(...cf.where);
	params.push(...cf.params);

	return { where, params };
}

async function list(q, idLang, perms) {
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;
	const size = Math.min(Math.max(parseInt(q.size, 10) || 50, 1), 500);
	const page = Math.max(parseInt(q.page, 10) || 1, 1);
	const { where, params } = await filterWhere(q);

	const sort = Array.isArray(q.sort) && q.sort[0] ? q.sort[0] : {};
	const field = SORTABLE[sort.field] ? sort.field : "date_edit";
	const orderDir = sort.dir === "asc" ? "ASC" : "DESC";
	const byName = field === "name";
	const orderExpr = field === "qty" ? QTY_SQL : byName ? "COALESCE(NULLIF(d.name, ''), dp.name)" : SORTABLE[field];
	const nameJoin = `LEFT JOIN ${P}products_description d  ON d.id_product = p.id AND d.id_lang = ?
		LEFT JOIN ${P}products_description dp ON dp.id_product = p.id AND dp.id_lang = ?`;
	const whereSql = where.join(" AND ");

	// 1. Скільки (без JOIN) + скільки всього в каталозі
	const [total, totalAll] = await Promise.all([
		cachedCount(`SELECT COUNT(*) AS n FROM ${P}products p WHERE ${whereSql}`, params),
		cachedCount(`SELECT COUNT(*) AS n FROM ${P}products p WHERE p.deleted_at IS NULL`, []),
	]);
	const lastPage = Math.max(Math.ceil(total / size), 1);
	if (!total) return { last_page: 1, last_row: 0, total_all: totalAll, data: [] };

	// 2. id сторінки
	const [idRows] = await pool.query(
		`SELECT p.id FROM ${P}products p ${byName ? nameJoin : ""}
		  WHERE ${whereSql}
		  ORDER BY ${orderExpr} ${orderDir}, p.id ${orderDir}
		  LIMIT ? OFFSET ?`,
		[...(byName ? [idLang, primary] : []), ...params, size, (page - 1) * size]
	);
	const ids = idRows.map((r) => r.id);
	if (!ids.length) return { last_page: lastPage, last_row: total, total_all: totalAll, data: [] };

	// 3. Дані лише цих товарів
	const [rows] = await pool.query(
		`SELECT p.id, p.type, p.status, p.sku, p.price, p.compare_at_price, ${perms.cost ? "p.cost_price," : ""} p.track_inventory, p.date_add, p.date_edit, p.quality_score,
		        p.version, p.published_version, p.sync_publish_at, p.sync_unpublish_at,
		        COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', p.id)) AS name,
		        ${QTY_SQL} AS qty,
		        (SELECT m.file FROM ${P}products_media m WHERE m.id_product = p.id AND m.type = 'image' ORDER BY m.is_cover DESC, m.sort_order, m.id LIMIT 1) AS image,
		        (SELECT COALESCE(NULLIF(cd.name, ''), cdp.name) FROM ${P}products_categories_description cdp
		           LEFT JOIN ${P}products_categories_description cd ON cd.id_category = cdp.id_category AND cd.id_lang = ?
		          WHERE cdp.id_category = p.id_category_main AND cdp.id_lang = ?) AS category,
		        (SELECT COALESCE(NULLIF(bd.name, ''), bdp.name) FROM ${P}products_brands_description bdp
		           LEFT JOIN ${P}products_brands_description bd ON bd.id_brand = bdp.id_brand AND bd.id_lang = ?
		          WHERE bdp.id_brand = p.id_brand AND bdp.id_lang = ?) AS brand,
		        (SELECT NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') FROM ${P}products_edit_locks l
		           JOIN ${P}users u ON u.id = l.id_user
		          WHERE l.id_product = p.id AND l.expires_at > NOW(3) LIMIT 1) AS locked_by
		   FROM ${P}products p
		   ${nameJoin}
		  WHERE p.id IN (?)`,
		[idLang, primary, idLang, primary, idLang, primary, ids]
	);
	const byId = new Map(rows.map((r) => [r.id, r]));
	return {
		last_page: lastPage,
		last_row: total,
		total_all: totalAll,
		data: ids
			.map((id) => byId.get(id))
			.filter(Boolean)
			.map((r) => ({ ...r, qty: Number(r.qty), image_url: images.url("products", r.image, "small") })),
	};
}

/** Скинути кеш лічильників (після створення / видалення товарів) */
function resetCounts() {
	countCache.clear();
}

/** Короткий пошук для пов'язаних товарів, комплектів тощо */
async function search(term, idLang, excludeId) {
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;
	const t = String(term || "").trim();
	if (!t) return [];
	const [rows] = await pool.query(
		`SELECT p.id, p.sku, p.price, p.min_price, p.status, COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', p.id)) AS name
		   FROM ${P}products p
		   LEFT JOIN ${P}products_description d  ON d.id_product = p.id AND d.id_lang = ?
		   LEFT JOIN ${P}products_description dp ON dp.id_product = p.id AND dp.id_lang = ?
		  WHERE p.deleted_at IS NULL AND p.id <> ?
		    AND (p.sku LIKE ? OR p.ean = ? OR p.id = ? OR EXISTS (SELECT 1 FROM ${P}products_description x WHERE x.id_product = p.id AND x.name LIKE ?))
		  ORDER BY name LIMIT 30`,
		[idLang, primary, excludeId || 0, likeOf(t), t, parseInt(t, 10) || 0, likeOf(t)]
	);
	return rows;
}

// ═══ ЧИТАННЯ ═══════════════════════════════════════════
async function get(id, idLang, perms) {
	const [[row]] = await pool.query(`SELECT * FROM ${P}products WHERE id = ? AND deleted_at IS NULL`, [id]);
	if (!row) throw httpErr(404, "Not found");
	const langs = await descriptions.contentLanguages();
	const primary = langs[0] ? langs[0].id : idLang;

	const [[categories], [media], [mediaAlt], [attrs], [attrText], [stockRows], [prices], [rewards], [related], [suppliers]] = await Promise.all([
		pool.query(`SELECT id_category FROM ${P}products_to_categories WHERE id_product = ?`, [id]),
		pool.query(`SELECT id, type, file, url, width, height, size, is_cover, sort_order FROM ${P}products_media WHERE id_product = ? ORDER BY sort_order, id`, [id]),
		pool.query(`SELECT md.id_media, md.id_lang, md.alt FROM ${P}products_media_description md JOIN ${P}products_media m ON m.id = md.id_media WHERE m.id_product = ?`, [id]),
		pool.query(`SELECT id_attribute, id_attribute_value, value_number, value_date FROM ${P}products_to_attributes WHERE id_product = ? ORDER BY sort_order, id`, [id]),
		pool.query(`SELECT id_attribute, id_lang, value FROM ${P}products_to_attributes_text WHERE id_product = ?`, [id]),
		pool.query(
			`SELECT w.id AS id_warehouse, w.code, w.name, w.is_sellable, w.status,
			        COALESCE(s.on_hand, 0) AS on_hand, COALESCE(s.reserved, 0) AS reserved, COALESCE(s.incoming, 0) AS incoming,
			        COALESCE(s.available, 0) AS available, s.id_location, s.reorder_point, s.reorder_qty
			   FROM ${P}products_warehouses w
			   LEFT JOIN ${P}products_stock s ON s.id_warehouse = w.id AND s.id_product = ? AND s.id_variant = 0
			  WHERE w.deleted_at IS NULL AND (w.status = 1 OR s.id IS NOT NULL)
			  ORDER BY w.priority, w.sort_order, w.id`,
			[id]
		),
		pool.query(`SELECT kind, id_customer_group, min_qty, reduction_type, value, currency, value_cur, priority, date_start, date_end FROM ${P}products_prices WHERE id_product = ? AND id_variant = 0 ORDER BY kind, min_qty, id`, [id]),
		pool.query(`SELECT id_customer_group, points FROM ${P}products_rewards WHERE id_product = ? AND id_variant = 0`, [id]),
		pool.query(
			`SELECT r.id_related, r.type, p.sku, COALESCE(NULLIF(d.name, ''), dp.name, CONCAT('#', p.id)) AS name
			   FROM ${P}products_related r
			   JOIN ${P}products p ON p.id = r.id_related
			   LEFT JOIN ${P}products_description d  ON d.id_product = p.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_description dp ON dp.id_product = p.id AND dp.id_lang = ?
			  WHERE r.id_product = ? ORDER BY r.type, r.sort_order`,
			[idLang, primary, id]
		),
		pool.query(
			`SELECT ts.id_supplier, s.name, ts.supplier_sku, ts.supplier_price, ts.currency, ts.lead_time_days, ts.min_order_qty, ts.is_default
			   FROM ${P}products_to_suppliers ts JOIN ${P}products_suppliers s ON s.id = ts.id_supplier
			  WHERE ts.id_product = ? AND ts.id_variant = 0`,
			[id]
		),
	]);

	const altBy = {};
	mediaAlt.forEach((a) => ((altBy[a.id_media] = altBy[a.id_media] || {})[a.id_lang] = a.alt));
	const attributes = {};
	attrs.forEach((a) => {
		const x = (attributes[a.id_attribute] = attributes[a.id_attribute] || { id_attribute: a.id_attribute, value_ids: [], number: null, date: null, text: {} });
		if (a.id_attribute_value) x.value_ids.push(a.id_attribute_value);
		if (a.value_number !== null) x.number = Number(a.value_number);
		if (a.value_date) x.date = a.value_date;
	});
	attrText.forEach((t) => ((attributes[t.id_attribute] = attributes[t.id_attribute] || { id_attribute: t.id_attribute, value_ids: [], number: null, date: null, text: {} }).text[t.id_lang] = t.value));

	const out = {
		...row,
		descriptions: await descriptions.load("products", id),
		categories: categories.map((c) => c.id_category),
		media: media.map((m) => ({ ...m, alt: altBy[m.id] || {}, url_medium: images.url("products", m.file, "medium"), url_large: images.url("products", m.file, "large") })),
		attributes: Object.values(attributes),
		stock: stockRows,
		prices,
		rewards,
		customer_groups: (await pool.query(`SELECT id_customer_group FROM ${P}products_to_customer_groups WHERE id_product = ?`, [id]))[0].map((r) => r.id_customer_group),
		related,
		suppliers,
		lock: editLock.publicHolder(await editLock.holder(id)),
		...(await productOptions.load(id)),
	};
	if (!perms.cost) {
		COST_FIELDS.forEach((f) => delete out[f]);
		out.suppliers = out.suppliers.map(({ supplier_price, ...rest }) => rest);
	}
	return out;
}

// ═══ ЗБЕРЕЖЕННЯ ════════════════════════════════════════
async function assertExists(conn, table, idValue, field, extraWhere = "") {
	if (!idValue) return;
	const [[r]] = await conn.query(`SELECT id FROM ${P}${table} WHERE id = ? ${extraWhere}`, [idValue]);
	if (!r) throw httpErr(400, "Validation failed", [{ field, message: "not found" }]);
}

async function checkRequired(core, parts, descs, primary) {
	const { required_fields } = await settings.get("card");
	const errors = [];
	const has = {
		name: !!(descs[primary] && descs[primary].name),
		sku: !!core.sku || (await settings.get("sku")).auto,
		price: core.price > 0 || core.price_on_request,
		category: parts.categories.length > 0,
		brand: !!core.id_brand,
		image: parts.media.length > 0,
		description: !!(descs[primary] && descs[primary].description),
	};
	for (const f of required_fields) {
		if (has[f] === false) errors.push({ field: f === "name" || f === "description" ? `descriptions.${primary}.${f}` : f === "category" ? "categories" : f === "image" ? "media" : f, message: "required" });
	}
	return errors;
}

async function syncMedia(conn, id, media, langIds) {
	const [existing] = await conn.query(`SELECT id, file FROM ${P}products_media WHERE id_product = ?`, [id]);
	const existingById = new Map(existing.map((m) => [m.id, m]));
	for (const m of media) if (m.id && !existingById.has(m.id)) throw httpErr(400, "Validation failed", [{ field: "media", message: "invalid media id" }]);

	const keep = new Set(media.filter((m) => m.id).map((m) => m.id));
	const removed = existing.filter((m) => !keep.has(m.id));
	if (removed.length) await conn.query(`DELETE FROM ${P}products_media WHERE id IN (?)`, [removed.map((m) => m.id)]);

	for (let i = 0; i < media.length; i++) {
		const m = media[i];
		let mediaId = m.id;
		if (mediaId) {
			await conn.query(`UPDATE ${P}products_media SET is_cover = ?, sort_order = ? WHERE id = ?`, [Number(m.is_cover), i, mediaId]);
		} else {
			try {
				await fs.access(images.absPath("products", m.file));
			} catch {
				throw httpErr(400, "Validation failed", [{ field: `media.${i}`, message: "file not found, upload again" }]);
			}
			const hash = m.file.split("/")[1].split(".")[0];
			const [r] = await conn.query(`INSERT INTO ${P}products_media (id_product, type, file, hash, mime, is_cover, sort_order) VALUES (?, 'image', ?, ?, ?, ?, ?)`, [id, m.file, hash, "image/" + (m.file.endsWith(".jpg") ? "jpeg" : m.file.split(".").pop()), Number(m.is_cover), i]);
			mediaId = r.insertId;
		}
		for (const lang of langIds) {
			const alt = m.alt && m.alt[lang] ? String(m.alt[lang]).trim().slice(0, 255) : null;
			if (alt) {
				await conn.query(`INSERT INTO ${P}products_media_description (id_media, id_lang, alt) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE alt = ?`, [mediaId, lang, alt, alt]);
			} else {
				await conn.query(`DELETE FROM ${P}products_media_description WHERE id_media = ? AND id_lang = ?`, [mediaId, lang]);
			}
		}
	}
	// Файли видаляються після коміту і лише якщо ними більше ніхто не користується
	return removed.map((m) => m.file).filter((f) => !media.some((x) => x.file === f));
}

async function saveAttributes(conn, id, attributes, langIds) {
	await conn.query(`DELETE FROM ${P}products_to_attributes WHERE id_product = ?`, [id]);
	await conn.query(`DELETE FROM ${P}products_to_attributes_text WHERE id_product = ?`, [id]);
	if (!attributes.length) return;

	const [defs] = await conn.query(`SELECT id, type, is_translatable FROM ${P}products_attributes WHERE id IN (?)`, [attributes.map((a) => a.id_attribute)]);
	const defById = new Map(defs.map((d) => [d.id, d]));
	const valueIds = attributes.flatMap((a) => a.value_ids);
	const valueOwner = new Map();
	if (valueIds.length) {
		const [vals] = await conn.query(`SELECT id, id_attribute FROM ${P}products_attribute_values WHERE id IN (?)`, [valueIds]);
		vals.forEach((v) => valueOwner.set(v.id, v.id_attribute));
	}

	let order = 0;
	for (const [i, a] of attributes.entries()) {
		const def = defById.get(a.id_attribute);
		const f = `attributes.${i}`;
		if (!def) throw httpErr(400, "Validation failed", [{ field: f, message: "attribute not found" }]);

		if (["select", "multiselect", "color"].includes(def.type)) {
			if (!a.value_ids.length) continue;
			if (def.type !== "multiselect" && a.value_ids.length > 1) throw httpErr(400, "Validation failed", [{ field: f, message: "only one value allowed" }]);
			for (const vid of a.value_ids) {
				if (valueOwner.get(vid) !== a.id_attribute) throw httpErr(400, "Validation failed", [{ field: f, message: "value does not belong to attribute" }]);
				await conn.query(`INSERT INTO ${P}products_to_attributes (id_product, id_attribute, id_attribute_value, sort_order) VALUES (?, ?, ?, ?)`, [id, a.id_attribute, vid, order++]);
			}
		} else if (def.type === "integer" || def.type === "decimal" || def.type === "boolean") {
			if (a.number === null) continue;
			if (def.type === "integer" && !Number.isInteger(a.number)) throw httpErr(400, "Validation failed", [{ field: f, message: "must be integer" }]);
			const num = def.type === "boolean" ? (a.number ? 1 : 0) : a.number;
			await conn.query(`INSERT INTO ${P}products_to_attributes (id_product, id_attribute, value_number, sort_order) VALUES (?, ?, ?, ?)`, [id, a.id_attribute, num, order++]);
		} else if (def.type === "date") {
			if (!a.date) continue;
			await conn.query(`INSERT INTO ${P}products_to_attributes (id_product, id_attribute, value_date, sort_order) VALUES (?, ?, ?, ?)`, [id, a.id_attribute, a.date, order++]);
		} else {
			// text / textarea: перекладне значення — на кожну мову, інакше один запис з id_lang = 0
			const langs = Number(def.is_translatable) ? langIds : [0];
			for (const lang of langs) {
				const v = a.text && a.text[lang] != null ? String(a.text[lang]).trim() : "";
				if (!v) continue;
				if (v.length > 65535) throw httpErr(400, "Validation failed", [{ field: f, message: "too long" }]);
				await conn.query(`INSERT INTO ${P}products_to_attributes_text (id_product, id_attribute, id_lang, value) VALUES (?, ?, ?, ?)`, [id, a.id_attribute, lang, v]);
			}
		}
	}
}

/**
 * Зберегти товар.
 * ctx: { idUser, perms: { cost, stock }, lockToken, version }
 * Повертає { id, version, changed, removedFiles }.
 */
async function save(id, body, ctx) {
	const langIds = (await descriptions.contentLanguages()).map((l) => l.id);
	const primary = langIds[0];
	const isNew = !id;

	const vc = validateCore(body.data);
	const vp = validateParts(body);
	const vd = validateDescriptions("products", body.descriptions, langIds);
	const vo = validateProductOptions(body, langIds);
	const errors = [...(vc.valid ? [] : vc.errors), ...(vp.valid ? [] : vp.errors), ...(vd.valid ? [] : vd.errors), ...(vo.valid ? [] : vo.errors)];
	if (errors.length) throw httpErr(400, "Validation failed", errors);
	const core = vc.data;
	const parts = vp.data;
	// Ціни у валютах: суми з форми — у валюті групи; у звичні поля — перерахунок у базову (курс + округлення валюти)
	const cx = await pricing.currencyCtx();
	pricing.convertCore(core, cx);
	pricing.convertOptions(vo.data, core.price_currency, cx);
	if (core.compare_at_price !== null && core.compare_at_price <= core.price) core.compare_at_price = null;

	const reqErrors = await checkRequired(core, parts, vd.data, primary);
	if (reqErrors.length) throw httpErr(400, "Validation failed", reqErrors);

	let removedFiles = [];
	let beforeDesc = {};
	let beforeCats = [];
	const result = await tx(async (conn) => {
		let before = null;
		if (id) {
			[[before]] = await conn.query(`SELECT * FROM ${P}products WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [id]);
			if (!before) throw httpErr(404, "Not found");
			await editLock.assertHeld(conn, id, ctx.lockToken, ctx.idUser);
			beforeDesc = await descriptions.load("products", id, conn);
			const [bc] = await conn.query(`SELECT id_category FROM ${P}products_to_categories WHERE id_product = ?`, [id]);
			beforeCats = bc.map((r) => r.id_category);
			if (Number(ctx.version) !== Number(before.version)) {
				throw httpErr(409, "Product was changed by someone else", null, { code: "version_conflict", version: before.version });
			}
			const [[{ variantsCount }]] = await conn.query(`SELECT COUNT(*) AS variantsCount FROM ${P}products_variants WHERE id_product = ?`, [id]);
			if (Number(variantsCount) > 0 && core.type !== "variable") {
				throw httpErr(409, "Product has variants", [{ field: "type", message: "delete variants before changing type" }]);
			}
			const [[{ bundleItems }]] = await conn.query(`SELECT COUNT(*) AS bundleItems FROM ${P}products_bundle_items WHERE id_bundle = ?`, [id]);
			if (Number(bundleItems) > 0 && core.type !== "bundle") {
				throw httpErr(409, "Bundle has components", [{ field: "type", message: "remove bundle components before changing type" }]);
			}
		}

		// Без права на собівартість — зберігаємо старі значення, а не затираємо
		if (!ctx.perms.cost) COST_FIELDS.forEach((f) => (core[f] = before ? before[f] : null));

		// Ціна за формулою: собівартість (уже в базовій) × (1 + націнка) — замість ціни з форми; без собівартості чи націнки — ціна з форми
		if (core.price_auto) {
			const info = await pricing.formulaInfo(conn, [{ id: id || 0, id_brand: core.id_brand, id_supplier: core.id_supplier, categories: parts.categories }]);
			const fp = pricing.formulaPrice(core.cost_price, await settings.get("price_formula"), info.get(Number(id || 0)));
			if (fp) {
				core.price = fp.price;
				core.price_currency = null;
				core.price_cur = null;
				core.compare_cur = null;
				if (fp.compare !== undefined) core.compare_at_price = fp.compare;
				else if (core.compare_at_price !== null && core.compare_at_price <= fp.price) core.compare_at_price = null;
			}
		}

		await assertExists(conn, "products_brands", core.id_brand, "id_brand", "AND deleted_at IS NULL");
		await assertExists(conn, "products_suppliers", core.id_supplier, "id_supplier", "AND deleted_at IS NULL");
		await assertExists(conn, "products_attribute_sets", core.id_attribute_set, "id_attribute_set");
		await assertExists(conn, "products_tax_classes", core.id_tax_class, "id_tax_class");
		await assertExists(conn, "products_stock_statuses", core.id_stock_status, "id_stock_status");
		// Одиниці виміру: базова (без неї — штука), альтернативні з коефіцієнтами
		const unitsCtl = require("./units");
		if (!core.id_unit) core.id_unit = await unitsCtl.defaultId();
		else await assertExists(conn, "products_units", core.id_unit, "id_unit", "AND active = 1");
		const alt = await unitsCtl.cleanAlternatives(core.id_unit, parts.units);
		if (alt.errors.length) throw httpErr(400, "Validation failed", alt.errors);
		if (core.redirect_type.endsWith("_category")) await assertExists(conn, "products_categories", core.redirect_target_id, "redirect_target_id");
		if (core.redirect_type.endsWith("_product")) {
			if (core.redirect_target_id === id) throw httpErr(400, "Validation failed", [{ field: "redirect_target_id", message: "cannot redirect to itself" }]);
			await assertExists(conn, "products", core.redirect_target_id, "redirect_target_id", "AND deleted_at IS NULL");
		}

		if (parts.categories.length) {
			const [cats] = await conn.query(`SELECT id FROM ${P}products_categories WHERE id IN (?)`, [parts.categories]);
			if (cats.length !== parts.categories.length) throw httpErr(400, "Validation failed", [{ field: "categories", message: "category not found" }]);
		}
		if (core.id_category_main && !parts.categories.includes(core.id_category_main)) parts.categories.push(core.id_category_main);
		if (!core.id_category_main && parts.categories.length) core.id_category_main = parts.categories[0];

		if (core.ean && !ean.isValid(core.ean)) throw httpErr(400, "Validation failed", [{ field: "ean", message: "invalid check digit" }]);
		if (core.sku && !(await sku.isFree(core.sku, { excludeProductId: id || 0 }, conn))) throw httpErr(409, "SKU already exists", [{ field: "sku", message: "already exists" }]);

		// ── Ядро ────────────────────────────────────────
		const cols = Object.keys(core);
		const values = cols.map((c) => (typeof core[c] === "boolean" ? Number(core[c]) : core[c]));
		if (id) {
			await conn.query(`UPDATE ${P}products SET ${cols.map((c) => `${c} = ?`).join(", ")}, version = version + 1, id_user_edit = ? WHERE id = ?`, [...values, ctx.idUser, id]);
		} else {
			const [r] = await conn.query(`INSERT INTO ${P}products (uuid, ${cols.join(", ")}, id_user_add, id_user_edit) VALUES (?, ${cols.map(() => "?").join(", ")}, ?, ?)`, [crypto.randomUUID(), ...values, ctx.idUser, ctx.idUser]);
			id = r.insertId;
		}

		// Автогенерація артикулу / EAN — після INSERT, щоб був доступний {ID}
		if (!core.sku && (await settings.get("sku")).auto) {
			const [[brand]] = core.id_brand ? await conn.query(`SELECT code FROM ${P}products_brands WHERE id = ?`, [core.id_brand]) : [[null]];
			core.sku = await sku.generateForProduct({ id, brandCode: brand && brand.code, categoryId: core.id_category_main }, conn);
			await conn.query(`UPDATE ${P}products SET sku = ? WHERE id = ?`, [core.sku, id]);
		}
		if (!core.ean && (await settings.get("ean")).auto) {
			core.ean = await ean.generate(conn);
			await conn.query(`UPDATE ${P}products SET ean = ? WHERE id = ?`, [core.ean, id]);
		}

		const slugShared = body.slug_shared === true || body.slug_shared === 1 || body.slug_shared === "1";
		await descriptions.save(conn, "products", id, vd.data, { sharedSlug: slugShared, primaryLang: primary });
		await conn.query(`UPDATE ${P}products SET slug_shared = ? WHERE id = ?`, [slugShared ? 1 : 0, id]);

		// ── Категорії ───────────────────────────────────
		await conn.query(`DELETE FROM ${P}products_to_categories WHERE id_product = ?`, [id]);
		if (parts.categories.length) await conn.query(`INSERT INTO ${P}products_to_categories (id_product, id_category) VALUES ?`, [parts.categories.map((c) => [id, c])]);

		await unitsCtl.saveAlternatives(conn, id, alt.items);

		removedFiles = await syncMedia(conn, id, parts.media, langIds);
		await saveAttributes(conn, id, parts.attributes, langIds);
		await productOptions.save(conn, id, vo.data);

		// ── Залишки: лише з правом products.stock / edit ─
		if (ctx.perms.stock) {
			for (const s of parts.stock) {
				const [[wh]] = await conn.query(`SELECT id FROM ${P}products_warehouses WHERE id = ? AND deleted_at IS NULL`, [s.id_warehouse]);
				if (!wh) throw httpErr(400, "Validation failed", [{ field: "stock", message: "warehouse not found" }]);
				// Картка надсилає залишки всіх складів: недоступні користувачу лишаються без змін
				if (ctx.warehouses && !ctx.warehouses.includes(Number(s.id_warehouse))) continue;
				if (s.id_location) await assertExists(conn, "products_warehouse_locations", s.id_location, "stock", `AND id_warehouse = ${Number(s.id_warehouse)}`);
				if (s.on_hand !== null) {
					await stock.setQty(conn, { idProduct: id, idWarehouse: s.id_warehouse, qty: s.on_hand, type: "adjustment", refType: "product_card", refId: id, idUser: ctx.idUser, comment: "Manual change in product card" });
				}
				await conn.query(
					`INSERT INTO ${P}products_stock (id_product, id_variant, id_warehouse, id_location, reorder_point, reorder_qty) VALUES (?, 0, ?, ?, ?, ?)
					 ON DUPLICATE KEY UPDATE id_location = VALUES(id_location), reorder_point = VALUES(reorder_point), reorder_qty = VALUES(reorder_qty)`,
					[id, s.id_warehouse, s.id_location, s.reorder_point, s.reorder_qty]
				);
			}
		}

		// ── Ціни, бонуси, пов'язані ─────────────────────
		await conn.query(`DELETE FROM ${P}products_prices WHERE id_product = ? AND id_variant = 0`, [id]);
		if (parts.prices.length) {
			// Ціни груп / від кількості — у валюті ціни товару: нова ціна (курс + округлення) і знижка сумою (курс); відсоток — без валюти
			for (const p of parts.prices) {
				p.currency = null;
				p.value_cur = null;
				if (core.price_currency && p.reduction_type !== "percent") {
					p.currency = core.price_currency;
					p.value_cur = p.value;
					p.value = p.reduction_type === "new_price" ? cx.price(p.value, core.price_currency) : cx.delta(p.value, core.price_currency);
				}
			}
			await conn.query(`INSERT INTO ${P}products_prices (id_product, id_variant, kind, id_customer_group, min_qty, reduction_type, value, currency, value_cur, priority, date_start, date_end) VALUES ?`, [parts.prices.map((p) => [id, 0, p.kind, p.id_customer_group, p.min_qty, p.reduction_type, p.value, p.currency, p.value_cur, p.priority, p.date_start, p.date_end])]);
		}
		await conn.query(`DELETE FROM ${P}products_rewards WHERE id_product = ? AND id_variant = 0`, [id]);
		if (parts.rewards.length) {
			await conn.query(`INSERT INTO ${P}products_rewards (id_product, id_variant, id_customer_group, points) VALUES ? ON DUPLICATE KEY UPDATE points = VALUES(points)`, [parts.rewards.map((r) => [id, 0, r.id_customer_group, r.points])]);
		}

		// ── Групи клієнтів: існування id + видимість товару ─
		await customerGroups.assertIds(
			conn,
			parts.prices.map((p) => p.id_customer_group),
			"prices"
		);
		await customerGroups.assertIds(
			conn,
			parts.rewards.map((r) => r.id_customer_group),
			"rewards"
		);
		await customerGroups.assertIds(conn, parts.customer_groups, "customer_groups", false);
		await conn.query(`DELETE FROM ${P}products_to_customer_groups WHERE id_product = ?`, [id]);
		if (parts.customer_groups.length) {
			await conn.query(`INSERT INTO ${P}products_to_customer_groups (id_product, id_customer_group) VALUES ?`, [parts.customer_groups.map((g) => [id, g])]);
		}

		if (parts.related.some((r) => r.id_related === id)) throw httpErr(400, "Validation failed", [{ field: "related", message: "product cannot be related to itself" }]);
		if (parts.related.length) {
			const ids = [...new Set(parts.related.map((r) => r.id_related))];
			const [found] = await conn.query(`SELECT id FROM ${P}products WHERE id IN (?) AND deleted_at IS NULL`, [ids]);
			if (found.length !== ids.length) throw httpErr(400, "Validation failed", [{ field: "related", message: "product not found" }]);
		}
		await conn.query(`DELETE FROM ${P}products_related WHERE id_product = ?`, [id]);
		if (parts.related.length) await conn.query(`INSERT INTO ${P}products_related (id_product, id_related, type, sort_order) VALUES ?`, [parts.related.map((r, i) => [id, r.id_related, r.type, i])]);

		// ── Постачальники ───────────────────────────────
		const [oldSup] = await conn.query(`SELECT id_supplier, supplier_price FROM ${P}products_to_suppliers WHERE id_product = ? AND id_variant = 0`, [id]);
		const oldPrice = new Map(oldSup.map((s) => [s.id_supplier, s.supplier_price]));
		if (parts.suppliers.length) {
			const [found] = await conn.query(`SELECT id FROM ${P}products_suppliers WHERE id IN (?) AND deleted_at IS NULL`, [parts.suppliers.map((s) => s.id_supplier)]);
			if (found.length !== parts.suppliers.length) throw httpErr(400, "Validation failed", [{ field: "suppliers", message: "supplier not found" }]);
		}
		await conn.query(`DELETE FROM ${P}products_to_suppliers WHERE id_product = ? AND id_variant = 0`, [id]);
		if (parts.suppliers.length) {
			await conn.query(`INSERT INTO ${P}products_to_suppliers (id_product, id_variant, id_supplier, supplier_sku, supplier_price, currency, lead_time_days, min_order_qty, is_default) VALUES ?`, [parts.suppliers.map((s) => [id, 0, s.id_supplier, s.supplier_sku, ctx.perms.cost ? s.supplier_price : (oldPrice.get(s.id_supplier) ?? null), s.currency, s.lead_time_days, s.min_order_qty, Number(s.is_default)])]);
		}

		// Варіанти з власною собівартістю — за формулою товару (бренд / категорії могли змінитись)
		if (core.price_auto) await pricing.formulaVariants(conn, [id], { idUser: ctx.idUser });

		const [[after]] = await conn.query(`SELECT * FROM ${P}products WHERE id = ?`, [id]);
		const changed = before ? Object.keys(core).filter((k) => String(before[k] ?? "") !== String(after[k] ?? "")) : null;
		const afterDesc = await descriptions.load("products", id, conn);
		const historyChanges = before ? history.productChanges({ before, after, beforeDesc, afterDesc, beforeCats, afterCats: parts.categories }) : [];
		return { id, version: after.version, changed, historyChanges, snapshot: { sku: after.sku, price: after.price, status: after.status, type: after.type } };
	});

	await Promise.all(removedFiles.map((f) => images.removeIfUnused("products", f).catch(() => {})));

	const { historyChanges, snapshot, ...out } = result;
	// Оцінка заповненості — після commit, збій не впливає на збереження
	quality.recalc([out.id]).catch((e) => logging.error("[quality]", out.id, e.message));
	await history.record("products", out.id, {
		user: ctx.idUser,
		source: ctx.source || "card",
		action: isNew ? "create" : "update",
		changes: historyChanges,
		meta: isNew ? snapshot : { version: out.version },
	});
	return out;
}

async function copy(srcId, idUser) {
	return tx((conn) => copyProduct(conn, srcId, idUser));
}

module.exports = { filterWhere, list, search, get, save, copy, checkRequired, resetCounts, COST_FIELDS, ACCOUNTING_TYPES };