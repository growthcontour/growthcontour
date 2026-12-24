const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;

// Через скільки днів видалене прибирається остаточно
const KEEP_DAYS = 30;

function httpErr(status, message) {
	const e = new Error(message);
	e.status = status;
	return e;
}

/**
 * Типи об'єктів у кошику.
 * purge: true — після KEEP_DAYS видаляється остаточно; false — лишається в базі назавжди
 * (замовлення — фінансові документи, їх не можна знищувати).
 */
const TYPES = {
	clients: {
		title: "common.trash.type.clients",
		table: "clients",
		name: "t.display_name",
		url: (id) => "/clients/" + id + "/",
		purge: true,
	},
	leads: {
		title: "common.trash.type.leads",
		table: "leads",
		name: "t.title",
		url: (id) => "/leads/" + id + "/",
		purge: true,
	},
	products: {
		title: "common.trash.type.products",
		table: "products",
		name: "(SELECT pd.name FROM " + P + "products_description pd WHERE pd.id_product = t.id ORDER BY pd.id_lang LIMIT 1)",
		url: (id) => "/catalog/products/" + id + "/",
		purge: true,
	},
	product_brands: {
		title: "common.trash.type.brands",
		table: "products_brands",
		name: "(SELECT d.name FROM " + P + "products_brands_description d WHERE d.id_brand = t.id ORDER BY d.id_lang LIMIT 1)",
		url: () => "/catalog/brands/",
		purge: true,
	},
	product_warehouses: {
		title: "common.trash.type.warehouses",
		table: "products_warehouses",
		name: "t.name",
		url: () => "/catalog/stock/warehouses/",
		purge: true,
	},
	product_suppliers: {
		title: "common.trash.type.suppliers",
		table: "products_suppliers",
		name: "t.name",
		url: () => "/catalog/stock/suppliers/",
		purge: true,
	},
	orders: {
		title: "common.trash.type.orders",
		table: "orders",
		name: "t.reference",
		url: (id) => "/orders/" + id + "/",
		purge: false,
	},
};

const typeOf = (type) => {
	// Лише власні ключі: "__proto__", "constructor" з адреси не дають прототип
	const t = Object.prototype.hasOwnProperty.call(TYPES, type) ? TYPES[type] : null;
	if (!t) throw httpErr(404, "common.trash.e.unknown_type");
	return t;
};

/** Вміст кошика одного типу */
async function list(type, o) {
	const t = typeOf(type);
	const limit = Math.min(Math.max(parseInt((o || {}).limit, 10) || 50, 1), 200);
	const before = parseInt((o || {}).before_id, 10) || 0;
	const [rows] = await pool.query(
		`SELECT t.id, ${t.name} AS name, t.deleted_at, t.id_user_deleted,
                NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS deleted_by
           FROM ${P}${t.table} t
           LEFT JOIN ${P}users u ON u.id = t.id_user_deleted
          WHERE t.deleted_at IS NOT NULL ${before ? "AND t.id < ?" : ""}
          ORDER BY t.deleted_at DESC, t.id DESC
          LIMIT ${limit + 1}`,
		before ? [before] : []
	);
	const more = rows.length > limit;
	if (more) rows.pop();
	return {
		rows: rows.map((r) => ({
			...r,
			url: t.url(r.id),
			purge_at: t.purge ? new Date(new Date(r.deleted_at).getTime() + KEEP_DAYS * 86400000) : null,
		})),
		has_more: more,
		next_before_id: more ? rows[rows.length - 1].id : null,
		purge: t.purge,
		keep_days: KEEP_DAYS,
	};
}

/** Скільки об'єктів у кошику кожного типу */
async function counts() {
	const out = {};
	for (const [k, t] of Object.entries(TYPES)) {
		const [[r]] = await pool.query(`SELECT COUNT(*) AS n FROM ${P}${t.table} WHERE deleted_at IS NOT NULL`);
		out[k] = Number(r.n) || 0;
	}
	return out;
}

/** М'яке видалення (клієнти, ліди; замовлення мають власний роут) */
async function softDelete(type, id, idUser) {
	const t = typeOf(type);
	const [r] = await pool.query(`UPDATE ${P}${t.table} SET deleted_at = NOW(), id_user_deleted = ? WHERE id = ? AND deleted_at IS NULL`, [idUser || null, id]);
	if (!r.affectedRows) throw httpErr(404, "common.trash.e.not_found_or_deleted");
	await afterChange(type, id);
	return { ok: true };
}

/** Відновити з кошика */
async function restore(type, id) {
	const t = typeOf(type);
	const [r] = await pool.query(`UPDATE ${P}${t.table} SET deleted_at = NULL, id_user_deleted = NULL WHERE id = ? AND deleted_at IS NOT NULL`, [id]);
	if (!r.affectedRows) throw httpErr(404, "common.trash.e.not_in_trash");
	await afterChange(type, id);
	return { ok: true, url: t.url(id) };
}

/** Видалити остаточно (лише типи з purge) */
async function purge(type, id) {
	const t = typeOf(type);
	if (!t.purge) throw httpErr(400, "common.trash.e.no_purge");
	const [r] = await pool.query(`DELETE FROM ${P}${t.table} WHERE id = ? AND deleted_at IS NOT NULL`, [id]);
	if (!r.affectedRows) throw httpErr(404, "common.trash.e.not_in_trash");
	await afterPurge(type, id);
	return { ok: true };
}

/** Додаткові поля остаточно видаленого запису разом з файлами */
async function afterPurge(type, id) {
	const entity = { leads: "lead", products: "product", clients: "client" }[type];
	if (entity) await require("../fields/fields").purge(entity, id).catch((e) => logging.error("[trash purge] fields", type, id, e.message));
}

/** Перерахунки після видалення/відновлення, щоб цифри скрізь були правильні */
async function afterChange(type, id) {
	const stats = require("../clients/stats");
	if (type === "orders") {
		await stats.recalcForOrder(null, id);
		// Склад: видалене — резерви знято; відновлене — резерви й списання за станом замовлення
		try {
			const orderStock = require("../catalog/products/order-stock");
			const [[st]] = await pool.query(`SELECT deleted_at FROM ${P}orders WHERE id = ?`, [id]);
			if (st && !st.deleted_at) await orderStock.resync(id, null);
			else if (st) {
				const conn = await pool.getConnection();
				try {
					await conn.beginTransaction();
					await orderStock.releaseOnDelete(conn, id, null);
					await conn.commit();
				} catch (e) {
					await conn.rollback();
					throw e;
				} finally {
					conn.release();
				}
			}
		} catch (e) {
			logging.error("[trash] order stock", id, e.message);
		}
		const [[o]] = await pool.query(`SELECT date_order_day FROM ${P}orders WHERE id = ?`, [id]);
		const day = o && o.date_order_day ? new Date(o.date_order_day).toISOString().slice(0, 10) : null;
		if (day) {
			try {
				await require("../../cron/analytics/rebuildStats").rebuildRange(day, day);
			} catch (e) {
				logging.error("[trash] rebuildStats", e.message);
			}
		}
	}
	if (type === "leads") {
		const [[l]] = await pool.query(`SELECT id_client, id_client_org FROM ${P}leads WHERE id = ?`, [id]);
		if (l && l.id_client) await stats.recalc(null, l.id_client);
		if (l && l.id_client_org) await stats.recalc(null, l.id_client_org);
	}
}

/** Нічне прибирання: старше KEEP_DAYS — остаточно */
async function purgeOld() {
	const out = {};
	for (const [k, t] of Object.entries(TYPES)) {
		if (!t.purge) continue;
		// По одному: якщо запис тримає зовнішній ключ — пропускаємо його, а не зупиняємо все прибирання
		const [rows] = await pool.query(`SELECT id FROM ${P}${t.table} WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL ? DAY LIMIT 5000`, [KEEP_DAYS]);
		let done = 0;
		let failed = 0;
		for (const r of rows) {
			try {
				await pool.query(`DELETE FROM ${P}${t.table} WHERE id = ? AND deleted_at IS NOT NULL`, [r.id]);
				await afterPurge(k, r.id);
				done++;
			} catch (e) {
				failed++;
				logging.error("[trash purge]", k, r.id, e.code || e.message);
			}
		}
		out[k] = { purged: done, failed };
	}
	// Файли додаткових полів, які завантажили й не зберегли або прибрали зі значення
	await require("../fields/files").cleanup().catch((e) => logging.error("[fields files]", e.code || e.message));
	return out;
}

module.exports = { TYPES, KEEP_DAYS, list, counts, softDelete, restore, purge, purgeOld };