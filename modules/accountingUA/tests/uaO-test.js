"use strict";
/**
 * Кадрові правила України: святкові дні, перенесення вихідних, нарахування відпустки, повідомлення про прийняття.
 * Запуск: node --test modules/accountingUA/tests/uaO-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
let work = () => "0";
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async (c, { date }) => work(date) };
	return orig.call(this, req, parent, ...rest);
};
const hr = require("../controllers/hr");
const schema = require("../controllers/schema");
const t = hr._test;

test("Великдень і Трійця, перенесення вихідних", async () => {
	assert.deepStrictEqual([2024, 2025, 2026, 2027].map(t.easter), ["2024-05-05", "2025-04-20", "2026-04-12", "2027-05-02"]);
	const h = await t.holidays(2026);
	assert.strictEqual(h.length, 11);
	assert.ok(h.includes("2026-05-31"));
	// 8 березня, Великдень, Трійця і 28 червня 2026 — неділі
	assert.deepStrictEqual(await t.daysOff(2026), ["2026-03-09", "2026-04-13", "2026-06-01", "2026-06-29"]);
});
test("відпустка: повний рік зі святами й без них, виключені дні", async () => {
	assert.strictEqual((await t.vacation({ days: "24", from: "2026-01-01", to: "2026-12-31", excluded: [] })).round(2).toFixed(2), "24.00");
	work = () => "1";
	assert.deepStrictEqual(await t.holidays(2025), []);
	assert.strictEqual((await t.vacation({ days: "24", from: "2025-01-01", to: "2025-12-31", excluded: [{ from: "2025-01-01", to: "2025-03-14" }] })).round(2).toFixed(2), "19.20");
	work = () => undefined;
	assert.deepStrictEqual([(await t.holidays(2021)).length, (await t.holidays(2023)).length], [11, 0]);
});
test("повідомлення про прийняття: поля за схемою, суміснику — категорія 2, договору — 4 без номера наказу", () => {
	const o = { data: { employment_kind: "main" }, number: "15", date_doc: "2026-03-01", date_from: "2026-03-02" };
	const e = { last_name: "Іваненко", first_name: "Іван", patronymic: "", tax_id: "3012345678", citizenship: "UA" };
	const v = (kind) => t.noticeValues({ ...o, data: { employment_kind: kind } }, e, { edrpou: "14360570", name: "ТОВ Тест" }, { code: "1234567890", name: "Коваль Анна" });
	assert.deepStrictEqual(schema.body("J3001005", v("main")).problems, []);
	assert.deepStrictEqual([v("external").T1RXXXXG5[0], v("civil").T1RXXXXG5[0], v("civil").T1RXXXXG10S[0]], ["2", "4", ""]);
	const x = schema.build("F3001005", { ...v("civil"), HTIN: "3012345678" }, { tin: "3012345678", sti: "2650", periodMonth: 3, periodType: 1, year: 2026, stan: 1, date: "2026-03-01", cnt: 12 });
	assert.strictEqual(x.file, "26503012345678F3001005100000001210320262650.xml");
	assert.ok(x.xml.includes("<C_DOC_CNT>12</C_DOC_CNT>") && !x.xml.includes("G10S"));
});
