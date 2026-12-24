"use strict";

/**
 * Фінанси → Бюджети (controllers/finance/budgets.js).
 *   /finance/budgets/          — список бюджетів і версій
 *   /finance/budgets/summary/  — зведений план-факт чинних бюджетів організацій
 *   /finance/budgets/:id/      — картка: план, план-факт, порівняння, погодження
 *   POST /api/finance/budgets/list/ | get/ | summary/ | refs/ | create/ | save/ | approve/ | version/ | remove/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/budgets");
const B = require("../../controllers/finance/budgets");
const audit = require("../../controllers/common/audit");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const can = (req, action = "view") => auth.hasPermission(req, B.PAGE.slug, action);
const handle = (action, fn, log) => async (req, res) => {
	try {
		await B.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("budgets.e.forbidden") });
		const r = await fn(req);
		if (log) audit.log(req, { action: log, module: "finance", entity: "budget", id_entity: r.id || req.body.id, count: 1 });
		res.json({ ok: true, ...r });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, code: e.code, message: req.__(e.status ? e.message : "budgets.e.server", e.vars || {}) });
	}
};
const page = (view, data) => async (req, res, next) => {
	try {
		await B.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("budgets.e.forbidden"), error: { status: 403 } });
		const extra = await data(req);
		res.render(view, {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			kinds: B.kindsFor(req).map((k) => ({ key: k, dims: B.KINDS[k].dims, scope: B.KINDS[k].scope })),
			scenarios: B.SCENARIOS,
			organizations: (await require("../../controllers/organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short, is_default: !!o.is_default })),
			year: Number(require("../../controllers/finance/settlements").today().slice(0, 4)),
			...extra,
		});
	} catch (e) {
		if (e.status) return res.status(e.status).render("pages/error/404", { message: req.__(e.message, e.vars || {}), error: { status: e.status } });
		next(e);
	}
};
async function currencies(req) {
	const base = await require("../../controllers/orders/currency").getBase();
	const acc = await require("../../controllers/finance/money").accounts(req, { activeOnly: true, withBalance: false });
	return [...new Set([base, ...acc.map((a) => a.currency)])];
}

router.get(
	"/finance/budgets/",
	auth.isAuthenticated,
	page("pages/finance/budgets", async (req) => {
		const [[departments], [projects]] = await Promise.all([pool.query(`SELECT id, name FROM \`${P}company_departments\` WHERE status = 1 ORDER BY sort_order, name`), pool.query(`SELECT id, CONCAT(code, ' · ', name) AS name FROM \`${P}projects\` WHERE deleted_at IS NULL ORDER BY name`)]);
		return { departments, projects, currencies: await currencies(req) };
	})
);
router.get("/finance/budgets/summary/", auth.isAuthenticated, page("pages/finance/budget", async (req) => ({ id: null, currencies: await currencies(req) })));
router.get(
	"/finance/budgets/:id/",
	auth.isAuthenticated,
	validate(vr.page),
	// Доступ до організації й виду перевіряється до показу сторінки
	page("pages/finance/budget", async (req) => ({ id: (await B.get(req, req.params.id, { fact: false })).budget.id, currencies: [] }))
);

router.post("/api/finance/budgets/list/", auth.isAuthenticated, validate(vr.list), handle("view", (req) => B.list(req, req.body)));
router.post("/api/finance/budgets/get/", auth.isAuthenticated, validate(vr.get), handle("view", (req) => B.get(req, req.body.id, req.body)));
router.post("/api/finance/budgets/summary/", auth.isAuthenticated, validate(vr.summary), handle("view", (req) => B.summary(req, req.body)));
router.post("/api/finance/budgets/refs/", auth.isAuthenticated, validate(vr.refs), handle("view", (req) => B.refs(req, req.body)));
router.post("/api/finance/budgets/create/", auth.isAuthenticated, validate(vr.create), handle("add", (req) => B.create(req, req.body), "create"));
router.post("/api/finance/budgets/save/", auth.isAuthenticated, validate(vr.save), handle("edit", (req) => B.save(req, req.body), "update"));
router.post("/api/finance/budgets/approve/", auth.isAuthenticated, validate(vr.byId), handle("edit", (req) => B.approve(req, req.body.id), "approve"));
router.post("/api/finance/budgets/version/", auth.isAuthenticated, validate(vr.byId), handle("add", (req) => B.newVersion(req, req.body.id), "create"));
router.post("/api/finance/budgets/remove/", auth.isAuthenticated, validate(vr.byId), handle("delete", (req) => B.remove(req, req.body.id), "delete"));

module.exports = router;
