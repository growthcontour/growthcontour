"use strict";
/**
 * Тести без бази (пункти 13, 16, 17): файли обміну з банками України, перевірка реквізитів, друковані форми.
 * Запуск: node --test modules/accountingUA/tests/uaG-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const data = {};
const pool = {
	async query(sql) {
		for (const [re, rows] of data.q || []) if (re.test(sql.replace(/\s+/g, " "))) return [rows];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	if (/organizations\/organizations$/.test(req)) return { responsiblesOn: async () => ({}) };
	if (/accounting\/assets$/.test(req)) return { stateOf: async () => ({ cost: "1500", accumulated: "400", book: "1100" }) };
	return orig.call(this, req, parent, ...rest);
};
const bf = require("../controllers/bankfiles");
const parsers = require("../../../controllers/finance/bank-parsers");
const primary = require("../controllers/primary");
const IBAN = "UA523003350000026009632012548";
const win = (b) => new TextDecoder("windows-1251").decode(b);

test("реквізити платежу в Україні", () => {
	const o = { receiver_account: IBAN, receiver_code: "20544847", kind: "supplier", purpose: "Оплата" };
	assert.equal(bf.check(o), null);
	assert.match(bf.check({ ...o, receiver_account: "DE89370400440532013000" }).key, /e_iban/);
	assert.match(bf.check({ ...o, receiver_code: "123" }).key, /e_code/);
	assert.match(bf.check({ ...o, kind: "tax" }).key, /e_tax_code/);
	assert.equal(bf.check({ ...o, kind: "tax", meta: { tax_code: "101" } }), null);
	assert.equal(bf.taxPurpose({ meta: { tax_code: "101" }, purpose: "ПДВ за лютий 2026 року" }), "101 ПДВ за лютий 2026 року");
});

test("iBank 2 UA: файл імпорту — Windows-1251, порожній рядок між документами", () => {
	const o = (x) => ({ number: "1", date_doc: "2026-03-10", date_value: null, amount: "200", kind: "supplier", purpose: "Оплата за товар, їжа №5", payer: { account: "UA773003350000026001236521254" }, receiver: { name: "ТОВ Матильда", code: "20544847", account: IBAN }, ...x });
	const t = win(bf.ibank2([o({}), o({ number: "2", kind: "tax", meta: { tax_code: "101" }, date_value: "2026-03-11" })]));
	const parts = t.split("\r\n\r\n");
	assert.equal(parts[0], "Content-Type=doc/ua_payment");
	assert.equal(parts.length, 3);
	assert.match(parts[1], /DATE_DOC=10\.03\.2026\r\nNUM_DOC=1\r\nAMOUNT=200\.00/);
	assert.match(parts[1], /PAYMENT_DETAILS=Оплата за товар, їжа №5/);
	assert.match(parts[2], /PAYMENT_DETAILS=101 Оплата/);
	assert.match(parts[2], /VALUE_DATE=11\.03\.2026/);
});

test("виписка iBank 2 UA (CSV): розпізнається за заголовком, дебет — списання", () => {
	bf.register();
	const csv = `ЄДРПОУ;МФО;Рахунок;Валюта;Дата операцiї;Код операцiї;МФО банку;Назва банку;Рахунок кореспондента;ЄДРПОУ кореспондента;Кореспондент;Документ;Дата документу;Дебет;Кредит;Призначення платежу;Гривневе покриття\n12345678;300335;UA1;UAH;25.03.2026 10:01;1;300335;Б;${IBAN};20544847;"ТОВ ""Матильда""";15;25.03.2026;200,50;;Оплата;\n12345678;300335;UA1;UAH;26.03.2026 10:01;1;300335;Б;${IBAN};20544847;Покупець;16;26.03.2026;;1000,00;Аванс;\n`;
	const r = parsers.parse(Buffer.from(csv, "utf8"), {});
	assert.equal(r.format, "ibank2_csv");
	assert.equal(r.currency, "UAH");
	assert.deepEqual(r.lines.map((l) => [l.date, l.amount, l.ref]), [["2026-03-25", "-200.5", "15"], ["2026-03-26", "1000", "16"]]);
	assert.equal(r.lines[0].name, 'ТОВ "Матильда"');
});

test("1CClientBankExchange: напрям за власним рахунком, залишки", () => {
	const t = "1CClientBankExchange\r\nВерсияФормата=1.02\r\nРасчСчет=UA1\r\nСекцияРасчСчет\r\nРасчСчет=UA1\r\nНачальныйОстаток=100.00\r\nКонечныйОстаток=350.00\r\nКонецРасчСчет\r\nСекцияДокумент=Платежное поручение\r\nНомер=7\r\nДата=01.03.2026\r\nСумма=50.00\r\nПлательщикСчет=UA1\r\nДатаСписано=02.03.2026\r\nПолучательСчет=UA2\r\nПолучатель=ТОВ А\r\nПолучательИНН=20544847\r\nНазначениеПлатежа=Оплата\r\nКонецДокумента\r\nСекцияДокумент=Платежное поручение\r\nНомер=8\r\nДата=03.03.2026\r\nСумма=300.00\r\nПлательщикСчет=UA3\r\nПлательщик=ФОП Б\r\nПолучательСчет=UA1\r\nДатаПоступило=03.03.2026\r\nНазначениеПлатежа=Аванс\r\nКонецДокумента\r\nКонецФайла\r\n";
	const r = parsers.parse(Buffer.from(t, "utf8"), {});
	assert.equal(r.format, "exchange_1c");
	assert.deepEqual([r.opening, r.closing], ["100", "350"]);
	assert.deepEqual(r.lines.map((l) => [l.date, l.amount, l.account, l.name]), [["2026-03-02", "-50", "UA2", "ТОВ А"], ["2026-03-03", "300", "UA3", "ФОП Б"]]);
});

const details = async () => ({ name: "ТОВ Наше", code: "12345678", director: "Іванов І.І.", accountant: "Петрова П.П.", cashier: "", signer: "Іванов І.І." });
const words = (v, c) => `${v} ${c} прописом`;
test("друк: акт списання ОЗ, інвентаризаційний опис, платіжна інструкція", async () => {
	data.q = [
		[/FROM `t_fa_events` e JOIN/, [{ id: 4, id_asset: 1, type: "disposal", date_event: "2026-03-15", amount: null, proceeds: "100", status: "posted", note: "Зношено" }]],
		[/SELECT a\.\*, d\.name AS department/, [{ id: 1, name: "Верстат", code: "OZ-1", date_in_service: "2024-01-01", last_name: "Коваль", first_name: "Іван", cost: "1500" }]],
		[/FROM `t_products_stock_documents` d JOIN/, [{ id: 9, type: "inventory", number: "INV-1", date_document: "2026-03-31", status: "posted", warehouse: "Основний" }]],
		[/FROM `t_products_stock_documents_items` i LEFT/, [{ id_product: 1, id_variant: 0, qty: "8", qty_expected: "10", name: "Товар", sku: "T1", cost_price: null }, { id_product: 2, id_variant: 0, qty: "5", qty_expected: "4", name: "Б", sku: "T2", cost_price: "7" }]],
		[/FROM `t_products_stock_movements` m JOIN/, [{ id_product: 1, id_variant: 0, s: "50", q: "2" }]],
		[/FROM `t_payment_orders` p JOIN/, [{ id: 3, number: 12, kind: "tax", date_doc: "2026-03-20", amount: "1234.5", currency: "UAH", receiver_name: "ГУК", receiver_account: IBAN, receiver_code: "37999628", purpose: "ПДВ", meta: '{"tax_code":"101"}', status: "ready", account_number: "UA1", bank_name: "Банк" }]],
	];
	const fa = (await primary.build("fa_event", { id: 1 }, { id: 4 }, {}, words, details)).doc;
	assert.match(fa.form, /ОЗ-3/);
	assert.ok(fa.fields.some(([k, v]) => /Балансова/.test(k) && v === "1\u00a0100,00"));
	assert.equal(fa.signs.at(-1)[1], "Петрова П.П.");
	const inv = (await primary.build("stock", { id: 1 }, { id: 9 }, {}, words, details)).doc;
	assert.deepEqual(inv.tables[0].rows.map((r) => [r[5], r[7]]), [["-2", "-50,00"], ["1", "7,00"]]);
	assert.deepEqual(inv.after.map((x) => x[1]), ["7,00", "50,00"]);
	const pay = (await primary.build("pay", { id: 1 }, { id: 3 }, {}, words, details)).doc;
	assert.ok(pay.fields.some(([k, v]) => k === "Призначення платежу" && v === "101 ПДВ"));
	assert.ok(pay.fields.some(([k, v]) => k === "Сума" && v === "1\u00a0234,50 UAH"));
});
