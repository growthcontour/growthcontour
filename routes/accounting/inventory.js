"use strict";

/**
 * Облік → Запаси (controllers/accounting/inventory.js).
 *   /finance/inventory/                         — залишки у вартісній оцінці, рухи, партії FIFO, додаткові витрати, черга переоцінки
 *   POST /api/finance/inventory/balances/ | movements/ | layers/ | landed/ | receipts/
 *   POST /api/finance/inventory/landed/save/ | landed/delete/ | queue/ | recalc/ | retry/
 * Метод оцінки і база розподілу — облікова політика організації (/finance/policy/).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/inventory");
const inv = require("../../controllers/accounting/inventory");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.inventory", action);
const idLang = (req) => Number(req.user && (req.user.id_lang || req.user.idLang)) || 1;
const run = (action, fn) => async (req, res) => {
	try {
		await inv.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("inventory.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "inventory.e.server", e.vars || {}) });
	}
};
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, details });
	} catch (e) {}
};

router.get("/finance/inventory/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await inv.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("inventory.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [whs] = await pool.query(`SELECT id, name, type, id_organization FROM \`${P}products_warehouses\` WHERE deleted_at IS NULL ORDER BY sort_order, name`);
		const cx = await require("../../controllers/catalog/products/pricing").currencyCtx();
		res.render("pages/accounting/inventory", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			warehouses: require("../../controllers/authorization/access-scope").filter(req, "warehouses", whs).map((w) => ({ id: Number(w.id), name: w.name, transit: w.type === "transit", id_organization: w.id_organization ? Number(w.id_organization) : null })),
			currencies: [cx.base, ...cx.list.map((c) => c.code)],
			canPolicy: auth.hasPermission(req, "accounting.policy", "view"),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/inventory/balances/", auth.isAuthenticated, validate(vr.balances), run("view", (req) => inv.balances(req, req.body, idLang(req))));
router.post("/api/finance/inventory/movements/", auth.isAuthenticated, validate(vr.movements), run("view", (req) => inv.movements(req, req.body, idLang(req))));
router.post("/api/finance/inventory/layers/", auth.isAuthenticated, validate(vr.layers), run("view", (req) => inv.layers(req, req.body, idLang(req))));
router.post("/api/finance/inventory/landed/", auth.isAuthenticated, validate(vr.landed), run("view", (req) => inv.landedList(req, req.body)));
router.post("/api/finance/inventory/receipts/", auth.isAuthenticated, validate(vr.receipts), run("view", (req) => inv.receipts(req, req.body.q)));
router.post(
	"/api/finance/inventory/landed/save/",
	auth.isAuthenticated,
	validate(vr.landedSave),
	run(
		(req) => (req.body.id ? "edit" : "add"),
		async (req) => {
			const r = await inv.saveLanded(req, req.body);
			log(req, req.body.id ? "update" : "create", "inventory_landed_cost", r.id, { id_document: req.body.id_document, amount: String(req.body.amount) });
			return r;
		}
	)
);
router.post(
	"/api/finance/inventory/landed/delete/",
	auth.isAuthenticated,
	validate(vr.remove),
	run("delete", async (req) => {
		const r = await inv.removeLanded(req, req.body.id);
		log(req, "delete", "inventory_landed_cost", req.body.id);
		return r;
	})
);
router.post("/api/finance/inventory/queue/", auth.isAuthenticated, validate(vr.empty), run("view", async (req) => ({ rows: await inv.policies(req), queue: await inv.queueInfo() })));
router.post(
	"/api/finance/inventory/recalc/",
	auth.isAuthenticated,
	validate(vr.recalc),
	run("edit", async (req) => {
		if (req.body.id_organization) {
			const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
			if (a && !a.includes(Number(req.body.id_organization))) throw Object.assign(new Error("inventory.e.forbidden"), { status: 403 });
		} else if (req.user && Array.isArray(req.user.organizations)) throw Object.assign(new Error("inventory.e.forbidden"), { status: 403 });
		const r = await inv.markAll(Number(req.body.id_organization) || null);
		log(req, "recalc", "inventory_valuation", req.body.id_organization || null, r);
		return r;
	})
);
router.post("/api/finance/inventory/retry/", auth.isAuthenticated, validate(vr.empty), run("edit", () => inv.retryErrors()));

/* ─── Митні декларації (controllers/accounting/customs.js) ─── */
const customs = require("../../controllers/accounting/customs");
router.post("/api/finance/inventory/customs/", auth.isAuthenticated, run("view", (req) => customs.list(req)));
router.post(
	"/api/finance/inventory/customs/save/",
	auth.isAuthenticated,
	validate(vr.customsSave),
	run(
		(req) => (req.body.id ? "edit" : "add"),
		async (req) => {
			const r = await customs.save(req, req.body, { duty: req.__("inventory.f.duty"), excise: req.__("inventory.f.excise"), fee: req.__("inventory.f.fee") });
			log(req, req.body.id ? "update" : "create", "customs_declaration", r.id, { number: req.body.number });
			return r;
		}
	)
);
router.post(
	"/api/finance/inventory/customs/delete/",
	auth.isAuthenticated,
	validate(vr.remove),
	run("delete", async (req) => {
		const r = await customs.remove(req, req.body.id);
		log(req, "delete", "customs_declaration", req.body.id);
		return r;
	})
);

/* ─── Комісійна торгівля: звіти комісіонера (controllers/accounting/commission.js) ─── */
const commission = require("../../controllers/accounting/commission");
router.post("/api/finance/inventory/commission/", auth.isAuthenticated, validate(vr.empty), run("view", (req) => commission.list(req)));
router.post("/api/finance/inventory/commission/preview/", auth.isAuthenticated, validate(vr.commissionPreview), run("view", (req) => commission.preview(req, req.body)));
router.post(
	"/api/finance/inventory/commission/save/",
	auth.isAuthenticated,
	validate(vr.commissionSave),
	run(
		(req) => (req.body.id ? "edit" : "add"),
		async (req) => {
			const r = await commission.save(req, req.body);
			log(req, req.body.id ? "update" : "create", "commission_report", r.id, { number: r.number });
			return r;
		}
	)
);
router.post(
	"/api/finance/inventory/commission/delete/",
	auth.isAuthenticated,
	validate(vr.remove),
	run("delete", async (req) => {
		const r = await commission.remove(req, req.body.id);
		log(req, "delete", "commission_report", req.body.id);
		return r;
	})
);
router.get("/finance/inventory/commission/:id/print/", auth.isAuthenticated, async (req, res, next) => {
	try {
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("inventory.e.forbidden"), error: { status: 403 } });
		res.render("pages/accounting/commission-print", { i18n: req, user: req.user, r: await commission.printData(req, Number(req.params.id) || 0, idLang(req)) });
	} catch (e) {
		if (!e.status) return next(e);
		res.status(e.status).render("pages/error/404", { message: req.__(e.message), error: { status: e.status } });
	}
});

module.exports = router;
