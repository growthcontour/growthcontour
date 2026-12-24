"use strict";

/**
 * Користувачі → Групи: шаблони ролей, обов'язкова 2FA; картка користувача: каси / рахунки і склади.
 *   POST /api/users/groups/templates/        — перелік шаблонів
 *   POST /api/users/groups/from-template/    — { code } нова група з шаблону
 *   POST /api/users/groups/:id/template/     — { code } замінити права групи шаблоном
 *   POST /api/users/groups/tfa-policy/       — вимагати 2FA в усіх групах з правами на облік і гроші
 *   POST /api/users/:id/scopes/              — { accounts, warehouses } порожній перелік — без обмежень
 * Права: users.groups (view / add / edit), users.list edit.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const roles = require("../../controllers/authorization/roles");
const scope = require("../../controllers/authorization/access-scope");
const security = require("../../controllers/security/log");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");
const { validate } = require("../../validator/core");
const vr = require("../../validator/users/roles");

const need = (slug, action) => (req, res, next) => (auth.hasPermission(req, slug, action) ? next() : res.status(403).json({ status: "error", message: req.__("users.groups.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		const data = await fn(req, res);
		// Права інших процесів оновлюються за часом життя кешу, цього — одразу
		if (data && data.changed) auth.invalidatePermissions();
		res.json({ status: "success", ...data });
	} catch (e) {
		if (!e.status) logging.error("[users/roles]", e);
		res.status(e.status || 500).json({ status: "error", message: req.__(e.status ? e.message : "users.groups.error_network") });
	}
};
const say = (iso, phrase) => i18n.__({ phrase, locale: i18n.getLocales().includes(iso) ? iso : "en" });
const langs = (res) => (res.locals.languages || []).map((l) => ({ id: l.id, iso: String(l.iso || "").toLowerCase() }));
const applied = async (req, res, id) => {
	const r = await roles.apply(req, req.body.code, id, langs(res), say);
	await security.record(req, "group_template_applied", { id_group: r.id, template: r.code, created: !id });
	return { changed: true, id: r.id, message: req.__("access.applied") };
};

router.post("/api/users/groups/templates/", auth.isAuthenticated, need("users.groups", "view"), validate(vr.empty), handle((req) => roles.list(req)));
router.post("/api/users/groups/from-template/", auth.isAuthenticated, need("users.groups", "add"), validate(vr.create), handle((req, res) => applied(req, res, null)));
router.post("/api/users/groups/tfa-policy/", auth.isAuthenticated, need("users.groups", "edit"), validate(vr.empty), handle(async (req) => {
	const rows = await roles.requireTfa(req.user.id_lang || 1);
	if (rows.length) await security.record(req, "group_saved", { require_tfa: rows.map((r) => r.id) });
	return { changed: true, count: rows.length, message: req.__("access.tfa_done") };
}));
router.post("/api/users/groups/:id/template/", auth.isAuthenticated, need("users.groups", "edit"), validate(vr.apply), handle((req, res) => applied(req, res, Number(req.params.id))));

router.post("/api/users/:id/scopes/", auth.isAuthenticated, need("users.list", "edit"), validate(vr.scopes), handle(async (req) => {
	const id = Number(req.params.id);
	if (id === Number(req.user.id)) throw Object.assign(new Error("access.e.own"), { status: 403 });
	// Користувач з власним обмеженням не розширює доступ іншим
	if (Array.isArray(req.user.accounts) || Array.isArray(req.user.warehouses)) throw Object.assign(new Error("access.e.limited"), { status: 403 });
	const saved = {};
	for (const kind of ["accounts", "warehouses"]) if (Array.isArray(req.body[kind])) saved[kind] = await scope.set(id, kind, req.body[kind]);
	await security.record(req, "user_scopes_changed", saved, { id_user: id });
	return { changed: true, ...saved, message: req.__("users.edit.saved") };
}));

module.exports = router;
