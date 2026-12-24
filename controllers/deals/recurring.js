"use strict";

/**
 * Повторювані угоди (підписки, абонентське обслуговування) і регулярний дохід (MRR).
 *
 * Угода з періодом (deals.recur_unit: month / quarter / year, recur_every — кожні N періодів):
 *   - виграна угода покриває період від дати закриття (або від запланованої дати продовження) до recur_next;
 *   - за recur_ahead днів до recur_next фонова задача створює угоду-продовження (id_recur_from — попередня):
 *     та сама воронка (перша стадія), клієнт, відповідальний, тип, джерело, валюта, позиції й той самий період;
 *     запланована дата закриття — recur_next; recur_until — останній день, до якого продовжувати;
 *   - продовження виграли — воно покриває наступний період; програли — підписку втрачено (відтік).
 * MRR — сума виграних повторюваних угод, чий період покриває сьогодні, у базовій валюті, приведена до місяця.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");

const P = config.get("configDatabase").prefix;
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const UNITS = { month: 1, quarter: 3, year: 12 };
const httpErr = (status, message) => Object.assign(new Error(message), { status });

const ymd = (d) => {
	const x = d instanceof Date ? d : new Date(d);
	return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
};
/** Дата + N місяців (31 січня + 1 місяць → 28/29 лютого) */
function addMonths(date, n) {
	const d = new Date(String(ymd(date)) + "T00:00:00");
	const day = d.getDate();
	d.setDate(1);
	d.setMonth(d.getMonth() + n);
	const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
	d.setDate(Math.min(day, last));
	return ymd(d);
}
const months = (unit, every) => (UNITS[unit] || 1) * Math.max(1, Number(every) || 1);

/** Налаштування періоду угоди. body: { recur_unit: ""|month|quarter|year, recur_every, recur_until, recur_ahead } */
async function save(idDeal, b) {
	const unit = UNITS[b.recur_unit] ? b.recur_unit : null;
	const every = Math.max(1, Math.min(36, parseInt(b.recur_every, 10) || 1));
	const until = /^\d{4}-\d{2}-\d{2}$/.test(String(b.recur_until || "")) ? b.recur_until : null;
	const ahead = Math.max(0, Math.min(180, parseInt(b.recur_ahead, 10) || 0));
	const [[d]] = await pool.query(
		`SELECT d.id, d.recur_unit, d.recur_next, d.date_close_fact, d.date_close_plan, d.id_recur_from, s.stage_type
		   FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage WHERE d.id = ? AND d.active = 1`,
		[idDeal]
	);
	if (!d) throw httpErr(404, "deals.server.deal_not_found");
	let next = null;
	// Виграна угода: кінець поточного періоду (при зміні періоду — перерахунок від початку)
	if (unit && d.stage_type === "won") next = addMonths(periodStart(d), months(unit, every));
	await pool.query(`UPDATE \`${P}deals\` SET recur_unit = ?, recur_every = ?, recur_until = ?, recur_ahead = ?, recur_next = ?, date_edit = NOW() WHERE id = ?`, [
		unit,
		every,
		unit ? until : null,
		ahead,
		next,
		idDeal,
	]);
	return { ok: true, recur_next: next };
}

/** Початок періоду: продовження — запланована дата (кінець попереднього періоду), інакше — дата закриття */
function periodStart(d) {
	if (d.id_recur_from && d.date_close_plan) return d.date_close_plan;
	return d.date_close_fact || new Date();
}

/** Виклик зі зміни стадії (controllers/deals/items.js) у транзакції: виграна повторювана — кінець періоду */
async function onWon(conn, idDeal) {
	const [[d]] = await conn.query(`SELECT id, recur_unit, recur_every, date_close_fact, date_close_plan, id_recur_from FROM \`${P}deals\` WHERE id = ?`, [idDeal]);
	if (!d || !d.recur_unit) return;
	await conn.query(`UPDATE \`${P}deals\` SET recur_next = ? WHERE id = ?`, [addMonths(periodStart(d), months(d.recur_unit, d.recur_every)), idDeal]);
}

/** Номер нової угоди: <префікс>-<рік>-0001 */
async function nextNumber(conn) {
	const prefix = tSys("deals.server.number_prefix");
	const year = new Date().getFullYear();
	const [[last]] = await conn.query(`SELECT deal_number FROM \`${P}deals\` WHERE deal_number LIKE ? ORDER BY id DESC LIMIT 1`, [`${prefix}-${year}-%`]);
	const n = last && last.deal_number ? (parseInt(last.deal_number.split("-")[2], 10) || 0) + 1 : 1;
	return `${prefix}-${year}-${String(n).padStart(4, "0")}`;
}

/** Створити продовження для угоди (повертає id нової або null, якщо вже є / не треба) */
async function renew(idDeal) {
	const conn = await pool.getConnection();
	let id = null;
	let d = null;
	try {
		await conn.beginTransaction();
		[[d]] = await conn.query(`SELECT * FROM \`${P}deals\` WHERE id = ? AND active = 1 FOR UPDATE`, [idDeal]);
		if (!d || !d.recur_unit || !d.recur_next) return null;
		if (d.recur_until && ymd(d.recur_next) > ymd(d.recur_until)) return null;
		const [[have]] = await conn.query(`SELECT id FROM \`${P}deals\` WHERE id_recur_from = ? AND active = 1 LIMIT 1`, [idDeal]);
		if (have) return null;
		const [[stage]] = await conn.query(
			`SELECT id, probability FROM \`${P}deals_stage\` WHERE id_pipeline = ? AND active = 1 ORDER BY is_default DESC, sort_order LIMIT 1`,
			[d.id_pipeline]
		);
		if (!stage) return null;
		const title = String(d.title || "") || tSys("deals.server.new_deal");
		const [r] = await conn.query(
			`INSERT INTO \`${P}deals\`
			   (id_organization, id_pipeline, id_stage, id_deal_type, id_source, id_client, id_user, id_user_creator, id_team, title, description,
			    amount_currency, probability, forecast_category, date_close_plan, deal_number,
			    recur_unit, recur_every, recur_until, recur_ahead, id_recur_from, active, date_add, date_edit)
			 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'commit', ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())`,
			[
				// Продовження — від тієї самої організації (якщо її не закрили)
				await require("../organizations/organizations").resolve(d.id_organization, conn),
				d.id_pipeline,
				stage.id,
				d.id_deal_type,
				d.id_source,
				d.id_client,
				d.id_user,
				d.id_team,
				title.slice(0, 500),
				d.description,
				d.amount_currency,
				stage.probability,
				ymd(d.recur_next),
				await nextNumber(conn),
				d.recur_unit,
				d.recur_every,
				d.recur_until,
				d.recur_ahead,
				d.id,
			]
		);
		id = r.insertId;
		// Позиції — копія (без прив'язки до складу: резерв робиться при виграші продовження)
		const [items] = await conn.query(`SELECT * FROM \`${P}deals_item\` WHERE id_deal = ? AND active = 1 ORDER BY sort_order, id`, [d.id]);
		for (const it of items) {
			const row = { ...it };
			delete row.id;
			row.id_deal = id;
			row.date_from = null;
			row.date_to = null;
			row.date_add = new Date();
			row.date_edit = new Date();
			await conn.query(`INSERT INTO \`${P}deals_item\` SET ?`, [row]);
		}
		if (items.length) await require("./items").recalcDeal(conn, id);
		else await conn.query(`UPDATE \`${P}deals\` SET amount = ?, amount_final = ?, amount_base = ?, amount_weighted = ? * probability / 100 WHERE id = ?`, [d.amount_final, d.amount_final, d.amount_base, d.amount_final, id]);
		await conn.query(
			`INSERT INTO \`${P}deals_audit_log\` (id_user, user_name, user_ip, entity_type, id_entity, action, description, date_add) VALUES (NULL, '', NULL, 'deal', ?, 'create', ?, NOW())`,
			[id, tSys("deals.recurring.log_created", { number: d.deal_number || "#" + d.id })]
		);
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	if (!id) return null;
	require("../automation/engine").emit("deals", "created", id);
	if (d.id_user)
		require("../notifications")
			.notify({
				type: "deals.renewal",
				channels: ["inapp", "webpush"],
				audience: { user: Number(d.id_user) },
				key: `deals_renewal_${id}`,
				payload: { title: tSys("deals.recurring.n_title", { date: ymd(d.recur_next) }), message: d.title || "#" + d.id, url: `/deals/${id}/`, date: new Date().toISOString() },
			})
			.catch((e) => logging.error(e));
	return id;
}

/** Щоденно: продовження для виграних угод, у яких настав час (recur_next − recur_ahead днів) */
async function run() {
	const [rows] = await pool.query(
		`SELECT d.id FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'won'
		  WHERE d.active = 1 AND d.recur_unit IS NOT NULL AND d.recur_next IS NOT NULL
		    AND d.recur_next <= CURDATE() + INTERVAL d.recur_ahead DAY
		    AND (d.recur_until IS NULL OR d.recur_next <= d.recur_until)
		    AND NOT EXISTS (SELECT 1 FROM \`${P}deals\` n WHERE n.id_recur_from = d.id AND n.active = 1)
		  ORDER BY d.recur_next LIMIT 500`
	);
	let made = 0;
	for (const r of rows) {
		try {
			if (await renew(r.id)) made++;
		} catch (e) {
			logging.error(e);
		}
	}
	return { made };
}

/**
 * Регулярний дохід: MRR, ARR, активні підписки, продовження на 30 днів, відтік за 30 днів, MRR по місяцях (12 назад).
 * f: { id_pipeline, id_user } (необов'язково); scope — обмеження видимості { sql, params } для alias d.
 */
async function summary(f = {}, scope = null) {
	const where = [];
	const params = [];
	if (Number(f.id_pipeline)) {
		where.push("d.id_pipeline = ?");
		params.push(Number(f.id_pipeline));
	}
	if (Number(f.id_user)) {
		where.push("d.id_user = ?");
		params.push(Number(f.id_user));
	}
	if (scope && scope.sql) {
		where.push(scope.sql);
		params.push(...(scope.params || []));
	}
	const w = where.length ? " AND " + where.join(" AND ") : "";
	const monthly = "d.amount_base / (CASE d.recur_unit WHEN 'year' THEN 12 WHEN 'quarter' THEN 3 ELSE 1 END * GREATEST(d.recur_every, 1))";
	// Період виграної угоди: [початок; recur_next). Початок = recur_next − тривалість
	const start = "DATE_SUB(d.recur_next, INTERVAL (CASE d.recur_unit WHEN 'year' THEN 12 WHEN 'quarter' THEN 3 ELSE 1 END * GREATEST(d.recur_every, 1)) MONTH)";
	const [won] = await pool.query(
		`SELECT d.id, ${monthly} AS mrr, ${start} AS p_from, d.recur_next AS p_to
		   FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'won'
		  WHERE d.active = 1 AND d.recur_unit IS NOT NULL AND d.recur_next IS NOT NULL${w}`,
		params
	);
	const today = ymd(new Date());
	const covers = (x, day) => ymd(x.p_from) <= day && day < ymd(x.p_to);
	const active = won.filter((x) => covers(x, today));
	const mrr = active.reduce((s, x) => s + Number(x.mrr || 0), 0);
	const history = [];
	const base = new Date();
	for (let i = 11; i >= 0; i--) {
		const m = new Date(base.getFullYear(), base.getMonth() - i, 1);
		const day = ymd(new Date(m.getFullYear(), m.getMonth() + 1, 0) < base ? new Date(m.getFullYear(), m.getMonth() + 1, 0) : base);
		history.push({ m: day.slice(0, 7), mrr: Math.round(won.filter((x) => covers(x, day)).reduce((s, x) => s + Number(x.mrr || 0), 0) * 100) / 100 });
	}
	const [[up]] = await pool.query(
		`SELECT COUNT(*) AS n, COALESCE(SUM(d.amount_base), 0) AS amount FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'open'
		  WHERE d.active = 1 AND d.id_recur_from IS NOT NULL AND d.date_close_plan <= CURDATE() + INTERVAL 30 DAY${w}`,
		params
	);
	const [[churn]] = await pool.query(
		`SELECT COUNT(*) AS n, COALESCE(SUM(${monthly}), 0) AS mrr FROM \`${P}deals\` d JOIN \`${P}deals_stage\` s ON s.id = d.id_stage AND s.stage_type = 'lost'
		  WHERE d.active = 1 AND d.id_recur_from IS NOT NULL AND d.recur_unit IS NOT NULL AND COALESCE(d.date_close_fact, DATE(d.date_stage_changed)) >= CURDATE() - INTERVAL 30 DAY${w}`,
		params
	);
	const r2 = (v) => Math.round(Number(v || 0) * 100) / 100;
	return {
		mrr: r2(mrr),
		arr: r2(mrr * 12),
		subscriptions: active.length,
		renewals_30: { count: Number(up.n), amount: r2(up.amount) },
		churn_30: { count: Number(churn.n), mrr: r2(churn.mrr) },
		history,
		currency: await require("../orders/currency").getBase(),
	};
}

/** Для картки угоди: попередня угода й продовження */
async function chain(idDeal) {
	const [[d]] = await pool.query(`SELECT id_recur_from FROM \`${P}deals\` WHERE id = ?`, [idDeal]);
	const [[prev]] = d && d.id_recur_from ? await pool.query(`SELECT id, deal_number, title FROM \`${P}deals\` WHERE id = ?`, [d.id_recur_from]) : [[null]];
	const [[next]] = await pool.query(`SELECT id, deal_number, title FROM \`${P}deals\` WHERE id_recur_from = ? AND active = 1 ORDER BY id DESC LIMIT 1`, [idDeal]);
	return { prev: prev || null, next: next || null };
}

module.exports = { save, onWon, renew, run, summary, chain, UNITS };
