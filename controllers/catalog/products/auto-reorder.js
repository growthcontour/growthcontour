"use strict";

/**
 * Автоматичні замовлення постачальникам (Каталог → Налаштування → "Автоматичне дозамовлення").
 * Раз на день (або кнопкою "Перевірити зараз") береться той самий список, що й "Що дозамовити" (reorder.js):
 * мінімальний залишок (точка дозамовлення) або залишок закінчиться раніше, ніж приїде поставка.
 * З рядків створюються чернетки замовлень постачальникам (постачальник × склад × валюта, purchase-orders.fromReorder)
 * з ціною й мінімальною партією постачальника. Пропускаються рядки, для яких уже є чернетка замовлення,
 * і — якщо так налаштовано — товари без постачальника. За налаштуванням замовлення одразу надсилаються
 * постачальникам на email (тоді кількість стає "в дорозі"). Про створені замовлення — сповіщення групі "Адміністратор" (id 1).
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const logging = require("../../../logging/logging");
const i18n = require("../../../config/i18n/i18n");
const { isEmail } = require("../../../helpers/security");

const P = config.get("configDatabase").prefix;
const LOCALE = process.env.APP_LOCALE || "uk";
const t = (k, v) => i18n.__({ phrase: k, locale: LOCALE }, v || {});

async function run({ force = false } = {}) {
	const cfg = await require("./settings").get("auto_reorder");
	if (!cfg.enabled && !force) return { skipped: true };
	const po = require("./purchase-orders");
	await po.ensureSchema();
	const lines = await require("./reorder").list({ idLang: 1 });
	// Уже є чернетка замовлення на цей товар і склад — не дублюємо
	const [drafts] = await pool.query(
		`SELECT DISTINCT i.id_product, i.id_variant, o.id_warehouse FROM \`${P}products_purchase_orders_items\` i
		   JOIN \`${P}products_purchase_orders\` o ON o.id = i.id_po AND o.status = 'draft'`
	);
	const inDraft = new Set(drafts.map((d) => `${d.id_product}:${d.id_variant}:${d.id_warehouse}`));
	const pick = lines
		.filter((l) => l.qty > 0 && !inDraft.has(`${l.id_product}:${l.id_variant}:${l.id_warehouse}`))
		.filter((l) => l.supplier || !cfg.only_with_supplier)
		.map((l) => ({
			id_product: l.id_product,
			id_variant: l.id_variant,
			id_warehouse: l.id_warehouse,
			qty: l.qty,
			id_supplier: l.supplier ? l.supplier.id : null,
			price: l.supplier ? l.supplier.price : null,
			currency: l.supplier ? l.supplier.currency : null,
			supplier_sku: l.supplier ? l.supplier.sku : null,
		}));
	if (!pick.length) return { created: [], sent: 0 };
	const ctx = { idUser: null, idLang: 1, cost: true, comment: t("catalog.stock.auto_reorder.comment") };
	const { created } = await po.fromReorder(pick, ctx);
	let sent = 0;
	if (cfg.auto_send) {
		const tt = (key, vars) => t("catalog.stock.po." + key, vars);
		for (const id of created) {
			try {
				const o = await po.get(id, 1, { cost: true });
				if (!o.id_supplier || !isEmail(String(o.supplier_email || ""))) continue;
				await po.send(id, {}, ctx, tt);
				sent++;
			} catch (e) {
				logging.error(e);
			}
		}
	}
	if (created.length && cfg.notify) {
		require("../../notifications")
			.notify({
				type: "catalog.auto_reorder",
				channels: ["inapp", "webpush"],
				audience: { group: 1 },
				key: `auto_reorder_${new Date().toISOString().slice(0, 10)}_${created.join("_")}`,
				payload: { title: t("catalog.stock.auto_reorder.n_title", { n: String(created.length) }), message: t("catalog.stock.auto_reorder.n_text", { lines: String(pick.length), sent: String(sent) }), url: "/catalog/stock/purchase-orders/", date: new Date().toISOString() },
			})
			.catch((e) => logging.error(e));
	}
	return { created, sent, lines: pick.length };
}

module.exports = { run };
