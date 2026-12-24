"use strict";

/**
 * Тести податкового статусу і банківських рахунків контрагента без бази (npm test): перевірка періодів статусу,
 * режим з довідника країни, статус на дату, контрольна сума IBAN.
 * Запуск: node --test controllers/clients/accounting-test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

let rows = [];
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req))
		return {
			query: async (sql, p) => {
				if (/clients_tax_status/.test(sql)) {
					const [, d] = [p[0], p[1]];
					const hit = rows
						.filter((r) => (!r.date_from || r.date_from <= d) && (!r.date_to || r.date_to >= d))
						.sort((a, b) => String(b.date_from || "").localeCompare(String(a.date_from || "")));
					return [hit.slice(0, 1)];
				}
				return [[]];
			},
		};
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const acc = require("./accounting");

acc.registerTaxRegimes("UA", [
	{ code: "general", names: { en: "General" } },
	{ code: "single_3", names: { en: "Single tax, group 3" } },
]);

test("cleanStatuses: дати, номер платника, перетин періодів", () => {
	assert.throws(() => acc.cleanStatuses([{ date_from: "2026-05-01", date_to: "2026-04-01" }], "UA"), /clients.tax.e.dates/);
	assert.throws(() => acc.cleanStatuses([{ vat_payer: 1 }], "UA"), /clients.tax.e.vat_number/);
	assert.throws(
		() => acc.cleanStatuses([{ date_from: "2026-01-01", date_to: "2026-06-30" }, { date_from: "2026-06-01" }], "UA"),
		/clients.tax.e.overlap/
	);
	const ok = acc.cleanStatuses([{ date_to: "2025-12-31" }, { date_from: "2026-01-01", vat_payer: "1", vat_number: " 123 456 ", source: "x" }], "UA");
	assert.equal(ok.length, 2);
	assert.equal(ok[1].vat_number, "123456");
	assert.equal(ok[1].source, "manual");
});

test("cleanStatuses: режим перевіряється за довідником країни", () => {
	assert.throws(() => acc.cleanStatuses([{ regime: "single_9" }], "UA"), /clients.tax.e.regime/);
	assert.equal(acc.cleanStatuses([{ regime: "single_3" }], "UA")[0].regime, "single_3");
	// країна без довідника режимів — режим приймається як є
	assert.equal(acc.cleanStatuses([{ regime: "anything" }], "XX")[0].regime, "anything");
	assert.equal(acc.cleanStatuses([{ regime: "anything", tax_country: "de" }], "UA")[0].tax_country, "DE");
});

test("statusAt: статус на дату операції", async () => {
	rows = [
		{ id: 1, id_client: 5, date_from: null, date_to: "2025-12-31", vat_payer: 0, vat_number: null, source: "manual" },
		{ id: 2, id_client: 5, date_from: "2026-01-01", date_to: null, vat_payer: 1, vat_number: "123456789012", source: "registry" },
	];
	assert.equal((await acc.statusAt(5, "2025-06-01")).vat_payer, false);
	assert.equal((await acc.statusAt(5, "2026-03-01")).vat_number, "123456789012");
	assert.equal(await acc.statusAt(0, "2026-03-01"), null);
});

test("ibanValid: контрольна сума mod-97", () => {
	assert.equal(acc.ibanValid("UA213223130000026007233566001"), true);
	assert.equal(acc.ibanValid("DE89370400440532013000"), true);
	assert.equal(acc.ibanValid("DE89370400440532013001"), false);
	assert.equal(acc.ibanValid("UA21 3223 1300 0002 6007 2335 6600 1"), true);
});

test("ролі: лише відомі ролі ядра, порядок довідника", () => {
	assert.deepEqual(acc._test.cleanRoles(["tenant", "x", "customer", "tenant"]), ["customer", "tenant"]);
	assert.deepEqual(acc._test.cleanRoles(null), []);
});

test("ризикові ознаки: код ядра або пакета, примітка для \"Інше\", без дубля діючої ознаки", () => {
	assert.throws(() => acc.cleanFlags([{ code: "smkor_risky" }]), /clients.tax.e.risk_code/);
	acc.registerRiskFlags("UA", [{ code: "smkor_risky", names: { en: "Risky" } }]);
	assert.equal(acc.cleanFlags([{ code: "smkor_risky", level: "danger" }])[0].level, "danger");
	assert.throws(() => acc.registerRiskFlags("UA", [{ code: "tax_debt", names: { en: "x" } }]), /registerRiskFlags/);
	assert.throws(() => acc.cleanFlags([{ code: "other" }]), /clients.tax.e.risk_note/);
	assert.throws(() => acc.cleanFlags([{ code: "tax_debt" }, { code: "tax_debt" }]), /clients.tax.e.risk_dup/);
	// знята ознака не заважає діючій з тим самим кодом
	const ok = acc.cleanFlags([{ code: "tax_debt", active: false }, { code: "tax_debt", level: "x" }]);
	assert.equal(ok[0].active, false);
	assert.equal(ok[1].level, "warning");
	assert.equal(acc.packRisks("uk")[0].name, "Risky");
});
