"use strict";

/**
 * Автоматизації: сутність "Кошики" (покинуті кошики сайтів). Події:
 *   idle — "без активності N годин" (кошик активний / покинутий / з нагадуванням), один запуск на останню активність;
 *   recovered — кошик відновлено (замовлення оформлено), з routes/orders/abandoned-cart/abandoned-cart.js.
 * Власних дій немає: сповіщення, задача менеджеру, вебхук — спільні. Повідомлення клієнтам надсилають сервіси покинутих кошиків.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const STATUSES = ["active", "abandoned", "notified", "recovered", "expired"];

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};

const events = [{ key: "idle", params: [{ key: "hours", type: "number", min: 1, max: 8760, required: true }] }, { key: "recovered" }];

const fields = [
	{ key: "status", type: "enum", options: STATUSES },
	{ key: "integration", type: "enum", source: "integrations" },
	{ key: "total", type: "number" },
	{ key: "items_count", type: "number" },
	{ key: "currency", type: "text" },
	{ key: "has_phone", type: "bool" },
	{ key: "has_email", type: "bool" },
	{ key: "has_client", type: "bool" },
	{ key: "utm_source", type: "text" },
	{ key: "utm_campaign", type: "text" },
];

async function dicts() {
	const [integrations] = await pool.query(`SELECT id, name FROM \`${P}settings_integrations\` ORDER BY name`);
	return { integrations };
}

async function load(id) {
	const [[c]] = await pool.query(`SELECT * FROM \`${P}orders_abandoned_cart\` WHERE id = ?`, [id]);
	if (!c) return null;
	c.data = json(c.cart, {}) || {};
	c.customer = c.data.customer || {};
	return c;
}

async function value(key, c) {
	switch (key) {
		case "status":
			return c.status;
		case "integration":
			return c.id_integration;
		case "total":
			return Number(c.total_amount) || 0;
		case "items_count":
			return Number(c.items_count) || 0;
		case "currency":
			return c.currency;
		case "has_phone":
			return !!String(c.customer.telephone || c.customer.phone || "").trim();
		case "has_email":
			return !!String(c.email || c.customer.email || "").trim();
		case "has_client":
			return !!c.id_client;
		case "utm_source":
			return c.utm_source || "";
		case "utm_campaign":
			return c.utm_campaign || "";
	}
	return null;
}

const varKeys = ["id", "total", "currency", "items_count", "name", "phone", "email", "url"];
function vars(c) {
	const name = [c.customer.firstname || c.customer.first_name, c.customer.lastname || c.customer.last_name].filter(Boolean).join(" ");
	return { id: c.id, total: Number(c.total_amount).toFixed(2), currency: c.currency, items_count: c.items_count, name, phone: c.customer.telephone || c.customer.phone || "", email: c.email || c.customer.email || "", url: (process.env.APP_URL || "").replace(/\/$/, "") + url(c) };
}
function payload(c) {
	const { ip, user_agent, session_id, sync_hash, data, customer, ...rest } = c;
	return { ...rest, cart: data };
}
const responsible = () => null;
const title = (c) => "#" + c.id;
const url = (c) => `/orders/abandoned-cart/?cart=${c.id}`;

/** Кошики без активності N годин (ще не відновлені й не прострочені); один запуск на last_activity_at */
async function idle(a) {
	const hours = Math.max(1, parseInt((a.compiled.params || {}).hours, 10) || 1);
	const [rows] = await pool.query(
		`SELECT c.id, CAST(c.last_activity_at AS CHAR) AS ref FROM \`${P}orders_abandoned_cart\` c
		  WHERE c.status IN ('active', 'abandoned', 'notified') AND c.last_activity_at < NOW() - INTERVAL ? HOUR
		    AND c.last_activity_at > NOW() - INTERVAL 60 DAY
		    AND NOT EXISTS (SELECT 1 FROM \`${P}automations_runs\` r WHERE r.id_automation = ? AND r.id_entity = c.id AND r.ref = CAST(c.last_activity_at AS CHAR))
		  LIMIT 200`,
		[hours, a.id]
	);
	return rows;
}

const act = async () => "skip";

module.exports = { key: "carts", events, fields, actions: {}, varKeys, dicts, load, value, vars, payload, responsible, title, url, idle, act };