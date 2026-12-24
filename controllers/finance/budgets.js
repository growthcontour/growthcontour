"use strict";

/**
 * Бюджети організацій (Фінанси → Бюджети).
 *
 * Бюджет — рік × вид × організація, за потреби — один відділ або проєкт, у валюті:
 *   cashflow  — рух коштів: надходження й витрати за статтями, залишок на початок → залишки по місяцях і касові розриви;
 *   pl        — доходи і витрати: виручка, собівартість, витрати, амортизація, відсотки, податки → EBITDA, EBIT, чистий прибуток;
 *   sales     — продажі за категоріями, брендами, менеджерами, каналами або сайтами: сума і кількість;
 *   purchases — закупівлі за постачальниками або категоріями: сума і кількість;
 *   payroll   — фонд оплати праці за відділами: нарахування, внески роботодавця, чисельність;
 *   capex     — капітальні витрати за видами необоротних активів або відділами.
 * Сценарії: base (за ним контролюються витрати), optimistic, pessimistic.
 *
 * Версії: чернетка → (маршрут погодження типу "budget", якщо він є) → затверджено. Затверджений бюджет не змінюється:
 * зміни — нова версія, і після її затвердження попередня стає архівною. Чинна завжди одна на ланцюжок
 * (вид, розріз, організація, відділ, проєкт, рік, валюта, сценарій) — це гарантує UNIQUE active_key.
 *
 * План-факт: факт — budget-facts.js; очікування року — факт завершених місяців плюс план решти.
 * Зведений бюджет (summary) — сума чинних бюджетів організацій; внутрішньогрупові обороти можна не враховувати у факті.
 *
 *   <prefix>budgets       — бюджети і версії
 *   <prefix>budgets_lines — рядки: розділ + посилання, 12 сум і 12 кількостей
 * Попередній бюджет руху коштів (<prefix>cashflow_budgets) переноситься один раз: кожна організація × рік × валюта —
 * затверджений базовий бюджет, версія 1.
 *
 * Право finance.budgets: view — перегляд; add — створення й копіювання; edit — зміна чернеток і затвердження; delete — видалення чернеток.
 * Вид потребує ще й права на свої дані (KIND_PERM): бюджет ФОП — hr.payroll, доходів і витрат — finance.pl тощо.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const F = require("./budget-facts");

const P = config.get("configDatabase").prefix;
const T = { b: `\`${P}budgets\``, l: `\`${P}budgets_lines\``, old: `\`${P}cashflow_budgets\``, org: `\`${P}organizations\``, it: `\`${P}money_cashflow_items\``, dep: `\`${P}company_departments\``, prj: `\`${P}projects\``, u: `\`${P}users\``, set: `\`${P}finance_settings\`` };
const { D } = money;
const TYPE = "budget";
const PAGE = { slug: "finance.budgets", parent: "finance", sort: 4, names: { en: "Budgets", uk: "Бюджети", de: "Budgets", es: "Presupuestos", fr: "Budgets", it: "Budget", pl: "Budżety", nl: "Budgetten", pt: "Orçamentos", ja: "予算", ko: "예산", zh: "预算" } };
const SCENARIOS = ["base", "optimistic", "pessimistic"];
const STATUSES = ["draft", "approved", "archived"];
const MONTHS = Array.from({ length: 12 }, (_, i) => i);
/** sections: [код, qty — є кількість; count — лише кількість]; dims — розрізи рядків; scope — на що можна звузити бюджет */
const KINDS = {
	cashflow: { sections: [["in"], ["out"]], dims: [], scope: ["department", "project"] },
	pl: { sections: [["revenue"], ["cogs"], ["fees"], ["expense"], ["income"], ["depreciation"], ["interest"], ["taxes"]], dims: [], scope: ["department", "project"] },
	sales: { sections: [["sales", "qty"]], dims: ["category", "brand", "manager", "channel", "site"], scope: ["department"] },
	purchases: { sections: [["purchase", "qty"]], dims: ["supplier", "category"], scope: [] },
	payroll: { sections: [["accrual"], ["charge"], ["headcount", "count"]], dims: [], scope: ["department"] },
	capex: { sections: [["asset", "qty"]], dims: ["asset_kind", "department"], scope: ["department"] },
};
const KIND_PERM = { pl: "finance.pl", purchases: "products.cost", payroll: "hr.payroll", capex: "accounting.assets" };
// Розділи з одним рядком без посилання
const SINGLE = ["revenue", "cogs", "fees", "income", "depreciation", "interest", "taxes"];
// Розділи, де більше — краще; решта — витрати
const GOOD = ["in", "revenue", "income", "sales"];
const ASSET_KINDS = ["tangible", "intangible", "low_value"];

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const isCur = (c) => /^[A-Z]{3}$/.test(String(c || ""));
const today = () => require("./settlements").today();
const auth = () => require("../authorization/authorization");
const approvals = () => require("../approvals/approvals");
const str = (v) => (v === null || v === undefined ? null : String(v));

/* ═══ Схема, право, перенесення ═══ */
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			// Право платіжного календаря створюється раніше: з нього копіюються права на бюджети
			await require("./calendar").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.b} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(12) NOT NULL COMMENT 'cashflow, pl, sales, purchases, payroll, capex',
			  dim VARCHAR(12) NOT NULL DEFAULT '' COMMENT 'Розріз рядків',
			  id_department INT UNSIGNED NULL,
			  id_project INT UNSIGNED NULL,
			  year SMALLINT UNSIGNED NOT NULL,
			  currency CHAR(3) NOT NULL,
			  scenario VARCHAR(12) NOT NULL DEFAULT 'base',
			  version_no SMALLINT UNSIGNED NOT NULL DEFAULT 1,
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, approved, archived',
			  active_key VARCHAR(120) NULL COMMENT 'Ланцюжок версій: лише в затвердженого',
			  name VARCHAR(191) NOT NULL,
			  opening DECIMAL(18,4) NULL COMMENT 'Рух коштів: залишок на початок року; NULL — фактичний',
			  note VARCHAR(1000) NULL,
			  version INT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Захист від одночасної зміни',
			  id_user INT UNSIGNED NULL,
			  id_user_approved INT UNSIGNED NULL,
			  date_approved DATETIME NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_active (active_key),
			  KEY idx_list (id_organization, year, kind, status)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Бюджети організацій'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.l} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_budget INT UNSIGNED NOT NULL,
			  section VARCHAR(12) NOT NULL,
			  ref VARCHAR(64) NOT NULL DEFAULT '' COMMENT 'Стаття, категорія, відділ…; порожньо — без уточнення',
			  ${MONTHS.map((i) => `a${i + 1} DECIMAL(18,4) NOT NULL DEFAULT 0,`).join("\n			  ")}
			  ${MONTHS.map((i) => `q${i + 1} DECIMAL(15,3) NOT NULL DEFAULT 0,`).join("\n			  ")}
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_line (id_budget, section, ref),
			  CONSTRAINT \`${P}fk_budget_line\` FOREIGN KEY (id_budget) REFERENCES ${T.b} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Бюджети: рядки'`);
			await ensurePage();
			await moveOld();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}
/** Нова сторінка прав; хто мав платіжний календар, де бюджет був раніше, має ті самі права на бюджети */
async function ensurePage() {
	const PG = `\`${P}users_permissions_pages\``;
	const [[have]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.slug]);
	if (have) return;
	const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.parent]);
	await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [PAGE.slug, parent ? parent.id : null, PAGE.sort]);
	const [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE.slug]);
	if (!page) return;
	const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
	for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE.names[l.iso] || PAGE.names.en]);
	const G = `\`${P}users_groups_permissions\``;
	await pool.query(`INSERT IGNORE INTO ${G} (id_group, id_page, can_view, can_add, can_edit, can_delete) SELECT g.id_group, ?, g.can_view, g.can_edit, g.can_edit, g.can_edit FROM ${G} g JOIN ${PG} p ON p.id = g.id_page AND p.slug = 'finance.calendar'`, [page.id]);
	await pool.query(`INSERT IGNORE INTO ${G} (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
	try {
		auth().invalidatePermissions();
	} catch (e) {}
}
/** Клітинки попередньої таблиці → рядки бюджетів (без бази) */
function groupOld(rows) {
	const out = new Map();
	for (const r of rows) {
		const y = Number(String(r.period).slice(0, 4));
		const k = `${r.id_organization}:${y}:${r.currency}`;
		if (!out.has(k)) out.set(k, { id_organization: Number(r.id_organization), year: y, currency: r.currency, lines: new Map() });
		const lines = out.get(k).lines;
		const lk = `${r.direction}|${r.id_cashflow_item}`;
		if (!lines.has(lk)) lines.set(lk, { section: r.direction, ref: String(r.id_cashflow_item), a: F.zero(), q: F.zeroQ() });
		const m = Number(String(r.period).slice(5, 7)) - 1;
		lines.get(lk).a[m] = lines.get(lk).a[m].plus(r.amount);
	}
	return [...out.values()].map((g) => ({ ...g, lines: [...g.lines.values()] }));
}
async function moveOld() {
	const [[t]] = await pool.query(`SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [`${P}cashflow_budgets`]);
	if (!Number(t.n)) return;
	const [[done]] = await pool.query(`SELECT setting_key FROM ${T.set} WHERE setting_key = 'budgets_moved'`);
	if (done) return;
	await tx(async (conn) => {
		// Кілька процесів стартують разом: переносить той, хто записав позначку
		const [mark] = await conn.query(`INSERT IGNORE INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('budgets_moved', '{"done":true}', NULL, NOW())`);
		if (!mark.affectedRows) return;
		const [rows] = await conn.query(`SELECT id_organization, DATE_FORMAT(period, '%Y-%m-%d') AS period, id_cashflow_item, direction, currency, amount FROM ${T.old}`);
		const name = await text("budgets.kind.cashflow");
		for (const g of groupOld(rows)) {
			const row = { id_organization: g.id_organization, kind: "cashflow", dim: "", id_department: null, id_project: null, year: g.year, currency: g.currency, scenario: "base" };
			const [r] = await conn.query(`INSERT INTO ${T.b} SET ?, date_approved = NOW(), date_add = NOW(), date_edit = NOW()`, [{ ...row, version_no: 1, status: "approved", active_key: chainKey(row), name: `${name} ${g.year}` }]);
			await writeLines(conn, r.insertId, g.lines);
		}
	});
	logging.info({ module: "budgets" }, "cash flow budgets moved");
}
const text = async (phrase, vars) => require("../../config/i18n/i18n").__({ phrase, locale: process.env.APP_LOCALE || "uk" }, vars || {});

async function tx(fn) {
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const r = await fn(conn);
		await conn.commit();
		return r;
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

/* ═══ Доступ ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null);
function assertOrg(req, id) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(id))) throw httpErr(403, "budgets.e.forbidden");
}
const canKind = (req, kind) => !KIND_PERM[kind] || auth().hasPermission(req, KIND_PERM[kind], "view");
const kindsFor = (req) => Object.keys(KINDS).filter((k) => canKind(req, k));
function assertKind(req, kind) {
	if (!KINDS[kind]) throw httpErr(400, "budgets.e.kind");
	if (!canKind(req, kind)) throw httpErr(403, "budgets.e.kind_right");
}
const chainKey = (b) => [b.kind, b.dim || "-", b.id_organization, b.id_department || 0, b.id_project || 0, b.year, b.currency, b.scenario].join(":");
async function rowOf(req, id, q = pool, lock = false) {
	const [[b]] = await q.query(`SELECT * FROM ${T.b} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!b) throw httpErr(404, "budgets.e.not_found");
	assertOrg(req, b.id_organization);
	assertKind(req, b.kind);
	return b;
}

/* ═══ Рядки ═══ */
const lineRow = (r) => ({ section: r.section, ref: r.ref, a: MONTHS.map((i) => D(r[`a${i + 1}`])), q: MONTHS.map((i) => Number(r[`q${i + 1}`])) });
async function linesOf(ids, q = pool) {
	if (!ids.length) return [];
	return (await q.query(`SELECT * FROM ${T.l} WHERE id_budget IN (?) ORDER BY id`, [ids]))[0];
}
const isEmpty = (l) => l.a.every((v) => v.isZero()) && l.q.every((v) => !v);
async function writeLines(q, id, lines) {
	const rows = lines.filter((l) => !isEmpty(l)).map((l) => [id, l.section, l.ref, ...l.a.map((v) => v.toFixed(4)), ...l.q.map((v) => Number(v).toFixed(3))]);
	for (let i = 0; i < rows.length; i += 500) await q.query(`INSERT INTO ${T.l} (id_budget, section, ref, ${MONTHS.map((i2) => `a${i2 + 1}`).join(", ")}, ${MONTHS.map((i2) => `q${i2 + 1}`).join(", ")}) VALUES ?`, [rows.slice(i, i + 500)]);
}
/** Рядки з форми: суми невід'ємні, крім собівартості й виручки (сторно) — теж невід'ємні; посилання — лише там, де воно є */
function cleanLines(kind, list, dp) {
	const sections = new Map(KINDS[kind].sections.map(([k, mode]) => [k, mode || ""]));
	const seen = new Set();
	const num = (v, digits) => {
		const s = String(v === null || v === undefined ? "" : v).trim().replace(/[\s\u00a0]/g, "").replace(",", ".");
		if (!s) return D(0);
		if (!money.isNumeric(s) || D(s).sign() < 0 || D(s).gt("99999999999999")) throw httpErr(400, "budgets.e.amount");
		return D(s).round(digits);
	};
	return (Array.isArray(list) ? list : []).map((l) => {
		const section = String(l.section || "");
		if (!sections.has(section)) throw httpErr(400, "budgets.e.section");
		const ref = SINGLE.includes(section) ? "" : String(l.ref === null || l.ref === undefined ? "" : l.ref).trim().slice(0, 64);
		const key = `${section}|${ref}`;
		if (seen.has(key)) throw httpErr(400, "budgets.e.duplicate");
		seen.add(key);
		const mode = sections.get(section);
		return { section, ref, a: MONTHS.map((i) => (mode === "count" ? D(0) : num((l.a || [])[i], dp))), q: MONTHS.map((i) => (mode ? Number(num((l.q || [])[i], 3).toString()) : 0)) };
	});
}

/** Назви посилань: Map("розділ|посилання" → назва). Порожнє посилання — "не вказано" */
async function refNames(kind, dim, keys, idLang) {
	const out = new Map();
	const by = (test) => [...new Set(keys.filter((k) => test(k.split("|")[0])).map((k) => k.slice(k.indexOf("|") + 1)).filter(Boolean))];
	const load = async (sql, refs, test, params = []) => {
		const ids = refs.filter((r) => /^\d+$/.test(r)).map(Number);
		if (!ids.length) return;
		const [rows] = await pool.query(sql, [...params, ids]);
		const names = new Map(rows.map((r) => [String(r.id), r.name]));
		for (const k of keys) if (test(k.split("|")[0]) && names.has(k.slice(k.indexOf("|") + 1))) out.set(k, names.get(k.slice(k.indexOf("|") + 1)));
	};
	const any = () => true;
	if (kind === "cashflow" || kind === "pl") {
		const test = (s) => ["in", "out", "expense"].includes(s);
		await load(`SELECT id, name FROM ${T.it} WHERE id IN (?)`, by(test), test);
	} else if (kind === "payroll" || dim === "department") await load(`SELECT id, name FROM ${T.dep} WHERE id IN (?)`, by(any), any);
	else if (dim === "category") await load(`SELECT c.id, COALESCE((SELECT NULLIF(d.name, '') FROM \`${P}products_categories_description\` d WHERE d.id_category = c.id AND d.id_lang = ?), (SELECT d2.name FROM \`${P}products_categories_description\` d2 WHERE d2.id_category = c.id ORDER BY d2.id_lang LIMIT 1)) AS name FROM \`${P}products_categories\` c WHERE c.id IN (?)`, by(any), any, [idLang]);
	else if (dim === "brand") await load(`SELECT b.id, COALESCE((SELECT NULLIF(d.name, '') FROM \`${P}products_brands_description\` d WHERE d.id_brand = b.id AND d.id_lang = ?), b.code) AS name FROM \`${P}products_brands\` b WHERE b.id IN (?)`, by(any), any, [idLang]);
	else if (dim === "manager") await load(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${T.u} WHERE id IN (?)`, by(any), any);
	else if (dim === "site") await load(`SELECT id, name FROM \`${P}settings_integrations\` WHERE id IN (?)`, by(any), any);
	else if (dim === "supplier") await load(`SELECT id, name FROM \`${P}products_suppliers\` WHERE id IN (?)`, by(any), any);
	return out;
}
/** Варіанти для нового рядка: [{ ref, name }] за пошуком */
async function refs(req, b) {
	await ready();
	assertKind(req, b.kind);
	const q = `%${String(b.q || "").trim().slice(0, 64).replace(/[%_\\]/g, "\\$&")}%`;
	const lang = (req.user && req.user.id_lang) || 1;
	const sql = {
		department: [`SELECT id, name FROM ${T.dep} WHERE status = 1 AND name LIKE ? ORDER BY sort_order, name LIMIT 100`, [q]],
		category: [`SELECT c.id, d.name FROM \`${P}products_categories\` c JOIN \`${P}products_categories_description\` d ON d.id_category = c.id AND d.id_lang = ? WHERE c.deleted_at IS NULL AND d.name LIKE ? ORDER BY d.name LIMIT 100`, [lang, q]],
		brand: [`SELECT b.id, COALESCE(NULLIF(d.name, ''), b.code) AS name FROM \`${P}products_brands\` b LEFT JOIN \`${P}products_brands_description\` d ON d.id_brand = b.id AND d.id_lang = ? WHERE COALESCE(NULLIF(d.name, ''), b.code) LIKE ? ORDER BY name LIMIT 100`, [lang, q]],
		manager: [`SELECT id, TRIM(CONCAT_WS(' ', first_name, last_name)) AS name FROM ${T.u} WHERE active = 1 AND CONCAT_WS(' ', first_name, last_name) LIKE ? ORDER BY first_name, last_name LIMIT 100`, [q]],
		site: [`SELECT id, name FROM \`${P}settings_integrations\` WHERE name LIKE ? ORDER BY name LIMIT 100`, [q]],
		supplier: [`SELECT id, name FROM \`${P}products_suppliers\` WHERE deleted_at IS NULL AND name LIKE ? ORDER BY name LIMIT 100`, [q]],
		channel: [`SELECT DISTINCT source_channel AS id, source_channel AS name FROM \`${P}orders\` WHERE source_channel IS NOT NULL AND source_channel <> '' AND source_channel LIKE ? ORDER BY source_channel LIMIT 100`, [q]],
	}[b.kind === "payroll" ? "department" : b.dim];
	if (b.kind === "capex" && b.dim === "asset_kind") return { rows: ASSET_KINDS.map((k) => ({ ref: k, name: req.__(`budgets.asset.${k}`) })) };
	if (!sql) return { rows: [] };
	return { rows: (await pool.query(...sql))[0].map((r) => ({ ref: String(r.id), name: r.name || `#${r.id}` })) };
}

/* ═══ Розрахунки без бази ═══ */
const addA = (x, y) => x.map((v, i) => v.plus(y[i]));
const subA = (x, y) => x.map((v, i) => v.minus(y[i]));
const sumA = (x) => x.reduce((s, v) => s.plus(v), D(0));
/** Рядки кількох бюджетів → Map("розділ|посилання" → { a, q }) */
function mergeLines(rows) {
	const map = new Map();
	for (const r of rows) {
		const k = `${r.section}|${r.ref}`;
		const cur = map.get(k);
		map.set(k, cur ? { a: addA(cur.a, r.a), q: cur.q.map((v, i) => v + r.q[i]) } : { a: r.a, q: r.q });
	}
	return map;
}
/** Очікування року: факт завершених місяців, план решти. closed — скільки місяців завершено */
const expected = (plan, fact, closed) => MONTHS.map((i) => (i < closed ? fact[i] : plan[i]));
/** Скільки місяців року завершено на день today */
function closedMonths(year, day) {
	const y = Number(day.slice(0, 4));
	return year < y ? 12 : year > y ? 0 : Number(day.slice(5, 7)) - 1;
}
const totalsOf = (map, sections) => Object.fromEntries(sections.map((s) => [s, [...map].filter(([k]) => k.startsWith(`${s}|`)).reduce((t, [, v]) => addA(t, v.a), F.zero())]));
/** Показники: [{ key, a: [12 Dec], pct? }] — для доходів і витрат та руху коштів */
function metricsOf(kind, map, opening) {
	const t = totalsOf(map, KINDS[kind].sections.map(([s]) => s));
	if (kind === "cashflow") {
		const net = subA(t.in, t.out);
		let bal = D(opening || 0);
		const closing = net.map((v) => (bal = bal.plus(v)));
		return [{ key: "flow", a: net }, { key: "closing", a: closing, balance: true }];
	}
	if (kind === "pl") {
		const gross = subA(t.revenue, t.cogs);
		const ebitda = addA(subA(subA(gross, t.fees), t.expense), t.income);
		const ebit = subA(ebitda, t.depreciation);
		const ebt = subA(ebit, t.interest);
		const net = subA(ebt, t.taxes);
		const of = (key, a) => [{ key, a }, { key: `${key}_pct`, a, base: t.revenue, pct: true }];
		return [...of("gross", gross), ...of("ebitda", ebitda), { key: "ebit", a: ebit }, { key: "ebt", a: ebt }, ...of("net", net)];
	}
	if (kind === "payroll") return [{ key: "total", a: addA(t.accrual, t.charge) }];
	return [];
}
/** Коефіцієнт росту у відсотках: доходи — pctIn, витрати — pctOut */
function grow(section, a, pctIn, pctOut, dp) {
	const k = D(100).plus(GOOD.includes(section) ? pctIn : pctOut).div(100, 6);
	return a.map((v) => (v.sign() < 0 ? D(0) : v.times(k).round(dp)));
}

/* ═══ Список ═══ */
const SELECT = `SELECT b.*, o.name_short AS organization, d.name AS department, p.name AS project, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author, NULLIF(TRIM(CONCAT_WS(' ', a.first_name, a.last_name)), '') AS approver
	   FROM ${T.b} b JOIN ${T.org} o ON o.id = b.id_organization LEFT JOIN ${T.dep} d ON d.id = b.id_department LEFT JOIN ${T.prj} p ON p.id = b.id_project LEFT JOIN ${T.u} u ON u.id = b.id_user LEFT JOIN ${T.u} a ON a.id = b.id_user_approved`;
const headOf = (b) => ({
	id: Number(b.id), id_organization: Number(b.id_organization), organization: b.organization, kind: b.kind, dim: b.dim, id_department: b.id_department ? Number(b.id_department) : null, department: b.department || "", id_project: b.id_project ? Number(b.id_project) : null, project: b.project || "",
	year: Number(b.year), currency: b.currency, scenario: b.scenario, version_no: Number(b.version_no), status: b.status, name: b.name, opening: b.opening === null ? null : D(b.opening).toFixed(money.decimalsOf(b.currency)), note: b.note || "", version: Number(b.version), author: b.author || "", approver: b.approver || "", date_approved: b.date_approved, date_edit: b.date_edit,
});
async function list(req, f = {}) {
	await ready();
	const kinds = kindsFor(req);
	const where = ["b.kind IN (?)"];
	const params = [f.kind && kinds.includes(f.kind) ? [f.kind] : kinds.length ? kinds : [""]];
	const allow = allowedOf(req);
	if (allow) (where.push("b.id_organization IN (?)"), params.push(allow.length ? allow : [0]));
	if (Number(f.id_organization)) (where.push("b.id_organization = ?"), params.push(Number(f.id_organization)));
	if (Number(f.year)) (where.push("b.year = ?"), params.push(Number(f.year)));
	if (SCENARIOS.includes(f.scenario)) (where.push("b.scenario = ?"), params.push(f.scenario));
	if (!f.archived) where.push("b.status <> 'archived'");
	const [rows] = await pool.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY b.year DESC, o.name_short, b.kind, b.scenario, b.version_no DESC LIMIT 500`, params);
	const lines = await linesOf(rows.map((r) => r.id));
	const sum = new Map();
	for (const l of lines) {
		const t = sumA(lineRow(l).a);
		const x = sum.get(Number(l.id_budget)) || { in: D(0), out: D(0) };
		GOOD.includes(l.section) ? (x.in = x.in.plus(t)) : (x.out = x.out.plus(t));
		sum.set(Number(l.id_budget), x);
	}
	return { rows: rows.map((r) => ({ ...headOf(r), income: (sum.get(Number(r.id)) || { in: D(0) }).in.toFixed(2), expense: (sum.get(Number(r.id)) || { out: D(0) }).out.toFixed(2) })) };
}

/* ═══ План-факт ═══ */
/** Залишки рахунків організацій у валюті на початок року */
async function openingFact(orgs, currency, year) {
	if (!orgs.length) return D(0);
	const [acc] = await pool.query(`SELECT id FROM \`${P}money_accounts\` WHERE type <> 'imprest' AND currency = ? AND id_organization IN (?)`, [currency, orgs]);
	const bal = await require("./money").balances(acc.map((a) => Number(a.id)), `${year - 1}-12-31`);
	return [...bal.values()].reduce((s, v) => s.plus(v), D(0));
}
/**
 * Таблиця для сторінки, звіту й порівняння. plans: [Map рядків] — перший основний, другий — для порівняння (або null).
 * Рядки з планом, фактом або доступні для введення (withAll — чернетка: усі статті).
 */
async function table(req, { kind, dim, year, currency, orgs, id_department, id_project, plan, other, opening, otherOpening, external, withAll, withFact }) {
	const dp = money.decimalsOf(currency);
	const fact = withFact ? await F.facts({ kind, dim, orgs, year, currency, id_department, id_project, external }) : { map: new Map(), warn: { no_rate: 0, no_cost: 0 } };
	const keys = new Set([...plan.keys(), ...(other ? other.keys() : []), ...fact.map.keys()]);
	if (["cashflow", "pl"].includes(kind)) {
		const [items] = await pool.query(`SELECT id, code, direction, active FROM ${T.it} WHERE code <> 'transfer' ORDER BY sort_order, name`);
		const modes = kind === "pl" ? new Map((await require("./pl").itemModes()).map((i) => [i.id, i])) : null;
		if (withAll)
			for (const it of items.filter((x) => x.active)) {
				if (kind === "cashflow") {
					if (it.direction !== "out") keys.add(`in|${it.id}`);
					if (it.direction !== "in") keys.add(`out|${it.id}`);
				} else {
					const m = modes.get(Number(it.id));
					if (it.direction !== "in" && m && m.effective === "include" && !["taxes", "tax_income", "tax_simplified", "interest"].includes(it.code)) keys.add(`expense|${it.id}`);
				}
			}
		if (kind === "pl") SINGLE.forEach((s) => keys.add(`${s}|`));
	}
	if (withAll && kind === "capex" && dim === "asset_kind") ASSET_KINDS.forEach((k) => keys.add(`asset|${k}`));
	const names = await refNames(kind, dim, [...keys], (req.user && req.user.id_lang) || 1);
	const closed = closedMonths(year, today());
	const nameOf = (k) => {
		const [s, r] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
		if (SINGLE.includes(s)) return req.__(`budgets.section.${s}`);
		if (!r) return req.__("budgets.no_ref");
		if (dim === "asset_kind") return req.__(`budgets.asset.${r}`);
		return names.get(k) || (dim === "channel" ? r : `#${r}`);
	};
	const get = (m, k) => (m && m.get(k)) || { a: F.zero(), q: F.zeroQ() };
	const fx = (a) => a.map((v) => v.toFixed(dp));
	const groups = KINDS[kind].sections.map(([section, mode]) => {
		const rows = [...keys]
			.filter((k) => k.startsWith(`${section}|`))
			.map((k) => {
				const [p, o, x] = [get(plan, k), get(other, k), get(fact.map, k)];
				return { ref: k.slice(section.length + 1), name: nameOf(k), planned: plan.has(k), plan: fx(p.a), fact: fx(x.a), other: other ? fx(o.a) : null, expected: fx(expected(p.a, x.a, closed)), ...(mode ? { plan_q: p.q, fact_q: x.q, other_q: other ? o.q : null } : {}), _t: sumA(p.a).plus(sumA(x.a)) };
			});
		// Статті — у порядку довідника, решта — за сумою
		if (!["cashflow", "pl"].includes(kind)) rows.sort((a, b) => b._t.cmp(a._t) || a.name.localeCompare(b.name));
		const t = (m) => totalsOf(m, [section])[section];
		const tq = (m) => [...m].filter(([k]) => k.startsWith(`${section}|`)).reduce((s, [, v]) => s.map((x, i) => x + v.q[i]), F.zeroQ());
		const tp = t(plan);
		const tf = t(fact.map);
		return { section, mode: mode || "", good: GOOD.includes(section), single: SINGLE.includes(section), rows: rows.map(({ _t, ...r }) => r), total: { plan: fx(tp), fact: fx(tf), other: other ? fx(t(other)) : null, expected: fx(expected(tp, tf, closed)), ...(mode ? { plan_q: tq(plan), fact_q: tq(fact.map), other_q: other ? tq(other) : null } : {}) } };
	});
	const factOpening = kind === "cashflow" && withFact ? await openingFact(orgs, currency, year) : D(0);
	const planOpening = opening === null || opening === undefined ? factOpening : D(opening);
	// Очікування: ті самі показники від змішаних рядків
	const exp = new Map([...keys].map((k) => [k, { a: expected(get(plan, k).a, get(fact.map, k).a, closed), q: F.zeroQ() }]));
	const [mp, mf, mo, me2] = [metricsOf(kind, plan, planOpening), metricsOf(kind, fact.map, factOpening), other ? metricsOf(kind, other, otherOpening === null || otherOpening === undefined ? factOpening : otherOpening) : null, metricsOf(kind, exp, factOpening)];
	const pct = (a, base) => (base.isZero() ? null : Number(a.times(100).div(base, 2).toString()));
	const show = (m) => (m.pct ? { v: m.a.map((x, i) => pct(x, m.base[i])), total: pct(sumA(m.a), sumA(m.base)) } : { v: fx(m.a), total: (m.balance ? m.a[11] : sumA(m.a)).toFixed(dp) });
	const metrics = mp.map((m, i) => ({ key: m.key, pct: !!m.pct, balance: !!m.balance, plan: show(m), fact: show(mf[i]), other: mo ? show(mo[i]) : null, expected: show(me2[i]) }));
	const gap = kind === "cashflow" ? MONTHS.filter((i) => metricsOf(kind, plan, planOpening)[1].a[i].sign() < 0).map((i) => i + 1) : [];
	return { kind, dim, year, currency, dp, closed, groups, metrics, gap, opening_fact: factOpening.toFixed(dp), warn: fact.warn };
}
/** Картка. f: { fact, compare: id іншого бюджету, external } */
async function get(req, id, f = {}) {
	await ready();
	await rowOf(req, id);
	const [[b]] = await pool.query(`${SELECT} WHERE b.id = ?`, [Number(id)]);
	const plan = mergeLines((await linesOf([b.id])).map(lineRow));
	let other = null;
	let o = null;
	if (Number(f.compare)) {
		o = await rowOf(req, f.compare);
		if (o.kind !== b.kind || o.dim !== b.dim || o.currency !== b.currency) throw httpErr(400, "budgets.e.compare");
		other = mergeLines((await linesOf([o.id])).map(lineRow));
	}
	const t = await table(req, { kind: b.kind, dim: b.dim, year: Number(b.year), currency: b.currency, orgs: [Number(b.id_organization)], id_department: b.id_department ? Number(b.id_department) : null, id_project: b.id_project ? Number(b.id_project) : null, plan, other, opening: b.opening, otherOpening: o ? o.opening : null, external: !!f.external, withAll: b.status === "draft", withFact: f.fact !== false });
	// З чим можна порівняти: інші версії, сценарії й роки того самого виду
	const [near] = await pool.query(
		`SELECT id, name, year, scenario, version_no, status FROM ${T.b} WHERE id <> ? AND kind = ? AND dim = ? AND currency = ? AND id_organization = ? AND id_department <=> ? AND id_project <=> ? ORDER BY year DESC, scenario, version_no DESC LIMIT 100`,
		[b.id, b.kind, b.dim, b.currency, b.id_organization, b.id_department, b.id_project]
	);
	return { budget: headOf(b), table: t, compare: near.map((n) => ({ id: Number(n.id), name: n.name, year: Number(n.year), scenario: n.scenario, version_no: Number(n.version_no), status: n.status })) };
}
/** Чинні бюджети: q { kind, dim?, year, currency, scenario, orgs | null, id_department, id_project } */
async function activeRows(q) {
	const where = ["status = 'approved'", "kind = ?", "year = ?", "scenario = ?", "id_department <=> ?", "id_project <=> ?"];
	const params = [q.kind, q.year, q.scenario || "base", q.id_department || null, q.id_project || null];
	if (q.currency) (where.push("currency = ?"), params.push(q.currency));
	if (q.dim) (where.push("dim = ?"), params.push(q.dim));
	if (q.orgs) (where.push("id_organization IN (?)"), params.push(q.orgs.length ? q.orgs : [0]));
	return (await pool.query(`SELECT * FROM ${T.b} WHERE ${where.join(" AND ")}`, params))[0];
}
/** Зведений бюджет організацій. f: { kind, dim, year, currency, scenario, organizations, external } */
async function summary(req, f = {}) {
	await ready();
	assertKind(req, f.kind);
	const base = await require("../orders/currency").getBase();
	const currency = isCur(f.currency) ? f.currency : base;
	const dims = KINDS[f.kind].dims;
	const dim = dims.length ? (dims.includes(f.dim) ? f.dim : dims[0]) : "";
	const year = Number(f.year) || Number(today().slice(0, 4));
	const scenario = SCENARIOS.includes(f.scenario) ? f.scenario : "base";
	const all = (await require("../organizations/organizations").options(req)).map((o) => ({ id: Number(o.id), name: o.name_short }));
	const want = Array.isArray(f.organizations) && f.organizations.length ? all.filter((o) => f.organizations.map(Number).includes(o.id)) : all;
	const orgs = want.map((o) => o.id);
	const rows = await activeRows({ kind: f.kind, dim, year, currency, scenario, orgs });
	const plan = mergeLines((await linesOf(rows.map((r) => r.id))).map(lineRow));
	const known = rows.filter((r) => r.opening !== null);
	// Залишок на початок: з бюджетів, а де його не вказано — фактичний
	const opening = f.kind === "cashflow" ? known.reduce((s, r) => s.plus(r.opening), await openingFact(orgs.filter((id) => !known.some((r) => Number(r.id_organization) === id)), currency, year)) : null;
	const t = await table(req, { kind: f.kind, dim, year, currency, orgs, plan, other: null, opening, external: !!f.external, withAll: false, withFact: true });
	const have = new Set(rows.map((r) => Number(r.id_organization)));
	return { table: t, scenario, budgets: rows.map((r) => ({ id: Number(r.id), name: r.name, organization: (all.find((o) => o.id === Number(r.id_organization)) || {}).name || "" })), missing: want.filter((o) => !have.has(o.id)).map((o) => o.name) };
}

/* ═══ Створення, зміна ═══ */
const nextVersion = async (q, b) => {
	const [[x]] = await q.query(`SELECT COALESCE(MAX(version_no), 0) + 1 AS n FROM ${T.b} WHERE kind = ? AND dim = ? AND id_organization = ? AND id_department <=> ? AND id_project <=> ? AND year = ? AND currency = ? AND scenario = ?`, [b.kind, b.dim, b.id_organization, b.id_department, b.id_project, b.year, b.currency, b.scenario]);
	return Number(x.n);
};
/** Валюта: рух коштів — будь-яка; ФОП і капітальні витрати — базова валюта організації; решта — основна валюта системи */
async function currencyFor(kind, org, want) {
	if (kind === "cashflow") {
		if (!isCur(want)) throw httpErr(400, "budgets.e.currency");
		return want;
	}
	return ["payroll", "capex"].includes(kind) ? org.base_currency : require("../orders/currency").getBase();
}
/**
 * Новий бюджет-чернетка. b: { kind, dim, id_organization, id_department, id_project, year, currency, scenario, name, note,
 *   source: empty | budget | fact, id_source, pct_in, pct_out } — рядки з іншого бюджету або факту попереднього року з ростом у відсотках.
 */
async function create(req, b) {
	await ready();
	assertKind(req, b.kind);
	const K = KINDS[b.kind];
	const idOrg = Number(b.id_organization) || 0;
	assertOrg(req, idOrg);
	const [[org]] = await pool.query(`SELECT id, base_currency FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "budgets.e.organization");
	const year = Number(b.year);
	if (!(year >= 2000 && year <= 2100)) throw httpErr(400, "budgets.e.year");
	const [dep, prj] = [K.scope.includes("department") ? Number(b.id_department) || null : null, K.scope.includes("project") ? Number(b.id_project) || null : null];
	if (dep && prj) throw httpErr(400, "budgets.e.scope");
	if (dep && !(await pool.query(`SELECT id FROM ${T.dep} WHERE id = ?`, [dep]))[0].length) throw httpErr(400, "budgets.e.department");
	if (prj && !(await pool.query(`SELECT id FROM ${T.prj} WHERE id = ? AND deleted_at IS NULL`, [prj]))[0].length) throw httpErr(400, "budgets.e.project");
	const row = { id_organization: idOrg, kind: b.kind, dim: K.dims.length ? (K.dims.includes(b.dim) ? b.dim : K.dims[0]) : "", id_department: dep, id_project: prj, year, currency: await currencyFor(b.kind, org, b.currency), scenario: SCENARIOS.includes(b.scenario) ? b.scenario : "base" };
	const dp = money.decimalsOf(row.currency);
	const pct = (v) => {
		const n = Number(v) || 0;
		if (n < -100 || n > 1000) throw httpErr(400, "budgets.e.percent");
		return n;
	};
	const [pi, po] = [pct(b.pct_in), pct(b.pct_out)];
	let src = new Map();
	let opening = null;
	if (b.source === "budget") {
		const s = await rowOf(req, b.id_source);
		if (s.kind !== row.kind || s.dim !== row.dim || s.currency !== row.currency) throw httpErr(400, "budgets.e.compare");
		src = mergeLines((await linesOf([s.id])).map(lineRow));
		if (Number(s.year) === year) opening = s.opening;
	} else if (b.source === "fact") src = (await F.facts({ kind: row.kind, dim: row.dim, orgs: [idOrg], year: year - 1, currency: row.currency, id_department: dep, id_project: prj })).map;
	const lines = [...src].map(([k, v]) => {
		const section = k.slice(0, k.indexOf("|"));
		const f = 1 + (GOOD.includes(section) ? pi : po) / 100;
		// Чисельність не росте разом із сумами: її задають окремо
		return { section, ref: k.slice(k.indexOf("|") + 1), a: grow(section, v.a, pi, po, dp), q: v.q.map((q) => Math.max(0, section === "headcount" ? q : Math.round(q * f * 1000) / 1000)) };
	});
	const name = String(b.name || "").trim().slice(0, 191) || `${req.__(`budgets.kind.${row.kind}`)} ${year}`;
	return tx(async (conn) => {
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [idOrg]);
		const [r] = await conn.query(`INSERT INTO ${T.b} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, version_no: await nextVersion(conn, row), status: "draft", active_key: null, name, opening, note: String(b.note || "").trim().slice(0, 1000) || null, id_user: me(req) }]);
		await writeLines(conn, r.insertId, lines);
		return { id: Number(r.insertId) };
	});
}
/** Зміна чернетки: назва, примітка, залишок на початок і всі рядки. b: { id, version, name, note, opening, lines } */
async function save(req, b) {
	await ready();
	const pre = await rowOf(req, b.id);
	await approvals().assertEditable(TYPE, pre.id);
	const dp = money.decimalsOf(pre.currency);
	const lines = cleanLines(pre.kind, b.lines, dp);
	const name = String(b.name || "").trim().slice(0, 191);
	if (!name) throw httpErr(400, "budgets.e.name");
	let opening = null;
	const o = String(b.opening === null || b.opening === undefined ? "" : b.opening).trim().replace(/[\s\u00a0]/g, "").replace(",", ".");
	if (pre.kind === "cashflow" && o) {
		if (!money.isNumeric(o)) throw httpErr(400, "budgets.e.amount");
		opening = D(o).round(dp).toFixed(4);
	}
	return tx(async (conn) => {
		const cur = await rowOf(req, b.id, conn, true);
		if (cur.status !== "draft") throw httpErr(409, "budgets.e.not_draft");
		if (Number(cur.version) !== Number(b.version)) throw httpErr(409, "budgets.e.version");
		await conn.query(`UPDATE ${T.b} SET name = ?, note = ?, opening = ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [name, String(b.note || "").trim().slice(0, 1000) || null, opening, cur.id]);
		await conn.query(`DELETE FROM ${T.l} WHERE id_budget = ?`, [cur.id]);
		await writeLines(conn, cur.id, lines);
		return { id: Number(cur.id), version: Number(cur.version) + 1 };
	});
}
/** Затвердити: маршрут погодження (якщо є) → чинна версія; попередня чинна — в архів */
async function approve(req, id) {
	await ready();
	const pre = await rowOf(req, id);
	if (pre.status !== "draft") throw httpErr(409, "budgets.e.not_draft");
	if (!(await linesOf([pre.id])).length) throw httpErr(400, "budgets.e.empty");
	await approvals().guard(TYPE, pre.id);
	return tx(async (conn) => {
		const key = chainKey(pre);
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [pre.id_organization]);
		await conn.query(`UPDATE ${T.b} SET status = 'archived', active_key = NULL, date_edit = NOW() WHERE active_key = ?`, [key]);
		const [r] = await conn.query(`UPDATE ${T.b} SET status = 'approved', active_key = ?, id_user_approved = ?, date_approved = NOW(), version = version + 1, date_edit = NOW() WHERE id = ? AND status = 'draft' AND version = ?`, [key, me(req), pre.id, pre.version]);
		if (!r.affectedRows) throw httpErr(409, "budgets.e.version");
		return { id: Number(pre.id) };
	});
}
/** Нова версія затвердженого або архівного бюджету: чернетка з тими самими рядками */
async function newVersion(req, id) {
	await ready();
	const s = await rowOf(req, id);
	if (s.status === "draft") throw httpErr(409, "budgets.e.is_draft");
	return tx(async (conn) => {
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [s.id_organization]);
		const [[d]] = await conn.query(`SELECT id FROM ${T.b} WHERE status = 'draft' AND kind = ? AND dim = ? AND id_organization = ? AND id_department <=> ? AND id_project <=> ? AND year = ? AND currency = ? AND scenario = ? ORDER BY id DESC LIMIT 1`, [s.kind, s.dim, s.id_organization, s.id_department, s.id_project, s.year, s.currency, s.scenario]);
		if (d) throw httpErr(409, "budgets.e.has_draft");
		const row = { id_organization: s.id_organization, kind: s.kind, dim: s.dim, id_department: s.id_department, id_project: s.id_project, year: s.year, currency: s.currency, scenario: s.scenario };
		const [r] = await conn.query(`INSERT INTO ${T.b} SET ?, date_add = NOW(), date_edit = NOW()`, [{ ...row, version_no: await nextVersion(conn, row), status: "draft", active_key: null, name: s.name, opening: s.opening, note: null, id_user: me(req) }]);
		await writeLines(conn, r.insertId, (await linesOf([s.id], conn)).map(lineRow));
		return { id: Number(r.insertId) };
	});
}
async function remove(req, id) {
	await ready();
	const b = await rowOf(req, id);
	if (b.status === "approved") throw httpErr(409, "budgets.e.approved");
	await approvals().assertEditable(TYPE, b.id);
	await pool.query(`DELETE FROM ${T.b} WHERE id = ? AND status <> 'approved'`, [b.id]);
	return {};
}

/* ═══ Для інших розділів ═══ */
/**
 * План витрат за статтею на місяць з чинного базового бюджету руху коштів: бюджет відділу, а якщо його немає — організації.
 * → { amount: Dec, set: чи заповнено, id_department: відділ, чий бюджет узято, або null }
 */
async function planOf({ id_organization, id_department, id_cashflow_item, currency, month }) {
	await ready();
	const [y, m] = month.split("-").map(Number);
	for (const dep of id_department ? [id_department, null] : [null]) {
		const [b] = await activeRows({ kind: "cashflow", year: y, currency, orgs: [Number(id_organization)], id_department: dep });
		if (!b) continue;
		const l = (await linesOf([b.id])).find((x) => x.section === "out" && x.ref === String(id_cashflow_item));
		return { amount: l ? D(l[`a${m}`]) : D(0), set: !!l && !D(l[`a${m}`]).isZero(), id_department: dep };
	}
	return { amount: D(0), set: false, id_department: null };
}
/** Документ для маршруту погодження (controllers/approvals/types.js): сума — витрати бюджету, а в бюджеті продажів — продажі */
async function approvalDoc(id) {
	await ready();
	const [[b]] = await pool.query(`${SELECT} WHERE b.id = ?`, [Number(id)]);
	if (!b) return null;
	const lines = (await linesOf([b.id])).map(lineRow);
	const sum = (good) => lines.filter((l) => GOOD.includes(l.section) === good).reduce((s, l) => s.plus(sumA(l.a)), D(0));
	const total = b.kind === "sales" ? sum(true) : sum(false);
	return {
		id_organization: b.id_organization, kind: b.kind, title: [b.name, b.department || b.project, await text(`budgets.scenario.${b.scenario}`), `v${b.version_no}`].filter(Boolean).join(" · ").slice(0, 200), url: `/finance/budgets/${b.id}/`, date: String(b.date_edit).slice(0, 10), author: b.id_user, amount: total.toString(), currency: b.currency, ready: b.status === "draft" && lines.length > 0,
		content: { key: chainKey(b), opening: str(b.opening === null ? null : D(b.opening).toString()), lines: lines.map((l) => [l.section, l.ref, l.a.map(String), l.q]).sort((x, y) => (`${x[0]}|${x[1]}` < `${y[0]}|${y[1]}` ? -1 : 1)) },
	};
}

module.exports = { TYPE, PAGE, KINDS, SCENARIOS, STATUSES, kindsFor, ready, list, get, summary, refs, create, save, approve, newVersion, remove, planOf, approvalDoc, _test: { groupOld, cleanLines, mergeLines, metricsOf, expected, closedMonths, grow, chainKey } };
