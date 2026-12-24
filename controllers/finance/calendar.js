"use strict";

/**
 * Платіжний календар (етап F8 обліку). Бюджет руху коштів — controllers/finance/budgets.js.
 *
 * Календар (forecast) — гроші наперед по днях / тижнях / місяцях для організації (або всіх доступних) у одній валюті:
 *   залишок зараз = залишки активних рахунків грошей цієї валюти (без підзвітних);
 *   очікувані надходження і платежі з джерел:
 *     settlements — відкриті борги зі строками (взаєморозрахунки, FIFO): клієнти нам → надходження, ми постачальникам → платіж;
 *     contracts   — невиконані платежі з графіків діючих договорів (з постачальником — платіж, інакше — надходження);
 *     taxes       — несплачені податки з податкового календаря (controllers/accounting/tax-calendar.js);
 *     plans       — планові платежі <prefix>cashflow_plans: разові й повторювані (тиждень / місяць / квартал / рік, кожні N),
 *                   виконання кожного повтору — <prefix>cashflow_plans_done (проведено з операцією або пропущено).
 *   Що мало бути раніше і не відбулося — у колонці "Прострочено" (можна не враховувати).
 *   Касовий розрив — залишок на кінець періоду нижче мінімального залишку валюти (налаштування, типово 0).
 * Щодня — автору планового платежу нагадування про платежі на сьогодні.
 *
 * Право finance.calendar: view — календар; add — планові платежі; edit — проведення, налаштування;
 * delete — видалення планових платежів.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const scope = require("../authorization/access-scope");
const i18n = require("../../config/i18n/i18n");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	plans: `\`${P}cashflow_plans\``,
	done: `\`${P}cashflow_plans_done\``,
	acc: `\`${P}money_accounts\``,
	ops: `\`${P}money_operations\``,
	items: `\`${P}money_cashflow_items\``,
	set: `\`${P}finance_settings\``,
	s: `\`${P}settlements\``,
	c: `\`${P}contracts\``,
	cs: `\`${P}contracts_schedule\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const isCur = (c) => /^[A-Z]{3}$/.test(String(c || ""));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const REPEATS = ["none", "week", "month", "quarter", "year"];
const STEPS = { day: 92, week: 26, month: 24 };
const SOURCES = ["settlements", "contracts", "plans", "taxes"];

/* ═══ Право ═══ */
const PAGE = "finance.calendar";
const PAGE_NAMES = { en: "Payment calendar", uk: "Платіжний календар", de: "Zahlungskalender", es: "Calendario de pagos", fr: "Calendrier de trésorerie", it: "Calendario dei pagamenti", pl: "Kalendarz płatności", nl: "Betalingskalender", pt: "Calendário de pagamentos", ja: "支払カレンダー", ko: "지급 일정표", zh: "资金收付日历" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 7)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "calendar.e.forbidden");
}
const me = (req) => Number(req.user.userId || req.user.id) || null;

/* ═══ Дати ═══ */
function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const toUTC = (d) => new Date(d + "T00:00:00Z");
const fromUTC = (t) => t.toISOString().slice(0, 10);
function addDays(d, n) {
	const t = toUTC(d);
	t.setUTCDate(t.getUTCDate() + n);
	return fromUTC(t);
}
/** + n місяців; день місяця з anchorDay, обрізаний до кінця місяця (31 → 28/29/30) */
function addMonths(d, n, anchorDay = null) {
	const t = toUTC(d);
	const day = anchorDay || t.getUTCDate();
	const y = t.getUTCFullYear();
	const m = t.getUTCMonth() + n;
	const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
	return fromUTC(new Date(Date.UTC(y, m, Math.min(day, last))));
}
const monday = (d) => addDays(d, -((toUTC(d).getUTCDay() + 6) % 7));
const monthStart = (d) => d.slice(0, 8) + "01";

/** Дати повторів плану в [from, to] (from може бути null — від початку) */
function occurrences(plan, from, to, limit = 1000) {
	const out = [];
	const start = ymd(plan.date_start);
	const end = plan.date_end ? ymd(plan.date_end) : null;
	const every = Math.max(1, Number(plan.repeat_every) || 1);
	const anchor = toUTC(start).getUTCDate();
	for (let i = 0, d = start; out.length < limit && i < 5000; i++) {
		if (d > to || (end && d > end)) break;
		if (!from || d >= from) out.push(d);
		if (plan.repeat_kind === "none") break;
		if (plan.repeat_kind === "week") d = addDays(start, 7 * every * (i + 1));
		else d = addMonths(start, (plan.repeat_kind === "month" ? 1 : plan.repeat_kind === "quarter" ? 3 : 12) * every * (i + 1), anchor);
	}
	return out;
}

/* ═══ Налаштування ═══ */
let settingsCache = null;
async function getSettings() {
	if (settingsCache && Date.now() - settingsCache.at < 60000) return settingsCache.v;
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'calendar'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	const min = {};
	for (const [k, x] of Object.entries(v.min_balance || {})) if (isCur(k) && money.isNumeric(x)) min[k] = String(x);
	const out = { min_balance: min, overdue: v.overdue !== false, sources: Array.isArray(v.sources) ? v.sources.filter((s) => SOURCES.includes(s)) : SOURCES.slice() };
	settingsCache = { at: Date.now(), v: out };
	return out;
}
async function saveSettings(b, idUser) {
	const cur = await getSettings();
	const min = { ...cur.min_balance };
	if (isCur(b.currency)) {
		if (b.min_balance === null || b.min_balance === undefined || b.min_balance === "") delete min[b.currency];
		else {
			if (!money.isNumeric(String(b.min_balance))) throw httpErr(400, "calendar.e.amount");
			min[b.currency] = money.D(b.min_balance).toString();
		}
	}
	const v = { min_balance: min, overdue: b.overdue === undefined ? cur.overdue : !!b.overdue, sources: Array.isArray(b.sources) ? b.sources.filter((s) => SOURCES.includes(s)) : cur.sources };
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('calendar', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), idUser || null]);
	settingsCache = null;
	return v;
}

/* ═══ Довідники ═══ */
async function itemNames() {
	const [rows] = await pool.query(`SELECT id, code, name FROM ${T.items}`);
	return { byId: new Map(rows.map((r) => [Number(r.id), r.name])), byCode: new Map(rows.map((r) => [r.code, Number(r.id)])) };
}
async function partyNames(clients, suppliers) {
	const out = new Map();
	if (clients.length) (await pool.query(`SELECT id, display_name AS name FROM \`${P}clients\` WHERE id IN (?)`, [clients]))[0].forEach((x) => out.set(`client:${x.id}`, x.name));
	if (suppliers.length) (await pool.query(`SELECT id, name FROM \`${P}products_suppliers\` WHERE id IN (?)`, [suppliers]))[0].forEach((x) => out.set(`supplier:${x.id}`, x.name));
	return out;
}

/* ═══ Планові платежі ═══ */
function planRow(r) {
	return {
		id: Number(r.id),
		id_organization: Number(r.id_organization),
		organization: r.organization || null,
		direction: r.direction,
		id_cashflow_item: r.id_cashflow_item ? Number(r.id_cashflow_item) : null,
		item: r.item || null,
		id_account: r.id_account ? Number(r.id_account) : null,
		amount: money.D(r.amount).toFixed(money.decimalsOf(r.currency)),
		currency: r.currency,
		date_start: ymd(r.date_start),
		repeat_kind: r.repeat_kind,
		repeat_every: Number(r.repeat_every) || 1,
		date_end: ymd(r.date_end),
		id_client: r.id_client ? Number(r.id_client) : null,
		id_supplier: r.id_supplier ? Number(r.id_supplier) : null,
		party: r.party || null,
		counterparty: r.counterparty || null,
		id_contract: r.id_contract ? Number(r.id_contract) : null,
		contract: r.contract || null,
		description: r.description || "",
		active: !!r.active,
	};
}
const PLAN_SELECT = `SELECT p.*, o.name_short AS organization, i.name AS item, c.number AS contract,
	        COALESCE(cl.display_name, sp.name) AS party
	   FROM ${T.plans} p JOIN ${T.org} o ON o.id = p.id_organization
	   LEFT JOIN ${T.items} i ON i.id = p.id_cashflow_item
	   LEFT JOIN ${T.c} c ON c.id = p.id_contract
	   LEFT JOIN \`${P}clients\` cl ON cl.id = p.id_client
	   LEFT JOIN \`${P}products_suppliers\` sp ON sp.id = p.id_supplier`;

async function plans(req, f = {}) {
	await ready();
	const oc = orgClause(req, "p.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	if (Number(f.id_organization)) (where.push("p.id_organization = ?"), params.push(Number(f.id_organization)));
	if (isCur(f.currency)) (where.push("p.currency = ?"), params.push(f.currency));
	if (!f.all) where.push("p.active = 1");
	const [rows] = await pool.query(`${PLAN_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.active DESC, p.date_start, p.id LIMIT 1000`, params);
	const t = today();
	const out = rows.map(planRow);
	// Наступний невиконаний повтор
	if (out.length) {
		const [done] = await pool.query(`SELECT id_plan, due_date FROM ${T.done} WHERE id_plan IN (?)`, [out.map((p) => p.id)]);
		const set = new Set(done.map((d) => `${d.id_plan}:${ymd(d.due_date)}`));
		for (const p of out) {
			const occ = occurrences(p, null, addDays(t, 3700), 500).find((d) => !set.has(`${p.id}:${d}`));
			p.next = occ || null;
			p.next_overdue = !!occ && occ < t;
		}
	}
	return { rows: out };
}

async function getPlan(req, id) {
	const [[r]] = await pool.query(`${PLAN_SELECT} WHERE p.id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "calendar.e.not_found");
	assertOrg(req, r.id_organization);
	return planRow(r);
}

async function savePlan(req, id, b) {
	await ready();
	const idOrg = Number(b.id_organization) || 0;
	const [[org]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
	if (!org) throw httpErr(400, "calendar.e.organization");
	assertOrg(req, idOrg);
	if (id) {
		const cur = await getPlan(req, id);
		assertOrg(req, cur.id_organization);
	}
	if (!["in", "out"].includes(b.direction)) throw httpErr(400, "calendar.e.direction");
	if (!isCur(b.currency)) throw httpErr(400, "calendar.e.currency");
	let amount;
	try {
		amount = money.D(b.amount);
	} catch (e) {
		throw httpErr(400, "calendar.e.amount");
	}
	if (amount.sign() <= 0) throw httpErr(400, "calendar.e.amount");
	if (!isDate(b.date_start)) throw httpErr(400, "calendar.e.date");
	const repeat = REPEATS.includes(b.repeat_kind) ? b.repeat_kind : "none";
	if (b.date_end && (!isDate(b.date_end) || b.date_end < b.date_start)) throw httpErr(400, "calendar.e.date_end");
	const row = {
		id_organization: idOrg,
		direction: b.direction,
		id_cashflow_item: Number(b.id_cashflow_item) || null,
		id_account: Number(b.id_account) || null,
		amount: amount.round(money.decimalsOf(b.currency)).toFixed(4),
		currency: b.currency,
		date_start: b.date_start,
		repeat_kind: repeat,
		repeat_every: repeat === "none" ? 1 : Math.max(1, Math.min(99, parseInt(b.repeat_every, 10) || 1)),
		date_end: repeat === "none" ? null : b.date_end || null,
		id_client: Number(b.id_client) || null,
		id_supplier: Number(b.id_supplier) || null,
		counterparty: String(b.counterparty || "").trim().slice(0, 255) || null,
		id_contract: Number(b.id_contract) || null,
		description: String(b.description || "").trim().slice(0, 500) || null,
		active: b.active === false ? 0 : 1,
	};
	if (row.id_client && row.id_supplier) row.id_client = null;
	if (row.id_cashflow_item) {
		const [[it]] = await pool.query(`SELECT id, direction FROM ${T.items} WHERE id = ? AND active = 1`, [row.id_cashflow_item]);
		if (!it || (it.direction !== "both" && it.direction !== row.direction)) throw httpErr(400, "calendar.e.item");
	}
	if (row.id_account) {
		scope.assert(req, "accounts", row.id_account);
		const [[a]] = await pool.query(`SELECT id_organization, currency FROM ${T.acc} WHERE id = ? AND active = 1`, [row.id_account]);
		if (!a || Number(a.id_organization) !== idOrg || a.currency !== row.currency) throw httpErr(400, "calendar.e.account");
	}
	if (row.id_contract) {
		const [[c]] = await pool.query(`SELECT id_organization FROM ${T.c} WHERE id = ?`, [row.id_contract]);
		if (!c || Number(c.id_organization) !== idOrg) throw httpErr(400, "calendar.e.contract");
	}
	if (id) await pool.query(`UPDATE ${T.plans} SET ?, date_edit = NOW() WHERE id = ?`, [row, id]);
	else {
		const [r] = await pool.query(`INSERT INTO ${T.plans} SET ?, id_user = ?, date_add = NOW(), date_edit = NOW()`, [row, me(req)]);
		id = r.insertId;
	}
	return { id: Number(id) };
}

async function removePlan(req, id) {
	await getPlan(req, id);
	await pool.query(`DELETE FROM ${T.plans} WHERE id = ?`, [Number(id)]);
	return {};
}

/**
 * Повтор плану виконано: b.mode "post" — створити операцію з грошима (рахунок, дата, сума — можна змінити),
 * "skip" — пропустити без операції.
 */
async function completeOccurrence(req, b) {
	await ready();
	const p = await getPlan(req, b.id);
	if (!isDate(b.due_date) || !occurrences(p, b.due_date, b.due_date).length) throw httpErr(400, "calendar.e.occurrence");
	const [[exists]] = await pool.query(`SELECT 1 AS x FROM ${T.done} WHERE id_plan = ? AND due_date = ?`, [p.id, b.due_date]);
	if (exists) throw httpErr(409, "calendar.e.already_done");
	let idOp = null;
	let number = null;
	if (b.mode === "post") {
		const r = await require("./money").create(req, {
			type: p.direction === "in" ? "receipt" : "payment",
			op_date: isDate(b.op_date) ? b.op_date : today(),
			id_account: Number(b.id_account) || p.id_account,
			amount: b.amount || p.amount,
			id_cashflow_item: p.id_cashflow_item,
			id_client: p.id_client,
			id_supplier: p.id_supplier,
			counterparty: p.counterparty,
			id_contract: p.id_contract,
			description: p.description || tSys("calendar.plan_op", { date: b.due_date }),
		});
		idOp = r.id;
		number = r.number;
	} else if (b.mode !== "skip") throw httpErr(400, "calendar.e.mode");
	await pool.query(`INSERT INTO ${T.done} (id_plan, due_date, status, id_operation, id_user, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [p.id, b.due_date, b.mode === "post" ? "done" : "skipped", idOp, me(req)]);
	return { id_operation: idOp, number };
}

/** Повернути повтор у план (операцію, якщо була, треба анулювати окремо в журналі) */
async function reopenOccurrence(req, b) {
	const p = await getPlan(req, b.id);
	await pool.query(`DELETE FROM ${T.done} WHERE id_plan = ? AND due_date = ?`, [p.id, b.due_date]);
	return {};
}

/* ═══ Календар ═══ */

/** Колонки періодів від сьогодні */
function buildColumns(step, count, from) {
	const cols = [];
	let s = step === "week" ? monday(from) : step === "month" ? monthStart(from) : from;
	for (let i = 0; i < count; i++) {
		const e = step === "day" ? s : step === "week" ? addDays(s, 6) : addDays(addMonths(s, 1, 1), -1);
		cols.push({ from: s < from ? from : s, to: e });
		s = addDays(e, 1);
	}
	return cols;
}

/**
 * f: id_organization (порожньо — усі доступні), currency, step day|week|month, periods, sources[], overdue (true — враховувати
 * прострочене), min_balance (або з налаштувань).
 */
async function forecast(req, f = {}) {
	await ready();
	const m = require("./money");
	const st = await getSettings();
	const base = await require("../orders/currency").getBase();
	const currency = isCur(f.currency) ? f.currency : base;
	const dp = money.decimalsOf(currency);
	const step = STEPS[f.step] ? f.step : "week";
	const periods = Math.max(1, Math.min(STEPS[step], parseInt(f.periods, 10) || (step === "day" ? 31 : step === "week" ? 13 : 6)));
	const sources = Array.isArray(f.sources) ? f.sources.filter((s) => SOURCES.includes(s)) : st.sources;
	const withOverdue = f.overdue === undefined ? st.overdue : !!f.overdue;
	const idOrg = Number(f.id_organization) || null;
	if (idOrg) assertOrg(req, idOrg);
	const t = today();
	const cols = buildColumns(step, periods, t);
	const to = cols[cols.length - 1].to;
	const orgSql = (col) => {
		const oc = orgClause(req, col);
		return idOrg ? { sql: `${oc.sql} AND ${col} = ?`, params: [...oc.params, idOrg] } : oc;
	};
	const names = await itemNames();
	const salesItem = names.byCode.get("sales") || null;
	const suppliersItem = names.byCode.get("suppliers") || null;
	const entries = [];
	const push = (e) => {
		if (e.date < t && !withOverdue) return;
		entries.push(e);
	};

	// Залишок зараз
	const oa = orgSql("a.id_organization");
	const ac = scope.clause(req, "accounts", "a.id");
	const [accs] = await pool.query(`SELECT a.id, a.name FROM ${T.acc} a WHERE a.active = 1 AND a.type <> 'imprest' AND a.currency = ?${oa.sql}${ac.sql}`, [currency, ...oa.params, ...ac.params]);
	const bal = await m.balances(accs.map((a) => Number(a.id)));
	let opening = money.D(0);
	for (const v of bal.values()) opening = opening.plus(v);

	// Взаєморозрахунки: відкриті борги клієнтів (надходження) і наші постачальникам (платежі)
	if (sources.includes("settlements")) {
		const os = orgSql("s.id_organization");
		const [keys] = await pool.query(
			`SELECT s.party_type, s.id_party, s.id_organization, SUM(s.amount) AS bal FROM ${T.s} s WHERE s.currency = ?${os.sql}
			  GROUP BY s.party_type, s.id_party, s.id_organization
			 HAVING (s.party_type = 'client' AND SUM(s.amount) > 0) OR (s.party_type = 'supplier' AND SUM(s.amount) < 0) LIMIT 3000`,
			[currency, ...os.params]
		);
		const pn = await partyNames(
			[...new Set(keys.filter((k) => k.party_type === "client").map((k) => Number(k.id_party)))],
			[...new Set(keys.filter((k) => k.party_type === "supplier").map((k) => Number(k.id_party)))]
		);
		const S = require("./settlements");
		for (const k of keys) {
			const sign = k.party_type === "client" ? 1 : -1;
			const [rows] = await pool.query(`SELECT amount, doc_date, due_date, document FROM ${T.s} WHERE party_type = ? AND id_party = ? AND id_organization = ? AND currency = ? ORDER BY doc_date, id`, [
				k.party_type,
				k.id_party,
				k.id_organization,
				currency,
			]);
			const a = S.allocate(rows, sign, t);
			for (const d of a.open) {
				const date = ymd(d.row.due_date) || ymd(d.row.doc_date);
				if (date > to) continue;
				push({
					date,
					direction: sign > 0 ? "in" : "out",
					amount: d.open,
					source: "settlements",
					id_item: sign > 0 ? salesItem : suppliersItem,
					title: pn.get(`${k.party_type}:${k.id_party}`) || `#${k.id_party}`,
					note: d.row.document || "",
					url: `/finance/settlements/${k.party_type}/${k.id_party}/`,
				});
			}
		}
	}

	// Графіки договорів
	if (sources.includes("contracts")) {
		const oc = orgSql("c.id_organization");
		const [rows] = await pool.query(
			`SELECT s.id, s.due_date, s.amount, s.description, c.id AS id_contract, c.number, c.id_client, c.id_supplier,
			        COALESCE(cl.display_name, sp.name) AS party
			   FROM ${T.cs} s JOIN ${T.c} c ON c.id = s.id_contract
			   LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client
			   LEFT JOIN \`${P}products_suppliers\` sp ON sp.id = c.id_supplier
			  WHERE s.kind = 'payment' AND s.done = 0 AND s.amount IS NOT NULL AND s.amount > 0 AND c.status = 'active' AND c.currency = ? AND s.due_date <= ?${oc.sql}
			  ORDER BY s.due_date LIMIT 5000`,
			[currency, to, ...oc.params]
		);
		for (const r of rows) {
			const out = !!r.id_supplier;
			push({
				date: ymd(r.due_date),
				direction: out ? "out" : "in",
				amount: money.D(r.amount),
				source: "contracts",
				id_item: out ? suppliersItem : salesItem,
				title: r.party || r.number,
				note: [r.number, r.description].filter(Boolean).join(" · "),
				url: `/finance/contracts/${r.id_contract}/`,
			});
		}
	}

	// Планові платежі
	if (sources.includes("plans")) {
		const op = orgSql("p.id_organization");
		const [rows] = await pool.query(`${PLAN_SELECT} WHERE p.active = 1 AND p.currency = ? AND p.date_start <= ?${op.sql}`, [currency, to, ...op.params]);
		const list = rows.map(planRow);
		const done = new Set();
		if (list.length) (await pool.query(`SELECT id_plan, due_date FROM ${T.done} WHERE id_plan IN (?)`, [list.map((p) => p.id)]))[0].forEach((d) => done.add(`${d.id_plan}:${ymd(d.due_date)}`));
		for (const p of list)
			for (const d of occurrences(p, null, to)) {
				if (done.has(`${p.id}:${d}`)) continue;
				push({
					date: d,
					direction: p.direction,
					amount: money.D(p.amount),
					source: "plans",
					id_item: p.id_cashflow_item,
					title: p.party || p.counterparty || p.item || tSys("calendar.plan"),
					note: p.description,
					plan: p.id,
					id_account: p.id_account,
				});
			}
	}

	// Податки: суми до сплати з податкового календаря
	if (sources.includes("taxes")) {
		const orgIds = Number(f.id_organization) ? [Number(f.id_organization)] : req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
		const list = !orgIds || orgIds.length ? (await require("../accounting/tax-calendar").unpaid(orgIds, to)).filter((x) => x.currency === currency) : [];
		for (const x of list)
			push({ date: x.date, direction: "out", amount: money.D(x.amount), source: "taxes", id_item: names.byCode.get(x.item) || null, title: x.manual ? x.title : req.__(x.title, { n: "" }), note: x.period, url: `/finance/tax-calendar/?org=${x.org}` });
	}

	// Розкладка по колонках: 0 — прострочене (до сьогодні), далі — періоди
	const colOf = (d) => {
		if (d < t) return 0;
		const i = cols.findIndex((c) => d >= c.from && d <= c.to);
		return i < 0 ? -1 : i + 1;
	};
	const n = cols.length + 1;
	const zero = () => Array.from({ length: n }, () => money.D(0));
	const groups = { in: new Map(), out: new Map() };
	const totIn = zero();
	const totOut = zero();
	for (const e of entries) {
		const ci = colOf(e.date);
		if (ci < 0) continue;
		e.col = ci;
		const key = e.id_item || 0;
		const g = groups[e.direction];
		if (!g.has(key)) g.set(key, { id_item: key || null, name: key ? names.byId.get(key) || "" : tSys("calendar.no_item"), values: zero() });
		g.get(key).values[ci] = g.get(key).values[ci].plus(e.amount);
		(e.direction === "in" ? totIn : totOut)[ci] = (e.direction === "in" ? totIn : totOut)[ci].plus(e.amount);
	}
	const minBal = money.isNumeric(String(f.min_balance || "")) ? money.D(f.min_balance) : money.D(st.min_balance[currency] || 0);
	let run = opening;
	const columns = [{ key: "overdue", from: null, to: addDays(t, -1) }, ...cols].map((c, i) => {
		const open = run;
		run = run.plus(totIn[i]).minus(totOut[i]);
		return {
			key: c.key || `${c.from}`,
			from: c.from,
			to: c.to,
			opening: open.toFixed(dp),
			in: totIn[i].toFixed(dp),
			out: totOut[i].toFixed(dp),
			net: totIn[i].minus(totOut[i]).toFixed(dp),
			closing: run.toFixed(dp),
			gap: run.lt(minBal),
		};
	});
	const fix = (g) =>
		[...g.values()].sort((a, b) => b.values.reduce((s, v) => s.plus(v), money.D(0)).cmp(a.values.reduce((s, v) => s.plus(v), money.D(0)))).map((r) => ({ ...r, values: r.values.map((v) => v.toFixed(dp)) }));
	entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
	const firstGap = columns.find((c, i) => i > 0 && c.gap);
	return {
		today: t,
		currency,
		step,
		periods,
		sources,
		overdue: withOverdue,
		min_balance: minBal.toFixed(dp),
		opening: opening.toFixed(dp),
		accounts: accs.map((a) => ({ id: Number(a.id), name: a.name, balance: (bal.get(Number(a.id)) || money.D(0)).toFixed(dp) })),
		columns,
		rows: { in: fix(groups.in), out: fix(groups.out) },
		entries: entries.filter((e) => e.col !== undefined).map((e) => ({ ...e, amount: e.amount.toFixed(dp), id_item: e.id_item || null })),
		first_gap: firstGap ? { from: firstGap.from, to: firstGap.to, closing: firstGap.closing } : null,
	};
}

/* ═══ Нагадування ═══ */
async function daily() {
	await ready();
	const t = today();
	const [rows] = await pool.query(`${PLAN_SELECT} WHERE p.active = 1 AND p.id_user IS NOT NULL AND p.date_start <= ?`, [t]);
	if (!rows.length) return { sent: 0 };
	const [done] = await pool.query(`SELECT id_plan FROM ${T.done} WHERE due_date = ?`, [t]);
	const skip = new Set(done.map((d) => Number(d.id_plan)));
	let sent = 0;
	for (const r of rows) {
		const p = planRow(r);
		if (skip.has(p.id) || !occurrences(p, t, t).length) continue;
		Promise.resolve(
			require("../notifications").notify({
				type: "calendar",
				channels: ["inapp", "webpush"],
				audience: { user: Number(r.id_user) },
				key: `cashflow_plan_${p.id}_${t}`,
				priority: 5,
				payload: {
					title: tSys(p.direction === "in" ? "calendar.n.in_today" : "calendar.n.out_today", { amount: `${p.amount} ${p.currency}` }),
					message: [p.party || p.counterparty, p.item, p.description].filter(Boolean).join(" · "),
					url: "/finance/calendar/",
					date: new Date().toISOString(),
				},
			})
		).catch((e) => logging.error(e));
		sent++;
	}
	return { sent };
}

module.exports = {
	REPEATS, SOURCES, STEPS, ready, today, occurrences, addMonths, getSettings, saveSettings,
	plans, getPlan, savePlan, removePlan, completeOccurrence, reopenOccurrence, forecast, daily,
};
