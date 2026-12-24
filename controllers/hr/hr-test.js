"use strict";
/** Кадри: графіки, день табеля, підсумки, залишок відпустки. Запуск: node --test controllers/hr/hr-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
process.env.APP_ENCRYPTION_KEY = "test";
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const db = require("./db");
const time = require("./time");
const providers = require("./providers");
const { parseDays } = require("./staff")._test;
const { plan, dayOf, totals } = time._test;

const week = { kind: "week", days: [[8, 0], [8, 0], [8, 0], [8, 0], [8, 0], [0, 0], [0, 0]] };
const shift = { kind: "cycle", cycle_start: "2026-03-02", days: [[12, 0], [12, 8], [0, 0], [0, 0]] };
const p = providers.of("XX");
const kinds = new Map(p.absences.map((a) => [a.code, a.kind]));

test("графік: тиждень зі святами й ставкою, цикл уперед і назад від початку", () => {
	const none = new Set();
	assert.strictEqual(plan(week, "2026-03-02", "0.5", none).hours, "4.00");
	assert.strictEqual(plan(week, "2026-03-07", 1, none).hours, "0.00");
	assert.deepStrictEqual(plan(week, "2026-03-02", 1, new Set(["2026-03-02"])), { hours: "0.00", night: "0.00", holiday: true });
	assert.strictEqual(plan(week, "2026-03-02", 1, none, new Set(["2026-03-02"])).hours, "0.00");
	assert.deepStrictEqual(["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-06", "2026-03-01", "2026-02-27"].map((d) => plan(shift, d, 1, none).hours), ["12.00", "12.00", "0.00", "12.00", "0.00", "12.00"]);
	assert.deepStrictEqual(plan(shift, "2026-03-03", 1, new Set(["2026-03-03"])), { hours: "12.00", night: "8.00", holiday: true });
	assert.deepStrictEqual(parseDays("12, 12:8 0", "cycle"), [[12, 0], [12, 8], [0, 0]]);
	for (const s of ["8,8", "8,8,8,8,8,0,x", "8:9,8,8,8,8,0,0"]) assert.throws(() => parseDays(s, "week"), /schedule/);
});

test("день: ручна зміна сильніша за відсутність, відрядження зберігає години", () => {
	const ctx = {
		employment: { date_start: "2026-03-02", date_end: "2026-03-31" }, conditions: [{ id: 1, date_from: "2026-03-02", id_schedule: 1, rate: "1" }, { id: 2, date_from: "2026-03-16", id_schedule: 1, rate: "0.5" }], schedules: new Map([[1, week]]), holidays: new Set(), kinds,
		absences: [{ type: "annual", date_from: "2026-03-03", date_to: "2026-03-04" }, { type: "trip", date_from: "2026-03-05", date_to: "2026-03-05" }], manual: new Map([["2026-03-04", { code: "work", hours: "3.00", night: "0.00", overtime: "3.00" }]]),
	};
	const d = (x) => dayOf(ctx, `2026-03-${x}`);
	assert.strictEqual(d("01"), null);
	assert.deepStrictEqual(["02", "03", "04", "05", "07", "16"].map((x) => [d(x).code, d(x).hours]), [["work", "8.00"], ["annual", "0.00"], ["work", "3.00"], ["trip", "8.00"], ["", "0.00"], ["work", "4.00"]]);
	assert.deepStrictEqual(totals(["01", "02", "03", "04", "05"].map(d), kinds), { days: 3, hours: "19.00", night: "0.00", overtime: "3.00", holiday: "0.00", plan_days: 4, plan_hours: "32.00", absences: { annual: 1, trip: 1 } });
});

test("залишок відпустки: вхідний залишок, використані й виключені дні", async () => {
	const m = { kind: "main", vacation_days: "20", vacation_opening: "5", vacation_opening_date: "2025-12-31", date_start: "2024-01-01", date_end: null };
	const abs = [{ type: "annual", date_from: "2025-07-01", date_to: "2025-07-10", days: "10" }, { type: "annual", date_from: "2026-07-01", date_to: "2026-07-07", days: "7" }, { type: "unpaid", date_from: "2026-01-01", date_to: "2026-03-14", days: "73" }];
	assert.deepStrictEqual(await time.balance(m, abs, p, "2026-12-31"), { opening: "5.00", accrued: "16.00", used: "7.00", balance: "14.00" });
	assert.strictEqual(await time.balance({ ...m, kind: "civil" }, abs, p, "2026-12-31"), null);
});

test("персональні номери шифруються, дати перевіряються", () => {
	const x = db.seal("3012345678");
	assert.ok(!x.toString("latin1").includes("3012345678"));
	assert.strictEqual(db.open(x), "3012345678");
	assert.strictEqual(db.open(null), "");
	assert.ok(!db.isDate("2026-02-30") && db.isDate("2028-02-29"));
	assert.throws(() => providers.register("XX", { absences: [{ code: "a1", name: "n", kind: "nope" }] }), /absence/);
});
