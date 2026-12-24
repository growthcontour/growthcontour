"use strict";

/**
 * Облік → Робочий стіл бухгалтера (controllers/accounting/desk.js).
 *   /finance/ (?org= — одна організація) — що потребує уваги, строки, закриття місяців, гроші
 *   POST /api/finance/desk/ | signals/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/desk");
const desk = require("../../controllers/accounting/desk");

const run = (fn) => async (req, res) => {
	try {
		if (!desk.allowed(req)) return res.status(403).json({ ok: false, message: req.__("desk.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[desk]", e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "desk.e.server", e.vars || {}) });
	}
};

router.get("/finance/", auth.isAuthenticated, async (req, res, next) => {
	try {
		if (!desk.allowed(req)) return res.status(403).render("pages/error/404", { message: req.__("desk.e.forbidden"), error: { status: 403 } });
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		res.render("pages/accounting/desk", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			organizations: orgs.map((o) => ({ id: Number(o.id), name: o.name_short })),
			org: orgs.some((o) => Number(o.id) === Number(req.query.org)) ? Number(req.query.org) : null,
			steps: require("../../controllers/accounting/closing").STEPS,
			days: desk.DAYS,
		});
	} catch (e) {
		next(e);
	}
});
router.post("/api/finance/desk/", auth.isAuthenticated, validate(vr.desk), run((req, b) => desk.get(req, b)));
router.post("/api/finance/desk/signals/", auth.isAuthenticated, validate(vr.signals), run((req, b) => desk.signals(req, b)));

module.exports = router;
