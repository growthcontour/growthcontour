"use strict";

/**
 * Облік → Основні засоби і НМА (controllers/accounting/assets.js).
 *   /finance/assets/                          — картки, документи руху, щомісячна амортизація
 *   POST /api/finance/assets/ | get/ | save/ | delete/ | service/ | event/ | event/cancel/
 *   GET  /finance/assets/:id/files/:fid/      — файл картки (?view=1 — зображення в браузері)
 *   POST /api/finance/assets/care/ | care/save/ | care/done/ | care/cancel/   — ремонти й ТО (controllers/accounting/asset-care.js)
 *   POST /api/finance/assets/files/ | :id/files/upload/ (multipart: file, note) | files/delete/
 *   POST /api/finance/assets/use/ | use/moves/ | use/move/ | use/undo/        — МШП в експлуатації (controllers/accounting/in-use.js)
 *   POST /api/finance/assets/runs/ | run/ | run/get/ | run/cancel/
 */
const crypto = require("crypto");
const express = require("express");
const multer = require("multer");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/accounting/assets");
const fa = require("../../controllers/accounting/assets");
const care = require("../../controllers/accounting/asset-care");
const use = require("../../controllers/accounting/in-use");
const audit = require("../../controllers/common/audit");

const upload = multer({
	storage: multer.diskStorage({
		destination: (req, file, cb) => care.ensureDirs().then(() => cb(null, care.TMP), cb),
		filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString("hex") + ".part"),
	}),
	limits: { fileSize: care.MAX_SIZE, files: 1, fields: 5 },
}).single("file");

const can = (req, action = "view") => auth.hasPermission(req, "accounting.assets", action);
const run = (action, fn) => async (req, res) => {
	try {
		await fa.ready();
		const a = typeof action === "function" ? action(req) : action;
		if (!can(req, a)) return res.status(403).json({ ok: false, message: req.__("fa.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "fa.e.server", e.vars || {}) });
	}
};
const logged = (action, entity, fn) => async (req) => {
	const r = await fn(req);
	try {
		audit.log(req, { action: typeof action === "function" ? action(req) : action, module: "accounting", entity, id_entity: r.id || req.body.id || req.body.id_asset || null, count: 1 });
	} catch (e) {}
	return r;
};

router.get("/finance/assets/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await fa.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("fa.e.forbidden"), error: { status: 403 } });
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const [deps] = await pool.query(`SELECT id, name FROM \`${P}company_departments\` ORDER BY name`);
		const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` ORDER BY first_name, last_name LIMIT 1000`);
		const [sups] = await pool.query(`SELECT id, name FROM \`${P}products_suppliers\` ORDER BY name LIMIT 1000`);
		// Методи і початок амортизації нових карток — з облікової політики організації (на сьогодні)
		const orgs = await require("../../controllers/organizations/organizations").options(req);
		const policies = require("../../controllers/accounting/policies");
		const faDefaults = {};
		const faAccounts = {};
		for (const o of orgs) {
			faAccounts[o.id] = await fa.accountOptions(o.id);
			const p = (await policies.at(o.id)).settings.assets;
			faDefaults[o.id] = { tangible: p.tangible_method, intangible: p.intangible_method, low_value: p.low_value_method, low_value_limit: p.low_value_limit, start: p.start };
		}
		res.render("pages/accounting/assets", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { view: true, add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: orgs,
			faDefaults,
			faAccounts,
			departments: deps.map((d) => ({ id: Number(d.id), name: d.name })),
			employees: users.map((u) => ({ id: Number(u.id), name: u.name || u.email || `#${u.id}` })),
			suppliers: sups.map((s) => ({ id: Number(s.id), name: s.name })),
			kinds: fa.KINDS,
			methods: fa.METHODS,
			purposes: fa.PURPOSES,
			repairKinds: care.KINDS,
			repairStatuses: care.STATUSES,
			starts: fa.STARTS,
			eventTypes: fa.EVENT_TYPES,
			statuses: fa.STATUSES,
		});
	} catch (e) {
		next(e);
	}
});

router.post("/api/finance/assets/", auth.isAuthenticated, validate(vr.list), run("view", (req) => fa.list(req, req.body)));
router.post("/api/finance/assets/get/", auth.isAuthenticated, validate(vr.id), run("view", (req) => fa.get(req, req.body.id)));
router.post("/api/finance/assets/save/", auth.isAuthenticated, validate(vr.save), run((req) => (req.body.id ? "edit" : "add"), logged((req) => (req.body.id ? "update" : "create"), "fa_asset", (req) => fa.save(req, req.body))));
router.post("/api/finance/assets/delete/", auth.isAuthenticated, validate(vr.id), run("delete", logged("delete", "fa_asset", (req) => fa.remove(req, req.body.id))));
router.post("/api/finance/assets/service/", auth.isAuthenticated, validate(vr.service), run("edit", logged("in_service", "fa_asset", (req) => fa.putInService(req, req.body.id, req.body.date))));
router.post("/api/finance/assets/event/", auth.isAuthenticated, validate(vr.event), run("add", logged("create", "fa_event", (req) => fa.saveEvent(req, req.body))));
router.post("/api/finance/assets/event/cancel/", auth.isAuthenticated, validate(vr.id), run("delete", logged("cancel", "fa_event", (req) => fa.cancelEvent(req, req.body.id))));
router.post("/api/finance/assets/runs/", auth.isAuthenticated, validate(vr.runs), run("view", (req) => fa.runs(req, req.body.id_organization)));
router.post("/api/finance/assets/run/", auth.isAuthenticated, validate(vr.run), run((req) => (req.body.preview ? "view" : "edit"), logged((req) => (req.body.preview ? "preview" : "depreciation"), "fa_run", (req) => fa.run(req, req.body.id_organization, req.body.period, { preview: !!req.body.preview }))));
router.post("/api/finance/assets/run/get/", auth.isAuthenticated, validate(vr.id), run("view", (req) => fa.runDetails(req, req.body.id)));
router.post("/api/finance/assets/run/cancel/", auth.isAuthenticated, validate(vr.id), run("delete", logged("cancel", "fa_run", (req) => fa.cancelRun(req, req.body.id))));

/* ─── Ремонти й ТО ─── */
router.post("/api/finance/assets/care/", auth.isAuthenticated, validate(vr.care), run("view", (req) => care.list(req, req.body)));
router.post("/api/finance/assets/care/save/", auth.isAuthenticated, validate(vr.careSave), run((req) => (req.body.id ? "edit" : "add"), logged((req) => (req.body.id ? "update" : "create"), "fa_repair", (req) => care.save(req, req.body))));
router.post("/api/finance/assets/care/done/", auth.isAuthenticated, validate(vr.careDone), run("edit", logged("complete", "fa_repair", (req) => care.complete(req, req.body))));
router.post("/api/finance/assets/care/cancel/", auth.isAuthenticated, validate(vr.id), run("delete", logged("cancel", "fa_repair", (req) => care.cancel(req, req.body.id))));

/* ─── Файли картки ─── */
router.get("/finance/assets/:id/files/:fid/", auth.isAuthenticated, validate(vr.fileParams), async (req, res) => {
	if (!can(req)) return res.status(403).send(req.__("fa.e.forbidden"));
	try {
		const view = req.query.view === "1";
		await care.streamFile(req, req.params.id, req.params.fid, res, { view });
		if (!view) audit.log(req, { action: "export", module: "accounting", entity: "fa_file", id_entity: Number(req.params.fid), count: 1 });
	} catch (e) {
		if (!e.status) logging.error(e);
		if (!res.headersSent) res.status(e.status || 500).send(req.__(e.status ? e.message : "fa.e.server"));
	}
});
router.post("/api/finance/assets/files/", auth.isAuthenticated, validate(vr.id), run("view", (req) => care.files(req, req.body.id)));
router.post("/api/finance/assets/:id/files/upload/", auth.isAuthenticated, validate(vr.fileParams), (req, res) => {
	if (!can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("fa.e.forbidden") });
	upload(req, res, async (err) => {
		if (err || !req.file) return res.status(400).json({ ok: false, message: req.__(err && err.code === "LIMIT_FILE_SIZE" ? "fa.e.file_size" : "fa.e.file") });
		try {
			await care.addFile(req, req.params.id, req.file.path, Buffer.from(req.file.originalname, "latin1").toString("utf8"), req.file.mimetype, req.file.size, req.body && req.body.note);
			audit.log(req, { action: "create", module: "accounting", entity: "fa_file", id_entity: Number(req.params.id), count: 1 });
			res.json({ ok: true });
		} catch (e) {
			if (!e.status) logging.error(e);
			res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "fa.e.server", e.vars || {}) });
		}
	});
});
router.post("/api/finance/assets/files/delete/", auth.isAuthenticated, validate(vr.fileDelete), run("delete", logged("delete", "fa_file", (req) => care.removeFile(req, req.body.id, req.body.fid))));

/* ─── Малоцінні предмети в експлуатації ─── */
router.post("/api/finance/assets/use/", auth.isAuthenticated, validate(vr.useList), run("view", (req) => use.list(req, req.body)));
router.post("/api/finance/assets/use/moves/", auth.isAuthenticated, validate(vr.id), run("view", (req) => use.moves(req, req.body.id)));
router.post("/api/finance/assets/use/move/", auth.isAuthenticated, validate(vr.useMove), run("edit", logged((req) => req.body.type, "inventory_in_use", (req) => use.move(req, req.body))));
router.post("/api/finance/assets/use/undo/", auth.isAuthenticated, validate(vr.id), run("delete", logged("cancel", "inventory_in_use", (req) => use.undo(req, req.body.id))));

module.exports = router;
