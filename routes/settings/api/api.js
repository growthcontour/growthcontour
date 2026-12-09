"use strict";

/**
 * Налаштування → API і вебхуки: ключі публічного API, вихідні вебхуки, документація (OpenAPI).
 * Право settings.api: view — бачити, add — створювати, edit — змінювати, delete — відкликати / видаляти.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const keys = require("../../../controllers/api/keys");
const hooks = require("../../../controllers/api/webhooks");
const audit = require("../../../controllers/common/audit");

const P = config.get("configDatabase").prefix;
const SLUG = keys.SLUG;
const uid = (req) => Number(req.user.userId || req.user.id);
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, message: req.__("api.e.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "api.e.server") });
	}
};
const id = (req) => parseInt((req.body || {}).id, 10) || 0;

router.get("/settings/api/", auth.isAuthenticated, auth.checkPermission(SLUG, "view"), async (req, res) => {
	try {
		const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` WHERE active = 1 ORDER BY first_name, last_name`);
		res.render("pages/settings/api/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			users,
			scopes: Object.keys(keys.SCOPES),
			events: hooks.events(),
			base: (process.env.APP_URL || "").replace(/\/$/, "") + "/api/v1",
			// Не "can": це ім'я вже зайняте функцією прав у шаблонах (res.locals.can, шапка)
			perm: { add: auth.hasPermission(req, SLUG, "add"), edit: auth.hasPermission(req, SLUG, "edit"), del: auth.hasPermission(req, SLUG, "delete") },
		});
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("api.e.server"));
	}
});

// Ключі
router.post("/api/settings/api/keys/", auth.isAuthenticated, need("view"), handle(async () => ({ rows: await keys.list() })));
router.post(
	"/api/settings/api/keys/create/",
	auth.isAuthenticated,
	need("add"),
	handle(async (req) => {
		const key = await keys.create(req.body || {}, uid(req));
		audit.log(req, { action: "create", module: "settings", entity: "api_key", id_entity: null, count: 1 });
		return { key };
	})
);
router.post(
	"/api/settings/api/keys/update/",
	auth.isAuthenticated,
	need("edit"),
	handle(async (req) => {
		await keys.update(id(req), req.body || {});
		return {};
	})
);
router.post(
	"/api/settings/api/keys/revoke/",
	auth.isAuthenticated,
	need("delete"),
	handle(async (req) => {
		await keys.revoke(id(req));
		audit.log(req, { action: "delete", module: "settings", entity: "api_key", id_entity: id(req), count: 1 });
		return {};
	})
);
router.post("/api/settings/api/keys/requests/", auth.isAuthenticated, need("view"), handle(async (req) => ({ rows: await keys.requests(id(req)) })));

// Вебхуки
router.post("/api/settings/api/webhooks/", auth.isAuthenticated, need("view"), handle(async () => ({ rows: await hooks.list() })));
router.post(
	"/api/settings/api/webhooks/save/",
	auth.isAuthenticated,
	(req, res, next) => need(id(req) ? "edit" : "add")(req, res, next),
	handle(async (req) => hooks.save(req.body || {}, uid(req)))
);
router.post(
	"/api/settings/api/webhooks/delete/",
	auth.isAuthenticated,
	need("delete"),
	handle(async (req) => {
		await hooks.remove(id(req));
		return {};
	})
);
router.post(
	"/api/settings/api/webhooks/test/",
	auth.isAuthenticated,
	need("edit"),
	handle(async (req) => {
		await hooks.test(id(req));
		return {};
	})
);
router.post("/api/settings/api/webhooks/deliveries/", auth.isAuthenticated, need("view"), handle(async (req) => ({ rows: await hooks.deliveries(id(req)) })));
router.post(
	"/api/settings/api/webhooks/retry/",
	auth.isAuthenticated,
	need("edit"),
	handle(async (req) => {
		await hooks.retry(id(req));
		return {};
	})
);

module.exports = router;