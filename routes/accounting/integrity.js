"use strict";

/**
 * Облік → Контроль цілісності (controllers/accounting/integrity.js).
 *   /finance/integrity/ (?ledger= — книга)
 *   POST /api/finance/integrity/ | start/ | fix/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/desk");
const ig = require("../../controllers/accounting/integrity");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.journal", action);
/** Підсумки книги — право на журнал; документи й черги — ще право на правила проведення */
const canFix = (req, check) => can(req, "edit") && (check === "balances" || auth.hasPermission(req, "accounting.rules", "edit"));
const run = (allow, fn) => async (req, res) => {
	try {
		if (!allow(req)) return res.status(403).json({ ok: false, message: req.__("integrity.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[integrity]", e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "integrity.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details) => audit.log(req, { action, module: "accounting", entity: "accounting_integrity", id_entity: id || null, count: 1, details });

router.get("/finance/integrity/", auth.isAuthenticated, async (req, res, next) => {
	try {
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("integrity.e.forbidden"), error: { status: 403 } });
		const ledgers = await ig.ledgers(req);
		const types = require("../../controllers/accounting/posting").docTypes();
		const named = (list, key) => Object.fromEntries([...new Set(list)].map((c) => [c, req.__(`${key}.${c}`)]));
		const dims = await require("../../controllers/accounting/charts").dimTypes(req.getLocale(), (k) => req.__(k));
		res.render("pages/accounting/integrity", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			ledgers,
			ledger: (ledgers.find((l) => l.id === Number(req.query.ledger)) || ledgers[0] || {}).id || null,
			perm: { edit: can(req, "edit"), fix: ig.FIXES.filter((c) => canFix(req, c)) },
			checks: ig.CHECKS,
			fixes: ig.FIXES,
			names: { source: named(types.map((x) => x.source_type), "rules.source"), doc: named(types.map((x) => x.doc_type), "rules.doc"), dim: Object.fromEntries(dims.map((d) => [d.code, d.name])) },
		});
	} catch (e) {
		next(e);
	}
});
router.post("/api/finance/integrity/", auth.isAuthenticated, validate(vr.get), run((req) => can(req), (req, b) => ig.get(req, b)));
router.post("/api/finance/integrity/start/", auth.isAuthenticated, validate(vr.start), run((req) => can(req, "edit"), async (req, b) => {
	const r = await ig.start(req, b);
	log(req, "check", r.id, { id_ledger: b.id_ledger });
	return r;
}));
router.post("/api/finance/integrity/fix/", auth.isAuthenticated, validate(vr.fix), run((req) => canFix(req, req.body.check), async (req, b) => {
	const r = await ig.fix(req, b);
	log(req, "repair", null, { id_ledger: b.id_ledger, check: b.check, done: r.done });
	return r;
}));

module.exports = router;
