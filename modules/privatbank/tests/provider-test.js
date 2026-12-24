"use strict";
/**
 * Тести без мережі: ПриватБанк — сторінки, кодування, стани операцій, помилки, платежі.
 * Запуск: node --test modules/privatbank/tests/provider-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/finance\/settlements$/.test(req)) return { today: () => "2026-12-24" };
	return orig.call(this, req, parent, ...rest);
};
const p = require("../controllers/provider");

const ACC = "UA213223130000026007233566001";
const ctx = { cred: { token: "T", id: "" }, pace: async () => {} };
const reply = (j, status = 200, type = "application/json;charset=utf-8") => new Response(status === 204 ? null : Buffer.isBuffer(j) ? j : JSON.stringify(j), { status, headers: { "content-type": type } });
let calls;
function bank(handler) {
	calls = [];
	global.fetch = async (url, o) => {
		const u = new URL(url);
		calls.push({ path: u.pathname.replace("/api", ""), q: Object.fromEntries(u.searchParams), method: o.method, headers: o.headers, body: typeof o.body === "string" ? JSON.parse(o.body) : o.body });
		if (u.pathname.endsWith("/settings")) return reply({ status: "SUCCESS", settings: { phase: "WRK", work_balance: "N" } });
		return handler(calls[calls.length - 1]);
	};
}
const t = (x) => ({ AUT_MY_ACC: ACC, AUT_CNTR_NAM: "ТОВ  Кава", AUT_CNTR_ACC: "UA903052992990004149123456789", AUT_CNTR_CRF: "20544847", CCY: "UAH", FL_REAL: "r", PR_PR: "r", DAT_OD: "23.12.2026", OSND: "Оплата", SUM: "250.75", REF: "JBKL1", REFN: "1", TRANTYPE: "C", ...x });

test("виписка: сторінки, знак, стани, залишки", async () => {
	bank((c) => {
		if (c.path.endsWith("/balance")) return reply({ status: "SUCCESS", balances: [{ acc: "інший", balanceIn: "1", balanceOut: "1" }, { acc: ACC, balanceIn: c.q.startDate === "01-12-2026" ? "100.00" : "300", balanceOut: "350.75" }] });
		if (!c.q.followId) return reply({ status: "SUCCESS", exist_next_page: true, next_page_id: "2_online", transactions: [t({}), t({ REF: "P", PR_PR: "p" }), t({ REF: "I", FL_REAL: "i" })] });
		return reply({ status: "SUCCESS", exist_next_page: false, transactions: [t({ REFN: "2", TRANTYPE: "D", SUM: "10", DLR: "PACK9", AUT_CNTR_CRF: "000000000" }), t({ REF: "S", PR_PR: "t" }), t({ REF: "N", PR_PR: "n" }), t({ REF: "Z", AUT_MY_ACC: "чужий" })] });
	});
	const r = await p.statement(ctx, { remote_id: ACC, from: "2026-12-01", to: "2026-12-23" });
	assert.deepEqual(r.lines.map((l) => [l.ext_id, l.amount, l.date, l.code, l.pay_ref]), [["JBKL11", "250.75", "2026-12-23", "20544847", null], ["JBKL12", "-10", "2026-12-23", null, "PACK9"]]);
	assert.equal(r.lines[0].name, "ТОВ Кава");
	assert.deepEqual(r.reversed, ["S1"]);
	assert.deepEqual([r.opening, r.closing], ["100.0000", "350.7500"]);
	const tr = calls.filter((c) => c.path.endsWith("/transactions"));
	assert.deepEqual(tr[0].q, { acc: ACC, startDate: "01-12-2026", endDate: "23-12-2026", limit: "100" });
	assert.equal(tr[1].q.followId, "2_online");
	assert.match(tr[0].headers["Content-Type"], /charset=/);
	assert.ok(tr[0].headers["User-Agent"] && tr[0].headers.token === "T" && !("id" in tr[0].headers));
});

test("та сама сторінка вдруге або операція без напряму — помилка, а не неповна виписка", async () => {
	const go = () => p.statement(ctx, { remote_id: ACC, from: "2026-12-01", to: "2026-12-23" });
	bank(() => reply({ status: "SUCCESS", exist_next_page: true, next_page_id: "1", transactions: [] }));
	await assert.rejects(go(), /e\.response/);
	bank(() => reply({ status: "SUCCESS", transactions: [t({ TRANTYPE: "" })] }));
	await assert.rejects(go(), /e\.response/);
	await assert.rejects(p.statement(ctx, { remote_id: "2600", from: "2026-12-01", to: "2026-12-01" }), /e\.account/);
});

test("помилки: ключ, регламент, кодування, текст банку", async () => {
	bank(() => reply({ message: "bad token" }, 401));
	await assert.rejects(p.accounts(ctx), (e) => e.auth && e.vars.msg === "bad token");
	bank(() => reply({ status: "ERROR", message: "Рахунок закрито", serviceCode: "PMT1" }));
	await assert.rejects(p.accounts(ctx), (e) => e.vars.msg === "Рахунок закрито · PMT1" && !e.uncertain);
	bank(() => reply(Buffer.from([0x7b, 0x22, 0x73, 0x74, 0x61, 0x74, 0x75, 0x73, 0x22, 0x3a, 0x22, 0x45, 0x52, 0x52, 0x4f, 0x52, 0x22, 0x2c, 0x22, 0x6d, 0x65, 0x73, 0x73, 0x61, 0x67, 0x65, 0x22, 0x3a, 0x22, 0xcd, 0xb3, 0x22, 0x7d]), 400, "application/json;charset=windows-1251"));
	await assert.rejects(p.accounts(ctx), (e) => e.vars.msg === "Ні");
	global.fetch = async () => reply({ settings: { phase: "WRK", work_balance: "Y" } });
	await assert.rejects(p.accounts(ctx), (e) => e.soft === true);
});

test("рахунки з залишків", async () => {
	bank(() => reply({ status: "SUCCESS", balances: [{ acc: ACC, currency: "UAH", nameACC: "ФОП", balanceOut: "12.5" }] }));
	assert.deepEqual(await p.accounts(ctx), [{ remote_id: ACC, iban: ACC, currency: "UAH", name: "ФОП", balance: "12.50" }]);
	bank(() => reply({ status: "SUCCESS", balances: [] }));
	await assert.rejects(p.accounts(ctx), /no_accounts/);
});

const order = { kind: "supplier", number: "15", currency: "UAH", amount: "1200.5", purpose: "Оплата", date_value: null, payer: { account: ACC }, receiver: { account: ACC, code: "20544847", name: "ТОВ" } };
test("платіж: перевірка і поля", async () => {
	assert.equal(p.payments.check(order), null);
	const key = (x) => p.payments.check({ ...order, ...x }).key.split(".").pop();
	assert.equal(key({ currency: "EUR" }), "pay_currency");
	assert.equal(key({ kind: "tax" }), "pay_treasury");
	assert.equal(key({ payer: { account: "2600" } }), "pay_payer");
	assert.equal(key({ receiver: { ...order.receiver, account: "UA003223130000026007233566001" } }), "pay_receiver");
	assert.equal(key({ receiver: { ...order.receiver, code: "12" } }), "pay_code");
	assert.equal(key({ purpose: "Опл" }), "pay_purpose");
	assert.equal(key({ meta: { actual_code: "1" } }), "pay_actual");
	const tax = { ...order, kind: "tax", purpose: "ПДВ за грудень", date_value: "2026-12-30", meta: { tax_code: "101", actual_code: "2893102110", actual_name: "Коваль І. П." }, receiver: { ...order.receiver, account: "UA128999980333149300008000001" } };
	assert.equal(p.payments.check({ ...tax, purpose: "х".repeat(141) }).key.split(".").pop(), "pay_purpose");
	bank(() => reply({ payment_ref: "R1", payment_pack_ref: "K1" }, 201));
	assert.deepEqual(await p.payments.create(ctx, order), { ref: "R1", pack: "K1", status: "new" });
	assert.deepEqual(calls[0].body, { document_number: "15", payer_account: ACC, recipient_account: ACC, recipient_nceo: "20544847", payment_naming: "ТОВ", payment_amount: "1200.50", payment_destination: "Оплата" });
	bank(() => reply({ payment_ref: "R2", payment_pack_ref: "K2" }, 201));
	await p.payments.create({ ...ctx, cred: { token: "T", id: "G1" } }, tax);
	assert.equal(calls[0].q.id, "G1");
	const { struct_code, payer_ultmt_nceo, payer_ultmt_name, payment_accept_date } = calls[0].body;
	assert.deepEqual([struct_code, payer_ultmt_nceo, payer_ultmt_name, payment_accept_date], ["101", "2893102110", "Коваль І. П.", "30.12.2026"]);
	bank(() => reply({ payment_status: "zabrakovan" }));
	assert.deepEqual(await p.payments.status(ctx, "R1"), { status: "zabrakovan", failed: true });
	bank(() => reply(null, 204));
	await p.payments.remove(ctx, "R1");
	assert.equal(calls[0].q.ref, "R1");
});

test("платіж: загублена відповідь — стан невідомий, відмова банку — відомий", async () => {
	const go = () => p.payments.create(ctx, order);
	bank(() => { throw new Error("socket hang up"); });
	await assert.rejects(go(), (e) => e.uncertain === true);
	bank(() => reply({ message: "x" }, 502));
	await assert.rejects(go(), (e) => e.uncertain === true);
	bank(() => reply({ status: "SUCCESS" }));
	await assert.rejects(go(), (e) => e.uncertain === true);
	bank(() => reply({ status: "ERROR", message: "Невірний код" }, 400));
	await assert.rejects(go(), (e) => !e.uncertain && e.status === 400);
});

test("звітність: один файл — XML, з додатками — архів; відмова в тілі відповіді", async () => {
	bank(() => reply({ result: "success", documents: [{ id: "1", result: "success" }] }));
	const f = (name) => ({ name, buffer: Buffer.from("<DECLAR/>") });
	await p.reports.upload(ctx, { code: "20544847", files: [f("A.XML")] });
	assert.equal(calls[0].path, "/proxy/eo/documents/create");
	assert.ok(!("Content-Type" in calls[0].headers));
	assert.deepEqual([calls[0].body.get("okpo"), calls[0].body.get("duplicate"), calls[0].body.get("file").name], ["20544847", "remove", "A.XML"]);
	await p.reports.upload(ctx, { code: "20544847", files: [f("A.XML"), f("B.XML")] });
	const z = calls[1].body.get("file");
	assert.equal(z.name, "A.zip");
	const buf = Buffer.from(await z.arrayBuffer());
	assert.equal(buf.readUInt32LE(0), 0x04034b50);
	assert.equal(buf.readUInt16LE(buf.length - 12), 2);
	bank(() => reply({ result: "error", error_message: "Невірне ЄДРПОУ" }));
	await assert.rejects(p.reports.upload(ctx, { code: "1", files: [f("A.XML")] }), (e) => e.vars.msg === "Невірне ЄДРПОУ" && !e.uncertain);
	bank(() => reply({ result: "success", documents: [{ result: "error", error_message: "вже подано" }] }));
	await assert.rejects(p.reports.upload(ctx, { code: "1", files: [f("A.XML")] }), (e) => e.vars.msg === "вже подано");
});
