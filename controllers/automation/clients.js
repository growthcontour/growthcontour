"use strict";

/**
 * Автоматизації: сутність "Клієнти". Події:
 *   created — новий клієнт (controllers/clients/service.js → resolveClient, після commit);
 *   idle — "без активності N днів" (date_last_activity), один запуск на останню активність.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const KINDS = ["person", "organization", "group"];
const STATUSES = ["active", "blocked", "archived"];

const events = [{ key: "created" }, { key: "idle", params: [{ key: "days", type: "number", min: 1, max: 3650, required: true }] }];

const fields = [
	{ key: "kind", type: "enum", options: KINDS },
	{ key: "status", type: "enum", options: STATUSES },
	{ key: "lifecycle", type: "enum", source: "lifecycle" },
	{ key: "manager", type: "enum", source: "users" },
	{ key: "has_manager", type: "bool" },
	{ key: "source", type: "text" },
	{ key: "country", type: "text" },
	{ key: "score", type: "number" },
	{ key: "orders_count", type: "number" },
	{ key: "orders_total", type: "number" },
];

const actions = {
	clients_manager: { kind: "act", params: [{ key: "user", type: "select", source: "users", required: true }] },
	clients_lifecycle: { kind: "act", params: [{ key: "lifecycle", type: "select", source: "lifecycle", required: true }] },
	clients_status: { kind: "act", params: [{ key: "status", type: "select", options: STATUSES, required: true }] },
};

async function dicts(idLang) {
	const rows = await require("../clients/dictionaries").list("lifecycle_stages", idLang);
	return { lifecycle: rows.map((r) => ({ id: r.id, name: r.name || r.code || "#" + r.id })) };
}

async function load(id) {
	const [[c]] = await pool.query(`SELECT * FROM \`${P}clients\` WHERE id = ? AND deleted_at IS NULL AND id_merged_into IS NULL`, [id]);
	return c || null;
}

async function orders(c) {
	if (!c._orders) {
		const [[r]] = await pool.query(`SELECT COUNT(*) AS n, COALESCE(SUM(total_base), 0) AS s FROM \`${P}orders\` WHERE id_client = ? AND deleted_at IS NULL AND is_canceled = 0`, [c.id]);
		c._orders = { n: Number(r.n), s: Number(r.s) };
	}
	return c._orders;
}

async function value(key, c) {
	switch (key) {
		case "kind":
			return c.kind;
		case "status":
			return c.status;
		case "lifecycle":
			return c.id_lifecycle;
		case "manager":
			return c.id_manager;
		case "has_manager":
			return !!c.id_manager;
		case "source":
			return c.source || "";
		case "country":
			return c.country || "";
		case "score":
			return Number(c.score) || 0;
		case "orders_count":
			return (await orders(c)).n;
		case "orders_total":
			return (await orders(c)).s;
	}
	return null;
}

const varKeys = ["id", "name", "url"];
const vars = (c) => ({ id: c.id, name: c.display_name || "", url: (process.env.APP_URL || "").replace(/\/$/, "") + url(c) });
function payload(c) {
	const { _orders, ...rest } = c;
	return rest;
}
const responsible = (c) => c.id_manager || null;
const title = (c) => c.display_name || "#" + c.id;
const url = (c) => `/clients/${c.id}/`;

async function idle(a) {
	const days = Math.max(1, parseInt((a.compiled.params || {}).days, 10) || 1);
	const [rows] = await pool.query(
		`SELECT c.id, CAST(COALESCE(c.date_last_activity, c.date_add) AS CHAR) AS ref FROM \`${P}clients\` c
		  WHERE c.deleted_at IS NULL AND c.id_merged_into IS NULL AND c.status = 'active'
		    AND COALESCE(c.date_last_activity, c.date_add) < NOW() - INTERVAL ? DAY
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = c.id AND r.ref = CAST(COALESCE(c.date_last_activity, c.date_add) AS CHAR))
		  LIMIT 200`,
		[days, a.id]
	);
	return rows;
}

/** Зміна поля клієнта з записом в історії клієнта (як зміна вручну, джерело — автоматизація) */
async function change(c, col, to, ctx) {
	const history = require("../clients/history");
	await pool.query(`UPDATE \`${P}clients\` SET ${col} = ?, date_edit = NOW() WHERE id = ?`, [to, c.id]);
	await history.write(pool, history.ctxSystem("automation", String(ctx.id)), [{ id_client: c.id, action: "update", entity: "client", id_entity: c.id, field: col, value_old: c[col], value_new: to }]);
	c[col] = to;
}

async function act(type, d, c, ctx) {
	switch (type) {
		case "clients_manager": {
			const to = parseInt(d.user, 10);
			if (!to || Number(c.id_manager) === to) return "skip";
			await change(c, "id_manager", to, ctx);
			return "ok";
		}
		case "clients_lifecycle": {
			const to = parseInt(d.lifecycle, 10);
			if (!to || Number(c.id_lifecycle) === to) return "skip";
			await change(c, "id_lifecycle", to, ctx);
			return "ok";
		}
		case "clients_status": {
			if (!STATUSES.includes(d.status) || c.status === d.status) return "skip";
			await change(c, "status", d.status, ctx);
			return "ok";
		}
	}
	return "skip";
}

module.exports = { key: "clients", events, fields, actions, varKeys, dicts, load, value, vars, payload, responsible, title, url, idle, act };