"use strict";

/**
 * Фінанси → Фіскальні чеки (controllers/finance/fiscal.js).
 *   /finance/fiscal/ (?tab=shifts | check | rules, ?org=)
 *   POST /api/finance/fiscal/registers/ | shifts/ | sync/ | check/ | payment/ | rules/ | rules/save/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/fiscal");
const fiscal = require("../../controllers/finance/fiscal");

const can = (req, action = "view") => auth.hasPermission(req, fiscal.PAGE, action);
const handle = (action, fn) => async (req, res) => {
	try {
		await fiscal.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("fiscal.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[fiscal]", e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "fiscal.e.server", e.vars || {}) });
	}
};
const log = (req, action, entity, id, details) => audit.log(req, { action, module: "finance", entity, id_entity: id || null, count: 1, details });

router.get("/finance/fiscal/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await fiscal.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("fiscal.e.forbidden"), error: { status: 403 } });
		const organizations = await require("../../controllers/organizations/organizations").options(req);
		const today = require("../../controllers/finance/settlements").today();
		res.render("pages/finance/fiscal", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			organizations,
			organization: (organizations.find((o) => Number(o.id) === Number(req.query.org)) || organizations.find((o) => Number(o.is_default)) || organizations[0] || {}).id || null,
			tab: ["shifts", "check", "rules"].includes(req.query.tab) ? req.query.tab : "shifts",
			perm: { add: can(req, "add"), edit: can(req, "edit") },
			providers: fiscal.hasProviders(),
			graceDays: String(fiscal.GRACE_DAYS),
			from: `${today.slice(0, 7)}-01`,
			to: today,
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/fiscal/registers/", auth.isAuthenticated, validate(vr.org), handle("view", (req, b) => fiscal.overview(req, b)));
router.post("/api/finance/fiscal/shifts/", auth.isAuthenticated, validate(vr.period), handle("view", (req, b) => fiscal.shifts(req, b)));
router.post("/api/finance/fiscal/check/", auth.isAuthenticated, validate(vr.period), handle("view", (req, b) => fiscal.reconcile(req, b)));
router.post("/api/finance/fiscal/sync/", auth.isAuthenticated, validate(vr.period), handle("edit", async (req, b) => {
	const r = await fiscal.sync(req, b);
	log(req, "sync", "fiscal_shifts", null, { from: b.from, to: b.to, shifts: r.shifts });
	return r;
}));
router.post("/api/finance/fiscal/payment/", auth.isAuthenticated, validate(vr.payment), handle("add", async (req, b) => {
	const r = await fiscal.createPayment(req, b);
	log(req, "create", "order_payment", b.id_order, { receipt: b.id_receipt, amount: r.amount });
	return r;
}));
router.post("/api/finance/fiscal/rules/", auth.isAuthenticated, validate(vr.org), handle("view", (req, b) => fiscal.rules(req, b.id_organization)));
router.post("/api/finance/fiscal/rules/save/", auth.isAuthenticated, validate(vr.rules), handle("edit", async (req, b) => {
	const r = await fiscal.saveRules(req, b);
	log(req, "update", "fiscal_rules", b.id_organization);
	return r;
}));

module.exports = router;
