"use strict";

/**
 * Додаткові поля товару (controllers/fields/fields.js, сутність "product"):
 *   POST /api/catalog/products/:id/fields/       — поля зі значеннями мовою користувача (products.list view)
 *   POST /api/catalog/products/:id/fields/save/  — зберегти { values } (products.list edit); зміни — в історію товару
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/catalog/products/fields-routes");
const logging = require("../../../logging/logging");
const fields = require("../../../controllers/fields/fields");
const history = require("../../../controllers/catalog/products/history");

const SLUG = "products.list";
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, error: req.__("fields.e.forbidden") }));
const id = (v) => {
	const n = parseInt(v, 10);
	if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("Invalid id"), { status: 400 });
	return n;
};
const yesNo = (req) => [req.__("fields.yes"), req.__("fields.no")];
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: req.__(e.status ? e.message : "fields.e.server", e.params || {}) });
	}
};

router.post("/api/catalog/products/:id/fields/", auth.isAuthenticated, need("view"), validate(vr.productsIdFields), handle((req) => fields.forEntity("product", id(req.params.id), req.user.id_lang, yesNo(req), { req })));

router.post(
	"/api/catalog/products/:id/fields/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.idFieldsSave),
	handle(async (req) => {
		const idProduct = id(req.params.id);
		const changes = await fields.saveForEntity("product", idProduct, (req.body || {}).values, req.user.id_lang, yesNo(req), { req });
		// Історія товару: поле "cf.<назва>" — відкат таких змін пропускається (це не колонка товару)
		if (changes.length) await history.record("products", idProduct, { user: req.user.userId || req.user.id, source: "card", action: "update", changes: changes.map((c) => ({ field: "cf." + c.name, old: c.old, new: c.new })) });
		return { changed: changes.length, ...(await fields.forEntity("product", idProduct, req.user.id_lang, yesNo(req), { req })) };
	})
);

module.exports = router;
