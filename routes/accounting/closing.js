"use strict";

/**
 * Облік → Закриття періоду і валютна переоцінка (controllers/accounting/closing.js).
 *   /finance/closing/                       — майстер закриття місяця, переоцінка, налаштування
 *   POST /api/finance/closing/state/ | runs/ | run/ | details/ | revert/ | settings/ | settings/save/
 *   POST /api/finance/closing/fx/ | fx/get/ | fx/preview/ | fx/run/ | fx/cancel/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/closing");
const cl = require("../../controllers/accounting/closing");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.closing", action);
const run = (action, fn) => async (req, res) => {
	try {
		await cl.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("closing.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "closing.e.server", e.vars || {}) });
	}
};
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, details });
	} catch (e) {}
};
/** Повідомлення кроків — мовою користувача */
const tr = (req, steps) =>
	Object.fromEntries(Object.entries(steps || {}).map(([k, v]) => [k, { ...v, text: v && v.message ? req.__(v.message, Object.fromEntries(Object.entries(v.vars || {}).map(([a, b]) => [a, String(b)]))) : "" }]));

router.get("/finance/closing/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await cl.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("closing.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [ledgers] = orgs.length ? await pool.query(`SELECT id, id_organization, name, currency, is_primary FROM \`${P}accounting_ledgers\` WHERE active = 1 AND id_organization IN (?) ORDER BY is_primary DESC, name`, [orgs.map((o) => o.id)]) : [[]];
		res.render("pages/accounting/closing", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			ledgers: ledgers.map((l) => ({ id: Number(l.id), id_organization: Number(l.id_organization), name: l.name, currency: l.currency, is_primary: !!l.is_primary })),
			steps: cl.STEPS,
			canPolicy: auth.hasPermission(req, "accounting.policy", "view"),
		});
	} catch (e) {
		next(e);
	}
});

router.post(
	"/api/finance/closing/state/",
	auth.isAuthenticated,
	validate(vr.period),
	run("view", async (req) => {
		const s = await cl.closeState(req, req.body.id_ledger, req.body.period);
		if (s.run) s.run.steps = tr(req, s.run.steps);
		return s;
	})
);
router.post("/api/finance/closing/details/", auth.isAuthenticated, validate(vr.details), run("view", (req) => cl.stepDetails(req, req.body.id_ledger, req.body.period, req.body.code, Number(req.user && (req.user.id_lang || req.user.idLang)) || 1)));
router.post("/api/finance/closing/runs/", auth.isAuthenticated, validate(vr.ledger), run("view", (req) => cl.closeRuns(req, req.body.id_ledger)));
router.post(
	"/api/finance/closing/run/",
	auth.isAuthenticated,
	validate(vr.step),
	run("edit", async (req) => {
		const r = await cl.runSteps(req, req.body.id_ledger, req.body.period, { code: req.body.code || null });
		log(req, "close", "accounting_period", req.body.id_ledger, { period: req.body.period, step: req.body.code || "all", done: r.done });
		return { ...r, steps: tr(req, r.steps) };
	})
);
router.post(
	"/api/finance/closing/revert/",
	auth.isAuthenticated,
	validate(vr.period),
	run("delete", async (req) => {
		const r = await cl.revert(req, req.body.id_ledger, req.body.period);
		log(req, "reopen", "accounting_period", req.body.id_ledger, { period: req.body.period });
		return r;
	})
);
/** Опис параметрів облікової політики, які діють у закритті (на поточний місяць) */
async function policySummary(req, idOrg) {
	const period = new Date().toISOString().slice(0, 7);
	const s = await cl.settingsFor(idOrg, period);
	let rateType = "";
	if (s.id_rate_type) {
		const t = (await require("../../controllers/finance/rates").types()).find((x) => Number(x.id) === s.id_rate_type);
		rateType = t ? t.name : String(s.id_rate_type);
	}
	const reserve = s.reserve_method === "aging" ? req.__("closing.reserve_aging", { rates: cl.RESERVE_BUCKETS.map((k) => s.reserve_rates[k]).join(" / ") }) : req.__("closing.reserve_none");
	return { rate_type: rateType, close_status: s.close_status, reserve, version: s.policy.version };
}
router.post(
	"/api/finance/closing/settings/",
	auth.isAuthenticated,
	validate(vr.org),
	run("view", async (req) => {
		const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
		if (a && !a.includes(Number(req.body.id_organization))) throw Object.assign(new Error("closing.e.forbidden"), { status: 403 });
		return { settings: await cl.getSettings(req.body.id_organization), policy: await policySummary(req, req.body.id_organization) };
	})
);
router.post(
	"/api/finance/closing/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	run("edit", async (req) => {
		const s = await cl.saveSettings(req, req.body.id_organization, req.body);
		log(req, "update", "accounting_close_settings", req.body.id_organization);
		return { settings: s };
	})
);
router.post("/api/finance/closing/fx/", auth.isAuthenticated, validate(vr.ledger), run("view", (req) => cl.fxRuns(req, req.body.id_ledger)));
router.post("/api/finance/closing/fx/get/", auth.isAuthenticated, validate(vr.id), run("view", (req) => cl.fxGet(req, req.body.id)));
router.post("/api/finance/closing/fx/preview/", auth.isAuthenticated, validate(vr.period), run("view", (req) => cl.fxPreview(req, req.body.id_ledger, req.body.period)));
router.post(
	"/api/finance/closing/fx/run/",
	auth.isAuthenticated,
	validate(vr.period),
	run("edit", async (req) => {
		const r = await cl.fxRun(req, req.body.id_ledger, req.body.period);
		log(req, "create", "fx_revaluation", r.id, { period: req.body.period, gain: r.gain, loss: r.loss });
		return r;
	})
);
router.post(
	"/api/finance/closing/fx/cancel/",
	auth.isAuthenticated,
	validate(vr.id),
	run("delete", async (req) => {
		const r = await cl.fxCancel(req, req.body.id);
		log(req, "cancel", "fx_revaluation", req.body.id);
		return r;
	})
);

module.exports = router;
