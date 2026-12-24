"use strict";
/**
 * Тести без бази: платіжні інструкції — перевірка полів, IBAN, файл pain.001, зіставлення з рядком виписки.
 * Запуск: node --test controllers/finance/payments-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const pay = require("./payments");
const formats = require("./payment-formats");

const acc = { id: 3, id_organization: 1, currency: "UAH" };
const base = { id_account: 3, kind: "supplier", date_doc: "2026-03-10", amount: "1 200,50", receiver_name: " ТОВ  Матильда ", receiver_code: "20544847", receiver_account: "DE89 3704 0044 0532 0130 00", purpose: "Оплата за договором 15" };

test("IBAN: контрольне число", () => {
	assert.equal(formats.isIban("DE89 3704 0044 0532 0130 00"), true);
	assert.equal(formats.isIban("DE88370400440532013000"), false);
	assert.equal(formats.isIban("26001234567890"), false);
});

test("поля інструкції: нормалізація і помилки", () => {
	const r = pay.normalize(base, acc);
	assert.equal(r.amount, "1200.5000");
	assert.equal(r.receiver_name, "ТОВ Матильда");
	assert.equal(r.receiver_account, "DE89370400440532013000");
	assert.equal(r.receiver_country, "DE");
	for (const [x, key] of [[{ amount: "0" }, "amount"], [{ amount: "1.005" }, "amount"], [{ date_value: "2026-03-09" }, "date_value"], [{ receiver_account: "DE88370400440532013000" }, "iban"], [{ purpose: "ab" }, "purpose"], [{ receiver_name: " " }, "receiver"]])
		assert.throws(() => pay.normalize({ ...base, ...x }, acc), { message: `payments.e.${key}` });
});

test("рядок виписки: за рахунком, кодом або єдиною інструкцією без реквізитів", () => {
	const rows = [{ id: 1, receiver_account: "A1111", receiver_code: "11" }, { id: 2, receiver_account: "B2222", receiver_code: "22" }];
	assert.equal(pay.pickForLine(rows, { counterparty_account: "b 2222" }).id, 2);
	assert.equal(pay.pickForLine(rows, { counterparty_account: "X", counterparty_code: "11" }).id, 1);
	assert.equal(pay.pickForLine(rows, {}), null);
	assert.equal(pay.pickForLine([rows[0]], {}).id, 1);
	assert.equal(pay.pickForLine([rows[0]], { counterparty_account: "X" }), null);
});

const order = (x) => ({ id: 1, number: "7", date_doc: "2026-03-10", date_value: null, amount: "10.50", currency: "EUR", purpose: "Invoice <7> & 8", payer: { name: "A & B", account: "DE89370400440532013000", bank_code: "COBADEFFXXX" }, receiver: { name: "Rx", account: "FR1420041010050500013M02606", bank_code: "" }, ...x });
test("pain.001: суми, групи за рахунком і датою, екранування", () => {
	const xml = formats.get("pain001").build([order({}), order({ id: 2, amount: "0.10" }), order({ id: 3, amount: "1.00", date_value: "2026-03-12" })], { id: "GC1", now: "2026-03-10T08:00:00.000Z" });
	assert.equal((xml.match(/<PmtInf>/g) || []).length, 2);
	assert.match(xml, /<NbOfTxs>3<\/NbOfTxs><CtrlSum>11\.60<\/CtrlSum>/);
	assert.match(xml, /<CtrlSum>10\.60<\/CtrlSum><PmtTpInf><SvcLvl><Cd>SEPA/);
	assert.match(xml, /Invoice &lt;7&gt; &amp; 8/);
	assert.equal(formats.get("pain001").check(order({ purpose: "x".repeat(141) })).key, "payments.e.purpose_long");
});

test("CSV: формули не виконуються, лапки подвоюються", () => {
	const csv = formats.get("csv").build([order({ purpose: '=1+1;"a"' })]);
	assert.ok(csv.includes(`"'=1+1;""a"""`));
});
