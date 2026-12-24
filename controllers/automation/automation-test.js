"use strict";
/** Тести без бази: події зміни стану, рівні, повтор кроків, описи сутностей обліку, готові сценарії. Запуск: node --test controllers/automation/automation-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const log = { error() {}, warn() {}, info() {}, child: () => log };
Module._load = function (req, ...rest) {
	if (/connection_pool$/.test(req)) return { query: async () => [[]] };
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return log;
	if (/helpers\/security$/.test(req)) return { isEmail: (s) => /@/.test(s) };
	if (/i18n\/i18n$/.test(req)) return { __: (x) => x.phrase || x };
	if (/finance\/settlements$/.test(req)) return { today: () => "2026-12-23", ready: async () => {} };
	if (/leads\/|clients\/|mail\/|notifications/.test(req)) return new Proxy({}, { get: () => () => ({}) });
	return orig.call(this, req, ...rest);
};
const engine = require("./engine");
const G = require("./graph");
const { diff, levelDiff } = require("./streams")._test;
const { failedNodes, transient } = engine._test;
const P = engine.providers;
const ev = (key, prev, state) => P[key].watch.on(prev, state).map((e) => e.event).join();

test("зміна стану: подія лише коли стан інший, відомий попередній передається", () => {
	const w = P.contracts.watch;
	const out = diff(w, [{ id: 1, state: "active" }, { id: 2, state: "draft" }, { id: 3, state: "draft" }], new Map([[1, "draft"], [2, "draft"]]));
	assert.deepStrictEqual(out, [{ id: 1, event: "status", extra: { to: "active", from: "draft" } }, { id: 3, event: "created", extra: { to: "draft", from: null } }]);
});
test("гроші, проводки, погодження: які події дає кожен перехід", () => {
	assert.strictEqual(ev("money", null, "receipt:posted"), "received");
	assert.strictEqual(ev("money", null, "fee:posted"), "paid");
	assert.strictEqual(ev("money", "receipt:posted", "receipt:void"), "voided");
	assert.strictEqual(ev("money", "payment:posted", "receipt:posted"), "");
	assert.strictEqual(ev("journal", null, "reversal"), "reversed");
	assert.strictEqual(ev("approvals", null, "pending"), "submitted");
	assert.strictEqual(ev("approvals", null, "approved"), "submitted,approved");
	assert.strictEqual(ev("approvals", "pending", "rejected"), "rejected");
	assert.strictEqual(ev("approvals", "approved", "stale"), "");
	assert.strictEqual(ev("tax_calendar", null, "planned"), "");
	assert.strictEqual(ev("tax_calendar", "sent", "accepted"), "status");
});
test("рівень: подія для тих, хто додався; вихід із переліку забувається", () => {
	assert.deepStrictEqual(levelDiff([1, 2], ["2", 3]), { added: [3], gone: [1] });
});
test("повтор: лише вузли, останній результат яких — помилка", () => {
	assert.deepStrictEqual(failedNodes([{ n: "2", t: "a_task", r: "error" }, { n: "3", t: "if", r: "no" }, { n: "4", t: "a_webhook", r: "error" }, { n: "4", t: "a_webhook", r: "ok" }]), ["2"]);
	assert.deepStrictEqual(["timeout", "http_503", "http_429", "http_404", "http_400"].map(transient), [true, true, true, false, false]);
});
test("сутності обліку: повний опис, унікальні ключі, джерела списків", () => {
	const list = require("./accounting");
	for (const p of list) {
		for (const k of ["load", "value", "vars", "payload", "responsible", "title", "url", "matches", "sample", "dicts"]) assert.strictEqual(typeof p[k], "function", `${p.key}.${k}`);
		assert.strictEqual(new Set(p.events.map((e) => e.key)).size, p.events.length);
		assert.strictEqual(new Set(p.fields.map((f) => f.key)).size, p.fields.length, p.key);
		for (const f of p.fields) assert.ok(G.OPS[f.type], `${p.key}.${f.key}`);
		// Кожна подія має джерело: спостереження, рівень або пошук за розкладом
		for (const e of p.events) assert.ok(((p.watch && p.watch.events) || []).includes(e.key) || (p.levels || {})[e.key] || (p.polled || {})[e.key], `${p.key}.${e.key}`);
		assert.match(p.key, /^[a-z_]+$/);
	}
});
test("готові сценарії складаються без помилок", () => {
	const T = require("./templates");
	for (const [key, x] of Object.entries(T.LIST)) if (P[x.entity]) assert.ok(G.compile(T.build(key).graph, P).start.length, key);
	const g = T.graph([{ name: "trigger", data: { entity: "purchase_bills", event: "created" }, next: [1] }, { name: "doc_approval", data: { as: "user", user: "" } }]);
	assert.throws(() => G.compile(g, P), (e) => e.param === "user");
});
