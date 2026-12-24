"use strict";

/**
 * Перенесення даних з іншої облікової програми (Облік → Імпорт даних): BAS, 1С та будь-яка програма, що зберігає таблицю в XLSX або CSV.
 *
 *   <prefix>accounting_imports      — файли: вид даних, аркуш, рядок заголовків, відповідність колонок, стан, підсумок, помилки рядків
 *   <prefix>accounting_import_links — що чому відповідає: код або назва з іншої програми → наш запис; окремо для кожної організації
 *
 * Перебіг: файл → колонки (поля вгадуються за назвою) → перевірка без запису → перенесення у фоні. Повторний файл не створює дублів:
 * записи знаходяться за відповідностями, кодами і назвами. Довідники — import-kinds.js, оборотно-сальдова відомість — import-balances.js.
 * Рядки файлу лежать у storage/imports, доки перенесення не завершено.
 *
 * Перенесення виконується від імені людини, яка його запустила. Перервалося (перезапуск сервера) — сторінка пропонує продовжити з того
 * самого рядка: стан "paused", коли запис не змінювався дві хвилини.
 *
 * Права: сторінка — accounting.journal (add); вид даних вимагає прав свого розділу (pages у import-kinds.js).
 */
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const auth = require("../authorization/authorization");
const file = require("./import-file");
const { KINDS, columnsOf, bad } = require("./import-kinds");
const balances = require("./import-balances");

const P = config.get("configDatabase").prefix;
const t = (name) => `\`${P}${name}\``;
const T = { i: t("accounting_imports"), l: t("accounting_import_links") };
const DIR = path.join(__dirname, "../../storage/imports");
const BALANCES = "balances";
const LIST = [...Object.keys(KINDS), BALANCES];
const MAX_ERRORS = 500;
const SAMPLE = 8;
const FLUSH = 20;
const KEEP_DAYS = 7;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const me = (req) => (req && req.user ? Number(req.user.userId || req.user.id) || null : null);
const json = (v, d) => (v === null || v === undefined ? d : typeof v === "string" ? JSON.parse(v) : v);

let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.i} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(16) NOT NULL COMMENT 'parties, contracts, items, stock, assets, employees, balances',
			  file_name VARCHAR(255) NOT NULL,
			  status ENUM('mapping','checking','running','done','failed','canceled') NOT NULL DEFAULT 'mapping',
			  sheet SMALLINT UNSIGNED NOT NULL DEFAULT 0,
			  header INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Рядок заголовків, з нуля',
			  mapping JSON NULL COMMENT 'Поле для кожної колонки',
			  options JSON NULL,
			  total INT UNSIGNED NOT NULL DEFAULT 0,
			  processed INT UNSIGNED NOT NULL DEFAULT 0,
			  created INT UNSIGNED NOT NULL DEFAULT 0,
			  matched INT UNSIGNED NOT NULL DEFAULT 0,
			  skipped INT UNSIGNED NOT NULL DEFAULT 0,
			  failed INT UNSIGNED NOT NULL DEFAULT 0,
			  checked TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Лічильники — результат перевірки без запису',
			  errors JSON NULL COMMENT '[{ row, message, vars, detail }]',
			  result JSON NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  date_end DATETIME NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, id)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Імпорт даних з іншої облікової програми'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.l} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  type VARCHAR(32) NOT NULL COMMENT 'client, supplier, contract, product, account, warehouse, money_account, …',
			  ext_key VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'c:код або n:назва',
			  value VARCHAR(32) NOT NULL COMMENT 'id запису або код рахунку',
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_key (id_organization, type, ext_key)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Імпорт даних: відповідність записів'`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Права ═══ */
const pagesOf = (kind) => (kind === BALANCES ? [["accounting.journal", "add"]] : KINDS[kind].pages);
const allowed = (req, kind) => LIST.includes(kind) && pagesOf(kind).every(([page, action]) => auth.hasPermission(req, page, action));
const allowedKinds = (req) => LIST.filter((k) => allowed(req, k));
async function orgOf(req, id) {
	const own = Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (own && !own.includes(Number(id))) throw httpErr(403, "accimport.e.forbidden");
	const o = await require("../organizations/organizations").get(Number(id));
	if (!o) throw httpErr(404, "accimport.e.not_found");
	return { id: Number(o.id), name: o.name_short, country: String(o.country || "").toUpperCase(), base_currency: o.base_currency };
}
async function jobOf(req, id) {
	await ready();
	const [[j]] = await pool.query(`SELECT *, (status IN ('running', 'checking') AND date_edit < NOW() - INTERVAL 2 MINUTE) AS stalled FROM ${T.i} WHERE id = ?`, [Number(id)]);
	if (!j) throw httpErr(404, "accimport.e.not_found");
	const org = await orgOf(req, j.id_organization);
	if (!allowed(req, j.kind)) throw httpErr(403, "accimport.e.forbidden");
	return { ...j, id: Number(j.id), org, sheet: Number(j.sheet), header: Number(j.header), mapping: json(j.mapping, []), options: json(j.options, {}), errors: json(j.errors, []), result: json(j.result, null), stalled: !!Number(j.stalled) };
}

/* ═══ Відповідності ═══ */
async function linksOf(idOrg) {
	const [rows] = await pool.query(`SELECT type, ext_key, value FROM ${T.l} WHERE id_organization = ?`, [idOrg]);
	const map = new Map();
	const of = (type) => map.get(type) || map.set(type, new Map()).get(type);
	for (const r of rows) of(r.type).set(r.ext_key, r.value);
	const short = (k) => String(k).slice(0, 191);
	return {
		get: (type, key) => of(type).get(short(key)) ?? null,
		all: (type) => [...of(type)],
		async set(type, key, value) {
			const k = short(key);
			if (of(type).get(k) === String(value)) return;
			await pool.query(`INSERT INTO ${T.l} (id_organization, type, ext_key, value, date_edit) VALUES (?, ?, ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), date_edit = NOW()`, [idOrg, type, k, String(value)]);
			of(type).set(k, String(value));
		},
		async remove(type, key) {
			await pool.query(`DELETE FROM ${T.l} WHERE id_organization = ? AND type = ? AND ext_key = ?`, [idOrg, type, short(key)]);
			of(type).delete(short(key));
		},
	};
}
/** Де лежить запис відповідності: видалений запис шукається заново */
const HOME = {
	client: ["clients", " AND deleted_at IS NULL"], supplier: ["products_suppliers", " AND deleted_at IS NULL"], contract: ["contracts", ""], product: ["products", " AND deleted_at IS NULL"],
	warehouse: ["products_warehouses", " AND deleted_at IS NULL"], money_account: ["money_accounts", ""], employee: ["users", ""], department: ["company_departments", ""], asset: ["fa_assets", ""],
};
/** Записи, що належать одній організації */
const OWNED = ["contract", "money_account", "asset"];
function aliveOf(idOrg) {
	const seen = new Map();
	return async (type, id) => {
		if (!Number(id)) return null;
		const k = `${type}:${id}`;
		if (!seen.has(k)) {
			let ok;
			if (HOME[type]) {
				const [[x]] = await pool.query(`SELECT id FROM ${t(HOME[type][0])} WHERE id = ?${HOME[type][1]}${OWNED.includes(type) ? " AND id_organization = ?" : ""}`, OWNED.includes(type) ? [Number(id), idOrg] : [Number(id)]);
				ok = !!x;
			} else ok = (await require("./charts").resolve(type, [id])).size > 0;
			seen.set(k, ok);
		}
		return seen.get(k) ? Number(id) : null;
	};
}
/** Запит для фонової роботи: права і мова людини, яка запустила перенесення */
const background = (req) => ({ user: req.user, headers: {}, __: req.__.bind(req), getLocale: () => (typeof req.getLocale === "function" ? req.getLocale() : "en") });
async function context(req, j) {
	const start = await require("./opening").startOf(j.org.id);
	return { req, org: j.org, job: j.id, options: j.options, idUser: me(req), lang: typeof req.getLocale === "function" ? req.getLocale() : "en", links: await linksOf(j.org.id), alive: aliveOf(j.org.id), start: start ? start.date : null, opening: start };
}

/* ═══ Файл ═══ */
const filePath = (id) => path.join(DIR, `accounting-${Number(id)}.json.gz`);
/** Останній прочитаний файл: сторінка залишків звертається до нього кілька разів поспіль */
let last = { id: 0, sheets: null };
async function sheetsOf(id) {
	if (last.id === Number(id)) return last.sheets;
	let raw;
	try {
		raw = await fs.promises.readFile(filePath(id));
	} catch (e) {
		throw httpErr(410, "accimport.e.file_gone");
	}
	last = { id: Number(id), sheets: JSON.parse(await new Promise((ok, no) => zlib.gunzip(raw, (e, b) => (e ? no(e) : ok(b))))) };
	return last.sheets;
}
function drop(id) {
	if (last.id === Number(id)) last = { id: 0, sheets: null };
	return fs.promises.unlink(filePath(id)).catch(() => {});
}
/** Недороблені перенесення старші за тиждень: файл видаляється */
async function sweep() {
	const [old] = await pool.query(`SELECT id FROM ${T.i} WHERE status IN ('mapping', 'checking', 'running') AND date_edit < NOW() - INTERVAL ${KEEP_DAYS} DAY LIMIT 100`);
	for (const x of old) {
		await pool.query(`UPDATE ${T.i} SET status = 'canceled', date_end = NOW() WHERE id = ?`, [x.id]);
		await drop(x.id);
	}
}
async function upload(req, b, buffer, name) {
	await ready();
	const org = await orgOf(req, b.id_organization);
	if (!allowed(req, b.kind)) throw httpErr(403, "accimport.e.forbidden");
	const sheets = await file.read(buffer, name);
	// Аркуш: з відомістю — перший, де є колонки Дебет / Кредит; інакше найбільший
	const fits = b.kind === BALANCES ? sheets.findIndex((s) => file.pairsOf(s.rows)) : -1;
	if (b.kind === BALANCES && fits < 0) throw bad("no_balance_columns");
	const sheet = fits >= 0 ? fits : sheets.reduce((m, s, i) => (s.rows.length > sheets[m].rows.length ? i : m), 0);
	const set = b.kind === BALANCES ? { header: 0, mapping: [], total: 0 } : layout(b.kind, sheets[sheet].rows);
	// Та сама таблиця, що й минулого разу: відповідність колонок і налаштування беруться звідти
	const [[prev]] = await pool.query(`SELECT mapping, options FROM ${T.i} WHERE id_organization = ? AND kind = ? AND status = 'done' ORDER BY id DESC LIMIT 1`, [org.id, b.kind]);
	const options = prev ? json(prev.options, {}) : {};
	delete options.pair;
	const [r] = await pool.query(`INSERT INTO ${T.i} (id_organization, kind, file_name, sheet, header, mapping, options, total, id_user, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`, [org.id, b.kind, String(name).slice(0, 255), sheet, set.header, JSON.stringify(set.mapping), JSON.stringify(options), set.total, me(req)]);
	try {
		await fs.promises.mkdir(DIR, { recursive: true });
		await fs.promises.writeFile(filePath(r.insertId), await new Promise((ok, no) => zlib.gzip(JSON.stringify(sheets), (e, x) => (e ? no(e) : ok(x)))));
	} catch (e) {
		await pool.query(`DELETE FROM ${T.i} WHERE id = ?`, [r.insertId]);
		throw e;
	}
	await sweep().catch((e) => logging.error("[accimport] sweep", e));
	return { id: Number(r.insertId) };
}
function layout(kind, rows, header = null) {
	const fields = columnsOf(kind);
	const n = header === null ? file.head(rows, fields) : header;
	const mapping = file.guess((rows[n] || { c: [] }).c, fields);
	return { header: n, mapping, total: file.records(rows, n, mapping).length };
}

/* ═══ Стан ═══ */
const localize = (req, e) => ({ row: e.row || null, message: req.__(e.message, { ...(e.vars || {}), ...(e.vars && e.vars.field ? { field: req.__(`accimport.f.${e.vars.field}`) } : {}) }), ...(e.detail ? { detail: e.detail } : {}) });
async function get(req, id) {
	const j = await jobOf(req, id);
	const start = await require("./opening").startOf(j.org.id);
	const out = {
		id: j.id, id_organization: j.org.id, kind: j.kind, file_name: j.file_name, status: j.stalled ? "paused" : j.status, options: j.options, total: Number(j.total), processed: Number(j.processed), checked: !!Number(j.checked),
		counts: { created: Number(j.created), matched: Number(j.matched), skipped: Number(j.skipped), failed: Number(j.failed) }, errors: j.errors.map((e) => localize(req, e)), result: j.result, start: start ? { date: start.date, status: start.status } : null,
	};
	if (j.status !== "mapping") return out;
	const sheets = await sheetsOf(j.id);
	const rows = sheets[j.sheet].rows;
	Object.assign(out, { sheets: sheets.map((s) => s.name), sheet: j.sheet });
	if (j.kind === BALANCES) return out;
	const width = Math.max(...rows.slice(j.header, j.header + 200).map((r) => r.c.length), 1);
	const head = rows[j.header] || { c: [] };
	const body = rows.slice(j.header + 1).filter((r) => r.c.some(Boolean));
	return {
		...out, header: j.header + 1, mapping: j.mapping, need: KINDS[j.kind].need, fields: KINDS[j.kind].fields.map((f) => f.key), choices: await choices(req, j),
		columns: Array.from({ length: width }, (_, i) => ({ name: head.c[i] || "", sample: body.slice(0, SAMPLE).map((r) => (r.c[i] || "").slice(0, 60)) })),
	};
}
/** Налаштування виду: допустимі значення; перше — типове */
async function choices(req, j) {
	const LISTS = {
		role: ["both", "client", "supplier"], party_kind: ["organization", "person"], contract_kind: ["sale", "purchase", "service", "agency", "lease", "loan", "other"], asset_kind: ["tangible", "intangible", "low_value"],
		useful_unit: ["months", "years"], depreciation_start: ["next_month", "same_month"], item_type: ["goods", "material", "semi_finished", "packaging", "low_value", "service", "work"], item_status: ["draft", "active"],
	};
	const out = {};
	for (const k of KINDS[j.kind].options) {
		if (LISTS[k]) out[k] = LISTS[k].map((v) => ({ value: v, name: req.__(`accimport.o.${k}_${v}`) }));
		else if (k === "id_warehouse") {
			const own = require("../authorization/access-scope").allowed(req, "warehouses");
			out[k] = [{ value: "", name: "—" }, ...(await require("./closing-stock").warehousesOf(j.org.id)).filter((w) => !own || own.map(Number).includes(w.id)).map((w) => ({ value: String(w.id), name: w.name }))];
		} else if (k === "id_schedule") out[k] = (await require("../hr/staff").schedules(req)).rows.filter((s) => s.active).map((s) => ({ value: String(s.id), name: s.name }));
	}
	return out;
}
async function list(req, idOrg) {
	await ready();
	const org = await orgOf(req, idOrg);
	const may = allowedKinds(req);
	const [rows] = may.length ? await pool.query(`SELECT id, kind, file_name, status, total, processed, created, matched, failed, date_add, (status IN ('running', 'checking') AND date_edit < NOW() - INTERVAL 2 MINUTE) AS stalled FROM ${T.i} WHERE id_organization = ? AND kind IN (?) ORDER BY id DESC LIMIT 30`, [org.id, may]) : [[]];
	return { rows: rows.map((r) => ({ id: Number(r.id), kind: r.kind, file_name: r.file_name, status: Number(r.stalled) ? "paused" : r.status, total: Number(r.total), processed: Number(r.processed), created: Number(r.created), matched: Number(r.matched), failed: Number(r.failed), date: r.date_add })) };
}
/** Аркуш, рядок заголовків, колонки, налаштування. Зміна аркуша чи заголовка розпізнає колонки заново */
async function configure(req, b) {
	const j = await jobOf(req, b.id);
	if (j.status !== "mapping") throw httpErr(409, "accimport.e.started");
	const sheets = await sheetsOf(j.id);
	const sheet = b.sheet === undefined ? j.sheet : Number(b.sheet);
	if (!sheets[sheet]) throw httpErr(400, "accimport.e.sheet");
	const { rows } = sheets[sheet];
	const options = { ...j.options, ...(b.options || {}) };
	if (j.kind === BALANCES) {
		if (!file.pairsOf(rows)) throw bad("no_balance_columns");
		if (sheet !== j.sheet) delete options.pair;
		await pool.query(`UPDATE ${T.i} SET sheet = ?, options = ?, date_edit = NOW() WHERE id = ? AND status = 'mapping'`, [sheet, JSON.stringify(options), j.id]);
		return {};
	}
	const moved = sheet !== j.sheet || (b.header !== undefined && Number(b.header) - 1 !== j.header);
	const header = b.header === undefined || sheet !== j.sheet ? (sheet !== j.sheet ? null : j.header) : Number(b.header) - 1;
	if (header !== null && !rows[header]) throw httpErr(400, "accimport.e.header");
	let set = layout(j.kind, rows, header);
	if (!moved) {
		const keys = new Set(KINDS[j.kind].fields.map((f) => f.key));
		const used = new Set();
		const mapping = (Array.isArray(b.mapping) ? b.mapping : j.mapping).map((k) => (keys.has(k) && !used.has(k) ? (used.add(k), k) : ""));
		set = { header: set.header, mapping, total: file.records(rows, set.header, mapping).length };
	}
	await pool.query(`UPDATE ${T.i} SET sheet = ?, header = ?, mapping = ?, options = ?, total = ?, processed = 0, created = 0, matched = 0, skipped = 0, failed = 0, checked = 0, errors = NULL, date_edit = NOW() WHERE id = ? AND status = 'mapping'`, [sheet, set.header, JSON.stringify(set.mapping), JSON.stringify(options), set.total, j.id]);
	return {};
}

/* ═══ Перевірка і перенесення ═══ */
/** dry — лише перевірка. Перерване перенесення продовжується з того самого рядка */
async function start(req, id, dry = false) {
	const j = await jobOf(req, id);
	if (j.kind === BALANCES) throw httpErr(400, "accimport.e.started");
	const kind = KINDS[j.kind];
	const lack = kind.need.filter((any) => !any.some((k) => j.mapping.includes(k)));
	if (lack.length) throw bad("need_column", { field: lack[0][0] });
	if (kind.start) {
		const s = await require("./opening").startOf(j.org.id);
		if (!s) throw bad("need_start");
		if (s.status !== "draft") throw httpErr(409, "accimport.e.opening_posted");
	}
	const resume = j.stalled && j.status === "running" && !dry;
	const from = resume && !kind.collect ? Number(j.processed) : 0;
	const [r] = await pool.query(
		`UPDATE ${T.i} SET status = ?, checked = ?, ${from ? "" : "processed = 0, created = 0, matched = 0, skipped = 0, failed = 0, errors = NULL, "}date_edit = NOW() WHERE id = ? AND (status = 'mapping' OR (status IN ('running', 'checking') AND date_edit < NOW() - INTERVAL 2 MINUTE))`,
		[dry ? "checking" : "running", dry ? 1 : 0, j.id]
	);
	if (!r.affectedRows) throw httpErr(409, "accimport.e.started");
	const bg = background(req);
	setImmediate(() => work(bg, { ...j, processed: from, ...(from ? {} : { created: 0, matched: 0, skipped: 0, failed: 0, errors: [] }) }, dry).catch((e) => logging.error("[accimport]", j.id, e)));
	return { total: Number(j.total) };
}
/** Помилка рядка для людини: переклад — під час показу */
function errorOf(e, row) {
	const fields = Array.isArray(e.errors) ? e.errors.map((x) => [x.field, x.message].filter(Boolean).join(": ")) : [];
	if (e.status) return { row, message: /^[\w-]+(\.[\w-]+)+$/.test(e.message) ? e.message : "accimport.e.row", vars: e.vars || e.params || {}, detail: (fields.join("; ") || (/^[\w-]+(\.[\w-]+)+$/.test(e.message) ? "" : e.message)).slice(0, 300) };
	return { row, message: "accimport.e.row", vars: {} };
}
async function work(req, j, dry) {
	const kind = KINDS[j.kind];
	const n = { processed: Number(j.processed), created: Number(j.created), matched: Number(j.matched), skipped: Number(j.skipped), failed: Number(j.failed) };
	const errors = j.errors || [];
	const status = dry ? "checking" : "running";
	/** false — перенесення зупинила людина */
	const flush = async () => {
		const [r] = await pool.query(`UPDATE ${T.i} SET processed = ?, created = ?, matched = ?, skipped = ?, failed = ?, errors = ?, date_edit = NOW() WHERE id = ? AND status = ?`, [n.processed, n.created, n.matched, n.skipped, n.failed, JSON.stringify(errors), j.id, status]);
		return r.affectedRows > 0;
	};
	try {
		const ctx = await context(req, j);
		await kind.load(ctx);
		const rows = file.records((await sheetsOf(j.id))[j.sheet].rows, j.header, j.mapping);
		let beat = Date.now();
		for (let i = n.processed; i < rows.length; i++) {
			try {
				const p = await kind.plan(ctx, rows[i].v);
				if (p.skip) n.skipped++;
				else {
					const done = dry ? null : await kind.write(ctx, p);
					n[p.id || done === "matched" ? "matched" : "created"]++;
				}
			} catch (e) {
				if (!e.status) logging.error("[accimport]", j.id, rows[i].n, e);
				n.failed++;
				if (errors.length < MAX_ERRORS) errors.push(errorOf(e, rows[i].n));
			}
			n.processed++;
			if (n.processed % FLUSH === 0 || Date.now() - beat > 5000) {
				if (!(await flush())) return;
				beat = Date.now();
			}
		}
		if (!(await flush())) return;
		if (dry) return void (await pool.query(`UPDATE ${T.i} SET status = 'mapping', date_edit = NOW() WHERE id = ? AND status = 'checking'`, [j.id]));
		const result = kind.finish ? await kind.finish(ctx) : null;
		await pool.query(`UPDATE ${T.i} SET status = 'done', result = ?, date_edit = NOW(), date_end = NOW() WHERE id = ? AND status = 'running'`, [result ? JSON.stringify(result) : null, j.id]);
		await drop(j.id);
	} catch (e) {
		if (!e.status) logging.error("[accimport]", j.id, e);
		// Збій підготовки або завершення: налаштування лишаються, спробу можна повторити
		errors.unshift({ ...errorOf(e, null) });
		await pool.query(`UPDATE ${T.i} SET status = 'mapping', checked = 0, failed = failed + 1, errors = ?, date_edit = NOW() WHERE id = ? AND status = ?`, [JSON.stringify(errors.slice(0, MAX_ERRORS)), j.id, status]);
	}
}
/** Зупинити: уже перенесені записи лишаються, наступний запуск їх знайде */
async function stop(req, id) {
	const j = await jobOf(req, id);
	const [r] = await pool.query(`UPDATE ${T.i} SET status = 'mapping', checked = 0, date_edit = NOW() WHERE id = ? AND status IN ('running', 'checking')`, [j.id]);
	if (!r.affectedRows) throw httpErr(409, "accimport.e.not_running");
	return {};
}
/** Прибрати файл; перенесені записи лишаються */
async function remove(req, id) {
	const j = await jobOf(req, id);
	const [r] = await pool.query(`DELETE FROM ${T.i} WHERE id = ? AND (status NOT IN ('running', 'checking') OR date_edit < NOW() - INTERVAL 2 MINUTE)`, [j.id]);
	if (!r.affectedRows) throw httpErr(409, "accimport.e.started");
	await drop(j.id);
	return {};
}

/* ═══ Оборотно-сальдова відомість ═══ */
async function balanceJob(req, id) {
	const j = await jobOf(req, id);
	if (j.kind !== BALANCES) throw httpErr(400, "accimport.e.not_found");
	if (j.status !== "mapping") throw httpErr(409, "accimport.e.started");
	return { j, ctx: await context(req, j), rows: (await sheetsOf(j.id))[j.sheet].rows };
}
async function balanceState(req, id) {
	const { ctx, rows } = await balanceJob(req, id);
	const s = await balances.state(ctx, rows);
	const names = new Map((await require("./charts").dimTypes(ctx.lang, (k) => req.__(k))).map((d) => [d.code, d.name]));
	return { ...s, types: Object.fromEntries([...new Set(s.missing.map((m) => m.type))].map((k) => [k, names.get(k) || k])), can_create: ["parties", "contracts"].every((k) => allowed(req, k)) };
}
async function balanceMatch(req, b) {
	const { ctx } = await balanceJob(req, b.id);
	await balances.match(ctx, b);
	return {};
}
async function balanceCreate(req, id) {
	const { ctx, rows } = await balanceJob(req, id);
	if (!["parties", "contracts"].every((k) => allowed(req, k))) throw httpErr(403, "accimport.e.forbidden");
	await require("../finance/contracts").ready();
	const r = await balances.createMissing(ctx, rows);
	return { ...r, errors: r.errors.map((e) => ({ name: e.name, ...localize(req, e) })) };
}
async function balanceApply(req, id) {
	const { j, ctx, rows } = await balanceJob(req, id);
	const r = await balances.apply(ctx, rows);
	const errors = r.failed.slice(0, MAX_ERRORS);
	// Нічого не записано — лишитися на налаштуванні, щоб виправити
	if (r.added) {
		await pool.query(`UPDATE ${T.i} SET status = 'done', total = ?, processed = ?, created = ?, failed = ?, errors = ?, result = ?, date_edit = NOW(), date_end = NOW() WHERE id = ?`, [r.added + r.failed.length, r.added, r.added, r.failed.length, JSON.stringify(errors), JSON.stringify({ blocked: r.blocked }), j.id]);
		await drop(j.id);
	}
	return { added: r.added, blocked: r.blocked, errors: errors.map((e) => ({ account: e.account, ...localize(req, e) })) };
}

/** Усі поля видів — для підписів на сторінці */
const FIELDS = [...new Set(Object.values(KINDS).flatMap((k) => k.fields.map((f) => f.key)))];

module.exports = { KINDS: LIST, FIELDS, ready, allowed, allowedKinds, upload, get, list, configure, start, stop, remove, balanceState, balanceMatch, balanceCreate, balanceApply, _test: { layout, errorOf } };
