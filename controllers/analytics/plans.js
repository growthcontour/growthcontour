"use strict";

/**
 * План продажів і KPI менеджерів (Аналітика → План продажів).
 *   План — на місяць: для компанії (id_user = 0) і для кожного менеджера; показники METRICS.
 *   Факт рахується з даних системи за той самий місяць:
 *     revenue / orders / avg_check — замовлення, де менеджер відповідальний (orders.id_user), без скасованих і видалених,
 *       за датою замовлення; сума — у базовій валюті (total_base);
 *     paid — оплачено за замовленнями місяця (total_paid_base);
 *     deals_won / deals_amount — виграні угоди за датою фактичного закриття (deals.amount_base);
 *     new_clients — нові клієнти, для яких це перше замовлення (клієнт створений у цьому місяці й має замовлення менеджера);
 *     deals_new — створені угоди (відповідальний — менеджер); activities — виконані активності угод;
 *     tasks_done — виконані задачі (проєкти й задачі розділів), де менеджер — виконавець.
 *   Рейтинг (rating) — середній відсоток виконання плану за показниками, для яких план задано (кожен — не більше 150%,
 *     щоб один показник не перекривав решту); без плану — порядок за сумою виграних угод і виручкою.
 *   Досягнення (achievements, щодня) — сповіщення менеджеру й керівнику, коли показник досяг плану (раз на місяць).
 *   Прогноз на кінець місяця — темп: факт ÷ частку днів, що минули (для поточного місяця).
 * Таблиця створюється сама: <prefix>analytics_plans.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const T = `${P}analytics_plans`;
const METRICS = ["revenue", "orders", "avg_check", "paid", "deals_won", "deals_amount", "new_clients", "deals_new", "activities", "tasks_done"];
// Показники, для яких прогноз за темпом не має сенсу (середнє)
const NO_PACE = new Set(["avg_check"]);
const httpErr = (status, message) => Object.assign(new Error(message), { status });
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

let ready = false;
async function ensureSchema() {
	if (ready) return;
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  period CHAR(7) NOT NULL COMMENT 'YYYY-MM',
	  id_user INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0 — компанія',
	  metric VARCHAR(32) NOT NULL,
	  target DECIMAL(18,2) NOT NULL,
	  id_user_edit INT UNSIGNED NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_plan (period, id_user, metric)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
	ready = true;
}

const validPeriod = (p) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || "")) ? String(p) : null);
const currentPeriod = () => {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
function bounds(period) {
	const [y, m] = period.split("-").map(Number);
	const from = `${period}-01`;
	const next = new Date(y, m, 1);
	const to = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-01`;
	const days = new Date(y, m, 0).getDate();
	const now = new Date();
	let elapsed = days;
	if (now.getFullYear() === y && now.getMonth() + 1 === m) elapsed = Math.max(1, now.getDate() - 1 + now.getHours() / 24);
	else if (new Date(y, m - 1, 1) > now) elapsed = 0;
	return { from, to, days, elapsed };
}

/** Факт по менеджерах за період: Map id_user → { metric: value }; id_user 0 — уся компанія */
async function facts(period) {
	const { from, to } = bounds(period);
	const [[orders], [deals], [clients], [dnew], [acts], [tasks]] = await Promise.all([
		pool.query(
			`SELECT COALESCE(o.id_user, 0) AS id_user, COUNT(*) AS orders, SUM(o.total_base) AS revenue, SUM(o.total_paid_base) AS paid
			   FROM ${P}orders o
			  WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.date_order_day >= ? AND o.date_order_day < ?
			  GROUP BY COALESCE(o.id_user, 0)`,
			[from, to]
		),
		pool.query(
			`SELECT COALESCE(d.id_user, 0) AS id_user, COUNT(*) AS deals_won, SUM(d.amount_base) AS deals_amount
			   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage AND s.stage_type = 'won'
			  WHERE d.active = 1 AND d.date_close_fact >= ? AND d.date_close_fact < ?
			  GROUP BY COALESCE(d.id_user, 0)`,
			[from, to]
		).catch(() => [[]]),
		pool.query(
			`SELECT COALESCE(o.id_user, 0) AS id_user, COUNT(DISTINCT o.id_client) AS new_clients
			   FROM ${P}orders o JOIN ${P}clients c ON c.id = o.id_client
			  WHERE o.deleted_at IS NULL AND o.is_canceled = 0 AND o.date_order_day >= ? AND o.date_order_day < ?
			    AND c.date_add >= ? AND c.date_add < ?
			  GROUP BY COALESCE(o.id_user, 0)`,
			[from, to, from, to]
		).catch(() => [[]]),
		pool.query(`SELECT COALESCE(id_user, 0) AS id_user, COUNT(*) AS n FROM ${P}deals WHERE active = 1 AND date_add >= ? AND date_add < ? GROUP BY COALESCE(id_user, 0)`, [from, to]).catch(() => [[]]),
		pool.query(
			`SELECT COALESCE(id_user, 0) AS id_user, COUNT(*) AS n FROM ${P}deals_activity
			  WHERE active = 1 AND status = 'done' AND COALESCE(date_end, date_edit) >= ? AND COALESCE(date_end, date_edit) < ? GROUP BY COALESCE(id_user, 0)`,
			[from, to]
		).catch(() => [[]]),
		pool.query(
			`SELECT COALESCE(id_assignee, 0) AS id_user, COUNT(*) AS n FROM ${P}tasks
			  WHERE deleted_at IS NULL AND date_done >= ? AND date_done < ? GROUP BY COALESCE(id_assignee, 0)`,
			[from, to]
		).catch(() => [[]]),
	]);
	const out = new Map();
	const get = (id) => out.get(id) || out.set(id, Object.fromEntries(METRICS.map((m) => [m, 0]))).get(id);
	const add = (id, k, v) => {
		const n = Number(v) || 0;
		get(id)[k] += n;
		get(-1)[k] += n; // -1 — усього (компанія), рахується з усіх рядків
	};
	orders.forEach((r) => {
		add(Number(r.id_user), "orders", r.orders);
		add(Number(r.id_user), "revenue", r.revenue);
		add(Number(r.id_user), "paid", r.paid);
	});
	deals.forEach((r) => {
		add(Number(r.id_user), "deals_won", r.deals_won);
		add(Number(r.id_user), "deals_amount", r.deals_amount);
	});
	clients.forEach((r) => add(Number(r.id_user), "new_clients", r.new_clients));
	dnew.forEach((r) => add(Number(r.id_user), "deals_new", r.n));
	acts.forEach((r) => add(Number(r.id_user), "activities", r.n));
	tasks.forEach((r) => add(Number(r.id_user), "tasks_done", r.n));
	for (const v of out.values()) {
		v.avg_check = v.orders ? r2(v.revenue / v.orders) : 0;
		["revenue", "paid", "deals_amount"].forEach((k) => (v[k] = r2(v[k])));
	}
	return out;
}

/**
 * Звіт за місяць: компанія + менеджери (активні користувачі й ті, хто має факт чи план).
 * Рядок: { id_user, name, metrics: { m: { plan, fact, pct, forecast } } }
 */
async function report(q = {}) {
	await ensureSchema();
	const period = validPeriod(q.period) || currentPeriod();
	const b = bounds(period);
	const [[plans], [users], fact] = await Promise.all([
		pool.query(`SELECT id_user, metric, target FROM ${T} WHERE period = ?`, [period]),
		pool.query(`SELECT id, CONCAT_WS(' ', first_name, last_name) AS name, active FROM ${P}users ORDER BY first_name, last_name`),
		facts(period),
	]);
	const planOf = new Map();
	plans.forEach((p) => planOf.set(`${p.id_user}:${p.metric}`, Number(p.target)));
	const ids = new Set(users.filter((u) => Number(u.active) === 1).map((u) => u.id));
	plans.forEach((p) => p.id_user && ids.add(Number(p.id_user)));
	for (const id of fact.keys()) if (id > 0) ids.add(id);
	const nameOf = new Map(users.map((u) => [u.id, u.name || "#" + u.id]));
	const row = (idUser, name, f) => ({
		id_user: idUser,
		name,
		metrics: Object.fromEntries(
			METRICS.map((m) => {
				const plan = planOf.has(`${idUser}:${m}`) ? planOf.get(`${idUser}:${m}`) : null;
				const value = f ? f[m] : 0;
				const forecast = NO_PACE.has(m) || !b.elapsed ? value : r2((value / b.elapsed) * b.days);
				return [m, { plan, fact: value, pct: plan ? Math.round((value / plan) * 100) : null, forecast, forecast_pct: plan ? Math.round((forecast / plan) * 100) : null }];
			})
		),
	});
	const rows = [...ids].map((id) => row(id, nameOf.get(id) || "#" + id, fact.get(id))).sort((a, b2) => b2.metrics.revenue.fact - a.metrics.revenue.fact || a.name.localeCompare(b2.name));
	// Без відповідального — окремим рядком, щоб сума менеджерів сходилась із компанією
	if (fact.has(0)) rows.push(row(-2, null, fact.get(0)));
	return {
		period,
		days: b.days,
		elapsed: Math.round(b.elapsed * 10) / 10,
		metrics: METRICS,
		company: row(0, null, fact.get(-1)),
		rows,
	};
}

/** Зберегти план: items [{ id_user (0 — компанія), metric, target (порожньо — прибрати) }] */
async function save(b, idUserEdit) {
	await ensureSchema();
	const period = validPeriod(b.period);
	if (!period) throw httpErr(400, "Invalid period");
	const items = (Array.isArray(b.items) ? b.items : []).slice(0, 5000);
	for (const it of items) {
		const idUser = parseInt(it.id_user, 10);
		if (!(idUser >= 0) || !METRICS.includes(it.metric)) continue;
		const v = it.target === null || it.target === "" || it.target === undefined ? null : Number(String(it.target).replace(",", "."));
		if (v === null || !Number.isFinite(v) || v <= 0) await pool.query(`DELETE FROM ${T} WHERE period = ? AND id_user = ? AND metric = ?`, [period, idUser, it.metric]);
		else await pool.query(`INSERT INTO ${T} (period, id_user, metric, target, id_user_edit, date_edit) VALUES (?, ?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE target = VALUES(target), id_user_edit = VALUES(id_user_edit), date_edit = NOW()`, [period, idUser, it.metric, r2(v), idUserEdit || null]);
	}
	return { ok: true };
}

/** Скопіювати план попереднього місяця в цей (лише відсутні значення) */
async function copyPrevious(period, idUserEdit) {
	await ensureSchema();
	const p = validPeriod(period);
	if (!p) throw httpErr(400, "Invalid period");
	const [y, m] = p.split("-").map(Number);
	const d = new Date(y, m - 2, 1);
	const prev = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
	const [r] = await pool.query(
		`INSERT IGNORE INTO ${T} (period, id_user, metric, target, id_user_edit, date_edit) SELECT ?, id_user, metric, target, ?, NOW() FROM ${T} WHERE period = ?`,
		[p, idUserEdit || null, prev]
	);
	return { ok: true, copied: r.affectedRows };
}

/** Мій план і прогрес на поточний місяць (віджет на головній) */
async function mine(idUser) {
	const r = await report({});
	const row = r.rows.find((x) => x.id_user === idUser);
	if (!row) return null;
	const items = METRICS.filter((m) => row.metrics[m].plan).map((m) => ({ metric: m, ...row.metrics[m] }));
	return items.length ? { period: r.period, items } : null;
}

/**
 * Рейтинг менеджерів за місяць: місце, бал (середній % плану), кількість показників з планом,
 * виконані плани, ключові факти. Лише користувачі з планом або фактом.
 */
async function rating(q = {}) {
	const r = await report(q);
	const list = r.rows
		.filter((x) => x.id_user > 0)
		.map((x) => {
			const withPlan = METRICS.filter((m) => x.metrics[m].plan);
			const score = withPlan.length ? Math.round(withPlan.reduce((t, m) => t + Math.min(150, x.metrics[m].pct || 0), 0) / withPlan.length) : null;
			const f = (m) => x.metrics[m].fact;
			return {
				id_user: x.id_user,
				name: x.name,
				score,
				plans: withPlan.length,
				done: withPlan.filter((m) => (x.metrics[m].pct || 0) >= 100).length,
				forecast: withPlan.length ? Math.round(withPlan.reduce((t, m) => t + Math.min(150, x.metrics[m].forecast_pct || 0), 0) / withPlan.length) : null,
				revenue: f("revenue"),
				deals_amount: f("deals_amount"),
				deals_won: f("deals_won"),
				deals_new: f("deals_new"),
				activities: f("activities"),
				tasks_done: f("tasks_done"),
			};
		})
		.filter((x) => x.plans || x.revenue || x.deals_amount || x.deals_new || x.activities || x.tasks_done);
	list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.deals_amount + b.revenue - (a.deals_amount + a.revenue) || a.name.localeCompare(b.name));
	list.forEach((x, i) => (x.rank = i + 1));
	return { period: r.period, rows: list };
}

/** Щодня: показник досяг плану — сповіщення менеджеру і його керівнику (один раз за місяць на показник) */
async function achievements() {
	const r = await report({});
	const i18n = require("../../config/i18n/i18n");
	const locale = process.env.APP_LOCALE || "uk";
	const t = (k, v) => i18n.__({ phrase: k, locale }, v || {});
	const ids = r.rows.filter((x) => x.id_user > 0).map((x) => x.id_user);
	if (!ids.length) return 0;
	const [heads] = await pool.query(`SELECT id, id_manager FROM ${P}users WHERE id IN (?)`, [ids]);
	const headOf = new Map(heads.map((h) => [h.id, h.id_manager]));
	const notify = require("../notifications").notify;
	let n = 0;
	for (const x of r.rows) {
		if (!(x.id_user > 0)) continue;
		for (const m of METRICS) {
			const v = x.metrics[m];
			if (!v.plan || NO_PACE.has(m) || v.fact < v.plan) continue;
			const payload = { title: t("analytics.plans.n_done", { metric: t("analytics.plans.m." + m) }), message: `${r.period}: ${v.fact} / ${v.plan}`, url: "/analytics/plans/", date: new Date().toISOString() };
			notify({ type: "plans.done", channels: ["inapp", "webpush"], audience: { user: x.id_user }, key: `plan_done_${r.period}_${x.id_user}_${m}`, payload }).catch(() => {});
			const head = headOf.get(x.id_user);
			if (head) notify({ type: "plans.done", channels: ["inapp"], audience: { user: head }, key: `plan_done_head_${r.period}_${x.id_user}_${m}`, payload: { ...payload, title: t("analytics.plans.n_done_head", { name: x.name, metric: t("analytics.plans.m." + m) }) } }).catch(() => {});
			n++;
		}
	}
	return n;
}

module.exports = { METRICS, report, save, copyPrevious, mine, rating, achievements, currentPeriod };
