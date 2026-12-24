"use strict";

/**
 * Мінімальна ціна продажу (етап D4). Товар має min_price — у базовій валюті (введена в іншій валюті зберігається в min_cur
 * і перераховується за курсом, як оптова). Ручне замовлення перевіряє ціни рядків з товаром каталогу:
 * Каталог → Налаштування → Ціни → "Контроль мінімальної ціни": off — без контролю, warn — попередження, block — заборона.
 * Варіанти успадковують мінімальну ціну товару.
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");
const settings = require("./settings");

const P = config.get("configDatabase").prefix;
const r2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * items: [{ name, unit_price, id_product }] у валюті замовлення; rate — курс валюти замовлення до базової (ціна × rate = базова).
 * Повертає { mode, below: [{ name, price, min }] } — min у валюті замовлення.
 */
async function check(items, rate) {
	const mode = (await settings.get("prices")).min_price_control || "warn";
	const ids = [...new Set(items.map((i) => Number(i.id_product)).filter((x) => x > 0))];
	if (mode === "off" || !ids.length) return { mode, below: [] };
	const [rows] = await pool.query(`SELECT id, min_price FROM ${P}products WHERE id IN (?) AND min_price IS NOT NULL AND min_price > 0`, [ids]);
	const min = new Map(rows.map((r) => [Number(r.id), Number(r.min_price)]));
	const k = Number(rate) > 0 ? Number(rate) : 1;
	const below = [];
	for (const it of items) {
		const m = min.get(Number(it.id_product));
		if (!m) continue;
		const minCur = r2(m / k);
		// Порівнюємо в базовій валюті з допуском копійки на округлення курсу
		if (Number(it.unit_price) * k + 0.005 < m) below.push({ name: it.name, price: r2(it.unit_price), min: minCur });
	}
	return { mode, below };
}

module.exports = { check };
