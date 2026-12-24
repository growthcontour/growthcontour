"use strict";

/**
 * Доступ до запису, якому належать додаткові поля: ті самі права, що й у картки запису.
 *   assert(req, entity, id, "view" | "edit") — помилка 403 / 404 / 423, якщо доступу немає
 *   groupsOf(req) — групи користувача (для полів, обмежених ролями); адміністратори (група 1) бачать усе
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const auth = require("../authorization/authorization");

const httpErr = (status, message, params) => Object.assign(new Error(message), { status, params });

const guarded = (slug, load) => async (req, id, action) => {
	if (!auth.hasPermission(req, slug, action)) throw httpErr(403, "fields.e.forbidden");
	const g = load();
	if (!(await g.visible(req, [id]))) throw httpErr(404, "fields.e.record");
	const h = action === "edit" && g.lockedBy ? await g.lockedBy(req, id) : null;
	if (h) throw httpErr(423, "orders.lock.busy", { name: h.name || `#${h.id}` });
};
const RECORDS = {
	order: guarded("orders.list", () => require("../orders/access")),
	lead: guarded("leads.list", () => require("../leads/access")),
	deal: guarded("deals", () => require("../deals/access")),
	client: guarded("clients.list", () => require("../clients/access")),
	product: async (req, id, action) => {
		if (!auth.hasPermission(req, "products.list", action)) throw httpErr(403, "fields.e.forbidden");
	},
	contract: async (req, id, action) => {
		if (!auth.hasPermission(req, "finance.contracts", action)) throw httpErr(403, "fields.e.forbidden");
		const [[c]] = await pool.query(`SELECT id_organization FROM \`${P}contracts\` WHERE id = ?`, [id]);
		if (!c) throw httpErr(404, "fields.e.record");
		require("../finance/contracts").assertOrg(req, c.id_organization);
	},
	project: async (req, id, action) => {
		const role = await require("../projects/access").roleIn(req, id);
		if (!role) throw httpErr(404, "fields.e.record");
		if (action === "edit" && role === "viewer") throw httpErr(403, "fields.e.forbidden");
	},
};

async function assert(req, entity, id, action = "view") {
	const f = Object.prototype.hasOwnProperty.call(RECORDS, entity) ? RECORDS[entity] : null;
	if (!f) throw httpErr(400, "fields.e.entity");
	if (!(id > 0)) throw httpErr(404, "fields.e.record");
	await f(req, id, action);
}

async function groupsOf(req) {
	if (req._gcFieldGroups) return req._gcFieldGroups;
	const [rows] = await pool.query(`SELECT id_group FROM \`${P}users_to_groups\` WHERE id_user = ?`, [req.api ? req.api.userId : req.user.userId || req.user.id]);
	req._gcFieldGroups = rows.map((r) => Number(r.id_group));
	return req._gcFieldGroups;
}
/** Чи пускає список груп (порожній — усіх) */
const inGroups = (list, groups) => !list || !list.length || groups.includes(1) || list.some((g) => groups.includes(g));

module.exports = { assert, groupsOf, inGroups };
