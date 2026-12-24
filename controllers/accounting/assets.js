"use strict";

/**
 * Основні засоби і НМА (етап L9 облікового ядра).
 *
 *   <prefix>fa_assets        — картка: організація, вид (tangible — ОЗ, intangible — НМА, low_value — малоцінний необоротний актив), інвентарний номер, назва, група,
 *                              серійний номер, підрозділ, МВО (користувач), постачальник, дати придбання і введення,
 *                              первісна і ліквідаційна вартість, строк (місяців), метод амортизації, коефіцієнт,
 *                              формула, загальний обсяг (для виробничого методу), початок нарахування, стан
 *                              (draft → in_service → disposed), введено залишком (opening: накопичена і місяців до системи)
 *   <prefix>fa_events        — документи руху: improvement (модернізація, +вартість), revaluation (переоцінка ±вартість),
 *                              impairment (зменшення корисності, +накопичена), transfer (підрозділ / МВО), units (обсяг
 *                              продукції за період), conservation / reactivation (консервація — амортизація на паузі),
 *                              disposal (ліквідація / продаж); скасування — status cancelled
 *   <prefix>fa_depreciation  — нарахована амортизація: актив × місяць (одна позиція), сума, вартість і накопичена
 *   <prefix>fa_runs          — щомісячні нарахування організації (done / cancelled)
 *
 * Методи: straight_line (прямолінійний), declining (зменшення залишкової вартості з коефіцієнтом, перехід на
 * прямолінійний, коли він більший), sum_of_years (кумулятивний), units (виробничий), formula (формула з L1, змінні
 * asset.*), none; для малоцінних необоротних активів ще full (100 % у першому місяці використання) і half (50 % у першому
 * місяці, решта — у місяці вибуття; решту донараховує проведення вибуття). Призначення (purpose) картки визначає рахунок
 * витрат на амортизацію і ремонти: production / overhead / admin / selling / other. Зміна вартості, строку чи методу діє перспективно: решта амортизованої вартості — на решту місяців.
 * Рахунок обліку (account) — рахунок первісної вартості за класом активу; порожньо — рахунок виду за правилами проведення.
 * Перелік рахунків і їх рахунки зносу дає план: registerAccounts (ядро — Generic IFRS, пакет країни — sdk.assets.registerAccounts).
 * Нарахування — по місяцях підряд (пропуск не дозволено); скасувати можна лише останнє. У місяці ліквідації і під час
 * консервації амортизація не нараховується.
 *
 * Проведення (L5): провайдери fa_asset (fa_in_service), fa_event (fa_improvement, fa_revaluation, fa_impairment,
 * fa_transfer, fa_disposal), fa_run (fa_depreciation — групами за видом і підрозділом).
 *
 * Право accounting.assets: view — картки, нарахування; add — нові картки, документи; edit — зміни, введення,
 * нарахування; delete — чернетки карток, скасування документів і нарахувань.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const formula = require("../../helpers/formula");

const P = config.get("configDatabase").prefix;
const T = {
	a: `\`${P}fa_assets\``,
	ev: `\`${P}fa_events\``,
	dep: `\`${P}fa_depreciation\``,
	run: `\`${P}fa_runs\``,
	org: `\`${P}organizations\``,
};
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const KINDS = ["tangible", "intangible", "low_value"];
const METHODS = ["straight_line", "declining", "sum_of_years", "units", "formula", "none", "full", "half"];
// Методи малоцінних необоротних активів: строк не потрібен, нарахування — з місяця введення
const LOW_VALUE_METHODS = ["full", "half"];
// Призначення: на які витрати відносяться амортизація, ремонти, видача запасів
const PURPOSES = ["production", "overhead", "admin", "selling", "other"];
const STARTS = ["next_month", "same_month"];
const EVENT_TYPES = ["improvement", "revaluation", "impairment", "transfer", "units", "conservation", "reactivation", "disposal"];
const STATUSES = ["draft", "in_service", "disposed"];

/* ═══ Рахунки обліку активів ═══ */
// код плану → { kinds: { вид: [коди] }, defaults: { вид: код }, depreciation: { рахунок вартості: рахунок зносу, якщо не за видом } }
const ACCOUNTS = new Map([["generic_ifrs", { kinds: { tangible: ["1510"], intangible: ["1610"], low_value: ["1510"] }, defaults: { tangible: "1510", intangible: "1610", low_value: "1510" }, depreciation: {} }]]);
function registerAccounts(chartCode, o) {
	ACCOUNTS.set(chartCode, { kinds: o.kinds || {}, defaults: o.defaults || {}, depreciation: o.depreciation || {} });
}
async function chartOf(idOrg, q = pool) {
	const [[l]] = await q.query(`SELECT c.id, c.code FROM \`${P}accounting_ledgers\` l JOIN \`${P}accounting_charts\` c ON c.id = l.id_chart WHERE l.id_organization = ? AND l.is_primary = 1 AND l.active = 1 LIMIT 1`, [Number(idOrg)]);
	return l ? { id: Number(l.id), map: ACCOUNTS.get(l.code) || { kinds: {}, defaults: {}, depreciation: {} } } : { id: null, map: { kinds: {}, defaults: {}, depreciation: {} } };
}
/** Рахунки для вибору в картці: { вид: [{ code, name }], defaults } */
async function accountOptions(idOrg) {
	const { id, map } = await chartOf(idOrg);
	const codes = [...new Set(Object.values(map.kinds).flat())];
	if (!id || !codes.length) return { kinds: {}, defaults: {} };
	const [rows] = await pool.query(`SELECT code, name FROM \`${P}accounting_accounts\` WHERE id_chart = ? AND code IN (?)`, [id, codes]);
	const names = new Map(rows.map((r) => [String(r.code), r.name]));
	return { kinds: Object.fromEntries(Object.entries(map.kinds).map(([k, list]) => [k, list.filter((c) => names.has(c)).map((c) => ({ code: c, name: names.get(c) }))])), defaults: map.defaults };
}

/* ═══ Місяці ═══ */
const monthOf = (d) => String(d).slice(0, 7);
function addMonths(period, n) {
	const [y, m] = period.split("-").map(Number);
	const t = y * 12 + (m - 1) + n;
	return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
function lastDay(period) {
	const [y, m] = period.split("-").map(Number);
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const startPeriod = (a) => (a.date_in_service ? (a.depreciation_start === "same_month" ? monthOf(ymd(a.date_in_service)) : addMonths(monthOf(ymd(a.date_in_service)), 1)) : null);

/* ═══ Права ═══ */
const PAGE = "accounting.assets";
const PAGE_NAMES = { en: "Fixed and intangible assets", uk: "Основні засоби і НМА", de: "Anlagevermögen", es: "Activos fijos e intangibles", fr: "Immobilisations", it: "Immobilizzazioni", pl: "Środki trwałe i WNiP", nl: "Vaste en immateriële activa", pt: "Ativos fixos e intangíveis", ja: "固定資産・無形資産", ko: "유형·무형자산", zh: "固定资产与无形资产" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 9)`, [PAGE, parent ? parent.id : null]);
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

/* ═══ Доступ до організацій ═══ */
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function orgClause(req, col) {
	const a = allowedOf(req);
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
}
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "fa.e.forbidden");
}
const userId = (req) => Number(req && req.user && (req.user.userId || req.user.id)) || null;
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
const enqueue = (conn, src, id) => require("./posting").enqueue(conn, src, id);

/* ═══ Стан активу ═══ */
/** Вартість, накопичена амортизація і місяці на дату (амортизація — до періоду before, якщо задано) */
async function stateOf(q, a, date, before = null) {
	const [[c]] = await q.query(
		`SELECT COALESCE(SUM(CASE WHEN type IN ('improvement', 'revaluation') THEN amount END), 0) AS dcost,
		        COALESCE(SUM(CASE WHEN type = 'impairment' THEN amount END), 0) AS impair
		   FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND date_event <= ?`,
		[a.id, date]
	);
	const [[d]] = await q.query(`SELECT COALESCE(SUM(amount), 0) AS acc, COUNT(*) AS n FROM ${T.dep} WHERE id_asset = ?${before ? " AND period < ?" : ""}`, before ? [a.id, before] : [a.id]);
	const cost = D(a.cost).plus(c.dcost);
	const accumulated = D(a.opening_accumulated || 0).plus(d.acc).plus(c.impair);
	return { cost, accumulated, book: cost.minus(accumulated), months: Number(a.opening_months || 0) + Number(d.n) };
}

function assetRow(r) {
	return {
		id: Number(r.id),
		id_organization: Number(r.id_organization),
		kind: r.kind,
		code: r.code,
		name: r.name,
		group_name: r.group_name || "",
		serial: r.serial || "",
		id_department: r.id_department ? Number(r.id_department) : null,
		id_employee: r.id_employee ? Number(r.id_employee) : null,
		id_supplier: r.id_supplier ? Number(r.id_supplier) : null,
		date_acquired: ymd(r.date_acquired),
		date_in_service: ymd(r.date_in_service),
		date_disposed: ymd(r.date_disposed),
		cost: String(r.cost),
		salvage: String(r.salvage),
		useful_months: Number(r.useful_months),
		method: r.method,
		purpose: r.purpose || "admin",
		account: r.account || "",
		rate: r.rate == null ? "" : String(r.rate),
		formula: r.formula || "",
		units_total: r.units_total == null ? "" : String(r.units_total),
		depreciation_start: r.depreciation_start,
		is_opening: !!r.is_opening,
		opening_accumulated: String(r.opening_accumulated || 0),
		opening_months: Number(r.opening_months || 0),
		status: r.status,
		note: r.note || "",
	};
}

/* ═══ Картки ═══ */
async function list(req, f = {}) {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (f.id_organization) (assertOrg(req, f.id_organization), where.push("a.id_organization = ?"), params.push(Number(f.id_organization)));
	if (STATUSES.includes(f.status)) (where.push("a.status = ?"), params.push(f.status));
	if (KINDS.includes(f.kind)) (where.push("a.kind = ?"), params.push(f.kind));
	if (f.id_department) (where.push("a.id_department = ?"), params.push(Number(f.id_department)));
	const s = String(f.search || "").trim();
	if (s) (where.push("(a.code LIKE ? OR a.name LIKE ? OR a.serial LIKE ?)"), params.push(`%${s}%`, `%${s}%`, `%${s}%`));
	const oc = orgClause(req, "a.id_organization");
	const [rows] = await pool.query(
		`SELECT a.*, d.name AS department, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS employee,
		        a.cost + COALESCE((SELECT SUM(e.amount) FROM ${T.ev} e WHERE e.id_asset = a.id AND e.status = 'posted' AND e.type IN ('improvement', 'revaluation')), 0) AS cost_now,
		        a.opening_accumulated + COALESCE((SELECT SUM(x.amount) FROM ${T.dep} x WHERE x.id_asset = a.id), 0)
		          + COALESCE((SELECT SUM(e.amount) FROM ${T.ev} e WHERE e.id_asset = a.id AND e.status = 'posted' AND e.type = 'impairment'), 0) AS acc_now
		   FROM ${T.a} a LEFT JOIN \`${P}company_departments\` d ON d.id = a.id_department LEFT JOIN \`${P}users\` u ON u.id = a.id_employee
		  WHERE ${where.join(" AND ")}${oc.sql} ORDER BY a.code LIMIT 2000`,
		[...params, ...oc.params]
	);
	let cost = D(0);
	let acc = D(0);
	const out = rows.map((r) => {
		const disposed = r.status === "disposed";
		const c = disposed ? D(0) : D(r.cost_now);
		const a = disposed ? D(0) : D(r.acc_now);
		cost = cost.plus(c);
		acc = acc.plus(a);
		return { ...assetRow(r), department: r.department || "", employee: r.employee || "", cost_now: D(r.cost_now).toString(), accumulated: D(r.acc_now).toString(), book: D(r.cost_now).minus(r.acc_now).toString() };
	});
	return { rows: out, totals: { cost: cost.toString(), accumulated: acc.toString(), book: cost.minus(acc).toString() } };
}

async function get(req, id) {
	await ready();
	const [[a]] = await pool.query(`SELECT * FROM ${T.a} WHERE id = ?`, [Number(id)]);
	if (!a) throw httpErr(404, "fa.e.not_found");
	assertOrg(req, a.id_organization);
	const [events] = await pool.query(
		`SELECT e.*, d1.name AS dep_from, d2.name AS dep_to FROM ${T.ev} e LEFT JOIN \`${P}company_departments\` d1 ON d1.id = e.id_department_from
		   LEFT JOIN \`${P}company_departments\` d2 ON d2.id = e.id_department_to WHERE e.id_asset = ? ORDER BY e.date_event, e.id`,
		[a.id]
	);
	const [deps] = await pool.query(`SELECT period, amount, cost, accumulated_after, months_after FROM ${T.dep} WHERE id_asset = ? ORDER BY period`, [a.id]);
	const st = await stateOf(pool, a, new Date().toISOString().slice(0, 10));
	return {
		asset: assetRow(a),
		state: { cost: st.cost.toString(), accumulated: st.accumulated.toString(), book: st.book.toString(), months: st.months, remaining: Math.max(0, Number(a.useful_months) - st.months) },
		events: events.map((e) => ({
			id: Number(e.id), type: e.type, date: ymd(e.date_event), amount: e.amount == null ? null : String(e.amount), units: e.units == null ? null : String(e.units),
			dep_from: e.dep_from || "", dep_to: e.dep_to || "", proceeds: e.proceeds == null ? null : String(e.proceeds), status: e.status, note: e.note || "",
		})),
		depreciation: deps.map((d) => ({ period: d.period, amount: String(d.amount), cost: String(d.cost), accumulated: String(d.accumulated_after), months: Number(d.months_after) })),
	};
}

const numStr = (v, { min = null, allowEmpty = true } = {}) => {
	const s = String(v == null ? "" : v).replace(",", ".").trim();
	if (s === "") return allowEmpty ? null : NaN;
	if (!money.isNumeric(s)) return NaN;
	if (min !== null && D(s).lt(min)) return NaN;
	return D(s).toString();
};

async function save(req, b) {
	await ready();
	const id = Number(b.id) || 0;
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "fa.e.name");
	if (!KINDS.includes(b.kind)) throw httpErr(400, "fa.e.kind");
	if (!METHODS.includes(b.method)) throw httpErr(400, "fa.e.method");
	if (!STARTS.includes(b.depreciation_start)) throw httpErr(400, "fa.e.start");
	const purpose = b.purpose || "admin";
	if (!PURPOSES.includes(purpose)) throw httpErr(400, "fa.e.purpose");
	const once = LOW_VALUE_METHODS.includes(b.method);
	const account = String(b.account || "").trim();
	if (once && b.kind !== "low_value") throw httpErr(400, "fa.e.method_kind");
	const useful = once ? 1 : parseInt(b.useful_months, 10);
	if (b.method !== "none" && !(useful >= 1 && useful <= 1200)) throw httpErr(400, "fa.e.useful");
	const cost = numStr(b.cost, { min: 0, allowEmpty: false });
	const salvage = numStr(b.salvage, { min: 0 }) || "0";
	if (Number.isNaN(cost)) throw httpErr(400, "fa.e.cost");
	if (Number.isNaN(salvage) || D(salvage).gt(cost)) throw httpErr(400, "fa.e.salvage");
	const rate = numStr(b.rate, { min: 0 });
	if (Number.isNaN(rate)) throw httpErr(400, "fa.e.rate");
	const unitsTotal = numStr(b.units_total, { min: 0 });
	if (Number.isNaN(unitsTotal) || (b.method === "units" && !(unitsTotal && D(unitsTotal).sign() > 0))) throw httpErr(400, "fa.e.units_total");
	const fml = String(b.formula || "").trim();
	if (b.method === "formula") {
		if (!fml) throw httpErr(400, "fa.e.formula", { message: "" });
		try {
			formula.compile(fml);
		} catch (e) {
			throw httpErr(400, "fa.e.formula", { message: e.message });
		}
	}
	for (const k of ["date_acquired"]) if (b[k] && !isDate(b[k])) throw httpErr(400, "fa.e.date");
	const openAcc = numStr(b.opening_accumulated, { min: 0 }) || "0";
	const openMonths = parseInt(b.opening_months, 10) || 0;
	if (Number.isNaN(openAcc) || D(openAcc).gt(cost) || openMonths < 0 || openMonths > 1200) throw httpErr(400, "fa.e.opening");
	const common = {
		kind: b.kind, name, group_name: String(b.group_name || "").trim().slice(0, 128) || null, serial: String(b.serial || "").trim().slice(0, 128) || null,
		id_department: Number(b.id_department) || null, id_employee: Number(b.id_employee) || null, id_supplier: Number(b.id_supplier) || null,
		salvage, useful_months: b.method === "none" ? useful || 0 : useful, method: b.method, purpose, account: account || null, rate, formula: fml || null, units_total: unitsTotal,
		depreciation_start: once ? "same_month" : b.depreciation_start, note: String(b.note || "").trim().slice(0, 1000) || null,
	};
	const checkAccount = async (conn, idOrg) => {
		const c = await chartOf(idOrg, conn);
		if (account && !(c.map.kinds[b.kind] || []).includes(account)) throw httpErr(400, "fa.e.account");
		return c.map;
	};
	return tx(async (conn) => {
		if (id) {
			const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [id]);
			if (!a) throw httpErr(404, "fa.e.not_found");
			assertOrg(req, a.id_organization);
			if (a.status === "disposed") throw httpErr(409, "fa.e.disposed");
			const set = { ...common };
			const map = await checkAccount(conn, a.id_organization);
			// Рахунок введеного активу змінює його проведення з дати введення — усі вони мають бути у відкритих періодах
			const eff = (kind, code) => code || map.defaults[kind] || "";
			const moved = a.status !== "draft" && eff(a.kind, a.account) !== eff(b.kind, account);
			if (moved && !a.is_opening) {
				const ok = await require("./periods").check(req, a.id_organization, ymd(a.date_in_service));
				if (!ok.ok) throw httpErr(409, "fa.e.account_closed", { date: ymd(a.date_in_service) });
			}
			if (a.status === "draft") Object.assign(set, { cost, date_acquired: b.date_acquired || null, is_opening: b.is_opening ? 1 : 0, opening_accumulated: openAcc, opening_months: openMonths });
			else {
				// метод і вид після першого нарахування не перемикаються між разовими і помісячними: частина вартості вже списана
				if (LOW_VALUE_METHODS.includes(a.method) !== once || (a.kind !== b.kind && [a.kind, b.kind].includes("low_value"))) {
					const [[dep]] = await conn.query(`SELECT period FROM ${T.dep} WHERE id_asset = ? LIMIT 1`, [a.id]);
					if (dep) throw httpErr(409, "fa.e.depreciated_after", { period: dep.period });
				}
				// у введеному активі: вартість — документами, ліквідаційна не більше поточної вартості
				const st = await stateOf(conn, a, "9999-12-31");
				if (D(salvage).gt(st.cost)) throw httpErr(400, "fa.e.salvage");
				// підрозділ і МВО — документом переміщення
				delete set.id_department;
				delete set.id_employee;
			}
			const keys = Object.keys(set);
			await conn.query(`UPDATE ${T.a} SET ${keys.map((k) => `\`${k}\` = ?`).join(", ")}, date_edit = NOW() WHERE id = ?`, [...keys.map((k) => set[k]), id]);
			if (a.status !== "draft") await enqueue(conn, "fa_asset", id);
			if (moved) {
				const [evs] = await conn.query(`SELECT id FROM ${T.ev} WHERE id_asset = ? AND status = 'posted'`, [id]);
				for (const e of evs) await enqueue(conn, "fa_event", e.id);
				const dep = (code) => map.depreciation[code] || "";
				if (a.kind !== b.kind || dep(a.account) !== dep(account)) {
					const [rs] = await conn.query(`SELECT DISTINCT id_run FROM ${T.dep} WHERE id_asset = ?`, [id]);
					for (const r of rs) await enqueue(conn, "fa_run", r.id_run);
				}
			}
			return { id };
		}
		const idOrg = Number(b.id_organization);
		assertOrg(req, idOrg);
		const [[o]] = await conn.query(`SELECT id FROM ${T.org} WHERE id = ?`, [idOrg]);
		if (!o) throw httpErr(404, "fa.e.organization");
		await checkAccount(conn, idOrg);
		let code = String(b.code || "").trim().slice(0, 32);
		if (!code) code = (await require("./numbering").next(conn, "fa_asset", { id_organization: idOrg })).number;
		const [[dup]] = await conn.query(`SELECT id FROM ${T.a} WHERE id_organization = ? AND code = ?`, [idOrg, code]);
		if (dup) throw httpErr(409, "fa.e.duplicate");
		const row = { ...common, id_organization: idOrg, code, cost, date_acquired: b.date_acquired || null, is_opening: b.is_opening ? 1 : 0, opening_accumulated: openAcc, opening_months: openMonths, status: "draft", id_user: userId(req) };
		const keys = Object.keys(row);
		const [r] = await conn.query(`INSERT INTO ${T.a} (${keys.map((k) => `\`${k}\``).join(", ")}, date_add, date_edit) VALUES (${keys.map(() => "?").join(", ")}, NOW(), NOW())`, keys.map((k) => row[k]));
		return { id: Number(r.insertId), code };
	});
}

async function remove(req, id) {
	await ready();
	const care = require("./asset-care");
	const files = await tx(async (conn) => {
		const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!a) throw httpErr(404, "fa.e.not_found");
		assertOrg(req, a.id_organization);
		if (a.status !== "draft") throw httpErr(409, "fa.e.not_draft");
		const names = await care.filesOf(conn, a.id);
		await conn.query(`DELETE FROM ${T.a} WHERE id = ?`, [a.id]);
		return names;
	});
	await care.unlinkAll(files);
	return {};
}

/** Ввести в експлуатацію (чернетка → in_service) */
async function putInService(req, id, date) {
	await ready();
	if (!isDate(date)) throw httpErr(400, "fa.e.date");
	return tx(async (conn) => {
		const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!a) throw httpErr(404, "fa.e.not_found");
		assertOrg(req, a.id_organization);
		if (a.status !== "draft") throw httpErr(409, "fa.e.not_draft");
		if (a.date_acquired && date < ymd(a.date_acquired)) throw httpErr(400, "fa.e.before_acquired");
		if (!a.is_opening) await require("./periods").assertOpen(req, a.id_organization, date);
		// не можна ввести в місяці, за який організація вже нарахувала амортизацію (кроме введених залишком)
		const start = startPeriod({ ...a, date_in_service: date });
		const [[late]] = await conn.query(`SELECT period FROM ${T.run} WHERE id_organization = ? AND status = 'done' AND period >= ? ORDER BY period LIMIT 1`, [a.id_organization, start]);
		if (late && !a.is_opening) throw httpErr(409, "fa.e.run_exists", { period: late.period });
		await conn.query(`UPDATE ${T.a} SET status = 'in_service', date_in_service = ?, date_edit = NOW() WHERE id = ?`, [date, a.id]);
		await enqueue(conn, "fa_asset", a.id);
		return {};
	});
}

/* ═══ Документи руху ═══ */
async function saveEvent(req, b) {
	await ready();
	if (!EVENT_TYPES.includes(b.type)) throw httpErr(400, "fa.e.event_type");
	if (!isDate(b.date)) throw httpErr(400, "fa.e.date");
	return tx(async (conn) => {
		const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [Number(b.id_asset)]);
		if (!a) throw httpErr(404, "fa.e.not_found");
		assertOrg(req, a.id_organization);
		if (a.status !== "in_service") throw httpErr(409, "fa.e.not_in_service");
		if (b.date < ymd(a.date_in_service)) throw httpErr(400, "fa.e.before_service");
		if (!["units", "conservation", "reactivation"].includes(b.type)) await require("./periods").assertOpen(req, a.id_organization, b.date);
		const row = { id_asset: a.id, type: b.type, date_event: b.date, amount: null, units: null, proceeds: null, id_department_from: null, id_department_to: null, id_employee_from: null, id_employee_to: null };
		const st = await stateOf(conn, a, b.date);
		if (["improvement", "impairment"].includes(b.type)) {
			const v = numStr(b.amount, { allowEmpty: false });
			if (Number.isNaN(v) || D(v).sign() <= 0) throw httpErr(400, "fa.e.amount");
			if (b.type === "impairment" && D(v).gt(st.book)) throw httpErr(400, "fa.e.over_book");
			row.amount = v;
		} else if (b.type === "revaluation") {
			const v = numStr(b.amount, { allowEmpty: false });
			if (Number.isNaN(v) || D(v).isZero()) throw httpErr(400, "fa.e.amount");
			if (st.book.plus(v).sign() < 0) throw httpErr(400, "fa.e.over_book");
			row.amount = v;
		} else if (b.type === "units") {
			const v = numStr(b.units, { allowEmpty: false });
			if (Number.isNaN(v) || D(v).sign() <= 0) throw httpErr(400, "fa.e.units");
			row.units = v;
		} else if (b.type === "transfer") {
			const dep = Number(b.id_department_to) || null;
			const emp = Number(b.id_employee_to) || null;
			if (dep === (Number(a.id_department) || null) && emp === (Number(a.id_employee) || null)) throw httpErr(400, "fa.e.transfer");
			Object.assign(row, { id_department_from: a.id_department || null, id_department_to: dep, id_employee_from: a.id_employee || null, id_employee_to: emp });
		} else if (b.type === "disposal") {
			const v = numStr(b.proceeds, { min: 0 });
			if (Number.isNaN(v)) throw httpErr(400, "fa.e.amount");
			row.proceeds = v;
			const [[dep]] = await conn.query(`SELECT period FROM ${T.dep} WHERE id_asset = ? AND period >= ? ORDER BY period LIMIT 1`, [a.id, monthOf(b.date)]);
			if (dep) throw httpErr(409, "fa.e.depreciated_after", { period: dep.period });
		} else {
			// консервація / відновлення — чергуються
			const [[last]] = await conn.query(`SELECT type FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND type IN ('conservation', 'reactivation') ORDER BY date_event DESC, id DESC LIMIT 1`, [a.id]);
			const conserved = last && last.type === "conservation";
			if ((b.type === "conservation") === !!conserved) throw httpErr(409, "fa.e.conservation");
		}
		const [[later]] = ["transfer", "disposal"].includes(b.type) ? await conn.query(`SELECT id FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND date_event > ? LIMIT 1`, [a.id, b.date]) : [[null]];
		if (later) throw httpErr(409, "fa.e.later_events");
		const keys = Object.keys(row);
		const [r] = await conn.query(
			`INSERT INTO ${T.ev} (${keys.map((k) => `\`${k}\``).join(", ")}, note, status, id_user, date_add) VALUES (${keys.map(() => "?").join(", ")}, ?, 'posted', ?, NOW())`,
			[...keys.map((k) => row[k]), String(b.note || "").trim().slice(0, 500) || null, userId(req)]
		);
		if (b.type === "transfer") await conn.query(`UPDATE ${T.a} SET id_department = ?, id_employee = ?, date_edit = NOW() WHERE id = ?`, [row.id_department_to, row.id_employee_to, a.id]);
		if (b.type === "disposal") await conn.query(`UPDATE ${T.a} SET status = 'disposed', date_disposed = ?, date_edit = NOW() WHERE id = ?`, [b.date, a.id]);
		await enqueue(conn, "fa_event", r.insertId);
		return { id: Number(r.insertId) };
	});
}

async function cancelEvent(req, id) {
	await ready();
	return tx(async (conn) => {
		const [[e]] = await conn.query(`SELECT * FROM ${T.ev} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!e || e.status !== "posted") throw httpErr(404, "fa.e.not_found");
		const [[a]] = await conn.query(`SELECT * FROM ${T.a} WHERE id = ? FOR UPDATE`, [e.id_asset]);
		assertOrg(req, a.id_organization);
		if (!["units", "conservation", "reactivation"].includes(e.type)) await require("./periods").assertOpen(req, a.id_organization, ymd(e.date_event));
		// документ, за місяць якого вже нараховано амортизацію (крім ліквідації), скасувати не можна
		if (e.type !== "disposal") {
			const [[dep]] = await conn.query(`SELECT period FROM ${T.dep} WHERE id_asset = ? AND period >= ? ORDER BY period LIMIT 1`, [a.id, monthOf(ymd(e.date_event))]);
			if (dep) throw httpErr(409, "fa.e.depreciated_after", { period: dep.period });
		}
		if (["transfer", "disposal"].includes(e.type)) {
			const [[later]] = await conn.query(`SELECT id FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND id <> ? AND (date_event > ? OR (date_event = ? AND id > ?)) LIMIT 1`, [a.id, e.id, e.date_event, e.date_event, e.id]);
			if (later) throw httpErr(409, "fa.e.later_events");
		}
		await conn.query(`UPDATE ${T.ev} SET status = 'cancelled' WHERE id = ?`, [e.id]);
		if (e.type === "transfer") await conn.query(`UPDATE ${T.a} SET id_department = ?, id_employee = ?, date_edit = NOW() WHERE id = ?`, [e.id_department_from, e.id_employee_from, a.id]);
		if (e.type === "disposal") await conn.query(`UPDATE ${T.a} SET status = 'in_service', date_disposed = NULL, date_edit = NOW() WHERE id = ?`, [a.id]);
		await enqueue(conn, "fa_event", e.id);
		return {};
	});
}

/* ═══ Амортизація ═══ */
/** Донарахування під час вибуття малоцінного активу: усе, що ще не списано за методами 100 % і 50 / 50 */
function finalOf(a, st) {
	if (!LOW_VALUE_METHODS.includes(a.method)) return D(0);
	const rest = st.book.minus(a.salvage || 0);
	return rest.sign() > 0 ? rest.round(2) : D(0);
}

/** Сума амортизації активу за період (null — не нараховується) */
async function calcAsset(q, a, period) {
	const start = startPeriod(a);
	if (a.status === "draft" || !start || period < start || a.method === "none") return null;
	if (a.date_disposed && monthOf(ymd(a.date_disposed)) <= period) return null;
	const end = lastDay(period);
	const [[cons]] = await q.query(`SELECT type FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND type IN ('conservation', 'reactivation') AND date_event <= ? ORDER BY date_event DESC, id DESC LIMIT 1`, [a.id, end]);
	if (cons && cons.type === "conservation") return null;
	const st = await stateOf(q, a, end, period);
	const salvage = D(a.salvage || 0);
	const depreciable = st.book.minus(salvage);
	if (depreciable.sign() <= 0) return null;
	const n = Number(a.useful_months) || 0;
	const remaining = n - st.months;
	let amt;
	// 50 % у першому місяці; друга половина — під час вибуття (finalOf)
	if (a.method === "half") {
		if (st.months >= 1) return null;
		amt = depreciable.div(2, 10);
	} else if (remaining <= 1) amt = depreciable;
	else if (a.method === "straight_line") amt = depreciable.div(remaining, 10);
	else if (a.method === "declining") {
		const factor = a.rate != null && D(a.rate).sign() > 0 ? D(a.rate) : D(2);
		const db = st.book.times(factor).div(n, 10);
		const sl = depreciable.div(remaining, 10);
		amt = db.gt(sl) ? db : sl;
	} else if (a.method === "sum_of_years") amt = st.cost.minus(salvage).times(remaining).div((n * (n + 1)) / 2, 10);
	else if (a.method === "units") {
		const [[u]] = await q.query(`SELECT COALESCE(SUM(units), 0) AS u FROM ${T.ev} WHERE id_asset = ? AND status = 'posted' AND type = 'units' AND date_event >= ? AND date_event <= ?`, [a.id, period + "-01", end]);
		amt = D(a.units_total || 0).sign() > 0 ? st.cost.minus(salvage).times(u.u).div(a.units_total, 10) : D(0);
	} else if (a.method === "formula") {
		const vars = {
			asset: {
				cost: st.cost.toString(), salvage: salvage.toString(), book: st.book.toString(), accumulated: st.accumulated.toString(), depreciable: depreciable.toString(),
				useful_months: n, months_used: st.months, remaining_months: remaining, rate: a.rate == null ? "0" : String(a.rate), units_total: a.units_total == null ? "0" : String(a.units_total), kind: a.kind, group: a.group_name || "",
			},
			period,
		};
		const r = await require("./params").evaluate(a.formula, vars, { date: end, id_organization: a.id_organization });
		amt = D(formula.toJson(r) || 0);
	} else amt = D(0);
	amt = amt.round(2);
	if (amt.gt(depreciable)) amt = depreciable.round(2);
	if (amt.sign() <= 0) return null;
	return { amount: amt, cost: st.cost, accumulated_after: st.accumulated.plus(amt), months_after: st.months + 1 };
}

async function runs(req, idOrg) {
	await ready();
	assertOrg(req, idOrg);
	const [rows] = await pool.query(`SELECT r.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.run} r LEFT JOIN \`${P}users\` u ON u.id = r.id_user WHERE r.id_organization = ? ORDER BY r.period DESC, r.id DESC LIMIT 120`, [Number(idOrg)]);
	return { rows: rows.map((r) => ({ id: Number(r.id), period: r.period, status: r.status, assets: Number(r.assets), amount: String(r.amount), user: r.user || "", date_add: r.date_add })) };
}

async function runDetails(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.run} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "fa.e.not_found");
	assertOrg(req, r.id_organization);
	const [rows] = await pool.query(
		`SELECT x.*, a.code, a.name, a.kind, a.method, dp.name AS department FROM ${T.dep} x JOIN ${T.a} a ON a.id = x.id_asset LEFT JOIN \`${P}company_departments\` dp ON dp.id = x.id_department WHERE x.id_run = ? ORDER BY a.code`,
		[r.id]
	);
	return { run: { id: Number(r.id), period: r.period, status: r.status, amount: String(r.amount) }, rows: rows.map((x) => ({ id_asset: Number(x.id_asset), code: x.code, name: x.name, kind: x.kind, method: x.method, department: x.department || "", amount: String(x.amount), cost: String(x.cost), accumulated: String(x.accumulated_after), months: Number(x.months_after) })) };
}

/** Нарахувати амортизацію організації за місяць */
async function run(req, idOrg, period, { preview = false } = {}) {
	await ready();
	idOrg = Number(idOrg);
	assertOrg(req, idOrg);
	if (!isPeriod(period)) throw httpErr(400, "fa.e.period");
	const end = lastDay(period);
	if (!preview) await require("./periods").assertOpen(req, idOrg, end);
	return tx(async (conn) => {
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [idOrg]);
		const [[last]] = await conn.query(`SELECT period FROM ${T.run} WHERE id_organization = ? AND status = 'done' ORDER BY period DESC LIMIT 1`, [idOrg]);
		if (last && last.period >= period) throw httpErr(409, last.period === period ? "fa.e.run_done" : "fa.e.run_later", { period: last.period });
		if (last && last.period < addMonths(period, -1)) throw httpErr(409, "fa.e.run_gap", { period: addMonths(last.period, 1) });
		const [assets] = await conn.query(`SELECT * FROM ${T.a} WHERE id_organization = ? AND status IN ('in_service', 'disposed') ORDER BY code FOR UPDATE`, [idOrg]);
		const rows = [];
		let total = D(0);
		for (const a of assets) {
			const c = await calcAsset(conn, a, period);
			if (!c) continue;
			total = total.plus(c.amount);
			rows.push({ a, c });
		}
		if (preview) {
			await conn.rollback();
			return { preview: true, period, amount: total.toString(), rows: rows.map(({ a, c }) => ({ id_asset: Number(a.id), code: a.code, name: a.name, kind: a.kind, method: a.method, amount: c.amount.toString(), cost: c.cost.toString(), accumulated: c.accumulated_after.toString(), months: c.months_after })) };
		}
		const [r] = await conn.query(`INSERT INTO ${T.run} (id_organization, period, status, assets, amount, id_user, date_add) VALUES (?, ?, 'done', ?, ?, ?, NOW())`, [idOrg, period, rows.length, total.toString(), userId(req)]);
		const idRun = Number(r.insertId);
		if (rows.length)
			await conn.query(`INSERT INTO ${T.dep} (id_asset, period, id_run, id_department, purpose, amount, cost, accumulated_after, months_after) VALUES ?`, [
				rows.map(({ a, c }) => [a.id, period, idRun, a.id_department || null, a.purpose || "admin", c.amount.toString(), c.cost.toString(), c.accumulated_after.toString(), c.months_after]),
			]);
		await enqueue(conn, "fa_run", idRun);
		return { id: idRun, period, assets: rows.length, amount: total.toString() };
	});
}

/** Скасувати останнє нарахування організації */
async function cancelRun(req, id) {
	await ready();
	const [[r0]] = await pool.query(`SELECT * FROM ${T.run} WHERE id = ?`, [Number(id)]);
	if (!r0 || r0.status !== "done") throw httpErr(404, "fa.e.not_found");
	assertOrg(req, r0.id_organization);
	await require("./periods").assertOpen(req, r0.id_organization, lastDay(r0.period));
	return tx(async (conn) => {
		const [[r]] = await conn.query(`SELECT * FROM ${T.run} WHERE id = ? FOR UPDATE`, [r0.id]);
		if (!r || r.status !== "done") throw httpErr(404, "fa.e.not_found");
		const [[later]] = await conn.query(`SELECT period FROM ${T.run} WHERE id_organization = ? AND status = 'done' AND period > ? LIMIT 1`, [r.id_organization, r.period]);
		if (later) throw httpErr(409, "fa.e.run_later", { period: later.period });
		await conn.query(`DELETE FROM ${T.dep} WHERE id_run = ?`, [r.id]);
		await conn.query(`UPDATE ${T.run} SET status = 'cancelled' WHERE id = ?`, [r.id]);
		await enqueue(conn, "fa_run", r.id);
		return {};
	});
}

/* ═══ Провайдери проведень (L5) ═══ */
/** map — рахунки плану організації (chartOf); account — рахунок картки, account_dep — рахунок зносу, якщо він залежить від рахунку вартості */
function assetVars(a, map = null) {
	const account = a.account || "";
	return {
		id: Number(a.id), code: a.code, name: a.name, kind: a.kind, intangible: a.kind === "intangible", low_value: a.kind === "low_value", purpose: a.purpose || "admin", group: a.group_name || "", account, account_dep: (account && map && map.depreciation[account]) || "",
		department: Number(a.id_department) || null, employee: Number(a.id_employee) || null, supplier: Number(a.id_supplier) || null, cost: String(a.cost),
	};
}
/** Групи нарахування: вид × рахунок зносу × підрозділ × призначення */
function depGroups(rows, map) {
	const out = new Map();
	for (const r of rows) {
		const dep = (r.account && map.depreciation[r.account]) || "";
		const k = [r.kind, dep, Number(r.id_department) || 0, r.purpose].join(":");
		const x = out.get(k);
		if (x) ((x.amount = D(x.amount).plus(r.amount).toString()), (x.n += Number(r.n)));
		else out.set(k, { kind: r.kind, account_dep: dep, id_department: r.id_department, purpose: r.purpose, amount: String(r.amount), n: Number(r.n) });
	}
	return [...out.values()];
}
function registerProviders() {
	const posting = require("./posting");
	posting.registerProvider("fa_asset", {
		docTypes: ["fa_in_service"],
		async load(id) {
			const [[a]] = await pool.query(`SELECT * FROM ${T.a} WHERE id = ?`, [Number(id)]);
			if (!a || a.status === "draft" || a.is_opening || !a.date_in_service) return [];
			const d = ymd(a.date_in_service);
			return [{ doc_type: "fa_in_service", ref: String(a.id), id_organization: Number(a.id_organization), date: d, date_doc: d, description: `${a.code} · ${a.name}`, vars: { asset: assetVars(a, (await chartOf(a.id_organization)).map) } }];
		},
		async list(from, to, idOrg) {
			const [rows] = await pool.query(`SELECT id FROM ${T.a} WHERE date_in_service >= ? AND date_in_service <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from, to, idOrg] : [from, to]);
			return rows.map((r) => Number(r.id));
		},
	});
	posting.registerProvider("fa_event", {
		docTypes: ["fa_improvement", "fa_revaluation", "fa_impairment", "fa_transfer", "fa_disposal"],
		async load(id) {
			const [[e]] = await pool.query(`SELECT * FROM ${T.ev} WHERE id = ?`, [Number(id)]);
			if (!e || e.status !== "posted" || ["units", "conservation", "reactivation"].includes(e.type)) return [];
			const [[a]] = await pool.query(`SELECT * FROM ${T.a} WHERE id = ?`, [e.id_asset]);
			if (!a) return [];
			const d = ymd(e.date_event);
			const st = await stateOf(pool, a, e.type === "disposal" || e.type === "transfer" ? d : addDays(d, -1));
			const last = e.type === "disposal" ? finalOf(a, st) : D(0);
			const event = {
				id: Number(e.id), type: e.type, amount: e.amount == null ? "0" : String(e.amount), proceeds: e.proceeds == null ? "0" : String(e.proceeds),
				cost: st.cost.toString(), accumulated: st.accumulated.plus(last).toString(), book: st.book.minus(last).toString(), final_depreciation: last.toString(),
				department_from: Number(e.id_department_from) || 0, department_to: Number(e.id_department_to) || 0,
			};
			return [{ doc_type: `fa_${e.type}`, ref: String(e.id), id_organization: Number(a.id_organization), date: d, date_doc: d, description: `${a.code} · ${a.name}`, vars: { asset: assetVars(a, (await chartOf(a.id_organization)).map), event } }];
		},
		async list(from, to, idOrg) {
			const [rows] = await pool.query(
				`SELECT e.id FROM ${T.ev} e JOIN ${T.a} a ON a.id = e.id_asset WHERE e.date_event >= ? AND e.date_event <= ?${idOrg ? " AND a.id_organization = ?" : ""}`,
				idOrg ? [from, to, idOrg] : [from, to]
			);
			return rows.map((r) => Number(r.id));
		},
	});
	posting.registerProvider("fa_run", {
		docTypes: ["fa_depreciation"],
		async load(id) {
			const [[r]] = await pool.query(`SELECT * FROM ${T.run} WHERE id = ?`, [Number(id)]);
			if (!r || r.status !== "done") return [];
			const [rows] = await pool.query(
				`SELECT a.kind, a.account, x.id_department, x.purpose, SUM(x.amount) AS amount, COUNT(*) AS n FROM ${T.dep} x JOIN ${T.a} a ON a.id = x.id_asset WHERE x.id_run = ? GROUP BY a.kind, a.account, x.id_department, x.purpose ORDER BY a.kind, x.id_department, x.purpose, a.account`,
				[r.id]
			);
			const groups = depGroups(rows, (await chartOf(r.id_organization)).map);
			const d = lastDay(r.period);
			return groups.map((g) => ({
				doc_type: "fa_depreciation",
				ref: `${r.id}.${{ intangible: "i", low_value: "l" }[g.kind] || "t"}.${Number(g.id_department) || 0}${g.purpose === "admin" ? "" : `.${g.purpose}`}${g.account_dep ? `.${g.account_dep}` : ""}`,
				id_organization: Number(r.id_organization),
				date: d,
				date_doc: d,
				description: r.period,
				vars: { dep: { run: Number(r.id), period: r.period, amount: String(g.amount), assets: Number(g.n), kind: g.kind, intangible: g.kind === "intangible", low_value: g.kind === "low_value", purpose: g.purpose || "admin", account_dep: g.account_dep, department: Number(g.id_department) || null } },
			}));
		},
		async list(from, to, idOrg) {
			const [rows] = await pool.query(`SELECT id FROM ${T.run} WHERE period >= ? AND period <= ?${idOrg ? " AND id_organization = ?" : ""}`, idOrg ? [from.slice(0, 7), to.slice(0, 7), idOrg] : [from.slice(0, 7), to.slice(0, 7)]);
			return rows.map((r) => Number(r.id));
		},
	});
}
function addDays(d, n) {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
}
registerProviders();

module.exports = {
	ready, KINDS, METHODS, LOW_VALUE_METHODS, PURPOSES, finalOf, assetVars, registerAccounts, chartOf, accountOptions, depGroups, assertOrg, orgClause, STARTS, EVENT_TYPES, STATUSES, stateOf, list, get, save, remove, putInService, saveEvent, cancelEvent, calcAsset, run, runs, runDetails, cancelRun, lastDay, addMonths,
};
