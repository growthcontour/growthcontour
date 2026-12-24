"use strict";

/**
 * Звіти: сторінка /reports/ (право reports.view), замовлення звіту, список готових, перегляд, завантаження.
 * Кожен звіт має ще й своє право (definitions.js → perm): без нього звіту немає в каталозі й не видно його результатів.
 * reports.edit — видаляти чужі звіти й надсилати розсилку на адреси поза компанією.
 * Збережені звіти: POST /api/reports/presets/ | presets/save/ | presets/delete/ | presets/run/ (controllers/reports/presets.js).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/reports/routes");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging").child("reports");
const jobs = require("../../controllers/reports/jobs");
const defs = require("../../controllers/reports/definitions");
const presets = require("../../controllers/reports/presets");
const audit = require("../../controllers/common/audit");
const security = require("../../controllers/security/log");

const P = config.get("configDatabase").prefix;
const need = (req, res, next) => (auth.hasPermission(req, "reports", "view") ? next() : res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") }));
const id = (v) => {
	const n = parseInt(v, 10);
	if (!(n > 0)) throw Object.assign(new Error("Bad id"), { status: 400 });
	return n;
};
const handle = (fn, wrap = true) => async (req, res) => {
	try {
		const r = await fn(req);
		res.json(wrap ? { ok: true, ...r } : r);
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message, e.vars || {}) : req.__("catalog.common.server_error"), errors: e.errors });
	}
};

router.get("/reports/", auth.isAuthenticated, async (req, res) => {
	if (!auth.hasPermission(req, "reports", "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden") });
	try {
		const lang = req.user.id_lang || 1;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [[statuses], [sites], [managers], [pipelines], [ledgers], currencies, base] = await Promise.all([
			pool.query(`SELECT s.id, sl.text AS name FROM ${P}orders_status s LEFT JOIN ${P}orders_status_lang sl ON sl.id_status = s.id AND sl.id_lang = ? ORDER BY s.id`, [lang]),
			pool.query(`SELECT id, name FROM ${P}settings_integrations ORDER BY name`),
			pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users WHERE active = 1 ORDER BY first_name, last_name`),
			pool.query(`SELECT p.id, COALESCE(pl.name, CONCAT('#', p.id)) AS name FROM ${P}leads_pipelines p LEFT JOIN ${P}leads_pipelines_lang pl ON pl.id_pipeline = p.id AND pl.id_lang = ? WHERE p.is_active = 1 ORDER BY p.sort, p.id`, [lang]),
			auth.hasPermission(req, "accounting.reports", "view") ? pool.query(`SELECT l.id, l.name, l.id_organization FROM ${P}accounting_ledgers l WHERE l.id_chart IS NOT NULL ORDER BY l.id`) : [[]],
			require("../../controllers/catalog/products/settings").get("currencies"),
			require("../../controllers/orders/currency").getBase(),
		]);
		res.render("pages/reports/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "reports" },
			catalog: jobs.allowed(req.user).map((d) => ({ key: d.key, group: d.group, params: d.params, title: req.__(d.title || `reports.r.${d.key}.title`), desc: req.__(d.desc || `reports.r.${d.key}.desc`) })),
			pdf: require("../../controllers/documents/pdf").available(),
			groups: defs.GROUPS,
			dicts: {
				statuses, sites, managers, pipelines,
				organizations: orgs.map((o) => ({ id: Number(o.id), name: o.name_short })),
				ledgers: ledgers.filter((l) => orgs.some((o) => Number(o.id) === Number(l.id_organization))).map((l) => ({ id: Number(l.id), name: [orgs.length > 1 ? (orgs.find((o) => Number(o.id) === Number(l.id_organization)) || {}).name_short : "", l.name].filter(Boolean).join(" · ") })),
				currencies: [...new Set([base, ...((currencies && currencies.list) || []).map((c) => c.code)])],
			},
			perms: { edit: auth.hasPermission(req, "reports", "edit") },
		});
	} catch (e) {
		logging.error(e);
		res.status(500).render("pages/error/404", {});
	}
});

router.post("/api/reports/jobs/", auth.isAuthenticated, need, validate(vr.reportsJobs), handle((req) => jobs.list(req, req.body || {}), false));
router.post("/api/reports/create/", auth.isAuthenticated, need, validate(vr.reportsCreate), handle((req) => jobs.create(req, req.body || {})));
router.post("/api/reports/jobs/:id/preview/", auth.isAuthenticated, need, validate(vr.jobsIdPreview), handle((req) => jobs.preview(req, id(req.params.id))));
router.post("/api/reports/jobs/:id/repeat/", auth.isAuthenticated, need, validate(vr.jobsIdRepeat), handle((req) => jobs.repeat(req, id(req.params.id))));
router.post("/api/reports/jobs/:id/delete/", auth.isAuthenticated, need, validate(vr.jobsIdDelete), handle((req) => jobs.remove(req, id(req.params.id))));

router.post("/api/reports/presets/", auth.isAuthenticated, need, validate(vr.presets), handle((req) => presets.list(req)));
router.post("/api/reports/presets/save/", auth.isAuthenticated, need, validate(vr.presetSave), handle(async (req) => {
	const r = await presets.save(req, req.body || {});
	audit.log(req, { action: req.body.id ? "update" : "create", module: "reports", entity: "report_preset", id_entity: r.id, count: 1, details: r.schedule ? { emails: r.schedule.emails } : undefined });
	return r;
}));
router.post("/api/reports/presets/delete/", auth.isAuthenticated, need, validate(vr.presetId), handle((req) => presets.remove(req, id(req.body.id))));
router.post("/api/reports/presets/run/", auth.isAuthenticated, need, validate(vr.presetId), handle((req) => presets.run(req, id(req.body.id))));

router.get("/api/reports/jobs/:id/download/", auth.isAuthenticated, need, validate(vr.jobsIdDownloadPage), security.exportTracked("report"), async (req, res) => {
	try {
		const f = await jobs.download(req, id(req.params.id));
		res.download(f.file, f.name);
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).type("text/plain; charset=utf-8").send(e.status ? req.__(e.message, e.vars || {}) : req.__("catalog.common.server_error"));
	}
});

module.exports = router;