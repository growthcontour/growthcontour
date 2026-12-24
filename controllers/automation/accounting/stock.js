"use strict";

/**
 * Автоматизації: "Залишки товарів". Запис — рядок залишку (товар або варіант на складі).
 *   low — доступного стало не більше за точку дозамовлення; out — доступного не лишилось. Фільтр — склад.
 * Дія stock_requisition — заявка на закупівлю: кількість і постачальник — як у рекомендаціях дозамовлення (з урахуванням
 *   того, що вже в дорозі). Товари одного складу за день збираються в одну чернетку, а не в окрему заявку на кожен.
 */
const C = require("./common");
const { pool, P, ev, field, sel } = C;
const S = `\`${P}products_stock\``;
const STATE = `\`${P}automations_state\``;

const FROM = `${S} s JOIN \`${P}products\` p ON p.id = s.id_product AND p.deleted_at IS NULL AND p.track_inventory = 1 AND p.status <> 'archived'
	JOIN \`${P}products_warehouses\` w ON w.id = s.id_warehouse AND w.deleted_at IS NULL AND w.status = 1`;
const ids = (cond) => async (rule) => {
	const wh = Number(rule.compiled.filter) || 0;
	const [rows] = await pool.query(`SELECT s.id FROM ${FROM} WHERE ${cond}${wh ? " AND s.id_warehouse = ?" : ""} ORDER BY s.id LIMIT 20000`, wh ? [wh] : []);
	return rows.map((r) => r.id);
};

/** Додати товар до сьогоднішньої чернетки автоматизації або створити нову заявку */
async function requisition(p, s, ctx) {
	const need = (await require("../../catalog/products/reorder").list({ idWarehouse: s.id_warehouse })).find((x) => Number(x.id_product) === Number(s.id_product) && Number(x.id_variant) === Number(s.id_variant));
	// Замовляти нічого: немає ні точки дозамовлення, ні продажів, або потрібне вже в дорозі
	if (!need || !(need.qty > 0)) return "skip";
	const req = await C.asUser(p.user, "products.requisitions", "add");
	const R = require("../../purchasing/requisitions");
	const org = Number(s.id_organization) || Number(((await pool.query(`SELECT id FROM \`${P}organizations\` ORDER BY is_default DESC, id LIMIT 1`))[0][0] || {}).id);
	const base = await require("../../orders/currency").getBase();
	const price = need.supplier && need.supplier.price !== null && (need.supplier.currency || base) === base ? String(need.supplier.price) : null;
	const line = { id_product: s.id_product, id_variant: s.id_variant, name: [need.name, need.sku].filter(Boolean).join(" · ").slice(0, 255), unit: null, qty: String(need.qty), price, id_supplier: need.supplier ? need.supplier.id : null, note: null };
	const scope = `rq:${ctx.id}:${org}:${s.id_warehouse}`;
	const [[known]] = await pool.query(`SELECT id_entity FROM ${STATE} WHERE scope = ? AND id_entity > 0 AND state = ?`, [scope, C.today()]);
	if (known) {
		const cur = await R.get(req, known.id_entity).catch((e) => (e.status ? null : Promise.reject(e)));
		if (cur && cur.status === "draft") {
			if (cur.items.some((i) => Number(i.id_product) === Number(s.id_product) && Number(i.id_variant) === Number(s.id_variant))) return "skip";
			try {
				await R.save(req, { ...cur, items: [...cur.items, line] });
				return "ok";
			} catch (e) {
				// Чернетку подали на погодження або змінюють — товар іде в нову заявку
				if (e.status !== 409) throw e.status ? new Error(await C.text(e.message, e.vars)) : e;
			}
		}
	}
	const r = await C.call(() =>
		R.save(req, { id_organization: org, id_warehouse: s.id_warehouse, need_date: C.addDays(C.today(), Math.max(0, Number(p.need_days) || 0)), currency: base, purpose: ctx.name, id_cashflow_item: Number(p.cashflow_item) || null, items: [line] })
	);
	await pool.query(`DELETE FROM ${STATE} WHERE scope = ?`, [scope]);
	await pool.query(`INSERT INTO ${STATE} (scope, id_entity, state, date_edit) VALUES (?, ?, ?, NOW())`, [scope, r.id, C.today()]);
	return "ok";
}

const stock = {
	key: "stock",
	group: "accounting",
	events: [ev("low", { filter: "warehouses" }), ev("out", { filter: "warehouses" })],
	fields: [
		field("warehouse", "enum", { source: "warehouses" }), field("available", "number"), field("on_hand", "number"), field("incoming", "number"), field("reorder_point", "number"),
		field("category", "enum", { source: "categories" }), field("brand", "enum", { source: "brands" }), field("sku", "text"), field("title", "text"),
	],
	actions: {
		stock_requisition: {
			kind: "act",
			params: [{ ...sel("user", "users"), label_key: "automations.p.on_behalf" }, { key: "need_days", type: "number", min: 0, max: 365 }, sel("cashflow_item", "items", false)],
		},
	},
	varKeys: ["id", "title", "sku", "warehouse", "available", "incoming", "reorder_point", "url"],
	async dicts(idLang) {
		const [[warehouses], [items], [categories], [brands]] = await Promise.all([
			pool.query(`SELECT id, name FROM \`${P}products_warehouses\` WHERE deleted_at IS NULL AND status = 1 ORDER BY name`),
			pool.query(`SELECT id, name FROM \`${P}money_cashflow_items\` WHERE active = 1 AND direction <> 'in' ORDER BY sort_order, name`),
			pool.query(`SELECT c.id, COALESCE(d.name, CONCAT('#', c.id)) AS name FROM \`${P}products_categories\` c LEFT JOIN \`${P}products_categories_description\` d ON d.id_category = c.id AND d.id_lang = ? ORDER BY name LIMIT 2000`, [idLang]),
			pool.query(`SELECT b.id, COALESCE(NULLIF(d.name, ''), b.code) AS name FROM \`${P}products_brands\` b LEFT JOIN \`${P}products_brands_description\` d ON d.id_brand = b.id AND d.id_lang = ? ORDER BY name LIMIT 2000`, [idLang]),
		]);
		return { warehouses, items, categories, brands };
	},
	async load(id) {
		const [[s]] = await pool.query(
			`SELECT s.*, w.name AS warehouse, w.id_organization, p.id_category_main, p.id_brand, COALESCE(v.sku, p.sku) AS sku,
			        COALESCE((SELECT NULLIF(d.name, '') FROM \`${P}products_description\` d WHERE d.id_product = s.id_product ORDER BY d.id_lang LIMIT 1), CONCAT('#', s.id_product)) AS name
			   FROM ${FROM} LEFT JOIN \`${P}products_variants\` v ON v.id = s.id_variant AND s.id_variant > 0 WHERE s.id = ?`,
			[id]
		);
		return s || null;
	},
	async value(key, s) {
		switch (key) {
			case "warehouse": return s.id_warehouse;
			case "available": return Number(s.available);
			case "on_hand": return Number(s.on_hand);
			case "incoming": return Number(s.incoming);
			case "reorder_point": return s.reorder_point === null ? null : Number(s.reorder_point);
			case "category": return s.id_category_main;
			case "brand": return s.id_brand;
			case "sku": return s.sku || "";
			case "title": return s.name;
		}
		return null;
	},
	vars: (s) => ({ id: s.id_product, title: s.name, sku: s.sku || "", warehouse: s.warehouse, available: Number(s.available), incoming: Number(s.incoming), reorder_point: s.reorder_point === null ? "" : Number(s.reorder_point), url: C.appUrl(stock.url(s)) }),
	payload: (s) => ({ ...s }),
	responsible: () => null,
	title: (s) => `${s.name}${s.sku ? ` (${s.sku})` : ""}: ${Number(s.available)} · ${s.warehouse}`,
	url: (s) => (s.id_product ? `/catalog/products/${s.id_product}/` : "/catalog/stock/"),
	matches: () => true,
	sample: () => C.latest(S),
	levels: { low: ids("s.reorder_point IS NOT NULL AND s.available <= s.reorder_point"), out: ids("s.available <= 0") },
	act: (type, p, s, ctx) => (type === "stock_requisition" ? requisition(p, s, ctx) : "skip"),
};

module.exports = stock;
