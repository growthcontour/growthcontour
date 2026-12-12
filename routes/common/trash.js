const express = require("express");
const router = express.Router();

const authorizationControllers = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/common/trash");
const logging = require("../../logging/logging");
const trash = require("../../controllers/common/trash");
const audit = require("../../controllers/common/audit");

// system.trash: view — бачити кошик; edit — відновлювати; delete — видаляти остаточно
const can = (req, a) => authorizationControllers.hasPermission(req, "system.trash", a);

const handle = (action, fn) => async (req, res) => {
	try {
		if (!can(req, action)) return res.status(403).json({ ok: false, error: req.__("common.no_access") });
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("common.server_error") });
	}
};

router.get("/trash/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { i18n: req, status: 403 });
	try {
		res.render("pages/trash/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "users" },
			types: Object.entries(trash.TYPES).map(([key, t]) => ({ key, title: req.__(t.title), purge: t.purge })),
			counts: await trash.counts(),
			keepDays: trash.KEEP_DAYS,
			canRestore: can(req, "edit"),
			canPurge: can(req, "delete"),
		});
	} catch (e) {
		logging.error(e);
		res.status(500).render("pages/error/404", { i18n: req, status: 500 });
	}
});

router.post("/api/trash/:type/list/", authorizationControllers.isAuthenticated, validate(vr.trashTypeList), handle("view", (req) => trash.list(req.params.type, req.body || {})));

router.post(
	"/api/trash/:type/restore/",
	authorizationControllers.isAuthenticated,
	validate(vr.trashTypeRestore),
	handle("edit", async (req) => {
		const id = parseInt((req.body || {}).id, 10);
		const r = await trash.restore(req.params.type, id);
		audit.log(req, { action: "restore", module: req.params.type, id_entity: id, count: 1 });
		return r;
	})
);

router.post(
	"/api/trash/:type/purge/",
	authorizationControllers.isAuthenticated,
	validate(vr.trashTypePurge),
	handle("delete", async (req) => {
		const id = parseInt((req.body || {}).id, 10);
		const r = await trash.purge(req.params.type, id);
		audit.log(req, { action: "purge", module: req.params.type, id_entity: id, count: 1 });
		return r;
	})
);

module.exports = router;