"use strict";
const { isEmail, pick } = require("../../helpers/security");

/**
 * Конструктор дашбордів (Аналітика → Дашборди).
 *
 * Дашборд — набір віджетів; віджет: { dataset, measure, dim, chart, period, compare, filters, limit, w, title }.
 * Набір даних (DATASETS) описує таблицю, дату, показники (measure — готовий SQL-вираз) і розрізи (dim);
 * усе, що приходить від браузера, — лише ключі з цього опису, SQL з нього не збирається з тексту користувача.
 * Права: кожен набір вимагає права розділу; без права "бачити всі" — лише записи, де користувач відповідальний.
 * Дашборд належить автору; спільний (shared) бачать усі з правом analytics.dashboards; змінює лише автор.
 * Розсилка: щодня / щотижня в заданий час — лист з показниками віджетів-KPI і посиланням (ведучий процес, раз на 5 хв).
 * Таблиця й право створюються самі.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const i18n = require("../../config/i18n/i18n");

const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});

const P = config.get("configDatabase").prefix;
const T = { dash: `\`${P}analytics_dashboards\`` };
const SLUG = "analytics.dashboards";
const PAGE_NAMES = { en: "Dashboards", uk: "Дашборди", de: "Dashboards", fr: "Tableaux de bord", es: "Paneles", it: "Dashboard", pt: "Painéis", nl: "Dashboards", pl: "Pulpity", zh: "仪表板", ja: "ダッシュボード", ko: "대시보드" };
const CHARTS = ["kpi", "line", "bar", "hbar", "pie", "table"];
const PERIODS = ["today", "yesterday", "last_7", "last_30", "last_90", "this_month", "last_month", "this_quarter", "this_year", "last_365"];
const WIDTHS = [3, 4, 6, 8, 12];
const MAX_WIDGETS = 30;

/* ─── Довідники для підписів розрізів ─── */

const names = async (sql, params) => Object.fromEntries((await pool.query(sql, params))[0].map((r) => [String(r.id), r.name]));
const LOOKUP = {
	users: () => names(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\``),
	order_statuses: (l) => names(`SELECT s.id, sl.text AS name FROM \`${P}orders_status\` s LEFT JOIN \`${P}orders_status_lang\` sl ON sl.id_status = s.id AND sl.id_lang = ?`, [l]),
	integrations: () => names(`SELECT id, name FROM \`${P}settings_integrations\``),
	lead_stages: (l) => names(`SELECT id_stage AS id, name FROM \`${P}leads_pipeline_stages_lang\` WHERE id_lang = ?`, [l]),
	lead_statuses: (l) => names(`SELECT id_status AS id, name FROM \`${P}leads_settings_status_lang\` WHERE id_lang = ?`, [l]),
	lead_sources: (l) => names(`SELECT id_source AS id, name FROM \`${P}leads_sources_lang\` WHERE id_lang = ?`, [l]),
	lead_pipelines: (l) => names(`SELECT id_pipeline AS id, name FROM \`${P}leads_pipelines_lang\` WHERE id_lang = ?`, [l]),
	channels: () => names(`SELECT id, name FROM \`${P}contact_center_channels\``),
	lifecycle: async (l) => Object.fromEntries((await require("../clients/dictionaries").list("lifecycle_stages", l, { activeOnly: false })).map((r) => [String(r.id), r.name || r.code])),
};

/* ─── Набори даних ─── */

const TIME = {
	day: (d) => `DATE_FORMAT(${d}, '%Y-%m-%d')`,
	week: (d) => `DATE_FORMAT(DATE_SUB(DATE(${d}), INTERVAL WEEKDAY(${d}) DAY), '%Y-%m-%d')`,
	month: (d) => `DATE_FORMAT(${d}, '%Y-%m')`,
	weekday: (d) => `(WEEKDAY(${d}) + 1)`,
	hour: (d) => `HOUR(${d})`,
};

/**
 * table — FROM, date — колонка дати, base — постійна умова, own — умова "лише мої" (параметр — id користувача),
 * right / allRight — права розділу, measures: { key: { sql, type: number | money | minutes | percent } },
 * dims: { key: { sql, lookup? | raw: true } } — розрізи (крім часових: day, week, month, weekday, hour — є в усіх).
 */
const DATASETS = {
	orders: {
		table: `\`${P}orders\` o`,
		date: "o.date_add",
		base: "o.deleted_at IS NULL",
		own: "o.id_user = ?",
		right: "orders.list",
		allRight: "orders.all",
		measures: {
			count: { sql: "COUNT(*)", type: "number" },
			revenue: { sql: "COALESCE(SUM(IF(o.is_canceled = 0, o.total_base, 0)), 0)", type: "money" },
			avg_check: { sql: "AVG(IF(o.is_canceled = 0, o.total_base, NULL))", type: "money" },
			paid_count: { sql: "SUM(o.is_paid = 1)", type: "number" },
			paid_revenue: { sql: "COALESCE(SUM(IF(o.is_paid = 1, o.total_base, 0)), 0)", type: "money" },
			canceled: { sql: "SUM(o.is_canceled = 1)", type: "number" },
			cancel_rate: { sql: "100 * AVG(o.is_canceled = 1)", type: "percent" },
		},
		dims: {
			status: { sql: "o.status", lookup: "order_statuses" },
			integration: { sql: "o.id_integration", lookup: "integrations" },
			manager: { sql: "o.id_user", lookup: "users" },
			channel: { sql: "o.source_channel", raw: true },
			paid: { sql: "o.is_paid", raw: true, bool: true },
		},
	},
	leads: {
		table: `\`${P}leads\` l`,
		date: "l.date_add",
		base: "l.deleted_at IS NULL",
		own: "l.id_manager = ?",
		right: "leads.list",
		allRight: "leads.all",
		measures: {
			count: { sql: "COUNT(*)", type: "number" },
			value: { sql: "COALESCE(SUM(l.value), 0)", type: "money" },
			converted: { sql: "SUM(l.is_converted = 1)", type: "number" },
			conversion: { sql: "100 * AVG(l.is_converted = 1)", type: "percent" },
			avg_score: { sql: "AVG(l.score)", type: "number" },
		},
		dims: {
			stage: { sql: "l.id_stage", lookup: "lead_stages" },
			status: { sql: "l.id_status", lookup: "lead_statuses" },
			source: { sql: "l.id_source", lookup: "lead_sources" },
			pipeline: { sql: "l.id_pipeline", lookup: "lead_pipelines" },
			manager: { sql: "l.id_manager", lookup: "users" },
			capture: { sql: "l.capture_type", raw: true },
		},
	},
	conversations: {
		table: `\`${P}contact_center_conversations\` c`,
		date: "c.date_add",
		base: "1 = 1",
		own: "c.id_manager = ?",
		right: "contact-center",
		allRight: "contact_center.settings",
		measures: {
			count: { sql: "COUNT(*)", type: "number" },
			messages: { sql: "COALESCE(SUM(c.messages_count), 0)", type: "number" },
			answered: { sql: "SUM(c.date_first_reply IS NOT NULL)", type: "number" },
			answer_rate: { sql: "100 * AVG(c.date_first_reply IS NOT NULL)", type: "percent" },
			first_reply: { sql: "AVG(TIMESTAMPDIFF(SECOND, c.date_add, c.date_first_reply)) / 60", type: "minutes" },
		},
		dims: {
			channel: { sql: "c.id_channel", lookup: "channels" },
			status: { sql: "c.status", raw: true },
			manager: { sql: "c.id_manager", lookup: "users" },
		},
	},
	sla: {
		table: `\`${P}contact_center_sla\` s`,
		date: "s.started_at",
		base: "s.answered_at IS NOT NULL",
		own: "s.id_manager = ?",
		right: "contact-center",
		allRight: "contact_center.settings",
		measures: {
			count: { sql: "COUNT(*)", type: "number" },
			breached: { sql: "SUM(s.breached)", type: "number" },
			in_sla: { sql: "100 * (1 - AVG(s.breached))", type: "percent" },
			avg_reply: { sql: "AVG(TIMESTAMPDIFF(SECOND, s.started_at, s.answered_at)) / 60", type: "minutes" },
		},
		dims: { manager: { sql: "s.id_manager", lookup: "users" }, kind: { sql: "s.kind", raw: true } },
	},
	ratings: {
		table: `\`${P}contact_center_ratings\` r`,
		date: "r.sent_at",
		base: "1 = 1",
		own: "r.id_manager = ?",
		right: "contact-center",
		allRight: "contact_center.settings",
		measures: {
			sent: { sql: "COUNT(*)", type: "number" },
			answered: { sql: "COUNT(r.score)", type: "number" },
			avg_score: { sql: "AVG(r.score)", type: "number" },
			satisfied: { sql: "100 * SUM(r.score >= 4) / NULLIF(COUNT(r.score), 0)", type: "percent" },
		},
		dims: { manager: { sql: "r.id_manager", lookup: "users" }, score: { sql: "r.score", raw: true } },
	},
	carts: {
		table: `\`${P}orders_abandoned_cart\` a`,
		date: "a.first_seen_at",
		base: "1 = 1",
		own: null,
		right: "orders.abandoned",
		allRight: "orders.abandoned",
		measures: {
			count: { sql: "COUNT(*)", type: "number" },
			recovered: { sql: "SUM(a.status = 'recovered')", type: "number" },
			recovery_rate: { sql: "100 * AVG(a.status = 'recovered')", type: "percent" },
			items: { sql: "COALESCE(SUM(a.items_count), 0)", type: "number" },
		},
		dims: { status: { sql: "a.status", raw: true }, integration: { sql: "a.id_integration", lookup: "integrations" }, utm_source: { sql: "a.utm_source", raw: true } },
	},
	clients: {
		table: `\`${P}clients\` cl`,
		date: "cl.date_add",
		base: "cl.deleted_at IS NULL AND cl.id_merged_into IS NULL",
		own: "cl.id_manager = ?",
		right: "clients.list",
		allRight: "clients.all",
		measures: { count: { sql: "COUNT(*)", type: "number" }, avg_score: { sql: "AVG(cl.score)", type: "number" } },
		dims: {
			kind: { sql: "cl.kind", raw: true },
			source: { sql: "cl.source", raw: true },
			lifecycle: { sql: "cl.id_lifecycle", lookup: "lifecycle" },
			manager: { sql: "cl.id_manager", lookup: "users" },
			country: { sql: "cl.country", raw: true },
		},
	},
};

/** Набори, доступні користувачу (can(slug, action)) */
const available = (can) => Object.keys(DATASETS).filter((k) => can(DATASETS[k].right, "view"));

/** Каталог для редактора: набори, показники, розрізи (ключі; підписи додає маршрут) */
function catalog(can) {
	return {
		datasets: available(can).map((k) => ({ key: k, measures: Object.entries(DATASETS[k].measures).map(([m, d]) => ({ key: m, type: d.type })), dims: [...Object.keys(DATASETS[k].dims), ...Object.keys(TIME)] })),
		charts: CHARTS,
		periods: PERIODS,
		widths: WIDTHS,
	};
}

/* ─── Період ─── */

const ymd = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

/** [from, to) — дати "YYYY-MM-DD"; попередній період тієї ж довжини — для порівняння */
function range(period, now = new Date()) {
	const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const add = (x, n) => new Date(x.getFullYear(), x.getMonth(), x.getDate() + n);
	let from;
	let to = add(d, 1);
	switch (period) {
		case "today":
			from = d;
			break;
		case "yesterday":
			from = add(d, -1);
			to = d;
			break;
		case "last_7":
			from = add(d, -6);
			break;
		case "last_90":
			from = add(d, -89);
			break;
		case "this_month":
			from = new Date(d.getFullYear(), d.getMonth(), 1);
			break;
		case "last_month":
			from = new Date(d.getFullYear(), d.getMonth() - 1, 1);
			to = new Date(d.getFullYear(), d.getMonth(), 1);
			break;
		case "this_quarter":
			from = new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1);
			break;
		case "this_year":
			from = new Date(d.getFullYear(), 0, 1);
			break;
		case "last_365":
			from = add(d, -364);
			break;
		default:
			from = add(d, -29);
	}
	const days = Math.round((to - from) / 86400000);
	return { from: ymd(from), to: ymd(to), prevFrom: ymd(add(from, -days)), prevTo: ymd(from), days };
}

/* ─── Віджет ─── */

/** Перевірка конфігурації віджета: лише відомі ключі; null — віджет недійсний */
function cleanWidget(w, can) {
	if (!w || typeof w !== "object") return null;
	const ds = pick(DATASETS, w.dataset);
	if (!ds || !can(ds.right, "view") || !pick(ds.measures, w.measure)) return null;
	const chart = CHARTS.includes(w.chart) ? w.chart : "kpi";
	const dim = chart === "kpi" ? null : pick(ds.dims, w.dim) || pick(TIME, w.dim) ? w.dim : "day";
	const filters = [];
	for (const f of Array.isArray(w.filters) ? w.filters.slice(0, 5) : []) {
		if (!f || !pick(ds.dims, f.dim)) continue;
		const values = (Array.isArray(f.values) ? f.values : String(f.values || "").split(","))
			.map((v) => String(v).trim().slice(0, 64))
			.filter(Boolean)
			.slice(0, 50);
		if (values.length) filters.push({ dim: f.dim, values });
	}
	return {
		id: String(w.id || Math.random().toString(36).slice(2, 10)).replace(/[^a-z0-9]/gi, "").slice(0, 16) || "w",
		title: String(w.title || "").trim().slice(0, 100),
		dataset: w.dataset,
		measure: w.measure,
		dim,
		chart,
		period: PERIODS.includes(w.period) ? w.period : "last_30",
		compare: chart === "kpi" && !!w.compare,
		filters,
		limit: Math.min(50, Math.max(3, parseInt(w.limit, 10) || 10)),
		w: WIDTHS.includes(Number(w.w)) ? Number(w.w) : chart === "kpi" ? 3 : 6,
	};
}

/** Значення віджета: { type, value, prev } для KPI або { type, rows: [{ k, label, v }] } */
async function data(w, user, can, idLang) {
	const ds = pick(DATASETS, w.dataset);
	const m = pick(ds.measures, w.measure);
	const r = range(w.period);
	const where = [ds.base];
	const params = [];
	if (ds.own && !can(ds.allRight, "view")) {
		where.push(ds.own);
		params.push(Number(user.userId || user.id));
	}
	for (const f of w.filters) {
		const d = pick(ds.dims, f.dim);
		where.push(d.bool ? `${d.sql} IN (?)` : `${d.sql} IN (?)`);
		params.push(d.bool ? f.values.map((v) => (v === "1" || v === "true" ? 1 : 0)) : f.values);
	}
	const run = async (from, to, dimSql) => {
		const sql = `SELECT ${dimSql ? dimSql + " AS k, " : ""}${m.sql} AS v FROM ${ds.table} WHERE ${where.join(" AND ")} AND ${ds.date} >= ? AND ${ds.date} < ?${dimSql ? ` GROUP BY k ORDER BY ${pick(TIME, w.dim) ? "k" : "v DESC"} LIMIT ${pick(TIME, w.dim) ? 400 : w.limit}` : ""}`;
		return (await pool.query(sql, [...params, from, to]))[0];
	};
	if (w.chart === "kpi") {
		const [cur] = await run(r.from, r.to);
		const prev = w.compare ? (await run(r.prevFrom, r.prevTo))[0] : null;
		return { type: m.type, value: cur && cur.v !== null ? Number(cur.v) : 0, prev: prev && prev.v !== null ? Number(prev.v) : w.compare ? 0 : null, range: r };
	}
	const timeDim = pick(TIME, w.dim);
	const rows = await run(r.from, r.to, timeDim ? timeDim(ds.date) : pick(ds.dims, w.dim).sql);
	let out = rows.map((x) => ({ k: x.k === null ? "" : String(x.k), v: x.v === null ? 0 : Number(x.v) }));
	if (w.dim === "day") {
		// Дні без даних — нулями, щоб лінія не перескакувала
		const map = new Map(out.map((x) => [x.k, x.v]));
		out = [];
		for (let d = new Date(r.from + "T00:00:00"); ymd(d) < r.to; d.setDate(d.getDate() + 1)) out.push({ k: ymd(d), v: map.get(ymd(d)) || 0 });
	}
	const dim = pick(ds.dims, w.dim);
	if (dim && dim.lookup) {
		const map = await LOOKUP[dim.lookup](idLang).catch(() => ({}));
		out.forEach((x) => (x.label = x.k === "" ? null : map[x.k] || "#" + x.k));
	}
	return { type: m.type, rows: out, raw: !!(dim && dim.raw), range: r };
}

/** Значення розрізу для фільтра віджета (останній рік, до 200) з підписами */
async function values(dataset, dimKey, user, can, idLang) {
	const ds = pick(DATASETS, dataset);
	const dim = ds && pick(ds.dims, dimKey);
	if (!ds || !dim || !can(ds.right, "view")) return [];
	const where = [ds.base, `${ds.date} > NOW() - INTERVAL 365 DAY`, `${dim.sql} IS NOT NULL`];
	const params = [];
	if (ds.own && !can(ds.allRight, "view")) {
		where.push(ds.own);
		params.push(Number(user.userId || user.id));
	}
	const [rows] = await pool.query(`SELECT ${dim.sql} AS k, COUNT(*) AS n FROM ${ds.table} WHERE ${where.join(" AND ")} GROUP BY k ORDER BY n DESC LIMIT 200`, params);
	const map = dim.lookup ? await LOOKUP[dim.lookup](idLang).catch(() => ({})) : {};
	return rows.map((r) => ({ id: String(r.k), name: dim.lookup ? map[String(r.k)] || "#" + r.k : null, raw: !!dim.raw }));
}

/* ─── Таблиця й право ─── */

let schemaReady = null;
function ready() {
	if (!schemaReady)
		schemaReady = ensureSchema().catch((e) => {
			schemaReady = null;
			throw e;
		});
	return schemaReady;
}
async function ensureSchema() {
	const C = "COLLATE utf8mb4_unicode_ci";
	await pool.query(`CREATE TABLE IF NOT EXISTS ${T.dash} (
	  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
	  \`name\` varchar(128) ${C} NOT NULL,
	  \`id_user\` int unsigned NOT NULL COMMENT 'автор',
	  \`shared\` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 — бачать усі з правом analytics.dashboards',
	  \`widgets\` json NOT NULL,
	  \`schedule\` json DEFAULT NULL COMMENT '{ freq: daily | weekly, hour, weekday, emails }',
	  \`last_sent_at\` datetime DEFAULT NULL,
	  \`sort\` int unsigned NOT NULL DEFAULT '0',
	  \`date_add\` datetime NOT NULL,
	  \`date_edit\` datetime NOT NULL,
	  PRIMARY KEY (\`id\`),
	  KEY \`idx_user\` (\`id_user\`,\`sort\`),
	  KEY \`idx_shared\` (\`shared\`)
	) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ${C}`);
	const PG = `\`${P}users_permissions_pages\``;
	let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (page) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'analytics'`);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 10)`, [SLUG, parent ? parent.id : null]);
	[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [SLUG]);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
	await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) SELECT g.id, ?, 1, 1, 1, 1 FROM \`${P}users_groups\` g WHERE g.id = 1`, [page.id]);
	try {
		require("../authorization/authorization").invalidatePermissions();
	} catch {
		// оновиться саме
	}
}

/* ─── Дашборди ─── */

const json = (v, d) => {
	if (v && typeof v === "object") return v;
	try {
		return v ? JSON.parse(v) : d;
	} catch {
		return d;
	}
};
const httpErr = (status, message) => Object.assign(new Error(message), { status });

async function list(idUser) {
	await ready();
	const [rows] = await pool.query(
		`SELECT d.id, d.name, d.id_user, d.shared, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS owner
		   FROM ${T.dash} d LEFT JOIN \`${P}users\` u ON u.id = d.id_user
		  WHERE d.id_user = ? OR d.shared = 1 ORDER BY d.id_user <> ?, d.sort, d.id`,
		[idUser, idUser]
	);
	return rows;
}

async function get(id, idUser) {
	await ready();
	const [[d]] = await pool.query(`SELECT * FROM ${T.dash} WHERE id = ? AND (id_user = ? OR shared = 1)`, [id, idUser]);
	if (!d) throw httpErr(404, "dashboards.e.not_found");
	return { ...d, widgets: json(d.widgets, []), schedule: json(d.schedule, null) };
}

function cleanSchedule(s) {
	if (!s || !["daily", "weekly"].includes(s.freq)) return null;
	const emails = String(s.emails || "")
		.split(/[,;\s]+/)
		.map((x) => x.trim())
		.filter((x) => isEmail(x))
		.slice(0, 20);
	if (!emails.length) throw httpErr(400, "dashboards.e.emails");
	return { freq: s.freq, hour: Math.min(23, Math.max(0, parseInt(s.hour, 10) || 9)), weekday: Math.min(7, Math.max(1, parseInt(s.weekday, 10) || 1)), emails: emails.join(", ") };
}

async function save(b, idUser, can) {
	await ready();
	const name = String(b.name || "").trim().slice(0, 128);
	if (!name) throw httpErr(400, "dashboards.e.name");
	const widgets = (Array.isArray(b.widgets) ? b.widgets : []).slice(0, MAX_WIDGETS).map((w) => cleanWidget(w, can)).filter(Boolean);
	const schedule = cleanSchedule(b.schedule);
	const row = [name, b.shared ? 1 : 0, JSON.stringify(widgets), schedule ? JSON.stringify(schedule) : null];
	const id = parseInt(b.id, 10) || 0;
	if (id) {
		const [r] = await pool.query(`UPDATE ${T.dash} SET name = ?, shared = ?, widgets = ?, schedule = ?, date_edit = NOW() WHERE id = ? AND id_user = ?`, [...row, id, idUser]);
		if (!r.affectedRows) throw httpErr(403, "dashboards.e.owner");
		return id;
	}
	const [r] = await pool.query(`INSERT INTO ${T.dash} (name, shared, widgets, schedule, id_user, date_add, date_edit) VALUES (?, ?, ?, ?, ?, NOW(), NOW())`, [...row, idUser]);
	return r.insertId;
}

async function remove(id, idUser) {
	await ready();
	const [r] = await pool.query(`DELETE FROM ${T.dash} WHERE id = ? AND id_user = ?`, [id, idUser]);
	if (!r.affectedRows) throw httpErr(403, "dashboards.e.owner");
}

/** Перший дашборд користувача — з готовим набором віджетів за його правами */
function template(can) {
	const has = (k) => available(can).includes(k);
	const w = [];
	if (has("orders"))
		w.push(
			{ dataset: "orders", measure: "revenue", chart: "kpi", period: "this_month", compare: true, w: 3 },
			{ dataset: "orders", measure: "count", chart: "kpi", period: "this_month", compare: true, w: 3 },
			{ dataset: "orders", measure: "avg_check", chart: "kpi", period: "this_month", compare: true, w: 3 },
			{ dataset: "orders", measure: "revenue", dim: "day", chart: "line", period: "last_30", w: 8 },
			{ dataset: "orders", measure: "count", dim: "status", chart: "pie", period: "last_30", w: 4 }
		);
	if (has("leads")) w.push({ dataset: "leads", measure: "count", chart: "kpi", period: "this_month", compare: true, w: 3 }, { dataset: "leads", measure: "count", dim: "source", chart: "hbar", period: "last_30", w: 6 });
	if (has("conversations")) w.push({ dataset: "conversations", measure: "first_reply", chart: "kpi", period: "last_7", compare: true, w: 3 }, { dataset: "conversations", measure: "count", dim: "channel", chart: "bar", period: "last_30", w: 6 });
	return w.map((x) => cleanWidget(x, can)).filter(Boolean);
}

/* ─── Розсилка ─── */

/** Ведучий процес, раз на 5 хв: дашборди з розкладом, у яких настав час (година, для weekly — день тижня), раз на день */
/** Рядок листа: назва віджета, значення, попередній період (мова системи) */
function mailLine(w, r) {
	const label = w.title || tSys("dashboards.m." + w.dataset + "." + w.measure);
	const n = (v) => {
		const x = Number(v) || 0;
		const s = x.toLocaleString(LOCALE, { maximumFractionDigits: r.type === "number" && x % 1 === 0 ? 0 : 1 });
		return r.type === "percent" ? s + "%" : r.type === "minutes" ? s + " " + tSys("dashboards.unit.min") : s;
	};
	return label + " (" + tSys("dashboards.period." + w.period) + "): " + n(r.value) + (r.prev !== null && r.prev !== undefined ? " · " + tSys("dashboards.vs_prev") + " " + n(r.prev) : "");
}

async function sendDue() {
	await ready();
	const now = new Date();
	const dow = now.getDay() === 0 ? 7 : now.getDay();
	const [rows] = await pool.query(`SELECT d.*, u.id AS uid FROM ${T.dash} d JOIN \`${P}users\` u ON u.id = d.id_user AND u.active = 1 WHERE d.schedule IS NOT NULL AND (d.last_sent_at IS NULL OR d.last_sent_at < CURDATE())`);
	for (const d of rows) {
		const s = json(d.schedule, null);
		if (!s || now.getHours() !== Number(s.hour) || (s.freq === "weekly" && Number(s.weekday) !== dow)) continue;
		const [u] = await pool.query(`UPDATE ${T.dash} SET last_sent_at = NOW() WHERE id = ? AND (last_sent_at IS NULL OR last_sent_at < CURDATE())`, [d.id]);
		if (!u.affectedRows) continue;
		try {
			// Права автора — ті самі, що на сторінці
			const perms = await require("../authorization/authorization").permissionsFor(d.uid);
			const can = (slug, a = "view") => !!(perms[slug] && perms[slug][a]);
			const lines = [];
			for (const w of json(d.widgets, []).map((x) => cleanWidget(x, can)).filter(Boolean)) {
				if (w.chart !== "kpi") continue;
				const r = await data(w, { userId: d.uid }, can, 1);
				lines.push(mailLine(w, r));
			}
			if (lines.length) await require("../mail/mail").sendSystemEmail(s.emails, d.name, lines, `/analytics/dashboards/?id=${d.id}`);
		} catch (e) {
			logging.error({ module: "dashboards", dashboard: d.id, err: e }, "scheduled dashboard failed");
		}
	}
}

setImmediate(() => ready().catch((e) => logging.error({ module: "dashboards", err: e }, "dashboards schema")));

module.exports = { SLUG, DATASETS, CHARTS, PERIODS, catalog, cleanWidget, data, values, list, get, save, remove, template, sendDue, range };