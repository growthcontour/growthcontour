"use strict";
/**
 * Підтримка: звернення клієнтів. Права й видимість — controllers/support/access.js (підключено нижче).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/support/routes");
const logging = require("../../logging/logging");
const access = require("../../controllers/support/access");
const tickets = require("../../controllers/support/tickets");

access.ensurePages();
router.use(access.guard);

const ctxOf = (req) => ({ idUser: req.user.userId || req.user.id });
const idOf = (req) => parseInt(req.params.id, 10);
const handle = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("common.server_error") });
	}
};
const page = (view, data) => async (req, res) => {
	try {
		res.render("pages/support/" + view, { i18n: req, user: req.user, header: { navbar: "support" }, ...(await data(req)) });
	} catch (e) {
		if (e.status === 404) return res.status(404).render("pages/error/404", { i18n: req, status: 404 });
		logging.error(e);
		res.status(500).render("pages/error/404", { i18n: req, status: 500 });
	}
};
const L = (req) => ({
	statuses: tickets.STATUSES,
	priorities: tickets.PRIORITIES,
	sla: tickets.slaHours(),
	canAdd: auth.hasPermission(req, "support", "add"),
	canEdit: auth.hasPermission(req, "support", "edit"),
	canDelete: auth.hasPermission(req, "support", "delete"),
	me: req.user.userId || req.user.id,
});

router.get("/support/", auth.isAuthenticated, page("index", async (req) => L(req)));
router.get("/support/:id/", auth.isAuthenticated, validate(vr.id), page("view", async (req) => ({ ...L(req), ticket: await tickets.get(idOf(req)) })));

router.post("/api/support/tickets/list/", auth.isAuthenticated, validate(vr.list), handle((req) => tickets.list(req.body || {}, access.scope(req, "t"), ctxOf(req))));
router.post("/api/support/tickets/create/", auth.isAuthenticated, validate(vr.create), handle((req) => tickets.create(req.body || {}, ctxOf(req))));
router.post("/api/support/tickets/:id/comments/", auth.isAuthenticated, validate(vr.id), handle(async (req) => ({ ok: true, rows: await tickets.comments(idOf(req)) })));
router.post("/api/support/tickets/:id/update/", auth.isAuthenticated, validate(vr.update), handle((req) => tickets.update(idOf(req), req.body || {}, ctxOf(req))));
router.post("/api/support/tickets/:id/comment/", auth.isAuthenticated, validate(vr.comment), handle((req) => tickets.comment(idOf(req), req.body || {}, ctxOf(req))));
router.post("/api/support/tickets/:id/delete/", auth.isAuthenticated, validate(vr.id), handle((req) => tickets.remove(idOf(req))));
router.post("/api/support/users/", auth.isAuthenticated, validate(vr.users), handle(async (req) => ({ ok: true, rows: await tickets.users((req.body || {}).q) })));

module.exports = router;
