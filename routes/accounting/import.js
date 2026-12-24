"use strict";

/**
 * Облік → Імпорт даних (controllers/accounting/import.js): перенесення з BAS, 1С та інших програм.
 *   /finance/import/ (?org=, ?id= — відкрити перенесення)
 *   POST /api/finance/import/upload/   — multipart: file, id_organization, kind
 *   POST /api/finance/import/list/ | get/ | save/ | check/ | start/ | stop/ | delete/
 *   POST /api/finance/import/balances/ | balances/match/ | balances/create/ | balances/apply/
 */
const express = require("express");
const router = express.Router();
const multer = require("multer");

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/import");
const imp = require("../../controllers/accounting/import");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 5 } }).single("file");
const run = (fn) => async (req, res) => {
	try {
		if (!imp.allowedKinds(req).length) return res.status(403).json({ ok: false, message: req.__("accimport.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error("[accimport]", e);
		const vars = e.vars && e.vars.field ? { ...e.vars, field: req.__(`accimport.f.${e.vars.field}`) } : e.vars || {};
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "accimport.e.server", vars) });
	}
};
const post = (path, schema, handler) => router.post(`/api/finance/import/${path}`, auth.isAuthenticated, validate(schema), run(handler));
const log = (req, action, id, count, details) => audit.log(req, { action, module: "accounting", entity: "accounting_import", id_entity: id, count, ...(details ? { details } : {}) });

router.get("/finance/import/", auth.isAuthenticated, async (req, res, next) => {
	try {
		const kinds = imp.allowedKinds(req);
		if (!kinds.length) return res.status(403).render("pages/error/404", { message: req.__("accimport.e.forbidden"), error: { status: 403 } });
		const orgs = (await require("../../controllers/organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short }));
		res.render("pages/accounting/import", { i18n: req, user: req.user, header: { navbar: "finance" }, organizations: orgs, org: (orgs.find((o) => o.id === Number(req.query.org)) || orgs[0] || {}).id || null, kinds, fields: imp.FIELDS });
	} catch (e) {
		next(e);
	}
});

router.post(
	"/api/finance/import/upload/",
	auth.isAuthenticated,
	(req, res, next) => upload(req, res, (err) => (err ? res.status(400).json({ ok: false, message: req.__(err.code === "LIMIT_FILE_SIZE" ? "accimport.e.too_big" : "accimport.e.broken") }) : next())),
	run(async (req, b) => {
		if (!req.file) throw Object.assign(new Error("accimport.e.no_data"), { status: 400 });
		if (!Number(b.id_organization) || !imp.KINDS.includes(b.kind)) throw Object.assign(new Error("accimport.e.not_found"), { status: 400 });
		return imp.upload(req, b, req.file.buffer, Buffer.from(req.file.originalname, "latin1").toString("utf8"));
	})
);
post("list/", vr.list, (req, b) => imp.list(req, b.id_organization));
post("get/", vr.id, (req, b) => imp.get(req, b.id));
post("save/", vr.save, async (req, b) => {
	await imp.configure(req, b);
	return imp.get(req, b.id);
});
post("check/", vr.id, (req, b) => imp.start(req, b.id, true));
post("start/", vr.id, async (req, b) => {
	const r = await imp.start(req, b.id);
	log(req, "import", b.id, r.total);
	return r;
});
post("stop/", vr.id, (req, b) => imp.stop(req, b.id));
post("delete/", vr.id, (req, b) => imp.remove(req, b.id));
post("balances/", vr.id, (req, b) => imp.balanceState(req, b.id));
post("balances/match/", vr.match, (req, b) => imp.balanceMatch(req, b));
post("balances/create/", vr.id, async (req, b) => {
	const r = await imp.balanceCreate(req, b.id);
	log(req, "import", b.id, r.created, { created: true });
	return r;
});
post("balances/apply/", vr.id, async (req, b) => {
	const r = await imp.balanceApply(req, b.id);
	log(req, "import", b.id, r.added, { opening: true });
	return r;
});

module.exports = router;
