"use strict";

/**
 * Облік → Плани рахунків (controllers/accounting/charts.js).
 *   /finance/charts/                    — плани, рахунки, виміри, кореспонденції
 *   POST /api/finance/charts/ | install/ | save/ | delete/
 *   POST /api/finance/charts/accounts/ | accounts/save/ | accounts/delete/
 *   POST /api/finance/charts/correspondences/save/ | correspondences/delete/
 *   POST /api/finance/charts/dimensions/ | dimensions/save/ | dimensions/delete/ | dimensions/values/ | dimensions/values/save/ | dimensions/values/delete/ | dimensions/search/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/charts");
const ch = require("../../controllers/accounting/charts");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.charts", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await ch.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("charts.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "charts.e.server", e.vars || {}) });
	}
};
const addOrEdit = (req) => (req.body.id ? "edit" : "add");
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};

router.get("/finance/charts/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await ch.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("charts.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/charts", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			types: ch.TYPES,
			kinds: ch.KINDS,
			maxDims: ch.MAX_DIMS,
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/charts/", auth.isAuthenticated, validate(vr.empty), run("view", (req) => ch.charts(lang(req))));
router.post(
	"/api/finance/charts/install/",
	auth.isAuthenticated,
	validate(vr.install),
	run("add", async (req) => {
		const r = await ch.install(req.body.code, lang(req));
		log(req, "create", "accounting_chart", r.id, { template: req.body.code, accounts: r.accounts });
		return r;
	})
);
router.post(
	"/api/finance/charts/save/",
	auth.isAuthenticated,
	validate(vr.chart),
	run(addOrEdit, async (req) => {
		const r = await ch.saveChart(Number(req.body.id) || 0, { ...req.body, lang: lang(req) });
		log(req, req.body.id ? "update" : "create", "accounting_chart", r.id);
		return r;
	})
);
router.post(
	"/api/finance/charts/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await ch.removeChart(req.body.id);
		log(req, "delete", "accounting_chart", req.body.id);
		return r;
	})
);

router.post("/api/finance/charts/accounts/", auth.isAuthenticated, validate(vr.accounts), run("view", (req) => ch.accounts(req.body.id_chart, lang(req))));
router.post(
	"/api/finance/charts/accounts/save/",
	auth.isAuthenticated,
	validate(vr.account),
	run(addOrEdit, async (req) => {
		const r = await ch.saveAccount(Number(req.body.id) || 0, req.body, lang(req));
		log(req, req.body.id ? "update" : "create", "accounting_account", r.id, { code: req.body.code });
		return r;
	})
);
router.post(
	"/api/finance/charts/accounts/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await ch.removeAccount(req.body.id);
		log(req, "delete", "accounting_account", req.body.id);
		return r;
	})
);

router.post("/api/finance/charts/correspondences/save/", auth.isAuthenticated, validate(vr.correspondence), run("edit", (req) => ch.saveCorrespondence(req.body)));
router.post("/api/finance/charts/correspondences/delete/", auth.isAuthenticated, validate(vr.byId), run("edit", (req) => ch.removeCorrespondence(req.body.id)));

router.post("/api/finance/charts/dimensions/", auth.isAuthenticated, validate(vr.empty), run("view", async (req) => ({ rows: await ch.dimTypes(lang(req), (k) => req.__(k)) })));
router.post("/api/finance/charts/dimensions/save/", auth.isAuthenticated, validate(vr.dimType), run(addOrEdit, (req) => ch.saveDimType(Number(req.body.id) || 0, req.body)));
router.post("/api/finance/charts/dimensions/delete/", auth.isAuthenticated, validate(vr.byId), run("delete", (req) => ch.removeDimType(req.body.id)));
router.post("/api/finance/charts/dimensions/values/", auth.isAuthenticated, validate(vr.dimValues), run("view", (req) => ch.dimValues(req.body.id_type)));
router.post("/api/finance/charts/dimensions/values/save/", auth.isAuthenticated, validate(vr.dimValue), run("edit", (req) => ch.saveDimValue(req.body)));
router.post("/api/finance/charts/dimensions/values/delete/", auth.isAuthenticated, validate(vr.byId), run("edit", (req) => ch.removeDimValue(req.body.id)));
router.post("/api/finance/charts/dimensions/search/", auth.isAuthenticated, validate(vr.dimSearch), run("view", async (req) => ({ rows: await ch.search(req.body.type, req.body.q, lang(req)) })));

module.exports = router;
