"use strict";

/**
 * Налаштування → Організації (controllers/organizations/organizations.js).
 *   /settings/organizations/            — список організацій
 *   /settings/organizations/new/        — нова
 *   /settings/organizations/:id/        — картка: основне, ідентифікатори, банківські рахунки, зображення для документів
 *   POST /api/settings/organizations/list/ | get/ | save/ | default/ | delete/
 *   POST /api/settings/organizations/lookup/  — довідник пакета країни (ОПФ, види діяльності)
 *   POST /api/settings/organizations/parties/ — пошук клієнтів і постачальників (внутрішньогрупові зв'язки)
 * Право settings.organizations: view — бачити, add — створювати, edit — змінювати, delete — видаляти.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/settings/organizations");
const orgs = require("../../controllers/organizations/organizations");
const audit = require("../../controllers/common/audit");

const SLUG = "settings.organizations";
const can = (req, action) => auth.hasPermission(req, SLUG, action);
const handle = (action, fn) => async (req, res) => {
	try {
		await orgs.ready();
		if (!can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("organizations.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "organizations.e.server", e.vars || {}) });
	}
};
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("organizations.e.forbidden"), error: { status: 403 } });

async function usersList() {
	const pool = require("../../config/database/connection_pool");
	const P = require("../../config/config").get("configDatabase").prefix;
	const [rows] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name)), '') AS name, email FROM \`${P}users\` WHERE active IN (1, 3) ORDER BY last_name, first_name, id`);
	return rows.map((u) => ({ id: Number(u.id), name: u.name || u.email }));
}

async function page(req, res, next, id) {
	try {
		await orgs.ready();
		if (!can(req, "view") || (id === 0 && !can(req, "add"))) return forbidden(req, res);
		res.render("pages/settings/organizations", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			orgId: id,
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			entityTypes: orgs.ENTITY_TYPES,
			statuses: orgs.STATUSES,
			identifierTypes: id === null ? [] : await orgs.identifierTypes(req.user.id_lang || 1),
			roles: orgs.ROLES,
			certPurposes: orgs.CERT_PURPOSES,
			certStorages: orgs.CERT_STORAGES,
			users: id === null ? [] : await usersList(),
			canPolicy: auth.hasPermission(req, "accounting.policy", "view"),
			currencies: await require("../../controllers/orders/currency")
				.getRates()
				.then((r) => Object.keys(r || {}))
				.catch(() => []),
		});
	} catch (e) {
		next(e);
	}
}

router.get("/settings/organizations/", auth.isAuthenticated, (req, res, next) => page(req, res, next, null));
router.get("/settings/organizations/new/", auth.isAuthenticated, (req, res, next) => page(req, res, next, 0));
router.get("/settings/organizations/:id/", auth.isAuthenticated, validate(vr.id), (req, res, next) => page(req, res, next, parseInt(req.params.id, 10)));

router.post("/api/settings/organizations/list/", auth.isAuthenticated, validate(vr.empty), handle("view", async () => ({ rows: await orgs.list() })));
router.post("/api/settings/organizations/get/", auth.isAuthenticated, validate(vr.byId), handle("view", async (req) => ({ row: await orgs.get(req.body.id) })));
router.post(
	"/api/settings/organizations/save/",
	auth.isAuthenticated,
	validate(vr.save),
	// Нова — право add, наявна — edit
	handle(
		(req) => (Number(req.body.id) ? "edit" : "add"),
		async (req) => {
			const id = Number(req.body.id) || 0;
			const r = await orgs.save(id, req.body, req.user.userId || req.user.id);
			audit.log(req, { action: id ? "update" : "create", module: "settings", entity: "organization", id_entity: r.id, count: 1 });
			return r;
		}
	)
);
router.post("/api/settings/organizations/lookup/", auth.isAuthenticated, validate(vr.lookup), handle("view", (req) => orgs.lookup(req.body.country, req.body.kind, req.body.q)));
router.post("/api/settings/organizations/parties/", auth.isAuthenticated, validate(vr.parties), handle("view", async (req) => ({ rows: await require("../../controllers/finance/contracts").counterparties(req.body.q) })));
router.post(
	"/api/settings/organizations/default/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("edit", async (req) => {
		const r = await orgs.setDefault(req.body.id);
		audit.log(req, { action: "update", module: "settings", entity: "organization_default", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/settings/organizations/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await orgs.remove(req.body.id);
		audit.log(req, { action: "delete", module: "settings", entity: "organization", id_entity: req.body.id, count: 1 });
		return r;
	})
);

module.exports = router;
