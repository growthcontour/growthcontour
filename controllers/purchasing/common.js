"use strict";

/**
 * Закупівлі: спільне для заявок (requisitions.js), запитів цін (rfq.js), розбіжностей приймання (discrepancies.js), рахунків
 * постачальників (bills.js) і рейтингу (rating.js) — права, таблиці, налаштування, товари.
 *
 *   <prefix>purchase_requisitions, _items   — заявки на закупівлю і їхні рядки (товар каталогу або вільний опис)
 *   <prefix>purchase_requisitions_orders    — яку кількість рядка заявки замовлено: замовлення постачальнику або рішення запиту цін
 *   <prefix>purchase_rfq, _items, _suppliers, _quotes — запити цін, учасники, пропозиції
 *   <prefix>purchase_discrepancies          — розбіжності приймання: нестача, надлишок, брак, інша ціна
 *   <prefix>purchase_bills, _payments       — рахунки постачальників і їхні оплати
 *
 * Права: products.requisitions (заявки: view / add / edit / delete) products.rfq (запити цін), finance.bills (рахунки постачальників). Створення замовлень
 * постачальникам, розбіжності й рейтинг — products.stock. Налаштування — finance_settings, ключ "purchasing".
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const money = require("../../helpers/money");
const { D } = money;

const T = {
	r: `\`${P}purchase_requisitions\``, ri: `\`${P}purchase_requisitions_items\``, ro: `\`${P}purchase_requisitions_orders\``,
	q: `\`${P}purchase_rfq\``, qi: `\`${P}purchase_rfq_items\``, qs: `\`${P}purchase_rfq_suppliers\``, qq: `\`${P}purchase_rfq_quotes\``,
	d: `\`${P}purchase_discrepancies\``, b: `\`${P}purchase_bills\``, bp: `\`${P}purchase_bills_payments\``,
	poi: `\`${P}products_purchase_orders_items\``, sd: `\`${P}products_stock_documents\``, si: `\`${P}products_stock_documents_items\``, pay: `\`${P}payment_orders\``, ops: `\`${P}money_operations\``, c: `\`${P}contracts\``,
	po: `\`${P}products_purchase_orders\``, s: `\`${P}products_suppliers\``, pts: `\`${P}products_to_suppliers\``, p: `\`${P}products\``, v: `\`${P}products_variants\``, pd: `\`${P}products_description\``,
	w: `\`${P}products_warehouses\``, dep: `\`${P}company_departments\``, u: `\`${P}users\``, org: `\`${P}organizations\``, it: `\`${P}money_cashflow_items\``, set: `\`${P}finance_settings\``,
};
const httpErr = (status, message, vars, extra) => Object.assign(new Error(message), { status, vars }, extra || {});
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
const isCur = (c) => /^[A-Z]{3}$/.test(String(c || ""));
const ymd = (v) => (v ? String(v instanceof Date ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString() : v).slice(0, 10) : null);
const text = (v, n) => String(v === null || v === undefined ? "" : v).trim().slice(0, n) || null;
const me = (req) => Number(req.user.userId || req.user.id);
const today = () => require("../finance/settlements").today();
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const str = (v) => (v === null || v === undefined ? null : D(v).toString());

/** Невід'ємне число з форми → Dec; порожнє — null */
function number(v, message = "purchasing.e.number", { positive = false, dp = 4 } = {}) {
	const s = String(v === null || v === undefined ? "" : v).replace(/\s/g, "").replace(",", ".");
	if (!s) return null;
	if (!money.isNumeric(s)) throw httpErr(400, message);
	const n = D(s).round(dp);
	if (n.sign() < 0 || (positive && n.isZero()) || n.gt("99999999999")) throw httpErr(400, message);
	return n;
}
function assertOrg(req, id) {
	const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations.map(Number) : null;
	if (a && !a.includes(Number(id))) throw httpErr(403, "purchasing.e.forbidden");
}
function orgClause(req, col) {
	const a = req.user && Array.isArray(req.user.organizations) ? req.user.organizations : null;
	if (!a) return { sql: "", params: [] };
	return a.length ? { sql: ` AND ${col} IN (?)`, params: [a] } : { sql: " AND 1 = 0", params: [] };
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

/* ═══ Права і таблиці ═══ */
const PAGES = [
	{ slug: "products.requisitions", sort: 60, names: { en: "Purchase requisitions", uk: "Заявки на закупівлю", de: "Bestellanforderungen", es: "Solicitudes de compra", fr: "Demandes d'achat", it: "Richieste di acquisto", pl: "Zapotrzebowania zakupu", nl: "Inkoopaanvragen", pt: "Requisições de compra", ja: "購買依頼", ko: "구매 요청", zh: "采购申请" } },
	{ slug: "products.rfq", sort: 61, names: { en: "Requests for quotation", uk: "Запити цін", de: "Preisanfragen", es: "Solicitudes de cotización", fr: "Demandes de prix", it: "Richieste di offerta", pl: "Zapytania ofertowe", nl: "Prijsaanvragen", pt: "Pedidos de cotação", ja: "見積依頼", ko: "견적 요청", zh: "询价单" } },
	{ slug: "finance.bills", parent: "finance", sort: 6, names: { en: "Supplier invoices", uk: "Рахунки постачальників", de: "Lieferantenrechnungen", es: "Facturas de proveedores", fr: "Factures fournisseurs", it: "Fatture fornitori", pl: "Faktury dostawców", nl: "Leveranciersfacturen", pt: "Faturas de fornecedores", ja: "仕入先請求書", ko: "공급업체 청구서", zh: "供应商账单" } },
];
async function ensurePages() {
	const PG = `\`${P}users_permissions_pages\``;
	let created = false;
	for (const p of PAGES) {
		const [[have]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
		if (have) continue;
		const [[parent]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.parent || "products"]);
		await pool.query(`INSERT IGNORE INTO ${PG} (slug, parent_id, sort_order) VALUES (?, ?, ?)`, [p.slug, parent ? parent.id : null, p.sort]);
		const [[page]] = await pool.query(`SELECT id FROM ${PG} WHERE slug = ?`, [p.slug]);
		if (!page) continue;
		const [langs] = await pool.query(`SELECT id, iso FROM \`${P}languages\``);
		for (const l of langs) await pool.query(`INSERT IGNORE INTO \`${P}users_permissions_pages_lang\` (id_page, id_lang, name) VALUES (?, ?, ?)`, [page.id, l.id, p.names[l.iso] || p.names.en]);
		await pool.query(`INSERT IGNORE INTO \`${P}users_groups_permissions\` (id_group, id_page, can_view, can_add, can_edit, can_delete) VALUES (1, ?, 1, 1, 1, 1)`, [page.id]);
		created = true;
	}
	if (created)
		try {
			require("../authorization/authorization").invalidatePermissions();
		} catch (e) {}
}
const OPT = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci";
let schema = null;
function ready() {
	if (!schema)
		schema = (async () => {
			await require("../finance/calendar").ready();
			await require("../finance/payments").ready();
			await require("../catalog/products/purchase-orders").ensureSchema();
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.r} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  number VARCHAR(32) NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, approved, closed, cancelled',
			  version INT UNSIGNED NOT NULL DEFAULT 1,
			  id_department INT UNSIGNED NULL,
			  id_warehouse INT UNSIGNED NULL COMMENT 'Куди потрібен товар',
			  id_cashflow_item INT UNSIGNED NULL COMMENT 'Стаття бюджету',
			  need_date DATE NOT NULL,
			  currency CHAR(3) NOT NULL,
			  total DECIMAL(18,4) NOT NULL DEFAULT 0 COMMENT 'Орієнтовна сума',
			  purpose VARCHAR(1000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_approved DATETIME NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_number (number),
			  KEY idx_list (id_organization, status, need_date),
			  KEY idx_budget (id_organization, id_cashflow_item, need_date)
			) ${OPT} COMMENT='Заявки на закупівлю'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ri} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_requisition INT UNSIGNED NOT NULL,
			  id_product INT UNSIGNED NULL COMMENT 'NULL — послуга або товар поза каталогом',
			  id_variant INT UNSIGNED NOT NULL DEFAULT 0,
			  name VARCHAR(255) NOT NULL,
			  unit VARCHAR(32) NULL,
			  qty DECIMAL(15,3) NOT NULL COMMENT 'у базовій одиниці товару',
			  price DECIMAL(18,4) NULL COMMENT 'Орієнтовна ціна',
			  id_supplier INT UNSIGNED NULL COMMENT 'Бажаний постачальник',
			  note VARCHAR(500) NULL,
			  PRIMARY KEY (id),
			  KEY idx_requisition (id_requisition),
			  KEY idx_product (id_product, id_variant),
			  CONSTRAINT \`${P}fk_preqi_req\` FOREIGN KEY (id_requisition) REFERENCES ${T.r} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Рядки заявок на закупівлю'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.q} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  number VARCHAR(32) NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, sent, awarded, cancelled',
			  version INT UNSIGNED NOT NULL DEFAULT 1,
			  id_warehouse INT UNSIGNED NULL,
			  currency CHAR(3) NOT NULL COMMENT 'Валюта порівняння',
			  with_vat TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 — порівнювати ціни з ПДВ (ПДВ входить у собівартість)',
			  deadline DATE NULL COMMENT 'Пропозиції приймаються до',
			  need_date DATE NULL,
			  comment VARCHAR(2000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_awarded DATETIME NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_number (number),
			  KEY idx_list (id_organization, status)
			) ${OPT} COMMENT='Запити цін'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.qi} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_rfq INT UNSIGNED NOT NULL,
			  id_requisition_item INT UNSIGNED NULL,
			  id_product INT UNSIGNED NULL,
			  id_variant INT UNSIGNED NOT NULL DEFAULT 0,
			  name VARCHAR(255) NOT NULL,
			  unit VARCHAR(32) NULL,
			  qty DECIMAL(15,3) NOT NULL,
			  note VARCHAR(500) NULL,
			  PRIMARY KEY (id),
			  KEY idx_rfq (id_rfq),
			  KEY idx_requisition_item (id_requisition_item),
			  CONSTRAINT \`${P}fk_rfqi_rfq\` FOREIGN KEY (id_rfq) REFERENCES ${T.q} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Рядки запитів цін'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.qs} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_rfq INT UNSIGNED NOT NULL,
			  id_supplier INT UNSIGNED NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'invited' COMMENT 'invited, quoted, declined',
			  currency CHAR(3) NOT NULL,
			  vat_rate DECIMAL(5,2) NOT NULL DEFAULT 0 COMMENT 'Ставка ПДВ постачальника, %',
			  prices_with_vat TINYINT(1) NOT NULL DEFAULT 0,
			  delivery_cost DECIMAL(18,4) NULL COMMENT 'Доставка, у валюті пропозиції',
			  delivery_days SMALLINT UNSIGNED NULL,
			  payment_days SMALLINT UNSIGNED NULL,
			  prepay_percent DECIMAL(5,2) NULL,
			  valid_until DATE NULL,
			  document VARCHAR(128) NULL COMMENT 'Номер пропозиції постачальника',
			  note VARCHAR(1000) NULL,
			  date_sent DATETIME NULL,
			  date_quoted DATETIME NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_supplier (id_rfq, id_supplier),
			  CONSTRAINT \`${P}fk_rfqs_rfq\` FOREIGN KEY (id_rfq) REFERENCES ${T.q} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Учасники запитів цін і умови їхніх пропозицій'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.qq} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_rfq_supplier INT UNSIGNED NOT NULL,
			  id_item INT UNSIGNED NOT NULL,
			  price DECIMAL(18,4) NOT NULL,
			  qty_available DECIMAL(15,3) NULL COMMENT 'NULL — уся кількість',
			  qty_awarded DECIMAL(15,3) NULL COMMENT 'Рішення',
			  note VARCHAR(255) NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_quote (id_rfq_supplier, id_item),
			  KEY idx_item (id_item),
			  CONSTRAINT \`${P}fk_rfqq_sup\` FOREIGN KEY (id_rfq_supplier) REFERENCES ${T.qs} (id) ON DELETE CASCADE,
			  CONSTRAINT \`${P}fk_rfqq_item\` FOREIGN KEY (id_item) REFERENCES ${T.qi} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Ціни пропозицій'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.ro} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_item INT UNSIGNED NOT NULL COMMENT 'purchase_requisitions_items',
			  id_po INT UNSIGNED NULL COMMENT 'NULL — рядок без товару каталогу, рішення запиту цін',
			  id_rfq INT UNSIGNED NULL,
			  id_supplier INT UNSIGNED NULL,
			  qty DECIMAL(15,3) NOT NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_item (id_item),
			  KEY idx_po (id_po),
			  KEY idx_rfq (id_rfq),
			  CONSTRAINT \`${P}fk_preqo_item\` FOREIGN KEY (id_item) REFERENCES ${T.ri} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Замовлена кількість рядків заявок'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.d} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_po INT UNSIGNED NOT NULL,
			  id_po_item INT UNSIGNED NOT NULL,
			  id_document INT UNSIGNED NULL COMMENT 'Документ надходження; NULL — без надходження',
			  kind VARCHAR(8) NOT NULL COMMENT 'short — нестача, over — надлишок, quality — брак, price — інша ціна',
			  qty DECIMAL(15,3) NOT NULL COMMENT 'у базовій одиниці',
			  price_order DECIMAL(15,4) NULL,
			  price_fact DECIMAL(15,4) NULL,
			  reason VARCHAR(16) NULL COMMENT 'Брак: damaged, wrong, expired, defect, other',
			  note VARCHAR(500) NULL,
			  resolution VARCHAR(12) NULL COMMENT 'replace, credit, accept, claim; NULL — не вирішено',
			  resolution_note VARCHAR(500) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_resolved DATETIME NULL,
			  PRIMARY KEY (id),
			  KEY idx_po (id_po),
			  KEY idx_open (resolution, date_add)
			) ${OPT} COMMENT='Розбіжності приймання товару'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.b} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_organization INT UNSIGNED NOT NULL,
			  id_supplier INT UNSIGNED NOT NULL,
			  id_po INT UNSIGNED NULL COMMENT 'Замовлення постачальнику',
			  id_requisition INT UNSIGNED NULL COMMENT 'Заявка (послуги без замовлення)',
			  id_contract INT UNSIGNED NULL,
			  id_cashflow_item INT UNSIGNED NULL,
			  number VARCHAR(64) NOT NULL COMMENT 'Номер рахунку постачальника',
			  date_doc DATE NOT NULL,
			  due_date DATE NULL,
			  currency CHAR(3) NOT NULL,
			  net DECIMAL(18,4) NOT NULL,
			  vat DECIMAL(18,4) NOT NULL DEFAULT 0,
			  total DECIMAL(18,4) NOT NULL,
			  status VARCHAR(12) NOT NULL DEFAULT 'draft' COMMENT 'draft, approved, cancelled',
			  version INT UNSIGNED NOT NULL DEFAULT 1,
			  purpose VARCHAR(500) NULL,
			  note VARCHAR(1000) NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  date_edit DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  KEY idx_supplier (id_supplier, number),
			  KEY idx_list (id_organization, status, due_date),
			  KEY idx_po (id_po),
			  KEY idx_requisition (id_requisition)
			) ${OPT} COMMENT='Рахунки постачальників'`);
			await pool.query(`CREATE TABLE IF NOT EXISTS ${T.bp} (
			  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
			  id_bill INT UNSIGNED NOT NULL,
			  id_payment_order BIGINT UNSIGNED NULL,
			  id_operation BIGINT UNSIGNED NULL,
			  amount DECIMAL(18,4) NOT NULL,
			  id_user INT UNSIGNED NULL,
			  date_add DATETIME NOT NULL,
			  PRIMARY KEY (id),
			  UNIQUE KEY uq_order (id_bill, id_payment_order),
			  UNIQUE KEY uq_operation (id_bill, id_operation),
			  KEY idx_order (id_payment_order),
			  KEY idx_operation (id_operation),
			  CONSTRAINT \`${P}fk_pbillp_bill\` FOREIGN KEY (id_bill) REFERENCES ${T.b} (id) ON DELETE CASCADE
			) ${OPT} COMMENT='Оплати рахунків постачальників'`);
			await ensurePages();
		})().catch((e) => {
			schema = null;
			throw e;
		});
	return schema;
}

/* ═══ Налаштування ═══ */
const MODES = ["off", "warn", "block"];
async function getSettings() {
	const [[r]] = await pool.query(`SELECT value FROM ${T.set} WHERE setting_key = 'purchasing'`);
	const v = r ? (typeof r.value === "string" ? JSON.parse(r.value) : r.value) || {} : {};
	const n = (x, d, max) => (Number.isFinite(Number(x)) && x !== null && x !== "" && Number(x) >= 0 && Number(x) <= max ? Number(x) : d);
	const w = v.weights || {};
	return {
		budget_check: MODES.includes(v.budget_check) ? v.budget_check : "warn",
		bill_check: MODES.includes(v.bill_check) ? v.bill_check : "warn",
		tolerance: n(v.tolerance, 0, 100),
		weights: { time: n(w.time, 40, 100), quality: n(w.quality, 30, 100), price: n(w.price, 20, 100), complete: n(w.complete, 10, 100) },
	};
}
async function saveSettings(req, b) {
	const v = await getSettings();
	for (const k of ["budget_check", "bill_check"]) if (MODES.includes(b[k])) v[k] = b[k];
	if (b.tolerance !== undefined && b.tolerance !== null) {
		const t = number(b.tolerance, "purchasing.e.percent", { dp: 2 }) || D(0);
		if (t.gt(100)) throw httpErr(400, "purchasing.e.percent");
		v.tolerance = Number(t.toString());
	}
	if (b.weights) {
		for (const k of Object.keys(v.weights)) if (b.weights[k] !== undefined) v.weights[k] = Math.max(0, Math.min(100, Math.round(Number(b.weights[k]) || 0)));
		if (!Object.values(v.weights).some((x) => x > 0)) throw httpErr(400, "purchasing.e.weights");
	}
	await pool.query(`INSERT INTO ${T.set} (setting_key, value, id_user, date_edit) VALUES ('purchasing', ?, ?, NOW()) ON DUPLICATE KEY UPDATE value = VALUES(value), id_user = VALUES(id_user), date_edit = NOW()`, [JSON.stringify(v), me(req)]);
	return v;
}

/* ═══ Товари ═══ */
const nameSql = `COALESCE((SELECT NULLIF(d.name, '') FROM ${T.pd} d WHERE d.id_product = p.id AND d.id_lang = ?), (SELECT d2.name FROM ${T.pd} d2 WHERE d2.id_product = p.id ORDER BY d2.id_lang LIMIT 1), p.sku)`;
/** Пошук товару для рядка: варіанти — окремими рядками, з ціною основного постачальника */
async function products(q, idLang) {
	const s = String(q || "").trim().slice(0, 100);
	if (s.length < 2) return [];
	const like = "%" + s.replace(/[\\%_]/g, "\\$&") + "%";
	const [rows] = await pool.query(
		`SELECT p.id, COALESCE(v.id, 0) AS id_variant, COALESCE(v.sku, p.sku) AS sku, ${nameSql} AS name
		   FROM ${T.p} p LEFT JOIN ${T.v} v ON v.id_product = p.id
		  WHERE p.deleted_at IS NULL AND (p.sku LIKE ? OR v.sku LIKE ? OR EXISTS (SELECT 1 FROM ${T.pd} d3 WHERE d3.id_product = p.id AND d3.name LIKE ?))
		  ORDER BY p.id DESC, v.id LIMIT 30`,
		[idLang, like, like, like]
	);
	if (!rows.length) return [];
	const ids = [...new Set(rows.map((r) => Number(r.id)))];
	const [prices] = await pool.query(`SELECT ts.id_product, ts.id_variant, ts.id_supplier, ts.supplier_price, ts.currency FROM ${T.pts} ts JOIN ${T.s} s ON s.id = ts.id_supplier AND s.deleted_at IS NULL AND s.status = 1 WHERE ts.id_product IN (?) ORDER BY ts.is_default DESC, ts.id_supplier`, [ids]);
	const units = await require("../catalog/products/units").forProducts(ids, idLang);
	const labels = await require("../catalog/products/purchase-orders").variantLabels(rows.filter((r) => Number(r.id_variant)).map((r) => r.id_variant), idLang);
	return rows.map((r) => {
		const id = Number(r.id);
		const idV = Number(r.id_variant);
		const own = prices.filter((x) => Number(x.id_product) === id);
		const best = own.find((x) => Number(x.id_variant) === idV) || own.find((x) => !Number(x.id_variant)) || null;
		const u = units.get(id);
		return { id, id_variant: idV, sku: r.sku || "", name: [r.name || `#${id}`, idV ? labels.get(idV) || r.sku : null].filter(Boolean).join(" — ").slice(0, 255), unit: u && u.base ? u.base.symbol : "", id_supplier: best ? Number(best.id_supplier) : null, price: best ? str(best.supplier_price) : null, currency: best ? best.currency || null : null };
	});
}
/** Рядки форми → перевірені рядки: товар існує, назва й кількість є */
async function cleanLines(list, { price = true } = {}) {
	const rows = (Array.isArray(list) ? list : []).slice(0, 500);
	if (!rows.length) throw httpErr(400, "purchasing.e.lines");
	const out = rows.map((l) => {
		const name = text(l.name, 255);
		const qty = number(l.qty, "purchasing.e.qty", { positive: true, dp: 3 });
		if (!name || !qty) throw httpErr(400, name ? "purchasing.e.qty" : "purchasing.e.name");
		const p = price ? number(l.price, "purchasing.e.price") : null;
		return { id: Number(l.id) || null, id_product: Number(l.id_product) || null, id_variant: Number(l.id_product) ? Number(l.id_variant) || 0 : 0, name, unit: text(l.unit, 32), qty, price: p, id_supplier: Number(l.id_supplier) || null, note: text(l.note, 500) };
	});
	const ids = [...new Set(out.map((l) => l.id_product).filter(Boolean))];
	if (ids.length) {
		const [have] = await pool.query(`SELECT id FROM ${T.p} WHERE id IN (?) AND deleted_at IS NULL`, [ids]);
		if (have.length !== ids.length) throw httpErr(400, "purchasing.e.product");
	}
	return out;
}

/**
 * Рядки з товарами → чернетки замовлень постачальникам: постачальник × валюта. Однакові товари складаються, ціна — середня зважена.
 * lines: [{ id_product, id_variant, qty (Dec), price (Dec | null), currency, id_supplier, expected, links: [{ id_item, qty }] }]
 * afterEach(id_po, lines) — записати зв'язки. → [id_po]
 */
async function createOrders(req, { id_warehouse, comment, id_rfq = null }, lines) {
	const po = require("../catalog/products/purchase-orders");
	const created = [];
	for (const g of groupOrders(lines)) {
		const r = await po.save(null, { header: { id_supplier: g.id_supplier, id_warehouse, currency: g.currency, expected_date: g.expected, comment }, items: g.items }, { idUser: me(req), cost: true });
		created.push(Number(r.id));
		if (g.links.length) await pool.query(`INSERT INTO ${T.ro} (id_item, id_po, id_rfq, id_supplier, qty, date_add) VALUES ?`, [g.links.map((l) => [l.id_item, r.id, id_rfq, g.id_supplier, D(l.qty).toFixed(3), new Date()])]);
	}
	return created;
}
function groupOrders(lines) {
	const groups = new Map();
	for (const l of lines) {
		const k = `${l.id_supplier}:${l.currency}`;
		if (!groups.has(k)) groups.set(k, { id_supplier: l.id_supplier, currency: l.currency, expected: null, items: new Map(), links: [] });
		const g = groups.get(k);
		if (l.expected && (!g.expected || l.expected > g.expected)) g.expected = l.expected;
		const key = `${l.id_product}:${l.id_variant}`;
		const it = g.items.get(key) || { id_product: l.id_product, id_variant: l.id_variant, qty: D(0), sum: D(0), priced: true };
		it.qty = it.qty.plus(l.qty);
		if (l.price === null || l.price === undefined) it.priced = false;
		else it.sum = it.sum.plus(D(l.qty).times(l.price));
		g.items.set(key, it);
		g.links.push(...(l.links || []));
	}
	return [...groups.values()].map((g) => ({ ...g, items: [...g.items.values()].map((it) => ({ id_product: it.id_product, id_variant: it.id_variant, qty: it.qty.toString(), price: it.priced ? it.sum.div(it.qty, 4).toString() : null, id_unit: null })) }));
}
/** Організація складу: замовлення йде на склад тієї самої організації (склад без організації — спільний) */
async function checkWarehouse(id, idOrg, req) {
	if (!id) return null;
	require("../authorization/access-scope").assert(req, "warehouses", id);
	const [[w]] = await pool.query(`SELECT id, id_organization FROM ${T.w} WHERE id = ? AND deleted_at IS NULL`, [Number(id)]);
	if (!w || (w.id_organization && Number(w.id_organization) !== Number(idOrg))) throw httpErr(400, "purchasing.e.warehouse");
	return Number(w.id);
}

module.exports = { pool, P, T, D, money, httpErr, isDate, isCur, ymd, text, me, today, addDays, str, number, assertOrg, orgClause, tx, ready, MODES, getSettings, saveSettings, products, cleanLines, createOrders, groupOrders, checkWarehouse };
