"use strict";

/** Перенесення виданих ПН / РК з XML (M.E.Doc): напрям, рядки, повтор файлу. Запуск: node --test modules/accountingUA/tests/uaS-test.js */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");
const orig = Module._load;
const log = [];
let own = [];
const pool = {
	query: async (sql, params) => {
		log.push([sql.replace(/\s+/g, " "), params]);
		if (/^\s*SELECT id, source_type/.test(sql)) return [own];
		if (/SELECT DISTINCT i\.id_client/.test(sql)) return [[{ id_client: 7 }]];
		if (/^\s*(INSERT|UPDATE)/.test(sql)) return [{ affectedRows: 1, insertId: 5 }];
		return [[]];
	},
};
Module._load = function (req, parent, ...rest) {
	if (/connection_pool$/.test(req)) return pool;
	if (/config\/config$/.test(req)) return { get: () => ({ prefix: "t_" }) };
	if (/logging\/logging$/.test(req)) return { info() {}, error() {}, warn() {} };
	if (/accounting\/posting$/.test(req)) return { enqueue: async (q, type, id) => log.push([type, id]) };
	return orig.call(this, req, parent, ...rest);
};
const xml = require("../controllers/xml");

const SELLER = "123456789012";
const pn = (seller, buyer) => `<DECLAR><DECLARHEAD><C_DOC>J12</C_DOC><C_DOC_SUB>010</C_DOC_SUB></DECLARHEAD><DECLARBODY><HFILL>05112026</HFILL><HNUM>12</HNUM><HNAMESEL>ТОВ Тест</HNAMESEL><HNAMEBUY>ТОВ &quot;Клен&quot;</HNAMEBUY><HKSEL>${seller}</HKSEL><HKBUY>${buyer}</HKBUY><HTINBUY>87654321</HTINBUY><R04G11>1284.00</R04G11><R03G11>204.00</R03G11><R03G7>200.00</R03G7><R01G7>1000.00</R01G7><R01G109>57.14</R01G109><RXXXXG3S ROWNUM="1">Стіл</RXXXXG3S><RXXXXG3S ROWNUM="2">Ліки</RXXXXG3S><RXXXXG4 ROWNUM="1">9403</RXXXXG4><RXXXXG4S ROWNUM="1">шт</RXXXXG4S><RXXXXG5 ROWNUM="1">2</RXXXXG5><RXXXXG6 ROWNUM="1">500</RXXXXG6><RXXXXG008 ROWNUM="1">20</RXXXXG008><RXXXXG008 ROWNUM="2">7</RXXXXG008><RXXXXG010 ROWNUM="1">1000.00</RXXXXG010><RXXXXG010 ROWNUM="2">57.14</RXXXXG010><RXXXXG11_10 ROWNUM="1">200.00</RXXXXG11_10></DECLARBODY></DECLAR>`;
const org = { id: 1, vat_ipn: SELLER };
const run = async (content) => {
	log.length = 0;
	return xml.importIncoming(org, [{ name: "a.xml", content }]);
};
const written = () => log.find(([sql]) => /^ ?INSERT INTO/.test(sql) && / SET \?/.test(sql));

test("рядки ПН: стовпці збираються за номером рядка", () => {
	const lines = xml.xmlLines(pn(SELLER, "1"));
	assert.deepEqual(lines.map((l) => [l.name, l.uktzed, l.unit, l.qty, l.price, l.rate, l.base, l.vat]), [["Стіл", "9403", "шт", "2", "500", "STD", "1000", "200"], ["Ліки", "", "", "1", "57.14", "R7", "57.14", "0"]]);
});

test("продавець — організація: видана накладна зі станом надіслано, у чергу проведення", async () => {
	own = [];
	const r = await run(pn(SELLER, "876543210987"));
	assert.deepEqual([r.imported, r.issued, r.errors.length, r.source_ids.length], [1, 1, 0, 0]);
	const row = written()[1][0];
	assert.deepEqual([row.direction, row.status, row.source_type, row.party_name, row.party_ipn, row.party_code, row.id_client, row.date], ["out", "sent", "import", 'ТОВ "Клен"', "876543210987", "87654321", 7, "2026-11-05"]);
	assert.ok(log.some((x) => x[0] === "ua_vat_out" && x[1] === 5));
});

test("повтор файлу оновлює перенесену, складену в системі не змінює", async () => {
	own = [{ id: 9, source_type: "import" }];
	assert.equal((await run(pn(SELLER, "876543210987"))).updated, 1);
	own = [{ id: 9, source_type: "order" }];
	const r = await run(pn(SELLER, "876543210987"));
	assert.deepEqual(r.errors, [{ file: "a.xml", code: "exists" }]);
	assert.equal(written(), undefined);
});

test("продавець — інша особа: отримана накладна; чужа — помилка", async () => {
	const r = await run(pn("111111111111", SELLER));
	assert.equal(written()[1][0].direction, "in");
	assert.equal(r.issued, 0);
	assert.equal((await run(pn("111111111111", "222222222222"))).errors[0].code, "other_buyer");
});
