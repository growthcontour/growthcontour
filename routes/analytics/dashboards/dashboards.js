"use strict";

/**
 * Аналітика → Дашборди: власні й спільні дашборди з віджетів (controllers/analytics/dashboards.js).
 * Право analytics.dashboards (view — дивитись і створювати свої). Дані кожного віджета — за правами розділу.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/analytics/dashboards");
const dash = require("../../../controllers/analytics/dashboards");
const { heavyApiLimiter } = require("../../../middlewares/rate-limiters");

const SLUG = dash.SLUG;
const uid = (req) => Number(req.user.userId || req.user.id);
const canOf = (req) => (slug, a = "view") => auth.hasPermission(req, slug, a);
const need = (req, res, next) => (auth.hasPermission(req, SLUG, "view") ? next() : res.status(403).json({ ok: false, message: req.__("dashboards.e.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "dashboards.e.server") });
	}
};

/** Підпис з перекладу або запасний текст, якщо ключа немає */
const tr = (req, key, fallback) => {
	const v = req.__(key);
	return v === key ? fallback : v;
};

/** Каталог редактора з підписами мовою користувача */
function labelled(req) {
	const c = dash.catalog(canOf(req));
	return {
		datasets: c.datasets.map((d) => ({
			key: d.key,
			label: req.__("dashboards.ds." + d.key),
			measures: d.measures.map((m) => ({ ...m, label: req.__("dashboards.m." + d.key + "." + m.key) })),
			dims: d.dims.map((k) => ({ key: k, label: tr(req, "dashboards.dim." + d.key + "." + k, req.__("dashboards.dim.common." + k)) })),
		})),
		charts: c.charts.map((k) => ({ key: k, label: req.__("dashboards.chart." + k) })),
		periods: c.periods.map((k) => ({ key: k, label: req.__("dashboards.period." + k) })),
		widths: c.widths,
	};
}

router.get("/analytics/dashboards/", auth.isAuthenticated, auth.checkPermission(SLUG, "view"), validate(vr.analyticsDashboardsPage), async (req, res) => {
	try {
		const settings = await require("../../../controllers/catalog/products/settings").getAll();
		res.render("pages/analytics/dashboards", {
			i18n: req,
			user: req.user,
			header: { navbar: "analytics" },
			cat: labelled(req),
			currency: (settings.prices && settings.prices.base_currency) || "",
			open: parseInt(req.query.id, 10) || 0,
		});
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("dashboards.e.server"));
	}
});

router.post("/api/analytics/dashboards/list/", auth.isAuthenticated, heavyApiLimiter, need, validate(vr.analyticsDashboardsList), handle(async (req) => ({ rows: await dash.list(uid(req)) })));
router.post("/api/analytics/dashboards/get/", auth.isAuthenticated, heavyApiLimiter, need, validate(vr.analyticsDashboardsGet), handle(async (req) => ({ dashboard: await dash.get(parseInt((req.body || {}).id, 10) || 0, uid(req)) })));
router.post("/api/analytics/dashboards/save/", auth.isAuthenticated, heavyApiLimiter, need, validate(vr.analyticsDashboardsSave), handle(async (req) => ({ id: await dash.save(req.body || {}, uid(req), canOf(req)) })));
router.post(
	"/api/analytics/dashboards/delete/",
	auth.isAuthenticated,
	heavyApiLimiter,
	need,
	validate(vr.analyticsDashboardsDelete),
	handle(async (req) => {
		await dash.remove(parseInt((req.body || {}).id, 10) || 0, uid(req));
		return {};
	})
);
router.post("/api/analytics/dashboards/template/", auth.isAuthenticated, heavyApiLimiter, need, validate(vr.analyticsDashboardsTemplate), handle(async (req) => ({ widgets: dash.template(canOf(req)) })));

// Дані віджета: конфігурацію перевіряє сервер; підписи розрізів — мовою користувача
router.post(
	"/api/analytics/dashboards/data/",
	auth.isAuthenticated,
	heavyApiLimiter,
	need,
	validate(vr.analyticsDashboardsData),
	handle(async (req) => {
		const w = dash.cleanWidget((req.body || {}).widget, canOf(req));
		if (!w) throw Object.assign(new Error("dashboards.e.widget"), { status: 400 });
		const r = await dash.data(w, req.user, canOf(req), Number(req.user.id_lang) || 1);
		if (r.rows) {
			for (const x of r.rows) {
				if (x.label !== undefined && x.label !== null) continue;
				if (x.k === "") x.label = req.__("dashboards.empty_value");
				else if (w.dim === "weekday") x.label = req.__("dashboards.weekday." + x.k);
				else if (w.dim === "hour") x.label = String(x.k).padStart(2, "0") + ":00";
				else if (r.raw) x.label = tr(req, "dashboards.v." + w.dim + "." + x.k, x.k);
				else x.label = x.k;
			}
		}
		return { widget: w, data: r };
	})
);

router.post(
	"/api/analytics/dashboards/values/",
	auth.isAuthenticated,
	heavyApiLimiter,
	need,
	validate(vr.analyticsDashboardsValues),
	handle(async (req) => {
		const b = req.body || {};
		const rows = await dash.values(String(b.dataset || ""), String(b.dim || ""), req.user, canOf(req), Number(req.user.id_lang) || 1);
		for (const r of rows) if (!r.name) r.name = r.raw ? tr(req, "dashboards.v." + b.dim + "." + r.id, r.id) : r.id;
		return { rows };
	})
);

module.exports = router;