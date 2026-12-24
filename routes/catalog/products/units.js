"use strict";

/**
 * Каталог → Налаштування → Одиниці виміру (controllers/catalog/products/units.js).
 *   /catalog/settings/units/                                  — довідник одиниць
 *   POST /api/catalog/products/units/list/ | options/ | save/ | delete/ | national/ | product/ (одиниці товару: базова й альтернативні)
 * Право products.settings: view — перегляд; edit — зміна. Список для вибору (options) — також з правом products.list.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/catalog/products/units");
const audit = require("../../../controllers/common/audit");
const units = require("../../../controllers/catalog/products/units");
const languages = require("../../../controllers/catalog/products/languages");

const S = "products.settings";
const L = "products.list";
const can = (req, slug, action) => auth.hasPermission(req, slug, action);
const contentLang = async (req) => {
	const langs = await languages.active();
	const iso = typeof req.getLocale === "function" ? String(req.getLocale()).slice(0, 2) : "";
	const hit = langs.find((l) => String(l.iso).slice(0, 2) === iso);
	return hit ? hit.id : langs[0] ? langs[0].id : 1;
};
const handle = (check, fn) => async (req, res) => {
	try {
		if (!check(req)) return res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		const errors = Array.isArray(e.errors) ? e.errors.map((x) => ({ ...x, message: req.__(x.message, x.vars || {}) })) : undefined;
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(errors && errors.length ? errors[0].message : e.message, e.vars || {}) : req.__("catalog.common.server_error"), errors });
	}
};

router.get("/catalog/settings/units/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	try {
		await units.ready();
		res.render("pages/catalog/products/units", {
			i18n: req,
			user: req.user,
			header: { navbar: "catalog", subnavbar: "products_units" },
			perms: { edit: can(req, S, "edit") },
			languages: await languages.active(),
			countries: units.nationalCountries(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/catalog/products/units/list/", auth.isAuthenticated, validate(vr.empty), handle((req) => can(req, S, "view"), async () => {
	const rows = await units.all();
	const out = [];
	for (const u of rows) out.push({ ...u, usage: await units.usage(u.id) });
	return { rows: out };
}));
router.post("/api/catalog/products/units/options/", auth.isAuthenticated, validate(vr.empty), handle((req) => can(req, S, "view") || can(req, L, "view"), async (req) => ({ rows: await units.options(await contentLang(req)) })));
router.post(
	"/api/catalog/products/units/product/",
	auth.isAuthenticated,
	validate(vr.product),
	handle(
		(req) => can(req, S, "view") || can(req, L, "view") || can(req, "products.stock", "view"),
		async (req) => (await units.forProducts([req.body.id_product], await contentLang(req))).get(Number(req.body.id_product)) || { base: null, alt: [] }
	)
);
router.post("/api/catalog/products/units/national/", auth.isAuthenticated, validate(vr.national), handle((req) => can(req, S, "view"), (req) => units.nationalSearch(req.body.country, req.body.q)));
router.post(
	"/api/catalog/products/units/save/",
	auth.isAuthenticated,
	validate(vr.save),
	handle(
		(req) => can(req, S, "edit"),
		async (req) => {
			const r = await units.save(Number(req.body.id) || 0, req.body);
			audit.log(req, { action: req.body.id ? "update" : "create", module: "products", entity: "unit", id_entity: r.id, count: 1 });
			return r;
		}
	)
);
router.post(
	"/api/catalog/products/units/delete/",
	auth.isAuthenticated,
	validate(vr.id),
	handle(
		(req) => can(req, S, "edit"),
		async (req) => {
			const r = await units.remove(Number(req.body.id));
			audit.log(req, { action: "delete", module: "products", entity: "unit", id_entity: req.body.id, count: 1 });
			return r;
		}
	)
);

module.exports = router;
