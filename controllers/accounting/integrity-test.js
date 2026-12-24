"use strict";

/** Контроль цілісності: пропуски номерів, нові помилки, порівняння документа з проведенням. Запуск: node --test controllers/accounting/integrity-test.js */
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
const numbering = require("./numbering");
const posting = require("./posting");
const { _test: t, CHECKS, FIXES } = require("./integrity");

test("маска номера: частини періоду лічильника сталі, решта — будь-які", () => {
	const y = numbering.masks("JE-{Y}-{N:6}", "year", "2026-12-23");
	assert.equal(y.like, "JE-2026-%");
	assert.equal(y.re.exec("JE-2026-000042")[1], "000042");
	assert.equal(y.re.exec("JE-2025-000042"), null);
	const m = numbering.masks("{ORG}/{M}.{y}_{N}", "year", "2026-12-23");
	assert.equal(m.like, "%/__.26\\_%");
	assert.equal(m.re.exec("TOV/03.26_7")[1], "7");
	assert.equal(numbering.masks("{Y}{N}", "never", "2026-12-23").like, "____%");
});

test("номер, зібраний за форматом, завжди розпізнається маскою", () => {
	for (const [format, reset] of [["JE-{Y}-{N:6}", "year"], ["{ORG}-{y}{M}-{N:4}", "month"], ["{D}.{M}.{Y}/{N}", "day"], ["№{N:3}(а)", "never"]]) {
		const n = numbering.render(format, 17, "2026-12-23", "A+B");
		assert.equal(Number(numbering.masks(format, reset, "2026-12-23").re.exec(n)[1]), 17, format);
	}
});

test("пропущені номери", () => {
	assert.deepEqual(t.missingOf(new Set([1, 2, 4]), 5), { n: 2, first: [3, 5] });
	assert.equal(t.missingOf(new Set(), 1000).first.length, 100);
	assert.equal(t.missingOf(new Set([1, 2, 3]), 3).n, 0);
});

test("сповіщення — лише про нові або більші помилки", () => {
	const e = (n, status = "error") => ({ status, n });
	assert.deepEqual(t.worse({ chain: e(1), money: e(5, "warning") }, {}), ["chain"]);
	assert.deepEqual(t.worse({ documents: e(3) }, { documents: e(3) }), []);
	assert.deepEqual(t.worse({ documents: e(4) }, { documents: e(3) }), ["documents"]);
	assert.deepEqual(t.worse({ chain: e(0, "failed") }, { chain: e(0, "ok") }), ["chain"]);
});

test("різниця менша за половину копійки — округлення", () => {
	assert.equal(t.gap("10.001", "10.004"), null);
	assert.deepEqual(t.gap("10", "12.5"), { expected: "10.00", actual: "12.50", diff: "2.50" });
	assert.equal(t.prevMonth("2026-01-15"), "2025-12-01");
	assert.ok(FIXES.every((c) => CHECKS.includes(c)));
});

test("документ і проведення: без змін, не проведено, змінено, інші правила, зайве", async () => {
	const DOC = { doc_type: "test_doc", ref: "1", id_organization: 1, date: "2026-12-05", vars: { doc: { amount: "100" } } };
	let docs = [DOC];
	let posted = [];
	let rule = { id: 1, id_chart: 1, doc_type: "test_doc", code: "r", version: 1, is_current: 1, active: 1, conditions: null, lines: JSON.stringify([{ dt: "10", ct: "20", amount: "doc.amount" }]) };
	let ruleOn = true;
	const query = pool.query;
	pool.query = async (sql) => {
		if (/accounting_ledgers/.test(sql)) return [[{ id: 7, id_chart: 1 }]];
		if (/accounting_posting_rules/.test(sql)) return [ruleOn ? [rule] : []];
		if (/accounting_journal/.test(sql)) return [posted];
		return [[]];
	};
	posting.registerProvider("test_src", { docTypes: ["test_doc"], load: async () => docs });
	const states = async () => (await posting.compare("test_src", 1)).map((x) => x.state);
	try {
		assert.deepEqual(await states(), ["missing"]);
		// Відбиток чинного документа — з перевірки без запису
		const crypto = require("node:crypto");
		const built = (await posting.dryRun("test_src", 1)).docs[0];
		const fingerprint = crypto.createHash("sha1").update(JSON.stringify({ d: DOC.date, l: built.lines })).digest("hex");
		posted = [{ id: 5, number: "JE-5", id_ledger: 7, id_organization: 1, source_ref: "test_doc:1", fingerprint, rule_refs: "r@1", date_op: DOC.date }];
		assert.deepEqual(await states(), []);
		docs = [{ ...DOC, vars: { doc: { amount: "120" } } }];
		assert.deepEqual(await states(), ["changed"]);
		rule = { ...rule, version: 2 };
		assert.deepEqual(await states(), ["rules"]);
		docs = [];
		assert.deepEqual(await states(), ["extra"]);
		docs = [DOC];
		posted = [];
		ruleOn = false;
		assert.deepEqual(await states(), ["no_rules"]);
	} finally {
		pool.query = query;
		posting.PROVIDERS.delete("test_src");
	}
});
