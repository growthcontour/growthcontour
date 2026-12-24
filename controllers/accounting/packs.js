"use strict";

/**
 * Пакети країн (етап L13): завантажувач, контрактні перевірки, "золоті" сценарії, встановлення даних.
 *
 * Пакет — звичайний модуль системи (modules/<name>/) з файлом accounting.json (опис — docs/accounting-pack-sdk.md):
 *   { code, country, version, requires_core, names, standards,
 *     provides: { charts: [файли], posting_rules: { <код плану>: файл }, regulatory_data: [файли], taxes: [файли],
 *                 report_forms: [файли], regulatory_changes: [файли], doc_types: ["вид документа", …] },
 *                 doc_types — види документів, які дає провайдер проведення самого модуля пакета (posting.registerProvider
 *                 у коді модуля); правила пакета можуть на них посилатися, перевірка їх знає й без запущеного модуля
 *     hooks: "accounting.js",            — module.exports = (sdk) => { ... } — код пакета
 *     tests: ["tests/*.json"] }          — золоті сценарії: документ → очікувані проводки
 * Шляхи — відносно теки модуля; "*" у назві файлу — усі файли теки за маскою.
 *
 * Що робиться коли:
 *   loadAll()   — у кожному процесі після завантаження модулів: шаблони планів, правил і форм пакета реєструються
 *                 в пам'яті, hooks(sdk) викликається один раз; лише для увімкнених модулів
 *   install()   — кнопка "Встановити / оновити": нормативні параметри, податки, форми звітності у базу
 *                 (план рахунків організації ставиться з шаблону на сторінці "План рахунків"); фіксується у
 *                 <prefix>accounting_packs (версія, час, звіт)
 *   check()     — контрактні перевірки і золоті сценарії без запису в базу (кнопка "Перевірити")
 *
 * Право accounting.packs: view — список і перевірка; edit — встановлення.
 */
const fs = require("fs");
const path = require("path");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const logging = require("../../logging/logging");
const money = require("../../helpers/money");
const formula = require("../../helpers/formula");

const P = config.get("configDatabase").prefix;
const LANG = process.env.APP_LOCALE || "uk";
const T = { p: `\`${P}accounting_packs\`` };
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const PACK_CODE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const VERSION_RE = /^\d+(\.\d+){1,3}$/;
const CHART_CODE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const ACC_CODE_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,15}$/;
const ACC_TYPES = ["asset", "liability", "equity", "income", "expense", "off_balance"];
const PARAM_TYPES = ["number", "percent", "money", "string", "bool", "date", "scale", "json"];
const MANIFEST = "accounting.json";
const CORE_VERSION = "0.0.0.9";

/* ═══ Права ═══ */
const PAGE = "accounting.packs";
const PAGE_NAMES = { en: "Country packs", uk: "Пакети країн", de: "Länderpakete", es: "Paquetes de país", fr: "Packs pays", it: "Pacchetti paese", pl: "Pakiety krajów", nl: "Landenpakketten", pt: "Pacotes de país", ja: "国別パッケージ", ko: "국가 패키지", zh: "国家包" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (page) return;
			const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
			await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 12)`, [PAGE, parent ? parent.id : null]);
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

/* ═══ Версії ═══ */
function cmpVersion(a, b) {
	const x = String(a).split(".").map(Number);
	const y = String(b).split(".").map(Number);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] || 0) - (y[i] || 0);
		if (d) return d > 0 ? 1 : -1;
	}
	return 0;
}
/** ">=0.0.0.9", "0.0.0.9" (те саме що >=), "<0.0.2" — через пробіл */
function satisfies(version, range) {
	if (!range) return true;
	return String(range)
		.trim()
		.split(/\s+/)
		.every((part) => {
			const m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)*)$/.exec(part);
			if (!m) return false;
			const c = cmpVersion(version, m[2]);
			return { ">=": c >= 0, "<=": c <= 0, ">": c > 0, "<": c < 0, "=": c === 0 }[m[1] || ">="];
		});
}

/* ═══ Файли пакета ═══ */
function resolveFiles(dir, list) {
	const out = [];
	for (const rel of [].concat(list || [])) {
		const norm = path.normalize(String(rel));
		if (norm.startsWith("..") || path.isAbsolute(norm)) throw new Error(`Path outside the module: ${rel}`);
		if (norm.includes("*")) {
			const d = path.join(dir, path.dirname(norm));
			const re = new RegExp("^" + path.basename(norm).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
			if (fs.existsSync(d)) for (const f of fs.readdirSync(d).sort()) if (re.test(f)) out.push(path.join(d, f));
		} else out.push(path.join(dir, norm));
	}
	return out;
}
function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (e) {
		throw new Error(`${path.basename(file)}: ${e.code === "ENOENT" ? "file not found" : e.message}`);
	}
}

/** Прочитати пакет з теки модуля: { manifest, data: { charts, rules, params, taxes, forms, tests }, hooksFile } */
function readPack(dir) {
	const manifest = readJson(path.join(dir, MANIFEST));
	const pv = manifest.provides || {};
	const read = (list) => resolveFiles(dir, list).map((f) => ({ file: path.relative(dir, f), data: readJson(f) }));
	const rules = [];
	for (const [chart, rel] of Object.entries(pv.posting_rules || {})) for (const x of read(rel)) rules.push({ chart, file: x.file, list: x.data });
	return {
		dir,
		manifest,
		data: { charts: read(pv.charts), rules, params: read(pv.regulatory_data), taxes: read(pv.taxes), forms: read(pv.report_forms), changes: read(pv.regulatory_changes), tests: read(manifest.tests) },
		hooksFile: manifest.hooks ? path.join(dir, path.normalize(manifest.hooks)) : null,
	};
}

/* ═══ Контрактні перевірки (без бази) ═══ */
function compiles(src) {
	formula.compile(String(src));
}
function checkChart(t, errors, where) {
	if (!t || !CHART_CODE_RE.test(t.code)) return errors.push(`${where}: chart code`);
	if (!Array.isArray(t.accounts) || !t.accounts.length) return errors.push(`${where}: no accounts`);
	const seen = new Set();
	for (const a of t.accounts) {
		if (!ACC_CODE_RE.test(String(a.code))) errors.push(`${where}: bad account code ${a.code}`);
		if (seen.has(a.code)) errors.push(`${where}: duplicate account ${a.code}`);
		if (a.parent && !seen.has(a.parent)) errors.push(`${where}: account ${a.code}: parent ${a.parent} must come earlier`);
		if (!ACC_TYPES.includes(a.type)) errors.push(`${where}: account ${a.code}: type ${a.type}`);
		if (!a.names || !a.names.en) errors.push(`${where}: account ${a.code}: names.en`);
		seen.add(a.code);
	}
}
function checkRules(list, accounts, errors, where, own = []) {
	if (!Array.isArray(list)) return errors.push(`${where}: rules must be an array`);
	const docTypes = new Set([...require("./posting").docTypes().map((d) => d.doc_type), ...own]);
	const codes = new Set();
	for (const r of list) {
		const w = `${where}: rule ${r.code}`;
		if (!r.code || codes.has(r.code)) errors.push(`${w}: code missing or duplicate`);
		codes.add(r.code);
		if (!docTypes.has(r.doc_type)) errors.push(`${w}: unknown doc_type ${r.doc_type}`);
		try {
			if (r.condition) compiles(r.condition);
		} catch (e) {
			errors.push(`${w}: condition: ${e.message}`);
		}
		if (!Array.isArray(r.lines) || !r.lines.length) errors.push(`${w}: no lines`);
		for (const [i, l] of (r.lines || []).entries()) {
			for (const side of ["dt", "ct"]) {
				const v = String(l[side] || "");
				if (v.startsWith("=")) {
					try {
						compiles(v.slice(1));
					} catch (e) {
						errors.push(`${w} line ${i + 1} ${side}: ${e.message}`);
					}
					// рядки-літерали з цифрою вважаються кодами рахунків (інші — значення для порівняння: 'bank', 'client')
					for (const m of v.matchAll(/'([^']+)'|"([^"]+)"/g)) {
						const c = m[1] || m[2];
						if (accounts && /\d/.test(c) && ACC_CODE_RE.test(c) && !accounts.has(c)) errors.push(`${w} line ${i + 1}: account ${c} not in chart`);
					}
				} else if (accounts && !accounts.has(v)) errors.push(`${w} line ${i + 1}: account ${v} not in chart`);
			}
			for (const f of ["amount", "currency", "amount_cur", "qty"])
				try {
					if (l[f]) compiles(l[f]);
					else if (f === "amount") errors.push(`${w} line ${i + 1}: amount`);
				} catch (e) {
					errors.push(`${w} line ${i + 1} ${f}: ${e.message}`);
				}
		}
	}
}
function checkParams(list, errors, where) {
	if (!Array.isArray(list)) return errors.push(`${where}: must be an array`);
	for (const p of list) {
		if (!/^[A-Z][A-Z0-9_.]{0,63}$/.test(String(p.code || ""))) errors.push(`${where}: param code ${p.code}`);
		if (p.country && !COUNTRY_RE.test(p.country)) errors.push(`${where}: param ${p.code}: country`);
		if (!PARAM_TYPES.includes(p.type)) errors.push(`${where}: param ${p.code}: type ${p.type}`);
		for (const v of p.values || []) if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v.date_from))) errors.push(`${where}: param ${p.code}: date_from ${v.date_from}`);
		if (!p.source) errors.push(`${where}: param ${p.code}: source (official reference) is required`);
	}
}
function checkTaxes(d, errors, where) {
	const rates = new Set();
	for (const t of d.taxes || []) {
		if (!t.code) errors.push(`${where}: tax code`);
		for (const r of t.rates || []) {
			rates.add(`${t.code}.${r.code}`);
			if (r.kind === "formula")
				try {
					compiles(r.formula);
				} catch (e) {
					errors.push(`${where}: rate ${t.code}.${r.code}: ${e.message}`);
				}
		}
	}
	const groups = new Set();
	for (const g of d.groups || []) {
		groups.add(g.code);
		for (const it of g.rates || []) if (!rates.has(it.rate)) errors.push(`${where}: group ${g.code}: unknown rate ${it.rate}`);
	}
	for (const r of d.rules || []) {
		if (!groups.has(r.group)) errors.push(`${where}: rule ${r.key || "?"}: unknown group ${r.group}`);
		if (!["sale", "purchase"].includes(r.direction)) errors.push(`${where}: rule ${r.key || "?"}: direction`);
		if (!r.key) errors.push(`${where}: rule without key (needed for updates)`);
	}
}
function checkForm(f, accounts, errors, where) {
	const st = require("./statements");
	if (!f || !/^[a-z][a-z0-9_]{1,47}$/.test(String(f.code || ""))) return errors.push(`${where}: form code`);
	if (!st.KINDS.includes(f.kind)) errors.push(`${where}: form ${f.code}: kind`);
	try {
		st.checkDefinition(f);
	} catch (e) {
		errors.push(`${where}: form ${f.code}: ${e.message} ${JSON.stringify(e.vars || {})}`);
	}
	if (accounts)
		for (const r of (f.rows || []).flatMap((x) => (f.columns || [{}]).filter((c) => !c.sum).map((c) => ({ code: x.code, formula: String((x.cells && x.cells[c.code] !== undefined ? x.cells[c.code] : x.formula) || "").replace(/@/g, c.mask || "@") }))))
			for (const m of r.formula.matchAll(/\b(?:cbd|cbc|obd|obc|cb|ob|dt|ct|net|corr)\(\s*["']([^"']*)["']\s*(?:,\s*["']([^"']*)["'])?/g))
				for (const mask of [m[1], m[2]].filter(Boolean))
					for (const p of mask.split(",").map((s) => s.trim().replace(/^-/, "")).filter(Boolean))
						if (![...accounts].some((c) => c.startsWith(p))) errors.push(`${where}: form ${f.code} row ${r.code}: no accounts for "${p}"`);
}

/** Золоті сценарії: { name, chart, doc_type, date?, vars, expect: [{ dt, ct, amount }] } за правилами пакета */
async function runTests(pack, ruleSets) {
	const posting = require("./posting");
	const out = [];
	for (const t of pack.data.tests) {
		for (const sc of [].concat(t.data)) {
			const name = `${t.file}: ${sc.name || "?"}`;
			try {
				const rules = (ruleSets.get(sc.chart) || []).filter((r) => r.doc_type === sc.doc_type).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || String(a.code).localeCompare(b.code));
				const lines = [];
				for (const r of rules) lines.push(...(await posting.evalRule(r, { date: sc.date || "2026-01-15", id_organization: 0, country: sc.country || pack.manifest.country || "ZZ", vars: sc.vars || {} })));
				const norm = (l) => `${l.dt}|${l.ct}|${money.D(l.amount).toFixed(2)}`;
				const got = lines.map(norm).sort();
				const exp = (sc.expect || []).map(norm).sort();
				const ok = got.length === exp.length && got.every((x, i) => x === exp[i]);
				out.push({ name, ok, expected: exp, got });
			} catch (e) {
				out.push({ name, ok: false, error: e.message });
			}
		}
	}
	return out;
}

/** Повна перевірка пакета: { errors, warnings, tests } */
async function check(pack) {
	const errors = [];
	const warnings = [];
	const m = pack.manifest || {};
	if (!PACK_CODE_RE.test(String(m.code || ""))) errors.push("manifest: code (a-z, 0-9, _)");
	if (m.country && !COUNTRY_RE.test(m.country)) errors.push("manifest: country (ISO 3166-1 alpha-2)");
	if (!VERSION_RE.test(String(m.version || ""))) errors.push("manifest: version (e.g. 2026.12.1)");
	if (!satisfies(CORE_VERSION, m.requires_core)) errors.push(`manifest: requires_core ${m.requires_core} does not match core ${CORE_VERSION}`);
	if (!m.names || !m.names.en) warnings.push("manifest: names.en");
	if (pack.hooksFile && !fs.existsSync(pack.hooksFile)) errors.push(`manifest: hooks file not found (${m.hooks})`);
	// Види документів провайдерів самого модуля пакета
	const ownDocTypes = Array.isArray((m.provides || {}).doc_types) ? m.provides.doc_types.map(String) : [];
	for (const d of ownDocTypes) if (!/^[a-z][a-z0-9_]{1,63}$/.test(d)) errors.push(`manifest: provides.doc_types: ${d}`);
	// Плани рахунків: пакета і ядра (для правил на план ядра)
	const charts = new Map();
	for (const c of require("./charts").templatesRaw()) charts.set(c.code, new Set(c.accounts.map((a) => String(a.code))));
	for (const c of pack.data.charts) {
		checkChart(c.data, errors, c.file);
		if (c.data && Array.isArray(c.data.accounts)) charts.set(c.data.code, new Set(c.data.accounts.map((a) => String(a.code))));
	}
	const ruleSets = new Map();
	for (const r of pack.data.rules) {
		if (!charts.has(r.chart)) errors.push(`${r.file}: unknown chart ${r.chart}`);
		checkRules(r.list, charts.get(r.chart), errors, r.file, ownDocTypes);
		ruleSets.set(r.chart, [...(ruleSets.get(r.chart) || []), ...(Array.isArray(r.list) ? r.list : [])]);
	}
	for (const p of pack.data.params) checkParams(p.data, errors, p.file);
	for (const t of pack.data.taxes) checkTaxes(t.data, errors, t.file);
	for (const f of pack.data.forms) for (const form of [].concat(f.data)) checkForm(form, form.chart ? charts.get(form.chart) : null, errors, f.file);
	const paramCodes = new Map(pack.data.params.flatMap((x) => (Array.isArray(x.data) ? x.data : [])).map((p) => [p.code, new Set((p.values || []).map((v) => v.date_from))]));
	for (const c of pack.data.changes) require("./regulatory").checkPackage(c.data, paramCodes, errors, c.file);
	if (!pack.data.tests.length) warnings.push("no golden scenarios (tests)");
	const tests = errors.length ? [] : await runTests(pack, ruleSets);
	for (const t of tests) if (!t.ok) errors.push(`test failed: ${t.name}`);
	return { errors, warnings, tests };
}

/* ═══ Реєстр пакетів у процесі ═══ */
const LINKS = new Map(); // код пакета → блок меню
const PACKS = new Map(); // code → { module, dir, manifest, loaded, error }
function sdk(code) {
	return {
		pack: code,
		core_version: CORE_VERSION,
		money,
		formula,
		params: require("./params"),
		charts: { registerTemplate: (t) => require("./charts").registerTemplate({ ...t, package: code }) },
		posting: { registerProvider: (...a) => require("./posting").registerProvider(...a), registerRuleTemplate: (...a) => require("./posting").registerRuleTemplate(...a) },
		reports: { registerPresets: (chart, list) => require("./reports").registerPresets(chart, list) },
		approvals: { register: (type, def) => require("../approvals/approvals").register(`${code}_${type}`.toLowerCase(), def) },
		allocations: { registerTemplates: (chart, list) => require("./allocation").registerTemplates(chart, list) },
		itemAccounts: { registerDefaults: (chart, byType) => require("./item-groups").registerDefaults(chart, byType), registerWarehouses: (chart, byType) => require("./item-groups").registerWarehouses(chart, byType) },
		assets: { registerAccounts: (chart, o) => require("./assets").registerAccounts(chart, o) },
		impact: { registerDependency: (name, fn) => require("./impact").registerDependency(`${code}_${name}`, fn) },
		tax: { registerDeterminer: (fn) => require("./tax").registerDeterminer(fn) },
		// Податковий календар: обов'язки, податки зі статтями руху коштів, пеня й штраф
		taxCalendar: { registerProvider: (country, p) => require("./tax-calendar").registerProvider(country, p) },
		// Початкові залишки: рахунки грошей, розрахунків, запасів, зносу, допоміжний забалансовий
		opening: { registerAccounts: (chart, o) => require("./opening").registerAccounts(chart, o) },
		// Імпорт з інших програм: назви колонок і скорочення валют країни
		import: { register: (o) => require("./import-kinds").register(o) },
		// Майстер початку роботи: кроки країни і типові рахунки закриття місяця
		start: { registerSteps: (country, fn) => require("./start").registerSteps(country, fn), registerClosing: (chart, accounts) => require("./start").registerClosing(chart, accounts) },
		// Робочий стіл бухгалтера: сигнали країни для організації
		desk: { registerSignals: (country, fn) => require("./desk").registerSignals(country, fn) },
		// Меню "Фінанси": підрозділи пакета — { name: ключ назви блоку, links: [[адреса, ключ назви, право]] }
		menu: { register: (o) => LINKS.set(code, o) },
		// Автоматизації: сутність з подіями, полями умов і діями (зразок — controllers/automation/accounting)
		automations: { register: (p) => require("../automation/engine").register({ group: "accounting", ...p }) },
		// Кадри: види відсутностей, святкові дні, нарахування відпустки, підстави звільнення
		hr: { registerProvider: (country, p) => require("../hr/providers").register(country, p) },
		statements: {
			registerForm: (f) => require("./statements").registerForm(f, code),
			// Управлінські баланс і рух коштів для плану рахунків пакета (templates/management-forms.js)
			registerManagement: (o) => require("./templates/management-forms").build(o).forEach((f) => require("./statements").registerForm(f, code)),
		},
		identifiers: { registerValidator: (typeCode, fn) => require("../clients/normalize").registerIdentifierValidator(typeCode, fn) },
		policies: { registerFields: (...a) => require("./policies").registerFields(...a), registerStandard: (...a) => require("./policies").registerStandard(...a) },
		organizations: { registerLookup: (...a) => require("../organizations/organizations").registerLookup(...a) },
		logger: logging,
	};
}
/** Завантажити один пакет у процес (шаблони і хуки) */
function loadOne(moduleName, dir) {
	let pack;
	try {
		pack = readPack(dir);
		const code = pack.manifest.code;
		if (!PACK_CODE_RE.test(String(code || ""))) throw new Error("manifest: code");
		if (!satisfies(CORE_VERSION, pack.manifest.requires_core)) throw new Error(`requires_core ${pack.manifest.requires_core}`);
		const charts = require("./charts");
		for (const c of pack.data.charts) charts.registerTemplate({ ...c.data, package: code, country: c.data.country || pack.manifest.country || "" });
		const byChart = new Map();
		for (const r of pack.data.rules) byChart.set(r.chart, [...(byChart.get(r.chart) || []), ...r.list]);
		for (const [chart, list] of byChart) require("./posting").registerRuleTemplate(chart, list);
		for (const f of pack.data.forms) for (const form of [].concat(f.data)) require("./statements").registerForm({ ...form, country: form.country || pack.manifest.country || "", version: pack.manifest.version }, code);
		if (pack.hooksFile) {
			const hook = require(pack.hooksFile);
			(typeof hook === "function" ? hook : hook.register)(sdk(code));
		}
		PACKS.set(code, { module: moduleName, dir, manifest: pack.manifest, loaded: true, error: null });
		logging.info(`[accounting packs] ${code} ${pack.manifest.version} loaded from ${moduleName}`);
	} catch (e) {
		const code = (pack && pack.manifest && pack.manifest.code) || `module:${moduleName}`;
		PACKS.set(code, { module: moduleName, dir, manifest: pack ? pack.manifest : null, loaded: false, error: e.message });
		logging.error(`[accounting packs] ${moduleName}: ${e.message}`);
	}
}
/** Після завантаження модулів (у кожному процесі) */
function loadAll() {
	let mm;
	try {
		mm = require("../../core/modules/modules-manager.js");
	} catch (e) {
		return;
	}
	for (const [name, m] of mm.modules || []) {
		if (!m.isEnabled || !m.path) continue;
		if (fs.existsSync(path.join(m.path, MANIFEST))) loadOne(name, m.path);
	}
}

/* ═══ Сторінка і встановлення ═══ */
/** Модулі з пакетами: назва → { dir, enabled } */
function packModules() {
	const out = new Map();
	for (const [name, m] of require("../../core/modules/modules-manager.js").modules || []) if (m.path && fs.existsSync(path.join(m.path, MANIFEST))) out.set(name, { dir: m.path, enabled: !!m.isEnabled });
	return out;
}
/** Стан пакетів відповідає стану модулів: увімкнений після запуску — завантажується, вимкнений — позначається */
function sync() {
	const mods = packModules();
	const known = new Set([...PACKS.values()].map((p) => p.module));
	for (const [name, m] of mods) if (m.enabled && !known.has(name)) loadOne(name, m.dir);
	return mods;
}
/** Підрозділи увімкнених пакетів у меню "Фінанси": [{ name, links: [[адреса, ключ назви, право]] }] */
function links() {
	if (!LINKS.size) return [];
	const mods = require("../../core/modules/modules-manager.js").modules;
	return [...PACKS].filter(([code, p]) => p.loaded && LINKS.has(code) && mods.get(p.module)?.isEnabled).map(([code]) => LINKS.get(code));
}
async function list() {
	await ready();
	const mods = sync();
	const [rows] = await pool.query(`SELECT * FROM ${T.p}`);
	const db = new Map(rows.map((r) => [r.code, r]));
	const out = [];
	const state = (name) => (!mods.has(name) ? "missing" : !mods.get(name).enabled ? "disabled" : "");
	for (const [name, m] of mods) {
		if (m.enabled || [...PACKS.values()].some((p) => p.module === name)) continue;
		// Вимкнений модуль: назва й версія — з його accounting.json
		let x = {};
		try {
			x = JSON.parse(fs.readFileSync(path.join(m.dir, MANIFEST), "utf8"));
		} catch (e) {}
		const r = db.get(x.code);
		db.delete(x.code);
		out.push({ code: x.code || name, module: name, country: x.country || "", version: x.version || "", names: x.names || {}, standards: x.standards || [], loaded: false, error: null, state: "disabled", installed_version: r ? r.version : null, date_install: r ? r.date_install : null, update: false, last_check: null });
	}
	for (const [code, p] of PACKS) {
		const r = db.get(code);
		const m = p.manifest || {};
		out.push({
			code, module: p.module, country: m.country || "", version: m.version || "", names: m.names || {}, standards: m.standards || [], loaded: p.loaded && !state(p.module), error: p.error, state: state(p.module) || (p.loaded ? "loaded" : "error"),
			installed_version: r ? r.version : null, date_install: r ? r.date_install : null, update: !!(r && m.version && cmpVersion(m.version, r.version) > 0), last_check: r ? r.last_check : null,
		});
	}
	for (const [code, r] of db) if (!PACKS.has(code)) out.push({ code, module: r.module, country: r.country, version: "", names: {}, standards: [], loaded: false, error: null, state: "missing", installed_version: r.version, date_install: r.date_install, update: false });
	return out.sort((a, b) => a.code.localeCompare(b.code));
}
function packOf(code) {
	const p = PACKS.get(code);
	if (!p) throw httpErr(404, "packs.e.not_found");
	return p;
}
async function checkPack(code) {
	await ready();
	const p = packOf(code);
	let res;
	try {
		res = await check(readPack(p.dir));
	} catch (e) {
		res = { errors: [e.message], warnings: [], tests: [] };
	}
	await pool.query(
		`INSERT INTO ${T.p} (code, module, country, version, last_check, date_check) VALUES (?, ?, ?, '', ?, NOW()) ON DUPLICATE KEY UPDATE last_check = VALUES(last_check), date_check = NOW()`,
		[code, p.module, (p.manifest && p.manifest.country) || "", JSON.stringify(res)]
	);
	return res;
}
/** Встановити або оновити дані пакета */
async function install(code, idUser = null) {
	await ready();
	const p = packOf(code);
	if (!p.loaded) throw httpErr(409, "packs.e.not_loaded", { message: p.error || "" });
	const pack = readPack(p.dir);
	const res = await check(pack);
	if (res.errors.length) throw httpErr(409, "packs.e.check_failed", { n: res.errors.length });
	const done = { params: 0, taxes: 0, forms: 0, accounts: 0, rules: 0, kept: [] };
	for (const x of pack.data.params) (await require("./params").install(code, x.data), (done.params += x.data.length));
	for (const x of pack.data.taxes) (await require("./tax").install(code, x.data), (done.taxes += (x.data.taxes || []).length));
	done.forms = (await require("./statements").installTemplates({ pkg: code })).installed;
	// Плани, які вже встановлено: нові рахунки і змінені правила пакета (правила, змінені вручну, лишаються)
	for (const c of [...new Set([...pack.data.charts.map((x) => x.data.code), ...pack.data.rules.map((x) => x.chart)])]) {
		const [[ch]] = await pool.query(`SELECT id FROM \`${P}accounting_charts\` WHERE code = ?`, [c]);
		if (!ch) continue;
		if (pack.data.charts.some((x) => x.data.code === c)) done.accounts += (await require("./charts").install(c, LANG, { onlyNew: true })).accounts;
		const r = await require("./posting").installDefaults(Number(ch.id), LANG);
		done.rules += r.added + r.updated;
		done.kept.push(...r.kept);
	}
	await pool.query(
		`INSERT INTO ${T.p} (code, module, country, version, last_check, date_check, date_install, id_user, result) VALUES (?, ?, ?, ?, ?, NOW(), NOW(), ?, ?)
		 ON DUPLICATE KEY UPDATE module = VALUES(module), country = VALUES(country), version = VALUES(version), last_check = VALUES(last_check), date_check = NOW(), date_install = NOW(), id_user = VALUES(id_user), result = VALUES(result)`,
		[code, p.module, pack.manifest.country || "", pack.manifest.version, JSON.stringify(res), idUser, JSON.stringify(done)]
	);
	// Нормативні зміни пакета — після його даних: сповіщення веде на вже чинні параметри й форми
	done.changes = await require("./regulatory").installPackage(code, pack.manifest.country || "", pack.manifest.version, pack.data.changes.flatMap((x) => x.data), idUser);
	return { ...done, version: pack.manifest.version, warnings: res.warnings };
}

module.exports = { ready, CORE_VERSION, satisfies, cmpVersion, readPack, check, runTests, loadAll, loadOne, list, links, checkPack, install, PACKS };
