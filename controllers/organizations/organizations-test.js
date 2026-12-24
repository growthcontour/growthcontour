"use strict";

/**
 * Тести картки організації без бази (npm test): види діяльності (довідник пакета, один основний на дату),
 * відповідальні особи (ролі без перетину періодів, ПІБ з користувача, особа на дату), сертифікати КЕП,
 * внутрішньогрупові зв'язки.
 * Запуск: node --test controllers/organizations/organizations-test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

const db = { handlers: [] };
const route = (sql, params) => {
	for (const [re, fn] of db.handlers) if (re.test(sql)) return fn(sql, params);
	return [[]];
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async (sql, p) => route(sql, p) };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	return orig.call(this, req, parent, ...rest);
};
const orgs = require("./organizations");
const { cleanActivities, cleanResponsibles, cleanCertificates } = orgs._test;

test("види діяльності: код і назва з довідника пакета, один основний на будь-яку дату", async () => {
	orgs.registerLookup("XX", "activity", { search: async () => [], byCode: async (c) => (c === "47.91" ? { code: c, name: "Роздрібна торгівля через інтернет" } : null) });
	const a = await cleanActivities("XX", [{ code: "47.91", is_main: true }]);
	assert.equal(a[0].name, "Роздрібна торгівля через інтернет");
	await assert.rejects(cleanActivities("XX", [{ code: "99.99" }]), (e) => e.message === "organizations.e.activity_code");
	// Без довідника країни — код вручну, назва обов'язкова
	await assert.rejects(cleanActivities("YY", [{ code: "62.01" }]), (e) => e.message === "organizations.e.activity_name");
	// Зміна основного виду з дати — без перетину; з перетином — помилка
	const ok = await cleanActivities("YY", [
		{ code: "62.01", name: "Програмування", is_main: true, date_to: "2025-12-31" },
		{ code: "47.91", name: "Торгівля", is_main: true, date_from: "2026-01-01" },
	]);
	assert.equal(ok.length, 2);
	await assert.rejects(cleanActivities("YY", [{ code: "62.01", name: "A", is_main: true }, { code: "47.91", name: "B", is_main: true, date_from: "2026-01-01" }]), (e) => e.message === "organizations.e.activity_main");
	await assert.rejects(cleanActivities("YY", [{ code: "62.01", name: "A", date_from: "2026-02-01", date_to: "2026-01-01" }]), (e) => e.message === "organizations.e.activity_dates");
});

test("відповідальні: керівник без перетину періодів, кілька бухгалтерів одночасно, ПІБ з користувача", async () => {
	db.handlers = [[/FROM `t_users` WHERE id = \?/, (s, p) => [[p[0] === 7 ? { id: 7, name: "Петренко Ольга" } : null]]]];
	const r = await cleanResponsibles([
		{ role: "director", name: "Іваненко І.", date_to: "2025-06-30" },
		{ role: "director", name: "Сидоренко С.", date_from: "2025-07-01" },
		{ role: "accountant", name: "А" },
		{ role: "accountant", id_user: 7 },
		{ role: "unknown", name: "x" },
	]);
	assert.equal(r.length, 4, "невідома роль відкидається");
	assert.equal(r[3].name, "Петренко Ольга");
	await assert.rejects(cleanResponsibles([{ role: "director", name: "A" }, { role: "director", name: "B", date_from: "2026-01-01" }]), (e) => e.message === "organizations.e.responsible_overlap" && e.vars.role === "director");
	await assert.rejects(cleanResponsibles([{ role: "cashier", id_user: 8 }]), (e) => e.message === "organizations.e.responsible_user");
	await assert.rejects(cleanResponsibles([{ role: "cashier" }]), (e) => e.message === "organizations.e.responsible_name");
});

test("особа на дату: діюча на дату, для кількох — та, що почала пізніше", async () => {
	db.handlers = [[/FROM `t_organizations_responsibles` WHERE id_organization/, (s, p) => {
		assert.deepEqual(p, [1, "2025-05-10", "2025-05-10"]);
		return [[{ role: "director", name: "Іваненко", title: "Директор", basis: "Статут", id_user: null }, { role: "accountant", name: "Нова", title: null, basis: null, id_user: 3 }, { role: "accountant", name: "Стара", title: null, basis: null, id_user: null }]];
	}]];
	const p = await orgs.responsiblesOn(1, "2025-05-10");
	assert.equal(p.director.name, "Іваненко");
	assert.equal(p.director.basis, "Статут");
	assert.equal(p.accountant.name, "Нова");
	assert.equal(p.accountant.id_user, 3);
});

test("сертифікати КЕП: строк обов'язковий, власник, дублікати", async () => {
	const c = await cleanCertificates([{ serial: "  3a 7f 00 ", owner_name: "Іваненко", valid_to: "2027-01-31", purpose: "x", storage: "y" }]);
	assert.equal(c[0].serial, "3A7F00");
	assert.equal(c[0].purpose, "sign");
	assert.equal(c[0].storage, "token");
	await assert.rejects(cleanCertificates([{ serial: "1", owner_name: "A" }]), (e) => e.message === "organizations.e.cert_valid_to");
	await assert.rejects(cleanCertificates([{ serial: "1", owner_name: "A", valid_from: "2027-02-01", valid_to: "2027-01-01" }]), (e) => e.message === "organizations.e.cert_dates");
	await assert.rejects(cleanCertificates([{ serial: "1", valid_to: "2027-01-01" }]), (e) => e.message === "organizations.e.cert_owner");
	await assert.rejects(cleanCertificates([{ serial: "1", owner_name: "A", valid_to: "2027-01-01" }, { serial: "1", owner_name: "B", valid_to: "2028-01-01" }]), (e) => e.message === "organizations.e.cert_dup");
});

test("внутрішньогрупові: контрагент — інша організація групи, але не сама організація", async () => {
	db.handlers = [[/WHERE id_client IS NOT NULL OR id_supplier IS NOT NULL/, () => [[{ id: 2, id_client: 50, id_supplier: null }, { id: 3, id_client: null, id_supplier: 70 }]]]];
	orgs.invalidate();
	assert.equal(await orgs.groupPartner({ client: 50 }, 1), 2);
	assert.equal(await orgs.groupPartner({ supplier: 70 }, 1), 3);
	assert.equal(await orgs.groupPartner({ client: 50 }, 2), null, "операція організації з самою собою");
	assert.equal(await orgs.groupPartner({ client: 51 }, 1), null);
});
