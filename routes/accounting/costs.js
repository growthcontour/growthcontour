"use strict";

/**
 * Облік → Розподіл витрат (controllers/accounting/allocation.js). Право accounting.closing.
 *   /finance/costs/ — правила розподілу, розрахунок місяця, собівартість проєктів і послуг, план / факт
 *   POST /api/finance/costs/rules/ | rules/save/ | rules/delete/ | rules/defaults/
 *   POST /api/finance/costs/preview/ | objects/ | plan-fact/ | plans/ | plans/save/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/costs");
const al = require("../../controllers/accounting/allocation");
const closing = require("../../controllers/accounting/closing");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.closing", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await closing.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("closing.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "closing.e.server", e.vars || {}) });
	}
};
const logged = (action, entity, fn) => async (req, b) => {
	const r = await fn(req, b);
	audit.log(req, { action, module: "accounting", entity, id_entity: r.id || b.id || null, count: 1 });
	return r;
};

router.get("/finance/costs/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await closing.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("closing.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const [deps] = await pool.query(`SELECT id, name FROM \`${P}company_departments\` ORDER BY name`);
		const [projects] = await pool.query(`SELECT id, code, name FROM \`${P}projects\` WHERE deleted_at IS NULL ORDER BY status = 'active' DESC, name LIMIT 2000`);
		res.render("pages/accounting/costs", {
			i18n: req, user: req.user, header: { navbar: "finance" }, perm: { edit: can(req, "edit") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			departments: deps.map((d) => ({ id: Number(d.id), name: d.name })),
			projects: projects.map((p) => ({ id: Number(p.id), name: `${p.code} · ${p.name}` })),
			kinds: al.KINDS, bases: al.BASES,
		});
	} catch (e) {
		next(e);
	}
});

const U = "/api/finance/costs";
router.post(`${U}/rules/`, auth.isAuthenticated, validate(vr.org), run("view", (req, b) => al.list(req, b.id_organization)));
router.post(`${U}/rules/save/`, auth.isAuthenticated, validate(vr.save), run("edit", logged("update", "cost_allocation", (req, b) => al.save(req, b))));
router.post(`${U}/rules/delete/`, auth.isAuthenticated, validate(vr.byId), run("edit", logged("delete", "cost_allocation", (req, b) => al.remove(req, b.id))));
router.post(`${U}/rules/defaults/`, auth.isAuthenticated, validate(vr.org), run("edit", logged("create", "cost_allocation", (req, b) => al.installTemplates(req, b.id_organization, lang(req)))));
router.post(`${U}/preview/`, auth.isAuthenticated, validate(vr.period), run("view", (req, b) => al.preview(req, b.id_organization, b.period)));
router.post(`${U}/objects/`, auth.isAuthenticated, validate(vr.range), run("view", (req, b) => al.objects(req, b)));
router.post(`${U}/plan-fact/`, auth.isAuthenticated, validate(vr.range), run("view", (req, b) => al.planFact(req, b)));
router.post(`${U}/plans/`, auth.isAuthenticated, validate(vr.period), run("view", (req, b) => al.plans(req, b.id_organization, b.period)));
router.post(`${U}/plans/save/`, auth.isAuthenticated, validate(vr.plans), run("edit", logged("update", "cost_plan", (req, b) => al.savePlans(req, b))));

module.exports = router;
