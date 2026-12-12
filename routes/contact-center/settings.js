"use strict";

/**
 * Контакт-центр → Налаштування: розподіл діалогів, SLA, оцінка (CSAT), швидкі відповіді, статистика.
 * Право contact_center.settings (view — бачити, edit — змінювати). Швидкі відповіді в діалозі — кожному, хто увійшов:
 * особисті створює кожен, спільні — лише з правом edit.
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/contact-center/settings");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const desk = require("../../controllers/contact-center/desk");

const P = config.get("configDatabase").prefix;
const SLUG = desk.SLUG;
const uid = (req) => req.user.userId || req.user.id;
const need = (action) => (req, res, next) => (auth.hasPermission(req, SLUG, action) ? next() : res.status(403).json({ ok: false, message: req.__("contact_center.settings.e.forbidden") }));
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "contact_center.settings.e.server") });
	}
};

router.get("/contact-center/settings/", auth.isAuthenticated, auth.checkPermission(SLUG, "view"), async (req, res) => {
	try {
		const idLang = req.user.id_lang || 1;
		const [[groups], [channels], settings] = await Promise.all([
			pool.query(`SELECT g.id, COALESCE(gl.name, CONCAT('#', g.id)) AS name FROM \`${P}users_groups\` g LEFT JOIN \`${P}users_groups_lang\` gl ON gl.id_group = g.id AND gl.id_lang = ? ORDER BY g.id`, [idLang]),
			pool.query(`SELECT id, name, type FROM \`${P}contact_center_channels\` WHERE deleted = 0 ORDER BY sort_order, id`),
			desk.settings(),
		]);
		res.render("pages/contact-center/settings/index", { i18n: req, user: req.user, header: { navbar: "contact-center" }, groups, channels, settings, canEdit: auth.hasPermission(req, SLUG, "edit") });
	} catch (e) {
		logging.error(e);
		res.status(500).send(req.__("contact_center.settings.e.server"));
	}
});

router.post("/api/contact-center/settings/save/", auth.isAuthenticated, need("edit"), validate(vr.centerSettingsSave), handle(async (req) => ({ settings: await desk.saveSettings(req.body || {}) })));
router.post("/api/contact-center/settings/stats/", auth.isAuthenticated, need("view"), validate(vr.centerSettingsStats), handle(async (req) => ({ stats: await desk.stats(Math.min(365, Math.max(1, parseInt((req.body || {}).days, 10) || 30))) })));
router.post("/api/contact-center/settings/replies/", auth.isAuthenticated, need("view"), validate(vr.centerSettingsReplies), handle(async () => ({ rows: await desk.allReplies() })));

// Швидкі відповіді в діалозі
router.post("/api/contact-center/replies/", auth.isAuthenticated, validate(vr.contactCenterReplies), handle(async (req) => ({ rows: await desk.replies(uid(req)) })));
router.post(
	"/api/contact-center/replies/save/",
	auth.isAuthenticated,
	validate(vr.centerRepliesSave),
	handle(async (req) => ({ id: await desk.saveReply(req.body || {}, uid(req), auth.hasPermission(req, SLUG, "edit")) }))
);
router.post(
	"/api/contact-center/replies/delete/",
	auth.isAuthenticated,
	validate(vr.centerRepliesDelete),
	handle(async (req) => {
		await desk.removeReply(parseInt((req.body || {}).id, 10) || 0, uid(req), auth.hasPermission(req, SLUG, "edit"));
		return {};
	})
);
router.post(
	"/api/contact-center/replies/used/",
	auth.isAuthenticated,
	validate(vr.centerRepliesUsed),
	handle(async (req) => {
		await desk.usedReply(parseInt((req.body || {}).id, 10) || 0);
		return {};
	})
);

// SLA й оцінка діалогу — для сторінки діалогу
router.post("/api/contact-center/chat/:id/desk/", auth.isAuthenticated, validate(vr.chatIdDesk), handle(async (req) => desk.forConversation(parseInt(req.params.id, 10) || 0)));

module.exports = router;