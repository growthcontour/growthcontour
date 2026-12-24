"use strict";

/**
 * Облікова політика організації — версійована сутність (розділ 5.2 специфікації обліку).
 *
 *   <prefix>accounting_policies — версії політики організації: номер версії, дата початку застосування, стан
 *                                 (draft — чернетка, approved — затверджена), значення параметрів (settings, JSON),
 *                                 текстові положення за розділами (provisions, JSON), реквізити наказу, відповідальний,
 *                                 хто і коли затвердив.
 *
 * Чинна на дату версія — затверджена з найбільшою датою початку, що не пізніша за дату. Без жодної затвердженої
 * версії діють значення за замовчуванням (DEFAULTS), як було до появи політики.
 *
 * Параметри описані декларативно (SECTIONS): розділ → поля з типом (choice, percent, number, bool, text) і значенням
 * за замовчуванням. Пакет країни додає свої поля і варіанти стандарту обліку:
 *   policies.registerFields(country, section, fields)    — додаткові поля розділу для організацій країни
 *   policies.registerStandard(country, code, names)      — стандарт обліку країни (напр. ua_npsbo)
 * Поле пакета має назви мовами (names: { en, uk, … }) і, для choice, назви варіантів (option_names: { варіант: { en, … } }).
 * Параметри, які використовує система:
 *   general.standard            — стандарт обліку (у картці, друку політики, для пакетів)
 *   inventory.method            — метод оцінки вибуття запасів: fifo / average (оцінка запасів, L8)
 *   inventory.allocation        — база розподілу додаткових витрат: value / qty / weight (L8)
 *   inventory.negative          — від'ємні залишки: settings (як дозволяють налаштування каталогу і складу) / forbid
 *   assets.tangible_method, assets.intangible_method, assets.start — методи амортизації і початок нарахування нових карток (L9)
 *   assets.low_value_method, assets.low_value_limit — малоцінні необоротні активи: метод (100 % / 50 на 50 / прямолінійний) і межа вартості
 *   fx.id_rate_type             — тип курсу для валютної переоцінки (L10)
 *   fx.advances                 — валютні аванси: non_monetary (за курсом на дату авансу, без переоцінки) / monetary
 *   reserves.doubtful_method    — резерв сумнівних боргів: none / aging; reserves.rate_<група> — відсоток групи віку (L11)
 *   closing.close_status        — до якого стану закривати місяць: soft_closed / closed (L11)
 * Текстові положення (provisions) — зміст наказу про облікову політику за розділами (PROVISIONS); друкуються.
 *
 * Правила версій:
 *   - чернетку можна змінювати і видаляти; затверджену — ні (лише нова версія);
 *   - затвердити можна версію з датою початку, пізнішою за дату останньої затвердженої, і лише якщо облік на цю дату
 *     відкритий (periods.check): політика не змінює закритих періодів;
 *   - скасувати затвердження можна лише останньої версії і лише поки облік на дату її початку відкритий;
 *   - зміна параметрів запасів ставить у чергу переоцінки товари організації.
 *
 * Право accounting.policy: view — перегляд і друк; add — нова версія (чернетка); edit — зміна і затвердження
 * чернетки; delete — видалення чернетки і скасування затвердження.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = {
	pol: `\`${P}accounting_policies\``,
	org: `\`${P}organizations\``,
	users: `\`${P}users\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const userId = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const STATUSES = ["draft", "approved"];

/* ═══ Схема параметрів ═══ */
const RESERVE_BUCKETS = ["current", "d30", "d60", "d90", "d90p"];
const CORE_STANDARDS = ["ifrs", "ifrs_sme", "national"];
const FA_METHODS = ["straight_line", "declining", "sum_of_years", "units", "formula", "none"];

/** Розділи і поля ядра. options: function → варіанти залежно від організації */
const SECTIONS = [
	{ key: "general", fields: [{ key: "standard", type: "choice", options: (ctx) => standardsFor(ctx.country), default: "ifrs" }] },
	{
		key: "inventory",
		fields: [
			{ key: "method", type: "choice", options: ["fifo", "average"], default: "average" },
			{ key: "allocation", type: "choice", options: ["value", "qty", "weight"], default: "value" },
			{ key: "negative", type: "choice", options: ["settings", "forbid"], default: "settings" },
		],
	},
	{
		key: "assets",
		fields: [
			{ key: "tangible_method", type: "choice", options: FA_METHODS, default: "straight_line" },
			{ key: "intangible_method", type: "choice", options: FA_METHODS, default: "straight_line" },
			{ key: "start", type: "choice", options: ["next_month", "same_month"], default: "next_month" },
			{ key: "low_value_method", type: "choice", options: ["full", "half", "straight_line"], default: "full" },
			{ key: "low_value_limit", type: "number", default: "0", min: 0 },
		],
	},
	{ key: "fx", fields: [{ key: "id_rate_type", type: "rate_type", default: null }, { key: "advances", type: "choice", options: ["non_monetary", "monetary"], default: "non_monetary" }] },
	{
		key: "reserves",
		fields: [
			{ key: "doubtful_method", type: "choice", options: ["none", "aging"], default: "none" },
			...RESERVE_BUCKETS.map((b) => ({ key: `rate_${b}`, type: "percent", default: "0", when: { doubtful_method: "aging" } })),
		],
	},
	{ key: "closing", fields: [{ key: "close_status", type: "choice", options: ["soft_closed", "closed"], default: "soft_closed" }] },
];
/** Розділи текстових положень наказу (розділ 5.2) */
const PROVISIONS = ["general", "inventory", "assets", "costs", "revenue", "fx", "reserves", "repairs", "stocktake", "responsibility", "rounding", "closing", "other"];
const PROVISION_MAX = 20000;

/* ─── Розширення пакетів країн ─── */
const EXT_FIELDS = new Map(); // country → Map(section → [fields])
const STANDARDS = new Map(); // country → Map(code → names)
const FIELD_TYPES = ["choice", "percent", "number", "bool", "text"];

/** Додаткові поля розділу для організацій країни (пакет країни). Поле: { key, type, options?, default, min?, max? } */
function registerFields(country, section, fields) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c)) throw new Error("policies.registerFields: country");
	if (!SECTIONS.some((s) => s.key === section)) throw new Error(`policies.registerFields: unknown section ${section}`);
	for (const f of fields || []) {
		if (!/^[a-z][a-z0-9_]{0,40}$/.test(String(f.key || ""))) throw new Error("policies.registerFields: key");
		if (!FIELD_TYPES.includes(f.type)) throw new Error(`policies.registerFields: type ${f.type}`);
		if (f.type === "choice" && !(Array.isArray(f.options) && f.options.length)) throw new Error("policies.registerFields: options");
		if (!f.names || typeof f.names !== "object" || !f.names.en) throw new Error("policies.registerFields: names.en");
		if (SECTIONS.find((s) => s.key === section).fields.some((x) => x.key === f.key)) throw new Error(`policies.registerFields: ${f.key} is a core field`);
	}
	if (!EXT_FIELDS.has(c)) EXT_FIELDS.set(c, new Map());
	const by = EXT_FIELDS.get(c);
	const list = (by.get(section) || []).filter((x) => !(fields || []).some((f) => f.key === x.key));
	by.set(section, [...list, ...(fields || []).map((f) => ({ ...f, country: c }))]);
}
/** Стандарт обліку країни: code, names { uk, en, … } */
function registerStandard(country, code, names) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || !/^[a-z][a-z0-9_]{1,31}$/.test(String(code || ""))) throw new Error("policies.registerStandard: country / code");
	if (!STANDARDS.has(c)) STANDARDS.set(c, new Map());
	STANDARDS.get(c).set(code, names || {});
}
function standardsFor(country) {
	const own = STANDARDS.get(String(country || "").toUpperCase());
	return [...(own ? own.keys() : []), ...CORE_STANDARDS];
}
/** Назва стандарту пакета мовою (для стандартів ядра — локалі policies.standard.*) */
function standardName(country, code, lang) {
	const own = STANDARDS.get(String(country || "").toUpperCase());
	const n = own && own.get(code);
	return n ? n[lang] || n.en || code : null;
}

/** Схема для організації: поля ядра + поля пакета її країни */
function schemaFor(country) {
	const ext = EXT_FIELDS.get(String(country || "").toUpperCase()) || new Map();
	const ctx = { country };
	return SECTIONS.map((s) => ({
		key: s.key,
		fields: [...s.fields, ...(ext.get(s.key) || [])].map((f) => ({
			key: f.key,
			type: f.type,
			options: typeof f.options === "function" ? f.options(ctx) : f.options || null,
			default: typeof f.default === "function" ? f.default(ctx) : f.default === undefined ? null : f.default,
			min: f.min === undefined ? null : f.min,
			max: f.max === undefined ? null : f.max,
			when: f.when || null,
			country: f.country || null,
			names: f.names || null,
			option_names: f.option_names || null,
		})),
	}));
}
function defaultsOf(schema) {
	const v = {};
	for (const s of schema) {
		v[s.key] = {};
		for (const f of s.fields) v[s.key][f.key] = f.default;
	}
	return v;
}
const DEFAULTS = defaultsOf(schemaFor(null));

/** Значення з чернетки → перевірені значення за схемою */
async function cleanSettings(schema, input) {
	const out = {};
	const src = input && typeof input === "object" ? input : {};
	let rateTypes = null;
	for (const s of schema) {
		out[s.key] = {};
		const sv = src[s.key] && typeof src[s.key] === "object" ? src[s.key] : {};
		for (const f of s.fields) {
			let v = sv[f.key];
			if (v === undefined || v === null || v === "") v = f.default;
			const bad = () => httpErr(400, "policies.e.value", { field: `${s.key}.${f.key}` });
			if (f.type === "choice") {
				if (!f.options.includes(v)) throw bad();
			} else if (f.type === "percent" || f.type === "number") {
				const x = String(v ?? "").replace(",", ".").trim();
				if (!money.isNumeric(x)) throw bad();
				const n = Number(x);
				const min = f.min === null ? (f.type === "percent" ? 0 : null) : f.min;
				const max = f.max === null ? (f.type === "percent" ? 100 : null) : f.max;
				if ((min !== null && n < min) || (max !== null && n > max)) throw bad();
				v = money.D(x).toString();
			} else if (f.type === "bool") v = v === true || v === 1 || v === "1" || v === "true";
			else if (f.type === "text") v = String(v ?? "").trim().slice(0, 1000);
			else if (f.type === "rate_type") {
				if (v === null || v === undefined || v === "" || Number(v) === 0) v = null;
				else {
					if (!rateTypes) rateTypes = new Set((await require("../finance/rates").types()).map((t) => Number(t.id)));
					if (!rateTypes.has(Number(v))) throw bad();
					v = Number(v);
				}
			}
			out[s.key][f.key] = v;
		}
	}
	return out;
}
function cleanProvisions(input) {
	const src = input && typeof input === "object" ? input : {};
	const out = {};
	for (const k of PROVISIONS) {
		const t = String(src[k] ?? "").replace(/\r\n/g, "\n").trim();
		if (t.length > PROVISION_MAX) throw httpErr(400, "policies.e.provision_size", { n: PROVISION_MAX });
		if (t) out[k] = t;
	}
	return out;
}
const parseJson = (v) => {
	if (v && typeof v === "object") return v;
	try {
		return JSON.parse(v || "{}") || {};
	} catch {
		return {};
	}
};
/** Злити збережені значення з поточною схемою (нові поля — значення за замовчуванням) */
function merge(schema, settings) {
	const v = defaultsOf(schema);
	const s = parseJson(settings);
	for (const sec of schema) for (const f of sec.fields) if (s[sec.key] && s[sec.key][f.key] !== undefined) v[sec.key][f.key] = s[sec.key][f.key];
	return v;
}

/* ═══ Права ═══ */
const PAGE = "accounting.policy";
const PAGE_NAMES = { en: "Accounting policy", uk: "Облікова політика", de: "Bilanzierungsrichtlinie", es: "Política contable", fr: "Méthodes comptables", it: "Principi contabili", pl: "Polityka rachunkowości", nl: "Grondslagen voor verslaggeving", pt: "Política contabilística", ja: "会計方針", ko: "회계정책", zh: "会计政策" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 1)`, [PAGE, parent ? parent.id : null]);
			[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) return;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
			await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
			try {
				require("../authorization/authorization").invalidatePermissions();
			} catch {}
			logging.info({ module: "accounting" }, `permission page ${PAGE} created`);
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, idOrg) {
	const a = allowedOf(req);
	if (a && !a.includes(Number(idOrg))) throw httpErr(403, "policies.e.forbidden");
}
async function orgOf(idOrg) {
	const [[o]] = await pool.query(`SELECT id, name_short, name_full, country, base_currency FROM ${T.org} WHERE id = ?`, [Number(idOrg) || 0]);
	if (!o) throw httpErr(404, "policies.e.organization");
	return o;
}

/* ═══ Чинна політика (кеш у процесі; скидається при затвердженні / скасуванні) ═══ */
const CACHE_MS = 30000;
let cache = new Map(); // id_organization → { at, country, versions: [{ id, version, date_from, settings }] }
const invalidate = (idOrg) => (idOrg ? cache.delete(Number(idOrg)) : (cache = new Map()));

async function approvedOf(idOrg) {
	const k = Number(idOrg);
	const hit = cache.get(k);
	if (hit && hit.at > Date.now() - CACHE_MS) return hit;
	const [[o]] = await pool.query(`SELECT country FROM ${T.org} WHERE id = ?`, [k]);
	const [rows] = await pool.query(`SELECT id, version, date_from, settings FROM ${T.pol} WHERE id_organization = ? AND status = 'approved' ORDER BY date_from DESC, version DESC`, [k]);
	const v = { at: Date.now(), country: o ? o.country : null, versions: rows.map((r) => ({ id: Number(r.id), version: Number(r.version), date_from: ymd(r.date_from), settings: parseJson(r.settings) })) };
	cache.set(k, v);
	return v;
}

/**
 * Політика організації на дату: { id, version, date_from, settings } (id = null — затвердженої версії ще немає,
 * діють значення за замовчуванням). date — 'YYYY-MM-DD', за замовчуванням сьогодні.
 */
async function at(idOrg, date) {
	const d = isDate(date) ? date : new Date().toISOString().slice(0, 10);
	const a = await approvedOf(idOrg);
	const schema = schemaFor(a.country);
	const v = a.versions.find((x) => x.date_from <= d);
	return v ? { id: v.id, version: v.version, date_from: v.date_from, settings: merge(schema, v.settings) } : { id: null, version: null, date_from: null, settings: defaultsOf(schema) };
}

/**
 * Резолвер для масових розрахунків (оцінка запасів): один запит на всі організації, далі синхронно
 * (idOrg, date) → settings. Версії відсортовані за датою спадно.
 */
async function resolver() {
	const [rows] = await pool.query(
		`SELECT p.id_organization, p.date_from, p.settings, o.country FROM ${T.pol} p JOIN ${T.org} o ON o.id = p.id_organization WHERE p.status = 'approved' ORDER BY p.id_organization, p.date_from DESC, p.version DESC`
	);
	const by = new Map();
	const countries = new Map();
	for (const r of rows) {
		const k = Number(r.id_organization);
		if (!by.has(k)) by.set(k, []);
		by.get(k).push({ date_from: ymd(r.date_from), settings: r.settings });
		countries.set(k, r.country);
	}
	const memo = new Map();
	return (idOrg, date) => {
		const k = Number(idOrg);
		const list = by.get(k) || [];
		const v = list.find((x) => !date || x.date_from <= String(date).slice(0, 10));
		const mk = `${k}:${v ? v.date_from : "-"}`;
		if (!memo.has(mk)) memo.set(mk, v ? merge(schemaFor(countries.get(k)), v.settings) : DEFAULTS);
		return memo.get(mk);
	};
}

/* ═══ Версії ═══ */
const nameSql = (alias) => `NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), '')`;
function rowOut(r, schema) {
	return {
		id: Number(r.id),
		id_organization: Number(r.id_organization),
		version: Number(r.version),
		date_from: ymd(r.date_from),
		status: r.status,
		settings: merge(schema, r.settings),
		provisions: parseJson(r.provisions),
		order_number: r.order_number || "",
		order_date: ymd(r.order_date),
		id_user_responsible: r.id_user_responsible ? Number(r.id_user_responsible) : null,
		responsible: r.responsible || "",
		note: r.note || "",
		approved_by: r.approved_by ? Number(r.approved_by) : null,
		approver: r.approver || "",
		date_approved: r.date_approved || null,
		author: r.author || "",
		date_add: r.date_add || null,
		date_edit: r.date_edit || null,
	};
}
const SELECT = `SELECT p.*, ${nameSql("ur")} AS responsible, ${nameSql("ua")} AS approver, ${nameSql("uc")} AS author
	FROM ${T.pol} p LEFT JOIN ${T.users} ur ON ur.id = p.id_user_responsible LEFT JOIN ${T.users} ua ON ua.id = p.approved_by LEFT JOIN ${T.users} uc ON uc.id = p.id_user_add`;

/** Стан організації: схема, версії (новіші першими), чинна сьогодні */
async function state(req, idOrg) {
	await ready();
	assertOrg(req, idOrg);
	const o = await orgOf(idOrg);
	const schema = schemaFor(o.country);
	const [rows] = await pool.query(`${SELECT} WHERE p.id_organization = ? ORDER BY p.version DESC`, [o.id]);
	const current = await at(o.id);
	return {
		organization: { id: o.id, name: o.name_short, country: o.country || "" },
		schema,
		provisions: PROVISIONS,
		versions: rows.map((r) => ({ ...rowOut(r, schema), settings: undefined, provisions: undefined })),
		current: { id: current.id, version: current.version, date_from: current.date_from },
	};
}

async function get(req, id) {
	await ready();
	const [[r]] = await pool.query(`${SELECT} WHERE p.id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "policies.e.not_found");
	assertOrg(req, r.id_organization);
	const o = await orgOf(r.id_organization);
	const schema = schemaFor(o.country);
	const v = rowOut(r, schema);
	// Попередня затверджена версія — для порівняння
	const [[prev]] = await pool.query(
		`SELECT id, version, settings, provisions FROM ${T.pol} WHERE id_organization = ? AND status = 'approved' AND id <> ? AND (date_from < ? OR (date_from = ? AND version < ?)) ORDER BY date_from DESC, version DESC LIMIT 1`,
		[r.id_organization, r.id, ymd(r.date_from), ymd(r.date_from), r.version]
	);
	return { row: v, schema, provisions: PROVISIONS, diff: prev ? diffOf(schema, merge(schema, prev.settings), v.settings, parseJson(prev.provisions), v.provisions, Number(prev.version)) : null };
}

/** Що змінилось відносно попередньої версії */
function diffOf(schema, a, b, pa, pb, version) {
	const fields = [];
	for (const s of schema) for (const f of s.fields) if (JSON.stringify(a[s.key][f.key]) !== JSON.stringify(b[s.key][f.key])) fields.push({ section: s.key, key: f.key, from: a[s.key][f.key], to: b[s.key][f.key] });
	const provisions = PROVISIONS.filter((k) => (pa[k] || "") !== (pb[k] || ""));
	return { version, fields, provisions };
}

async function userExists(id) {
	if (!id) return null;
	const [[u]] = await pool.query(`SELECT id FROM ${T.users} WHERE id = ?`, [Number(id)]);
	if (!u) throw httpErr(400, "policies.e.user");
	return Number(u.id);
}

/**
 * Створити чернетку (b.id відсутній) або змінити чернетку. Нова чернетка без settings / provisions копіює чинну
 * версію (або b.from — id версії-зразка).
 */
async function save(req, b) {
	await ready();
	const id = Number(b.id) || 0;
	let idOrg = Number(b.id_organization) || 0;
	let cur = null;
	if (id) {
		[[cur]] = await pool.query(`SELECT * FROM ${T.pol} WHERE id = ?`, [id]);
		if (!cur) throw httpErr(404, "policies.e.not_found");
		if (cur.status !== "draft") throw httpErr(409, "policies.e.approved_locked");
		idOrg = Number(cur.id_organization);
	}
	assertOrg(req, idOrg);
	const o = await orgOf(idOrg);
	const schema = schemaFor(o.country);
	if (!isDate(b.date_from)) throw httpErr(400, "policies.e.date");
	if (b.order_date && !isDate(b.order_date)) throw httpErr(400, "policies.e.date");

	let settingsIn = b.settings;
	let provisionsIn = b.provisions;
	if (!id && (settingsIn === undefined || provisionsIn === undefined)) {
		let src = null;
		if (Number(b.from)) [[src]] = await pool.query(`SELECT settings, provisions, id_organization FROM ${T.pol} WHERE id = ?`, [Number(b.from)]);
		else {
			const c = await at(idOrg);
			if (c.id) [[src]] = await pool.query(`SELECT settings, provisions, id_organization FROM ${T.pol} WHERE id = ?`, [c.id]);
		}
		if (src && Number(src.id_organization) !== idOrg) throw httpErr(400, "policies.e.not_found");
		if (settingsIn === undefined) settingsIn = src ? merge(schema, src.settings) : defaultsOf(schema);
		if (provisionsIn === undefined) provisionsIn = src ? parseJson(src.provisions) : {};
	}
	const settings = await cleanSettings(schema, settingsIn);
	const provisions = cleanProvisions(provisionsIn);
	const row = {
		date_from: b.date_from,
		settings: JSON.stringify(settings),
		provisions: JSON.stringify(provisions),
		order_number: String(b.order_number || "").trim().slice(0, 64) || null,
		order_date: b.order_date || null,
		id_user_responsible: await userExists(b.id_user_responsible),
		note: String(b.note || "").trim().slice(0, 2000) || null,
	};
	if (id) {
		await pool.query(`UPDATE ${T.pol} SET ?, id_user_edit = ?, date_edit = NOW() WHERE id = ? AND status = 'draft'`, [row, userId(req), id]);
		return { id };
	}
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [idOrg]);
		const [[m]] = await conn.query(`SELECT COALESCE(MAX(version), 0) AS v FROM ${T.pol} WHERE id_organization = ?`, [idOrg]);
		const [r] = await conn.query(`INSERT INTO ${T.pol} SET ?, id_organization = ?, version = ?, status = 'draft', id_user_add = ?, id_user_edit = ?, date_add = NOW(), date_edit = NOW()`, [
			row, idOrg, Number(m.v) + 1, userId(req), userId(req),
		]);
		await conn.commit();
		return { id: Number(r.insertId), version: Number(m.v) + 1 };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
}

async function remove(req, id) {
	await ready();
	const [[r]] = await pool.query(`SELECT id, id_organization, status FROM ${T.pol} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "policies.e.not_found");
	assertOrg(req, r.id_organization);
	if (r.status !== "draft") throw httpErr(409, "policies.e.approved_locked");
	await pool.query(`DELETE FROM ${T.pol} WHERE id = ? AND status = 'draft'`, [r.id]);
	return { ok: true };
}

/** Облік на дату відкритий для змін (політика не змінює закритих періодів) */
async function assertDateOpen(req, idOrg, date) {
	const c = await require("./periods").check(req, idOrg, date);
	if (c.ok || c.reason === "no_period") return;
	throw httpErr(409, `policies.e.period_${c.reason}`, { date: c.date || date });
}

/** Змінено параметри запасів між двома наборами значень */
const inventoryChanged = (a, b) => ["method", "allocation"].some((k) => (a.inventory || {})[k] !== (b.inventory || {})[k]);

async function requeueInventory(idOrg) {
	try {
		return (await require("./inventory").markAll(idOrg)).queued;
	} catch (e) {
		logging.error("[policies requeue inventory]", idOrg, e);
		return 0;
	}
}

/** Затвердити чернетку */
async function approve(req, id) {
	await ready();
	const conn = await pool.getConnection();
	let res;
	let idOrg;
	try {
		await conn.beginTransaction();
		const [[r]] = await conn.query(`SELECT * FROM ${T.pol} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!r) throw httpErr(404, "policies.e.not_found");
		idOrg = Number(r.id_organization);
		assertOrg(req, idOrg);
		if (r.status !== "draft") throw httpErr(409, "policies.e.already_approved");
		await conn.query(`SELECT id FROM ${T.org} WHERE id = ? FOR UPDATE`, [idOrg]);
		const d = ymd(r.date_from);
		const [[last]] = await conn.query(`SELECT id, date_from, settings FROM ${T.pol} WHERE id_organization = ? AND status = 'approved' ORDER BY date_from DESC, version DESC LIMIT 1`, [idOrg]);
		if (last && ymd(last.date_from) >= d) throw httpErr(409, "policies.e.date_order", { date: ymd(last.date_from) });
		await assertDateOpen(req, idOrg, d);
		const o = await orgOf(idOrg);
		const schema = schemaFor(o.country);
		// Значення перевіряються ще раз: схема могла змінитись після збереження чернетки
		const settings = await cleanSettings(schema, merge(schema, r.settings));
		await conn.query(`UPDATE ${T.pol} SET status = 'approved', settings = ?, approved_by = ?, date_approved = NOW(), date_edit = NOW() WHERE id = ?`, [JSON.stringify(settings), userId(req), r.id]);
		await conn.commit();
		const before = last ? merge(schema, last.settings) : defaultsOf(schema);
		res = { ok: true, inventory_changed: inventoryChanged(before, settings) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	invalidate(idOrg);
	if (res.inventory_changed) res.requeued = await requeueInventory(idOrg);
	return res;
}

/** Скасувати затвердження останньої версії (стає чернеткою) */
async function revoke(req, id) {
	await ready();
	const conn = await pool.getConnection();
	let res;
	let idOrg;
	try {
		await conn.beginTransaction();
		const [[r]] = await conn.query(`SELECT * FROM ${T.pol} WHERE id = ? FOR UPDATE`, [Number(id)]);
		if (!r) throw httpErr(404, "policies.e.not_found");
		idOrg = Number(r.id_organization);
		assertOrg(req, idOrg);
		if (r.status !== "approved") throw httpErr(409, "policies.e.not_approved");
		const [[last]] = await conn.query(`SELECT id FROM ${T.pol} WHERE id_organization = ? AND status = 'approved' ORDER BY date_from DESC, version DESC LIMIT 1`, [idOrg]);
		if (!last || Number(last.id) !== Number(r.id)) throw httpErr(409, "policies.e.revoke_last");
		await assertDateOpen(req, idOrg, ymd(r.date_from));
		const [[prev]] = await conn.query(`SELECT settings FROM ${T.pol} WHERE id_organization = ? AND status = 'approved' AND id <> ? ORDER BY date_from DESC, version DESC LIMIT 1`, [idOrg, r.id]);
		await conn.query(`UPDATE ${T.pol} SET status = 'draft', approved_by = NULL, date_approved = NULL, id_user_edit = ?, date_edit = NOW() WHERE id = ?`, [userId(req), r.id]);
		await conn.commit();
		const o = await orgOf(idOrg);
		const schema = schemaFor(o.country);
		res = { ok: true, inventory_changed: inventoryChanged(merge(schema, r.settings), prev ? merge(schema, prev.settings) : defaultsOf(schema)) };
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	invalidate(idOrg);
	if (res.inventory_changed) res.requeued = await requeueInventory(idOrg);
	return res;
}

/* ═══ Друк ═══ */
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const dmy = (d) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : "");

/**
 * Документ політики (наказ) для друку і PDF. t(key, vars) — переклад мовою користувача; lang — ISO мови.
 * Значення параметрів показуються назвами; текстові положення — абзацами.
 */
async function printHtml(req, id, t, lang) {
	const { row, schema } = await get(req, id);
	const org = await require("../organizations/organizations").get(row.id_organization);
	const seller = await require("../organizations/organizations").seller(row.id_organization);
	let rateTypes = null;
	const value = async (sec, f, v) => {
		if (f.type === "choice") {
			if (sec === "general" && f.key === "standard") return standardName(org.country, v, lang) || t(`policies.standard.${v}`);
			if (f.country) {
				const n = f.option_names && f.option_names[v];
				return n ? n[lang] || n.en || v : v;
			}
			return t(`policies.v.${sec}.${f.key}.${v}`);
		}
		if (f.type === "bool") return t(v ? "policies.yes" : "policies.no");
		if (f.type === "percent") return `${v} %`;
		if (f.type === "rate_type") {
			if (!v) return t("policies.default_rate");
			if (!rateTypes) rateTypes = new Map((await require("../finance/rates").types()).map((x) => [Number(x.id), x.name]));
			return rateTypes.get(Number(v)) || String(v);
		}
		return String(v ?? "");
	};
	const label = (sec, f) => (f.country ? (f.names && (f.names[lang] || f.names.en)) || f.key : t(`policies.f.${sec}.${f.key}`));
	let body = "";
	for (const s of schema) {
		const visible = s.fields.filter((f) => !f.when || Object.entries(f.when).every(([k, v]) => row.settings[s.key][k] === v));
		const items = [];
		for (const f of visible) items.push(`<tr><td>${esc(label(s.key, f))}</td><td><b>${esc(await value(s.key, f, row.settings[s.key][f.key]))}</b></td></tr>`);
		const text = row.provisions[s.key] || "";
		if (!items.length && !text) continue;
		body += `<h2>${esc(t(`policies.p.${s.key}`))}</h2>${items.length ? `<table class="kv">${items.join("")}</table>` : ""}${text ? text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("") : ""}`;
	}
	for (const k of PROVISIONS) {
		if (schema.some((s) => s.key === k)) continue;
		const text = row.provisions[k];
		if (text) body += `<h2>${esc(t(`policies.p.${k}`))}</h2>${text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("")}`;
	}
	const ident = (org.identifiers || [])[0];
	return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><title>${esc(t("policies.print_title"))}</title><style>
		body{font-family:"DejaVu Sans",Arial,sans-serif;font-size:12px;color:#000;margin:24px 32px}
		h1{font-size:16px;text-align:center;margin:18px 0 4px}h2{font-size:13px;margin:16px 0 6px}
		.head{display:flex;justify-content:space-between;gap:24px}.muted{color:#444}
		table.kv{border-collapse:collapse;width:100%;margin:4px 0 8px}table.kv td{border:1px solid #999;padding:3px 6px;vertical-align:top}table.kv td:first-child{width:55%}
		p{margin:4px 0;text-align:justify}.sign{margin-top:36px;display:flex;justify-content:space-between}
		.status{font-size:11px;text-align:center}
		@media print{body{margin:12mm}}
	</style></head><body>
	<div class="head"><div><b>${esc(seller.name)}</b>${ident ? `<br><span class="muted">${esc(ident.value)}</span>` : ""}${seller.address ? `<br><span class="muted">${esc(seller.address)}</span>` : ""}</div>
	<div style="text-align:right">${row.order_number ? `${esc(t("policies.order_no", { n: row.order_number }))}<br>` : ""}${row.order_date ? esc(dmy(row.order_date)) : ""}</div></div>
	<h1>${esc(t("policies.print_title"))}</h1>
	<div class="status">${esc(t("policies.print_version", { v: row.version, date: dmy(row.date_from) }))}${row.status === "draft" ? ` · <b>${esc(t("policies.status.draft"))}</b>` : ""}</div>
	${body}
	${row.note ? `<h2>${esc(t("policies.f_note"))}</h2><p>${esc(row.note)}</p>` : ""}
	<div class="sign"><div>${esc(seller.director_title || t("policies.director"))}: ${esc(seller.director || "")} ________________</div>
	<div>${row.responsible ? `${esc(t("policies.responsible"))}: ${esc(row.responsible)}` : ""}</div></div>
	${row.status === "approved" ? `<p class="muted" style="margin-top:18px">${esc(t("policies.approved_info", { user: row.approver || "—", date: String(row.date_approved || "").slice(0, 10) }))}</p>` : ""}
	</body></html>`;
}

module.exports = {
	PAGE, STATUSES, SECTIONS, PROVISIONS, RESERVE_BUCKETS, DEFAULTS,
	ready, registerFields, registerStandard, standardsFor, standardName, schemaFor, at, resolver, invalidate,
	state, get, save, remove, approve, revoke, printHtml,
	// для тестів
	_test: { cleanSettings, cleanProvisions, merge, defaultsOf, diffOf },
};
