"use strict";

/**
 * Фінанси → Платіжний календар (controllers/finance/calendar.js).
 *   /finance/calendar/          — календар: залишки наперед, надходження й платежі, касові розриви; планові платежі
 *   POST /api/finance/calendar/forecast/ | settings/save/
 *   POST /api/finance/calendar/plans/ | plans/save/ | plans/delete/ | plans/complete/ | plans/reopen/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/calendar");
const cal = require("../../controllers/finance/calendar");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "finance.calendar", action);
const handle = (action, fn) => async (req, res) => {
	try {
		await cal.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("calendar.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "calendar.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details) => {
	try {
		audit.log(req, { action, module: "finance", entity: "cashflow_plan", id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};

async function pageData(req) {
	const m = require("../../controllers/finance/money");
	const base = await require("../../controllers/orders/currency").getBase();
	const accounts = (await m.accounts(req, { activeOnly: true, withBalance: false })).filter((a) => a.type !== "imprest");
	return {
		i18n: req,
		user: req.user,
		header: { navbar: "finance" },
		perm: { view: can(req), add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete"), budgets: auth.hasPermission(req, "finance.budgets", "view") },
		organizations: await require("../../controllers/organizations/organizations").options(req),
		accounts: accounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency, id_organization: a.id_organization })),
		currencies: [...new Set([base, ...accounts.map((a) => a.currency)])],
		base,
		items: (await m.items({ activeOnly: true, lang: req.getLocale() })).filter((i) => i.code !== "transfer").map((i) => ({ id: i.id, name: i.name, direction: i.direction })),
		settings: await cal.getSettings(),
		today: cal.today(),
	};
}
const page = (view) => async (req, res, next) => {
	try {
		await cal.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("calendar.e.forbidden"), error: { status: 403 } });
		res.render(view, await pageData(req));
	} catch (e) {
		next(e);
	}
};
router.get("/finance/calendar/", auth.isAuthenticated, page("pages/finance/calendar"));
// Бюджет — окремий розділ; старе посилання лишається робочим

router.post("/api/finance/calendar/forecast/", auth.isAuthenticated, validate(vr.forecast), handle("view", (req) => cal.forecast(req, req.body)));
router.post(
	"/api/finance/calendar/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	handle("edit", async (req) => ({ settings: await cal.saveSettings(req.body, req.user.userId || req.user.id) }))
);

router.post("/api/finance/calendar/plans/", auth.isAuthenticated, validate(vr.plans), handle("view", (req) => cal.plans(req, req.body)));
router.post(
	"/api/finance/calendar/plans/save/",
	auth.isAuthenticated,
	validate(vr.plan),
	handle("add", async (req) => {
		const r = await cal.savePlan(req, Number(req.body.id) || 0, req.body);
		log(req, req.body.id ? "update" : "create", r.id);
		return r;
	})
);
router.post(
	"/api/finance/calendar/plans/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await cal.removePlan(req, req.body.id);
		log(req, "delete", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/calendar/plans/complete/",
	auth.isAuthenticated,
	validate(vr.occurrence),
	handle("edit", async (req) => {
		const r = await cal.completeOccurrence(req, req.body);
		log(req, req.body.mode === "post" ? "post" : "skip", req.body.id, { due_date: req.body.due_date, id_operation: r.id_operation });
		return r;
	})
);
router.post(
	"/api/finance/calendar/plans/reopen/",
	auth.isAuthenticated,
	validate(vr.occurrence),
	handle("edit", async (req) => {
		const r = await cal.reopenOccurrence(req, req.body);
		log(req, "reopen", req.body.id, { due_date: req.body.due_date });
		return r;
	})
);


module.exports = router;
