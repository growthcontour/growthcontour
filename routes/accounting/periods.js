"use strict";

/**
 * Облік → Книги і періоди (controllers/accounting/periods.js, controllers/accounting/numbering.js).
 *   /finance/periods/                       — фінансові роки й періоди, дата заборони, книги, нумерація
 *   POST /api/finance/periods/ | years/create/ | years/delete/ | status/ | lock/ | check/
 *   POST /api/finance/periods/locks/ | locks/save/ | locks/delete/   — особисті дати заборони користувачів і груп
 *   POST /api/finance/periods/ledgers/save/ | ledgers/delete/
 *   POST /api/finance/periods/sequences/ | sequences/save/ | sequences/delete/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/periods");
const per = require("../../controllers/accounting/periods");
const num = require("../../controllers/accounting/numbering");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.periods", action);
const run = (action, fn) => async (req, res) => {
	try {
		await per.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("periods.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "periods.e.server", e.vars || {}) });
	}
};
const addOrEdit = (req) => (req.body.id ? "edit" : "add");
const log = (req, action, entity, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
	} catch (e) {}
};

/** Користувачі й групи для особистих дат заборони */
async function lockTargets(iso) {
	const pool = require("../../config/database/connection_pool");
	const P = require("../../config/config").get("configDatabase").prefix;
	const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name)), '') AS name FROM \`${P}users\` WHERE active = 1 ORDER BY name`);
	const [groups] = await pool.query(`SELECT g.id, (SELECT gl.name FROM \`${P}users_groups_lang\` gl JOIN \`${P}languages\` ln ON ln.id = gl.id_lang WHERE gl.id_group = g.id ORDER BY (ln.iso = ?) DESC LIMIT 1) AS name FROM \`${P}users_groups\` g WHERE g.active = 1 ORDER BY name`, [iso]);
	return { users: users.map((u) => ({ id: Number(u.id), name: u.name || `#${u.id}` })), groups: groups.map((g) => ({ id: Number(g.id), name: g.name || `#${g.id}` })) };
}

router.get("/finance/periods/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await per.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("periods.e.forbidden"), error: { status: 403 } });
		const charts = await require("../../controllers/accounting/charts").charts(typeof req.getLocale === "function" ? req.getLocale() : "en");
		res.render("pages/accounting/periods", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			charts: charts.rows.map((c) => ({ id: c.id, name: c.name })),
			resets: num.RESETS,
			people: await lockTargets(typeof req.getLocale === "function" ? req.getLocale() : "en"),
			thisYear: new Date().getFullYear(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/periods/", auth.isAuthenticated, validate(vr.org), run("view", (req) => per.state(req, req.body.id_organization)));
router.post(
	"/api/finance/periods/years/create/",
	auth.isAuthenticated,
	validate(vr.year),
	run("add", async (req) => {
		const r = await per.createYear(req, req.body.id_organization, req.body.year);
		log(req, "create", "fiscal_year", r.id, { code: r.code });
		return r;
	})
);
router.post(
	"/api/finance/periods/years/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await per.removeYear(req, req.body.id);
		log(req, "delete", "fiscal_year", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/periods/status/",
	auth.isAuthenticated,
	validate(vr.status),
	run("edit", async (req) => {
		const r = await per.setStatus(req, req.body.id, req.body.status);
		log(req, "update", "accounting_period", req.body.id, { status: r.status, from: r.from });
		return r;
	})
);
router.post(
	"/api/finance/periods/lock/",
	auth.isAuthenticated,
	validate(vr.lock),
	run("edit", async (req) => {
		const r = await per.saveLock(req, req.body.id_organization, req.body);
		log(req, "update", "accounting_lock", req.body.id_organization, r);
		return r;
	})
);
router.post("/api/finance/periods/locks/", auth.isAuthenticated, validate(vr.org), run("view", (req) => per.personalLocks(req, req.body.id_organization)));
router.post(
	"/api/finance/periods/locks/save/",
	auth.isAuthenticated,
	validate(vr.personalLock),
	run("edit", async (req) => {
		const r = await per.savePersonalLock(req, req.body.id_organization, req.body);
		log(req, "update", "accounting_lock_personal", req.body.id_scope, { scope: req.body.scope, id_organization: req.body.id_organization, lock_date: req.body.lock_date || null });
		return r;
	})
);
router.post(
	"/api/finance/periods/locks/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("edit", async (req) => {
		const r = await per.removePersonalLock(req, req.body.id);
		log(req, "delete", "accounting_lock_personal", req.body.id);
		return r;
	})
);
router.post("/api/finance/periods/check/", auth.isAuthenticated, validate(vr.check), run("view", (req) => per.check(req, req.body.id_organization, req.body.date)));

router.post(
	"/api/finance/periods/ledgers/save/",
	auth.isAuthenticated,
	validate(vr.ledger),
	run(addOrEdit, async (req) => {
		const r = await per.saveLedger(req, Number(req.body.id) || 0, req.body);
		log(req, req.body.id ? "update" : "create", "accounting_ledger", r.id);
		return r;
	})
);
router.post(
	"/api/finance/periods/ledgers/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await per.removeLedger(req, req.body.id);
		log(req, "delete", "accounting_ledger", req.body.id);
		return r;
	})
);

router.post("/api/finance/periods/sequences/", auth.isAuthenticated, validate(vr.empty), run("view", () => num.list()));
router.post(
	"/api/finance/periods/sequences/save/",
	auth.isAuthenticated,
	validate(vr.sequence),
	run("edit", async (req) => {
		const r = await num.save(Number(req.body.id) || 0, req.body);
		log(req, req.body.id ? "update" : "create", "numbering_sequence", r.id, { format: req.body.format, next_value: req.body.next_value || null });
		return r;
	})
);
router.post(
	"/api/finance/periods/sequences/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	run("delete", async (req) => {
		const r = await num.remove(req.body.id);
		log(req, "delete", "numbering_sequence", req.body.id);
		return r;
	})
);

module.exports = router;
