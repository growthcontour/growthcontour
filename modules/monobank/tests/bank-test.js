"use strict";
/**
 * Тести без мережі: виписки monobank — лише рахунки бізнесу, межі доби, 500 операцій, холд, ліміт запитів.
 * Запуск: node --test modules/monobank/tests/bank-test.js
 */
process.env.APP_TZ = "Europe/Kyiv";
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const b = require("../controllers/bank");
b.setRetryMs(1);

const ctx = { cred: { token: "T" }, pace: async () => {} };
let paths;
const bank = (fn) => {
	paths = [];
	global.fetch = async (u) => {
		paths.push(u.replace("https://api.monobank.ua", ""));
		const [status, j] = fn(paths.length, u);
		return new Response(JSON.stringify(j), { status });
	};
};
const op = (id, time, amount, balance, x = {}) => ({ id, time, amount, balance, currencyCode: 980, description: "Від: ТОВ", comment: "Рахунок 15", counterName: "ТОВ", counterIban: "UA1", counterEdrpou: "20544847", hold: false, ...x });

test("початок доби за Києвом, зима, літо і день переходу", () => {
	assert.equal(b.startOf("2026-12-24"), Date.parse("2026-12-23T22:00:00Z") / 1000);
	assert.equal(b.startOf("2026-07-01"), Date.parse("2026-06-30T21:00:00Z") / 1000);
	assert.equal(b.startOf("2026-03-29"), Date.parse("2026-03-28T22:00:00Z") / 1000);
	assert.equal(b.startOf("2026-03-30"), Date.parse("2026-03-29T21:00:00Z") / 1000);
	assert.equal(b.dayOf(b.startOf("2026-10-25")), "2026-10-25");
	assert.equal(b.dayOf(b.startOf("2026-10-25") - 1), "2026-10-24");
});

test("рахунки: ФОП і компанії, без особистих карток", async () => {
	bank(() => [200, { name: "Коваль", accounts: [{ id: "card", type: "black", currencyCode: 980 }, { id: "f1", type: "fop", currencyCode: 980, iban: "UA5", balance: 12345 }], managedClients: [{ name: "ТОВ", accounts: [{ id: "c1", type: "fop", currencyCode: 978, iban: "UA6", balance: 0 }] }] }]);
	assert.deepEqual(await b.accounts(ctx), [{ remote_id: "f1", iban: "UA5", currency: "UAH", name: "Коваль", balance: "123.45" }, { remote_id: "c1", iban: "UA6", currency: "EUR", name: "ТОВ", balance: "0.00" }]);
	bank(() => [200, { accounts: [{ id: "card", type: "black", currencyCode: 980 }] }]);
	await assert.rejects(b.accounts(ctx), /no_fop/);
});

test("виписка: копійки, залишки, продовження після 500 операцій", async () => {
	const t0 = b.startOf("2026-12-02");
	const all = Array.from({ length: 700 }, (_, i) => op("o" + i, t0 + (700 - i) * 60, i % 2 ? -150 : 250, 100000 - i));
	bank((n, u) => {
		const end = Number(u.split("/").pop());
		return [200, all.filter((x) => x.time <= end).slice(0, 500)];
	});
	const r = await b.statement(ctx, { remote_id: "f1", currency: "UAH", from: "2026-12-01", to: "2026-12-05" });
	assert.equal(paths.length, 2);
	assert.equal(r.lines.length, 700);
	assert.equal(new Set(r.lines.map((l) => l.ext_id)).size, 700);
	assert.deepEqual([r.lines[699].amount, r.lines[698].amount], ["2.5", "-1.5"]);
	assert.equal(r.lines[0].purpose, "Рахунок 15 · Від: ТОВ");
	assert.equal(r.closing, "1000.0000");
	assert.equal(r.opening, ((100000 - 699 + 150) / 100).toFixed(4));
});

test("холд не завантажується і залишок з ним не звіряється; без операцій залишок не змінився", async () => {
	const t = b.startOf("2026-12-02") + 5;
	bank(() => [200, [op("h", t + 1, -100, 900, { hold: true }), op("a", t, 1000, 1000)]]);
	let r = await b.statement(ctx, { remote_id: "f1", currency: "UAH", from: "2026-12-01", to: "2026-12-05" });
	assert.deepEqual([r.lines.length, r.closing, r.opening], [1, null, null]);
	bank(() => [200, []]);
	r = await b.statement(ctx, { remote_id: "f1", currency: "UAH", from: "2026-12-01", to: "2026-12-05" });
	assert.deepEqual([r.lines.length, r.closing], [0, undefined]);
});

test("429 — одна повторна спроба, далі пізніше; 403 — недійсний токен", async () => {
	bank((n) => (n === 1 ? [429, {}] : [200, []]));
	await b.statement(ctx, { remote_id: "f1", currency: "UAH", from: "2026-12-01", to: "2026-12-05" });
	bank(() => [429, {}]);
	await assert.rejects(b.accounts(ctx), (e) => e.soft === true && paths.length === 2);
	bank(() => [403, {}]);
	await assert.rejects(b.accounts(ctx), (e) => e.auth === true);
});
