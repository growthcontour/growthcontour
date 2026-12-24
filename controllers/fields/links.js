"use strict";

/**
 * Посилання на записи системи для поля типу "link": назви за id і пошук.
 * Пошук і вибір — лише серед записів, які користувач бачить у своєму розділі (право й видимість "свої / всі", організації);
 * назва вже вибраного запису показується всім, хто бачить поле, адреса — лише тим, хто має право на розділ.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const auth = require("../authorization/authorization");

const t = (name) => `\`${P}${name}\``;
const like = (q) => `%${q.replace(/[%_\\]/g, "\\$&")}%`;

/** name — SQL назви (alias таблиці заданий у from), search — колонки пошуку, scope(req) → { sql, params } | null */
const LINKS = {
	client: { slug: "clients.list", from: `${t("clients")} c`, id: "c.id", name: "c.display_name", live: "c.deleted_at IS NULL", url: (id) => `/clients/${id}/`, scope: (req) => require("../clients/access").scope(req) },
	order: { slug: "orders.list", from: `${t("orders")} o`, id: "o.id", name: "COALESCE(NULLIF(o.reference, ''), CONCAT('#', o.id))", live: "o.deleted_at IS NULL", url: (id) => `/orders/${id}/`, scope: (req) => require("../orders/access").scope(req, "o") },
	lead: { slug: "leads.list", from: `${t("leads")} l`, id: "l.id", name: "l.title", live: "l.deleted_at IS NULL", url: (id) => `/leads/${id}/`, scope: (req) => require("../leads/access").scope(req, "l") },
	deal: { slug: "deals", from: `${t("deals")} d`, id: "d.id", name: "d.title", live: "1 = 1", url: (id) => `/deals/${id}/`, scope: (req) => require("../deals/access").scope(req, "d") },
	product: {
		slug: "products.list",
		from: `${t("products")} p`,
		id: "p.id",
		name: `CONCAT_WS(' · ', NULLIF(p.sku, ''), (SELECT pd.name FROM ${t("products_description")} pd WHERE pd.id_product = p.id ORDER BY pd.id_lang = ? DESC, pd.id_lang LIMIT 1))`,
		lang: true,
		live: "p.deleted_at IS NULL",
		url: (id) => `/catalog/products/${id}/`,
	},
	supplier: { slug: "products.suppliers", from: `${t("products_suppliers")} s`, id: "s.id", name: "s.name", live: "s.deleted_at IS NULL", url: () => "/catalog/stock/suppliers/" },
	contract: { slug: "finance.contracts", from: `${t("contracts")} k`, id: "k.id", name: "CONCAT_WS(' · ', k.number, NULLIF(k.title, ''))", live: "1 = 1", url: (id) => `/finance/contracts/${id}/`, scope: (req) => require("../finance/contracts").scope(req, "k") },
	project: { slug: "projects", from: `${t("projects")} p`, id: "p.id", name: "p.name", live: "p.deleted_at IS NULL", url: (id) => `/projects/${id}/`, scope: (req) => require("../projects/access").scope(req) },
	// Співробітники: імена й так видно в усіх полях "відповідальний"
	user: { slug: null, from: `${t("users")} u`, id: "u.id", name: "COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), CONCAT('#', u.id))", live: "u.active = 1", url: () => null },
};
// API за токеном: права — у req.api, видимість окремих записів перевіряють самі маршрути розділів
const allowed = (req, L) => !L.slug || (req.api ? req.api.can(L.slug, "view") : auth.hasPermission(req, L.slug, "view"));

/** Назви: pairs [{ target, id }] → Map "target:id" → назва */
async function names(pairs, idLang) {
	const by = {};
	for (const p of pairs) if (LINKS[p.target] && p.id) (by[p.target] = by[p.target] || new Set()).add(Number(p.id));
	const out = new Map();
	for (const [target, ids] of Object.entries(by)) {
		const L = LINKS[target];
		const [rows] = await pool.query(`SELECT ${L.id} AS id, ${L.name} AS name FROM ${L.from} WHERE ${L.id} IN (?)`, [...(L.lang ? [idLang || 0] : []), [...ids]]);
		for (const r of rows) out.set(`${target}:${r.id}`, r.name);
	}
	return out;
}

/**
 * Записи, доступні для вибору: { q } — пошук за назвою або номером, { id } — перевірка одного.
 * req немає (API за токеном, автоматизації) — без обмежень видимості.
 */
async function find(req, target, { q = "", id = 0 } = {}, idLang) {
	const L = LINKS[target];
	if (!L || (req && !allowed(req, L))) return [];
	const where = [L.live];
	const params = L.lang ? [idLang || 0] : [];
	const sc = req && !req.api && L.scope ? await L.scope(req) : null;
	if (sc) where.push(sc.sql), params.push(...sc.params);
	const s = String(q || "").trim().slice(0, 100);
	if (id) where.push(`${L.id} = ?`), params.push(id);
	else if (s) {
		where.push(`(${L.name} LIKE ?${/^\d{1,10}$/.test(s) ? ` OR ${L.id} = ?` : ""})`);
		if (L.lang) params.push(idLang || 0);
		params.push(like(s));
		if (/^\d{1,10}$/.test(s)) params.push(Number(s));
	}
	const [rows] = await pool.query(`SELECT ${L.id} AS id, ${L.name} AS name FROM ${L.from} WHERE ${where.join(" AND ")} ORDER BY ${L.id} DESC LIMIT 20`, params);
	return rows.map((r) => ({ id: Number(r.id), name: r.name || `#${r.id}` }));
}

const urlOf = (req, target, id) => (LINKS[target] && req && allowed(req, LINKS[target]) ? LINKS[target].url(id) : null);

module.exports = { LINKS, names, find, urlOf };
