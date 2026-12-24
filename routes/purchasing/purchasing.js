"use strict";

/**
 * Закупівлі (controllers/purchasing): заявки, потреби, запити цін.
 *   GET  /catalog/stock/requisitions/ | new/ | :id/      GET /catalog/stock/rfq/ | new/ | :id/
 *   POST /api/purchasing/requisitions/list/ | get/ | save/ | approve/ | status/ | delete/ | needs/ | products/ | orders/ | settings/
 *   POST /api/purchasing/rfq/list/ | get/ | from-needs/ | save/ | quote/ | send/ | status/ | delete/ | award/
 *   GET  /finance/bills/ (?id= відкрити, ?po= / ?requisition= / ?edo= новий), /catalog/stock/supplier-rating/,
 *        /catalog/stock/purchase-orders/:id/discrepancies/ (?document=) — акт розбіжностей
 *   POST /api/purchasing/bills/list/ | get/ | prefill/ | save/ | approve/ | status/ | delete/ | pay-options/ | pay/ | link/ | unlink/ | settings/
 *   POST /api/purchasing/orders/info/ | finish/ | resolve/ — розбіжності й документи замовлення; rating/list/ | settings/
 * Права: products.requisitions, products.rfq, finance.bills (view / add / edit / delete). Платіжна інструкція — ще й finance.payments add. Замовлення постачальникам із заявки чи рішення
 * запиту — ще й products.stock add. Погодити заявку без маршруту погодження — products.requisitions edit.
 */
const express = require("express");
const router = express.Router();
const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/purchasing/purchasing");
const C = require("../../controllers/purchasing/common");
const R = require("../../controllers/purchasing/requisitions");
const Q = require("../../controllers/purchasing/rfq");
const B = require("../../controllers/purchasing/bills");
const DS = require("../../controllers/purchasing/discrepancies");
const RT = require("../../controllers/purchasing/rating");

const REQ = "products.requisitions";
const RFQ = "products.rfq";
const BILL = "finance.bills";
const STOCK = "products.stock";
const ENTITY = { [REQ]: "purchase_requisition", [RFQ]: "purchase_rfq", [BILL]: "purchase_bill", [STOCK]: "purchase_order" };
const can = (req, slug, action) => auth.hasPermission(req, slug, action);
const langOf = (req) => req.user.id_lang || 1;
const permsOf = (req, slug) => ({ add: can(req, slug, "add"), edit: can(req, slug, "edit"), delete: can(req, slug, "delete"), rfq: can(req, RFQ, "add"), orders: can(req, "products.stock", "add"), rfqView: can(req, RFQ, "view"), stock: can(req, "products.stock", "view"), requisitions: can(req, REQ, "view") });
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("purchasing.e.forbidden"), error: { status: 403 } });

/** api(шлях, право, схема, обробник, назва дії журналу) */
function api(path, slug, action, schema, fn, log) {
	router.post(`/api/purchasing/${path}`, auth.isAuthenticated, validate(schema), async (req, res) => {
		try {
			await C.ready();
			if (!can(req, slug, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("purchasing.e.forbidden") });
			const r = await fn(req, req.body || {});
			if (log) audit.log(req, { action: log, module: "products", entity: ENTITY[slug], id_entity: Number((r && r.id) || req.body.id) || null, count: 1 });
			res.json({ ok: true, ...r });
		} catch (e) {
			if (!e.status) logging.error(e);
			res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "purchasing.e.server", e.vars || {}) });
		}
	});
}
const needOrders = (req) => {
	if (!can(req, "products.stock", "add")) throw C.httpErr(403, "purchasing.e.orders_right");
};
const saveAction = (req) => (req.body && req.body.id ? "edit" : "add");

/* ═══ Сторінки ═══ */
async function refs(req) {
	const { pool, T } = C;
	const settings = require("../../controllers/catalog/products/settings");
	const base = await require("../../controllers/orders/currency").getBase();
	const [organizations, [warehouses], [suppliers], [departments], [items], cur, config] = await Promise.all([
		require("../../controllers/organizations/organizations").options(req),
		pool.query(`SELECT id, name, id_organization FROM ${T.w} WHERE deleted_at IS NULL AND status = 1 AND type NOT IN ('consigned', 'custody', 'tolling') ORDER BY priority, sort_order, id`),
		pool.query(`SELECT id, name, email, currency FROM ${T.s} WHERE deleted_at IS NULL AND status = 1 ORDER BY name LIMIT 3000`),
		pool.query(`SELECT id, name FROM ${T.dep} ORDER BY name`),
		pool.query(`SELECT id, name FROM ${T.it} WHERE active = 1 AND direction <> 'in' AND code <> 'transfer' ORDER BY sort_order, name`),
		settings.get("currencies"),
		C.getSettings(),
	]);
	return { organizations: organizations.map((o) => ({ id: Number(o.id), name: o.name_short, currency: o.base_currency || base, is_default: !!Number(o.is_default) })), warehouses, suppliers, departments, items, currencies: [...new Set([base, ...((cur && cur.list) || []).map((c) => c.code)])], settings: config, today: C.today() };
}
function page(path, view, slug, isNew) {
	router.get(path, auth.isAuthenticated, ...(path.includes(":id") ? [validate(vr.id)] : []), async (req, res, next) => {
		try {
			await C.ready();
			if (!can(req, slug, isNew ? "add" : "view")) return forbidden(req, res);
			const id = isNew || !req.params.id ? 0 : Number(req.params.id);
			if (id) await (slug === RFQ ? Q : R).get(req, id);
			res.render(view, { i18n: req, user: req.user, header: { navbar: "catalog", subnavbar: "products_stock" }, perm: permsOf(req, slug), docId: id, ...(await refs(req)) });
		} catch (e) {
			if (e.status === 404) return next();
			if (e.status === 403) return forbidden(req, res);
			next(e);
		}
	});
}
page("/catalog/stock/requisitions/", "pages/purchasing/requisitions", REQ);
page("/catalog/stock/requisitions/new/", "pages/purchasing/requisition", REQ, true);
page("/catalog/stock/requisitions/:id/", "pages/purchasing/requisition", REQ);
page("/catalog/stock/rfq/", "pages/purchasing/rfqs", RFQ);
page("/catalog/stock/rfq/new/", "pages/purchasing/rfq", RFQ, true);
page("/catalog/stock/rfq/:id/", "pages/purchasing/rfq", RFQ);

/* ═══ Заявки ═══ */
api("requisitions/list/", REQ, "view", vr.list, (req, b) => R.list(req, b));
api("requisitions/get/", REQ, "view", vr.byId, async (req, b) => ({ row: await R.get(req, b.id) }));
api("requisitions/save/", REQ, saveAction, vr.save, (req, b) => R.save(req, b), "update");
api("requisitions/approve/", REQ, "edit", vr.byId, (req, b) => R.approve(req, b.id), "update");
api("requisitions/status/", REQ, "edit", vr.status, (req, b) => R.setStatus(req, b.id, b.status), "update");
api("requisitions/delete/", REQ, "delete", vr.byId, (req, b) => R.remove(req, b.id), "delete");
api("requisitions/needs/", REQ, "view", vr.needs, async (req, b) => ({ rows: await R.needs(req, b) }));
api("requisitions/products/", REQ, "view", vr.products, async (req, b) => ({ rows: await C.products(b.q, langOf(req)) }));
api("requisitions/orders/", REQ, "edit", vr.orders, (req, b) => (needOrders(req), R.toOrders(req, b)), "create");
api("requisitions/settings/", REQ, "edit", vr.settings, async (req, b) => ({ settings: await C.saveSettings(req, b) }), "update");

/* ═══ Запити цін ═══ */
api("rfq/list/", RFQ, "view", vr.list, (req, b) => Q.list(req, b));
api("rfq/get/", RFQ, "view", vr.byId, async (req, b) => ({ row: await Q.get(req, b.id) }));
api("rfq/products/", RFQ, "view", vr.products, async (req, b) => ({ rows: await C.products(b.q, langOf(req)) }));
api("rfq/from-needs/", RFQ, "add", vr.fromNeeds, (req, b) => Q.fromNeeds(req, b), "create");
api("rfq/save/", RFQ, saveAction, vr.rfqSave, (req, b) => Q.save(req, b), "update");
api("rfq/quote/", RFQ, "edit", vr.quote, (req, b) => Q.saveQuote(req, b), "update");
api("rfq/send/", RFQ, "edit", vr.send, (req, b) => Q.send(req, b, (k, v) => req.__(`purchasing.${k}`, v || {})), "update");
api("rfq/status/", RFQ, "edit", vr.status, (req, b) => Q.setStatus(req, b.id, b.status), "update");
api("rfq/delete/", RFQ, "delete", vr.byId, (req, b) => Q.remove(req, b.id), "delete");
api("rfq/award/", RFQ, "edit", vr.award, (req, b) => (needOrders(req), Q.award(req, b)), "update");

/* ═══ Рахунки постачальників ═══ */
router.get("/finance/bills/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await C.ready();
		if (!can(req, BILL, "view")) return forbidden(req, res);
		const perm = { add: can(req, BILL, "add"), edit: can(req, BILL, "edit"), delete: can(req, BILL, "delete"), pay: can(req, "finance.payments", "add"), payments: can(req, "finance.payments", "view"), stock: can(req, STOCK, "view"), money: can(req, "finance.money", "view"), edo: can(req, "finance.edo", "view") };
		res.render("pages/purchasing/bills", { i18n: req, user: req.user, header: { navbar: "finance" }, perm, ...(await refs(req)) });
	} catch (e) {
		next(e);
	}
});
api("bills/list/", BILL, "view", vr.billList, (req, b) => B.list(req, b));
api("bills/get/", BILL, "view", vr.byId, async (req, b) => ({ row: await B.get(req, b.id) }));
/** Рахунок з електронного документа: треба бачити й самі документи */
const edoSeen = (req, b) => {
	if (Number(b.id_edo) && !can(req, "finance.edo", "view")) throw Object.assign(new Error("edo.e.forbidden"), { status: 403 });
};
api("bills/prefill/", BILL, "add", vr.prefill, async (req, b) => (edoSeen(req, b), { row: await B.prefill(req, b) }));
api("bills/save/", BILL, saveAction, vr.billSave, async (req, b) => (edoSeen(req, b), B.save(req, b)), "update");
api("bills/approve/", BILL, "edit", vr.byId, (req, b) => B.approve(req, b.id), "update");
api("bills/status/", BILL, "edit", vr.status, (req, b) => B.setStatus(req, b.id, b.status), "update");
api("bills/delete/", BILL, "delete", vr.byId, (req, b) => B.remove(req, b.id), "delete");
api("bills/pay-options/", BILL, "edit", vr.byId, (req, b) => B.payOptions(req, b.id));
api("bills/pay/", BILL, "edit", vr.pay, (req, b) => {
	if (!can(req, "finance.payments", "add")) throw C.httpErr(403, "purchasing.e.forbidden");
	return B.pay(req, b);
}, "update");
api("bills/link/", BILL, "edit", vr.link, (req, b) => B.linkOperation(req, b), "update");
api("bills/unlink/", BILL, "edit", vr.unlink, (req, b) => B.unlink(req, b), "update");
api("bills/settings/", BILL, "edit", vr.settings, async (req, b) => ({ settings: await C.saveSettings(req, { bill_check: b.bill_check, tolerance: b.tolerance }) }), "update");

/* ═══ Замовлення: розбіжності, документи ═══ */
const costOf = (req) => can(req, "products.cost", "view");
/** Без права на собівартість ціни й суми не віддаються */
function hidePrices(r) {
	r.discrepancies.forEach((d) => ((d.price_order = null), (d.price_fact = null)));
	r.match = null;
	r.bills = [];
	return r;
}
api("orders/info/", STOCK, "view", vr.byId, async (req, b) => {
	const r = await B.forOrder(b.id, langOf(req));
	return { row: costOf(req) ? r : hidePrices(r) };
});
api("orders/finish/", STOCK, "edit", vr.finish, async (req, b) => {
	const po = require("../../controllers/catalog/products/purchase-orders");
	await po.assertAccess(req, b.id);
	return po.finish(b.id, b, { idUser: C.me(req) });
}, "update");
api("orders/resolve/", STOCK, "edit", vr.resolve, (req, b) => DS.resolve(b), "update");
router.get("/catalog/stock/purchase-orders/:id/discrepancies/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	try {
		if (!can(req, STOCK, "view")) return forbidden(req, res);
		const doc = /^\d+$/.test(String((req.query || {}).document || "")) ? Number(req.query.document) : null;
		res.render("pages/purchasing/discrepancy-act", { i18n: req, d: await DS.act(req.params.id, doc, langOf(req)), cost: costOf(req) });
	} catch (e) {
		if (e.status === 404) return next();
		next(e);
	}
});

/* ═══ Рейтинг ═══ */
router.get("/catalog/stock/supplier-rating/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await C.ready();
		if (!can(req, STOCK, "view")) return forbidden(req, res);
		res.render("pages/purchasing/rating", { i18n: req, user: req.user, header: { navbar: "catalog", subnavbar: "products_stock" }, perm: { edit: can(req, STOCK, "edit") } });
	} catch (e) {
		next(e);
	}
});
api("rating/list/", STOCK, "view", vr.rating, (req, b) => RT.list(req, b));
api("rating/settings/", STOCK, "edit", vr.settings, async (req, b) => ({ settings: await C.saveSettings(req, { weights: b.weights || {} }) }), "update");

module.exports = router;
