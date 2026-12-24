"use strict";

/**
 * Заявки на закупівлю: /catalog/stock/requisitions/.
 *   draft → approved (за потреби — після погодження за маршрутом purchase_requisition) → closed; або cancelled.
 *   Рядки погодженої заявки — потреби: з них створюють запит цін (rfq.js) або одразу замовлення постачальникам.
 *   Замовлена кількість рядка рахується за зв'язками з чинними замовленнями: скасоване чи видалене замовлення повертає потребу.
 *
 * Бюджет: стаття × місяць потреби в затвердженому базовому бюджеті руху коштів (controllers/finance/budgets.js): бюджет
 * відділу заявки, а якщо його немає — організації; валюта — базова валюта організації. Вільно = план − фактичні витрати − інші погоджені й незакриті заявки. Заявка резервує бюджет, доки
 * її не закрито: після оплати витрата вже є у факті, тому оплачену заявку закривають. Режим "не дозволяти" зупиняє погодження.
 */
const C = require("./common");
const { pool, T, D, money, httpErr, ymd, str } = C;
const approvals = () => require("../approvals/approvals");
const TYPE = "purchase_requisition";
const STATUSES = ["draft", "approved", "closed", "cancelled"];

/** Замовлено за рядками: Map(id_item → Dec). Запити цін без рішення показуються окремо — inRfq */
const ORDERED = `SELECT x.id_item, SUM(x.qty) AS qty FROM ${T.ro} x LEFT JOIN ${T.po} po ON po.id = x.id_po WHERE x.id_item IN (?) AND (x.id_po IS NULL OR (po.id IS NOT NULL AND po.status <> 'cancelled')) GROUP BY x.id_item`;
async function orderedOf(ids, q = pool) {
	if (!ids.length) return new Map();
	const [rows] = await q.query(ORDERED, [ids]);
	return new Map(rows.map((r) => [Number(r.id_item), D(r.qty)]));
}
async function inRfq(ids, q = pool) {
	if (!ids.length) return new Map();
	const [rows] = await q.query(`SELECT i.id_requisition_item AS id_item, r.id, r.number FROM ${T.qi} i JOIN ${T.q} r ON r.id = i.id_rfq WHERE i.id_requisition_item IN (?) AND r.status IN ('draft', 'sent')`, [ids]);
	return new Map(rows.map((r) => [Number(r.id_item), { id: Number(r.id), number: r.number }]));
}
async function rowOf(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.r} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "purchasing.e.not_found");
	if (req) C.assertOrg(req, r.id_organization);
	return r;
}
const checkVersion = (r, v) => {
	if (Number(r.version) !== Number(v)) throw httpErr(409, "purchasing.e.version");
};

async function list(req, f = {}) {
	await C.ready();
	const oc = C.orgClause(req, "r.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (STATUSES.includes(f.status)) add("r.status = ?", f.status);
	else if (f.status === "current") add("r.status IN ('draft', 'approved')");
	if (Number(f.id_organization)) add("r.id_organization = ?", Number(f.id_organization));
	if (f.mine) add("r.id_user = ?", C.me(req));
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add(`(r.number LIKE ? OR r.purpose LIKE ? OR EXISTS (SELECT 1 FROM ${T.ri} i WHERE i.id_requisition = r.id AND i.name LIKE ?))`, like, like, like);
	}
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${T.r} r WHERE ${where.join(" AND ")}`, params);
	const [rows] = await pool.query(
		`SELECT r.*, o.name_short AS organization, d.name AS department, NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS author
		   FROM ${T.r} r JOIN ${T.org} o ON o.id = r.id_organization LEFT JOIN ${T.dep} d ON d.id = r.id_department LEFT JOIN ${T.u} u ON u.id = r.id_user
		  WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 50 OFFSET ?`,
		[...params, (page - 1) * 50]
	);
	const prog = await progress(rows.map((r) => Number(r.id)));
	return { total: Number(n), page, rows: rows.map((r) => ({ id: Number(r.id), number: r.number, status: r.status, organization: r.organization, department: r.department || "", author: r.author || "", need_date: ymd(r.need_date), currency: r.currency, total: money.fixedCurrency(r.total, r.currency), purpose: r.purpose || "", progress: prog.get(Number(r.id)) || "none", late: r.status === "approved" && prog.get(Number(r.id)) !== "full" && ymd(r.need_date) < C.today() })) };
}
/** Стан замовлення заявок: none, part, full */
async function progress(ids) {
	if (!ids.length) return new Map();
	const [items] = await pool.query(`SELECT id, id_requisition, qty FROM ${T.ri} WHERE id_requisition IN (?)`, [ids]);
	const done = await orderedOf(items.map((i) => Number(i.id)));
	const out = new Map();
	for (const id of ids) {
		const own = items.filter((i) => Number(i.id_requisition) === id);
		const full = own.length > 0 && own.every((i) => (done.get(Number(i.id)) || D(0)).gte(i.qty));
		out.set(id, full ? "full" : own.some((i) => done.has(Number(i.id))) ? "part" : "none");
	}
	return out;
}

async function get(req, id) {
	await C.ready();
	const r = await rowOf(req, id);
	const [items] = await pool.query(`SELECT i.*, s.name AS supplier FROM ${T.ri} i LEFT JOIN ${T.s} s ON s.id = i.id_supplier WHERE i.id_requisition = ? ORDER BY i.id`, [r.id]);
	const ids = items.map((i) => Number(i.id));
	const [done, asked] = [await orderedOf(ids), await inRfq(ids)];
	const [links] = ids.length
		? await pool.query(`SELECT x.id_item, x.qty, x.id_po, po.number AS po_number, po.status AS po_status, x.id_rfq, q.number AS rfq_number, s.name AS supplier FROM ${T.ro} x LEFT JOIN ${T.po} po ON po.id = x.id_po LEFT JOIN ${T.q} q ON q.id = x.id_rfq LEFT JOIN ${T.s} s ON s.id = x.id_supplier WHERE x.id_item IN (?) AND (x.id_po IS NULL OR po.id IS NOT NULL) ORDER BY x.id`, [ids])
		: [[]];
	const [[u]] = await pool.query(`SELECT NULLIF(TRIM(CONCAT_WS(' ', first_name, last_name)), '') AS name FROM ${T.u} WHERE id = ?`, [r.id_user]);
	return {
		id: Number(r.id), id_organization: Number(r.id_organization), number: r.number, status: r.status, version: Number(r.version), id_department: r.id_department ? Number(r.id_department) : null, id_warehouse: r.id_warehouse ? Number(r.id_warehouse) : null,
		id_cashflow_item: r.id_cashflow_item ? Number(r.id_cashflow_item) : null, need_date: ymd(r.need_date), currency: r.currency, total: money.fixedCurrency(r.total, r.currency), purpose: r.purpose || "", author: (u && u.name) || "",
		items: items.map((i) => ({ id: Number(i.id), id_product: i.id_product ? Number(i.id_product) : null, id_variant: Number(i.id_variant), name: i.name, unit: i.unit || "", qty: str(i.qty), price: str(i.price), id_supplier: i.id_supplier ? Number(i.id_supplier) : null, supplier: i.supplier || "", note: i.note || "", ordered: str(done.get(Number(i.id)) || 0), rfq: asked.get(Number(i.id)) || null })),
		links: links.map((l) => ({ id_item: Number(l.id_item), qty: str(l.qty), id_po: l.id_po ? Number(l.id_po) : null, po_number: l.po_number, po_status: l.po_status, id_rfq: l.id_rfq ? Number(l.id_rfq) : null, rfq_number: l.rfq_number, supplier: l.supplier || "" })),
		budget: await budgetOf(r).catch((e) => (e.status ? { error: e.message, vars: e.vars || {} } : Promise.reject(e))),
	};
}

async function save(req, b) {
	await C.ready();
	const id = Number(b.id) || null;
	const org = Number(b.id_organization) || 0;
	C.assertOrg(req, org);
	const [[o]] = await pool.query(`SELECT id FROM ${T.org} WHERE id = ?`, [org]);
	if (!o) throw httpErr(400, "purchasing.e.organization");
	if (!C.isDate(b.need_date)) throw httpErr(400, "purchasing.e.need_date");
	if (!C.isCur(b.currency)) throw httpErr(400, "purchasing.e.currency");
	if (Number(b.id_cashflow_item)) {
		const [[it]] = await pool.query(`SELECT id FROM ${T.it} WHERE id = ? AND direction <> 'in'`, [Number(b.id_cashflow_item)]);
		if (!it) throw httpErr(400, "purchasing.e.item");
	}
	const lines = await C.cleanLines(b.items);
	const dp = money.decimalsOf(b.currency);
	const total = lines.reduce((s, l) => s.plus((l.price || D(0)).times(l.qty)), D(0)).round(dp);
	const row = { id_organization: org, id_department: Number(b.id_department) || null, id_warehouse: await C.checkWarehouse(b.id_warehouse, org, req), id_cashflow_item: Number(b.id_cashflow_item) || null, need_date: b.need_date, currency: b.currency, total: total.toFixed(4), purpose: C.text(b.purpose, 1000) };
	if (id) await approvals().assertEditable(TYPE, id);
	return C.tx(async (conn) => {
		let idReq = id;
		if (id) {
			const cur = await rowOf(req, id, conn, true);
			if (cur.status !== "draft") throw httpErr(409, "purchasing.e.state");
			checkVersion(cur, b.version);
			await conn.query(`UPDATE ${T.r} SET ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [row, id]);
			await conn.query(`DELETE FROM ${T.ri} WHERE id_requisition = ?`, [id]);
		} else {
			const seq = await require("../catalog/products/sku").nextSequence("purchase_requisition", conn);
			const [r] = await conn.query(`INSERT INTO ${T.r} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [{ ...row, number: `PR-${C.today().slice(0, 4)}-${String(seq).padStart(6, "0")}`, id_user: C.me(req) }]);
			idReq = Number(r.insertId);
		}
		await conn.query(`INSERT INTO ${T.ri} (id_requisition, id_product, id_variant, name, unit, qty, price, id_supplier, note) VALUES ?`, [lines.map((l) => [idReq, l.id_product, l.id_variant, l.name, l.unit, l.qty.toFixed(3), l.price ? l.price.toFixed(4) : null, l.id_supplier, l.note])]);
		return { id: idReq };
	});
}

/* ═══ Бюджет ═══ */
/** Чистий розрахунок: { planned, fact, reserved, free, amount, over } — Dec */
function budgetMath({ planned, fact, reserved, amount }) {
	const free = D(planned).minus(fact).minus(reserved);
	const over = D(amount).minus(free);
	return { planned: D(planned), fact: D(fact), reserved: D(reserved), amount: D(amount), free, over: over.sign() > 0 ? over : D(0) };
}
/** Бюджет статті на місяць потреби; null — статтю не вказано */
async function budgetOf(r) {
	if (!r.id_cashflow_item) return null;
	const [[o]] = await pool.query(`SELECT base_currency FROM ${T.org} WHERE id = ?`, [r.id_organization]);
	const base = (o && o.base_currency) || r.currency;
	const month = ymd(r.need_date).slice(0, 7);
	const from = `${month}-01`;
	const [y, m] = month.split("-").map(Number);
	const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
	const plan = await require("../finance/budgets").planOf({ id_organization: r.id_organization, id_department: r.id_department, id_cashflow_item: r.id_cashflow_item, currency: base, month });
	const dep = plan.id_department;
	const [[all]] = await pool.query(`SELECT SUM(amount) AS v FROM \`${C.P}money_operations\` WHERE status = 'posted' AND type IN ('payment', 'fee') AND id_organization = ? AND id_cashflow_item = ? AND currency = ? AND op_date >= ? AND op_date < ?`, [r.id_organization, r.id_cashflow_item, base, from, to]);
	const [others] = await pool.query(`SELECT currency, SUM(total) AS v FROM ${T.r} WHERE status = 'approved' AND id <> ? AND id_organization = ? AND id_cashflow_item = ? AND need_date >= ? AND need_date < ?${dep ? " AND id_department = ?" : ""} GROUP BY currency`, [r.id, r.id_organization, r.id_cashflow_item, from, to, ...(dep ? [dep] : [])]);
	// Бюджет відділу порівнюється з витратами відділу, а не всієї організації
	let fact = all.v || 0;
	if (dep) {
		const own = (await require("../finance/budget-facts").facts({ kind: "cashflow", dim: "", orgs: [Number(r.id_organization)], year: y, currency: base, id_department: dep })).map.get(`out|${r.id_cashflow_item}`);
		fact = own ? own.a[m - 1] : 0;
	}
	const rates = require("../finance/rates");
	const conv = async (v, cur) => (cur === base ? D(v) : (await rates.convert(v, cur, base, C.today())).amount);
	let reserved = D(0);
	for (const x of others) reserved = reserved.plus(await conv(x.v, x.currency));
	const b = budgetMath({ planned: plan.amount, fact, reserved, amount: await conv(r.total, r.currency) });
	const [[it]] = await pool.query(`SELECT name FROM ${T.it} WHERE id = ?`, [r.id_cashflow_item]);
	const fx = (v) => money.fixedCurrency(v, base);
	return { item: it ? it.name : "", month, currency: base, set: plan.set, planned: fx(b.planned), fact: fx(b.fact), reserved: fx(b.reserved), amount: fx(b.amount), free: fx(b.free), over: fx(b.over), exceeded: !b.over.isZero() };
}
/** Чи дозволяє бюджет: null або { mode, over, currency }; режим "не дозволяти" кидає 409 */
async function checkBudget(r) {
	const { budget_check: mode } = await C.getSettings();
	if (mode === "off") return null;
	if (!r.id_cashflow_item) {
		if (mode === "block") throw httpErr(409, "purchasing.e.budget_item");
		return null;
	}
	const b = await budgetOf(r);
	if (!b.exceeded) return null;
	if (mode === "block") throw httpErr(409, "purchasing.e.budget", { over: b.over, currency: b.currency, item: b.item, month: b.month });
	return { over: b.over, currency: b.currency };
}

/* ═══ Стани ═══ */
/** Погодити: маршрут погодження (якщо є) → перевірка бюджету → approved. → { warning } */
async function approve(req, id) {
	await C.ready();
	const pre = await rowOf(req, id);
	if (pre.status !== "draft") throw httpErr(409, "purchasing.e.state");
	await approvals().guard(TYPE, pre.id);
	const warning = await checkBudget(pre);
	const [r] = await pool.query(`UPDATE ${T.r} SET status = 'approved', date_approved = NOW(), version = version + 1, date_edit = NOW() WHERE id = ? AND status = 'draft' AND version = ?`, [pre.id, pre.version]);
	if (!r.affectedRows) throw httpErr(409, "purchasing.e.version");
	return { warning };
}
/** Закрити (потребу закрито або вона відпала), відкрити знову, скасувати, повернути в чернетку */
async function setStatus(req, id, status) {
	await C.ready();
	return C.tx(async (conn) => {
		const r = await rowOf(req, id, conn, true);
		const flow = { draft: ["cancelled"], approved: ["closed", "draft", "cancelled"], closed: ["approved"], cancelled: [] };
		if (!(flow[r.status] || []).includes(status)) throw httpErr(409, "purchasing.e.state");
		if (r.status === "draft") await approvals().assertEditable(TYPE, r.id);
		if (["draft", "cancelled"].includes(status) && r.status === "approved") {
			const [items] = await conn.query(`SELECT id FROM ${T.ri} WHERE id_requisition = ?`, [r.id]);
			const ids = items.map((i) => Number(i.id));
			if ((await orderedOf(ids, conn)).size || (await inRfq(ids, conn)).size) throw httpErr(409, "purchasing.e.in_work");
		}
		await conn.query(`UPDATE ${T.r} SET status = ?, version = version + 1, date_edit = NOW()${status === "draft" ? ", date_approved = NULL" : ""} WHERE id = ?`, [status, r.id]);
		return {};
	});
}
async function remove(req, id) {
	await C.ready();
	const r = await rowOf(req, id);
	if (!["draft", "cancelled"].includes(r.status)) throw httpErr(409, "purchasing.e.state");
	await approvals().assertEditable(TYPE, r.id);
	await pool.query(`DELETE FROM ${T.r} WHERE id = ? AND status IN ('draft', 'cancelled')`, [r.id]);
	return {};
}

/* ═══ Потреби ═══ */
/** Незамовлені рядки погоджених заявок. f: id_organization, id_requisition, ids */
async function needs(req, f = {}, q = pool, lock = false) {
	await C.ready();
	const oc = C.orgClause(req, "r.id_organization");
	const where = [`r.status = 'approved'${oc.sql}`];
	const params = [...oc.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (Number(f.id_organization)) add("r.id_organization = ?", Number(f.id_organization));
	if (Number(f.id_requisition)) add("r.id = ?", Number(f.id_requisition));
	if (f.ids) add("i.id IN (?)", f.ids.length ? f.ids : [0]);
	const [rows] = await q.query(
		`SELECT i.*, r.number, r.version, r.id_organization, r.id_warehouse, r.need_date, r.currency, w.name AS warehouse, s.name AS supplier, s.currency AS supplier_currency
		   FROM ${T.ri} i JOIN ${T.r} r ON r.id = i.id_requisition LEFT JOIN ${T.w} w ON w.id = r.id_warehouse LEFT JOIN ${T.s} s ON s.id = i.id_supplier
		  WHERE ${where.join(" AND ")} ORDER BY r.need_date, r.id, i.id LIMIT 2000${lock ? " FOR UPDATE" : ""}`,
		params
	);
	const ids = rows.map((r) => Number(r.id));
	const [done, asked] = [await orderedOf(ids, q), await inRfq(ids, q)];
	return rows
		.map((r) => ({ r, left: D(r.qty).minus(done.get(Number(r.id)) || 0) }))
		.filter((x) => x.left.sign() > 0)
		.map(({ r, left }) => ({
			id: Number(r.id), id_requisition: Number(r.id_requisition), number: r.number, version: Number(r.version), id_organization: Number(r.id_organization), id_warehouse: r.id_warehouse ? Number(r.id_warehouse) : null, warehouse: r.warehouse || "", need_date: ymd(r.need_date), late: ymd(r.need_date) < C.today(),
			id_product: r.id_product ? Number(r.id_product) : null, id_variant: Number(r.id_variant), name: r.name, unit: r.unit || "", left: left.toString(), price: str(r.price), currency: r.currency, id_supplier: r.id_supplier ? Number(r.id_supplier) : null, supplier: r.supplier || "", supplier_currency: r.supplier_currency || null, note: r.note || "", rfq: asked.get(Number(r.id)) || null,
		}));
}
/**
 * Вибрані потреби з кількостями: [{ …потреба, qty }]. Одна організація й один склад; кількість не більша за незамовлену.
 * lines: [{ id, qty }]
 */
async function pick(req, lines, q = pool, lock = false) {
	const want = new Map((Array.isArray(lines) ? lines : []).map((l) => [Number(l.id), C.number(l.qty, "purchasing.e.qty", { positive: true, dp: 3 })]));
	if (!want.size) throw httpErr(400, "purchasing.e.nothing");
	const rows = await needs(req, { ids: [...want.keys()] }, q, lock);
	if (rows.length !== want.size) throw httpErr(409, "purchasing.e.already");
	const out = rows.map((r) => ({ ...r, qty: want.get(r.id) || D(r.left) }));
	if (out.some((r) => r.qty.gt(r.left))) throw httpErr(409, "purchasing.e.over_need");
	if (new Set(out.map((r) => `${r.id_organization}:${r.id_warehouse || 0}`)).size > 1) throw httpErr(400, "purchasing.e.mixed");
	return out;
}
/** Замовлення постачальникам прямо з потреб. b: { lines: [{ id, qty, id_supplier }], id_warehouse } */
async function toOrders(req, b) {
	await C.ready();
	const picked = await pick(req, b.lines);
	const sup = new Map((b.lines || []).map((l) => [Number(l.id), Number(l.id_supplier) || null]));
	for (const r of picked) {
		if (!r.id_product) throw httpErr(400, "purchasing.e.free_line", { name: r.name });
		r.id_supplier = sup.get(r.id) || r.id_supplier;
		if (!r.id_supplier) throw httpErr(400, "purchasing.e.supplier", { name: r.name });
		if (r.rfq) throw httpErr(409, "purchasing.e.asked", { name: r.name, number: r.rfq.number });
	}
	const wh = await C.checkWarehouse(b.id_warehouse || picked[0].id_warehouse, picked[0].id_organization, req);
	if (!wh) throw httpErr(400, "purchasing.e.warehouse");
	// Заявки — під блокуванням версії: ту саму потребу не замовлять двічі
	await claimVersions(picked);
	const numbers = [...new Set(picked.map((r) => r.number))].join(", ");
	const created = await C.createOrders(req, { id_warehouse: wh, comment: numbers.slice(0, 1000) }, picked.map((r) => ({ id_product: r.id_product, id_variant: r.id_variant, qty: r.qty, price: r.price, currency: r.currency, id_supplier: r.id_supplier, expected: r.need_date >= C.today() ? r.need_date : null, links: [{ id_item: r.id, qty: r.qty }] })));
	return { orders: created };
}
/** Перевірити ще раз під блокуванням і збільшити версії заявок: паралельна дія з тими самими рядками отримає 409 */
async function claimVersions(picked) {
	await C.tx(async (conn) => {
		const ids = [...new Set(picked.map((r) => r.id_requisition))].sort((a, b) => a - b);
		const [rows] = await conn.query(`SELECT id, version FROM ${T.r} WHERE id IN (?) AND status = 'approved' FOR UPDATE`, [ids]);
		const seen = new Map(picked.map((r) => [r.id_requisition, r.version]));
		if (rows.length !== ids.length || rows.some((r) => Number(r.version) !== seen.get(Number(r.id)))) throw httpErr(409, "purchasing.e.already");
		const done = await orderedOf(picked.map((r) => r.id), conn);
		const [items] = await conn.query(`SELECT id, qty FROM ${T.ri} WHERE id IN (?)`, [picked.map((r) => r.id)]);
		const total = new Map(items.map((i) => [Number(i.id), D(i.qty)]));
		for (const r of picked) if (!total.has(r.id) || r.qty.gt(total.get(r.id).minus(done.get(r.id) || 0))) throw httpErr(409, "purchasing.e.already");
		await conn.query(`UPDATE ${T.r} SET version = version + 1 WHERE id IN (?)`, [ids]);
	});
}

/** Документ для маршруту погодження (controllers/approvals/types.js) */
async function approvalDoc(id) {
	await C.ready();
	const [[r]] = await pool.query(`SELECT * FROM ${T.r} WHERE id = ?`, [Number(id)]);
	if (!r) return null;
	const [items] = await pool.query(`SELECT * FROM ${T.ri} WHERE id_requisition = ? ORDER BY id`, [r.id]);
	return {
		id_organization: r.id_organization, kind: null, title: [r.number, r.purpose].filter(Boolean).join(" · ").slice(0, 200), url: `/catalog/stock/requisitions/${r.id}/`, date: ymd(r.date_add), author: r.id_user, amount: str(r.total), currency: r.currency, ready: r.status === "draft" && items.length > 0,
		content: { item: r.id_cashflow_item, department: r.id_department, warehouse: r.id_warehouse, need: ymd(r.need_date), currency: r.currency, items: items.map((i) => [i.id_product, i.id_variant, i.name, str(i.qty), str(i.price), i.id_supplier]) },
	};
}

module.exports = { TYPE, STATUSES, list, get, save, approve, setStatus, remove, progress, needs, pick, toOrders, claimVersions, budgetOf, approvalDoc, _test: { budgetMath } };
