"use strict";

/**
 * Кадри: таблиці, права і спільні функції.
 *   <prefix>hr_employees      — працівник (особа); обліковий запис користувача — необов'язковий. Податковий номер і IBAN зашифровані
 *   <prefix>hr_employments    — трудові відносини з організацією: табельний номер, вид, дати, норма відпустки
 *   <prefix>hr_conditions     — історія умов: посада, відділ, керівник, графік, ставка, оплата; діє останній рядок на дату
 *   <prefix>hr_positions, hr_schedules, hr_staffing — посади, графіки роботи, штатний розпис
 *   <prefix>hr_orders         — накази: чернетка → проведено → скасовано
 *   <prefix>hr_absences       — відпустки, відрядження, лікарняні та інші відсутності
 *   <prefix>hr_timesheets, hr_timesheet_days — затверджені табелі (знімок) і ручні зміни днів
 *   <prefix>hr_payrolls, hr_payroll_lines — розрахунок зарплати за місяць і його рядки (нарахування, утримання, внески)
 *   <prefix>hr_payroll_items  — постійні й разові нарахування та утримання; hr_facts — пільги, стаж та інші факти для розрахунку
 *   <prefix>hr_payroll_history — заробіток до початку обліку, для середньої зарплати; hr_payroll_settings — налаштування організації
 *   <prefix>hr_payouts, hr_payout_lines — відомості на виплату
 *   <prefix>hr_files          — документи працівника, сховище storage/hr (поза public)
 *
 * Права: hr.employees — працівники, накази, табель, відпустки, штатний розпис; hr.private — персональні дані, оплата,
 * медичні документи, лікарняні; hr.payroll — розрахунок і виплата зарплати (без цього права такі поля не передаються на сторінку).
 */
const crypto = require("crypto");
const pool = require("../../config/database/connection_pool");
const config = require("../../config/config");
const secret = require("../../helpers/crypto");
const money = require("../../helpers/money");

const P = config.get("configDatabase").prefix;
const t = (n) => `\`${P}${n}\``;
const T = {
	e: t("hr_employees"), m: t("hr_employments"), c: t("hr_conditions"), pos: t("hr_positions"), sch: t("hr_schedules"), st: t("hr_staffing"), o: t("hr_orders"), a: t("hr_absences"),
	ts: t("hr_timesheets"), pr: t("hr_payrolls"), pl: t("hr_payroll_lines"), it: t("hr_payroll_items"), fc: t("hr_facts"), ph: t("hr_payroll_history"), ps: t("hr_payroll_settings"), po: t("hr_payouts"), ol: t("hr_payout_lines"), td: t("hr_timesheet_days"), f: t("hr_files"), u: t("users"), d: t("company_departments"), org: t("organizations"),
};
const PAGE = "hr.employees";
const PRIVATE = "hr.private";
const PAYROLL = "hr.payroll";
const { D } = money;

const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const ymd = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** Днів у проміжку, обидва кінці включно */
const daysBetween = (a, b) => (a > b ? 0 : Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1);
const monthEnd = (m) => {
	const [y, n] = m.split("-").map(Number);
	return new Date(Date.UTC(y, n, 0)).toISOString().slice(0, 10);
};
const today = () => require("../finance/settlements").today();
const json = (v, def) => {
	if (v === null || v === undefined || v === "") return def;
	if (typeof v === "object") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		return def;
	}
};
const userId = (req) => Number(req && req.user && (req.user.userId || req.user.id)) || null;
const text = (v, max) => String(v == null ? "" : v).trim().slice(0, max) || null;
/** Невід'ємне число з dp знаками; порожнє — null */
function decimal(v, dp, max = "999999999999") {
	const s = String(v == null ? "" : v).replace(/\s/g, "").replace(",", ".");
	if (!s) return null;
	if (!money.isNumeric(s) || D(s).sign() < 0 || D(s).gt(max)) throw httpErr(400, "hr.e.number");
	return D(s).round(dp).toFixed(dp);
}
const fullName = (e) => [e.last_name, e.first_name, e.patronymic].filter(Boolean).join(" ");

/* ═══ Шифрування: iv (12) + tag (16) + текст в одному полі ═══ */
function seal(v) {
	if (!v) return null;
	const x = secret.encrypt(v);
	return Buffer.concat([x.iv, x.tag, x.cipher]);
}
const open = (b) => (b && b.length > 28 ? secret.decrypt(b.subarray(28), b.subarray(0, 12), b.subarray(12, 28)) || "" : "");
/** Відбиток для пошуку однакових номерів без розшифрування */
const print = (v) => (v ? crypto.createHmac("sha256", String(process.env.APP_ENCRYPTION_KEY)).update(String(v)).digest("hex") : null);

/* ═══ Доступ ═══ */
const auth = () => require("../authorization/authorization");
const can = (req, action = "view", page = PAGE) => auth().hasPermission(req, page, action);
const isPrivate = (req) => can(req, "view", PRIVATE);
const allowedOf = (req) => (req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null);
function assertOrg(req, id) {
	const a = allowedOf(req);
	if (!Number(id) || (a && !a.includes(Number(id)))) throw httpErr(403, "hr.e.forbidden");
	return Number(id);
}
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

const PAGES = [
	["hr", null, { en: "Human resources", uk: "Кадри", de: "Personal", es: "Personal", fr: "Personnel", it: "Personale", pl: "Kadry", nl: "Personeel", pt: "Pessoal", ja: "人事", ko: "인사", zh: "人事" }],
	[PAGE, "hr", { en: "Employees, orders, timesheet", uk: "Працівники, накази, табель", de: "Mitarbeiter, Anordnungen, Zeiterfassung", es: "Empleados, órdenes, control horario", fr: "Salariés, ordres, feuille de temps", it: "Dipendenti, ordini, foglio presenze", pl: "Pracownicy, zarządzenia, ewidencja czasu", nl: "Medewerkers, besluiten, urenstaat", pt: "Funcionários, ordens, folha de ponto", ja: "従業員・辞令・勤務表", ko: "직원, 발령, 근무표", zh: "员工、人事令、考勤" }],
	[PRIVATE, "hr", { en: "Personal data and pay", uk: "Персональні дані та оплата праці", de: "Personenbezogene Daten und Vergütung", es: "Datos personales y salario", fr: "Données personnelles et rémunération", it: "Dati personali e retribuzione", pl: "Dane osobowe i wynagrodzenie", nl: "Persoonsgegevens en beloning", pt: "Dados pessoais e remuneração", ja: "個人情報と給与", ko: "개인정보 및 급여", zh: "个人信息与薪酬" }],
	[PAYROLL, "hr", { en: "Payroll", uk: "Зарплата", de: "Lohnabrechnung", es: "Nómina", fr: "Paie", it: "Paghe", pl: "Płace", nl: "Salarisadministratie", pt: "Folha de pagamento", ja: "給与計算", ko: "급여 계산", zh: "工资核算" }],
];
async function pages() {
	const PG = t("users_permissions_pages");
	const [have] = await pool.query(`SELECT id, slug FROM ${PG} WHERE slug IN (?)`, [PAGES.map((p) => p[0])]);
	if (have.length === PAGES.length) return;
	const [langs] = await pool.query(`SELECT id, iso FROM ${t("languages")}`);
	const ids = new Map(have.map((p) => [p.slug, p.id]));
	for (const [i, [slug, parent, names]] of PAGES.entries()) {
		if (ids.has(slug)) continue;
		await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [slug, parent ? ids.get(parent) : null, parent ? i : 966]);
		const [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [slug]);
		ids.set(slug, page.id);
		for (const l of langs) await pool.query(`INSERT IGNORE INTO ${t("users_permissions_pages_lang")} (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, names[l.iso] || names.en]);
		await pool.query(`INSERT IGNORE INTO ${t("users_groups_permissions")} (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
	}
	auth().invalidatePermissions();
}

const ENGINE = (comment) => `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='${comment}'`;
const TABLES = [
	`${T.e} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_user INT UNSIGNED NULL COMMENT 'Обліковий запис, якщо є',
	  last_name VARCHAR(100) NOT NULL,
	  first_name VARCHAR(100) NOT NULL,
	  patronymic VARCHAR(100) NULL,
	  birth_date DATE NULL,
	  gender TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '0 — не вказано, 1 — чоловік, 2 — жінка',
	  citizenship CHAR(2) NULL COMMENT 'ISO 3166-1',
	  tax_id VARBINARY(255) NULL COMMENT 'AES-256-GCM',
	  tax_id_hash CHAR(64) NULL,
	  iban VARBINARY(255) NULL COMMENT 'AES-256-GCM',
	  bank_name VARCHAR(255) NULL,
	  phone VARCHAR(32) NULL,
	  email VARCHAR(255) NULL,
	  address VARCHAR(500) NULL,
	  note VARCHAR(1000) NULL,
	  id_user_add INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_user (id_user),
	  UNIQUE KEY uq_tax_id (tax_id_hash),
	  KEY idx_name (last_name, first_name),
	  CONSTRAINT \`${P}fk_hr_user\` FOREIGN KEY (id_user) REFERENCES ${T.u} (id) ON DELETE SET NULL
	) ${ENGINE("Кадри: працівники")}`,
	`${T.pos} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  name VARCHAR(255) NOT NULL,
	  code VARCHAR(32) NULL COMMENT 'Код за класифікатором професій країни',
	  active TINYINT(1) NOT NULL DEFAULT 1,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_name (name)
	) ${ENGINE("Кадри: посади")}`,
	`${T.sch} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  name VARCHAR(255) NOT NULL,
	  kind VARCHAR(8) NOT NULL DEFAULT 'week' COMMENT 'week — за днями тижня, cycle — змінний цикл',
	  days JSON NOT NULL COMMENT 'Години дня: [[години, з них нічні], …]',
	  cycle_start DATE NULL COMMENT 'Перший день циклу',
	  active TINYINT(1) NOT NULL DEFAULT 1,
	  PRIMARY KEY (id)
	) ${ENGINE("Кадри: графіки роботи")}`,
	`${T.st} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  id_department INT UNSIGNED NULL,
	  id_position INT UNSIGNED NOT NULL,
	  units DECIMAL(6,2) NOT NULL,
	  pay_min DECIMAL(18,2) NULL,
	  pay_max DECIMAL(18,2) NULL,
	  allowance DECIMAL(18,2) NULL COMMENT 'Надбавки на одиницю',
	  date_from DATE NOT NULL,
	  date_to DATE NULL,
	  PRIMARY KEY (id),
	  KEY idx_org (id_organization, date_from)
	) ${ENGINE("Кадри: штатний розпис")}`,
	`${T.m} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  id_employee INT UNSIGNED NOT NULL,
	  number VARCHAR(32) NOT NULL COMMENT 'Табельний номер',
	  kind VARCHAR(12) NOT NULL DEFAULT 'main' COMMENT 'main, external, internal, civil',
	  date_start DATE NOT NULL,
	  date_end DATE NULL COMMENT 'Останній робочий день',
	  term_to DATE NULL COMMENT 'Строковий договір до',
	  probation_to DATE NULL,
	  vacation_days DECIMAL(5,2) NOT NULL DEFAULT 0 COMMENT 'Щорічна відпустка, днів на рік',
	  vacation_opening DECIMAL(6,2) NOT NULL DEFAULT 0 COMMENT 'Залишок відпустки на дату',
	  vacation_opening_date DATE NULL,
	  liable TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Повна матеріальна відповідальність',
	  end_reason VARCHAR(500) NULL,
	  id_order INT UNSIGNED NOT NULL COMMENT 'Наказ про прийняття',
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_number (id_organization, number),
	  KEY idx_employee (id_employee),
	  CONSTRAINT \`${P}fk_hr_employment\` FOREIGN KEY (id_employee) REFERENCES ${T.e} (id)
	) ${ENGINE("Кадри: трудові відносини")}`,
	`${T.c} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_employment INT UNSIGNED NOT NULL,
	  date_from DATE NOT NULL,
	  id_department INT UNSIGNED NULL,
	  id_position INT UNSIGNED NULL,
	  id_manager INT UNSIGNED NULL COMMENT 'Керівник — працівник',
	  id_schedule INT UNSIGNED NULL,
	  rate DECIMAL(4,2) NOT NULL DEFAULT 1 COMMENT 'Частка ставки',
	  pay_kind VARCHAR(8) NOT NULL DEFAULT 'month' COMMENT 'month, hour, piece',
	  pay_amount DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'Оклад за повну ставку або тариф за годину',
	  currency CHAR(3) NOT NULL,
	  id_order INT UNSIGNED NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_employment (id_employment, date_from),
	  KEY idx_order (id_order),
	  CONSTRAINT \`${P}fk_hr_condition\` FOREIGN KEY (id_employment) REFERENCES ${T.m} (id) ON DELETE CASCADE
	) ${ENGINE("Кадри: історія умов праці")}`,
	`${T.o} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  number VARCHAR(64) NULL COMMENT 'Присвоюється під час проведення',
	  date_doc DATE NOT NULL,
	  kind VARCHAR(12) NOT NULL COMMENT 'hire, transfer, pay, vacation, trip, dismissal, other',
	  status VARCHAR(10) NOT NULL DEFAULT 'draft' COMMENT 'draft, posted, cancelled',
	  id_employee INT UNSIGNED NOT NULL,
	  id_employment INT UNSIGNED NULL,
	  date_from DATE NOT NULL,
	  date_to DATE NULL,
	  data JSON NOT NULL,
	  basis VARCHAR(500) NULL COMMENT 'Підстава: заява, договір',
	  id_user INT UNSIGNED NULL,
	  id_user_post INT UNSIGNED NULL,
	  date_post DATETIME NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_org (id_organization, date_doc),
	  KEY idx_employee (id_employee)
	) ${ENGINE("Кадри: накази")}`,
	`${T.a} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  id_employment INT UNSIGNED NOT NULL,
	  type VARCHAR(32) NOT NULL,
	  date_from DATE NOT NULL,
	  date_to DATE NOT NULL,
	  days DECIMAL(6,2) NOT NULL COMMENT 'Днів, що враховуються (без святкових, якщо так вимагає країна)',
	  id_order INT UNSIGNED NULL,
	  doc_number VARCHAR(64) NULL COMMENT 'Номер лікарняного або іншого документа',
	  note VARCHAR(500) NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_employment (id_employment, date_from),
	  KEY idx_org (id_organization, date_from),
	  KEY idx_order (id_order),
	  CONSTRAINT \`${P}fk_hr_absence\` FOREIGN KEY (id_employment) REFERENCES ${T.m} (id) ON DELETE CASCADE
	) ${ENGINE("Кадри: відпустки і відсутності")}`,
	`${T.ts} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  period CHAR(7) NOT NULL COMMENT 'YYYY-MM',
	  data JSON NOT NULL COMMENT 'Знімок затвердженого табеля',
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_period (id_organization, period)
	) ${ENGINE("Кадри: затверджені табелі")}`,
	`${T.td} (
	  id_employment INT UNSIGNED NOT NULL,
	  date DATE NOT NULL,
	  code VARCHAR(32) NOT NULL,
	  hours DECIMAL(4,2) NOT NULL DEFAULT 0,
	  night DECIMAL(4,2) NOT NULL DEFAULT 0,
	  overtime DECIMAL(4,2) NOT NULL DEFAULT 0,
	  id_user INT UNSIGNED NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id_employment, date),
	  CONSTRAINT \`${P}fk_hr_tday\` FOREIGN KEY (id_employment) REFERENCES ${T.m} (id) ON DELETE CASCADE
	) ${ENGINE("Кадри: ручні зміни днів табеля")}`,
	`${T.pr} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  period CHAR(7) NOT NULL COMMENT 'YYYY-MM',
	  status VARCHAR(8) NOT NULL DEFAULT 'draft' COMMENT 'draft, posted',
	  accrued DECIMAL(18,2) NOT NULL DEFAULT 0,
	  deducted DECIMAL(18,2) NOT NULL DEFAULT 0,
	  charged DECIMAL(18,2) NOT NULL DEFAULT 0,
	  reserve_total DECIMAL(18,2) NOT NULL DEFAULT 0 COMMENT 'Забезпечення відпусток на кінець місяця',
	  warnings JSON NULL,
	  id_user INT UNSIGNED NULL,
	  date_post DATETIME NULL,
	  date_add DATETIME NOT NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_period (id_organization, period)
	) ${ENGINE("Зарплата: розрахунки за місяць")}`,
	`${T.pl} (
	  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_payroll INT UNSIGNED NOT NULL,
	  id_employment INT UNSIGNED NOT NULL,
	  side VARCHAR(10) NOT NULL COMMENT 'accrual, deduction, charge, reserve',
	  type VARCHAR(32) NOT NULL,
	  period CHAR(7) NOT NULL COMMENT 'Місяць, за який нараховано',
	  days DECIMAL(6,2) NULL,
	  hours DECIMAL(7,2) NULL,
	  base DECIMAL(18,2) NULL,
	  rate VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'Відсоток або ставка',
	  amount DECIMAL(18,2) NOT NULL,
	  source VARCHAR(8) NOT NULL DEFAULT 'cost' COMMENT 'cost, reserve, fund, other',
	  cost VARCHAR(12) NOT NULL DEFAULT 'admin' COMMENT 'Група витрат',
	  id_department INT UNSIGNED NULL,
	  id_absence INT UNSIGNED NULL,
	  note VARCHAR(500) NULL COMMENT 'Формула',
	  PRIMARY KEY (id),
	  KEY idx_payroll (id_payroll),
	  KEY idx_employment (id_employment, period),
	  KEY idx_absence (id_absence),
	  CONSTRAINT \`${P}fk_hr_pline\` FOREIGN KEY (id_payroll) REFERENCES ${T.pr} (id) ON DELETE CASCADE
	) ${ENGINE("Зарплата: рядки розрахунку")}`,
	`${T.it} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  id_employment INT UNSIGNED NOT NULL,
	  type VARCHAR(16) NOT NULL,
	  mode VARCHAR(8) NOT NULL DEFAULT 'fixed' COMMENT 'fixed, percent',
	  amount DECIMAL(18,2) NOT NULL,
	  once TINYINT(1) NOT NULL DEFAULT 1,
	  date_from CHAR(7) NOT NULL COMMENT 'Місяць або початок',
	  date_to CHAR(7) NULL,
	  payee VARCHAR(255) NULL COMMENT 'Отримувач утримання',
	  note VARCHAR(500) NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_org (id_organization, date_from),
	  CONSTRAINT \`${P}fk_hr_pitem\` FOREIGN KEY (id_employment) REFERENCES ${T.m} (id) ON DELETE CASCADE
	) ${ENGINE("Зарплата: постійні й разові нарахування та утримання")}`,
	`${T.fc} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_employee INT UNSIGNED NOT NULL,
	  code VARCHAR(32) NOT NULL COMMENT 'Факт пакета країни: пільга, стаж',
	  value VARCHAR(32) NULL,
	  date_from DATE NOT NULL,
	  date_to DATE NULL,
	  document VARCHAR(255) NULL,
	  PRIMARY KEY (id),
	  KEY idx_employee (id_employee),
	  CONSTRAINT \`${P}fk_hr_fact\` FOREIGN KEY (id_employee) REFERENCES ${T.e} (id) ON DELETE CASCADE
	) ${ENGINE("Зарплата: пільги і стаж працівників")}`,
	`${T.ph} (
	  id_employment INT UNSIGNED NOT NULL,
	  period CHAR(7) NOT NULL,
	  amount DECIMAL(18,2) NOT NULL COMMENT 'Заробіток без лікарняних',
	  sick DECIMAL(18,2) NOT NULL DEFAULT 0,
	  days_excluded SMALLINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Дні, що не входять у розрахунок середньої',
	  PRIMARY KEY (id_employment, period),
	  CONSTRAINT \`${P}fk_hr_phist\` FOREIGN KEY (id_employment) REFERENCES ${T.m} (id) ON DELETE CASCADE
	) ${ENGINE("Зарплата: заробіток до початку обліку")}`,
	`${T.ps} (
	  id_organization INT UNSIGNED NOT NULL,
	  data JSON NOT NULL,
	  id_user INT UNSIGNED NULL,
	  date_edit DATETIME NOT NULL,
	  PRIMARY KEY (id_organization)
	) ${ENGINE("Зарплата: налаштування організацій")}`,
	`${T.po} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_organization INT UNSIGNED NOT NULL,
	  period CHAR(7) NOT NULL,
	  kind VARCHAR(8) NOT NULL COMMENT 'advance, final, deposit',
	  date DATE NOT NULL,
	  status VARCHAR(8) NOT NULL DEFAULT 'draft' COMMENT 'draft, paid',
	  id_account INT UNSIGNED NULL COMMENT 'Каса або рахунок',
	  id_operation INT UNSIGNED NULL COMMENT 'Операція з грошима',
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_org (id_organization, period)
	) ${ENGINE("Зарплата: відомості на виплату")}`,
	`${T.ol} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_payout INT UNSIGNED NOT NULL,
	  id_employment INT UNSIGNED NOT NULL,
	  amount DECIMAL(18,2) NOT NULL,
	  deposited TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Не отримано, депоновано',
	  PRIMARY KEY (id),
	  UNIQUE KEY uq_line (id_payout, id_employment),
	  KEY idx_employment (id_employment),
	  CONSTRAINT \`${P}fk_hr_oline\` FOREIGN KEY (id_payout) REFERENCES ${T.po} (id) ON DELETE CASCADE
	) ${ENGINE("Зарплата: рядки відомостей")}`,
	`${T.f} (
	  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
	  id_employee INT UNSIGNED NOT NULL,
	  category VARCHAR(12) NOT NULL DEFAULT 'other' COMMENT 'contract, identity, education, medical, other',
	  file VARCHAR(64) NOT NULL,
	  original_name VARCHAR(255) NOT NULL,
	  size INT UNSIGNED NOT NULL DEFAULT 0,
	  note VARCHAR(500) NULL,
	  id_user INT UNSIGNED NULL,
	  date_add DATETIME NOT NULL,
	  PRIMARY KEY (id),
	  KEY idx_employee (id_employee),
	  CONSTRAINT \`${P}fk_hr_file\` FOREIGN KEY (id_employee) REFERENCES ${T.e} (id) ON DELETE CASCADE
	) ${ENGINE("Кадри: документи працівників")}`,
];
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			for (const x of TABLES) await pool.query(`CREATE TABLE IF NOT EXISTS ${x}`);
			await pages();
			// Нумерація наказів: формат змінюється в Облік → Періоди → Нумерація
			await require("../accounting/periods").ready();
			await pool.query(`INSERT IGNORE INTO ${t("numbering_sequences")} (code, id_organization, name, format, reset_period, active, date_add, date_edit) VALUES ('hr_order', 0, 'HR orders', '{N}', 'year', 1, NOW(), NOW())`);
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

module.exports = { pool, P, T, D, PAGE, PRIVATE, PAYROLL, httpErr, isDate, ymd, addDays, daysBetween, monthEnd, today, json, userId, text, decimal, fullName, seal, open, print, can, isPrivate, allowedOf, assertOrg, tx, ready };
