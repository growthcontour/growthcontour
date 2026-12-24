"use strict";

/**
 * Фінанси → Банківські виписки (controllers/finance/bank.js).
 *   /finance/bank/                         — завантаження виписок, рядки, обробка, правила
 *   POST /api/finance/bank/preview/        — multipart file + id_account: формат, колонки CSV, збережений профіль
 *   POST /api/finance/bank/import/         — multipart file + id_account, format, profile (JSON), save_profile
 *   POST /api/finance/bank/statements/ | statement/delete/ | lines/ | candidates/ | orders/ | process/ | undo/ | reprocess/
 *   POST /api/finance/bank/rules/ | rules/save/ | rules/delete/
 *   POST /api/finance/bank/api/list/ | save/ | delete/ | remote/ | accounts/ — підключення банків (controllers/finance/bank-api.js), право finance.bank_api
 *   POST /api/finance/bank/api/start/      — забрати виписки з банків зараз (право finance.bank: add)
 * Право finance.bank: view; add — завантажувати; edit — обробляти й правила; delete — видаляти виписки.
 */
const express = require("express");
const multer = require("multer");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const logging = require("../../logging/logging");
const { validate } = require("../../validator/core");
const vr = require("../../validator/finance/bank");
const bank = require("../../controllers/finance/bank");
const audit = require("../../controllers/common/audit");
const api = require("../../controllers/finance/bank-api");

const SLUG = "finance.bank";
const can = (req, action = "view") => auth.hasPermission(req, SLUG, action);
const fail = (req, res, e) => {
	if (!e.status) logging.error(e);
	res.status(e.status || 500).json({ ok: false, message: req.__(e.status ? e.message : "bank.e.server", e.vars || {}) });
};
const handle = (action, fn) => async (req, res) => {
	try {
		await bank.ready();
		if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("bank.e.forbidden") });
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		fail(req, res, e);
	}
};

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: bank.MAX_FILE, files: 1, fields: 10, fieldSize: 64 * 1024 } }).single("file");
const withFile = (action, fn) => (req, res) => {
	if (!can(req, action)) return res.status(403).json({ ok: false, message: req.__("bank.e.forbidden") });
	upload(req, res, async (err) => {
		if (err) return res.status(400).json({ ok: false, message: req.__(err.code === "LIMIT_FILE_SIZE" ? "bank.e.file_size" : "bank.e.file") });
		if (!req.file) return res.status(400).json({ ok: false, message: req.__("bank.e.file") });
		try {
			await bank.ready();
			let profile = null;
			if (req.body && req.body.profile) {
				try {
					profile = JSON.parse(String(req.body.profile));
				} catch (e) {
					return res.status(400).json({ ok: false, message: req.__("bank.e.profile") });
				}
				if (!profile || typeof profile !== "object" || Array.isArray(profile) || JSON.stringify(profile).length > 4000) return res.status(400).json({ ok: false, message: req.__("bank.e.profile") });
			}
			res.json({ ok: true, ...(await fn(req, profile)) });
		} catch (e) {
			fail(req, res, e);
		}
	});
};

/** Дані вкладки "Підключення"; без права на неї — лише чи є що завантажувати */
async function apiView(req) {
	await api.ready();
	const list = (await api.list(req)).rows;
	return {
		view: canApi(req, "view"), add: canApi(req, "add"), edit: canApi(req, "edit"), delete: canApi(req, "delete"),
		connected: list.some((c) => c.active && c.accounts.length),
		titles: Object.fromEntries(api.providers().map((p) => [`api_${p.code}`, p.title])),
		intervals: api.INTERVALS,
		providers: api.providers().map((p) => ({ ...p, help: p.help ? req.__(p.help) : "", fields: p.fields.map((f) => ({ ...f, label: req.__(f.label) })) })),
	};
}

router.get("/finance/bank/", auth.isAuthenticated, async (req, res, next) => {
	try {
		await bank.ready();
		if (!can(req)) return res.status(403).render("pages/error/404", { message: req.__("bank.e.forbidden"), error: { status: 403 } });
		const m = require("../../controllers/finance/money");
		res.render("pages/finance/bank", {
			i18n: req,
			user: req.user,
			header: { navbar: "finance" },
			perm: { add: can(req, "add"), edit: can(req, "edit"), delete: can(req, "delete") },
			accounts: (await m.accounts(req, { activeOnly: true, withBalance: false })).map((a) => ({ id: a.id, name: a.name, currency: a.currency, organization: a.organization, id_organization: a.id_organization, type: a.type })),
			organizations: await require("../../controllers/organizations/organizations").options(req),
			items: await m.items({ activeOnly: true, lang: req.getLocale() }),
			formats: bank.formats(req.getLocale ? req.getLocale() : "en"),
			tab: ["lines", "statements", "rules", "api"].includes(req.query.tab) ? req.query.tab : "lines",
			bankApi: await apiView(req),
		});
	} catch (e) {
		next(e);
	}
});

router.post(
	"/api/finance/bank/preview/",
	auth.isAuthenticated,
	withFile("add", async (req) => {
		const a = await bank.accountOf(req, Number(req.body.id_account));
		return { ...bank.preview(req.file.buffer, null), saved: bank.profileOf(a) };
	})
);
router.post(
	"/api/finance/bank/import/",
	auth.isAuthenticated,
	withFile("add", async (req, profile) => {
		const r = await bank.importFile(req, {
			id_account: Number(req.body.id_account),
			buffer: req.file.buffer,
			file_name: Buffer.from(req.file.originalname || "", "latin1").toString("utf8"),
			format: ["auto", "csv", "mt940", "camt053", ...bank.formats().map((f) => f.code)].includes(req.body.format) ? req.body.format : "auto",
			profile,
			save_profile: req.body.save_profile === "1",
		});
		audit.log(req, { action: "import", module: "finance", entity: "bank_statement", id_entity: r.id, count: r.added });
		return r;
	})
);

router.post("/api/finance/bank/statements/", auth.isAuthenticated, validate(vr.statements), handle("view", async (req) => bank.statements(req, req.body)));
router.post(
	"/api/finance/bank/statement/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("delete", async (req) => {
		const r = await bank.removeStatement(req, req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "bank_statement", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/bank/lines/", auth.isAuthenticated, validate(vr.lines), handle("view", async (req) => bank.lines(req, req.body)));
router.post("/api/finance/bank/candidates/", auth.isAuthenticated, validate(vr.byId), handle("edit", async (req) => bank.candidates(req, req.body.id)));
router.post("/api/finance/bank/parties/", auth.isAuthenticated, validate(vr.parties), handle("edit", async (req) => ({ rows: await require("../../controllers/finance/contracts").counterparties(req.body.q) })));
router.post("/api/finance/bank/orders/", auth.isAuthenticated, validate(vr.orders), handle("edit", async (req) => bank.orders(req, req.body.id, req.body.q)));
router.post(
	"/api/finance/bank/process/",
	auth.isAuthenticated,
	validate(vr.process),
	handle("edit", async (req) => {
		const r = await bank.manual(req, req.body.id, req.body);
		audit.log(req, { action: "update", module: "finance", entity: "bank_line", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/bank/undo/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("edit", async (req) => {
		const r = await bank.undo(req, req.body.id);
		audit.log(req, { action: "update", module: "finance", entity: "bank_line_undo", id_entity: req.body.id, count: 1 });
		return r;
	})
);
router.post("/api/finance/bank/reprocess/", auth.isAuthenticated, validate(vr.empty), handle("edit", async (req) => bank.reprocess(req)));
router.post("/api/finance/bank/rules/", auth.isAuthenticated, validate(vr.empty), handle("view", async () => ({ rows: await bank.rules() })));
router.post(
	"/api/finance/bank/rules/save/",
	auth.isAuthenticated,
	validate(vr.rule),
	handle("edit", async (req) => {
		const r = await bank.saveRule(Number(req.body.id) || 0, req.body);
		audit.log(req, { action: req.body.id ? "update" : "create", module: "finance", entity: "bank_rule", id_entity: r.id, count: 1 });
		return r;
	})
);
router.post(
	"/api/finance/bank/rules/delete/",
	auth.isAuthenticated,
	validate(vr.byId),
	handle("edit", async (req) => {
		const r = await bank.removeRule(req.body.id);
		audit.log(req, { action: "delete", module: "finance", entity: "bank_rule", id_entity: req.body.id, count: 1 });
		return r;
	})
);

/* ═══ Підключення банків ═══ */
const canApi = (req, action) => auth.hasPermission(req, "finance.bank_api", action);
const say = (req, e) => {
	const vars = { ...(e.vars || {}) };
	for (const k of Object.keys(vars)) if (vars[k] && vars[k].key) vars[k] = req.__(vars[k].key, vars[k].vars || {});
	return req.__(e.status ? e.message : "bankapi.e.server", vars);
};
const apiHandle = (allow, fn) => async (req, res) => {
	try {
		await api.ready();
		if (!allow(req)) return res.status(403).json({ ok: false, message: req.__("bankapi.e.forbidden") });
		res.json({ ok: true, ...(await fn(req, req.body || {})) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, message: say(req, e) });
	}
};
const A = "/api/finance/bank/api/";
const apiLog = (req, action, id, details) => audit.log(req, { action, module: "finance", entity: "bank_connection", id_entity: id || null, count: 1, details: details || {} });
router.post(`${A}list/`, auth.isAuthenticated, validate(vr.empty), apiHandle((req) => can(req) || canApi(req, "view"), async (req) => {
	const { rows } = await api.list(req);
	const full = canApi(req, "view");
	for (const c of rows) {
		if (!full) c.hint = "";
		for (const a of c.accounts) a.error = a.error ? say(req, { status: 1, message: a.error.key, vars: a.error.vars }) : null;
	}
	return { rows };
}));
router.post(`${A}start/`, auth.isAuthenticated, validate(vr.apiStart), apiHandle((req) => can(req, "add"), async (req, b) => {
	const r = await api.start(req, b.id);
	apiLog(req, "import", b.id, { started: r.started });
	return r;
}));
router.post(`${A}save/`, auth.isAuthenticated, validate(vr.apiSave), apiHandle((req) => canApi(req, req.body && req.body.id ? "edit" : "add"), async (req, b) => {
	const r = await api.save(req, { ...b, active: ![false, 0, "0", "false"].includes(b.active) });
	apiLog(req, b.id ? "update" : "create", r.id);
	return r;
}));
router.post(`${A}delete/`, auth.isAuthenticated, validate(vr.byId), apiHandle((req) => canApi(req, "delete"), async (req, b) => {
	const r = await api.remove(req, b.id);
	apiLog(req, "delete", b.id);
	return r;
}));
router.post(`${A}remote/`, auth.isAuthenticated, validate(vr.apiRemote), apiHandle((req) => canApi(req, "add") || canApi(req, "edit"), (req, b) => api.remoteAccounts(req, b.id, [true, 1, "1", "true"].includes(b.refresh))));
router.post(`${A}accounts/`, auth.isAuthenticated, validate(vr.apiAccounts), apiHandle((req) => canApi(req, "add") || canApi(req, "edit"), async (req, b) => {
	const r = await api.saveAccounts(req, b);
	apiLog(req, "update", b.id, { accounts: r.n });
	return r;
}));

module.exports = router;
