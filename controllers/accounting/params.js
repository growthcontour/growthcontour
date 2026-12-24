"use strict";

/**
 * Нормативні параметри (етап L1 обліку): ставки, ліміти, мінімальні зарплати, шкали — значення з датою дії.
 * Ядро не знає жодної країни: параметри додають пакети країн (package) або користувач.
 *
 *   <prefix>regulatory_params         — параметр: code (A-Z, 0-9, _, .), country ('' — для всіх країн), type, назва
 *                                       (name + names JSON за мовами), опис, джерело (норма закону / посилання), пакет
 *   <prefix>regulatory_params_values  — значення з date_from (діє до наступного date_from того ж параметра)
 *
 * Пошук param(code) на дату для організації: спочатку параметр країни організації, потім загальний ('').
 * Типи: number, percent (число як записано: 20 — це 20 %), money (з валютою), string, bool, date,
 *   scale (прогресивна шкала [{ from, rate, fixed? }]), json.
 *
 * Для модулів:
 *   const params = require("controllers/accounting/params");
 *   await params.value("VAT_STANDARD", { date: "2026-12-01", id_organization: 1 })   → "20" | undefined
 *   await params.evaluate("round(base * param('VAT_STANDARD') / 100, 2)", { base: "100" }, { date, id_organization })
 *
 * Право accounting.params: view — перегляд і перевірка формул; add — нові параметри й значення;
 * edit — зміна; delete — видалення (параметри пакетів видалити не можна, лише значення).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const formula = require("../../helpers/formula");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const T = { p: `\`${P}regulatory_params\``, v: `\`${P}regulatory_params_values\``, org: `\`${P}organizations\`` };
const TYPES = ["number", "percent", "money", "string", "bool", "date", "scale", "json"];
const CODE_RE = /^[A-Z][A-Z0-9_.]{0,63}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d + "T00:00:00Z"));
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });

/* ═══ Права: розділ "Облік" ═══ */
const PAGES = [
	{ slug: "accounting", parent: null, sort: 46, names: { en: "Accounting", uk: "Облік", de: "Buchhaltung", es: "Contabilidad", fr: "Comptabilité", it: "Contabilità", pl: "Księgowość", nl: "Boekhouding", pt: "Contabilidade", ja: "会計", ko: "회계", zh: "会计" } },
	{ slug: "accounting.params", parent: "accounting", sort: 1, names: { en: "Regulatory parameters", uk: "Нормативні параметри", de: "Regulatorische Parameter", es: "Parámetros normativos", fr: "Paramètres réglementaires", it: "Parametri normativi", pl: "Parametry normatywne", nl: "Wettelijke parameters", pt: "Parâmetros normativos", ja: "法定パラメータ", ko: "법정 파라미터", zh: "法定参数" } },
];
let pagesReady = null;
function ready() {
	if (!pagesReady)
		pagesReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
			let created = false;
			for (const p of PAGES) {
				let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
				if (page) continue;
				let parentId = null;
				if (p.parent) {
					const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.parent]);
					parentId = parent ? parent.id : null;
				}
				await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [p.slug, parentId, p.sort]);
				[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
				if (!page) continue;
				for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, p.names[l.iso] || p.names.en]);
				await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
				created = true;
			}
			if (created)
				try {
					require("../authorization/authorization").invalidatePermissions();
				} catch {}
		})().catch((e) => {
			pagesReady = null;
			throw e;
		});
	return pagesReady;
}

/* ═══ Кеш значень ═══ */
let cache = null; // { at, byKey: Map("CODE|CC" → { param, values: [{ date_from, value }] desc }) }
const TTL = 60000;
function invalidate() {
	cache = null;
}
async function load() {
	if (cache && Date.now() - cache.at < TTL) return cache;
	const [ps] = await pool.query(`SELECT id, code, country, type, currency FROM ${T.p}`);
	const [vs] = await pool.query(`SELECT id_param, date_from, value FROM ${T.v} ORDER BY id_param, date_from DESC`);
	const byId = new Map(ps.map((p) => [Number(p.id), { param: p, values: [] }]));
	for (const v of vs) {
		const e = byId.get(Number(v.id_param));
		if (e) e.values.push({ date_from: ymd(v.date_from), value: v.value });
	}
	const byKey = new Map();
	for (const e of byId.values()) byKey.set(`${e.param.code}|${e.param.country || ""}`, e);
	cache = { at: Date.now(), byKey };
	return cache;
}
const countryCache = new Map();
async function countryOf(idOrg) {
	if (!idOrg) return "";
	const hit = countryCache.get(idOrg);
	if (hit && Date.now() - hit.at < TTL) return hit.v;
	const [[o]] = await pool.query(`SELECT country FROM ${T.org} WHERE id = ?`, [idOrg]);
	const v = o && o.country ? String(o.country).toUpperCase() : "";
	countryCache.set(idOrg, { at: Date.now(), v });
	return v;
}

/** Значення у вигляді для формули: числа — рядком, шкала / json — об'єктом, bool — boolean */
function typed(type, raw) {
	if (raw === null || raw === undefined) return null;
	if (type === "scale" || type === "json") {
		try {
			return JSON.parse(raw);
		} catch (e) {
			return null;
		}
	}
	if (type === "bool") return raw === "1" || raw === "true";
	return String(raw);
}

/**
 * Значення параметра на дату. ctx: { date, country | id_organization }. Повертає undefined, якщо параметра чи значення немає.
 * withMeta — { value, raw, code, country, type, date_from }.
 */
async function lookup(code, ctx = {}) {
	const c = await load();
	const date = isDate(ctx.date) ? ctx.date : new Date().toISOString().slice(0, 10);
	const country = ctx.country ? String(ctx.country).toUpperCase() : await countryOf(Number(ctx.id_organization) || 0);
	const code_ = String(code || "").toUpperCase();
	for (const cc of country ? [country, ""] : [""]) {
		const e = c.byKey.get(`${code_}|${cc}`);
		if (!e) continue;
		const v = e.values.find((x) => x.date_from <= date);
		if (!v) return undefined; // параметр країни є, але ще не діяв — загальний не підставляємо
		return { value: typed(e.param.type, v.value), raw: v.value, code: code_, country: cc, type: e.param.type, currency: e.param.currency || null, date_from: v.date_from };
	}
	return undefined;
}
async function value(code, ctx = {}) {
	const r = await lookup(code, ctx);
	return r ? r.value : undefined;
}

/**
 * Обчислити формулу з param() з цього довідника. ctx: { date, id_organization | country, trace: [] }.
 * Повертає значення мови (Dec, рядок, …); помилки — formula.FormulaError.
 */
async function evaluate(expression, vars = {}, ctx = {}) {
	const date = isDate(ctx.date) ? ctx.date : new Date().toISOString().slice(0, 10);
	const country = ctx.country ? String(ctx.country).toUpperCase() : await countryOf(Number(ctx.id_organization) || 0);
	const used = ctx.trace;
	return formula.evaluate(expression, vars, {
		date,
		trace: null,
		param: async (code, d) => {
			const r = await lookup(code, { date: d, country });
			if (r && used) used.push({ code: r.code, country: r.country, date: d, date_from: r.date_from, value: r.raw, type: r.type });
			return r ? r.value : undefined;
		},
	});
}

/* ═══ Перевірка значень ═══ */
function normValue(type, v) {
	const s = typeof v === "string" ? v.trim() : v;
	if (s === null || s === undefined || s === "") throw httpErr(400, "regparams.e.value");
	switch (type) {
		case "number":
		case "percent":
		case "money": {
			const x = String(s).replace(",", ".").replace(/\s/g, "");
			if (!money.isNumeric(x)) throw httpErr(400, "regparams.e.number");
			return money.D(x).trim().toString();
		}
		case "bool":
			if (![true, false, "1", "0", "true", "false", 1, 0].includes(s)) throw httpErr(400, "regparams.e.bool");
			return s === true || s === "1" || s === "true" || s === 1 ? "1" : "0";
		case "date":
			if (!isDate(s)) throw httpErr(400, "regparams.e.date");
			return s;
		case "scale": {
			let arr = s;
			if (typeof s === "string")
				try {
					arr = JSON.parse(s);
				} catch (e) {
					throw httpErr(400, "regparams.e.scale");
				}
			try {
				formula.normScale(arr, 0);
			} catch (e) {
				throw httpErr(400, "regparams.e.scale");
			}
			return JSON.stringify(arr.map((r) => ({ from: String(r.from), rate: String(r.rate), ...(r.fixed != null && r.fixed !== "" ? { fixed: String(r.fixed) } : {}) })));
		}
		case "json": {
			const txt = typeof s === "string" ? s : JSON.stringify(s);
			try {
				JSON.parse(txt);
			} catch (e) {
				throw httpErr(400, "regparams.e.json");
			}
			if (txt.length > 60000) throw httpErr(400, "regparams.e.json");
			return txt;
		}
		default:
			if (String(s).length > 2000) throw httpErr(400, "regparams.e.value");
			return String(s);
	}
}

/* ═══ CRUD ═══ */
function langName(r, lang) {
	let names = r.names;
	if (typeof names === "string")
		try {
			names = JSON.parse(names);
		} catch (e) {
			names = null;
		}
	return (names && names[lang]) || r.name;
}

async function list(f = {}, lang = "en") {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	if (f.country !== undefined && f.country !== null && f.country !== "*") {
		where.push("p.country = ?");
		params.push(String(f.country).toUpperCase());
	}
	if (f.q) {
		where.push("(p.code LIKE ? OR p.name LIKE ? OR p.names LIKE ?)");
		const q = `%${String(f.q).replace(/[%_\\]/g, "\\$&")}%`;
		params.push(q, q, q);
	}
	const date = isDate(f.date) ? f.date : new Date().toISOString().slice(0, 10);
	const [rows] = await pool.query(
		`SELECT p.*, (SELECT COUNT(*) FROM ${T.v} v WHERE v.id_param = p.id) AS n_values,
		        (SELECT v.value FROM ${T.v} v WHERE v.id_param = p.id AND v.date_from <= ? ORDER BY v.date_from DESC LIMIT 1) AS cur_value,
		        (SELECT v.date_from FROM ${T.v} v WHERE v.id_param = p.id AND v.date_from <= ? ORDER BY v.date_from DESC LIMIT 1) AS cur_from,
		        (SELECT MIN(v.date_from) FROM ${T.v} v WHERE v.id_param = p.id AND v.date_from > ?) AS next_from
		   FROM ${T.p} p WHERE ${where.join(" AND ")} ORDER BY p.country, p.code LIMIT 2000`,
		[date, date, date, ...params]
	);
	const [countries] = await pool.query(`SELECT DISTINCT country FROM ${T.p} UNION SELECT DISTINCT UPPER(country) FROM ${T.org} WHERE country IS NOT NULL AND country <> ''`);
	return {
		date,
		rows: rows.map((r) => ({
			id: Number(r.id),
			code: r.code,
			country: r.country || "",
			type: r.type,
			currency: r.currency || null,
			name: langName(r, lang),
			package: r.package || null,
			n_values: Number(r.n_values) || 0,
			value: r.cur_value,
			date_from: ymd(r.cur_from),
			next_from: ymd(r.next_from),
		})),
		countries: [...new Set(countries.map((c) => c.country || ""))].filter(Boolean).sort(),
	};
}

async function get(id) {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.p} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "regparams.e.not_found");
	const [vals] = await pool.query(
		`SELECT v.id, v.date_from, v.value, v.note, v.date_add, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user
		   FROM ${T.v} v LEFT JOIN \`${P}users\` u ON u.id = v.id_user WHERE v.id_param = ? ORDER BY v.date_from DESC`,
		[r.id]
	);
	let names = r.names;
	if (typeof names === "string")
		try {
			names = JSON.parse(names);
		} catch (e) {
			names = null;
		}
	return {
		param: { id: Number(r.id), code: r.code, country: r.country || "", type: r.type, currency: r.currency || null, name: r.name, names: names || {}, description: r.description || "", source: r.source || "", package: r.package || null },
		values: vals.map((v, i) => ({ id: Number(v.id), date_from: ymd(v.date_from), date_to: i > 0 ? addDays(ymd(vals[i - 1].date_from), -1) : null, value: v.value, note: v.note || "", user: v.user || null, date_add: v.date_add })),
	};
}
function addDays(d, n) {
	const t = new Date(d + "T00:00:00Z");
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
}

async function save(id, b) {
	await ready();
	const code = String(b.code || "").trim().toUpperCase();
	if (!CODE_RE.test(code)) throw httpErr(400, "regparams.e.code");
	const country = String(b.country || "").trim().toUpperCase();
	if (country && !COUNTRY_RE.test(country)) throw httpErr(400, "regparams.e.country");
	if (!TYPES.includes(b.type)) throw httpErr(400, "regparams.e.type");
	const name = String(b.name || "").trim().slice(0, 255);
	if (!name) throw httpErr(400, "regparams.e.name");
	const currency = b.type === "money" ? String(b.currency || "").trim().toUpperCase() : null;
	if (b.type === "money" && !/^[A-Z]{3}$/.test(currency)) throw httpErr(400, "regparams.e.currency");
	const row = { code, country, type: b.type, currency, name, description: String(b.description || "").trim().slice(0, 2000) || null, source: String(b.source || "").trim().slice(0, 500) || null };
	const [[dup]] = await pool.query(`SELECT id FROM ${T.p} WHERE code = ? AND country = ? AND id <> ?`, [code, country, Number(id) || 0]);
	if (dup) throw httpErr(409, "regparams.e.duplicate");
	if (id) {
		const cur = await get(id);
		if (cur.param.package && (cur.param.code !== code || cur.param.country !== country || cur.param.type !== b.type)) throw httpErr(400, "regparams.e.package");
		if (cur.param.type !== b.type && cur.values.length) for (const v of cur.values) normValue(b.type, v.value); // нові правила мають підходити старим значенням
		await pool.query(`UPDATE ${T.p} SET ?, date_edit = NOW() WHERE id = ?`, [row, Number(id)]);
	} else {
		const [r] = await pool.query(`INSERT INTO ${T.p} SET ?, date_add = NOW(), date_edit = NOW()`, [row]);
		id = r.insertId;
	}
	invalidate();
	return { id: Number(id) };
}

async function remove(id) {
	const cur = await get(id);
	if (cur.param.package) throw httpErr(400, "regparams.e.package_delete");
	await pool.query(`DELETE FROM ${T.p} WHERE id = ?`, [cur.param.id]);
	invalidate();
	return {};
}

async function saveValue(b, idUser) {
	const cur = await get(b.id_param);
	if (!isDate(b.date_from)) throw httpErr(400, "regparams.e.date");
	const v = normValue(cur.param.type, b.value);
	const note = String(b.note || "").trim().slice(0, 500) || null;
	if (b.id) {
		if (!cur.values.some((x) => x.id === Number(b.id))) throw httpErr(404, "regparams.e.not_found");
		const [[dup]] = await pool.query(`SELECT id FROM ${T.v} WHERE id_param = ? AND date_from = ? AND id <> ?`, [cur.param.id, b.date_from, Number(b.id)]);
		if (dup) throw httpErr(409, "regparams.e.value_duplicate");
		await pool.query(`UPDATE ${T.v} SET date_from = ?, value = ?, note = ?, id_user = ?, date_add = NOW() WHERE id = ?`, [b.date_from, v, note, idUser || null, Number(b.id)]);
	} else {
		const [[dup]] = await pool.query(`SELECT id FROM ${T.v} WHERE id_param = ? AND date_from = ?`, [cur.param.id, b.date_from]);
		if (dup) throw httpErr(409, "regparams.e.value_duplicate");
		await pool.query(`INSERT INTO ${T.v} (id_param, date_from, value, note, id_user, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [cur.param.id, b.date_from, v, note, idUser || null]);
	}
	invalidate();
	return { value: v };
}

async function removeValue(idParam, idValue) {
	const cur = await get(idParam);
	if (!cur.values.some((x) => x.id === Number(idValue))) throw httpErr(404, "regparams.e.not_found");
	await pool.query(`DELETE FROM ${T.v} WHERE id = ?`, [Number(idValue)]);
	invalidate();
	return {};
}

/**
 * Пакет країни ставить свої параметри: [{ code, country, type, currency?, name, names?, description?, source?,
 * values: [{ date_from, value, note? }] }]. Значення з тими самими датами оновлюються, нові — додаються,
 * ручні значення користувача на інші дати лишаються.
 */
async function install(pkg, list) {
	await ready();
	for (const p of list || []) {
		const country = String(p.country || "").toUpperCase();
		const code = String(p.code).toUpperCase();
		if (!CODE_RE.test(code) || (country && !COUNTRY_RE.test(country)) || !TYPES.includes(p.type)) throw new Error(`Bad regulatory param ${code}`);
		const names = p.names ? JSON.stringify(p.names) : null;
		await pool.query(
			`INSERT INTO ${T.p} (code, country, type, currency, name, names, description, source, package, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
			 ON DUPLICATE KEY UPDATE type = VALUES(type), currency = VALUES(currency), name = VALUES(name), names = VALUES(names), description = VALUES(description), source = VALUES(source), package = VALUES(package), date_edit = NOW()`,
			[code, country, p.type, p.currency || null, p.name, names, p.description || null, p.source || null, pkg]
		);
		const [[row]] = await pool.query(`SELECT id FROM ${T.p} WHERE code = ? AND country = ?`, [code, country]);
		for (const v of p.values || [])
			await pool.query(`INSERT INTO ${T.v} (id_param, date_from, value, note, date_add) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), note = VALUES(note)`, [
				row.id,
				v.date_from,
				normValue(p.type, v.value),
				v.note || null,
			]);
	}
	invalidate();
}

/* ═══ Перевірка формули (пісочниця) ═══ */
async function test(b) {
	let vars = {};
	if (b.vars && String(b.vars).trim()) {
		try {
			vars = JSON.parse(b.vars);
		} catch (e) {
			return { ok: false, error: { code: "vars", message: null } };
		}
		if (!vars || typeof vars !== "object" || Array.isArray(vars)) return { ok: false, error: { code: "vars", message: null } };
	}
	let compiled;
	try {
		compiled = formula.compile(b.expression);
	} catch (e) {
		if (e instanceof formula.FormulaError) return { ok: false, error: { code: e.code, pos: e.pos, message: e.message } };
		throw e;
	}
	const trace = [];
	try {
		const r = await evaluate(compiled, vars, { date: b.date, id_organization: Number(b.id_organization) || null, country: b.country || null, trace });
		return { ok: true, result: formula.toJson(r), type: formula.typeOf(r), variables: compiled.variables, params: trace, functions: compiled.functions };
	} catch (e) {
		if (e instanceof formula.FormulaError) return { ok: false, error: { code: e.code, pos: e.pos, message: e.message }, variables: compiled.variables, params: trace };
		throw e;
	}
}

module.exports = { TYPES, ready, invalidate, lookup, value, evaluate, list, get, save, remove, saveValue, removeValue, install, test, normValue };
