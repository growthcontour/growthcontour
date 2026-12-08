"use strict";

/**
 * Наскрізна аналітика: звідки прийшли замовлення, скільки принесли прибутку і скільки коштувала реклама.
 *
 * Джерело замовлення (за пріоритетом):
 *   1. UTM, що прийшли із замовленням (orders.custom_fields._utm — модуль сайту передає utm у замовленні);
 *   2. UTM кошика, з якого відновлено замовлення (orders_abandoned_cart.utm_*);
 *   3. канал продажу (orders.source_channel: web, telegram, manual…);
 *   4. "direct".
 * Витрати на рекламу вносяться вручну по днях (джерело + кампанія) — таблиця <prefix>marketing_spend.
 * Прибуток — controllers/orders/profit.js. Суми — у базовій валюті.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const profit = require("../orders/profit");

const T = `${P}marketing_spend`;
const r2 = profit.r2;
const httpErr = (status, message) => Object.assign(new Error(message), { status });

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  date_spend DATE NOT NULL,
	  source VARCHAR(64) NOT NULL COMMENT 'utm_source: google, facebook, tiktok…',
	  campaign VARCHAR(128) NULL COMMENT 'utm_campaign; порожньо — уся реклама джерела',
	  amount DECIMAL(14,2) NOT NULL COMMENT 'у базовій валюті',
	  note VARCHAR(255) NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_date (date_spend, source)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function period(b) {
	const to = DATE.test(b.date_to || "") ? b.date_to : new Date().toISOString().slice(0, 10);
	const from = DATE.test(b.date_from || "") ? b.date_from : new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
	if (from > to) throw httpErr(400, "analytics.marketing.e.period");
	return { from, to };
}
const clean = (v, n) => {
	const s = String(v == null ? "" : v).trim().toLowerCase().slice(0, n);
	return s || null;
};

const SRC = `LOWER(COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(o.custom_fields, '$._utm.source')), ''), NULLIF(ac.utm_source, ''), NULLIF(o.source_channel, ''), 'direct'))`;
const CMP = `LOWER(COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(o.custom_fields, '$._utm.campaign')), ''), NULLIF(ac.utm_campaign, ''), ''))`;
const MED = `LOWER(COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(o.custom_fields, '$._utm.medium')), ''), NULLIF(ac.utm_medium, ''), ''))`;

/**
 * Звіт: group = source | campaign | medium.
 * Рядок: замовлення, виручка, собівартість, доставка, комісія, прибуток, витрати на рекламу,
 * ROMI = (прибуток − витрати) / витрати, CPA = витрати / замовлення, середній чек.
 */
async function report(b, scope) {
	await ensureSchema();
	const { from, to } = period(b || {});
	const group = ["source", "campaign", "medium"].includes(b.group) ? b.group : "source";
	const key = group === "source" ? SRC : group === "campaign" ? `CONCAT(${SRC}, ' / ', IF(${CMP} = '', '—', ${CMP}))` : `CONCAT(${SRC}, ' / ', IF(${MED} = '', '—', ${MED}))`;
	const p = await profit.parts();
	const where = ["o.deleted_at IS NULL", "o.date_order_day BETWEEN ? AND ?"];
	const params = [from, to];
	if (b.id_integration) {
		where.push("o.id_integration = ?");
		params.push(Number(b.id_integration));
	}
	if (scope) {
		where.push(scope.sql);
		params.push(...scope.params);
	}
	const [rows] = await pool.query(
		`SELECT k, COUNT(*) AS orders, SUM(is_canceled) AS canceled, SUM(revenue) AS revenue, SUM(cogs) AS cogs, SUM(delivery) AS delivery, SUM(pay_fee) AS pay_fee, SUM(no_cost > 0) AS no_cost
		   FROM (SELECT ${key} AS k, o.is_canceled, ${p.cols}
		           FROM ${P}orders o
		           LEFT JOIN ${P}orders_abandoned_cart ac ON ac.id = (SELECT MAX(x.id) FROM ${P}orders_abandoned_cart x WHERE x.id_order = o.id)
		           ${p.joins}
		          WHERE ${where.join(" AND ")}) q
		  GROUP BY k`,
		params
	);
	// Витрати: за джерелом або джерелом + кампанією
	const [spend] = await pool.query(
		`SELECT source, COALESCE(campaign, '') AS campaign, SUM(amount) AS amount FROM ${T} WHERE date_spend BETWEEN ? AND ? GROUP BY source, COALESCE(campaign, '')`,
		[from, to]
	);
	const spendBy = new Map();
	for (const s of spend) {
		const k = group === "campaign" ? `${s.source} / ${s.campaign || "—"}` : s.source;
		const kk = group === "medium" ? null : k;
		if (kk) spendBy.set(kk, (spendBy.get(kk) || 0) + Number(s.amount));
	}
	const srcSpend = new Map();
	for (const s of spend) srcSpend.set(s.source, (srcSpend.get(s.source) || 0) + Number(s.amount));

	const out = rows.map((r) => {
		const f = profit.finish(r);
		const spendAmt = group === "medium" ? 0 : r2(spendBy.get(r.k) || 0);
		spendBy.delete(r.k);
		const valid = Number(r.orders) - Number(r.canceled || 0);
		return {
			key: r.k,
			orders: Number(r.orders),
			valid,
			revenue: f.revenue,
			cogs: f.cogs,
			delivery: f.delivery,
			pay_fee: f.pay_fee,
			profit: f.profit,
			margin: f.margin,
			spend: spendAmt,
			net: r2(f.profit - spendAmt),
			romi: spendAmt > 0 ? r2(((f.profit - spendAmt) / spendAmt) * 100) : null,
			cpa: spendAmt > 0 && valid > 0 ? r2(spendAmt / valid) : null,
			aov: valid > 0 ? r2(f.revenue / valid) : 0,
			no_cost: Number(r.no_cost) || 0,
		};
	});
	// Витрати без жодного замовлення — теж показуємо (реклама, що не принесла продажів)
	for (const [k, amount] of spendBy) out.push({ key: k, orders: 0, valid: 0, revenue: 0, cogs: 0, delivery: 0, pay_fee: 0, profit: 0, margin: 0, spend: r2(amount), net: r2(-amount), romi: -100, cpa: null, aov: 0, no_cost: 0 });
	out.sort((a, b) => b.revenue - a.revenue || b.spend - a.spend);
	const sum = (f) => r2(out.reduce((s, x) => s + (Number(x[f]) || 0), 0));
	const totals = { orders: sum("orders"), valid: sum("valid"), revenue: sum("revenue"), cogs: sum("cogs"), delivery: sum("delivery"), pay_fee: sum("pay_fee"), profit: sum("profit"), spend: group === "medium" ? r2([...srcSpend.values()].reduce((a, b) => a + b, 0)) : sum("spend") };
	totals.net = r2(totals.profit - totals.spend);
	totals.romi = totals.spend > 0 ? r2((totals.net / totals.spend) * 100) : null;
	return { from, to, group, rows: out, totals };
}

/* ─── Витрати на рекламу ─── */
async function spendList(b) {
	await ensureSchema();
	const { from, to } = period(b || {});
	const [rows] = await pool.query(
		`SELECT s.id, DATE_FORMAT(s.date_spend, '%Y-%m-%d') AS date_spend, s.source, s.campaign, s.amount, s.note,
		        TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) AS user
		   FROM ${T} s LEFT JOIN ${P}users u ON u.id = s.id_user
		  WHERE s.date_spend BETWEEN ? AND ? ORDER BY s.date_spend DESC, s.id DESC LIMIT 2000`,
		[from, to]
	);
	return { rows: rows.map((r) => ({ ...r, amount: Number(r.amount) })) };
}

/** b: { id?, date_spend, source, campaign, amount, note } або { rows: [...] } для кількох днів одразу */
async function spendSave(b, idUser) {
	await ensureSchema();
	const list = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [b];
	let n = 0;
	for (const x of list) {
		const date = DATE.test(x.date_spend || "") ? x.date_spend : null;
		const source = clean(x.source, 64);
		const amount = Math.round(Number(String(x.amount).replace(",", ".")) * 100) / 100;
		if (!date || !source || !(amount >= 0)) throw httpErr(400, "analytics.marketing.e.row");
		const campaign = clean(x.campaign, 128);
		const note = x.note ? String(x.note).trim().slice(0, 255) : null;
		if (x.id) await pool.query(`UPDATE ${T} SET date_spend = ?, source = ?, campaign = ?, amount = ?, note = ? WHERE id = ?`, [date, source, campaign, amount, note, Number(x.id)]);
		else await pool.query(`INSERT INTO ${T} (date_spend, source, campaign, amount, note, id_user, date_add) VALUES (?, ?, ?, ?, ?, ?, NOW())`, [date, source, campaign, amount, note, idUser || null]);
		n++;
	}
	return { saved: n };
}

async function spendRemove(id) {
	await ensureSchema();
	await pool.query(`DELETE FROM ${T} WHERE id = ?`, [id]);
	return {};
}

/** Джерела для підказок у формі витрат: з UTM замовлень і кошиків за 90 днів */
async function sources() {
	const [rows] = await pool.query(
		`SELECT DISTINCT LOWER(utm_source) AS s FROM ${P}orders_abandoned_cart WHERE utm_source IS NOT NULL AND utm_source <> '' AND first_seen_at > NOW() - INTERVAL 90 DAY
		 UNION SELECT DISTINCT LOWER(source) FROM ${T}
		 ORDER BY 1 LIMIT 100`
	).catch(() => [[]]);
	return { rows: rows.map((r) => r.s).filter(Boolean) };
}

module.exports = { ensureSchema, report, spendList, spendSave, spendRemove, sources };
