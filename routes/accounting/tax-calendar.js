"use strict";

/**
 * Облік → Податковий календар (controllers/accounting/tax-calendar.js). Право accounting.taxes.
 *   /finance/tax-calendar/ — обов'язки за рік: строки, стани, суми, сплата, недоїмка, переплата
 *   POST /api/finance/tax-calendar/ | save/ | delete/ | log/ | settings/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/tax-calendar");
const tc = require("../../controllers/accounting/tax-calendar");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;

const can = (req, action = "view") => auth.hasPermission(req, "accounting.taxes", action);
const run = (action, fn) => async (req, res) => {
	try {
		await tc.ready();
		if (!can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("taxcal.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "taxcal.e.server", e.vars || {}) });
	}
};

router.get("/finance/tax-calendar/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await tc.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("taxcal.e.forbidden"), error: { status: 403 } });
		const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name)), '') AS name, email FROM \`${P}users\` WHERE active IN (1, 3) ORDER BY last_name, first_name, id`);
		res.render("pages/accounting/tax-calendar", {
			i18n: req, user: req.user, header: { navbar: "finance" }, kinds: tc.KINDS, statuses: tc.STATUSES,
			perm: { edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: (await require("../../controllers/organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short })),
			users: users.map((u) => ({ id: Number(u.id), name: u.name || u.email })),
		});
	} catch (e) {
		next(e);
	}
});
// Назви з пакета країни — ключі текстів: перекладаються мовою користувача
router.post("/api/finance/tax-calendar/", auth.isAuthenticated, validate(vr.list), run("view", async (req, b) => {
	const r = await tc.list(req, b);
	return {
		...r,
		rows: r.rows.map((x) => ({ ...x, name: x.source === "manual" ? x.title : req.__(x.title, { n: x.qty || "" }) })),
		totals: r.totals.map((x) => ({ ...x, name: req.__(x.name) })),
		taxes: r.taxes.map((x) => ({ ...x, name: req.__(x.name) })),
	};
}));
router.post("/api/finance/tax-calendar/log/", auth.isAuthenticated, validate(vr.byId), run("view", (req, b) => tc.log(req, b.id)));
router.post("/api/finance/tax-calendar/save/", auth.isAuthenticated, validate(vr.save), run("edit", async (req, b) => {
	const r = await tc.save(req, b);
	audit.log(req, { action: b.id ? "update" : "create", module: "accounting", entity: "tax_obligation", id_entity: r.id, count: 1 });
	return r;
}));
router.post("/api/finance/tax-calendar/delete/", auth.isAuthenticated, validate(vr.byId), run("delete", async (req, b) => {
	const r = await tc.remove(req, b.id);
	audit.log(req, { action: "delete", module: "accounting", entity: "tax_obligation", id_entity: b.id, count: 1 });
	return r;
}));
router.post("/api/finance/tax-calendar/settings/", auth.isAuthenticated, validate(vr.settings), run("edit", async (req, b) => {
	const r = await tc.saveSettings(req, b);
	audit.log(req, { action: "update", module: "accounting", entity: "tax_calendar_settings", id_entity: b.id_organization, count: 1 });
	return r;
}));

module.exports = router;
