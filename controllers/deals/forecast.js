"use strict";

/**
 * Воронка угод і прогноз продажів.
 *   board()    — дошка: стадії воронки колонками, угоди картками; суми колонок (сума й зважена сума за ймовірністю).
 *                Виграні / програні — лише закриті за останні 30 днів, щоб дошка не росла безкінечно.
 *   forecast() — прогноз по місяцях планової дати закриття відкритих угод: кількість, сума, зважена сума
 *                (сума × ймовірність), розбивка за категорією прогнозу (впевнено / найкращий випадок / воронка);
 *                факт виграних по місяцях; прострочені (планова дата минула); конверсія й середній цикл угоди;
 *                фактична ймовірність закриття для кожної стадії — з історії: з угод, що пройшли стадію й уже закриті,
 *                яка частка виграна (поруч з ймовірністю, заданою в налаштуваннях стадії).
 *   byManager() — прогноз місяця й кварталу по менеджерах (виграно + зважені відкриті), конверсія;
 *   lost()      — аналітика програшів: причини, стадії, конкуренти, менеджери, динаміка.
 * Суми — у базовій валюті (deals.amount_base), тож угоди в різних валютах складаються коректно.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
const ymd = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : d ? String(d).slice(0, 10) : null);

/** Воронки з назвами; перша — за замовчуванням */
async function pipelines(idLang) {
	const [rows] = await pool.query(
		`SELECT p.id, p.color, p.is_default,
		        COALESCE((SELECT l.name FROM ${P}deals_pipeline_lang l WHERE l.id_pipeline = p.id AND l.id_lang = ?), (SELECT l2.name FROM ${P}deals_pipeline_lang l2 WHERE l2.id_pipeline = p.id ORDER BY l2.id_lang LIMIT 1), CONCAT('#', p.id)) AS name
		   FROM ${P}deals_pipeline p WHERE p.active = 1 ORDER BY p.is_default DESC, p.sort_order, p.id`,
		[idLang]
	);
	return rows;
}

async function stagesOf(idPipeline, idLang) {
	const [rows] = await pool.query(
		`SELECT s.id, s.stage_type, s.probability, s.color_background, s.color_text, s.sort_order,
		        COALESCE((SELECT l.name FROM ${P}deals_stage_lang l WHERE l.id_stage = s.id AND l.id_lang = ?), (SELECT l2.name FROM ${P}deals_stage_lang l2 WHERE l2.id_stage = s.id ORDER BY l2.id_lang LIMIT 1), CONCAT('#', s.id)) AS name
		   FROM ${P}deals_stage s WHERE s.id_pipeline = ? AND s.active = 1
		  ORDER BY FIELD(s.stage_type, 'open', 'won', 'lost', 'canceled'), s.sort_order, s.id`,
		[idLang, idPipeline]
	);
	return rows;
}

/** Фільтр угод: менеджер (id_user), "мої"; __orgs — організації користувача (null — усі) */
function userClause(f, alias = "d") {
	const id = parseInt(f.id_user, 10);
	const out = id ? { sql: ` AND ${alias}.id_user = ?`, params: [id] } : { sql: "", params: [] };
	if (Array.isArray(f.__orgs)) {
		if (f.__orgs.length) {
			out.sql += ` AND ${alias}.id_organization IN (?)`;
			out.params.push(f.__orgs);
		} else out.sql += " AND 1 = 0";
	}
	return out;
}

/** Дошка воронки */
async function board(f, idLang) {
	const list = await pipelines(idLang);
	const idPipeline = parseInt(f.id_pipeline, 10) || (list[0] && list[0].id);
	if (!idPipeline) return { pipelines: list, id_pipeline: null, stages: [] };
	const stages = await stagesOf(idPipeline, idLang);
	const uc = userClause(f);
	const [deals] = await pool.query(
		`SELECT d.id, d.title, d.deal_number, d.id_stage, d.amount_final, d.amount_currency, d.amount_base, d.probability, d.forecast_category,
		        d.date_close_plan, d.date_close_fact, d.date_next_action, d.is_rotting, d.date_stage_changed, d.date_add, d.id_user,
		        CONCAT_WS(' ', u.first_name, u.last_name) AS manager,
		        cl.display_name AS company
		   FROM ${P}deals d
		   JOIN ${P}deals_stage s ON s.id = d.id_stage
		   LEFT JOIN ${P}users u ON u.id = d.id_user
		   LEFT JOIN ${P}clients cl ON cl.id = d.id_client
		  WHERE d.active = 1 AND d.id_pipeline = ?${uc.sql}
		    AND (s.stage_type = 'open' OR COALESCE(d.date_close_fact, d.date_stage_changed, d.date_edit) >= NOW() - INTERVAL 30 DAY)
		  ORDER BY d.date_close_plan IS NULL, d.date_close_plan, d.id DESC
		  LIMIT 3000`,
		[idPipeline, ...uc.params]
	);

	const today = ymd(new Date());
	const byStage = new Map(stages.map((s) => [s.id, []]));
	for (const d of deals) {
		if (!byStage.has(d.id_stage)) continue;
		const plan = ymd(d.date_close_plan);
		byStage.get(d.id_stage).push({
			id: d.id,
			title: d.title,
			number: d.deal_number,
			amount: num(d.amount_final),
			currency: d.amount_currency,
			amount_base: num(d.amount_base),
			probability: Number(d.probability),
			category: d.forecast_category,
			date_close_plan: plan,
			overdue: !!plan && plan < today,
			rotting: !!Number(d.is_rotting),
			manager: d.manager || "",
			company: d.company || "",
			days_in_stage: Math.floor((Date.now() - new Date(d.date_stage_changed || d.date_add).getTime()) / 86400000),
		});
	}
	const [reasons] = await pool.query(
		`SELECT r.id, COALESCE((SELECT l.name FROM ${P}deals_lost_reason_lang l WHERE l.id_lost_reason = r.id AND l.id_lang = ?), (SELECT l2.name FROM ${P}deals_lost_reason_lang l2 WHERE l2.id_lost_reason = r.id ORDER BY l2.id_lang LIMIT 1)) AS name
		   FROM ${P}deals_lost_reason r WHERE r.active = 1 ORDER BY r.sort_order, r.id`,
		[idLang]
	);
	return {
		pipelines: list,
		id_pipeline: idPipeline,
		lost_reasons: reasons,
		stages: stages.map((s) => {
			const items = byStage.get(s.id) || [];
			return {
				...s,
				deals: items,
				count: items.length,
				sum: num(items.reduce((t, d) => t + d.amount_base, 0)),
				weighted: num(items.reduce((t, d) => t + (d.amount_base * d.probability) / 100, 0)),
			};
		}),
	};
}

/** Прогноз */
async function forecast(f, idLang) {
	const list = await pipelines(idLang);
	const idPipeline = parseInt(f.id_pipeline, 10) || (list[0] && list[0].id);
	const months = Math.min(12, Math.max(1, parseInt(f.months, 10) || 6));
	const uc = userClause(f);
	const pipe = idPipeline ? " AND d.id_pipeline = ?" : "";
	const pp = idPipeline ? [idPipeline] : [];

	// Відкриті угоди по місяцях планового закриття (прострочені — окремим рядком "Прострочено")
	const [open] = await pool.query(
		`SELECT CASE WHEN d.date_close_plan IS NULL THEN 'none' WHEN d.date_close_plan < CURDATE() THEN 'overdue' ELSE DATE_FORMAT(d.date_close_plan, '%Y-%m') END AS m,
		        d.forecast_category AS cat, COUNT(*) AS n, SUM(d.amount_base) AS amount, SUM(d.amount_base * d.probability / 100) AS weighted
		   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage
		  WHERE d.active = 1 AND s.stage_type = 'open'${pipe}${uc.sql}
		    AND (d.date_close_plan IS NULL OR d.date_close_plan < CURDATE() + INTERVAL ? MONTH)
		  GROUP BY m, cat`,
		[...pp, ...uc.params, months]
	);
	// Виграні по місяцях (факт) — за ті самі місяці вперед і 6 назад, щоб видно план-факт
	const [won] = await pool.query(
		`SELECT DATE_FORMAT(d.date_close_fact, '%Y-%m') AS m, COUNT(*) AS n, SUM(d.amount_base) AS amount
		   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage
		  WHERE d.active = 1 AND s.stage_type = 'won' AND d.date_close_fact >= DATE_FORMAT(CURDATE() - INTERVAL 6 MONTH, '%Y-%m-01')${pipe}${uc.sql}
		  GROUP BY m`,
		[...pp, ...uc.params]
	);
	// Конверсія й цикл за 180 днів: закриті (виграні + програні)
	const [[conv]] = await pool.query(
		`SELECT SUM(s.stage_type = 'won') AS won, SUM(s.stage_type = 'lost') AS lost,
		        AVG(IF(s.stage_type = 'won', DATEDIFF(COALESCE(d.date_close_fact, d.date_stage_changed), d.date_add), NULL)) AS cycle,
		        AVG(IF(s.stage_type = 'won', d.amount_base, NULL)) AS avg_won
		   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage
		  WHERE d.active = 1 AND s.stage_type IN ('won', 'lost') AND COALESCE(d.date_close_fact, d.date_stage_changed) >= NOW() - INTERVAL 180 DAY${pipe}${uc.sql}`,
		[...pp, ...uc.params]
	);
	// Фактична ймовірність стадії: угоди, що потрапляли в стадію (історія переходів) і вже закриті
	let stages = [];
	if (idPipeline) {
		stages = await stagesOf(idPipeline, idLang);
		const [hist] = await pool.query(
			`SELECT h.id_stage_to AS id_stage, SUM(cs.stage_type = 'won') AS won, SUM(cs.stage_type IN ('lost', 'canceled')) AS closed_lost
			   FROM (SELECT DISTINCT id_deal, id_stage_to FROM ${P}deals_stage_history) h
			   JOIN ${P}deals d ON d.id = h.id_deal AND d.active = 1 AND d.id_pipeline = ?${uc.sql}
			   JOIN ${P}deals_stage cs ON cs.id = d.id_stage AND cs.stage_type IN ('won', 'lost', 'canceled')
			  GROUP BY h.id_stage_to`,
			[idPipeline, ...uc.params]
		);
		// Угоди, створені одразу в першій стадії, не мають запису переходу в неї — враховуємо поточний стан
		const [created] = await pool.query(
			`SELECT SUM(cs.stage_type = 'won') AS won, SUM(cs.stage_type IN ('lost', 'canceled')) AS closed_lost
			   FROM ${P}deals d JOIN ${P}deals_stage cs ON cs.id = d.id_stage AND cs.stage_type IN ('won', 'lost', 'canceled')
			  WHERE d.active = 1 AND d.id_pipeline = ?${uc.sql}`,
			[idPipeline, ...uc.params]
		);
		const firstOpen = stages.find((s) => s.stage_type === "open");
		const hm = new Map(hist.map((h) => [h.id_stage, h]));
		stages = stages
			.filter((s) => s.stage_type === "open")
			.map((s) => {
				const h = s === firstOpen ? created[0] : hm.get(s.id);
				const w = Number((h && h.won) || 0);
				const l = Number((h && h.closed_lost) || 0);
				return { id: s.id, name: s.name, probability: Number(s.probability), closed: w + l, actual: w + l >= 5 ? Math.round((w / (w + l)) * 100) : null };
			});
	}

	// Місяці: прострочено, поточний… поточний + months − 1, без дати
	const keys = ["overdue"];
	const d0 = new Date();
	for (let i = 0; i < months; i++) {
		const d = new Date(d0.getFullYear(), d0.getMonth() + i, 1);
		keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
	}
	keys.push("none");
	const rows = keys.map((m) => {
		const part = open.filter((r) => r.m === m);
		const by = (c) => num(part.filter((r) => r.cat === c).reduce((t, r) => t + Number(r.weighted), 0));
		const w = won.find((r) => r.m === m);
		return {
			m,
			count: part.reduce((t, r) => t + Number(r.n), 0),
			amount: num(part.reduce((t, r) => t + Number(r.amount), 0)),
			weighted: num(part.reduce((t, r) => t + Number(r.weighted), 0)),
			commit: by("commit"),
			best_case: by("best_case"),
			pipeline: by("pipeline"),
			won: w ? num(w.amount) : 0,
			won_count: w ? Number(w.n) : 0,
		};
	});
	const wonN = Number(conv.won) || 0;
	const lostN = Number(conv.lost) || 0;
	return {
		pipelines: list,
		id_pipeline: idPipeline,
		rows,
		history: won.filter((r) => !keys.includes(r.m)).map((r) => ({ m: r.m, won: num(r.amount), won_count: Number(r.n) })).sort((a, b) => (a.m < b.m ? -1 : 1)),
		totals: {
			open_amount: num(rows.reduce((t, r) => t + r.amount, 0)),
			open_weighted: num(rows.reduce((t, r) => t + r.weighted, 0)),
			overdue: rows[0].count,
			win_rate: wonN + lostN ? Math.round((wonN / (wonN + lostN)) * 100) : null,
			cycle_days: conv.cycle === null ? null : Math.round(Number(conv.cycle)),
			avg_won: conv.avg_won === null ? null : num(conv.avg_won),
		},
		stages,
	};
}

/**
 * Прогноз по менеджерах: відкриті угоди з плановим закриттям у поточному місяці й кварталі (сума, зважена, "впевнено"),
 * прострочені, виграно в цьому місяці й кварталі, конверсія за 180 днів.
 */
async function byManager(f) {
	const list = await pipelines(1);
	const idPipeline = parseInt(f.id_pipeline, 10) || (list[0] && list[0].id);
	const uc = userClause(f);
	const pipe = idPipeline ? " AND d.id_pipeline = ?" : "";
	const pp = idPipeline ? [idPipeline] : [];
	const qStart = "MAKEDATE(YEAR(CURDATE()), 1) + INTERVAL (QUARTER(CURDATE()) - 1) QUARTER";
	const mStart = "DATE_FORMAT(CURDATE(), '%Y-%m-01')";
	const [rows] = await pool.query(
		`SELECT d.id_user, CONCAT_WS(' ', u.first_name, u.last_name) AS name,
		        SUM(s.stage_type = 'open' AND d.date_close_plan >= ${mStart} AND d.date_close_plan < ${mStart} + INTERVAL 1 MONTH) AS m_count,
		        SUM(IF(s.stage_type = 'open' AND d.date_close_plan >= ${mStart} AND d.date_close_plan < ${mStart} + INTERVAL 1 MONTH, d.amount_base * d.probability / 100, 0)) AS m_weighted,
		        SUM(IF(s.stage_type = 'open' AND d.forecast_category = 'commit' AND d.date_close_plan >= ${mStart} AND d.date_close_plan < ${mStart} + INTERVAL 1 MONTH, d.amount_base, 0)) AS m_commit,
		        SUM(IF(s.stage_type = 'won' AND d.date_close_fact >= ${mStart}, d.amount_base, 0)) AS m_won,
		        SUM(IF(s.stage_type = 'open' AND d.date_close_plan >= ${qStart} AND d.date_close_plan < ${qStart} + INTERVAL 1 QUARTER, d.amount_base * d.probability / 100, 0)) AS q_weighted,
		        SUM(IF(s.stage_type = 'won' AND d.date_close_fact >= ${qStart}, d.amount_base, 0)) AS q_won,
		        SUM(s.stage_type = 'open' AND d.date_close_plan < CURDATE()) AS overdue,
		        SUM(s.stage_type = 'won' AND COALESCE(d.date_close_fact, d.date_stage_changed) >= NOW() - INTERVAL 180 DAY) AS won180,
		        SUM(s.stage_type = 'lost' AND COALESCE(d.date_close_fact, d.date_stage_changed) >= NOW() - INTERVAL 180 DAY) AS lost180
		   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage LEFT JOIN ${P}users u ON u.id = d.id_user
		  WHERE d.active = 1${pipe}${uc.sql}
		  GROUP BY d.id_user, name
		 HAVING m_count > 0 OR m_won > 0 OR q_weighted > 0 OR q_won > 0 OR overdue > 0
		  ORDER BY q_weighted + q_won DESC`,
		[...pp, ...uc.params]
	);
	return rows.map((r) => {
		const w = Number(r.won180) || 0;
		const l = Number(r.lost180) || 0;
		return {
			id_user: r.id_user,
			name: r.name || "—",
			m_count: Number(r.m_count) || 0,
			m_weighted: num(r.m_weighted),
			m_commit: num(r.m_commit),
			m_won: num(r.m_won),
			// Очікуваний результат місяця: уже виграно + зважені відкриті цього місяця
			m_expected: num(Number(r.m_won) + Number(r.m_weighted)),
			q_weighted: num(r.q_weighted),
			q_won: num(r.q_won),
			q_expected: num(Number(r.q_won) + Number(r.q_weighted)),
			overdue: Number(r.overdue) || 0,
			win_rate: w + l ? Math.round((w / (w + l)) * 100) : null,
		};
	});
}

/**
 * Аналітика програшів за months місяців: причини (кількість, сума, частка), на якій стадії програли (попередня стадія),
 * конкуренти, менеджери (кількість програшів і конверсія), динаміка по місяцях за причинами.
 */
async function lost(f, idLang) {
	const list = await pipelines(idLang);
	const idPipeline = parseInt(f.id_pipeline, 10) || (list[0] && list[0].id);
	const months = Math.min(24, Math.max(1, parseInt(f.months, 10) || 6));
	const uc = userClause(f);
	const pipe = idPipeline ? " AND d.id_pipeline = ?" : "";
	const pp = idPipeline ? [idPipeline] : [];
	const when = "COALESCE(d.date_close_fact, DATE(d.date_stage_changed), DATE(d.date_edit))";
	const base = `FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage AND s.stage_type = 'lost'
		  WHERE d.active = 1 AND ${when} >= DATE_FORMAT(CURDATE() - INTERVAL ? MONTH, '%Y-%m-01')${pipe}${uc.sql}`;
	const bp = [months - 1, ...pp, ...uc.params];
	const reasonName = `COALESCE((SELECT l.name FROM ${P}deals_lost_reason_lang l WHERE l.id_lost_reason = d.id_lost_reason AND l.id_lang = ?), (SELECT l2.name FROM ${P}deals_lost_reason_lang l2 WHERE l2.id_lost_reason = d.id_lost_reason ORDER BY l2.id_lang LIMIT 1))`;
	const [reasons] = await pool.query(
		`SELECT d.id_lost_reason AS id, ${reasonName} AS name, COUNT(*) AS n, SUM(d.amount_base) AS amount,
		        AVG(DATEDIFF(${when}, d.date_add)) AS days
		   ${base} GROUP BY d.id_lost_reason, name ORDER BY n DESC`,
		[idLang, ...bp]
	);
	const [stages] = await pool.query(
		`SELECT d.id_stage_prev AS id, COUNT(*) AS n, SUM(d.amount_base) AS amount ${base} GROUP BY d.id_stage_prev ORDER BY n DESC`,
		bp
	);
	const stageNames = new Map((idPipeline ? await stagesOf(idPipeline, idLang) : []).map((s) => [s.id, s.name]));
	const [competitors] = await pool.query(
		`SELECT TRIM(d.competitor_name) AS name, COUNT(*) AS n, SUM(d.amount_base) AS amount
		   ${base} AND TRIM(COALESCE(d.competitor_name, '')) <> '' GROUP BY TRIM(d.competitor_name) ORDER BY n DESC LIMIT 20`,
		bp
	);
	const [byMonth] = await pool.query(`SELECT DATE_FORMAT(${when}, '%Y-%m') AS m, d.id_lost_reason AS id, COUNT(*) AS n ${base} GROUP BY m, d.id_lost_reason`, bp);
	const [managers] = await pool.query(
		`SELECT d.id_user, CONCAT_WS(' ', u.first_name, u.last_name) AS name,
		        SUM(s.stage_type = 'lost') AS lost, SUM(s.stage_type = 'won') AS won, SUM(IF(s.stage_type = 'lost', d.amount_base, 0)) AS amount
		   FROM ${P}deals d JOIN ${P}deals_stage s ON s.id = d.id_stage AND s.stage_type IN ('won', 'lost') LEFT JOIN ${P}users u ON u.id = d.id_user
		  WHERE d.active = 1 AND ${when} >= DATE_FORMAT(CURDATE() - INTERVAL ? MONTH, '%Y-%m-01')${pipe}${uc.sql}
		  GROUP BY d.id_user, name HAVING lost > 0 ORDER BY lost DESC`,
		bp
	);
	const total = reasons.reduce((t, r) => t + Number(r.n), 0);
	const keys = [];
	const d0 = new Date();
	for (let i = months - 1; i >= 0; i--) {
		const d = new Date(d0.getFullYear(), d0.getMonth() - i, 1);
		keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
	}
	return {
		total,
		amount: num(reasons.reduce((t, r) => t + Number(r.amount || 0), 0)),
		reasons: reasons.map((r) => ({ id: r.id, name: r.name, n: Number(r.n), amount: num(r.amount), share: total ? Math.round((Number(r.n) / total) * 100) : 0, days: r.days === null ? null : Math.round(Number(r.days)) })),
		stages: stages.map((r) => ({ id: r.id, name: r.id ? stageNames.get(r.id) || "#" + r.id : null, n: Number(r.n), amount: num(r.amount) })),
		competitors: competitors.map((r) => ({ name: r.name, n: Number(r.n), amount: num(r.amount) })),
		managers: managers.map((r) => {
			const w = Number(r.won) || 0;
			const l = Number(r.lost) || 0;
			return { id_user: r.id_user, name: r.name || "—", lost: l, won: w, amount: num(r.amount), win_rate: w + l ? Math.round((w / (w + l)) * 100) : null };
		}),
		months: keys,
		series: reasons.map((r) => ({ id: r.id, name: r.name, data: keys.map((m) => Number((byMonth.find((x) => x.m === m && String(x.id) === String(r.id)) || {}).n || 0)) })),
	};
}

/** Менеджери з угодами (фільтр) */
async function managers() {
	const [rows] = await pool.query(
		`SELECT DISTINCT u.id, CONCAT_WS(' ', u.first_name, u.last_name) AS name FROM ${P}deals d JOIN ${P}users u ON u.id = d.id_user WHERE d.active = 1 ORDER BY name`
	);
	return rows;
}

module.exports = { pipelines, board, forecast, byManager, lost, managers };
