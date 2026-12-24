const express = require("express");
const router = express.Router();

const authorizationControllers = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/common/audit-routes");
const connection_pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");

const P = config.get("configDatabase").prefix;
const canView = (req) => authorizationControllers.hasPermission(req, "system.audit", "view");

router.get("/audit/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canView(req)) return res.status(403).render("pages/error/404", { message: req.__("audit.e.forbidden"), error: { status: 403 } });
	try {
		const [users] = await connection_pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users ORDER BY name`);
		// Фільтри — лише дії й модулі, що вже є в журналі
		const [actions] = await connection_pool.query(`SELECT DISTINCT action FROM ${P}audit_log ORDER BY action`);
		const [modules] = await connection_pool.query(`SELECT DISTINCT module FROM ${P}audit_log WHERE module <> '' ORDER BY module`);
		res.render("pages/audit/index", { i18n: req, user: req.user, header: { navbar: "settings" }, users, actions: actions.map((r) => r.action), modules: modules.map((r) => r.module) });
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("audit.e.server"));
	}
});

router.post("/api/audit/list/", authorizationControllers.isAuthenticated, validate(vr.auditList), async (req, res) => {
	if (!canView(req)) return res.status(403).json({ ok: false, error: req.__("audit.e.forbidden") });
	try {
		res.json(await audit.list(req.body || {}));
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("audit.e.server") });
	}
});

/* ─── Повний журнал змін записів (controllers/common/trail.js) ─── */

const trail = require("../../controllers/common/trail");
// Собівартість товару видно лише з правом products.cost
const hideFor = (req) => {
	const cost = authorizationControllers.hasPermission(req, "products.cost", "view");
	const money = authorizationControllers.hasPermission(req, "projects.finance", "view");
	return (entity, c) => (!cost && entity.startsWith("products") && /^cost/.test(c)) || (!money && (entity === "projects_rates" || ((entity === "projects" || entity === "tasks_time") && /(_rate|^budget_|^retainer_)/.test(c))));
};
const canRevert = (req) => authorizationControllers.hasPermission(req, "system.audit", "edit");

router.get("/audit/changes/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canView(req)) return res.status(403).render("pages/error/404", { message: req.__("changes.e.forbidden"), error: { status: 403 } });
	try {
		const [users] = await connection_pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${P}users ORDER BY name`);
		res.render("pages/audit/changes", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			users,
			groups: trail.GROUPS,
			sources: trail.SOURCES,
			entities: Object.keys(trail.TRACKED),
			canRevert: canRevert(req),
			trailState: trail.status(),
		});
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("changes.e.server"));
	}
});

router.post("/api/audit/changes/", authorizationControllers.isAuthenticated, validate(vr.auditChanges), async (req, res) => {
	if (!canView(req)) return res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });
	try {
		const r = await trail.list(req.body || {});
		await trail.describe(r.data, req, hideFor(req));
		res.json({ ok: true, ...r });
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("changes.e.server") });
	}
});

router.post("/api/audit/changes/:id/revert/", authorizationControllers.isAuthenticated, validate(vr.auditRevert), async (req, res) => {
	if (!canRevert(req)) return res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });
	try {
		await trail.revert(Number(req.params.id), !!req.body.force);
		res.json({ ok: true });
	} catch (e) {
		if (e.status) return res.status(e.status).json({ ok: false, error: req.__("changes." + e.message.replace(/^trail\./, ""), { fields: (e.fields || []).join(", ") }), conflict: e.message === "trail.e.conflict" });
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("changes.e.server") });
	}
});

router.post("/api/audit/changes/verify/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canView(req)) return res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });
	try {
		await trail.chain();
		res.json({ ok: true, result: await trail.verify() });
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("changes.e.server") });
	}
});

router.post("/api/audit/changes/triggers/", authorizationControllers.isAuthenticated, async (req, res) => {
	if (!canRevert(req)) return res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });
	res.json({ ok: true, state: await trail.ensureTriggers() });
});

/* ─── Історія змін у картці запису ───
 * Права — ті самі, що на перегляд картки: ліди, клієнти, замовлення — загальні правила розділів у server.js
 * (шлях .../trail/ дозволено з правом перегляду і з урахуванням "лише свої"), угоди і звернення — їхні перевірки тут.
 */
const dealsAccess = require("../../controllers/deals/access");
const supportAccess = require("../../controllers/support/access");
const productsView = (req, res, next) =>
	authorizationControllers.hasPermission(req, "products.list", "view") ? next() : res.status(403).json({ ok: false, error: req.__("changes.e.forbidden") });

const cardHistory = (entity) => async (req, res) => {
	try {
		const b = req.body || {};
		const r = await trail.list({ entity, key: String(req.params.id), page: b.page, size: b.size || 30 });
		await trail.describe(r.data, req, hideFor(req));
		res.json({ ok: true, ...r });
	} catch (e) {
		logging.error(e);
		res.status(500).json({ ok: false, error: req.__("changes.e.server") });
	}
};
const auth = authorizationControllers.isAuthenticated;
router.post("/api/deals/:id/trail/", auth, validate(vr.cardTrail), dealsAccess.need("view"), dealsAccess.guard, cardHistory("deals"));
router.post("/api/clients/:id/trail/", auth, validate(vr.cardTrail), cardHistory("clients"));
router.post("/api/leads/:id/trail/", auth, validate(vr.cardTrail), cardHistory("leads"));
router.post("/api/orders/:id/trail/", auth, validate(vr.cardTrail), cardHistory("orders"));
router.post("/api/support/tickets/:id/trail/", auth, validate(vr.cardTrail), supportAccess.guard, cardHistory("support_tickets"));
router.post("/api/catalog/products/:id/trail/", auth, validate(vr.cardTrail), productsView, cardHistory("products"));

module.exports = router;
