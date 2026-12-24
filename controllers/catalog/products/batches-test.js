"use strict";
/**
 * Тест етапу D7 без бази: вибір партій при продажу (FEFO / FIFO, пропуск прострочених) і повернення в ті самі партії.
 * Запуск: node --test controllers/catalog/products/batches-test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const orig = Module._load;
Module._load = function (req, parent, ...rest) {
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	return orig.call(this, req, parent, ...rest);
};
const batches = require("./batches");

/** Підроблене з'єднання: партії в пам'яті, SELECT повертає їх у порядку запиту */
function fakeConn(list, moves = []) {
	const db = list.map((b) => ({ ...b }));
	return {
		db,
		async query(sql, args) {
			if (/FROM t_products_stock_batches/.test(sql)) {
				const rows = db.filter((b) => b.qty > 0).map((b) => ({ id: b.id, qty: b.qty, expiry: b.expiry || null }));
				if (/expiry_date IS NULL, expiry_date/.test(sql)) rows.sort((a, b) => (a.expiry === null) - (b.expiry === null) || String(a.expiry).localeCompare(String(b.expiry)) || a.id - b.id);
				else rows.sort((a, b) => a.id - b.id);
				return [rows];
			}
			if (/UPDATE t_products_stock_batches SET qty = qty - \?/.test(sql)) db.find((b) => b.id === args[1]).qty -= args[0];
			if (/UPDATE t_products_stock_batches SET qty = qty \+ \?/.test(sql)) db.find((b) => b.id === args[1]).qty += args[0];
			if (/FROM t_products_stock_movements/.test(sql)) return [moves];
			return [[]];
		},
	};
}
const base = { idProduct: 1, idVariant: 0, idWarehouse: 1, today: "2026-06-01" };

test("FEFO: найближчий термін першим, прострочені пропускаються, без терміну — в кінці", async () => {
	const conn = fakeConn([
		{ id: 1, qty: 5, expiry: null },
		{ id: 2, qty: 3, expiry: "2026-09-01" },
		{ id: 3, qty: 2, expiry: "2026-07-01" },
		{ id: 4, qty: 10, expiry: "2026-05-01" },
	]);
	const r = await batches.allocate(conn, { ...base, qty: 7, strategy: "fefo" });
	assert.deepStrictEqual(r.parts, [
		{ id_batch: 3, qty: 2 },
		{ id_batch: 2, qty: 3 },
		{ id_batch: 1, qty: 2 },
	]);
	assert.strictEqual(r.rest, 0);
	assert.strictEqual(conn.db.find((b) => b.id === 4).qty, 10, "прострочена партія не чіпається");
});

test("продаж прострочених дозволено; нестача в партіях — решта без партії", async () => {
	const conn = fakeConn([{ id: 4, qty: 1.5, expiry: "2026-05-01" }]);
	const r = await batches.allocate(conn, { ...base, qty: 2, strategy: "fefo", sellExpired: true });
	assert.deepStrictEqual(r.parts, [{ id_batch: 4, qty: 1.5 }]);
	assert.strictEqual(r.rest, 0.5);
});

test("FIFO: старіші партії першими", async () => {
	const conn = fakeConn([
		{ id: 2, qty: 3, expiry: "2026-07-01" },
		{ id: 1, qty: 1, expiry: "2026-12-01" },
	]);
	const r = await batches.allocate(conn, { ...base, qty: 2, strategy: "fifo" });
	assert.deepStrictEqual(r.parts, [
		{ id_batch: 1, qty: 1 },
		{ id_batch: 2, qty: 1 },
	]);
});

test("повернення — у партії, з яких продали", async () => {
	const conn = fakeConn([{ id: 7, qty: 0 }, { id: 9, qty: 0 }], [{ id_batch: 9, out_qty: 2 }, { id_batch: 7, out_qty: 1 }]);
	const r = await batches.restore(conn, { ...base, qty: 4, refType: "order", refId: 5 });
	assert.deepStrictEqual(r.parts, [
		{ id_batch: 9, qty: 2 },
		{ id_batch: 7, qty: 1 },
	]);
	assert.strictEqual(r.rest, 1);
	assert.strictEqual(conn.db.find((b) => b.id === 9).qty, 2);
});
