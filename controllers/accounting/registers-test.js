"use strict";
/**
 * Тести без бази: поділ періоду на підсумки і проводки, фільтри й групування за вимірами, головна книга,
 * особиста дата заборони, типові операції, зміни "заднім числом".
 * Запуск: node --test controllers/accounting/registers-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const db = { q: [], on: [] };
const pool = {
	async query(sql, p) {
		db.q.push([sql, p]);
		for (const [re, v] of db.on) if (re.test(sql)) return [typeof v === "function" ? v(sql, p) : v];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const rp = require("./reports");
const periods = require("./periods");
const journal = require("./journal");
const impact = require("./impact");
const T = rp._test;
const PAGES = [/users_permissions_pages/, [{ id: 1 }]];
const ACC = [
	{ id: 1, code: "36", id_parent: null, name: "Покупці" },
	{ id: 2, code: "361", id_parent: 1, name: "Вітчизняні" },
	{ id: 3, code: "70", id_parent: null, name: "Дохід" },
	{ id: 4, code: "702", id_parent: 3, name: "Товари" },
	{ id: 5, code: "31", id_parent: null, name: "Рахунки" },
];
const LEDGER = [/FROM `t_accounting_ledgers` WHERE id = \?/, [{ id: 9, id_organization: 2, id_chart: 1, name: "Основна", currency: "UAH" }]];
const req = { user: { userId: 7 }, getLocale: () => "uk" };

test("поділ періоду: повні місяці — з підсумків, краї — з проводок", () => {
	assert.deepStrictEqual(T.splitRange("2026-01-15", "2026-04-10"), { full: ["2026-02-01", "2026-03-01"], parts: [["2026-01-15", "2026-01-31"], ["2026-04-01", "2026-04-10"]] });
	assert.deepStrictEqual(T.splitRange("2026-03-01", "2026-03-31"), { full: ["2026-03-01", "2026-03-01"], parts: [] });
	assert.deepStrictEqual(T.splitRange("2026-03-05", "2026-03-20"), { full: null, parts: [["2026-03-05", "2026-03-20"]] });
	assert.deepStrictEqual(T.splitRange(null, "2026-03-20"), { full: [null, "2026-02-01"], parts: [["2026-03-01", "2026-03-20"]] });
	assert.deepStrictEqual(T.splitRange("2026-03-05", "2026-02-20"), { full: null, parts: [] });
});

test("фільтр за виміром: слот залежить від рахунку", () => {
	const dims = new Map([["client", new Map([[1, [2]], [2, [8, 9]]])], ["contract", new Map([[2, [2]]])]]);
	const f = T.sideFilter(dims, [{ type: "client", id: 5 }, { type: "contract", id: 6 }], "account_dt", (s) => `dt${s}`);
	assert.strictEqual(f.sql, " AND ((account_dt IN (?) AND dt1 = ?) OR (account_dt IN (?) AND dt2 = ?)) AND ((account_dt IN (?) AND dt2 = ?))");
	assert.deepStrictEqual(f.params, [[2], 5, [8, 9], 5, [2], 6]);
	const e = T.dimExpr(dims, "client", "id_account", (s) => `d${s}`);
	assert.strictEqual(e.sql, "CASE WHEN id_account IN (?) THEN COALESCE(d1, 0) WHEN id_account IN (?) THEN COALESCE(d2, 0) ELSE 0 END");
	assert.strictEqual((e.sql.match(/\?/g) || []).length, e.params.length);
	assert.deepStrictEqual(T.accountsByCodes(ACC, "36, 702"), [1, 2, 4]);
	assert.throws(() => T.accountsByCodes(ACC, "99"), /account_code/);
});

test("відомість за контрагентами: сальдо, обороти, кількість параметрів у запитах", async () => {
	db.on = [
		PAGES,
		LEDGER,
		[/FROM `t_accounting_accounts_dimensions`/, [{ id_account: 2, slot: 1, code: "client" }]],
		[/FROM `t_accounting_accounts` WHERE id_chart/, ACC],
		[/FROM `t_accounting_balances`/, (sql) => (/period >= \?/.test(sql) ? [{ acc: 2, k0: 5, dt: "300", ct: "100", dq: 0, cq: 0, dc: 0, cc: 0 }] : [{ acc: 2, k0: 5, dt: "50", ct: "0" }, { acc: 2, k0: 0, dt: "0", ct: "20" }])],
		[/t_clients/, [{ id: 5, name: "ТОВ Ромашка" }]],
	];
	db.q = [];
	const r = await rp.statement(req, { id_ledger: 9, from: "2026-03-01", to: "2026-03-31", group: ["client"], accounts: "36", filters: [{ type: "client", id: 5 }] }, "uk");
	assert.deepStrictEqual(r.rows.map((x) => [x.values[0].name, x.account, x.open_dt, x.open_ct, x.turn_dt, x.turn_ct, x.close_dt, x.close_ct]), [["ТОВ Ромашка", "361", "50.00", "0.00", "300.00", "100.00", "250.00", "0.00"], [null, "361", "0.00", "20.00", "0.00", "0.00", "0.00", "20.00"]]);
	assert.strictEqual(r.total.close_dt, "250.00");
	for (const [sql, p] of db.q) if (/accounting_(balances|entries)/.test(sql)) assert.strictEqual((sql.match(/\?/g) || []).length, (p || []).length, sql);
});

test("журнал реєстрації і картка з фільтром: параметри збігаються із запитом", async () => {
	db.q = [];
	const f = { id_ledger: 9, from: "2026-03-05", to: "2026-04-10", accounts: "36", account: "36", filters: [{ type: "client", id: 5 }] };
	db.on.push([/COUNT\(\*\) AS n, COALESCE/, [{ n: 0, s: 0 }]]);
	await rp.registration(req, f, "uk");
	await rp.accountCard(req, f, "uk");
	const list = db.q.filter(([sql]) => /accounting_(balances|entries)/.test(sql));
	assert.ok(list.length > 4);
	for (const [sql, p] of list) assert.strictEqual((sql.match(/\?/g) || []).length, (p || []).length, sql);
});

test("головна книга: місяці, кореспонденція за рахунками верхнього рівня, сальдо переходить", async () => {
	db.on = [PAGES, LEDGER, [/FROM `t_accounting_accounts` WHERE id_chart/, ACC], [/GROUP BY m, account_dt/, [{ m: "2026-01", account_dt: 2, account_ct: 4, s: "120" }, { m: "2026-02", account_dt: 5, account_ct: 2, s: "100" }]]];
	const r = await rp.generalLedger(req, { id_ledger: 9, from: "2026-01-10", to: "2026-02-05" }, "uk");
	assert.deepStrictEqual([r.from, r.to], ["2026-01-01", "2026-02-28"]);
	const a = r.accounts.find((x) => x.code === "36");
	assert.deepStrictEqual(a.corr, ["70"]);
	assert.deepStrictEqual(a.months.map((m) => [m.open_dt, m.by[0], m.dt, m.ct, m.close_dt]), [["0.00", "120.00", "120.00", "0.00", "120.00"], ["120.00", "0.00", "0.00", "100.00", "20.00"]]);
	assert.strictEqual(r.accounts.length, 3);
});

test("особиста дата заборони: користувач сильніший за групу, з груп — найпізніша, без дати — виняток", async () => {
	const e = periods.effectiveLock;
	assert.strictEqual(e([]), null);
	assert.deepStrictEqual(e([{ scope: "group", lock_date: "2026-01-31" }, { scope: "group", lock_date: "2026-03-31" }]), { date: "2026-03-31", scope: "group" });
	assert.deepStrictEqual(e([{ scope: "group", lock_date: "2026-03-31" }, { scope: "user", lock_date: null }]), { date: null, scope: "user" });
	const per = [/FROM `t_accounting_periods`/, [{ id: 3, status: "open" }]];
	const lock = [/FROM `t_accounting_locks` WHERE/, [{ lock_date_users: "2026-02-28", lock_date_all: "2025-12-31" }]];
	db.on = [per, lock];
	assert.strictEqual((await periods.check(req, 2, "2026-02-10")).reason, "locked_users");
	db.on = [per, lock, [/accounting_locks_personal/, [{ scope: "user", lock_date: null }]]];
	assert.strictEqual((await periods.check(req, 2, "2026-02-10")).ok, true);
	assert.strictEqual((await periods.check(req, 2, "2025-12-10")).reason, "locked_all");
	db.on = [per, lock, [/accounting_locks_personal/, [{ scope: "group", lock_date: "2026-04-30" }]]];
	assert.deepStrictEqual(await periods.check(req, 2, "2026-04-10"), { ok: false, reason: "locked_personal", date: "2026-04-30" });
});

test("типова операція: суми за формулами з параметрами, нульові рядки пропускаються", async () => {
	const tpl = { id: 4, id_chart: 1, id_organization: null, name: "Оренда", params: JSON.stringify([{ code: "total", label: "Сума", value: "" }]), lines: JSON.stringify([{ dt: "92", ct: "631", amount: "round(total / 1.2, 2)" }, { dt: "644", ct: "631", amount: "total - round(total / 1.2, 2)" }, { dt: "92", ct: "631", amount: "total * 0" }]), active: 1 };
	db.on = [PAGES, LEDGER, [/FROM `t_accounting_templates`/, [tpl]]];
	const r = await journal.applyTemplate(req, { id: 4, id_ledger: 9, date: "2026-03-31", values: { total: "1 200,00" } });
	assert.deepStrictEqual(r.lines.map((l) => [l.dt, l.ct, l.amount]), [["92", "631", "1000.00"], ["644", "631", "200.00"]]);
	await assert.rejects(journal.applyTemplate(req, { id: 4, id_ledger: 9, date: "2026-03-31", values: { total: "abc" } }), /template_param/);
	await assert.rejects(journal.applyTemplate(req, { id: 4, id_ledger: 9, date: "2026-03-31", values: { total: "0" } }), /template_zero/);
});

test("зміна заднім числом фіксується, лише якщо від дати щось залежить", async () => {
	db.on = [];
	db.q = [];
	assert.strictEqual(await impact.note(2, "2026-01-10", "order", 5), false);
	impact.registerDependency("t", async (idOrg, date) => (date <= "2026-02-28" ? [{ name: "x", period: "2026-02" }] : []));
	assert.strictEqual(await impact.note(2, "2026-02-10", "order", 5), true);
	assert.ok(db.q.some(([sql, p]) => /INSERT INTO `t_accounting_backdated`/.test(sql) && p[1] === "2026-02"));
	assert.strictEqual(await impact.note(2, "2026-03-10", "order", 6), false);
	assert.strictEqual(await impact.note(2, "2026-02-10", "close_result", 6), false);
});
