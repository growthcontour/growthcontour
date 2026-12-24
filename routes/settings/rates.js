"use strict";

/**
 * Налаштування → Курси валют (controllers/finance/rates.js): типи курсів і історія курсів на дату.
 *   /settings/rates/                       — сторінка: типи курсів, історія, ручне введення
 *   POST /api/settings/rates/types/        — типи (+ джерела)
 *   POST /api/settings/rates/type/save/    | type/default/ | type/delete/ | type/refresh/
 *   POST /api/settings/rates/history/      — історія з фільтром
 *   POST /api/settings/rates/save/         — ручні курси на дату
 *   POST /api/settings/rates/delete/       — видалити запис історії
 *   POST /api/settings/rates/convert/      — перевірка перерахунку на дату
 * Право settings.rates: view — бачити, add — додавати курси і типи, edit — змінювати, оновлювати, delete — видаляти.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/settings/rates");
const rates = require("../../controllers/finance/rates");
const audit = require("../../controllers/common/audit");

const SLUG = "settings.rates";
const can = (req, action) => auth.hasPermission(req, SLUG, action);
const handle = (action, fn) => async (req, res) => {
	try {
		await rates.ready();
		if (!can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("rates.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "rates.e.server", e.vars || {}) });
	}
};
const userId = (req) => req.user.userId || req.user.id;

router.get("/settings/rates/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await rates.ready();
		if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("rates.e.forbidden"), error: { status: 403 } });
		const settings = require("../../controllers/catalog/products/settings");
		const base = await require("../../controllers/orders/currency").getBase();
		const list = ((await settings.get("currencies")).list || []).map((c) => c.code);
		res.render("pages/settings/rates", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			currencies: [...new Set([base, ...list])],
			today: rates.today(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/settings/rates/types/", auth.isAuthenticated, validate(vr.empty), handle("view", async () => ({ rows: await rates.types(), providers: rates.providers() })));
router.post(
	"/api/settings/rates/type/save/",
	auth.isAuthenticated,
	validate(vr.type),
	handle(
		(req) => (Number(req.body.id) ? "edit" : "add"),
		async (req) => {
			const id = Number(req.body.id) || 0;
			const r = await rates.saveType(id, req.body);
			audit.log(req, { action: id ? "update" : "create", module: "settings", entity: "rate_type", id_entity: r.id, count: 1 });
			return r;
		}
	)
);
router.post(
	"/api/settings/rates/type/default/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("edit", async (req) => {
		const r = await rates.setDefaultType(req.body.id);
		audit.log(req, { action: "update", module: "settings", entity: "rate_type_default", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/settings/rates/type/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await rates.removeType(req.body.id);
		audit.log(req, { action: "delete", module: "settings", entity: "rate_type", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post("/api/settings/rates/type/refresh/", auth.isAuthenticated, validate(vr.byId), handle("edit", async (req) => rates.refresh(req.body.id, { idUser: userId(req) })));

router.post("/api/settings/rates/history/", auth.isAuthenticated, validate(vr.history), handle("view", async (req) => rates.history(req.body)));
router.post(
	"/api/settings/rates/save/",
	auth.isAuthenticated,
	validate(vr.save),
	handle("add", async (req) => {
		const r = await rates.record(req.body.id_rate_type, req.body.rate_date, req.body.items, { source: "manual", idUser: userId(req) });
		audit.log(req, { action: "create", module: "settings", entity: "rate", id_entity: req.body.id_rate_type, count: r.saved });
		return r;
	})
);
router.post(
	"/api/settings/rates/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await rates.removeRate(req.body.id);
		audit.log(req, { action: "delete", module: "settings", entity: "rate", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/settings/rates/convert/",
	auth.isAuthenticated,
	validate(vr.convert),
	handle("view", async (req) => {
		const b = req.body;
		const r = await rates.convert(b.amount, b.from, b.to, b.date, { type: b.id_rate_type || null });
		return { amount: r.amount.toString(), rate: r.rate.toString(), rate_date: r.rate_date };
	})
);

module.exports = router;
