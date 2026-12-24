"use strict";

/**
 * Опитування NPS (controllers/clients/nps.js):
 *   GET  /nps/:token[?score=N]        — публічна сторінка для клієнта (без входу): оцінка 0..10 (з листа — одразу за посиланням), коментар
 *   POST /nps/:token                  — оцінка / коментар з форми сторінки
 *   /clients/nps/                     — звіт і налаштування (clients.settings)
 *   POST /api/clients/nps/            — звіт { from, to, id_integration } і налаштування
 *   POST /api/clients/nps/save/       — зберегти налаштування й отримувачів сповіщень про критиків (clients.settings edit)
 *   POST /api/clients/:id/nps/        — оцінки клієнта (clients.list view)
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/clients/nps-routes");
const logging = require("../../logging/logging");
const nps = require("../../controllers/clients/nps");

const can = (req, perm, action) => auth.hasPermission(req, perm, action);
const handle = (perm, action, fn) => async (req, res) => {
	try {
		if (!can(req, perm, action)) return res.status(403).json({ ok: false, error: req.__("catalog.common.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: e.status ? req.__(e.message) : req.__("catalog.common.server_error") });
	}
};

/* ─── Публічна сторінка ─── */

// Прості обмеження частоти для публічних адрес (пам'ять процесу)
const hits = new Map();
function limited(req) {
	const k = req.ip || "?";
	const now = Date.now();
	if (hits.size > 50000) hits.clear();
	const h = hits.get(k) || { n: 0, reset: now + 60000 };
	if (h.reset < now) Object.assign(h, { n: 0, reset: now + 60000 });
	h.n++;
	hits.set(k, h);
	return h.n > 60;
}

async function page(req, res, token, extra = {}) {
	res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" });
	const r = await nps.byToken(token);
	const locale = await nps.localeOf(r ? r.id_lang : null);
	const t = nps.texts(locale);
	res.status(r ? 200 : 404).render("pages/clients/nps-public", { t, lang: locale, row: r, token, ...extra });
}

router.get("/nps/:token", async (req, res) => {
	if (limited(req)) return res.status(429).type("text/plain").send("Too many requests");
	const token = String(req.params.token || "");
	try {
		// Оцінка з листа: натиснули цифру — одразу зберігаємо (можна змінити на сторінці)
		if (req.query.score !== undefined) {
			const r = await nps.byToken(token);
			if (r) await nps.answer(token, { score: req.query.score }).catch(() => {});
		}
		await page(req, res, token);
	} catch (e) {
		logging.error(e);
		res.status(500).type("text/plain").send("Error");
	}
});

router.post("/nps/:token", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
	if (limited(req)) return res.status(429).type("text/plain").send("Too many requests");
	const token = String(req.params.token || "");
	try {
		const b = req.body || {};
		const r = await nps.byToken(token);
		let error = null;
		if (r) {
			await nps.answer(token, { score: b.score !== undefined ? b.score : r.score, comment: b.comment }).catch((e) => (error = e.message));
		}
		await page(req, res, token, { saved: !error && b.comment !== undefined, error });
	} catch (e) {
		logging.error(e);
		res.status(500).type("text/plain").send("Error");
	}
});

/* ─── Звіт і налаштування ─── */

router.get("/clients/nps/", auth.isAuthenticated, async (req, res) => {
	if (!can(req, "clients.settings", "view")) return res.status(403).render("pages/error/404", { message: req.__("catalog.common.forbidden"), error: { status: 403 } });
	try {
		const [settings, recipients, sites] = await Promise.all([
			nps.getSettings(),
			nps.recipients(req.user.id_lang || 1),
			require("../../config/database/connection_pool")
				.query(`SELECT id, name FROM ${require("../../config/config").get("configDatabase").prefix}settings_integrations ORDER BY name`)
				.then(([r]) => r)
				.catch(() => []),
		]);
		res.render("pages/clients/nps", { i18n: req, user: req.user, header: { navbar: "clients" }, perms: { edit: can(req, "clients.settings", "edit") }, settings, recipients, sites });
	} catch (e) {
		logging.error(e);
		res.status(500).render("pages/error/404", { message: req.__("catalog.common.server_error"), error: { status: 500 } });
	}
});
router.post("/api/clients/nps/", auth.isAuthenticated, validate(vr.clientsNps), handle("clients.settings", "view", async (req) => nps.report(req.body || {})));
router.post("/api/clients/nps/save/", auth.isAuthenticated, validate(vr.clientsNpsSave), handle("clients.settings", "edit", async (req) => ({ settings: await nps.saveSettings(req.body || {}) })));
router.post("/api/clients/:id/nps/", auth.isAuthenticated, validate(vr.clientsIdNps), handle("clients.list", "view", async (req) => ({ rows: await nps.forClient(parseInt(req.params.id, 10) || 0) })));

module.exports = router;
