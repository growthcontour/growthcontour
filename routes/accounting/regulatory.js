"use strict";

/**
 * Облік → Нормативні зміни (controllers/accounting/regulatory.js).
 *   /finance/regulatory/ (?id= — відкрити зміну) — реєстр змін, перевірка параметрів, календар значень
 *   POST /api/finance/regulatory/ | get/ | save/ | delete/ | check/ | status/ | publish/ | reviews/ | reviews/save/ | timeline/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/regulatory");
const rg = require("../../controllers/accounting/regulatory");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.params", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await rg.ready();
		if (!can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("regparams.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[regulatory]", e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "regparams.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details, entity = "regulatory_change") => audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
const post = (path, schema, action, fn) => router.post(`/api/finance/regulatory/${path}`, auth.isAuthenticated, validate(schema), run(action, fn));

router.get("/finance/regulatory/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await rg.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("regparams.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/regulatory", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			statuses: rg.STATUSES,
			areas: Object.keys(rg.AREAS),
			people: await rg.people(),
		});
	} catch (e) {
		next(e);
	}
});

post("", vr.list, "view", (req, b) => rg.list(b, lang(req)));
post("get/", vr.byId, "view", (req, b) => rg.get(b.id, lang(req)));
post("save/", vr.save, (req) => (req.body && req.body.id ? "edit" : "add"), async (req, b) => {
	const r = await rg.save(req, b);
	log(req, b.id ? "update" : "create", r.id);
	return r;
});
post("delete/", vr.byId, "delete", async (req, b) => {
	const r = await rg.remove(b.id);
	log(req, "delete", b.id);
	return r;
});
post("check/", vr.byId, "edit", (req, b) => rg.runCheck(b.id));
const status = (to) => async (req, b) => {
	const r = await rg.setStatus(req, b.id, to || b.status, b.comment);
	log(req, "update", b.id, { status: r.status });
	return r;
};
// Публікація — окремий маршрут: вимагає права на дію "Погодження" (controllers/authorization/actions.js)
post("status/", vr.status, "edit", status(null));
post("publish/", vr.publish, "edit", status("published"));
post("reviews/", vr.reviews, "view", (req, b) => rg.reviews(b, lang(req)));
post("reviews/save/", vr.review, "edit", async (req, b) => {
	const r = await rg.review(req, b.ids, b.note);
	log(req, "review", null, { ids: b.ids.slice(0, 50) }, "regulatory_param");
	return r;
});
post("timeline/", vr.timeline, "view", (req, b) => rg.timeline(b, lang(req)));

module.exports = router;
