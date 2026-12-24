"use strict";
/**
 * Тести без мережі: Вчасно.ЕДО — надсилання, стани, сторінки, помилки, підпис.
 * Запуск: node --test modules/vchasno/tests/provider-test.js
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
const p = require("../controllers/provider");

const ctx = { cred: { token: "T" }, pace: async () => {} };
const reply = (j, status = 200, headers = { "content-type": "application/json" }) => new Response(j === null ? null : Buffer.isBuffer(j) ? j : JSON.stringify(j), { status, headers });
let calls;
function api(handler) {
	calls = [];
	global.fetch = async (url, o) => {
		const u = new URL(url);
		calls.push({ path: u.pathname.replace("/api/v2", ""), q: u.searchParams, method: o.method, headers: o.headers, body: o.body });
		return handler(calls[calls.length - 1]);
	};
}
const doc = { file: Buffer.from("%PDF-1.4"), title: "Акт_№ 7/2", number: "7/2", date: "2026-12-24", amount: "1200.55", currency: "UAH", kind: "act", code: "20544847", emails: ["a@b.ua", "c@d.ua"], first: "owner", their_signs: 1, key: "gc-5-1" };

test("надсилання: параметри, копійки, назва файлу без реквізитів", async () => {
	api(() => reply({ documents: [{ id: "D1", status: 7001, status_text: "Готовий", title: "Акт", number: "7/2", amount: 120055, date: "2026-12-24T00:00:00+02:00", url: "https://edo.vchasno.ua/app/documents/D1" }] }, 201));
	const r = await p.send(ctx, doc);
	assert.deepEqual([r.id, r.state, r.amount, r.date, r.currency], ["D1", "to_sign", "1200.5500", "2026-12-24", "UAH"]);
	const c = calls[0];
	assert.equal(c.headers.Authorization, "T");
	assert.ok(!("Content-Type" in c.headers));
	assert.deepEqual(["amount", "category", "vendor_id", "recipient_edrpou", "expected_recipient_signatures", "first_sign_by"].map((k) => c.q.get(k)), ["120055", "1", "gc-5-1", "20544847", "1", "owner"]);
	assert.deepEqual(c.q.getAll("recipient_emails"), ["a@b.ua", "c@d.ua"]);
	assert.ok(!c.body.get("file").name.includes("_"));
	await p.send(ctx, { ...doc, currency: "EUR" });
	assert.equal(calls[1].q.get("amount"), null);
	await assert.rejects(p.send(ctx, { ...doc, file: Buffer.alloc(16 * 1024 * 1024) }), /e\.size/);
});

test("стани залежать від напряму", async () => {
	const st = async (n, dir) => {
		api(() => reply({ documents: [{ id: "D", status: n }], next_cursor: null }));
		return (await p.info(ctx, ["D"], dir))[0].state;
	};
	assert.deepEqual([await st(7002, "out"), await st(7003, "out"), await st(7004, "out"), await st(7007, "out"), await st(7008, "out"), await st(7006, "out")], ["partner", "to_sign", "partner", "partner", "done", "rejected"]);
	assert.deepEqual([await st(7002, "in"), await st(7003, "in"), await st(7004, "in"), await st(7007, "in"), await st(7011, "in")], ["to_sign", "partner", "to_sign", "to_sign", "removed"]);
});

test("сторінки; той самий курсор — помилка, а не нескінченний цикл", async () => {
	api((c) => reply({ documents: [{ id: c.q.get("cursor") || "A", status: 7004, edrpou_owner: "1", company_name: "ТОВ" }], next_cursor: c.q.get("cursor") ? null : "B" }));
	assert.deepEqual((await p.incoming(ctx, "2026-12-01")).map((x) => [x.id, x.code, x.state]), [["A", "1", "to_sign"], ["B", "1", "to_sign"]]);
	assert.equal(calls[0].q.get("date_sent_from"), "2026-12-01");
	api(() => reply({ documents: [], next_cursor: "B" }));
	await assert.rejects(p.incoming(ctx, "2026-12-01"), /e\.response/);
});

test("помилки: токен, тариф, ліміт, загублена відповідь", async () => {
	api(() => reply({ code: "login_required", reason: "x" }, 403));
	await assert.rejects(p.check(ctx), (e) => e.auth && /e\.token/.test(e.message));
	api(() => reply({ code: "access_denied", reason: "тариф" }, 403));
	await assert.rejects(p.check(ctx), (e) => !e.auth && /e\.access/.test(e.message));
	api(() => reply({ code: "rate_upload_overlimit" }, 400));
	await assert.rejects(p.send(ctx, doc), (e) => /e\.limit/.test(e.message) && !e.uncertain);
	api(() => { throw new Error("socket hang up"); });
	await assert.rejects(p.send(ctx, doc), (e) => e.uncertain === true);
	await assert.rejects(p.incoming(ctx, "2026-12-01"), (e) => e.uncertain === false);
	api((c) => reply({ documents: [{ id: "Z", vendor_id: "gc-5-10", status: 7001 }, { id: "D1", vendor_id: "gc-5-1", status: 7001 }] }));
	assert.equal((await p.find(ctx, "gc-5-1")).id, "D1");
});

test("хмарний підпис: очікування, токен, відмова зупиняє чергу", async () => {
	api(() => reply({ status: "init" }));
	assert.equal((await p.cloud.check(ctx, "S")).state, "wait");
	api(() => reply({ status: "ready", token: "K" }));
	assert.deepEqual(await p.cloud.check(ctx, "S"), { state: "ready", token: "K" });
	api(() => reply({ status: "provided" }));
	assert.equal((await p.cloud.check(ctx, "S")).state, "expired");
	api(() => reply(null, 201));
	await p.cloud.sign(ctx, { token: "K", key: "C", password: "p", id: "D1" });
	assert.deepEqual(JSON.parse(calls[0].body), { auth_session_token: "K", client_id: "C", password: "p", document_id: "D1" });
	api(() => reply({ code: "x", reason: "Невірний пароль" }, 400));
	await assert.rejects(p.cloud.sign(ctx, { token: "K", key: "C", password: "p", id: "D1" }), (e) => e.stop && /Невірний/.test(e.vars.msg));
});

test("файли і причина відмови", async () => {
	api(() => reply(Buffer.from("%PDF"), 200, { "content-type": "application/pdf" }));
	assert.equal((await p.file(ctx, "D1", "original")).ext, ".pdf");
	api(() => reply({ comments: [{ type: "comment", text: "а", date_created: "3" }, { type: "rejection", text: "Помилка в сумі", date_created: "2" }] }));
	assert.equal(await p.reason(ctx, "D1"), "Помилка в сумі");
});
