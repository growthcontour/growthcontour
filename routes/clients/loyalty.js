"use strict";

/**
 * Бонусна програма (controllers/clients/loyalty.js):
 *   /clients/loyalty/                    — налаштування й огляд (clients.settings)
 *   POST /api/clients/loyalty/           — налаштування й огляд
 *   POST /api/clients/loyalty/save/      — зберегти налаштування (clients.settings edit)
 *   POST /api/clients/:id/loyalty/       — баланс і історія клієнта (clients.list view)
 *   POST /api/clients/:id/loyalty/adjust/ — нарахувати / списати { points, note, id_order } (clients.list edit)
 *   POST /api/clients/:id/loyalty/redeemable/ — скільки можна списати в новому замовленні { goods, currency } (orders view)
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/clients/loyalty-routes");
const logging = require("../../logging/logging");
const loyalty = require("../../controllers/clients/loyalty");

const can = (req, perm, action) => auth.hasPermission(req, perm, action);
const handle = (perm, action, fn) => async (req, res) => {
	try {
		if (!can(req, perm, action)) return res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("catalog.common.server_error") });
	}
};
const idOf = (req) => parseInt(req.params.id, 10) || 0;

router.get("/clients/loyalty/", auth.isAuthenticated, (req, res) => {
	if (!can(req, "clients.settings", "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/clients/loyalty", { i18n: req, user: req.user, header: { navbar: "clients" }, perms: { edit: can(req, "clients.settings", "edit") } });
});
router.post("/api/clients/loyalty/", auth.isAuthenticated, validate(vr.clientsLoyalty), handle("clients.settings", "view", async () => ({ settings: await loyalty.getSettings(), ...(await loyalty.overview()) })));
router.post("/api/clients/loyalty/save/", auth.isAuthenticated, validate(vr.clientsLoyaltySave), handle("clients.settings", "edit", async (req) => ({ settings: await loyalty.saveSettings(req.body || {}) })));
router.post("/api/clients/:id/loyalty/", auth.isAuthenticated, validate(vr.clientsIdLoyalty), handle("clients.list", "view", (req) => loyalty.forClient(idOf(req))));
router.post("/api/clients/:id/loyalty/adjust/", auth.isAuthenticated, validate(vr.idLoyaltyAdjust), handle("clients.list", "edit", (req) => loyalty.adjust(idOf(req), req.body || {}, req.user.userId || req.user.id)));

router.post(
	"/api/clients/:id/loyalty/redeemable/",
	auth.isAuthenticated,
	validate(vr.idLoyaltyRedeemable),
	handle("orders.list", "view", async (req) => {
		const b = req.body || {};
		const rate = Number(await require("../../controllers/orders/currency").resolveRate(String(b.currency || "").toUpperCase() || undefined)) || 1;
		const goods = Math.max(0, Number(String(b.goods || 0).replace(",", ".")) || 0);
		return { ...(await loyalty.redeemable(idOf(req), goods * rate)), rate };
	})
);

module.exports = router;
