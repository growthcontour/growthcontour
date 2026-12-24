"use strict";

/**
 * Погодження документів (controllers/approvals/approvals.js).
 *   /approvals/                — чекають мого рішення; подані мною; усі (право approvals)
 *   /settings/approvals/       — маршрути погодження (право settings.approvals)
 *   POST /api/approvals/list/ | state/ | submit/ | withdraw/ | decide/
 *   POST /api/approvals/routes/ | routes/save/ | routes/delete/
 * Список, стан, подання і рішення доступні кожному користувачу: хто може вирішувати, визначає маршрут документа.
 */
const express = require("express");
const router = express.Router();

const auth = require("../controllers/authorization/authorization");
const logging = require("../logging/logging");
const audit = require("../controllers/common/audit");
const { validate } = require("../validator/core");
const vr = require("../validator/approvals");
const ap = require("../controllers/approvals/approvals");

const SET = "settings.approvals";
const can = (req, slug, action = "view") => auth.hasPermission(req, slug, action);
const handle = (fn, need) => async (req, res) => {
	try {
		await ap.ready();
		if (need && !can(req, SET, need(req))) return res.status(403).json({ ok: false, message: req.__("approvals.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "approvals.e.server", e.vars || e.params || {}) });
	}
};
const log = (req, action, id, details) => audit.log(req, { action, module: "approvals", entity: "approval", id_entity: id || null, count: 1, details: details || {} });
const labels = (req) => ap.typeList().map((t) => ({ type: t.type, name: req.__(t.label), can_complete: t.can_complete, kinds: t.kinds.map((k) => ({ kind: k.kind, name: req.__(k.label) })) }));

router.get("/approvals/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await ap.ready();
		res.render("pages/approvals/index", { i18n: req, user: req.user, header: { navbar: "finance" }, perm: { all: ap.canViewAll(req), settings: can(req, SET) }, types: labels(req) });
	} catch (e) {
		next(e);
	}
});
router.get("/settings/approvals/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await ap.ready();
		if (!can(req, SET)) return res.status(403).render("pages/error/404", { message: req.__("approvals.e.forbidden"), error: { status: 403 } });
		res.render("pages/approvals/settings", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			perm: { add: can(req, SET, "add"), edit: can(req, SET, "edit"), delete: can(req, SET, "delete") },
			types: labels(req),
			users: await ap.people(),
			groups: await ap.groups(req.user.id_lang),
			organizations: await require("../controllers/organizations/organizations").options(req),
			currency: await require("../controllers/orders/currency").getBase(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/approvals/list/", auth.isAuthenticated, validate(vr.list), handle((req, b) => ap.list(req, b)));
router.post("/api/approvals/state/", auth.isAuthenticated, validate(vr.doc), handle((req, b) => ap.state(req, b.doc_type, b.id)));
router.post("/api/approvals/submit/", auth.isAuthenticated, validate(vr.doc), handle(async (req, b) => {
	const r = await ap.submit(req, b.doc_type, b.id, b.comment);
	log(req, "create", b.id, { doc_type: b.doc_type });
	return r;
}));
router.post("/api/approvals/withdraw/", auth.isAuthenticated, validate(vr.doc), handle(async (req, b) => {
	const r = await ap.withdraw(req, b.doc_type, b.id);
	log(req, "update", b.id, { doc_type: b.doc_type, withdrawn: true });
	return r;
}));
router.post("/api/approvals/decide/", auth.isAuthenticated, validate(vr.decide), handle(async (req, b) => {
	const r = await ap.decide(req, b);
	log(req, "update", b.id, { decision: b.decision });
	return { status: r.status, completed: r.completed, complete_message: r.complete_error ? req.__("approvals.w.complete_failed", { error: req.__(r.complete_error.message, r.complete_error.vars) }) : null };
}));

router.post("/api/approvals/routes/", auth.isAuthenticated, handle(async () => ({ rows: await ap.routes() }), () => "view"));
router.post("/api/approvals/routes/save/", auth.isAuthenticated, validate(vr.route), handle(async (req, b) => {
	const r = await ap.saveRoute(req, b);
	audit.log(req, { action: "settings_save", module: "approvals", entity: "approval_route", id_entity: r.id, count: 1 });
	return r;
}, (req) => (req.body && req.body.id ? "edit" : "add")));
router.post("/api/approvals/routes/delete/", auth.isAuthenticated, validate(vr.byId), handle(async (req, b) => {
	const r = await ap.removeRoute(b.id);
	audit.log(req, { action: "settings_delete", module: "approvals", entity: "approval_route", id_entity: b.id, count: 1 });
	return r;
}, () => "delete"));

module.exports = router;
