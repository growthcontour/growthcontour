"use strict";

/**
 * Фінанси → Договори (controllers/finance/contracts.js).
 *   /finance/contracts/            — реєстр договорів (фільтри, "закінчуються")
 *   /finance/contracts/new/        — новий (?client= / ?supplier= / ?deal= — підставити)
 *   /finance/contracts/:id/        — картка: умови, графік, файли, пов'язане
 *   GET  /finance/contracts/:id/files/:fid/  — завантажити файл
 *   POST /api/finance/contracts/list/ | get/ | save/ | delete/ | counterparties/ | options/
 *   POST /api/finance/contracts/:id/files/upload/ (multipart: file, note) | files/delete/
 *   POST /api/finance/contracts/addenda/save/ | activate/ | cancel/ | delete/ — додаткові угоди
 *   POST /api/finance/contracts/penalties/save/ — штрафні умови; claims/calc/ | save/ | status/ | delete/ — претензії
 *   GET  /finance/contracts/claims/:id/print/ — претензія для друку
 *   POST /api/orders/:id/contract/, /api/deals/:id/contract/ — договір замовлення / угоди
 * Право finance.contracts: view / add / edit / delete. Вибір договору в замовленні / угоді — право редагування
 * замовлень / угод і перегляду договорів.
 */
const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/contracts");
const ct = require("../../controllers/finance/contracts");
const terms = require("../../controllers/finance/contract-terms");
const audit = require("../../controllers/common/audit");

const SLUG = "finance.contracts";
const can = (req, action = "view") => auth.hasPermission(req, SLUG, action);
const handle = (action, fn) => async (req, res) => {
	try {
		await ct.ready();
		if (action && !can(req, typeof action === "function" ? action(req) : action)) return res.status(403).json({ ok: false, message: req.__("contracts.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "contracts.e.server", e.vars || {}) });
	}
};
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("contracts.e.forbidden"), error: { status: 403 } });
const intId = (v) => parseInt(v, 10);

const upload = multer({
	storage: multer.diskStorage({
		destination: (req, file, cb) => ct.ensureDirs().then(() => cb(null, ct.TMP), cb),
		filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString("hex") + ".part"),
	}),
	limits: { fileSize: ct.MAX_SIZE, files: 1, fields: 5 },
}).single("file");

async function page(req, res, next, id) {
	try {
		await ct.ready();
		if (!can(req, "view") || (id === 0 && !can(req, "add"))) return forbidden(req, res);
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const settings = require("../../controllers/catalog/products/settings");
		const base = await require("../../controllers/orders/currency").getBase();
		const list = ((await settings.get("currencies")).list || []).map((c) => c.code);
		const [users] = id === null ? [[]] : await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` WHERE active = 1 ORDER BY first_name, last_name`);
		// Підстановка з картки клієнта / постачальника / угоди: /finance/contracts/new/?client=5
		const prefill = {};
		if (id === 0) {
			const q = req.query || {};
			if (/^\d+$/.test(String(q.client || ""))) {
				const [[c]] = await pool.query(`SELECT id, display_name AS name FROM \`${P}clients\` WHERE id = ?`, [intId(q.client)]);
				if (c) prefill.counterparty = { type: "client", id: c.id, name: c.name };
			}
			if (/^\d+$/.test(String(q.supplier || ""))) {
				const [[s]] = await pool.query(`SELECT id, name FROM \`${P}products_suppliers\` WHERE id = ?`, [intId(q.supplier)]);
				if (s) prefill.counterparty = { type: "supplier", id: s.id, name: s.name };
				prefill.kind = "purchase";
			}
			if (/^\d+$/.test(String(q.deal || ""))) {
				const [[d]] = await pool.query(`SELECT d.id, d.title, d.id_client, d.id_organization, d.amount, d.amount_currency, c.display_name FROM \`${P}deals\` d LEFT JOIN \`${P}clients\` c ON c.id = d.id_client WHERE d.id = ?`, [intId(q.deal)]);
				if (d) Object.assign(prefill, { id_deal: d.id, title: d.title, id_organization: d.id_organization, currency: d.amount_currency, amount_total: d.amount, ...(d.id_client ? { counterparty: { type: "client", id: d.id_client, name: d.display_name } } : {}) });
			}
		}
		res.render(id === null ? "pages/finance/contracts" : "pages/finance/contract", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			contractId: id,
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			organizations: await require("../../controllers/organizations/organizations").options(req),
			currencies: [...new Set([base, ...list])],
			users: users.map((u) => ({ id: u.id, name: u.name || u.email })),
			kinds: ct.KINDS,
			statuses: ct.STATUSES,
			terms: ct.TERMS,
			penaltyOptions: { events: terms.EVENTS, parties: terms.PARTIES, modes: terms.MODES },
			permClaim: auth.hasPermission(req, "finance.settlements", "add"),
			schedKinds: ct.SCHED_KINDS,
			prefill,
			maxSizeMb: Math.round(ct.MAX_SIZE / 1048576),
		});
	} catch (e) {
		next(e);
	}
}

router.get("/finance/contracts/", auth.isAuthenticated, (req, res, next) => page(req, res, next, null));
router.get("/finance/contracts/new/", auth.isAuthenticated, (req, res, next) => page(req, res, next, 0));
router.get("/finance/contracts/:id/", auth.isAuthenticated, validate(vr.id), (req, res, next) => page(req, res, next, intId(req.params.id)));
router.get("/finance/contracts/:id/files/:fid/", auth.isAuthenticated, validate(vr.file), async (req, res) => {
	if (!can(req, "view")) return res.status(403).send(req.__("contracts.e.forbidden"));
	try {
		await ct.streamFile(req, intId(req.params.id), intId(req.params.fid), res);
		audit.log(req, { action: "export", module: "finance", entity: "contract_file", id_entity: intId(req.params.fid), count: 1 });
	} catch (e) {
		if (!e.status) logging.error(e);
		if (!res.headersSent) res.status(e.status || 500).send(req.__(e.status ? e.message : "contracts.e.server"));
	}
});

router.post("/api/finance/contracts/list/", auth.isAuthenticated, validate(vr.list), handle("view", async (req) => ct.list(req, req.body)));
router.post("/api/finance/contracts/get/", auth.isAuthenticated, validate(vr.byId), handle("view", async (req) => ({ row: await ct.get(req, req.body.id) })));
router.post(
	"/api/finance/contracts/save/",
	auth.isAuthenticated,
	validate(vr.save),
	handle(
		(req) => (Number(req.body.id) ? "edit" : "add"),
		async (req) => {
			const id = Number(req.body.id) || 0;
			const r = await ct.save(req, id, req.body);
			audit.log(req, { action: id ? "update" : "create", module: "finance", entity: "contract", id_entity: r.id, count: 1 });
			return r;
		}
	)
);
router.post(
	"/api/finance/contracts/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await ct.remove(req, req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "contract", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/contracts/counterparties/", auth.isAuthenticated, validate(vr.counterparties), handle("view", async (req) => ({ rows: await ct.counterparties(req.body.q) })));
router.post("/api/finance/contracts/options/", auth.isAuthenticated, validate(vr.options), handle("view", async (req) => ({ rows: await ct.options(req, req.body) })));

router.post("/api/finance/contracts/:id/files/upload/", auth.isAuthenticated, validate(vr.upload), (req, res) => {
	if (!can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("contracts.e.forbidden") });
	upload(req, res, async (err) => {
		if (err) return res.status(400).json({ ok: false, message: req.__(err.code === "LIMIT_FILE_SIZE" ? "contracts.e.file_size" : "contracts.e.file") });
		if (!req.file) return res.status(400).json({ ok: false, message: req.__("contracts.e.file") });
		try {
			await ct.addFile(req, intId(req.params.id), req.file.path, Buffer.from(req.file.originalname, "latin1").toString("utf8"), req.file.mimetype, req.file.size, req.body && req.body.note);
			audit.log(req, { action: "create", module: "finance", entity: "contract_file", id_entity: intId(req.params.id), count: 1 });
			res.json({ ok: true });
		} catch (e) {
			if (!e.status) logging.error(e);
			res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "contracts.e.server") });
		}
	});
});
router.post(
	"/api/finance/contracts/files/delete/",
	auth.isAuthenticated,
	validate(vr.fileDelete),
	handle("edit", async (req) => {
		const r = await ct.removeFile(req, req.body.id, req.body.fid);
		audit.log(req, { action: "delete", module: "finance", entity: "contract_file", id_entity: req.body.fid, count: 1 });
		return r;
	})
);

/* ─── Додаткові угоди, штрафні умови, претензії ─── */
const act = (path, schema, fn, action, entity) =>
	router.post(
		`/api/finance/contracts/${path}/`,
		auth.isAuthenticated,
		validate(schema),
		handle("edit", async (req) => {
			const r = await fn(req, req.body);
			if (action) audit.log(req, { action, module: "finance", entity, id_entity: r.id || Number(req.body.id || req.body.id_contract), count: 1 });
			return r;
		})
	);
act("addenda/save", vr.addendum, terms.saveAddendum, "update", "contract_addendum");
act("addenda/activate", vr.byId, (req, b) => terms.activateAddendum(req, b.id), "update", "contract_addendum");
act("addenda/cancel", vr.byId, (req, b) => terms.cancelAddendum(req, b.id), "update", "contract_addendum");
act("addenda/delete", vr.byId, (req, b) => terms.removeAddendum(req, b.id), "delete", "contract_addendum");
act("penalties/save", vr.penalties, terms.savePenalties, "update", "contract_penalties");
act("claims/calc", vr.claim, terms.calculate);
act("claims/save", vr.claim, terms.saveClaim, "create", "contract_claim");
act("claims/delete", vr.byId, (req, b) => terms.removeClaim(req, b.id), "delete", "contract_claim");
act(
	"claims/status",
	vr.claimStatus,
	(req, b) => {
		// Визнання і його скасування змінюють взаєморозрахунки
		if ((b.status === "accepted" || b.accepted) && !auth.hasPermission(req, "finance.settlements", "add")) throw Object.assign(new Error("contracts.e.settlements_right"), { status: 403 });
		return terms.setClaim(req, b);
	},
	"update",
	"contract_claim"
);
router.get("/finance/contracts/claims/:id/print/", auth.isAuthenticated, validate(vr.id), async (req, res, next) => {
	try {
		if (!can(req, "view")) return forbidden(req, res);
		const data = await terms.claimPrint(req, intId(req.params.id));
		audit.log(req, { action: "export", module: "finance", entity: "contract_claim", id_entity: data.claim.id, count: 1 });
		res.render("pages/finance/contract-claim-print", { i18n: req, user: req.user, d: data });
	} catch (e) {
		if (e.status) return res.status(e.status).render("pages/error/404", { message: req.__(e.message), error: { status: e.status } });
		next(e);
	}
});

/* ─── Договір замовлення / угоди ─── */
function assignRoute(entity) {
	return async (req, res) => {
		try {
			const id = intId(req.params.id);
			const access = require(entity === "order" ? "../../controllers/orders/access" : "../../controllers/deals/access");
			const editSlug = entity === "order" ? "orders.list" : access.SLUG;
			if (!can(req, "view") || !auth.hasPermission(req, editSlug, "edit") || !(await access.visible(req, [id]))) return res.status(403).json({ ok: false, message: req.__("contracts.e.forbidden") });
			const r = await ct.assign(req, entity, id, req.body.id_contract || null);
			if (!r) return res.status(404).json({ ok: false, message: req.__("contracts.e.not_found") });
			audit.log(req, { action: "update", module: entity === "order" ? "orders" : "deals", entity: `${entity}_contract`, id_entity: id, count: 1 });
			res.json({ ok: true, ...r });
		} catch (e) {
			if (!e.status) logging.error(e);
			res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "contracts.e.server") });
		}
	};
}
router.post("/api/orders/:id/contract/", auth.isAuthenticated, validate(vr.assign), assignRoute("order"));
router.post("/api/deals/:id/contract/", auth.isAuthenticated, validate(vr.assign), assignRoute("deal"));

module.exports = router;
