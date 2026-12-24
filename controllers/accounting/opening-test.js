"use strict";

/** Початкові залишки: перевірка рядка, розділи рахунків, різниця боргів, проводки, документи до дати початку. Запуск: node --test controllers/accounting/opening-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const pool = { query: async () => [[]] };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const posting = require("./posting");
const { clean, sectionOf, debtDeltas, totalsOf, lineOf, objectKey } = require("./opening")._test;

const dims = (...codes) => codes.map((code) => ({ code, required: false }));
const LIST = [
	{ code: "311", type: "asset", dims: dims("money_account") },
	{ code: "312", type: "asset", currency: true, dims: dims("money_account") },
	{ code: "361", type: "asset", dims: dims("client", "contract", "document") },
	{ code: "281", type: "asset", quantity: true, dims: dims("warehouse", "product") },
	{ code: "152", type: "asset", dims: dims("supplier") },
	{ code: "104", type: "asset", dims: dims("department") },
	{ code: "401", type: "equity", dims: [] },
	{ code: "023", type: "off_balance", dims: dims("supplier", "product") },
];
const accounts = new Map(LIST.map((a) => [a.code, { ...a, section: sectionOf(a, new Set(["104"])) }]));

test("розділ визначає рахунок", () => {
	assert.deepEqual([...accounts.values()].map((a) => a.section), ["money", "money", "debt", "stock", "other", "assets", "other", "other"]);
});

test("рядок: числа, валюта, обов'язкова аналітика", () => {
	const r = clean({ account: "312", side: "dt", amount: "4 200,50", currency: "usd", amount_cur: "100", qty: "5", dims: { money_account: "7", client: 3 } }, accounts, "UAH");
	assert.deepEqual(r, { section: "money", account: "312", side: "dt", amount: "4200.50", currency: "USD", amount_cur: "100.0000", qty: null, dims: { money_account: 7 }, comment: null });
	assert.equal(clean({ account: "401", side: "ct", amount: "5", currency: "UAH" }, accounts, "UAH").currency, "");
	const bad = (b, re) => assert.throws(() => clean({ side: "dt", amount: "1", ...b }, accounts, "UAH"), re);
	bad({ account: "999" }, /e\.account$/);
	bad({ account: "401", side: "x" }, /e\.side/);
	bad({ account: "401", amount: "0" }, /e\.amount$/);
	bad({ account: "401", amount: "-5" }, /e\.number/);
	bad({ account: "401", amount: "1e5" }, /e\.number/);
	bad({ account: "401", currency: "USD", amount_cur: "1" }, /e\.currency_account/);
	bad({ account: "312", currency: "USD", dims: { money_account: 7 } }, /e\.amount_cur/);
	bad({ account: "311" }, /e\.dim_required/);
	bad({ account: "361", dims: { contract: 5 } }, /e\.dim_required/);
});

test("борги: у регістр іде лише різниця з документом", () => {
	const row = (side, amount, d, currency = "", cur = null) => ({ side, amount, currency, amount_cur: cur, dims: d });
	const out = debtDeltas(
		[row("dt", "1000", { client: 1 }), row("ct", "300", { client: 1 }), row("ct", "4200", { supplier: 2, contract: 9 }, "USD", "100"), row("dt", "50", { client: 3 })],
		[{ party_type: "client", id_party: 1, id_contract: 0, currency: "UAH", amount: "500" }, { party_type: "client", id_party: 3, id_contract: 0, currency: "UAH", amount: "50" }, { party_type: "client", id_party: 4, id_contract: 0, currency: "UAH", amount: "7" }],
		"UAH"
	);
	assert.deepEqual(out.map((x) => [x.party_type, x.id_party, x.id_contract, x.currency, x.amount.toString()]), [["client", 1, null, "UAH", "200"], ["supplier", 2, 9, "USD", "-100"]]);
});

test("проводки: допоміжний рахунок, забалансові — окремо від балансу", () => {
	const row = { account: "281", side: "dt", amount: "10.00", currency: "", amount_cur: null, qty: "2", dims: '{"warehouse":1}', comment: null };
	assert.deepEqual(lineOf(row, accounts, "00"), { dt: "281", ct: "000", amount: "10.00", currency: null, amount_cur: null, qty: "2", dt_dims: { warehouse: 1 }, comment: null });
	assert.deepEqual([lineOf({ ...row, account: "401", side: "ct" }, accounts, "00")].map((x) => [x.dt, x.ct, x.ct_dims])[0], ["000", "401", { warehouse: 1 }]);
	assert.equal(lineOf({ ...row, account: "023" }, accounts, "00").ct, "00");
	assert.throws(() => lineOf({ ...row, account: "023" }, accounts, ""), /e\.off/);
	const s = totalsOf([{ section: "stock", account: "281", side: "dt", n: 2, amount: "10" }, { section: "other", account: "401", side: "ct", n: 1, amount: "10" }, { section: "other", account: "023", side: "dt", n: 1, amount: "99" }], accounts);
	assert.deepEqual([s.dt.toString(), s.ct.toString(), s.off, s.sections.other.n], ["10", "10", 1, 2]);
	assert.equal(objectKey("debt", { dims: { supplier: 2 }, currency: "USD" }), "supplier:2:0:USD");
});

test("документ до дати початку обліку не проводиться, а проведений — зайвий у книзі", async () => {
	let start = "2026-12-01";
	let posted = [];
	const rule = { id: 1, id_chart: 1, doc_type: "test_doc", code: "r", version: 1, is_current: 1, active: 1, lines: JSON.stringify([{ dt: "10", ct: "20", amount: "doc.amount" }]) };
	const query = pool.query;
	pool.query = async (sql) => {
		if (/accounting_ledgers/.test(sql)) return [[{ id: 7, id_chart: 1, date_start: start }]];
		if (/accounting_posting_rules/.test(sql)) return [[rule]];
		if (/accounting_journal/.test(sql)) return [posted];
		return [[]];
	};
	posting.registerProvider("test_src", { docTypes: ["test_doc"], load: async () => [{ doc_type: "test_doc", ref: "1", id_organization: 1, date: "2026-11-30", vars: { doc: { amount: "5" } } }] });
	try {
		assert.deepEqual(await posting.compare("test_src", 1), []);
		assert.equal((await posting.dryRun("test_src", 1)).docs[0].error, "before_start");
		posted = [{ id: 5, number: "JE-5", id_ledger: 7, id_organization: 1, source_ref: "test_doc:1", fingerprint: "x", rule_refs: "r@1", date_op: "2026-11-30" }];
		assert.deepEqual((await posting.compare("test_src", 1)).map((x) => x.state), ["extra"]);
		posted = [];
		start = null;
		assert.deepEqual((await posting.compare("test_src", 1)).map((x) => x.state), ["missing"]);
	} finally {
		pool.query = query;
		posting.PROVIDERS.delete("test_src");
	}
});
