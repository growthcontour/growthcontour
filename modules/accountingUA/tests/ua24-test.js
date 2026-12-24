"use strict";
/**
 * Тести етапів UA2 / UA4 без бази: строки реєстрації ПН (п. 201.10), суми за ставками, перенесення строків
 * з вихідних, кодування Windows-1251, календар строків і XML ПН на тестових даних.
 * Запуск: node --test modules/accountingUA/tests/ua24-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

// Заглушки бази й конфігурації: таблиці модуля не потрібні — дані підставляються в запити
const rows = { profiles: [], invoice: null, org: null };
const pool = {
	async query(sql) {
		if (/modules_accountingua_profiles/.test(sql) && /SELECT/.test(sql)) return [rows.profiles];
		if (/modules_accountingua_vat_invoices/.test(sql) && /SELECT \*/.test(sql)) return [[rows.invoice].filter(Boolean)];
		if (/SELECT entity_type FROM/.test(sql)) return [[rows.org].filter(Boolean)];
		return [[]];
	},
};
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/controllers\/accounting\/posting$/.test(req)) return { enqueue: async () => {}, registerProvider() {} };
	if (/controllers\/accounting\/params$/.test(req)) return { value: async () => undefined };
	if (/controllers\/organizations\/organizations$/.test(req)) return { responsiblesOn: async () => ({ director: { name: "Іваненко І. І.", tax_id: "1234567890" } }) };
	return orig.call(this, req, parent, ...rest);
};
const db = require("../controllers/db");
db.ensure = async () => {};
const vat = require("../controllers/vat");
const fop = require("../controllers/fop");
const xml = require("../controllers/xml");

test("строк реєстрації ПН / РК: воєнний стан — 5 і 18 число наступного місяця; до 16.01.2023 — кінець місяця і 15 число", () => {
	assert.strictEqual(vat.deadline("2026-03-15"), "2026-04-05");
	assert.strictEqual(vat.deadline("2026-02-10"), "2026-03-05");
	assert.strictEqual(vat.deadline("2026-03-16"), "2026-04-18");
	assert.strictEqual(vat.deadline("2026-12-31"), "2027-01-18");
	assert.strictEqual(vat.deadline("2021-02-10"), "2021-02-28");
	assert.strictEqual(vat.deadline("2021-03-16"), "2021-04-15");
});

test("суми за ставками з рядків регістру (і коефіцієнт для авансу)", () => {
	const r = [
		{ rate: "STD", base: "1000", amount: "200" },
		{ rate: "R7", base: "100", amount: "7" },
		{ rate: "EXEMPT", base: "50", amount: "0" },
		{ rate: "NOT_OBJECT", base: "999", amount: "0" },
	];
	const s = vat.sums(r, 1);
	assert.strictEqual(s.vat_20, "200");
	assert.strictEqual(s.vat_7, "7");
	assert.strictEqual(s.base_exempt, "50");
	assert.strictEqual(s.vat, "207");
	assert.strictEqual(s.total, "1357");
	const half = vat.sums(r, "0.5");
	assert.strictEqual(half.vat_20, "100");
});

test("строк на вихідний переноситься на наступний робочий день", () => {
	assert.strictEqual(fop.workday("2026-12-19"), "2026-12-21"); // субота
	assert.strictEqual(fop.workday("2026-12-20"), "2026-12-21"); // неділя
	assert.strictEqual(fop.workday("2026-12-21"), "2026-12-21");
});

test("Windows-1251: кирилиця України й ASCII", () => {
	const b = xml.cp1251("Їжак ґ є і № A");
	assert.deepStrictEqual([...b], [0xaf, 0xe6, 0xe0, 0xea, 0x20, 0xb4, 0x20, 0xba, 0x20, 0xb3, 0x20, 0xb9, 0x20, 0x41]);
});

test("календар: 3 група — квартальні декларація (+40 днів) і сплата (+50), ЄСВ до 20 числа", async () => {
	rows.profiles = [{ id: 1, regime: "single_3", date_from: "2026-01-01", date_to: null, single_rate: null, esv_self: 1, employees: null, note: null }];
	const cal = await fop.calendar(1, 2026, []);
	const q1 = cal.filter((c) => c.period === "2026-Q1");
	assert.ok(q1.some((c) => c.key === "single_declaration_q" && c.date === "2026-05-11")); // 10.05 — неділя
	assert.ok(q1.some((c) => c.key === "single_pay_q" && c.date === "2026-05-20"));
	assert.ok(q1.some((c) => c.key === "esv_self" && c.date === "2026-04-20"));
	assert.ok(!cal.some((c) => c.key === "single_advance"));
});

test("календар: ФОП на загальній — декларація до 30.04 і сплата до 31.07; юрособа — податок на прибуток", async () => {
	rows.profiles = [{ id: 1, regime: "general", date_from: "2025-01-01", date_to: null, single_rate: null, esv_self: 0, employees: null, note: null }];
	rows.org = { entity_type: "sole_proprietor" };
	let cal = await fop.calendar(1, 2026, []);
	assert.ok(cal.some((c) => c.key === "fop_general_declaration_y" && c.period === "2025" && c.date === "2026-04-30"));
	assert.ok(cal.some((c) => c.key === "fop_general_pay_y" && c.period === "2025" && c.date === "2026-05-11"));
	assert.ok(!cal.some((c) => c.key === "profit_declaration_y" || c.key === "profit_declaration_q"));
	rows.org = { entity_type: "legal" };
	cal = await fop.calendar(1, 2026, []);
	assert.ok(cal.some((c) => c.key === "profit_declaration_y"));
	assert.ok(cal.some((c) => c.key === "profit_declaration_q" && c.period === "2026-Q1"));
	assert.ok(!cal.some((c) => c.key === "fop_general_declaration_y"));
	rows.org = null;
});

test("календар: неприбуткова — річний звіт; Дія.City з ПДВ — ПДВ щомісяця і прибуток", async () => {
	rows.profiles = [{ id: 1, regime: "nonprofit", date_from: "2025-01-01", date_to: null, single_rate: null, esv_self: 0, employees: null, note: null }];
	let cal = await fop.calendar(1, 2026, []);
	assert.ok(cal.some((c) => c.key === "nonprofit_report_y" && c.period === "2025"));
	assert.ok(!cal.some((c) => c.key === "vat_declaration" || c.key === "profit_declaration_y"));
	rows.profiles = [{ id: 1, regime: "diia_city_vat", date_from: "2025-01-01", date_to: null, single_rate: null, esv_self: 0, employees: null, note: null }];
	cal = await fop.calendar(1, 2026, []);
	assert.ok(cal.some((c) => c.key === "vat_declaration" && c.period === "2026-01"));
	assert.ok(cal.some((c) => c.key === "profit_declaration_y"));
	assert.equal(fop.isVat("non_resident_vat"), true);
	assert.equal(fop.isNonprofit("nonprofit_vat"), true);
});

test("XML ПН J1201016: шапка, суми, рядки, назва файлу; неплатник", async () => {
	rows.invoice = {
		id: 7, kind: "pn", direction: "out", number: "15", date: "2026-03-20", id_parent: null, reason_type: "02", not_issued: 1,
		party_name: "", party_ipn: vat.NON_PAYER_IPN, party_code: "", source_type: "order", source_id: 1, source_part: "full", first_event: "shipment",
		base_20: "1000.00", vat_20: "200.00", base_14: "0", vat_14: "0", base_7: "0", vat_7: "0", base_0: "0", base_exempt: "0", total: "1200.00", vat: "200.00",
		lines: JSON.stringify([{ name: "Кавомашина", uktzed: "8516", dkpp: "", unit: "шт", unit_code: "2009", qty: "1", price: "1000", rate: "STD", base: "1000", vat: "200" }]),
		status: "ready", reg_number: null, reg_date: null, deadline: "2026-04-15", note: null,
	};
	const org = { id: 1, name: "ТОВ Тест", name_full: "ТОВ \"Тест\"", edrpou: "14360570", rnokpp: "", vat_ipn: "143605704021" };
	const r = await xml.exportXml(org, [7], { sti: "2650" });
	assert.strictEqual(r.files.length, 1);
	const f = r.files[0];
	assert.strictEqual(f.file, "26500014360570J1201016100000001510320262650.xml");
	const text = Buffer.from(f.b64, "base64").toString("latin1");
	assert.ok(text.includes("<C_DOC_SUB>010</C_DOC_SUB>"));
	assert.ok(text.includes("<HKBUY>100000000000</HKBUY>"));
	assert.ok(text.includes("<HTYPR>02</HTYPR>"));
	assert.ok(text.includes("<R04G11>1200.00</R04G11>"));
	assert.ok(text.includes('<RXXXXG008 ROWNUM="1">20</RXXXXG008>'));
	assert.ok(text.includes("<HFILL>20032026</HFILL>"));
});

test("перша подія: часткова передоплата → ПН на аванс і ПН на решту при відвантаженні; повернення → РК", async () => {
	const inserted = [];
	const saved = pool.query;
	pool.query = async (sql, p) => {
		if (/r\.source_id IN \(/.test(sql))
			return [[
				{ source_id: 5, doc_ref: "order_sale:5", line_key: "i1", rate: "STD", d: "2026-03-20", base: "1000", amount: "200" },
				{ source_id: 5, doc_ref: "order_refund:9", line_key: "i1", rate: "STD", d: "2026-03-25", base: "-500", amount: "-100" },
			]];
		if (/SELECT DISTINCT p\.id_order/.test(sql)) return [[]];
		if (/SELECT id, reference, id_client/.test(sql)) return [[{ id: 5, reference: "A-5", id_client: 1, id_client_org: null, total_base: "1200", total: "1200", currency_iso: "UAH", deleted_at: null, is_canceled: 0 }]];
		if (/FROM `t_orders_payments` WHERE id_order/.test(sql)) return [[{ d: "2026-03-10", amount: "600" }]];
		if (/orders_items/.test(sql)) return [[{ id: 1, name: "Товар", quantity: "2" }]];
		if (/SELECT id, status, number FROM/.test(sql)) return [[]];
		if (/MAX\(CAST\(number/.test(sql)) return [[{ n: inserted.filter((x) => x.kind === (p && p[1])).length }]];
		if (/SELECT id FROM .*kind = 'pn' AND source_type = 'order'/.test(sql)) return [[{ id: 101 }]];
		if (/^INSERT INTO/.test(sql.trim())) {
			inserted.push(p[0]);
			return [{ insertId: 100 + inserted.length }];
		}
		return [[]];
	};
	try {
		const r = await vat.build(1, "2026-03-01", "2026-03-31");
		assert.strictEqual(r.created, 3);
		const [adv, ship, rk] = inserted;
		assert.strictEqual(adv.source_part, "pay");
		assert.strictEqual(adv.date, "2026-03-10");
		assert.strictEqual(adv.first_event, "payment");
		assert.strictEqual(adv.vat_20, "100");
		assert.strictEqual(adv.total, "600");
		assert.strictEqual(adv.party_ipn, vat.NON_PAYER_IPN);
		assert.strictEqual(adv.reason_type, "02");
		assert.strictEqual(adv.deadline, "2026-04-05");
		assert.strictEqual(ship.source_part, "ship");
		assert.strictEqual(ship.date, "2026-03-20");
		assert.strictEqual(ship.vat_20, "100");
		assert.strictEqual(ship.deadline, "2026-04-18");
		assert.strictEqual(rk.kind, "rk");
		assert.strictEqual(rk.vat_20, "-100");
		// РК — до останньої ПН замовлення (на відвантаження), як і раніше за датою
		assert.strictEqual(rk.id_parent, 102);
		assert.strictEqual(JSON.parse(ship.lines)[0].qty, "2");
	} finally {
		pool.query = saved;
	}
});

test("перевірка ПН: коди УКТ ЗЕД для товарів, ДКПП для послуг, одиниця з кодом КСПОВО", () => {
	const vat = require("../controllers/vat");
	const base = { lines: [], party_ipn: vat.NON_PAYER_IPN, kind: "pn", total: "120" };
	const ok = { ...base, lines: [{ kind: "goods", uktzed: "8471300000", unit: "шт", unit_code: "2009" }, { kind: "service", dkpp: "62.01", unit: "послуга", unit_code: "2454" }] };
	assert.deepEqual(vat.problemsOf(ok), []);
	const bad = { ...base, lines: [{ kind: "goods", uktzed: "", unit: "кор.", unit_code: "" }, { kind: "service", dkpp: "", unit: "послуга", unit_code: "2454" }, { kind: "adjustment", uktzed: "", unit: "", unit_code: "" }] };
	assert.deepEqual(vat.problemsOf(bad), ["uktzed", "dkpp", "unit"]);
});

test("зведена ПН на неплатників за день: два замовлення одного дня — одна ПН з типом причини 11", async () => {
	const inserted = [];
	const saved = pool.query;
	pool.query = async (sql, p) => {
		if (/r\.source_id IN \(/.test(sql))
			return [[
				{ source_id: 5, doc_ref: "order_sale:5", line_key: "i1", rate: "STD", d: "2026-03-20", base: "100", amount: "20" },
				{ source_id: 6, doc_ref: "order_sale:6", line_key: "i1", rate: "STD", d: "2026-03-20", base: "50", amount: "10" },
			]];
		if (/FROM `t_modules_accountingua_profiles`/.test(sql)) return [[{ id: 1, regime: "general_vat", date_from: "2026-01-01", date_to: null, pn_payers: "order", pn_nonpayers: "daily" }]];
		if (/SELECT DISTINCT p\.id_order/.test(sql)) return [[]];
		if (/SELECT id, reference, id_client/.test(sql)) return [[{ id: p[0], reference: "A-" + p[0], id_client: 1, id_client_org: null, deleted_at: null, is_canceled: 0 }]];
		if (/orders_items/.test(sql)) return [[{ id: 1, name: "Товар", quantity: "1" }]];
		if (/SELECT id, status, number FROM/.test(sql)) return [[]];
		if (/MAX\(CAST\(number/.test(sql)) return [[{ n: inserted.length }]];
		if (/^INSERT INTO/.test(sql.trim())) {
			inserted.push(p[0]);
			return [{ insertId: 200 + inserted.length }];
		}
		if (/^DELETE/.test(sql.trim())) return [{ affectedRows: 0 }];
		return [[]];
	};
	try {
		await vat.build(1, "2026-03-01", "2026-03-31");
		assert.strictEqual(inserted.length, 1);
		const pn = inserted[0];
		assert.strictEqual(pn.source_type, "daily_np");
		assert.strictEqual(pn.source_id, 20260320);
		assert.strictEqual(pn.reason_type, "11");
		assert.strictEqual(pn.vat_20, "30");
		assert.deepStrictEqual(JSON.parse(pn.source_orders), [5, 6]);
		assert.strictEqual(JSON.parse(pn.lines).length, 2, "різні ціни — окремі рядки");
	} finally {
		pool.query = saved;
	}
});

test("касовий метод: ПН на кожну оплату пропорційно продажу, на дату оплати", async () => {
	const inserted = [];
	const saved = pool.query;
	pool.query = async (sql, p) => {
		if (/r\.source_id IN \(/.test(sql)) return [[{ source_id: 5, doc_ref: "order_sale:5", line_key: "i1", rate: "STD", d: "2026-03-01", base: "1000", amount: "200" }]];
		if (/FROM `t_modules_accountingua_profiles`/.test(sql)) return [[{ id: 1, regime: "general_vat", date_from: "2026-01-01", date_to: null, pn_payers: "order", pn_nonpayers: "order", vat_cash: 1 }]];
		if (/SELECT DISTINCT p\.id_order/.test(sql)) return [[]];
		if (/SELECT id, reference, id_client/.test(sql)) return [[{ id: 5, reference: "A-5", id_client: 1, id_client_org: null, deleted_at: null, is_canceled: 0 }]];
		if (/FROM `t_orders_payments` WHERE id_order/.test(sql)) return [[{ id: 1, d: "2026-03-10", amount: "300" }, { id: 2, d: "2026-04-05", amount: "900" }]];
		if (/orders_items/.test(sql)) return [[{ id: 1, name: "Товар", quantity: "2" }]];
		if (/SELECT id, status, number FROM/.test(sql)) return [[]];
		if (/MAX\(CAST\(number/.test(sql)) return [[{ n: inserted.length }]];
		if (/^INSERT INTO/.test(sql.trim())) {
			inserted.push(p[0]);
			return [{ insertId: 300 + inserted.length }];
		}
		if (/^DELETE/.test(sql.trim())) return [{ affectedRows: 0 }];
		return [[]];
	};
	try {
		await vat.build(1, "2026-03-01", "2026-04-30");
		assert.deepStrictEqual(inserted.map((x) => [x.source_part, x.date, x.vat_20, x.first_event]), [["c1", "2026-03-10", "50", "payment"], ["c2", "2026-04-05", "150", "payment"]]);
	} finally {
		pool.query = saved;
	}
});
