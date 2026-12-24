"use strict";

/**
 * Факт для бюджетів (budgets.js) по місяцях року. Ключ рядка — "розділ|посилання", ті самі, що в рядках бюджету:
 *   cashflow  — in|стаття, out|стаття: операції з грошима у валюті бюджету, без переміщень;
 *   pl        — revenue|, cogs|, fees|, expense|стаття, income|, depreciation|, interest|, taxes| — з управлінського P&L;
 *   sales     — sales|категорія, бренд, менеджер, канал або сайт: виручка позицій без податку й повернень, кількість;
 *   purchases — purchase|постачальник або категорія: проведені надходження мінус повернення постачальнику, кількість;
 *   payroll   — accrual|відділ, charge|відділ: проведені розрахунки зарплати; headcount|відділ — працівників з нарахуванням;
 *   capex     — asset|вид або відділ: вартість введених в експлуатацію необоротних активів і модернізацій.
 *
 * q: { kind, dim, orgs: [id], year, currency, id_department, id_project, external } → { map: Map(ключ → { a: [12 Dec], q: [12 число] }), warn }
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const money = require("../../helpers/money");
const { D } = money;

const zero = () => Array.from({ length: 12 }, () => D(0));
const zeroQ = () => Array(12).fill(0);
const ref = (v) => (v === null || v === undefined || v === "" || v === 0 || v === "0" ? "" : String(v));

function box() {
	const map = new Map();
	return {
		map,
		add(section, r, month, amount, qty) {
			const k = `${section}|${ref(r)}`;
			if (!map.has(k)) map.set(k, { a: zero(), q: zeroQ() });
			const x = map.get(k);
			if (amount) x.a[month - 1] = x.a[month - 1].plus(amount);
			if (qty) x.q[month - 1] += Number(qty);
		},
	};
}
/** Перерахунок у валюту бюджету; курсу немає — рядок пропускається і рахується в попередженні */
async function convert(amount, from, to, date, warn) {
	if (!from || from === to) return D(amount);
	try {
		return (await require("./rates").convert(amount, from, to, date)).amount;
	} catch (e) {
		if (!e.status) throw e;
		warn.no_rate++;
		return null;
	}
}
const endOf = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

async function cashflow(q, b) {
	const where = ["o.status = 'posted'", "o.type IN ('receipt', 'payment', 'fee')", "o.currency = ?", "o.op_date >= ?", "o.op_date < ?", "o.id_organization IN (?)", "COALESCE(i.code, '') <> 'transfer'"];
	const params = [q.currency, `${q.year}-01-01`, `${q.year + 1}-01-01`, q.orgs];
	// Відділ: працівника операції або заявки, за рахунком якої оплачено
	if (q.id_department) {
		where.push(`(EXISTS (SELECT 1 FROM \`${P}users\` u WHERE u.id = o.id_employee AND u.id_department = ?) OR EXISTS (SELECT 1 FROM \`${P}purchase_bills_payments\` bp JOIN \`${P}purchase_bills\` pb ON pb.id = bp.id_bill JOIN \`${P}purchase_requisitions\` pr ON pr.id = pb.id_requisition LEFT JOIN \`${P}payment_orders\` po ON po.id = bp.id_payment_order WHERE COALESCE(bp.id_operation, po.id_operation) = o.id AND pr.id_department = ?))`);
		params.push(q.id_department, q.id_department);
	}
	if (q.id_project) {
		where.push(`((o.entity = 'project' AND o.id_entity = ?) OR EXISTS (SELECT 1 FROM \`${P}projects\` p WHERE p.id = ? AND p.id_deal IS NOT NULL AND ((o.entity = 'deal' AND o.id_entity = p.id_deal) OR o.id_contract IN (SELECT c.id FROM \`${P}contracts\` c WHERE c.id_deal = p.id_deal))))`);
		params.push(q.id_project, q.id_project);
	}
	if (q.external) {
		const own = await require("./pl").ownParties();
		if (own.clients.size) (where.push("(o.id_client IS NULL OR o.id_client NOT IN (?))"), params.push([...own.clients]));
		if (own.suppliers.size) (where.push("(o.id_supplier IS NULL OR o.id_supplier NOT IN (?))"), params.push([...own.suppliers]));
	}
	const [rows] = await pool.query(
		`SELECT o.id_cashflow_item AS item, IF(o.type = 'receipt', 'in', 'out') AS section, MONTH(o.op_date) AS m, SUM(o.amount) AS amount
		   FROM \`${P}money_operations\` o LEFT JOIN \`${P}money_cashflow_items\` i ON i.id = o.id_cashflow_item WHERE ${where.join(" AND ")} GROUP BY o.id_cashflow_item, section, MONTH(o.op_date)`,
		params
	);
	for (const r of rows) b.add(r.section, r.item, Number(r.m), r.amount);
}

async function pl(q, b, warn) {
	const req = { user: { organizations: q.orgs } };
	const r = await require("./pl").collect(req, { from: `${q.year}-01-01`, to: `${q.year}-12-31`, idOrg: null, external: q.external });
	const SECTION = { sales: ["revenue", 1], direct: ["revenue", 1], returns: ["revenue", -1], cogs: ["cogs", 1], fees: ["fees", 1], income: ["income", 1], depreciation: ["depreciation", 1], interest: ["interest", 1], taxes: ["taxes", 1] };
	for (const f of r.facts) {
		if (q.id_department && f.department !== q.id_department) continue;
		if (q.id_project && f.project !== q.id_project) continue;
		const m = Number(f.date.slice(5, 7));
		if (f.line === "expense") b.add("expense", f.item, m, f.amount);
		else b.add(SECTION[f.line][0], "", m, SECTION[f.line][1] < 0 ? f.amount.neg() : f.amount);
	}
	warn.no_cost += r.warn.no_cost;
	warn.no_rate += r.warn.no_rate;
}

/** Виручка позицій без податку: частка податку замовлення знімається пропорційно; повернення — на дату повернення */
async function sales(q, b) {
	const col = { category: "p.id_category_main", brand: "p.id_brand", manager: "o.id_user", channel: "o.source_channel", site: "o.id_integration" }[q.dim];
	const where = ["o.deleted_at IS NULL", "o.is_canceled = 0", "o.id_organization IN (?)", "COALESCE(i.type, 'product') NOT IN (?)"];
	const params = [q.orgs, require("../catalog/products/order-stock").NON_PRODUCT_ITEM_TYPES || ["shipping", "fee", "tip", "discount", "gift_card", "wrapping"]];
	if (q.id_department) (where.push(`o.id_user IN (SELECT u.id FROM \`${P}users\` u WHERE u.id_department = ?)`), params.push(q.id_department));
	if (q.external) {
		const own = await require("./pl").ownParties();
		if (own.clients.size) (where.push("(o.id_client IS NULL OR o.id_client NOT IN (?))"), params.push([...own.clients]));
	}
	const net = "i.total_base * IF(o.total > 0, (o.total - COALESCE(o.total_tax, 0)) / o.total, 1)";
	const from = `\`${P}orders_items\` i JOIN \`${P}orders\` o ON o.id = i.id_order JOIN \`${P}orders_status\` s ON s.id = o.status AND s.count_in_revenue = 1 LEFT JOIN \`${P}products\` p ON p.id = i.id_product`;
	const [rows] = await pool.query(`SELECT ${col} AS r, MONTH(o.date_order_day) AS m, SUM(${net}) AS amount, SUM(i.quantity) AS qty FROM ${from} WHERE ${where.join(" AND ")} AND o.date_order_day BETWEEN ? AND ? GROUP BY r, m`, [...params, `${q.year}-01-01`, `${q.year}-12-31`]);
	for (const x of rows) b.add("sales", x.r, Number(x.m), D(x.amount || 0).round(4), x.qty);
	const [back] = await pool.query(
		`SELECT ${col} AS r, MONTH(rf.date_add) AS m, SUM(${net} * ri.quantity / NULLIF(i.quantity, 0)) AS amount, SUM(ri.quantity) AS qty
		   FROM ${from} JOIN \`${P}orders_refunds_items\` ri ON ri.id_order_item = i.id JOIN \`${P}orders_refunds\` rf ON rf.id = ri.id_refund
		  WHERE ${where.join(" AND ")} AND rf.date_add >= ? AND rf.date_add < ? GROUP BY r, m`,
		[...params, `${q.year}-01-01`, `${q.year + 1}-01-01`]
	);
	for (const x of back) b.add("sales", x.r, Number(x.m), D(x.amount || 0).round(4).neg(), -Number(x.qty || 0));
}

async function purchases(q, b, warn) {
	const own = q.external ? [...(await require("./pl").ownParties()).suppliers] : [];
	const [[def]] = await pool.query(`SELECT id FROM \`${P}organizations\` ORDER BY is_default DESC, id LIMIT 1`);
	const [rows] = await pool.query(
		`SELECT ${q.dim === "supplier" ? "d.id_supplier" : "p.id_category_main"} AS r, d.type, d.currency, DATE_FORMAT(d.date_document, '%Y-%m-%d') AS day, SUM(i.qty * COALESCE(i.cost_price, 0)) AS amount, SUM(i.qty) AS qty
		   FROM \`${P}products_stock_documents\` d JOIN \`${P}products_stock_documents_items\` i ON i.id_document = d.id JOIN \`${P}products\` p ON p.id = i.id_product LEFT JOIN \`${P}products_warehouses\` w ON w.id = d.id_warehouse
		  WHERE d.status = 'posted' AND d.type IN ('receipt', 'supplier_return') AND d.id_supplier IS NOT NULL AND d.date_document BETWEEN ? AND ? AND COALESCE(w.id_organization, ?) IN (?)${own.length ? " AND d.id_supplier NOT IN (?)" : ""}
		  GROUP BY r, d.type, d.currency, d.date_document`,
		[`${q.year}-01-01`, `${q.year}-12-31`, def ? def.id : 0, q.orgs, ...(own.length ? [own] : [])]
	);
	for (const x of rows) {
		const v = await convert(x.amount, x.currency, q.currency, x.day, warn);
		if (v === null) continue;
		const back = x.type === "supplier_return";
		b.add("purchase", x.r, Number(x.day.slice(5, 7)), back ? v.neg() : v, back ? -Number(x.qty) : x.qty);
	}
}

async function payroll(q, b, warn) {
	const [rows] = await pool.query(
		`SELECT l.side, l.id_department AS r, r.period, g.base_currency AS cur, SUM(l.amount) AS amount, COUNT(DISTINCT IF(l.side = 'accrual', l.id_employment, NULL)) AS people
		   FROM \`${P}hr_payroll_lines\` l JOIN \`${P}hr_payrolls\` r ON r.id = l.id_payroll JOIN \`${P}organizations\` g ON g.id = r.id_organization
		  WHERE r.status = 'posted' AND l.side IN ('accrual', 'charge') AND r.period BETWEEN ? AND ? AND r.id_organization IN (?)${q.id_department ? " AND l.id_department = ?" : ""}
		  GROUP BY l.side, l.id_department, r.period, g.base_currency, r.id_organization`,
		[`${q.year}-01`, `${q.year}-12`, q.orgs, ...(q.id_department ? [q.id_department] : [])]
	);
	for (const x of rows) {
		const m = Number(x.period.slice(5, 7));
		const v = await convert(x.amount, x.cur, q.currency, endOf(q.year, m), warn);
		if (v !== null) b.add(x.side, x.r, m, v);
		if (x.side === "accrual") b.add("headcount", x.r, m, null, x.people);
	}
}

async function capex(q, b, warn) {
	const dep = q.id_department ? " AND a.id_department = ?" : "";
	const col = q.dim === "department" ? "a.id_department" : "a.kind";
	const p = [`${q.year}-01-01`, `${q.year}-12-31`, q.orgs, ...(q.id_department ? [q.id_department] : [])];
	const [rows] = await pool.query(
		`SELECT ${col} AS r, DATE_FORMAT(a.date_in_service, '%Y-%m-%d') AS day, g.base_currency AS cur, SUM(a.cost) AS amount, COUNT(*) AS qty FROM \`${P}fa_assets\` a JOIN \`${P}organizations\` g ON g.id = a.id_organization
		  WHERE a.status IN ('in_service', 'disposed') AND a.is_opening = 0 AND a.date_in_service BETWEEN ? AND ? AND a.id_organization IN (?)${dep} GROUP BY r, a.date_in_service, g.base_currency
		 UNION ALL
		 SELECT ${col} AS r, DATE_FORMAT(e.date_event, '%Y-%m-%d') AS day, g.base_currency AS cur, SUM(e.amount) AS amount, 0 AS qty FROM \`${P}fa_events\` e JOIN \`${P}fa_assets\` a ON a.id = e.id_asset JOIN \`${P}organizations\` g ON g.id = a.id_organization
		  WHERE e.status = 'posted' AND e.type = 'improvement' AND e.date_event BETWEEN ? AND ? AND a.id_organization IN (?)${dep} GROUP BY r, e.date_event, g.base_currency`,
		[...p, ...p]
	);
	for (const x of rows) {
		const v = await convert(x.amount, x.cur, q.currency, x.day, warn);
		if (v !== null) b.add("asset", x.r, Number(x.day.slice(5, 7)), v, x.qty);
	}
}

const SOURCES = { cashflow, pl, sales, purchases, payroll, capex };
/** Розділ не вів обліку (таблиць ще немає) — факту немає, бюджет працює далі */
async function facts(q) {
	const b = box();
	const warn = { no_rate: 0, no_cost: 0 };
	if (!q.orgs.length) return { map: b.map, warn };
	if (q.kind === "payroll") await require("../hr/db").ready();
	if (q.kind === "capex") await require("../accounting/assets").ready();
	if (q.kind === "cashflow" && q.id_department) await require("../purchasing/common").ready();
	await SOURCES[q.kind](q, b, warn);
	return { map: b.map, warn };
}

module.exports = { facts, zero, zeroQ };
