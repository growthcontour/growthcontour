"use strict";

/**
 * Глобальний пошук (Ctrl+K): замовлення, клієнти, товари, ліди — по 6 результатів кожного типу.
 * Кожен розділ — лише з правом перегляду відповідного списку. Номер / телефон / email шукаються від початку
 * (індекси), назви — входженням.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const logging = require("../../logging/logging");

const LIMIT = 6;
const like = (s) => String(s).replace(/[\\%_]/g, (c) => "\\" + c);

async function orders(q, digits, scope) {
	const params = [`${like(q)}%`, `${like(q)}%`];
	let extra = "";
	if (/^\d+$/.test(q)) {
		extra += " OR o.id = ?";
		params.push(Number(q));
	}
	if (digits.length >= 5) {
		extra += ` OR o.id_client IN (SELECT cp.id_client FROM ${P}clients_contact_points cp WHERE cp.value_normalized LIKE ?)`;
		params.push(`%${like(digits)}%`);
	}
	const [rows] = await pool.query(
		`SELECT o.id, o.reference, o.total, o.currency_iso, o.date_add, c.display_name AS client
		   FROM ${P}orders o LEFT JOIN ${P}clients c ON c.id = o.id_client
		  WHERE o.deleted_at IS NULL AND (o.reference LIKE ? OR o.external_number LIKE ?${extra})${scope ? " AND " + scope.sql : ""}
		  ORDER BY o.id DESC LIMIT ${LIMIT}`,
		[...params, ...(scope ? scope.params : [])]
	);
	return rows.map((r) => ({ url: `/orders/${r.id}/`, title: r.reference || "#" + r.id, sub: [r.client, `${Number(r.total).toFixed(2)} ${r.currency_iso || ""}`].filter(Boolean).join(" · ") }));
}

async function clients(q, digits) {
	const params = [`%${like(q)}%`, `${like(q.toLowerCase())}%`];
	let extra = "";
	if (digits.length >= 5) {
		extra = " OR cp.value_normalized LIKE ?";
		params.push(`%${like(digits)}%`);
	}
	const [rows] = await pool.query(
		`SELECT c.id, c.display_name,
		        (SELECT GROUP_CONCAT(x.value SEPARATOR ', ') FROM ${P}clients_contact_points x WHERE x.id_client = c.id AND x.is_primary = 1) AS contacts
		   FROM ${P}clients c
		  WHERE c.deleted_at IS NULL AND c.id_merged_into IS NULL
		    AND (c.display_name LIKE ? OR c.id IN (SELECT cp.id_client FROM ${P}clients_contact_points cp WHERE cp.value_normalized LIKE ?${extra}))
		  ORDER BY c.date_last_activity DESC LIMIT ${LIMIT}`,
		params
	);
	return rows.map((r) => ({ url: `/clients/${r.id}/`, title: r.display_name || "#" + r.id, sub: r.contacts || "" }));
}

async function products(q, idLang) {
	const [rows] = await pool.query(
		`SELECT p.id, p.sku, p.price, d.name
		   FROM ${P}products p
		   LEFT JOIN ${P}products_description d ON d.id_product = p.id AND d.id_lang = ?
		  WHERE p.deleted_at IS NULL AND (p.sku LIKE ? OR p.id IN (SELECT x.id_product FROM ${P}products_description x WHERE x.name LIKE ?))
		  ORDER BY p.id DESC LIMIT ${LIMIT}`,
		[idLang, `${like(q)}%`, `%${like(q)}%`]
	);
	return rows.map((r) => ({ url: `/catalog/products/${r.id}/`, title: r.name || r.sku || "#" + r.id, sub: [r.sku, Number(r.price).toFixed(2)].filter(Boolean).join(" · ") }));
}

async function leads(q, digits) {
	const params = [`%${like(q)}%`];
	let extra = "";
	if (/^\d+$/.test(q)) {
		extra += " OR l.id = ?";
		params.push(Number(q));
	}
	if (digits.length >= 5) {
		extra += ` OR l.id_client IN (SELECT cp.id_client FROM ${P}clients_contact_points cp WHERE cp.value_normalized LIKE ?)`;
		params.push(`%${like(digits)}%`);
	}
	const [rows] = await pool.query(
		`SELECT l.id, l.title, c.display_name AS client FROM ${P}leads l LEFT JOIN ${P}clients c ON c.id = l.id_client
		  WHERE l.deleted_at IS NULL AND (l.title LIKE ?${extra}) ORDER BY l.id DESC LIMIT ${LIMIT}`,
		params
	);
	return rows.map((r) => ({ url: `/leads/${r.id}/`, title: r.title || "#" + r.id, sub: r.client || "" }));
}

/** can(perm) → чи є право перегляду; ordersScope — видимість замовлень (свої / організації користувача) */
async function search(qRaw, { idLang, can, ordersScope }) {
	const q = String(qRaw || "").trim().slice(0, 100);
	if (q.length < 2) return { groups: [] };
	const digits = q.replace(/\D/g, "");
	const jobs = [
		["orders", can("orders.list") && orders(q, digits, ordersScope)],
		["clients", can("clients.list") && clients(q, digits)],
		["products", can("products.list") && products(q, idLang)],
		["leads", can("leads.list") && leads(q, digits)],
	].filter((j) => j[1]);
	const res = await Promise.allSettled(jobs.map((j) => j[1]));
	const groups = [];
	res.forEach((r, i) => {
		if (r.status === "fulfilled" && r.value.length) groups.push({ type: jobs[i][0], items: r.value });
		else if (r.status === "rejected") logging.error(`[search] ${jobs[i][0]}:`, r.reason && r.reason.message);
	});
	return { groups };
}

module.exports = { search };
