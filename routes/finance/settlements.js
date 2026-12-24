"use strict";

/**
 * Фінанси → Взаєморозрахунки (controllers/finance/settlements.js).
 *   /finance/settlements/                      — дебіторка / кредиторка за строками (aging)
 *   /finance/settlements/:type/:id/            — контрагент: сальдо, рух, коригування, взаємозалік
 *   /finance/settlements/:type/:id/act/        — акт звірки для друку (?org=&currency=&contract=&from=&to=)
 *   POST /api/finance/settlements/aging/ | party/ | adjust/ | delete/ | settings/ | settings/save/ | rebuild/
 * Право finance.settlements: view — звіти й акт; add — коригування, взаємозалік; edit — налаштування, перебудова; delete — видалити ручний запис.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/settlements");
const st = require("../../controllers/finance/settlements");
const audit = require("../../controllers/common/audit");

const SLUG = "finance.settlements";
const can = (req, action = "view") => auth.hasPermission(req, SLUG, action);
const handle = (action, fn) => async (req, res) => {
	try {
		await st.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("settlements.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "settlements.e.server", e.vars || {}) });
	}
};
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("settlements.e.forbidden"), error: { status: 403 } });

async function currencies() {
	const settings = require("../../controllers/catalog/products/settings");
	const base = await require("../../controllers/orders/currency").getBase();
	const list = ((await settings.get("currencies")).list || []).map((c) => c.code);
	return [...new Set([base, ...list])];
}

router.get("/finance/settlements/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await st.ready();
		if (!can(req)) return forbidden(req, res);
		res.render("pages/finance/settlements", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "add"), edit: can(req, "edit") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			currencies: await currencies(),
			settings: await st.getSettings(),
			today: st.today(),
		});
	} catch (e) {
		next(e);
	}
});

router.get("/finance/settlements/:type/:id/", auth.isAuthenticated, validate(vr.partyPage), async (req, res, next) => {
	try {
		await st.ready();
		if (!can(req)) return forbidden(req, res);
		res.render("pages/finance/settlements-party", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "add"), delete: can(req, "delete") },
			kinds: st.KINDS,
			bases: st.WRITEOFF_BASES,
			partyType: req.params.type,
			partyId: Number(req.params.id),
			organizations: await require("../../controllers/organizations/organizations").options(req),
			currencies: await currencies(),
			today: st.today(),
		});
	} catch (e) {
		next(e);
	}
});

router.get("/finance/settlements/:type/:id/act/", auth.isAuthenticated, validate(vr.actPage), async (req, res, next) => {
	try {
		await st.ready();
		if (!can(req)) return forbidden(req, res);
		const q = req.query || {};
		const data = await st.act(req, {
			party_type: req.params.type,
			id_party: Number(req.params.id),
			id_organization: Number(q.org) || 0,
			currency: String(q.currency || "").toUpperCase().slice(0, 3),
			id_contract: Number(q.contract) || null,
			from: String(q.from || ""),
			to: String(q.to || ""),
		});
		audit.log(req, { action: "export", module: "finance", entity: "settlement_act", id_entity: Number(req.params.id), count: data.lines.length });
		res.render("pages/finance/settlements-act", { i18n: req, user: req.user, act: data });
	} catch (e) {
		if (e.status) return res.status(e.status).render("pages/error/404", { message: req.__(e.message), error: { status: e.status } });
		next(e);
	}
});

router.post("/api/finance/settlements/aging/", auth.isAuthenticated, validate(vr.aging), handle("view", async (req) => st.aging(req, req.body)));
router.post("/api/finance/settlements/party/", auth.isAuthenticated, validate(vr.party), handle("view", async (req) => st.party(req, req.body.party_type, Number(req.body.id_party), req.body)));
router.post(
	"/api/finance/settlements/adjust/",
	auth.isAuthenticated,
	validate(vr.adjust),
	handle("add", async (req) => {
		const r = await st.adjust(req, req.body);
		audit.log(req, { action: "create", module: "finance", entity: `settlement_${req.body.offset ? "offset" : req.body.action || "adjustment"}`, id_entity: Number(req.body.id_party), count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/settlements/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await st.removeManual(req, req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "settlement_adjustment", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/settlements/settings/", auth.isAuthenticated, validate(vr.empty), handle("view", async () => ({ settings: await st.getSettings() })));
router.post(
	"/api/finance/settlements/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	handle("edit", async (req) => {
		const r = await st.saveSettings(req.body, req.user.userId || req.user.id);
		audit.log(req, { action: "update", module: "finance", entity: "settlement_settings", id_entity: 0, count: 1 });
		return { settings: r };
	})
);
router.post(
	"/api/finance/settlements/rebuild/",
	auth.isAuthenticated,
	validate(vr.empty),
	handle("edit", async (req) => {
		// Довго на великій базі — у фоні; результат у журналі
		st.rebuild().catch((e) => logging.error("[settlements rebuild]", e));
		audit.log(req, { action: "update", module: "finance", entity: "settlement_rebuild", id_entity: 0, count: 1 });
		return { started: true };
	})
);

module.exports = router;
