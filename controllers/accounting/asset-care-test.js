"use strict";
/**
 * Тести без бази: малоцінні необоротні активи (100 % і 50 / 50), ремонти й ТО, МШП в експлуатації, проведення списання боргів,
 * оновлення типових правил.
 * Запуск: node --test controllers/accounting/asset-care-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const db = { log: [], handler: () => [[]] };
const conn = {
	async query(sql, p) {
		const s = sql.replace(/\s+/g, " ").trim();
		db.log.push([s, p]);
		return db.handler(s, p) || [[]];
	},
	async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
};
conn.getConnection = async () => conn;
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return conn;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, info() {}, warn() {} };
	if (/(^|\/)periods$/.test(req)) return { assertOpen: async () => {}, ready: async () => {}, setEntriesCheck() {} };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	return orig.call(this, req, parent, ...rest);
};
const posting = require("./posting");
const assets = require("./assets");
const care = require("./asset-care");
const use = require("./in-use");
const sp = require("../finance/settlements-postings");
const { D } = require("../../helpers/money");
const REQ = { user: { userId: 1, organizations: null } };

/** Актив із заданим нарахуванням: stateOf читає події і суму амортизації */
const asset = (x) => ({ id: 1, id_organization: 1, kind: "low_value", method: "full", cost: "5000", salvage: "0", useful_months: 1, status: "in_service", date_in_service: "2026-03-10", depreciation_start: "same_month", ...x });
const accrued = (acc, n) => (s) => (/AS dcost/.test(s) ? [[{ dcost: "0", impair: "0" }]] : /AS acc, COUNT/.test(s) ? [[{ acc, n }]] : [[]]);

test("МНМА 100 %: уся вартість у місяці введення, далі нічого", async () => {
	db.handler = accrued("0", 0);
	assert.equal((await assets.calcAsset(conn, asset(), "2026-03")).amount.toString(), "5000");
	assert.equal(await assets.calcAsset(conn, asset(), "2026-02"), null);
	db.handler = accrued("5000", 1);
	assert.equal(await assets.calcAsset(conn, asset(), "2026-04"), null);
});

test("МНМА 50 / 50: половина спершу, решта під час вибуття", async () => {
	const a = asset({ method: "half", cost: "5001" });
	db.handler = accrued("0", 0);
	const first = (await assets.calcAsset(conn, a, "2026-03")).amount;
	assert.equal(first.toString(), "2500.5");
	db.handler = accrued("2500.5", 1);
	assert.equal(await assets.calcAsset(conn, a, "2026-04"), null);
	const st = await assets.stateOf(conn, a, "2026-09-01");
	assert.equal(assets.finalOf(a, st).toString(), "2500.5");
	assert.equal(assets.finalOf({ ...a, method: "straight_line" }, st).toString(), "0");
});

test("періодичність і нагадування про роботи", () => {
	assert.equal(care.plusMonths("2026-01-31", 1), "2026-02-28");
	assert.equal(care.plusMonths("2026-11-15", 3), "2027-02-15");
	assert.equal(care.plusMonths("2026-12-31", 12), "2027-12-31");
	assert.deepEqual(["2026-05-07", "2026-05-08", "2026-05-10", "2026-05-11", "2026-05-17"].map((d) => care.remindOn("2026-05-10", d)), [true, false, true, false, true]);
});

test("виконана робота: вартість, наступна за періодичністю, черга проведень", async () => {
	db.log = [];
	db.handler = (s) => {
		if (/FROM `t_fa_repairs` WHERE id = \?/.test(s)) return [[{ id: 7, id_asset: 1, kind: "maintenance", title: "Заміна фільтра", status: "planned", period_months: 6, id_supplier: 3 }]];
		if (/FROM `t_fa_assets`/.test(s)) return [[asset()]];
		return [[]];
	};
	const r = await care.complete(REQ, { id: 7, date: "2026-03-20", amount: "1 200,50".replace(" ", "") });
	assert.equal(r.next, "2026-09-20");
	const upd = db.log.find(([s]) => /SET status = 'done'/.test(s));
	assert.equal(upd[1][1], "1200.5");
	assert.ok(db.log.some(([s, p]) => /INSERT INTO `t_accounting_outbox`/.test(s) && p[0] === "fa_repair" && p[1] === 7));
	await assert.rejects(care.complete(REQ, { id: 7, date: "2026-03-20", amount: "-5" }), (e) => e.message === "fa.e.amount");
});

test("МШП: у реєстр — лише малоцінні; списати більше за залишок не можна; скасування після руху заборонено", async () => {
	db.log = [];
	db.handler = (s) => (/accounting_type = 'low_value'/.test(s) ? [[{ id: 11 }]] : /id_organization FROM `t_products_warehouses`/.test(s) ? [[{ id_organization: 2 }]] : [[]]);
	const n = await use.issued(conn, { id: 5, id_warehouse: 1, id_employee: 4, id_department: null, date_document: "2026-03-01" }, [{ id_product: 11, id_variant: 0, qty: 3 }, { id_product: 12, id_variant: 0, qty: 9 }]);
	assert.equal(n, 1);
	const row = db.log.find(([s]) => /INSERT INTO `t_inventory_in_use`/.test(s))[1][0][0];
	assert.deepEqual(row.slice(0, 9), [2, 5, 11, 0, 3, 3, 4, null, "2026-03-01"]);
	db.handler = (s) => (/FROM `t_inventory_in_use` WHERE id = \?/.test(s) ? [[{ id: 1, id_organization: 2, qty: "3", qty_left: "2", date_issue: "2026-03-01" }]] : [[]]);
	await assert.rejects(use.move(REQ, { id: 1, type: "writeoff", date: "2026-04-01", qty: "3", reason: "зламано" }), (e) => e.message === "fa.e.use_left" && e.vars.n === "2");
	await assert.rejects(use.move(REQ, { id: 1, type: "writeoff", date: "2026-04-01", qty: "1" }), (e) => e.message === "fa.e.use_reason");
	db.handler = () => [[{ id: 1, qty: "3", qty_left: "2" }]];
	await assert.rejects(use.cancelled(conn, 5), (e) => e.status === 409);
});

test("проведення боргів: резерв не більший за суму, напрям взаємозаліку за знаком", () => {
	const r = { id: 1, id_organization: 1, party_type: "client", id_party: 5, currency: "UAH", amount: "-1000", kind: "writeoff", doc_date: "2026-03-01", meta: '{"basis":"limitation","reserve":"600"}' };
	const w = sp.docOf(r, null, D("1000"), { reserveAccount: "38" });
	assert.equal(w.doc_type, "debt_writeoff");
	assert.deepEqual([w.vars.debt.reserve, w.vars.debt.expense, w.vars.debt.party_client], ["600", "400", 5]);
	assert.equal(sp.docOf({ ...r, meta: { reserve: "5000" } }, null, D("1000")).vars.debt.expense, "0");
	assert.equal(sp.docOf({ ...r, party_type: "supplier", amount: "250", meta: null }, null, D("250")).doc_type, "payable_writeoff");
	const pair = { party_type: "supplier", id_party: 7 };
	const o = sp.docOf({ ...r, kind: "offset", amount: "-300", meta: null }, pair, D("300")).vars.debt;
	assert.deepEqual([o.dt_type, o.dt_supplier, o.ct_type, o.ct_client], ["supplier", 7, "client", 5]);
	assert.equal(sp.docOf({ ...r, kind: "offset" }, null, D("300")), null);
	assert.equal(sp.docOf({ ...r, kind: "claim", amount: "50" }, null, D("50")).doc_type, "claim_issued");
});

test("типові правила: змінене шаблоном оновлюється новою версією, змінене людиною лишається", async () => {
	const line = { dt: "10", ct: "20", amount: "order.net_base" };
	const tpl = (code) => ({ code, doc_type: "order_sale", names: { en: code }, lines: [line] });
	posting.registerRuleTemplate("zz", [tpl("same"), tpl("old"), tpl("mine"), tpl("fresh")]);
	const row = (code, lines, x = {}) => ({ id: 1, code, version: 2, doc_type: "order_sale", name: code, condition_expr: null, sort_order: 0, lines, active: 1, package: "ua", id_user: null, ...x });
	const have = { same: row("same", [{ amount: "order.net_base", ct: "20", dt: "10" }]), old: row("old", [{ ...line, ct: "10" }], { active: 0 }), mine: row("mine", [{ ...line, ct: "10" }], { id_user: 3 }) };
	db.log = [];
	db.handler = (s, p) => {
		if (/FROM `t_users_permissions_pages` WHERE slug/.test(s)) return [[{ id: 1 }]];
		if (/SELECT id, code FROM `t_accounting_charts`/.test(s)) return [[{ id: 1, code: "zz" }]];
		if (/FROM `t_accounting_accounts` WHERE id_chart/.test(s)) return [[{ code: "10" }, { code: "20" }]];
		if (/SELECT \* FROM `t_accounting_posting_rules`/.test(s)) return [have[p[1]] ? [have[p[1]]] : []];
		return [[]];
	};
	const r = await posting.installDefaults(1);
	assert.deepEqual(r, { added: 1, updated: 1, kept: ["mine"] });
	const ins = db.log.filter(([s]) => /INSERT INTO `t_accounting_posting_rules`/.test(s));
	assert.equal(ins.length, 2);
	assert.equal(ins[0][1][2], 3); // версія
	assert.equal(ins[0][1][10], 0); // вимкнене правило лишається вимкненим
});
const fa = require("./assets");

test("нарахування: активи з окремим рахунком зносу — власною групою, решта — разом", () => {
	const row = (account, amount) => ({ kind: "tangible", account, id_department: 1, purpose: "admin", amount, n: 1 });
	const g = fa.depGroups([row(null, "10"), row("103", "20"), row("100", "5")], { depreciation: { 100: "135" } });
	assert.deepEqual(g.map((x) => [x.account_dep, x.amount, x.n]), [["", "30", 2], ["135", "5", 1]]);
	assert.equal(fa.assetVars({ id: 1, kind: "tangible", account: "100", cost: "1" }, { depreciation: { 100: "135" } }).account_dep, "135");
	assert.equal(fa.assetVars({ id: 1, kind: "tangible", cost: "1" }).account, "");
});
