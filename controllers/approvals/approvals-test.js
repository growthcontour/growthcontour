"use strict";
/**
 * Тести без бази: вибір маршруту, кроки й погоджувачі, вимога погодження перед проведенням, рішення.
 * Запуск: node --test controllers/approvals/approvals-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const engine = require("./engine");

const db = { routes: [], approvals: [], decisions: [], groups: {}, sent: [] };
async function query(sql, p = []) {
	const s = sql.replace(/\s+/g, " ").trim();
	if (/^SELECT 1 AS x FROM `t_approvals_routes`/.test(s)) return [db.routes.filter((r) => r.doc_type === p[0] && r.active)];
	if (/^SELECT \* FROM `t_approvals_routes` WHERE doc_type/.test(s)) return [db.routes.filter((r) => r.doc_type === p[0] && r.active)];
	if (/^SELECT \* FROM `t_approvals` WHERE doc_type = \? AND id_doc/.test(s)) return [db.approvals.filter((a) => a.doc_type === p[0] && a.id_doc === p[1]).slice(-1)];
	if (/FROM `t_approvals` WHERE id = \?/.test(s) || /^SELECT a\.\*, o\.name_short/.test(s)) return [/WHERE a\.doc_type/.test(s) ? db.approvals.filter((a) => a.doc_type === p[0] && a.id_doc === p[1]).slice(-1) : db.approvals.filter((a) => a.id === p[0])];
	if (/^INSERT INTO `t_approvals` /.test(s)) {
		const [doc_type, doc_kind, id_doc, active_key, id_organization, id_route, route_name, title, url, amount, currency, fingerprint, steps, allow_author, auto_complete, comment, id_user, id_author] = p;
		db.approvals.push({ id: db.approvals.length + 1, doc_type, doc_kind, id_doc, active_key, id_organization, id_route, route_name, title, url, amount, currency, fingerprint, steps, step: 0, allow_author, auto_complete, status: "pending", comment, id_user, id_author, date_step: "2026-01-01 10:00:00", date_add: "2026-01-01 10:00:00" });
		return [{ insertId: db.approvals.length }];
	}
	if (/^UPDATE `t_approvals` SET step/.test(s)) return (Object.assign(db.approvals.find((a) => a.id === p[1]), { step: p[0] }), [{}]);
	if (/^UPDATE `t_approvals` SET status = \?/.test(s)) return (Object.assign(db.approvals.find((a) => a.id === p[1]), { status: p[0] }), [{}]);
	if (/^UPDATE `t_approvals` SET status = '(\w+)'/.test(s)) return (Object.assign(db.approvals.find((a) => a.id === p[0]), { status: /status = '(\w+)'/.exec(s)[1] }), [{}]);
	if (/^INSERT INTO `t_approvals_decisions`/.test(s)) return (db.decisions.push({ id_approval: p[0], step: p[1], approver_key: p[2], id_user: p[3], decision: p[4], comment: p[5] }), [{}]);
	if (/FROM `t_approvals_decisions` d/.test(s)) return [db.decisions.filter((d) => d.id_approval === p[0])];
	if (/FROM `t_users_to_groups`/.test(s)) return [(db.groups[p[0]] || []).map((g) => ({ id_group: g }))];
	return [[]];
}
const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return { query, getConnection: async () => conn };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { error() {}, warn() {}, info() {} };
	if (/authorization$/.test(req)) return { hasPermission: () => false, invalidatePermissions() {} };
	if (/orders\/currency$/.test(req)) return { getBase: async () => "UAH" };
	if (/notifications$/.test(req)) return { notify: async (n) => db.sent.push(n) };
	if (/i18n\/i18n$/.test(req)) return { __: (x) => x.phrase };
	return orig.call(this, req, parent, ...rest);
};
const ap = require("./approvals");

const doc = { id_organization: 1, kind: "a", title: "D-1", url: "/d/1/", amount: "5000", currency: "UAH", date: "2026-01-01", content: { sum: "5000" }, ready: true, author: 1 };
const done = [];
ap.register("test_doc", { kinds: ["a", "b"], load: async (id) => (id === 1 ? { ...doc } : null), complete: async (id) => done.push(id) });
const step = (approvers, need = "any") => ({ name: "", need, days: 0, approvers });
const route = (x) => ({ id: 1, doc_type: "test_doc", doc_kind: null, id_organization: null, amount_from: null, amount_to: null, active: 1, sort: 0, name: "R", steps: [step([{ user: 2 }])], allow_author: 0, auto_complete: 0, ...x });
const req = (id) => ({ user: { userId: id, id_lang: 1 } });
const reset = (r) => Object.assign(db, { routes: r, approvals: [], decisions: [], sent: [] });

test("маршрут: точніший має перевагу, межі суми, невідома сума не обходить погодження", () => {
	const d = { doc_type: "test_doc", kind: "a", id_organization: 1, amount_base: "5000" };
	const rs = [route({ id: 1 }), route({ id: 2, amount_from: "1000", amount_to: "5000" }), route({ id: 3, amount_from: "5000" }), route({ id: 4, id_organization: 2 }), route({ id: 5, doc_kind: "b" })];
	assert.equal(engine.pickRoute(rs, d).id, 3);
	assert.equal(engine.pickRoute(rs, { ...d, amount_base: "4999.99" }).id, 2);
	assert.equal(engine.pickRoute(rs, { ...d, id_organization: 2 }).id, 4);
	assert.equal(engine.pickRoute(rs, { ...d, kind: "b" }).id, 5);
	assert.equal(engine.pickRoute([route({ id: 3, amount_from: "5000" })], { ...d, amount_base: null }).id, 3);
	assert.equal(engine.pickRoute([route({ id: 3, amount_from: "5000" })], { ...d, amount_base: "10" }), null);
	assert.equal(engine.pickRoute([route({ active: 0 })], d), null);
});

test("крок: досить одного або всі; одна людина не закриває два рядки", () => {
	const all = step([{ user: 2 }, { group: 7 }], "all");
	const u = { id: 2, groups: [7] };
	assert.equal(engine.keyFor(all, [], u, 1, false), "u2");
	const d1 = [{ step: 0, approver_key: "u2", id_user: 2, decision: "approve" }];
	assert.equal(engine.keyFor(all, d1, u, 1, false), null);
	assert.equal(engine.keyFor(all, d1, { id: 3, groups: [7] }, 1, false), "g7");
	assert.deepEqual(engine.progress([all, step([{ user: 9 }])], d1), { step: 0, status: "pending" });
	assert.deepEqual(engine.progress([all, step([{ user: 9 }])], [...d1, { step: 0, approver_key: "g7", id_user: 3, decision: "approve" }]), { step: 1, status: "pending" });
	assert.equal(engine.progress([step([{ user: 2 }, { user: 3 }])], [{ step: 0, approver_key: "u3", id_user: 3, decision: "approve" }]).status, "approved");
	assert.equal(engine.keyFor(step([{ user: 1 }]), [], { id: 1, groups: [] }, 1, false), null);
	assert.equal(engine.keyFor(step([{ user: 1 }]), [], { id: 1, groups: [] }, 1, true), "u1");
});

test("без маршруту погодження не вимагається", async () => {
	reset([]);
	assert.deepEqual(await ap.guard("test_doc", 1), { required: false });
});

test("два кроки: проведення лише після останнього; змінений документ погоджується заново", async () => {
	reset([route({ steps: [step([{ group: 7 }]), step([{ user: 3 }])] })]);
	db.groups = { 2: [7], 3: [] };
	await assert.rejects(ap.guard("test_doc", 1), { message: "approvals.e.required", code: "approval_required" });
	await ap.submit(req(1), "test_doc", 1, "");
	await assert.rejects(ap.submit(req(1), "test_doc", 1, ""), { message: "approvals.e.pending" });
	await assert.rejects(ap.assertEditable("test_doc", 1), { message: "approvals.e.locked" });
	await assert.rejects(ap.decide(req(3), { id: 1, decision: "approve" }), { message: "approvals.e.not_yours" });
	assert.equal((await ap.decide(req(2), { id: 1, decision: "approve" })).status, "pending");
	await assert.rejects(ap.guard("test_doc", 1), { message: "approvals.e.pending" });
	assert.equal((await ap.decide(req(3), { id: 1, decision: "approve" })).status, "approved");
	assert.equal((await ap.guard("test_doc", 1)).required, true);
	doc.content = { sum: "6000" };
	await assert.rejects(ap.guard("test_doc", 1), { message: "approvals.e.changed" });
	assert.equal(db.approvals[0].status, "stale");
	doc.content = { sum: "5000" };
});

test("відхилення потребує причини; зміна змісту під час погодження робить його застарілим", async () => {
	reset([route({})]);
	await ap.submit(req(1), "test_doc", 1, "");
	await assert.rejects(ap.decide(req(2), { id: 1, decision: "reject" }), { message: "approvals.e.reason" });
	assert.equal((await ap.decide(req(2), { id: 1, decision: "reject", comment: "ні" })).status, "rejected");
	await ap.submit(req(1), "test_doc", 1, "");
	doc.content = { sum: "1" };
	await assert.rejects(ap.decide(req(2), { id: 2, decision: "approve" }), { message: "approvals.e.changed" });
	assert.equal(db.approvals[1].status, "stale");
	doc.content = { sum: "5000" };
});

test("автоматичне проведення після останнього погодження", async () => {
	reset([route({ auto_complete: 1 })]);
	done.length = 0;
	await ap.submit(req(1), "test_doc", 1, "");
	const r = await ap.decide(req(2), { id: 1, decision: "approve" });
	assert.equal(r.completed, true);
	assert.deepEqual(done, [1]);
});

test("відбиток не залежить від порядку ключів", () => {
	assert.equal(ap.fingerprint({ a: 1, b: [1, null] }), ap.fingerprint({ b: [1, undefined], a: 1 }));
	assert.notEqual(ap.fingerprint({ a: 1 }), ap.fingerprint({ a: "1" }));
});
