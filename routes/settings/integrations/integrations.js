"use strict";
const { isEmail, pick } = require("../../../helpers/security");
// =========================================================================
//  НАЛАШТУВАННЯ → ІНТЕГРАЦІЇ
//  Сторінка + CRUD. Поля й можливості — з реєстру платформ.
//  Права: orders.settings (edit). Список доступний усім залогіненим —
//  його читають інші сторінки (токени, кошики, відгуки).
// =========================================================================
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const connection_pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const logging = require("../../../logging/logging");
const platforms = require("../../../controllers/settings/integrations/platforms");
const assortment = require("../../../controllers/settings/integrations/assortment");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/settings/integrations");
const ordersNotify = require("../../../controllers/orders/notify");
const REQUIRED_CODES = require("../../../controllers/catalog/products/quality").RULES.map((r) => r.code);
const quotas = require("../../../controllers/common/quotas");

const p = config.get("configDatabase").prefix;

const SLUG = "orders.settings";
const can = (req, action) => auth.hasPermission(req, SLUG, action);
const need = (action) => (req, res, next) => (can(req, action) ? next() : res.status(403).json({ message: req.__("common.no_access") }));

// ─── Утиліти ──────────────────────────────────────────────────────────────
const formatDate = (date) => {
	if (!date) return null;
	const d = new Date(date);
	const pad = (n) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
};

const cleanColor = (val, fallback) => {
	const s = String(val || "").trim();
	return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s) ? s : fallback;
};

const cleanUrl = (val, max = 512) => {
	const s = String(val || "")
		.trim()
		.replace(/\/+$/, "");
	if (!s || s.length > max) return null;
	try {
		const u = new URL(s);
		return ["http:", "https:"].includes(u.protocol) ? s : null;
	} catch {
		return null;
	}
};

// Дані, що посилаються на інтеграцію: видалення блокується.
// Токени не блокують — видаляються каскадно (FK ON DELETE CASCADE).
const DEPENDENTS = [
	["orders", "dep_orders"],
	["orders_abandoned_cart", "dep_carts"],
	["orders_abandoned_cart_events", "dep_events"],
	["products_external_links", "dep_links"],
	["products_reviews", "dep_reviews"],
];

/** Валідація тіла за реєстром платформ */
async function readBody(b) {
	const key = String(b.platform || "");
	const pl = platforms.get(key);
	if (!pl) return { error: "integ_srv.choose_platform" };

	const name = String(b.name || "")
		.trim()
		.slice(0, 255);
	if (!name) return { error: "integ_srv.need_name" };

	const f = pl.fields;

	// Префікс номерів замовлень сайту (порожньо — загальний ORD-)
	const order_prefix = String(b.order_prefix || "").trim();
	if (!/^[A-Za-z0-9_\-./#]{0,16}$/.test(order_prefix)) return { error: "integ_srv.bad_prefix" };

	let platform_version = null;
	if (pl.versions) {
		platform_version = pl.versions.includes(String(b.platform_version)) ? String(b.platform_version) : null;
		if (!platform_version) return { error: "integ_srv.choose_version" };
	}

	const base_url = f.base_url ? cleanUrl(b.base_url, 255) : null;
	if (f.base_url === "required" && !base_url) return { error: "integ_srv.need_url" };

	const callback_url = f.callback_url ? cleanUrl(b.callback_url) : null;
	if (f.callback_url === "required" && !callback_url) return { error: "integ_srv.need_callback" };

	let outbound_token = null;
	if (f.outbound_token) {
		const t = String(b.outbound_token || "").trim();
		if (t && !/^[A-Za-z0-9_-]{32,255}$/.test(t)) return { error: "integ_srv.bad_token" };
		outbound_token = t || null;
		if (f.outbound_token === "required" && !outbound_token) return { error: "integ_srv.gen_token" };
	}

	let default_status_id = null;
	if (f.default_status) {
		const id = parseInt(b.default_status_id, 10);
		if (id) {
			const [[st]] = await connection_pool.query(`SELECT id FROM \`${p}orders_status\` WHERE id = ? LIMIT 1`, [id]);
			if (!st) return { error: "integ_srv.bad_status" };
			default_status_id = id;
		}
		if (f.default_status === "required" && !default_status_id) return { error: "integ_srv.choose_status" };
	}

	// Вихідна синхронізація можлива лише за наявності endpoint
	const outOk = pl.caps.includes("orders") && !!callback_url;

	return {
		data: {
			name,
			order_prefix,
			platform: key,
			platform_version,
			base_url,
			callback_url,
			outbound_token,
			default_status_id,
			sync_orders_out: outOk && b.sync_orders_out ? 1 : 0,
			sync_status_out: outOk && b.sync_status_out ? 1 : 0,
			color_text: cleanColor(b.color_text, "#ffffff"),
			color_background: cleanColor(b.color_background, "#607d8b"),
			status: b.status === "disabled" ? "disabled" : "active",
			assortment_mode: pl.caps.includes("catalog") && b.assortment_mode === "selected" ? "selected" : "all",
			price_rule: pl.caps.includes("catalog") ? JSON.stringify(assortment.normRule(b.price_rule)) : null,
			stock_rule: pl.caps.includes("catalog") ? JSON.stringify(assortment.normStock(b.stock_rule)) : null,
			content_rule: pl.caps.includes("catalog") ? JSON.stringify(assortment.normContent(b.content_rule)) : null,
			// Куди слати листи про проблеми сайту (не відповідає, ключ, версія модуля, відхилені товари)
			alert_emails:
				String(b.alert_emails || "")
					.split(/[,;\s]+/)
					.map((s) => s.trim())
					.filter((s) => isEmail(s))
					.slice(0, 10)
					.join(", ") || null,
			// Що обов'язково для публікації на цей сайт — коди правил оцінки якості
			required_fields: pl.caps.includes("catalog") && Array.isArray(b.required_fields) ? JSON.stringify([...new Set(b.required_fields.filter((c) => REQUIRED_CODES.includes(c)))]) : null,
			note:
				String(b.note || "")
					.trim()
					.slice(0, 999) || null,
			// Від імені якої організації оформлюються замовлення з цього сайту
			id_organization: await require("../../../controllers/organizations/organizations").resolve(b.id_organization),
		},
	};
}

// ─── GET — сторінка ───────────────────────────────────────────────────────
// Довідники для форми інтеграції: склади, бренди й категорії (правила цін), мови контенту
async function formData() {
	const organizations = await require("../../../controllers/organizations/organizations").options().catch(() => []);
	// Продавані склади — для вибору "склади сайту"
	const [warehouses] = await connection_pool.query(`SELECT id, code, name FROM \`${p}products_warehouses\` WHERE deleted_at IS NULL AND status = 1 AND is_sellable = 1 ORDER BY sort_order, id`).catch(() => [[]]);
	// Бренди й категорії (основною мовою) — для умовних правил цін
	const [[lang]] = await connection_pool.query(`SELECT id FROM \`${p}products_languages\` WHERE status = 1 ORDER BY is_primary DESC, sort_order, id LIMIT 1`).catch(() => [[null]]);
	const idLang = lang ? lang.id : 1;
	const [priceBrands] = await connection_pool.query(`SELECT b.id, COALESCE(NULLIF(d.name, ''), CONCAT('#', b.id)) AS name FROM \`${p}products_brands\` b LEFT JOIN \`${p}products_brands_description\` d ON d.id_brand = b.id AND d.id_lang = ? WHERE b.deleted_at IS NULL ORDER BY name LIMIT 2000`, [idLang]).catch(() => [[]]);
	const [priceCategories] = await connection_pool
		.query(
			`SELECT c.id, GROUP_CONCAT(COALESCE(NULLIF(d.name, ''), CONCAT('#', pp.id_ancestor)) ORDER BY pp.depth DESC SEPARATOR ' › ') AS name
			   FROM \`${p}products_categories\` c
			   JOIN \`${p}products_categories_path\` pp ON pp.id_category = c.id
			   LEFT JOIN \`${p}products_categories_description\` d ON d.id_category = pp.id_ancestor AND d.id_lang = ?
			  GROUP BY c.id ORDER BY name LIMIT 3000`,
			[idLang]
		)
		.catch(() => [[]]);
	return { organizations, requiredCodes: REQUIRED_CODES, priceBrands, priceCategories, warehouses };
}

const contentLanguages = () =>
	connection_pool
		.query(`SELECT code, LOWER(code) AS iso FROM \`${p}products_languages\` WHERE status = 1 ORDER BY is_primary DESC, sort_order, id`)
		.then(([r]) => r)
		.catch(() => []);

const forbiddenPage = (res) => res.status(403).render("pages/error/404", { message: res.req.__("common.no_access"), error: { status: 403 } });

// Список інтеграцій
router.get("/settings/integrations/", auth.isAuthenticated, async (req, res) => {
	if (!can(req, "edit")) return forbiddenPage(res);
	res.render("pages/settings/integrations/index", {
		contentLanguages: await contentLanguages(),
		i18n: req,
		user: req.user,
		header: { navbar: "settings", subnavbar: "integrations" },
		platforms: platforms.publicList(),
	});
});

// Сторінка інтеграції: нова (/new/) або редагування (/:id/)
router.get(["/settings/integrations/new/", "/settings/integrations/:id/"], auth.isAuthenticated, async (req, res, next) => {
	if (req.params.id && !/^\d+$/.test(req.params.id)) return next();
	if (!can(req, "edit")) return forbiddenPage(res);
	try {
		const id = req.params.id ? parseInt(req.params.id, 10) : null;
		if (id) {
			const [[row]] = await connection_pool.query(`SELECT id FROM \`${p}settings_integrations\` WHERE id = ?`, [id]);
			if (!row) return next();
		}
		res.render("pages/settings/integrations/edit", {
			...(await formData()),
			contentLanguages: await contentLanguages(),
			id,
			i18n: req,
			user: req.user,
			header: { navbar: "settings", subnavbar: "integrations" },
			platforms: platforms.publicList(),
		});
	} catch (e) {
		next(e);
	}
});

// ─── POST — список (outbound_token не віддаємо) ───────────────────────────
router.post("/api/settings/integrations/list/", auth.isAuthenticated, validate(vr.empty), async (req, res) => {
	try {
		const [rows] = await connection_pool.query(
			`SELECT i.id, i.name, i.platform, i.platform_version, i.base_url, i.callback_url,
			        i.outbound_token IS NOT NULL AS has_outbound_token,
			        i.sync_orders_out, i.sync_status_out, i.color_text, i.color_background,
			        i.status, i.note, i.date_add, i.date_edit, i.health_state, i.health_message, i.health_version, i.health_at,
			        i.prune_blocked, i.recon_missing, i.recon_extra, i.recon_modified, i.recon_unlinked, i.recon_at,
			        (SELECT COUNT(*) FROM \`${p}settings_integrations_tokens\` t
			          WHERE t.id_integration = i.id AND t.revoked_at IS NULL) AS tokens_count
			   FROM \`${p}settings_integrations\` i
			  ORDER BY i.id DESC`
		);
		return res.status(200).json(
			rows.map((r) => ({
				...r,
				has_outbound_token: !!Number(r.has_outbound_token),
				date_add: formatDate(r.date_add),
				date_edit: formatDate(r.date_edit),
				health_at: r.health_at ? formatDate(r.health_at) : null,
			}))
		);
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	}
});

// ─── POST — деталі (для форми) ────────────────────────────────────────────
router.post("/api/settings/integrations/get/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt(req.body.id, 10);
	if (!id) return res.status(400).json({ message: req.__("common.error.s400") });
	try {
		const [[i]] = await connection_pool.query(
			`SELECT id, name, order_prefix, platform, platform_version, default_status_id, base_url, callback_url, outbound_token,
			        sync_orders_out, sync_status_out, color_text, color_background, status, assortment_mode, price_rule, stock_rule, content_rule, required_fields, alert_emails, note, id_organization
			   FROM \`${p}settings_integrations\` WHERE id = ? LIMIT 1`,
			[id]
		);
		if (!i) return res.status(404).json({ message: req.__("integ_srv.not_found") });
		i.notify = await ordersNotify.load(id, req.user.id_lang);
		i.price_rule = assortment.normRule(i.price_rule);
		i.stock_rule = assortment.normStock(i.stock_rule);
		i.content_rule = assortment.normContent(i.content_rule);
		try {
			i.required_fields = i.required_fields ? (typeof i.required_fields === "string" ? JSON.parse(i.required_fields) : i.required_fields) : [];
		} catch (e) {
			i.required_fields = [];
		}
		// Денна квота запитів від сайту (0 = без обмежень) і використання за сьогодні
		Object.assign(i, (await quotas.forList("integration", [Number(i.id)])).get(Number(i.id)) || {});
		return res.status(200).json(i);
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	}
});

// ─── POST — додавання ─────────────────────────────────────────────────────
router.post("/api/settings/integrations/add/", auth.isAuthenticated, need("edit"), validate(vr.save), quotas.guard("integrations"), async (req, res) => {
	try {
		const r = await readBody(req.body || {});
		if (r.error) return res.status(400).json({ message: String(r.error).startsWith("integ_srv.") ? req.__(r.error) : r.error });
		const d = r.data;
		const [ins] = await connection_pool.query(
			`INSERT INTO \`${p}settings_integrations\`
			   (name, order_prefix, platform, platform_version, default_status_id, base_url, callback_url, outbound_token,
			    sync_orders_out, sync_status_out, color_text, color_background, status, assortment_mode, price_rule, stock_rule, content_rule, required_fields, alert_emails, note, id_organization, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
			[d.name, d.order_prefix, d.platform, d.platform_version, d.default_status_id, d.base_url, d.callback_url, d.outbound_token, d.sync_orders_out, d.sync_status_out, d.color_text, d.color_background, d.status, d.assortment_mode, d.price_rule, d.stock_rule, d.content_rule, d.required_fields, d.alert_emails, d.note, d.id_organization]
		);
		if (req.body.notify) await ordersNotify.save(connection_pool, ins.insertId, req.body.notify);
		if (req.body.quota_day !== undefined) await quotas.setLimit("integration", ins.insertId, req.body.quota_day);
		return res.status(200).json({ status: "success", id: ins.insertId });
	} catch (error) {
		if (error.i18n) return res.status(400).json({ message: req.__(error.message) });
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	}
});

// ─── POST — оновлення ─────────────────────────────────────────────────────
router.post("/api/settings/integrations/update/", auth.isAuthenticated, need("edit"), validate(vr.save), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ message: req.__("common.error.s400") });
	try {
		const [[cur]] = await connection_pool.query(`SELECT id FROM \`${p}settings_integrations\` WHERE id = ? LIMIT 1`, [id]);
		if (!cur) return res.status(404).json({ message: req.__("integ_srv.not_found") });

		const r = await readBody(req.body || {});
		if (r.error) return res.status(400).json({ message: String(r.error).startsWith("integ_srv.") ? req.__(r.error) : r.error });
		const d = r.data;

		await connection_pool.query(
			`UPDATE \`${p}settings_integrations\`
			    SET name = ?, order_prefix = ?, platform = ?, platform_version = ?, default_status_id = ?, base_url = ?, callback_url = ?,
			        outbound_token = ?, sync_orders_out = ?, sync_status_out = ?, color_text = ?, color_background = ?,
					status = ?, assortment_mode = ?, price_rule = ?, stock_rule = ?, content_rule = ?, required_fields = ?, alert_emails = ?, note = ?, id_organization = ?, date_edit = NOW(),
			        sync_full_at = NOW()
			  WHERE id = ?`,
			[d.name, d.order_prefix, d.platform, d.platform_version, d.default_status_id, d.base_url, d.callback_url, d.outbound_token, d.sync_orders_out, d.sync_status_out, d.color_text, d.color_background, d.status, d.assortment_mode, d.price_rule, d.stock_rule, d.content_rule, d.required_fields, d.alert_emails, d.note, d.id_organization, id]
		);
		if (req.body.notify) await ordersNotify.save(connection_pool, id, req.body.notify);
		if (req.body.quota_day !== undefined) await quotas.setLimit("integration", id, req.body.quota_day);
		return res.status(200).json({ status: "success" });
	} catch (error) {
		if (error.i18n) return res.status(400).json({ message: req.__(error.message) });
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	}
});

// ─── POST — тест Telegram-сповіщень сайту (значення з форми мають пріоритет над збереженими) ───
router.post("/api/settings/integrations/notify/test/", auth.isAuthenticated, need("edit"), validate(vr.notifyTest), async (req, res) => {
	try {
		const r = await ordersNotify.testTelegram(parseInt((req.body || {}).id, 10) || null, (req.body || {}).notify || {});
		return res.status(r.ok ? 200 : 400).json(r.ok ? { ok: true, message: req.__("orders.integrations.notify.test_ok", { bot: r.bot || "" }) } : { message: String(r.error).startsWith("orders.") ? req.__(r.error) : r.error });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	}
});

// ─── POST — видалення ─────────────────────────────────────────────────────
router.post("/api/settings/integrations/delete/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ message: req.__("common.error.s400") });

	const conn = await connection_pool.getConnection();
	try {
		const [[cur]] = await conn.query(`SELECT id FROM \`${p}settings_integrations\` WHERE id = ? LIMIT 1`, [id]);
		if (!cur) return res.status(404).json({ message: req.__("integ_srv.not_found") });

		const blocked = [];
		for (const [table, label] of DEPENDENTS) {
			const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${p}${table}\` WHERE id_integration = ?`, [id]);
			if (Number(n) > 0) blocked.push(`${req.__("integ_srv." + label)} (${n})`);
		}
		if (blocked.length) {
			return res.status(409).json({
				status: "blocked",
				message: req.__("integ_srv.blocked", { list: blocked.join(", ") }),
			});
		}

		await conn.beginTransaction();
		await conn.query(`DELETE FROM \`${p}orders_status_map\` WHERE id_integration = ?`, [id]);
		await conn.query(`DELETE FROM \`${p}products_sync_settings\` WHERE id_integration = ?`, [id]);
		await conn.query(`DELETE FROM \`${p}products_sync_log\` WHERE id_integration = ?`, [id]);
		await conn.query(`DELETE FROM \`${p}products_reviews_sync\` WHERE id_integration = ?`, [id]);
		await conn.query(`DELETE FROM \`${p}settings_integrations\` WHERE id = ?`, [id]); // токени — каскадом
		await conn.commit();

		return res.status(200).json({ status: "success", message: req.__("integ_srv.deleted") });
	} catch (error) {
		await conn.rollback().catch(() => {});
		logging.error(error);
		return res.status(500).json({ message: req.__("common.server_error") });
	} finally {
		conn.release();
	}
});

// ─── АСОРТИМЕНТ: що з каталогу йде на кожен сайт ─────────────────────────
// Права беруться з розділу, звідки редагують: товар — products.list, категорія — products.categories
const ASSORT_SLUG = { product: "products.list", category: "products.categories" };

router.post("/api/settings/integrations/assortment/get/", auth.isAuthenticated, validate(vr.assortmentGet), async (req, res) => {
	const b = req.body || {};
	const slug = pick(ASSORT_SLUG, b.entity);
	const id = parseInt(b.id, 10);
	if (!slug || !id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, slug, "view")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		return res.json({ ok: true, rows: await assortment.forEntity(b.entity, id) });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

router.post("/api/settings/integrations/assortment/integrations/", auth.isAuthenticated, validate(vr.empty), async (req, res) => {
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "view")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		const rows = await assortment.catalogIntegrations();
		return res.json({ ok: true, rows: rows.map((r) => ({ id: r.id, name: r.name, active: r.status === "active", assortment_mode: r.assortment_mode })) });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ ok: false, message: req.__("common.server_error") });
	}
});

router.post("/api/settings/integrations/assortment/counts/", auth.isAuthenticated, validate(vr.empty), async (req, res) => {
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "view") && !can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		// Останній обмін каталогу по кожному сайту — для колонки "Синхронізація"
		const [last] = await connection_pool.query(
			`SELECT g.id_integration, g.action, g.date_add, g.errors, g.message
			   FROM \`${p}products_sync_log\` g
			   JOIN (SELECT id_integration, MAX(id) AS id FROM \`${p}products_sync_log\` GROUP BY id_integration) m ON m.id = g.id`
		);
		const sync = Object.fromEntries(last.map((r) => [r.id_integration, { action: r.action, at: r.date_add, errors: Number(r.errors) || 0, message: r.message }]));
		return res.json({ ok: true, ...(await assortment.counts()), sync });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ ok: false, message: req.__("common.server_error") });
	}
});

// ─── Категорії сайту: дерево сайту, режим, відповідність ─────────────────
router.post("/api/settings/integrations/categories/get/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		return res.json({ ok: true, ...(await assortment.categoriesGet(id, req.user.id_lang)) });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

// Дерево сайту для картки товару: категорії сайту саме для товару (право редагувати товари)
router.post("/api/settings/integrations/categories/site/", auth.isAuthenticated, validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		return res.json({ ok: true, ...(await assortment.categoriesSite(id)) });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

router.post("/api/settings/integrations/categories/tree/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		const tree = await assortment.categoriesPullTree(id);
		return res.json({ ok: true, tree, tree_at: new Date() });
	} catch (error) {
		// Модуль сайту не відповів або не знає categories.list (старіший за потрібну версію)
		return res.status(502).json({ ok: false, message: String(error.message || error), code: "site" });
	}
});

router.post("/api/settings/integrations/categories/save/", auth.isAuthenticated, need("edit"), validate(vr.categoriesSave), async (req, res) => {
	const b = req.body || {};
	const id = parseInt(b.id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		return res.json({ ok: true, ...(await assortment.categoriesSave(id, b, req.user.userId || req.user.id)) });
	} catch (error) {
		if (error.code === "module_old") return res.status(409).json({ ok: false, code: "module_old", min: assortment.SITE_CATEGORIES_MIN });
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

// Захист від масового зникнення: підтвердити прибирання — наступний повний обмін прибере "відсутні" без межі
router.post("/api/settings/integrations/prune/confirm/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		await connection_pool.query(`UPDATE \`${p}settings_integrations\` SET prune_confirm = 1, sync_full_at = NOW() WHERE id = ?`, [id]);
		return res.json({ ok: true });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ ok: false, message: req.__("common.server_error") });
	}
});

// Прибрати на сайті зв'язки товарів, яких система на цей сайт не передає (товари на сайті не змінюються)
router.post("/api/settings/integrations/unlink-extra/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		const r = await require("../../../controllers/catalog/products/sync-products").unlinkExtra(id);
		return res.json({ ok: true, ...r });
	} catch (error) {
		logging.error(error);
		return res.status(error.status || 502).json({ ok: false, message: error.status === 404 ? req.__("integ_srv.not_found") : req.__("orders.integrations.health.unlink_failed") });
	}
});

// Стан сайту: перевірити зараз
router.post("/api/settings/integrations/health/check/", auth.isAuthenticated, need("edit"), validate(vr.byId), async (req, res) => {
	const id = parseInt((req.body || {}).id, 10);
	if (!id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	try {
		const [[integ]] = await connection_pool.query(`SELECT id, name, platform, alert_emails FROM \`${p}settings_integrations\` WHERE id = ?`, [id]);
		if (!integ) return res.status(404).json({ ok: false, message: req.__("integ_srv.not_found") });
		const r = await require("../../../controllers/catalog/products/alerts").checkSite(integ);
		return res.json({ ok: true, state: r.problem || "ok", message: r.message, version: r.version });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ ok: false, message: req.__("common.server_error") });
	}
});

// Черга помилок: товари, які сайт не прийняв
router.post("/api/settings/integrations/assortment/errors/", auth.isAuthenticated, validate(vr.errors), async (req, res) => {
	const idIntegration = parseInt((req.body || {}).id_integration, 10);
	if (!idIntegration) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "view") && !can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		return res.json({ ok: true, rows: await assortment.errorsList(idIntegration, req.user.id_lang), max: assortment.MAX_ATTEMPTS });
	} catch (error) {
		logging.error(error);
		return res.status(500).json({ ok: false, message: req.__("common.server_error") });
	}
});

// "Спробувати знову": ids — вибрані товари, порожньо — усі; обмін стартує одразу
router.post("/api/settings/integrations/assortment/retry/", auth.isAuthenticated, validate(vr.retry), async (req, res) => {
	const b = req.body || {};
	const idIntegration = parseInt(b.id_integration, 10);
	if (!idIntegration) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "edit") && !can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		const n = await assortment.retryNow(idIntegration, Array.isArray(b.ids) ? b.ids : []);
		const result = require("./sync-trigger").startJobs(idIntegration, ["products"], { trigger: "retry", idUser: req.user.userId || req.user.id });
		return res.json({ ok: true, queued: n, status: result.products ? result.products.status : "not_supported" });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

// Значення товару для сайту: ціна, назва мовами
router.post("/api/settings/integrations/assortment/overrides/", auth.isAuthenticated, validate(vr.overrides), async (req, res) => {
	const b = req.body || {};
	const idIntegration = parseInt(b.id_integration, 10);
	const id = parseInt(b.id, 10);
	if (!idIntegration || !id) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, ASSORT_SLUG.product, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		const overrides = await assortment.setOverrides(idIntegration, id, b.overrides, req.user.userId || req.user.id);
		return res.json({ ok: true, overrides });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

router.post("/api/settings/integrations/assortment/set/", auth.isAuthenticated, validate(vr.set), async (req, res) => {
	const b = req.body || {};
	const slug = pick(ASSORT_SLUG, b.entity);
	const idIntegration = parseInt(b.id_integration, 10);
	if (!slug || !idIntegration) return res.status(400).json({ ok: false, message: req.__("common.error.s400") });
	if (!auth.hasPermission(req, slug, "edit")) return res.status(403).json({ ok: false, message: req.__("common.no_access") });
	try {
		const mode = b.mode === "include" || b.mode === "exclude" ? b.mode : null;
		const r = await assortment.set(b.entity, Array.isArray(b.ids) ? b.ids : [b.id], idIntegration, mode, req.user.userId || req.user.id);
		return res.json({ ok: true, ...r });
	} catch (error) {
		if (!error.status) logging.error(error);
		return res.status(error.status || 500).json({ ok: false, message: error.status ? error.message : req.__("common.server_error") });
	}
});

module.exports = router;
