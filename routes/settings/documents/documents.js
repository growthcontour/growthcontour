"use strict";

/**
 * Налаштування → Документи: шаблони (редактор і перегляд), нумерація, оформлення (логотип, підпис, печатка).
 * Право settings.documents: view — бачити й переглядати, edit — змінювати.
 * Реквізити продавця — "Налаштування товарів → Документи замовлень" (catalog settings, ключ documents).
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
			// Не "can": це ім'я зайняте функцією прав у шаблонах
			perm: { edit: auth.hasPermission(req, SLUG, "edit") },
		});
	} catch (e) {
		next(e);
	}
});

router.post(
	"/api/settings/documents/data/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.settingsDocumentsData),
	handle(async () => ({
		templates: await documents.templates(),
		defaults: { templates: documents.defaults.TEMPLATES, css: documents.defaults.CSS },
		numbering: await documents.numbering(),
		brand: await documents.getBrand(),
		pdf: pdf.available(),
	}))
);

router.post(
	"/api/settings/documents/template/preview/",
	auth.isAuthenticated,
	need("view"),
	validate(vr.documentsTemplatePreview),
	handle((req) => documents.previewTemplate(String(body(req).type || ""), String(body(req).html || ""), String(body(req).css || ""), parseInt(body(req).id_order, 10) || 0))
);

router.post(
	"/api/settings/documents/template/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.documentsTemplateSave),
	handle(async (req) => {
		const b = body(req);
		const r = await documents.saveTemplate(String(b.type || ""), String(b.html || ""), String(b.css || ""));
		audit.log(req, { action: "update", module: "settings", entity: "document_template", id_entity: null, count: 1, details: { type: b.type } });
		return { templates: r };
	})
);

router.post(
	"/api/settings/documents/template/reset/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.documentsTemplateReset),
	handle(async (req) => {
		const r = await documents.resetTemplate(String(body(req).type || ""));
		audit.log(req, { action: "update", module: "settings", entity: "document_template", id_entity: null, count: 1, details: { type: body(req).type, reset: true } });
		return { templates: r };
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

router.post(
	"/api/settings/documents/brand/save/",
	auth.isAuthenticated,
	need("edit"),
	validate(vr.documentsBrandSave),
	handle(async (req) => {
		const r = await documents.saveBrand(body(req));
		audit.log(req, { action: "update", module: "settings", entity: "document_brand", id_entity: null, count: 1 });
		return { brand: r };
	})
);

module.exports = router;
