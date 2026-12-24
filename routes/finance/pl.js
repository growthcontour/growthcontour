"use strict";

/**
 * Фінанси → Прибутки і збитки (controllers/finance/pl.js).
 *   /finance/pl/                 — управлінський P&L: періоди або розріз (організація, канал, менеджер, відділ, угода, проєкт)
 *   POST /api/finance/pl/report/ | detail/ | settings/ | settings/save/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/pl");
const pl = require("../../controllers/finance/pl");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "finance.pl", action);
const handle = (action, fn) => async (req, res) => {
	try {
		await pl.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("pl.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "pl.e.server", e.vars || {}) });
	}
};

router.get("/finance/pl/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await pl.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("pl.e.forbidden"), error: { status: 403 } });
		const t = pl.today();
		res.render("pages/finance/pl", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, edit: can(req, "edit") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			base: await require("../../controllers/orders/currency").getBase(),
			today: t,
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/pl/report/", auth.isAuthenticated, validate(vr.report), handle("view", (req) => pl.report(req, req.body)));
router.post("/api/finance/pl/detail/", auth.isAuthenticated, validate(vr.detail), handle("view", (req) => pl.detail(req, req.body)));
router.post("/api/finance/pl/settings/", auth.isAuthenticated, handle("edit", async (req) => ({ settings: await pl.getSettings(), items: await pl.itemModes(req.getLocale()) })));
router.post(
	"/api/finance/pl/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	handle("edit", async (req) => {
		const s = await pl.saveSettings(req.body, req.user.userId || req.user.id);
		audit.log(req, { action: "update", module: "finance", entity: "pl_settings", count: 1 });
		return { settings: s };
	})
);

module.exports = router;
