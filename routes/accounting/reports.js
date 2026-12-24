"use strict";

/**
 * Облік → Бухгалтерські звіти (controllers/accounting/reports.js).
 *   /finance/reports/                     — ОСВ, картка рахунку, аналіз рахунку, аналіз за виміром
 *   POST /api/finance/reports/tb/ | card/ | analysis/ | dims/ | docs/ (реєстр первинних документів) | result/ (фінрезультат)
 *   POST /api/finance/reports/presets/ | statement/ (відомість за вимірами) | registration/ (журнал реєстрації) | ledger/ (головна книга)
 *   POST /api/finance/reports/dims/search/ — значення виміру для фільтра
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/reports");
const rp = require("../../controllers/accounting/reports");

const can = (req) => auth.hasPermission(req, "accounting.reports", "view");
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (fn) => async (req, res) => {
	try {
		await rp.ready();
		if (!can(req)) return res.status(403).json({ ok: false, message: req.__("areports.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "areports.e.server", e.vars || {}) });
	}
};

router.get("/finance/reports/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await rp.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("areports.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [ledgers] = orgs.length ? await pool.query(`SELECT id, id_organization, name, currency FROM \`${P}accounting_ledgers\` WHERE active = 1 AND id_organization IN (?) ORDER BY is_primary DESC, name`, [orgs.map((o) => o.id)]) : [[]];
		const [types] = await pool.query(`SELECT code, name, is_system FROM \`${P}accounting_dimension_types\``);
		res.render("pages/accounting/reports", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			organizations: orgs,
			ledgers: ledgers.map((l) => ({ id: Number(l.id), id_organization: Number(l.id_organization), name: l.name, currency: l.currency })),
			dimNames: Object.fromEntries(types.map((t) => [t.code, t.is_system ? req.__(`charts.dim.${t.code}`) : t.name])),
			canJournal: auth.hasPermission(req, "accounting.journal", "view"),
		});
	} catch (e) {
		next(e);
	}
});
router.post("/api/finance/reports/docs/", auth.isAuthenticated, validate(vr.docs), run((req) => rp.documentsRegister(req, req.body)));
router.post("/api/finance/reports/result/", auth.isAuthenticated, validate(vr.result), run((req) => rp.finResult(req, req.body, lang(req))));
router.post("/api/finance/reports/presets/", auth.isAuthenticated, validate(vr.ledgerOnly), run((req) => rp.presets(req, req.body.id_ledger, lang(req))));
router.post("/api/finance/reports/statement/", auth.isAuthenticated, validate(vr.statement), run((req) => rp.statement(req, req.body, lang(req))));
router.post("/api/finance/reports/registration/", auth.isAuthenticated, validate(vr.registration), run((req) => rp.registration(req, req.body, lang(req))));
router.post("/api/finance/reports/ledger/", auth.isAuthenticated, validate(vr.generalLedger), run((req) => rp.generalLedger(req, req.body, lang(req))));
router.post("/api/finance/reports/dims/search/", auth.isAuthenticated, validate(vr.dimSearch), run(async (req) => ({ rows: await require("../../controllers/accounting/charts").search(req.body.type, req.body.q, lang(req)) })));
router.post("/api/finance/reports/tb/", auth.isAuthenticated, validate(vr.tb), run((req) => rp.trialBalance(req, req.body, lang(req))));
router.post("/api/finance/reports/card/", auth.isAuthenticated, validate(vr.card), run((req) => rp.accountCard(req, req.body, lang(req))));
router.post("/api/finance/reports/analysis/", auth.isAuthenticated, validate(vr.analysis), run((req) => rp.accountAnalysis(req, req.body, lang(req))));
router.post("/api/finance/reports/dims/", auth.isAuthenticated, validate(vr.dims), run((req) => rp.dimensionAnalysis(req, req.body, lang(req))));

module.exports = router;
