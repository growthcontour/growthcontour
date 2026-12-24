"use strict";

/**
 * Облік → Пакети країн (controllers/accounting/packs.js).
 *   /finance/packs/                        — список пакетів (модулі з accounting.json), перевірка, встановлення
 *   POST /api/finance/packs/ | check/ | install/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/packs");
const packs = require("../../controllers/accounting/packs");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.packs", action);
const run = (action, fn) => async (req, res) => {
	try {
		await packs.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("packs.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "packs.e.server", e.vars || {}) });
	}
};

router.get("/finance/packs/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await packs.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("packs.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/packs", { i18n: req, user: req.user, header: { navbar: "finance" }, perm: { view: true, edit: can(req, "edit") }, core: packs.CORE_VERSION });
	} catch (e) {
		next(e);
	}
});
router.post("/api/finance/packs/", auth.isAuthenticated, validate(vr.empty), run("view", async () => ({ rows: await packs.list() })));
router.post("/api/finance/packs/check/", auth.isAuthenticated, validate(vr.code), run("view", (req) => packs.checkPack(req.body.code)));
router.post(
	"/api/finance/packs/install/",
	auth.isAuthenticated,
	validate(vr.code),
	run("edit", async (req) => {
		const r = await packs.install(req.body.code, Number(req.user.userId || req.user.id) || null);
		try {
			audit.log(req, { action: "install", module: "accounting", entity: "accounting_pack", id_entity: null, count: 1, details: { code: req.body.code, version: r.version } });
		} catch (e) {}
		return r;
	})
);

module.exports = router;
