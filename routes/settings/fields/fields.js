"use strict";

/**
 * Налаштування → Додаткові поля: поля замовлень, лідів, товарів, клієнтів, угод, договорів і проєктів (controllers/fields/fields.js).
 * Право settings.fields: view — бачити, add / edit / delete — відповідні дії.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/settings/fields");
const audit = require("../../../controllers/common/audit");
const fields = require("../../../controllers/fields/fields");
const types = require("../../../controllers/fields/types");

const SLUG = "settings.fields";
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, message: req.__("fields.e.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "fields.e.server", e.params || {}) });
	}
};
const b = (req) => req.body || {};
const entity = (req) => String(b(req).entity || "");
/** Частини записів, для яких можна обмежити поле: вид клієнта, воронка угоди */
async function scopes(req) {
	if (entity(req) === "client") return ["person", "organization", "group"].map((k) => ({ id: k, name: req.__("fields.kinds." + k) }));
	if (entity(req) !== "deal") return [];
	const [rows] = await pool.query(`SELECT p.id, COALESCE((SELECT l.name FROM \`${P}deals_pipeline_lang\` l WHERE l.id_pipeline = p.id ORDER BY l.id_lang = ? DESC, l.id_lang LIMIT 1), CONCAT('#', p.id)) AS name FROM \`${P}deals_pipeline\` p WHERE p.active = 1 ORDER BY p.sort_order`, [req.user.id_lang || 0]);
	return rows.map((r) => ({ id: String(r.id), name: r.name }));
}
/** Групи користувачів — для полів, які бачать або змінюють не всі */
async function groups(idLang) {
	const [rows] = await pool.query(`SELECT g.id, COALESCE((SELECT l.name FROM \`${P}users_groups_lang\` l WHERE l.id_group = g.id ORDER BY l.id_lang = ? DESC, l.id_lang LIMIT 1), CONCAT('#', g.id)) AS name FROM \`${P}users_groups\` g ORDER BY g.id`, [idLang || 0]);
	return rows.map((g) => ({ id: Number(g.id), name: g.name }));
}

router.get("/settings/fields/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await fields.ensureSchema();
		if (!auth.hasPermission(req, SLUG, "view")) return res.status(403).render("pages/error/404", { message: req.__("fields.e.forbidden"), error: { status: 403 } });
		res.render("pages/settings/fields/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			entities: Object.keys(fields.ENTITIES),
			types: fields.TYPES,
			targets: types.TARGETS,
			columnTypes: types.COLUMN_TYPES,
			barcodes: types.BARCODES,
			currency: await require("../../../controllers/orders/currency").getBase(),
			ops: require("../../../assets/js/custom-fields-rules").OPS,
			// Не "can": це ім'я зайняте функцією прав у шаблонах
			perm: { add: auth.hasPermission(req, SLUG, "add"), edit: auth.hasPermission(req, SLUG, "edit"), del: auth.hasPermission(req, SLUG, "delete") },
		});
	} catch (e) {
		next(e);
	}
});

router.post(
	"/api/settings/fields/data/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.settingsFieldsData),
	handle(async (req) => ({ fields: await fields.defsFull(entity(req)), usage: await fields.usage(entity(req)), languages: await fields.languages(), groups: await groups(req.user.id_lang), scopes: await scopes(req) }))
);

router.post(
	"/api/settings/fields/save/",
	auth.isAuthenticated,
	validate(vr.settingsFieldsSave),
	(req, res, next) => need(parseInt(b(req).id, 10) ? "edit" : "add")(req, res, next),
	handle(async (req) => {
		const r = await fields.saveDef(entity(req), b(req));
		audit.log(req, { action: parseInt(b(req).id, 10) ? "update" : "create", module: "settings", entity: "custom_field", id_entity: r.id, count: 1, details: { entity: entity(req), code: b(req).code } });
		return r;
	})
);

router.post(
	"/api/settings/fields/delete/",
	auth.isAuthenticated,
	need("delete"),
	validate(vr.settingsFieldsDelete),
	handle(async (req) => {
		const id = parseInt(b(req).id, 10) || 0;
		const r = await fields.deleteDef(entity(req), id);
		audit.log(req, { action: "delete", module: "settings", entity: "custom_field", id_entity: id, count: 1, details: { entity: entity(req) } });
		return r;
	})
);

router.post(
	"/api/settings/fields/reorder/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.settingsFieldsReorder),
	handle((req) => fields.reorder(entity(req), b(req).ids))
);

/* ─── Колонки "у списку" для таблиць замовлень, лідів і товарів ─── */

// Право перегляду списку й видимість записів (свої / всі) для кожної сутності
// Умова видимості клієнтів написана для alias "c"
const scopeC = (sc) => (sc ? { sql: sc.sql.replace(/\bc\./g, "t."), params: sc.params } : null);
const LIST = {
	order: { slug: "orders.list", table: "orders", scope: (req) => require("../../../controllers/orders/access").scope(req, "t") },
	lead: { slug: "leads.list", table: "leads", scope: (req) => require("../../../controllers/leads/access").scope(req, "t") },
	client: { slug: "clients.list", table: "clients", scope: (req) => scopeC(require("../../../controllers/clients/access").scope(req)) },
	deal: { slug: "deals", table: "deals", scope: (req) => require("../../../controllers/deals/access").scope(req, "t") },
	product: { slug: "products.list", table: "products", scope: () => null },
};
const pool = require("../../../config/database/connection_pool");
const P = require("../../../config/config").get("configDatabase").prefix;
const listOf = (req) => {
	const l = LIST[entity(req)];
	if (!l) throw Object.assign(new Error("fields.e.entity"), { status: 400 });
	if (!auth.hasPermission(req, l.slug, "view")) throw Object.assign(new Error("fields.e.forbidden"), { status: 403 });
	return l;
};
const yesNo = (req) => [req.__("fields.yes"), req.__("fields.no")];

// Поля з позначкою "у списку": { fields: [{ id, code, name, type }] }
router.post(
	"/api/fields/columns/",
	auth.isAuthenticated,
	validate(vr.fieldsColumns),
	handle(async (req) => {
		listOf(req);
		// all — усі увімкнені поля з варіантами й підписами (панель фільтра); інакше лише "у списку" (колонки)
		const all = !!b(req).all;
		const list = (await fields.defs(entity(req), req.user.id_lang, { req })).filter((f) => (all ? !f.restricted : f.show_in_list));
		const out = { fields: list.map((f) => ({ id: f.id, code: f.code, name: f.name, type: f.type, result: f.settings.result, target: f.settings.target, ...(all ? { options: f.options.filter((o) => o.active).map((o) => ({ id: o.id, name: o.name })) } : {}) })) };
		if (all) out.labels = Object.fromEntries(["title", "apply", "reset", "any", "set", "empty", "contains", "from", "to", "yes", "no", "search"].map((k) => [k, req.__("fields.filter." + k)]));
		return out;
	})
);

// Значення для рядків таблиці: { values: { id: { idField: текст } } } — лише видимі користувачу записи
router.post(
	"/api/fields/values/",
	auth.isAuthenticated,
	validate(vr.fieldsValues),
	handle(async (req) => {
		const l = listOf(req);
		let ids = (Array.isArray(b(req).ids) ? b(req).ids : []).map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 1000);
		if (!ids.length) return { values: {} };
		const sc = l.scope(req);
		if (sc && sc.sql) {
			const [rows] = await pool.query(`SELECT t.id FROM \`${P}${l.table}\` t WHERE t.id IN (?) AND ${sc.sql}`, [ids, ...(sc.params || [])]);
			ids = rows.map((r) => r.id);
		}
		const r = await fields.listValues(entity(req), ids, req.user.id_lang, yesNo(req), { req });
		return { values: r.values };
	})
);

module.exports = router;
