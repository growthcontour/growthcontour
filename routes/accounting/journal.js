"use strict";

/**
 * Облік → Журнал проводок (controllers/accounting/journal.js).
 *   /finance/journal/                           — журнал, перегляд операції, ручні операції, сторно, цілісність
 *   POST /api/finance/journal/ | get/ | drafts/save/ | drafts/submit/ | drafts/approve/ | drafts/reject/ | drafts/delete/
 *   POST /api/finance/journal/templates/ | templates/save/ | templates/delete/ | templates/apply/   — типові операції
 *   POST /api/finance/journal/impact/                      — що залежить від змін на дату
 *   POST /api/finance/journal/reverse/ | accounts/ | dims/search/ | verify/ | rebuild/ | balance/ | settings/save/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const actions = require("../../controllers/authorization/actions");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/journal");
const jr = require("../../controllers/accounting/journal");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.journal", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await jr.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("journal.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "journal.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity: "accounting_journal", id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};

router.get("/finance/journal/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await jr.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("journal.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [ledgers] = orgs.length ? await pool.query(`SELECT id, id_organization, code, name, currency, is_primary FROM \`${P}accounting_ledgers\` WHERE active = 1 AND id_organization IN (?) ORDER BY is_primary DESC, name`, [orgs.map((o) => o.id)]) : [[]];
		const [types] = await pool.query(`SELECT code, name, is_system FROM \`${P}accounting_dimension_types\``);
		res.render("pages/accounting/journal", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			ledgers: ledgers.map((l) => ({ id: Number(l.id), id_organization: Number(l.id_organization), name: l.name, currency: l.currency, is_primary: !!l.is_primary })),
			dimNames: Object.fromEntries(types.map((t) => [t.code, t.is_system ? req.__(`charts.dim.${t.code}`) : t.name])),
			settings: await jr.getSettings(),
			openId: Number(req.query.id) || null,
			userId: Number(req.user.userId || req.user.id) || null,
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/journal/", auth.isAuthenticated, validate(vr.list), run("view", (req) => jr.list(req, req.body)));
router.post("/api/finance/journal/get/", auth.isAuthenticated, validate(vr.byId), run("view", (req) => jr.get(req, req.body.id, lang(req))));
router.post(
	"/api/finance/journal/drafts/save/",
	auth.isAuthenticated,
	validate(vr.draft),
	run(
		() => "add",
		async (req) => {
			const r = await jr.saveDraft(req, Number(req.body.id) || 0, req.body);
			log(req, req.body.id ? "update" : "create", r.id, { status: "draft" });
			return r;
		}
	)
);
router.post(
	"/api/finance/journal/drafts/submit/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("add", async (req) => {
		const s = await jr.getSettings();
		// Без погодження подати = провести — потрібне право edit
		if (!s.manual_approval && !can(req, "edit")) {
			const e = new Error("journal.e.forbidden");
			e.status = 403;
			throw e;
		}
		if (!s.manual_approval && !actions.can(req, "post")) throw Object.assign(new Error("access.e.action"), { status: 403, vars: { action: req.__("access.actions.post") } });
		const r = await jr.submit(req, req.body.id);
		log(req, r.number ? "post" : "submit", req.body.id, r.number ? { number: r.number } : null);
		return r;
	})
);
router.post(
	"/api/finance/journal/drafts/approve/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("edit", async (req) => {
		const r = await jr.approve(req, req.body.id);
		log(req, "post", req.body.id, { number: r.number });
		return r;
	})
);
router.post(
	"/api/finance/journal/drafts/reject/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("edit", async (req) => {
		const r = await jr.reject(req, req.body.id);
		log(req, "reject", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/journal/drafts/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await jr.removeDraft(req, req.body.id);
		log(req, "delete", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/journal/reverse/",
	auth.isAuthenticated,
	validate(vr.reverse),
	run("edit", async (req) => {
		const r = await jr.reverse(req, req.body.id, { date: req.body.date });
		log(req, "reverse", req.body.id, { reversal: r.number });
		return r;
	})
);
router.post("/api/finance/journal/templates/", auth.isAuthenticated, validate(vr.ledger), run("view", (req) => jr.templates(req, req.body.id_ledger)));
router.post(
	"/api/finance/journal/templates/save/",
	auth.isAuthenticated,
	validate(vr.template),
	run("edit", async (req) => {
		const r = await jr.saveTemplate(req, req.body);
		log(req, req.body.id ? "update" : "create", r.id, { template: req.body.name });
		return r;
	})
);
router.post(
	"/api/finance/journal/templates/delete/",
	auth.isAuthenticated,
	validate(vr.templateId),
	run("delete", async (req) => {
		const r = await jr.removeTemplate(req, req.body.id_ledger, req.body.id);
		log(req, "delete", req.body.id, { template: true });
		return r;
	})
);
router.post("/api/finance/journal/templates/apply/", auth.isAuthenticated, validate(vr.templateApply), run("add", (req) => jr.applyTemplate(req, req.body)));
router.post(
	"/api/finance/journal/impact/",
	auth.isAuthenticated,
	validate(vr.impact),
	run("view", async (req) => {
		const r = await require("../../controllers/accounting/impact").dependents(req, req.body.id_organization, req.body.date);
		return { ...r, blockers: r.blockers.map((b) => ({ ...b, name: b.name ? [req.__(b.name, b.vars || {}), b.status_key ? req.__(b.status_key) : ""].filter(Boolean).join(" · ") : "" })) };
	})
);
router.post("/api/finance/journal/accounts/", auth.isAuthenticated, validate(vr.ledger), run("view", (req) => jr.ledgerAccounts(req, req.body.id_ledger, lang(req))));
router.post(
	"/api/finance/journal/dims/search/",
	auth.isAuthenticated,
	validate(vr.dimSearch),
	run("view", async (req) => ({ rows: await require("../../controllers/accounting/charts").search(req.body.type, req.body.q, lang(req)) }))
);
router.post("/api/finance/journal/verify/", auth.isAuthenticated, validate(vr.ledger), run("view", (req) => jr.verify(req, req.body.id_ledger)));
router.post(
	"/api/finance/journal/rebuild/",
	auth.isAuthenticated,
	validate(vr.ledger),
	run("edit", async (req) => {
		const r = await jr.rebuildBalances(req, req.body.id_ledger);
		log(req, "rebuild", null, { id_ledger: req.body.id_ledger });
		return r;
	})
);
router.post("/api/finance/journal/balance/", auth.isAuthenticated, validate(vr.balance), run("view", (req) => jr.balance(req, req.body)));
router.post(
	"/api/finance/journal/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	run("edit", async (req) => ({ settings: await jr.saveSettings(req.body, req.user.userId || req.user.id) }))
);

module.exports = router;
