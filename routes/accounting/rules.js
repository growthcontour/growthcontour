"use strict";

/**
 * Облік → Правила проведення (controllers/accounting/posting.js).
 *   /finance/rules/                       — правила за планом рахунків, черга проведення, перевірка документа
 *   POST /api/finance/rules/ | history/ | save/ | delete/ | defaults/ | queue/ | queue/retry/ | queue/run/ | test/
 *   POST /api/finance/rules/repost/ (перепроведення за період) | reposts/ (хід) | backdated/ | backdated/resolve/ (зміни "заднім числом")
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/rules");
const ps = require("../../controllers/accounting/posting");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.rules", action);
const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const run = (action, fn) => async (req, res) => {
	try {
		await ps.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("rules.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "rules.e.server", e.vars || {}) });
	}
};
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};

router.get("/finance/rules/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await ps.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("rules.e.forbidden"), error: { status: 403 } });
		const charts = await require("../../controllers/accounting/charts").charts(lang(req));
		res.render("pages/accounting/rules", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			charts: charts.rows.map((c) => ({ id: c.id, code: c.code, name: c.name })),
			organizations: await require("../../controllers/organizations/organizations").options(req),
			docTypes: ps.docTypes(),
			sources: [...ps.PROVIDERS.keys()],
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/rules/", auth.isAuthenticated, validate(vr.chart), run("view", async (req) => ({ rows: await ps.rules(req.body.id_chart, { history: !!req.body.history }) })));
router.post("/api/finance/rules/history/", auth.isAuthenticated, validate(vr.history), run("view", async (req) => ({ rows: await ps.ruleHistory(req.body.id_chart, req.body.code) })));
router.post(
	"/api/finance/rules/save/",
	auth.isAuthenticated,
	validate(vr.rule),
	run(
		(req) => (req.body.id ? "edit" : "add"),
		async (req) => {
			const r = await ps.saveRule(req, req.body);
			log(req, req.body.id ? "update" : "create", "posting_rule", r.id, { version: r.version });
			return r;
		}
	)
);
router.post(
	"/api/finance/rules/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await ps.removeRule(req.body.id);
		log(req, "delete", "posting_rule", req.body.id, r);
		return r;
	})
);
router.post(
	"/api/finance/rules/defaults/",
	auth.isAuthenticated,
	validate(vr.chart),
	run("add", async (req) => {
		// Нові типові правила можуть потребувати нових рахунків шаблону; налаштування наявних рахунків не змінюються
		const charts = require("../../controllers/accounting/charts");
		await charts.installMissing(req.body.id_chart, lang(req));
		const r = await ps.installDefaults(req.body.id_chart, lang(req));
		log(req, "create", "posting_rule", null, { defaults: r.added });
		return r;
	})
);
router.post("/api/finance/rules/queue/", auth.isAuthenticated, validate(vr.queue), run("view", (req) => ps.queue(req.body)));
router.post("/api/finance/rules/queue/retry/", auth.isAuthenticated, validate(vr.empty), run("edit", () => ps.retryErrors()));
router.post("/api/finance/rules/queue/run/", auth.isAuthenticated, validate(vr.empty), run("edit", () => ps.processQueue(200)));
router.post(
	"/api/finance/rules/repost/",
	auth.isAuthenticated,
	validate(vr.repost),
	run("edit", async (req) => {
		const r = await ps.startRepost(req, req.body);
		log(req, "repost", "posting_queue", r.id, req.body);
		return r;
	})
);
router.post("/api/finance/rules/reposts/", auth.isAuthenticated, validate(vr.empty), run("view", (req) => ps.reposts(req)));
router.post(
	"/api/finance/rules/backdated/",
	auth.isAuthenticated,
	validate(vr.empty),
	run("view", async (req) => {
		const r = await require("../../controllers/accounting/impact").list(req);
		return { rows: r.rows.map((x) => ({ ...x, blockers: x.blockers.map((b) => ({ ...b, name: b.name ? [req.__(b.name, b.vars || {}), b.status_key ? req.__(b.status_key) : ""].filter(Boolean).join(" · ") : "" })) })) };
	})
);
router.post(
	"/api/finance/rules/backdated/resolve/",
	auth.isAuthenticated,
	validate(vr.resolve),
	run("edit", async (req) => {
		const r = await require("../../controllers/accounting/impact").resolve(req, req.body.id, req.body.action);
		log(req, req.body.action, "accounting_backdated", req.body.id, r);
		return r;
	})
);
router.post("/api/finance/rules/test/", auth.isAuthenticated, validate(vr.test), run("view", (req) => ps.dryRun(req.body.source_type, req.body.source_id)));

module.exports = router;
