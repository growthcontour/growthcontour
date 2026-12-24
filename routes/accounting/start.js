"use strict";

/**
 * Облік → Початок роботи (controllers/accounting/start.js) і Початкові залишки (controllers/accounting/opening.js).
 *   /finance/start/ (?org=)   — кроки налаштування обліку організації
 *   POST /api/finance/start/ | run/ | skip/
 *   /finance/opening/ (?org=) — документ початкових залишків основної книги
 *   POST /api/finance/opening/ | accounts/ | begin/ | delete/ | rows/ | rows/save/ | rows/delete/ | fill/ | compare/ | post/ | cancel/ | lock/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const actions = require("../../controllers/authorization/actions");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/start");
const st = require("../../controllers/accounting/start");
const op = require("../../controllers/accounting/opening");

const lang = (req) => (typeof req.getLocale === "function" ? req.getLocale() : "en");
const canStart = (req) => auth.hasPermission(req, "settings.organizations", "view") || auth.hasPermission(req, "accounting.periods", "view");
const canEdit = (req) => auth.hasPermission(req, "accounting.periods", "edit");
const can = (action) => (req) => auth.hasPermission(req, "accounting.journal", action);
const run = (ns, allow, fn) => async (req, res) => {
	try {
		if (!allow(req)) return res.status(403).json({ ok: false, message: req.__(`${ns}.e.forbidden`) });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(`[${ns}]`, e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : `${ns}.e.server`, e.vars || {}) });
	}
};
const post = (path, schema, handler) => router.post(`/api/finance/${path}`, auth.isAuthenticated, validate(schema), handler);
const log = (req, action, entity, id, details) => audit.log(req, { action, module: "accounting", entity, id_entity: id || null, count: 1, ...(details ? { details } : {}) });
const page = (ns, allow, extra) => async (req, res, next) => {
	try {
		if (!allow(req)) return res.status(403).render("pages/error/404", { message: req.__(`${ns}.e.forbidden`), error: { status: 403 } });
		const orgs = (await require("../../controllers/organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short }));
		res.render(`pages/accounting/${ns}`, { i18n: req, user: req.user, header: { navbar: "finance" }, organizations: orgs, org: (orgs.find((o) => o.id === Number(req.query.org)) || orgs[0] || {}).id || null, ...extra(req) });
	} catch (e) {
		next(e);
	}
};

/* ═══ Початок роботи ═══ */
router.get("/finance/start/", auth.isAuthenticated, page("start", canStart, (req) => ({ perm: { edit: canEdit(req), import: require("../../controllers/accounting/import").allowedKinds(req).length > 0 }, codes: st.CODES, actions: Object.fromEntries(Object.entries(st.ACTIONS).map(([k, [slug, action]]) => [k, canEdit(req) && auth.hasPermission(req, slug, action)])) })));
post("start/", vr.org, run("start", canStart, (req, b) => st.get(req, b.id_organization)));
post("start/run/", vr.run, run("start", canEdit, async (req, b) => {
	const r = await st.run(req, b.id_organization, b.action, lang(req));
	log(req, "update", "accounting_start", b.id_organization, { action: b.action });
	return r;
}));
post("start/skip/", vr.skip, run("start", canEdit, async (req, b) => {
	const r = await st.skip(req, b);
	log(req, "update", "accounting_start", b.id_organization, { step: b.step, skip: !!b.note });
	return r;
}));

/* ═══ Початкові залишки ═══ */
router.get("/finance/opening/", auth.isAuthenticated, page("opening", can("view"), (req) => ({
	perm: { add: can("add")(req), edit: can("edit")(req), delete: can("delete")(req), post: can("edit")(req) && actions.can(req, "post"), cancel: can("delete")(req) && actions.can(req, "reverse"), lock: can("edit")(req) && canEdit(req) },
	sections: op.SECTIONS,
	filled: op.FILLED,
})));
post("opening/", vr.org, run("opening", can("view"), (req, b) => op.get(req, b, lang(req))));
post("opening/accounts/", vr.org, run("opening", can("view"), async (req, b) => {
	const r = await op.accounts(req, b, lang(req));
	const types = new Map((await require("../../controllers/accounting/charts").dimTypes(lang(req), (k) => req.__(k))).map((d) => [d.code, d.name]));
	return { ...r, rows: r.rows.map((a) => ({ ...a, dims: a.dims.map((d) => ({ code: d.code, name: types.get(d.code) || d.name || d.code })) })) };
}));
post("opening/rows/", vr.rows, run("opening", can("view"), (req, b) => op.rows(req, b, lang(req))));
post("opening/compare/", vr.org, run("opening", can("view"), (req, b) => op.compare(req, b)));
post("opening/begin/", vr.begin, run("opening", can("edit"), async (req, b) => {
	const r = await op.begin(req, b);
	log(req, "update", "accounting_opening", r.id, { date_start: b.date_start });
	return r;
}));
post("opening/delete/", vr.org, run("opening", can("delete"), async (req, b) => {
	const r = await op.remove(req, b);
	log(req, "delete", "accounting_opening", null, { id_organization: b.id_organization });
	return r;
}));
post("opening/rows/save/", vr.row, run("opening", can("add"), (req, b) => op.saveRow(req, b)));
post("opening/rows/delete/", vr.remove, run("opening", can("add"), (req, b) => op.removeRow(req, b)));
post("opening/fill/", vr.fill, run("opening", can("add"), (req, b) => op.fill(req, b)));
post("opening/post/", vr.org, run("opening", can("edit"), async (req, b) => {
	const r = await op.post(req, b);
	log(req, "post", "accounting_opening", r.id, { rows: r.rows });
	return r;
}));
post("opening/cancel/", vr.org, run("opening", can("delete"), async (req, b) => {
	const r = await op.cancel(req, b);
	log(req, "reverse", "accounting_opening", null, { id_organization: b.id_organization });
	return r;
}));
post("opening/lock/", vr.org, run("opening", (req) => can("edit")(req) && canEdit(req), async (req, b) => {
	const r = await op.lock(req, b);
	log(req, "update", "accounting_opening", null, { id_organization: b.id_organization, closed: r.closed });
	return r;
}));

module.exports = router;
