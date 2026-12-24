"use strict";

/**
 * Кадри і зарплата (controllers/hr/*). Права: hr.employees — розділ, hr.private — персональні дані, оплата, медичні документи.
 *   GET  /finance/payroll/ — розрахунок зарплати, нарахування й утримання, виплати (право hr.payroll)
 *   GET  /finance/payroll/print/ — друк: розрахункова відомість, розрахункові листки, особовий рахунок, відомість на виплату
 *   GET  /hr/ — працівники, накази, табель, відпустки, штатний розпис, довідники
 *   GET  /hr/employees/:id/files/:fid/ — документ працівника
 *   POST /api/hr/… — дані сторінки; кожен перегляд картки і вивантаження документа — у журналі дій
 */
const crypto = require("crypto");
const express = require("express");
const multer = require("multer");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const audit = require("../../controllers/common/audit");
const { validate } = require("../../validator/core");
const vr = require("../../validator/hr/hr");
const db = require("../../controllers/hr/db");
const employees = require("../../controllers/hr/employees");
const orders = require("../../controllers/hr/orders");
const time = require("../../controllers/hr/time");
const payroll = require("../../controllers/hr/payroll");
const payouts = require("../../controllers/hr/payouts");
const payrollPrint = require("../../controllers/hr/payroll-print");
const staff = require("../../controllers/hr/staff");
const providers = require("../../controllers/hr/providers");
const calc = require("../../controllers/hr/payroll-calc");
const people = require("../../controllers/company/people");
const departments = require("../../controllers/company/departments");
const organizations = require("../../controllers/organizations/organizations");

const upload = multer({
	storage: multer.diskStorage({
		destination: (req, file, cb) => employees.ensureDirs().then(() => cb(null, employees.TMP), cb),
		filename: (req, file, cb) => cb(null, `${crypto.randomBytes(16).toString("hex")}.part`),
	}),
	limits: { fileSize: employees.MAX_SIZE, files: 1, fields: 5 },
}).single("file");

const fail = (req, res, e) => {
	if (!e.status) logging.error("[hr]", e);
	res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "hr.e.server", e.vars || {}) });
};
const run = (action, fn, log, page) => async (req, res) => {
	try {
		await db.ready();
		if (!db.can(req, typeof action === "function" ? action(req) : action, page)) throw db.httpErr(403, "hr.e.forbidden");
		const r = await fn(req, req.body || {});
		if (log) audit.log(req, { action: log[0], module: "hr", entity: log[1], id_entity: (r.item && r.item.id) || r.id || (req.body && (req.body.id || req.body.id_employment)) || null, count: 1 });
		res.json({ ok: true, ...r });
	} catch (e) {
		fail(req, res, e);
	}
};
const post = (path, schema, action, fn, log, page) => router.post(`/api/hr/${path}`, auth.isAuthenticated, validate(schema), run(action, fn, log, page));
const saving = (req) => (req.body && req.body.id ? "edit" : "add");

router.get("/hr/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await db.ready();
		if (!db.can(req)) return res.status(403).render("pages/error/404", { message: req.__("hr.e.forbidden"), error: { status: 403 } });
		const orgs = (await organizations.options(req)).map((o) => {
			const p = providers.of(o.country);
			return {
				id: Number(o.id), name: o.name_short, currency: o.base_currency, vacation_days: p.vacation_days, reasons: p.reasons, work_mark: p.work_mark, notice: p.notice || "", print: p.print || "",
				absences: p.absences.map((a) => ({ code: a.code, name: req.__(a.name), mark: a.mark, kind: a.kind })),
			};
		});
		res.render("pages/hr/index", {
			i18n: req, user: req.user, header: { navbar: "users" }, organizations: orgs, users: await people.options(), departments: await departments.options(), order_kinds: orders.KINDS, pay_kinds: orders.PAY_KINDS, employment_kinds: employees.KINDS, file_categories: employees.CATEGORIES,
			perm: { add: db.can(req, "add"), edit: db.can(req, "edit"), delete: db.can(req, "delete"), private: db.isPrivate(req), private_edit: db.can(req, "edit", db.PRIVATE) },
		});
	} catch (e) {
		next(e);
	}
});

/* ─── Працівники ─── */
post("employees/", vr.list, "view", (req, b) => employees.list(req, b));
post("employees/stats/", vr.year, "view", (req, b) => employees.stats(req, b));
post("employees/get/", vr.byId, "view", (req, b) => employees.get(req, b.id), ["view", "hr_employee"]);
post("employees/save/", vr.employee, saving, (req, b) => employees.save(req, b), ["save", "hr_employee"]);
post("employees/employment/", vr.employment, "edit", (req, b) => employees.saveEmployment(req, b), ["update", "hr_employment"]);
post("employees/delete/", vr.byId, "delete", (req, b) => employees.remove(req, b.id), ["delete", "hr_employee"]);
post("employees/files/", vr.byId, "view", (req, b) => employees.files(req, b.id));
post("employees/files/delete/", vr.fileDelete, "delete", (req, b) => employees.removeFile(req, b.id, b.fid), ["delete", "hr_file"]);
router.post("/api/hr/employees/:id/files/upload/", auth.isAuthenticated, validate(vr.fileParams), (req, res) => {
	if (!db.can(req, "edit")) return res.status(403).json({ ok: false, message: req.__("hr.e.forbidden") });
	upload(req, res, async (err) => {
		if (err || !req.file) return res.status(400).json({ ok: false, message: req.__(err && err.code === "LIMIT_FILE_SIZE" ? "hr.e.file_size" : "hr.e.file") });
		try {
			const b = req.body || {};
			await employees.addFile(req, req.params.id, req.file.path, { name: Buffer.from(req.file.originalname, "latin1").toString("utf8"), size: req.file.size, category: b.category, note: b.note });
			audit.log(req, { action: "create", module: "hr", entity: "hr_file", id_entity: Number(req.params.id), count: 1 });
			res.json({ ok: true, ...(await employees.files(req, req.params.id)) });
		} catch (e) {
			fail(req, res, e);
		}
	});
});
router.get("/hr/employees/:id/files/:fid/", auth.isAuthenticated, validate(vr.fileParams), async (req, res) => {
	try {
		await db.ready();
		if (!db.can(req)) throw db.httpErr(403, "hr.e.forbidden");
		await employees.streamFile(req, req.params.id, req.params.fid, res);
		audit.log(req, { action: "export", module: "hr", entity: "hr_file", id_entity: Number(req.params.fid), count: 1 });
	} catch (e) {
		if (!e.status) logging.error("[hr file]", e);
		if (!res.headersSent) res.status(e.status || 500).send(req.__(e.status ? e.message : "hr.e.server"));
	}
});

/* ─── Накази ─── */
post("orders/", vr.year, "view", (req, b) => orders.list(req, b));
post("orders/get/", vr.byId, "view", (req, b) => orders.get(req, b.id));
post("orders/save/", vr.order, saving, (req, b) => orders.save(req, b), ["save", "hr_order"]);
post("orders/post/", vr.byId, "edit", (req, b) => orders.post(req, b.id), ["post", "hr_order"]);
post("orders/cancel/", vr.byId, "delete", (req, b) => orders.cancel(req, b.id), ["cancel", "hr_order"]);
post("orders/delete/", vr.byId, "delete", (req, b) => orders.remove(req, b.id), ["delete", "hr_order"]);

/* ─── Табель, відсутності ─── */
post("timesheet/", vr.sheet, "view", (req, b) => time.sheet(req, b));
post("timesheet/days/", vr.days, "edit", (req, b) => time.saveDays(req, b), ["update", "hr_timesheet"]);
post("timesheet/approve/", vr.sheet, (req) => (req.body.approved ? "edit" : "delete"), (req, b) => time.approve(req, b), ["approve", "hr_timesheet"]);
post("vacations/", vr.year, "view", (req, b) => time.vacations(req, b));
post("absences/save/", vr.absence, "edit", (req, b) => time.saveAbsence(req, b), ["save", "hr_absence"]);
post("absences/delete/", vr.byId, "delete", (req, b) => time.removeAbsence(req, b.id), ["delete", "hr_absence"]);

/* ─── Штатний розпис, довідники ─── */
post("staffing/", vr.staffing, "view", (req, b) => staff.staffing(req, b));
post("staffing/save/", vr.staffing, saving, (req, b) => staff.saveStaffing(req, b), ["save", "hr_staffing"]);
post("staffing/delete/", vr.staffing, "delete", (req, b) => staff.removeStaffing(req, b), ["delete", "hr_staffing"]);
post("positions/", vr.empty, "view", () => staff.positions());
post("positions/save/", vr.position, "edit", (req, b) => staff.savePosition(b), ["save", "hr_position"]);
post("schedules/", vr.empty, "view", (req) => staff.schedules(req));
post("schedules/save/", vr.schedule, "edit", (req, b) => staff.saveSchedule(req, b), ["save", "hr_schedule"]);

/* ─── Зарплата ─── */
// Зарплата — підрозділ фінансів: /finance/payroll/
const pay = (path, schema, action, fn, log) => router.post(`/api/finance/payroll/${path}`, auth.isAuthenticated, validate(schema), run(action, fn, log, db.PAYROLL));
router.get("/finance/payroll/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await db.ready();
		if (!db.can(req, "view", db.PAYROLL)) return res.status(403).render("pages/error/404", { message: req.__("hr.e.forbidden"), error: { status: 403 } });
		const orgs = (await organizations.options(req)).map((o) => ({ id: Number(o.id), name: o.name_short, currency: o.base_currency, facts: providers.of(o.country).payroll.facts.map((f) => ({ code: f.code, name: req.__(f.name), value: f.value })) }));
		res.render("pages/hr/payroll", {
			i18n: req, user: req.user, header: { navbar: "finance" }, organizations: orgs, departments: await departments.options(), costs: payroll.COSTS, accrual_types: calc.MANUAL, deduction_types: calc.DEDUCTIONS, payout_kinds: payouts.KINDS,
			perm: Object.fromEntries(["add", "edit", "delete"].map((a) => [a, db.can(req, a, db.PAYROLL)])),
		});
	} catch (e) {
		next(e);
	}
});
router.get("/finance/payroll/print/", auth.isAuthenticated, validate(vr.payrollPrint), async (req, res) => {
	try {
		await db.ready();
		if (!db.can(req, "view", db.PAYROLL)) throw db.httpErr(403, "hr.e.forbidden");
		const docs = await payrollPrint.docs(req, req.query);
		audit.log(req, { action: "export", module: "hr", entity: "hr_payroll", id_entity: Number(req.query.id || req.query.id_employment) || null, count: 1 });
		res.render("pages/hr/payroll-print", { i18n: req, docs });
	} catch (e) {
		if (!e.status) logging.error("[hr payroll print]", e);
		res.status(e.status || 500).send(req.__(e.status ? e.message : "hr.e.server", e.vars || {}));
	}
});
pay("", vr.sheet, "view", (req, b) => payroll.get(req, b), ["view", "hr_payroll"]);
pay("list/", vr.year, "view", (req, b) => payroll.list(req, b));
pay("build/", vr.sheet, "add", (req, b) => payroll.build(req, b), ["calculate", "hr_payroll"]);
pay("post/", vr.byId, "edit", (req, b) => payroll.post(req, b.id), ["post", "hr_payroll"]);
pay("unpost/", vr.byId, "delete", (req, b) => payroll.unpost(req, b.id), ["cancel", "hr_payroll"]);
pay("settings/", vr.payrollSettings, "edit", (req, b) => payroll.saveSettings(req, b), ["update", "hr_payroll_settings"]);
pay("items/", vr.sheet, "view", (req, b) => payroll.itemsList(req, b));
pay("items/save/", vr.payrollItem, saving, (req, b) => payroll.saveItem(req, b), ["save", "hr_payroll_item"]);
pay("items/delete/", vr.byId, "delete", (req, b) => payroll.removeItem(req, b.id), ["delete", "hr_payroll_item"]);
pay("person/", vr.person, "view", (req, b) => payroll.person(req, b), ["view", "hr_payroll_facts"]);
pay("facts/save/", vr.fact, "edit", (req, b) => payroll.saveFact(req, b), ["save", "hr_payroll_facts"]);
pay("facts/delete/", vr.factDelete, "delete", (req, b) => payroll.removeFact(req, b), ["delete", "hr_payroll_facts"]);
pay("history/", vr.history, "edit", (req, b) => payroll.saveHistory(req, b), ["update", "hr_payroll_history"]);
pay("payouts/", vr.sheet, "view", (req, b) => payouts.list(req, b));
pay("payouts/create/", vr.payoutCreate, "add", (req, b) => payouts.create(req, b), ["create", "hr_payout"]);
pay("payouts/get/", vr.byId, "view", (req, b) => payouts.get(req, b.id));
pay("payouts/save/", vr.payout, "edit", (req, b) => payouts.save(req, b), ["update", "hr_payout"]);
pay("payouts/delete/", vr.byId, "delete", (req, b) => payouts.remove(req, b.id), ["delete", "hr_payout"]);
pay("payouts/pay/", vr.byId, "edit", (req, b) => payouts.pay(req, b.id), ["post", "hr_payout"]);
pay("payouts/cancel/", vr.byId, "delete", (req, b) => payouts.cancel(req, b.id), ["cancel", "hr_payout"]);
pay("payouts/file/", vr.byId, "view", (req, b) => payouts.bankFile(req, b.id), ["export", "hr_payout"]);

module.exports = router;
