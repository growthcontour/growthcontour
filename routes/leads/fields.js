"use strict";

/**
 * Додаткові поля ліда (controllers/fields/fields.js, сутність "lead"):
 *   POST /api/leads/:id/fields/       — поля зі значеннями мовою користувача
 *   POST /api/leads/:id/fields/save/  — зберегти { values: { idField: value } }; зміни — в історію ліда
 * Права — controllers/leads/access.js (перегляд — leads.list view, збереження — edit; видимість — свої / всі).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/leads/fields-routes");
const logging = require("../../logging/logging");
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const fields = require("../../controllers/fields/fields");

const id = (v) => {
	const n = parseInt(v, 10);
	if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error("Invalid id"), { status: 400 });
	return n;
};
const yesNo = (req) => [req.__("fields.yes"), req.__("fields.no")];
const handle = (fn) => async (req, res) => {
	try {
		res.json({ ok: true, ...(await fn(req)) });
	} catch (e) {
		if (!e.status) logging.error(e);
		res.status(e.status || 500).json({ ok: false, error: req.__(e.status ? e.message : "fields.e.server", e.params || {}) });
	}
};

router.post("/api/leads/:id/fields/", auth.isAuthenticated, validate(vr.leadsIdFields), handle((req) => fields.forEntity("lead", id(req.params.id), req.user.id_lang, yesNo(req), { req })));

router.post(
	"/api/leads/:id/fields/save/",
	auth.isAuthenticated,
	validate(vr.idFieldsSave),
	handle(async (req) => {
		const idLead = id(req.params.id);
		const changes = await fields.saveForEntity("lead", idLead, (req.body || {}).values, req.user.id_lang, yesNo(req), { req });
		if (changes.length) {
			const uid = req.user.userId || req.user.id || null;
			// Історія ліда: звичайна зміна поля (field_change) з назвою додаткового поля
			await pool.query(
				`INSERT INTO \`${P}leads_history\` (id_lead, id_manager, action_type, field_name, value_old, value_new, comment, source, ip, date_add) VALUES ?`,
				[changes.map((c) => [idLead, uid, "field_change", String(c.name).slice(0, 100), c.old, c.new, null, "web", String(req.ip || "").slice(0, 45) || null, new Date()])]
			);
		}
		return { changed: changes.length, ...(await fields.forEntity("lead", idLead, req.user.id_lang, yesNo(req), { req })) };
	})
);

module.exports = router;
