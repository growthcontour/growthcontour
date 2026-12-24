"use strict";

/**
 * Облік → Групи обліку номенклатури (controllers/accounting/item-groups.js). Право accounting.charts.
 *   /finance/item-groups/ — групи: рахунки запасів, собівартості й доходу за планами, призначені категорії й товари
 *   POST /api/finance/item-groups/ | save/ | delete/ | search/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/item-groups");
const ig = require("../../controllers/accounting/item-groups");
const charts = require("../../controllers/accounting/charts");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.charts", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await ig.ready();
		if (!can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("charts.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "charts.e.server", e.vars || {}) });
	}
};

router.get("/finance/item-groups/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await ig.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("charts.e.forbidden"), error: { status: 403 } });
		const list = (await charts.charts(lang(req))).rows.filter((c) => c.active);
		res.render("pages/accounting/item-groups", {
			i18n: req, user: req.user, header: { navbar: "finance" }, roles: ig.ROLES,
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			charts: list.map((c) => ({ id: c.id, name: c.name })),
		});
	} catch (e) {
		next(e);
	}
});
router.post("/api/finance/item-groups/", auth.isAuthenticated, run("view", () => ig.list()));
router.post("/api/finance/item-groups/search/", auth.isAuthenticated, validate(vr.search), run("view", (req, b) => ig.search(b.q, Number(req.user.id_lang) || 1)));
router.post("/api/finance/item-groups/save/", auth.isAuthenticated, validate(vr.save), run((req) => (req.body.id ? "edit" : "add"), async (req, b) => {
	const r = await ig.save(b);
	audit.log(req, { action: b.id ? "update" : "create", module: "accounting", entity: "item_group", id_entity: r.id, count: 1 });
	return r;
}));
router.post("/api/finance/item-groups/delete/", auth.isAuthenticated, validate(vr.byId), run("delete", async (req, b) => {
	const r = await ig.remove(b.id);
	audit.log(req, { action: "delete", module: "accounting", entity: "item_group", id_entity: b.id, count: 1 });
	return r;
}));

module.exports = router;
