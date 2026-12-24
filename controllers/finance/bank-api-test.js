"use strict";
/**
 * Тести без бази і мережі: банки через API — відрізки завантаження, паузи після невдач, інтерфейс провайдера,
 * той самий платіж із файлу і з банку.
 * Запуск: node --test controllers/finance/bank-api-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging$/.test(req)) return { error() {}, info() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const api = require("./bank-api");
const { sameLine } = require("./bank");

test("період ділиться по місяцях без пропусків", () => {
	assert.deepEqual(api.chunks("2026-12-20", "2027-02-03"), [
		{ from: "2026-12-20", to: "2026-12-31" },
		{ from: "2027-01-01", to: "2027-01-31" },
		{ from: "2027-02-01", to: "2027-02-03" },
	]);
	assert.deepEqual(api.chunks("2028-02-29", "2028-02-29"), [{ from: "2028-02-29", to: "2028-02-29" }]);
});

test("пауза після невдач росте, але не більше доби", () => {
	assert.deepEqual([1, 2, 3, 20].map((n) => api.backoff(30, n)), [30, 60, 120, 1440]);
});

test("провайдер без потрібних функцій не реєструється", () => {
	const ok = { title: "T", fields: [{ key: "token", label: "x", secret: true }], accounts() {}, statement() {} };
	assert.throws(() => api.registerProvider("x", ok));
	assert.throws(() => api.registerProvider("test", { ...ok, statement: null }), /statement/);
	assert.throws(() => api.registerProvider("test", { ...ok, payments: { create() {} } }), /payments/);
	api.registerProvider("test", ok);
	const p = api.providers().find((x) => x.code === "test");
	assert.equal(p.payments, false);
	assert.deepEqual(p.fields, [{ key: "token", label: "x", secret: true, required: false }]);
	api.unregisterProvider("test");
	assert.equal(api.providers().length, 0);
});

test("той самий платіж з файлу і з банку", () => {
	const a = { ref: "17", account: "UA21 3223 1300 0002 6007 2335 6600 1", code: "20544847", purpose: "Оплата за товар, рахунок № 15" };
	assert.equal(sameLine(a, { ...a, ref: "JBKLO1234567", account: a.account.replace(/ /g, "") }), true);
	assert.equal(sameLine(a, { ...a, ref: "X", purpose: "Оплата за товар рахунок №15 від 01.12" }), true); // файл обрізав призначення
	assert.equal(sameLine(a, { ...a, ref: "X", purpose: "Оплата за товар, рахунок № 16" }), false);
	assert.equal(sameLine(a, { ...a, ref: "X", account: "UA903052992990004149123456789" }), false);
	assert.equal(sameLine({ purpose: "Комісія" }, { purpose: "Комісія банку" }), true);
	assert.equal(sameLine({ purpose: null }, { purpose: "Комісія" }), false); // порівняти нічого
	assert.equal(sameLine({ ref: "REF1234567", purpose: "а" }, { ref: "ref1234567", purpose: "б" }), true);
});
