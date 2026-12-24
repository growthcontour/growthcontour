"use strict";

/**
 * Налаштування → Документи: шаблони (список, редактор, версії, перегляд), нумерація.
 * Право settings.documents: view — бачити й переглядати, edit — змінювати.
 * Реквізити продавця, логотип, підпис і печатка — "Налаштування → Організації" (controllers/organizations).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../../controllers/authorization/authorization");
const logging = require("../../../logging/logging");
const { validate } = require("../../../validator/core");
const vr = require("../../../validator/settings/documents");
const documents = require("../../../controllers/documents/documents");
const pdf = require("../../../controllers/documents/pdf");
const audit = require("../../../controllers/common/audit");

const SLUG = "settings.documents";
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, message: req.__("documents.e.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "documents.e.server", e.params || {}) });
	}
};
const body = (req) => req.body || {};

router.get("/settings/documents/", auth.isAuthenticated, async (req, res, next) => {
	try {
		// Право й сторінка прав створюються з таблицями документів
		await documents.ensureSchema();
		if (!auth.hasPermission(req, SLUG, "view")) return res.status(403).render("pages/error/404", { message: req.__("documents.e.forbidden"), error: { status: 403 } });
		res.render("pages/settings/documents/index", {
			i18n: req,
			user: req.user,
			header: { navbar: "settings" },
			types: documents.TYPES,
			formats: documents.templates.FORMATS,
			// Не "can": це ім'я зайняте функцією прав у шаблонах
			perm: { edit: auth.hasPermission(req, SLUG, "edit") },
		});
	} catch (e) {
		next(e);
	}
});

const templates = documents.templates;
const idOf = (req) => parseInt(body(req).id, 10) || 0;
const change = (req, action, id, details) => audit.log(req, { action, module: "settings", entity: "document_template", id_entity: id, count: 1, details });

/** Додаткові поля для вставки в шаблон: { order: [{ code, name }], deal, client }; закриті ролями — лише для тих, хто їх бачить */
async function customFields(req) {
	const fields = require("../../../controllers/fields/fields");
	const out = {};
	for (const e of ["order", "deal", "client"]) out[e] = (await fields.defs(e, req.user.id_lang, { req })).filter((f) => f.type !== "file" && f.type !== "image").map((f) => ({ code: f.code, name: f.name }));
	return out;
}

router.post(
	"/api/settings/documents/data/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.settingsDocumentsData),
	handle(async (req) => {
		await documents.ensureSchema();
		return {
			templates: await templates.list(),
			standard: Object.fromEntries(documents.TYPES.map((t) => [t, { html: documents.defaults.TEMPLATES[t] || documents.defaults.FORM, css: documents.defaults.cssFor(t), format: documents.defaults.formatFor(t) }])),
			blocks: documents.defaults.BLOCKS,
			fields: await customFields(req),
			organizations: (await require("../../../controllers/organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short })),
			languages: (await require("../../../controllers/fields/fields").languages()).map((l) => ({ iso: l.iso, name: l.name })),
			numbering: await documents.numbering(),
			pdf: pdf.available(),
		};
	})
);

router.post("/api/settings/documents/template/get/", auth.isAuthenticated, need("view"), validate(vr.templateId), handle(async (req) => ({ template: await templates.get(idOf(req)) })));
router.post("/api/settings/documents/template/preview/", auth.isAuthenticated, need("view"), validate(vr.templatePreview), handle((req) => documents.previewTemplate(body(req))));
router.post("/api/settings/documents/template/versions/", auth.isAuthenticated, need("view"), validate(vr.templateId), handle(async (req) => ({ rows: await templates.versions(idOf(req)) })));
router.post("/api/settings/documents/template/version/", auth.isAuthenticated, need("view"), validate(vr.templateVersion), handle(async (req) => ({ version: await templates.version(idOf(req), Number(body(req).version)) })));

router.post(
	"/api/settings/documents/template/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.templateSave),
	handle(async (req) => {
		const r = await templates.save(body(req), req.user.userId || req.user.id);
		change(req, idOf(req) ? "update" : "create", r.id, { type: body(req).type, name: body(req).name });
		return { ...r, template: await templates.get(r.id), templates: await templates.list() };
	})
);

router.post(
	"/api/settings/documents/template/delete/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.templateId),
	handle(async (req) => {
		const t = await templates.get(idOf(req));
		await templates.remove(t.id);
		change(req, "delete", t.id, { type: t.type, name: t.name });
		return { templates: await templates.list() };
	})
);

router.post(
	"/api/settings/documents/numbering/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.documentsNumberingSave),
	handle(async (req) => {
		const r = await documents.saveNumbering(body(req).rows);
		audit.log(req, { action: "update", module: "settings", entity: "document_numbering", id_entity: null, count: 1 });
		return { numbering: r };
	})
);

module.exports = router;
