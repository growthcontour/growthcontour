"use strict";
/**
 * Передача звітів і ПН у кабінет банку без мережі й бази.
 * Запуск: node --test modules/accountingUA/tests/uploads-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const sent = [];
const rows = [];
let fail = null;
const pool = { query: async (sql, p) => (/^INSERT/.test(sql) ? (rows.push(p[0]), [{}]) : [[]]) };
const httpErr = (status, message) => Object.assign(new Error(message), { status });
Module._load = function (req, parent, ...rest) {
	if (/uploads-test/.test(req) || !parent || !/controllers.uploads\.js$/.test(parent.filename)) return orig.call(this, req, parent, ...rest);
	if (req === "./db") return { pool, P: "t_", httpErr };
	if (/bank-api$/.test(req)) return { uploadReport: async (org, conn, doc) => { if (fail) throw fail; sent.push([org, conn, doc]); return { service: "Приват" }; } };
	if (req === "./reports") return { get: async (o, id) => ({ id, status: id === 1 ? "ready" : "sent" }), exportXml: async () => ({ files: [{ file: "A.XML", b64: "YQ==" }, { file: "B.XML", b64: "Yg==" }], warnings: [] }) };
	if (req === "./submissions") return { lastFormed: async () => 7, setChannel: async (id, c) => rows.push([id, c]) };
	if (req === "./vat") return { get: async (o, id) => ({ id, number: "№" + id, direction: id === 9 ? "in" : "out", status: id === 8 ? "registered" : "ready" }) };
	if (req === "./xml") return { exportXml: async (o, ids) => ({ files: [{ file: `P${ids[0]}.XML`, b64: "YQ==" }] }) };
	return orig.call(this, req, parent, ...rest);
};
const u = require("../controllers/uploads");
const org = { id: 3, edrpou: "20544847" };
const req = { user: { userId: 5 } };
const say = (e) => e.message.split(".").pop();

test("звіт: усі файли разом, запис прив'язано до подання; не готовий — відмова", async () => {
	assert.equal((await u.report(req, org, { id: 1, id_connection: 4, sti: "2650" })).service, "Приват");
	assert.deepEqual([sent[0][0], sent[0][1], sent[0][2].code, sent[0][2].files.map((f) => f.name + f.buffer)], [3, 4, "20544847", ["A.XMLa", "B.XMLb"]]);
	assert.deepEqual([rows[0].id_submission, rows[0].file_name, rows[0].id_user, rows[1]], [7, "A.XML", 5, [7, "bank"]]);
	await assert.rejects(u.report(req, org, { id: 2 }), /e_state/);
	await assert.rejects(u.report(req, { id: 3 }, { id: 1 }), /org_ipn/);
});
test("ПН: помилка однієї не зупиняє інших, збій зв'язку зупиняє", async () => {
	const r = await u.invoices(req, org, { ids: [6, 8, 9, 7], id_connection: 4 }, say);
	assert.deepEqual([r.done, r.errors, r.stop], [2, [{ number: "№8", message: "e_state" }, { number: "№9", message: "e_state" }], false]);
	fail = Object.assign(new Error("a.network"), { status: 502 });
	const x = await u.invoices(req, org, { ids: [6, 7] }, say);
	assert.deepEqual([x.done, x.errors.length, x.stop], [0, 1, true]);
	await assert.rejects(u.invoices(req, org, { ids: Array.from({ length: 11 }, (_, i) => i + 1) }, say));
});
