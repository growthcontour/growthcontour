"use strict";

/**
 * Тести облікової політики без бази (npm test): схема і значення за замовчуванням, перевірка значень, розширення
 * пакетів країн, порівняння версій, вибір версії на дату, правила затвердження, зміна методу оцінки запасів з дати.
 * Запуск: node --test controllers/accounting/policies-test.js
 */
for (const k of ["JWT_SECRET", "JWT_REFRESH_SECRET", "TFA_ENC_KEY", "APP_ENCRYPTION_KEY", "WEBCHAT_FILE_SECRET", "SESSION_SECRET"]) if (!process.env[k]) process.env[k] = "x".repeat(64);
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");

/* ─── Підміна бази: обробники за текстом запиту ─── */
const db = { handlers: [], log: [] };
const route = (sql, params) => {
	db.log.push({ sql, params });
	for (const [re, fn] of db.handlers) if (re.test(sql)) return fn(sql, params);
	return [[]];
};
const conn = { query: async (sql, params) => route(sql, params), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} };
const fakePool = { query: async (sql, params) => route(sql, params), getConnection: async () => conn };
const fakePeriods = { result: { ok: true }, check: async () => fakePeriods.result };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return fakePool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	if (/accounting\/periods$/.test(req) || req === "./periods") return fakePeriods;
	if (/finance\/rates$/.test(req)) return { types: async () => [{ id: 3, name: "NBU" }] };
	if (/authorization\/authorization$/.test(req)) return { invalidatePermissions() {}, hasPermission: () => true };
	return orig.call(this, req, parent, ...rest);
};
const pol = require("./policies");
const { cleanSettings, cleanProvisions, merge, defaultsOf, diffOf } = pol._test;
const reset = (handlers = []) => {
	db.handlers = handlers;
	db.log = [];
	pol.invalidate();
	fakePeriods.result = { ok: true };
};
// Сторінка прав уже "є" — ready() не створює її
const pageExists = [/users_permissions_pages` WHERE slug/, () => [[{ id: 1 }]]];

test("значення за замовчуванням збігаються з поведінкою до появи політики", () => {
	const d = pol.DEFAULTS;
	assert.equal(d.inventory.method, "average");
	assert.equal(d.inventory.allocation, "value");
	assert.equal(d.inventory.negative, "settings");
	assert.equal(d.fx.id_rate_type, null);
	assert.equal(d.closing.close_status, "soft_closed");
	assert.equal(d.reserves.doubtful_method, "none");
	for (const b of pol.RESERVE_BUCKETS) assert.equal(d.reserves[`rate_${b}`], "0");
});

test("перевірка значень: варіанти, відсотки, тип курсу", async () => {
	const schema = pol.schemaFor(null);
	const ok = await cleanSettings(schema, { inventory: { method: "fifo", allocation: "weight" }, reserves: { doubtful_method: "aging", rate_d90p: "50,5" }, fx: { id_rate_type: 3 } });
	assert.equal(ok.inventory.method, "fifo");
	assert.equal(ok.inventory.allocation, "weight");
	assert.equal(ok.inventory.negative, "settings", "відсутнє поле — значення за замовчуванням");
	assert.equal(ok.reserves.rate_d90p, "50.5", "кома як десятковий роздільник");
	assert.equal(ok.fx.id_rate_type, 3);
	await assert.rejects(cleanSettings(schema, { inventory: { method: "lifo" } }), (e) => e.status === 400 && e.vars.field === "inventory.method");
	await assert.rejects(cleanSettings(schema, { reserves: { rate_d30: "101" } }), (e) => e.vars.field === "reserves.rate_d30");
	await assert.rejects(cleanSettings(schema, { reserves: { rate_d30: "-1" } }), (e) => e.vars.field === "reserves.rate_d30");
	await assert.rejects(cleanSettings(schema, { fx: { id_rate_type: 99 } }), (e) => e.vars.field === "fx.id_rate_type");
	assert.equal((await cleanSettings(schema, { fx: { id_rate_type: "" } })).fx.id_rate_type, null);
});

test("текстові положення: лише відомі розділи, обрізання пробілів, межа довжини", () => {
	const p = cleanProvisions({ inventory: "  Запаси оцінюються за FIFO.\r\n", unknown: "x", costs: "   " });
	assert.deepEqual(p, { inventory: "Запаси оцінюються за FIFO." });
	assert.throws(() => cleanProvisions({ other: "x".repeat(20001) }), (e) => e.message === "policies.e.provision_size");
});

test("злиття збереженої версії зі схемою: нові поля отримують значення за замовчуванням", () => {
	const schema = pol.schemaFor(null);
	const v = merge(schema, JSON.stringify({ inventory: { method: "fifo" }, closing: { close_status: "closed" }, obsolete: { x: 1 } }));
	assert.equal(v.inventory.method, "fifo");
	assert.equal(v.inventory.allocation, "value");
	assert.equal(v.closing.close_status, "closed");
	assert.equal(v.obsolete, undefined);
});

test("розширення пакета країни: поля з назвами, стандарт обліку", () => {
	assert.throws(() => pol.registerFields("XX", "assets", [{ key: "lva", type: "choice", options: ["a"] }]), /names\.en/);
	assert.throws(() => pol.registerFields("XX", "nope", []), /unknown section/);
	assert.throws(() => pol.registerFields("XX", "inventory", [{ key: "method", type: "bool", names: { en: "x" } }]), /core field/);
	pol.registerFields("XX", "assets", [{ key: "lva_policy", type: "choice", options: ["full", "half"], default: "full", names: { en: "LVA" } }]);
	pol.registerStandard("XX", "xx_gaap", { en: "XX GAAP" });
	const sx = pol.schemaFor("XX");
	const assets = sx.find((s) => s.key === "assets");
	assert.ok(assets.fields.some((f) => f.key === "lva_policy" && f.country === "XX" && f.names.en === "LVA"));
	assert.deepEqual(sx.find((s) => s.key === "general").fields[0].options, ["xx_gaap", "ifrs", "ifrs_sme", "national"]);
	assert.equal(defaultsOf(sx).assets.lva_policy, "full");
	// Інша країна полів пакета не бачить
	assert.ok(!pol.schemaFor("YY").find((s) => s.key === "assets").fields.some((f) => f.key === "lva_policy"));
	assert.equal(pol.standardName("XX", "xx_gaap", "uk"), "XX GAAP", "немає мови — англійська");
});

test("порівняння версій: змінені поля і тексти", () => {
	const schema = pol.schemaFor(null);
	const a = defaultsOf(schema);
	const b = merge(schema, { inventory: { method: "fifo" }, reserves: { doubtful_method: "aging" } });
	const d = diffOf(schema, a, b, { inventory: "старий" }, { inventory: "новий", costs: "текст" }, 2);
	assert.equal(d.version, 2);
	assert.deepEqual(d.fields.map((f) => `${f.section}.${f.key}:${f.from}>${f.to}`).sort(), ["inventory.method:average>fifo", "reserves.doubtful_method:none>aging"]);
	assert.deepEqual(d.provisions, ["inventory", "costs"]);
});

test("версія на дату: найпізніша затверджена з датою початку не пізніше за дату", async () => {
	reset([
		[/SELECT country FROM `t_organizations`/, () => [[{ country: null }]]],
		[/status = 'approved' ORDER BY date_from DESC/, () => [[
			{ id: 12, version: 3, date_from: "2026-07-01", settings: JSON.stringify({ inventory: { method: "fifo" } }) },
			{ id: 11, version: 1, date_from: "2026-01-01", settings: JSON.stringify({ inventory: { method: "average", allocation: "qty" } }) },
		]]],
	]);
	assert.equal((await pol.at(1, "2025-12-31")).id, null, "до першої версії — значення за замовчуванням");
	assert.equal((await pol.at(1, "2025-12-31")).settings.inventory.method, "average");
	const mid = await pol.at(1, "2026-06-30");
	assert.equal(mid.version, 1);
	assert.equal(mid.settings.inventory.allocation, "qty");
	const late = await pol.at(1, "2026-07-01");
	assert.equal(late.version, 3);
	assert.equal(late.settings.inventory.method, "fifo");
	assert.equal(late.settings.inventory.allocation, "value", "поле, не задане у версії, — за замовчуванням, а не з попередньої версії");
});

test("резолвер для масових розрахунків: окремо по організаціях і датах", async () => {
	reset([
		[/FROM `t_accounting_policies` p JOIN/, () => [[
			{ id_organization: 1, date_from: "2026-03-01", settings: { inventory: { method: "fifo" } }, country: null },
			{ id_organization: 1, date_from: "2026-01-01", settings: { inventory: { method: "average" } }, country: null },
			{ id_organization: 2, date_from: "2026-02-01", settings: { inventory: { allocation: "weight" } }, country: null },
		]]],
	]);
	const at = await pol.resolver();
	assert.equal(at(1, "2026-02-28").inventory.method, "average");
	assert.equal(at(1, "2026-03-01 10:00:00").inventory.method, "fifo");
	assert.equal(at(2, "2026-01-15").inventory.allocation, "value");
	assert.equal(at(2, "2026-02-15").inventory.allocation, "weight");
	assert.equal(at(3, "2026-02-15").inventory.method, "average", "організація без версій — значення за замовчуванням");
});

test("затвердження: дата після останньої затвердженої, відкритий період, повторне затвердження", async () => {
	const draft = { id: 5, id_organization: 1, version: 2, status: "draft", date_from: "2026-05-01", settings: JSON.stringify({ inventory: { method: "fifo" } }) };
	let last = { id: 4, date_from: "2026-06-01", settings: "{}" };
	let updated = null;
	reset([
		pageExists,
		[/FROM `t_accounting_policies` WHERE id = \? FOR UPDATE/, () => [[draft]]],
		[/status = 'approved' ORDER BY date_from DESC, version DESC LIMIT 1/, () => [[last]]],
		[/SELECT id, name_short, name_full, country/, () => [[{ id: 1, name_short: "A", country: null }]]],
		[/UPDATE `t_accounting_policies` SET status = 'approved'/, (sql, p) => ((updated = p), [{ affectedRows: 1 }])],
		[/t_inventory_dirty/, () => [{ affectedRows: 7 }]],
		[/FOR UPDATE/, () => [[{ id: 1 }]]],
	]);
	const req = { user: { id: 9 } };
	await assert.rejects(pol.approve(req, 5), (e) => e.message === "policies.e.date_order" && e.vars.date === "2026-06-01");
	last = { id: 4, date_from: "2026-01-01", settings: "{}" };
	fakePeriods.result = { ok: false, reason: "closed" };
	await assert.rejects(pol.approve(req, 5), (e) => e.message === "policies.e.period_closed");
	fakePeriods.result = { ok: false, reason: "no_period" };
	const r = await pol.approve(req, 5);
	assert.equal(r.ok, true, "рік ще не створено — затвердити можна");
	assert.equal(r.inventory_changed, true);
	assert.equal(r.requeued, 7, "зміна методу запасів — товари в черзі переоцінки");
	assert.equal(JSON.parse(updated[0]).inventory.method, "fifo");
	assert.equal(updated[1], 9, "хто затвердив");
	draft.status = "approved";
	await assert.rejects(pol.approve(req, 5), (e) => e.message === "policies.e.already_approved");
});

test("скасувати затвердження можна лише останньої версії", async () => {
	const row = { id: 4, id_organization: 1, version: 1, status: "approved", date_from: "2026-01-01", settings: "{}" };
	reset([
		pageExists,
		[/FROM `t_accounting_policies` WHERE id = \? FOR UPDATE/, () => [[row]]],
		[/SELECT id FROM `t_accounting_policies` WHERE id_organization = \? AND status = 'approved' ORDER BY/, () => [[{ id: 6 }]]],
	]);
	await assert.rejects(pol.revoke({ user: { id: 1 } }, 4), (e) => e.message === "policies.e.revoke_last");
});

test("чернетку змінювати можна, затверджену — ні", async () => {
	reset([pageExists, [/SELECT \* FROM `t_accounting_policies` WHERE id = \?/, () => [[{ id: 4, id_organization: 1, status: "approved" }]]]]);
	await assert.rejects(pol.save({ user: { id: 1 } }, { id: 4, date_from: "2026-01-01" }), (e) => e.message === "policies.e.approved_locked");
});

/* ─── Оцінка запасів: метод з політики на дату руху ─── */
test("зміна методу з дати: залишок за середньою стає партією FIFO", async () => {
	const inv = require("./inventory");
	const moves = [
		{ id: 1, id_warehouse: 10, type: "receipt", qty: "10", cost_price: "10", ref_type: null, ref_id: null, comment: null, date_add: "2026-01-05 10:00:00", id_organization: 1, wh_type: "store" },
		{ id: 2, id_warehouse: 10, type: "receipt", qty: "10", cost_price: "20", ref_type: null, ref_id: null, comment: null, date_add: "2026-01-10 10:00:00", id_organization: 1, wh_type: "store" },
		{ id: 3, id_warehouse: 10, type: "writeoff", qty: "-5", cost_price: null, ref_type: null, ref_id: null, comment: null, date_add: "2026-01-20 10:00:00", id_organization: 1, wh_type: "store" },
		// з 2026-02-01 — FIFO: залишок 15 × 15 стає однією партією
		{ id: 4, id_warehouse: 10, type: "receipt", qty: "5", cost_price: "30", ref_type: null, ref_id: null, comment: null, date_add: "2026-02-05 10:00:00", id_organization: 1, wh_type: "store" },
		{ id: 5, id_warehouse: 10, type: "writeoff", qty: "-16", cost_price: null, ref_type: null, ref_id: null, comment: null, date_add: "2026-02-10 10:00:00", id_organization: 1, wh_type: "store" },
	];
	let valued = null;
	let layers = null;
	reset([
		[/FROM `t_products_stock_movements` m JOIN `t_products_warehouses` w/, () => [moves]],
		[/is_default = 1/, () => [[{ id: 1 }]]],
		[/FROM `t_accounting_policies` p JOIN/, () => [[{ id_organization: 1, date_from: "2026-02-01", settings: { inventory: { method: "fifo" } }, country: null }]]],
		[/SELECT cost_price AS cost FROM `t_products`/, () => [[{ cost: "1" }]]],
		[/INSERT INTO `t_inventory_valuation`/, (sql, p) => ((valued = p[0]), [{}])],
		[/INSERT INTO `t_inventory_layers`/, (sql, p) => ((layers = p[0]), [{}])],
	]);
	await inv.valueItem(100, 0);
	const amount = (id) => valued.find((r) => r[0] === id)[11];
	const method = (id) => valued.find((r) => r[0] === id)[14];
	assert.equal(method(3), "average");
	assert.equal(amount(3), "-75", "середня (10×10 + 10×20) / 20 = 15 × 5");
	assert.equal(method(5), "fifo");
	assert.equal(amount(5), "-255", "FIFO: 15 × 15 (залишок за середньою) + 1 × 30");
	assert.deepEqual(layers.map((l) => [l[3], l[5], l[6]]), [[4, "4", "30"]], "лишилась партія надходження 05.02: 4 × 30");
});

test("додаткові витрати за вагою: вага товару в кг × кількість, одиниці ваги", async () => {
	const inv = require("./inventory");
	const moves = [{ id: 1, id_warehouse: 10, type: "receipt", qty: "10", cost_price: "10", ref_type: "stock_document", ref_id: 77, comment: null, date_add: "2026-03-05 10:00:00", id_organization: 1, wh_type: "store" }];
	let valued = null;
	reset([
		[/FROM `t_products_stock_movements` m JOIN `t_products_warehouses` w/, () => [moves]],
		[/is_default = 1/, () => [[{ id: 1 }]]],
		[/FROM `t_accounting_policies` p JOIN/, () => [[{ id_organization: 1, date_from: "2026-01-01", settings: { inventory: { allocation: "weight" } }, country: null }]]],
		[/SELECT cost_price AS cost FROM `t_products`/, () => [[{ cost: "1" }]]],
		[/FROM `t_inventory_landed_costs` WHERE id_document IN/, () => [[{ id_document: 77, amount: "100" }]]],
		[/SELECT d.status, d.date_document, w.id_organization/, () => [[{ status: "posted", date_document: "2026-03-05", id_organization: 1 }]]],
		// товар 100: 2 кг × 10 = 20 кг; товар 200: 500 г × 10 = 5 кг → частка 100 — 0.8
		[/SUM\(m.qty \* COALESCE\(m.cost_price, 0\)\) AS v/, () => [[
			{ id_product: 100, id_variant: 0, q: "10", v: "100", weight: "2", weight_unit: "kg", weight_impact: null },
			{ id_product: 200, id_variant: 0, q: "10", v: "900", weight: "500", weight_unit: "g", weight_impact: null },
		]]],
		[/INSERT INTO `t_inventory_valuation`/, (sql, p) => ((valued = p[0]), [{}])],
	]);
	await inv.valueItem(100, 0);
	assert.equal(valued[0][10], "18", "10 + 100 × 0.8 / 10");
	// Без ваги в документі — за вартістю: 100 / 1000 × 100 / 10 = 1
	db.handlers = db.handlers.map(([re, fn]) => (String(re).includes("AS v") ? [re, () => [[{ id_product: 100, id_variant: 0, q: "10", v: "100", weight: null, weight_unit: null, weight_impact: null }, { id_product: 200, id_variant: 0, q: "10", v: "900", weight: null, weight_unit: null, weight_impact: null }]]] : [re, fn]));
	await inv.valueItem(100, 0);
	assert.equal(valued[0][10], "11");
});
