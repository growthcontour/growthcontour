"use strict";

/**
 * Облік → Облікова політика (controllers/accounting/policies.js).
 *   /finance/policy/                     — версії політики організації, редактор чернетки, порівняння з попередньою
 *   /finance/policy/print/?id=&format=   — друк наказу (html) або PDF (format=pdf)
 *   POST /api/finance/policy/state/ | get/ | save/ | delete/ | approve/ | revoke/
 * Право accounting.policy: view — перегляд і друк; add — нова версія; edit — зміна і затвердження чернетки;
 * delete — видалення чернетки, скасування затвердження останньої версії.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/policies");
const pol = require("../../controllers/accounting/policies");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, pol.PAGE, action);
const lang = (req) => (typeof req.getLocale === "function" && req.getLocale()) || "en";
const run = (action, fn) => async (req, res) => {
	try {
		await pol.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("policies.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "policies.e.server", e.vars || {}) });
	}
};
const log = (req, action, id, details) => {
	try {
		audit.log(req, { action, module: "accounting", entity: "accounting_policy", id_entity: id || null, count: 1, details });
	} catch (e) {}
};

/** Назви розділів, полів і варіантів ядра мовою користувача (поля пакетів мають свої назви в схемі) */
function labelsOf(req) {
	const out = { sections: {}, help: {}, fields: {}, options: {} };
	for (const k of pol.PROVISIONS) {
		out.sections[k] = req.__(`policies.p.${k}`);
		out.help[k] = req.__(`policies.h.${k}`);
	}
	for (const sec of pol.SECTIONS)
		for (const f of sec.fields) {
			out.fields[`${sec.key}.${f.key}`] = req.__(`policies.f.${sec.key}.${f.key}`);
			if (Array.isArray(f.options)) for (const o of f.options) out.options[`${sec.key}.${f.key}.${o}`] = req.__(`policies.v.${sec.key}.${f.key}.${o}`);
		}
	return out;
}

router.get("/finance/policy/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await pol.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("policies.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', last_name, first_name)), '') AS name, email FROM \`${P}users\` WHERE active IN (1, 3) ORDER BY last_name, first_name, id`);
		const types = await require("../../controllers/finance/rates").types({ activeOnly: true }).catch(() => []);
		const standards = {};
		for (const o of orgs) for (const c of pol.standardsFor(o.country)) standards[c] = pol.standardName(o.country, c, lang(req)) || req.__(`policies.standard.${c}`);
		res.render("pages/accounting/policies", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			selected: Number(req.query.org) || null,
			users: users.map((u) => ({ id: Number(u.id), name: u.name || u.email })),
			rateTypes: types.map((t) => ({ id: Number(t.id), name: t.name })),
			standards,
			labels: labelsOf(req),
			pdf: require("../../controllers/documents/pdf").available(),
			lang: lang(req),
		});
	} catch (e) {
		next(e);
	}
});

router.get("/finance/policy/print/", auth.isAuthenticated, validate(vr.print), async (req, res, next) => {
	try {
		await pol.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("policies.e.forbidden"), error: { status: 403 } });
		const html = await pol.printHtml(req, Number(req.query.id), (k, v) => req.__(k, v || {}), lang(req));
		if (req.query.format === "pdf") {
			const buf = await require("../../controllers/documents/pdf").fromHtml(html);
			res.setHeader("Content-Type", "application/pdf");
			res.setHeader("Content-Disposition", `attachment; filename="accounting-policy-${Number(req.query.id)}.pdf"`);
			return res.send(buf);
		}
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.send(html);
	} catch (e) {
		if (e.status) return res.status(e.status).render("pages/error/404", { message: req.__(e.message, e.vars || {}), error: { status: e.status } });
		next(e);
	}
});

router.post("/api/finance/policy/state/", auth.isAuthenticated, validate(vr.org), run("view", (req) => pol.state(req, req.body.id_organization)));
router.post("/api/finance/policy/get/", auth.isAuthenticated, validate(vr.id), run("view", (req) => pol.get(req, req.body.id)));
router.post(
	"/api/finance/policy/save/",
	auth.isAuthenticated,
	validate(vr.save),
	run(
		(req) => (Number(req.body.id) ? "edit" : "add"),
		async (req) => {
			const r = await pol.save(req, req.body);
			log(req, req.body.id ? "update" : "create", r.id, { date_from: req.body.date_from });
			return r;
		}
	)
);
router.post(
	"/api/finance/policy/delete/",
	auth.isAuthenticated,
	validate(vr.id),
	run("delete", async (req) => {
		const r = await pol.remove(req, req.body.id);
		log(req, "delete", req.body.id);
		return r;
	})
);
router.post(
	"/api/finance/policy/approve/",
	auth.isAuthenticated,
	validate(vr.id),
	run("edit", async (req) => {
		const r = await pol.approve(req, req.body.id);
		log(req, "approve", req.body.id, { requeued: r.requeued || 0 });
		return r;
	})
);
router.post(
	"/api/finance/policy/revoke/",
	auth.isAuthenticated,
	validate(vr.id),
	run("delete", async (req) => {
		const r = await pol.revoke(req, req.body.id);
		log(req, "revoke", req.body.id, { requeued: r.requeued || 0 });
		return r;
	})
);

module.exports = router;
