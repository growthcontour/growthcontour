"use strict";

/**
 * Генерація двох файлів Monomarket за один прохід каталогу:
 *  - products-<token>.xml — товарний фід (<Market><offers><offer>…): контент картки, лише товари в наявності;
 *  - offers-<token>.json — фід оферів: ціна, стара ціна, наявність, залишок, склади, гарантія, "Покупка частинами",
 *    днів до відправки. Сюди йдуть і товари без наявності — Monomarket вимикає їх, а не тримає стару ціну.
 * Пачки за id (keyset), запис у тимчасові файли й атомарна заміна — пам'ять не залежить від розміру каталогу.
 * Товари, що не проходять вимоги, не потрапляють у фіди; причини зберігаються в списку проблем.
 */
const fs = require("fs");
const fsp = require("fs/promises");
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const catalogSettings = require("../../../controllers/catalog/products/settings");
const languages = require("../../../controllers/catalog/products/languages");
const images = require("../../../controllers/catalog/products/images");
const { parseSnap } = require("../../../controllers/catalog/products/sync-products");
const st = require("./settings");
const c = require("./content");
const logging = require("../../../logging/logging");

const P = config.get("configDatabase").prefix;
const BATCH = 500;
const PROBLEMS_MAX = 2000;
const FILE_RE = /^([0-9a-f]{32})\.(xml|json)$/;
// Monomarket приймає ціни лише в гривні
const CURRENCY = "UAH";
// Значення boolean-характеристик — так вимагає Monomarket
const YES = "Так";
const NO = "Ні";
const VIDEO_RE = /\.(mp4|mov|avi|webm)(\?|$)/i;

const origin = () => String(process.env.APP_URL || "").replace(/\/+$/, "");

/** Довідники на весь прогін: категорії, бренди, характеристики */
async function loadMaps(idLang, primary) {
	const [[cats], [brands], [attrs]] = await Promise.all([
		pool.query(
			`SELECT c.id, c.id_parent, COALESCE(NULLIF(d.name, ''), dp.name) AS name
			   FROM ${P}products_categories c
			   LEFT JOIN ${P}products_categories_description d  ON d.id_category = c.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_categories_description dp ON dp.id_category = c.id AND dp.id_lang = ?`,
			[idLang, primary]
		),
		pool.query(
			`SELECT b.id, COALESCE(NULLIF(d.name, ''), dp.name) AS name
			   FROM ${P}products_brands b
			   LEFT JOIN ${P}products_brands_description d  ON d.id_brand = b.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_brands_description dp ON dp.id_brand = b.id AND dp.id_lang = ?`,
			[idLang, primary]
		),
		pool.query(
			`SELECT a.id, a.type, a.unit, a.sort_order, COALESCE(NULLIF(d.name, ''), dp.name, a.code) AS name
			   FROM ${P}products_attributes a
			   LEFT JOIN ${P}products_attributes_description d  ON d.id_attribute = a.id AND d.id_lang = ?
			   LEFT JOIN ${P}products_attributes_description dp ON dp.id_attribute = a.id AND dp.id_lang = ?`,
			[idLang, primary]
		),
	]);
	return {
		categories: new Map(cats.map((x) => [x.id, x])),
		parents: new Set(cats.map((x) => x.id_parent).filter(Boolean)),
		brands: new Map(brands.map((x) => [x.id, x.name])),
		attributes: new Map(attrs.map((x) => [x.id, x])),
	};
}

const group = (rows, key) => rows.reduce((m, r) => (m.get(r[key]) ? m.get(r[key]).push(r) : m.set(r[key], [r]), m), new Map());

/** Число характеристики без зайвих нулів + одиниця */
const fmtNumber = (v, unit) => {
	const n = Number(v);
	if (!Number.isFinite(n)) return "";
	return String(Math.round(n * 1e6) / 1e6) + (unit ? ` ${unit}` : "");
};

/** Одна пачка товарів з усім, що потрібно для обох фідів */
async function loadBatch(s, ctx, afterId) {
	const f = s.filters;
	const statuses = f.statuses && f.statuses.length ? f.statuses : ["active"];
	const where = ["p.deleted_at IS NULL", "p.id > ?", "p.status IN (?)", "p.type NOT IN ('service', 'gift_card')", "p.show_price = 1"];
	const params = [afterId, statuses];
	if (f.brands.length) {
		where.push("p.id_brand IN (?)");
		params.push(f.brands);
	}
	if (f.categories.length) {
		where.push(`EXISTS (SELECT 1 FROM ${P}products_to_categories ptc JOIN ${P}products_categories_path cp ON cp.id_category = ptc.id_category
		                     WHERE ptc.id_product = p.id AND cp.id_ancestor IN (?))`);
		params.push(f.categories);
	}
	if (f.exclude_categories.length) {
		where.push(`NOT EXISTS (SELECT 1 FROM ${P}products_to_categories ptc JOIN ${P}products_categories_path cp ON cp.id_category = ptc.id_category
		                         WHERE ptc.id_product = p.id AND cp.id_ancestor IN (?))`);
		params.push(f.exclude_categories);
	}
	// Режим публікації: у фід ідуть лише опубліковані товари (як у фідах системи)
	if (ctx.pub.enabled) {
		if (!ctx.pub.live_status) {
			where.splice(where.indexOf("p.status IN (?)"), 1);
			params.splice(1, 1);
		}
		where.push("(p.published_version > 0 OR (p.published_version IS NULL AND p.date_add < ?))");
		params.push(ctx.pub.enabled_at ? new Date(ctx.pub.enabled_at) : new Date(0));
	}
	const [scan] = await pool.query(`SELECT p.* FROM ${P}products p WHERE ${where.join(" AND ")} ORDER BY p.id LIMIT ?`, [...params, BATCH]);
	if (!scan.length) return { products: [], lastId: afterId };
	const scanLast = scan[scan.length - 1].id;
	const products =
		ctx.pub.enabled && !ctx.pub.live_status
			? scan.filter((p) => {
					const sn = parseSnap(p.published_data);
					return sn ? sn.status === 1 : statuses.includes(p.status);
				})
			: scan;
	if (!products.length) return { products: [], lastId: scanLast };
	const ids = products.map((p) => p.id);
	const langIds = [...new Set([ctx.idLang, ctx.primary])];

	const [[desc], [media], [stock], [variants], [pta], [ptt]] = await Promise.all([
		pool.query(`SELECT id_product, id_lang, name, description, short_description FROM ${P}products_description WHERE id_product IN (?) AND id_lang IN (?)`, [ids, langIds]),
		pool.query(`SELECT id, id_product, type, file, url, width, height FROM ${P}products_media WHERE id_product IN (?) AND type IN ('image', 'video') ORDER BY id_product, is_cover DESC, sort_order, id`, [ids]),
		pool.query(
			`SELECT s.id_product, s.id_variant, s.id_warehouse, SUM(s.available) AS qty
			   FROM ${P}products_stock s
			   JOIN ${P}products_warehouses w ON w.id = s.id_warehouse AND w.deleted_at IS NULL AND w.status = 1 AND w.is_sellable = 1
			  WHERE s.id_product IN (?) GROUP BY s.id_product, s.id_variant, s.id_warehouse`,
			[ids]
		),
		s.variants
			? pool.query(
					`SELECT v.id, v.id_product, v.sku, v.ean, v.mpn, v.price_mode, v.price, v.compare_at_price, v.weight_impact, v.length, v.width, v.height,
					        (SELECT GROUP_CONCAT(vm.id_media ORDER BY vm.sort_order) FROM ${P}products_variant_media vm WHERE vm.id_variant = v.id) AS media_ids
					   FROM ${P}products_variants v WHERE v.id_product IN (?) AND v.status = 1 ORDER BY v.id_product, v.sort_order, v.id`,
					[ids]
				)
			: [[]],
		pool.query(`SELECT id_product, id_attribute, id_attribute_value, value_number, value_date FROM ${P}products_to_attributes WHERE id_product IN (?) ORDER BY id_product, sort_order, id`, [ids]),
		pool.query(`SELECT id_product, id_attribute, id_lang, value FROM ${P}products_to_attributes_text WHERE id_product IN (?) AND id_lang IN (?)`, [ids, [0, ...langIds]]),
	]);

	// Значення варіантів (осі: колір, розмір…) у порядку осей товару
	const variantIds = variants.map((v) => v.id);
	const [vvals] = variantIds.length
		? await pool.query(
				`SELECT vv.id_variant, vv.id_attribute, vv.id_attribute_value
				   FROM ${P}products_variant_values vv
				   JOIN ${P}products_variants v ON v.id = vv.id_variant
				   LEFT JOIN ${P}products_variant_axes ax ON ax.id_product = v.id_product AND ax.id_attribute = vv.id_attribute
				  WHERE vv.id_variant IN (?) ORDER BY vv.id_variant, ax.sort_order, vv.id_attribute`,
				[variantIds]
			)
		: [[]];
	const valueIds = [...new Set([...pta.map((r) => r.id_attribute_value), ...vvals.map((r) => r.id_attribute_value)].filter(Boolean))];
	const [vnames] = valueIds.length ? await pool.query(`SELECT id_attribute_value, id_lang, name FROM ${P}products_attribute_values_description WHERE id_attribute_value IN (?) AND id_lang IN (?)`, [valueIds, langIds]) : [[]];
	const valueName = new Map();
	for (const r of vnames) {
		const cur = valueName.get(r.id_attribute_value);
		if (!r.name) continue;
		if (!cur || r.id_lang === ctx.idLang) valueName.set(r.id_attribute_value, r.name);
	}

	// Характеристики товару → [{ id_attribute, values: [] }]
	const exclude = new Set(s.exclude_attributes);
	const attrsBy = new Map();
	const addAttr = (idp, ida, value) => {
		if (value === "" || value === null || value === undefined || exclude.has(ida) || !ctx.maps.attributes.has(ida)) return;
		if (!attrsBy.has(idp)) attrsBy.set(idp, new Map());
		const m = attrsBy.get(idp);
		if (!m.has(ida)) m.set(ida, []);
		const list = m.get(ida);
		if (!list.includes(String(value))) list.push(String(value));
	};
	for (const r of pta) {
		const a = ctx.maps.attributes.get(r.id_attribute);
		if (!a) continue;
		if (r.id_attribute_value) addAttr(r.id_product, r.id_attribute, valueName.get(r.id_attribute_value));
		else if (a.type === "boolean" && r.value_number !== null) addAttr(r.id_product, r.id_attribute, Number(r.value_number) ? YES : NO);
		else if (r.value_number !== null && r.value_number !== undefined) addAttr(r.id_product, r.id_attribute, fmtNumber(r.value_number, a.unit));
		else if (r.value_date) addAttr(r.id_product, r.id_attribute, r.value_date instanceof Date ? r.value_date.toISOString().slice(0, 10) : String(r.value_date).slice(0, 10));
	}
	// Текстові: мова фіду → без перекладу (0) → основна мова
	const rank = (l) => (l === ctx.idLang ? 0 : l === 0 ? 1 : 2);
	const textBest = new Map();
	for (const r of ptt) {
		const k = `${r.id_product}:${r.id_attribute}`;
		const cur = textBest.get(k);
		if (String(r.value || "").trim() && (!cur || rank(r.id_lang) < rank(cur.id_lang))) textBest.set(k, r);
	}
	for (const r of textBest.values()) addAttr(r.id_product, r.id_attribute, c.plainText(r.value));

	const vvBy = group(vvals, "id_variant");
	const descBy = group(desc, "id_product");
	const mediaBy = group(media, "id_product");
	const varBy = group(variants, "id_product");
	const stockBy = new Map(); // "p:v" → { total, wh: Map(id_warehouse → qty) }
	for (const r of stock) {
		const k = `${r.id_product}:${r.id_variant}`;
		if (!stockBy.has(k)) stockBy.set(k, { total: 0, wh: new Map() });
		const e = stockBy.get(k);
		e.total += Number(r.qty) || 0;
		e.wh.set(r.id_warehouse, (e.wh.get(r.id_warehouse) || 0) + (Number(r.qty) || 0));
	}

	for (const p of products) {
		const d = descBy.get(p.id) || [];
		const own = d.find((x) => x.id_lang === ctx.idLang) || {};
		const prim = d.find((x) => x.id_lang === ctx.primary) || {};
		p._name = own.name || prim.name || "";
		p._description = own.description || prim.description || "";
		p._short = own.short_description || prim.short_description || "";
		p._media = (mediaBy.get(p.id) || []).filter((m) => m.type === "image");
		p._videos = (mediaBy.get(p.id) || []).filter((m) => m.type === "video" && m.url && VIDEO_RE.test(m.url)).map((m) => m.url);
		p._variants = varBy.get(p.id) || [];
		p._attrs = attrsBy.get(p.id) || new Map();
		p._stockBy = stockBy;
		for (const v of p._variants) {
			v._values = (vvBy.get(v.id) || []).map((r) => ({ id_attribute: r.id_attribute, value: valueName.get(r.id_attribute_value) || "" })).filter((x) => x.value);
		}
		if (ctx.pub.enabled) applySnapshot(p, ctx);
	}
	return { products, lastId: scanLast };
}

/** Опублікована версія замість живих даних: тексти, фото, коди, бренд, категорія; ціна — якщо вона чекає публікації */
function applySnapshot(p, ctx) {
	const sn = parseSnap(p.published_data);
	if (!sn) return;
	const langs = sn.languages || [];
	const own = langs.find((l) => l.code === ctx.codeLang) || {};
	const prim = langs.find((l) => l.code === ctx.codePrimary) || langs[0] || {};
	p._name = own.name || prim.name || "";
	p._description = own.description || prim.description || "";
	p._short = own.short_description || prim.short_description || "";
	if (Array.isArray(sn._files)) {
		const byFile = new Map(p._media.map((m) => [m.file, m]));
		p._media = sn._files.map((file, i) => byFile.get(file) || { id: -1 - i, id_product: p.id, file });
	}
	p.sku = sn.sku;
	p.ean = sn.ean;
	p.weight = sn.weight;
	p._brandName = sn.brand || null;
	p.id_category_main = sn.main_category;
	if (!ctx.pub.live_price) {
		p.price = sn.price;
		if (sn._compare !== undefined) p.compare_at_price = sn._compare;
		const sv = new Map((sn.variants || []).map((v) => [v.crm_id, v]));
		for (const v of p._variants) {
			const x = sv.get(Number(v.id));
			if (x) {
				v.price_mode = "fixed";
				v.price = x.price;
			}
		}
	}
}

/** Один товар → пропозиції (товар або кожен варіант) з перевіркою вимог Monomarket */
function* offersOf(p, s, ctx) {
	const useVariants = s.variants && p._variants.length > 0;
	if (p.type === "variable" && s.variants && !p._variants.length) {
		yield { p, v: null, name: p._name, skip: ["variable_without_variants"], warn: [] };
		return;
	}
	for (const v of useVariants ? p._variants : [null]) yield buildOffer(p, v, s, ctx);
}

function buildOffer(p, v, s, ctx) {
	const skip = [];
	const warn = [];
	const label = v ? v._values.map((x) => x.value).join(" ") : "";
	const rawName = [p._name, label].filter(Boolean).join(" ").trim();

	// Коди
	const sku = String((v && v.sku) || p.sku || "").trim();
	const mpn = String((v && v.mpn) || p.mpn || "").trim();
	const vendorCode = { mpn_sku: mpn || sku, mpn, sku, model: String(p.model || "").trim() }[s.vendor_code_source] || "";
	const code = s.code_source === "sku" ? sku : v ? `${p.id}-${v.id}` : String(p.id);
	const idTag = s.id_source === "sku" ? sku || String(p.id) : String(p.id);
	const brand = String(p._brandName !== undefined && p._brandName !== null ? p._brandName : (p.id_brand && ctx.maps.brands.get(p.id_brand)) || p.vendor || "").trim();
	const bc = c.normBarcode((v && v.ean) || p.ean);

	if (!rawName) skip.push("no_title");
	if (!brand) skip.push("no_brand");
	if (!vendorCode) skip.push("no_vendor_code");
	if (!code) skip.push("no_code");
	if (bc.empty) skip.push("no_barcode");
	else if (!bc.valid) skip.push("bad_barcode");
	if (p.item_condition && p.item_condition !== "new") skip.push("condition");

	const t = c.cleanTitle(rawName, { vendorCode, brand, appendVendorCode: s.append_vendor_code });
	if (rawName && !t.title) skip.push("no_title");
	if (t.cut) warn.push("title_cut");
	if (t.caps) warn.push("title_caps");

	// Категорія — лише останнього рівня
	const cat = p.id_category_main ? ctx.maps.categories.get(p.id_category_main) : null;
	if (!cat || !cat.name) skip.push("no_category");
	else if (ctx.maps.parents.has(cat.id)) warn.push("category_not_leaf");

	// Ціна
	const base = v ? (v.price_mode === "fixed" ? Number(v.price) : Number(p.price) + Number(v.price || 0)) : Number(p.price);
	const cmpRaw = v && v.compare_at_price !== null && v.compare_at_price !== undefined ? Number(v.compare_at_price) : p.compare_at_price !== null && p.compare_at_price !== undefined ? Number(p.compare_at_price) : null;
	const price = Math.round(base * 100) / 100;
	const oldPrice = cmpRaw !== null && cmpRaw > price ? Math.round(cmpRaw * 100) / 100 : null;
	if (!(price > 0) || Number(p.price_on_request)) skip.push("no_price");

	// Фото: власні фото варіанта першими
	let media = p._media;
	if (v && v.media_ids) {
		const own = String(v.media_ids).split(",").map(Number);
		const first = own.map((id) => p._media.find((m) => m.id === id)).filter(Boolean);
		if (first.length) media = [...first, ...p._media.filter((m) => !own.includes(m.id))];
	}
	media = media.filter((m) => m.file).slice(0, s.max_images);
	const pictures = media.map((m) => origin() + images.url("products", m.file, s.image_size || null));
	if (!pictures.length) skip.push("no_image");
	else if (s.min_image_px && !s.image_size && media.some((m) => m.width && m.height && Math.max(Number(m.width), Number(m.height)) < s.min_image_px)) warn.push("small_image");

	// Наявність і залишок (варіант — свій; товар з варіантами без режиму варіантів — сума)
	const track = !!Number(p.track_inventory);
	let qty = 0;
	const wh = new Map();
	const addStock = (key) => {
		const e = p._stockBy.get(key);
		if (!e) return;
		qty += e.total;
		for (const [w, n] of e.wh) wh.set(w, (wh.get(w) || 0) + n);
	};
	if (v) addStock(`${p.id}:${v.id}`);
	else {
		addStock(`${p.id}:0`);
		if (p._variants.length && !s.variants) for (const x of p._variants) addStock(`${p.id}:${x.id}`);
	}
	const orderable = !!Number(p.available_for_order);
	const inStock = orderable && price > 0 && (!track || qty > 0);

	// Розміри в упаковці: товар / варіант → за замовчуванням з налаштувань модуля
	const wUnit = p.weight_unit || ctx.units.weight;
	const lUnit = p.length_unit || ctx.units.length;
	const weightRaw = p.weight !== null && p.weight !== undefined ? Number(p.weight) + Number((v && v.weight_impact) || 0) : null;
	const dims = {
		weight: c.toKg(weightRaw, wUnit) || c.num(s.package.weight),
		height: c.toCm(v && Number(v.height) > 0 ? v.height : p.height, lUnit) || c.num(s.package.height),
		width: c.toCm(v && Number(v.width) > 0 ? v.width : p.width, lUnit) || c.num(s.package.width),
		length: c.toCm(v && Number(v.length) > 0 ? v.length : p.length, lUnit) || c.num(s.package.length),
	};
	if (!dims.weight || !dims.height || !dims.width || !dims.length) warn.push("no_dimensions");

	// Опис
	const description = c.cleanDescription(p._description || p._short, origin());
	if (!c.plainText(description)) warn.push("no_description");

	// Характеристики: осі варіанта замінюють значення товару
	const attrs = new Map(p._attrs);
	if (v) for (const x of v._values) if (!s.exclude_attributes.includes(x.id_attribute)) attrs.set(x.id_attribute, [x.value]);
	const params = [...attrs.entries()]
		.map(([id, values]) => ({ a: ctx.maps.attributes.get(id), values }))
		.filter((x) => x.a && x.a.name)
		.sort((a, b) => (a.a.sort_order || 0) - (b.a.sort_order || 0) || a.a.id - b.a.id);
	if (!params.length) warn.push("no_params");

	// Гарантія з характеристики (перше число — місяці)
	let warranty = s.offers.warranty_period;
	if (s.offers.id_warranty_attribute && attrs.has(s.offers.id_warranty_attribute)) {
		const m = /\d+/.exec(attrs.get(s.offers.id_warranty_attribute)[0] || "");
		if (m) warranty = Math.min(240, Number(m[0]));
	}

	return { p, v, name: rawName, skip: [...new Set(skip)], warn, code, idTag, vendorCode, brand, barcode: bc.value, title: t.title, category: cat ? cat.name : "", price, oldPrice, track, qty, wh, inStock, dims, description, pictures, params, warranty };
}

/** <offer> товарного фіда */
function offerXml(o) {
	let x = "<offer>\n";
	x += c.tag("id", o.idTag) + "\n";
	x += c.tag("code", o.code) + "\n";
	x += c.tag("vendor_code", o.vendorCode) + "\n";
	x += c.tag("title", o.title) + "\n";
	x += c.tag("barcode", o.barcode) + "\n";
	x += c.tag("category", o.category) + "\n";
	x += c.tag("brand", o.brand) + "\n";
	x += "<availability>Є в наявності</availability>\n";
	if (o.p.type === "digital") x += "<digital_product>true</digital_product>\n";
	for (const k of ["weight", "height", "width", "length"]) if (o.dims[k]) x += c.tag(k, o.dims[k]) + "\n";
	if (o.description) x += `<description>${c.cdata(o.description)}</description>\n`;
	x += "<image_link>\n" + o.pictures.map((u) => c.tag("picture", u)).join("\n") + "\n</image_link>\n";
	for (const u of o.p._videos) x += c.tag("video_link", u) + "\n";
	if (o.params.length) {
		x += "<tags>\n";
		// multiselect — кожне значення окремим param з тим самим name
		for (const { a, values } of o.params) for (const val of values) x += `<param name="${c.esc(a.name)}">${c.esc(val)}</param>\n`;
		x += "</tags>\n";
	}
	return x + "</offer>\n";
}

/** Рядок фіда оферів */
function offerJson(o, s) {
	const of = s.offers;
	const stock = o.inStock ? (o.track ? Math.max(0, Math.floor(o.qty)) : of.untracked_stock) : 0;
	let warehouses = null;
	if (of.warehouses.length) {
		warehouses = of.warehouses.map((m, i) => ({
			id: m.code,
			stock: o.inStock ? (o.track ? Math.max(0, Math.floor(o.wh.get(m.id_warehouse) || 0)) : i === 0 ? of.untracked_stock : 0) : 0,
		}));
	}
	return {
		code: o.code,
		price: o.price,
		old_price: o.oldPrice,
		availability: o.inStock,
		stock,
		warehouses,
		warranty_type: of.warranty_type,
		warranty_period: of.warranty_type === "no" ? 0 : o.warranty,
		max_pay_in_parts: of.max_pay_in_parts,
		days_to_dispatch: of.days_to_dispatch,
		manufacture: null,
	};
}

/** Зробити обидва фіди */
async function generate() {
	const row = await st.get();
	const s = row.settings;
	const started = Date.now();
	const langs = await languages.active();
	const primary = langs[0] ? langs[0].id : 1;
	// Monomarket: назви, категорії й характеристики українською
	const uk = langs.find((l) => l.iso === "uk" || l.iso.startsWith("uk-"));
	const idLang = s.id_lang && langs.some((l) => l.id === s.id_lang) ? s.id_lang : uk ? uk.id : primary;
	const lang = langs.find((l) => l.id === idLang) || {};
	const [pricesCfg, units, pub] = await Promise.all([catalogSettings.get("prices"), catalogSettings.get("units"), catalogSettings.get("publishing")]);
	const files = st.files(row.token);

	const fail = async (e) => {
		await pool.query(`UPDATE ${st.T} SET last_error = ?, last_generated_at = NOW() WHERE id = 1`, [String(e.message).slice(0, 1024)]);
		throw e;
	};
	if (pricesCfg.base_currency !== CURRENCY) return fail(Object.assign(new Error(`Monomarket accepts prices in ${CURRENCY}; base currency of the catalog is ${pricesCfg.base_currency}`), { status: 400 }));

	const ctx = {
		idLang,
		primary,
		pub,
		units: { weight: (units && units.weight) || "kg", length: (units && units.length) || "cm" },
		codeLang: lang.code,
		codePrimary: (langs.find((l) => l.id === primary) || {}).code,
		maps: await loadMaps(idLang, primary),
	};

	await fsp.mkdir(st.CACHE_DIR, { recursive: true });
	const tmpXml = `${files.xml}.${process.pid}.tmp`;
	const tmpJson = `${files.json}.${process.pid}.tmp`;
	const outXml = fs.createWriteStream(tmpXml, { encoding: "utf8" });
	const outJson = fs.createWriteStream(tmpJson, { encoding: "utf8" });
	const writer = (out) => (str) => (out.write(str) ? Promise.resolve() : new Promise((r) => out.once("drain", r)));
	const wx = writer(outXml);
	const wj = writer(outJson);
	const close = (out) => new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));

	const report = { skipped: {}, warnings: {}, out_of_stock: 0 };
	const problems = [];
	const codes = new Set();
	const barcodes = new Map();
	let itemsXml = 0;
	let itemsJson = 0;
	let skipped = 0;
	let problemsTotal = 0;
	try {
		await wx('<?xml version="1.0" encoding="UTF-8"?>\n<Market>\n<offers>\n');
		await wj(`{"updatedAt":${JSON.stringify(new Date().toISOString())},"data":[\n`);
		for (let last = 0; ; ) {
			const { products, lastId } = await loadBatch(s, ctx, last);
			if (!products.length && lastId === last) break;
			last = lastId;
			for (const p of products) {
				for (const o of offersOf(p, s, ctx)) {
					// Дублі: код оферу й штрихкод мають бути унікальними (Monomarket вважає дублями однакові штрихкоди)
					if (!o.skip.length) {
						if (codes.has(o.code)) o.skip.push("duplicate_code");
						else if (o.barcode && barcodes.has(o.barcode)) o.skip.push("duplicate_barcode");
						else {
							codes.add(o.code);
							barcodes.set(o.barcode, p.id);
						}
					}
					for (const r of o.skip) report.skipped[r] = (report.skipped[r] || 0) + 1;
					for (const r of o.warn) report.warnings[r] = (report.warnings[r] || 0) + 1;
					if (o.skip.length || o.warn.length) {
						problemsTotal++;
						if (problems.length < PROBLEMS_MAX) problems.push({ id: p.id, id_variant: o.v ? o.v.id : null, code: o.code || "", name: o.name || `#${p.id}`, skip: o.skip, warn: o.warn });
					}
					if (o.skip.length) {
						skipped++;
						continue;
					}
					await wj((itemsJson ? ",\n" : "") + JSON.stringify(offerJson(o, s)));
					itemsJson++;
					if (!o.inStock) {
						report.out_of_stock++;
						continue;
					}
					await wx(offerXml(o));
					itemsXml++;
				}
			}
		}
		await wx("</offers>\n</Market>\n");
		await wj(`\n],"total":${itemsJson}}\n`);
		await Promise.all([close(outXml), close(outJson)]);
		await fsp.rename(tmpXml, files.xml);
		await fsp.rename(tmpJson, files.json);
	} catch (e) {
		outXml.destroy();
		outJson.destroy();
		await fsp.unlink(tmpXml).catch(() => {});
		await fsp.unlink(tmpJson).catch(() => {});
		return fail(e);
	}
	// Спочатку товари, що не потрапили у фід, потім попередження
	problems.sort((a, b) => b.skip.length - a.skip.length || a.id - b.id);
	report.problems_total = problemsTotal;
	const [x, j] = await Promise.all([fsp.stat(files.xml), fsp.stat(files.json)]);
	const result = { items_xml: itemsXml, items_json: itemsJson, skipped, xml_size: x.size, json_size: j.size, duration_ms: Date.now() - started, report };
	await pool.query(
		`UPDATE ${st.T} SET last_generated_at = NOW(), last_duration_ms = ?, items_xml = ?, items_json = ?, skipped = ?, xml_size = ?, json_size = ?, last_error = NULL, report = ?, problems = ? WHERE id = 1`,
		[result.duration_ms, itemsXml, itemsJson, skipped, x.size, j.size, JSON.stringify(report), JSON.stringify(problems)]
	);
	return result;
}

let busy = false;

/** Запуск у фоні з захистом від паралельної генерації */
async function start() {
	if (busy) return { started: false, busy: true };
	busy = true;
	generate()
		.catch((e) => logging.error(`[${st.MODULE}] generate`, e.message))
		.finally(() => (busy = false));
	return { started: true };
}

/** Таймер модуля: перегенерувати, якщо минув інтервал */
async function runDue() {
	if (busy) return;
	const row = await st.get();
	if (!row.settings.status) return;
	const lastAt = row.last_generated_at ? new Date(row.last_generated_at).getTime() : 0;
	if (Date.now() - lastAt < row.settings.interval_minutes * 60 * 1000) return;
	busy = true;
	try {
		await generate();
	} catch (e) {
		logging.error(`[${st.MODULE}] generate`, e.message);
	} finally {
		busy = false;
	}
}

/** Публічна віддача: /modules/skyneuronMonomarketFeed/f/<token>.xml | .json */
async function serve(file, req, res) {
	const m = FILE_RE.exec(file);
	if (!m) return res.status(404).type("text/plain").send("Not found");
	const [[row]] = await pool.query(`SELECT token, settings FROM ${st.T} WHERE id = 1 AND token = ?`, [m[1]]);
	if (!row || !st.normalize(typeof row.settings === "string" ? JSON.parse(row.settings) : row.settings).status) return res.status(404).type("text/plain").send("Not found");
	const full = st.files(row.token)[m[2]];
	let info;
	try {
		info = await fsp.stat(full);
	} catch {
		return res.status(503).set("Retry-After", "300").type("text/plain").send("Feed is being generated");
	}
	const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
	res.set({
		"Content-Type": m[2] === "xml" ? "application/xml; charset=utf-8" : "application/json; charset=utf-8",
		"Last-Modified": info.mtime.toUTCString(),
		ETag: etag,
		"Cache-Control": "public, max-age=60",
		"X-Robots-Tag": "noindex",
	});
	if (req.headers["if-none-match"] === etag) return res.status(304).end();
	fs.createReadStream(full).pipe(res);
}

module.exports = { generate, start, runDue, serve, isBusy: () => busy };
