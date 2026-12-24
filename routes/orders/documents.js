"use strict";

/**
 * Документи замовлення (controllers/documents):
 *   /orders/:id/print/:type/                 — перегляд і друк без видачі (номер ще не присвоєно)
 *   /orders/:id/documents/:did/              — виданий документ (знімок на момент видачі), друк
 *   /orders/:id/documents/:did/pdf/          — PDF виданого документа
 *   POST /api/orders/:id/documents/          — список виданих
 *   POST /api/orders/:id/documents/issue/    — видати { type }
 *   POST /api/orders/:id/documents/:did/void/ — анулювати (номер лишається зайнятим)
 *   POST /api/orders/:id/documents/:did/mail-form/ — адреса, тема й текст листа за замовчуванням
 *   /orders/documents/                       — реєстр усіх виданих документів (фільтри, підсумки, CSV)
 *   POST /api/orders/:id/documents/:did/send/ — надіслати клієнту email з PDF { to, subject, message }
 * Права й блокування замовлення — controllers/orders/access.js (перегляд — orders.list view, видача — edit).
 */
const express = require("express");
const router = express.Router();
const fs = require("fs");

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const documents = require("../../controllers/documents/documents");
const sender = require("../../controllers/documents/send");
const signLib = require("../../controllers/documents/sign");
const { validate } = require("../../validator/core");
const vr = require("../../validator/orders/documents");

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

/** Панель над документом (не друкується): друк, PDF, інші типи, повернення до замовлення */
async function toolbar(req, res, idOrder, opts) {
	const t = (k) => esc(req.__("documents.ui." + k));
	const btn = "font:13px Arial,sans-serif;padding:6px 14px;border:1px solid #333;background:#fff;color:#000;cursor:pointer;text-decoration:none;display:inline-block";
	const links = opts.issued
		? `${opts.pdf ? `<a style="${btn}" href="/orders/${idOrder}/documents/${opts.issued}/pdf/">${t("download_pdf")}</a>` : ""}`
		: links(req, `/orders/${idOrder}`, await documents.menuFor("order", idOrder), opts, btn);
	const note = opts.issued ? (opts.void ? `<span style="color:#b00">${t("void")}</span>` : opts.replaced ? `<span style="color:#b00">${t("replaced")}</span>` : "") : `<span style="color:#555">${t("preview_note")}</span>`;
	return `<div id="doc-toolbar" style="max-width:190mm;margin:12px auto;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
<button type="button" id="doc-print" style="${btn}">${t("print")}</button>${links}
<a style="${btn}" href="/orders/${idOrder}/">${t("back")}</a>${note}</div>
<style>@media print { #doc-toolbar { display: none !important; } }</style>
<script nonce="${esc(res.locals.cspNonce || "")}">document.getElementById("doc-print").addEventListener("click", function () { window.print(); });</script>`;
}
const withToolbar = (html, bar) => html.replace(/<body>/, "<body>" + bar);

const fail = (req, res, next) => (e) => {
	if (e.status === 404 || e.status === 400) return res.status(404).send(esc(req.__("documents.e.not_found")));
	next(e);
};

/*
 * Масовий друк зі списку замовлень: /orders/print/:type/?ids=1,2,3 — документи підряд, кожен з нової сторінки
 * (перегляд без видачі номера, як /orders/:id/print/:type/). До 100 замовлень за раз.
 */
router.get("/orders/print/:type/", auth.isAuthenticated, validate(vr.printMany), async (req, res, next) => {
	try {
		if (!auth.hasPermission(req, "orders.list", "view")) return res.status(403).send(esc(req.__("documents.e.not_found")));
		const type = String(req.params.type);
		if (!documents.ENTITIES.order.types.includes(type)) return res.status(404).send(esc(req.__("documents.e.not_found")));
		const ids = [...new Set(String(req.query.ids || "").split(",").map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 100);
		if (!ids.length || !(await require("../../controllers/orders/access").visible(req, ids))) return res.status(404).send(esc(req.__("documents.e.not_found")));
		let head = "";
		const bodies = [];
		for (const idOrder of ids) {
			try {
				const { html } = await documents.preview(idOrder, type, Number(req.query.template) || 0);
				if (!head) head = (html.match(/^[\s\S]*?<body[^>]*>/i) || ["<!DOCTYPE html><html><body>"])[0];
				const m = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
				bodies.push(m ? m[1] : html);
			} catch (e) {
				if (e.status !== 404 && e.status !== 400) throw e;
			}
		}
		if (!bodies.length) return res.status(404).send(esc(req.__("documents.e.not_found")));
		const t = (k) => esc(req.__("documents.ui." + k));
		const btn = "font:13px Arial,sans-serif;padding:6px 14px;border:1px solid #333;background:#fff;color:#000;cursor:pointer;text-decoration:none;display:inline-block";
		const bar = `<div id="doc-toolbar" style="max-width:190mm;margin:12px auto;display:flex;gap:8px;align-items:center">
<button type="button" id="doc-print" style="${btn}">${t("print")}</button><a style="${btn}" href="/orders/">${t("back")}</a><span style="color:#555">${bodies.length} · ${esc(req.__("documents.types." + type))}</span></div>
<style>@media print { #doc-toolbar { display: none !important; } .gc-doc-break { page-break-after: always; break-after: page; } }</style>
<script nonce="${esc(res.locals.cspNonce || "")}">document.getElementById("doc-print").addEventListener("click", function () { window.print(); });</script>`;
		res.set("Cache-Control", "no-store").type("html").send(head + bar + bodies.map((b, i) => (i < bodies.length - 1 ? `<div class="gc-doc-break">${b}</div>` : b)).join("") + "</body></html>");
	} catch (e) {
		fail(req, res, next)(e);
	}
});

router.get("/orders/:id/print/:type/", auth.isAuthenticated, validate(vr.printOne), async (req, res, next) => {
	try {
		const idOrder = id(req.params.id);
		const type = String(req.params.type);
		const template = Number(req.query.template) || 0;
		const { html } = await documents.preview(idOrder, type, template);
		res.set("Cache-Control", "no-store").type("html").send(withToolbar(html, await toolbar(req, res, idOrder, { type, template })));
	} catch (e) {
		fail(req, res, next)(e);
	}
});

router.get("/orders/:id/documents/:did/", auth.isAuthenticated, validate(vr.idDid), async (req, res, next) => {
	try {
		const idOrder = id(req.params.id);
		const d = await documents.load(idOrder, id(req.params.did));
		res.set("Cache-Control", "no-store").type("html").send(withToolbar(d.html, await toolbar(req, res, idOrder, { issued: d.id, pdf: documents.available(), void: d.status === "void", replaced: d.status === "replaced" })));
	} catch (e) {
		fail(req, res, next)(e);
	}
});

router.get("/orders/:id/documents/:did/pdf/", auth.isAuthenticated, validate(vr.idDid), async (req, res, next) => {
	try {
		const idOrder = id(req.params.id);
		const d = await documents.load(idOrder, id(req.params.did));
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

/* ─── Реєстр документів: /orders/documents/ (видимість — як у списку замовлень) ─── */
const ordersAccess = require("../../controllers/orders/access");
const security = require("../../controllers/security/log");

router.get("/orders/documents/", auth.isAuthenticated, (req, res) => {
	res.render("pages/orders/documents", { i18n: req, user: req.user, header: { navbar: "orders" }, types: documents.issuable("order") });
});
router.post("/api/orders/documents/list/", auth.isAuthenticated, validate(vr.registry), handle((req) => documents.registry(req.body || {}, ordersAccess.scope(req, "o"))));
router.get("/orders/documents/export/", auth.isAuthenticated, validate(vr.registryCsv), security.exportTracked("order_documents"), async (req, res, next) => {
	try {
		const t = (k) => req.__(k);
		const labels = {
			columns: ["type", "number", "date", "order", "client", "phone", "total", "currency", "status", "user"].map((k) => t("documents.registry.c_" + k)),
			types: Object.fromEntries(documents.ENTITIES.order.types.map((k) => [k, t("documents.types." + k)])),
			statuses: { issued: t("documents.registry.s_issued"), void: t("documents.registry.s_void"), replaced: t("documents.registry.s_replaced") },
		};
		const csv = await documents.registryCsv(req.query || {}, ordersAccess.scope(req, "o"), labels);
		res.set("Cache-Control", "private, no-store");
		res.attachment(`documents-${new Date().toISOString().slice(0, 10)}.csv`);
		res.type("text/csv; charset=utf-8").send(csv);
	} catch (e) {
		next(e);
	}
});

router.post("/api/orders/:id/documents/", auth.isAuthenticated, validate(vr.id), handle((req) => documents.list(id(req.params.id))));
router.post(
	"/api/orders/:id/documents/issue/",
	auth.isAuthenticated,
	validate(vr.issue),
	handle((req) => documents.issue(id(req.params.id), String((req.body || {}).type || ""), userId(req), "manual", Number((req.body || {}).template) || 0))
);
router.post("/api/orders/:id/documents/:did/void/", auth.isAuthenticated, validate(vr.idDid), handle((req) => documents.voidDoc(id(req.params.id), id(req.params.did), userId(req))));

// Виправлена версія (той самий номер) і позначка "підписано поза системою"
router.post("/api/orders/:id/documents/:did/correct/", auth.isAuthenticated, validate(vr.docCorrect), handle((req) => documents.correctFor("order", id(req.params.id), id(req.params.did), (req.body || {}).reason, userId(req))));
router.post("/api/orders/:id/documents/:did/signed/", auth.isAuthenticated, validate(vr.docSigned), handle((req) => documents.markSignedFor("order", id(req.params.id), id(req.params.did), (req.body || {}).date, userId(req))));
router.post("/api/orders/:id/documents/:did/mail-form/", auth.isAuthenticated, validate(vr.idDid), handle((req) => sender.form(id(req.params.id), id(req.params.did))));
router.post("/api/orders/:id/documents/:did/sign-link/", auth.isAuthenticated, validate(vr.idDid), handle((req) => signLib.linkFor("order", id(req.params.id), id(req.params.did), userId(req))));
router.post("/api/orders/:id/documents/:did/send/", auth.isAuthenticated, validate(vr.send), handle((req) => sender.sendEmail(id(req.params.id), id(req.params.did), req.body || {}, userId(req))));

/* ─── Онлайн-підпис клієнтом (публічні адреси, без входу; секрет — у токені) ─── */
const signHits = new Map();
function signLimited(req) {
	const k = req.ip || "?";
	const now = Date.now();
	if (signHits.size > 50000) signHits.clear();
	const h = signHits.get(k) || { n: 0, reset: now + 60000 };
	if (h.reset < now) Object.assign(h, { n: 0, reset: now + 60000 });
	h.n++;
	signHits.set(k, h);
	return h.n > 60;
}
async function signPage(req, res, token, extra = {}) {
	res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" });
	const r = await signLib.byToken(token);
	const locale = (r && r.doc && (() => {
		try {
			return (typeof r.doc.data === "string" ? JSON.parse(r.doc.data) : r.doc.data || {}).iso;
		} catch {
			return null;
		}
	})()) || process.env.APP_LOCALE || "uk";
	const t = (k, v) => {
		const phrase = "documents.sign." + k;
		const x = req.__({ phrase, locale }, v || {});
		return x === phrase ? req.__({ phrase, locale: process.env.APP_LOCALE || "uk" }, v || {}) : x;
	};
	const docHtml = r ? (r.sign.status === "signed" ? signLib.signedHtml(r.doc, r.sign, t) : r.doc.html) : "";
	// Перегляд клієнтом (не для POST-відповідей і не для ботів попереднього перегляду посилань)
	if (r && req.method === "GET" && !/bot|preview|crawler|spider|facebookexternalhit|slack|telegram|whatsapp|viber/i.test(String(req.headers["user-agent"] || ""))) signLib.viewed(r).catch((e) => logging.error(e));
	res.status(r ? 200 : 404).render("pages/orders/sign", { t, lang: locale, r, token, docHtml, nonce: res.locals.cspNonce || "", ...extra });
}
router.get("/sign/:token", validate(vr.sign), async (req, res, next) => {
	if (signLimited(req)) return res.status(429).type("text/plain").send("Too many requests");
	try {
		await signPage(req, res, String(req.params.token || ""));
	} catch (e) {
		next(e);
	}
});
router.post("/sign/:token", express.json({ limit: "512kb" }), validate(vr.signPost), async (req, res) => {
	if (signLimited(req)) return res.status(429).json({ ok: false, error: "Too many requests" });
	try {
		const b = req.body || {};
		const meta = { ip: req.ip, ua: req.headers["user-agent"] };
		const r = b.action === "decline" ? await signLib.decline(String(req.params.token), b, meta) : await signLib.sign(String(req.params.token), b, meta);
		res.json(r);
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: req.__(e.status ? e.message : "documents.e.server") });
	}
});

/* ─── Електронний документообіг (controllers/documents/edo.js, право finance.edo: add) ─── */
const edo = require("../../controllers/documents/edo");
const edoAllowed = (req, res, next) => (auth.hasPermission(req, edo.PAGE, "add") ? next() : res.status(403).json({ ok: false, error: req.__("edo.e.forbidden") }));
router.post("/api/orders/:id/documents/:did/edo-form/", auth.isAuthenticated, edoAllowed, validate(vr.edoForm), handle((req) => edo.form(req, "order", id(req.params.id), id(req.params.did))));
router.post("/api/orders/:id/documents/:did/edo-send/", auth.isAuthenticated, edoAllowed, validate(vr.edoSend), handle(async (req) => {
	const b = req.body || {};
	const r = await edo.send(req, "order", id(req.params.id), id(req.params.did), { ...b, their_sign: ![false, 0, "0", "false"].includes(b.their_sign) });
	require("../../controllers/common/audit").log(req, { action: "send", module: "documents", entity: "edo_document", id_entity: r.id, count: 1 });
	return { ...r, ...(await documents.listFor("order", id(req.params.id))) };
}));

module.exports = router;
