"use strict";

/**
 * Фінанси → Гроші (controllers/finance/money.js).
 *   /finance/money/       — залишки рахунків і журнал операцій (надходження, видача, переміщення, комісія)
 *   /finance/accounts/    — рахунки грошей (з прив'язкою способів оплати замовлень) і статті руху коштів
 *   POST /api/finance/accounts/list/ | save/ | default/ | delete/
 *   POST /api/finance/items/list/ | save/ | delete/
 *   POST /api/finance/operations/list/ | get/ | create/ | update/ | void/ | assign/
 *   POST /api/finance/reconcile/  — перевірити оплати й повернення всіх замовлень
 * Права: finance.money (операції: view / add / edit / delete = анулювати), finance.accounts (рахунки й статті).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/money");
const m = require("../../controllers/finance/money");
const audit = require("../../controllers/common/audit");

const can = (req, slug, action = "view") => auth.hasPermission(req, slug, action);
/** perm: [slug, action] або масив варіантів (досить одного) */
const handle = (perms, fn) => async (req, res) => {
	try {
		await m.ready();
		const list = Array.isArray(perms[0]) ? perms : [perms];
		if (!list.some(([slug, action]) => can(req, slug, typeof action === "function" ? action(req) : action))) return res.status(403).json({ ok: false, message: req.__("finance.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "finance.e.server", e.vars || {}) });
	}
};
const forbidden = (req, res) => res.status(403).render("pages/error/404", { message: req.__("finance.e.forbidden"), error: { status: 403 } });
const userId = (req) => req.user.userId || req.user.id;

async function baseData(req) {
	const orgs = await require("../../controllers/organizations/organizations").options(req);
	const settings = require("../../controllers/catalog/products/settings");
	const base = await require("../../controllers/orders/currency").getBase();
	const list = ((await settings.get("currencies")).list || []).map((c) => c.code);
	return { organizations: orgs, currencies: [...new Set([base, ...list])], base };
}

router.get("/finance/money/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await m.ready();
		if (!can(req, "finance.money")) return forbidden(req, res);
		res.render("pages/finance/money", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "finance.money", "add"), edit: can(req, "finance.money", "edit"), delete: can(req, "finance.money", "delete"), accounts: can(req, "finance.accounts") },
			...(await baseData(req)),
			items: await m.items({ activeOnly: true, lang: req.getLocale() }),
			opTypes: m.OP_TYPES,
		});
	} catch (e) {
		next(e);
	}
});

router.get("/finance/accounts/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await m.ready();
		if (!can(req, "finance.accounts")) return forbidden(req, res);
		const pool = require("../../config/database/connection_pool");
		const P = require("../../config/config").get("configDatabase").prefix;
		const [users] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM \`${P}users\` WHERE active = 1 ORDER BY first_name, last_name`).catch(() => [[]]);
		const [banks] = await pool.query(`SELECT id, id_organization, account_number, bank_name, currency FROM \`${P}organizations_bank_accounts\` WHERE active = 1 ORDER BY is_default DESC, id`);
		const data = await baseData(req);
		const orgIds = new Set(data.organizations.map((o) => Number(o.id)));
		res.render("pages/finance/accounts", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "finance.accounts", "add"), edit: can(req, "finance.accounts", "edit"), delete: can(req, "finance.accounts", "delete") },
			...data,
			users: users.map((u) => ({ id: u.id, name: u.name || u.email })),
			banks: banks.filter((b) => orgIds.has(Number(b.id_organization))),
			methods: await m.paymentMethods(req.user.id_lang),
			accountTypes: m.ACCOUNT_TYPES,
			activities: m.ACTIVITIES,
		});
	} catch (e) {
		next(e);
	}
});

/* ─── Рахунки ─── */
const VIEW_ANY = [
	["finance.money", "view"],
	["finance.accounts", "view"],
];
router.post("/api/finance/accounts/list/", auth.isAuthenticated, validate(vr.accountsList), handle(VIEW_ANY, async (req) => ({ rows: await m.accounts(req, { activeOnly: !!req.body.active_only, asOf: req.body.as_of, idOrganization: req.body.id_organization || null }) })));
router.post(
	"/api/finance/accounts/save/",
	auth.isAuthenticated,
	validate(vr.account),
	handle(["finance.accounts", (req) => (Number(req.body.id) ? "edit" : "add")], async (req) => {
		const id = Number(req.body.id) || 0;
		const r = await m.saveAccount(req, id, req.body);
		audit.log(req, { action: id ? "update" : "create", module: "finance", entity: "money_account", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/accounts/default/", auth.isAuthenticated, validate(vr.byId), handle(["finance.accounts", "edit"], async (req) => m.setDefaultAccount(req, req.body.id)));
router.post(
	"/api/finance/accounts/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle(["finance.accounts", "delete"], async (req) => {
		const r = await m.removeAccount(req, req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "money_account", id_entity: req.body.id, count: 1 });
		return r;
	})
);

/* ─── Статті ─── */
router.post("/api/finance/accounts/cash-limit/", auth.isAuthenticated, validate(vr.cash), handle(["finance.accounts", "view"], async (req) => require("../../controllers/finance/cash").excess(req, req.body)));
router.post("/api/finance/items/list/", auth.isAuthenticated, validate(vr.empty), handle(VIEW_ANY, async (req) => ({ rows: await m.items({ lang: req.getLocale() }) })));
router.post(
	"/api/finance/items/save/",
	auth.isAuthenticated,
	validate(vr.item),
	handle(["finance.accounts", (req) => (Number(req.body.id) ? "edit" : "add")], async (req) => {
		const id = Number(req.body.id) || 0;
		const r = await m.saveItem(id, req.body);
		audit.log(req, { action: id ? "update" : "create", module: "finance", entity: "cashflow_item", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/items/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle(["finance.accounts", "delete"], async (req) => {
		const r = await m.removeItem(req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "cashflow_item", id_entity: req.body.id, count: 1 });
		return r;
	})
);

/* ─── Операції ─── */
router.post("/api/finance/operations/list/", auth.isAuthenticated, validate(vr.list), handle(["finance.money", "view"], async (req) => m.operations(req, req.body)));
router.post("/api/finance/operations/get/", auth.isAuthenticated, validate(vr.byId), handle(["finance.money", "view"], async (req) => ({ row: await m.operation(req, req.body.id) })));
router.post(
	"/api/finance/operations/create/",
	auth.isAuthenticated,
	validate(vr.create),
	handle(["finance.money", "add"], async (req) => {
		const r = await m.create(req, req.body);
		audit.log(req, { action: "create", module: "finance", entity: "money_operation", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/operations/update/",
	auth.isAuthenticated,
	validate(vr.update),
	handle(["finance.money", "edit"], async (req) => {
		const r = await m.update(req, req.body.id, req.body);
		audit.log(req, { action: "update", module: "finance", entity: "money_operation", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/operations/void/",
	auth.isAuthenticated,
	validate(vr.void),
	handle(["finance.money", "delete"], async (req) => {
		const r = await m.voidOperation(req, req.body.id, req.body.reason);
		audit.log(req, { action: "delete", module: "finance", entity: "money_operation", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/operations/assign/",
	auth.isAuthenticated,
	validate(vr.assign),
	handle(["finance.money", "edit"], async (req) => {
		const r = await m.assignAccount(req, req.body.ids, req.body.id_account);
		audit.log(req, { action: "update", module: "finance", entity: "money_operation_account", id_entity: req.body.id_account, count: r.updated });
		return r;
	})
);
router.post(
	"/api/finance/reconcile/",
	auth.isAuthenticated,
	validate(vr.empty),
	handle(["finance.accounts", "edit"], async (req) => {
		const r = await m.reconcile({ full: true });
		audit.log(req, { action: "update", module: "finance", entity: "money_reconcile", id_entity: userId(req), count: r.changed });
		return r;
	})
);

module.exports = router;
