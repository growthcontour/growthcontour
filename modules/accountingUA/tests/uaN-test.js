"use strict";
/**
 * Квитанції і подання звітів, звірка з Кабінетом, листи ДПС, сигнали ризиків.
 * Запуск: node --test modules/accountingUA/tests/uaN-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");
const Module = require("module");
const orig = Module._load;
let handler = () => [[]];
const sqls = [];
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql, p = []) => (sqls.push([sql, p]), handler(sql, p) || [[]]) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error: (...a) => { throw a[a.length - 1]; }, info() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const subs = require("../controllers/submissions");
const cabinet = require("../controllers/cabinet");
const letters = require("../controllers/letters");
const risks = require("../controllers/risks");
const { D } = require("../../../helpers/money");
const C = cabinet._test;

const NAME = "26500014360570J0200126100000000110320262650";
const R1 = `Квитанція № 1\nПідприємство: 14360570\nДокумент: ${NAME}.XML\nДокумент збережено на центральному рівні 25032026 17:55:32.\nПрийнято пакет. Через певний час подбайте про отримання квитанції № 2, яка підтвердить прийняття або відмову у прийнятті електронного документу.`;
const R2 = `<html><head><title>x</title></head><body><p>КВИТАНЦІЯ № 2</p><p>Звіт: ${NAME}.xml</p><p>Результат обробки: Прийнято пакет 25 березня 2026 19:33:29</p><p>Реєстраційний&nbsp;№ 9087654321</p><p>Помилок не виявлено</p></body></html>`;
const R2BAD = `Квитанція № 2\n${NAME}.xml\nДокумент не прийнято 26.03.2026 09:10\nВиявлені помилки:\nПомилка: невірно вказано код ДПІ`;

test("квитанція № 1 — лише доставка", () => {
	assert.deepStrictEqual(subs.parseReceipt(R1), { num: 1, result: "delivered", date: "2026-03-25 17:55:32", reg: null, reason: null });
	assert.strictEqual(subs.parseReceipt("Документ збережено на центральному рівні. Прийнято пакет.").result, "delivered");
});
test("квитанція № 2 — номер, дата словами, причина відмови", () => {
	assert.deepStrictEqual(subs.parseReceipt(R2), { num: 2, result: "accepted", date: "2026-03-25 19:33:29", reg: "9087654321", reason: null });
	const bad = subs.parseReceipt(R2BAD);
	assert.deepStrictEqual([bad.result, bad.date, bad.reg], ["rejected", "2026-03-26 09:10:00", null]);
	assert.match(bad.reason, /невірно вказано код ДПІ/);
	assert.strictEqual(subs.parseReceipt("Не виявлено помилок. Документ прийнято").result, "accepted");
	assert.strictEqual(subs.parseReceipt("Реєстрація податкової накладної зупинена. Критерії ризиковості: п. 1").result, "blocked");
	assert.strictEqual(subs.parseReceipt("Довільний текст").result, "");
});

test("імпорт: № 1 не приймає звіт, № 2 приймає, додаток не приймає, повтор не дублюється", async () => {
	const annex = NAME.replace("J0200126", "J0215126");
	const seen = new Set();
	handler = (sql, p) => {
		if (/SELECT f\.file_name, f\.num/.test(sql)) return [[{ file_name: `${NAME}.xml`, num: 1, id_submission: 5, id_report: 9 }, { file_name: `${annex}.xml`, num: 2, id_submission: 5, id_report: 9 }]];
		if (/^SELECT \* FROM .*submissions` WHERE id_report/.test(sql)) return [[{ id: 5, status: "sent" }]];
		if (/^INSERT IGNORE INTO .*receipts/.test(sql)) return seen.has(p[0].sha256) ? [{ affectedRows: 0 }] : (seen.add(p[0].sha256), [{ affectedRows: 1 }]);
	};
	const run = async (content) => {
		sqls.length = 0;
		const r = await subs.importReceipts(null, { id: 1 }, [{ name: "r.txt", content }]);
		return [r, sqls.filter(([s]) => /^UPDATE .*_reports/.test(s))];
	};
	let [r, up] = await run(R1);
	assert.deepStrictEqual([r.matched, up.length, /status = 'sent'/.test(up[0][0])], [1, 1, true]);
	[r, up] = await run(R2);
	assert.deepStrictEqual(up[0][1], ["accepted", "9087654321", "2026-03-25 19:33:29", 9]);
	[r, up] = await run(R2);
	assert.deepStrictEqual([r.matched, r.repeated, up.length], [0, 1, 0]);
	[r, up] = await run(R2.replace(NAME, annex));
	assert.deepStrictEqual([r.matched, up.length], [1, 0]);
	[r] = await run("Квитанція № 2 прийнято");
	assert.strictEqual(r.unmatched.length, 1);
	handler = () => [[]];
});

test("подання: файли стискаються, застарілий файл не надсилається", async () => {
	const report = { id: 9, computed_at: "2026-03-20T10:00:00.000Z", doc_stan: 1 };
	let row = null;
	handler = (sql, p) => {
		if (/^INSERT INTO .*submissions` /.test(sql)) return (row = { id: 5, status: "formed", snapshot: p[2] }), [{ insertId: 5 }];
		if (/^SELECT \* FROM .*submissions` WHERE id_report/.test(sql)) return [[row]];
	};
	sqls.length = 0;
	await subs.record(null, 1, report, [{ file: `${NAME}.xml`, b64: Buffer.from("<a/>").toString("base64") }], { name: "Коваль", code: "1234567890" });
	const f = sqls.find(([s]) => /submissions_files/.test(s) && /^INSERT/.test(s))[1];
	assert.deepStrictEqual([f[2], f[3], zlib.gunzipSync(f[5]).toString()], ["J0200126", `${NAME}.xml`, "<a/>"]);
	await subs.follow(report, "sent");
	await assert.rejects(subs.follow({ ...report, computed_at: "2026-03-21T10:00:00.000Z" }, "sent"), /submission_stale/);
	await assert.rejects(subs.follow({ ...report, doc_stan: 2 }, "sent"), /submission_stale/);
	handler = () => [[]];
});

test("стан розрахунків: CSV з лапками, переплата і борг окремо, порівняння", () => {
	const csv = "Стан розрахунків\nКод;Назва платежу;Нараховано;Сплачено;Переплата;Борг\n1;\"Податок на додану вартість\";\"12 345,67\";12000,00;0;345,67\n2;Єдиний податок з юридичних осіб;3000;3000;0;0\n3;Орендна плата за землю;1;1;0;0";
	const cab = C.parseBalance(C.splitCsv(csv));
	assert.deepStrictEqual(cab.map((r) => [r.tax, r.accrued.toFixed(2), r.balance.toFixed(2), r.signed]), [["vat", "12345.67", "-345.67", true], ["single", "3000.00", "0.00", true]]);
	const ledger = new Map([["6412", { paid: "12000.00", closing: "345.67" }], ["6414", { paid: "2500.00", closing: "500.00" }]]);
	const out = C.compareBalance(cab, { vat: D("12345.67"), single: D(3000), military: D(0), profit: D(0), pit: D(0) }, ledger);
	assert.deepStrictEqual(out.map((r) => [r.tax, r.bad]), [["vat", []], ["single", ["paid", "balance"]]]);
	assert.deepStrictEqual(C.compareBalance(cab, { vat: D(1) }, null)[0].bad, ["accrued"]);
	assert.deepStrictEqual(C.parseBalance(C.splitCsv("a,b\n1,2")), []);
	assert.deepStrictEqual(C.splitCsv('a;"b\nc";d'), [["a", "b\nc", "d"]]);
});

test("подана звітність: номер, стан, немає тут або там, додатки", () => {
	const rows = C.splitCsv(`Реєстраційний номер;Код форми;Назва;Період;Дата подання;Стан\n9001;J0200126;Декларація;Лютий 2026;20.03.2026;Прийнято\n9002;J0215126;Д1;Лютий 2026;20.03.2026;Прийнято\n9003;J0100130;Прибуток;2025;01.03.2026;Прийнято\n9004;F0103309;ЄП;1 кв;05.04.2026;Не прийнято`);
	const cab = C.parseReports(rows);
	assert.deepStrictEqual(cab.map((r) => [r.form, r.reg, r.status, r.date]), [["J0200126", "9001", "accepted", "2026-03-20"], ["J0215126", "9002", "accepted", "2026-03-20"], ["J0100130", "9003", "accepted", "2026-03-01"], ["F0103309", "9004", "rejected", "2026-04-05"]]);
	const o = (id, x) => ({ id, code: "vat", year: 2026, n: id, reg: "", sent: "2026-03-20", forms: [], ...x });
	const out = C.compareReports(cab, [o(1, { status: "sent", forms: ["J0200126", "J0215126"] }), o(2, { status: "accepted", reg: "777", forms: ["J0200126"] }), o(3, { status: "accepted", sent: "2026-09-01" })]);
	assert.deepStrictEqual([out.annexes, out.rows.map((r) => [r.kind, r.id || r.reg])], [1, [["status", 1], ["missing", "9003"], ["extra", 2]]]);
});

test("реєстр ПН / РК: сума, стан, відсутні", () => {
	const rows = C.splitCsv(`№ з/п;Тип;Номер документа;Дата складання;ІПН покупця;Назва покупця;Обсяг без ПДВ;Сума ПДВ;Дата реєстрації;Реєстраційний номер;Стан\n1;ПН;15;20.03.2026;143605704021;ТОВ А;1000;200,00;25.03.2026;91;Зареєстровано\n2;РК;3;21.03.2026;143605704021;ТОВ А;-100;-20,00;25.03.2026;92;Зареєстровано\n3;ПН;16;22.03.2026;143605704021;ТОВ А;500;100,00;25.03.2026;93;Зупинено\n4;ПН;17;22.03.2026;143605704021;ТОВ А;500;100,00;25.03.2026;94;Зареєстровано`);
	const cab = C.parseInvoices(rows);
	assert.deepStrictEqual(cab.map((r) => [r.kind, r.number, r.date, r.vat.toFixed(2), r.status, r.reg]), [["pn", 15, "2026-03-20", "200.00", "registered", "91"], ["rk", 3, "2026-03-21", "-20.00", "registered", "92"], ["pn", 16, "2026-03-22", "100.00", "blocked", "93"], ["pn", 17, "2026-03-22", "100.00", "registered", "94"]]);
	const o = (id, kind, number, date, vat, status) => ({ id, kind, number, date, ipn: "143605704021", party: "ТОВ А", vat, status });
	const out = C.compareInvoices(cab, [o(1, "pn", 15, "2026-03-20", "200.00", "registered"), o(2, "rk", 3, "2026-03-21", "-25.00", "registered"), o(3, "pn", 16, "2026-03-22", "100.00", "registered"), o(4, "pn", 18, "2026-03-22", "9.00", "registered"), o(5, "pn", 19, "2026-03-22", "9.00", "draft")]);
	assert.deepStrictEqual(out.map((r) => [r.diff, r.number]), [["vat", 3], ["status", 16], ["missing", 17], ["extra", 18]]);
});

test("XLSX з датами і числами", async (t) => {
	let ExcelJS;
	try {
		ExcelJS = require("exceljs");
	} catch (e) {
		return t.skip("exceljs не встановлено");
	}
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("1");
	ws.addRow(["Назва платежу", "Нараховано", "Дата"]);
	ws.addRow(["Військовий збір", 300.5, new Date(Date.UTC(2026, 2, 5))]);
	const rows = await C.table({ b64: Buffer.from(await wb.xlsx.writeBuffer()).toString("base64") });
	assert.deepStrictEqual(rows[1], ["Військовий збір", "300.5", "2026-03-05"]);
});
test("пошкоджений файл", () => assert.rejects(C.table({}), /cabinet_format/));

test("листи: строки в робочих днях з наступного дня", () => {
	assert.deepStrictEqual(letters._test.terms("ppr", "2026-03-06"), { deadline: "2026-03-20", appeal_by: "2026-03-20" });
	assert.deepStrictEqual(letters._test.terms("request", "2026-03-02"), { deadline: "2026-03-23", appeal_by: null });
	assert.deepStrictEqual(letters._test.terms("audit", "2026-03-02"), { deadline: null, appeal_by: null });
});
test("листи: у календарі сума ППР — сплата, запит — відповідь", async () => {
	const x = { number: "1", date_doc: "2026-03-01", date_received: "2026-03-02", amount_fine: "10", deadline: "2026-03-16", status: "new", tax: "vat" };
	handler = (sql) => (/tax_letters/.test(sql) && /^SELECT/.test(sql) ? [[{ ...x, id: 1, kind: "ppr", amount_tax: "100" }, { ...x, id: 2, kind: "request", amount_tax: "0", amount_fine: "0" }]] : [[]]);
	const out = await letters.calendar(1, 2026);
	assert.deepStrictEqual(out.map((r) => [r.kind, r.amount, r.period]), [["pay", "110.00", "2026:1"], ["other", null, "2026:2"]]);
	handler = () => [[]];
});

test("ризики: підстава, позначка переглянутого тримається до зміни даних", async () => {
	let rest = "100.00";
	let notes = [];
	handler = (sql, p) => {
		if (/tax_obligations/.test(sql)) return [[{ date_due: "2026-01-30", rest }]];
		if (/^INSERT INTO .*risk_notes/.test(sql)) return notes.push({ hash: p[3], comment: p[4], date_add: "2026-03-01 10:00:00", user_name: "Анна" }), [{}];
		if (/^SELECT n\.hash/.test(sql)) return [notes];
		if (/COUNT\(\*\)/.test(sql)) return [[{ n: 0 }]];
	};
	const org = { id: 1, edrpou: "14360570" };
	const one = async () => (await risks.check(org, 2026)).rows.find((r) => r.code === "tax_overdue");
	let r = await one();
	assert.deepStrictEqual([r.level, r.vars.amount, r.basis, r.note], ["danger", "100.00", "ст. 124, 129 ПКУ", null]);
	await risks.saveNote(null, org, { year: 2026, code: r.code, hash: r.hash, comment: "сплачено з іншого рахунку" });
	assert.strictEqual((await one()).note.comment, "сплачено з іншого рахунку");
	rest = "150.00";
	assert.strictEqual((await one()).note, null);
});
