"use strict";

/**
 * Спільне для етапів UA2 (податкові профілі, ФОП) і UA4 (ПДВ): таблиці модуля, доступ до організацій, дати.
 *
 *   <prefix>modules_accountingua_profiles     — податковий режим організації з датами (загальна, з ПДВ, єдиний податок 1–4 груп)
 *   <prefix>modules_accountingua_income_book  — книга обліку доходів ФОП: надходження (касовий метод) і повернення
 *   <prefix>modules_accountingua_expense_book — витрати ФОП на загальній системі (п. 177.4 ПКУ)
 *   <prefix>modules_accountingua_vat_invoices — податкові накладні (ПН) і розрахунки коригування (РК): вихідні й вхідні
 *                                               (вхідні — постачальник, зіставлене надходження, vatin.js)
 *   <prefix>modules_accountingua_vat_tdp      — таблиця даних платника ПДВ (коди КВЕД / УКТ ЗЕД / ДКПП)
 * Таблиці створюються при першому зверненні (і SQL у поставці).
 */
const pool = require("../../../config/database/connection_pool");
const config = require("../../../config/config");

const P = config.get("configDatabase").prefix;
const T = {
	pr: `\`${P}modules_accountingua_profiles\``,
	ib: `\`${P}modules_accountingua_income_book\``,
	eb: `\`${P}modules_accountingua_expense_book\``,
	vi: `\`${P}modules_accountingua_vat_invoices\``,
	tdp: `\`${P}modules_accountingua_vat_tdp\``,
	org: `\`${P}organizations\``,
	oid: `\`${P}organizations_identifiers\``,
	cid: `\`${P}clients_identifiers\``,
	idt: `\`${P}clients_identifier_types\``,
	cl: `\`${P}clients\``,
	o: `\`${P}orders\``,
	op: `\`${P}orders_payments\``,
	or: `\`${P}orders_refunds\``,
	rg: `\`${P}tax_register\``,
	tx: `\`${P}tax_taxes\``,
	rt: `\`${P}tax_rates\``,
};
const httpErr = (status, message, vars) => Object.assign(new Error(message), { status, vars });
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => {
	if (!d) return null;
	if (typeof d === "string") return d.slice(0, 10);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** Останній день місяця дати "YYYY-MM-DD" */
const monthEnd = (s) => {
	const [y, m] = s.split("-").map(Number);
	return `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
};
/** Додати місяці до "YYYY-MM-DD" і поставити день (не більше останнього в місяці) */
const monthDay = (s, addMonths, day) => {
	const [y, m] = s.split("-").map(Number);
	const t = new Date(Date.UTC(y, m - 1 + addMonths, 1));
	const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
	return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(Math.min(day, last))}`;
};
const addDays = (s, n) => {
	const d = new Date(s + "T00:00:00Z");
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
};
const today = () => ymd(new Date());

let ready = null;
function ensure() {
	if (!ready)
		ready = (async () => {
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.pr} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  regime VARCHAR(16) NOT NULL COMMENT 'general, general_vat, single_1, single_2, single_3, single_3_vat, single_4, nonprofit(_vat), diia_city(_vat), non_resident(_vat)',
			  date_from DATE NOT NULL,
			  date_to DATE NULL,
			  single_rate DECIMAL(7,3) NULL COMMENT 'Ставка ЄП 1–2 груп, % (рішення місцевої ради)',
			  esv_self TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'ФОП платить ЄСВ за себе',
			  employees SMALLINT UNSIGNED NULL,
			  pn_payers VARCHAR(8) NOT NULL DEFAULT 'order' COMMENT 'ПН платникам: order — на кожне замовлення, monthly — зведена за місяць одному покупцю',
			  pn_nonpayers VARCHAR(8) NOT NULL DEFAULT 'order' COMMENT 'ПН неплатникам: order — на кожне замовлення, daily — зведена за день',
			  vat_cash TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Касовий метод ПДВ (п. 44 підрозд. 2 розд. XX ПКУ): зобов''язання й кредит — за датою оплати',
			  esv_min TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'ФОП на загальній: мінімальний ЄСВ і за місяці без чистого доходу',
			  depreciation TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'ФОП на загальній: амортизація у витратах (п. 177.4.6 ПКУ)',
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org (id_organization, date_from)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ib} (
			  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  date DATE NOT NULL,
			  amount DECIMAL(15,2) NOT NULL COMMENT 'Гривні; повернення — від''ємне',
			  kind VARCHAR(16) NOT NULL DEFAULT 'income' COMMENT 'income, refund, other',
			  source_type VARCHAR(32) NOT NULL DEFAULT 'manual',
			  source_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
			  source_ref VARCHAR(191) NULL COMMENT 'Сталий ключ джерела: рішення людини зберігаються після оновлення книги',
			  description VARCHAR(500) NULL,
			  currency CHAR(3) NOT NULL DEFAULT 'UAH',
			  amount_currency DECIMAL(18,2) NULL COMMENT 'Сума у валюті надходження',
			  rate DECIMAL(18,8) NULL COMMENT 'Курс НБУ на дату надходження',
			  amount_vat DECIMAL(15,2) NOT NULL DEFAULT 0 COMMENT 'ПДВ у сумі: не є доходом платника ПДВ',
			  income_type VARCHAR(12) NOT NULL DEFAULT 'other' COMMENT 'goods, services, mixed, free, payables, other',
			  service_share DECIMAL(9,8) NOT NULL DEFAULT 0 COMMENT 'Частка послуг',
			  rate_kind VARCHAR(16) NOT NULL DEFAULT 'base' COMMENT 'base; підвищена ставка: noncash, forbidden, unregistered',
			  excluded VARCHAR(16) NULL COMMENT 'Не дохід: own, loan, mistaken, agent, supplier, assets, transfer, aid, other',
			  amount_excluded DECIMAL(15,2) NULL COMMENT 'Виключена частина; NULL — уся сума',
			  is_edited TINYINT(1) NOT NULL DEFAULT 0,
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org_date (id_organization, date),
			  KEY idx_source (source_type, source_id)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.eb} (
			  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  date DATE NOT NULL,
			  amount DECIMAL(15,2) NOT NULL COMMENT 'Гривні; зменшення витрат — від''ємне',
			  category VARCHAR(12) NOT NULL DEFAULT 'other' COMMENT 'goods, wages, taxes, other, depreciation',
			  source_type VARCHAR(16) NOT NULL DEFAULT 'manual' COMMENT 'cogs, cogs_back, money, depreciation, manual',
			  source_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
			  source_ref VARCHAR(191) NULL COMMENT 'Сталий ключ джерела',
			  document VARCHAR(255) NULL COMMENT 'Підтвердний документ',
			  description VARCHAR(500) NULL,
			  currency CHAR(3) NOT NULL DEFAULT 'UAH',
			  amount_currency DECIMAL(18,2) NULL,
			  rate DECIMAL(18,8) NULL COMMENT 'Курс НБУ на дату витрат',
			  excluded VARCHAR(16) NULL COMMENT 'Не витрати: stock, personal, no_document, assets, vat, own_tax, loan, transfer, other',
			  amount_excluded DECIMAL(15,2) NULL COMMENT 'Виключена частина; NULL — уся сума',
			  is_edited TINYINT(1) NOT NULL DEFAULT 0,
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_org_date (id_organization, date),
			  KEY idx_source (source_type, source_ref)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.vi} (
			  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind ENUM('pn','rk') NOT NULL DEFAULT 'pn',
			  direction ENUM('out','in') NOT NULL DEFAULT 'out',
			  number VARCHAR(32) NOT NULL DEFAULT '',
			  date DATE NOT NULL,
			  id_parent BIGINT UNSIGNED NULL COMMENT 'РК → ПН',
			  reason_type VARCHAR(2) NOT NULL DEFAULT '' COMMENT 'Тип причини: 02 — неплатнику, 07 — експорт, …',
			  summary_code TINYINT UNSIGNED NULL COMMENT 'Зведена ПН: 1 — п. 198.5, 2 — п. 199.1, 3 — перевищення бази, 4 — ритмічні постачання',
			  not_issued TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Не підлягає наданню покупцю',
			  party_name VARCHAR(255) NOT NULL DEFAULT '',
			  party_ipn VARCHAR(12) NOT NULL DEFAULT '',
			  party_code VARCHAR(10) NOT NULL DEFAULT '' COMMENT 'ЄДРПОУ / РНОКПП',
			  id_client INT UNSIGNED NULL,
			  id_supplier INT UNSIGNED NULL COMMENT 'Вхідні: картка постачальника',
			  id_stock_doc INT UNSIGNED NULL COMMENT 'Вхідні: зіставлене надходження',
			  matched_by VARCHAR(8) NULL COMMENT 'auto, manual',
			  usage_kind VARCHAR(8) NOT NULL DEFAULT 'taxable' COMMENT 'Вхідні, використання: taxable, mixed (ст. 199), exempt, notobj, nonbiz (п. 198.5)',
			  is_edited TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Видані: виправлено вручну — формування з замовлень не змінює',
			  is_fixed TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Вхідні: необоротні активи',
			  source_type VARCHAR(32) NOT NULL DEFAULT 'manual',
			  source_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
			  source_part VARCHAR(8) NOT NULL DEFAULT '' COMMENT 'full, pay (аванс), ship (решта після авансу), ref (повернення); зведені: np (за день), YYYY-MM (за місяць)',
			  source_orders JSON NULL COMMENT 'Зведена ПН: id замовлень, які вона охоплює',
			  first_event VARCHAR(8) NOT NULL DEFAULT '' COMMENT 'payment, shipment',
			  base_20 DECIMAL(15,2) NOT NULL DEFAULT 0, vat_20 DECIMAL(15,2) NOT NULL DEFAULT 0,
			  base_14 DECIMAL(15,2) NOT NULL DEFAULT 0, vat_14 DECIMAL(15,2) NOT NULL DEFAULT 0,
			  base_7 DECIMAL(15,2) NOT NULL DEFAULT 0, vat_7 DECIMAL(15,2) NOT NULL DEFAULT 0,
			  base_0 DECIMAL(15,2) NOT NULL DEFAULT 0,
			  base_exempt DECIMAL(15,2) NOT NULL DEFAULT 0,
			  total DECIMAL(15,2) NOT NULL DEFAULT 0 COMMENT 'Разом з ПДВ',
			  vat DECIMAL(15,2) NOT NULL DEFAULT 0,
			  \`lines\` JSON NULL,
			  status ENUM('draft','ready','sent','registered','blocked','rejected','cancelled') NOT NULL DEFAULT 'draft',
			  buyer_registers TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'РК зі зменшенням платнику: реєструє покупець (п. 192.1 ПКУ)',
			  sent_date DATE NULL COMMENT 'Дата надсилання (РК, що реєструє покупець, — дата надсилання покупцю)',
			  reg_number VARCHAR(32) NULL,
			  reg_date DATE NULL,
			  deadline DATE NULL COMMENT 'Граничний строк реєстрації (п. 201.10 ПКУ)',
			  note VARCHAR(500) NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_source (id_organization, direction, source_type, source_id, source_part),
			  KEY idx_org_date (id_organization, direction, date),
			  KEY idx_status (status, deadline),
			  KEY idx_number (id_organization, kind, number),
			  KEY idx_stock_doc (id_stock_doc),
			  KEY idx_supplier (id_supplier)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.tdp} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  kind VARCHAR(8) NOT NULL COMMENT 'kved, uktzed, dkpp',
			  code VARCHAR(16) NOT NULL,
			  description VARCHAR(500) NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, submitted, accepted, rejected',
			  date_status DATE NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_code (id_organization, kind, code)
			) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
		})().catch((e) => {
			ready = null;
			throw e;
		});
	return ready;
}

/** Організації України, доступні користувачу: [{ id, name, entity_type, edrpou, rnokpp, vat_ipn }] */
async function orgs(req) {
	const a = req && req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (a && !a.length) return [];
	const [rows] = await pool.query(
		`SELECT o.id, o.name_short AS name, o.name_full, o.entity_type,
		        MAX(CASE WHEN t.code = 'edrpou' THEN i.value_normalized END) AS edrpou,
		        MAX(CASE WHEN t.code = 'ipn' THEN i.value_normalized END) AS rnokpp,
		        MAX(CASE WHEN t.code = 'vat_ua' THEN i.value_normalized END) AS vat_ipn
		   FROM ${T.org} o
		   LEFT JOIN ${T.oid} i ON i.id_organization = o.id
		   LEFT JOIN ${T.idt} t ON t.id = i.id_identifier_type
		  WHERE (o.country = 'UA' OR o.country IS NULL) ${a ? "AND o.id IN (?)" : ""}
		  GROUP BY o.id ORDER BY o.name_short`,
		a ? [a] : []
	);
	return rows.map((r) => ({ id: Number(r.id), name: r.name, name_full: r.name_full, entity_type: r.entity_type, edrpou: r.edrpou || "", rnokpp: r.rnokpp || "", vat_ipn: r.vat_ipn || "" }));
}
/** Перевірити доступ до організації; повертає її запис */
async function orgFor(req, id) {
	const list = await orgs(req);
	const o = list.find((x) => x.id === Number(id));
	if (!o) throw httpErr(403, "modules.accountingUA.e.organization");
	return o;
}

module.exports = { pool, P, T, httpErr, isDate, ymd, pad, monthEnd, monthDay, addDays, today, ensure, orgs, orgFor };
