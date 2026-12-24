"use strict";

/**
 * Документи угоди (controllers/documents, entity "deal"): комерційна пропозиція, рахунок, акт, договір.
 *   /deals/:id/print/:type/                  — перегляд і друк без видачі
 *   /deals/:id/documents/:did/               — виданий документ, друк
 *   /deals/:id/documents/:did/pdf/           — PDF
 *   POST /api/deals/:id/documents/           — список виданих
 *   POST /api/deals/:id/documents/issue/     — видати { type }
 *   POST /api/deals/:id/documents/:did/void/ — анулювати
 *   POST /api/deals/:id/documents/:did/mail-form/, .../send/ — лист клієнту з PDF
 * Доступ — як до картки угоди (вхід у систему).
 */
const express = require("express");
const dealsAccess = require("../../controllers/deals/access");
const router = express.Router();
const fs = require("fs");

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/deals/documents");
const documents = require("../../controllers/documents/documents");
const sender = require("../../controllers/documents/send");

const ENTITY = "deal";
const TYPES = documents.ENTITIES.deal.types;
const id = (v) => {
	const n = parseInt(v, 10);
	if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("Invalid id"), { status: 400 });
	return n;
};
const userId = (req) => req.user.userId || req.user.id;
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: req.__(e.status ? e.message : "documents.e.server", e.params || e.vars || {}) });
	}
};
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Пункти меню друку: стандартні типи й довільні форми */
const links = (req, base, menu, opts, btn) =>
	menu.map((m) => `<a style="${btn}${m.type === opts.type && (m.template || 0) === (opts.template || 0) ? ";background:#0057B8;color:#fff;border-color:#0057B8" : ""}" href="${base}/print/${m.type}/${m.template ? "?template=" + m.template : ""}">${esc(m.name || req.__("documents.types." + m.type))}</a>`).join("");

/** Панель над документом (не друкується) */
async function toolbar(req, res, idDeal, opts) {
	const t = (k) => esc(req.__("documents.ui." + k));
	const btn = "font:13px Arial,sans-serif;padding:6px 14px;border:1px solid #333;background:#fff;color:#000;cursor:pointer;text-decoration:none;display:inline-block";
	const links = opts.issued
		? opts.pdf
			? `<a style="${btn}" href="/deals/${idDeal}/documents/${opts.issued}/pdf/">${t("download_pdf")}</a>`
			: ""
		: links(req, `/deals/${idDeal}`, await documents.menuFor(ENTITY, idDeal), opts, btn);
	const note = opts.issued ? (opts.void ? `<span style="color:#b00">${t("void")}</span>` : opts.replaced ? `<span style="color:#b00">${t("replaced")}</span>` : "") : `<span style="color:#555">${t("preview_note")}</span>`;
	return `<div id="doc-toolbar" style="max-width:190mm;margin:12px auto;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
<button type="button" id="doc-print" style="${btn}">${t("print")}</button>${links}
<a style="${btn}" href="/deals/${idDeal}">${t("back_deal")}</a>${note}</div>
<style>@media print { #doc-toolbar { display: none !important; } }</style>
<script nonce="${esc(res.locals.cspNonce || "")}">document.getElementById("doc-print").addEventListener("click", function () { window.print(); });</script>`;
}
const withToolbar = (html, bar) => html.replace(/<body>/, "<body>" + bar);
const fail = (req, res, next) => (e) => {
	if (e.status === 404 || e.status === 400) return res.status(404).send(esc(req.__("documents.e.not_found")));
	next(e);
};

// Чужу угоду без права deals.all не видно
router.use(dealsAccess.guard);

router.get("/deals/:id/print/:type/", auth.isAuthenticated, dealsAccess.need("view"), validate(vr.idPrintTypePage), async (req, res, next) => {
	try {
		const idDeal = id(req.params.id);
		const type = String(req.params.type);
		const template = Number(req.query.template) || 0;
		if (!TYPES.includes(type)) throw Object.assign(new Error("documents.e.type"), { status: 404 });
		const { html } = await documents.previewFor(ENTITY, idDeal, type, template);
		res.set("Cache-Control", "no-store").type("html").send(withToolbar(html, await toolbar(req, res, idDeal, { type, template })));
	} catch (e) {
		fail(req, res, next)(e);
	}
});

router.get("/deals/:id/documents/:did/", auth.isAuthenticated, dealsAccess.need("view"), validate(vr.idDocumentsDidPage), async (req, res, next) => {
	try {
		const idDeal = id(req.params.id);
		const d = await documents.loadFor(ENTITY, idDeal, id(req.params.did));
		res.set("Cache-Control", "no-store").type("html").send(withToolbar(d.html, await toolbar(req, res, idDeal, { issued: d.id, pdf: documents.available(), void: d.status === "void", replaced: d.status === "replaced" })));
	} catch (e) {
		fail(req, res, next)(e);
	}
});

router.get("/deals/:id/documents/:did/pdf/", auth.isAuthenticated, dealsAccess.need("view"), validate(vr.documentsDidPdfPage), async (req, res, next) => {
	try {
		const d = await documents.loadFor(ENTITY, id(req.params.id), id(req.params.did));
		const file = await documents.ensurePdf(d.id);
		res.set("Cache-Control", "private, no-store");
		res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
		res.attachment(documents.fileName(d));
		res.type("application/pdf");
		fs.createReadStream(file).on("error", next).pipe(res);
	} catch (e) {
		if (e.status === 409) return res.status(409).send(esc(req.__(e.message)));
		fail(req, res, next)(e);
	}
});

router.post("/api/deals/:id/documents/", auth.isAuthenticated, dealsAccess.need("view"), validate(vr.dealsIdDocuments), handle((req) => documents.listFor(ENTITY, id(req.params.id))));
router.post(
	"/api/deals/:id/documents/issue/",
	auth.isAuthenticated,
	dealsAccess.need("edit"),
	validate(vr.idDocumentsIssue),
	handle((req) => {
		const type = String((req.body || {}).type || "");
		if (!TYPES.includes(type)) throw Object.assign(new Error("documents.e.type"), { status: 400 });
		return documents.issueFor(ENTITY, id(req.params.id), type, userId(req), null, null, Number((req.body || {}).template) || 0);
	})
);
router.post("/api/deals/:id/documents/:did/void/", auth.isAuthenticated, dealsAccess.need("edit"), validate(vr.documentsDidVoid), handle((req) => documents.voidFor(ENTITY, id(req.params.id), id(req.params.did), userId(req))));
// Виправлена версія (той самий номер) і позначка "підписано поза системою"
router.post("/api/deals/:id/documents/:did/correct/", auth.isAuthenticated, dealsAccess.need("edit"), validate(vr.docCorrect), handle((req) => documents.correctFor(ENTITY, id(req.params.id), id(req.params.did), (req.body || {}).reason, userId(req))));
router.post("/api/deals/:id/documents/:did/signed/", auth.isAuthenticated, dealsAccess.need("edit"), validate(vr.docSigned), handle((req) => documents.markSignedFor(ENTITY, id(req.params.id), id(req.params.did), (req.body || {}).date, userId(req))));
router.post("/api/deals/:id/documents/:did/mail-form/", auth.isAuthenticated, dealsAccess.need("view"), validate(vr.didMailForm), handle((req) => sender.formFor(ENTITY, id(req.params.id), id(req.params.did))));
router.post("/api/deals/:id/documents/:did/sign-link/", auth.isAuthenticated, dealsAccess.need("edit"), validate(vr.didSignLink), handle((req) => require("../../controllers/documents/sign").linkFor(ENTITY, id(req.params.id), id(req.params.did), userId(req))));
router.post("/api/deals/:id/documents/:did/send/", auth.isAuthenticated, dealsAccess.need("edit"), validate(vr.documentsDidSend), handle((req) => sender.sendFor(ENTITY, id(req.params.id), id(req.params.did), req.body || {}, userId(req))));

/* ─── Електронний документообіг (controllers/documents/edo.js, право finance.edo: add) ─── */
const edo = require("../../controllers/documents/edo");
const edoAllowed = (req, res, next) => (auth.hasPermission(req, edo.PAGE, "add") ? next() : res.status(403).json({ ok: false, error: req.__("edo.e.forbidden") }));
router.post("/api/deals/:id/documents/:did/edo-form/", auth.isAuthenticated, dealsAccess.need("edit"), edoAllowed, validate(vr.edoForm), handle((req) => edo.form(req, ENTITY, id(req.params.id), id(req.params.did))));
router.post("/api/deals/:id/documents/:did/edo-send/", auth.isAuthenticated, dealsAccess.need("edit"), edoAllowed, validate(vr.edoSend), handle(async (req) => {
	const b = req.body || {};
	const r = await edo.send(req, ENTITY, id(req.params.id), id(req.params.did), { ...b, their_sign: ![false, 0, "0", "false"].includes(b.their_sign) });
	require("../../controllers/common/audit").log(req, { action: "send", module: "documents", entity: "edo_document", id_entity: r.id, count: 1 });
	return { ...r, ...(await documents.listFor(ENTITY, id(req.params.id))) };
}));

module.exports = router;
