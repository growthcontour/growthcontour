"use strict";

/**
 * Облік → Податки (controllers/accounting/tax.js).
 *   /finance/taxes/                         — податки і ставки, групи, правила визначення, профілі, регістр, калькулятор
 *   POST /api/finance/taxes/ | taxes/save/ | rates/save/ | groups/save/ | delete/ | rules/ | rules/save/
 *   POST /api/finance/taxes/profiles/ | profiles/save/ | calc/ | register/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/taxes");
const tx = require("../../controllers/accounting/tax");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.taxes", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await tx.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("taxes.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "taxes.e.server", e.vars || {}) });
	}
};
const addOrEdit = (req) => (req.body.id ? "edit" : "add");
const saved = (entity, fn) => async (req) => {
	const r = await fn(req);
	tx.invalidate();
	try {
		audit.log(req, { action: req.body.id ? "update" : "create", module: "accounting", entity, id_entity: r.id || null, count: 1 });
	} catch (e) {}
	return r;
};

router.get("/finance/taxes/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await tx.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("taxes.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/taxes", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			kinds: tx.KINDS,
			events: tx.EVENTS,
			rateKinds: tx.RATE_KINDS,
			roundings: tx.ROUNDING,
			modes: require("../../helpers/money").MODES,
			users: await (async () => {
				const pool = require("../../config/database/connection_pool");
				const P = require("../../config/config").get("configDatabase").prefix;
				const [rows] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name)), '') AS name, email FROM \`${P}users\` WHERE active IN (1, 3) ORDER BY last_name, first_name, id`);
				return rows.map((u) => ({ id: Number(u.id), name: u.name || u.email }));
			})(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/taxes/", auth.isAuthenticated, validate(vr.empty), run("view", (req) => tx.catalog(lang(req))));
router.post("/api/finance/taxes/taxes/save/", auth.isAuthenticated, validate(vr.tax), run(addOrEdit, saved("tax", (req) => tx.saveTax(Number(req.body.id) || 0, req.body, lang(req)))));
router.post("/api/finance/taxes/rates/save/", auth.isAuthenticated, validate(vr.rate), run(addOrEdit, saved("tax_rate", (req) => tx.saveRate(Number(req.body.id) || 0, req.body, lang(req)))));
router.post("/api/finance/taxes/groups/save/", auth.isAuthenticated, validate(vr.group), run(addOrEdit, saved("tax_group", (req) => tx.saveGroup(Number(req.body.id) || 0, req.body, lang(req)))));
router.post(
	"/api/finance/taxes/delete/",
	auth.isAuthenticated,
	validate(vr.remove),
	run("delete", async (req) => {
		const r = await tx.removeEntity(req.body.kind, req.body.id);
		tx.invalidate();
		try {
			audit.log(req, { action: "delete", module: "accounting", entity: `tax_${req.body.kind}`, id_entity: req.body.id, count: 1 });
		} catch (e) {}
		return r;
	})
);
router.post("/api/finance/taxes/rules/", auth.isAuthenticated, validate(vr.empty), run("view", async (req) => ({ rows: await tx.rules(lang(req)) })));
router.post("/api/finance/taxes/rules/save/", auth.isAuthenticated, validate(vr.rule), run(addOrEdit, saved("tax_rule", (req) => tx.saveRule(Number(req.body.id) || 0, req.body))));
router.post("/api/finance/taxes/profiles/", auth.isAuthenticated, validate(vr.profiles), run("view", async (req) => ({ rows: await tx.profiles(req.body.id_organization) })));
router.post("/api/finance/taxes/profiles/save/", auth.isAuthenticated, validate(vr.profile), run(addOrEdit, saved("tax_profile", (req) => tx.saveProfile(req, Number(req.body.id) || 0, req.body))));
router.post(
	"/api/finance/taxes/calc/",
	auth.isAuthenticated,
	validate(vr.calc),
	run("view", async (req) => ({
		result: await tx.calculate({ ...req.body, party: { country: req.body.party_country || "", kind: req.body.party_kind || "any" }, prices_include_tax: req.body.prices_include_tax === undefined ? undefined : !!req.body.prices_include_tax }),
	}))
);
router.post("/api/finance/taxes/register/", auth.isAuthenticated, validate(vr.register), run("view", (req) => tx.register(req, req.body, lang(req))));

module.exports = router;
