"use strict";

/**
 * Аналітика: сторінка /analytics/ і дані для неї та для головної.
 * Усі дані — через кеш (controllers/analytics/cache.js): готові відповіді, без важких запитів на кожне відкриття.
 * Право analytics: view — бачити; edit — "Оновити дані" (перерахунок кешу).
 *
 * Старі адреси головної (/api/analytics/summary/ тощо) збережені й відповідають тим самим форматом, але теж із кешу.
 */
const express = require("express");
const security = require("../../../controllers/security/log");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging").child("analytics");
const cache = require("../../../controllers/analytics/cache");
const sales = require("../../../controllers/analytics/sales");
const reports = require("../../../controllers/analytics/reports");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/analytics/routes");

const SLUG = "analytics";
const can = (req, action) => auth.hasPermission(req, SLUG, action);
const need = (action) => (req, res, next) => (can(req, action) ? next() : res.status(403).json({ ok: false, message: req.__("catalog.common.forbidden") }));
const lang = (req) => req.user.id_lang || 1;
const fail = (req, res, e) => {
	if (!e.status) logging.error(e);
	res.status(e.status || 500).json({ ok: false, message: e.status ? e.message : req.__("catalog.common.server_error") });
};

router.get("/analytics/", auth.isAuthenticated, (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/analytics/index", { i18n: req, user: req.user, header: { navbar: "analytics" }, perms: { edit: can(req, "edit") } });
});

/**
 * Дані розділу з кешу: { ok, data, built_at, cached }.
 * body: фільтр сторінки + group (товари), metric / limit (ТОП товарів), fresh (лише з правом edit).
 */
router.post("/api/analytics/data/:name/", auth.isAuthenticated, need("view"), validate(vr.data), async (req, res) => {
	try {
		const b = req.body || {};
		const name = String(req.params.name);
		const r = await cache.get(name, b, { lang: lang(req), group: b.group }, { fresh: !!b.fresh && can(req, "edit") });
		const data = name === "top_products" ? sales.topProductsView(r.data, b.metric, Math.min(50, Math.max(1, parseInt(b.limit, 10) || 10))) : r.data;
		res.json({ ok: true, data, built_at: r.built_at, cached: r.cached });
	} catch (e) {
		fail(req, res, e);
	}
});

/* ─── Старі адреси головної: той самий формат відповіді ─── */

const LEGACY = {
	summary: "summary",
	timeseries: "timeseries",
	statuses: "statuses",
	channels: "channels",
	"top-products": "top_products",
	funnel: "funnel",
	"abandoned-carts": "carts",
	"integration-health": "health",
};
for (const [path, name] of Object.entries(LEGACY)) {
	router.post(`/api/analytics/${path}/`, auth.isAuthenticated, need("view"), validate(vr.filters), async (req, res) => {
		try {
			const b = req.body || {};
			const r = await cache.get(name, b, { lang: lang(req) });
			res.json(name === "top_products" ? sales.topProductsView(r.data, b.metric, Math.min(50, Math.max(1, parseInt(b.limit, 10) || 10))) : r.data);
		} catch (e) {
			fail(req, res, e);
		}
	});
}
// Розділи сторінки /analytics/ (попередня адреса)
router.post("/api/analytics/section/:name/", auth.isAuthenticated, need("view"), validate(vr.data), async (req, res) => {
	try {
		const b = req.body || {};
		res.json((await cache.get(String(req.params.name), b, { lang: lang(req), group: b.group })).data);
	} catch (e) {
		fail(req, res, e);
	}
});

router.post("/api/analytics/integrations/", auth.isAuthenticated, need("view"), validate(vr.empty), async (req, res) => {
	try {
		res.json(await sales.integrations());
	} catch (e) {
		fail(req, res, e);
	}
});

/* ─── Кеш: стан і ручне оновлення ─── */

router.post("/api/analytics/cache/status/", auth.isAuthenticated, need("view"), validate(vr.empty), (req, res) => res.json({ ok: true, ...cache.status() }));

router.post("/api/analytics/cache/refresh/", auth.isAuthenticated, need("edit"), validate(vr.empty), (req, res) => {
	const st = cache.status();
	if (!st.running) {
		cache.warm("full");
		require("../../../controllers/common/audit").log(req, { action: "analytics_refresh", module: "analytics", entity: "analytics_cache", count: 1 });
	}
	res.json({ ok: true, ...cache.status() });
});

/* ─── Excel ─── */

// Книга рахується наживо (усі розділи) — одночасно не більше однієї, щоб не перевантажити базу
let exporting = false;
router.get("/api/analytics/export/", auth.isAuthenticated, need("view"), validate(vr.export), security.exportTracked("analytics"), async (req, res) => {
	if (exporting) return res.status(429).type("text/plain; charset=utf-8").send(req.__("analytics.export.busy"));
	exporting = true;
	try {
		const q = req.query || {};
		const f = sales.parseFilters({ ...q, integrations: q.integrations ? String(q.integrations).split(",") : undefined });
		const t = (k) => req.__("analytics.export." + k);
		const labels = { sheets: {}, cols: {} };
		["summary", "sales", "statuses", "channels", "products", "delivery", "payments", "clients", "cohorts", "top_clients", "managers", "returns", "automation"].forEach((k) => (labels.sheets[k] = t("sheets." + k)));
		Object.keys(req.__("analytics.export.cols")).forEach((k) => (labels.cols[k] = t("cols." + k)));
		const wb = await reports.workbook(f, lang(req), labels);
		res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
		res.setHeader("Content-Disposition", `attachment; filename="analytics_${f.date_from}_${f.date_to}.xlsx"`);
		await wb.xlsx.write(res);
		res.end();
	} catch (e) {
		logging.error(e);
		if (!res.headersSent) res.status(500).send(req.__("catalog.common.server_error"));
	} finally {
		exporting = false;
	}
});

/* ─── Наскрізна аналітика: /analytics/marketing/ (право analytics; внесення витрат — analytics edit) ─── */
const marketing = require("../../../controllers/analytics/marketing");
const ordersAccess = require("../../../controllers/orders/access");
const mkt = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (e.status && String(e.message).startsWith("analytics.")) return res.status(e.status).json({ ok: false, message: req.__(e.message) });
		fail(req, res, e);
	}
};

router.get("/analytics/marketing/", auth.isAuthenticated, async (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	const [integrations] = await require("../../../config/database/connection_pool")
		.query(`SELECT id, name FROM ${require("../../../config/config").get("configDatabase").prefix}settings_integrations ORDER BY name`)
		.catch(() => [[]]);
	res.render("pages/analytics/marketing", { i18n: req, user: req.user, header: { navbar: "analytics" }, perms: { edit: can(req, "edit"), cost: auth.hasPermission(req, "products.cost", "view") }, integrations });
});
router.post(
	"/api/analytics/marketing/report/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.marketing),
	mkt(async (req) => {
		const r = await marketing.report(req.body || {}, ordersAccess.scope(req, "o"));
		// Без права "Собівартість товарів" — без собівартості й прибутку
		if (!auth.hasPermission(req, "products.cost", "view")) {
			const strip = (x) => {
				for (const k of ["cogs", "delivery", "pay_fee", "profit", "margin", "net", "romi", "no_cost"]) delete x[k];
				return x;
			};
			r.rows.forEach(strip);
			strip(r.totals);
		}
		return r;
	})
);
router.post("/api/analytics/marketing/spend/", auth.isAuthenticated, need("view"), validate(vr.marketing), mkt((req) => marketing.spendList(req.body || {})));
router.post("/api/analytics/marketing/spend/save/", auth.isAuthenticated, need("edit"), validate(vr.spendSave), mkt((req) => marketing.spendSave(req.body || {}, req.user.userId || req.user.id)));
router.post("/api/analytics/marketing/spend/:id/delete/", auth.isAuthenticated, need("edit"), validate(vr.id), mkt((req) => marketing.spendRemove(parseInt(req.params.id, 10) || 0)));
router.post("/api/analytics/marketing/sources/", auth.isAuthenticated, need("view"), validate(vr.empty), mkt(() => marketing.sources()));

/* ─── Прибуток замовлення (картка замовлення; право products.cost) ─── */
router.post("/api/orders/:id/profit/", auth.isAuthenticated, validate(vr.id), async (req, res) => {
	try {
		const id = parseInt(req.params.id, 10) || 0;
		if (!auth.hasPermission(req, "products.cost", "view") || !(await ordersAccess.visible(req, [id]))) return res.status(403).json({ ok: false, message: req.__("catalog.common.forbidden") });
		const r = await require("../../../controllers/orders/profit").forOrder(id);
		if (!r) return res.status(404).json({ ok: false, message: req.__("catalog.common.not_found") });
		res.json({ ok: true, ...r });
	} catch (e) {
		fail(req, res, e);
	}
});

/* ─── План продажів і KPI менеджерів (controllers/analytics/plans.js) ─── */
const plans = require("../../../controllers/analytics/plans");
router.get("/analytics/plans/", auth.isAuthenticated, (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/analytics/plans", {
		i18n: req,
		user: req.user,
		header: { navbar: "analytics" },
		perms: { edit: can(req, "edit") },
		metrics: plans.METRICS,
		period: plans.currentPeriod(),
		baseCurrency: require("../../../controllers/orders/currency").BASE_CURRENCY,
	});
});
router.post("/api/analytics/plans/", auth.isAuthenticated, need("view"), validate(vr.plans), async (req, res) => {
	try {
		res.json({ ok: true, ...(await plans.report(req.body || {})) });
	} catch (e) {
		fail(req, res, e);
	}
});
router.post("/api/analytics/plans/rating/", auth.isAuthenticated, need("view"), validate(vr.plans), async (req, res) => {
	try {
		res.json({ ok: true, ...(await plans.rating(req.body || {})) });
	} catch (e) {
		fail(req, res, e);
	}
});
router.post("/api/analytics/plans/save/", auth.isAuthenticated, need("edit"), validate(vr.plansSave), async (req, res) => {
	try {
		res.json(await plans.save(req.body || {}, req.user.userId || req.user.id));
	} catch (e) {
		fail(req, res, e);
	}
});
router.post("/api/analytics/plans/copy/", auth.isAuthenticated, need("edit"), validate(vr.plansCopy), async (req, res) => {
	try {
		res.json(await plans.copyPrevious((req.body || {}).period, req.user.userId || req.user.id));
	} catch (e) {
		fail(req, res, e);
	}
});

/* ─── Передача конверсій у Meta / Google (controllers/analytics/conversions.js) ─── */
const conversions = require("../../../controllers/analytics/conversions");
const audit = require("../../../controllers/common/audit");
// Помилки контролера — ключі перекладу
const failT = (req, res, e) => fail(req, res, e.status ? Object.assign(e, { message: req.__(e.message) }) : e);
router.get("/analytics/conversions/", auth.isAuthenticated, async (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	try {
		res.render("pages/analytics/conversions", { i18n: req, user: req.user, header: { navbar: "analytics" }, perms: { edit: can(req, "edit") }, settings: await conversions.publicSettings() });
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("analytics.conversions.e.server"));
	}
});
router.post("/api/analytics/conversions/log/", auth.isAuthenticated, need("view"), validate(vr.convLog), async (req, res) => {
	try {
		res.json({ ok: true, ...(await conversions.log(req.body || {})) });
	} catch (e) {
		failT(req, res, e);
	}
});
router.post("/api/analytics/conversions/save/", auth.isAuthenticated, need("edit"), validate(vr.convSave), async (req, res) => {
	try {
		const settings = await conversions.saveSettings(req.body || {});
		audit.log(req, { action: "save", module: "analytics", entity: "conversions", id_entity: 1, count: 1 });
		res.json({ ok: true, settings });
	} catch (e) {
		failT(req, res, e);
	}
});
router.post("/api/analytics/conversions/test/", auth.isAuthenticated, need("edit"), validate(vr.convTest), async (req, res) => {
	try {
		res.json({ ok: true, result: await conversions.test(String((req.body || {}).platform || "")) });
	} catch (e) {
		failT(req, res, e);
	}
});
router.post("/api/analytics/conversions/retry/", auth.isAuthenticated, need("edit"), validate(vr.convRetry), async (req, res) => {
	try {
		res.json({ ok: true, ...(await conversions.retry((req.body || {}).ids)) });
	} catch (e) {
		failT(req, res, e);
	}
});

module.exports = router;
