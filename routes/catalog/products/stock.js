"use strict";

const express = require("express");
const { pick } = require("../../../helpers/security");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const audit = require("../../../controllers/common/audit");
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const settings = require("../../../controllers/catalog/products/settings");
const scope = require("../../../controllers/authorization/access-scope");
const docs = require("../../../controllers/catalog/products/stock-documents");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/catalog/products/stock-routes");

const { PURPOSES } = require("../../../validator/catalog/products/stock-documents");
const P = config.get("configDatabase").prefix;
const S = "products.stock";

const can = (req, slug, action) => auth.hasPermission(req, slug, action);
const need = (action) => (req, res, next) => (can(req, S, action) ? next() : res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") }));
const intId = (v) => {
	const n = parseInt(v, 10);
	if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("Invalid id"), { status: 400 });
	return n;
};
const langOf = (req) => req.user.id_lang || 1;
const permsOf = (req) => ({
	view: can(req, S, "view"),
	add: can(req, S, "add"),
	edit: can(req, S, "edit"),
	delete: can(req, S, "delete"),
	cost: can(req, "products.cost", "view"),
	locations: can(req, "products.warehouses", "view"),
});

const handle = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("catalog.common.server_error"), errors: e.errors, code: e.code && !String(e.code).startsWith("ER_") ? e.code : undefined, version: e.version });
	}
};

/** Рядки "Що дозамовити": лише склади користувача */
const linesAccess = (req) => (Array.isArray((req.body || {}).lines) ? req.body.lines : []).forEach((l) => scope.assert(req, "warehouses", l && l.id_warehouse));
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });

async function pageData(req) {
	const [[warehouses], [suppliers], [departments], [users], all] = await Promise.all([
		pool.query(`SELECT id, code, name, status, type FROM ${P}products_warehouses WHERE deleted_at IS NULL ORDER BY priority, sort_order, id`),
		pool.query(`SELECT id, name, code FROM ${P}products_suppliers WHERE deleted_at IS NULL AND status = 1 ORDER BY name LIMIT 1000`),
		pool.query(`SELECT id, name FROM ${P}company_departments ORDER BY name`),
		pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM ${P}users ORDER BY first_name, last_name LIMIT 1000`),
		settings.getAll(),
	]);
	return {
		i18n: req,
		user: req.user,
		header: { navbar: "catalog", subnavbar: "products_stock" },
		perms: permsOf(req),
		// Склади користувача; отримувачем переміщення може бути будь-який склад
		warehouses: scope.filter(req, "warehouses", warehouses),
		warehousesAll: warehouses,
		suppliers,
		departments,
		employees: users.map((u) => ({ id: u.id, name: u.name || u.email || `#${u.id}` })),
		purposes: PURPOSES,
		stockCfg: all.stock,
		currency: all.prices.base_currency,
	};
}

// ═══ СТОРІНКИ ══════════════════════════════════════════
router.get("/catalog/stock/documents/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/stock-documents", await pageData(req));
	} catch (e) {
		next(e);
	}
});

router.get("/catalog/stock/documents/new/:type/", auth.isAuthenticated, validate(vr.newDoc), async (req, res, next) => {
	if (!can(req, S, "add")) return forbidden(req, res);
	if (!pick(docs.PREFIX, req.params.type)) return next();
	try {
		res.render("pages/catalog/products/stock-document", { ...(await pageData(req)), documentId: null, documentType: req.params.type });
	} catch (e) {
		next(e);
	}
});

router.get("/catalog/stock/documents/:id/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	if (!/^\d+$/.test(req.params.id)) return next();
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/stock-document", { ...(await pageData(req)), documentId: parseInt(req.params.id, 10), documentType: null });
	} catch (e) {
		next(e);
	}
});

// Сканування з телефона в чернетку документа (controllers/catalog/products/stock-scan.js)
const scanLib = require("../../../controllers/catalog/products/stock-scan");
router.get("/catalog/stock/documents/:id/scan/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	if (!/^\d+$/.test(req.params.id)) return next();
	if (!can(req, S, "edit")) return forbidden(req, res);
	try {
		await docs.assertAccess(req, parseInt(req.params.id, 10));
		const doc = await scanLib.header(parseInt(req.params.id, 10));
		const [locations] = await pool.query(`SELECT id, code, name FROM ${P}products_warehouse_locations WHERE id_warehouse = ? AND status = 1 ORDER BY code LIMIT 5000`, [doc.id_warehouse]);
		res.render("pages/catalog/products/stock-scan", { i18n: req, user: req.user, header: { navbar: "catalog" }, doc, locations });
	} catch (e) {
		if (e.status === 404) return next();
		next(e);
	}
});
router.post("/api/catalog/products/stock/documents/:id/scan/lines/", auth.isAuthenticated, need("edit"), validate(vr.id), handle(async (req) => {
	const id = intId(req.params.id);
	await docs.assertAccess(req, id);
	const doc = await scanLib.header(id);
	return { ok: true, status: doc.status, version: doc.version, rows: await scanLib.lines(id, langOf(req)) };
}));
router.post("/api/catalog/products/stock/documents/:id/scan/", auth.isAuthenticated, need("edit"), validate(vr.scanAdd), handle(async (req) => {
	await docs.assertAccess(req, intId(req.params.id));
	return { ok: true, ...(await scanLib.add(intId(req.params.id), req.body || {}, langOf(req))) };
}));

// "Що дозамовити": нестача за точкою дозамовлення або за швидкістю продажів; чернетки надходження постачальнику
const reorder = require("../../../controllers/catalog/products/reorder");
router.get("/catalog/stock/reorder/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/reorder", await pageData(req));
	} catch (e) {
		next(e);
	}
});
router.post("/api/catalog/products/stock/reorder/list/", auth.isAuthenticated, need("view"), validate(vr.reorderList), handle(async (req) => {
	const rows = scope.filter(req, "warehouses", await reorder.list({ idLang: langOf(req), idWarehouse: parseInt((req.body || {}).id_warehouse, 10) || null }), (r) => r.id_warehouse);
	// Ціни постачальника — лише з правом на собівартість
	if (!can(req, "products.cost", "view")) rows.forEach((r) => r.supplier && (r.supplier.price = null));
	return { ok: true, rows };
}));
router.post("/api/catalog/products/stock/reorder/create/", auth.isAuthenticated, need("add"), validate(vr.reorderCreate), handle(async (req) => {
	linesAccess(req);
	const r = await reorder.createDrafts((req.body || {}).lines, { idUser: req.user.userId, perms: permsOf(req), comment: req.__("catalog.stock.reorder.comment") });
	audit.log(req, { action: "reorder_drafts", module: "products", entity: "stock_documents", count: r.created.length, details: { ids: r.created } });
	return { ok: true, ...r };
}));

// Звіти: маржа (право на собівартість) і оборотність / ABC / "мертвий" запас
const reports = require("../../../controllers/catalog/products/reports");
router.get("/catalog/reports/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		const [integrations] = await pool.query(`SELECT id, name FROM ${P}settings_integrations ORDER BY name`);
		res.render("pages/catalog/products/reports", { ...(await pageData(req)), integrations });
	} catch (e) {
		next(e);
	}
});
router.post("/api/catalog/products/reports/margin/", auth.isAuthenticated, need("view"), validate(vr.margin), handle(async (req) => {
	if (!can(req, "products.cost", "view")) throw Object.assign(new Error(req.__("catalog.common.forbidden")), { status: 403 });
	return { ok: true, ...(await reports.margin(req.body || {}, langOf(req))) };
}));
router.post("/api/catalog/products/reports/stock/", auth.isAuthenticated, need("view"), validate(vr.stockReport), handle(async (req) => {
	const r = await reports.stock(req.body || {}, langOf(req));
	// Вартість запасу — лише з правом на собівартість
	if (!can(req, "products.cost", "view")) {
		r.rows.forEach((x) => ((x.stock_value = null), (x.cost = null)));
		r.summary.stock_value = null;
		r.summary.dead_value = null;
	}
	return { ok: true, ...r };
}));

router.get("/catalog/stock/movements/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/stock-movements", await pageData(req));
	} catch (e) {
		next(e);
	}
});

// ═══ API ═══════════════════════════════════════════════
router.post("/api/catalog/products/stock/documents/list/", auth.isAuthenticated, need("view"), validate(vr.docsList), handle(async (req) => docs.list(req.body || {}, req)));
router.post("/api/catalog/products/stock/documents/:id/get/", auth.isAuthenticated, need("view"), validate(vr.id), handle(async (req) => {
	await docs.assertAccess(req, intId(req.params.id), "any");
	return { ok: true, row: await docs.get(intId(req.params.id), langOf(req), permsOf(req)) };
}));

router.post(
	"/api/catalog/products/stock/documents/save/",
	auth.isAuthenticated,
	validate(vr.docSave),
	(req, res, next) => need(req.body && req.body.id ? "edit" : "add")(req, res, next),
	handle(async (req) => {
		const id = req.body.id ? intId(req.body.id) : null;
		if (id) await docs.assertAccess(req, id);
		scope.assert(req, "warehouses", ((req.body || {}).header || {}).id_warehouse);
		const r = await docs.saveDraft(id, req.body, { idUser: req.user.userId, perms: permsOf(req) });
		audit.log(req, { action: id ? "update" : "create", module: "products", entity: "stock_document", id_entity: r.id, count: 1 });
		return { ok: true, id: r.id, version: r.version };
	})
);

router.post(
	"/api/catalog/products/stock/documents/:id/post/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.docAction),
	handle(async (req) => {
		const id = intId(req.params.id);
		await docs.assertAccess(req, id);
		await docs.post(id, req.body || {}, { idUser: req.user.userId });
		audit.log(req, { action: "update", module: "products", entity: "stock_document", id_entity: id, count: 1, details: { status: "posted" } });
		return { ok: true };
	})
);

router.post(
	"/api/catalog/products/stock/documents/:id/cancel/",
	auth.isAuthenticated,
	need("delete"),
	validate(vr.docAction),
	handle(async (req) => {
		const id = intId(req.params.id);
		await docs.assertAccess(req, id);
		const r = await docs.cancel(id, req.body || {}, { idUser: req.user.userId });
		audit.log(req, { action: "update", module: "products", entity: "stock_document", id_entity: id, count: 1, details: { status: "cancelled", cost_reverted: r.cost_reverted || 0 } });
		return { ok: true, cost_reverted: r.cost_reverted || 0, cost_skipped: r.cost_skipped || [] };
	})
);

router.post(
	"/api/catalog/products/stock/documents/:id/delete/",
	auth.isAuthenticated,
	need("delete"),
	validate(vr.id),
	handle(async (req) => {
		const id = intId(req.params.id);
		await docs.assertAccess(req, id);
		await docs.removeDraft(id);
		audit.log(req, { action: "delete", module: "products", entity: "stock_document", id_entity: id, count: 1 });
		return { ok: true };
	})
);

/* ─── Отримання переміщення з транзитом (D8) ─── */
router.post(
	"/api/catalog/products/stock/documents/:id/receive/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.docAction),
	handle(async (req) => {
		const id = intId(req.params.id);
		await docs.assertAccess(req, id, "to");
		await docs.receive(id, req.body || {}, { idUser: req.user.userId });
		audit.log(req, { action: "update", module: "products", entity: "stock_document", id_entity: id, count: 1, details: { status: "received" } });
		return { ok: true };
	})
);

/* ─── Терміни придатності (D7, controllers/catalog/products/expiry.js) ─── */
const expiry = require("../../../controllers/catalog/products/expiry");
router.get("/catalog/stock/expiry/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/stock-expiry", await pageData(req));
	} catch (e) {
		next(e);
	}
});
router.post("/api/catalog/products/stock/expiry/list/", auth.isAuthenticated, need("view"), validate(vr.expiryList), handle(async (req) => expiry.list(req.body || {}, langOf(req), permsOf(req), req)));
router.post("/api/catalog/products/stock/expiry/writeoff/", auth.isAuthenticated, need("add"), validate(vr.expiryWriteoff), handle(async (req) => {
	const r = await expiry.writeoffExpired(req.body || {}, { idUser: req.user.userId, perms: permsOf(req) }, (k, v) => req.__(k, v || {}), req);
	audit.log(req, { action: "create", module: "products", entity: "stock_document", count: r.created.length, details: { source: "expiry" } });
	return r;
}));

router.post("/api/catalog/products/stock/movements/list/", auth.isAuthenticated, need("view"), validate(vr.movements), handle(async (req) => docs.movements(req.body || {}, langOf(req), permsOf(req), req)));

/* ─── Замовлення постачальникам (controllers/catalog/products/purchase-orders.js) ─── */
const po = require("../../../controllers/catalog/products/purchase-orders");
// Тексти листа й друку — мовою системи (постачальник не має мови в системі)
const poT = (req) => (key, vars) => req.__("catalog.stock.po." + key, vars || {});

router.get("/catalog/stock/purchase-orders/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/purchase-orders", await pageData(req));
	} catch (e) {
		next(e);
	}
});
router.get("/catalog/stock/purchase-orders/new/", auth.isAuthenticated, async (req, res, next) => {
	if (!can(req, S, "add")) return forbidden(req, res);
	try {
		res.render("pages/catalog/products/purchase-order", { ...(await pageData(req)), row: null });
	} catch (e) {
		next(e);
	}
});
router.get("/catalog/stock/purchase-orders/:id/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	if (!/^\d+$/.test(req.params.id)) return next();
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		await po.assertAccess(req, parseInt(req.params.id, 10));
		const row = await po.get(parseInt(req.params.id, 10), langOf(req), permsOf(req));
		res.render("pages/catalog/products/purchase-order", { ...(await pageData(req)), row });
	} catch (e) {
		if (e.status === 404) return next();
		next(e);
	}
});
router.get("/catalog/stock/purchase-orders/:id/print/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	if (!/^\d+$/.test(req.params.id)) return next();
	if (!can(req, S, "view")) return forbidden(req, res);
	try {
		await po.assertAccess(req, parseInt(req.params.id, 10));
		const row = await po.get(parseInt(req.params.id, 10), langOf(req), permsOf(req));
		res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><title>${row.number}</title><style>body{font-family:Arial,sans-serif;font-size:13px;margin:24px}@media print{button{display:none}}</style></head><body><button type="button" id="po-print">${req.__("catalog.stock.po.print")}</button>${po.html(row, poT(req))}<script nonce="${res.locals.cspNonce || ""}">document.getElementById("po-print").addEventListener("click", () => window.print());</script></body></html>`);
	} catch (e) {
		if (e.status === 404) return next();
		next(e);
	}
});
router.post("/api/catalog/products/purchase-orders/list/", auth.isAuthenticated, need("view"), validate(vr.poList), handle(async (req) => po.list(req.body || {}, req)));
router.post(
	"/api/catalog/products/purchase-orders/save/",
	auth.isAuthenticated,
	validate(vr.poSave),
	(req, res, next) => need(req.body && req.body.id ? "edit" : "add")(req, res, next),
	handle(async (req) => {
		const id = req.body.id ? intId(req.body.id) : null;
		if (id) await po.assertAccess(req, id);
		scope.assert(req, "warehouses", ((req.body || {}).header || {}).id_warehouse);
		const r = await po.save(id, req.body || {}, { idUser: req.user.userId, cost: can(req, "products.cost", "view") });
		audit.log(req, { action: id ? "update" : "create", module: "products", entity: "purchase_order", id_entity: r.id, count: 1 });
		return { ok: true, ...r };
	})
);
router.post(
	"/api/catalog/products/purchase-orders/:id/status/",
	auth.isAuthenticated,
	validate(vr.poStatus),
	(req, res, next) => need((req.body || {}).status === "cancelled" ? "delete" : "edit")(req, res, next),
	handle(async (req) => {
		const id = intId(req.params.id);
		await po.assertAccess(req, id);
		await po.setStatus(id, String((req.body || {}).status || ""), req.body || {}, { idUser: req.user.userId });
		audit.log(req, { action: "update", module: "products", entity: "purchase_order", id_entity: id, count: 1, details: { status: req.body.status } });
		return { ok: true };
	})
);
router.post(
	"/api/catalog/products/purchase-orders/:id/receive/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.poReceive),
	handle(async (req) => {
		const id = intId(req.params.id);
		await po.assertAccess(req, id);
		const r = await po.receive(id, req.body || {}, { idUser: req.user.userId, perms: permsOf(req) });
		audit.log(req, { action: "update", module: "products", entity: "purchase_order", id_entity: id, count: 1, details: { received: r.id_document, posted: r.posted } });
		return r;
	})
);
router.post(
	"/api/catalog/products/purchase-orders/:id/send/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.id),
	handle(async (req) => {
		const id = intId(req.params.id);
		await po.assertAccess(req, id);
		const r = await po.send(id, req.body || {}, { idUser: req.user.userId, idLang: langOf(req) }, poT(req));
		audit.log(req, { action: "update", module: "products", entity: "purchase_order", id_entity: id, count: 1, details: { sent_to: r.to } });
		return r;
	})
);
router.post(
	"/api/catalog/products/purchase-orders/:id/delete/",
	auth.isAuthenticated,
	need("delete"),
	validate(vr.id),
	handle(async (req) => {
		const id = intId(req.params.id);
		await po.assertAccess(req, id);
		await po.remove(id);
		audit.log(req, { action: "delete", module: "products", entity: "purchase_order", id_entity: id, count: 1 });
		return { ok: true };
	})
);
router.post("/api/catalog/products/stock/reorder/create-po/", auth.isAuthenticated, need("add"), validate(vr.reorderCreate), handle(async (req) => {
	linesAccess(req);
	const r = await po.fromReorder((req.body || {}).lines, { idUser: req.user.userId, cost: can(req, "products.cost", "view"), comment: req.__("catalog.stock.reorder.comment") });
	audit.log(req, { action: "reorder_po", module: "products", entity: "purchase_orders", count: r.created.length, details: { ids: r.created } });
	return { ok: true, ...r };
}));

// Автоматичне дозамовлення зараз (controllers/catalog/products/auto-reorder.js; вручну — навіть якщо щоденний запуск вимкнено)
router.post("/api/catalog/products/stock/reorder/auto-run/", auth.isAuthenticated, need("add"), validate(vr.empty), handle(async (req) => {
	const r = await require("../../../controllers/catalog/products/auto-reorder").run({ force: true });
	audit.log(req, { action: "reorder_auto", module: "products", entity: "purchase_orders", count: (r.created || []).length, details: { ids: r.created || [] } });
	return { ok: true, created: r.created || [], sent: r.sent || 0 };
}));

module.exports = router;
