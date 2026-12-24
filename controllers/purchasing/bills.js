"use strict";

/**
 * Рахунки постачальників: /finance/bills/.
 *   draft → approved (за потреби — після погодження за маршрутом purchase_bill); або cancelled. Стан оплати рахується за
 *   зв'язками: платіжна інструкція (виконана — оплачено, інакше — заплановано) або проведена операція з грошима.
 *   Рахунок — підстава для оплати, проводок не створює: борг виникає з надходження, оплату проводить операція.
 *
 * Звірка трьох документів: замовлення × прийнято × рахунки (в одній валюті). Основа — без ПДВ, якщо організація — платник
 *   ПДВ, інакше з ПДВ. Рахунків більше, ніж замовлено (з допуском), — попередження або заборона погодження.
 * Вхідні податкові документи надходжень додає пакет країни: registerTaxDocs(country, async ({ id_organization, documents }) =>
 *   [{ id_document, number, date, vat, registered, url, state }]).
 * Коли заявку повністю замовлено, отримано, а всі її рахунки оплачено, заявка закривається сама (settle).
 */
const C = require("./common");
const { pool, T, D, money, httpErr, ymd, str } = C;
const approvals = () => require("../approvals/approvals");
const TYPE = "purchase_bill";
const STATUSES = ["draft", "approved", "cancelled"];

const TAX = new Map();
function registerTaxDocs(country, fn) {
	const c = String(country || "").toUpperCase();
	if (!/^[A-Z]{2}$/.test(c) || typeof fn !== "function") throw new Error("bills.registerTaxDocs: country, fn");
	TAX.set(c, fn);
}

/** Оплачено і заплановано: підзапити до рахунку b */
const PAID = `(SELECT COALESCE(SUM(x.amount), 0) FROM ${T.bp} x LEFT JOIN ${T.pay} y ON y.id = x.id_payment_order LEFT JOIN ${T.ops} m ON m.id = x.id_operation WHERE x.id_bill = b.id AND (y.status = 'executed' OR m.status = 'posted'))`;
const PLANNED = `(SELECT COALESCE(SUM(x.amount), 0) FROM ${T.bp} x LEFT JOIN ${T.pay} y ON y.id = x.id_payment_order WHERE x.id_bill = b.id AND (y.status IN ('draft', 'ready', 'exported') OR (x.id_payment_order IS NULL AND x.id_operation IS NULL)))`;
const FROM = `FROM ${T.b} b JOIN ${T.org} o ON o.id = b.id_organization JOIN ${T.s} s ON s.id = b.id_supplier LEFT JOIN ${T.po} po ON po.id = b.id_po LEFT JOIN ${T.r} r ON r.id = b.id_requisition LEFT JOIN ${T.c} c ON c.id = b.id_contract`;
const COLS = `b.*, o.name_short AS organization, s.name AS supplier, po.number AS po_number, r.number AS requisition, c.number AS contract, ${PAID} AS paid, ${PLANNED} AS planned`;
function view(r) {
	const fx = (v) => money.fixedCurrency(v, r.currency);
	const left = D(r.total).minus(r.paid);
	return {
		id: Number(r.id), id_organization: Number(r.id_organization), organization: r.organization, id_supplier: Number(r.id_supplier), supplier: r.supplier, id_po: r.id_po ? Number(r.id_po) : null, po_number: r.po_number || "", id_requisition: r.id_requisition ? Number(r.id_requisition) : null, requisition: r.requisition || "",
		id_contract: r.id_contract ? Number(r.id_contract) : null, contract: r.contract || "", id_cashflow_item: r.id_cashflow_item ? Number(r.id_cashflow_item) : null, number: r.number, date_doc: ymd(r.date_doc), due_date: ymd(r.due_date), currency: r.currency, net: fx(r.net), vat: fx(r.vat), total: fx(r.total), paid: fx(r.paid), planned: fx(r.planned), left: fx(left.sign() > 0 ? left : 0),
		status: r.status, version: Number(r.version), purpose: r.purpose || "", note: r.note || "", pay: r.status !== "approved" ? null : left.sign() <= 0 ? "paid" : D(r.paid).sign() > 0 ? "part" : "none", overdue: r.status === "approved" && left.sign() > 0 && !!r.due_date && ymd(r.due_date) < C.today(),
	};
}
async function rowOf(req, id, q = pool, lock = false) {
	const [[r]] = await q.query(`SELECT * FROM ${T.b} WHERE id = ?${lock ? " FOR UPDATE" : ""}`, [Number(id) || 0]);
	if (!r) throw httpErr(404, "purchasing.e.not_found");
	if (req) C.assertOrg(req, r.id_organization);
	return r;
}

async function list(req, f = {}) {
	await C.ready();
	const oc = C.orgClause(req, "b.id_organization");
	const where = [`1 = 1${oc.sql}`];
	const params = [...oc.params];
	const add = (sql, ...p) => (where.push(sql), params.push(...p));
	if (STATUSES.includes(f.status)) add("b.status = ?", f.status);
	else if (f.status === "unpaid") add(`b.status = 'approved' AND b.total > ${PAID}`);
	else if (f.status === "overdue") add(`b.status = 'approved' AND b.due_date < ? AND b.total > ${PAID}`, C.today());
	else if (f.status === "current") add(`(b.status = 'draft' OR (b.status = 'approved' AND b.total > ${PAID}))`);
	if (Number(f.id_organization)) add("b.id_organization = ?", Number(f.id_organization));
	if (Number(f.id_supplier)) add("b.id_supplier = ?", Number(f.id_supplier));
	if (Number(f.id_po)) add("b.id_po = ?", Number(f.id_po));
	const q = String(f.q || "").trim().slice(0, 64);
	if (q) {
		const like = "%" + q.replace(/[%_\\]/g, "\\$&") + "%";
		add("(b.number LIKE ? OR s.name LIKE ? OR po.number LIKE ? OR b.purpose LIKE ?)", like, like, like, like);
	}
	const page = Math.max(1, parseInt(f.page, 10) || 1);
	const w = where.join(" AND ");
	const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n ${FROM} WHERE ${w}`, params);
	const [rows] = await pool.query(`SELECT ${COLS} ${FROM} WHERE ${w} ORDER BY b.due_date IS NULL, b.due_date, b.id DESC LIMIT 50 OFFSET ?`, [...params, (page - 1) * 50]);
	const [sums] = await pool.query(`SELECT z.currency, SUM(z.total) AS total, SUM(z.total - z.paid) AS left_sum FROM (SELECT b.currency, b.total, ${PAID} AS paid ${FROM} WHERE ${w} AND b.status <> 'cancelled') z GROUP BY z.currency`, params);
	return { total: Number(n), page, rows: rows.map(view), sums: sums.map((s) => ({ currency: s.currency, total: money.fixedCurrency(s.total, s.currency), left: money.fixedCurrency(s.left_sum, s.currency) })) };
}

/* ═══ Звірка ═══ */
/** Чистий розрахунок: ordered, received, billed — Dec; tolerance % → { over_order, over_received, not_billed } */
function matchMath({ ordered, received, billed, tolerance }) {
	const limit = D(ordered).times(D(100).plus(tolerance)).div(100, 8);
	const pos = (d) => (d.sign() > 0 ? d : D(0));
	return { over_order: D(billed).gt(limit) ? pos(D(billed).minus(ordered)) : D(0), over_received: pos(D(billed).minus(received)), not_billed: pos(D(received).minus(billed)) };
}
/** Замовлення з надходженнями: { po, documents: [{ id, number, date, amount }], received } */
async function orderOf(idPo) {
	const [[po]] = await pool.query(`SELECT po.*, s.name AS supplier, COALESCE(w.id_organization, (SELECT o.id FROM ${T.org} o WHERE o.is_default = 1 LIMIT 1)) AS id_organization FROM ${T.po} po LEFT JOIN ${T.s} s ON s.id = po.id_supplier LEFT JOIN ${T.w} w ON w.id = po.id_warehouse WHERE po.id = ?`, [Number(idPo) || 0]);
	if (!po) return null;
	const ids = (typeof po.receipts === "string" ? JSON.parse(po.receipts) : po.receipts) || [];
	const [docs] = ids.length ? await pool.query(`SELECT d.id, d.number, d.status, d.date_document, (SELECT SUM(i.qty * COALESCE(i.cost_price, 0)) FROM ${T.si} i WHERE i.id_document = d.id) AS amount FROM ${T.sd} d WHERE d.id IN (?) AND d.status <> 'cancelled' ORDER BY d.id`, [ids]) : [[]];
	const documents = docs.map((d) => ({ id: Number(d.id), number: d.number, date: ymd(d.date_document), posted: d.status === "posted", amount: D(d.amount || 0) }));
	return { po, documents, received: documents.filter((d) => d.posted).reduce((s, d) => s.plus(d.amount), D(0)) };
}
async function orgOf(id) {
	const [[o]] = await pool.query(`SELECT id, country, base_currency, vat_registered FROM ${T.org} WHERE id = ?`, [Number(id) || 0]);
	return o || {};
}
/** Звірка замовлення з усіма його рахунками; bill — рахунок, який перевіряється (враховується, навіть якщо ще не збережений) */
async function match(idPo) {
	const x = await orderOf(idPo);
	if (!x) return null;
	const org = await orgOf(x.po.id_organization);
	const cur = x.po.currency || org.base_currency;
	const basis = Number(org.vat_registered) ? "net" : "total";
	const [bills] = await pool.query(`SELECT id, number, currency, status, ${basis} AS amount FROM ${T.b} WHERE id_po = ? AND status <> 'cancelled'`, [x.po.id]);
	const other = bills.filter((b) => b.currency !== cur);
	const billed = bills.filter((b) => b.currency === cur).reduce((s, b) => s.plus(b.amount), D(0));
	const { tolerance } = await C.getSettings();
	const m = matchMath({ ordered: x.po.total, received: x.received, billed, tolerance });
	const fx = (v) => money.fixedCurrency(v, cur);
	const documents = x.documents.map((d) => ({ ...d, amount: fx(d.amount) }));
	return { currency: cur, basis, ordered: fx(x.po.total), received: fx(x.received), billed: fx(billed), over_order: m.over_order.isZero() ? null : fx(m.over_order), over_received: m.over_received.isZero() ? null : fx(m.over_received), not_billed: m.not_billed.isZero() ? null : fx(m.not_billed), other_currency: other.length > 0, documents, tax: await taxDocs(org, documents) };
}
/** Вхідні податкові документи надходжень (пакет країни); null — країна їх не має */
async function taxDocs(org, documents) {
	const fn = TAX.get(String(org.country || "").toUpperCase());
	if (!fn || !Number(org.vat_registered) || !documents.length) return null;
	try {
		return await fn({ id_organization: Number(org.id), documents: documents.map((d) => d.id) });
	} catch (e) {
		require("../../logging/logging").error("[bills tax docs]", e);
		return null;
	}
}

async function get(req, id) {
	await C.ready();
	await rowOf(req, id);
	const [[r]] = await pool.query(`SELECT ${COLS} ${FROM} WHERE b.id = ?`, [Number(id)]);
	const [pays] = await pool.query(
		`SELECT x.*, y.number AS order_number, y.status AS order_status, y.date_doc, m.number AS op_number, m.status AS op_status, m.op_date FROM ${T.bp} x LEFT JOIN ${T.pay} y ON y.id = x.id_payment_order LEFT JOIN ${T.ops} m ON m.id = x.id_operation WHERE x.id_bill = ? ORDER BY x.id`,
		[Number(id)]
	);
	return {
		...view(r),
		payments: pays.map((p) => ({ id: Number(p.id), amount: money.fixedCurrency(p.amount, r.currency), id_payment_order: p.id_payment_order ? Number(p.id_payment_order) : null, order_number: p.order_number ? String(p.order_number) : "", id_operation: p.id_operation ? Number(p.id_operation) : null, op_number: p.op_number || "", date: ymd(p.date_doc || p.op_date), state: p.id_operation ? (p.op_status === "posted" ? "paid" : "void") : p.order_status === "executed" ? "paid" : p.order_status === "cancelled" || !p.order_status ? "void" : "planned" })),
		match: r.id_po ? await match(r.id_po) : null,
		edo: await require("../documents/edo").ofBill(Number(r.id)),
	};
}
/** Заготовка рахунку з вхідного електронного документа; такий рахунок уже є — документ прив'язується до нього */
async function fromEdo(req, id) {
	const edo = require("../documents/edo");
	const x = await edo.billSource(req, id);
	if (x.id_bill) {
		const [[b]] = await pool.query(`SELECT id FROM ${T.b} WHERE id = ?`, [x.id_bill]);
		if (b) return { id_bill: x.id_bill };
	}
	if (x.id_supplier && x.number && x.date) {
		const [[b]] = await pool.query(`SELECT id FROM ${T.b} WHERE id_supplier = ? AND id_organization = ? AND number = ? AND YEAR(date_doc) = ? AND status <> 'cancelled' LIMIT 1`, [x.id_supplier, x.id_organization, x.number, Number(x.date.slice(0, 4))]);
		if (b) {
			await edo.linkBill(x.id, b.id, x.id_supplier);
			return { id_bill: Number(b.id), linked: true };
		}
	}
	const currency = x.currency || (await orgOf(x.id_organization)).base_currency;
	const [[s]] = x.id_supplier ? await pool.query(`SELECT name FROM ${T.s} WHERE id = ?`, [x.id_supplier]) : [[null]];
	const [[c]] = x.id_supplier ? await pool.query(`SELECT id, payment_days FROM ${T.c} WHERE id_organization = ? AND id_supplier = ? AND status = 'active' AND currency = ? ORDER BY is_default DESC, id DESC LIMIT 1`, [x.id_organization, x.id_supplier, currency]) : [[null]];
	const gross = x.amount == null ? "" : money.fixedCurrency(x.amount, currency);
	// Сума документа — разом з податком: виділити його може лише людина
	return { id_edo: x.id, edo_title: x.title, edo_party: [x.name, x.code].filter(Boolean).join(", "), id_organization: x.id_organization, id_supplier: x.id_supplier, supplier: s ? s.name : "", id_po: null, id_requisition: null, id_contract: c ? Number(c.id) : null, id_cashflow_item: null, currency, net: gross, gross, number: x.number, date_doc: x.date, due_days: c ? c.payment_days : null, purpose: x.title };
}
/** Заготовка рахунку із замовлення або заявки */
async function prefill(req, b) {
	await C.ready();
	if (Number(b.id_edo)) return fromEdo(req, b.id_edo);
	if (Number(b.id_po)) {
		const x = await orderOf(b.id_po);
		if (!x || !x.po.id_supplier) throw httpErr(400, "purchasing.e.po");
		C.assertOrg(req, x.po.id_organization);
		const m = await match(b.id_po);
		// Прийняте й ще не виставлене; нічого не прийнято — решта замовлення (передоплата)
		const rest = D(m.ordered).minus(m.billed);
		const net = m.not_billed ? D(m.not_billed) : rest.sign() > 0 ? rest : D(0);
		const [[c]] = await pool.query(`SELECT id, payment_days FROM ${T.c} WHERE id_organization = ? AND id_supplier = ? AND status = 'active' AND currency = ? ORDER BY is_default DESC, id DESC LIMIT 1`, [x.po.id_organization, x.po.id_supplier, m.currency]);
		const [[rq]] = await pool.query(`SELECT r.id_cashflow_item FROM ${T.ro} l JOIN ${T.ri} i ON i.id = l.id_item JOIN ${T.r} r ON r.id = i.id_requisition WHERE l.id_po = ? AND r.id_cashflow_item IS NOT NULL LIMIT 1`, [x.po.id]);
		return { id_organization: Number(x.po.id_organization), id_supplier: Number(x.po.id_supplier), id_po: Number(x.po.id), po_number: x.po.number, id_requisition: null, requisition: "", id_contract: c ? Number(c.id) : null, id_cashflow_item: rq ? Number(rq.id_cashflow_item) : null, currency: m.currency, net: money.fixedCurrency(net, m.currency), number: x.po.external_number || "", due_days: c ? c.payment_days : null, basis: m.basis };
	}
	const r = await require("./requisitions").get(req, b.id_requisition);
	const free = r.links.filter((l) => !l.id_po);
	const [[l]] = free.length ? await pool.query(`SELECT id_supplier FROM ${T.ro} WHERE id_item IN (?) AND id_po IS NULL LIMIT 1`, [free.map((x) => x.id_item)]) : [[null]];
	return { id_organization: r.id_organization, id_supplier: l ? Number(l.id_supplier) : null, id_po: null, po_number: "", id_requisition: r.id, requisition: r.number, id_contract: null, id_cashflow_item: r.id_cashflow_item, currency: r.currency, net: "", number: "", due_days: null, basis: "net", purpose: r.purpose };
}

async function save(req, b) {
	await C.ready();
	const id = Number(b.id) || null;
	const org = Number(b.id_organization) || 0;
	C.assertOrg(req, org);
	if (!(await orgOf(org)).id) throw httpErr(400, "purchasing.e.organization");
	const [[s]] = await pool.query(`SELECT id FROM ${T.s} WHERE id = ? AND deleted_at IS NULL`, [Number(b.id_supplier) || 0]);
	if (!s) throw httpErr(400, "purchasing.e.bill_supplier");
	const number = C.text(b.number, 64);
	if (!number) throw httpErr(400, "purchasing.e.bill_number");
	if (!C.isDate(b.date_doc) || (b.due_date && !C.isDate(b.due_date))) throw httpErr(400, "purchasing.e.bill_date");
	if (!C.isCur(b.currency)) throw httpErr(400, "purchasing.e.currency");
	const dp = money.decimalsOf(b.currency);
	const net = C.number(b.net, "purchasing.e.price", { positive: true });
	const vat = C.number(b.vat, "purchasing.e.price") || D(0);
	if (!net || !net.eq(net.round(dp)) || !vat.eq(vat.round(dp))) throw httpErr(400, "purchasing.e.price");
	let idPo = Number(b.id_po) || null;
	if (idPo) {
		const x = await orderOf(idPo);
		if (!x || Number(x.po.id_supplier) !== Number(s.id) || Number(x.po.id_organization) !== org || ["draft", "cancelled"].includes(x.po.status)) throw httpErr(400, "purchasing.e.po");
		idPo = Number(x.po.id);
	}
	if (Number(b.id_requisition)) {
		const [[r]] = await pool.query(`SELECT id_organization FROM ${T.r} WHERE id = ?`, [Number(b.id_requisition)]);
		if (!r || Number(r.id_organization) !== org) throw httpErr(400, "purchasing.e.not_found");
	}
	if (Number(b.id_contract)) {
		const [[c]] = await pool.query(`SELECT id FROM ${T.c} WHERE id = ? AND id_organization = ? AND id_supplier = ?`, [Number(b.id_contract), org, s.id]);
		if (!c) throw httpErr(400, "purchasing.e.contract");
	}
	// Той самий рахунок двічі — двічі оплата
	const [[dup]] = await pool.query(`SELECT id FROM ${T.b} WHERE id_supplier = ? AND id_organization = ? AND number = ? AND YEAR(date_doc) = ? AND status <> 'cancelled' AND id <> ? LIMIT 1`, [s.id, org, number, Number(b.date_doc.slice(0, 4)), id || 0]);
	if (dup) throw httpErr(409, "purchasing.e.bill_duplicate");
	const row = { id_organization: org, id_supplier: s.id, id_po: idPo, id_requisition: Number(b.id_requisition) || null, id_contract: Number(b.id_contract) || null, id_cashflow_item: Number(b.id_cashflow_item) || null, number, date_doc: b.date_doc, due_date: b.due_date || null, currency: b.currency, net: net.toFixed(4), vat: vat.toFixed(4), total: net.plus(vat).toFixed(4), purpose: C.text(b.purpose, 500), note: C.text(b.note, 1000) };
	if (!id) {
		// Документ, з якого створюють рахунок: ще без рахунку і тієї ж організації
		const src = Number(b.id_edo) ? await require("../documents/edo").billSource(req, b.id_edo) : null;
		if (src && src.id_organization !== org) throw httpErr(400, "purchasing.e.organization");
		const [r] = await pool.query(`INSERT INTO ${T.b} SET ?, status = 'draft', date_add = NOW(), date_edit = NOW()`, [{ ...row, id_user: C.me(req) }]);
		if (src) await require("../documents/edo").linkBill(src.id, r.insertId, s.id);
		return { id: Number(r.insertId) };
	}
	const cur = await rowOf(req, id);
	if (cur.status !== "draft") throw httpErr(409, "purchasing.e.state");
	await approvals().assertEditable(TYPE, id);
	const [r] = await pool.query(`UPDATE ${T.b} SET ?, version = version + 1, date_edit = NOW() WHERE id = ? AND version = ? AND status = 'draft'`, [row, id, Number(b.version) || 0]);
	if (!r.affectedRows) throw httpErr(409, "purchasing.e.version");
	return { id };
}
async function approve(req, id) {
	await C.ready();
	const b = await rowOf(req, id);
	if (b.status !== "draft") throw httpErr(409, "purchasing.e.state");
	await approvals().guard(TYPE, b.id);
	let warning = null;
	const { bill_check: mode } = await C.getSettings();
	if (b.id_po && mode !== "off") {
		const m = await match(b.id_po);
		if (m && m.over_order) {
			if (mode === "block") throw httpErr(409, "purchasing.e.over_order", { sum: `${m.over_order} ${m.currency}` });
			warning = { over: m.over_order, currency: m.currency };
		}
	}
	const [r] = await pool.query(`UPDATE ${T.b} SET status = 'approved', version = version + 1, date_edit = NOW() WHERE id = ? AND status = 'draft' AND version = ?`, [b.id, b.version]);
	if (!r.affectedRows) throw httpErr(409, "purchasing.e.version");
	return { warning };
}
const hasPayments = async (id, q = pool) => Number((await q.query(`SELECT COUNT(*) AS n FROM ${T.bp} x LEFT JOIN ${T.pay} y ON y.id = x.id_payment_order LEFT JOIN ${T.ops} m ON m.id = x.id_operation WHERE x.id_bill = ? AND ((y.id IS NOT NULL AND y.status <> 'cancelled') OR m.status = 'posted')`, [id]))[0][0].n) > 0;
async function setStatus(req, id, status) {
	await C.ready();
	return C.tx(async (conn) => {
		const b = await rowOf(req, id, conn, true);
		const flow = { draft: ["cancelled"], approved: ["draft", "cancelled"], cancelled: ["draft"] };
		if (!flow[b.status].includes(status)) throw httpErr(409, "purchasing.e.state");
		if (b.status === "draft") await approvals().assertEditable(TYPE, b.id);
		if (await hasPayments(b.id, conn)) throw httpErr(409, "purchasing.e.has_payments");
		await conn.query(`UPDATE ${T.b} SET status = ?, version = version + 1, date_edit = NOW() WHERE id = ?`, [status, b.id]);
		return {};
	});
}
async function remove(req, id) {
	await C.ready();
	const b = await rowOf(req, id);
	if (b.status === "approved" || (await hasPayments(b.id))) throw httpErr(409, "purchasing.e.state");
	await approvals().assertEditable(TYPE, b.id);
	await pool.query(`DELETE FROM ${T.b} WHERE id = ? AND status <> 'approved'`, [b.id]);
	await require("../documents/edo").unlinkBill(b.id);
	return {};
}

/* ═══ Оплата ═══ */
/** Рахунки, з яких можна платити, і реквізити постачальника: остання інструкція йому або рахунок з картки контрагента */
async function payOptions(req, id) {
	await C.ready();
	const b = await get(req, id);
	const [accounts] = await pool.query(`SELECT id, name, is_default FROM \`${C.P}money_accounts\` WHERE id_organization = ? AND type = 'bank' AND active = 1 AND currency = ? ORDER BY is_default DESC, id`, [b.id_organization, b.currency]);
	const [[s]] = await pool.query(`SELECT name, tax_number, country, id_client FROM ${T.s} WHERE id = ?`, [b.id_supplier]);
	const [[last]] = await pool.query(`SELECT receiver_name, receiver_code, receiver_account, receiver_bank, receiver_bank_code FROM ${T.pay} WHERE id_supplier = ? AND currency = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`, [b.id_supplier, b.currency]);
	let bank = null;
	if (!last && s.id_client) bank = (await require("../clients/accounting").banks(s.id_client)).find((x) => x.active && (!x.currency || x.currency === b.currency)) || null;
	const [ops] = await pool.query(
		`SELECT m.id, m.number, m.op_date, m.amount, m.description, m.amount - (SELECT COALESCE(SUM(x.amount), 0) FROM ${T.bp} x WHERE x.id_operation = m.id) - (SELECT COALESCE(SUM(x.amount), 0) FROM ${T.bp} x JOIN ${T.pay} y ON y.id = x.id_payment_order WHERE y.id_operation = m.id) AS free
		   FROM ${T.ops} m WHERE m.id_supplier = ? AND m.id_organization = ? AND m.currency = ? AND m.type = 'payment' AND m.status = 'posted' ORDER BY m.op_date DESC LIMIT 100`,
		[b.id_supplier, b.id_organization, b.currency]
	);
	const amount = D(b.left).minus(b.planned);
	return {
		accounts: require("../authorization/access-scope").filter(req, "accounts", accounts).map((a) => ({ id: Number(a.id), name: a.name })),
		receiver: last ? { ...last } : { receiver_name: s.name, receiver_code: s.tax_number || "", receiver_account: bank ? bank.account_number : "", receiver_bank: bank ? bank.bank_name : "", receiver_bank_code: bank ? bank.bank_code : "" },
		country: s.country || "", amount: money.fixedCurrency(amount.sign() > 0 ? amount : 0, b.currency),
		operations: ops.filter((o) => D(o.free).sign() > 0).map((o) => ({ id: Number(o.id), number: o.number, date: ymd(o.op_date), free: money.fixedCurrency(o.free, b.currency), description: o.description || "" })),
	};
}
function payAmount(v, b) {
	const n = C.number(v, "purchasing.e.price", { positive: true });
	if (!n) throw httpErr(400, "purchasing.e.price");
	if (n.gt(D(b.total).minus(b.paid).minus(b.planned))) throw httpErr(409, "purchasing.e.over_bill");
	return n;
}
/** Рахунок під блокуванням із сумами оплат: паралельна оплата не перевищить суму рахунку */
async function lockBill(req, conn, id) {
	const r = await rowOf(req, id, conn, true);
	if (r.status !== "approved") throw httpErr(409, "purchasing.e.not_approved");
	const [[s]] = await conn.query(`SELECT ${PAID} AS paid, ${PLANNED} AS planned FROM ${T.b} b WHERE b.id = ?`, [r.id]);
	return { ...r, ...s };
}
/** Створити платіжну інструкцію (чернетка) на рахунок. b: { id, id_account, amount, date_doc, receiver_*, purpose } */
async function pay(req, b) {
	await C.ready();
	const bill = await rowOf(req, b.id);
	// Зв'язок записується першим і займає суму; інструкцію не створено — зв'язок прибирається
	const link = await C.tx(async (conn) => {
		const x = await lockBill(req, conn, b.id);
		const amount = payAmount(b.amount, x);
		const [r] = await conn.query(`INSERT INTO ${T.bp} SET ?, date_add = NOW()`, [{ id_bill: x.id, amount: amount.toFixed(4), id_user: C.me(req) }]);
		return { id: r.insertId, amount };
	});
	try {
		const [[acc]] = await pool.query(`SELECT id_organization, currency FROM \`${C.P}money_accounts\` WHERE id = ?`, [Number(b.id_account) || 0]);
		if (!acc || Number(acc.id_organization) !== Number(bill.id_organization) || acc.currency !== bill.currency) throw httpErr(400, "purchasing.e.pay_account");
		const r = await require("../finance/payments").save(req, { kind: "supplier", id_account: Number(b.id_account), date_doc: b.date_doc, amount: link.amount.toString(), receiver_name: b.receiver_name, receiver_code: b.receiver_code, receiver_account: b.receiver_account, receiver_bank: b.receiver_bank, receiver_bank_code: b.receiver_bank_code, receiver_country: b.receiver_country, purpose: b.purpose, id_supplier: bill.id_supplier, id_contract: bill.id_contract, id_cashflow_item: bill.id_cashflow_item });
		await pool.query(`UPDATE ${T.bp} SET id_payment_order = ? WHERE id = ?`, [r.id, link.id]);
		return { id_payment_order: r.id, number: r.number };
	} catch (e) {
		await pool.query(`DELETE FROM ${T.bp} WHERE id = ? AND id_payment_order IS NULL`, [link.id]);
		throw e;
	}
}
/** Прив'язати вже проведену оплату. b: { id, id_operation, amount } */
async function linkOperation(req, b) {
	await C.ready();
	const r = await C.tx(async (conn) => {
		const x = await lockBill(req, conn, b.id);
		const [[m]] = await conn.query(`SELECT * FROM ${T.ops} WHERE id = ? FOR UPDATE`, [Number(b.id_operation) || 0]);
		if (!m || m.status !== "posted" || m.type !== "payment" || Number(m.id_supplier) !== Number(x.id_supplier) || Number(m.id_organization) !== Number(x.id_organization) || m.currency !== x.currency) throw httpErr(400, "purchasing.e.operation");
		require("../authorization/access-scope").assert(req, "accounts", m.id_account);
		const [[used]] = await conn.query(`SELECT COALESCE(SUM(l.amount), 0) AS v FROM ${T.bp} l LEFT JOIN ${T.pay} y ON y.id = l.id_payment_order WHERE l.id_operation = ? OR y.id_operation = ?`, [m.id, m.id]);
		const free = D(m.amount).minus(used.v);
		const left = D(x.total).minus(x.paid).minus(x.planned);
		const amount = b.amount ? payAmount(b.amount, x) : money.min(free, left);
		if (amount.sign() <= 0 || amount.gt(free)) throw httpErr(409, "purchasing.e.operation_used");
		await conn.query(`INSERT INTO ${T.bp} SET ?, date_add = NOW()`, [{ id_bill: x.id, id_operation: m.id, amount: amount.toFixed(4), id_user: C.me(req) }]);
		return { id: Number(x.id) };
	});
	await settle();
	return r;
}
/** Відв'язати оплату: операцію — завжди, інструкцію — лише чернетку чи скасовану (сама інструкція лишається) */
async function unlink(req, b) {
	await C.ready();
	const [[x]] = await pool.query(`SELECT x.*, y.status FROM ${T.bp} x LEFT JOIN ${T.pay} y ON y.id = x.id_payment_order WHERE x.id = ?`, [Number(b.id_link) || 0]);
	if (!x) throw httpErr(404, "purchasing.e.not_found");
	await rowOf(req, x.id_bill);
	if (x.id_payment_order && x.status && !["draft", "cancelled"].includes(x.status)) throw httpErr(409, "purchasing.e.state");
	await pool.query(`DELETE FROM ${T.bp} WHERE id = ?`, [x.id]);
	return {};
}

/**
 * Закрити заявки, за якими все завершено: рядки повністю замовлено, замовлення отримано, на кожне замовлення (і на рядки без
 * замовлення) є рахунки, і всі вони оплачені. Після закриття витрата рахується в бюджеті лише за фактом оплати.
 */
async function settle() {
	await C.ready();
	const [reqs] = await pool.query(`SELECT DISTINCT r.id FROM ${T.r} r JOIN ${T.ri} i ON i.id_requisition = r.id JOIN ${T.ro} l ON l.id_item = i.id JOIN ${T.b} b ON b.id_po = l.id_po OR b.id_requisition = r.id WHERE r.status = 'approved' AND b.status = 'approved'`);
	const progress = await require("./requisitions").progress(reqs.map((r) => Number(r.id)));
	let closed = 0;
	for (const { id } of reqs) {
		if (progress.get(Number(id)) !== "full") continue;
		const [links] = await pool.query(`SELECT DISTINCT l.id_po, po.status FROM ${T.ro} l JOIN ${T.ri} i ON i.id = l.id_item LEFT JOIN ${T.po} po ON po.id = l.id_po WHERE i.id_requisition = ? AND (l.id_po IS NULL OR po.status <> 'cancelled')`, [id]);
		const pos = links.filter((l) => l.id_po).map((l) => Number(l.id_po));
		if (links.some((l) => l.id_po && l.status !== "received")) continue;
		const [bills] = await pool.query(`SELECT b.id_po, b.id_requisition, b.status, b.total, ${PAID} AS paid FROM ${T.b} b WHERE b.status <> 'cancelled' AND (b.id_requisition = ?${pos.length ? " OR b.id_po IN (?)" : ""})`, pos.length ? [id, pos] : [id]);
		const covered = pos.every((p) => bills.some((b) => Number(b.id_po) === p)) && (!links.some((l) => !l.id_po) || bills.some((b) => Number(b.id_requisition) === Number(id)));
		if (!covered || bills.some((b) => b.status !== "approved" || D(b.paid).lt(b.total))) continue;
		const [r] = await pool.query(`UPDATE ${T.r} SET status = 'closed', version = version + 1, date_edit = NOW() WHERE id = ? AND status = 'approved'`, [id]);
		closed += r.affectedRows;
	}
	return { closed };
}

/** Усе про закупівлю для картки замовлення постачальнику */
async function forOrder(id, idLang) {
	await C.ready();
	const m = await match(id);
	if (!m) throw httpErr(404, "purchasing.e.not_found");
	const [bills] = await pool.query(`SELECT ${COLS} ${FROM} WHERE b.id_po = ? ORDER BY b.id`, [Number(id)]);
	const [src] = await pool.query(`SELECT DISTINCT r.id, r.number, q.id AS id_rfq, q.number AS rfq FROM ${T.ro} l JOIN ${T.ri} i ON i.id = l.id_item JOIN ${T.r} r ON r.id = i.id_requisition LEFT JOIN ${T.q} q ON q.id = l.id_rfq WHERE l.id_po = ?`, [Number(id)]);
	const [[v]] = await pool.query(`SELECT version FROM ${T.po} WHERE id = ?`, [Number(id)]);
	return { version: Number(v.version), discrepancies: await require("./discrepancies").list(id, idLang), match: m, bills: bills.map(view), requisitions: src.map((s) => ({ id: Number(s.id), number: s.number, id_rfq: s.id_rfq ? Number(s.id_rfq) : null, rfq: s.rfq || "" })) };
}

async function approvalDoc(id) {
	await C.ready();
	const [[b]] = await pool.query(`SELECT b.*, s.name AS supplier FROM ${T.b} b JOIN ${T.s} s ON s.id = b.id_supplier WHERE b.id = ?`, [Number(id)]);
	if (!b) return null;
	return { id_organization: b.id_organization, kind: null, title: `${b.number} · ${b.supplier}`, url: `/finance/bills/?id=${b.id}`, date: ymd(b.date_doc), author: b.id_user, amount: str(b.total), currency: b.currency, ready: b.status === "draft", content: [b.id_supplier, b.id_po, b.id_requisition, b.id_contract, b.id_cashflow_item, b.number, ymd(b.date_doc), ymd(b.due_date), b.currency, str(b.net), str(b.vat), b.purpose] };
}

module.exports = { TYPE, STATUSES, registerTaxDocs, list, get, prefill, save, approve, setStatus, remove, payOptions, pay, linkOperation, unlink, settle, match, forOrder, approvalDoc, _test: { matchMath } };
