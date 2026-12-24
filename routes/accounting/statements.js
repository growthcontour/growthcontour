"use strict";

/**
 * Облік → Фінансова звітність (controllers/accounting/statements.js).
 *   /finance/statements/                       — звіти за формами, редактор форм
 *   POST /api/finance/statements/report/       — звіт (JSON)
 *   GET  /finance/statements/export/?format=xlsx|pdf&id_form&id_ledger&from&to&compare
 *   POST /api/finance/statements/forms/ | form/ | form/save/ | form/delete/ | form/reset/ | install/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/statements");
const st = require("../../controllers/accounting/statements");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.statements", action);
const lang = (req) => (typeof req.getLocale === "function" && req.getLocale()) || "en";
const run = (action, fn) => async (req, res) => {
	try {
		await st.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("statements.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "statements.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity: "report_form", id_entity: id || null, count: 1, details });
	} catch (e) {}
};
const texts = (req) => ({ row: req.__("statements.f.row"), code: req.__("statements.f.code"), generated: req.__("statements.generated"), total: req.__("statements.f.total"), change: req.__("statements.f.change"), locale: lang(req) });

router.get("/finance/statements/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await st.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("statements.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [ledgers] = orgs.length
			? await pool.query(`SELECT l.id, l.id_organization, l.name, l.currency, c.code AS chart FROM \`${P}accounting_ledgers\` l LEFT JOIN \`${P}accounting_charts\` c ON c.id = l.id_chart WHERE l.active = 1 AND l.id_organization IN (?) ORDER BY l.is_primary DESC, l.name`, [orgs.map((o) => o.id)])
			: [[]];
		res.render("pages/accounting/statements", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			ledgers: ledgers.map((l) => ({ id: Number(l.id), id_organization: Number(l.id_organization), name: l.name, currency: l.currency, chart: l.chart || "" })),
			forms: await st.forms(lang(req), { activeOnly: false }),
			kinds: st.KINDS,
			compares: st.COMPARE,
			pdf: require("../../controllers/documents/pdf").available(),
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/statements/report/", auth.isAuthenticated, validate(vr.report), run("view", (req) => st.compute(req, req.body, lang(req))));

router.get("/finance/statements/export/", auth.isAuthenticated, async (req, res) => {
	try {
		await st.ready();
		if (!can(req)) return res.status(403).send(req.__("statements.e.forbidden"));
		const q = req.query;
		const rep = await st.compute(req, { id_form: Number(q.id_form), id_ledger: Number(q.id_ledger), from: String(q.from || ""), to: String(q.to || ""), compare: String(q.compare || "none") }, lang(req));
		const name = `${rep.form.code}_${rep.columns[0].from}_${rep.columns[0].to}`;
		if (q.format === "pdf") {
			const buf = await st.toPdf(rep, texts(req));
			res.setHeader("Content-Type", "application/pdf");
			res.setHeader("Content-Disposition", `attachment; filename="${name}.pdf"`);
			return res.send(buf);
		}
		const buf = await st.toXlsx(rep, texts(req));
		res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
		res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
		res.send(buf);
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).send(req.__(e.status ? e.message : "statements.e.server", e.vars || {}));
	}
});

router.post("/api/finance/statements/forms/", auth.isAuthenticated, validate(vr.empty), run("view", async (req) => ({ rows: await st.forms(lang(req)) })));
router.post("/api/finance/statements/form/", auth.isAuthenticated, validate(vr.id), run("view", (req) => st.getForm(req.body.id, lang(req))));
router.post(
	"/api/finance/statements/form/save/",
	auth.isAuthenticated,
	validate(vr.save),
	run("edit", async (req) => {
		const r = await st.saveForm(req.body);
		log(req, req.body.id ? "update" : "create", r.id);
		return r;
	})
);
router.post(
	"/api/finance/statements/form/delete/",
	auth.isAuthenticated,
	validate(vr.id),
	run("delete", async (req) => {
		const r = await st.removeForm(req.body.id);
		log(req, "delete", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/statements/form/reset/",
	auth.isAuthenticated,
	validate(vr.id),
	run("edit", async (req) => {
		const r = await st.resetForm(req.body.id);
		log(req, "reset", req.body.id);
		return r;
	})
);
router.post("/api/finance/statements/install/", auth.isAuthenticated, validate(vr.empty), run("edit", () => st.installTemplates({ onlyMissing: true })));

module.exports = router;
