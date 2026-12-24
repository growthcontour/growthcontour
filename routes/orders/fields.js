"use strict";

/**
 * Додаткові поля замовлення (controllers/fields/fields.js, сутність "order"):
 *   POST /api/orders/:id/fields/       — поля зі значеннями мовою користувача
 *   POST /api/orders/:id/fields/save/  — зберегти { values: { idField: value } }; зміни — в історію замовлення
 * Права й блокування — controllers/orders/access.js (перегляд — view, збереження — edit).
 */
const express = require("express");
const router = express.Router();

const auth = require("../../controllers/authorization/authorization");
const { validate } = require("../../validator/core");
const vr = require("../../validator/orders/fields-routes");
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

router.post(
	"/api/orders/:id/fields/",
	auth.isAuthenticated,
	validate(vr.ordersIdFields),
	handle((req) => fields.forEntity("order", id(req.params.id), req.user.id_lang, yesNo(req), { req }))
);

router.post(
	"/api/orders/:id/fields/save/",
	auth.isAuthenticated,
	validate(vr.idFieldsSave),
	handle(async (req) => {
		const idOrder = id(req.params.id);
		const changes = await fields.saveForEntity("order", idOrder, (req.body || {}).values, req.user.id_lang, yesNo(req), { req });
		if (changes.length) {
			await pool.query(`INSERT INTO \`${P}orders_events\` (id_order, id_user, type, payload, source, date_add) VALUES (?, ?, 'custom_fields', ?, 'manual', NOW())`, [
				idOrder,
				req.user.userId || req.user.id || null,
				JSON.stringify({ changes }),
			]);
		}
		return { changed: changes.length, ...(await fields.forEntity("order", idOrder, req.user.id_lang, yesNo(req), { req })) };
	})
);

module.exports = router;
