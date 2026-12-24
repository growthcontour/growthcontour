"use strict";

/**
 * Етап UA6 — звітність України: декларації ПДВ, єдиного податку 3 групи, податку на прибуток з різницями,
 * фінансова звітність малого підприємства (форми № 1-м, № 2-м), XML для ДПС, квитанції, звірка з Кабінетом.
 *
 * Перелік декларацій — data/declarations.json, розрахунок — за engine:
 *   single  — єдиний податок (single-decl.js), profit — податок на прибуток (profit-decl.js),
 *   general — майновий стан і доходи ФОП на загальній системі (general-decl.js),
 *   pit     — податковий розрахунок доходів фізосіб, ПДФО і ЄСВ (pit-decl.js): формується і показується з правом hr.payroll.
 *             Форми й додатки перевіряються за схемою ДПС.
 * Декларація з ПДВ (engine: "vatdecl") — окремий розрахунок з додатками Д1–Д6 і пакетом XML (vatdecl.js).
 * Фінзвітність — рушій форм ядра (statements) за формами пакета (report-forms): повна (№ 1, 2, 3 або 3-н, 4, 5), проміжна
 * (№ 1, 2), мала і мікро. Суми — у тисячах, підсумки — з округлених рядків, показники між формами збігаються. XML кожної
 * форми будується і перевіряється за схемою ДПС (schema.js).
 *
 *   <prefix>modules_accountingua_reports — звіти: код, рік, період, тип (звітна / нова звітна / уточнююча), стан, введені
 *                                         значення, знімок рядків, сума до сплати, файл, реєстраційний номер, квитанція
 * Стан: draft → ready → sent → accepted / rejected. Надіслані й прийняті звіти не перераховуються.
 */
const money = require("../../../helpers/money");
const params = require("../../../controllers/accounting/params");
const { pool, P, T, httpErr, pad, monthEnd, addDays, today, ymd } = require("./db");
const fop = require("./fop");
const profit = require("./profit");
const { cp1251, signerOf } = require("./xml");
const vatdecl = require("./vatdecl");
const schema = require("./schema");
const single = require("./single-decl");
const profitDecl = require("./profit-decl");
const generalDecl = require("./general-decl");
const pitDecl = require("./pit-decl");
const hrDb = require("../../../controllers/hr/db");
const notes = require("./notes");
const DEF = require("../data/declarations.json");

const D = (v) => money.D(v === null || v === undefined || v === "" ? 0 : v);
const r2 = (v) => D(v).round(2).toFixed(2);
const TR = `\`${P}modules_accountingua_reports\``;
const STATUSES = ["draft", "ready", "sent", "accepted", "rejected"];
const FLOW = { draft: ["ready"], ready: ["draft", "sent"], sent: ["accepted", "rejected", "ready"], rejected: ["draft"], accepted: [] };
const LOCKED = ["sent", "accepted"];
const DOC_STAN = [1, 2, 3]; // 1 — звітна, 2 — нова звітна, 3 — уточнююча

let ready = null;
function ensure() {
	if (!ready)
		ready = pool
			.query(
				`CREATE TABLE IF NOT EXISTS ${TR} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  code VARCHAR(24) NOT NULL COMMENT 'vat, single3, single12, profit, profit_q, fop_general, fin_small',
			  year SMALLINT UNSIGNED NOT NULL,
			  n TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Місяць 1–12 / квартал 1–4 / 0 — рік',
			  period_from DATE NOT NULL,
			  period_to DATE NOT NULL,
			  doc_stan TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '1 — звітна, 2 — нова звітна, 3 — уточнююча',
			  status VARCHAR(16) NOT NULL DEFAULT 'draft',
			  inputs JSON NULL,
			  data JSON NULL COMMENT 'Знімок рядків',
			  pay DECIMAL(18,2) NOT NULL DEFAULT 0,
			  due DATE NULL,
			  file_name VARCHAR(500) NULL,
			  reg_number VARCHAR(64) NULL,
			  date_sent DATETIME NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_period (id_organization, code, year, n),
			  KEY idx_file (file_name)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Облік UA: декларації і фінзвітність'`
			)
			.catch((e) => {
				ready = null;
				throw e;
			});
	return ready;
}

const defOf = (code) => {
	const d = DEF.declarations.find((x) => x.code === code);
	if (!d) throw httpErr(400, "modules.accountingUA.e.report_code");
	return d;
};
/** Версія форми для періоду: остання з from ≤ кінця періоду (doc — масив версій або один об'єкт) */
function docOf(def, date) {
	const list = Array.isArray(def.doc) ? def.doc : [def.doc];
	const ok = list.filter((x) => !x.from || x.from <= date).sort((a, b) => String(a.from || "").localeCompare(String(b.from || "")));
	return ok[ok.length - 1] || list[0];
}
const defs = () => DEF.declarations.map((d) => ({ code: d.code, name: d.names.uk, period: d.period, quarters: d.quarters || 4, cumulative: !!d.cumulative, statements: !!d.statements, }));

/** Період звіту: місяць n (1–12), квартал n (1–4, наростаючим — з 1 січня) або рік */
function periodOf(def, year, n) {
	const y = parseInt(year, 10);
	if (!(y >= 2000 && y <= 2100)) throw httpErr(400, "modules.accountingUA.e.date");
	if (def.period === "month") {
		const m = parseInt(n, 10);
		if (!(m >= 1 && m <= 12)) throw httpErr(400, "modules.accountingUA.e.date");
		const from = `${y}-${pad(m)}-01`;
		return { year: y, n: m, from, to: monthEnd(from), qFrom: from, periodType: 1, periodMonth: m };
	}
	if (def.period === "quarter") {
		const q = parseInt(n, 10);
		if (!(q >= 1 && q <= (def.quarters || 4))) throw httpErr(400, "modules.accountingUA.e.date");
		const qFrom = `${y}-${pad((q - 1) * 3 + 1)}-01`;
		return { year: y, n: q, from: def.cumulative ? `${y}-01-01` : qFrom, qFrom, to: monthEnd(`${y}-${pad(q * 3)}-01`), periodType: def.cumulative ? q + 1 : 2, periodMonth: q * 3 };
	}
	return { year: y, n: 0, from: `${y}-01-01`, qFrom: `${y}-01-01`, to: `${y}-12-31`, periodType: 5, periodMonth: 12 };
}

/** Граничний строк подання */
function dueOf(def, p) {
	const due = def.due || {};
	// Фіксована дата наступного року (MM-DD)
	if (due.next_year) return fop.workday(`${p.year + 1}-${due.next_year}`);
	const d = due.months_after ? `${addMonthsYmd(p.to, due.months_after).slice(0, 8)}${pad(due.day || 20)}` : addDays(p.to, due.days_after || 0);
	return fop.workday(d);
}
function addMonthsYmd(s, n) {
	const [y, m] = s.split("-").map(Number);
	const t = y * 12 + (m - 1) + n;
	return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-01`;
}

const pv = async (code, date) => {
	const v = await params.value(code, { date, country: "UA" });
	return v === undefined || v === null ? null : D(String(v));
};

/* ═══ Джерела ═══ */

/** Основна книга організації */
async function ledgerOf(org) {
	const [[l]] = await pool.query(`SELECT id FROM \`${P}accounting_ledgers\` WHERE id_organization = ? AND active = 1 ORDER BY is_primary DESC, id LIMIT 1`, [org.id]);
	if (!l) throw httpErr(400, "modules.accountingUA.e.no_ledger");
	return Number(l.id);
}
/** Звіт рушія форм ядра за кодом форми: { rows: Map(code → [current, compare]) , checks } */
async function statement(req, org, code, p, compare, extra = {}) {
	const st = require("../../../controllers/accounting/statements");
	const f = (await st.forms("uk")).find((x) => x.code === code);
	if (!f) throw httpErr(400, "modules.accountingUA.e.no_form");
	const rep = await st.compute(req, { id_form: f.id, id_ledger: await ledgerOf(org), from: p.from.slice(0, 7), to: p.to.slice(0, 7), compare, ...extra }, "uk");
	return rep;
}
async function srcGl(req, org, p) {
	const rep = await statement(req, org, "ua_small_pl", p, "none");
	const val = (c) => {
		const r = rep.rows.find((x) => x.code === c);
		return r && r.values[0] !== null ? r.values[0] : "0";
	};
	return { gl: { income: r2(val("2280")), expenses: r2(val("2285")), result: r2(val("2290")), rate: ((await pv("UA_CIT", p.to)) || D(0)).toString() } };
}

/** Фінансовий результат до оподаткування за книгою */
const ledgerResult = async (req, org, p) => D((await srcGl(req, org, p)).gl.result);

/* ═══ Фінансова звітність ═══ */
/** Введені реквізити фінзвітності: метод руху коштів, код території, кількість працівників */
const FIN_TEXTS = {
	cf_method: { label: "Звіт про рух грошових коштів", options: [["direct", "Форма № 3 (прямий метод)"], ["indirect", "Форма № 3-н (непрямий метод)"]], value: "direct" },
	n5: { label: "Примітки до річної фінансової звітності (форма № 5)", options: [["yes", "Додати до звіту"], ["no", "Не подавати"]], value: "yes" },
	n5_agri: { label: "Форма № 5: розділи XIV і XV (біологічні активи, сільськогосподарська продукція)", options: [["no", "Не заповнювати"], ["yes", "Заповнювати"]], value: "no" },
	h_koatuu: { label: "Код території за КОАТУУ (9–10 цифр)" },
	h_territory: { label: "Територія" },
	h_staff: { label: "Середня кількість працівників" },
};
const finInputs = (def) => def.inputs || [];
const finValue = (k, inputs) => {
	const v = String((inputs && inputs[k]) || "").trim();
	const o = FIN_TEXTS[k].options;
	return o ? (o.some(([c]) => c === v) ? v : FIN_TEXTS[k].value) : v;
};
/** Форми звіту з урахуванням вибору методу */
const finForms = (def, inputs) => def.statements.filter((s) => !s.when || Object.entries(s.when).every(([k, v]) => finValue(k, inputs) === v));
const UNIT = "1000"; // фінзвітність — у тисячах гривень
/** Показники, узяті з балансу і звіту про фінрезультати в інші форми: суми в тисячах збігаються між формами */
const LINKS = {
	ua_cashflow: { 3405: ["ua_balance", "1165", 0], 3415: ["ua_balance", "1165", 1] },
	ua_equity: Object.assign(
		{},
		...[[3, ["1400", "1401"], 1], [4, ["1405"], 1], [5, ["1410"], 1], [6, ["1415"], 1], [7, ["1420"], 1], [8, ["1425"], -1], [9, ["1430"], -1]].flatMap(([col, codes, sign]) => [{ [`4000.${col}`]: ["ua_balance", codes, 0, sign] }, { [`4300.${col}`]: ["ua_balance", codes, 1, sign] }])
	),
};
LINKS.ua_cashflow_ind = LINKS.ua_cashflow;
function linked(form, done) {
	const out = new Map();
	for (const [cell, [from, codes, col, sign = 1]] of Object.entries(LINKS[form] || {})) {
		if (!done.has(from)) continue;
		const v = [].concat(codes).reduce((a, c) => a.plus(done.get(from).get(c)[col] || 0), D(0));
		out.set(cell, v.times(sign));
	}
	if (form === "ua_equity" && done.has("ua_pl")) out.set("4100.7", D(done.get("ua_pl").get("2350")[0]).minus(done.get("ua_pl").get("2355")[0]));
	return out;
}
/** Надходження / видаток одного рядка форми № 3-н: знак суми визначає графу, якщо графа у формі є */
function split(form, code, v, cols) {
	const [pos, neg] = cols.map((c) => `R${code}G${c}`);
	const x = D(v);
	const out = [{ field: schema.typeOf(form, pos) ? pos : null, value: null }, { field: schema.typeOf(form, neg) ? neg : null, value: null }];
	if (x.isZero()) return out;
	const i = x.sign() > 0 ? 0 : 1;
	if (out[i].field) out[i].value = x.abs().toString();
	else if (out[1 - i].field) out[1 - i].value = x.abs().neg().toString();
	return out;
}
/**
 * Рядки фінзвітності з форм пакета: баланс — графи "на початок року / на кінець періоду", звіти за період — "звітний / такий
 * самий період минулого року", власний капітал — графи 3–10, рух коштів непрямим методом — надходження і видаток.
 */
async function finRows(req, org, def, p, inputs) {
	const out = [];
	const checks = [];
	const done = new Map(); // форма → Map(рядок → [графа 3, графа 4])
	for (const s of finForms(def, inputs)) {
		if (s.notes) {
			const r = await notes.compute(org, await ledgerOf(org), p, done, inputs, finValue("n5_agri", inputs) === "yes");
			(out.push(...r.rows), checks.push(...r.checks));
			continue;
		}
		const dp = schema.decimals(schema.formOf(s.doc).fields.map((f) => f[1]).find((t) => schema.decimals(t) !== null));
		const fixed = [linked(s.form, done)];
		const isBal = s.form.endsWith("_balance");
		const rep = await statement(req, org, s.form, p, isBal ? "year_start" : "prev_year", { unit: UNIT, unit_dp: dp, fixed });
		const values = new Map();
		done.set(s.form, values);
		const heads = rep.matrix ? rep.columns.map((c) => c.title) : isBal ? ["На початок року", "На кінець періоду"] : s.split ? ["Надходження", "Видаток", "Надходження, минулий рік", "Видаток, минулий рік"] : ["За звітний період", "За такий самий період минулого року"];
		out.push({ code: s.form, label: `${rep.form.name}, тис. грн`, header: true, heads, cols: [] });
		for (const r of rep.rows) {
			if (r.header) {
				out.push({ code: `${s.form}:${r.code}`, label: r.name, header: true, cols: [] });
				continue;
			}
			const vals = isBal ? [r.values[1], r.values[0]] : r.values;
			values.set(r.code, vals);
			let cols;
			if (s.split) cols = [...split(s.doc, r.code, vals[0], [3, 4]), ...split(s.doc, r.code, vals[1], [5, 6])];
			else
				cols = vals.map((v, i) => {
					const field = `R${r.code}G${rep.matrix ? rep.columns[i].code : i + 3}`;
					return { field: schema.typeOf(s.doc, field) ? field : null, value: v };
				});
			out.push({ code: `${s.form}:${r.code}`, doc: s.doc, label: `${r.code} ${r.name}`, bold: !!r.bold, cols });
		}
		for (const c of rep.checks) checks.push({ code: `${s.form}:${c.code}`, name: c.name, ok: c.ok });
		if (rep.chart_mismatch) checks.push({ code: "chart", name: "chart", ok: false });
	}
	const texts = finInputs(def).map((k) => ({ code: k, label: FIN_TEXTS[k].label, options: FIN_TEXTS[k].options || null, value: finValue(k, inputs) }));
	return { rows: out, checks, texts };
}
/** Код території й кількість працівників — з останнього збереженого звіту організації */
async function finDefaults(idOrg, def) {
	const keys = finInputs(def).filter((k) => k.startsWith("h_"));
	if (!keys.length) return {};
	const [rows] = await pool.query(`SELECT inputs FROM ${TR} WHERE id_organization = ? AND code LIKE 'fin%' ORDER BY id DESC LIMIT 10`, [idOrg]);
	const out = {};
	for (const r of rows) {
		const v = typeof r.inputs === "string" ? JSON.parse(r.inputs || "{}") : r.inputs || {};
		for (const k of keys) if (!out[k] && v[k]) out[k] = v[k];
	}
	return out;
}

const QUARTERS = { 3: "I квартал", 6: "I півріччя", 9: "9 місяців", 12: "рік" };
const DAY_OF = { 3: "31 березня", 6: "30 червня", 9: "30 вересня", 12: "31 грудня" };
/** XML фінзвітності: кожна форма — окремий документ, перевірений за схемою ДПС */
async function exportFin(org, x, p, sti, opts) {
	if (!/^\d{5,10}$/.test(org.edrpou || "")) throw httpErr(400, "modules.accountingUA.e.org_ipn");
	const orgs = require("../../../controllers/organizations/organizations");
	const seller = await orgs.seller(org.id, "UAH");
	const card = await orgs.get(org.id);
	const people = await orgs.responsiblesOn(org.id);
	const active = (card.activities || []).filter((a) => a.is_main && (!a.date_to || a.date_to >= p.to));
	const kved = active[0] || (card.activities || [])[0] || {};
	const v = (k) => finValue(k, x.inputs);
	const phone = String(seller.phone || "").replace(/[^0-9 ()\-+.,;]/g, "");
	const common = {
		HFILL: ddmmyyyy(today()), HNAME: org.name_full || org.name, HTIN: org.edrpou, HKOATUU_S: v("h_territory"), HKOATUU: v("h_koatuu").replace(/\D/g, ""), HKOPFG: card.legal_form || "",
		HKVED_S: kved.name || "", HKVED: kved.code || "", HKIL: v("h_staff").replace(/\D/g, ""), HLOC: seller.address || "", HTEL: phone.length >= 4 ? phone : "", H01: "1",
		HZY: String(p.year), HZY1: String(p.year), HPERIOD1: QUARTERS[p.periodMonth], HBOS: opts.signer || (people.director || people.signer || {}).name || "", HBUH: (people.chief_accountant || {}).name || "",
	};
	const files = [];
	const problems = [];
	for (const doc of [...new Set(x.rows.filter((r) => r.doc).map((r) => r.doc))]) {
		const fields = new Set(schema.formOf(doc).fields.map((f) => f[0]));
		const values = Object.fromEntries(Object.entries(common).filter(([k]) => fields.has(k)));
		// Баланс — на дату, інші звіти — за період
		if (fields.has("HPERIOD")) values.HPERIOD = fields.has("H01") || fields.has("HPERIOD1") ? DAY_OF[p.periodMonth] : QUARTERS[p.periodMonth];
		for (const r of x.rows.filter((q) => q.doc === doc)) for (const c of r.cols) if (c.field && c.value !== null && !D(c.value).isZero()) values[c.field] = c.value;
		if (doc === notes.DOC) Object.assign(values, notes.namesFor(values));
		const f = schema.build(doc, values, { tin: org.edrpou, sti, periodMonth: p.periodMonth, periodType: p.periodType, year: p.year, stan: x.doc_stan, date: today() });
		if (f.problems.length) problems.push(`${doc}: ${f.problems.map((q) => `${FIELD_NAMES[q.field] || q.field}${q.code === "format" ? " (формат)" : ""}`).join(", ")}`);
		else files.push(f);
	}
	if (problems.length) throw httpErr(400, "modules.accountingUA.e.schema", { problems: problems.join("; ") });
	if (!files.length) throw httpErr(400, "modules.accountingUA.e.fin_old");
	await pool.query(`UPDATE ${TR} SET file_name = ?, date_edit = NOW() WHERE id = ?`, [files.map((f) => f.file).join(" "), x.id]);
	return { files: files.map((f) => ({ file: f.file, b64: cp1251(f.xml).toString("base64") })) };
}
const FIELD_NAMES = { HNAME: "назва організації", HTIN: "код ЄДРПОУ", HKOATUU: "код території за КОАТУУ", HTEL: "телефон", HBOS: "керівник у картці організації", HKBOS: "РНОКПП підписанта", HLOC: "адреса організації", HSTI: "податковий орган у картці організації", T1RXXXXG1S: "код КВЕД", T1RXXXXG2S: "назва КВЕД", HCITY: "адреса: місто у полях звіту", HSTREET: "адреса: вулиця у полях звіту", HPNAME: "прізвище та ім'я у назві ФОП", HKATOTTG: "код за КАТОТТГ", HZIP: "поштовий індекс", HKVED: "основний КВЕД", T1RXXXXG7S: "податковий номер працівника", T1RXXXXG02: "податковий номер отримувача", HNUM_U: "реєстраційний номер декларації, що уточнюється" };

async function compute(req, org, def, p, inputs, ctx = {}) {
	if (def.statements) return finRows(req, org, def, p, inputs);
	if (def.engine === "vatdecl") return vatdecl.compute(org, p, inputs, await prevVat(org.id, p));
	if (def.engine === "profit")
		return profitDecl.compute(req, org, def, p, inputs, {
			stan: ctx.stan || 1,
			filed: ctx.filed || null,
			prev: (n) => filedData(org.id, "profit_q", p.year, n),
			period: (n) => periodOf(defOf("profit_q"), p.year, n),
			gl: async (q) => (await srcGl(req, org, q)).gl,
			fin: (q) => finReport(org.id, q.to),
			nonres: (q) => require("./nonres").forPeriod(org, q),
			plots: (q) => require("./mpz").forYear(org.id, q.year),
			registers: (q) => require("./profit-registers").forPeriod(org.id, q),
		});
	if (def.engine === "single") return single.compute(org, def.code, p, inputs, { stan: ctx.stan || 1, prev: ctx.prev || null, filed: ctx.filed || null, plots: !org.edrpou && (def.period === "year" || p.n === 4) ? await require("./mpz").forYear(org.id, p.year) : null });
	if (def.engine === "pit") return pitDecl.compute(org, def, p, inputs, { stan: ctx.stan || 1, filed: ctx.filed || null });
	return generalDecl.compute(org, p, inputs, { plots: await require("./mpz").forYear(org.id, p.year), prev: ctx.prev || null, stan: ctx.stan || 1, filed: ctx.filed || null });
}

/** Попередня декларація з ПДВ (місяць тому, останній збережений звіт): рядок 21 і рядки Д2, що переносяться */
async function prevVat(idOrg, p) {
	const [y, n] = p.n === 1 ? [p.year - 1, 12] : [p.year, p.n - 1];
	const [[r]] = await pool.query(`SELECT data FROM ${TR} WHERE id_organization = ? AND code = 'vat' AND year = ? AND n = ? ORDER BY (status IN ('sent', 'accepted')) DESC, id DESC LIMIT 1`, [idOrg, y, n]);
	if (!r) return null;
	const data = typeof r.data === "string" ? JSON.parse(r.data || "{}") : r.data || {};
	const val = (c) => ((data.rows || []).find((x) => x.code === c) || { cols: [{ value: "0" }] }).cols[0].value;
	// c190g4 — рядок 19 декларацій, сформованих до появи повної форми
	return { r21: (data.rows || []).some((x) => x.code === "R210GB") ? val("R210GB") : val("c190g4"), d2: data.d2 || [] };
}
/** Коди значень, які вводить користувач */
const inputCodes = (def) => (def.engine === "single" ? single.inputCodes() : def.engine === "profit" ? profitDecl.inputCodes() : def.engine === "general" ? generalDecl.inputCodes() : def.engine === "pit" ? pitDecl.inputCodes() : def.engine === "vatdecl" ? [...vatdecl.INPUTS, ...vatdecl.TEXT_INPUTS.map((t) => t.code)] : def.statements ? [...finInputs(def), ...(def.statements.some((s) => s.notes) ? notes.INPUTS : [])] : []);

/**
 * Декларація з ПДВ місяця "YYYY-MM": останній збережений звіт проти поточного розрахунку з тими самими введеними значеннями.
 * null — звіту немає; current: null — звіт попередньої форми.
 */
const VAT_KEYS = { output: "R90GB", credit: "R170GB", pay: "R180GB", negative: "R190GB", carry: "R210GB" };
async function vatState(org, month) {
	await ensure();
	const [year, n] = month.split("-").map(Number);
	const [[r]] = await pool.query(`SELECT * FROM ${TR} WHERE id_organization = ? AND code = 'vat' AND year = ? AND n = ? ORDER BY (status IN ('sent', 'accepted')) DESC, id DESC LIMIT 1`, [org.id, year, n]);
	if (!r) return null;
	const x = shape(r);
	const pick = (rows) => Object.fromEntries(Object.entries(VAT_KEYS).map(([k, c]) => [k, (rows.find((q) => q.code === c) || { cols: [{ value: "0.00" }] }).cols[0].value]));
	const out = { id: x.id, status: x.status, saved: pick(x.rows), current: null, ok: null };
	if (!x.rows.some((q) => q.code === "R90GB")) return out;
	const def = defOf("vat");
	const p = periodOf(def, year, n);
	out.current = pick((await vatdecl.compute(org, p, x.inputs, await prevVat(org.id, p))).rows);
	out.ok = ["output", "credit"].every((k) => D(out.saved[k]).minus(out.current[k]).isZero());
	return out;
}

/** Звіти, які залежать від обліку на дату: для контролю змін "заднім числом" (ядро, impact.js) */
async function dependents(idOrg, date) {
	await ensure();
	const [rows] = await pool.query(`SELECT code, status, period_from, period_to FROM ${TR} WHERE id_organization = ? AND period_to >= ? ORDER BY period_to, code, id`, [Number(idOrg), date]);
	return rows.map((r) => ({ name: `modules.accountingUA.rp.c_${r.code}`, status_key: `modules.accountingUA.rp.st_${r.status}`, period: ymd(r.period_to).slice(0, 7), url: "/modules/accountingUA/reports/" }));
}

const payOf = (rows) => rows.filter((r) => r.pay).reduce((s, r) => s.plus(r.cols[0].value), D(0));

function shape(x) {
	const data = typeof x.data === "string" ? JSON.parse(x.data || "{}") : x.data || {};
	const inputs = typeof x.inputs === "string" ? JSON.parse(x.inputs || "{}") : x.inputs || {};
	return {
		id: Number(x.id),
		code: x.code,
		year: Number(x.year),
		n: Number(x.n),
		period_from: ymd(x.period_from),
		period_to: ymd(x.period_to),
		doc_stan: Number(x.doc_stan),
		status: x.status,
		pay: r2(x.pay),
		due: x.due ? ymd(x.due) : null,
		file_name: x.file_name || "",
		reg_number: x.reg_number || "",
		date_sent: x.date_sent ? ymd(x.date_sent) : null,
		inputs,
		rows: data.rows || [],
		checks: data.checks || [],
		annexes: data.annexes || [],
		texts: data.texts || [],
		computed_at: data.at || null,
		log: data.log || [],
	};
}

async function list(idOrg, b) {
	await ensure();
	const y = parseInt(b.year, 10) || new Date().getFullYear();
	const [rows] = await pool.query(`SELECT id, code, year, n, period_from, period_to, doc_stan, status, pay, due, file_name, reg_number, date_sent FROM ${TR} WHERE id_organization = ? AND year = ? ORDER BY code, n, id`, [idOrg, y]);
	return { rows: rows.map((x) => ({ ...shape(x), rows: undefined, inputs: undefined, checks: undefined, annexes: undefined, texts: undefined })), defs: defs() };
}

async function get(idOrg, id) {
	await ensure();
	const [[x]] = await pool.query(`SELECT * FROM ${TR} WHERE id = ? AND id_organization = ?`, [Number(id), idOrg]);
	if (!x) throw httpErr(404, "modules.accountingUA.e.not_found");
	const out = shape(x);
	const def = DEF.declarations.find((d) => d.code === out.code);
	if (def) {
		const doc = def.doc ? docOf(def, out.period_to) : null;
		const own = JSON.parse(typeof x.data === "string" ? x.data || "{}" : JSON.stringify(x.data || {})).form;
		out.form = own ? own : def.statements ? [...new Set(finForms(def, out.inputs).map((s) => s.doc))].join(", ") : !doc ? "" : doc.form ? doc.form : `${doc.c_doc}${doc.sub}${doc.ver}`;
		out.prev = await prevOf(idOrg, def, out);
	}
	return out;
}

/** Зарплата і виплати людям: лише з правом hr.payroll */
const isPit = (code) => (DEF.declarations.find((d) => d.code === code) || {}).engine === "pit";
const seesPayroll = (req) => hrDb.can(req, "view", hrDb.PAYROLL);
function assertPayroll(req, def) {
	if (def.engine === "pit" && !seesPayroll(req)) throw httpErr(403, "modules.accountingUA.e.payroll_right");
}
/** Додатки з персональними даними додаються до звіту лише для користувача з правом */
async function reveal(req, x) {
	if (!isPit(x.code)) return x;
	if (!seesPayroll(req)) return { ...x, hidden: true };
	const [[r]] = await pool.query(`SELECT data FROM ${TR} WHERE id = ?`, [x.id]);
	return { ...x, annexes: pitDecl.annexesOf(typeof r.data === "string" ? JSON.parse(r.data || "{}") : r.data || {}) };
}

/** Попередній період того самого звіту (останній збережений): { label, values: { рядок: [графи] } } */
async function prevOf(idOrg, def, x) {
	let y = x.year;
	let n = x.n;
	if (def.period === "month") (n = n - 1), n < 1 && ((n = 12), (y = y - 1));
	else if (def.period === "quarter") (n = n - 1), n < 1 && ((n = 4), (y = y - 1));
	else y = y - 1;
	const [[r]] = await pool.query(`SELECT year, n, data FROM ${TR} WHERE id_organization = ? AND code = ? AND year = ? AND n = ? ORDER BY (status IN ('sent', 'accepted')) DESC, id DESC LIMIT 1`, [idOrg, x.code, y, n]);
	if (!r) return null;
	const data = typeof r.data === "string" ? JSON.parse(r.data || "{}") : r.data || {};
	return { year: Number(r.year), n: Number(r.n), values: Object.fromEntries((data.rows || []).map((row) => [row.code, (row.cols || []).map((c) => c.value)])) };
}

/**
 * Сформувати / перерахувати звіт. Без id — останній звіт того самого періоду, якщо він ще не надісланий, інакше новий
 * (після прийнятого — уточнюючий). З id — перерахунок з новими введеними значеннями (лише чернетка / готовий / відхилений).
 */
async function build(req, org, b) {
	await ensure();
	const def = defOf(b.code);
	assertPayroll(req, def);
	const p = periodOf(def, b.year, b.n);
	let cur = null;
	if (b.id) cur = await get(org.id, b.id);
	else {
		const [[x]] = await pool.query(`SELECT * FROM ${TR} WHERE id_organization = ? AND code = ? AND year = ? AND n = ? ORDER BY id DESC LIMIT 1`, [org.id, def.code, p.year, p.n]);
		cur = x ? shape(x) : null;
	}
	if (cur && (cur.code !== def.code || cur.year !== p.year || cur.n !== p.n)) throw httpErr(400, "modules.accountingUA.e.not_found");
	const inputs = Object.assign({}, cur ? cur.inputs : {}, b.inputs && typeof b.inputs === "object" ? b.inputs : {});
	if (def.statements) for (const [k, v] of Object.entries(await finDefaults(org.id, def))) if (inputs[k] === undefined) inputs[k] = v;
	// Адреса платника — з останньої декларації про майновий стан
	if (def.engine === "general" && !cur) {
		const [[last]] = await pool.query(`SELECT inputs FROM ${TR} WHERE id_organization = ? AND code = ? ORDER BY id DESC LIMIT 1`, [org.id, def.code]);
		const v = last ? (typeof last.inputs === "string" ? JSON.parse(last.inputs || "{}") : last.inputs || {}) : {};
		for (const [k] of generalDecl.ADDRESS) if (inputs[k] === undefined && v[k]) inputs[k] = v[k];
	}
	// Код території й індекс не змінюються від місяця до місяця
	if (def.engine === "pit" && !cur) {
		const [[last]] = await pool.query(`SELECT inputs FROM ${TR} WHERE id_organization = ? AND code = ? ORDER BY id DESC LIMIT 1`, [org.id, def.code]);
		const v = last ? (typeof last.inputs === "string" ? JSON.parse(last.inputs || "{}") : last.inputs || {}) : {};
		for (const k of ["katottg", "zip"]) if (inputs[k] === undefined && v[k]) inputs[k] = v[k];
	}
	const allowed = inputCodes(def);
	for (const k of Object.keys(inputs)) if (!allowed.includes(k)) delete inputs[k];
	for (const k of Object.keys(inputs)) inputs[k] = String(inputs[k] === null || inputs[k] === undefined ? "" : inputs[k]).slice(0, 20000);
	// Форма № 5: порожня клітинка — розрахунок, її не зберігаємо
	for (const k of Object.keys(inputs)) if (k.startsWith(notes.PREFIX) && !inputs[k].trim()) delete inputs[k];
	// Після надісланого / прийнятого — нова звітна (до строку подання) або уточнююча
	const due = dueOf(def, p);
	const locked = cur && LOCKED.includes(cur.status);
	const stan = !cur ? 1 : !locked ? cur.doc_stan : today() <= due ? 2 : 3;
	const res = await compute(req, org, def, p, inputs, def.engine === "single" ? { stan, prev: def.period === "year" ? await filedData(org.id, "single3", p.year, null) : p.n > 1 ? await filedData(org.id, def.code, p.year, p.n - 1) : null, filed: stan === 3 ? await filedData(org.id, def.code, p.year, p.n) : null } : ["profit", "general"].includes(def.engine) ? { stan, prev: def.engine === "general" ? await filedData(org.id, def.code, p.year - 1, null) : null, filed: stan === 3 ? await filedData(org.id, def.code, p.year, p.n) : null } : def.engine === "pit" ? { stan, filed: stan > 1 ? await filedData(org.id, def.code, p.year, p.n) : null } : {});
	// Журнал ручних змін: хто, коли, який рядок, було → стало
	const log = cur && !LOCKED.includes(cur.status) ? [...(cur.log || [])] : [];
	if (cur && !LOCKED.includes(cur.status)) {
		const uid = req && req.user ? Number(req.user.userId || req.user.id) || null : null;
		for (const k of new Set([...Object.keys(inputs), ...Object.keys(cur.inputs || {}).filter((x) => x.startsWith(notes.PREFIX))])) {
			const was = String((cur.inputs || {})[k] ?? (def.engine || def.statements ? "" : "0"));
			const now = String(inputs[k] ?? "");
			if (now !== was) log.push({ at: new Date().toISOString(), user: uid, row: k, from: was.slice(0, 500), to: now.slice(0, 500) });
		}
	}
	const data = JSON.stringify({ rows: res.rows, checks: res.checks, annexes: res.annexes, sealed: res.sealed, d2: res.d2, texts: res.texts, sums: res.sums, form: res.form, marks: res.marks, at: new Date().toISOString(), log: log.slice(-200) });
	const pay = payOf(res.rows).toFixed(2);
	if (cur && !LOCKED.includes(cur.status)) {
		await pool.query(`UPDATE ${TR} SET inputs = ?, data = ?, pay = ?, due = ?, status = IF(status = 'rejected', 'draft', status), date_edit = NOW() WHERE id = ?`, [JSON.stringify(inputs), data, pay, due, cur.id]);
		return get(org.id, cur.id);
	}
	const [ins] = await pool.query(
		`INSERT INTO ${TR} (id_organization, code, year, n, period_from, period_to, doc_stan, status, inputs, data, pay, due, date_add, date_edit) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, NOW(), NOW())`,
		[org.id, def.code, p.year, p.n, p.from, p.to, stan, JSON.stringify(inputs), data, pay, due]
	);
	return get(org.id, ins.insertId);
}

/** Знімок останнього поданого звіту за період або null; n: null — за найпізніший період року */
async function filedData(idOrg, code, year, n) {
	const [[r]] = await pool.query(`SELECT data FROM ${TR} WHERE id_organization = ? AND code = ? AND year = ? AND (? IS NULL OR n = ?) AND status IN ('sent', 'accepted') ORDER BY n DESC, id DESC LIMIT 1`, [idOrg, code, year, n, n]);
	return r ? r.data : null;
}

/** Остання фінансова звітність за період, що закінчується датою: { code, rows } або null */
async function finReport(idOrg, to) {
	const codes = DEF.declarations.filter((d) => d.statements).map((d) => d.code);
	const [[r]] = await pool.query(`SELECT code, data FROM ${TR} WHERE id_organization = ? AND code IN (?) AND period_to = ? ORDER BY (status IN ('sent', 'accepted')) DESC, id DESC LIMIT 1`, [idOrg, codes, to]);
	return r ? { code: r.code, rows: (typeof r.data === "string" ? JSON.parse(r.data || "{}") : r.data || {}).rows || [] } : null;
}

async function setStatus(idOrg, b) {
	const x = await get(idOrg, b.id);
	const st = String(b.status || "");
	if (!STATUSES.includes(st) || !(FLOW[x.status] || []).includes(st)) throw httpErr(400, "modules.accountingUA.e.status");
	await require("./submissions").follow(x, st, b.reg_number ? String(b.reg_number).slice(0, 64) : null);
	await pool.query(`UPDATE ${TR} SET status = ?, reg_number = COALESCE(?, reg_number), date_sent = IF(? = 'sent', NOW(), date_sent), date_edit = NOW() WHERE id = ?`, [st, b.reg_number ? String(b.reg_number).slice(0, 64) : null, st, x.id]);
	return get(idOrg, x.id);
}

async function setStan(req, org, b) {
	const idOrg = org.id;
	const x = await get(idOrg, b.id);
	if (LOCKED.includes(x.status)) throw httpErr(400, "modules.accountingUA.e.locked");
	const s = Number(b.doc_stan);
	if (!DOC_STAN.includes(s)) throw httpErr(400, "modules.accountingUA.e.status");
	await pool.query(`UPDATE ${TR} SET doc_stan = ?, date_edit = NOW() WHERE id = ?`, [s, x.id]);
	// Уточнюючі декларації єдиного податку, прибутку і про майновий стан мають рядки виправлення — перерахувати
	if (["single", "profit", "general", "pit"].includes(defOf(x.code).engine)) return build(req, org, { id: x.id, code: x.code, year: x.year, n: x.n });
	return get(idOrg, x.id);
}

async function remove(idOrg, id) {
	const x = await get(idOrg, id);
	if (LOCKED.includes(x.status)) throw httpErr(400, "modules.accountingUA.e.locked");
	await require("./submissions").removeOf(x.id);
	await pool.query(`DELETE FROM ${TR} WHERE id = ?`, [x.id]);
	return {};
}

/* ═══ XML ═══ */
const ddmmyyyy = (s) => `${s.slice(8, 10)}${s.slice(5, 7)}${s.slice(0, 4)}`;

/** Пакет ПДВ: декларація і додатки (реквізити — з картки організації й відповідальних осіб) */
async function exportVat(org, x, p, sti, opts) {
	// Уточнення поданої декларації — окрема форма "уточнюючий розрахунок" (J0217026)
	if (x.doc_stan === 3) throw httpErr(400, "modules.accountingUA.e.vat_correction");
	if (!/^\d{12}$/.test(org.vat_ipn || "")) throw httpErr(400, "modules.accountingUA.e.org_ipn");
	const orgs = require("../../../controllers/organizations/organizations");
	const o = await orgs.seller(org.id, "UAH");
	const people = await orgs.responsiblesOn(org.id);
	if (!o.address || !o.tax_authority) throw httpErr(400, "modules.accountingUA.e.org_card");
	const signer = await signerOf(org, today(), opts);
	const acc = people.chief_accountant || {};
	const pack = vatdecl.package(x, p, { org, sti, sti_name: o.tax_authority, address: o.address, signer, accountant: { name: acc.name || "", code: /^\d{9,10}$/.test(acc.tax_id || "") ? acc.tax_id : "" } });
	await pool.query(`UPDATE ${TR} SET file_name = ?, date_edit = NOW() WHERE id = ?`, [pack[0].file, x.id]);
	return { files: pack.map((f) => ({ file: f.file, b64: cp1251(f.xml).toString("base64") })) };
}

/** Знімок звіту і реквізити платника для форм за схемою ДПС */
async function payerOf(org, x, p, opts) {
	const [[raw]] = await pool.query(`SELECT data FROM ${TR} WHERE id = ?`, [x.id]);
	const data = typeof raw.data === "string" ? JSON.parse(raw.data || "{}") : raw.data || {};
	// Знімок попередньої версії звіту не має рядків форми — перерахувати
	if (!data.form) throw httpErr(400, "modules.accountingUA.e.report_old");
	if (!schema.has(data.form)) throw httpErr(400, "modules.accountingUA.e.no_xml");
	const orgs = require("../../../controllers/organizations/organizations");
	const seller = await orgs.seller(org.id, "UAH");
	const card = await orgs.get(org.id);
	const people = await orgs.responsiblesOn(org.id);
	const acc = people.chief_accountant || {};
	const kveds = (card.activities || []).filter((a) => (!a.date_from || ymd(a.date_from) <= p.to) && (!a.date_to || ymd(a.date_to) >= p.from)).sort((a, b) => Number(!!b.is_main) - Number(!!a.is_main)).map((a) => ({ code: String(a.code || "").trim(), name: String(a.name || "").trim() }));
	const tin = data.form.startsWith("J") ? org.edrpou : org.rnokpp || org.edrpou;
	return { data, head: { name: org.name_full || org.name, tin, kveds, address: seller.address, phone: seller.phone, email: seller.email, authority: seller.tax_authority, signer: await signerOf(org, today(), opts), accountant: { name: acc.name || "", code: /^\d{9,10}$/.test(acc.tax_id || "") ? acc.tax_id : "" }, date: ddmmyyyy(today()) } };
}
/** Документи пакета: [{ form, values, links }] → файли; помилки схеми — одним переліком */
async function exportForms(x, p, sti, tin, docs) {
	const files = docs.map((d) => schema.build(d.form, d.values, { tin, sti, periodMonth: p.periodMonth, periodType: p.periodType, year: p.year, stan: x.doc_stan, date: today(), links: d.links, cnt: d.cnt }));
	const bad = files.filter((f) => f.problems.length);
	if (bad.length) throw httpErr(400, "modules.accountingUA.e.schema", { problems: bad.map((f) => `${f.form}: ${[...new Set(f.problems.map((q) => `${FIELD_NAMES[q.field] || q.field}${q.code === "format" ? " (формат)" : ""}`))].join(", ")}`).join("; ") });
	await pool.query(`UPDATE ${TR} SET file_name = ?, date_edit = NOW() WHERE id = ?`, [files.map((f) => f.file).join(" "), x.id]);
	return files.map((f) => ({ file: f.file, b64: cp1251(f.xml).toString("base64") }));
}

/** Зв'язати основний документ пакета з додатками */
const packed = (docs) => docs.map((d, i) => ({ ...d, links: i ? [{ type: 2, form: docs[0].form }] : docs.slice(1).map((a) => ({ type: 1, form: a.form, cnt: a.cnt })) }));

/** Єдиний податок: форма за організацією, для ФОП за рік — з додатком 1 (єдиний внесок) */
async function exportSingle(org, x, p, sti, opts) {
	const { data, head } = await payerOf(org, x, p, opts);
	const [[num]] = await pool.query(`SELECT COUNT(*) AS n FROM ${TR} WHERE id_organization = ? AND code = ? AND year = ? AND id < ? AND status IN ('sent', 'accepted')`, [org.id, x.code, x.year, x.id]);
	const files = await exportForms(x, p, sti, head.tin, packed(single.documents({ ...x, form: data.form }, p, { ...head, number: Number(num.n) + 1 }, data)));
	const warnings = x.rows.some((r) => ["R0142G3", "R011G3"].includes(r.code) && r.input && !D(r.cols[0].value).isZero()) ? [{ code: "annex_mpz" }] : [];
	return { files, warnings };
}

/** Податок на прибуток: декларація з додатками */
async function exportProfit(org, x, p, sti, opts) {
	const { data, head } = await payerOf(org, x, p, opts);
	const { docs, missing } = profitDecl.documents(x, p, head, data);
	return { files: await exportForms(x, p, sti, head.tin, packed(docs)), warnings: missing.length ? [{ code: "annex_more", vars: { list: missing.join(", ") } }] : [] };
}

/** Декларація про майновий стан і доходи ФОП з додатками Ф1, Ф2, Ф4, КІК, МПЗ і ЄСВ1 */
async function exportGeneral(org, x, p, sti, opts) {
	const { data, head } = await payerOf(org, x, p, opts);
	const files = await exportForms(x, p, sti, head.tin, packed(generalDecl.documents(x, p, head, data)));
	const more = data.marks.annex || [];
	return { files, warnings: more.length ? [{ code: "annex_more", vars: { list: more.join(", ") } }] : [] };
}

/** Податковий розрахунок доходів фізосіб з додатками Д1 і 4ДФ */
async function exportPit(org, x, p, sti, opts) {
	const { data, head } = await payerOf(org, x, p, opts);
	const [[num]] = await pool.query(`SELECT COUNT(*) AS n FROM ${TR} WHERE id_organization = ? AND code = ? AND year = ? AND n = ? AND id < ? AND status IN ('sent', 'accepted')`, [org.id, x.code, x.year, x.n, x.id]);
	const files = await exportForms(x, p, sti, head.tin, packed(pitDecl.documents(x, p, head, data, Number(num.n) + 1)));
	return { files, warnings: data.marks.events ? [{ code: "annex_more", vars: { list: "Д5" } }] : [] };
}

/** Вивантажити XML: файли зберігаються як подання; поданий звіт — саме ті файли, що подано */
async function exportXml(req, org, id, opts = {}) {
	const subs = require("./submissions");
	const x = await get(org.id, id);
	assertPayroll(req, defOf(x.code));
	const locked = LOCKED.includes(x.status);
	const sent = locked ? await subs.filesOf(x.id) : null;
	if (sent) return { files: sent, warnings: [] };
	const r = await formFiles(org, x, opts);
	if (!locked) await subs.record(req, org.id, x, r.files, await signerOf(org, today(), opts));
	return r;
}
async function formFiles(org, x, opts) {
	const def = defOf(x.code);
	const sti = String(opts.sti || "").replace(/\D/g, "");
	if (!/^\d{4}$/.test(sti)) throw httpErr(400, "modules.accountingUA.e.sti");
	if (!(org.edrpou || org.rnokpp)) throw httpErr(400, "modules.accountingUA.e.org_ipn");
	if (x.checks.some((c) => !c.ok && c.level !== "warning")) throw httpErr(400, "modules.accountingUA.e.checks_failed");
	const p = periodOf(def, x.year, x.n);
	if (def.engine === "single") return exportSingle(org, x, p, sti, opts);
	if (def.engine === "profit") return exportProfit(org, x, p, sti, opts);
	if (def.engine === "general") return exportGeneral(org, x, p, sti, opts);
	if (def.engine === "pit") return exportPit(org, x, p, sti, opts);
	// Звіт попередньої форми (до J0200126) — переформувати
	if (def.engine === "vatdecl" && !x.rows.some((r) => r.code === "R90GB")) throw httpErr(400, "modules.accountingUA.e.vat_old");
	if (def.engine === "vatdecl") return exportVat(org, x, p, sti, opts);
	if (def.statements) return exportFin(org, x, p, sti, opts);
	throw httpErr(400, "modules.accountingUA.e.no_xml");
}

module.exports = { STATUSES, FLOW, DEF, ensure, defs, defOf, isPit, seesPayroll, reveal, docOf, prevOf, periodOf, dueOf, ledgerResult, finRows, finForms, exportFin, compute, list, get, build, vatState, dependents, setStatus, setStan, remove, exportXml };
