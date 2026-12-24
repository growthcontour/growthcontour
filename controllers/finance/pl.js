"use strict";

/**
 * Управлінський P&L (етап F9 обліку): доходи, витрати і прибуток без бухгалтерського обліку, в основній валюті.
 *
 * Метод нарахування для продажів, касовий — для інших витрат і доходів:
 *   sales     — виручка замовлень без податку (total − total_tax) на дату визнання продажу — як у взаєморозрахунках:
 *               налаштування accrual_on "shipped" (перший статус з позначкою "відвантажено") або "created" (дата замовлення);
 *   returns   — повернення по таких замовленнях (сума без податку, на дату повернення);
 *   cogs      — собівартість проданого: кількість × cost_price рядків замовлення мінус собівартість повернених рядків;
 *   fees      — комісії маркетплейсів замовлень (orders_fees);
 *   direct    — (налаштування receipts) надходження від покупців без замовлення — виручка послуг / угод;
 *   expense   — видачі й комісії з грошима за статтями операційної діяльності (надходження за статтею витрат зменшують її);
 *   taxes     — статті taxes, tax_income, tax_simplified (окремим рядком після EBITDA);
 *   income    — інші надходження (статті надходжень, крім продажів);
 *   depreciation — (налаштування depreciation) амортизація необоротних активів з місячних нарахувань;
 *   interest  — стаття interest: відсотки за позиками. Прибуток до них, амортизації й податків — EBITDA.
 * Внутрішньогрупові обороти (контрагент — інша організація системи: organizations.id_client / id_supplier) за потреби
 * не враховуються — фільтр external.
 * Не входять (типово): переміщення, оплати постачальникам (товар — через собівартість), повернення покупцям (через returns),
 * надходження від покупців (через виручку замовлень), фінансова й інвестиційна діяльність. Кожну статтю можна
 * явно увімкнути або вимкнути в налаштуваннях (finance_settings, ключ "pl").
 *
 * Колонки: періоди (місяць / квартал / рік) або розріз за період: організація, канал продажу, менеджер, відділ,
 * угода, проєкт. Менеджер замовлення — відповідальний; операції — працівник операції. Угода — договір з угодою
 * (замовлення й операції з договором) або операція, прив'язана до угоди; проєкт — проєкт цієї угоди або операції.
 *
 * Право finance.pl: view — звіт і розшифровка; edit — налаштування.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const i18n = require("../../config/i18n/i18n");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	o: `\`${P}orders\``,
	oi: `\`${P}orders_items\``,
	of: `\`${P}orders_fees\``,
	r: `\`${P}orders_refunds\``,
	ri: `\`${P}orders_refunds_items\``,
	h: `\`${P}orders_status_history\``,
	st: `\`${P}orders_status\``,
	ops: `\`${P}money_operations\``,
	items: `\`${P}money_cashflow_items\``,
	c: `\`${P}contracts\``,
	set: `\`${P}finance_settings\``,
	org: `\`${P}organizations\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const LOCALE = process.env.APP_LOCALE || "uk";
const tSys = (phrase, vars) => i18n.__({ phrase, locale: LOCALE }, vars || {});
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const PERIODS = ["month", "quarter", "year"];
const DIMS = ["organization", "channel", "manager", "department", "deal", "project"];
// ПДВ не є витратою: виручка рахується без податку
const AUTO_EXCLUDE = ["transfer", "suppliers", "refunds", "sales", "tax_vat"];
// Податки з доходу і прибутку — після EBITDA; внески й податки із зарплати лишаються у витратах
const TAX_ITEMS = ["taxes", "tax_income", "tax_simplified"];
const MAX_COLS = 60;

/* ═══ Право ═══ */
const PAGE = "finance.pl";
const PAGE_NAMES = { en: "Profit and loss", uk: "Прибутки і збитки", de: "Gewinn und Verlust", es: "Pérdidas y ganancias", fr: "Compte de résultat", it: "Conto economico", pl: "Zyski i straty", nl: "Winst en verlies", pt: "Lucros e perdas", ja: "損益", ko: "손익", zh: "损益" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			await require("./money").ready();
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'finance'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 8)`, [PAGE, parent ? parent.id : null]);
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
function orgSql(req, col, idOrg) {
	const a = allowedOf(req);
	let sql = "";
	const params = [];
	if (a) {
		if (!a.length) return { sql: " AND 1 = 0", params: [] };
		sql += ` AND ${col} IN (?)`;
		params.push(a);
	}
	if (idOrg) {
		if (a && !a.includes(idOrg)) throw httpErr(403, "pl.e.forbidden");
		sql += ` AND ${col} = ?`;
		params.push(idOrg);
	}
	return { sql, params };
}

function today() {
	const tz = require("../../core/timezone").TZ;
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function addDays(d, n) {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
}

/* ═══ Налаштування ═══ */
let settingsCache = null;
async function getSettings() {
	if (settingsCache && Date.now() - settingsCache.at < 60000) return settingsCache.v;
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'pl'`).catch(() => [[null]]);
	let v = {};
	try {
		v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	} catch (e) {}
	const items = {};
	for (const [k, x] of Object.entries(v.items || {})) if (Number(k) > 0 && ["include", "exclude"].includes(x)) items[Number(k)] = x;
	const out = { items, receipts: !!v.receipts, depreciation: !!v.depreciation };
	settingsCache = { at: Date.now(), v: out };
	return out;
}
async function saveSettings(b, idUser) {
	const items = {};
	for (const x of Array.isArray(b.items) ? b.items : []) if (Number(x.id) > 0 && ["include", "exclude"].includes(x.mode)) items[Number(x.id)] = x.mode;
	const v = { items, receipts: !!b.receipts, depreciation: !!b.depreciation };
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('pl', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), idUser || null]);
	settingsCache = null;
	return getSettings();
}

/** Статті з типовим і фактичним режимом для налаштувань */
async function itemModes(lang) {
	const s = await getSettings();
	const [rows] = await pool.query(`SELECT id, code, name, direction, activity, active FROM ${T.items} ORDER BY sort_order, name`);
	return rows.map((r) => {
		const auto = (r.activity === "operating" && !AUTO_EXCLUDE.includes(r.code)) || r.code === "interest" ? "include" : "exclude";
		return { id: Number(r.id), code: r.code, name: require("./money").itemName(r.code, r.name, lang), direction: r.direction, active: !!r.active, auto, mode: s.items[Number(r.id)] || "auto", effective: s.items[Number(r.id)] || auto };
	});
}

/* ═══ Факти ═══ */

/**
 * Усі факти періоду: { line, item, date, amount (Dec, основна валюта, знак — у напрямі рядка), org, channel, manager, emp, deal, ref }.
 */
async function collect(req, { from, to, idOrg, external = false }) {
	const sset = await require("./settlements").getSettings();
	const s = await getSettings();
	const base = await require("../orders/currency").getBase();
	const facts = [];
	const warn = { no_cost: 0, no_rate: 0 };
	const untilSql = addDays(to, 1);
	const own = external ? await ownParties() : { clients: new Set(), suppliers: new Set() };
	const inner = (x) => own.clients.has(Number(x.id_client)) || own.suppliers.has(Number(x.id_supplier));

	// Замовлення: дата визнання
	const oo = orgSql(req, "o.id_organization", idOrg);
	const shipped = sset.accrual_on !== "created";
	const dateExpr = shipped ? "COALESCE(sd.d, o.date_order_day)" : "o.date_order_day";
	const shippedJoin = shipped
		? `LEFT JOIN (SELECT h.id_order, DATE(MIN(h.date_add)) AS d FROM ${T.h} h JOIN ${T.st} st ON st.id = h.id_status AND st.shipped = 1 GROUP BY h.id_order) sd ON sd.id_order = o.id`
		: "";
	const accrued = `o.deleted_at IS NULL AND o.is_canceled = 0${shipped ? " AND o.is_shipped = 1" : ""}`;
	const [orders] = await pool.query(
		`SELECT o.id, o.reference, o.id_organization, o.source_channel, o.id_user, o.id_client, o.total, o.total_tax, o.total_base, o.currency_rate, c.id_deal,
		        ${dateExpr} AS d,
		        (SELECT SUM(i.quantity * i.cost_price) FROM ${T.oi} i WHERE i.id_order = o.id AND i.cost_price IS NOT NULL) AS cogs,
		        (SELECT COUNT(*) FROM ${T.oi} i WHERE i.id_order = o.id AND i.cost_price IS NULL AND i.type = 'product') AS no_cost,
		        (SELECT SUM(f.amount) FROM ${T.of} f WHERE f.id_order = o.id) AS fees
		   FROM ${T.o} o ${shippedJoin} LEFT JOIN ${T.c} c ON c.id = o.id_contract
		  WHERE ${accrued} AND ${dateExpr} >= ? AND ${dateExpr} < ?${oo.sql}`,
		[from, untilSql, ...oo.params]
	);
	const rate = (o) => {
		const t = money.D(o.total);
		if (t.sign() > 0 && money.D(o.total_base).sign() > 0) return { num: money.D(o.total_base), den: t };
		return { num: money.D(o.currency_rate || 1), den: money.D(1) };
	};
	const toBase = (amount, r) => money.D(amount).times(r.num).div(r.den, 4);
	const netShare = (o) => {
		const t = money.D(o.total);
		return t.sign() > 0 ? { num: t.minus(o.total_tax || 0), den: t } : { num: money.D(1), den: money.D(1) };
	};
	for (const o of orders) {
		if (inner(o)) continue;
		const dims = { org: Number(o.id_organization) || 0, channel: o.source_channel || "", manager: Number(o.id_user) || 0, deal: Number(o.id_deal) || 0, project: 0 };
		const ref = { type: "order", id: Number(o.id), label: o.reference || `#${o.id}` };
		const r = rate(o);
		const d = ymd(o.d);
		facts.push({ line: "sales", date: d, amount: toBase(money.D(o.total).minus(o.total_tax || 0), r), ...dims, ref });
		if (o.cogs !== null && o.cogs !== undefined) facts.push({ line: "cogs", date: d, amount: money.D(o.cogs), ...dims, ref });
		if (Number(o.fees)) facts.push({ line: "fees", date: d, amount: toBase(o.fees, r), ...dims, ref });
		warn.no_cost += Number(o.no_cost) || 0;
	}

	// Повернення по визнаних замовленнях
	const [refunds] = await pool.query(
		`SELECT r.id, r.number, r.amount, r.amount_base, DATE(r.date_add) AS d, o.id AS id_order, o.reference, o.id_organization, o.source_channel, o.id_user, o.id_client, o.total, o.total_tax, o.total_base, o.currency_rate, c.id_deal,
		        (SELECT SUM(ri.quantity * oi.cost_price) FROM ${T.ri} ri JOIN ${T.oi} oi ON oi.id = ri.id_order_item WHERE ri.id_refund = r.id AND oi.cost_price IS NOT NULL) AS cogs
		   FROM ${T.r} r JOIN ${T.o} o ON o.id = r.id_order LEFT JOIN ${T.c} c ON c.id = o.id_contract
		  WHERE ${accrued} AND r.amount > 0 AND r.date_add >= ? AND r.date_add < ?${oo.sql}`,
		[from, untilSql, ...oo.params]
	);
	for (const x of refunds) {
		if (inner(x)) continue;
		const dims = { org: Number(x.id_organization) || 0, channel: x.source_channel || "", manager: Number(x.id_user) || 0, deal: Number(x.id_deal) || 0, project: 0 };
		const ref = { type: "order", id: Number(x.id_order), label: x.number || x.reference || `#${x.id_order}` };
		const ns = netShare(x);
		const gross = money.D(x.amount_base).sign() > 0 ? money.D(x.amount_base) : toBase(x.amount, rate(x));
		facts.push({ line: "returns", date: ymd(x.d), amount: gross.times(ns.num).div(ns.den, 4), ...dims, ref });
		if (x.cogs !== null && x.cogs !== undefined) facts.push({ line: "cogs", date: ymd(x.d), amount: money.D(x.cogs).neg(), ...dims, ref });
	}

	// Операції з грошима
	const modes = new Map((await itemModes(req.getLocale && req.getLocale())).map((i) => [i.id, i]));
	const om = orgSql(req, "m.id_organization", idOrg);
	const [ops] = await pool.query(
		`SELECT m.id, m.number, m.type, DATE(m.op_date) AS d, m.id_organization, m.id_cashflow_item, m.amount, m.currency, m.amount_base, m.entity, m.id_entity, m.id_employee, m.id_client, m.id_supplier, c.id_deal,
		        COALESCE(cl.display_name, sp.name, m.counterparty) AS party, m.description
		   FROM ${T.ops} m LEFT JOIN ${T.c} c ON c.id = m.id_contract
		   LEFT JOIN \`${P}clients\` cl ON cl.id = m.id_client LEFT JOIN \`${P}products_suppliers\` sp ON sp.id = m.id_supplier
		  WHERE m.status = 'posted' AND m.type IN ('receipt', 'payment', 'fee') AND m.op_date >= ? AND m.op_date < ?${om.sql}`,
		[from, untilSql, ...om.params]
	);
	for (const m of ops) {
		if (inner(m)) continue;
		const it = m.id_cashflow_item ? modes.get(Number(m.id_cashflow_item)) : null;
		const isIn = m.type === "receipt";
		let line = null;
		let sign = 1;
		if (it && it.code === "sales" && isIn && s.receipts && m.entity !== "order" && !s.items[it.id]) line = "direct";
		else if (it) {
			if (it.effective !== "include") continue;
			const dir = it.direction === "both" ? (isIn ? "in" : "out") : it.direction;
			line = dir === "in" ? "income" : TAX_ITEMS.includes(it.code) ? "taxes" : it.code === "interest" ? "interest" : "expense";
			sign = (dir === "in") === isIn ? 1 : -1;
		} else {
			if (isIn) continue; // надходження без статті — найчастіше гроші покупців, вони вже у виручці
			line = "expense";
		}
		let amount;
		if (m.amount_base !== null && m.amount_base !== undefined) amount = money.D(m.amount_base);
		else if (m.currency === base) amount = money.D(m.amount);
		else {
			warn.no_rate++;
			continue;
		}
		facts.push({
			line,
			item: it ? it.id : 0,
			date: ymd(m.d),
			amount: amount.times(sign),
			org: Number(m.id_organization) || 0,
			channel: "",
			manager: Number(m.id_employee) || 0,
			deal: m.entity === "deal" ? Number(m.id_entity) : Number(m.id_deal) || 0,
			project: m.entity === "project" ? Number(m.id_entity) : 0,
			ref: { type: "op", id: Number(m.id), label: m.number, party: m.party || "", note: m.description || "" },
		});
	}

	// Амортизація: проведені місячні нарахування, датою кінця місяця
	if (s.depreciation) {
		const od = orgSql(req, "r.id_organization", idOrg);
		const [dep] = await pool.query(
			`SELECT r.id, r.period, r.id_organization, g.base_currency, d.id_department, SUM(d.amount) AS amount FROM \`${P}fa_depreciation\` d JOIN \`${P}fa_runs\` r ON r.id = d.id_run JOIN ${T.org} g ON g.id = r.id_organization
			  WHERE r.status = 'done' AND r.period >= ? AND r.period <= ?${od.sql} GROUP BY r.id, r.period, r.id_organization, g.base_currency, d.id_department`,
			[from.slice(0, 7), to.slice(0, 7), ...od.params]
		);
		for (const d of dep) {
			const [y, mo] = d.period.split("-").map(Number);
			const date = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
			if (date < from || date > to) continue;
			let amount = money.D(d.amount);
			if (d.base_currency && d.base_currency !== base)
				try {
					amount = (await require("./rates").convert(d.amount, d.base_currency, base, date)).amount;
				} catch (e) {
					if (!e.status) throw e;
					warn.no_rate++;
					continue;
				}
			facts.push({ line: "depreciation", date, amount, org: Number(d.id_organization), channel: "", manager: 0, deal: 0, project: 0, department: Number(d.id_department) || 0, ref: { type: "fa_run", id: Number(d.id), label: d.period } });
		}
	}

	// Проєкт угоди, відділ менеджера
	const deals = [...new Set(facts.filter((f) => f.deal && !f.project).map((f) => f.deal))];
	if (deals.length) {
		const [pr] = await pool.query(`SELECT id, id_deal FROM \`${P}projects\` WHERE id_deal IN (?) ORDER BY id`, [deals]);
		const byDeal = new Map();
		pr.forEach((p) => !byDeal.has(Number(p.id_deal)) && byDeal.set(Number(p.id_deal), Number(p.id)));
		facts.forEach((f) => !f.project && f.deal && byDeal.has(f.deal) && (f.project = byDeal.get(f.deal)));
	}
	const users = [...new Set(facts.map((f) => f.manager).filter(Boolean))];
	const dept = new Map();
	if (users.length) (await pool.query(`SELECT id, id_department FROM \`${P}users\` WHERE id IN (?)`, [users]))[0].forEach((u) => dept.set(Number(u.id), Number(u.id_department) || 0));
	facts.forEach((f) => (f.department = f.department || dept.get(f.manager) || 0));
	return { facts, warn, base, accrual_on: sset.accrual_on };
}

/** Власні організації як клієнти й постачальники: операції з ними — внутрішньогрупові */
async function ownParties() {
	const [rows] = await pool.query(`SELECT id_client, id_supplier FROM ${T.org} WHERE id_client IS NOT NULL OR id_supplier IS NOT NULL`);
	return { clients: new Set(rows.map((r) => Number(r.id_client)).filter(Boolean)), suppliers: new Set(rows.map((r) => Number(r.id_supplier)).filter(Boolean)) };
}

/* ═══ Колонки ═══ */
function periodKey(d, by) {
	if (by === "year") return d.slice(0, 4);
	if (by === "quarter") return `${d.slice(0, 4)}-Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;
	return d.slice(0, 7);
}
function periodColumns(from, to, by) {
	const out = [];
	let d = from.slice(0, 8) + "01";
	while (d <= to && out.length < 400) {
		const k = periodKey(d, by);
		if (!out.length || out[out.length - 1].key !== k) out.push({ key: k });
		const t = new Date(d + "T00:00:00Z");
		t.setUTCMonth(t.getUTCMonth() + 1);
		d = t.toISOString().slice(0, 10);
	}
	return out;
}
const DIM_FIELD = { organization: "org", channel: "channel", manager: "manager", department: "department", deal: "deal", project: "project" };

async function dimNames(dim, keys) {
	const ids = keys.filter((k) => k && k !== "0").map(Number).filter(Boolean);
	if (!ids.length) return new Map();
	const q = {
		organization: `SELECT id, name_short AS name FROM ${T.org} WHERE id IN (?)`,
		manager: `SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM \`${P}users\` WHERE id IN (?)`,
		department: `SELECT id, name FROM \`${P}company_departments\` WHERE id IN (?)`,
		deal: `SELECT id, title AS name FROM \`${P}deals\` WHERE id IN (?)`,
		project: `SELECT id, name FROM \`${P}projects\` WHERE id IN (?)`,
	}[dim];
	if (!q) return new Map();
	const [rows] = await pool.query(q, [ids]);
	return new Map(rows.map((r) => [String(r.id), r.name || `#${r.id}`]));
}

function parseFilter(f) {
	const t = today();
	const from = isDate(f.from) ? f.from : t.slice(0, 4) + "-01-01";
	const to = isDate(f.to) ? f.to : t;
	if (to < from) throw httpErr(400, "pl.e.dates");
	if (new Date(to) - new Date(from) > 1000 * 86400 * 366 * 5) throw httpErr(400, "pl.e.range");
	const by = PERIODS.includes(f.by) || DIMS.includes(f.by) ? f.by : "month";
	return { from, to, by, idOrg: Number(f.id_organization) || null, external: !!f.external };
}

/** Колонка факту (ключ) для режиму by */
const colKey = (fact, by) => (PERIODS.includes(by) ? periodKey(fact.date, by) : String(fact[DIM_FIELD[by]] || (by === "channel" ? "" : "0")));

/* ═══ Звіт ═══ */
async function report(req, f = {}) {
	await ready();
	const flt = parseFilter(f);
	const { facts, warn, base, accrual_on } = await collect(req, flt);
	const dp = money.decimalsOf(base);
	let cols;
	if (PERIODS.includes(flt.by)) cols = periodColumns(flt.from, flt.to, flt.by).map((c) => ({ key: c.key, label: c.key }));
	else {
		// Розріз: колонки за виручкою (спадання), "не визначено" — в кінці
		const tot = new Map();
		for (const x of facts) {
			const k = colKey(x, flt.by);
			const v = x.line === "sales" || x.line === "direct" ? x.amount : money.D(0);
			tot.set(k, (tot.get(k) || money.D(0)).plus(v));
		}
		const empty = flt.by === "channel" ? "" : "0";
		let keys = [...tot.keys()].filter((k) => k !== empty).sort((a, b) => tot.get(b).cmp(tot.get(a)));
		let other = false;
		if (keys.length > MAX_COLS) {
			keys = keys.slice(0, MAX_COLS);
			other = true;
		}
		const names = await dimNames(flt.by, keys);
		cols = keys.map((k) => ({ key: k, label: flt.by === "channel" ? k : names.get(k) || `#${k}` }));
		if (tot.has(empty)) cols.push({ key: empty, label: tSys("pl.unassigned"), muted: true });
		if (other) cols.push({ key: "__other", label: tSys("pl.other"), muted: true });
	}
	const idx = new Map(cols.map((c, i) => [c.key, i]));
	const n = cols.length;
	const zero = () => Array.from({ length: n + 1 }, () => money.D(0)); // + "Разом"
	const lines = { sales: zero(), direct: zero(), returns: zero(), cogs: zero(), fees: zero(), income: zero(), depreciation: zero(), interest: zero(), taxes: zero() };
	const exp = new Map();
	const names = new Map((await itemModes(req.getLocale && req.getLocale())).map((i) => [i.id, i.name]));
	for (const x of facts) {
		let i = idx.get(colKey(x, flt.by));
		if (i === undefined) i = idx.get("__other");
		if (i === undefined) continue;
		let arr;
		if (x.line === "expense") {
			if (!exp.has(x.item)) exp.set(x.item, zero());
			arr = exp.get(x.item);
		} else arr = lines[x.line];
		arr[i] = arr[i].plus(x.amount);
		arr[n] = arr[n].plus(x.amount);
	}
	const op = (a, b, fn) => a.map((v, i) => fn(v, b[i]));
	const add = (a, b) => op(a, b, (x, y) => x.plus(y));
	const sub = (a, b) => op(a, b, (x, y) => x.minus(y));
	const revenue = sub(add(lines.sales, lines.direct), lines.returns);
	const gross = sub(revenue, lines.cogs);
	let opex = zero();
	for (const v of exp.values()) opex = add(opex, v);
	const operating = sub(sub(gross, lines.fees), opex);
	const ebitda = add(operating, lines.income);
	const net = sub(sub(sub(ebitda, lines.depreciation), lines.interest), lines.taxes);
	const pct = (a, b) => a.map((v, i) => (b[i].isZero() ? null : Number(v.times(10000).div(b[i], 0).toString()) / 100));
	const fx = (a) => a.map((v) => v.toFixed(dp));
	const rows = [];
	const row = (key, kind, values, extra = {}) => rows.push({ key, kind, label: extra.label || tSys(`pl.row.${key}`), values: kind === "pct" ? values : fx(values), ...extra });
	row("sales", "line", lines.sales, { line: "sales" });
	if (lines.direct[n].sign() !== 0 || (await getSettings()).receipts) row("direct", "line", lines.direct, { line: "direct" });
	row("returns", "line", lines.returns.map((v) => v.neg()), { line: "returns" });
	row("revenue", "total", revenue);
	row("cogs", "line", lines.cogs.map((v) => v.neg()), { line: "cogs" });
	row("gross", "total", gross);
	row("gross_pct", "pct", pct(gross, revenue));
	row("fees", "line", lines.fees.map((v) => v.neg()), { line: "fees" });
	const expRows = [...exp.entries()].sort((a, b) => b[1][n].cmp(a[1][n]));
	row("opex", "group", opex.map((v) => v.neg()));
	for (const [id, v] of expRows) rows.push({ key: `item_${id}`, kind: "item", line: "expense", item: id, label: id ? names.get(id) || `#${id}` : tSys("pl.no_item"), values: fx(v.map((x) => x.neg())) });
	row("operating", "total", operating);
	row("income", "line", lines.income, { line: "income" });
	row("ebitda", "total", ebitda);
	row("ebitda_pct", "pct", pct(ebitda, revenue));
	if ((await getSettings()).depreciation) row("depreciation", "line", lines.depreciation.map((v) => v.neg()), { line: "depreciation" });
	if (lines.interest[n].sign() !== 0) row("interest", "line", lines.interest.map((v) => v.neg()), { line: "interest" });
	row("taxes", "line", lines.taxes.map((v) => v.neg()), { line: "taxes" });
	row("net", "total", net, { strong: true });
	row("net_pct", "pct", pct(net, revenue));
	return {
		from: flt.from,
		to: flt.to,
		by: flt.by,
		base,
		accrual_on,
		columns: cols,
		rows,
		warnings: warn,
	};
}

/** Розшифровка клітинки: f + line (+ item) + col (ключ колонки або "__total") */
async function detail(req, f = {}) {
	await ready();
	const flt = parseFilter(f);
	const { facts, base } = await collect(req, flt);
	const dp = money.decimalsOf(base);
	const want = (x) => {
		if (f.line === "expense") {
			if (x.line !== "expense" || (f.item !== undefined && f.item !== null && Number(f.item) !== x.item)) return false;
		} else if (f.line === "cogs") {
			if (x.line !== "cogs") return false;
		} else if (x.line !== f.line) return false;
		return f.col === "__total" || colKey(x, flt.by) === String(f.col);
	};
	const list = facts.filter(want);
	const agg = new Map();
	for (const x of list) {
		const k = `${x.ref.type}:${x.ref.id}`;
		if (!agg.has(k)) agg.set(k, { ...x.ref, date: x.date, amount: money.D(0) });
		const a = agg.get(k);
		a.amount = a.amount.plus(x.amount);
		if (x.date > a.date) a.date = x.date;
	}
	const rows = [...agg.values()].sort((a, b) => b.amount.abs().cmp(a.amount.abs()));
	let total = money.D(0);
	rows.forEach((r) => (total = total.plus(r.amount)));
	return {
		count: rows.length,
		total: total.toFixed(dp),
		rows: rows.slice(0, 500).map((r) => ({ ...r, amount: r.amount.toFixed(dp), url: r.type === "order" ? `/orders/${r.id}/` : r.type === "op" ? `/finance/money/?q=${encodeURIComponent(r.label)}` : null })),
	};
}

module.exports = { PERIODS, DIMS, ready, today, getSettings, saveSettings, itemModes, collect, ownParties, report, detail, periodColumns };
