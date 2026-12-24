"use strict";

/**
 * Фінанси → Платіжні інструкції (controllers/finance/payments.js).
 *   /finance/payments/                       — реєстр, картка, вивантаження файлу для банку
 *   /finance/payments/file/:id/              — завантажити вивантажений файл
 *   POST /api/finance/payments/list/ | get/ | receivers/ | save/ | copy/ | ready/ | reopen/ | cancel/ | send/ | export/ | execute/
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/payments");
const pay = require("../../controllers/finance/payments");
const formats = require("../../controllers/finance/payment-formats");

const can = (req, action = "view") => auth.hasPermission(req, "finance.payments", action);
const yes = (v) => [true, 1, "1", "true", "on"].includes(v);
/** Помилка рядка файлу містить власний ключ локалі: спершу перекладається він */
const say = (req, e) => {
	const vars = { ...(e.vars || e.params || {}) };
	for (const k of ["error", "msg"]) if (vars[k] && vars[k].key) vars[k] = req.__(vars[k].key, vars[k].vars || {});
	return req.__(e.status ? e.message : "payments.e.server", vars);
};
const handle = (action, fn) => async (req, res) => {
	try {
		await pay.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("payments.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: say(req, e), code: e.status ? e.message : undefined });
	}
};
const log = (req, action, id, details, count = 1) => audit.log(req, { action, module: "finance", entity: "payment_order", id_entity: id || null, count, details: details || {} });

router.get("/finance/payments/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await pay.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("payments.e.forbidden"), error: { status: 403 } });
		const m = require("../../controllers/finance/money");
		const lang = req.getLocale ? req.getLocale() : "en";
		res.render("pages/finance/payments", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			accounts: (await m.accounts(req, { activeOnly: true, withBalance: true })).filter((a) => a.type === "bank").map((a) => ({ id: a.id, name: a.name, currency: a.currency, id_organization: a.id_organization, organization: a.organization, balance: a.balance })),
			items: (await m.items({ activeOnly: true, lang: req.getLocale() })).filter((i) => i.direction !== "in").map((i) => ({ id: i.id, name: i.name, code: i.code })),
			formats: formats.list(lang),
			direct: await require("../../controllers/finance/bank-api").payingAccounts(),
			kinds: pay.KINDS,
			statuses: pay.STATUSES,
		});
	} catch (e) {
		next(e);
	}
});
router.get("/finance/payments/file/:id/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await pay.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("payments.e.forbidden"), error: { status: 403 } });
		const f = await pay.file(req, req.params.id);
		log(req, "export", null, { batch: Number(req.params.id) });
		res.set("Cache-Control", "private, no-store");
		res.attachment(f.name);
		res.set("Content-Type", f.mime);
		res.send(f.content);
	} catch (e) {
		if (e.status) return res.status(e.status).render("pages/error/404", { message: say(req, e), error: { status: e.status } });
		next(e);
	}
});

const P = "/api/finance/payments/";
router.post(`${P}list/`, auth.isAuthenticated, validate(vr.list), handle("view", (req, b) => pay.list(req, b)));
router.post(`${P}get/`, auth.isAuthenticated, validate(vr.byId), handle("view", (req, b) => pay.get(req, b.id)));
router.post(`${P}receivers/`, auth.isAuthenticated, validate(vr.receivers), handle("add", (req, b) => pay.receivers(req, b.id_organization, b.q)));
router.post(`${P}save/`, auth.isAuthenticated, validate(vr.save), (req, res, next) => handle(req.body && req.body.id ? "edit" : "add", async (rq, b) => {
	const r = await pay.save(rq, b);
	log(rq, b.id ? "update" : "create", r.id);
	return r;
})(req, res, next));
router.post(`${P}copy/`, auth.isAuthenticated, validate(vr.byId), handle("add", async (req, b) => {
	const r = await pay.copy(req, b.id);
	log(req, "create", r.id, { copy_of: b.id });
	return r;
}));
router.post(`${P}ready/`, auth.isAuthenticated, validate(vr.ready), handle("edit", async (req, b) => {
	// Кожна інструкція окремо: одна без погодження не зупиняє решту
	const out = { done: 0, errors: [] };
	for (const id of b.ids)
		try {
			await pay.markReady(req, id);
			out.done++;
		} catch (e) {
			if (!e.status) throw e;
			out.errors.push({ id, message: say(req, e) });
		}
	log(req, "update", b.ids.length === 1 ? b.ids[0] : null, { status: "ready" }, out.done);
	return out;
}));
/** Прямо в банк (API). Кожна окремо: відмова банку в одній не зупиняє решту */
router.post(`${P}send/`, auth.isAuthenticated, validate(vr.send), handle("edit", async (req, b) => {
	const out = { done: 0, bank: "", errors: [] };
	for (const id of b.ids)
		try {
			out.bank = (await pay.send(req, id, yes(b.force))).bank;
			out.done++;
		} catch (e) {
			if (!e.status) throw e;
			out.errors.push({ id, code: e.message, message: say(req, e) });
		}
	log(req, "update", b.ids.length === 1 ? b.ids[0] : null, { action: "send", failed: out.errors.length }, out.done);
	return out;
}));
for (const [name, action, fn] of [
	["reopen", "edit", (req, b) => pay.reopen(req, b.id, yes(b.force))],
	["cancel", "delete", (req, b) => pay.cancel(req, b.id, b.reason, yes(b.force))],
	["execute", "edit", (req, b) => pay.execute(req, b.id, b.date)],
])
	router.post(`${P}${name}/`, auth.isAuthenticated, validate(vr[name] || vr.byId), handle(action, async (req, b) => {
		const r = await fn(req, b);
		log(req, "update", b.id, { action: name });
		return r;
	}));
router.post(`${P}export/`, auth.isAuthenticated, validate(vr.exportFile), handle("edit", async (req, b) => {
	const r = await pay.exportFile(req, b.ids, b.format);
	log(req, "export", null, { batch: r.id_batch, format: b.format }, b.ids.length);
	return r;
}));

module.exports = router;
