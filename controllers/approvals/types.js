"use strict";

/**
 * Типи документів ядра для маршрутів погодження (реєстр — controllers/approvals/approvals.js):
 *   stock_document  — складські документи (надходження, списання, інвентаризація…);
 *   journal_entry   — ручні операції журналу проводок;
 *   imprest_report  — авансові звіти;
 *   payment_order   — платіжні інструкції;
 *   purchase_requisition — заявки на закупівлю (погодження бюджету);
 *   budget          — бюджети організацій (чернетка → затверджено);
 *   purchase_bill   — рахунки постачальників;
 *   contract        — договори (чернетка → чинний); contract_addendum — додаткові угоди.
 */
const pool = require("../../config/database/connection_pool");
const P = require("../../config/config").get("configDatabase").prefix;
const { D } = require("../../helpers/money");
const ymd = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString() : String(d)).slice(0, 10) : null);
const num = (v) => (v == null ? null : D(v).toString());

async function stockDocument(id) {
	const [[d]] = await pool.query(`SELECT d.*, COALESCE(w.id_organization, (SELECT o.id FROM \`${P}organizations\` o WHERE o.is_default = 1 LIMIT 1)) AS id_organization FROM \`${P}products_stock_documents\` d LEFT JOIN \`${P}products_warehouses\` w ON w.id = d.id_warehouse WHERE d.id = ?`, [id]);
	if (!d) return null;
	const [items] = await pool.query(`SELECT id_product, id_variant, batch_no, expiry_date, qty, cost_price FROM \`${P}products_stock_documents_items\` WHERE id_document = ? ORDER BY id_product, id_variant, id`, [id]);
	// Сума є, лише коли ціну мають усі рядки: частково заповнені ціни занизили б її
	const priced = items.length && items.every((i) => i.cost_price != null);
	const currency = d.currency || (await require("../orders/currency").getBase());
	return {
		id_organization: d.id_organization, kind: d.type, title: d.number, url: `/catalog/stock/documents/${d.id}/`, date: ymd(d.date_document), author: d.id_user_add,
		amount: priced ? items.reduce((s, i) => s.plus(D(i.qty).times(i.cost_price)), D(0)).toString() : null, currency, ready: d.status === "draft" && items.length > 0,
		content: { type: d.type, wh: d.id_warehouse, to: d.id_warehouse_to, transit: d.id_warehouse_transit || null, supplier: d.id_supplier, ext: d.external_number, currency, date: ymd(d.date_document), items: items.map((i) => [i.id_product, i.id_variant, i.batch_no, ymd(i.expiry_date), num(i.qty), num(i.cost_price)]) },
	};
}

async function journalEntry(id) {
	const [[j]] = await pool.query(`SELECT j.*, l.currency FROM \`${P}accounting_journal\` j JOIN \`${P}accounting_ledgers\` l ON l.id = j.id_ledger WHERE j.id = ? AND j.source_type = 'manual'`, [id]);
	if (!j) return null;
	const lines = typeof j.draft_lines === "string" ? JSON.parse(j.draft_lines) : j.draft_lines;
	return {
		id_organization: j.id_organization, kind: null, title: j.description || `#${j.id}`, url: `/finance/journal/?id=${j.id}`, date: ymd(j.date_op), author: j.created_by, amount: num(j.total), currency: j.currency,
		ready: ["draft", "pending"].includes(j.status), content: { ledger: j.id_ledger, date: ymd(j.date_op), doc: ymd(j.date_doc), description: j.description, lines: lines || null },
	};
}

async function imprestReport(id) {
	const [[r]] = await pool.query(`SELECT * FROM \`${P}imprest_reports\` WHERE id = ?`, [id]);
	if (!r) return null;
	const [lines] = await pool.query(`SELECT line_date, amount, id_cashflow_item, id_supplier, counterparty, document, description FROM \`${P}imprest_report_lines\` WHERE id_report = ? ORDER BY sort_order, id`, [id]);
	return {
		id_organization: r.id_organization, kind: null, title: r.number || `#${r.id}`, url: `/finance/imprest/reports/${r.id}/`, date: ymd(r.report_date), author: r.id_employee, amount: num(r.total), currency: r.currency,
		ready: ["draft", "rejected", "submitted"].includes(r.status) && lines.length > 0,
		content: { account: r.id_account, date: ymd(r.report_date), purpose: r.purpose, lines: lines.map((l) => [ymd(l.line_date), num(l.amount), l.id_cashflow_item, l.id_supplier, l.counterparty, l.document, l.description]) },
	};
}

async function paymentOrder(id) {
	const [[p]] = await pool.query(`SELECT * FROM \`${P}payment_orders\` WHERE id = ?`, [id]);
	if (!p) return null;
	return {
		id_organization: p.id_organization, kind: p.kind, title: `${p.number} · ${p.receiver_name}`, url: `/finance/payments/?id=${p.id}`, date: ymd(p.date_doc), author: p.id_user, amount: num(p.amount), currency: p.currency, ready: p.status === "draft",
		content: [p.id_account, p.kind, p.number, ymd(p.date_doc), ymd(p.date_value), num(p.amount), p.currency, p.receiver_name, p.receiver_code, p.receiver_account, p.receiver_bank, p.receiver_bank_code, p.purpose, typeof p.meta === "string" ? JSON.parse(p.meta) : p.meta],
	};
}

async function contract(id) {
	const [[c]] = await pool.query(`SELECT c.*, COALESCE(cl.display_name, s.name) AS party FROM \`${P}contracts\` c LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = c.id_supplier WHERE c.id = ?`, [id]);
	if (!c) return null;
	return {
		id_organization: c.id_organization, kind: c.kind, title: [c.number, c.party].filter(Boolean).join(" · "), url: `/finance/contracts/${c.id}/`, date: ymd(c.date_sign || c.date_start || c.date_add), author: c.id_user_creator, amount: num(c.amount_total), currency: c.currency, ready: c.status === "draft",
		content: { number: c.number, kind: c.kind, client: c.id_client, supplier: c.id_supplier, currency: c.currency, amount: num(c.amount_total), credit: num(c.credit_limit), terms: [c.payment_terms, c.payment_days, num(c.prepay_percent)], dates: [ymd(c.date_start), ymd(c.date_end), Number(c.auto_renew)] },
	};
}
async function contractAddendum(id) {
	const [[a]] = await pool.query(`SELECT a.*, c.number AS contract, c.id_organization, c.kind, c.currency, c.amount_total, COALESCE(cl.display_name, s.name) AS party FROM \`${P}contracts_addenda\` a JOIN \`${P}contracts\` c ON c.id = a.id_contract LEFT JOIN \`${P}clients\` cl ON cl.id = c.id_client LEFT JOIN \`${P}products_suppliers\` s ON s.id = c.id_supplier WHERE a.id = ?`, [id]);
	if (!a) return null;
	const changes = typeof a.changes === "string" ? JSON.parse(a.changes) : a.changes;
	return {
		id_organization: a.id_organization, kind: a.kind, title: [`${a.contract} / ${a.number}`, a.party].filter(Boolean).join(" · "), url: `/finance/contracts/${a.id_contract}/?addendum=${a.id}`, date: ymd(a.date_from), author: a.id_user, amount: num("amount_total" in changes ? changes.amount_total : a.amount_total), currency: a.currency, ready: a.status === "draft",
		content: { number: a.number, from: ymd(a.date_from), changes },
	};
}

module.exports = (register) => {
	const STOCK = ["receipt", "transfer", "writeoff", "inventory", "return", "supplier_return", "adjustment", "assembly", "disassembly", "revaluation", "issue", "processing"];
	register("stock_document", {
		kinds: STOCK,
		kindLabel: (k) => `catalog.stock.types.${k}`,
		load: stockDocument,
		complete: async (id, req) => {
			const [[d]] = await pool.query(`SELECT version FROM \`${P}products_stock_documents\` WHERE id = ?`, [id]);
			return require("../catalog/products/stock-documents").post(id, { version: d.version }, { idUser: Number(req.user.userId || req.user.id) });
		},
	});
	register("journal_entry", {
		load: journalEntry,
		complete: (id, req) => require("../accounting/journal").approve(req, id, true),
		rejected: (id) => pool.query(`UPDATE \`${P}accounting_journal\` SET status = 'draft' WHERE id = ? AND status = 'pending'`, [id]),
	});
	register("imprest_report", {
		load: imprestReport,
		complete: (id, req) => require("../finance/imprest").approve(req, id, true),
		rejected: (id, req, comment) => require("../finance/imprest").returned(id, comment),
	});
	const CONTRACTS = ["sale", "purchase", "service", "agency", "loan", "lease", "other"];
	const contractKind = (k) => `contracts.kind.${k}`;
	register("contract", { kinds: CONTRACTS, kindLabel: contractKind, load: contract, complete: (id) => require("../finance/contracts").activate(id) });
	register("contract_addendum", { kinds: CONTRACTS, kindLabel: contractKind, load: contractAddendum, complete: (id, req) => require("../finance/contract-terms").activateAddendum(req, id) });
	const BUDGETS = require("../finance/budgets");
	register("budget", { kinds: Object.keys(BUDGETS.KINDS), kindLabel: (k) => `budgets.kind.${k}`, load: (id) => BUDGETS.approvalDoc(id), complete: (id, req) => BUDGETS.approve(req, id) });
	register("purchase_requisition", { load: (id) => require("../purchasing/requisitions").approvalDoc(id), complete: (id, req) => require("../purchasing/requisitions").approve(req, id) });
	register("purchase_bill", { load: (id) => require("../purchasing/bills").approvalDoc(id), complete: (id, req) => require("../purchasing/bills").approve(req, id) });
	register("payment_order", { kinds: ["supplier", "tax", "employee", "client", "other"], kindLabel: (k) => `payments.kind.${k}`, load: paymentOrder, complete: (id, req) => require("../finance/payments").markReady(req, id) });
};
