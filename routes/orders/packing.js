"use strict";

/**
 * Збирання й пакування (controllers/orders/packing.js):
 *   /orders/packing/                 — робоче місце пакувальника: скан замовлення → скан товарів → "Зібрано"
 *   POST /api/orders/packing/find/   — замовлення за номером / ТТН { q }
 *   POST /api/orders/packing/:id/done/ — зібрано { id_status, scanned, forced }
 *   /orders/picklist/?ids=1,2        — лист збирання вибраних замовлень (друк)
 *   /orders/waves/, /orders/waves/:id/ — хвилі збору (controllers/orders/waves.js): створення з вибраних замовлень,
 *                                      маршрут по комірках, збирання кнопками або сканом, завершення
 *   /orders/labels/?ids=1,2&format=label|a4 — етикетки замовлень пачкою (controllers/orders/labels.js)
 * Права: orders.list (перегляд), "Зібрано" — orders.list edit; видимість — як у списку замовлень.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/orders/packing");
const logging = require("../../logging/logging");
const packing = require("../../controllers/orders/packing");
const access = require("../../controllers/orders/access");

const can = (req, action) => auth.hasPermission(req, "orders.list", action);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const handle = (action, fn) => async (req, res) => {
	try {
		if (!can(req, action)) return res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("catalog.common.server_error") });
	}
};

router.get("/orders/packing/", auth.isAuthenticated, (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/orders/packing", { i18n: req, user: req.user, header: { navbar: "orders" }, perms: { edit: can(req, "edit") } });
});

router.post("/api/orders/packing/find/", auth.isAuthenticated, validate(vr.ordersPackingFind), handle("view", (req) => packing.find((req.body || {}).q, access.scope(req, "o"), req.user.id_lang || 1)));

router.post(
	"/api/orders/packing/:id/done/",
	auth.isAuthenticated,
	validate(vr.packingIdDone),
	handle("edit", async (req) => {
		const id = parseInt(req.params.id, 10) || 0;
		if (!(await access.visible(req, [id]))) throw Object.assign(new Error("orders.packing.e.not_found"), { status: 404 });
		const h = await access.lockedBy(req, id);
		if (h) throw Object.assign(new Error("orders.packing.e.locked"), { status: 423 });
		return packing.done(id, req.body || {}, req.user.userId || req.user.id);
	})
);

router.get("/orders/picklist/", auth.isAuthenticated, validate(vr.ordersPicklistPage), async (req, res, next) => {
	try {
		if (!can(req, "view")) return res.status(403).send("403");
		const ids = String(req.query.ids || "").split(",").map((x) => parseInt(x, 10)).filter((x) => x > 0);
		if (!ids.length || !(await access.visible(req, ids))) return res.status(404).send("404");
		const d = await packing.pickList(ids, req.user.id_lang || 1);
		const t = (k) => esc(req.__("orders.packing." + k));
		const rows = d.rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.locations)}</td><td>${esc(r.sku)}</td><td>${esc(r.name)}</td><td class="n"><b>${r.qty}</b></td><td class="n">${r.orders}</td><td class="s">${esc(r.refs)}</td><td class="c"></td></tr>`).join("");
		res.set("Cache-Control", "no-store").type("html").send(`<!DOCTYPE html><html lang="uk"><head><meta charset="utf-8"><title>${t("picklist")}</title>
<style>body{font:13px Arial,sans-serif;margin:12mm}table{width:100%;border-collapse:collapse}th,td{border:1px solid #333;padding:4px 6px;vertical-align:top}th{background:#eee}.n{text-align:right;white-space:nowrap}.s{font-size:11px;color:#444}.c{width:18mm}#bar{margin-bottom:10px}@media print{#bar{display:none}}</style></head><body>
<div id="bar"><button type="button" id="pl-print">${t("print")}</button> <a href="/orders/">${t("back")}</a></div>
<h2>${t("picklist")} · ${esc(new Date().toLocaleString((process.env.APP_LOCALE || undefined)))}</h2>
<p>${t("orders_count")}: ${d.orders.length} — ${d.orders.map((o) => esc(o.reference || "#" + o.id)).join(", ")}</p>
<table><thead><tr><th>№</th><th>${t("location")}</th><th>${t("sku")}</th><th>${t("product")}</th><th>${t("qty")}</th><th>${t("in_orders")}</th><th>${t("orders")}</th><th>✓</th></tr></thead><tbody>${rows}</tbody></table>
<script nonce="${esc(res.locals.cspNonce || "")}">document.getElementById("pl-print").addEventListener("click", function () { window.print(); });</script>
</body></html>`);
	} catch (e) {
		next(e);
	}
});

/* ─── Хвилі збору ─── */
const waves = require("../../controllers/orders/waves");
router.get("/orders/waves/", auth.isAuthenticated, (req, res) => {
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/orders/waves", { i18n: req, user: req.user, header: { navbar: "orders" }, perms: { edit: can(req, "edit") }, waveId: null });
});
router.get("/orders/waves/:id/", auth.isAuthenticated, validate(vr.waveId), (req, res, next) => {
	if (!/^\d+$/.test(req.params.id)) return next();
	if (!can(req, "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	res.render("pages/orders/waves", { i18n: req, user: req.user, header: { navbar: "orders" }, perms: { edit: can(req, "edit") }, waveId: parseInt(req.params.id, 10) });
});
router.post("/api/orders/waves/list/", auth.isAuthenticated, validate(vr.wavesList), handle("view", async (req) => ({ rows: await waves.list(req.body || {}) })));
router.post("/api/orders/waves/:id/get/", auth.isAuthenticated, validate(vr.waveId), handle("view", async (req) => ({ row: await waves.get(parseInt(req.params.id, 10)) })));
router.post(
	"/api/orders/waves/create/",
	auth.isAuthenticated,
	validate(vr.waveCreate),
	handle("edit", async (req) => {
		const ids = (req.body.ids || []).map(Number);
		if (!(await access.visible(req, ids))) throw Object.assign(new Error("orders.waves.e.empty"), { status: 404 });
		return waves.create(ids, req.user.userId || req.user.id, req.body.note);
	})
);
router.post("/api/orders/waves/:id/pick/", auth.isAuthenticated, validate(vr.wavePick), handle("edit", (req) => waves.pick(parseInt(req.params.id, 10), req.body || {}, req.user.userId || req.user.id, req.user.id_lang || 1)));
router.post("/api/orders/waves/:id/status/", auth.isAuthenticated, validate(vr.waveStatus), handle("edit", (req) => waves.setStatus(parseInt(req.params.id, 10), req.body.status, req.user.userId || req.user.id)));

/* ─── Етикетки пачкою ─── */
router.get("/orders/labels/", auth.isAuthenticated, validate(vr.labelsPage), async (req, res, next) => {
	try {
		if (!can(req, "view")) return res.status(403).send("403");
		const ids = String(req.query.ids || "").split(",").map((x) => parseInt(x, 10)).filter((x) => x > 0).slice(0, 500);
		if (!ids.length || !(await access.visible(req, ids))) return res.status(404).send("404");
		const t = (k) => req.__("orders.labels." + k);
		res.set("Cache-Control", "no-store").type("html").send(await require("../../controllers/orders/labels").page(ids, req.user.id_lang || 1, req.query.format === "a4" ? "a4" : "label", t, res.locals.cspNonce));
	} catch (e) {
		next(e);
	}
});

module.exports = router;
