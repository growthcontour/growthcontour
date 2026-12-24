"use strict";

/**
 * Фінансова звітність (етап L12 облікового ядра): рушій форм і звіти з визначень пакета.
 *
 *   <prefix>accounting_report_forms — форма: code, вид (balance / pl / cashflow / equity / custom), назви за мовами,
 *                                     план рахунків (chart — код шаблону, '' — будь-який), стандарт, країна, пакет, версія,
 *                                     визначення { rows: [...], checks: [...] }, активна
 *
 * Рядок форми: { code, names, formula?, level, bold?, header? }. Формула — вираз рушія формул (L1) з функціями над
 * рахунками книги (маска — коди через кому, збіг за початком коду, "-" перед кодом — виключити: "1,-1520"):
 *   cb("m") / ob("m")   — сальдо (Дт − Кт) на кінець / початок періоду;
 *   cbd("m") / cbc("m") — лише дебетові / кредитові (додатне число) сальдо рахунків на кінець; obd / obc — на початок;
 *   dt("m") / ct("m")   — обороти Дт / Кт за період; net("m") = dt − ct;
 *   corr("Дт", "Кт")    — обороти між рахунками за період (для руху коштів прямим методом);
 *   corr("Дт", "Кт", "assets,loans") — лише операції з грошима з цими статтями руху коштів; "-assets" — крім них;
 *   row("код")          — значення іншого рядка тієї самої колонки (порядок не важливий, цикли — помилка).
 * Обороти (dt / ct / net / corr) не враховують проводок закриття фінрезультату і року (L11), сальдо — враховують.
 * Форма-матриця (звіт про власний капітал): columns: [{ code, names, mask } | { code, names, sum: ["3", …] }] — графи
 * замість періодів; "@" у формулі рядка — маска графи; cells: { "7": формула } — власна формула клітинки ("" — порожня).
 * checks: [{ code, names, formula }] — контрольні співвідношення, мають дорівнювати нулю.
 *
 * rounding: { row, check, sign? } — у звіті в тисячах похибка округлення (значення check) додається до рядка row.
 *
 * Колонки: звітний період і порівняльний — попередній такий самий, той самий період минулого року, стан на початок року —
 * або розбивка звітного періоду за місяцями чи кварталами.
 * Порівняння двох колонок — різниця й відсоток зміни у кожному рядку; розбивка звітів з оборотами (фінрезультати, рух коштів) —
 * з підсумковою колонкою за весь період. Управлінські форми (templates/management-forms.js) — ті самі для кожного плану.
 * Експорт: XLSX (exceljs) і PDF (Chromium, controllers/documents/pdf.js).
 *
 * Право accounting.statements: view — звіти й експорт; edit — форми (зміна визначень, типові форми); delete — видалення.
 */
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const money = require("../../helpers/money");
const formula = require("../../helpers/formula");

const P = config.get("configDatabase").prefix;
const T = {
	f: `\`${P}accounting_report_forms\``,
	led: `\`${P}accounting_ledgers\``,
	acc: `\`${P}accounting_accounts\``,
	ch: `\`${P}accounting_charts\``,
	b: `\`${P}accounting_balances\``,
	e: `\`${P}accounting_entries\``,
	j: `\`${P}accounting_journal\``,
};
const { D } = money;
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isPeriod = (p) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ""));
const KINDS = ["balance", "pl", "cashflow", "equity", "custom"];
const COMPARE = ["none", "prev_period", "prev_year", "year_start", "by_month", "by_quarter"];
const MAX_COLUMNS = 24;
const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;
const ROW_RE = /^[A-Za-z0-9_.]{1,24}$/;
const CLOSING_SOURCES = ["close_result", "close_year"];
const FN_RE = /\b(cbd|cbc|obd|obc|cb|ob|dt|ct|net|corr|row)\(\s*(["'])([^"']*)\2\s*(?:,\s*(["'])([^"']*)\4\s*)?(?:,\s*(["'])([^"']*)\6\s*)?\)/g;
const MAX_ROWS = 400;

function addMonths(period, n) {
	const [y, m] = period.split("-").map(Number);
	const t = y * 12 + (m - 1) + n;
	return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
const monthsBetween = (a, b) => {
	const [y1, m1] = a.split("-").map(Number);
	const [y2, m2] = b.split("-").map(Number);
	return (y2 - y1) * 12 + (m2 - m1);
};
function lastDay(period) {
	const [y, m] = period.split("-").map(Number);
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const pick = (names, lang, fb) => (names && (names[lang] || names.en)) || fb || "";
const parseJson = (v, fb) => {
	if (v && typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return fb;
	}
};

/* ═══ Права ═══ */
const PAGE = "accounting.statements";
const PAGE_NAMES = { en: "Financial statements", uk: "Фінансова звітність", de: "Jahresabschluss", es: "Estados financieros", fr: "États financiers", it: "Bilancio", pl: "Sprawozdania finansowe", nl: "Jaarrekening", pt: "Demonstrações financeiras", ja: "財務諸表", ko: "재무제표", zh: "财务报表" };
let pageReady = null;
function ready() {
	if (!pageReady)
		pageReady = (async () => {
			const PG = `\`${P}users_permissions_pages\``;
			let [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
			if (!page) {
				const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = 'accounting'`);
				await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, 11)`, [PAGE, parent ? parent.id : null]);
				[[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [PAGE]);
				if (page) {
					const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
					for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, PAGE_NAMES[l.iso] || PAGE_NAMES.en]);
					await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
					try {
						require("../authorization/authorization").invalidatePermissions();
					} catch {}
				}
			}
			// Форми ядра — ставляться, якщо їх ще немає (змінені користувачем не перезаписуються)
			await installTemplates({ onlyMissing: true });
		})().catch((e) => {
			pageReady = null;
			throw e;
		});
	return pageReady;
}

/* ═══ Перевірка визначення ═══ */
/** Перевірка форми; повертає нормалізоване визначення або кидає 400 з описом */
function checkDefinition(def) {
	const d = parseJson(def, null);
	if (!d || !Array.isArray(d.rows) || !d.rows.length) throw httpErr(400, "statements.e.rows");
	if (d.rows.length > MAX_ROWS) throw httpErr(400, "statements.e.too_many", { n: MAX_ROWS });
	const codes = new Set();
	const columns = (Array.isArray(d.columns) ? d.columns : []).map((c, i) => {
		const code = String(c.code || "").trim();
		if (!ROW_RE.test(code)) throw httpErr(400, "statements.e.column", { line: i + 1 });
		return { code, names: c.names && typeof c.names === "object" ? c.names : { en: code }, ...(Array.isArray(c.sum) ? { sum: c.sum.map(String) } : { mask: String(c.mask || "") }) };
	});
	for (const c of columns) if (columns.filter((x) => x.code === c.code).length > 1 || (c.sum ? c.sum.some((s) => !columns.some((x) => x.code === s && !x.sum)) : !c.mask)) throw httpErr(400, "statements.e.column", { line: c.code });
	const rows = d.rows.map((r, i) => {
		const code = String(r.code || "").trim();
		if (!ROW_RE.test(code)) throw httpErr(400, "statements.e.row_code", { line: i + 1 });
		if (codes.has(code)) throw httpErr(400, "statements.e.row_duplicate", { code });
		codes.add(code);
		const f = r.formula ? String(r.formula).trim() : "";
		if (f) compileFormula(f, code);
		const cells = {};
		for (const [k, v] of Object.entries(columns.length && r.cells && typeof r.cells === "object" ? r.cells : {})) {
			if (!columns.some((c) => c.code === k && !c.sum)) throw httpErr(400, "statements.e.column", { line: `${code}.${k}` });
			cells[k] = String(v || "").trim();
			if (cells[k]) compileFormula(cells[k], code);
		}
		return { ...(Object.keys(cells).length ? { cells } : {}), code, names: r.names && typeof r.names === "object" ? r.names : { en: String(r.name || code) }, formula: f || null, level: Math.max(0, Math.min(5, parseInt(r.level, 10) || 0)), bold: !!r.bold, header: !!r.header };
	});
	const checks = (Array.isArray(d.checks) ? d.checks : []).map((c, i) => {
		const code = String(c.code || `check${i + 1}`);
		compileFormula(String(c.formula || ""), code);
		return { code, names: c.names && typeof c.names === "object" ? c.names : { en: code }, formula: String(c.formula) };
	});
	// посилання row() — лише на рядки форми
	for (const x of [...rows, ...rows.flatMap((r) => Object.values(r.cells || {}).map((formula) => ({ code: r.code, formula }))), ...checks])
		if (x.formula)
			for (const m of x.formula.matchAll(FN_RE)) if (m[1] === "row" && !codes.has(m[3])) throw httpErr(400, "statements.e.row_ref", { code: x.code, ref: m[3] });
	const rounding = d.rounding && codes.has(String(d.rounding.row)) && checks.some((c) => c.code === String(d.rounding.check)) ? { row: String(d.rounding.row), check: String(d.rounding.check), ...(Number(d.rounding.sign) === -1 ? { sign: -1 } : {}) } : null;
	return { rows, checks, ...(columns.length ? { columns } : {}), ...(rounding ? { rounding } : {}) };
}
function compileFormula(src, code) {
	if (!src) throw httpErr(400, "statements.e.formula", { code, message: "" });
	let i = 0;
	const replaced = src.replace(FN_RE, () => `f.a${i++}`);
	try {
		formula.compile(replaced);
	} catch (e) {
		throw httpErr(400, "statements.e.formula", { code, message: e.message });
	}
}

/* ═══ Шаблони форм (ядро і пакети) ═══ */
const TEMPLATES = new Map();
function registerForm(form, pkg = "core") {
	if (!form || !CODE_RE.test(form.code) || !KINDS.includes(form.kind)) throw new Error(`Bad report form ${form && form.code}`);
	checkDefinition(form);
	TEMPLATES.set(form.code, { ...form, package: form.package || pkg });
}
for (const f of require("./templates/generic-ifrs-forms")) registerForm(f, "core");
for (const f of require("./templates/management-forms").generic()) registerForm(f, "core");
function templates() {
	return [...TEMPLATES.values()];
}
async function installTemplates({ onlyMissing = false, pkg = null, codes = null } = {}) {
	let n = 0;
	for (const t of TEMPLATES.values()) {
		if (pkg && t.package !== pkg) continue;
		if (codes && !codes.includes(t.code)) continue;
		const def = JSON.stringify({ rows: t.rows, checks: t.checks || [], ...(t.columns ? { columns: t.columns } : {}), ...(t.rounding ? { rounding: t.rounding } : {}) });
		const [[ex]] = await pool.query(`SELECT id, version, package FROM ${T.f} WHERE code = ?`, [t.code]);
		if (ex && onlyMissing) continue;
		if (ex)
			await pool.query(`UPDATE ${T.f} SET kind = ?, names = ?, chart = ?, standard = ?, country = ?, package = ?, version = ?, definition = ?, date_edit = NOW() WHERE id = ?`, [
				t.kind, JSON.stringify(t.names || {}), t.chart || "", t.standard || null, t.country || "", t.package, t.version || "1", def, ex.id,
			]);
		else
			await pool.query(
				`INSERT INTO ${T.f} (code, kind, names, chart, standard, country, package, version, definition, active, sort_order, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), NOW())`,
				[t.code, t.kind, JSON.stringify(t.names || {}), t.chart || "", t.standard || null, t.country || "", t.package, t.version || "1", def, KINDS.indexOf(t.kind) * 10]
			);
		n++;
	}
	return { installed: n };
}

/* ═══ Форми ═══ */
function formRow(r, lang) {
	return {
		id: Number(r.id), code: r.code, kind: r.kind, name: pick(parseJson(r.names, {}), lang, r.code), names: parseJson(r.names, {}), chart: r.chart || "", standard: r.standard || "", country: r.country || "",
		package: r.package || "", version: r.version || "", active: !!r.active, sort_order: Number(r.sort_order) || 0, has_template: TEMPLATES.has(r.code),
	};
}
async function forms(lang = "en", { activeOnly = false } = {}) {
	await ready();
	const [rows] = await pool.query(`SELECT id, code, kind, names, chart, standard, country, package, version, active, sort_order FROM ${T.f}${activeOnly ? " WHERE active = 1" : ""} ORDER BY sort_order, code`);
	return rows.map((r) => formRow(r, lang));
}
async function getForm(id, lang = "en") {
	await ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.f} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "statements.e.not_found");
	return { ...formRow(r, lang), definition: parseJson(r.definition, { rows: [], checks: [] }) };
}
async function saveForm(b) {
	await ready();
	const id = Number(b.id) || 0;
	if (!KINDS.includes(b.kind)) throw httpErr(400, "statements.e.kind");
	const def = checkDefinition(b.definition);
	const names = parseJson(b.names, null) || {};
	if (!Object.values(names).some((v) => String(v || "").trim())) throw httpErr(400, "statements.e.name");
	if (id) {
		const [[ex]] = await pool.query(`SELECT id FROM ${T.f} WHERE id = ?`, [id]);
		if (!ex) throw httpErr(404, "statements.e.not_found");
		await pool.query(`UPDATE ${T.f} SET kind = ?, names = ?, chart = ?, definition = ?, active = ?, date_edit = NOW() WHERE id = ?`, [b.kind, JSON.stringify(names), String(b.chart || ""), JSON.stringify(def), b.active ? 1 : 0, id]);
		return { id };
	}
	const code = String(b.code || "").trim();
	if (!CODE_RE.test(code)) throw httpErr(400, "statements.e.code");
	const [[dup]] = await pool.query(`SELECT id FROM ${T.f} WHERE code = ?`, [code]);
	if (dup) throw httpErr(409, "statements.e.duplicate");
	const [r] = await pool.query(
		`INSERT INTO ${T.f} (code, kind, names, chart, standard, country, package, version, definition, active, sort_order, date_add, date_edit) VALUES (?, ?, ?, ?, NULL, '', NULL, '1', ?, ?, 100, NOW(), NOW())`,
		[code, b.kind, JSON.stringify(names), String(b.chart || ""), JSON.stringify(def), b.active ? 1 : 0]
	);
	return { id: Number(r.insertId) };
}
async function removeForm(id) {
	await ready();
	const [[r]] = await pool.query(`SELECT id, package FROM ${T.f} WHERE id = ?`, [Number(id)]);
	if (!r) throw httpErr(404, "statements.e.not_found");
	if (r.package) throw httpErr(409, "statements.e.package");
	await pool.query(`DELETE FROM ${T.f} WHERE id = ?`, [r.id]);
	return {};
}
/** Повернути форму до шаблону ядра / пакета */
async function resetForm(id) {
	const [[r]] = await pool.query(`SELECT code FROM ${T.f} WHERE id = ?`, [Number(id)]);
	if (!r || !TEMPLATES.has(r.code)) throw httpErr(404, "statements.e.no_template");
	await installTemplates({ codes: [r.code] });
	return {};
}

/* ═══ Дані книги ═══ */
function maskFn(mask) {
	const parts = String(mask || "").split(",").map((s) => s.trim()).filter(Boolean);
	const inc = parts.filter((p) => !p.startsWith("-"));
	const exc = parts.filter((p) => p.startsWith("-")).map((p) => p.slice(1));
	return (code) => inc.some((p) => code.startsWith(p)) && !exc.some((p) => code.startsWith(p));
}
/** Сальдо рахунків (по рахунку, без вимірів) на кінець місяця upto (включно); null — порожньо */
async function balancesUpTo(idLedger, upto) {
	const [rows] = await pool.query(
		`SELECT a.code, SUM(b.dt_amount - b.ct_amount) AS bal FROM ${T.b} b JOIN ${T.acc} a ON a.id = b.id_account
		  WHERE b.id_ledger = ? AND b.period <= ? AND a.type <> 'off_balance' GROUP BY a.code`,
		[idLedger, upto + "-01"]
	);
	return new Map(rows.map((r) => [r.code, D(r.bal)]));
}
/** Обороти за період без проводок закриття: { dt: Map, ct: Map, corr: [{dt, ct, amount}] } */
async function turnovers(idLedger, from, to) {
	const [rows] = await pool.query(
		`SELECT ad.code AS dt, ac.code AS ct, COALESCE(ci.code, '') AS item, SUM(e.amount) AS amount
		   FROM ${T.e} e JOIN ${T.j} j ON j.id = e.id_journal JOIN ${T.acc} ad ON ad.id = e.account_dt JOIN ${T.acc} ac ON ac.id = e.account_ct
		   LEFT JOIN \`${P}money_operations\` mo ON j.source_type = 'money_operation' AND mo.id = j.source_id
		   LEFT JOIN \`${P}money_cashflow_items\` ci ON ci.id = mo.id_cashflow_item
		  WHERE e.id_ledger = ? AND e.date_op >= ? AND e.date_op <= ? AND (j.source_type IS NULL OR j.source_type NOT IN (?)) AND ad.type <> 'off_balance'
		  GROUP BY ad.code, ac.code, item`,
		[idLedger, from + "-01", lastDay(to), CLOSING_SOURCES]
	);
	const dt = new Map();
	const ct = new Map();
	const corr = rows.map((r) => ({ dt: r.dt, ct: r.ct, item: r.item || "", amount: D(r.amount) }));
	for (const r of corr) {
		dt.set(r.dt, (dt.get(r.dt) || D(0)).plus(r.amount));
		ct.set(r.ct, (ct.get(r.ct) || D(0)).plus(r.amount));
	}
	return { dt, ct, corr };
}
async function columnData(idLedger, from, to) {
	const [closing, opening, turn] = await Promise.all([balancesUpTo(idLedger, to), balancesUpTo(idLedger, addMonths(from, -1)), turnovers(idLedger, from, to)]);
	return { from, to, closing, opening, turn };
}
/** Відбір за статтями руху коштів: "a,b" — лише ці, "-a,-b" — крім цих; порожньо — усі */
function itemFn(list) {
	const parts = String(list || "").split(",").map((s) => s.trim()).filter(Boolean);
	const inc = parts.filter((p) => !p.startsWith("-"));
	const exc = parts.filter((p) => p.startsWith("-")).map((p) => p.slice(1));
	return (item) => (!inc.length || inc.includes(item || "")) && !exc.includes(item || "");
}
function fnValue(data, name, a, b, items) {
	const sumMap = (map, m, filter = null) => {
		let s = D(0);
		for (const [code, v] of map) if (m(code) && (!filter || filter(v))) s = s.plus(v);
		return s;
	};
	const m = maskFn(a);
	switch (name) {
		case "cb":
			return sumMap(data.closing, m);
		case "ob":
			return sumMap(data.opening, m);
		case "cbd":
			return sumMap(data.closing, m, (v) => v.sign() > 0);
		case "cbc":
			return sumMap(data.closing, m, (v) => v.sign() < 0).neg();
		case "obd":
			return sumMap(data.opening, m, (v) => v.sign() > 0);
		case "obc":
			return sumMap(data.opening, m, (v) => v.sign() < 0).neg();
		case "dt":
			return sumMap(data.turn.dt, m);
		case "ct":
			return sumMap(data.turn.ct, m);
		case "net":
			return sumMap(data.turn.dt, m).minus(sumMap(data.turn.ct, m));
		case "corr": {
			const m2 = maskFn(b);
			const mi = itemFn(items);
			let s = D(0);
			for (const r of data.turn.corr) if (m(r.dt) && m2(r.ct) && mi(r.item)) s = s.plus(r.amount);
			return s;
		}
	}
	return D(0);
}

/**
 * Обчислити колонку форми: Map(code → Dec), checks.
 * opts: unit, dp — суми в тисячах (unit 1000) з dp знаками: кожен рядок округлюється, підсумки рахуються з округлених рядків,
 * похибка — у рядок rounding; fixed — Map(code → значення), узяті з іншої форми замість формули.
 */
async function computeColumn(def, data, opts = {}) {
	const res = await computeOnce(def, data, opts);
	const r = def.rounding;
	const c = r && opts.unit && res.checks.find((x) => x.code === r.check);
	if (!c || c.ok) return res;
	// Похибка округлення — до половини одиниці на рядок; більша різниця — помилка даних, її видно в контролі
	const limit = D(opts.dp ? `0.${"0".repeat(opts.dp - 1)}1` : 1).times(def.rows.length).div(2, 6);
	if (D(c.value).abs().gt(limit)) return res;
	const fixed = new Map(opts.fixed || []);
	fixed.set(r.row, res.values.get(r.row).plus(D(c.value).times(r.sign || 1)));
	const again = await computeOnce(def, data, { ...opts, fixed });
	return again.checks.find((x) => x.code === r.check).ok ? again : res;
}
async function computeOnce(def, data, { unit = null, dp = 0, fixed = null } = {}) {
	const scale = (v) => (unit ? D(v).div(unit, 10) : v);
	const byCode = new Map(def.rows.map((r) => [r.code, r]));
	const values = new Map();
	const busy = new Set();
	async function evalExpr(src, code) {
		const vars = { f: {} };
		let i = 0;
		const pending = [];
		const replaced = src.replace(FN_RE, (all, name, q1, a, q2, b, q3, c) => {
			const k = `a${i++}`;
			pending.push({ k, name, a, b, c });
			return `f.${k}`;
		});
		for (const p of pending) vars.f[p.k] = (p.name === "row" ? (await rowValue(p.a)) : scale(fnValue(data, p.name, p.a, p.b, p.c))).toString();
		let r;
		try {
			r = await formula.evaluate(replaced, vars, {});
		} catch (e) {
			throw httpErr(400, "statements.e.formula", { code, message: e.message });
		}
		const v = formula.toJson(r);
		if (v === null || v === undefined || v === "") return D(0);
		if (!money.isNumeric(String(v))) throw httpErr(400, "statements.e.not_number", { code });
		return D(v);
	}
	async function rowValue(code) {
		if (values.has(code)) return values.get(code) || D(0);
		const r = byCode.get(code);
		if (!r) throw httpErr(400, "statements.e.row_ref", { code: "?", ref: code });
		if (busy.has(code)) throw httpErr(400, "statements.e.cycle", { code });
		busy.add(code);
		let v = fixed && fixed.has(code) ? D(fixed.get(code)) : r.formula ? await evalExpr(r.formula, code) : null;
		if (v !== null && unit) v = v.round(dp);
		busy.delete(code);
		values.set(code, v);
		return v === null ? D(0) : v;
	}
	for (const r of def.rows) await rowValue(r.code);
	const checks = [];
	for (const c of def.checks || []) {
		const v = await evalExpr(c.formula, c.code);
		checks.push({ code: c.code, names: c.names, value: v.round(2).toString(), ok: v.round(2).isZero() });
	}
	return { values, checks };
}

/** Форма-матриця: значення рядків за графами; [{ values: Map(рядок → Dec | null) }], графи-підсумки — сума інших граф */
async function computeMatrix(def, data, { fixed = null, ...opts } = {}) {
	const byCol = new Map();
	for (const c of def.columns.filter((x) => !x.sum)) {
		const rows = def.rows.map((r) => {
			const f = r.cells && r.cells[c.code] !== undefined ? r.cells[c.code] : r.formula;
			return { ...r, formula: f ? f.replace(/@/g, c.mask) : null };
		});
		const own = fixed ? new Map([...fixed].filter(([k]) => k.endsWith(`.${c.code}`)).map(([k, v]) => [k.slice(0, -c.code.length - 1), v])) : null;
		byCol.set(c.code, (await computeColumn({ rows, checks: [] }, data, { ...opts, fixed: own })).values);
	}
	return def.columns.map((c) => ({
		values: c.sum
			? new Map(def.rows.map((r) => {
					const parts = c.sum.map((k) => byCol.get(k).get(r.code)).filter((v) => v !== null && v !== undefined);
					return [r.code, parts.length ? parts.reduce((a, v) => a.plus(v), D(0)) : null];
				}))
			: byCol.get(c.code),
	}));
}

/** Періоди колонок звіту */
function periodsOf(from, to, compare) {
	const cols = [{ from, to }];
	if (compare === "prev_period") {
		const n = monthsBetween(from, to) + 1;
		cols.push({ from: addMonths(from, -n), to: addMonths(to, -n) });
	} else if (compare === "prev_year") cols.push({ from: addMonths(from, -12), to: addMonths(to, -12) });
	else if (compare === "year_start") cols.push({ from: `${Number(to.slice(0, 4)) - 1}-12`, to: `${Number(to.slice(0, 4)) - 1}-12` });
	else if (compare === "by_month" || compare === "by_quarter") {
		cols.length = 0;
		for (let p = from; p <= to; ) {
			const q = compare === "by_month" ? p : `${p.slice(0, 4)}-${String(Math.ceil(Number(p.slice(5)) / 3) * 3).padStart(2, "0")}`;
			cols.push({ from: p, to: q > to ? to : q });
			p = addMonths(q, 1);
		}
		if (cols.length > MAX_COLUMNS) throw httpErr(400, "statements.e.columns", { n: MAX_COLUMNS });
	}
	return cols;
}

/** Зміна звітної колонки до порівняльної: { abs, pct }; pct — до модуля порівняльного значення, null — порівнювати ні з чим */
function changeOf(a, b, dp) {
	if (a === null || a === undefined || b === null || b === undefined) return null;
	const d = D(a).minus(b);
	return { abs: d.round(dp).toFixed(dp), pct: D(b).isZero() ? null : d.times(100).div(D(b).abs(), 6).round(1).toFixed(1) };
}

/** Звіт за формою: { form, ledger, columns: [{ from, to }], rows: [{ code, name, level, bold, header, values: [..] }], checks } */
async function compute(req, { id_form, id_ledger, from, to, compare = "none", unit = null, unit_dp = 0, fixed = null }, lang = "en") {
	await ready();
	if (!isPeriod(from) || !isPeriod(to) || from > to) throw httpErr(400, "statements.e.period");
	if (!COMPARE.includes(compare)) compare = "none";
	const form = await getForm(id_form, lang);
	const [[l]] = await pool.query(`SELECT l.*, c.code AS chart_code, o.name_short AS org FROM ${T.led} l LEFT JOIN ${T.ch} c ON c.id = l.id_chart LEFT JOIN \`${P}organizations\` o ON o.id = l.id_organization WHERE l.id = ?`, [Number(id_ledger)]);
	if (!l) throw httpErr(404, "statements.e.ledger");
	const a = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (a && !a.includes(Number(l.id_organization))) throw httpErr(403, "statements.e.forbidden");
	const def = checkDefinition(form.definition);
	const dp = unit ? unit_dp : money.decimalsOf(l.currency);
	const opts = unit ? { unit, dp } : {};
	const cols = periodsOf(from, to, def.columns ? "none" : compare);
	const pair = !def.columns && cols.length === 2 && ["prev_period", "prev_year", "year_start"].includes(compare);
	// Розбивка звіту з оборотами — ще й підсумок за весь період
	if (cols.length > 1 && !pair && !def.columns && ["pl", "cashflow"].includes(form.kind)) cols.push({ from, to, total: true });
	const results = [];
	if (def.columns) results.push(...(await computeMatrix(def, await columnData(l.id, from, to), { ...opts, fixed: fixed && fixed[0] })));
	else for (const [i, c] of cols.entries()) results.push(await computeColumn(def, await columnData(l.id, c.from, c.to), { ...opts, fixed: fixed && fixed[i] }));
	const show = (v) => (v === null || v === undefined ? null : v.round(dp).toFixed(dp));
	return {
		matrix: !!def.columns,
		form: { id: form.id, code: form.code, kind: form.kind, name: form.name, chart: form.chart },
		ledger: { id: Number(l.id), name: l.name, currency: l.currency, organization: l.org || "", chart: l.chart_code || "" },
		chart_mismatch: !!(form.chart && l.chart_code && form.chart !== l.chart_code),
		columns: def.columns ? def.columns.map((c) => ({ code: c.code, title: pick(c.names, lang, c.code), from, to, date_from: from + "-01", date_to: lastDay(to) })) : cols.map((c) => ({ ...c, date_from: c.from + "-01", date_to: lastDay(c.to) })),
		change: pair,
		rows: def.rows.map((r) => ({
			code: r.code, name: pick(r.names, lang, r.code), level: r.level, bold: r.bold, header: r.header,
			...(pair ? { change: changeOf(...results.map((x) => x.values.get(r.code)), dp) } : {}),
			values: results.map((x) => show(x.values.get(r.code))),
		})),
		checks: (def.columns ? [] : def.checks).map((c, i) => ({ code: c.code, name: pick(c.names, lang, c.code), values: results.map((x) => x.checks[i].value), ok: results.every((x) => x.checks[i].ok) })),
	};
}

/* ═══ Експорт ═══ */
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function colTitle(c, t) {
	return c.title ? c.title : c.from === c.to ? c.from : `${c.from} — ${c.to}`;
}
function html(rep, t) {
	const fmt = (v) => (v === null ? "" : Number(v).toLocaleString(t.locale || "en", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
	return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(rep.form.name)}</title><style>
@page { size: A4${rep.columns.length > 4 ? " landscape" : ""}; margin: 14mm 12mm; } body { font-family: "DejaVu Sans", Arial, sans-serif; font-size: 10pt; color: #111; }
h1 { font-size: 13pt; margin: 0 0 4px; } .sub { color: #555; margin-bottom: 10px; } table { width: 100%; border-collapse: collapse; }
th, td { border-bottom: 1px solid #ddd; padding: 3px 6px; } th { text-align: left; background: #f3f3f3; } td.n, th.n { text-align: right; white-space: nowrap; }
tr.b td { font-weight: bold; } tr.h td { background: #fafafa; font-weight: bold; } .c { margin-top: 10px; font-size: 9pt; }
</style></head><body><h1>${esc(rep.form.name)}</h1><div class="sub">${esc(rep.ledger.organization)} · ${esc(rep.ledger.name)} · ${esc(rep.ledger.currency)}</div>
<table><thead><tr><th>${esc(t.row)}</th><th>${esc(t.code)}</th>${rep.columns.map((c) => `<th class="n">${esc(c.total ? t.total : colTitle(c))}</th>`).join("")}${rep.change ? `<th class="n">${esc(t.change)}</th><th class="n">%</th>` : ""}</tr></thead><tbody>
${rep.rows.map((r) => `<tr class="${r.header ? "h" : r.bold ? "b" : ""}"><td style="padding-left:${6 + r.level * 14}px">${esc(r.name)}</td><td>${esc(r.code)}</td>${r.values.map((v) => `<td class="n">${fmt(v)}</td>`).join("")}${rep.change ? `<td class="n">${r.change ? fmt(r.change.abs) : ""}</td><td class="n">${r.change && r.change.pct !== null ? esc(r.change.pct) : ""}</td>` : ""}</tr>`).join("\n")}
</tbody></table>${rep.checks.length ? `<div class="c">${rep.checks.map((c) => `${c.ok ? "✓" : "✗"} ${esc(c.name)}: ${c.values.map(fmt).join(" / ")}`).join("<br>")}</div>` : ""}
<div class="c">${esc(t.generated)} ${esc(new Date().toISOString().slice(0, 16).replace("T", " "))} UTC</div></body></html>`;
}
async function toPdf(rep, t) {
	return require("../documents/pdf").fromHtml(html(rep, t));
}
async function toXlsx(rep, t) {
	const ExcelJS = require("exceljs");
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet(String(rep.form.code).slice(0, 31));
	ws.addRow([rep.form.name]).font = { bold: true, size: 13 };
	ws.addRow([`${rep.ledger.organization} · ${rep.ledger.name} · ${rep.ledger.currency}`]);
	ws.addRow([]);
	const head = ws.addRow([t.row, t.code, ...rep.columns.map((c) => (c.total ? t.total : colTitle(c))), ...(rep.change ? [t.change, "%"] : [])]);
	head.font = { bold: true };
	for (const r of rep.rows) {
		const row = ws.addRow([`${"  ".repeat(r.level)}${r.name}`, r.code, ...r.values.map((v) => (v === null ? null : Number(v))), ...(rep.change ? [r.change ? Number(r.change.abs) : null, r.change && r.change.pct !== null ? Number(r.change.pct) : null] : [])]);
		if (r.bold || r.header) row.font = { bold: true };
		r.values.forEach((v, i) => (row.getCell(3 + i).numFmt = "#,##0.00"));
		if (rep.change) row.getCell(3 + r.values.length).numFmt = "#,##0.00";
	}
	if (rep.checks.length) {
		ws.addRow([]);
		for (const c of rep.checks) ws.addRow([`${c.ok ? "✓" : "✗"} ${c.name}`, "", ...c.values.map(Number)]);
	}
	ws.getColumn(1).width = 60;
	ws.getColumn(2).width = 10;
	rep.columns.forEach((c, i) => (ws.getColumn(3 + i).width = 20));
	if (rep.change) ((ws.getColumn(3 + rep.columns.length).width = 20), (ws.getColumn(4 + rep.columns.length).width = 10));
	return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
	ready, KINDS, COMPARE, registerForm, templates, installTemplates, checkDefinition, forms, getForm, saveForm, removeForm, resetForm, compute, computeColumn, computeMatrix, columnData, periodsOf, changeOf, fnValue, maskFn, toPdf, toXlsx, html,
};
