"use strict";
/**
 * Тести без бази: комісійна торгівля, чужі товари поза балансом, переробка.
 * Запуск: node --test controllers/accounting/commission-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const db = { q: [], writes: [] };
async function query(sql, p) {
	const s = sql.replace(/\s+/g, " ").trim();
	if (/^(INSERT|DELETE|UPDATE)/.test(s)) return db.writes.push([s, p]) && [{ affectedRows: 1, insertId: 7 }];
	for (const [re, rows] of db.q) if (re.test(s)) return [typeof rows === "function" ? rows(p, s) : rows];
	return [[]];
}
const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query, getConnection: async () => conn };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	if (/organizations\/organizations$/.test(req)) return { defaultId: async () => 1 };
	if (/finance\/settlements$/.test(req)) return { syncCommission: async (c, r) => (db.settled = r), getSettings: async () => ({}) };
	if (req === "./charts") return { ready: async () => {} };
	if (req === "./periods") return { assertOpen: async () => {} };
	if (req === "./policies") return { resolver: async () => () => ({ inventory: { method: "average", allocation: "value" } }) };
	return orig.call(this, req, parent, ...rest);
};
const ig = require("./item-groups");
const inventory = require("./inventory");
const commission = require("./commission");
const vd = require("../../validator/catalog/products/stock-documents");

const LEDGER = [/accounting_ledgers` l JOIN/, [{ id_chart: 1, code: "x" }]];
const WAREHOUSES = { 10: "own", 20: "consignee", 30: "processing", 40: "consigned", 50: "custody" };
const WH = [/SELECT id, type, id_supplier FROM/, (p) => p[0].map((id) => ({ id, type: WAREHOUSES[id], id_supplier: id === 40 ? 4 : null }))];
ig.registerWarehouses("x", { consignee: { stock: "283" }, processing: { stock: "206" }, consigned: { off: "024" }, custody: { off: "023" } });

test("рядки звіту: частка рядка у замовленні зі знижкою, податком і доставкою; повернення — мінус", () => {
	const prices = commission.unitPrices(
		[{ id: 1, total: "1320", total_base: "1320", total_tax: "220", total_shipping: "100", currency_rate: "1" }],
		[{ id_order: 1, id_product: 5, id_variant: 0, quantity: "4", total: "800" }, { id_order: 1, id_product: 6, id_variant: 0, quantity: "1", total: "200" }]
	);
	// 1320 × 800 / 1100 = 960 за 4 од.
	const { lines, missing } = commission.linesOf(
		[{ id: 1, ref_id: 1, id_product: 5, id_variant: 0, qty: "-4", date_add: "2026-03-05" }, { id: 2, ref_id: 1, id_product: 5, id_variant: 0, qty: "1", date_add: "2026-03-08" }, { id: 3, ref_id: 1, id_product: 9, id_variant: 0, qty: "-1", date_add: "2026-03-08" }],
		prices
	);
	assert.deepEqual(lines.map((l) => [l.qty, l.gross, l.vat]), [["4", "960", "160"], ["-1", "-240", "-40"]]);
	assert.equal(missing.length, 1);
});

test("підсумки: відсоток, введена винагорода, податок у винагороді, обмеження", () => {
	const lines = [{ gross: "960", vat: "160" }, { gross: "-240", vat: "-40" }];
	assert.deepEqual(commission.compute(lines, { percent: "10", vat_rate: "20", party_vat: true }), { gross: "720", vat: "120", percent: "10", commission: "72", commission_vat: "12" });
	assert.equal(commission.compute(lines, { percent: "10", commission: "50,5" }).commission, "50.5");
	assert.equal(commission.compute(lines, { percent: "10" }).vat, "0", "комітент не платник податку");
	assert.throws(() => commission.compute(lines, { commission: "721" }), /commission_amount/);
	assert.throws(() => commission.compute(lines, { commission: "10", commission_vat: "11" }), /commission_amount/);
	assert.throws(() => commission.compute(lines, { percent: "101" }), /commission_amount/);
	assert.equal(commission.compute([{ gross: "-240", vat: "-40" }], { percent: "10" }).commission, "-24", "період лише з поверненнями");
});

const req = { user: { userId: 1 } };
const body = { id_warehouse: 40, from: "2026-03-01", to: "2026-03-31", date: "2026-03-31", percent: "10", vat_rate: "", party_vat: false };
const sales = (type, orders) => [
	[/SELECT id, name, type, id_organization, id_supplier, commission_percent/, [{ id: 40, name: "w", type, id_organization: 1, id_supplier: 4, commission_percent: "10" }]],
	[/FROM `t_products_stock_movements` m LEFT JOIN `t_commission_reports_items`/, orders.map((o, i) => ({ id: i + 1, ref_id: o.id, id_product: 5, id_variant: 0, qty: "-1", date_add: "2026-03-05 10:00:00" }))],
	[/SELECT id, reference, id_client/, orders],
	[/AND id_product IS NOT NULL/, orders.map((o) => ({ id_order: o.id, id_product: 5, id_variant: 0, quantity: "1", total: "100" }))],
];
const order = (id, client) => ({ id, reference: `R${id}`, id_client: client, id_client_org: null, total: "100", total_base: "100", total_tax: "0", total_shipping: "0", currency_rate: "1" });

test("звіт комісіонера: борг комітенту, номер, рядки за рухами", async () => {
	db.writes = [];
	db.q = sales("consigned", [order(1, 8), order(2, 9)]);
	const r = await commission.save(req, body);
	assert.deepEqual(r, { id: 7, number: "CMR-000007" });
	assert.equal(db.settled.direction, "issued");
	assert.equal(db.settled.id_party, 4);
	assert.equal(db.settled.gross, "200");
	assert.equal(db.settled.commission, "20");
	const items = db.writes.find(([s]) => /INSERT INTO `t_commission_reports_items`/.test(s))[1][0];
	assert.deepEqual(items.map((x) => x[1]), [1, 2]);
	assert.ok(db.writes.some(([, p]) => p && p[0] === "commission_report"), "звіт у черзі проведення");
});

test("звіт від комісіонера: один покупець — комісіонер; порожній період і рання дата — помилки", async () => {
	db.q = sales("consignee", [order(1, 8), order(2, 9)]);
	await assert.rejects(commission.save(req, body), /commission_clients/);
	db.q = sales("consignee", [order(1, 8)]);
	await commission.save(req, body);
	assert.deepEqual([db.settled.direction, db.settled.id_party], ["received", 8]);
	await assert.rejects(commission.save(req, { ...body, date: "2026-03-15" }), /commission_date/);
	db.q = sales("consignee", []);
	await assert.rejects(commission.save(req, body), /commission_empty/);
	db.q = sales("own", []);
	await assert.rejects(commission.save(req, body), /commission_warehouse/);
});

test("рахунки складів: комісіонер і переробник — власні рахунки, чужі товари — поза балансом", async () => {
	db.q = [LEDGER, WH];
	const wh = await ig.warehouseAccounts(1, [10, 20, 40]);
	assert.deepEqual(wh.get(20), { type: "consignee", foreign: false, stock: "283", off: "", supplier: null });
	assert.deepEqual(wh.get(40), { type: "consigned", foreign: true, stock: "", off: "024", supplier: 4 });
	assert.deepEqual(
		inventory.foreignBy([{ id_warehouse: 40, amount: "100" }, { id_warehouse: 40, amount: "-30" }, { id_warehouse: 10, amount: "5" }], wh),
		[{ account: "024", supplier: 4, warehouse: 40, in: "100", out: "30" }]
	);
	// Рахунок складу має перевагу над рахунком групи
	const by = await ig.split(1, [{ id_product: 1, acc: "283", amount: "5" }, { id_product: 1, amount: "7" }], ["amount"]);
	assert.deepEqual(by.map((x) => [x.acc_stock, x.amount]), [["", "7"], ["283", "5"]]);
});

const posting = require("./posting");
const load = (id) => posting.PROVIDERS.get("stock_doc").load(id);
const stockDoc = (d, vals) => [
	LEDGER, WH,
	[/w2.type AS wh_to_type FROM/, [{ id: 1, number: "D-1", status: "posted", date_document: "2026-03-05", id_organization: 1, ...d }]],
	[/SELECT type, amount, id_warehouse, id_product FROM/, vals],
	[/SELECT amount, id_warehouse FROM/, vals],
];
test("проведення документів: передача на комісію, приймання чужих товарів, переробка", async () => {
	db.q = stockDoc({ type: "transfer", id_warehouse: 10, id_warehouse_to: 20, wh_type: "own", wh_to_type: "consignee" }, [{ type: "transfer_out", amount: "-50", id_warehouse: 10, id_product: 1 }, { type: "transfer_in", amount: "50", id_warehouse: 20, id_product: 1 }]);
	let [doc] = await load(1);
	assert.deepEqual(doc.vars.doc.by.map((x) => [x.acc_from, x.acc_to, x.amount]), [["", "283", "50"]]);
	db.q = stockDoc({ type: "receipt", id_warehouse: 40, id_supplier: 4, wh_type: "consigned" }, [{ type: "receipt", amount: "100", id_warehouse: 40, id_product: 1 }]);
	const docs = await load(1);
	assert.deepEqual(docs.map((x) => x.doc_type), ["stock_foreign"]);
	db.q = stockDoc({ type: "processing", id_warehouse: 30, id_warehouse_to: 10, id_supplier: 4, fee_amount: "20", wh_type: "processing" }, [
		{ type: "processing_out", amount: "-100", id_warehouse: 30, id_product: 1 }, { type: "processing_in", amount: "119.99", id_warehouse: 10, id_product: 2 },
	]);
	[doc] = await load(1);
	assert.equal(doc.doc_type, "stock_processing");
	assert.deepEqual(doc.vars.doc.inputs.map((x) => [x.acc_stock, x.amount]), [["206", "100"]]);
	assert.deepEqual(doc.vars.doc.outputs.map((x) => x.amount), ["120"], "вартість продукції = матеріали + послуги");
});

test("вартість продукції: матеріали й послуги за частками; без оцінки матеріалів — чекає", async () => {
	assert.deepEqual(inventory.outputShares([{ qty: "3", share: null }, { qty: "1", share: null }]).map(String), ["0.75", "0.25"]);
	assert.deepEqual(inventory.outputShares([{ qty: "3", share: "50" }, { qty: "1", share: "50" }]).map(String), ["0.5", "0.5"]);
	let valued = null;
	const q = (n, sum) => [
		LEDGER, WH,
		[/FROM `t_products_stock_movements` m JOIN `t_products_warehouses` w/, [{ id: 9, id_warehouse: 10, type: "processing_in", qty: "10", cost_price: null, ref_type: "stock_document", ref_id: 3, comment: null, date_add: "2026-03-05 10:00:00", id_organization: 1, wh_type: "own" }]],
		[/SELECT fee_amount/, [{ fee_amount: "50" }]],
		[/SELECT id_product, id_variant, qty, share, role/, [{ id_product: 1, id_variant: 0, qty: "2", share: null, role: "in" }, { id_product: 2, id_variant: 0, qty: "10", share: null, role: "out" }]],
		[/COUNT\(DISTINCT id_product, id_variant\)/, [{ n, a: sum }]],
		[/SELECT cost_price AS cost FROM/, [{ cost: "7" }]],
	];
	const run = async (n, sum) => {
		db.writes = [];
		db.q = q(n, sum);
		await inventory.valueItem(2, 0);
		valued = db.writes.find(([s]) => /INSERT INTO `t_inventory_valuation`/.test(s))[1][0][0];
		return [valued[10], valued[11]];
	};
	assert.deepEqual(await run(1, "100"), ["15", "150"]);
	assert.deepEqual(await run(0, "0"), ["7", "70"], "матеріали ще не оцінені — відома собівартість, далі черга перерахує");
});

test("перевірка документа переробки", () => {
	const check = vd.validateDocument;
	const base = { header: { type: "processing", id_warehouse: 30, id_warehouse_to: 10, id_supplier: 4, fee_amount: 20, date_document: "2026-03-05" }, items: [{ id_product: 1, id_variant: 0, qty: 2, role: "in" }, { id_product: 2, id_variant: 0, qty: 1, role: "out" }] };
	const ok = (x) => check({ header: { ...x.header }, items: x.items.map((i) => ({ share: null, batch_no: null, serials: [], ...i })) }).valid;
	assert.equal(ok(base), true);
	assert.equal(ok({ ...base, items: [base.items[0]] }), false, "немає продукції");
	assert.equal(ok({ ...base, header: { ...base.header, id_supplier: null } }), false, "послуги без переробника");
	assert.equal(ok({ ...base, items: [...base.items, { id_product: 1, id_variant: 0, qty: 1, role: "out", batch_no: "x" }] }), false, "товар і матеріал, і продукція");
});
