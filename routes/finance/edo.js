"use strict";

/**
 * Фінанси → Електронні документи (controllers/documents/edo.js).
 *   /finance/edo/ (?tab=out | in | api, ?state=, ?q=)
 *   GET  /finance/edo/file/:id/:kind/       — original | archive (документ з підписами)
 *   POST /api/finance/edo/list/ | sync/ | company/
 *   POST /api/finance/edo/deliver/ | reject/ | remove/ | attach/ (готовий підпис .p7s)
 *   POST /api/finance/edo/session/ | session/check/ | sign/ — хмарний підпис
 *   POST /api/finance/edo/connections/ | connections/save/ | connections/delete/ — право finance.edo_api
 * Право finance.edo: view; add — надсилати (картка замовлення, угоди); edit — підписувати й відхиляти; delete — видаляти із сервісу.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/edo");
const edo = require("../../controllers/documents/edo");

const can = (req, action = "view", page = edo.PAGE) => auth.hasPermission(req, page, action);
/** Значення повідомлення може мати власний ключ локалі: спершу перекладається воно */
const say = (req) => (e) => {
	const vars = { ...(e.vars || {}) };
	for (const k of Object.keys(vars)) if (vars[k] && vars[k].key) vars[k] = req.__(vars[k].key, vars[k].vars || {});
	return req.__(e.status ? e.message : "edo.e.server", vars);
};
const handle = (action, fn, page) => async (req, res) => {
	try {
		await edo.ready();
		if (!can(req, action, page)) return res.status(403).json({ ok: false, message: req.__("edo.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[edo]", e);
		res.status(e.status || 500).json({ ok: false, message: say(req)(e) });
	}
};
const log = (req, action, entity, id, count = 1) => audit.log(req, { action, module: "finance", entity, id_entity: id || null, count });

router.get("/finance/edo/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await edo.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("edo.e.forbidden"), error: { status: 403 } });
		const api = can(req, "view", edo.PAGE_API);
		const tabs = ["out", "in", ...(api ? ["api"] : [])];
		const conns = await edo.connections(req);
		const q = req.query;
		res.render("pages/finance/edo", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			tabs,
			tab: tabs.includes(q.tab) ? q.tab : "out",
			states: edo.STATES,
			filter: { state: edo.STATES.includes(q.state) ? q.state : "", q: typeof q.q === "string" ? q.q.slice(0, 64) : "" },
			perm: { bill: can(req, "add", "finance.bills"), bills: can(req, "view", "finance.bills"), edit: can(req, "edit"), delete: can(req, "delete") },
			api: { view: api, add: can(req, "add", edo.PAGE_API), edit: can(req, "edit", edo.PAGE_API), delete: can(req, "delete", edo.PAGE_API) },
			providers: edo.providers().map((p) => ({ ...p, help: p.help ? req.__(p.help) : "", cloud_help: p.cloud_help ? req.__(p.cloud_help) : "", fields: p.fields.map((f) => ({ ...f, label: req.__(f.label) })) })),
			// Без ключів: чим підписувати документи підключення
			signing: conns.filter((c) => c.active && c.available).map((c) => ({ id: c.id, name: c.name, cloud: c.cloud, key: c.cloud_key })),
			today: require("../../controllers/finance/settlements").today(),
		});
	} catch (e) {
		next(e);
	}
});

router.get("/finance/edo/file/:id/:kind/", auth.isAuthenticated, validate(vr.file), async (req, res, next) => {
	try {
		await edo.ready();
		if (!can(req)) return res.status(403).type("text/plain").send(req.__("edo.e.forbidden"));
		const f = await edo.file(req, req.params.id, req.params.kind);
		res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" });
		res.attachment(f.name);
		res.type("application/octet-stream").send(f.buffer);
	} catch (e) {
		if (e.status) return res.status(e.status).type("text/plain").send(say(req)(e));
		next(e);
	}
});

router.post("/api/finance/edo/list/", auth.isAuthenticated, validate(vr.list), handle("view", (req, b) => edo.list(req, b)));
router.post("/api/finance/edo/sync/", auth.isAuthenticated, validate(vr.empty), handle("view", (req) => edo.syncNow(req)));
router.post("/api/finance/edo/company/", auth.isAuthenticated, validate(vr.company), handle("add", (req, b) => edo.company(req, b)));
const act = (action, name, fn) => handle(action, async (req, b) => {
	const r = await fn(req, b);
	log(req, name, "edo_document", r.id);
	return r;
});
router.post("/api/finance/edo/deliver/", auth.isAuthenticated, validate(vr.id), act("edit", "send", (req, b) => edo.deliver(req, b.id)));
router.post("/api/finance/edo/reject/", auth.isAuthenticated, validate(vr.reject), act("edit", "reject", (req, b) => edo.reject(req, b.id, b.reason)));
router.post("/api/finance/edo/remove/", auth.isAuthenticated, validate(vr.id), act("delete", "delete", (req, b) => edo.remove(req, b.id)));
router.post("/api/finance/edo/attach/", auth.isAuthenticated, validate(vr.attach), act("edit", "sign", (req, b) => edo.attach(req, b.id, b.signature)));

router.post("/api/finance/edo/session/", auth.isAuthenticated, validate(vr.session), handle("edit", (req, b) => edo.cloudOpen(req, b)));
router.post("/api/finance/edo/session/check/", auth.isAuthenticated, validate(vr.session), handle("edit", (req, b) => edo.cloudCheck(req, b)));
router.post("/api/finance/edo/sign/", auth.isAuthenticated, validate(vr.sign), handle("edit", async (req, b) => {
	const r = await edo.cloudSign(req, b, say(req));
	log(req, "sign", "edo_document", null, r.done);
	return r;
}));

router.post("/api/finance/edo/connections/", auth.isAuthenticated, validate(vr.empty), handle("view", async (req) => ({ rows: (await edo.connections(req)).map((c) => ({ ...c, error: c.error ? say(req)({ status: 400, message: c.error.key, vars: c.error.vars }) : null })) }), edo.PAGE_API));
router.post("/api/finance/edo/connections/save/", auth.isAuthenticated, validate(vr.save), (req, res) => handle(Number((req.body || {}).id) ? "edit" : "add", async (r, b) => {
	const x = await edo.saveConnection(r, b);
	log(r, "save", "edo_connection", x.id);
	return x;
}, edo.PAGE_API)(req, res));
router.post("/api/finance/edo/connections/delete/", auth.isAuthenticated, validate(vr.id), handle("delete", async (req, b) => {
	const x = await edo.removeConnection(req, b.id);
	log(req, "delete", "edo_connection", x.id);
	return x;
}, edo.PAGE_API));

module.exports = router;
