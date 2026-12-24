"use strict";

/**
 * Реєстр нормативних змін (ACCOUNTING-SPEC 32) і перевірка нормативних параметрів (розділ 6: дата останньої перевірки, відповідальний).
 *
 *   <prefix>regulatory_changes      — зміна: джерело, дати публікації й чинності, зачеплені розділи, параметри й форми, опис впливу,
 *                                     відповідальний, стан, результат перевірки пакета. Записи пакета країни мають package + code
 *                                     і приходять уже опублікованими разом з його встановленням;
 *   <prefix>regulatory_changes_log  — хто, коли і чому змінив стан;
 *   <prefix>regulatory_reviews      — остання перевірка параметра людиною.
 *
 * Стани: new → analysis → development → testing → ready → published; rejected — зміна нас не стосується.
 *   опис впливу і дата чинності обов'язкові, щоб вийти з аналізу;
 *   "готово" — лише після вдалої перевірки пакета країни (золоті сценарії старих і нових періодів);
 *   "опубліковано" — параметри зміни мають значення з дати чинності; потрібне право на дію "Погодження".
 * Історичні періоди рахуються за нормами своєї дати: значення параметрів і версії форм мають дату початку, публікація їх не змінює.
 *
 * Сповіщення: публікація — групам, що працюють із зачепленими розділами (якщо є організація цієї країни); щодня — нагадування про
 * норми, чинні за 7 днів і сьогодні, та про неопубліковані зміни, до яких лишилося менше за 14 днів.
 * Права — accounting.params (view / add / edit / delete).
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");

const P = config.get("configDatabase").prefix;
const T = { c: `\`${P}regulatory_changes\``, l: `\`${P}regulatory_changes_log\``, r: `\`${P}regulatory_reviews\``, p: `\`${P}regulatory_params\``, v: `\`${P}regulatory_params_values\``, u: `\`${P}users\``, org: `\`${P}organizations\`` };
const FLOW = {
	new: ["analysis", "rejected"],
	analysis: ["development", "testing", "rejected"],
	development: ["testing", "analysis"],
	testing: ["ready", "development"],
	ready: ["published", "development"],
	published: [],
	rejected: ["new"],
};
const STATUSES = Object.keys(FLOW);
/** Розділ → сторінки прав, групи яких отримують сповіщення */
const AREAS = {
	vat: ["accounting.taxes"], income_tax: ["accounting.taxes"], single_tax: ["accounting.taxes"], payroll: ["hr.payroll"], hr: ["hr.employees"], other_taxes: ["accounting.taxes"],
	accounting: ["accounting.journal", "accounting.policy"], statements: ["accounting.statements"], forms: ["accounting.taxes"], primary: ["accounting.journal"], fiscal: ["finance.money"], trade: ["orders.settings"],
};
const REVIEW_DAYS = 90;
const DAY = 86400000;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const ymd = (v) => (v ? String(v instanceof Date ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString() : v).slice(0, 10) : null);
const today = () => ymd(new Date());
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const text = (v, n) => String(v === undefined || v === null ? "" : v).trim().slice(0, n) || null;
const json = (v, d) => {
	if (v === null || v === undefined || v === "") return d;
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return d;
	}
};
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("./params").ready();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.c} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  package VARCHAR(32) NULL COMMENT 'Пакет країни; NULL — внесено вручну',
			  code VARCHAR(64) NULL COMMENT 'Код запису в пакеті',
			  country CHAR(2) NOT NULL DEFAULT '',
			  title VARCHAR(255) NOT NULL,
			  names JSON NULL,
			  source_name VARCHAR(255) NULL,
			  source_url VARCHAR(500) NULL,
			  date_published DATE NULL,
			  date_effective DATE NULL,
			  areas JSON NOT NULL,
			  params JSON NOT NULL,
			  forms JSON NOT NULL,
			  impact TEXT NULL,
			  impacts JSON NULL,
			  status ENUM('new','analysis','development','testing','ready','published','rejected') NOT NULL DEFAULT 'new',
			  id_responsible INT UNSIGNED NULL,
			  check_result JSON NULL COMMENT 'Остання перевірка пакета: { ok, errors, tests, version }',
			  date_check DATETIME NULL,
			  pack_version VARCHAR(32) NULL,
			  version INT UNSIGNED NOT NULL DEFAULT 1,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_package (package, code),
			  KEY idx_effective (date_effective, status)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Нормативні зміни'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.l} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_change INT UNSIGNED NOT NULL,
			  status_from VARCHAR(16) NULL,
			  status_to VARCHAR(16) NOT NULL,
			  comment VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_change (id_change),
			  CONSTRAINT \`${P}fk_regchange_log\` FOREIGN KEY (id_change) REFERENCES ${T.c} (id) ON DELETE CASCADE
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Нормативні зміни: стани'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.r} (
			  code VARCHAR(64) NOT NULL,
			  country CHAR(2) NOT NULL DEFAULT '',
			  date_review DATE NOT NULL,
			  value TEXT NULL COMMENT 'Значення, яке підтверджено',
			  note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (code, country)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Нормативні параметри: остання перевірка'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Перевірка запису (без бази) ═══ */
const codes = (v, re, max = 200) => [...new Set((Array.isArray(v) ? v : String(v || "").split(/[\s,;]+/)).map((x) => String(x).trim().toUpperCase()).filter(Boolean))].slice(0, max).map((x) => {
	if (!re.test(x)) throw httpErr(400, "regulatory.e.code", { code: x.slice(0, 64) });
	return x;
});
function clean(b) {
	const title = text(b.title, 255);
	if (!title) throw httpErr(400, "regulatory.e.title");
	const country = String(b.country || "").trim().toUpperCase();
	if (country && !/^[A-Z]{2}$/.test(country)) throw httpErr(400, "regulatory.e.country");
	for (const k of ["date_published", "date_effective"]) if (b[k] && !isDate(b[k])) throw httpErr(400, "regulatory.e.date");
	const url = text(b.source_url, 500);
	// Посилання відкривається зі сторінки: лише http(s)
	if (url && !/^https?:\/\/[^\s"'<>]+$/i.test(url)) throw httpErr(400, "regulatory.e.url");
	const areas = [...new Set(Array.isArray(b.areas) ? b.areas.map(String) : [])];
	if (areas.some((a) => !Object.prototype.hasOwnProperty.call(AREAS, a))) throw httpErr(400, "regulatory.e.area");
	return {
		title, country, source_name: text(b.source_name, 255), source_url: url, date_published: b.date_published || null, date_effective: b.date_effective || null,
		areas: JSON.stringify(areas), params: JSON.stringify(codes(b.params, /^[A-Z][A-Z0-9_.]{0,63}$/)), forms: JSON.stringify(codes(b.forms, /^[A-Z0-9][A-Z0-9_.-]{0,31}$/)),
		impact: text(b.impact, 10000), id_responsible: Number(b.id_responsible) || null,
	};
}
/** Чого не вистачає для переходу в стан; null — можна. x: { status, impact, date_effective, check, missing } */
function blocker(x, to) {
	if (!(FLOW[x.status] || []).includes(to)) return "regulatory.e.flow";
	if (["development", "testing", "ready", "published"].includes(to)) {
		if (!x.date_effective) return "regulatory.e.need_date";
		if (!x.impact) return "regulatory.e.need_impact";
	}
	if (to === "ready" && x.has_pack && !(x.check && x.check.ok)) return "regulatory.e.need_check";
	if (to === "published" && (x.missing || []).length) return "regulatory.e.no_value";
	return null;
}

/* ═══ Читання ═══ */
const nameOf = (names, lang, fallback) => (names && (names[lang] || names.en)) || fallback;
const shape = (r, lang, day = today()) => {
	const eff = ymd(r.date_effective);
	return {
		id: Number(r.id), package: r.package || null, code: r.code || null, country: r.country || "", title: nameOf(json(r.names, null), lang, r.title), source_name: r.source_name || "", source_url: r.source_url || "",
		date_published: ymd(r.date_published), date_effective: eff, areas: json(r.areas, []), params: json(r.params, []), forms: json(r.forms, []), impact: nameOf(json(r.impacts, null), lang, r.impact || ""), status: r.status,
		id_responsible: r.id_responsible ? Number(r.id_responsible) : null, responsible: r.responsible || "", check: json(r.check_result, null), date_check: r.date_check || null, pack_version: r.pack_version || null, version: Number(r.version),
		days: eff ? Math.round((Date.parse(eff) - Date.parse(day)) / DAY) : null, late: !!eff && !["published", "rejected"].includes(r.status) && eff <= day,
	};
};
const SELECT = `SELECT c.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS responsible FROM ${T.c} c LEFT JOIN ${T.u} u ON u.id = c.id_responsible`;

async function list(f = {}, lang = "en") {
	await ready();
	const where = ["1 = 1"];
	const params = [];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (f.country) add("c.country = ?", String(f.country).toUpperCase());
	if (f.status === "open") add("c.status NOT IN ('published', 'rejected')");
	else if (STATUSES.includes(f.status)) add("c.status = ?", f.status);
	if (Object.prototype.hasOwnProperty.call(AREAS, String(f.area || ""))) add("JSON_CONTAINS(c.areas, ?)", JSON.stringify(f.area));
	const q = String(f.q || "").trim().slice(0, 100);
	if (q) {
		const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
		add("(c.title LIKE ? OR c.names LIKE ? OR c.source_name LIKE ? OR c.params LIKE ? OR c.forms LIKE ?)", like, like, like, like, like);
	}
	const [rows] = await pool.query(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY COALESCE(c.date_effective, '9999-12-31') DESC, c.id DESC LIMIT 1000`, params);
	const [countries] = await pool.query(`SELECT DISTINCT country FROM ${T.p} WHERE country <> '' UNION SELECT DISTINCT country FROM ${T.c} WHERE country <> '' ORDER BY country`);
	return { rows: rows.map((r) => shape(r, lang)), countries: countries.map((c) => c.country) };
}
/** Параметри зміни без значення з дати чинності */
async function missingOf(r) {
	const list = json(r.params, []);
	const eff = ymd(r.date_effective);
	if (!list.length || !eff) return [];
	const [rows] = await pool.query(`SELECT p.code FROM ${T.p} p JOIN ${T.v} v ON v.id_param = p.id AND v.date_from = ? WHERE p.code IN (?) AND p.country IN (?, '')`, [eff, list, r.country || ""]);
	const have = new Set(rows.map((x) => x.code));
	return list.filter((c) => !have.has(c));
}
const packFor = (country) => [...require("./packs").PACKS.entries()].filter(([, p]) => p.loaded && country && p.manifest.country === country).map(([code]) => code);
async function get(id, lang = "en") {
	await ready();
	const [[r]] = await pool.query(`${SELECT} WHERE c.id = ?`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "regulatory.e.not_found");
	const [log] = await pool.query(`SELECT l.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.l} l LEFT JOIN ${T.u} u ON u.id = l.id_user WHERE l.id_change = ? ORDER BY l.id DESC LIMIT 200`, [r.id]);
	const row = shape(r, lang);
	const missing = await missingOf(r);
	const x = { status: r.status, impact: r.impact || r.impacts, date_effective: r.date_effective, check: row.check, missing, has_pack: packFor(r.country).length > 0 };
	return { row: { ...row, missing, has_pack: x.has_pack, next: r.package ? [] : FLOW[r.status].map((to) => ({ to, blocked: blocker(x, to) })) }, log: log.map((l) => ({ date: l.date_add, from: l.status_from, to: l.status_to, comment: l.comment || "", user: l.user || "" })) };
}

/* ═══ Зміна ═══ */
const logRow = (q, id, from, to, comment, idUser) => q.query(`INSERT INTO ${T.l} (id_change, status_from, status_to, comment, id_user, date_add) VALUES (?, ?, ?, ?, ?, NOW())`, [id, from, to, text(comment, 500), idUser]);
/** Запис людини; записи пакета змінює лише пакет, опубліковані й відхилені — не редагуються */
async function own(id) {
	const [[r]] = await pool.query(`SELECT * FROM ${T.c} WHERE id = ?`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "regulatory.e.not_found");
	if (r.package) throw httpErr(409, "regulatory.e.package");
	return r;
}
async function save(req, b) {
	await ready();
	const row = clean(b);
	if (row.id_responsible) {
		const [[u]] = await pool.query(`SELECT id FROM ${T.u} WHERE id = ? AND active = 1`, [row.id_responsible]);
		if (!u) throw httpErr(400, "regulatory.e.responsible");
	}
	const known = JSON.parse(row.params);
	if (known.length) {
		const [have] = await pool.query(`SELECT DISTINCT code FROM ${T.p} WHERE code IN (?) AND country IN (?, '')`, [known, row.country]);
		const bad = known.find((c) => !have.some((h) => h.code === c));
		if (bad) throw httpErr(400, "regulatory.e.param", { code: bad });
	}
	if (!Number(b.id)) {
		const conn = await pool.getConnection();
		try {
			await conn.beginTransaction();
			const [r] = await conn.query(`INSERT INTO ${T.c} SET ?, status = 'new', date_add = NOW(), date_edit = NOW()`, [{ ...row, id_user: me(req) }]);
			await logRow(conn, r.insertId, null, "new", null, me(req));
			await conn.commit();
			return { id: Number(r.insertId) };
		} catch (e) {
			await conn.rollback().catch(() => {});
			throw e;
		} finally {
			conn.release();
		}
	}
	const cur = await own(b.id);
	if (["published", "rejected"].includes(cur.status)) throw httpErr(409, "regulatory.e.closed");
	// Змінилися дата, параметри чи форми — попередня перевірка пакета вже нічого не доводить
	const same = ymd(cur.date_effective) === row.date_effective && JSON.stringify(json(cur.params, [])) === row.params && JSON.stringify(json(cur.forms, [])) === row.forms && (cur.country || "") === row.country;
	const back = !same && cur.status === "ready" ? "testing" : cur.status;
	const [r] = await pool.query(`UPDATE ${T.c} SET ?, version = version + 1, date_edit = NOW() WHERE id = ? AND version = ?`, [{ ...row, status: back, ...(same ? {} : { check_result: null, date_check: null }) }, cur.id, Number(b.version) || 0]);
	if (!r.affectedRows) throw httpErr(409, "regulatory.e.version");
	if (back !== cur.status) await logRow(pool, cur.id, cur.status, back, null, me(req));
	return { id: Number(cur.id) };
}
async function remove(id) {
	await ready();
	const cur = await own(id);
	if (!["new", "rejected"].includes(cur.status)) throw httpErr(409, "regulatory.e.delete");
	await pool.query(`DELETE FROM ${T.c} WHERE id = ?`, [cur.id]);
	return { ok: true };
}
/** Перевірити пакети країни: правила, форми, золоті сценарії старих і нових періодів */
async function runCheck(id) {
	await ready();
	const cur = await own(id);
	if (["published", "rejected"].includes(cur.status)) throw httpErr(409, "regulatory.e.closed");
	const list = packFor(cur.country);
	if (!list.length) throw httpErr(409, "regulatory.e.no_pack");
	const out = { ok: true, errors: [], tests: 0, version: [] };
	for (const code of list) {
		const r = await require("./packs").checkPack(code);
		out.errors.push(...r.errors.slice(0, 20));
		out.tests += r.tests.length;
		out.version.push(require("./packs").PACKS.get(code).manifest.version);
	}
	out.ok = !out.errors.length;
	out.version = out.version.join(", ");
	await pool.query(`UPDATE ${T.c} SET check_result = ?, date_check = NOW() WHERE id = ?`, [JSON.stringify(out), cur.id]);
	return { check: out };
}
async function setStatus(req, id, to, comment) {
	await ready();
	const cur = await own(id);
	if (!STATUSES.includes(to)) throw httpErr(400, "regulatory.e.flow");
	const missing = to === "published" ? await missingOf(cur) : [];
	const why = blocker({ status: cur.status, impact: cur.impact, date_effective: cur.date_effective, check: json(cur.check_result, null), missing, has_pack: packFor(cur.country).length > 0 }, to);
	if (why) throw httpErr(409, why, { codes: missing.join(", ") });
	if (to === "rejected" && !text(comment, 500)) throw httpErr(400, "regulatory.e.reason");
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		const [r] = await conn.query(`UPDATE ${T.c} SET status = ?, version = version + 1, date_edit = NOW() WHERE id = ? AND status = ?`, [to, cur.id, cur.status]);
		if (!r.affectedRows) throw httpErr(409, "regulatory.e.version");
		await logRow(conn, cur.id, cur.status, to, comment, me(req));
		await conn.commit();
	} catch (e) {
		await conn.rollback().catch(() => {});
		throw e;
	} finally {
		conn.release();
	}
	if (to === "published") await announce([Number(cur.id)]).catch((e) => require("../../logging/logging").error(e));
	return { id: Number(cur.id), status: to };
}

/* ═══ Пакет країни ═══ */
const REG_CODE = /^[a-z0-9][a-z0-9_.-]{1,63}$/;
/** Контрактна перевірка записів пакета (packs.check); paramCodes — параметри того ж пакета */
function checkPackage(items, paramCodes, errors, where) {
	if (!Array.isArray(items)) return errors.push(`${where}: must be an array`);
	const seen = new Set();
	for (const x of items) {
		const at = `${where}: change ${x && x.code}`;
		if (!x || !REG_CODE.test(String(x.code || "")) || seen.has(x.code)) {
			errors.push(`${at}: code`);
			continue;
		}
		seen.add(x.code);
		if (!x.names || !x.names.en) errors.push(`${at}: names.en`);
		if (!isDate(x.date_effective)) errors.push(`${at}: date_effective`);
		if (!x.source_name || !x.source_url) errors.push(`${at}: source`);
		if (!x.impact || !x.impact.en) errors.push(`${at}: impact.en`);
		try {
			clean({ ...x, title: "x", impact: null });
		} catch (e) {
			errors.push(`${at}: ${e.message} ${e.vars ? e.vars.code : ""}`.trim());
		}
		for (const c of x.params || []) {
			const p = paramCodes.get(c);
			if (!p) errors.push(`${at}: unknown param ${c}`);
			else if (!p.has(x.date_effective)) errors.push(`${at}: param ${c} has no value from ${x.date_effective}`);
		}
	}
}
/** Встановлення пакета: нові записи публікуються, наявні оновлюються; повертає id нових — для сповіщення */
async function installPackage(pkg, country, version, items, idUser) {
	await ready();
	const [have] = await pool.query(`SELECT id, code FROM ${T.c} WHERE package = ?`, [pkg]);
	const by = new Map(have.map((x) => [x.code, Number(x.id)]));
	const first = !have.length;
	const added = [];
	for (const x of items) {
		const row = { ...clean({ ...x, country: x.country || country, title: x.names.en, impact: x.impact.en }), names: JSON.stringify(x.names), impacts: JSON.stringify(x.impact), pack_version: version };
		delete row.id_responsible;
		if (by.has(x.code)) {
			delete row.pack_version; // версія, з якою зміна прийшла
			await pool.query(`UPDATE ${T.c} SET ?, date_edit = NOW() WHERE id = ?`, [row, by.get(x.code)]);
			continue;
		}
		const [r] = await pool.query(`INSERT INTO ${T.c} SET ?, status = 'published', date_add = NOW(), date_edit = NOW()`, [{ ...row, package: pkg, code: x.code, id_user: idUser }]);
		await logRow(pool, r.insertId, null, "published", `${pkg} ${version}`, idUser);
		added.push(Number(r.insertId));
	}
	// Перше встановлення приносить історію: сповіщати про давно чинні норми не треба
	if (added.length && !first) await announce(added).catch((e) => require("../../logging/logging").error(e));
	return { added: added.length, updated: items.length - added.length };
}

/* ═══ Сповіщення ═══ */
const LOCALE = process.env.APP_LOCALE || "uk";
const say = (k, v) => require("../../config/i18n/i18n").__({ phrase: k, locale: LOCALE }, v || {});
async function groupsFor(areas, country) {
	if (country) {
		const [[o]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.org} WHERE UPPER(country) = ? AND status <> 'closed'`, [country]);
		if (!Number(o.n)) return [];
	}
	const slugs = [...new Set(areas.flatMap((a) => AREAS[a] || []))];
	if (!slugs.length) slugs.push("accounting.params");
	const [rows] = await pool.query(`SELECT DISTINCT x.id_group FROM \`${P}users_groups_permissions\` x JOIN \`${P}users_permissions_pages\` p ON p.id = x.id_page JOIN \`${P}users_groups\` g ON g.id = x.id_group AND g.active = 1 WHERE p.slug IN (?) AND x.can_view = 1`, [slugs]);
	return rows.map((r) => Number(r.id_group));
}
const date = (d) => String(d || "").split("-").reverse().join(".");
async function send(audience, key, row, title, priority) {
	await require("../notifications").notify({
		type: "finance", channels: ["inapp", "webpush"], audience, key: `${key}_${row.id}_${Object.values(audience)[0]}`, priority,
		payload: { title, message: `${row.title}. ${say("regulatory.n.from", { date: date(row.date_effective) })}`, url: `/finance/regulatory/?id=${row.id}`, date: new Date().toISOString() },
	});
}
async function announce(ids) {
	if (!ids.length) return;
	const [rows] = await pool.query(`${SELECT} WHERE c.id IN (?)`, [ids]);
	for (const r of rows) {
		const row = shape(r, LOCALE);
		for (const group of await groupsFor(row.areas, row.country)) await send({ group }, "regchange", row, say("regulatory.n.published"), 5);
	}
}
/** Щодня: чинність за 7 днів і сьогодні; зміни, які не встигають опублікувати */
async function daily() {
	await ready();
	const day = today();
	const [rows] = await pool.query(`${SELECT} WHERE (c.status = 'published' AND c.date_effective IN (?)) OR (c.status NOT IN ('published', 'rejected') AND c.date_effective <= ?)`, [[day, addDays(day, 7)], addDays(day, 14)]);
	let sent = 0;
	for (const r of rows) {
		const row = shape(r, LOCALE, day);
		if (row.status === "published") {
			for (const group of await groupsFor(row.areas, row.country)) (await send({ group }, `regsoon_${day}`, row, say(row.days ? "regulatory.n.soon" : "regulatory.n.today", { n: row.days }), 5), sent++);
			continue;
		}
		// Не встигаємо: у день чинності й після — щодня, раніше — щотижня
		if (!row.late && row.days % 7 !== 0) continue;
		const to = row.id_responsible ? [{ user: row.id_responsible }] : (await groupsFor([], "")).map((group) => ({ group }));
		for (const audience of to) (await send(audience, `reglate_${day}`, row, say(row.late ? "regulatory.n.late" : "regulatory.n.open"), row.late ? 8 : 6), sent++);
	}
	return { sent };
}

/* ═══ Перевірка параметрів і календар значень ═══ */
/** Стан перевірки: never — не перевіряли; changed — значення змінилося після перевірки; stale — давно; ok */
function reviewState(p, day, days = REVIEW_DAYS) {
	if (!p.date_review) return "never";
	if (String(p.value ?? "") !== String(p.reviewed_value ?? "")) return "changed";
	return Date.parse(day) - Date.parse(p.date_review) > days * DAY ? "stale" : "ok";
}
async function reviews(f = {}, lang = "en") {
	await ready();
	const day = today();
	const { rows, countries } = await require("./params").list({ country: f.country ? String(f.country) : "*", q: f.q, date: day }, lang);
	const [last] = await pool.query(`SELECT r.*, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS user FROM ${T.r} r LEFT JOIN ${T.u} u ON u.id = r.id_user`);
	const [src] = await pool.query(`SELECT id, source FROM ${T.p}`);
	const by = new Map(last.map((x) => [`${x.country}|${x.code}`, x]));
	const source = new Map(src.map((x) => [Number(x.id), x.source || ""]));
	const out = rows.map((p) => {
		const r = by.get(`${p.country}|${p.code}`);
		const link = /^https?:\/\//i.test(source.get(p.id) || "") ? source.get(p.id) : "";
		const x = { id: p.id, code: p.code, country: p.country, name: p.name, type: p.type, value: p.value, date_from: p.date_from, next_from: p.next_from, source: source.get(p.id) || "", link, date_review: r ? ymd(r.date_review) : null, reviewed_value: r ? r.value : null, note: r ? r.note || "" : "", user: r ? r.user || "" : "" };
		return { ...x, state: reviewState(x, day) };
	});
	const count = (s) => out.filter((x) => x.state === s).length;
	return { rows: f.state === "todo" ? out.filter((x) => x.state !== "ok") : out, countries, days: REVIEW_DAYS, totals: { all: out.length, never: count("never"), changed: count("changed"), stale: count("stale"), ok: count("ok") } };
}
/** Позначити параметри перевіреними: запам'ятовується підтверджене значення */
async function review(req, ids, note) {
	await ready();
	const list = [...new Set((ids || []).map(Number).filter((x) => x > 0))].slice(0, 500);
	if (!list.length) throw httpErr(400, "regulatory.e.choose");
	const day = today();
	const [rows] = await pool.query(`SELECT p.code, p.country, (SELECT v.value FROM ${T.v} v WHERE v.id_param = p.id AND v.date_from <= ? ORDER BY v.date_from DESC LIMIT 1) AS value FROM ${T.p} p WHERE p.id IN (?)`, [day, list]);
	if (!rows.length) throw httpErr(404, "regulatory.e.not_found");
	await pool.query(`INSERT INTO ${T.r} (code, country, date_review, value, note, id_user, date_add) VALUES ? ON DUPLICATE KEY UPDATE date_review = VALUES(date_review), value = VALUES(value), note = VALUES(note), id_user = VALUES(id_user), date_add = VALUES(date_add)`, [rows.map((r) => [r.code, r.country || "", day, r.value === undefined ? null : r.value, text(note, 500), me(req), new Date()])]);
	return { n: rows.length };
}
/** Зміни значень параметрів: майбутні й за останні два роки, з попереднім значенням і нормативною зміною, що їх спричинила */
async function timeline(f = {}, lang = "en") {
	await ready();
	const day = today();
	const where = ["v.date_from >= ?"];
	const params = [addDays(day, -730)];
	if (f.country) (where.push("p.country = ?"), params.push(String(f.country).toUpperCase()));
	const [rows] = await pool.query(
		`SELECT p.code, p.country, p.type, p.currency, p.name, p.names, v.value, v.date_from, v.note, (SELECT x.value FROM ${T.v} x WHERE x.id_param = p.id AND x.date_from < v.date_from ORDER BY x.date_from DESC LIMIT 1) AS was
		   FROM ${T.v} v JOIN ${T.p} p ON p.id = v.id_param WHERE ${where.join(" AND ")} ORDER BY v.date_from DESC, p.code LIMIT 1000`,
		params
	);
	const [changes] = await pool.query(`SELECT id, title, names, country, date_effective, params FROM ${T.c} WHERE status <> 'rejected' AND date_effective >= ?`, [addDays(day, -730)]);
	const cause = (r) => changes.find((c) => (c.country || "") === (r.country || "") && ymd(c.date_effective) === ymd(r.date_from) && json(c.params, []).includes(r.code));
	return {
		rows: rows
			// Значення повторене з нової дати (той самий розмір на новий рік) — не зміна
			.filter((r) => String(r.was ?? "") !== String(r.value ?? ""))
			.map((r) => {
				const c = cause(r);
				return { code: r.code, country: r.country || "", name: nameOf(json(r.names, null), lang, r.name), type: r.type, currency: r.currency || "", was: r.was === undefined ? null : r.was, value: r.value, date: ymd(r.date_from), note: r.note || "", future: ymd(r.date_from) > day, change: c ? { id: Number(c.id), title: nameOf(json(c.names, null), lang, c.title) } : null };
			}),
	};
}
async function people() {
	const [rows] = await pool.query(`SELECT id, NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name, email FROM ${T.u} WHERE active = 1 ORDER BY first_name, last_name LIMIT 1000`);
	return rows.map((u) => ({ id: Number(u.id), name: u.name || u.email || `#${u.id}` }));
}

module.exports = { FLOW, STATUSES, AREAS, REVIEW_DAYS, ready, list, get, save, remove, runCheck, setStatus, checkPackage, installPackage, daily, reviews, review, timeline, people, _test: { clean, blocker, reviewState, isDate } };
