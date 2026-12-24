"use strict";

/**
 * Фінанси → Підзвітні кошти (controllers/finance/imprest.js).
 *   /finance/imprest/                       — працівники з залишками під звітом, звіти, видача / повернення
 *   /finance/imprest/reports/new/           — новий авансовий звіт (?account=)
 *   /finance/imprest/reports/:id/           — звіт: рядки, чеки, подати / затвердити / повернути
 *   GET  /finance/imprest/reports/:id/receipts/:lid/ — фото чека
 *   POST /api/finance/imprest/employees/ | issue/ | settle/ | limit/ | settings/save/
 *   POST /api/finance/imprest/reports/ | get/ | save/ | submit/ | approve/ | reject/ | unapprove/ | delete/
 *   POST /api/finance/imprest/reports/:id/receipts/:lid/ (multipart file)
 * Працівник без права finance.imprest бачить і веде лише власні звіти (перевірка — у контролері).
 */
const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/imprest");
const im = require("../../controllers/finance/imprest");
const audit = require("../../controllers/common/audit");

const can = (req, action = "view") => auth.hasPermission(req, "finance.imprest", action);
/** action: null — будь-який автентифікований (права власника перевіряє контролер) */
const handle = (action, fn) => async (req, res) => {
	try {
		await im.ready();
		if (action && !can(req, action)) return res.status(403).json({ ok: false, message: req.__("imprest.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "imprest.e.server", e.vars || {}) });
	}
};
const upload = multer({
	storage: multer.diskStorage({
		destination: (req, file, cb) => im.ensureDirs().then(() => cb(null, im.TMP), cb),
		filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString("hex") + ".part"),
	}),
	limits: { fileSize: im.MAX_SIZE, files: 1, fields: 2 },
}).single("file");

async function pageData(req) {
	const P = require("../../config/config").get("configDatabase").prefix;
	const pool = require("../../config/database/connection_pool");
	const m = require("../../controllers/finance/money");
	const [users] = can(req, "add") ? await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` WHERE active = 1 ORDER BY first_name, last_name`) : [[]];
	return {
		i18n: req,
		user: req.user,
		header: { navbar: "finance" },
		perm: { view: can(req), add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
		me: Number(req.user.userId || req.user.id),
		users: users.map((u) => ({ id: u.id, name: u.name || u.email })),
		accounts: can(req, "add") || can(req, "edit") ? (await m.accounts(req, { activeOnly: true, withBalance: false })).filter((a) => a.type !== "imprest").map((a) => ({ id: a.id, name: a.name, currency: a.currency, id_organization: a.id_organization, organization: a.organization })) : [],
		organizations: await require("../../controllers/organizations/organizations").options(req),
		items: (await m.items({ activeOnly: true, lang: req.getLocale() })).filter((i) => i.direction !== "in").map((i) => ({ id: i.id, name: i.name })),
		today: im.today(),
	};
}

router.get("/finance/imprest/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await im.ready();
		res.render("pages/finance/imprest", { ...(await pageData(req)), settings: await im.getSettings() });
	} catch (e) {
		next(e);
	}
});
const reportPage = (id) => async (req, res, next) => {
	try {
		await im.ready();
		res.render("pages/finance/imprest-report", { ...(await pageData(req)), reportId: id(req), accountId: Number((req.query || {}).account) || null });
	} catch (e) {
		next(e);
	}
};
router.get("/finance/imprest/reports/new/", auth.isAuthenticated, reportPage(() => 0));
router.get("/finance/imprest/reports/:id/", auth.isAuthenticated, validate(vr.id), reportPage((req) => Number(req.params.id)));
router.get("/finance/imprest/reports/:id/receipts/:lid/", auth.isAuthenticated, validate(vr.receipt), async (req, res) => {
	try {
		await im.streamReceipt(req, Number(req.params.id), Number(req.params.lid), res);
	} catch (e) {
		if (!e.status) logging.error(e);
		if (!res.headersSent) res.status(e.status || 500).send(req.__(e.status ? e.message : "imprest.e.server"));
	}
});

router.post("/api/finance/imprest/employees/", auth.isAuthenticated, validate(vr.empty), handle(null, async (req) => im.employees(req)));
router.post(
	"/api/finance/imprest/issue/",
	auth.isAuthenticated,
	validate(vr.issue),
	handle("add", async (req) => {
		const r = await im.issue(req, req.body);
		audit.log(req, { action: "create", module: "finance", entity: "imprest_issue", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/imprest/settle/",
	auth.isAuthenticated,
	validate(vr.settle),
	handle("edit", async (req) => {
		const r = await im.settle(req, req.body);
		audit.log(req, { action: "create", module: "finance", entity: "imprest_" + (req.body.direction === "reimburse" ? "reimburse" : "return"), id_entity: r.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/imprest/limit/", auth.isAuthenticated, validate(vr.limit), handle("edit", async (req) => im.setLimit(req, req.body.id, req.body.limit)));
router.post(
	"/api/finance/imprest/settings/save/",
	auth.isAuthenticated,
	validate(vr.settings),
	handle("edit", async (req) => ({ settings: await im.saveSettings(req.body, req.user.userId || req.user.id) }))
);

router.post(
	"/api/finance/imprest/suppliers/",
	auth.isAuthenticated,
	validate(vr.suppliers),
	handle(null, async (req) => ({ rows: (await require("../../controllers/catalog/products/suppliers").options(req.body.q)).slice(0, 15).map((s) => ({ id: Number(s.id), name: s.name })) }))
);
router.post("/api/finance/imprest/reports/", auth.isAuthenticated, validate(vr.reports), handle(null, async (req) => im.reports(req, req.body)));
router.post("/api/finance/imprest/reports/get/", auth.isAuthenticated, validate(vr.byId), handle(null, async (req) => ({ row: await im.get(req, req.body.id) })));
router.post("/api/finance/imprest/reports/save/", auth.isAuthenticated, validate(vr.save), handle(null, async (req) => im.save(req, Number(req.body.id) || 0, req.body)));
router.post("/api/finance/imprest/reports/submit/", auth.isAuthenticated, validate(vr.byId), handle(null, async (req) => im.submit(req, req.body.id)));
const logged = (entity, fn) => async (req) => {
	const r = await fn(req);
	audit.log(req, { action: "update", module: "finance", entity, id_entity: req.body.id, count: 1 });
	return r;
};
router.post("/api/finance/imprest/reports/approve/", auth.isAuthenticated, validate(vr.byId), handle("edit", logged("imprest_approve", (req) => im.approve(req, req.body.id))));
router.post("/api/finance/imprest/reports/reject/", auth.isAuthenticated, validate(vr.reject), handle("edit", logged("imprest_reject", (req) => im.reject(req, req.body.id, req.body.reason))));
router.post("/api/finance/imprest/reports/unapprove/", auth.isAuthenticated, validate(vr.byId), handle("edit", logged("imprest_unapprove", (req) => im.unapprove(req, req.body.id))));
router.post("/api/finance/imprest/reports/delete/", auth.isAuthenticated, validate(vr.byId), handle(null, async (req) => im.remove(req, req.body.id)));
router.post("/api/finance/imprest/reports/:id/receipts/:lid/", auth.isAuthenticated, validate(vr.receipt), (req, res) => {
	upload(req, res, async (err) => {
		if (err) return res.status(400).json({ ok: false, message: req.__(err.code === "LIMIT_FILE_SIZE" ? "imprest.e.file_size" : "imprest.e.file") });
		if (!req.file) return res.status(400).json({ ok: false, message: req.__("imprest.e.file") });
		try {
			await im.addReceipt(req, Number(req.params.id), Number(req.params.lid), req.file.path, Buffer.from(req.file.originalname || "", "latin1").toString("utf8"), req.file.mimetype, req.file.size);
			res.json({ ok: true });
		} catch (e) {
			if (!e.status) logging.error(e);
			res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "imprest.e.server") });
		}
	});
});

module.exports = router;
