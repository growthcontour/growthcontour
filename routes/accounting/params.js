"use strict";

/**
 * Облік → Нормативні параметри (controllers/accounting/params.js).
 *   /finance/params/                      — довідник параметрів з датами дії і перевірка формул
 *   POST /api/finance/params/ | get/ | save/ | delete/ | values/save/ | values/delete/ | test/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/params");
const rp = require("../../controllers/accounting/params");
const formula = require("../../helpers/formula");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.params", action);
const handle = (action, fn) => async (req, res) => {
	try {
		await rp.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("regparams.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "regparams.e.server", e.vars || {}) });
	}
};
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");

router.get("/finance/params/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await rp.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("regparams.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/params", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			types: rp.TYPES,
			functions: formula.FUNCTIONS,
			today: new Date().toISOString().slice(0, 10),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/params/", auth.isAuthenticated, validate(vr.list), handle("view", (req) => rp.list(req.body, lang(req))));
router.post("/api/finance/params/get/", auth.isAuthenticated, validate(vr.byId), handle("view", (req) => rp.get(req.body.id)));
router.post(
	"/api/finance/params/save/",
	auth.isAuthenticated,
	validate(vr.save),
	(req, res, next) => handle(req.body.id ? "edit" : "add", async (r) => {
		const out = await rp.save(Number(r.body.id) || 0, r.body);
		log(r, r.body.id ? "update" : "create", "regulatory_param", out.id, { code: r.body.code });
		return out;
	})(req, res, next)
);
router.post(
	"/api/finance/params/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const out = await rp.remove(req.body.id);
		log(req, "delete", "regulatory_param", req.body.id);
		return out;
	})
);
router.post(
	"/api/finance/params/values/save/",
	auth.isAuthenticated,
	validate(vr.value),
	(req, res, next) => handle(req.body.id ? "edit" : "add", async (r) => {
		const out = await rp.saveValue(r.body, r.user.userId || r.user.id);
		log(r, r.body.id ? "update" : "create", "regulatory_param_value", r.body.id_param, { date_from: r.body.date_from, value: out.value });
		return out;
	})(req, res, next)
);
router.post(
	"/api/finance/params/values/delete/",
	auth.isAuthenticated,
	validate(vr.valueDelete),
	handle("delete", async (req) => {
		const out = await rp.removeValue(req.body.id_param, req.body.id);
		log(req, "delete", "regulatory_param_value", req.body.id_param, { id_value: req.body.id });
		return out;
	})
);
router.post("/api/finance/params/test/", auth.isAuthenticated, validate(vr.test), handle("view", async (req) => ({ test: await rp.test(req.body) })));

module.exports = router;
